// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentDependency } from '../plugin-contracts/declarations.js'
import { checkedDependencyDeclarations, checkedPeerActions } from './declarations.js'

export interface InitializableArtifact { componentId: string; hostApi: string; dependencies?: ComponentDependency[]; initializationActions?: string[] }

export function checkedDependencyInitialization(artifact: InitializableArtifact): boolean {
  const dependencies = checkedDependencyDeclarations(artifact.dependencies, artifact.componentId)
  if (artifact.initializationActions !== undefined) checkedPeerActions(artifact.initializationActions)
  const declared = artifact.initializationActions !== undefined || dependencies.some(item => item.initializationActions?.length)
  if (declared && !['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(artifact.hostApi)) throw new Error('dependency initialization requires a business Service host')
  return declared
}

export function dependencyInitializationProviders(artifacts: InitializableArtifact[], target: string): string[] {
  return artifacts.filter(artifact => checkedDependencyDeclarations(artifact.dependencies, artifact.componentId).some(item => item.componentId === target && item.initializationActions?.length)).map(artifact => artifact.componentId).sort()
}
