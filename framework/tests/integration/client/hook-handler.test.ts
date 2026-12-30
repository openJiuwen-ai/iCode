// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkedHookHandlerIndex, hookHandlerDirectory, hookHandlerExitTimeout, hookHandlerExitUnavailable,
  hookHandlerIndexFile } from '../../../shared/hook-delivery/contracts/hook-handler.js'
import { executeHookHandler as runHandler, hookHandlerSignalExitCode } from '../../../../business/foundation/hook-management/src/client/native/handler-runner.js'
const executeHookHandler = runHandler

const validIndex = { registrationId: 'teams.owner.audit', handler: '/opt/icode/handler.mjs', sha256: 'a'.repeat(64), interpreter: 'node', timeoutMs: 1_000 }

async function captureStderr(body: () => ReturnType<typeof executeHookHandler>) {
  const result = await body()
  return { value: result.exitCode, messages: result.stderr }
}

async function writeIndex(dataDir: string, registrationId: string, record: Record<string, unknown>, sha256?: string): Promise<void> {
  const digest = sha256 ?? createHash('sha256').update(await readFile(String(record.handler))).digest('hex')
  await mkdir(join(dataDir, hookHandlerDirectory), { recursive: true })
  await writeFile(join(dataDir, hookHandlerDirectory, hookHandlerIndexFile(registrationId)), JSON.stringify({ registrationId, ...record, sha256: digest }))
}

