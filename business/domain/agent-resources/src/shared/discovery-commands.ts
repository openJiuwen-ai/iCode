// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedResourcePageQuery, matchesResourceQuery, type ResourcePageQuery } from './pagination.js'
import type { CandidateReference, DiscoveryApi, DiscoveryChanges, DiscoveryIdentity, DiscoveryStage } from './skill-discovery.js'
import type { SkillFileChange } from '@icode-teams/plugin-sdk/node/skill-source'
import type { SkillCredentialRisk, SkillNotice } from '@icode-teams/plugin-sdk/node/skill-source'

export type SourceReviewResult =
  | { state: 'cancelled' | 'unchanged' }
  | { state: 'unavailable'; entry: string; reason: 'missing' | 'redirected' }
  | { state: 'existing'; cardId: string }
  | { state: 'review'; operationId: string; previous: string; entryRoot: string; realRoot: string; name: string; relocation: boolean
    changes: SkillFileChange[]; risks: SkillCredentialRisk[]; notices: SkillNotice[] }

export type SourceReviewCommand =
  | { action: 'local.discovery.source.review'; localId: string; revision: string; relocate: boolean }
  | { action: 'local.discovery.source.confirm' | 'local.discovery.source.cancel'; operationId: string }

export type DiscoveryPageApi = DiscoveryApi & {
  locate(cardId: string, query: ResourcePageQuery): Promise<ResourcePageQuery>
  reviewSource(localId: string, revision: string, relocate: boolean): Promise<SourceReviewResult>
  confirmSource(operationId: string): Promise<{ localId: string; revision: string; warning?: string }>
  cancelSource(operationId: string): Promise<void>
}
export type DiscoveryCommand = (
  | SourceReviewCommand
  | { action: 'local.discovery.settings' }
  | { action: 'local.discovery.choose'; initialPath?: string }
  | { action: 'local.discovery.inspect'; path: string }
  | { action: 'local.discovery.save'; changes: DiscoveryChanges }
  | { action: 'local.discovery.plan'; refresh: boolean; stage?: DiscoveryStage }
  | { action: 'local.discovery.scan-location'; planId: string; locationId: string }
  | { action: 'local.discovery.cancel'; planId: string }
  | { action: 'local.discovery.describe'; candidate: CandidateReference }
  | { action: 'local.discovery.add'; candidate: CandidateReference; confirmationId?: string }
  | { action: 'local.discovery.locate'; cardId: string; query: ResourcePageQuery }
)
export function discoveryClient(send: <T>(command: DiscoveryCommand) => Promise<T>): DiscoveryPageApi {
  return {
    settings: () => send({ action: 'local.discovery.settings' }),
    choose: async initialPath => (await send<string | null>({ action: 'local.discovery.choose', initialPath })) ?? undefined,
    inspect: path => send({ action: 'local.discovery.inspect', path }),
    save: changes => send({ action: 'local.discovery.save', changes }),
    plan: (refresh, stage) => send({ action: 'local.discovery.plan', refresh, stage }),
    scan: (planId, locationId) => send({ action: 'local.discovery.scan-location', planId, locationId }),
    cancel: planId => send({ action: 'local.discovery.cancel', planId }),
    describe: candidate => send({ action: 'local.discovery.describe', candidate }),
    add: (candidate, confirmationId) => send({ action: 'local.discovery.add', candidate, confirmationId }),
    locate: (cardId, query) => send({ action: 'local.discovery.locate', cardId, query }),
    reviewSource: (localId, revision, relocate) => send({ action: 'local.discovery.source.review', localId, revision, relocate }),
    confirmSource: operationId => send({ action: 'local.discovery.source.confirm', operationId }),
    cancelSource: operationId => send({ action: 'local.discovery.source.cancel', operationId }),
  }
}
export async function dispatchSkillDiscovery(service: { forIdentity(identity: DiscoveryIdentity): DiscoveryApi }, input: unknown,
  catalog: () => Promise<readonly { id: string; name: string; category: string; description?: string }[]>) {
  const command = input as DiscoveryCommand & { discoveryIdentity: DiscoveryIdentity }
  const api = service.forIdentity(command.discoveryIdentity)
  switch (command.action) {
    case 'local.discovery.settings': return api.settings()
    case 'local.discovery.choose': return (await api.choose(command.initialPath)) ?? null
    case 'local.discovery.inspect': return api.inspect(command.path)
    case 'local.discovery.save': return api.save(command.changes)
    case 'local.discovery.plan': {
      if (typeof command.refresh !== 'boolean') throw new Error('发现刷新参数无效')
      if (command.stage !== undefined && command.stage !== 'local' && typeof command.stage?.resume !== 'string') throw new Error('发现阶段无效')
      return api.plan(command.refresh, command.stage)
    }
    case 'local.discovery.scan-location': return api.scan(command.planId, command.locationId)
    case 'local.discovery.cancel': await api.cancel(command.planId); return null
    case 'local.discovery.describe':
    case 'local.discovery.add': {
      const ref = command.candidate
      if (!ref || !Number.isSafeInteger(ref.revision) || Object.keys(ref).sort().join() !== 'candidateId,locationId,planId,revision' ||
        ![ref.locationId, ref.planId, ref.candidateId].every(id => typeof id === 'string' && id.length) ||
        command.action === 'local.discovery.add' && command.confirmationId !== undefined && (typeof command.confirmationId !== 'string' || !command.confirmationId)) throw new Error('无效的候选标识')
      if (command.action === 'local.discovery.describe') return api.describe(ref)
      return api.add(ref, command.confirmationId)
    }
    case 'local.discovery.locate': {
      const query = checkedResourcePageQuery(command.query)
      const resources = await catalog()
      const target = resources.find(row => row.id === command.cardId)
      if (!target) throw new Error('该卡片已移除，请重新查找')
      if (query.category !== target.category) delete query.category
      if (!matchesResourceQuery(target, query)) delete query.keyword
      const index = resources.filter(row => matchesResourceQuery(row, query)).reverse().indexOf(target)
      return { ...query, page: Math.floor(index / query.pageSize) + 1 }
    }
    default: throw new Error('不支持的本地发现操作')
  }
}
