// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_STRUCTURE_API_VERSION, ui } from '@icode-teams/plugin-sdk/ui'
import { isAttached, mountAttachmentChoices, mountRemoval, readAttachments } from '@icode-teams/internal-agent-adapter-ui'
import { shareConfigurationRequests } from '@icode-teams/internal-agent-adapter-ui'
import type { AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { AGENT_UI_API, agentCategories, type AgentCategorySummary, type AgentUiAdapter, type AgentUiAdapterContext, type AgentUiInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import { nativeStartup } from '@icode-teams/internal-agent-adapter-ui'
import { AGY_AGENT_UNAVAILABLE_REASON, AGY_READ_ONLY_REASON, type AgyConfiguration } from '../configuration-contract.js'
import { mountAgyConfiguration } from './configuration-ui.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_STRUCTURE_API_VERSION
export const agentUiApi = AGENT_UI_API
export const contributions: SlotContribution[] = []

export default function agyUi(_ctx: Context, _config: { register(value: SlotContribution): () => void }) {}

export function createAgentUi(context: AgentUiAdapterContext): AgentUiAdapter {
  let disposed = false
  return {
    async loadInstances() {
      const state = await context.call<{ provider: AgentToolState; entry?: string }>({ action: 'adapter.probe' })
      const attachment = await readAttachments(context)
      if (!state.provider.detected || !isAttached(attachment, 'agy')) return []
      const { provider } = state
      const descriptions = {
        agent: AGY_AGENT_UNAVAILABLE_REASON,
        model: 'settings.json',
        skill: '~/.agents/skills',
        mcp: 'mcp_config.json',
        hook: 'hooks.json',
        plugin: '不支持',
      }
      const categories: AgentCategorySummary[] = agentCategories.map(category => ({
        category,
        label: category === 'mcp' ? 'MCP' : category[0]!.toUpperCase() + category.slice(1),
        description: descriptions[category],
        loading: category !== 'agent' && category !== 'plugin',
        ...(category === 'agent' || category === 'plugin' ? { count: 0, countLabel: '不支持' } : { readOnlyReason: AGY_READ_ONLY_REASON }),
      }))
      const request = shareConfigurationRequests(command => context.call(command))
      let summaryRead: Promise<void> | undefined
      let summaryLoaded = false
      const instance: AgentUiInstance = {
        id: 'agy',
        name: 'Antigravity CLI',
        kind: 'cli',
        state: provider.health,
        version: provider.version,
        path: state.entry,
        identity: 'Antigravity CLI',
        facts: [],
        categories,
        startup: {
          ...await nativeStartup(context, 'agy', 'agy', '启动 Antigravity CLI'),
          ...(provider.health !== 'healthy' ? { disabledReason: provider.lastError ?? 'Antigravity CLI 当前不可用' } : {}),
        },
        async refreshSummary(updated, fresh = false) {
          if (disposed) return
          if (summaryRead) { await summaryRead; return }
          if (summaryLoaded && !fresh) return
          for (const summary of categories) {
            if (summary.category === 'agent' || summary.category === 'plugin') continue
            summary.loading = true
            delete summary.loadError
          }
          updated()
          const task = Promise.all(categories.map(async summary => {
            const category = summary.category
            if (category === 'agent' || category === 'plugin') {
              summary.loading = false
              summary.count = 0
              summary.countLabel = '不支持'
              return
            }
            try {
              const { configuration } = await request<{ configuration: AgyConfiguration }>({ action: 'configuration.list', category })
              if (disposed) return
              if (category === 'hook') {
                summary.count = configuration.hooks.length
                summary.countLabel = '只读'
              } else {
                summary.count = configuration.resources[category].length
                summary.countLabel = '只读'
              }
              summary.readAt = new Date().toISOString()
            } catch (error) {
              if (!disposed) {
                delete summary.count
                delete summary.counts
                summary.loadError = failureMessage(error)
              }
            } finally {
              if (!disposed) {
                summary.loading = false
                updated()
              }
            }
          })).then(() => { summaryLoaded = true })
          summaryRead = task
          try { await task } finally { if (summaryRead === task) summaryRead = undefined }
        },
        mountConfiguration(container, mount) {
          return mountAgyConfiguration(container, { ...context, ...mount })
        },
        mountMaintenance(container) {
          container.className = ui.section
          const dispose = mountRemoval(container, context, 'agy', 'Antigravity CLI')
          return () => { dispose(); container.replaceChildren() }
        },
      }
      return [instance]
    },
    mountAdoption(container, _mount, changed) {
      let refreshSupported = true
      return mountAttachmentChoices(container, context, async ({ refreshEnvironment }) => {
        const probe = await context.call<{ provider: AgentToolState; entry?: string; environment: { canRefresh: boolean } }>({
          action: 'adapter.probe',
          ...(refreshEnvironment && !context.refreshEnvironment && refreshSupported ? { refreshEnvironment: true } : {}),
        })
        const { provider, entry, environment } = probe
        refreshSupported = environment.canRefresh
        if (refreshEnvironment) context.lookupCompleted?.(probe)
        if (!provider.detected || provider.health !== 'healthy') {
          if (refreshEnvironment && !context.lookupCompleted) changed()
          throw new Error(provider.lastError ?? 'Antigravity CLI 启动检测未通过，请重新查找')
        }
        return [{ id: 'agy', label: entry ? `Antigravity CLI · ${entry}` : 'Antigravity CLI' }]
      }, changed, {
        lookup: { label: '重新查找', description: '按 PATH 或 ICODE_AGY_COMMAND 查找 Antigravity CLI。' },
      })
    },
    dispose() { disposed = true },
  }
}
