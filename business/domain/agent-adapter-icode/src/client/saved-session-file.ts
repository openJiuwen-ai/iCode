// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { assertOwnedPathsPermissions } from '@icode-teams/plugin-sdk/node/permissions'
import type { ChrysInstallation } from './discovery.js'
import { SessionJson } from './session-json.js'
import { supportsVerifiedWorkVersion } from './version.js'

export async function readSavedSession(installation: ChrysInstallation, sessionId: string) {
  const root = installation.paths.sessionRoot
  if (!supportsVerifiedWorkVersion(installation.version) || root?.confidence !== 'verified' || !root.path || typeof sessionId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)) throw new Error('The original session configuration cannot be verified')
  const rootInfo = await lstat(root.path)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('The original native session directory is unsafe')
  const canonicalRoot = await realpath(root.path)
  const sessionsDir = join(canonicalRoot, 'sessions')
  const directory = join(sessionsDir, sessionId.replaceAll('-', '').slice(0, 12))
  for (const path of [sessionsDir, directory]) {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw new Error('The original native session directory is unsafe')
  }
  const directories = [canonicalRoot, sessionsDir, directory]
  const sessionPath = join(directory, 'session.json')
  const file = await open(sessionPath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size > 536870912) throw new Error('The original native session file is unsafe')
    const source = await lstat(sessionPath)
    if (source.isSymbolicLink() || source.dev !== before.dev || source.ino !== before.ino || source.size !== before.size || source.mtimeMs !== before.mtimeMs || source.ctimeMs !== before.ctimeMs) throw new Error('The original native session file is unsafe')
    await assertOwnedPathsPermissions([...directories, sessionPath])
    const parser = new SessionJson(false), decoder = new TextDecoder('utf-8', { fatal: true }), buffer = Buffer.alloc(32768)
    let offset = 0
    while (offset < before.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, before.size - offset), offset)
      if (!bytesRead) throw new Error('The original native session ended early')
      offset += bytesRead; parser.write(decoder.decode(buffer.subarray(0, bytesRead), { stream: true }))
    }
    parser.write(decoder.decode()); parser.finish(sessionId)
    const after = await file.stat(), cwd = parser.values.get('meta.primary_cwd'), role = parser.values.get('meta.agent_profile'), model = parser.values.get('meta.model_profile_id')
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('The original native role, model or directory is unavailable; current defaults were not substituted')
    return { cwd: cwd as string, configuration: { role, model } }
  } finally { await file.close() }
}

export async function verifySavedSessionWorkspace(installation: ChrysInstallation, native: { sessionId: string; cwd: string }) {
  let saved
  try { saved = await readSavedSession(installation, native.sessionId) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('原 iCode 会话未保存或已删除；没有启动新会话。', { cause: error })
    throw error
  }
  if (saved.cwd !== native.cwd) {
    let sameCanonical = false
    try {
      sameCanonical = await realpath(saved.cwd) === await realpath(native.cwd)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!sameCanonical) throw new Error('原 iCode 会话的工作目录已变化，无法恢复。')
  }
}
