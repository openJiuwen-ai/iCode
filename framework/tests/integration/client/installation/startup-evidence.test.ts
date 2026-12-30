// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { captureStartupOutput, StartupOutputTail, startupFileTail } from '../../../support/client/startup-evidence.js'
import { writeStartupProbe } from '../../../support/client/startup-probe-builder.js'
import { pathToFileURL } from 'node:url'
import { readdir } from 'node:fs/promises'
import { nativeInstallEvidence } from '../../../support/client/native-install-evidence.js'
import { runClientScenario } from '../../../support/client/scenario-lifetime.js'

caseTest('client scenario caller and after hook observe one completion including setup failure', {
  category: 'harness', reason: 'A scenario starts only after its lifetime hook is registered, and the caller and hook observe the same resolved or rejected execution without invoking cleanup twice.',
}, async () => {
  for (const fail of [false, true]) {
    const failure = new Error('early scenario setup failed')
    let hook: (() => Promise<void>) | undefined, calls = 0
    const completion = runClientScenario({ after: work => { hook = work as () => Promise<void> } }, async () => {
      checkpoint.ok(hook, 'the hook owns even the first setup instruction')
      calls++
      if (fail) throw failure
    })
    checkpoint.ok(hook)
    checkpoint.equal(hook(), completion)
    if (fail) await checkpoint.rejects(completion, error => error === failure)
    else await completion
    checkpoint.equal(calls, 1)
  }
})

for (const mode of ['normal', 'timeout', 'setup-failure', 'cleanup-failure'] as const) caseTest(`client scenario ${mode} finishes its owned cleanup before the next Runner case`, {
  category: 'harness', reason: 'A real repository Runner subprocess exercises Node case deadlines and after hooks with a delayed socket cleanup; failures remain failures and the next case reuses only the released ephemeral port.',
}, async () => {
  const root = join(import.meta.dirname, '../../../../..')
  const directory = await mkdtemp(join(root, 'framework/tests/.scenario-lifetime-'))
  const file = join(directory, 'scenario.test.ts'), resultFile = join(directory, 'result.json'), orderFile = join(directory, 'order.json')
  const contract = pathToFileURL(join(root, 'engineering/testing/flow-test.ts')).href
  const lifetime = pathToFileURL(join(root, 'framework/tests/support/client/scenario-lifetime.ts')).href
  try {
    await writeFile(file, `import {caseTest, checkpoint} from ${JSON.stringify(contract)};
import {runClientScenario} from ${JSON.stringify(lifetime)};
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {writeFile} from 'node:fs/promises';
const mode=${JSON.stringify(mode)}, order=[]; let port=0;
const listen=server=>new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
const close=server=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
caseTest('first scenario',{category:'harness',reason:'Controlled setup, cancellation and cleanup under the real Runner.',timeout:mode==='timeout'?100:1000},t=>runClientScenario(t,async()=>{
  order.push('body');
  if(mode==='setup-failure')throw Error('original setup failure');
  const server=createServer(); await listen(server); port=server.address().port;
  try {
    checkpoint.ok(port>0);
    if(mode==='timeout')await new Promise((resolve,reject)=>t.signal.addEventListener('abort',()=>reject(t.signal.reason),{once:true}));
  } finally {
    order.push('cleanup-start'); await delay(200); await close(server); order.push('cleanup-end');
    if(mode==='cleanup-failure')throw Error('original cleanup failure');
  }
}));
caseTest('next scenario',{category:'harness',reason:'The next case binds the original port only after its predecessor has released it.'},async()=>{
  order.push('next');
  const server=createServer();
  try { await listen(server); checkpoint.ok(server.listening) }
  finally { if(server.listening)await close(server); await writeFile(${JSON.stringify(orderFile)},JSON.stringify(order)) }
});`)
    const result = spawnSync(process.execPath, ['engineering/testing/run-tests.mjs', file], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, ICODE_TEST_RESULTS: resultFile, ICODE_TEST_FILE_TIMEOUT_MS: '5000' },
    })
    checkpoint.equal(result.error, undefined, result.stdout + result.stderr)
    checkpoint.equal(result.status, mode === 'normal' ? 0 : 1, result.stdout + result.stderr)
    const evidence = JSON.parse(await readFile(resultFile, 'utf8'))
    checkpoint.equal(evidence.streamComplete, true)
    const cases = evidence.files[0].scenarios
    checkpoint.equal(cases.find((item: { name: string }) => item.name === 'next scenario').status, 'passed', result.stdout + result.stderr)
    checkpoint.equal(cases.find((item: { name: string }) => item.name === 'first scenario').status, mode === 'normal' ? 'passed' : 'failed')
    checkpoint.equal(evidence.files[0].counts.cancelled, mode === 'timeout' ? 1 : 0)
    if (mode === 'timeout') checkpoint.match(result.stdout + result.stderr, /test timed out after 100ms/)
    if (mode === 'setup-failure') checkpoint.match(result.stdout + result.stderr, /original setup failure/)
    if (mode === 'cleanup-failure') checkpoint.match(result.stdout + result.stderr, /original cleanup failure/)
    checkpoint.doesNotMatch(result.stdout + result.stderr, /EADDRINUSE/)
    checkpoint.deepEqual(JSON.parse(await readFile(orderFile, 'utf8')), mode === 'setup-failure'
      ? ['body', 'next'] : ['body', 'cleanup-start', 'cleanup-end', 'next'])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('native installation evidence bounds file tails and withholds logs without credential context', { category: 'harness', reason: 'Failed native installations may roll back client.env; their bounded diagnostics must redact raw and encoded credentials or explicitly withhold contents.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-native-evidence-'))
  try {
    await mkdir(join(root, 'state'))
    await mkdir(join(root, 'logs/bootstrap'), { recursive: true })
    const secret = 'fixture-"\\credential'
    const environmentContext = { ICODE_TEST_NATIVE_TOKEN: 'fixture-environment-token' }
    const environment = join(root, 'state/client.env')
    await writeFile(environment, `ICODE_LOCAL_CREDENTIAL=${secret}\n`)
    await writeFile(join(root, 'logs/bootstrap/client-daemon.log'), 'noise'.repeat(10_000) + secret + JSON.stringify(secret) + environmentContext.ICODE_TEST_NATIVE_TOKEN + '\ncontrolled failure')
    const evidence = await nativeInstallEvidence(root, environmentContext)
    checkpoint.deepEqual(evidence.errors, [])
    const log = evidence.files[0]!
    checkpoint.ok('text' in log)
    checkpoint.ok(Buffer.byteLength(log.text) <= 16_384)
    checkpoint.match(log.text, /\[REDACTED\]/)
    checkpoint.equal(log.text.includes(secret), false)
    checkpoint.equal(log.text.includes(JSON.stringify(secret).slice(1, -1)), false)
    checkpoint.equal(log.text.includes(environmentContext.ICODE_TEST_NATIVE_TOKEN), false)
    checkpoint.match(log.text, /controlled failure$/)
    checkpoint.equal(evidence.files[1]!.unavailable, 'ENOENT')
    await writeFile(environment, 'x'.repeat(65_537))
    const oversized = await nativeInstallEvidence(root, environmentContext)
    checkpoint.match(oversized.errors.join('\n'), /read limit/)
    const oversizedLog = oversized.files[0]!
    checkpoint.ok('text' in oversizedLog)
    checkpoint.match(oversizedLog.text, /withheld/)
    await writeFile(environment, 'malformed credential context')
    const malformed = await nativeInstallEvidence(root, environmentContext)
    checkpoint.match(malformed.errors.join('\n'), /invalid installation environment entry/)
    const malformedLog = malformed.files[0]!
    checkpoint.ok('text' in malformedLog)
    checkpoint.match(malformedLog.text, /withheld/)
    await rm(environment)
    const absent = await nativeInstallEvidence(root, environmentContext)
    checkpoint.deepEqual(absent.errors, [])
    const absentLog = absent.files[0]!
    checkpoint.ok('text' in absentLog)
    checkpoint.match(absentLog.text, /withheld/)
  } finally { await rm(root, { recursive: true }) }
})

