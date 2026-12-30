// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UnapplyAddress, UnapplyCompleted, UnapplyEffect, UnapplyPlan, UnapplyRequest, UnapplyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'

interface Confirmation { title: string; message: string; detail?: string; warning?: string; confirmText?: string; cancelText?: string; danger?: boolean }
interface Actions {
  plan(request: UnapplyAddress): Promise<UnapplyPlan>
  execute(request: UnapplyRequest): Promise<UnapplyResult>
  confirm(value: Confirmation): Promise<boolean>
}

export function unapplyConfirmation(plan: UnapplyPlan, removingCard = false): Confirmation {
  const modified = plan.category === 'mcp' && plan.policy.kind === 'remove-entry' && plan.policy.modified
  return {
    title: '取消应用', message: `将从 ${plan.targetName} 移除「${plan.resourceName}」的应用。`,
    ...(modified || plan.endHandover ? { warning: describeUnapplyPlan(plan, removingCard) } : { detail: describeUnapplyPlan(plan, removingCard) }),
    ...(modified ? { cancelText: '返回', confirmText: '取消应用', detail: removingCard ? undefined : '程序文件和运行数据将保留。' } : {}),
    danger: true,
  }
}

export function describeUnapplyPlan(plan: UnapplyPlan, removingCard = false): string {
  if (plan.endHandover) return '另一套 Teams 的接管尚未完成。确认后将结束本次交接并移除旧记录，保留 Agent 中的连接，双方均不再管理该连接。'
  if (removingCard && plan.category === 'mcp') {
    if (plan.unreachable) return '无法访问该目标，仅解除本机应用记录，Agent 中可能仍保留连接。'
    if (plan.policy.kind === 'remove-entry' && !plan.policy.modified) return '将移除当前受管连接，不恢复覆盖前的配置。'
  }
  switch (plan.policy.kind) {
    case 'record-only': return plan.unreachable?.reason === 'adapter-unsupported' ? 'Teams 已暂停支持此工具，仅移除本机应用记录，保留工具中的配置和文件。'
      : plan.policy.reason === 'legacy-address' && plan.category === 'mcp' ? '旧版记录无法确认 MCP 连接的归属。本次仅移除 Teams 的应用记录，保留 Agent 中的连接。'
      : plan.policy.reason === 'legacy-address' ? '旧应用记录没有保存安装目录地址；本次仅清理该记录，不删除任何目录。'
      : plan.policy.reason === 'ownership-lost' ? '无法确认当前连接仍归这张卡管理，仅移除本机应用记录，保留连接。'
      : plan.policy.reason === 'foreign-installation' ? '安装目录现在属于另一资源或环境；仅清理当前旧记录，保留现有目录。'
      : plan.policy.reason === 'already-absent'
      ? plan.mcpBindingId ? '连接在 Agent 中已不存在，仅移除本机应用记录。' : '原生条目已不在清单中；仅移除本机应用记录。'
      : '仅移除本机应用记录；本次不操作原生配置与文件。'
    case 'remove-role': return `将取消 ${plan.policy.role} 的引用。没有其他角色引用时，将删除受管安装。`
    case 'remove-installation': return '将删除受管 Skill 安装；所有共享此目录的 Agent 将不再发现该副本。'
    case 'remove-declaration': return '将移除该 Skill 的发现路径声明，保留目录。'
    case 'remove-entry': return plan.policy.modified ? '此连接与上次应用时不同。继续操作将删除当前连接及其修改，无法恢复。'
      : plan.mcpBindingId ? '将移除当前受管连接，不会自动恢复覆盖前的配置，程序文件保留。' : '将删除本次应用创建的原生条目，并移除应用记录。'
  }
}

