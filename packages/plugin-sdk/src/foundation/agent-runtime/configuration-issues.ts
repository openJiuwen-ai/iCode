// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isRevisionConflict } from './configuration-contract.js'
import type { ConfigurationDocument, ConfigurationField, ConfigurationIssue } from './configuration-contract.js'

export function configurationErrorMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (code === 'EACCES' || code === 'EPERM') return '没有权限访问此文件或目录。请检查权限后重试。'
  if (code === 'ENOENT') return '文件或目录已不存在。请重新读取列表。'
  if (code === 'ENOTDIR') return '此处应为文件夹，实际不是文件夹。请检查路径。'
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return '文件不是有效的 UTF-8 文本。请在外部编辑器中修复编码后重试。'
  const message=error&&typeof error==='object'&&'message' in error&&typeof error.message==='string'?error.message:String(error)
  const messages:Record<string,string>={
    'Native configuration directory must be a real directory':'配置路径不是普通文件夹，或使用了符号链接。请检查此路径。',
    'Native configuration file is not a regular file or exceeds the size limit':'配置来源不是普通文件、使用了符号链接，或文件超过大小限制。',
    'Native configuration file exceeds the size limit':'配置文件超过大小限制，无法读取。',
    'Native configuration file changed while opening':'文件在读取时发生变化，请重新读取。',
    'Native configuration file changed while reading':'文件在读取时发生变化，请重新读取。',
    'Native Agent source is no longer in this installation inventory':'当前清单中已找不到此配置，请重新读取列表。',
    'Native file changed; current draft retained. Reload the source before saving':'文件已被其他操作修改，当前草稿已保留。请重新读取并核对差异后保存。',
    'Native file changed while preparing save; draft retained':'保存前文件已发生变化，未覆盖文件，当前草稿已保留。',
    'Native save could not be verified; inspect the original source':'未能重新读取文件来验证保存结果，请检查保存结果。',
  }
  return messages[message]??message
}

export function configurationIssue(error: unknown, location: Omit<ConfigurationIssue, 'message' | 'code'> = {}): ConfigurationIssue {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  return {...location, code: code === 'EACCES' || code === 'EPERM' ? 'permission' : code === 'ENOENT' ? 'missing' : 'read', message: configurationErrorMessage(error)}
}

export function normalizeConfigurationIssue(issue: string | ConfigurationIssue): ConfigurationIssue {
  return typeof issue === 'string' ? {message: issue} : issue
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

export class ConfigurationFollowupError extends Error {
  readonly code = 'configuration-followup-incomplete'
  constructor(readonly document: ConfigurationDocument, readonly retry: () => Promise<ConfigurationDocument>, error: unknown) {
    super(`本地配置已保存，公共资源关联更新失败：${configurationErrorMessage(error)}`, {cause: error})
  }
}

export class ConfigurationSaveUnconfirmedError extends Error {
  readonly code = 'configuration-save-unconfirmed'
  recover?: () => Promise<ConfigurationDocument>
  constructor(readonly operationId: string, readonly confirm: () => Promise<unknown>, error: unknown, readonly changed = false) {
    super(changed ? '配置文件已变化，草稿已保留。请重新读取并核对差异后保存。' : '尚未确认是否保存成功。请先检查保存结果，修改已保留。', {cause: error})
  }
}

export class ConfigurationSaveRejectedError extends Error {
  readonly code = 'configuration-save-rejected'
  readonly conflict: boolean
  constructor(error: unknown) {
    super(configurationErrorMessage(error), {cause:error})
    this.conflict = isRevisionConflict(error)
  }
}

export class ConfigurationSaveBlockedError extends Error {
  readonly code='configuration-save-blocked'
  constructor(readonly operationId:string,readonly check:()=>Promise<'saved'|'not-committed'|'changed'>) {
    super('此配置文件上次保存的结果尚未确认。请检查上次保存结果，当前草稿已保留。')
  }
}
export function isConfigurationSaveBlockedError(value:unknown):value is ConfigurationSaveBlockedError {
  const error=value as Partial<ConfigurationSaveBlockedError>|null
  return !!error&&error.code==='configuration-save-blocked'&&typeof error.operationId==='string'&&typeof error.check==='function'
}

export function isConfigurationSaveUnconfirmedError(value: unknown): value is ConfigurationSaveUnconfirmedError {
  const error=value as Partial<ConfigurationSaveUnconfirmedError>|null
  return !!error&&error.code==='configuration-save-unconfirmed'&&typeof error.message==='string'&&typeof error.operationId==='string'&&typeof error.confirm==='function'
}
export function isConfigurationFollowupError(value: unknown): value is ConfigurationFollowupError {
  const error=value as Partial<ConfigurationFollowupError>|null
  return !!error&&error.code==='configuration-followup-incomplete'&&typeof error.message==='string'&&!!error.document&&typeof error.retry==='function'
}
export function isConfigurationSaveRejectedError(value: unknown): value is ConfigurationSaveRejectedError {
  return !!value&&typeof value==='object'&&'code' in value&&value.code==='configuration-save-rejected'
}
