// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { download } from './format.js'
import type { DataProduct, DataRecordSummary } from './types.js'

export const csvEscape = (value: string): string => {
  const escaped = `"${value.replace(/"/g, '""')}"`
  return /^[=+\-@\t]/.test(value) ? `'${escaped}` : escaped
}

export const exportRecords = (personal: boolean, product: DataProduct, format: 'json' | 'csv', items: DataRecordSummary[]): void => {
  if (!items.length) return
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  if (format === 'json') {
    download(`${product.id}-${stamp}.json`, 'application/json', JSON.stringify(items, null, 2))
    return
  }
  const headers = ['会话ID', '首次输入', ...(personal ? [] : ['团队', '用户', '用户名']), '开始时间', '结束时间', '检查点', '快照', '模型', '工具', ...(personal ? ['Tokens'] : []), '对象引用', '内容摘要', '内容字节', '格式版本']
  const rows = items.map(item => [
    item.session_id,
    item.preview,
    ...(personal ? [] : [item.team_id, item.user_id, item.user_name ?? '']),
    item.started_at,
    item.ended_at ?? '',
    item.checkpoint_reason,
    item.snapshot_id,
    item.index.model ?? '',
    item.index.tools.join('; '),
    ...(personal ? [String(item.total_tokens ?? '')] : []),
    item.object.ref,
    item.object.sha256,
    String(item.object.bytes),
    `v${item.object.format_version}`,
  ].map(csvEscape).join(','))
  download(`${product.id}-${stamp}.csv`, 'text/csv;charset=utf-8', `\uFEFF${headers.map(csvEscape).join(',')}\n${rows.join('\n')}`)
}
