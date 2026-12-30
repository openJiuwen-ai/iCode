// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { chooseSkillDirectory } from './skill-discovery.js'
import type { ClientComponents } from '@icode-teams/plugin-sdk/host'
import { configurationResourceStore, ConfigurationRevisionConflict } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { reviewSkillSource } from '@icode-teams/plugin-sdk/node/skill-source'

import type { SourceReviewCommand, SourceReviewResult } from '../shared/discovery-commands.js'

type Review = Extract<Awaited<ReturnType<typeof reviewSkillSource>>, { state: 'ready' }>
interface Operation {
  owner: string
  expires: number
  review: Review
  committing: boolean
}
interface Request {
  owner: string
  components: ClientComponents
  verify(): Promise<void>
  queryPeer(): Promise<unknown>
}

export function skillSourceOperations(dataDir: string, agentsRoot: string, choose = chooseSkillDirectory) {
  const store = configurationResourceStore(dataDir)
  const operations = new Map<string, Operation>()
  async function prepare(command: Extract<SourceReviewCommand, { localId: string }>, request: Request): Promise<SourceReviewResult> {
    const { localId, revision, relocate } = command
    if (typeof localId !== 'string' || typeof revision !== 'string' || typeof relocate !== 'boolean') throw new Error('无效的来源核对请求')
    const catalog = await store.read()
    const card = catalog.resources.find(row => row.id === localId)
    if (!card || card.revision !== revision) throw new ConfigurationRevisionConflict()
    let review = await reviewSkillSource(dataDir, agentsRoot, catalog, card)
    await request.verify()
    if (relocate) {
      if (review.state !== 'unavailable') throw new Error('原目录仍可用，请刷新卡片')
      const result = await choose()
      await request.verify()
      if (result.cancelled) return { state: 'cancelled' }
      review = await reviewSkillSource(dataDir, agentsRoot, catalog, card, result.cwd)
      await request.verify()
    }
    if (review.state === 'unavailable') return { state: 'unavailable', entry: review.position.entry, reason: review.position.state }
    if (review.state === 'existing') return review
    if (!relocate && !review.review.changes.length) return { state: 'unchanged' }
    if (operations.size >= 32) throw new Error('请先关闭其他来源核对窗口')
    const operationId = randomUUID()
    operations.set(operationId, { review, owner: request.owner, expires: Date.now() + 300_000, committing: false })
    return { state: 'review', operationId, ...review.review }
  }
  async function handle(command: SourceReviewCommand, request: Request) {
    for (const [key, operation] of operations) if (Date.now() >= operation.expires) operations.delete(key)
    if (command.action === 'local.discovery.source.review') return prepare(command, request)
    const { operationId } = command
    const operation = operations.get(operationId)
    if (!operation || operation.owner !== request.owner) throw new Error('核对已失效，请重新打开来源卡')
    if (command.action === 'local.discovery.source.cancel') {
      operations.delete(operationId)
      return null
    }
    if (command.action !== 'local.discovery.source.confirm' || operation.committing) throw new Error('来源核对请求无效或正在处理')
    operation.committing = true
    try {
      const current = () => {
        if (operations.get(operationId) !== operation || Date.now() >= operation.expires) throw new Error('核对已失效，请重新打开来源卡')
      }
      const { resource, warning } = await operation.review.commit(request.components, request.queryPeer, request.verify, current)
      return { localId: resource.id, revision: resource.revision, ...(warning ? { warning } : {}) }
    } finally { operations.delete(operationId) }
  }
  return { handle, invalidate: () => operations.clear() }
}
