// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { legacyReinstall, needsInstallationCheck, type ChrysUpgradeOperation, type UpgradeResult, type UpgradeState, type UpgradeStep } from '../shared/chrys.js'

export const upgradeLabels: Record<UpgradeState | UpgradeResult | UpgradeStep, string> = {
  preparing: '准备升级', installing: '安装待检查', finished: '已结束',
  prepare: '准备升级', download: '下载与校验', wait: '检查会话', remove: '切换安装', install: '安装', verify: '检查安装', restore: '恢复原版本',
  completed: '升级完成', 'rolled-back': '已恢复原版本', failed: '升级未完成', cancelled: '已取消升级',
}

export function upgradePreparation(op: ChrysUpgradeOperation) {
  if (op.step !== 'wait' || op.result) return
  const rows = op.idleWait?.blockers ?? []
  const count = op.idleWait?.totalSessions ?? new Set(rows.flatMap(row => row.sessions?.map(session => session.id) ?? [])).size
  if (count) {
    const attempted = op.control?.kind === 'terminate'
    const title = attempted ? '还有 ' + count + ' 个会话未退出' : '需要退出 ' + count + ' 个会话'
    const detail = attempted && op.control?.state === 'failed' ? '请在原终端退出剩余会话，退出后将自动继续。' : '退出后自动继续。'
    return { stage: '退出会话', title, count, detail }
  }
  if (rows.length) return { stage: '检查占用', title: '还有程序正在使用 iCode', count, detail: '请关闭正在使用 iCode 的程序，关闭后将自动继续。' }
  const stage = op.idleWait ? '检查会话' : '准备安装'
  return { stage, title: '正在' + stage + '…', count, detail: '' }
}

type FailureContext = Pick<ChrysUpgradeOperation, 'error' | 'issue' | 'failedStep' | 'toVersion' |
  'actualVersion' | 'installationEffect' | 'recoveryTarget' | 'verificationScope' | 'proof'> & Partial<Pick<ChrysUpgradeOperation, 'state' | 'step'>>

const result = (title: string, detail = '') => ({ title, detail })
const permissions = result('没有权限读写安装文件', '请检查文件权限。')
const network = result('安装包下载失败', '请检查网络连接。')
const problems = new Map([
  ['disk-full', result('磁盘空间不足', '请清理磁盘空间。')],
  ['file-busy', result('还有程序正在使用 iCode', '请关闭占用文件的程序。')],
  ['installation-write', permissions], ['installation-access', permissions], ['directory-access', permissions],
  ['file-transfer', result('未能更新安装文件', '请检查安装目录。')],
  ['backup-unavailable', result('无法使用原版本备份')], ['backup-invalid', result('原版本备份已变化')],
  ['backup-missing', result('找不到原版本备份')], ['uninstall-failed', result('未能移除旧版程序')],
  ['package-version-unknown', result('无法确认安装包版本')],
  ['target-changed', result('检测到 iCode 安装发生变化', '请确认安装位置。')],
  ['network', network],
  ['newer-installed', result('已安装更高版本，无需降级', '请检查可用更新。')],
  ['evidence-missing', result('缺少原任务核验记录', '请先恢复原始记录，再检查安装状态。')],
  ['evidence-unreadable', result('原任务核验记录无法读取', '请核对原始记录及文件权限，再检查安装状态。')],
  ['session-access', result('无法检查正在使用的会话', '检查会话目录和进程访问权限后重新检查。')],
  ['data-overlap', result('当前安装位置无法安全更新', '为保护配置和会话，已停止操作。请检查安装位置。')],
  ['data-changed', result('上次检查时配置文件发生变化', '已保留当前配置，请核对更改后再检查安装。')],
  ['package-unavailable', result('此版本暂无适用于当前系统的安装包', '请选择适用于本机的版本。')],
  ['configuration-access', result('当前安装位置无法安全更新', '请检查安装位置和文件夹权限。')],
  ['package-invalid', result('安装包校验失败', '安装包可能不完整，已停止安装。')],
  ['package-structure', result('安装包解压或结构校验未通过', '请重新下载，若仍失败请联系管理员检查安装包。')],
])

function recordedProblem(text: string, restoring: boolean) {
  const message = restoring ? text.replace(/^iCode recovery /, 'iCode ') : text
  if (/^iCode version mismatch: expected .+, got unknown(?:;|$)/.test(message)) return 'version-unknown'
  if (/^staged iCode runtime does not report \S+ \(got [^)]+\)/.test(message)) return 'package-version'
  if (message.startsWith('staged iCode runtime does not report ')) return 'package-version-unknown'
  if (restoring && /^spawn .+[\\/]previous-chrys(?:\.exe)? failed \(ENOENT\)/.test(message)) return 'backup-unavailable'
  if (message.startsWith('iCode version mismatch: expected ')) return 'version-mismatch'
  if (message.startsWith('iCode startup check failed (')) return 'startup-failed'
  if (/^(?:iCode|uv recovery) install failed \(/.test(message)) return 'installer-failed'
  if (message.startsWith('uv tool uninstall failed (')) return 'uninstall-failed'
}

