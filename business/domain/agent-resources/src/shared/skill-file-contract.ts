// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ResourceFile } from '@icode-teams/internal-agent-domain/agent-resources'

export type SkillSelectionPurpose =
  | { kind: 'copy' }
  | { kind: 'publish'; target: string; previous: { version: string; files: readonly Omit<ResourceFile, 'content'>[] } | null }

export interface SkillChoice {
  path: string
  external: boolean
  broken: boolean
  bytes: number
  linkedFrom?: string
  internalPath?: string
}

export type SkillListingLimit =
  | { path: string; reason: 'depth' | 'entries'; limit: number }
  | { path: string; reason: 'unsupported-path' | 'outside' }

export interface SkillSelectionModel {
  choices: readonly SkillChoice[]
  references: readonly string[]
  limits: readonly SkillListingLimit[]
  purpose: SkillSelectionPurpose
}

export interface SkillFileView {
  operationId: string
  model: SkillSelectionModel
  selected: string[]
  entryRoot: string
  realRoot: string
}
export interface SkillFileSelection {
  operationId: string
  paths: string[]
  key: string
  confirmCredentials?: true
}
