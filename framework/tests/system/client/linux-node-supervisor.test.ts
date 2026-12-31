// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createTarArchive as createTar } from '../../../shared/archive/safe-tar.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { assembleBootstrapApp } from '../../../../engineering/release/assemble-bootstrap.js'
import { installationPlanFixture } from '../../../../operations/tests/support/applications/deployment/installation-plan-fixture.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import type { ClientBootstrapPlan } from '../../../client/installation/contracts/install-plan.js'
import type { InstallationTarget } from '../../../client/updates/contracts/installation.js'
import { installArtifactRelease } from '../../../client/installation/src/install-plan.js'

const exec = promisify(execFile)
const image = 'codercom/code-server:4.145.2@sha256:09565f9e07f5624554e295e8bab0e2fec4a7c533eb3cff459ed6596a4d3d7c1c'
const installRoot = '/home/coder/teams-test'
const cli = '/home/coder/.local/bin/icode-teams'
const origin = 'http://127.0.0.1:46571'
const endpoint = '/fixture'
const node = endpoint + '/node-runtime/bin/node'

const controlSource = `
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
const fixture = new URL('./', import.meta.url)
const plan = JSON.parse(await readFile(new URL('plan.json', fixture)))
const targetPath = '/home/coder/node-e2e-target.json'
const json = (response, value) => {
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(value))
}
createServer(async (request, response) => {
  try {
    if (request.url.startsWith('/api/bootstrap/install-plan.json?')) {
      if (request.url.includes('&transport=1')) {
        const transport = { ...plan, bootstrapOnly: true, artifacts: [] }
        delete transport.planId
        json(response, { ...transport, planId: createHash('sha256').update(JSON.stringify(transport)).digest('hex') })
      } else json(response, plan)
      return
    }
    if (request.url === '/api/node/heartbeat' || request.url.startsWith('/api/node/update-')) {
      let data = ''
      for await (const part of request) data += part
      const input = JSON.parse(data)
      let target
      try { target = JSON.parse(await readFile(targetPath, 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      if (request.url === '/api/node/heartbeat') {
        const known = input.knownClientUpdateTarget
        const unchanged = Boolean(target && known && !known.refreshUrls && known.id === target.id && known.revision === target.revision)
        const report = input.clientUpdateReport
        json(response, { desired: [], operations: [], recoveryOperations: [],
          ...(target && !unchanged ? { clientUpdateTarget: target } : {}),
          ...(unchanged ? { clientUpdateTargetUnchanged: { id: target.id, revision: target.revision } } : {}),
          ...(report ? { acknowledgedClientUpdateReport: { targetId: report.targetId, revision: report.revision } } : {}) })
      } else if (request.url === '/api/node/update-heartbeat') {
        const known = input.knownTarget
        const unchanged = Boolean(target && known && !known.refreshUrls && known.id === target.id && known.revision === target.revision)
        json(response, { ...(target && !unchanged ? { target } : {}), ...(unchanged ? { targetUnchanged: { id: target.id, revision: target.revision } } : {}), ...(input.report ? { acknowledged: input.report } : {}) })
      } else if (request.url === '/api/node/update-authorize' && target?.id === input.targetId && target.revision === input.revision) {
        json(response, { ...input, expiresAt: new Date(Date.now() + 60_000).toISOString() })
      } else response.writeHead(409).end()
      return
    }
    const match = /^\\/client-artifacts\\/sha256\\/([a-f0-9]{64})$/.exec(request.url)
    if (match) {
      response.end(await readFile(new URL('blobs/' + match[1], fixture)))
      return
    }
    response.writeHead(404).end()
  } catch (error) {
    response.writeHead(500).end(String(error))
  }
}).listen(46571, '127.0.0.1')
`

