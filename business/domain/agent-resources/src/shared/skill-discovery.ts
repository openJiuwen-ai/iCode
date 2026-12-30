// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AccountRequestIdentity } from '@icode-teams/plugin-sdk/foundation/identity'

export type DiscoveryIdentity = AccountRequestIdentity | null
export type DiscoveryDepth = 0 | 1 | 2
export interface DiscoveryBinding {
  projectId: string
  bindingId: string
  lifecycleId: string
  revision: number
  root: string
}
export interface SkillLocation {
  id: string
  kind: 'shared' | 'agent' | 'project' | 'custom'
  name: string
  alias?: string
  path: string
  physicalPath: string
  problem?: string
  projectId?: string
}
export interface DiscoverySettings {
  revision: number
  locations: SkillLocation[]
  selected: string[]
  issues: string[]
  projectsUnavailable: boolean
  newUserLocations?: number
}
export interface DiscoveryChanges {
  revision: number
  selected: string[]
  custom: string[]
  aliases?: Record<string, string>
  priorSelected: string[]
}
export type DiscoveryStage = 'local' | { resume: string }
export interface DiscoveryPlan extends DiscoverySettings {
  pending?: boolean
  planId: string
}
export interface SkillHit {
  candidateId: string
  locationId: string
  rootKey: string
  directory: string
  entry: string
  name: string
  parent: string
  cardId?: string
}
export interface DirectoryResult {
  directory: string
  missing: boolean
  truncated: boolean
  problems: string[]
  hits: SkillHit[]
}
export interface LocationResult {
  withdrawn?: string
  locationId: string
  directories: DirectoryResult[]
}
export interface CandidateReference {
  planId: string
  candidateId: string
  locationId: string
  revision: number
}
export type DiscoveryAddition =
  | { state: 'added' | 'existing'; cardId: string; warnings?: string[] }
  | { state: 'confirmation'; confirmationId: string; risks: string[] }
  | { state: 'failed'; message: string; rediscover: boolean; withdrawn?: boolean }
export interface DiscoveryApi {
  settings(): Promise<DiscoverySettings>
  choose(initialPath?: string): Promise<string | undefined>
  inspect(path: string): Promise<SkillLocation>
  save(changes: DiscoveryChanges): Promise<{ revision: number }>
  plan(refresh: boolean, stage?: DiscoveryStage): Promise<DiscoveryPlan>
  scan(planId: string, locationId: string): Promise<LocationResult>
  cancel(planId: string): Promise<void>
  describe(candidate: CandidateReference): Promise<string | null>
  add(candidate: CandidateReference, confirmationId?: string): Promise<DiscoveryAddition>
}
