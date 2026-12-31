// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { storedArtifactJson } from '../../../../client/installation/src/stored-artifact-json.js'

caseTest('stored artifact JSON retains JSON grammar, escapes, duplicate keys and chunk boundaries', { category: 'unit', reason: 'Verifies the bounded stored-artifact reader against native JSON.parse semantics.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-artifact-json-'))
  const file = join(root, 'artifact.json')
  try {
    const documents = [
      JSON.stringify({ componentId: 'client-core', version: '2.0.0', dependencies: [{ componentId: 'client-daemon', range: '^2.0.0' }], files: { 'core/index.js': 'AAAA'.repeat(50_000) + 'Zg==' }, unknown: ['a\\b\"c\n', '中文😀', null, true, 1.2e-10] }),
      '{"componentId":"wrong","componentId":"client-core","files":{"same":"old","same":"\\u005a\\u0067=="},"unused":{"__proto__":"value"}}',
      '{' + ' '.repeat(65533) + '"中文":"unicode key split at a read boundary"}',
      '{"files":{"a":"' + 'A'.repeat(65520) + '\\u0041AAAA"}}',
      '{' + ' '.repeat(262141) + '"中文":"unicode key split at the larger read boundary"}',
      '{"files":{"a":"' + 'A'.repeat(262128) + '\\u0041AAAA"}}',
    ]
    for (const document of documents) {
      const bytes = Buffer.from(document)
      await writeFile(file, bytes)
      const handle = await open(file, 'r')
      try {
        const json = await storedArtifactJson(handle, bytes.length)
        checkpoint.equal(JSON.stringify(await json.hydrate(json.value)), JSON.stringify(JSON.parse(document)))

      } finally { await handle.close() }
    }
    for (const document of ['{"x":"unterminated}', '{"x":"\\q"}', '{"x":"\\u00xx"}', '{"x":"raw\nnewline"}', '{"x":1 2}', '{"x":true,}', '{"x":"a" "b"}', '{"x":[1,2}', '{} {}']) {
      const bytes = Buffer.from(document)
      await writeFile(file, bytes)
      const handle = await open(file, 'r')
      try { await checkpoint.rejects(storedArtifactJson(handle, bytes.length), SyntaxError) }
      finally { await handle.close() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
