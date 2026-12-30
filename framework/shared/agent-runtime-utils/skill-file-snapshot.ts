// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, open } from 'node:fs/promises'

export const skillPackageMaximumBytes = 1024 * 1024 * 1024

export async function readSkillFile(path: string, remaining: number): Promise<{ bytes: Buffer; executable: boolean }> {
  if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > skillPackageMaximumBytes) throw new Error('Skill 附件大小预算无效')
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('Skill 文件不是普通文件')
  const handle = await open(path, 'r')
  try {
    const actual = await handle.stat()
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino) throw new Error('Skill 文件在打开时已变化')
    if (actual.size > remaining) throw new Error('Skill 附件超过大小限制')
    const bytes = Buffer.alloc(Math.min(remaining, actual.size) + 1)
    let used = 0
    while (used < bytes.length) {
      const result = await handle.read(bytes, used, Math.min(64 * 1024, bytes.length - used), used)
      if (!result.bytesRead) break
      used += result.bytesRead
      if (used > remaining) throw new Error('Skill 附件超过大小限制')
    }
    return { bytes: bytes.subarray(0, used), executable: !!(actual.mode & 0o111) }
  } finally { await handle.close() }
}
