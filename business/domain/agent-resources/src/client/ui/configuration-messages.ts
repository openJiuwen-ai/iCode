// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationChange, ConfigurationLoadState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export const configurationSaveLabel = (state: ConfigurationLoadState): string =>
  state === 'verified' ? '已保存 · 已验证加载' : state === 'pending' ? '已保存 · 待重新加载' : '已保存 · 生效未确认'

export const configurationChangeDetails = (value: ConfigurationChange): string => [
  value.reason,
  `对象：${value.target.tool} · ${value.target.instance} · ${value.category}`,
  value.affectedCategories?.length && `修改范围：${value.affectedCategories.join('、')}`,
  value.path && `文件：${value.path}`,
  value.target.configRoot && `配置目标：${value.target.configRoot}`,
  value.target.cwd && `工作目录：${value.target.cwd}`,
  value.target.entry && `引擎：${value.target.entry} · ${value.target.version ?? '未报告版本'}`,
  `保存时间：${value.savedAt}`,
  `操作：${value.operationId}`,
  `配置版本：${value.revision ?? '未返回'}`,
  ...value.evidence.map(row => `${row.processId} / ${row.sessionId} · ${row.checkedAt} · ${row.method}`),
].filter(Boolean).join('\n')
