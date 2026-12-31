// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  ConfigurationLibraryUpgradeRequired,
  type ConfigurationChange,
  type ConfigurationField,
  type ConfigurationLibraryStatus,
  type ConfigurationLoadState,
} from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import {
  isConfigurationFollowupError,
  isConfigurationSaveBlockedError,
  isConfigurationSaveUnconfirmedError,
} from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'

export const unsupportedConfigurationCategoryMessage = '当前工具不支持此配置类别。'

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

export function legacyLibraryUpgradeMessage(status: Extract<ConfigurationLibraryStatus, { state: 'legacy' }>): string {
  return `本机资源库为旧格式，暂时无法使用公共资源。请使用 teams-resource-upgrade Skill 升级，原资源和应用关系已保留。文件位置：${status.paths.join('、')}`
}

export function legacyLibraryUpgradeError(status: Extract<ConfigurationLibraryStatus, { state: 'legacy' }>): ConfigurationLibraryUpgradeRequired {
  return new ConfigurationLibraryUpgradeRequired(status, legacyLibraryUpgradeMessage(status))
}

export function configurationErrorMessage(error: unknown): string {
  if (isConfigurationSaveUnconfirmedError(error)) {
    return error.changed
      ? '配置文件已变化，草稿已保留。请重新读取并核对差异后保存。'
      : '尚未确认是否保存成功。请先检查保存结果，修改已保留。'
  }
  if (isConfigurationSaveBlockedError(error)) {
    return '此配置文件上次保存的结果尚未确认。请检查上次保存结果，当前草稿已保留。'
  }
  if (isConfigurationFollowupError(error)) {
    const cause = error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : undefined
    return cause !== undefined
      ? `本地配置已保存，公共资源关联更新失败：${configurationErrorMessage(cause)}`
      : error.message
  }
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

export function configurationFieldError(field: ConfigurationField): string | undefined {
  if (field.error) return field.error
  if (field.kind === 'number' && field.value !== '') {
    const number = Number(field.value)
    if (!Number.isFinite(number)) return '请输入有效数字。'
    if (field.integer && !Number.isInteger(number)) return '请输入整数。'
    if (field.min !== undefined && number < field.min) return `请输入不小于 ${field.min} 的数字。`
    if (field.max !== undefined && number > field.max) return `请输入不大于 ${field.max} 的数字。`
  }
  if (field.kind === 'toggle' && field.value !== '' && !['true', 'false'].includes(field.value)) return '此设置需要开启或关闭，当前值格式不正确。'
  return undefined
}
