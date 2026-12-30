// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { ports } from '../../framework/shared/ports/ports.js'
import { installShutdownHandlers } from '../../framework/shared/shutdown/shutdown-signals.js'
import { type NodeRegistration, type NodeState } from '../../operations/devices/contracts/device.js'
import { type Session } from '../../business/foundation/account-access/contracts/session.js'
import { requestJson } from '../../framework/shared/http/http.js'
import { startCustomExtensionSampleSource } from '../../framework/client/core/examples/extensions/sample-source.js'
import { coreProcessExists } from '../../framework/client/shared/core-instance/core-instance.js'
import { demoAdmin, devLogText } from './demo-admin.js'
import {
  saveLocalBusinessToken,
  saveLocalBusinessUrl,
  saveLocalCoreUrl,
  saveLocalCredential,
  writeAtomicSecretFile,
  writeSourceClientLauncher,
} from './local-credential.js'
import { buildSourcePlugins, installClientSourcePlugins, installServerSourcePlugins } from './source-plugins.js'
import { assertExtensionsDirectory, parseDevArgs } from './extension-plugins.js'
import { pluginCatalog } from '../../engineering/release/contracts/plugin-catalog.generated.js'
import { prepareLocalTestUsers } from './local-test-users/setup.js'

const dataDir = resolve(process.env.ICODE_DEMO_DATA ?? '.demo-data')
const clientDataDir = resolve(process.env.ICODE_DATA_DIR ?? `${dataDir}/client`)
const serverUrl = process.env.ICODE_SERVER_URL ?? `http://127.0.0.1:${process.env.ICODE_SERVER_PORT ?? ports.server}`
const localCredential = process.env.ICODE_LOCAL_CREDENTIAL ?? randomBytes(32).toString('base64url')
const businessToken = process.env.ICODE_BUSINESS_TOKEN ?? randomBytes(32).toString('base64url')
const businessCallToken = process.env.ICODE_BUSINESS_CALL_TOKEN ?? randomBytes(32).toString('base64url')
const secrets = new Set([businessToken, businessCallToken, localCredential])
for (const [key, value] of Object.entries(process.env)) {
  if (value && /^ICODE_.*(?:TOKEN|PASSWORD|CREDENTIAL|SECRET|KEY|PG_URL|DATABASE_URL)$/.test(key)) secrets.add(value)
}
const children: ChildProcess[] = []

