// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FileHandle } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'

interface StringRange { start: number; end: number }
const chunkSize = 256 * 1024

export async function storedArtifactJson(handle: FileHandle, size: number, onChunk?: (chunk: Buffer) => void) {
  const buffer = Buffer.allocUnsafe(chunkSize)
  const metadata: string[] = []
  const strings: StringRange[] = []
  const stack: Array<{ object: boolean; key: boolean }> = []
  let inString = false, key = false, escape = false, unicode = 0, start = 0
  let keyDecoder: StringDecoder | undefined
  for (let position = 0; position < size;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
    if (!bytesRead) throw new SyntaxError('Unexpected end of platform artifact JSON')
    if (onChunk) onChunk(buffer.subarray(0, bytesRead))
    let segment = 0
    for (let i = 0; i < bytesRead; i++) {
      if (inString && !key && !escape && !unicode) {
        while (i < bytesRead) {
          const b = buffer[i]
          if (b <= 34 || b === 92) break
          i++
        }
        if (i >= bytesRead) break
      }
      const byte = buffer[i]
      if (inString) {
        if (unicode) {
          if (!((byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102))) throw new SyntaxError('Invalid Unicode escape in platform artifact JSON')
          unicode--
        } else if (escape) {
          if (byte === 117) unicode = 4
          else if (![34, 92, 47, 98, 102, 110, 114, 116].includes(byte)) throw new SyntaxError('Invalid escape in platform artifact JSON')
          escape = false
        } else if (byte === 92) escape = true
        else if (byte === 34) {
          if (key) metadata.push(keyDecoder!.end(buffer.subarray(segment, i + 1)))
          else {
            strings.push({ start, end: position + i })
            metadata.push(JSON.stringify(String(strings.length - 1)))
          }
          segment = i + 1
          inString = false
        } else if (byte < 32) throw new SyntaxError('Invalid control character in platform artifact JSON')
      } else if (byte === 34) {
        metadata.push(buffer.toString('utf8', segment, i).replace(/[\t\r\n ]+/g, ' '))
        key = Boolean(stack.at(-1)?.object && stack.at(-1)?.key)
        inString = true
        if (key) keyDecoder = new StringDecoder('utf8')
        start = position + i + 1
        segment = key ? i : i + 1
      } else if (byte === 123 || byte === 91) stack.push({ object: byte === 123, key: byte === 123 })
      else if (byte === 125 || byte === 93) stack.pop()
      else if (byte === 58 && stack.at(-1)?.object) stack.at(-1)!.key = false
      else if (byte === 44 && stack.at(-1)?.object) stack.at(-1)!.key = true
    }
    if (inString && key) metadata.push(keyDecoder!.write(buffer.subarray(segment, bytesRead)))
    else if (!inString) metadata.push(buffer.toString('utf8', segment, bytesRead).replace(/[\t\r\n ]+/g, ' '))
    position += bytesRead
  }
  if (inString) throw new SyntaxError('Unterminated string in platform artifact JSON')
  const value = JSON.parse(metadata.join(''))
  const range = (value: unknown) => typeof value === 'string' ? strings[Number(value)] : undefined
  const text = async (value: unknown): Promise<unknown> => {
    const selected = range(value)
    if (!selected) return value
    const bytes = Buffer.allocUnsafe(selected.end - selected.start)
    let read = 0
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, selected.start + read)
      if (!bytesRead) throw new SyntaxError('Unexpected end of platform artifact JSON')
      read += bytesRead
    }
    return JSON.parse('"' + bytes.toString('utf8') + '"')
  }
  const hydrate = async (value: unknown): Promise<unknown> => {
    if (typeof value === 'string') return text(value)
    if (Array.isArray(value)) {
      const result = []
      for (const item of value) result.push(await hydrate(item))
      return result
    }
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = Object.create(null)
      for (const [key, item] of Object.entries(value)) result[key] = await hydrate(item)
      return result
    }
    return value
  }
  return { value, range, text, hydrate }
}
