// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { storedBase64Chunks } from '../../../../client/installation/src/stored-base64.js'

caseTest('stored Base64 decodes mixed quartets and JSON escapes across read boundaries and rejects noncanonical tails', { category: 'unit', reason: 'Verifies both decoder paths, shared buffer boundaries and canonical encoding rejection.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-stored-base64-'))
  const file = join(root, 'encoded')
  const decode = async (encoded: string, shortReads = false) => {
    const bytes = Buffer.from(encoded)
    await writeFile(file, bytes)
    const handle = await open(file, 'r')
    try {
      if (shortReads) {
        const read = handle.read.bind(handle), sizes = [262140, 5, 3, 1, 262144, 3]
        let cursor = 0
        handle.read = ((buffer: Buffer, offset: number, length: number, position: number) =>
          read(buffer, offset, Math.min(length, sizes[cursor++ % sizes.length]!), position)) as typeof handle.read
      }
      const chunks = []
      for await (const chunk of storedBase64Chunks(handle, { start: 0, end: bytes.length })) {
        checkpoint.ok(chunk.length <= 192 * 1024, 'decoded chunks stay bounded independently of payload size')
        chunks.push(Buffer.from(chunk))
      }
      return Buffer.concat(chunks)
    } finally { await handle.close() }
  }
  try {
    for (const size of [48 * 1024 - 1, 48 * 1024, 48 * 1024 + 1, 96 * 1024 + 2,
      192 * 1024 - 1, 192 * 1024, 192 * 1024 + 1, 384 * 1024 + 2]) {
      const contents = Buffer.alloc(size, 255)
      const encoded = contents.toString('base64')
      checkpoint.deepEqual(await decode(encoded), contents)
      checkpoint.deepEqual(await decode(encoded.slice(0, 65533) + '\\u002f' + encoded.slice(65534)), contents)
      checkpoint.deepEqual(await decode(encoded.replaceAll('/', '\\/')), contents)
      if (encoded.length > 262144) checkpoint.deepEqual(await decode(encoded.slice(0, 262141) + '\\u002f' + encoded.slice(262142), true), contents)
    }
    for (const blocks of [16384, 65536]) {
      const prefix = 'AAAA'.repeat(blocks)
      for (const suffix of ['Zh==', 'Zm9=', 'Zg=', '=g==', 'Zg==AAAA', 'Zg==\\u0041', 'AA?A', 'AAéA', '\\u00ffAAA', '\\u002fAA']) {
        await checkpoint.rejects(decode(prefix + suffix, true), /invalid platform component encoding/)
      }
    }
    await checkpoint.rejects(decode(''), /invalid platform component encoding/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
