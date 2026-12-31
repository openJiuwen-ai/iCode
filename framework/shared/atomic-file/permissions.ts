// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { chmod, lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export type PathPermissionTier = 'private' | 'standard'

export interface PosixGroupEntry {
  name: string
  gid: number
  members: string[]
}

export interface PosixPasswdEntry {
  username: string
  uid: number
  gid: number
}

export interface UserPrivateGroupFacts {
  currentUid: number
  currentGid: number
  targetGid: number
  passwdEntries: PosixPasswdEntry[]
  groupEntries: PosixGroupEntry[]
}

export type UserPrivateGroupOutcome = { exclusive: true } | { exclusive: false; reason: string }

const LINUX_REGULAR_UID_MIN = 1000

const resolveTier = (privateOnly: boolean | PathPermissionTier = false): PathPermissionTier =>
  privateOnly === true || privateOnly === 'private' ? 'private' : 'standard'

const formatOctalMode = (mode: number): string => `0${(mode & 0o777).toString(8).padStart(3, '0')}`

export function parsePosixGroupEntries(content: string): PosixGroupEntry[] {
  const entries: PosixGroupEntry[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const fields = line.split(':')
    if (fields.length < 4 || !fields[0] || !fields[2]) continue
    const gid = Number(fields[2])
    if (!Number.isSafeInteger(gid) || gid < 0) continue
    const members = fields[3]!.split(',').map(member => member.trim()).filter(Boolean)
    entries.push({ name: fields[0], gid, members })
  }
  return entries
}

export function parsePosixPasswdEntries(content: string): PosixPasswdEntry[] {
  const entries: PosixPasswdEntry[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const fields = line.split(':')
    if (fields.length < 4 || !fields[0] || !fields[2] || !fields[3]) continue
    const uid = Number(fields[2])
    const gid = Number(fields[3])
    if (!Number.isSafeInteger(uid) || uid < 0 || !Number.isSafeInteger(gid) || gid < 0) continue
    entries.push({ username: fields[0], uid, gid })
  }
  return entries
}

export function evaluateUserPrivateGroup(facts: UserPrivateGroupFacts): UserPrivateGroupOutcome {
  if (facts.currentUid === 0) return { exclusive: false, reason: 'root-uid' }
  if (facts.targetGid !== facts.currentGid) return { exclusive: false, reason: 'non-primary-gid' }
  if (facts.passwdEntries.some(entry => entry.gid === facts.targetGid && entry.uid !== facts.currentUid)) {
    return { exclusive: false, reason: 'shared-primary-gid' }
  }
  const localUser = facts.passwdEntries.find(entry => entry.uid === facts.currentUid)
  const localGroup = facts.groupEntries.find(entry => entry.gid === facts.targetGid)
  if (localUser) {
    if (!localGroup) return { exclusive: false, reason: 'group-not-found' }
    if (localGroup.name !== localUser.username) return { exclusive: false, reason: 'group-name-mismatch' }
    if (localGroup.members.some(member => member !== localUser.username)) {
      return { exclusive: false, reason: 'shared-group-members' }
    }
    return { exclusive: true }
  }
  if (facts.currentUid < LINUX_REGULAR_UID_MIN) return { exclusive: false, reason: 'system-uid' }
  if (facts.targetGid !== facts.currentUid) return { exclusive: false, reason: 'unverified-nss-gid' }
  if (localGroup) return { exclusive: false, reason: 'local-group-conflict' }
  return { exclusive: true }
}

