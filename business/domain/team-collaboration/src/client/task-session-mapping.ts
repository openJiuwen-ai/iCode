// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { historyExcerpt, type ProjectSessionTextPage } from '@icode-teams/internal-session-ui/session-sharing'
import type { ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { SessionImportPlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)

export function withTaskSessionImportMapping(plan: ContextPackagePlan, mapping: SessionImportPlan['mapping']): ContextPackagePlan {
  const original = plan.manifest.inlineContext.value
  const value = { ...original, sessionImport: { mapping, historyText: 'preserved' }, opening: `${String(original.opening ?? '')}\n\n历史消息保留源工作区的原文。当前运行目录采用以下明确映射：\n${mapping.map(item => `${item.sourceRoot} → ${item.targetRoot}`).join('\n')}\n请在本机目录核对文件；会话导入不代表代码或未提交文件已同步。` }
  const version = createHash('sha256').update(canonical(value)).digest('hex')
  return { ...plan, manifest: { ...plan.manifest, version: createHash('sha256').update(canonical([plan.manifest.version, version])).digest('hex'), inlineContext: { version, value } } }
}

export function withTaskConversation(plan: ContextPackagePlan, page: ProjectSessionTextPage): ContextPackagePlan {
  const original = plan.manifest.inlineContext.value
  const { historySessionId, historyTextVersion } = original
  if (typeof historySessionId !== 'string' || typeof historyTextVersion !== 'string') throw new Error('Missing pinned task conversation')
  const value = {
    ...original, history: historyExcerpt(historySessionId, historyTextVersion, page),
    opening: String(original.opening) + '\n历史摘录仅供参考，按最新任务要求和当前节点轮次继续工作。',
  }
  const version = createHash('sha256').update(canonical(value)).digest('hex')
  return { ...plan, manifest: { ...plan.manifest, version, inlineContext: { version, value } } }
}