async function waitForGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    try { process.kill(pid, 0) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    if (Date.now() >= deadline) throw new Error(`handler process ${pid} survived the launcher timeout`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

caseTest('hook handler index validation is strict and rejects unknown or malformed fields', { category: 'unit',
  reason: 'Locks the shared launcher index contract, including the browser-safe absolute-path check, without running a handler.', }, () => {
  assert.deepEqual(checkedHookHandlerIndex(validIndex), validIndex)
  assert.deepEqual(checkedHookHandlerIndex({ ...validIndex, argv: ['--flag', 'value'] }), { ...validIndex, argv: ['--flag', 'value'] })
  assert.deepEqual(checkedHookHandlerIndex({ ...validIndex, handler: 'C:\\staging\\hook.ps1', interpreter: 'powershell', timeoutMs: 600_000 }),
    { ...validIndex, handler: 'C:\\staging\\hook.ps1', interpreter: 'powershell', timeoutMs: 600_000 })
  assert.deepEqual(checkedHookHandlerIndex({ ...validIndex, maxWaitMs: 2_500 }), { ...validIndex, maxWaitMs: 2_500 })
  for (const invalid of [
    null, [], 'index',
    { ...validIndex, extra: true },
    { ...validIndex, registrationId: 'owner.audit' }, { ...validIndex, registrationId: 'teams.Owner.audit' },
    { ...validIndex, registrationId: 'teams.owner.' }, { ...validIndex, registrationId: 'teams.owner.audit.extra' },
    { ...validIndex, handler: 'relative/handler.mjs' }, { ...validIndex, handler: '' },
    { ...validIndex, sha256: 'abc' }, { ...validIndex, sha256: 'A'.repeat(64) },
    { ...validIndex, interpreter: 'python' }, { ...validIndex, interpreter: 7 },
    { ...validIndex, timeoutMs: 0 }, { ...validIndex, timeoutMs: -1 }, { ...validIndex, timeoutMs: 1.5 },
    { ...validIndex, timeoutMs: 600_001 }, { ...validIndex, timeoutMs: '1000' },
    { ...validIndex, maxWaitMs: 0 }, { ...validIndex, maxWaitMs: -1 }, { ...validIndex, maxWaitMs: 1.5 },
    { ...validIndex, maxWaitMs: 600_001 }, { ...validIndex, maxWaitMs: '1000' },
    { ...validIndex, argv: 'x' }, { ...validIndex, argv: [1] }, { ...validIndex, argv: ['x'.repeat(4097)] },
    { ...validIndex, argv: ['bad\u0000arg'] }, { ...validIndex, argv: Array.from({ length: 33 }, () => 'x') },
  ]) assert.throws(() => checkedHookHandlerIndex(invalid), /hook handler index/)
  assert.equal(hookHandlerIndexFile('teams.owner.audit'), 'teams.owner.audit.json')
  for (const unsafe of ['../escape', 'teams/owner.audit', 'teams.owner.audit.json', 'Teams.owner.audit']) assert.throws(() => hookHandlerIndexFile(unsafe), /registration id/)
  assert.equal(hookHandlerSignalExitCode('SIGTERM'), 143)
  assert.equal(hookHandlerSignalExitCode('SIGKILL'), 137)
  assert.equal(hookHandlerSignalExitCode('SIGINT'), 130)
})

caseTest('hook handler launcher fails with 125 when the index is missing, malformed or the digest differs', { category: 'unit',
  reason: 'Pins the service failure exit codes and messages for absent or tampered local handler state.', }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'icode-hook-handler-state-'))
  const handler = join(dir, 'handler.mjs')
  try {
    await writeFile(handler, 'process.exit(0)\n')
    const missing = await captureStderr(() => executeHookHandler('teams.owner.audit', dir))
    assert.equal(missing.value, hookHandlerExitUnavailable)
    assert.match(missing.messages, /unavailable/)

    const required = await captureStderr(() => executeHookHandler(undefined, dir))
    assert.equal(required.value, hookHandlerExitUnavailable)
    assert.match(required.messages, /--registration/)

    await mkdir(join(dir, hookHandlerDirectory), { recursive: true })
    await writeFile(join(dir, hookHandlerDirectory, 'teams.owner.audit.json'), '{ not json')
    const malformed = await captureStderr(() => executeHookHandler('teams.owner.audit', dir))
    assert.equal(malformed.value, hookHandlerExitUnavailable)

    await writeIndex(dir, 'teams.owner.audit', { handler, interpreter: 'node', timeoutMs: 5_000 }, 'b'.repeat(64))
    const tampered = await captureStderr(() => executeHookHandler('teams.owner.audit', dir))
    assert.equal(tampered.value, hookHandlerExitUnavailable)
    assert.match(tampered.messages, /digest/)

    await writeFile(join(dir, hookHandlerDirectory, hookHandlerIndexFile('teams.owner.broken')),
      JSON.stringify({ registrationId: 'teams.owner.broken', handler: join(dir, 'gone.mjs'), sha256: 'c'.repeat(64), interpreter: 'node', timeoutMs: 5_000 }))
    const unreadable = await captureStderr(() => executeHookHandler('teams.owner.broken', dir))
    assert.equal(unreadable.value, hookHandlerExitUnavailable)
    assert.match(unreadable.messages, /not readable/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

caseTest('hook handler launcher propagates the handler exit code and forwards argv', { category: 'unit',
  reason: 'Runs a real Node handler subprocess with captured stdio and asserts the passthrough contract.', }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'icode-hook-handler-exit-'))
  const handler = join(dir, 'handler.mjs')
  const output = join(dir, 'result.json')
  try {
    await writeFile(handler, `import { writeFileSync } from 'node:fs'\nconst [out, ...argv] = process.argv.slice(2)\nwriteFileSync(out, JSON.stringify({ argv }))\nprocess.stdout.write('handler-ran\\n')\nprocess.exit(3)\n`)
    await writeIndex(dir, 'teams.owner.audit', { handler, interpreter: 'node', timeoutMs: 5_000, argv: [output, 'alpha', 'beta'] })
    const code = await executeHookHandler('teams.owner.audit', dir)
    assert.equal(code.exitCode, 3)
    assert.equal(code.stdout, 'handler-ran\n')
    assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), { argv: ['alpha', 'beta'] })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

caseTest('hook handler launcher hard-kills a handler that overruns its timeout and returns 124', { category: 'unit',
  reason: 'Verifies the cross-platform SIGTERM then forced tree kill path with a real long-running subprocess.', }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'icode-hook-handler-timeout-'))
  const handler = join(dir, 'handler.mjs')
  const pidFile = join(dir, 'handler.pid')
  try {
    await writeFile(handler, `import { writeFileSync } from 'node:fs'\nwriteFileSync(process.argv[2], String(process.pid))\nsetTimeout(() => {}, 60_000)\n`)
    await writeIndex(dir, 'teams.owner.slow', { handler, interpreter: 'node', timeoutMs: 1_500, argv: [pidFile] })
    const started = Date.now()
    const code = await captureStderr(async () => executeHookHandler('teams.owner.slow', dir))
    assert.equal(code.value, hookHandlerExitTimeout)
    assert.match(code.messages, /exceeded 1500 ms/)
    assert.ok(Date.now() - started < 10_000, 'timeout must interrupt the 60s handler')
    const pid = Number(await readFile(pidFile, 'utf8'))
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    await waitForGone(pid)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

caseTest('the handler CLI delegates to Core, forwards payload and exit codes and never executes offline', {category:'unit',reason:'The real CLI registry transports a synchronous event; unavailable Core fails even with a valid local handler index, and a returned handler result is passed through.',timeout:30000},async()=>{
  const {CliRegistry}=await import('../../../client/cli/src/registry.js')
  const {registerHooksHandler}=await import('../../../client/cli/src/hooks-handler.js')
  const dir=await mkdtemp(join(tmpdir(),'teams-handler-cli-')),originalFetch=globalThis.fetch
  try{
    const handler=join(dir,'handler.mjs'),marker=join(dir,'offline-effect'),payloadFile=join(dir,'payload.json')
    await writeFile(handler,`import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'should never run')`)
    await writeIndex(dir,'teams.owner.audit',{handler,interpreter:'node',timeoutMs:1000})
    await writeFile(payloadFile,'{"tool":"write_file"}')
    const registry=new CliRegistry();registerHooksHandler(registry,{defaultCoreUrl:'http://127.0.0.1:1'})
    globalThis.fetch=async()=>{throw new TypeError('Core unavailable')}
    assert.equal((await registry.run(['hooks','handler','--registration','teams.owner.audit','--event','session_start'],'fixture')).exitCode,125)
    const {access}=await import('node:fs/promises');await assert.rejects(access(marker),{code:'ENOENT'})
    let received:unknown
    globalThis.fetch=async(_url,init)=>{received=JSON.parse(String(init?.body));return new Response(JSON.stringify({result:{status:'delivered',exitCode:3,stdout:'',stderr:''}}),{status:200})}
    assert.equal((await registry.run(['hooks','handler','--registration','teams.owner.audit','--event','session_start','--payload-file',payloadFile],'fixture')).exitCode,3)
    assert.deepEqual(received,{registrationId:'teams.owner.audit',event:'session_start',deadlineMs:600000,payload:{tool:'write_file'}})
    assert.equal((await registry.run(['hooks','handler','--registration','teams.owner.audit','--event','session_start','--deadline-ms','600000'],'fixture')).exitCode,3)
    const declared=received as {deadlineMs:number}
    assert.ok(declared.deadlineMs>0&&declared.deadlineMs<600000)
    received=undefined
    assert.equal((await registry.run(['hooks','handler','--registration','teams.owner.audit','--event','session_start','--deadline-ms','1'],'fixture')).exitCode,124)
    assert.equal(received,undefined)
    await assert.rejects(registry.run(['hooks','handler','--registration','teams.owner.audit','--event','session_start','--deadline-ms','600001'],'fixture'),/positive integer up to 600000/)
    await assert.rejects(registry.run(['hooks','handler','--registration','teams.owner.audit','--event','session_start','--deadline-ms','0'],'fixture'),/positive integer up to 600000/)
  }finally{globalThis.fetch=originalFetch;await rm(dir,{recursive:true,force:true})}
})

caseTest('synchronous decisions use a private result channel and preserve invocation correlation', { category: 'unit',
  reason: 'Exercises real handler processes; stdout cannot forge decisions, invalid output and nonzero exits cannot inject reminders.', }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'icode-hook-decision-test-'))
  const handler = join(dir, 'handler.mjs')
  try {
    await writeFile(handler, `import {writeFileSync} from 'node:fs';
      process.stdout.write(JSON.stringify({action:'block',reason:'stdout is only a log'}));
      const context=JSON.parse(process.env.ICODE_HOOK_CONTEXT);
      writeFileSync(process.env.ICODE_HOOK_RESULT,JSON.stringify({system_reminder:context.requestId}));`)
    await writeIndex(dir, 'teams.owner.audit', {handler, interpreter:'node',timeoutMs:5000})
    const result=await executeHookHandler('teams.owner.audit',dir,undefined,{session_id:'native-session'},5000,JSON.stringify({requestId:'request-one'}))
    assert.equal(result.exitCode,0)
    assert.deepEqual(result.decision,{system_reminder:'request-one'})
    assert.match(result.stdout,/stdout is only a log/)
    await writeFile(handler, `import {writeFileSync} from 'node:fs';writeFileSync(process.env.ICODE_HOOK_RESULT,JSON.stringify({path:'/arbitrary',system_reminder:'bad'}));`)
    await writeIndex(dir, 'teams.owner.audit', {handler, interpreter:'node',timeoutMs:5000})
    const invalid=await executeHookHandler('teams.owner.audit',dir)
    assert.equal(invalid.exitCode,125)
    assert.equal(invalid.decision,undefined)
    assert.match(invalid.stderr,/Unknown Hook decision field/)
    await writeFile(handler, `import {writeFileSync} from 'node:fs';writeFileSync(process.env.ICODE_HOOK_RESULT,JSON.stringify({action:'block',reason:'failed'}));process.exit(1);`)
    await writeIndex(dir, 'teams.owner.audit', {handler, interpreter:'node',timeoutMs:5000})
    const failed=await executeHookHandler('teams.owner.audit',dir)
    assert.equal(failed.exitCode,1)
    assert.equal(failed.decision,undefined)
  } finally {await rm(dir,{recursive:true,force:true})}
})

caseTest('context-required owner Hooks leave ordinary personal sessions independent of Core availability', {category:'unit',reason:'A missing managed invocation is recognized locally before transport, so an unavailable Core cannot gate an unrelated personal message.'},async()=>{
  const {CliRegistry}=await import('../../../client/cli/src/registry.js')
  const {registerHooksHandler}=await import('../../../client/cli/src/hooks-handler.js')
  const registry=new CliRegistry()
  registerHooksHandler(registry,{defaultCoreUrl:'http://127.0.0.1:1'})
  const name='ICODE_TEST_ABSENT_MANAGED_CONTEXT'
  assert.equal(process.env[name],undefined)
  const result=await registry.run(['hooks','handler','--registration','teams.owner.personal','--event','user_prompt_submit','--context-env',name,'--context-required'],'icode-teams')
  assert.equal(result.exitCode,0)
})
