// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { shareConfigurationRequests } from '@icode-teams/internal-agent-adapter-ui'
import { readAttachments, isAttached, mountRemoval, mountAttachmentChoices } from '@icode-teams/internal-agent-adapter-ui'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_API_VERSION, ui } from '@icode-teams/plugin-sdk/ui'
import { AGENT_UI_API, agentCategories, type AgentCategorySummary, type AgentUiAdapter, type AgentUiAdapterContext, type AgentUiInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import { nativeStartup } from '@icode-teams/internal-agent-adapter-ui'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/internal-agent-adapter-ui/configuration-messages'
import { isVerifiedDshVersion } from '../../shared/verified-version.js'
import type { AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import type { DshConfiguration } from '../configuration-contract.js'
import { dshConfigurationPort } from './configuration-port.js'
import { mountDshConfiguration } from './configuration-ui.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_API_VERSION
export const agentUiApi = AGENT_UI_API
export const contributions: SlotContribution[] = []

export default function dshUi(_ctx: Context, _config: { register(value: SlotContribution): () => void }) {}

export function createAgentUi(context: AgentUiAdapterContext): AgentUiAdapter {
  let disposed = false
  return {
    async loadInstances() {
      const state = await context.call<{ provider: AgentToolState; entry?: string }>({ action: 'adapter.probe' })
      const attachment = await readAttachments(context)
      if (!state.provider.detected || !isAttached(attachment, 'dsh')) return []
      const { provider } = state
      const descriptions = {
        agent: 'Preset 声明（只读）',
        model: 'Provider 与默认模型',
        skill: '本地与共享 Skill',
        mcp: 'MCP Server 声明',
        hook: 'Hook 桥接线索（只读）',
        plugin: 'Bundle 与插件补丁（只读）',
      }
      const categories: AgentCategorySummary[] = agentCategories.map(category => ({
        category,
        label: category === 'mcp' ? 'MCP' : category[0]!.toUpperCase() + category.slice(1),
        description: descriptions[category],
        loading: true,
        ...(provider.version && !isVerifiedDshVersion(provider.version) && (category === 'model' || category === 'mcp')
          ? { readOnlyReason: unverifiedVersionReadOnlyReason }
          : {}),
      }))
      const request = shareConfigurationRequests(command => context.call(command))
      const configurationPort = provider.version
        ? dshConfigurationPort(request, { tool: 'dsh', instance: 'dsh', entry: state.entry, version: provider.version, scope: 'user' })
        : undefined
      const summaryPort = configurationPort ? dshConfigurationPort(request, { ...configurationPort.context! }) : undefined
      let summaryRead: Promise<void> | undefined
      let summaryLoaded = false
      const instance: AgentUiInstance = {
        id: 'dsh',
        name: 'DeepSeek Harness',
        kind: 'cli',
        state: provider.health,
        version: provider.version,
        path: state.entry,
        identity: '当前系统用户 · DeepSeek Harness',
        facts: [],
        categories,
        startup: {
          ...await nativeStartup(context, 'dsh', 'dsh', '启动 DeepSeek Harness'),
          ...(provider.health !== 'healthy' ? { disabledReason: provider.lastError ?? 'DeepSeek Harness 当前不可用' } : {}),
        },
        async refreshSummary(updated, fresh = false) {
          if (disposed) return
          if (summaryRead) { await summaryRead; return }
          if (summaryLoaded && !fresh) return
          for (const summary of categories) {
            summary.loading = true
            delete summary.loadError
          }
          updated()
          const task = Promise.all(categories.map(async summary => {
            try {
              const category = summary.category
              if (['model', 'skill', 'mcp'].includes(category) && summaryPort) {
                const resources = await summaryPort.list(category as 'model' | 'skill' | 'mcp', undefined, fresh)
                if (disposed) return
                summary.count = resources.length
                summary.countLabel = category === 'skill' ? '本地发现' : '配置'
              } else {
                const { configuration } = await request<{ configuration: DshConfiguration }>({ action: 'configuration.list', category })
                if (disposed) return
                if (category === 'hook') {
                  summary.count = configuration.hooks.length
                  summary.countLabel = '扫描线索'
                } else if (category === 'agent') {
                  summary.count = configuration.resources.agent.length
                  summary.countLabel = '配置'
                } else {
                  summary.count = configuration.resources.plugin.length
                  summary.countLabel = '配置'
                }
              }
              summary.description = descriptions[category]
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
        ...(configurationPort ? { configurationPort } : {}),
        mountConfiguration(container, mount) {
          return mountDshConfiguration(container, { ...context, ...mount })
        },
        mountMaintenance(container) {
          container.className = ui.section
          const note = container.ownerDocument.createElement('p')
          note.textContent = 'DeepSeek Harness 的升级与卸载请使用原生安装渠道；从 Teams 移除不会卸载程序。'
          container.append(note)
          const dispose = mountRemoval(container, context, 'dsh', 'DeepSeek Harness')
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
          throw new Error(provider.lastError ?? 'DeepSeek Harness 启动检测未通过，请重新查找')
        }
        return [{ id: 'dsh', label: entry ? `DeepSeek Harness · ${entry}` : 'DeepSeek Harness' }]
      }, changed, {
        lookup: { label: '重新查找', description: '按 PATH 或 ICODE_DSH_COMMAND 查找并验证 DeepSeek Harness。' },
      })
    },
    dispose() { disposed = true },
  }
}
