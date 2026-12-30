// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FileHandle } from 'node:fs/promises'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const values = new Uint8Array(256).fill(255)
for (let i = 0; i < alphabet.length; i++) values[alphabet.charCodeAt(i)] = i
const invalid = () => new Error('invalid platform component encoding')

export async function* storedBase64Chunks(handle: FileHandle, range: { start: number; end: number }) {
  const input = Buffer.allocUnsafe(256 * 1024)
  const output = Buffer.allocUnsafe(192 * 1024)
  const quartet = new Uint8Array(4)
  let count = 0, written = 0, total = 0, escape = 0, unicode = 0, padded = false
  for (let position = range.start; position < range.end;) {
    const { bytesRead } = await handle.read(input, 0, Math.min(input.length, range.end - position), position)
    if (!bytesRead) throw new SyntaxError('Unexpected end of platform artifact JSON')
    for (let i = 0; i < bytesRead; i++) {
      if (!count && !escape && !padded) {
        while (i + 3 < bytesRead) {
          const a = values[input[i]], b = values[input[i + 1]], c = values[input[i + 2]], d = values[input[i + 3]]
          if ((a | b | c | d) >= 64) break
          output[written++] = (a << 2) | (b >> 4)
          output[written++] = (b << 4) | (c >> 2)
          output[written++] = (c << 6) | d
          i += 4
          if (written === output.length) {
            total += written
            yield output.subarray(0, written)
            written = 0
          }
        }
        if (i >= bytesRead) break
      }
      let byte = input[i]
      if (escape >= 2) {
        const digit = byte >= 48 && byte <= 57 ? byte - 48 : byte >= 65 && byte <= 70 ? byte - 55 : byte >= 97 && byte <= 102 ? byte - 87 : -1
        if (digit < 0) throw invalid()
        unicode = unicode * 16 + digit
        if (escape++ < 5) continue
        byte = unicode
        escape = 0
      } else if (escape === 1) {
        escape = 0
        if (byte === 117) { escape = 2; unicode = 0; continue }
        if (byte !== 47) throw invalid()
      } else if (byte === 92) { escape = 1; continue }
      if (padded) throw invalid()
      const value = byte === 61 ? 64 : byte < values.length ? values[byte] : 255
      if (value === 255 || value === 64 && count < 2) throw invalid()
      quartet[count++] = value
      if (count !== 4) continue
      const a = quartet[0], b = quartet[1], c = quartet[2], d = quartet[3]
      if (c === 64 && (d !== 64 || b % 16) || c !== 64 && d === 64 && c % 4) throw invalid()
      output[written++] = a * 4 + (b >> 4)
      if (c !== 64) output[written++] = (b & 15) * 16 + (c >> 2)
      if (d !== 64) output[written++] = (c & 3) * 64 + d
      padded = c === 64 || d === 64
      count = 0
      if (written === output.length) {
        total += written
        yield output.subarray(0, written)
        written = 0
      }
    }
    position += bytesRead
  }
  if (escape || count || !total && !written) throw invalid()
  if (written) yield output.subarray(0, written)
}