function installationProblem(issue: FailureContext['issue'], text: string, restoring: boolean) {
  const code = text && (!issue || issue.code === 'execution-failed') ? recordedProblem(text, restoring) : issue?.code
  const version = restoring ? '原版本' : '新版本'
  switch (code) {
    case 'startup-failed': return result(version + '未通过启动检查')
    case 'installer-failed': return result(version + '安装程序执行失败')
    case 'version-mismatch': return result(restoring ? '恢复后的版本与原版本不符' : '安装的版本与所选版本不符')
    case 'version-unknown': return result(restoring ? '无法确认恢复后的版本号' : '无法确认安装的版本号')
    case 'package-version': return result(restoring ? '备份版本与原版本不符' : '安装包版本与所选版本不符')
    case 'file-transfer': if (['EPERM', 'EACCES', 'EROFS'].includes(issue?.systemCode ?? '')) return permissions
  }
  return problems.get(code ?? '')
}

function rollbackMessage(op: ChrysUpgradeOperation) {
  const restored = op.result === 'rolled-back' && op.installationEffect === 'previous-restored'
  const inProgress = !op.result && op.step === 'restore'
  if (!restored && !inProgress && !needsInstallationCheck(op) && op.result !== 'failed') return
  const [initial, recovery] = (op.verificationScope ? '' : op.error ?? '').split(/; (?:uv )?recovery failed: /, 2)
  const step = op.failedStep ?? op.issue?.step
  const restoring = step === 'restore'
  if (!restored && !inProgress && !op.recoveryIssue && !restoring && recovery === undefined) return undefined
  const original = restoring ? undefined : installationProblem(op.issue, initial, false)
  const reason = original?.title ?? (step === 'verify' ? '新版本未通过检查' : '新版本安装失败')
  if (inProgress) return { title: reason + '，正在恢复原版本…', detail: '', cause: reason, nextAction: '等待原版本恢复完成。' }
  if (restored) {
    const nextAction = original?.detail || '可稍后重新升级。'
    return { title: reason + '，已恢复 ' + (op.actualVersion ?? op.fromVersion ?? '原版本'),
      detail: '原版本可继续使用。' + nextAction, cause: reason, nextAction }
  }
  const failure = installationProblem(op.recoveryIssue ?? (restoring ? op.issue : undefined), recovery ?? (restoring ? initial : ''), true)
  const cause = failure?.title ?? '无法确定恢复失败的原因'
  const nextAction = (failure?.detail ?? '') + '请修复安装后再启动 iCode。'
  const title = restoring ? '原版本未能恢复' : reason + '，原版本也未能恢复'
  return { title, detail: (cause === reason ? '' : cause + '。') + nextAction, cause, nextAction }
}

