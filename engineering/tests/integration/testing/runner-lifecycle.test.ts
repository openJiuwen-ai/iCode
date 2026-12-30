// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { installClientPlatformFixture } from '../../../testing/client-platform-fixture.js'
import { checkpoint } from '../../../testing/flow-test.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'


flowTest('Runner bounds queued optional events and exits after stopping its child when event storage hangs', { category: 'business',  skip: process.platform === 'win32', timeout: 15_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-runner-held-'))
  const traced = processTrace(flow, root, { name: 'client.runner.stop', terminal: 'error', checkpoints: {
    stopped: { event: 'operation.failed', attributes: { name: 'client.runner.stop' } },
  } })
  await traced.operation.checkpoint('stopped', async (checkpoint: Assertions) => {
  const hook = join(root, 'hold.mjs'), entry = join(root, 'child.cjs'), done = join(root, 'done'), pidFile = join(root, 'child.pid')
  await writeFile(hook, `import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';const append=fs.appendFile;let release;const held=new Promise(resolve=>release=resolve);process.on('message',message=>{if(message==='release')release()});fs.appendFile=async(...args)=>{if(String(args[0]).includes('runner-events'))await held;return append(...args)};syncBuiltinESMExports();`)
  await writeFile(entry, `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));let count=0;const timer=setInterval(()=>{process.stderr.write('RUNNER_EVENT_FLOOD '+ 'x'.repeat(2048));if(++count===160){clearInterval(timer);fs.writeFileSync(${JSON.stringify(done)},'done');setInterval(()=>{},1000)}},2);`)
  await installClientPlatformFixture(root, { 'ui/server.js': await readFile(entry, 'utf8') })
  await writeFile(join(root, 'client.env'), `ICODE_INSTALL_ROOT=${root}\n`)
  const runner = spawn(process.execPath, ['--import', pathToFileURL(hook).href, '--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-web-gateway', entry], {
    cwd: join(import.meta.dirname, '../../../..'), env: { ...traced.env, ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: root }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const closed = once(runner, 'close')
  let timer: NodeJS.Timeout | undefined
  try {
    let ready = false
    for (let index = 0; index < 200; index++) {
      try { ready = await readFile(done, 'utf8') === 'done' } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (ready) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    checkpoint.ok(ready)
    const childPid = Number(await readFile(pidFile, 'utf8'))
    runner.kill('SIGTERM')
    const [code] = await Promise.race([closed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Runner shutdown stayed blocked on optional event storage')), 2500) })])
    if (timer) clearTimeout(timer)
    await traced.collect()
      checkpoint.equal(code, 1, 'incomplete optional storage must not report a clean shutdown')
      checkpoint.throws(() => process.kill(childPid, 0), { code: 'ESRCH' })
      await readFile(join(root, 'logs/runner-client-web-gateway/current.jsonl'), 'utf8').then(value => {
        const records = value.trim().split('\n').map(line => JSON.parse(line))
        checkpoint.ok(records.some(record => record.message.includes('runner.events.dropped')), JSON.stringify(records.map(record => record.message.slice(0, 200))))
        const status = records.find(record => record.message.includes('runner.events.state'))?.message
        checkpoint.ok(status)
        checkpoint.ok(Number(status.match(/queued: (\d+)/)?.[1]) <= 64)
        checkpoint.ok(Number(status.match(/dropped: (\d+)/)?.[1]) > 0)
        checkpoint.ok(records.some(record => record.message.includes('event storage deadline exceeded')))
      })
  } finally {
    if (timer) clearTimeout(timer)
    if (runner.connected) runner.send('release')
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGTERM')
    await closed
    await rm(root, { recursive: true, force: true })
  }
  })
})


flowTest('Runner stops the authenticated retained Core during the Daemon handoff restart gap', { category: 'business', skip: process.platform === 'win32', timeout: 15_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-runner-handoff-stop-'))
  const traced = processTrace(flow, root, { name: 'client.runner.stop', terminal: 'ok', checkpoints: { stopped: { event: 'client.runner.stopped', attributes: { component: 'client-daemon' } } } })
  await traced.operation.checkpoint('stopped', async (checkpoint: Assertions) => {
  const coreEntry = join(root, 'retained-core.mjs')
  const identityModule = pathToFileURL(join(import.meta.dirname, '../../../../framework/client/shared/core-instance/core-instance.ts')).href
  const ready = join(root, 'retired')
  await writeFile(coreEntry, `const {registerCoreInstance}=await import(${JSON.stringify(identityModule)});const {createServer}=await import('node:http');let owned;const server=createServer(async(req,res)=>{if(req.headers.authorization!=='Bearer retained-local'){res.writeHead(401);res.end();return}if(req.url==='/api/supervision'){res.setHeader('content-type','application/json');res.end(JSON.stringify(owned.identity));return}if(req.url==='/api/supervision/stop'){let body='';for await(const c of req)body+=c;if(JSON.parse(body).instanceId!==owned.identity.instanceId){res.writeHead(409);res.end();return}res.writeHead(202);res.end();setImmediate(async()=>{await owned.release();server.close(()=>process.exit(0))});return}res.writeHead(404);res.end()});await new Promise(r=>server.listen(0,'127.0.0.1',r));owned=await registerCoreInstance(process.env.ICODE_DATA_DIR,server.address().port,'2.0.0');process.send('ready');`)
  await installClientPlatformFixture(root, { 'daemon/index.js': `import {spawn} from 'node:child_process';import {writeFile} from 'node:fs/promises';const child=spawn(process.execPath,['--import',${JSON.stringify(import.meta.resolve('tsx'))},${JSON.stringify(coreEntry)}],{env:process.env,stdio:['ignore','inherit','inherit','ipc']});child.on('message',async message=>{if(message!=='ready')return;child.disconnect();child.unref();await writeFile(${JSON.stringify(ready)},'retiring');process.exit(0)});` })
  await writeFile(join(root, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_LOCAL_CREDENTIAL=retained-local\n`)
  const runner = spawn(process.execPath, ['--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-daemon', coreEntry], {
    cwd: join(import.meta.dirname, '../../../..'), env: { ...traced.env, ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: root, ICODE_LOCAL_CREDENTIAL: 'retained-local' }, stdio: 'ignore',
  })
  const closed = once(runner, 'close')
  let retainedPid = 0
  try {
    const deadline = Date.now() + 8000
    while (true) {
      let events = ''
      try { events = await readFile(join(root, 'runner-events/client-daemon.ndjson'), 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (events.split('\n').filter(Boolean).some(line => JSON.parse(line).phase === 'exited')) {
        const exited = events.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(event => event.phase === 'exited')
        checkpoint.equal(exited.exitCode, 0, events)
        break
      }
      if (Date.now() >= deadline) throw new Error('Daemon did not complete actual preserving exit')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    retainedPid = JSON.parse(await readFile(join(root, 'core-instance.json'), 'utf8')).pid
    checkpoint.doesNotThrow(() => process.kill(retainedPid, 0))
    const { stopInstalledCore } = await import('../../../../framework/client/updates/src/stop-installed-core.js')
    await checkpoint.rejects(stopInstalledCore(root, 'wrong-local'), /supervision request failed \(401\)/)
    checkpoint.doesNotThrow(() => process.kill(retainedPid, 0), 'rejected authentication must retain the live instance')
    runner.kill('SIGTERM')
    const [code] = await closed
    await traced.collect()
    checkpoint.equal(code, 0)
    checkpoint.throws(() => process.kill(retainedPid, 0), { code: 'ESRCH' })
    await checkpoint.rejects(readFile(join(root, 'core-instance.json')), { code: 'ENOENT' })
    const { acquireFileLock } = await import('../../../../framework/shared/file-lock/file-lock.js')
    const release = await acquireFileLock(join(root, 'core-instance.lock'))
    await release()
    const events = (await readFile(join(root, 'runner-events/client-daemon.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    checkpoint.equal(events.filter(event => event.phase === 'started').length, 1, 'stop must cancel the successor instead of starting an upgrade')
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGTERM')
    await closed
    if (retainedPid) { try { process.kill(retainedPid, 'SIGTERM') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error } }
    await rm(root, { recursive: true, force: true })
  }
  })
})

caseTest('Daemon explicit stop dominates a pending preserving handoff without concurrent close', { category: 'unit', reason: 'Shutdown intent arbitration with a held close promise; process ownership is covered by the Runner flow.' }, async () => {
  const { daemonShutdown } = await import('../../../../framework/client/daemon/src/shutdown.js')
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const calls: string[] = []
  const shutdown = daemonShutdown(async options => { calls.push(`close:${options.preserveCore}`); await held }, async () => { calls.push('stop-retained') })
  const handoff = shutdown(true)
  const stop = shutdown(false)
  checkpoint.equal(handoff, stop)
  checkpoint.deepEqual(calls, ['close:true'])
  release()
  await stop
  checkpoint.deepEqual(calls, ['close:true', 'stop-retained'])
  await shutdown(false)
  checkpoint.deepEqual(calls, ['close:true', 'stop-retained'])
  const failure = new Error('retained instance authentication failed')
  const rejected = daemonShutdown(async () => {}, async () => { throw failure })
  const pending = rejected(true)
  rejected(false)
  await checkpoint.rejects(pending, error => error === failure)
  let preservingStops = 0
  await daemonShutdown(async () => {}, async () => { preservingStops++ })(true)
  checkpoint.equal(preservingStops, 0, 'ordinary handoff preserves Core for authenticated adoption')
})
