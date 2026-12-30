// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedWorkInvocationContext, type WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { businessCliBinding } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'

export interface OriginalInvocationSource {
  context: WorkInvocationContext
  cliCommand: string
  locatorKind: 'ICODE_TEAMS_WORK_CONTEXT' | 'ICODE_TEAMS_CONTEXT_PACKAGE'
  initial: boolean
  capabilityBound?: true
  continues?: { sessionId: string; cwd: string; requestId?: string }
  reauthorize(): Promise<void>
}
export interface InvocationRebuildTarget { sessionId: string; cwd: string }
const canonical = (value: unknown): string => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)

export async function rebuildInvocations(owner: SessionOwner, targets: InvocationRebuildTarget[], sources: OriginalInvocationSource[], adopt: (target: InvocationRebuildTarget, invocation: Record<string, string>) => Promise<unknown>) {
  if (!Array.isArray(targets) || !targets.length || targets.length > 64 || new Set(targets.map(item => item.sessionId)).size !== targets.length) throw new Error('Exact unique native rebuild targets are required')
  const selected = selectOriginalInvocations(owner, targets, sources)
  for (const item of selected) for (const source of item.matching) await source.reauthorize()
  const results = []
  for (const { target, original, matching } of selected) {
    try {
      for (const source of matching) await source.reauthorize()
      const invocation = { ICODE_TEAMS_CLI: original.cliCommand, [original.locatorKind]: JSON.stringify(original.context.locator), ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(original.context), ...(original.capabilityBound ? businessCliBinding(original.context) : {}) }
      const result = await adopt(target, invocation)
      results.push({ ...target, locator: original.context.locator, result })
    } catch (cause) {
      throw Object.assign(new Error(`Invocation rebuild failed for ${target.sessionId}; ${results.length} earlier bindings were retained`, { cause }), { completed: results })
    }
  }
  return { contractVersion: 1, results }
}

export function selectOriginalInvocations(owner: SessionOwner, targets: InvocationRebuildTarget[], sources: OriginalInvocationSource[]) {
  return targets.map(target => {
    const matching = sources.filter(item => item.context.source.sessionId === target.sessionId)
    if (!matching.length) throw new Error('Original business invocation receipt was not found; no personal-session inference was made')
    for (const item of matching) {
      checkedWorkInvocationContext(item.context)
      if (item.context.source.cwd !== target.cwd || canonical(item.context.source.owner) !== canonical(owner)) throw new Error('Original native invocation directory or installation differs')
    }
    const initial = matching.filter(item => item.initial)
    if (initial.length !== 1) throw new Error('Original native invocation is ambiguous; exactly one initial receipt is required')
    const original = initial[0]
    const basis = (item: OriginalInvocationSource) => canonical({ componentId: item.context.componentId, scope: item.context.scope, authority: item.context.authority, source: item.context.source, workId: item.context.workId ?? null, locatorKind: item.locatorKind, cliCommand: item.cliCommand })
    const byRequest = new Map(matching.map(item => [item.context.locator.requestId, item]))
    if (byRequest.size !== matching.length) throw new Error('Original native invocation has duplicate request identities')
    for (const item of matching) {
      if (basis(item) !== basis(original)) throw new Error('Original native invocation receipts disagree on their fixed scope or authority')
      const visited = new Set<string>()
      let current = item
      while (current !== original) {
        const requestId = current.context.locator.requestId
        if (visited.has(requestId)) throw new Error('Native invocation continuation has a cycle')
        visited.add(requestId)
        const link = current.continues
        if (!link || link.sessionId !== target.sessionId || link.cwd !== target.cwd) throw new Error('Native invocation continuation does not identify its original source')
        const parent = link.requestId === undefined ? original : byRequest.get(link.requestId)
        if (!parent) throw new Error('Native invocation continuation parent is missing')
        current = parent
      }
    }
    return { target, original, matching }
  })
}
