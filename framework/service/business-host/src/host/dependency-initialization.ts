// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ServerArtifact } from '../../../../../operations/applications/deployment/contracts/server-artifact.js'
import type { DependencyInitializationService } from '../../../../shared/plugin-contracts/dependency-initialization.js'
import type { CallBusinessPlugin } from '../../../../shared/plugin-contracts/calls.js'
import { checkedDependencyDeclarations } from '../../../../shared/plugin-validation/declarations.js'
import { checkedDependencyInitialization, dependencyInitializationProviders } from '../../../../shared/plugin-validation/dependency-initialization.js'
import { checkPluginCall } from '../../../../shared/plugin-validation/runtime-policy.js'

export interface InitializableBundle { artifact: ServerArtifact; service: DependencyInitializationService }

export function assertSafeInitializationApply(artifact: ServerArtifact, loaded: InitializableBundle[], restoring: boolean) {
  if (!restoring && artifact.initializationActions && loaded.some(bundle => bundle.artifact.componentId !== artifact.componentId
    && bundle.artifact.dependencies?.some(dependency => dependency.componentId === artifact.componentId))) {
    throw Object.assign(new Error(`dependency initialization for ${artifact.componentId} requires a complete cold activation; live consumers cannot be replaced safely`), { status: 409 })
  }
}

export function initializationConfig(artifact: ServerArtifact, inventory: ServerArtifact[]) {
  return checkedDependencyInitialization(artifact) ? { version: 1 as const, providers: dependencyInitializationProviders(inventory, artifact.componentId) } : undefined
}

export function validateInitializationInventory(inventory: ServerArtifact[]) {
  for (const target of inventory.filter(item => item.initializationActions)) {
    for (const consumer of inventory) {
      const dependency = consumer.dependencies?.find(item => item.componentId === target.componentId)
      if (dependency && dependency.initializationActions === undefined) throw new Error(`dependency ${consumer.componentId} must explicitly declare its initialization obligations to ${target.componentId}`)
    }
  }
  for (const artifact of inventory) {
    checkedDependencyInitialization(artifact)
    for (const dependency of checkedDependencyDeclarations(artifact.dependencies, artifact.componentId).filter(item => item.initializationActions?.length)) {
      const target = inventory.find(item => item.componentId === dependency.componentId)
      for (const action of dependency.initializationActions!) {
        if (!target?.initializationActions?.includes(action)) throw new Error(`dependency initializer ${artifact.componentId} requires ${dependency.componentId}/${action}`)
        checkPluginCall({ ...artifact, id: artifact.componentId }, target.componentId, { ...target, id: target.componentId }, { action })
      }
    }
  }
}

export async function initializeBundleDependencies(candidate: InitializableBundle, loaded: InitializableBundle[], inventory: ServerArtifact[], timeoutMs: number) {
  const dependencies = checkedDependencyDeclarations(candidate.artifact.dependencies, candidate.artifact.componentId).filter(item => item.initializationActions?.length)
  if (!dependencies.length) return
  if (!candidate.service.initializeDependencies) throw new Error('declared dependency initializer handler is unavailable')
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error('dependency initialization deadline exceeded')), timeoutMs)
  let active = true
  const checkedTarget = (targetId: string) => {
    controller.signal.throwIfAborted()
    if (!active) throw new Error('dependency initialization context has ended')
    const dependency = dependencies.find(item => item.componentId === targetId)
    const target = loaded.find(item => item.artifact.componentId === targetId)
    if (!dependency || !target?.service.initializeFromDependency || !target.service.expectInitializers) throw new Error(`dependency initialization target ${targetId} is unavailable`)
    return { dependency, target }
  }
  const call: CallBusinessPlugin = async (targetId, input) => {
    const { dependency, target } = checkedTarget(targetId)
    const action = (input as { action?: unknown } | null)?.action
    if (typeof action !== 'string' || !dependency.initializationActions!.includes(action) || !target.artifact.initializationActions?.includes(action)) throw new Error('undeclared dependency initialization action')
    checkPluginCall({ ...candidate.artifact, id: candidate.artifact.componentId }, targetId, { ...target.artifact, id: targetId }, { action })
    return target.service.initializeFromDependency!(input, { componentId: candidate.artifact.componentId }, controller.signal)
  }
  try {
    for (const dependency of dependencies) {
      const { target } = checkedTarget(dependency.componentId)
      await target.service.expectInitializers!(dependencyInitializationProviders(inventory, dependency.componentId), controller.signal)
    }
    await candidate.service.initializeDependencies(call, controller.signal)
    controller.signal.throwIfAborted()
  } finally { active = false; clearTimeout(timeout); controller.abort() }
}
