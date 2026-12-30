// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentDependency } from '../../../framework/shared/plugin-contracts/declarations.js'

export interface ReleaseReference { componentId: string; version: string; host?: 'core' | 'service' | 'resource' }
export interface DependencyRelease extends ReleaseReference { dependencies?: ComponentDependency[]; hostApi?: string }

export function releaseHost(hostApi: string | undefined): 'core' | 'service' | 'resource' | undefined {
  if (hostApi === 'skill-v1') return 'resource'
  return ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(hostApi ?? '') ? 'service'
    : ['2', '3', '4', '5', '6', 'component-v1'].includes(hostApi ?? '') ? 'core' : undefined
}

export function latestComponentReleases<T extends ReleaseReference>(
  candidates: T[], compareVersions: (left: string, right: string) => number,
): T[] {
  const latest = new Map<string, T>()
  for (const candidate of candidates) {
    const previous = latest.get(candidate.componentId)
    if (!previous || compareVersions(candidate.version, previous.version) > 0) latest.set(candidate.componentId, candidate)
  }
  return Array.from(latest.values())
}
