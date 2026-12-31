// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChrysOperationDiagnostics, ChrysUpgradeOperation } from '../shared/chrys.js'
import { upgradeOutcome, upgradeLabels, upgradePreparation } from './upgrade-messages.js'
import { upgradeRunning, needsInstallationCheck } from '../shared/chrys.js'

export function redactInstallationDiagnostic(text: string): string {
  return text
    .replace(/-----BEGIN[^\n]*|-----END[^\n]*|^[A-Za-z0-9+/=]{64,}\r?$/gm, '[redacted key material]')
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?[^\s,;"}]+/gi, '$1[redacted]')
    .replace(/((?:[\w-]*(?:token|password|secret|api[_-]?key|credential)[\w-]*)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;"}]+)/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, '$1?[redacted]')
}

export async function operationDiagnostics(dataDir: string, operation: ChrysUpgradeOperation, history: ReadonlyMap<string, ChrysUpgradeOperation>, offset = 0): Promise<ChrysOperationDiagnostics> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('诊断日志偏移无效')
  const path = join(dataDir, 'diagnostics', `${operation.id}.log`)
  let text: string, nextOffset: number | undefined
  let before
  try {
    const directory = await lstat(join(dataDir, 'diagnostics'))
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('诊断日志目录不是普通目录')
    before = await lstat(path)
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (before) {
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('诊断日志不是普通文件')
    const file = await open(path, 'r')
    try {
      const current = await file.stat()
      if (current.dev !== before.dev || current.ino !== before.ino || !current.isFile()) throw new Error('诊断日志身份已变化')
      if (offset > current.size) throw new Error('诊断日志已变化，请从头读取')
      const start = Math.max(0, offset - 1), buffer = Buffer.alloc(32 * 1024 + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
      const chunk = buffer.subarray(0, bytesRead), end = start + bytesRead
      let first = offset ? (chunk[0] === 10 ? 1 : chunk.indexOf(10) + 1) : 0
      const last = end < current.size ? chunk.lastIndexOf(10) + 1 : bytesRead
      if (offset && !first) first = bytesRead
      text = last >= first ? chunk.subarray(first, last).toString('utf8') : ''
      if (first > 1 || last < first) text = '[过长日志行已省略]\n' + text
      if (end < current.size) nextOffset = last > first ? start + last : end
    } finally { await file.close() }
  } else text = '此任务尚未生成进程日志。请查看任务错误和检查记录。'
  const related: ChrysOperationDiagnostics['related'] = []
  for (const record of history.values()) {
    if ([operation.recoveryOf, operation.checkOf, operation.retryOf].includes(record.id)) related.push({ id: record.id, kind: 'original', state: record.state, result: record.result })
    else if (record.recoveryOf === operation.id || record.checkOf === operation.id || record.retryOf === operation.id) related.push({ id: record.id, kind: record.checkOf ? 'check' : 'recovery', state: record.state, result: record.result })
  }
  const controls = operation.control && !operation.controls?.some(item => item.id === operation.control?.id)
    ? [...(operation.controls ?? []), operation.control] : operation.controls
  const running = upgradeRunning(operation) && !operation.abandonedAt && operation.step !== 'restore'
  const preparation = upgradePreparation(operation)
  const installation = operation.confirmation && !operation.proof ? '旧任务标记为完成，未记录自动检查结果'
    : operation.installationEffect === 'target-verified' ? `iCode ${operation.actualVersion ?? operation.toVersion} 已安装并通过检查`
    : operation.installationEffect === 'previous-restored' ? '已恢复原版本，可继续使用'
    : needsInstallationCheck(operation) ? '尚未确认 iCode 能否正常启动'
    : operation.installationEffect === 'unchanged' || operation.proof?.preparationOnly ? '本次任务未更改程序安装'
    : '记录不足，尚未确认当前安装状态'
  const outcome = running ? {
    title: '升级进行中', stage: preparation?.stage, detail: '',
    cause: preparation?.title ?? operation.issue?.message ?? '当前未报告错误',
    nextAction: preparation?.detail || '等待当前步骤完成',
  } : upgradeOutcome(operation)
  const issue = operation.recoveryIssue ?? operation.cleanupIssue ?? operation.issue ?? operation.cleanupWarning
  const summary: NonNullable<ChrysOperationDiagnostics['summary']> = {
    title: outcome.title,
    stage: outcome.stage ?? upgradeLabels[operation.failedStep ?? operation.step ?? operation.issue?.step ?? operation.result ?? operation.state],
    cause: outcome.cause ?? outcome.title,
    installation: running && operation.state === 'installing' ? '正在更新并检查安装' : installation,
    nextAction: outcome.nextAction ?? outcome.detail,
    path: issue?.path, sourcePath: issue?.sourcePath, destinationPath: issue?.destinationPath,
  }
  const task = { toVersion: operation.toVersion, fromVersion: operation.fromVersion, actualVersion: operation.actualVersion, installationEntry: operation.installationEntry, resultEntry: operation.resultEntry, installationEffect: operation.installationEffect, cleanupComplete: operation.cleanupComplete, recoveryPath: operation.recoveryPath, retryOf: operation.retryOf }
  const result: ChrysOperationDiagnostics = { operationId: operation.id, state: operation.state, result: operation.result, summary, task, error: operation.error, issue: operation.issue, recoveryIssue: operation.recoveryIssue, cleanupWarning: operation.cleanupWarning, connectionWarning: operation.connectionWarning, cleanupIssue: operation.cleanupIssue, controls, confirmation: operation.confirmation, related, text, nextOffset }
  const redact = (value: unknown): unknown => typeof value === 'string' ? redactInstallationDiagnostic(value)
    : Array.isArray(value) ? value.map(redact) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)])) : value
  return redact(result) as ChrysOperationDiagnostics
}
