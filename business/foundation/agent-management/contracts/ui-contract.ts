// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObservedUiMountContext } from '@icode-teams/plugin-sdk/host/ui-types'
import type { ConfigurationPort, ConfigurationDefinition, StoredConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export const AGENT_UI_API = 1
export const agentCategories = ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin'] as const
export type AgentCategory = typeof agentCategories[number]
export type AgentDraftCounts = Partial<Record<AgentCategory, number>>

export interface AgentCategorySummary {
  category: AgentCategory
  label: string
  description: string
  count?: number
  countLabel?: string
  counts?: Array<{ label: string; count: number }>
  observation?: { state: 'loading' | 'ready' | 'error'; count?: number; readAt?: string; error?: string }
  readAt?: string
  loading?: boolean
  loadError?: string
  readOnlyReason?: string
  unavailableReason?: string
}

export interface AgentUiFact {
  label: string
  value: string
}

export interface AgentUiStartup {
  cwd: string
  terminals: Array<{ id: string; name: string }>
  selectedTerminal?: string
  launchLabel: string
  hint: string
  disabledReason?: string
  chooseDirectory(cwd?: string): Promise<{ cancelled: boolean; cwd?: string }>
  selectTerminal(terminal: string): Promise<void>
  launch(input: { cwd: string; terminal?: string }): Promise<{ message: string; instructions?: string }>
}

export interface AgentConfigurationController {
  rebindConfiguration?(port: ConfigurationPort, mountNative: (container: HTMLElement, context: ObservedUiMountContext) => AgentConfigurationController): void
  setWorkingDirectory?(cwd: string): void
  activate(fresh?: boolean): void
  invalidate?(): void
  selectCategory(category: AgentCategory, nativeId?: string): void
  getCategory?(): AgentCategory
  hasDrafts(): boolean
  draftCounts?(): AgentDraftCounts
  isBusy(): boolean
  getTargetLabel(): string | undefined
  resourceCategories?: Array<'hook' | 'plugin'>
  resourceDefinition?(): { nativeId: string; definition: ConfigurationDefinition }
  applyResource?(definition: ConfigurationDefinition | StoredConfigurationDefinition): void
  dispose(): void
}

export interface AgentUiInstance {
  id: string
  name: string
  kind: string
  state: string
  version?: string
  path?: string
  identity: string
  installLabel?: string
  attachLabel?: string
  attach?(): Promise<void>
  updateLabel?: string
  update?(): Promise<void>
  quickActionLabel?: string
  quickAction?(): Promise<string | void>
  sharedConfiguration?: string[]
  facts: AgentUiFact[]
  categories: AgentCategorySummary[]
  startup: AgentUiStartup
  setWorkingDirectory?(cwd: string, updated: () => void, fresh?: boolean): Promise<void>
  refreshSummary?(updated: () => void, fresh?: boolean): Promise<void>
  configurationPort?: ConfigurationPort
  mountConfiguration(container: HTMLElement, context: ObservedUiMountContext): AgentConfigurationController
  mountMaintenance(container: HTMLElement, context: ObservedUiMountContext): (() => void)
}

export interface AgentUiAdapter {
  watchMaintenance?(listener: (summary: AgentMaintenanceSummary | undefined) => void): () => void
  loadInstances(options?: { fresh?: boolean }): Promise<AgentUiInstance[]>
  mountAdoption(container: HTMLElement, context: ObservedUiMountContext, changed: () => void): (() => void)
  mountInstallation?(container: HTMLElement, context: ObservedUiMountContext, changed: () => void): (() => void)
  dispose(): void
}

export interface AgentMaintenanceSummary {
  instanceId?: string
  title: string
  detail: string
  tone: 'info' | 'warning' | 'success' | 'danger'
  blocking: boolean
  cancel?(): Promise<void>
  dismiss?(): void
  standalone?: { label: string; mount(panel: HTMLElement): () => void }
}

export interface RemoteProbeInfo {
  state: string
  shell?: string
  failure?: string
  selected?: string
  pinned?: boolean
  manual?: boolean
  issue?: string
  directories?: string[]
}

export interface AgentUiAdapterContext extends ObservedUiMountContext {
  call<T>(command: Record<string, unknown>): Promise<T>
  terminal<T>(command: Record<string, unknown>): Promise<T>
  refreshEnvironment?(): Promise<{ state: string; shell?: string; failure?: string }>
  lookupCompleted?(value: unknown): void
  remoteProbe?(): RemoteProbeInfo | undefined
  changed(): void
}

export interface AgentUiModule {
  agentUiApi: typeof AGENT_UI_API
  createAgentUi(context: AgentUiAdapterContext): AgentUiAdapter
}

export interface AgentUiRegistration {
  id: string
  name: string
  uiBundleId: string
  workflowEntry?: boolean
}