export function describeUnapplyEffects(effects: UnapplyEffect[]): string {
  return [...new Set(effects.map(effect => {
    switch (effect.kind) {
      case 'role-path': return effect.state === 'removed' ? `已取消 ${effect.role} 的目录引用` : effect.state === 'absent' ? `${effect.role} 已无此目录引用` : '角色配置结果未确认'
      case 'declaration': return effect.state === 'removed' ? '已移除发现声明，目录未删除' : '发现声明结果未确认'
      case 'activation': return effect.restoration === 'failed' ? '配置恢复失败，当前状态未确认' : effect.state === 'restored' ? '停用配置已恢复' : effect.state === 'disabled' ? '已停用此 Skill' : effect.state === 'unchanged' ? '启用配置未改动' : '启用配置结果未确认'
      case 'installation': return effect.state === 'removed' ? '受管安装已删除' : effect.state === 'retained' ? '安装目录已保留' : effect.state === 'missing' ? '安装目录已不存在' : effect.state === 'modified' ? '安装目录有本地修改' : '安装目录结果未确认'
      case 'entry': return effect.state === 'removed' ? '原生条目已删除' : effect.state === 'missing' ? '原生条目已不在清单中' : effect.state === 'untouched' ? '本次未操作原生配置与文件' : '原生条目结果未确认'
    }
  }))].join('；')
}

export function describeUnapplyResult(result: UnapplyCompleted): string {
  return `${describeUnapplyEffects(result.effects)}；已移除本机应用记录。${result.warnings?.length ? '\n' + result.warnings.join('\n') : ''}`
}

export async function runApplicationUnapply(actions: Actions, address: UnapplyAddress, initial?: { plan: UnapplyPlan; confirmed: boolean }): Promise<UnapplyCompleted | undefined> {
  let plan = initial?.plan ?? await actions.plan(address)
  let confirmed = initial?.confirmed === true
  let revision = address.expectedRevision
  let allowUnreachable = false
  let confirmModified = false
  for (let turn = 0; turn < 4; turn++) {
    if (plan.unreachable && !allowUnreachable) {
      const retired = plan.unreachable.reason === 'adapter-unsupported'
      if (!await actions.confirm({
        title: plan.endHandover ? '结束这次 MCP 交接？' : retired ? '仅移除应用记录？' : '目标不可达',
        warning: plan.endHandover ? describeUnapplyPlan(plan) : retired ? '工具中的配置和文件会保留。' : 'Agent 中的配置和文件将保留。',
        message: plan.endHandover ? plan.targetName : retired ? `将移除「${plan.resourceName}」在 Teams 中的应用记录。` : '仅移除本机应用记录？',
        detail: plan.category === 'mcp' && !plan.endHandover ? plan.targetName + '\n' + plan.unreachable.message : plan.unreachable.message, danger: true,
      })) return undefined
      allowUnreachable = true; confirmed = true
    } else if (!confirmed) {
      if (!await actions.confirm(unapplyConfirmation(plan))) return undefined
      confirmed = true
    }
    const result = await actions.execute({ ...address, expectedRevision: revision, expectedPlanKey: plan.key,
      ...(plan.endHandover ? { confirmHandover: true } : {}),
      ...(allowUnreachable ? { allowUnreachable: true } : {}), ...(confirmModified || plan.policy.kind === 'remove-entry' && plan.policy.modified ? { confirmModified: true } : {}),
    })
    if (result.status === 'completed') return result
    if (result.status === 'failed') throw new Error([result.message, describeUnapplyEffects(result.effects), result.binding === 'unknown' ? '应用记录结果未确认，请重新读取。' : ''].filter(Boolean).join('\n'))
    if (result.status === 'plan-changed') {
      plan = result.plan; revision = plan.revision; confirmed = false; allowUnreachable = false; confirmModified = false
      continue
    }
    if (result.reason === 'unreachable') {
      plan = result.plan; revision = plan.revision; confirmed = false; allowUnreachable = false; confirmModified = false
      continue
    }
    const progress = describeUnapplyEffects(result.effects)
    if (!await actions.confirm({ title: '当前内容与安装时不一致。', message: `如需保留修改，请先备份 ${result.target} 中的文件。`, warning: '继续取消将连同本地修改一起删除。', detail: progress, danger: true })) return undefined
    confirmModified = true
  }
  throw new Error('取消状态连续变化，请重新读取后再操作')
}