caseTest('startup evidence redacts split credentials and bounds noisy Unicode output', { category: 'harness', reason: 'Startup failures must remain diagnosable without retaining unbounded output or revealing credentials split across stream chunks.' }, async () => {
  const secret = 'isolated-secret-credential'
  const tail = new StartupOutputTail([secret], 256)
  tail.append(Buffer.from('启动'.repeat(1000) + secret.slice(0, 12)))
  checkpoint.doesNotMatch(tail.snapshot().text, /isolated-sec/)
  tail.append(Buffer.from(secret.slice(12) + '\nfinal error'))
  const evidence = tail.snapshot()
  checkpoint.match(evidence.text, /\[REDACTED\]/)
  checkpoint.doesNotMatch(evidence.text, /isolated-secret-credential/)
  checkpoint.equal(evidence.text.endsWith('final error'), true)
  checkpoint.equal(evidence.truncated, true)
  checkpoint.ok(Buffer.byteLength(evidence.text) <= 256)
  checkpoint.equal(evidence.text.includes('\ufffd'), false)
})

caseTest('startup probe records an uncaught error with ignored stdio without changing the failure exit', { category: 'harness', reason: 'Windows detached Core failures can lose inherited stderr; an exception monitor must retain bounded redacted evidence while leaving the actual crash unhandled.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-startup-probe-'))
  try {
    const bootstrap = await writeStartupProbe(root)
    const credential = 'fixture-"\\\ncredential'
    const child = spawn(process.execPath, ['--import', pathToFileURL(bootstrap).href, '-e', 'throw Error("startup " + process.env.ICODE_LOCAL_CREDENTIAL)'], {
      stdio: 'ignore', env: { ...process.env, ICODE_TEST_STARTUP_PROBE_DIR: root, ICODE_LOCAL_CREDENTIAL: credential },
    })
    const [code] = await once(child, 'exit')
    checkpoint.equal(code, 1)
    const files = (await readdir(root)).filter(file => file.endsWith('.ndjson'))
    checkpoint.equal(files.length, 1)
    const text = await readFile(join(root, files[0]!), 'utf8')
    checkpoint.match(text, /node.uncaught/)
    checkpoint.match(text, /startup \[REDACTED\]/)
    checkpoint.equal(text.includes(credential), false)
    checkpoint.equal(text.includes(JSON.stringify(credential).slice(1, -1)), false)
    checkpoint.ok(Buffer.byteLength(text) <= 16_384)
  } finally { await rm(root, { recursive: true }) }
})

