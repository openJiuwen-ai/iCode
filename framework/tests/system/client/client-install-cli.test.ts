// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { clientPlatformIds, clientPlatformFiles } from '../../../../engineering/release/contracts/client-platform.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'

import { build } from 'esbuild'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { within } from '../../../shared/deadline/deadline.js'
import type { ClientInstallPlan } from '../../../client/installation/contracts/install-plan.js'
const exec = promisify(execFile)

flowTest('bundled install CLI downloads a fixed plan without executing imported assembly commands', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundled-install-'))
  const traced = processTrace(flow, root, { name: 'client.installation.download', terminal: 'ok', checkpoints: {
    downloaded: { event: 'client.installation.download.verified', attributes: { artifacts: 7, blobs: 1 } },
  }, parentOperations: [{ name: 'client.install.cli', componentId: 'cli' }] })
  const bytes = Buffer.from('verified download fixture'), digest = sha256(bytes)
  let requests = 0
  let failing = false
  const server = createServer((_request, response) => { requests++; if (failing) response.statusCode = 503; response.end(bytes) })
  await traced.operation.checkpoint('downloaded', async (assert: Assertions) => {
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const cli = join(root, 'client-install.mjs')
    await build({ entryPoints: ['framework/client/installation/src/client-install-cli.ts'], outfile: cli, bundle: true, platform: 'node', format: 'esm', target: 'node22',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
    const descriptor = { url: `http://127.0.0.1:${port}/artifact?signature=secret-signature&token=private-token`, size: bytes.length, sha256: digest }
    const content = {
      schemaVersion: 2, environment: 'test', platform: `${process.platform}-${process.arch}`, version: '1.0.0',
      artifacts: [...clientPlatformIds, 'chrys-engine'].map(componentId => ({ componentId, version: '1.0.0', type: componentId === 'chrys-engine' ? 'runtime' : 'platform', dependencies: [], ...descriptor })),
      transport: { app: { fileName: 'app.zip', ...descriptor }, node: { fileName: 'runtime.tar.gz', version: process.versions.node, ...descriptor } },
    }
    const plan = join(root, 'plan.json'), downloads = join(root, 'downloads')
    await writeFile(plan, JSON.stringify({ ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }))
    const output = await exec(process.execPath, [cli, 'download', plan, downloads], { env: { ...traced.env, ICODE_PROFILE: 'test' }, timeout: 15_000 })
    await traced.collect()
    assert.deepEqual(await readFile(join(downloads, digest)), bytes)
    assert.equal(requests, 1)
    let position = -1
    for (const [index, id] of [...clientPlatformIds, 'chrys-engine'].entries()) {
      const next = output.stderr.indexOf(`Artifact ${index + 1}/7: ${id}`)
      assert.ok(next > position); position = next
    }
    assert.doesNotMatch(output.stdout + output.stderr, /secret-signature|private-token|https?:\/\//)
    failing = true
    await rm(downloads, { recursive: true })
    await assert.rejects(exec(process.execPath, [cli, 'download', plan, downloads], { env: { ...process.env, ICODE_PROFILE: 'test' }, timeout: 5000 }), error => {
      const result = error as { code: number; stderr: string }
      assert.equal(result.code, 1)
      assert.match(result.stderr, /Failed: Artifact 1\/7: client-daemon[\s\S]*install download failed: client-daemon \(503\)/)
      assert.doesNotMatch(result.stderr, /secret-signature|private-token|https?:\/\//)
      return true
    })
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
  })
})

import { InstallProgress } from '../../../client/installation/src/client-install.js'
flowTest('installation heartbeat follows stage ownership and stops on success and failure', { category: 'business' }, async (flow, t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const root = await mkdtemp(join(tmpdir(), 'icode-install-progress-'))
  const lines: string[] = []
  const progress = new InstallProgress(line => lines.push(line), 15_000, root)
  try { for (const fail of [false, true]) {
    const traced = processTrace(flow, root, { name: 'client.install.progress', terminal: fail ? 'error' : 'ok', checkpoints: { result: { event: fail ? 'operation.failed' : 'client.install.progress.completed', attributes: fail ? { name: 'client.install.progress' } : { stage: 'Prepare client runtime directory' } } } })
    await traced.operation.checkpoint('result', async (checkpoint: Assertions) => {
    const original = new Error('original Chrys failure')
    const prior = process.env.ICODE_INSTALL_TRACEPARENT
    process.env.ICODE_INSTALL_TRACEPARENT = traced.env.ICODE_INSTALL_TRACEPARENT
    const operation = progress.run('Prepare client runtime directory', async reporter => {
      reporter.start('Initialize Chrys — first installation may take a few minutes')
      t.mock.timers.tick(30_000)
      checkpoint.match(lines.at(-1)!, /Initialize Chrys.*still running \(elapsed \d+s\)/)
      if (fail) throw original
      reporter.start('Install default business plugins')
      t.mock.timers.tick(15_000)
      checkpoint.match(lines.at(-1)!, /Install default business plugins.*still running/)
    })
    if (fail) await checkpoint.rejects(operation, error => error === original)
    else await operation
    const count = lines.length
    t.mock.timers.tick(60_000)
    checkpoint.equal(lines.length, count, 'no heartbeat survives completion or failure')
    await traced.collect()
    if (prior === undefined) delete process.env.ICODE_INSTALL_TRACEPARENT; else process.env.ICODE_INSTALL_TRACEPARENT = prior
    if (fail) checkpoint.match(lines.at(-1)!, /Failed: Initialize Chrys/)
    })
  } } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native entry points hand off stages in execution order without exposing runtime version', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  for (const file of ['framework/client/installation/src/install.sh', 'framework/client/installation/src/install.ps1']) {
    const source = await readFile(file, 'utf8')
    let previous = -1
    for (const stage of [file.endsWith('.ps1') ? 'Get verified installer transport' : 'Get installation plan', 'Download and verify client base and artifacts', 'Install and verify client', file.endsWith('.ps1') ? 'iCode Teams installed:' : 'Installation complete']) {
      const position = source.indexOf(stage)
      checkpoint.ok(position > previous, `${file}: ${stage}`)
      previous = position
    }
    checkpoint.match(source, /--version (?:>\/dev\/null|\| Out-Null)/)
    checkpoint.match(source, /client-install\.js[^\n]+ full /)
    if (file.endsWith('.ps1')) {
      const tls = source.indexOf('[Net.ServicePointManager]::SecurityProtocol')
      checkpoint.ok(tls >= 0 && tls < source.indexOf('Invoke-WebRequest'), `${file}: TLS 1.2 is enabled before the first web request`)
    }
  }
})

flowTest('POSIX heartbeat stops before success, failure and signal cleanup without changing exit status', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const source = await readFile('framework/client/installation/src/install.sh', 'utf8')
  const helpers = source.slice(source.indexOf('progress_pid='), source.indexOf('trap cleanup EXIT'))
  const root = await mkdtemp(join(tmpdir(), 'icode-progress-shell-'))
  try {
    for (const code of [0, 23, 143]) {
      const traced = processTrace(flow, root, { name: 'client.install', componentId: 'installer', terminal: code ? 'error' : 'ok', checkpoints: { result: { event: code ? 'operation.failed' : 'operation.completed', attributes: { name: 'client.install' } } } })
      await traced.operation.checkpoint('result', async (checkpoint: Assertions) => {
      const nativeTrace = source.slice(source.indexOf('trace_enabled=false'), source.indexOf('trace_begin client.install'))
      const script = `${nativeTrace}\nroot="$1"\nprofile=test\ntrace_begin client.install\n${helpers.replace('sleep 15', 'sleep 0.02')}\nlock="$1/lock"\nexec 8>"$1/shared"\nexec 9>"$1/management"\ntrap cleanup EXIT\ntrap 'exit 143' TERM\nprogress_start 'Fixture slow step'\nsleep 0.08\n${code === 143 ? 'kill -TERM $$' : `exit ${code}`}\n`
      const result = await exec('sh', ['-c', script, 'sh', root], { timeout: 3000, env: traced.env }).then(value => ({ ...value, code: 0 }), error => error as { stdout: string; stderr: string; code: number })
      await traced.collect()
      checkpoint.equal(result.code, code)
      checkpoint.match(result.stderr, /Fixture slow step: still running \(elapsed \d+s\)/)
      })
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const boundary of ['fork', 'wait'] as const) flowTest(`POSIX heartbeat reaps its sleeper when stopped at the ${boundary} boundary`, { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const source = await readFile('framework/client/installation/src/install.sh', 'utf8')
  const nativeTrace = source.slice(source.indexOf('trace_enabled=false'), source.indexOf('trace_begin client.install'))
  const helpers = source.slice(source.indexOf('progress_pid='), source.indexOf('trap cleanup EXIT'))
  const root = await mkdtemp(join(tmpdir(), 'icode-progress-fork-'))
  let interrupted = helpers.replace('sleep 15 & sleeper=$!', `sleep 15 &\n    printf '%s' "$!" > "$2/sleeper"\n    ${boundary === 'fork' ? `sh -c 'kill -TERM "$PPID"'` : ''}\n    sleeper=$!`)
  if (boundary === 'wait') interrupted = interrupted.replace('wait "$sleeper"', `sh -c 'kill -TERM "$PPID"'\n        wait "$sleeper"`)
  try {
    const traced = processTrace(flow, root, { name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: { stopped: { event: 'client.install.progress.stopped' } } })
    await traced.operation.checkpoint('stopped', async (assert: Assertions) => {
    assert.notEqual(interrupted, helpers)
    const result = await exec('sh', ['-c', `${nativeTrace}\nroot="$1"\nprofile=test\ntrace_begin client.install\n${interrupted}\nprogress_start 'Interrupted fork' "$1"\nwait "$progress_pid"\nprogress_pid=\ntrace_event client.install.progress.stopped\ntrace_end 0\nprintf 'released\\n'\n`, 'sh', root], { timeout: 3000, env: traced.env })
    await traced.collect()
    assert.equal(result.stdout, 'released\n')
    assert.match(result.stderr, /Interrupted fork/)
    const sleeper = Number(await readFile(join(root, 'sleeper'), 'utf8'))
    assert.throws(() => process.kill(sleeper, 0), { code: 'ESRCH' }, 'the sleeper must be reaped before reporting completion')
    })
  } finally {
    const pid = await readFile(join(root, 'sleeper'), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '' })
    if (pid) try { process.kill(Number(pid), 'SIGTERM') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('POSIX rapid progress stages cannot inherit and lose the installer stop signal', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const source = await readFile('framework/client/installation/src/install.sh', 'utf8')
  const nativeTrace = source.slice(source.indexOf('trace_enabled=false'), source.indexOf('trace_begin client.install'))
  const helpers = source.slice(source.indexOf('progress_pid='), source.indexOf('trap cleanup EXIT'))
  const root = await mkdtemp(join(tmpdir(), 'icode-progress-startup-'))
  const tracked = helpers.replace('sleep 15 & sleeper=$!', 'sleep 15 & sleeper=$!; printf "%s" "$sleeper" > "$2/sleeper"')
  const traced = processTrace(flow, root, { name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: { stopped: { event: 'client.install.progress.stopped' } } })
  const running = exec('sh', ['-c', `${nativeTrace}\nroot="$1"\nprofile=test\ntrace_begin client.install\n${tracked}\ntrap 'exit 143' TERM\ntrap 'exit 130' INT\ntrap 'exit 129' HUP\ni=0\nwhile [ "$i" -lt 100 ]; do\n  i=$((i+1))\n  progress_start "stage $i" "$1"\n  printf '%s' "$progress_pid" > "$1/worker"\n  progress_stop\n  printf 'released %s\\n' "$i"\ndone\ntrace_event client.install.progress.stopped\ntrace_end 0\n`, 'sh', root], { env: traced.env })
  const completed = running.then(result => ({ result, error: undefined }), error => ({ result: undefined, error }))
  const lines = createInterface({ input: running.child.stdout! })
  const iterator = lines[Symbol.asyncIterator]()
  try {
    await traced.operation.checkpoint('stopped', async (assert: Assertions) => {
    assert.notEqual(tracked, helpers)
    for (let stage = 1; stage <= 100; stage++) assert.deepEqual(await within(iterator.next(), 3000, `progress stop ${stage}`), { value: `released ${stage}`, done: false })
    const outcome = await within(completed, 3000, 'progress output cleanup')
    if (outcome.error) throw outcome.error
    assert.match(outcome.result!.stderr, /stage 100\n$/)
    for (const name of ['worker', 'sleeper']) {
      const pid = await readFile(join(root, name), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '' })
      if (pid) assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' })
    }
    await traced.collect()
    })
  } finally {
    lines.close()
    if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill('SIGTERM')
    for (const name of ['sleeper', 'worker']) {
      const pid = await readFile(join(root, name), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '' })
      if (pid) try { process.kill(Number(pid), 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    await completed
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('POSIX progress start waits until a delayed worker has installed its stop handler', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const source = await readFile('framework/client/installation/src/install.sh', 'utf8')
  const nativeTrace = source.slice(source.indexOf('trace_enabled=false'), source.indexOf('trace_begin client.install'))
  const helpers = source.slice(source.indexOf('progress_pid='), source.indexOf('trap cleanup EXIT'))
  const root = await mkdtemp(join(tmpdir(), 'icode-progress-ready-'))
  const delayed = helpers.replace('    sleeper=\n', '    sleep 0.05\n    sleeper=\n').replace('    started=$(date +%s)', '    printf ready > "$2/ready"\n    started=$(date +%s)')
  try {
    const traced = processTrace(flow, root, { name: 'client.install', componentId: 'installer', terminal: 'ok', checkpoints: { stopped: { event: 'client.install.progress.stopped' } } })
    await traced.operation.checkpoint('stopped', async (assert: Assertions) => {
    assert.notEqual(delayed, helpers)
    const result = await exec('sh', ['-c', `${nativeTrace}\nroot="$1"\nprofile=test\ntrace_begin client.install\n${delayed}\ntrap 'exit 143' TERM\nprogress_start 'Delayed start' "$1"\nprogress_stop\ntrace_event client.install.progress.stopped\ntrace_end 0\nprintf 'released\\n'\n`, 'sh', root], { timeout: 3000, env: traced.env })
    await traced.collect()
    assert.equal(result.stdout, 'released\n')
    assert.equal(await readFile(join(root, 'ready'), 'utf8'), 'ready', 'stop cannot finish before the worker installs its handler')
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('prepare CLI installs plugins without invoking the Chrys engine', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const { mkdir } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'icode-progress-prepare-'))
  try {
    const cli = join(root, 'prepare.mjs')
    await build({ entryPoints: ['framework/client/installation/src/client-install-cli.ts'], outfile: cli, bundle: true, platform: 'node', format: 'esm', target: 'node22',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      plugins: [{ name: 'isolated-install-fixture', setup(builder) {
        builder.onLoad({ filter: /[/\\]client-install\.ts$/ }, async args => ({ contents: (await readFile(args.path, 'utf8')).replace('intervalMs = 15_000', 'intervalMs = 20'), loader: 'ts', resolveDir: join(args.path, '..') }))
        builder.onLoad({ filter: /[/\\]assemble-bootstrap\.ts$/ }, () => ({ contents: `
          import { cp, mkdir, writeFile } from 'node:fs/promises'; import { join } from 'node:path';
          export async function assembleBootstrapApp(_source, app) {
            await mkdir(join(app, 'dist', 'deploy'), {recursive:true});
            await cp(${JSON.stringify(cli)}, join(app,'dist','deploy','client-install.js'));
            await writeFile(join(app,'dist','deploy','bootstrap-client.js'), ${JSON.stringify("const fs = require('node:fs'); fs.writeFileSync(process.argv[3], 'ICODE_BUSINESS_URL=' + process.env.ICODE_BUSINESS_URL + '\\nICODE_PENDING_NODE_ID=fixture\\nICODE_LOCAL_CREDENTIAL=private-password\\n'); ")});
          }`, loader: 'js' }))
        builder.onLoad({ filter: /[/\\]install-plan-plugins\.ts$/ }, () => ({ contents: 'export async function installPlanPlugins() { console.error("fixture plugins executed") }', loader: 'js' }))
      } }],
    })
    for (const fail of [false, true]) {
      const attempt = join(root, fail ? 'failure' : 'success'), candidate = join(attempt, 'candidate'), downloads = join(attempt, 'downloads')
      await mkdir(join(attempt, 'state'), { recursive: true })
      await mkdir(candidate)
      await mkdir(downloads)
      await mkdir(join(attempt, 'engine-source'))
      await writeFile(join(attempt, 'engine-source', 'chrys'), `#!/bin/sh\nif [ "$2" = restore ]; then sleep 0.12; echo 'original restore diagnostic'; exit ${fail ? 23 : 0}; fi\necho '0.7.10'\n`, { mode: 0o755 })
      await exec('tar', ['-cf', join(attempt, 'engine.tar'), '-C', join(attempt, 'engine-source'), 'chrys'])
      const bytes = await readFile(join(attempt, 'engine.tar')), digest = sha256(bytes)
      await writeFile(join(downloads, digest), bytes)
      const descriptor = { sha256: digest, size: bytes.length, url: 'https://example.com/artifact?token=private-token&signature=secret-signature' }
      const platformArtifacts = []
      for (const componentId of clientPlatformIds) {
        const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files: Object.fromEntries(clientPlatformFiles[componentId].map(name => [name, Buffer.from('export {};').toString('base64')])) }))
        const digest = sha256(bytes)
        await writeFile(join(downloads, digest), bytes)
        platformArtifacts.push({ componentId, version: '1.0.0', type: 'platform', hostApi: 'component-v1', dependencies: [], ...descriptor, sha256: digest, size: bytes.length })
      }
      const content = { schemaVersion: 2, environment: 'test', platform: `${process.platform}-${process.arch}`, version: '1.0.0',
        artifacts: [...platformArtifacts, { componentId: 'chrys-engine', version: '0.7.10', type: 'runtime', dependencies: [], ...descriptor }],
        transport: { app: { fileName: 'app.zip', ...descriptor }, node: { fileName: 'runtime.tar.gz', version: process.versions.node, ...descriptor } } }
      const plan = join(attempt, 'plan.json')
      await writeFile(plan, JSON.stringify({ ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }))
      const traced = processTrace(flow, attempt, { name: 'client.install.cli', terminal: 'ok', checkpoints: { result: { event: 'client.install.cli.completed', attributes: { action: 'prepare' } } } })
      await traced.operation.checkpoint('result', async (checkpoint: Assertions) => {
      const result = await exec(process.execPath, [cli, 'prepare', plan, downloads, candidate, attempt, 'http://127.0.0.1:1'], { timeout: 5000, env: { ...traced.env, ICODE_PROFILE: 'test', ICODE_BUSINESS_URL: 'https://business.example.test' } })
        .then(value => ({ ...value, code: 0 }), error => error as { stdout: string; stderr: string; code: number })
      await traced.collect()
      checkpoint.equal(result.code, 0, result.stderr)
      checkpoint.doesNotMatch(result.stderr, /Initialize Chrys|Chrys log:/)
      checkpoint.doesNotMatch(result.stdout + result.stderr, /private-token|secret-signature|private-password/)
      checkpoint.match(result.stderr, /Install default business plugins[\s\S]*\nfixture plugins executed\n/)
      checkpoint.match(await readFile(join(candidate, 'state', 'client.env'), 'utf8'), /^ICODE_BUSINESS_URL=https:\/\/business\.example\.test$/m)
      await checkpoint.rejects(stat(join(candidate, 'chrys')), { code: 'ENOENT' })
      })
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('an older bootstrap prepares new plugin declarations with the selected installer contracts', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-installer-contracts-'))
  const candidate = join(root, 'candidate'), downloads = join(root, 'downloads'), target = join(root, 'target-installer.mjs'), bootstrap = join(root, 'bootstrap.mjs')
  const options = { entryPoints: ['framework/client/installation/src/client-install-cli.ts'], bundle: true, platform: 'node' as const, format: 'esm' as const, target: 'node22',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } }
  try {
    await mkdir(candidate); await mkdir(downloads); await mkdir(join(root, 'state'))
    await build({ ...options, outfile: target })
    await build({ ...options, outfile: bootstrap, plugins: [{ name: 'published-old-bootstrap-contract', setup(builder) {
      builder.onLoad({ filter: /[/\\]ui-contributions\.ts$/ }, async args => {
        const source = await readFile(args.path, 'utf8')
        const old = source.replace("  'agent-sessions': { ...standard, context: 'local', heading: 'main' },\n", '')
        if (old === source) throw new Error('old bootstrap fixture did not remove the newer page contract')
        return { contents: old, loader: 'ts', resolveDir: join(args.path, '..') }
      })
    } }] })
    const worker = join(root, 'plugin-worker.mjs')
    await build({ ...options, entryPoints: ['framework/shared/plugin-isolation/plugin-worker.ts'], outfile: worker })
    const artifacts: ClientInstallPlan['artifacts'] = []
    const save = async (componentId: string, bytes: Buffer, type: 'platform' | 'feature') => {
      const sha = sha256(bytes); await writeFile(join(downloads, sha), bytes)
      artifacts.push({ componentId, version: '1.0.0', type, dependencies: [], publisher: 'fixture', hostApi: type === 'feature' ? '4' : 'component-v1', sha256: sha, size: bytes.length, url: `https://example.test/artifacts/${sha}` })
    }
    for (const componentId of clientPlatformIds) {
      const files: Record<string, string> = Object.fromEntries(clientPlatformFiles[componentId].map(name => [name, Buffer.from('export {};').toString('base64')]))
      if (componentId === 'client-installer') {
        files['deploy/client-install.js'] = (await readFile(target)).toString('base64')
        files['deploy/plugin-worker.js'] = (await readFile(worker)).toString('base64')
        files['deploy/bootstrap-client.js'] = Buffer.from("const fs = require('node:fs'); fs.writeFileSync(process.argv[3], 'ICODE_BUSINESS_URL=https://business.example.test\\nICODE_PENDING_NODE_ID=fixture\\n');").toString('base64')
      }
      await save(componentId, Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files })), 'platform')
    }
    const manifest = { id: 'page-feature', version: '1.0.0', hostApi: '4', uiApi: '3', business: 'business.mjs', ui: 'ui.mjs', contract: 'contract.mjs',
      contributions: [{ id: 'sessions', slot: 'page', hostPage: 'agent-sessions', title: 'Sessions' }] }
    await save(manifest.id, Buffer.from(JSON.stringify({ manifest, files: { 'business.mjs': "export const version = '1.0.0'; export default ctx => ctx.provide('page-feature', { version, health: () => true, call: () => ({}) })", 'ui.mjs': "export const version = '1.0.0'; export const uiApi = '3'; export default () => []", 'contract.mjs': 'export {}' } })), 'feature')
    const descriptor = { url: 'https://example.test/transport', size: 1, sha256: 'a'.repeat(64) }
    const content = { schemaVersion: 2, environment: 'test', platform: `${process.platform}-${process.arch}`, version: '1.0.0', catalogRevision: 'a'.repeat(64), artifacts,
      transport: { app: { fileName: 'app.zip', ...descriptor }, node: { fileName: 'runtime.tar.gz', version: process.versions.node, ...descriptor } } }
    const plan = join(root, 'plan.json'); await writeFile(plan, JSON.stringify({ ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }))
    const traced = processTrace(flow, root, { name: 'client.install.cli', terminal: 'ok', checkpoints: { prepared: { event: 'client.install.cli.completed', attributes: { action: 'prepare' } } } })
    await traced.operation.checkpoint('prepared', async (assert: Assertions) => {
      await exec(process.execPath, [bootstrap, 'prepare', plan, downloads, candidate, root, 'https://control.example.test'], { timeout: 30_000, env: { ...process.env, ...traced.env, ICODE_PROFILE: 'test' } })
      await traced.collect()
      const inventory = JSON.parse(await readFile(join(candidate, 'state', 'native-inventory.json'), 'utf8'))
      assert.equal(inventory.find((entry: any) => entry.current?.manifest.id === manifest.id)?.current.manifest.contributions[0].hostPage, 'agent-sessions')
      assert.equal(await readFile(join(candidate, 'app', 'dist', 'deploy', 'client-install.js'), 'utf8'), await readFile(target, 'utf8'))
      const records = async (directory: string) => (await Promise.all((await readdir(directory)).map(async file =>
        (await readFile(join(directory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))).flat()
      const parent = (await records(join(root, 'logs', 'operations'))).find(record => record.kind === 'span' && record.name === 'client.install.progress')
      const diagnostics = join(root, 'logs', 'client-install', (await readdir(join(root, 'logs', 'client-install')))[0])
      const childRecords = await records(join(diagnostics, 'logs', 'operations'))
      const child = childRecords.find(record => record.kind === 'span' && record.name === 'client.install.cli' && record.attributes?.action === 'plugins')
      assert.ok(parent); assert.ok(child)
      assert.equal(child.traceId, parent.traceId)
      assert.equal(child.parentSpanId, parent.spanId)
      assert.equal(child.status, 'ok')
      await rm(candidate, { recursive: true })
      assert.deepEqual(await records(join(diagnostics, 'logs', 'operations')), childRecords, 'candidate cleanup must retain plugin preparation evidence')
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('bundled installer resolves reinstall membership before downloads and refuses a changed inventory baseline', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-reinstall-resolve-'))
  let requests = 0, method: string | undefined
  let submitted: { components: Array<{ componentId: string; enabled: boolean }>; inventorySha256: string } | undefined
  const descriptor = { url: 'http://127.0.0.1:1/artifact', size: 1, sha256: 'a'.repeat(64) }
  const content = { schemaVersion: 2 as const, environment: 'test' as const, platform: `${process.platform}-${process.arch}`, version: '1.0.0',
    artifacts: clientPlatformIds.map(componentId => ({ componentId, version: '1.0.0', type: 'platform', dependencies: [], ...descriptor })),
    transport: { app: { fileName: 'app.zip', ...descriptor }, node: { fileName: 'runtime.tar.gz', version: process.versions.node, ...descriptor } } }
  const server = createServer(async (request, response) => {
    requests++; method = request.method
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    submitted = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const selected = { ...content, ...(submitted ? { reinstallBaseline: submitted.inventorySha256 } : {}) }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ ...selected, planId: sha256(Buffer.from(JSON.stringify(selected))) }))
  })
  const cli = join(root, 'client-install.mjs'), planFile = join(root, 'plan.json')
  const completed = { id: 'history', componentId: 'removed-plugin', action: 'restore', version: '1.0.0', sha256: descriptor.sha256, guard: { changeSetId: 'history-plan', baseline: null, restoreOf: 'original-upgrade' }, status: 'completed', installation: null, createdAt: '2026-10-04T00:00:00Z', updatedAt: '2026-10-04T00:00:00Z' }
  const history = Array.from({ length: 300 }, (_, index) => ({ operation: { ...completed, id: `history-${index}` } }))
  const inventory = JSON.stringify([{ enabled: false, current: { manifest: { id: 'optional-plugin', version: '1.0.0', dependencies: [] } } }, ...history])
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    await flow.precondition('create an installed client with retained optional membership and a verified bootstrap transport', async (assert: Assertions) => {
      await build({ entryPoints: ['framework/client/installation/src/client-install-cli.ts'], outfile: cli, bundle: true, platform: 'node', format: 'esm', target: 'node22', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
      await (await import('node:fs/promises')).mkdir(join(root, 'state'))
      await writeFile(join(root, 'state', 'native-inventory.json'), inventory)
      await writeFile(join(root, 'state', 'platform-components.json'), JSON.stringify({ schema: 1, components: clientPlatformIds.map(componentId => ({ componentId, version: '1.0.0', sha256: descriptor.sha256 })) }))
      const bootstrap = { ...content, artifacts: [], bootstrapOnly: true }
      await writeFile(planFile, JSON.stringify({ ...bootstrap, planId: sha256(Buffer.from(JSON.stringify(bootstrap))) }))
      assert.ok((await stat(cli)).size > 0)
    })
    const resolved = processTrace(flow, root, { name: 'client.install.cli', componentId: 'cli', terminal: 'ok', checkpoints: { result: { event: 'operation.completed', attributes: { action: 'resolve' } } } })
    await resolved.operation.checkpoint('result', async (assert: Assertions) => {
      await exec(process.execPath, [cli, 'resolve', planFile, root, url], { env: { ...resolved.env, ICODE_PROFILE: 'test' }, timeout: 15_000 })
      await resolved.collect()
      assert.ok(submitted!.components.some(item => item.componentId === 'optional-plugin' && item.enabled === false))
      assert.equal(submitted!.components.length, clientPlatformIds.length + 1)
      assert.equal(await readFile(join(root, 'state', 'native-inventory.json'), 'utf8'), inventory)
      assert.equal(JSON.parse(await readFile(planFile, 'utf8')).reinstallBaseline, submitted!.inventorySha256)
    })
    await writeFile(join(root, 'state', 'native-inventory.json'), '[]')
    const refused = processTrace(flow, root, { name: 'client.install.progress', componentId: 'cli', terminal: 'error', checkpoints: { result: { event: 'operation.failed', attributes: { stage: 'Prepare client runtime directory' } } }, parentOperations: [{ name: 'client.install.cli', componentId: 'cli' }] })
    await refused.operation.checkpoint('result', async (assert: Assertions) => {
      await assert.rejects(exec(process.execPath, [cli, 'prepare', planFile, join(root, 'downloads'), join(root, 'candidate'), root, url], { env: { ...refused.env, ICODE_PROFILE: 'test' }, timeout: 15_000 }), error => {
        assert.match((error as { stderr: string }).stderr, /reinstall inventory changed after planning/); return true
      })
      await refused.collect()
      assert.equal(await readFile(join(root, 'state', 'native-inventory.json'), 'utf8'), '[]')
    })
    await writeFile(join(root, 'state', 'native-inventory.json'), JSON.stringify([{ operation: { ...completed, status: 'pending-confirmation', installation: undefined } }]))
    const pending = processTrace(flow, root, { name: 'client.install.cli', componentId: 'cli', terminal: 'error', checkpoints: { result: { event: 'operation.failed', attributes: { action: 'resolve' } } } })
    await pending.operation.checkpoint('result', async (assert: Assertions) => {
      await assert.rejects(exec(process.execPath, [cli, 'resolve', planFile, root, url], { env: { ...pending.env, ICODE_PROFILE: 'test' }, timeout: 15_000 }), error => {
        assert.match((error as { stderr: string }).stderr, /resolve pending plugin operation/); return true
      })
      await pending.collect()
      assert.equal(JSON.parse(await readFile(planFile, 'utf8')).reinstallBaseline, submitted!.inventorySha256)
    })
    const before = await readFile(planFile, 'utf8'), count = requests
    await rm(join(root, 'state'), { recursive: true })
    await mkdir(join(root, 'state'))
    for (const marker of ['state/client.env', 'state/platform-components.json', 'state/native-artifacts', 'app', 'runtime']) {
      const file = join(root, marker)
      if (marker.endsWith('.env') || marker.endsWith('.json')) await writeFile(file, 'existing installation')
      else await mkdir(file)
      const missing = processTrace(flow, root, { name: 'client.install.cli', componentId: 'cli', terminal: 'error', checkpoints: { result: { event: 'operation.failed', attributes: { action: 'resolve' } } } })
      await missing.operation.checkpoint('result', async (assert: Assertions) => {
        await assert.rejects(exec(process.execPath, [cli, 'resolve', planFile, root, url], { env: { ...missing.env, ICODE_PROFILE: 'test' }, timeout: 15_000 }), error => {
          assert.match((error as { stderr: string }).stderr, /existing client installation is missing native inventory/); return true
        })
        await missing.collect()
        assert.equal(requests, count, 'damaged existing installations cannot request a first-install plan')
        assert.equal(await readFile(planFile, 'utf8'), before)
        assert.ok(await stat(file))
      })
      await rm(file, { recursive: true })
    }
    const fresh = processTrace(flow, root, { name: 'client.install.cli', componentId: 'cli', terminal: 'ok', checkpoints: { result: { event: 'operation.completed', attributes: { action: 'resolve' } } } })
    await fresh.operation.checkpoint('result', async (assert: Assertions) => {
      await exec(process.execPath, [cli, 'resolve', planFile, root, url], { env: { ...fresh.env, ICODE_PROFILE: 'test' }, timeout: 15_000 })
      await fresh.collect()
      assert.equal(requests, count + 1)
      assert.equal(method, 'GET')
      assert.equal(JSON.parse(await readFile(planFile, 'utf8')).reinstallBaseline, undefined)
    })
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
})
