// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginRetirement } from '../../../../engineering/release/contracts/plugin-retirement.js'
import type { ComponentInstallation } from '../../../../framework/shared/component-contracts/component-state.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'

export interface PluginRetirementInstruction {
  requestId: string
  candidateId?: string
  catalogRevision?: string
  retirements: PluginRetirement[]
  installations: Record<string, ComponentInstallation>
  replacements?: Record<string, ComponentDependency[]>
}

export interface PluginRetirementReport {
  requestId: string
  candidateId?: string
  catalogRevision?: string
  error?: string
}

export interface StoredPluginRetirementReport extends PluginRetirementReport {
  lastRecoveredError?: { message: string; recoveredAt: string }
}
