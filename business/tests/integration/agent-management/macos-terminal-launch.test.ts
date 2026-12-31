// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { spawn } from 'node:child_process'
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchCliTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { macTerminals } from '@icode-teams/plugin-sdk/node/local-terminal'

caseTest('macOS terminal opener failure is reported without launching another terminal', { category: 'unit', reason: 'The shared launcher runs a controlled failing opener process and verifies its real exit without opening desktop applications.', skip: process.platform !== 'darwin' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-terminal-launch-'))
  let calls = 0
  try {
    const binary = join(root, "agent ' executable")
    const executed = join(root, 'agent-executed')
    await writeFile(binary, `#!/bin/sh\ntouch '${executed}'\n`, { mode: 0o700 })
    await writeFile(join(root, 'open'), '#!/bin/sh\nexit 17\n', { mode: 0o700 })
    const available = await macTerminals()
    for (const terminal of ['terminal', ...(available.some(item => item.id === 'ghostty') ? ['ghostty'] : [])]) {
      await assert.rejects(launchCliTerminal({ entry: binary, cwd: root, dataDir: root, platform: 'darwin', terminal,
        spawn: ((command: string, args: string[], options: any) => {
          calls++
          assert.equal(command, '/usr/bin/osascript')
          assert.equal(args[0], '-e')
          if (terminal === 'ghostty') assert.match(args[1], /new tab in front window/)
          return spawn(join(root, 'open'), args, options)
        }) as typeof spawn,
      }), /Terminal launch failed \(exit 17\)/)
    }
    await assert.rejects(access(executed), { code: 'ENOENT' })
    assert.equal(calls, available.some(item => item.id === 'ghostty') ? 2 : 1)
    const scripts = await readdir(join(root, 'launch'))
    assert.match(await readFile(join(root, 'launch', scripts[0]), 'utf8'), /unset NO_COLOR FORCE_COLOR CLICOLOR CLICOLOR_FORCE/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('terminal process receipts record the real Agent exit without terminal window metadata', {
  category: 'unit', reason: 'Runs a generated launch script against a controlled executable without opening a desktop, and verifies no window mapping is persisted.', skip: process.platform !== 'darwin',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'terminal-receipt-'))
  try {
    const binary = join(root, 'agent'), receiptPath = join(root, 'receipt.json')
    await writeFile(binary, '#!/bin/sh\nexit 23\n', { mode: 0o700 })
    await launchCliTerminal({ entry: binary, cwd: root, dataDir: root, receiptPath, platform: 'darwin',
      macTerminals: async () => [{ id: 'terminal', name: 'Terminal', path: '/Terminal.app' }],
      dispatch: async () => {
        const [script] = await readdir(join(root, 'launch'))
        await new Promise<void>((resolve, reject) => {
          const child = spawn('/bin/sh', [join(root, 'launch', script)], { stdio: 'ignore' })
          child.once('error', reject); child.once('close', code => { assert.equal(code, 23); resolve() })
        })
      },
    })
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
    assert.equal(receipt.state, 'exited'); assert.equal(receipt.exitCode, 23); assert.ok(receipt.pid > 0)
    assert.deepEqual((await readdir(join(root, 'launch'))).filter(name => name.endsWith('.terminal.json')), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})