caseTest('startup probe keeps main and Worker evidence separate and preserves the Worker failure', { category: 'harness', reason: 'Real ESM Workers inherit Node startup imports but share a PID; their records must not overwrite the supervising thread or handle its error.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-startup-worker-'))
  try {
    const bootstrap = await writeStartupProbe(root)
    const worker = join(root, 'worker.mjs')
    await writeFile(worker, `import {spawn} from 'node:child_process'; import {once} from 'node:events';
      const helper=spawn(process.execPath,['-e','process.exit(0)'],{stdio:'ignore'}); await once(helper,'exit');
      throw new Error('worker fixture-credential')`)
    const child = spawn(process.execPath, ['-e', `const {Worker}=require('node:worker_threads');const worker=new Worker(process.argv[1]);
      worker.on('error',error=>{if(error.message!=='worker fixture-credential')throw error});
      worker.on('exit',code=>process.exit(code===1?23:99))`, worker], {
      stdio: 'ignore', env: { ...process.env, ICODE_TEST_STARTUP_PROBE_DIR: root,
        ICODE_LOCAL_CREDENTIAL: 'fixture-credential', NODE_OPTIONS: `--import=${pathToFileURL(bootstrap).href}` },
    })
    const [code] = await once(child, 'exit')
    checkpoint.equal(code, 23, 'Worker still emits its original error and exits with 1')
    const files = (await readdir(root)).filter(file => file.endsWith('.ndjson'))
    const main = await readFile(join(root, `${child.pid}-0.ndjson`), 'utf8')
    checkpoint.match(main, /"name":"node.exit","code":23/)
    checkpoint.doesNotMatch(main, /node.uncaught/)
    const workerFile = files.find(file => file.startsWith(`${child.pid}-`) && file !== `${child.pid}-0.ndjson`)
    checkpoint.ok(workerFile)
    const workerText = await readFile(join(root, workerFile), 'utf8')
    checkpoint.match(workerText, /child.spawned/)
    checkpoint.match(workerText, /node.uncaught/)
    checkpoint.match(workerText, /worker \[REDACTED\]/)
    for (const file of files) {
      const text = await readFile(join(root, file), 'utf8')
      checkpoint.doesNotMatch(text, /fixture-credential/)
      checkpoint.ok(Buffer.byteLength(text) <= 16_384)
    }
  } finally { await rm(root, { recursive: true }) }
})

caseTest('startup evidence retains a real failing child exit and its bounded stderr', { category: 'harness', reason: 'Exercise process output and failure exit collection with an actual Node subprocess.' }, async () => {
  const child = spawn(process.execPath, ['-e', 'process.stderr.write("startup failed with fixture-token"); process.exit(23)'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const snapshot = captureStartupOutput(child, 'client-core', ['fixture-token'])
  await once(child, 'close')
  checkpoint.equal(snapshot().exitCode, 23)
  checkpoint.equal(snapshot().component, 'client-core')
  checkpoint.equal(snapshot().stderr.text, 'startup failed with [REDACTED]')
  checkpoint.equal(snapshot().stdout.totalBytes, 0)
})

caseTest('startup file evidence reads a bounded tail and preserves missing-file errors', { category: 'harness', reason: 'Retained runner logs can be large or absent; diagnostics must not load whole files or reinterpret permission/read failures as an empty log.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-startup-evidence-'))
  try {
    const file = join(root, 'runner.log')
    await writeFile(file, 'noise'.repeat(10000) + '\ncredential=fixture-token\nstartup failed')
    const evidence = await startupFileTail(file, ['fixture-token'], 64)
    checkpoint.ok(Buffer.byteLength(evidence.text) <= 64)
    checkpoint.match(evidence.text, /\[REDACTED\]/)
    checkpoint.equal(evidence.text.endsWith('startup failed'), true)
    checkpoint.equal(evidence.truncated, true)
    await checkpoint.rejects(startupFileTail(join(root, 'absent'), []), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true }) }
})
