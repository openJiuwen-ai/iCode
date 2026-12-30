// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import type { ChrysUpgradeOperation, UpgradeStep } from '../../shared/chrys.js'

export const UPGRADE_STEP_LABELS: Record<UpgradeStep, string> = {
  prepare: '准备',
  download: '下载安装包',
  wait: '等待退出',
  remove: '卸载旧版',
  install: '安装',
  verify: '核验版本与启动',
  restore: '恢复原版本',
}

export function extractErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/^Error:\s*/i, '').trim()
}

export function formatActionError(error: unknown): string {
  return failureMessage(error, actionErrorHint(error))
}

function actionErrorHint(error: unknown): string {
  const raw = extractErrorMessage(error)
  const lower = raw.toLowerCase()
  if (lower.includes('background maintenance is active')) return '后台正在检查 iCode 更新，请稍候完成后重试'
  if (lower.includes('upgrade is already running or awaiting confirmation')) return '已有进行中或需要检查的升级操作，请先查看当前状态'
  if (lower.includes('another icode operation is active') || lower.includes('icode maintenance is active') || lower.includes('icode operation is active')) return '已有其他 iCode 维护操作正在执行，请稍后重试'
  if (lower.includes('icode instance changed')) return '本机所选 iCode 实例已变化，请刷新确认后再操作'
  if (lower.includes('default installation path is occupied')) return '默认安装路径已被其他程序占用，请先检查该路径后再切换安装方式'
  if (lower.includes('icode version is unknown')) return '当前 iCode 版本未知，请先检查状态或使用修复功能'
  if (lower.includes('already at or above this version')) return '当前安装版本已达到或高于目标版本，无需重复升级'
  if (lower.includes('cannot be updated by teams')) return '当前 iCode 实例为外部或受限安装，不支持通过 Teams 升级'
  if (lower.includes('bound runtime maintenance requires')) return '当前实例通过保留工件绑定，需由安装所有者验证工件并重新绑定'
  if (lower.includes('close active sessions before uninstalling')) return '检测到活跃的 iCode 会话正在运行，请先关闭后再卸载'
  if (lower.includes('operation lock')) return '已有其他进程正在维护 iCode，请稍后重试'
  if (lower.includes('resolve the original icode operation')) return '请先处理或核对上一条未完成的操作记录'
  if (lower.includes('resolve icode discovery')) return '请先解决本机 iCode 探测问题并明确选择实例'
  return raw
}

export function upgradeDetailTooltip(operation: ChrysUpgradeOperation): string {
  const parts = [`目标 ${operation.toVersion}`]
  if (operation.failedStep) parts.push(`停在${UPGRADE_STEP_LABELS[operation.failedStep]}`)
  const effects: Record<string, string> = {
    unchanged: '原安装未改动',
    'previous-restored': `已恢复 ${operation.actualVersion ?? operation.fromVersion ?? '原版本'}`,
    'target-verified': `已安装 ${operation.actualVersion ?? operation.toVersion}`,
    unverified: '安装状态待核对',
  }
  if (operation.installationEffect && effects[operation.installationEffect]) parts.push(effects[operation.installationEffect])
  if (operation.recoveryPath) parts.push(`备份 ${operation.recoveryPath}`)
  return parts.join(' · ')
}