async function inspectLinuxUserPrivateGroup(currentUid: number, currentGid: number, targetGid: number): Promise<UserPrivateGroupOutcome> {
  if (currentUid === 0) return { exclusive: false, reason: 'root-uid' }
  if (targetGid !== currentGid) return { exclusive: false, reason: 'non-primary-gid' }
  let passwdText: string
  try {
    passwdText = await readFile('/etc/passwd', 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { exclusive: false, reason: `passwd-unreadable(${code ?? 'error'})` }
  }
  let groupText: string
  try {
    groupText = await readFile('/etc/group', 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { exclusive: false, reason: `group-unreadable(${code ?? 'error'})` }
  }
  return evaluateUserPrivateGroup({
    currentUid,
    currentGid,
    targetGid,
    passwdEntries: parsePosixPasswdEntries(passwdText),
    groupEntries: parsePosixGroupEntries(groupText),
  })
}

async function checkPath(
  path: string,
  tier: PathPermissionTier,
  upgCache: Map<number, Promise<UserPrivateGroupOutcome>>,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const info = await lstat(path)
  if (info.isSymbolicLink()) return { ok: false, message: 'unsafe-path: symbolic link is not allowed' }
  if (!info.isFile() && !info.isDirectory()) return { ok: false, message: 'unsafe-path: regular file or directory is required' }
  if (process.platform === 'win32') return { ok: true }
  const entryKind = info.isDirectory() ? 'directory' : 'file'
  const prefix = tier === 'private'
    ? 'unsafe-path: private filesystem ownership or permissions required'
    : 'unsafe-path: filesystem ownership or permissions'
  const currentUid = process.getuid?.()
  if (currentUid !== undefined && info.uid !== currentUid) {
    return { ok: false, message: `${prefix} (${entryKind} uid=${info.uid}, expected=${currentUid})` }
  }
  const modeMask = tier === 'private' ? 0o077 : 0o022
  const violatedBits = info.mode & modeMask
  if (violatedBits === 0) return { ok: true }
  if (
    tier === 'standard'
    && process.platform === 'linux'
    && violatedBits === 0o020
    && currentUid !== undefined
    && process.getgid !== undefined
  ) {
    const currentGid = process.getgid()
    let pending = upgCache.get(info.gid)
    if (!pending) {
      pending = inspectLinuxUserPrivateGroup(currentUid, currentGid, info.gid)
      upgCache.set(info.gid, pending)
    }
    const outcome = await pending
    if (outcome.exclusive) return { ok: true }
    return {
      ok: false,
      message: `${prefix} (${entryKind} mode=${formatOctalMode(info.mode)}, gid=${info.gid}, ${outcome.reason})`,
    }
  }
  return {
    ok: false,
    message: `${prefix} (${entryKind} mode=${formatOctalMode(info.mode)}, gid=${info.gid})`,
  }
}

export async function assertOwnedPathsPermissions(paths: string[], privateOnly: boolean | PathPermissionTier = false): Promise<void> {
  const tier = resolveTier(privateOnly)
  const upgCache = new Map<number, Promise<UserPrivateGroupOutcome>>()
  for (const path of new Set(paths)) {
    const outcome = await checkPath(path, tier, upgCache)
    if (!outcome.ok) throw new Error(outcome.message)
  }
}

export async function assertOwnedPathPermissions(path: string, privateOnly: boolean | PathPermissionTier = false): Promise<void> {
  await assertOwnedPathsPermissions([path], privateOnly)
}

export async function protectPrivatePath(path: string): Promise<void> {
  const info = await lstat(path)
  if (info.isSymbolicLink()) throw new Error('unsafe-path: cannot protect a symbolic link')
  if (!info.isFile() && !info.isDirectory()) throw new Error('unsafe-path: private path must be a regular file or directory')
  if (process.platform !== 'win32') await chmod(path, info.isDirectory() ? 0o700 : 0o600)
}

export async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('unsafe-path: private directory must be a regular directory')
  await protectPrivatePath(path)
}

export interface ContainedPathOptions {
  allowRoot?: boolean
  allowMissingTarget?: boolean
}

export async function assertContainedPath(
  root: string,
  target: string,
  options: ContainedPathOptions = {},
): Promise<string> {
  if (!root || !target || root.includes('\0') || target.includes('\0')) {
    throw new Error('unsafe-path: root and target must be non-empty paths without NUL bytes')
  }
  const resolvedRoot = resolve(root)
  const resolvedTarget = resolve(target)
  const rel = relative(resolvedRoot, resolvedTarget)
  const escaped = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  if (escaped || (!options.allowRoot && rel === '')) {
    throw new Error(`unsafe-path: target escapes root boundary (${resolvedTarget} outside ${resolvedRoot})`)
  }

  const rootInfo = await lstat(resolvedRoot)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('unsafe-path: root boundary must be a real directory')
  }

  if (rel !== '') {
    const segments = rel.split(sep).filter(Boolean)
    let cursor = resolvedRoot
    for (let index = 0; index < segments.length; index++) {
      cursor = join(cursor, segments[index]!)
      const isFinal = index === segments.length - 1
      let info
      try {
        info = await lstat(cursor)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && options.allowMissingTarget) {
          return resolvedTarget
        }
        throw error
      }
      if (info.isSymbolicLink()) {
        throw new Error(`unsafe-path: symbolic link is not allowed inside root boundary (${cursor})`)
      }
      if (!isFinal && !info.isDirectory()) {
        throw new Error(`unsafe-path: non-directory ancestor inside root boundary (${cursor})`)
      }
    }
  }
  return resolvedTarget
}

export async function removeContainedPath(
  root: string,
  target: string,
  options: { force?: boolean; allowRoot?: boolean } = {},
): Promise<void> {
  const force = options.force ?? false
  let resolvedTarget: string
  try {
    resolvedTarget = await assertContainedPath(root, target, {
      allowRoot: options.allowRoot,
      allowMissingTarget: force,
    })
  } catch (error) {
    if (force && (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  await rm(resolvedTarget, { recursive: true, force })
}
