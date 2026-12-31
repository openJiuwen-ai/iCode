// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SlotContribution } from './slot-contribution.js'
import { validatePageNavigation } from './navigation.js'
import { declaresUiContributions, supportsUiRegions, supportsUiStructure, supportsUiState } from './ui.js'

export const supportedSlots = ['page', 'settings', 'card', 'startup', 'region', 'global-tool'] as const
export const workspaceModes = ['standard', 'full'] as const
export const entryModes = ['host', 'independent', 'legacy'] as const
export interface HostPagePolicy {
  context: 'object' | 'local'
  heading: 'host' | 'main'
  regions: { main: 'one'; additional: 'many' }
}
const standard: HostPagePolicy = { context: 'object', heading: 'host', regions: { main: 'one', additional: 'many' } }
export const hostPages: Record<string, HostPagePolicy> = {
  home: standard, work: standard,
  agent: { ...standard, context: 'local', heading: 'main' },
  'agent-sessions': { ...standard, context: 'local', heading: 'main' },
  projects: standard, insights: standard, members: { ...standard, heading: 'main' }, 'team-settings': { ...standard, heading: 'main' },
  connections: standard, resources: standard, publications: standard, subscriptions: standard,
  account: standard, preferences: standard, settings: standard, diagnostics: standard,
}
export const pageTabs: Record<string, ReadonlyArray<{ id: string; title: string }>> = {
  'agent-sessions': [{ id: 'records', title: '会话记录' }, { id: 'sync', title: '同步管理' }],
}
export const cardRegions = { 'home.activity': { page: 'home', cardinality: 'many' } } as const

export function validateUiContribution(value: SlotContribution, uiApi?: string): void {
  if (!value || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string' || !value.title) throw new Error('UI contribution identity and title are required')
  if (!supportedSlots.includes(value.slot)) throw new Error(`Unsupported UI slot: ${value.slot}`)
  if (value.slot === 'global-tool' && !supportsUiState(uiApi)) throw new Error('Global tools require UI API 8')
  if (value.slot === 'global-tool' && value.when?.team) throw new Error('Global tools observe business selection through public state, not mount visibility')
  const fields = value.slot === 'startup' ? ['id', 'slot', 'title'] : ['id', 'slot', 'title', ...(supportsUiState(uiApi) ? ['routeLifecycle'] : []), 'icon', 'when', 'order', ...(value.slot === 'page' ? ['hostPage', 'region', 'layout', 'workspace', 'href', 'groupId', 'hostTab', 'navigation'] : ['card', 'region'].includes(value.slot) ? ['target'] : [])]
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw new Error(`Unsupported UI contribution field: ${key}`)
  if (value.slot === 'region' && (!supportsUiRegions(uiApi) || !/^[a-z][a-z0-9.-]+$/.test(value.target ?? ''))) throw new Error('UI regions require API 6 and a named target')
  if (value.routeLifecycle !== undefined && (!supportsUiState(uiApi) || value.routeLifecycle !== 'retained' || !['page', 'region'].includes(value.slot))) throw new Error('Retained navigation requires an API 8 page or region')
  if (value.groupId !== undefined && !declaresUiContributions(uiApi)) throw new Error('UI navigation groups require UI API 5')
  if (value.groupId !== undefined && value.hostPage !== undefined) throw new Error('UI groupId and hostPage are mutually exclusive')
  if (value.navigation !== undefined && (!supportsUiStructure(uiApi) || value.navigation !== 'hidden' || value.hostPage !== undefined)) throw new Error('Hidden navigation requires an independent API 7 page')
  if (value.hostTab !== undefined && (!supportsUiStructure(uiApi) || !pageTabs[value.hostPage ?? '']?.some(tab => tab.id === value.hostTab))) throw new Error('Unknown host tab or unsupported UI API')
  validatePageNavigation(value)
  if (value.layout && !['overview', 'board', 'catalog', 'detail', 'settings', 'list'].includes(value.layout)) throw new Error('Unknown UI layout')
  if (value.hostPage !== undefined && !Object.hasOwn(hostPages, value.hostPage)) throw new Error(`Unknown host page: ${value.hostPage}`)
  if (value.region !== undefined && (!value.hostPage || !['main', 'additional'].includes(value.region))) throw new Error('UI regions require a host page')
  if (value.slot === 'card' && !Object.hasOwn(cardRegions, value.target ?? '')) throw new Error(`Unknown host card region: ${value.target}`)
  if (value.workspace !== undefined && (value.slot !== 'page' || value.workspace !== 'full' || value.hostPage !== undefined && (!supportsUiRegions(uiApi) || value.region === 'additional'))) throw new Error('Only independent pages may request a full workspace before UI API 6; API 6 also permits host main providers')
}