async function fixture(workspace: string) {
  const dist = join(workspace, 'dist')
  await cp('dist/components', join(dist, 'components'), { recursive: true })
  await cp('dist/platform', join(dist, 'platform'), { recursive: true })
  const bom = JSON.parse(await readFile(join(dist, 'platform/bom.json'), 'utf8')) as { version: string }
  const daemon = join(dist, 'components/client-daemon/artifact.json')
  const artifact = JSON.parse(await readFile(daemon, 'utf8')) as { files: Record<string, string> }
  const detached = `require('node:fs').writeFileSync(process.env.ICODE_INSTALL_ROOT + '/detached.pid', String(process.pid)); setInterval(() => {}, 1000)`
  const intermediate = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(detached)}], { detached: true, stdio: 'ignore' }).unref()`
  const suffix = `\n;(await import("node:child_process")).spawn(process.execPath, ["-e", ${JSON.stringify(intermediate)}], {detached:true,stdio:"ignore"}).unref();\n`
  artifact.files['daemon/index.js'] = Buffer.concat([Buffer.from(artifact.files['daemon/index.js']!, 'base64'), Buffer.from(suffix)]).toString('base64')
  await writeFile(daemon, JSON.stringify(artifact))

  const app = join(workspace, 'app')
  const assembled = await assembleBootstrapApp(dist, app, bom.version)
  await createTar({ file: join(workspace, 'app.tar.gz'), cwd: app, gzip: true }, assembled.files.map(name => 'dist/' + name))
  await mkdir(join(workspace, 'node-runtime/bin'), { recursive: true })
  await cp(process.execPath, join(workspace, 'node-runtime/bin/node'))
  await createTar({ file: join(workspace, 'runtime.tar.gz'), cwd: workspace, gzip: true }, ['node-runtime'])
  const { blobs, plan } = await installationPlanFixture(workspace, dist, bom.version, [], { appArchive: 'app.tar.gz' })
  await mkdir(join(workspace, 'blobs'))
  await Promise.all([...blobs].map(([digest, bytes]) => writeFile(join(workspace, 'blobs', digest), bytes)))
  const baseline = plan(origin, 'prod') as ClientBootstrapPlan
  await writeFile(join(workspace, 'plan.json'), JSON.stringify(baseline))
  await writeFile(join(workspace, 'control.mjs'), controlSource)
  await cp(resolve('framework/client/installation/src/install.sh'), join(workspace, 'install.sh'))
  return baseline
}

async function updateTarget(workspace: string, plan: ClientBootstrapPlan, revision: number, broken = false): Promise<InstallationTarget> {
  const old = plan.artifacts.find(item => item.componentId === 'client-web-gateway')!
  const artifact = JSON.parse(await readFile(join(workspace, 'blobs', old.sha256), 'utf8')) as {
    files: Record<string, string>, version: string, clientUpdateProtocol: 1
  }
  const [major, minor, patch] = artifact.version.split(/[.-]/)
  artifact.version = [major, minor, Number(patch) + revision].join('.')
  if (broken) artifact.files['ui/server.js'] = Buffer.from('setInterval(() => {}, 1000)').toString('base64')
  const bytes = Buffer.from(JSON.stringify(artifact))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await writeFile(join(workspace, 'blobs', sha256), bytes)
  const release = { ...installArtifactRelease({ ...old, publisher: 'icode-teams-official', version: artifact.version,
    sha256, size: bytes.length, url: origin + '/client-artifacts/sha256/' + sha256 }), clientUpdateProtocol: artifact.clientUpdateProtocol }
  const program = plan.artifacts.find(item => item.componentId === 'client-installer')!
  const installArtifact = JSON.parse(await readFile(join(workspace, 'blobs', program.sha256), 'utf8')) as { clientUpdateProtocol: 1 }
  const executor = { ...installArtifactRelease({ ...program, publisher: 'icode-teams-official' }), clientUpdateProtocol: installArtifact.clientUpdateProtocol }
  return { id: createHash('sha256').update(randomUUID()).digest('hex'), revision, nodeId: 'node-webide-e2e', releases: [release], executor,
    artifactUrls: { [release.sha256]: release.artifact, [executor.sha256]: executor.artifact } }
}

flowTest('A stock Linux WebIDE installs and manages Teams as an ordinary user without system services or unzip', {
  category: 'business', timeout: 360_000, skip: (process.platform !== 'linux' || process.arch !== 'x64') && 'requires Docker on Linux x64',
}, async flow => {
  const workspace = await mkdtemp(join(tmpdir(), 'icode-node-supervisor-e2e-'))
  const name = 'icode-webide-e2e-' + randomUUID().slice(0, 12)
  const evidence = join(workspace, 'evidence')
  const call = (...args: string[]) => exec('docker', args, { timeout: 140_000, maxBuffer: 2 * 1024 * 1024 })
  const shell = (code: string) => call('exec', name, 'sh', '-ec', code)
  const command = (...args: string[]) => call('exec', name, cli, ...args)
  let started = false
  let passed = false
  try {
    const baseline = await fixture(workspace)
    const success = await updateTarget(workspace, baseline, 1)
    const rejected = await updateTarget(workspace, baseline, 2, true)
    const interrupted = await updateTarget(workspace, baseline, 3, true)
    const evaluate = (script: string, ...args: string[]) => call('exec', name, node, '-e', script, ...args)
    const findProcess = async (entry: string, id = '') => (await evaluate(`
      const fs = require('node:fs')
      for (const pid of fs.readdirSync('/proc')) {
        if (!/^\\d+$/.test(pid)) continue
        let args
        try { args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0') }
        catch (error) { if (['ENOENT','EPERM','EACCES'].includes(error.code)) continue; throw error }
        if (args[1]?.endsWith(process.argv[1]) && (!process.argv[2] || args.includes(process.argv[2]))) {
          console.log(pid)
          break
        }
      }
    `, entry, id)).stdout.trim()
    const offer = (target: InstallationTarget) => evaluate('require("node:fs").writeFileSync("/home/coder/node-e2e-target.json", process.argv[1])', JSON.stringify(target))
    const recordPath = (target: InstallationTarget) => installRoot + '/installation/transactions/' + target.id + '/record.json'
    const record = async (target: InstallationTarget) => JSON.parse((await call('exec', name, 'cat', recordPath(target))).stdout) as { phase: string, error?: string }
    const waitForPhase = async (target: InstallationTarget, phase: string) => {
      const deadline = Date.now() + 90_000
      let latest: { phase: string, step?: string, error?: string, recoveryError?: string } | undefined
      while (Date.now() < deadline) {
        const output = await shell(`if [ -f '${recordPath(target)}' ]; then cat '${recordPath(target)}'; fi`)
        if (output.stdout) {
          const { phase: observed, step, error, recoveryError } = JSON.parse(output.stdout)
          latest = { phase: observed, step, error, recoveryError }
          if (observed === phase) return
          if (['applied', 'rolled-back', 'failed', 'cancelled', 'repair-required'].includes(observed)) break
        }
        await delay(100)
      }
      throw new Error(`did not see ${phase} for ${target.id}: ${JSON.stringify(latest)}`)
    }
    await exec('chmod', ['0755', workspace])
    await call('create', '--name', name, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--env', 'ICODE_HEARTBEAT_MS=250',
      '--mount', `type=bind,source=${workspace},target=${endpoint},readonly`, '--entrypoint', 'sh', image, '-c', 'exec sleep infinity')
    started = true
    await call('start', name)
    await call('exec', '-d', name, node, endpoint + '/control.mjs')
    await flow.precondition('stock unprivileged WebIDE with the isolated fixture server', async (check: Assertions) => {
      await check.doesNotReject(shell('test "$(id -u)" = 1000; ! command -v unzip; ! command -v systemctl; command -v curl; command -v tar'))
      await check.doesNotReject(shell(`for try in 1 2 3 4 5; do curl -fsS '${origin}/api/bootstrap/install-plan.json?platform=linux-x64' >/dev/null && exit 0; sleep 1; done; exit 1`))
    })
    const trace = processTrace(flow, evidence, { name: 'client.install', componentId: 'installer', terminal: 'ok',
      checkpoints: { complete: { event: 'operation.completed', attributes: { name: 'client.install' } } } })
    await trace.operation.checkpoint('complete', async (check: Assertions) => {
      await check.doesNotReject(call('exec', '-e', `ICODE_INSTALL_TRACEPARENT=${trace.env.ICODE_INSTALL_TRACEPARENT}`, name,
        'sh', endpoint + '/install.sh', '--root', installRoot, '--server', origin, '--service-manager', 'node'))
      await mkdir(join(evidence, 'logs'), { recursive: true })
      await call('cp', `${name}:${installRoot}/logs/operations`, join(evidence, 'logs/operations'))
      await trace.collect()
      const active = JSON.parse((await command('status', '--json')).stdout)
      check.equal(active.healthy, true)
      const pid = (await shell(`cat '${installRoot}/detached.pid'`)).stdout.trim()
      check.match(pid, /^[0-9]+$/)
      await check.doesNotReject(shell(`kill -0 ${pid}`))
      const lockOwner = `cat '${installRoot}/installation/supervisor/daemon.json'`
      const before = (await shell(lockOwner)).stdout
      await check.doesNotReject(command('start'))
      check.equal((await shell(lockOwner)).stdout, before, 'repeated start retains its runner')
      const managerPid = await findProcess('/deploy/user-supervisor.js')
      check.match(managerPid, /^[0-9]+$/)
      await check.doesNotReject(shell(`kill -HUP ${managerPid}`))
      await check.doesNotReject(command('status'))
      await shell(`printf '%s\n' '#!/bin/sh' 'printf "%s" "$1" >/home/coder/last-opened-url' >/home/coder/.local/bin/xdg-open
        chmod 700 /home/coder/.local/bin/xdg-open
        PATH=/home/coder/.local/bin:$PATH '${cli}'`)
      check.equal((await shell('cat /home/coder/last-opened-url')).stdout, 'http://127.0.0.1:45833/')
      await check.doesNotReject(command('stop'))
      await check.rejects(shell(`kill -0 ${pid}`))
      await shell(`kill -KILL ${managerPid}`)
      const status = (await command('status', '--json').catch(error => {
        if (error.code !== 1) throw error
        return error as { stdout: string }
      })).stdout
      check.equal(JSON.parse(status).healthy, false)
      check.equal(await findProcess('/deploy/user-supervisor.js'), '')
      await check.rejects(shell('test -e /run/systemd/private'))
      await call('exec', '-d', name, node, '-e', `require('node:net').createServer(socket => socket.destroy()).listen(45833,'127.0.0.1', () =>
        require('node:fs').writeFileSync('/home/coder/port-holder.pid', String(process.pid)))`)
      await shell('for attempt in 1 2 3 4 5; do if [ -s /home/coder/port-holder.pid ]; then exit 0; fi; sleep 1; done; exit 1')
      await check.rejects(command('start'), /partially running/)
      await shell('kill -TERM "$(cat /home/coder/port-holder.pid)"')
      await shell(`printf retained > '${installRoot}/state/node-e2e-user-data'`)
      await evaluate(`const fs=require('node:fs'), file=process.argv[1]; const contents=fs.readFileSync(file,'utf8').split('\\n')
        .filter(line=>line&&!line.startsWith('ICODE_PENDING_NODE_'));
        contents.push('ICODE_NODE_ID=node-webide-e2e','ICODE_NODE_CREDENTIAL=isolated-test-device');
        fs.writeFileSync(file+'.fixture',contents.join('\\n')+'\\n',{mode:0o600,flush:true});fs.renameSync(file+'.fixture',file)`,
      installRoot + '/state/client.env')
      await check.doesNotReject(command('start'))
      const previousWorker = (await shell(`cat '${installRoot}/detached.pid'`)).stdout.trim()
      check.match(previousWorker, /^[0-9]+$/)
      await offer(success)
      await waitForPhase(success, 'prepared')
      const restart = await evaluate(`const fs=require('node:fs'); const env=fs.readFileSync(process.argv[1],'utf8')
        const credential=env.match(/^ICODE_LOCAL_CREDENTIAL=(.+)$/m)[1];
        fetch('http://127.0.0.1:45831/api/updates/restart',{method:'POST',
          headers:{ authorization:'Bearer '+credential, 'content-type':'application/json' },
          body:JSON.stringify({targetId:process.argv[2]})}).then(response=>console.log(response.status))`,
      installRoot + '/state/client.env', success.id)
      check.equal(restart.stdout.trim(), '202')
      await waitForPhase(success, 'applied')
      await check.rejects(shell(`kill -0 ${previousWorker}`))
      await offer(rejected)
      const rollback = check.rejects(command('restart'), /rolled-back/)
      await waitForPhase(rejected, 'verifying')
      const installerPid = await findProcess('/deploy/client-update.js', rejected.id)
      check.match(installerPid, /^[0-9]+$/)
      await shell(`kill -HUP ${installerPid}`)
      await rollback
      check.match((await shell(`cat '${installRoot}/installation/jobs/${rejected.id}.log'`)).stdout, /Local installer job received SIGHUP/)
      check.equal((await record(rejected)).phase, 'rolled-back')
      check.equal(JSON.parse((await command('status', '--json')).stdout).healthy, true)

      await offer(interrupted)
      await call('exec', '-d', name, 'sh', '-c', `'${cli}' restart >/home/coder/interrupted-start.log 2>&1`)
      await waitForPhase(interrupted, 'verifying')
      await call('kill', '--signal', 'KILL', name)
      await call('start', name)
      await check.doesNotReject(command('start'))
      check.equal((await record(interrupted)).phase, 'rolled-back')
      check.equal(JSON.parse((await command('status', '--json')).stdout).healthy, true)
      check.equal((await shell(`cat '${installRoot}/state/node-e2e-user-data'`)).stdout, 'retained')
      await check.doesNotReject(call('exec', name, 'sh', installRoot + '/app/dist/deploy/uninstall.sh', '--root', installRoot))
      check.equal((await shell(`cat '${installRoot}/state/node-e2e-user-data'`)).stdout, 'retained')
    })
    passed = true
  } finally {
    if (started) {
      if (!passed) {
        await mkdir(join(evidence, 'logs'), { recursive: true })
        await call('exec', name, 'sh', '-c', `for f in '${installRoot}'/installation/supervisor/*.log '${installRoot}'/installation/jobs/*.log '${installRoot}'/logs/runner-*/current.jsonl '${installRoot}'/logs/client-*/current.jsonl '${installRoot}'/state/runner-events/*.ndjson /home/coder/interrupted-start.log; do if [ -f "$f" ]; then echo "=== $f ==="; tail -40 "$f"; fi; done; echo "=== ps ==="; ps -ef || true`)
          .then(output => process.stderr.write(output.stdout))
      }
      await call('rm', '-f', name)
    }
    await rm(workspace, { recursive: true, force: true })
  }
})
