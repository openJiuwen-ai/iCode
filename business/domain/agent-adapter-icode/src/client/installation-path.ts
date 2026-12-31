// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep, win32 } from 'node:path'
import type { ChrysUpgradeOperation } from '../shared/chrys.js'

function windowsEntryKey(entry: string) {
  const path = entry.replaceAll('/', '\\')
  if (!/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\)/i.test(path) || path.startsWith('\\\\?\\') || path.startsWith('\\\\.\\')) return entry
  return win32.normalize(path).toLowerCase()
}

export async function sameInstallationEntry(entry: string, candidate: string) {
  if (entry === candidate) return true
  if (process.platform !== 'win32' || windowsEntryKey(entry) !== windowsEntryKey(candidate)) return false
  if (win32.normalize(entry) === win32.normalize(candidate)) return true
  try {
    return await realpath(entry) === await realpath(candidate)
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return false
  }
}

export async function resolveKnownEntry(entry: string, candidates: string[]) {
  if (process.platform === 'win32' && !candidates.includes(entry)) {
    for (const candidate of candidates) if (await sameInstallationEntry(entry, candidate)) return candidate
  }
  return entry
}

export type OperationPaths = Pick<ChrysUpgradeOperation, 'installationEntry' | 'resultEntry' | 'proof' | 'recoveryTarget'>

export function operationEntries(op: OperationPaths) {
  return [...new Set([op.installationEntry, op.resultEntry, op.proof?.entry, op.recoveryTarget?.entry].filter((entry): entry is string => Boolean(entry)))]
}

export async function operationOwnsEntry(op: OperationPaths, entry: string) {
  for (const path of operationEntries(op)) if (await sameInstallationEntry(entry, path)) return true
  return false
}

export async function resolveRecovery(op: ChrysUpgradeOperation, entry: string) {
  const target = op.recoveryTarget
  if (!target) return
  const installationEntry = op.installationEntry && await sameInstallationEntry(entry, op.installationEntry) ? entry : op.installationEntry
  const destination = await sameInstallationEntry(entry, target.entry) ? entry : target.entry
  if (installationEntry !== entry && destination !== entry && !(op.resultEntry && await sameInstallationEntry(entry, op.resultEntry))) return
  return { ...op, installationEntry, recoveryTarget: { ...target, entry: destination } }
}

export function resolveOperationOwner(op: ChrysUpgradeOperation | undefined, installations: readonly { entry: string }[], platform = process.platform) {
  const origin = op?.installationEntry
  const target = op?.recoveryTarget
  const result = op?.previousMethod === 'uv' && op.resultEntry === origin && target?.identity?.launcher
    ? target.entry : op?.resultEntry
  if (origin && result && result !== origin && installations.some(item => item.entry === origin)
    && !installations.some(item => item.entry === result)) return origin
  const owner = result ?? origin ?? target?.entry ?? op?.proof?.entry
  if (!owner || platform !== 'win32' || installations.some(item => item.entry === owner)) return owner
  const key = windowsEntryKey(owner)
  const matches = installations.filter(item => windowsEntryKey(item.entry) === key)
  return matches.length === 1 ? matches[0].entry : owner
}

export function containsPath(parent: string, child: string) {
  const part = relative(parent, child)
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)
}

export function hostPathKey(path: string) {
  const absolute = resolve(path)
  return process.platform === 'win32' ? windowsEntryKey(absolute) : absolute
}

export function sameHostPath(left: string | null | undefined, right: string | null | undefined) {
  return left === right || Boolean(left && right && hostPathKey(left) === hostPathKey(right))
}

export function launcherName(path: string, platform: NodeJS.Platform) {
  const name = basename(path)
  return platform === 'win32' ? name.toLowerCase() : name
}

export function orderedLockDirectories(paths: string[]) {
  const directories = new Map<string, string>()
  for (const path of paths) {
    const key = hostPathKey(path)
    if (!directories.has(key)) directories.set(key, path)
  }
  return [...directories.keys()].sort().map(key => directories.get(key)!)
}
