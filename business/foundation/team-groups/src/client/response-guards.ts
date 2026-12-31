// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { GroupAdministrator, GroupPage } from '../contract.js'

export const groupDirectoryPagingUpgradeRequired = '当前服务端不支持团队目录分页，请先将服务端升级到匹配版本'

export const checkedGroupPage = <Entry>(value: unknown): GroupPage<Entry> => {
  if (Array.isArray(value)) throw new Error(groupDirectoryPagingUpgradeRequired)
  if (!value || typeof value !== 'object') throw new Error('invalid group page response')
  const page = value as Partial<GroupPage<Entry>>
  if (Array.isArray(page.groups) && page.total === undefined && Number.isSafeInteger(page.offset) && Number.isSafeInteger(page.limit)) {
    throw new Error(groupDirectoryPagingUpgradeRequired)
  }
  if (!Array.isArray(page.groups) || !Number.isSafeInteger(page.total) || page.total! < 0
    || !Number.isSafeInteger(page.revision) || page.revision! < 0
    || !Number.isSafeInteger(page.offset) || page.offset! < 0
    || !Number.isSafeInteger(page.limit) || page.limit! < 1
    || typeof page.hasMore !== 'boolean'
    || (page.nextOffset !== undefined && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset! < 0))) {
    throw new Error('invalid group page response')
  }
  return page as GroupPage<Entry>
}

export const groupAdministratorsUpgradeRequired = '当前服务端不支持仲裁者详情，请先将服务端升级到匹配版本'

export const checkedAdministrators = (value: unknown): GroupAdministrator[] => {
  if (!Array.isArray(value)) throw new Error('invalid administrators response')
  if (value.some(entry => typeof entry === 'string')) throw new Error(groupAdministratorsUpgradeRequired)
  if (value.some(entry => !entry || typeof entry !== 'object' || typeof (entry as GroupAdministrator).id !== 'string' || typeof (entry as GroupAdministrator).username !== 'string' || typeof (entry as GroupAdministrator).employeeNumber !== 'string')) throw new Error('invalid administrators response')
  return value as GroupAdministrator[]
}
