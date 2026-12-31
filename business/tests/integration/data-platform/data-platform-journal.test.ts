// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { InboxReader } from '../../../domain/data-platform/src/client/journal.js'
import { InboxWriter } from '@icode-teams/internal-data-tools/journal'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

caseTest('corrupt overflow evidence is quarantined and counting resumes without stopping capture', { category: 'unit', reason: 'Isolated inbox accounting: a damaged counter must not stop capture or upload, while the damaged file stays as evidence and the next write is complete.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-inbox-overflow-'))
  try {
    await writeFile(join(root, 'overflow.json'), '{not json')
    checkpoint.equal((await new InboxReader({ root }).counts()).overflow, 0, 'a damaged counter must not stop counting')
    checkpoint.equal((await readdir(root)).filter(name => name.startsWith('overflow.json.corrupt-')).length, 1, 'the damaged counter is preserved as evidence')
    const rejected = await new InboxWriter({ root, maxRecordBytes: 8 }).write({ payload: 'x'.repeat(32) })
    checkpoint.equal(rejected.written, false)
    checkpoint.equal(rejected.reason, 'record exceeds byte budget', 'a recovered counter no longer reports an evidence failure')
    checkpoint.equal((JSON.parse(await readFile(join(root, 'overflow.json'), 'utf8')) as { count: number }).count, 1, 'the counter resumes from a complete file')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('corrupt keep candidates are deferred to the claim path and recorded as failed', { category: 'unit', reason: 'Isolated inbox claim: a record the keep probe cannot parse must be handed to the normal claim path, which records the failure instead of dropping or keeping it.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-inbox-keep-probe-'))
  try {
    await mkdir(join(root, 'inbox'), { recursive: true })
    await writeFile(join(root, 'inbox', 'corrupt.json'), '{not json')
    const claimed = await new InboxReader({ root }).claim(10, () => true, () => true)
    checkpoint.deepEqual(claimed.records, [], 'a corrupt record is never handed to the caller')
    checkpoint.deepEqual(claimed.kept, [], 'an unparsable record cannot be a round marker')
    checkpoint.equal(claimed.rejected, 1, 'the claim path counts it as rejected')
    checkpoint.deepEqual(await readdir(join(root, 'failed')), ['corrupt.json'], 'the failed evidence survives the probe')
  } finally { await rm(root, { recursive: true, force: true }) }
})