function legacyFailure(op: FailureContext) {
  const { issue, error: text = '' } = op
  const code = issue?.code
  const step = op.failedStep ?? issue?.step
  const oldScan = step === 'wait' && !op.recoveryTarget
    && (!op.installationEffect || op.installationEffect === 'unchanged') && (!op.proof || op.proof.effect === 'unchanged')
  const denied = code === 'directory-access' || (!code || code === 'execution-failed') && /(?:^|[\s:(])(?:EPERM|EACCES|EROFS)\b|access is denied/i.test(text)
  const busy = /\b(?:EBUSY|ETXTBSY)\b/i.test(text)
  if (oldScan) {
    const path = (issue?.path ?? /(?:scandir|open|lstat|readdir)\s+['"]([^'"]+)['"]/i.exec(text)?.[1] ?? '').replaceAll('\\','/')
    const detail = '当前版本已调整检查范围。'
    if ((code === 'file-busy' || busy) && /\/settings\.yaml$/i.test(path)) return result('上次升级时配置文件被占用', detail)
    if ((denied || code === 'configuration-access') && /\/sessions\/[a-f0-9-]{12,36}\/(?:background|trajectory|tool_results)(?:\/|$)/i.test(path))
      return result('上次升级在检查历史会话时中断', detail)
    if (code === 'configuration-access' && /\/(?:settings\.yaml|\.env|(?:agents|models|mcp|hooks|skills)\/.+)$/i.test(path))
      return result('上次升级在检查配置文件时中断', detail)
  }
  if (code === 'configuration-access') return result('上次升级无法读取配置', '请检查配置目录的读取权限。')
  if (denied && !issue?.path) return result('上次升级遇到文件权限问题', '旧记录未保存具体位置，请检查文件权限。')
  if (code && code !== 'execution-failed') return
  if (/data changed during installation/i.test(text)) return result('上次检查时配置文件发生变化', '现有文件已保留。')
  if (/checksum mismatch/i.test(text)) return problems.get('package-invalid')
  if (step === 'download' && /^(?:iCode package |unsafe path in iCode package|cannot inspect iCode archive|failed to extract iCode package)/i.test(text))
    return problems.get('package-structure')
  if (busy) return problems.get('file-busy')
  if (/\bENOSPC\b/i.test(text)) return problems.get('disk-full')
  if (/fetch failed|failed to fetch|download failed/i.test(text)) return network
  if (step === 'download' && !text && !issue) return result('安装包下载中断')
}

export function upgradeFailure(op: FailureContext) {
  const { issue } = op
  const step = op.failedStep ?? issue?.step
  const text = op.verificationScope ? '' : op.error ?? ''
  const known = (!op.verificationScope ? legacyFailure(op) : undefined) ?? installationProblem(issue, text, false)
  if (known) return known
  if (issue && (issue.code.startsWith('maintenance-lock-') || ['session-reopened', 'session-changing', 'session-timeout'].includes(issue.code)))
    return result(issue.message, issue.guidance)
  if (op.installationEffect === 'target-verified') return result((op.actualVersion ?? op.toVersion) + ' 已安装', '请重新检查安装状态。')
  if (op.state === 'installing' && !op.step && !issue && !op.error)
    return result('上次升级意外中断', '继续后将自动检查当前安装。')
  if (step === 'restore') return result('未能恢复原版本', '请检查当前安装并修复。')
  if (step === 'verify' || step === 'install' || step === 'remove')
    return result(step === 'verify' ? '新版本未通过检查' : '新版本安装失败', '请核对当前安装。')
  if (step === 'download') return network
  if (step === 'prepare' && op.verificationScope) return result('暂时无法开始升级', '请重新检查安装信息。')
  return result('上次升级未完成')
}

type Outcome = { title: string; detail: string; cause?: string; nextAction?: string; stage?: string; danger?: boolean }

export function upgradeOutcome(op: ChrysUpgradeOperation): Outcome {
  const checking = needsInstallationCheck(op)
  const controlFailed = op.control?.state === 'failed' && op.control.kind === 'reconcile'
  const rollback = !controlFailed && rollbackMessage(op)
  if (rollback) return { ...rollback, stage: '恢复原版本', danger: checking }
  if (op.abandonedAt) return checking
    ? { title: '安装仍需检查', detail: '已放弃升级。修复后请点击“检查当前安装”。' }
    : { title: '已放弃上次升级', detail: '', nextAction: '可发起新的升级' }
  if (op.result === 'cancelled') return { title: '升级已取消', detail: '', cause: '已按要求取消升级', nextAction: '无需处理。需要时可重新发起升级。' }
  if (op.result === 'rolled-back') return {
    title: op.actualVersion && op.actualVersion === op.fromVersion ? '上次记录显示已恢复 ' + op.actualVersion : '暂时无法确认原版本是否可用',
    detail: '请重新读取版本，确认当前安装。',
  }
  if (op.result === 'completed' || checking && op.installationEffect === 'target-verified' && op.cleanupComplete === false && !controlFailed) {
    const version = op.actualVersion ?? op.toVersion
    const title = op.repair ? '已修复 iCode ' + version : op.previousMethod === 'none' ? '已安装 iCode ' + version : '已升级至 ' + version
    const cleanup = op.cleanupComplete === false
    const warnings = [cleanup && (op.cleanupIssue?.message ?? '上次升级的清理结果未确认'), op.connectionWarning && '旧版会话服务未能正常退出', op.cleanupWarning?.message].filter(Boolean)
    const detail = cleanup ? op.cleanupIssue?.guidance ?? '请在实例管理中重新检查。'
      : op.connectionWarning ? '旧版会话服务未关闭。若会话异常，请重启 Teams。'
      : op.cleanupWarning ? '临时文件未清理，后续维护时将再次清理。' : ''
    return { title: cleanup ? version + ' 已安装，清理仍需检查' : title, detail,
      stage: cleanup ? op.cleanupIssue?.code === 'lock-release' ? '解除安装目录占用' : '完成升级检查' : op.connectionWarning ? '更新后台会话服务' : undefined,
      cause: warnings.join('。') || '无', nextAction: detail || '可以启动 iCode' }
  }
  if (op.issue?.code === 'command-environment') return {
    title: '已安装 iCode ' + (op.actualVersion ?? op.toVersion), detail: '终端命令尚未配置，可在 Teams 内使用。',
    cause: '终端命令配置未完成', nextAction: '可通过完整路径启动，无需重新安装。',
  }
  const failure = upgradeFailure(op)
  if (checking && legacyReinstall(op) && ['installation-unverified', 'data-changed', 'evidence-missing', 'evidence-unreadable'].includes(op.issue?.code ?? ''))
    return { title: '旧版 Teams 的安装任务未完成', detail: '可重新安装 iCode，保留当前配置和会话，或放弃任务。', cause: failure.title }
  if (checking && (!op.issue || ['execution-failed', 'installation-unverified'].includes(op.issue.code)))
    return { title: failure.title, detail: '请检查安装状态，确认 iCode 能否正常启动。' }
  return { ...failure, cause: op.issue?.code === 'file-transfer' || op.issue?.code === 'backup-missing' ? op.issue.message : failure.title }
}
