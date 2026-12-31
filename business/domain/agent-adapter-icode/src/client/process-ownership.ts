// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { hostPathKey as identity } from './installation-path.js'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { acquireChrysLock } from './operation-lock.js'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'

declare const configurationLease: unique symbol
export type IcodeConfigurationLease = { readonly [configurationLease]: true }
const configurationLeases = new WeakMap<IcodeConfigurationLease, { entry: string; assertHeld(): void }>()

export async function withIcodeConfigurationLock<T>(entry: string, work: (lease: IcodeConfigurationLease) => Promise<T>): Promise<T> {
  const release = await acquireFileLock(join(dirname(entry), '.chrys-management.lock'))
  const lease = Object.freeze({}) as IcodeConfigurationLease
  configurationLeases.set(lease, { entry: identity(entry), assertHeld: release.assertHeld })
  try { return await work(lease) }
  finally { configurationLeases.delete(lease); await release() }
}

interface OwnedIcodeProcess {
  entry: string
  kind: 'session' | 'maintenance'
  verifiedRuntime?: string
  sessions?: () => Array<{ id: string; title?: string }>
  stop?: () => Promise<void>
}
export const sessionIds = (sessions?: { id: string }[]) => JSON.stringify(sessions?.map(session => session.id).sort() ?? [])
const owned = new Map<number, OwnedIcodeProcess & { registration: symbol }>()
const maintained = new Set<string>()
const awaitingReview = new Map<string, Set<symbol>>()
export function registerIcodeProcess(pid: number, value: OwnedIcodeProcess) {
  const owner = { ...value, registration: Symbol() }
  owned.set(pid, owner)
  return () => { if (owned.get(pid) === owner) owned.delete(pid) }
}
export const icodeProcessOwner = (pid: number) => owned.get(pid)
export function requireIcodeReview(entry: string) {
  const key = identity(entry), token = Symbol()
  const holders = awaitingReview.get(key) ?? new Set<symbol>()
  holders.add(token); awaitingReview.set(key, holders)
  return () => { holders.delete(token); if (!holders.size) awaitingReview.delete(key) }
}
export function maintainIcode(entry: string) {
  const key = identity(entry)
  if (awaitingReview.has(key)) throw new Error('此 iCode 的上次维护结果待核对')
  if (maintained.has(key)) throw new Error('此 iCode 安装正在维护')
  maintained.add(key)
  return () => { maintained.delete(key) }
}
export function assertIcodeIdle(entry: string) {
  if (awaitingReview.has(identity(entry))) throw new Error('此 iCode 的上次维护结果待核对，请先处理原任务')
  if (maintained.has(identity(entry))) throw new Error('此 iCode 安装正在升级，请等待完成后再启动新会话')
}
export function assertIcodeConfigurationLease(entry: string, lease: IcodeConfigurationLease) {
  assertIcodeIdle(entry)
  const held = configurationLeases.get(lease)
  if (!held || held.entry !== identity(entry)) throw new Error('iCode configuration lock lease is invalid or expired')
  held.assertHeld()
}
export async function assertIcodeMayStart(entry: string, lease?: IcodeConfigurationLease) {
  assertIcodeIdle(entry)
  if (lease) {
    assertIcodeConfigurationLease(entry, lease)
    return
  }
  const path = join(dirname(entry), '.chrys-management.lock')
  let file
  try { file = await open(path, 'r') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(`无法核对 iCode 维护锁，请等待维护完成或检查访问权限：${(error as NodeJS.ErrnoException).code}`)
  }
  await file.close()
  if (process.platform !== 'win32') { const release = await acquireChrysLock(path); await release() }
  if (maintained.has(identity(entry))) throw new Error('此 iCode 安装正在升级，请等待完成后再启动新会话')
}
