// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, mkdir, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { singleAccountFixture } from '../../../../../engineering/testing/service-pg.js'
import { installServer } from '../../../../applications/deployment/install/server/install-server.js'
import { startClientUpdateRegistry } from '../../../support/applications/deployment/client-update-publication.js'

import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { controlCliProcess } from '../../../support/applications/deployment/control-cli-process.js'

const exec = promisify(execFile)
const delay = (milliseconds: number) => new Promise<void>(ready => setTimeout(ready, milliseconds))
async function until<T>(read: () => Promise<T | false | undefined>, description: string,
  timeout = Number(process.env.ICODE_SINGLE_HOST_STAGE_TIMEOUT_MS ?? 180_000)): Promise<T> {
  const deadline = Date.now() + timeout
  let cause: unknown
  while (Date.now() < deadline) {
    try { const value = await read(); if (value) return value } catch (error) { cause = error }
    await delay(500)
  }
  throw new Error(`deadline exceeded: ${description}`, { cause })
}

type HostId = 'control-host' | 'business-host'
type PublishedMember = { componentId: string; version: string; sha256: string; source: { commit: string } }

flowTest('single-host B1-S independently upgrades and rolls back real Control and Business processes', {
  category: 'business',
  caseId: 'dlv-deploy-single-host-release-acceptance',
  quality: {
    title: '单机服务端 Control 与 Business 独立升级回退真环境验收',
    summary: '在真实 Docker Compose 单机环境验证经 control-cli 独立升级与回退 Control 和 Business 宿主进程，另一进程零重启且真实账号数据完整保留。',
    domainKey: 'ops-deployment-devices',
    relatedDomainKeys: ['mod-ops-deployment', 'plat-service', 'plat-control'],
    flowRefs: [
      { flowKey: 'product-release-delivery', stepKey: 'server-upgrade' },
      { flowKey: 'product-release-delivery', stepKey: 'recovery-rollback' },
    ],
    actors: ['admin', 'system'],
    steps: [
      '使用真实冻结制品安装基线单机服务端并注册真实账号与启动 server-updater',
      '分别独立升级并回退 control-host 与 business-host，核验目标 PID/指针切换且对端进程 PID 未变',
      '验证每次宿主切换后真实业务账号登录持续有效并落盘操作追踪证据',
    ],
  },
  timeout: 900_000,
  skip: process.env.ICODE_RUN_SINGLE_HOST_SERVER_E2E !== 'true' && 'manual Linux process acceptance requires immutable published server artifacts and Docker',
}, async flow => {
  let records: TelemetryRecord[] = []
  const operation = flow.operation({ name: 'server.host.update', componentId: 'server-updater', terminal: 'ok', read: () => records,
    operationId: () => records.findLast(record => record.kind === 'event' && record.name === 'server.host.update.completed' && record.attributes?.updated === true)?.operationId,
    checkpoints: { completed: { event: 'server.host.update.completed', attributes: { updated: true } } } })
  await operation.checkpoint('completed', async (assert: Assertions) => {
    assert.equal(process.platform, 'linux')
    const input = resolve(process.env.ICODE_SINGLE_HOST_SERVER_INPUT ?? '')
    const evidenceFile = resolve(process.env.ICODE_SINGLE_HOST_SERVER_EVIDENCE ?? '')
    const updaterExecutable = resolve(process.env.ICODE_SINGLE_HOST_SERVER_UPDATER ?? '')
    const cliEntry = resolve(process.env.ICODE_SINGLE_HOST_SERVER_CLI ?? '')
    if (!process.env.ICODE_SINGLE_HOST_SERVER_INPUT || !process.env.ICODE_SINGLE_HOST_SERVER_EVIDENCE || !process.env.ICODE_SINGLE_HOST_SERVER_UPDATER || !process.env.ICODE_SINGLE_HOST_SERVER_CLI) {
      throw new Error('ICODE_SINGLE_HOST_SERVER_INPUT, ICODE_SINGLE_HOST_SERVER_EVIDENCE, ICODE_SINGLE_HOST_SERVER_UPDATER and ICODE_SINGLE_HOST_SERVER_CLI are required')
    }
    const baselineResult = JSON.parse(await readFile(join(input, 'baseline/release-result.json'), 'utf8'))
    const targetResult = JSON.parse(await readFile(join(input, 'target/release-result.json'), 'utf8'))
    const publication = JSON.parse(await readFile(join(input, 'ee04-ee05/transport.json'), 'utf8'))
    const members = (result: any) => Object.fromEntries((result.combination.members as PublishedMember[])
      .filter(item => ['control-host', 'business-host', 'server-install'].includes(item.componentId)).map(item => [item.componentId, item])) as Record<HostId | 'server-install', PublishedMember>
    const baseline = members(baselineResult), target = members(targetResult)
    for (const id of ['control-host', 'business-host'] as const) {
      assert.notEqual(target[id].sha256, baseline[id].sha256)
      assert.match(target[id].source.commit, /^[a-f0-9]{40}$/)
    }
    const storage = join(input, 'ee04-ee05/registry-storage')
    const serverPackage = join(storage, '@icode-teams/installation-server-install', `installation-server-install-${baseline['server-install'].version}.tgz`)
    const root = await mkdtemp(join(tmpdir(), 'icode-single-host-server-'))
    await chmod(root, 0o755)
    const payloadPackage = join(root, 'package'), payload = join(root, 'payload')
    await mkdir(payloadPackage)
    await exec('tar', ['-xzf', serverPackage, '-C', payloadPackage])
    await mkdir(payload)
    await exec('unzip', ['-q', join(payloadPackage, 'package/payload/server-install.zip'), '-d', payload])
    const metadata = JSON.parse(await readFile(join(payload, 'server-install.json'), 'utf8'))
    assert.equal(metadata.hosts.control.sha256, baseline['control-host'].sha256)
    assert.equal(metadata.hosts.business.sha256, baseline['business-host'].sha256)

    const project = `icode-b1s-${process.pid}-${randomBytes(3).toString('hex')}`
    const deploymentRoot = join(root, 'installation'), stateRoot = join(root, 'state')
    const systemdRoot = join(root, 'systemd'), secrets = join(root, 'secrets')
    const overlay = join(root, 'compose-overlay.yaml'), stackEnv = join(root, 'stack.env'), updaterLog = join(root, 'updater.log')
    const controlPort = Number(process.env.ICODE_SINGLE_HOST_CONTROL_PORT ?? 45930)
    const businessPort = Number(process.env.ICODE_SINGLE_HOST_BUSINESS_PORT ?? 45940)
    if (!process.env.ICODE_TEST_PG_URL?.trim()) throw new Error('ICODE_TEST_PG_URL must name the dedicated integration-test database')
    const fixture = await singleAccountFixture()
    const secret = randomBytes(32).toString('base64url'), callToken = randomBytes(32).toString('base64url')
    const adminPassword = randomBytes(24).toString('hex')
    await mkdir(secrets)
    for (const name of ['key', 'token']) await writeFile(join(secrets, name), secret, { mode: 0o600 })
    await exec('chown', ['1000:1000', join(secrets, 'key'), join(secrets, 'token')])
    await writeFile(overlay, `services:\n  control:\n    network_mode: host\n    ports: !reset []\n    environment:\n      ICODE_SERVER_PORT: \${ICODE_CONTROL_BIND_PORT}\n      ICODE_BUSINESS_URL: \${ICODE_BUSINESS_MANAGEMENT_URL}\n    healthcheck:\n      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:${controlPort}/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]\n  business:\n    network_mode: host\n    ports: !reset []\n    environment:\n      ICODE_BUSINESS_PORT: \${ICODE_BUSINESS_BIND_PORT}\n      ICODE_CONTROL_URL: \${ICODE_CONTROL_URL}\n    healthcheck:\n      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:${businessPort}/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]\n`)
    const config: Record<string, string> = {
      COMPOSE_PROJECT_NAME: project, ICODE_DEPLOYMENT_ENVIRONMENT: 'test', ICODE_STATE_ROOT: stateRoot,
      ICODE_DEPLOYMENT_ROOT: deploymentRoot, ICODE_RELEASE_ROOT: join(root, 'releases'), ICODE_ARTIFACT_ARCHIVE_ROOT_HOST: join(root, 'archive'),
      ICODE_ARTIFACT_ARCHIVE_ORIGIN: `http://127.0.0.1:${controlPort}`, ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE: join(secrets, 'key'),
      ICODE_NPM_TOKEN_FILE: join(secrets, 'token'), ICODE_NPM_REGISTRY: publication.registry, ICODE_NPM_CATALOG_VERSION: publication.catalogVersion,
      ICODE_BUSINESS_TOKEN: secret, ICODE_BUSINESS_CALL_TOKEN: callToken, ICODE_BUSINESS_AUTHORIZER: 'account-access-server',
      ICODE_HOST_TOKEN: secret, ICODE_ENROLLMENT_TOKEN: secret, ICODE_ADMIN_USERNAME: 'single-host-admin', ICODE_ADMIN_PASSWORD: adminPassword,
      ICODE_CONTROL_BIND_PORT: String(controlPort), ICODE_BUSINESS_BIND_PORT: String(businessPort), ICODE_CONTROL_URL: `http://127.0.0.1:${controlPort}`,
      ICODE_BUSINESS_HEALTH_URL: `http://127.0.0.1:${businessPort}/health`, ICODE_BUSINESS_MANAGEMENT_URL: `http://127.0.0.1:${businessPort}`,
      ICODE_CONTROL_MEMORY_LIMIT: '384m', ICODE_BUSINESS_MEMORY_LIMIT: '512m', ICODE_CHRYS_ARCHIVE_ORIGIN: 'https://archive.example.invalid',
      ICODE_CHRYS_ARCHIVE_SYNC_ENABLED: 'false', ICODE_CHRYS_SYNC_INTERVAL_MS: '900000', ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE: join(secrets, 'key'),
      ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: join(secrets, 'key'), ICODE_PG_URL: fixture.pg.url,
    }
    await writeFile(stackEnv, Object.entries(config).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
    const composeArgs = (args: string[]) => {
      if (args[0] !== 'compose') return args
      const command = args.findIndex(value => ['config', 'up', 'down', 'stop', 'ps', 'exec', 'restart', 'logs'].includes(value))
      if (command < 0) throw new Error(`unrecognized Docker Compose command: ${args.join(' ')}`)
      return [...args.slice(0, command), '-f', overlay, ...args.slice(command)]
    }
    const run = async (command: string, args: string[], cwd?: string, env = process.env) => {
      if (command === 'systemctl') return ''
      try {
        const result = await exec(command, command === 'docker' ? composeArgs(args) : args, { cwd, env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 })
        return result.stdout
      } catch (error) {
        if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
          await mkdir(dirname(evidenceFile), { recursive: true })
          for (const role of ['control', 'business']) {
            const log = await exec('docker', ['logs', '--tail', '300', `${project}-${role}-1`], { maxBuffer: 8 * 1024 * 1024 }).then(result => result.stdout + result.stderr, failure => String(failure))
            await writeFile(join(dirname(evidenceFile), `startup-${role}.log`), log)
          }
        }
        throw error
      }
    }
    const activeStackEnv = join(deploymentRoot, 'stack.env')
    const compose = (args: string[]) => run('docker', ['compose', '--env-file', activeStackEnv, '-f', join(deploymentRoot, 'current/compose.yaml'), ...args], root)
    const registry = await startClientUpdateRegistry(storage, publication.registry, { publish: false })
    let updater: ChildProcess | undefined
    let failure: unknown
    const evidence: any = { schema: 1, hostname: process.env.HOSTNAME, project, publication: {
      registry: publication.registry, catalogVersion: publication.catalogVersion, catalogRevision: publication.catalogRevision,
      baseline: Object.values(baseline).map(item => ({ componentId: item.componentId, version: item.version, sha256: item.sha256, commit: item.source.commit })),
      target: Object.values(target).map(item => ({ componentId: item.componentId, version: item.version, sha256: item.sha256, commit: item.source.commit })),
    }, operations: [] }
    try {
      const previousUmask = process.umask(0o022)
      try {
        await installServer({ environment: 'test', release: baseline['server-install'].version, payload, config: stackEnv, root: deploymentRoot,
          state: stateRoot, systemdDir: systemdRoot, skipPull: true }, run)
      } finally { process.umask(previousUmask) }
      const composeFile = join(deploymentRoot, 'current/compose.yaml')
      const docker = (await exec('which', ['docker'])).stdout.trim(), shim = join(root, 'bin')
      await mkdir(shim)
      const shimLog = join(dirname(evidenceFile), 'docker-shim.log')
      await writeFile(join(shim, 'docker'), `#!/usr/bin/env python3\nimport os,subprocess,sys\na=sys.argv[1:]\nif a and a[0]=='compose':\n i=next((i for i,v in enumerate(a) if v in {'config','up','down','stop','ps','exec','restart','logs'}),-1)\n if i<0: raise SystemExit('unknown compose command')\n a=a[:i]+['-f',${JSON.stringify(overlay)}]+a[i:]\nr=subprocess.run([${JSON.stringify(docker)}]+a,capture_output=True,text=True)\nwith open(${JSON.stringify(shimLog)},'a') as f: f.write('COMMAND '+repr(a)+'\\nEXIT '+str(r.returncode)+'\\n'+r.stdout+r.stderr+'\\n')\nsys.stdout.write(r.stdout);sys.stderr.write(r.stderr);raise SystemExit(r.returncode)\n`)
      await chmod(join(shim, 'docker'), 0o755)
      const updaterOutput = await import('node:fs').then(module => module.createWriteStream(updaterLog))
      await once(updaterOutput, 'open')
      updater = spawn(process.execPath, [updaterExecutable], { stdio: ['ignore', updaterOutput, updaterOutput], env: {
        ...process.env, ...config, ICODE_STACK_ENV: activeStackEnv, ICODE_COMPOSE_FILE: composeFile, ICODE_DEPLOYMENT_ROOT: deploymentRoot,
        ICODE_UPDATE_POLL_MS: '1000', ICODE_UPDATER_DIAGNOSTICS: 'detailed', PATH: `${shim}:${process.env.PATH}`,
      } })
      await until(async () => updater?.exitCode === null
        && (await readdir(join(deploymentRoot, 'logs/server-updater-operations'))).some(name => name.endsWith('.ndjson')), 'real updater process')
      const control = `http://127.0.0.1:${controlPort}`, business = `http://127.0.0.1:${businessPort}`
      const request = async <T>(origin: string, path: string, body?: unknown, token?: string): Promise<T> => {
        const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', headers: {
          'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
        }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000) })
        if (!response.ok) throw new Error(`HTTP ${response.status} ${path}: ${await response.text()}`)
        return await response.json() as T
      }
      const cliConfig = join(root, 'control-cli.json'), context = 'b1s-isolated'
      const cliCalls: Array<{ command: string; status: number }> = []
      const cli = async <T>(args: string[], password?: string) => {
        const result = await controlCliProcess<T>(cliEntry, cliConfig, args, password ? { password } : undefined)
        cliCalls.push({ command: args.slice(0, 2).join(' '), status: 0 })
        return result
      }
      await cli(['contexts', 'set', context, '--server', control, '--environment', 'test'])
      const login = () => cli(['auth', 'login', '--context', context, '--username', 'single-host-admin'], adminPassword)
      await login()
      evidence.cli = { entry: cliEntry, sha256: sha256(await readFile(cliEntry)), context, calls: cliCalls }
      const accountUsername = `b1s-owner-${project}`
      const account = await request<{ userId: string; accessToken: string }>(business, '/business/account-access-server/call', {
        input: { action: 'register', username: accountUsername, password: adminPassword },
      })
      assert.ok(account.userId)
      const accountLogin = () => request<{ userId: string }>(business, '/business/account-access-server/call', {
        input: { action: 'login', username: accountUsername, password: adminPassword },
      })
      const container = (role: 'control' | 'business') => `${project}-${role}-1`
      const snapshot = async () => ({
        control: { pid: Number((await run('docker', ['inspect', '--format', '{{.State.Pid}}', container('control')])).trim()),
          pointer: await readlink(join(deploymentRoot, 'components/control-host/current')),
          identity: await readFile(join(deploymentRoot, 'components/control-host/identity.env'), 'utf8') },
        business: { pid: Number((await run('docker', ['inspect', '--format', '{{.State.Pid}}', container('business')])).trim()),
          pointer: await readlink(join(deploymentRoot, 'components/business-host/current')),
          identity: await readFile(join(deploymentRoot, 'components/business-host/identity.env'), 'utf8'),
          runtime: await request<{ version: string; sha256: string }>(business, '/identity', undefined, secret) },
      })
      const executeDeployment = async (id: HostId, member: PublishedMember) => {
        await login()
        const before = await snapshot()
        const preview = await cli<StoredDeploymentPreview>(['deployments', 'preview', '--context', context, '--scope', 'server', '--targets', `${id}@${member.version}`])
        assert.deepEqual(preview.plan!.hosts.find(host => host.nodeId === 'server')!.components.filter(component => component.change).map(component => component.release.componentId), [id])
        await cli(['deployments', 'start', '--context', context, '--id', preview.id, '--policy', 'manual'])
        await until(async () => {
          await login()
          const current = await cli<{ executions: StoredDeploymentExecution[] }>(['deployments', 'list', '--context', context])
          return current.executions.find(item => item.requestId === preview.id)?.hosts.every(host => host.phase === 'ready')
        }, `${id} preparation`)
        await cli(['deployments', 'switch', '--context', context, '--id', preview.id])
        const execution = await until(async () => {
          await login()
          const current = await cli<{ executions: StoredDeploymentExecution[] }>(['deployments', 'list', '--context', context])
          const found = current.executions.find(item => item.requestId === preview.id)
          return found?.hosts.every(host => host.phase === 'completed') ? found : false
        }, `${id} completion`)
        await cli<StoredDeploymentExecution>(['deployments', 'wait', '--context', context, '--id', preview.id, '--timeout', '5'])
        const after = await snapshot()
        const selected = id === 'control-host' ? 'control' : 'business', other = selected === 'control' ? 'business' : 'control'
        assert.notEqual(after[selected].pid, before[selected].pid, `${id} must recreate its real process`)
        assert.equal(after[selected].pointer, `releases/${member.sha256}`)
        assert.equal(after[selected].identity, `ICODE_COMPONENT_VERSION=${member.version}\nICODE_COMPONENT_SHA256=${member.sha256}\n`)
        assert.equal(after[other].pid, before[other].pid, `${id} must not restart ${other}`)
        assert.equal(after[other].pointer, before[other].pointer)
        assert.equal(after[other].identity, before[other].identity)
        if (other === 'business') assert.deepEqual(after.business.runtime, before.business.runtime)
        assert.equal((await accountLogin()).userId, account.userId, 'real Business account data must survive every Host operation')
        evidence.operations.push({ componentId: id, target: { version: member.version, sha256: member.sha256 }, previewId: preview.id,
          changedPid: { before: before[selected].pid, after: after[selected].pid }, retained: { component: `${other}-host`, pid: after[other].pid,
            pointer: after[other].pointer, identity: after[other].identity }, accountUserId: account.userId,
          terminal: execution.hosts.map(host => ({ nodeId: host.nodeId, phase: host.phase })) })
      }
      await executeDeployment('control-host', target['control-host'])
      await executeDeployment('control-host', baseline['control-host'])
      await executeDeployment('business-host', target['business-host'])
      await executeDeployment('business-host', baseline['business-host'])
      records = (await Promise.all((await readdir(join(deploymentRoot, 'logs/server-updater-operations'))).filter(name => name.endsWith('.ndjson')).map(async name =>
        (await readFile(join(deploymentRoot, 'logs/server-updater-operations', name), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
      const final = await snapshot()
      assert.equal(final.control.pointer, `releases/${baseline['control-host'].sha256}`)
      assert.equal(final.business.pointer, `releases/${baseline['business-host'].sha256}`)
      evidence.final = final
      evidence.updater = { pid: updater.pid, command: [process.execPath, updaterExecutable], sha256: sha256(await readFile(updaterExecutable)) }
      await writeFile(evidenceFile, JSON.stringify(evidence, null, 2))
    } catch (error) { failure = error; throw error } finally {
      const errors: unknown[] = []
      if (updater?.exitCode === null) {
        const exited = once(updater, 'exit'); updater.kill('SIGTERM'); await Promise.race([exited, delay(10_000)])
        if (updater.exitCode === null) { updater.kill('SIGKILL'); await exited }
      }
      try { await compose(['down', '--volumes', '--remove-orphans']) } catch (error) { errors.push(error) }
      try { await fixture.close() } catch (error) { errors.push(error) }
      try { await registry.close() } catch (error) { errors.push(error) }
      if (process.env.ICODE_SINGLE_HOST_KEEP_WORK !== 'true') await rm(root, { recursive: true, force: true })
      if (errors.length) throw new AggregateError(failure ? [failure, ...errors] : errors, 'single-host B1-S cleanup failed')
    }
  })
})
