// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute } from 'node:path'
import type { WorkContext, WorkLaunchIntent } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { BusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'

const finish = (value: unknown) => {
  const result = JSON.stringify(value, null, 2)
  if (Buffer.byteLength(result) > 262_144) throw new Error('Preparation context exceeds its explicit size limit; use the fixed material references')
  return result
}
const cli = (path: string) => { if (!isAbsolute(path) || path.includes('\0')) throw new Error('Preparation requires the exact Teams CLI launcher'); return path }

export function workPreparationContext(input: { intent: WorkLaunchIntent; context: WorkContext; componentId: string; cliCommand: string; invocation?: WorkInvocationContext }) {
  const locator = { requestId: input.intent.requestId, componentId: input.componentId }
  const context = { ...input.context }; delete context.cliCapability
  return finish({ projectId: input.intent.projectId, business: input.intent.business, ...(input.intent.supplement ? { supplement: input.intent.supplement } : {}), context, ...(input.invocation ? { invocation: input.invocation } : {}),
    afterPreparation: 'The fixed reader is preparation-only and retires at terminal handoff. The bound session already injects the full Teams CLI environment; verify it at most once per session and do not re-probe env on later turns. Execute user-requested reads and writes directly according to real server permissions without artificial confirmation pauses, prefer `business task material deliver` for one-step file delivery, unify unstarted status as 「待开始」, and never leak internal IDs or protocol tokens (`resultId-*`, `deliverableKey=`, etc.). Keep already-read guidance in context.',
    readCurrentContextArgv: [cli(input.cliCommand), 'business', 'agent-work', 'context', '--json', '--input', JSON.stringify(locator)] })
}

export function packagePreparationContext(input: { requestId: string; componentId: string; cliCommand: string; cwd: string; sessionId: string; plan: ContextPackagePlan; invocation?: BusinessInvocationContext; nativeOnly?: true }) {
  if (!isAbsolute(input.cwd) || !input.sessionId) throw new Error('Preparation requires the exact native session and working directory')
  const { manifest } = input.plan
  if (input.nativeOnly) {
    const isProjectSessionFork = input.componentId === 'session-management' && manifest.inlineContext.value.kind === 'project-session-fork'
    return finish({ projectId: input.plan.projectId, manifest: { packageId: manifest.packageId, version: manifest.version, ...(manifest.continuedFrom ? { continuedFrom: manifest.continuedFrom } : {}) }, ...(input.invocation ? { invocation: input.invocation } : {}),
      reading: isProjectSessionFork
        ? '阅读本次返回的 pages 全部内容（business-context 中的源会话元信息与 recentMessages 历史对话记录），并用 confirm 回传对应确认令牌（acknowledgements）；若 mode 为 paged，先逐页 read 全部必读材料并回传 acknowledgedToken，最后 confirm。请准确记住源会话中的关键内容、约定标识与变更上下文，本轮只完成读取确认并用简体中文简要概括源会话要点，禁止调用技能、shell 或其他工具，也不要输出内部协议片段；此读取工具在终端交接后退役，后续由用户直接继续提问或下达指令。'
        : '阅读本次返回的 pages 全部内容（及 taskMaterials 中已发布的任务材料与关联清单，task-context-basis 内的 materialQuery/olderProgress/resultQuery 仅是后续轮次的 CLI 查询模板，绝非空查询结果），并用 confirm 回传对应确认令牌（acknowledgements）；若 mode 为 paged，先逐页 read 全部必读材料并回传 acknowledgedToken，最后 confirm。可选历史仅在需要时读取；纯文本读取工具无法确认二进制材料。官方协作技能（teams-collaboration）已经系统安装并校验就绪，本轮准备刻意隐藏技能列表与执行工具仅用于安全隔离，并非工作区缺少技能；本轮只完成读取确认并用简体中文简短回复（统一使用「待开始」/「进行中」/「已完成」，不输出内部协议片段），禁止调用技能、shell 或其他工具，也严禁在回复或“风险/前置条件”中声称“未发现可用协作技能资源”或技能/CLI 不可用；此读取工具在终端交接后退役，后续用户问题直接使用已注入的绑定 Teams CLI 按服务端真实权限执行，无需每轮重复探测 env 或人为停顿。' })
  }
  const source = { sessionId: input.sessionId, cwd: input.cwd, owner: input.plan.owner }
  const entry = { componentId: input.componentId, requestId: input.requestId, source }
  const command = (operation: 'bind' | 'read' | 'confirm', materialId?: string) => [cli(input.cliCommand), 'business', 'agent-work', 'context-package', '--json', '--operation-id', input.requestId, '--input', JSON.stringify({ ...entry, operation, ...(materialId ? { materialId } : {}) })]
  const fragments = manifest.materials.filter(item => item.mediaType === 'application/x-icode-session-json-fragment')
  const materials: Record<string, unknown>[] = manifest.materials.filter(item => item.mediaType !== 'application/x-icode-session-json-fragment').map(({ id, version, sha256, bytes, mediaType, required }) => ({ id, version, sha256, bytes, mediaType, required, readArgv: command('read', id) }))
  if (fragments.length) materials.push({ id: 'shared-native-session', version: manifest.version, fragments: fragments.map(({ id, sha256, bytes }) => ({ id, sha256, bytes })), bytes: fragments.reduce((total, item) => total + item.bytes, 0), mediaType: 'application/json', required: true, readArgv: command('read', 'shared-native-session') })
  return finish({ preparationTool: { name: 'read_fixed_context', protocol: 'Call with operation bind, then read each required material (including business-context), repeating read with acknowledgedToken from the last response until complete; finally call confirm. Use only this tool during preparation. Do not call shell, scripts, skills, compaction or other tools. A binary cannot be read by this text-only tool; do not claim to read it or confirm it.' }, ...(input.plan.projectId ? { projectId: input.plan.projectId } : { sessionShareId: input.plan.sessionShareId }), manifest: { packageId: manifest.packageId, version: manifest.version, inlineContext: manifest.inlineContext, ...(manifest.continuedFrom ? { continuedFrom: manifest.continuedFrom } : {}) }, materials,
    ...(input.invocation ? { invocation: input.invocation } : {}), reader: { bindArgv: command('bind'), readInlineArgv: command('read', 'business-context'), confirmArgv: command('confirm'), note: 'Read all required text materials page by page using each response acknowledgement. Required binary material has no verified reading capability in restricted preparation; stop without confirming it. Confirm only after every required material. Native preparation alone never confirms reading.' } })
}

export function workPreparationPrompt(input: Parameters<typeof workPreparationContext>[0]) {
  const message = [input.context.summary, input.intent.supplement].filter(Boolean).join('\n\n')
  if (!message.trim() || Buffer.byteLength(message) > 32_000) throw new Error('Preparation opening exceeds its explicit size limit')
  return message
}

export function packagePreparationPrompt(input: Parameters<typeof packagePreparationContext>[0]) {
  const value = input.plan.manifest.inlineContext.value
  if (typeof value.opening === 'string' && value.opening.trim()) {
    if (Buffer.byteLength(value.opening) > 32_000) throw new Error('Preparation opening exceeds its explicit size limit')
    return value.opening
  }
  if (value.kind === 'project-session-fork') {
    return '请接续这段跨工具共享的源会话历史。\n\n先阅读固定上下文中的源会话记录，用简体中文简要概括源会话的核心内容与约定要点，等待用户继续提问或下达指令。'
  }
  const requirement = value.requirement as { goal?: unknown } | undefined
  const goal = typeof requirement?.goal === 'string' ? requirement.goal.slice(0, 1200) : ''
  return [input.plan.manifest.continuedFrom ? '请接续当前任务的共享会话。' : '请准备处理当前任务。', goal, '先阅读固定背景，简要说明当前目标和下一步。'].filter(Boolean).join('\n\n')
}
