// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationIssue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export const unverifiedVersionReadOnlyReason = '版本未验证'
export const unsupportedConfigurationCategoryMessage = '当前工具不支持此配置类别。'

export function configurationErrorMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (code === 'EACCES' || code === 'EPERM') return '没有权限访问此文件或目录。请检查权限后重试。'
  if (code === 'ENOENT') return '文件或目录已不存在。请重新读取列表。'
  if (code === 'ENOTDIR') return '此处应为文件夹，实际不是文件夹。请检查路径。'
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return '文件不是有效的 UTF-8 文本。请在外部编辑器中修复编码后重试。'
  const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : String(error)
  const messages: Record<string, string> = {
    'Native configuration directory must be a real directory': '配置路径不是普通文件夹，或使用了符号链接。请检查此路径。',
    'Native configuration file is not a regular file or exceeds the size limit': '配置来源不是普通文件、使用了符号链接，或文件超过大小限制。',
    'Native configuration file exceeds the size limit': '配置文件超过大小限制，无法读取。',
    'Native configuration file changed while opening': '文件在读取时发生变化，请重新读取。',
    'Native configuration file changed while reading': '文件在读取时发生变化，请重新读取。',
    'Native Agent source is no longer in this installation inventory': '当前清单中已找不到此配置，请重新读取列表。',
    'Native file changed; current draft retained. Reload the source before saving': '文件已被其他操作修改，当前草稿已保留。请重新读取并核对差异后保存。',
    'Native file changed while preparing save; draft retained': '保存前文件已发生变化，未覆盖文件，当前草稿已保留。',
    'Native save could not be verified; inspect the original source': '未能重新读取文件来验证保存结果，请检查保存结果。',
  }
  return messages[message] ?? message
}

export function localizedConfigurationIssue(error: unknown, location: Omit<ConfigurationIssue, 'message' | 'code'> = {}): ConfigurationIssue {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  return { ...location, code: code === 'EACCES' || code === 'EPERM' ? 'permission' : code === 'ENOENT' ? 'missing' : 'read', message: configurationErrorMessage(error) }
}
