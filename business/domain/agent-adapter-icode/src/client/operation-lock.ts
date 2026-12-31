// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { tryAcquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { lstat } from 'node:fs/promises'
import { InstallationCheckError } from './installation-verification.js'

export function maintenanceFailure(path: string, reason: 'busy' | 'access' | 'invalid' | 'failed', cause?: unknown) {
  const [message, guidance] = reason === 'busy' ? ['iCode 正在进行其他操作', '等待其他操作完成后重新检查。']
    : reason === 'access' ? ['没有权限更新 iCode', '请检查当前用户对安装目录的写入权限。']
    : ['暂时无法检查安装状态', '请重新检查，若仍失败请查看诊断。']
  return new InstallationCheckError('maintenance-lock-' + reason, message, guidance, undefined, path, cause)
}

export async function acquireChrysLock(path: string): Promise<() => Promise<void>> {
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return
    if (error.code === 'EBUSY') throw maintenanceFailure(path, 'busy', error)
    if (error.code === 'EACCES' || error.code === 'EPERM') throw maintenanceFailure(path, 'access', error)
    throw error
  })
  if (info && !info.isFile()) throw maintenanceFailure(path, 'invalid')
  const release = await tryAcquireFileLock(path).catch(error => {
    const denied = ['EACCES', 'EPERM', 'EROFS'].includes(error.code) || error.message?.includes('System.UnauthorizedAccessException')
    throw maintenanceFailure(path, denied ? 'access' : 'failed', error)
  })
  if (!release) throw maintenanceFailure(path, 'busy', new Error('安装目录的维护锁已被占用'))
  return release
}