async function assertControlPortAvailable(): Promise<void> {
  const host = process.env.ICODE_SERVER_HOST ?? '127.0.0.1'
  const port = Number(process.env.ICODE_SERVER_PORT ?? ports.server)
  try {
    await new Promise<void>((resolve, reject) => {
      const probe = createServer()
      probe.once('error', reject)
      probe.listen(port, host, () => probe.close(error => error ? reject(error) : resolve()))
    })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EADDRINUSE') {
      throw new Error(`Local Control port ${host}:${port} is already in use; stop the existing service or choose another ICODE_SERVER_PORT and ICODE_SERVER_URL`)
    }
    throw error
  }
}
async function stopOwnedCore(): Promise<void> {
  const file = resolve(clientDataDir, 'core-instance.json')
  let identity: { pid: number; port: number } | undefined
  try {
    const instance = JSON.parse(await readFile(file, 'utf8')) as { pid?: unknown; port?: unknown }
    if (Number.isSafeInteger(instance.pid) && (instance.pid as number) > 0
      && Number.isSafeInteger(instance.port) && (instance.port as number) > 0) {
      identity = { pid: instance.pid as number, port: instance.port as number }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!identity || !coreProcessExists(identity.pid)) return
  let verified = false
  let probeError: unknown
  try {
    const response = await fetch(`http://127.0.0.1:${identity.port}/health`, { signal: AbortSignal.timeout(1_000) })
    if (response.ok) {
      const health = await response.json() as { pid?: unknown }
      verified = health.pid === identity.pid
    }
  } catch (error) { probeError = error }
  if (!verified) {
    if (probeError !== undefined) console.warn(`[dev] 上一轮 Core（pid ${identity.pid}）无法核验，未自动停止：${probeError instanceof Error ? probeError.message : String(probeError)}`)
    return
  }
  try { process.kill(identity.pid) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && coreProcessExists(identity.pid)) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  if (coreProcessExists(identity.pid)) throw new Error(`Previous Core process ${identity.pid} did not stop; kill it manually`)
}

async function assertCorePortAvailable(): Promise<void> {
  const host = '127.0.0.1'
  const port = Number(process.env.ICODE_CORE_PORT ?? ports.core)
  await waitPortFree(port, 'Core', 2_000, `Core port ${host}:${port} is already in use; stop the process or set ICODE_CORE_PORT`)
}

async function waitPortFree(port: number, label: string, timeoutMs = 45_000, message?: string): Promise<void> {
  const host = '127.0.0.1'
  const deadline = Date.now() + timeoutMs
  while (true) {
    try {
      await new Promise<void>((resolve, reject) => {
        const probe = createServer()
        probe.once('error', reject)
        probe.listen(port, host, () => probe.close(error => error ? reject(error) : resolve()))
      })
      return
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error
      if (Date.now() >= deadline) {
        throw new Error(message ?? `${label} 端口 ${host}:${port} 仍被占用（旧进程未退出）；手动结束或换端口`)
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }
}

const entries = {
  server: fileURLToPath(new URL('../../console/src/index.ts', import.meta.url)),
  service: fileURLToPath(new URL('../../framework/service/business-host/src/runtime/index.ts', import.meta.url)),
  daemon: fileURLToPath(new URL('../../framework/client/daemon/src/entry/client-daemon.ts', import.meta.url)),
  ui: fileURLToPath(new URL('../../framework/client/gateway/src/server.ts', import.meta.url)),
}
let extensionSource: Awaited<ReturnType<typeof startCustomExtensionSampleSource>> | undefined

function run(service: keyof typeof entries, extra: NodeJS.ProcessEnv = {}, args: string[] = []): ChildProcess {
  const env = { ...process.env, ...extra }
  delete env.ICODE_DEMO_PASSWORD
  delete env.ICODE_TEST_PG_URL
  delete env.ICODE_TEST_PG_URLS
  if (service !== 'server') delete env.ICODE_ADMIN_PASSWORD
  if (service !== 'service') {
    delete env.ICODE_BUSINESS_CALL_TOKEN
    delete env.ICODE_PG_URL
    delete env.ICODE_PG_URL_FILE
    delete env.ICODE_DATABASE_URL
    delete env.ICODE_DATABASE_URL_FILE
  }
  if (service !== 'service' && service !== 'server') delete env.ICODE_BUSINESS_TOKEN
  const child = spawn(process.execPath, ['--import', 'tsx', entries[service], ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  for (const [input, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
    if (input) createInterface({ input, crlfDelay: Infinity }).on('line', line => output.write(`[${service}] ${devLogText(line, secrets)}\n`))
  }
  child.once('exit', (code, signal) => { if (code && !signal) shutdown(1) })
  children.push(child)
  return child
}

async function waitForServer(): Promise<void> {
  const deadline = Date.now() + 10_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try { if ((await fetch(`${serverUrl}/health`)).ok) return } catch (error) { lastError = error }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Server did not become healthy${lastError === undefined ? '' : ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`}`)
}

async function waitForHealth(url: string, name: string): Promise<void> {
  const deadline = Date.now() + 60_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try { if ((await fetch(`${url}/health`)).ok) return } catch (error) { lastError = error }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`${name} did not become healthy${lastError === undefined ? '' : ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`}`)
}

async function waitForCoreBusiness(coreUrl: string, credential: string): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const response = await fetch(`${coreUrl}/api/components`, {
      headers: { authorization: `Bearer ${credential}` },
      signal: AbortSignal.timeout(2_000),
    })
    if (response.ok) return
    if (response.status !== 503) throw new Error(`Core business readiness failed (${response.status})`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Core business did not become ready')
}

async function session(username: string, password: string): Promise<Session> {
  const status = await requestJson<{ initialized: boolean }>(`${serverUrl}/api/admin/bootstrap`)
  if (typeof status.initialized !== 'boolean') throw new Error('invalid management initialization status')
  return requestJson(`${serverUrl}${status.initialized ? '/api/auth/login' : '/api/admin/bootstrap'}`, {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
  })
}

async function node(user: Session): Promise<NodeRegistration> {
  const file = `${dataDir}/client.json`
  let saved: NodeRegistration | undefined
  try { saved = JSON.parse(await readFile(file, 'utf8')) as NodeRegistration }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`${file} 无法读取或解析，请检查本机节点登记文件`)
    }
  }
  const nodes = await requestJson<NodeState[]>(`${serverUrl}/api/nodes`, { headers: { authorization: `Bearer ${user.accessToken}` } })
  if (saved && nodes.some(item => item.id === saved!.nodeId)) return saved
  const registered = await requestJson<NodeRegistration>(`${serverUrl}/api/nodes/register`, {
    method: 'POST', headers: { authorization: `Bearer ${user.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: hostname(), platform: process.platform }),
  })
  await writeAtomicSecretFile(file, JSON.stringify(registered, null, 2))
  return registered
}

let stopping = false
async function shutdown(code = 0): Promise<void> {
  if (stopping) return
  stopping = true
  void extensionSource?.close()
  const exits = children.map(child => child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : once(child, 'exit').then(() => undefined))
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    if (process.platform === 'win32' && child.connected) child.send({ type: 'shutdown' }, () => {})
    else child.kill('SIGTERM')
  }
  const graceful = await Promise.race([
    Promise.allSettled(exits).then(() => true),
    new Promise<false>(resolve => setTimeout(() => resolve(false), 30_000)),
  ])
  if (!graceful) for (const child of children) child.kill('SIGKILL')
  await Promise.race([
    Promise.allSettled(exits),
    new Promise(resolve => setTimeout(resolve, 2_000)),
  ])
  process.exit(code)
}

try {
  const devOptions = parseDevArgs(process.argv.slice(2), process.env)
  if (devOptions.extensionsDir) await assertExtensionsDirectory(devOptions.extensionsDir)
  await assertControlPortAvailable()
  await stopOwnedCore()
  await assertCorePortAvailable()
  if (!process.env.ICODE_PG_URL?.trim() && !process.env.ICODE_PG_URL_FILE?.trim()) {
    throw new Error('本地开发需要设置 ICODE_PG_URL 或 ICODE_PG_URL_FILE，使用具有目标库 CREATE 权限的普通账号')
  }
  const { username, password } = await demoAdmin(dataDir)
  secrets.add(password)
  const loadSourcePlugins = process.env.ICODE_DEV_WATCH === '1' || devOptions.extensionsDir !== undefined
  const sourcePlugins = loadSourcePlugins ? await buildSourcePlugins(dataDir, devOptions) : undefined
  extensionSource = await startCustomExtensionSampleSource({ dataDir: `${dataDir}/extension-source` })
  const businessUrl = process.env.ICODE_BUSINESS_URL ?? `http://127.0.0.1:${process.env.ICODE_BUSINESS_PORT ?? 45840}`
  if (sourcePlugins) await rm(join(dataDir, 'business', 'server-components'), { recursive: true, force: true })
  if (sourcePlugins) console.log('开发模式：已清除服务端组件激活登记（冷激活，插件本地数据与 PG 保留）')
  if (devOptions.extensionsDir) {
    await rm(join(clientDataDir, 'native-artifacts'), { recursive: true, force: true })
    await rm(join(clientDataDir, 'native-inventory.json'), { force: true })
    await rm(join(clientDataDir, 'bundles.json'), { force: true })
    console.log(`开发模式（扩展）：已清除客户端组件缓存登记（扩展目录: ${devOptions.extensionsDir}，插件本地数据保留）`)
  }
  await waitPortFree(Number(process.env.ICODE_BUSINESS_PORT ?? 45840), 'Service')
  run('service', { ICODE_BUSINESS_DATA: `${dataDir}/business`, ICODE_BUSINESS_TOKEN: businessToken, ICODE_BUSINESS_CALL_TOKEN: businessCallToken,
    ICODE_PLUGIN_LIFECYCLE_TIMEOUT_MS: process.env.ICODE_PLUGIN_LIFECYCLE_TIMEOUT_MS ?? '20000',
    ...(sourcePlugins ? { ICODE_BUSINESS_AUTHORIZER: 'account-access-server' } : {}) })
  if (sourcePlugins) {
    await waitForHealth(businessUrl, 'Service')
    await installServerSourcePlugins(sourcePlugins.server, businessUrl, businessToken)
    if (process.env.ICODE_DEV_TEST_USERS_FILE) await prepareLocalTestUsers(process.env.ICODE_DEV_TEST_USERS_FILE, businessUrl)
  }
  const marketMode = Boolean(process.env.ICODE_NPM_REGISTRY?.trim())
  const server = run('server', { ICODE_ADMIN_USERNAME: username, ICODE_ADMIN_PASSWORD: password, ICODE_SERVER_DATA: `${dataDir}/server.json`, ICODE_BUSINESS_URL: businessUrl, ICODE_BUSINESS_TOKEN: businessToken,
    ICODE_PLUGIN_POLICY: process.env.ICODE_PLUGIN_POLICY ?? JSON.stringify({ defaults: pluginCatalog.map(p => p.id), disabled: [], config: {} }),
    ...(marketMode ? { ICODE_NPM_CACHE: process.env.ICODE_NPM_CACHE ?? `${dataDir}/npm-cache`, NO_PROXY: process.env.NO_PROXY ?? '127.0.0.1' } : {}) },
    marketMode ? [] : ['--local-releases', `${dataDir}/releases`])
  await Promise.race([
    waitForServer(),
    once(server, 'exit').then(([code]) => { throw new Error(`Server exited before startup (${String(code)})`) }),
  ])
  const identity = await session(username, password)
  secrets.add(identity.accessToken)
  secrets.add(identity.refreshToken)
  const registration = await node(identity)
  secrets.add(registration.credential)
  await saveLocalCredential(localCredential)
  const coreUrl = process.env.ICODE_CORE_URL ?? `http://127.0.0.1:${process.env.ICODE_CORE_PORT ?? ports.core}`
  await saveLocalCoreUrl(coreUrl)
  await saveLocalBusinessUrl(businessUrl)
  await saveLocalBusinessToken(businessToken)
  const sourceLauncher = await writeSourceClientLauncher(dataDir, coreUrl)
  const common = { ICODE_LOCAL_CREDENTIAL: localCredential, ICODE_SERVER_URL: serverUrl, ICODE_NODE_ID: registration.nodeId, ICODE_DATA_DIR: clientDataDir, ICODE_BUSINESS_URL: businessUrl,
    ICODE_SOURCE_CLI_LAUNCHER: JSON.stringify(sourceLauncher),
    ICODE_PLUGIN_EXECUTION_TIMEOUT_MS: process.env.ICODE_PLUGIN_EXECUTION_TIMEOUT_MS ?? '120000',
    ICODE_PLUGIN_LIFECYCLE_TIMEOUT_MS: process.env.ICODE_PLUGIN_LIFECYCLE_TIMEOUT_MS ?? '60000' }
  await waitPortFree(Number(process.env.ICODE_DAEMON_PORT ?? ports.daemon), 'Daemon')
  run('daemon', {
    ...common,
    ICODE_NODE_CREDENTIAL: registration.credential,
  })
  if (sourcePlugins) {
    await waitForHealth(coreUrl, 'Core')
    await waitForCoreBusiness(coreUrl, localCredential)
    await installClientSourcePlugins(sourcePlugins.client, coreUrl, localCredential)
  }
  await waitPortFree(Number(process.env.ICODE_UI_PORT ?? ports.ui), 'UI')
  run('ui', common)
  const uiUrl = `http://127.0.0.1:${process.env.ICODE_UI_PORT ?? ports.ui}`
  const extensionsSummary = devOptions.extensionsDir ? `\n扩展目录: ${devOptions.extensionsDir}` : ''
  console.log(devLogText(`\n本地开发服务已启动\n客户端: ${uiUrl}\n服务端控制台: ${serverUrl}${extensionsSummary}\n\n示例源 H5: ${extensionSource.h5Source}\n示例源 MiniApp: ${extensionSource.miniAppSource}\n`, secrets))
} catch (error) {
  console.error(devLogText(error instanceof Error ? error.message : String(error), secrets))
  void shutdown(1)
}

installShutdownHandlers(() => shutdown())
