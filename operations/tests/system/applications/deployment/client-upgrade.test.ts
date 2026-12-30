// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'

const controller = 'operations/tests/system/applications/deployment/container_upgrade_lab.py'

function expectedScenarioCodes(): string[] {
  const output = execFileSync(
    'python3',
    [
      '-c',
      'import json, sys; sys.path.insert(0, sys.argv[1]); import container_upgrade_scenarios as s; print(json.dumps([item.id.split("-")[0] for item in s.SCENARIOS]))',
      dirname(controller),
    ],
    { encoding: 'utf8' },
  )
  return (JSON.parse(output) as string[]).sort()
}

caseTest('unified Installer completes every upgrade scenario with eight real isolated clients and retained evidence', {
  category: 'harness', timeout: 30 * 60_000,
  reason: 'Builds the current source plus a fixed historical client, drives the real Installer/Control/Service/OS jobs in Docker, and rejects any failed, skipped or missing scenario. Native platform and official TEST publication acceptance are separate.',
}, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'teams-unified-upgrade-'))
  console.info(`[ICODE_UPGRADE_EVIDENCE] ${workspace}`)
  const run = (action: string) => new Promise<void>((resolve, reject) => {
    const child = spawn('python3', [controller, action, '--workspace', workspace, '--jobs', '4'], { stdio: 'inherit', signal: t.signal })
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`upgrade laboratory ${action} failed (${code}); evidence: ${workspace}`)))
  })
  try {
    await run('prepare')
    await run('run')
    const runs = await readdir(join(workspace, 'runs'))
    assert.equal(runs.length, 1, 'one immutable scenario run must establish the result')
    const report = JSON.parse(await readFile(join(workspace, 'runs', runs[0]!, 'report.json'), 'utf8'))
    const expectedCodes = expectedScenarioCodes()
    assert.equal(report.results.length, expectedCodes.length)
    assert.equal(new Set(report.results.map((row: { id: string }) => row.id)).size, expectedCodes.length)
    assert.deepEqual(
      report.results.map((row: { id: string }) => row.id.split('-')[0]).sort(),
      expectedCodes,
    )
    assert.ok(report.results.every((row: { status: string }) => row.status === 'passed'), 'all scenario outcomes must be successful')
  } finally {
    if (process.env.ICODE_TEST_EVIDENCE_DIR) {
      const destination = join(process.env.ICODE_TEST_EVIDENCE_DIR, 'upgrade-lab')
      await mkdir(destination, { recursive: true })
      const present = new Set(await readdir(workspace))
      for (const name of ['runs', 'source-inputs.json', 'timings.json', 'historical-build.log']) {
        if (present.has(name)) await cp(join(workspace, name), join(destination, name), { recursive: true, errorOnExist: true, force: false })
      }
    }
  }
})
