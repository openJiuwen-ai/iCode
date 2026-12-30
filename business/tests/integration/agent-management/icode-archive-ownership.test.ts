// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

caseTest('iCode archive and launcher installation belong to the installing user instead of the archive UID', {
  category: 'unit', reason: 'A test-owned Linux root container executes the real archive and launcher code, retaining foreign-owner assertions without requiring a privileged test runner or skipping them.',
  timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-archive-ownership-'))
  const name = `icode-archive-ownership-${randomUUID()}`
  let created = false
  const failures: unknown[] = []
  const docker = (args: string[], signal?: AbortSignal) => execute('docker', args, { timeout: 60_000, maxBuffer: 1024 * 1024, signal })
  try {
    await chmod(root, 0o755)
    await build({ entryPoints: ['business/tests/support/agent-management/icode-archive-ownership.ts'],
      outfile: join(root, 'fixture.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24' })
    await docker(['create', '--name', name, '--user', '0:0', '--network', 'none', '--read-only',
      '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'FOWNER', '--security-opt', 'no-new-privileges',
      '--tmpfs', '/tmp:rw,exec,nosuid,size=64m', '--memory', '256m', '--pids-limit', '64',
      '--mount', `type=bind,source=${root},target=/fixture,readonly`,
      'node:24.14.1-bookworm-slim', 'node', '/fixture/fixture.mjs'], t.signal)
    created = true
    const { stdout } = await docker(['start', '--attach', name], t.signal)
    const state = await docker(['inspect', '--format', '{{.State.ExitCode}}', name], t.signal)
    assert.equal(state.stdout.trim(), '0', stdout)
    const evidence = JSON.parse(stdout)
    assert.equal(evidence.platform, 'linux')
    assert.equal(evidence.node, 'v24.14.1')
    assert.equal(evidence.uid, 0, 'the ownership case really ran as root inside the isolated container')
    assert.equal(evidence.gid, 0)
    assert.equal(evidence.archiveExitCode, 0)
    assert.equal(evidence.extractedUid, evidence.uid)
    assert.equal(evidence.extractedGid, evidence.gid)
    assert.equal(evidence.foreignUid, 1001, 'the launcher source really belongs to another user')
    assert.equal(evidence.foreignGid, 1001)
    assert.equal(evidence.installedUid, evidence.uid)
    assert.equal(evidence.installedGid, evidence.gid)
    assert.equal(evidence.installedMode, 0o755)
  } catch (error) { failures.push(error) }
  if (created) { try { await docker(['rm', '--force', name]) } catch (error) { failures.push(error) } }
  try { await rm(root, { recursive: true, force: true }) } catch (error) { failures.push(error) }
  if (failures.length) throw new AggregateError(failures, 'Archive ownership verification or cleanup failed')
})
