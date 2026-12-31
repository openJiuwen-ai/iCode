// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PiChat } from '../../../domain/agent-adapter-pi/src/client/chat.js'
import { checkedPiCommand as checkedCommand } from '../../../domain/agent-adapter-pi/src/shared/protocol-contract.js'

async function fixture(mode = 'normal', timeoutMs = 5_000, observe?: import('@deepseek-ai/cordis').Context['observe'], viaScript = false) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-'))
  const script = join(dir, 'pi fixture.cjs')
  await writeFile(script, `
    const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
    let count = 0;
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\\n')) >= 0) {
        const command = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
        if (command.type === 'get_state') send({type:'response', id:'state', success:true, data:{model:{provider:'fixture',id:'test'}}});
        if (command.type === 'prompt') {
          count++;
          if (${JSON.stringify(mode)} === 'hang') continue;
          if (${JSON.stringify(mode)} === 'malformed') { process.stdout.write('bad json\\n'); continue; }
          send({type:'response',id:'prompt',success:true});
          if (${JSON.stringify(mode)} === 'error') {
            send({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'model denied'}}); continue;
          }
          const text = 'reply ' + count + ': ' + command.message;
          send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:text}});
          send({type:'agent_end'});
          setTimeout(() => {
            send({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}});
            send({type:'agent_settled'});
          }, 120);
        }
      }
    });
  `)
  const chat = viaScript ? new PiChat({ script, timeoutMs, observe }) : new PiChat({ command: process.execPath, args: [script], timeoutMs, observe })
  return { chat, close: async () => { await chat.dispose(); await rm(dir, { recursive: true, force: true }) } }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('state transition timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

flowTest('Pi RPC streams text, waits for settled, and retains multi-turn context', { category: 'business' }, async flow => {
  const observed = observedTestContext('agent-management')
  const { chat, close } = await fixture('normal', 5_000, observed.context.observe)
  try {
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.accepted', attributes: { status: 'starting' } }, async (assert: Assertions) => {
      assert.equal(chat.send('hello\u2028world').status, 'starting')
    })
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'error' }, async (assert: Assertions) => {
      assert.throws(() => chat.send('duplicate'), /正在回复/)
    })
    await until(() => !!chat.snapshot().messages.at(-1)?.text)
    await flow.precondition('the first reply has begun streaming', (assert: Assertions) => { assert.equal(chat.snapshot().status, 'streaming') })
    await until(() => chat.snapshot().status === 'idle')
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.accepted', attributes: { status: 'streaming' } }, async (assert: Assertions) => {
      assert.equal(chat.snapshot().messages[1].text, 'reply 1: hello\u2028world')
      chat.send('second')
    })
    await until(() => chat.snapshot().status === 'idle')
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.reset', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.reset', attributes: { status: 'idle' } }, async (assert: Assertions) => {
      assert.equal(chat.snapshot().messages[3].text, 'reply 2: second')
      assert.equal(chat.snapshot().model, 'fixture / test')
      assert.deepEqual(await chat.reset(), { status: 'idle', messages: [] })
    })
  } finally { await close(); await observed.context.fiber.dispose() }
})

flowTest('Pi errors and invalid JSON are surfaced rather than reported as successful replies', { category: 'business' }, async flow => {
  for (const mode of ['error', 'malformed']) {
    const observed = observedTestContext('agent-management')
    const { chat, close } = await fixture(mode, 5_000, observed.context.observe)
    try {
      await observedOperation(flow, () => observed.records, {
        name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.accepted', attributes: { status: 'starting' },
      }, async (assert: Assertions) => {
        const accepted = chat.send('hello')
        assert.equal(accepted.status, 'starting')
        return accepted
      })
      await until(() => chat.snapshot().status === 'error')
      await observedOperation(flow, () => observed.records, {
        name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'error',
      }, async (assert: Assertions) => {
        assert.match(chat.snapshot().error!, mode === 'error' ? /model denied/ : /invalid RPC/)
        assert.throws(() => chat.send('again'), /新会话/)
      })
    } finally { await close(); await observed.context.fiber.dispose() }
  }
})

flowTest('Pi stop and timeout terminate pending runs; disposed chat rejects new prompts', { category: 'business' }, async flow => {
  const observed = observedTestContext('agent-management')
  const { chat, close } = await fixture('hang', 500, observed.context.observe)
  try {
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.accepted', attributes: { status: 'starting' } }, async (assert: Assertions) => { assert.equal(chat.send('wait').status, 'starting') })
    await until(() => chat.snapshot().status === 'error')
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.reset', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.reset' }, async (assert: Assertions) => {
      assert.match(chat.snapshot().error!, /超时/)
      assert.deepEqual(await chat.reset(), { status: 'idle', messages: [] })
    })
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.accepted', attributes: { status: 'starting' } }, async (assert: Assertions) => { assert.equal(chat.send('stop').status, 'starting') })
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.stop', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.stopped' }, async (assert: Assertions) => { assert.equal((await chat.stop()).status, 'stopped') })
    await chat.dispose()
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'error' }, async (assert: Assertions) => { assert.throws(() => chat.send('late'), /disposed/) })
  } finally { await close(); await observed.context.fiber.dispose() }
})

flowTest('Pi chat uses the shared CLI resolution when configured with a script', { category: 'business' }, async flow => {
  const observed = observedTestContext('agent-management')
  const { chat, close } = await fixture('normal', 5_000, observed.context.observe, true)
  try {
    await observedOperation(flow, () => observed.records, { name: 'pi.chat.send', componentId: 'agent-adapter-pi', terminal: 'ok', event: 'pi.chat.accepted', attributes: { status: 'starting' } }, async (assert: Assertions) => {
      assert.equal(chat.send('via script').status, 'starting')
    })
    await until(() => chat.snapshot().status === 'idle')
    await flow.precondition('the script-launched session streams a reply', (assert: Assertions) => {
      assert.equal(chat.snapshot().messages[1].text, 'reply 1: via script')
    })
  } finally { await close(); await observed.context.fiber.dispose() }
})

caseTest('chat contract requires a provider id and rejects empty, oversized and extra prompt fields', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  checkpoint.deepEqual(checkedCommand({ action: 'chat.send', providerId: 'pi', message: ' hi ' }), { action: 'chat.send', providerId: 'pi', message: 'hi' })
  checkpoint.deepEqual(checkedCommand({ action: 'chat.status', providerId: 'pi' }), { action: 'chat.status', providerId: 'pi' })
  for (const message of ['', ' ', 'x'.repeat(16_001)]) checkpoint.throws(() => checkedCommand({ action: 'chat.send', providerId: 'pi', message }))
  checkpoint.throws(() => checkedCommand({ action: 'chat.send', providerId: 'pi', message: 'hi', cwd: 'arbitrary' }))
  for (const invalid of [{ action: 'chat.send', message: 'hi' }, { action: 'chat.status' }, { action: 'chat.send', providerId: '../pi', message: 'hi' }]) {
    checkpoint.throws(() => checkedCommand(invalid))
  }
})
