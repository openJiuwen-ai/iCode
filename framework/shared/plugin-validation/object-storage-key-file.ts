// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

const unavailable = () => new Error('OBS AK/SK requires a private regular JSON file containing only accessKey and secretKey')
export function parseObsKeyPair(source: string): { accessKey: string; secretKey: string } {
  try {
    if (Buffer.byteLength(source) > 8192) throw unavailable()
    const value = JSON.parse(source) as Record<string, unknown>
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['accessKey', 'secretKey'].includes(key))
      || [value.accessKey, value.secretKey].some(key => typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key))) throw unavailable()
    return { accessKey: value.accessKey as string, secretKey: value.secretKey as string }
  } catch { throw unavailable() }
}

export async function readObsKeyFile(file: string): Promise<{ accessKey: string; secretKey: string }> {
  const windows = process.platform === 'win32'
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || (!windows && (info.mode & 0o777) !== 0o600) || info.size < 1 || info.size > 8192) throw unavailable()
      const buffer = Buffer.alloc(8193)
      let size = 0
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
        if (bytesRead === 0) break
        size += bytesRead
      }
      return parseObsKeyPair(buffer.subarray(0, size).toString('utf8'))
    } finally { await handle.close() }
  } catch { throw unavailable() }
}
