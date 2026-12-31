// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiStateRef } from '@icode-teams/plugin-sdk/host/ui-types'
import type { AssistantPage, AssistantPageAction } from '@icode-teams/plugin-sdk/host/assistant'

export const BLUEPRINT_OTHER_DOMAIN_KEY = 'other' as const

export interface ProjectBlueprintRepoMapping {
  repo?: string
  paths: string[]
  sourceType?: 'git' | 'subdir'
}

export interface ProjectBlueprintDomain {
  key: string
  layerKey: string
  parentKey?: string
  title: string
  summary: string
  guardrails?: string[]
  owners: string[]
  modules: string[]
  repos?: ProjectBlueprintRepoMapping[]
}

export interface ProjectBlueprintFlowStep {
  key: string
  title: string
  summary?: string
  domainKeys: string[]
}

export interface ProjectBlueprintFlow {
  key: string
  title: string
  summary?: string
  steps: ProjectBlueprintFlowStep[]
}

export interface ProjectBlueprintRead {
  contractVersion: 1
  subject: string
  projectId: string
  blueprint: {
    blueprintId: string
    repository?: string
    title?: string
    summary?: string
    layers: Array<{ key: string; title: string; summary?: string }>
    domains: ProjectBlueprintDomain[]
    flows?: ProjectBlueprintFlow[]
  } | null
  domainOwners?: Record<string, string[]>
  permissions: { read: true; publish: boolean }
}

export type DomainAttributionSource = 'explicit' | 'repo-path' | 'member-domain' | 'project-fallback' | 'task-inherited'

export interface DomainAttributionResult {
  contractVersion: 1
  matched: boolean
  projectId: string | null
  domainKey: string | null
  attributionSource: DomainAttributionSource | 'unbound'
  repoIdentity?: string
  reason: string
}

export const projectAssistantPage: UiStateRef<AssistantPage | null, AssistantPageAction> = {
  id: 'project-management.assistant-page',
  version: 1,
}
