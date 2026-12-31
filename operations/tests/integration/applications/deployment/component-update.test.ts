// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest } from '../../../../../engineering/testing/flow-test.js'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { processTrace } from '../../../support/applications/deployment/process-trace-flow.js'

flowTest('base runners use their configured entry', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-base-runner-pointer-'))
  const log = join(root, 'versions.log')
  const fallback = join(root, 'fallback.js')
  const retired = join(root, 'components/client-daemon/1.0.0')
  await mkdir(join(retired, 'daemon'), { recursive: true })
  await writeFile(fallback, `import{appendFileSync}from'node:fs';appendFileSync(process.env.TEST_LOG,'base\\n');setInterval(()=>{},60000)`)
  await writeFile(join(retired, 'daemon/index.js'), `import{appendFileSync}from'node:fs';appendFileSync(process.env.TEST_LOG,'retired\\n');setInterval(()=>{},60000)`)
  await writeFile(join(root, 'components/client-daemon/current.json'), JSON.stringify({ version: '1.0.0', path: retired }))
  const trace = processTrace(flow, root, { name: 'client.runner.start', attributes: { component: 'client-daemon' }, terminal: 'ok',
    checkpoints: { selected: { event: 'client.runner.selected', attributes: { component: 'client-daemon', version: '2.0.0' } } } })
  const runner = spawn(process.execPath, ['--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-daemon', fallback], {
    cwd: join(import.meta.dirname, '../../../../..'), env: { ...trace.env, ICODE_DATA_DIR: root, ICODE_COMPONENT_VERSION: '2.0.0', TEST_LOG: log }, stdio: 'ignore',
  })
  try {
    await trace.operation.checkpoint('selected', async assert => {
      while (!(await readFile(log, 'utf8').catch(() => '')).includes('base')) await new Promise(resolve => setTimeout(resolve, 10))
      assert.doesNotMatch(await readFile(log, 'utf8'), /retired/)
      await trace.collect()
    })
  } finally {
    runner.kill('SIGTERM')
    await new Promise(resolve => runner.once('exit', resolve))
    await rm(root, { recursive: true, force: true })
  }
})
