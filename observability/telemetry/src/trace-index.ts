// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'

export class ChunkTraceIndex {
  private readonly bits: Uint8Array

  constructor(records: number) {
    this.bits = new Uint8Array(4 * Math.min(65_536, Math.max(2, records)))
  }

  encode(identity: string): Buffer {
    const bytes = Buffer.from(this.bits.buffer)
    const hash = createHash('sha256').update('trace-request-v1:' + identity).update(bytes).digest()
    return Buffer.concat([hash, bytes])
  }

  static decode(identity: string, records: number, data: Buffer): ChunkTraceIndex {
    const index = new ChunkTraceIndex(records)
    if (data.length !== 32 + index.bits.byteLength) throw new Error('Invalid archive lookup index length')
    data.copy(Buffer.from(index.bits.buffer), 0, 32)
    if (!index.encode(identity).equals(data)) throw new Error('Archive lookup index checksum mismatch')
    return index
  }

  add(traceId: string) {
    for (let offset = 0; offset < 32; offset += 8) {
      const hash = Number.parseInt(traceId.slice(offset, offset + 8), 16)
      const byte = (hash >>> 3) % this.bits.length
      this.bits[byte] = this.bits[byte]! | (1 << (hash & 7))
    }
  }

  mayContain(traceId: string) {
    for (let offset = 0; offset < 32; offset += 8) {
      const hash = Number.parseInt(traceId.slice(offset, offset + 8), 16)
      if (!(this.bits[(hash >>> 3) % this.bits.length]! & (1 << (hash & 7)))) return false
    }
    return true
  }
}
