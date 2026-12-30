// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeLocal } from '../../../../observability/telemetry/src/observe-local.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { hostname, platform } from 'node:os'
import { open, readFile, rename, rm } from 'node:fs/promises'
import { clientPaths } from '../../application/src/paths.js'
import { accountOAuthCallbackPort, accountOAuthCallbackPortKey } from '../../../shared/plugin-contracts/account-oauth.js'

const { installRoot, dataDir } = clientPaths()

await observeLocal(installRoot ?? dataDir, 'client.bootstrap.configuration', {}, async operation => {

const serverUrl = (process.env.ICODE_SERVER_URL ?? 'http://127.0.0.1:45830').replace(/\/$/, '')
const businessUrl = (process.env.ICODE_BUSINESS_URL ?? serverUrl).replace(/\/$/, '')
const profile = process.env.ICODE_PROFILE ?? 'prod'
if (!['prod', 'test'].includes(profile)) throw new Error('ICODE_PROFILE must be prod or test')
const corePort = process.env.ICODE_CORE_PORT ?? '45831'
const daemonPort = process.env.ICODE_DAEMON_PORT ?? '45832'
const uiPort = process.env.ICODE_UI_PORT ?? '45833'
const output = process.argv[process.argv.indexOf('--output') + 1]
if (!output || process.argv.indexOf('--output') < 0) throw new Error('usage: bootstrap-client --output <path>')
const saved: Record<string, string> = Object.create(null)
try {
  for (const line of (await readFile(output, 'utf8')).split(/\r?\n/)) {
    if (!line) continue
    const separator = line.indexOf('=')
    const key = line.slice(0, separator)
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(saved, key)) throw new Error('invalid or duplicate client environment entry')
    saved[key] = line.slice(separator + 1)
  }
  const registered = Boolean(saved.ICODE_NODE_ID || saved.ICODE_NODE_CREDENTIAL)
  const pending = Boolean(saved.ICODE_PENDING_NODE_ID || saved.ICODE_PENDING_NODE_CREDENTIAL)
  if (!saved.ICODE_LOCAL_CREDENTIAL || registered && (!saved.ICODE_NODE_ID || !saved.ICODE_NODE_CREDENTIAL)
    || pending && (!saved.ICODE_PENDING_NODE_ID || !saved.ICODE_PENDING_NODE_CREDENTIAL) || registered === pending) throw new Error('existing client environment has incomplete credentials')
  if (saved.ICODE_SERVER_URL !== serverUrl) throw new Error('existing client environment belongs to another server')
  if ((saved.ICODE_PROFILE ?? 'prod') !== profile) throw new Error('existing client environment belongs to another profile')
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}
const intentFile = `${output}.enrollment.json`
try {
  await readFile(intentFile, 'utf8')
  throw new Error('legacy pending enrollment must be resolved before installing this client version')
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}
const registered = saved.ICODE_NODE_ID ? { nodeId: saved.ICODE_NODE_ID, credential: saved.ICODE_NODE_CREDENTIAL } : undefined
const callbackPort = accountOAuthCallbackPort(saved[accountOAuthCallbackPortKey] ?? process.env[accountOAuthCallbackPortKey]
  ?? (platform() === 'linux' && profile === 'prod' ? '38443' : undefined), {
  ICODE_CORE_PORT: corePort, ICODE_DAEMON_PORT: daemonPort, ICODE_UI_PORT: uiPort,
})
const pending = saved.ICODE_PENDING_NODE_ID ? { nodeId: saved.ICODE_PENDING_NODE_ID, credential: saved.ICODE_PENDING_NODE_CREDENTIAL }
  : { nodeId: randomUUID(), credential: randomBytes(32).toString('base64url') }
const values = {
  ...saved,
  ICODE_PROFILE: profile,
  ...(process.env.ICODE_INSTALL_INSTANCE ? { ICODE_INSTALL_INSTANCE: process.env.ICODE_INSTALL_INSTANCE } : {}),
  ICODE_SERVER_URL: serverUrl,
  ICODE_BUSINESS_URL: saved.ICODE_BUSINESS_URL ?? businessUrl,
  ...(registered ? { ICODE_NODE_ID: registered.nodeId, ICODE_NODE_CREDENTIAL: registered.credential }
    : { ICODE_PENDING_NODE_ID: pending.nodeId, ICODE_PENDING_NODE_CREDENTIAL: pending.credential }),
  ICODE_NODE_HOSTNAME: saved.ICODE_NODE_HOSTNAME ?? process.env.ICODE_NODE_HOSTNAME ?? hostname(),
  ICODE_NODE_PLATFORM: saved.ICODE_NODE_PLATFORM ?? platform(),
  ICODE_LOCAL_CREDENTIAL: saved.ICODE_LOCAL_CREDENTIAL ?? randomBytes(32).toString('base64url'),
  ICODE_DATA_DIR: dataDir,
  ICODE_CORE_PORT: corePort,
  ICODE_DAEMON_PORT: daemonPort,
  ICODE_UI_PORT: uiPort,
  ...(callbackPort === undefined ? {} : { [accountOAuthCallbackPortKey]: String(callbackPort) }),
  ICODE_CORE_URL: `http://127.0.0.1:${corePort}`,
  ICODE_DAEMON_URL: `http://127.0.0.1:${daemonPort}`,
  ICODE_COMPONENT_VERSION: process.env.ICODE_COMPONENT_VERSION ?? 'bootstrap',
  ICODE_CORE_BOOTSTRAP_VERSION: process.env.ICODE_CORE_BOOTSTRAP_VERSION ?? 'bootstrap',
  ICODE_INSTALL_ROOT: installRoot ?? '',
}
if (Object.values(values).some(value => typeof value !== 'string' || /[\r\n\0]/.test(value))) throw new Error('client environment values must be single-line strings')
const temporary = `${output}.tmp-${randomBytes(8).toString('hex')}`
const handle = await open(temporary, 'wx', 0o600)
let committed = false
try {
  await handle.writeFile(Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n')
  await handle.sync()
  await handle.close()
  await rename(temporary, output)
  committed = true
} finally {
  await handle.close()
  await rm(temporary, { force: true })
  operation.event('client.bootstrap.configuration.candidate_removed', { committed })
}
operation.event('client.bootstrap.configuration.committed', { profile, registered: Boolean(registered), reused: Boolean(saved.ICODE_LOCAL_CREDENTIAL), corePort, daemonPort, uiPort })
console.log(JSON.stringify({ ok: true, nodeId: registered?.nodeId ?? pending.nodeId, registered: Boolean(registered), envFile: output }))

})
