// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import type { BundleArtifact, ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { packCodeAttribution, packCodeAttributionServer } from '../../../domain/code-attribution/pack.js'
import { packCollaborationWorkflow, packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/pack.js'
import { packDataAccess, packDataAccessServer } from '../../../domain/data-access/pack.js'
import { packDataPlatform, packDataPlatformServer } from '../../../domain/data-platform/pack.js'
import { packSessionManagement, packSessionManagementServer } from '../../../domain/session-management/pack.js'
import { packTeamCollaboration, packTeamCollaborationService } from '../../../domain/team-collaboration/pack.js'
import { packAccountAccess, packAccountService } from '../../../foundation/account-access/pack.js'
import { packAgentExecution } from '../../../foundation/agent-execution/pack.js'
import { packAgentManagement } from '../../../foundation/agent-management/pack.js'
import { packHookManagement } from '../../../foundation/hook-management/pack.js'
import { packProjectManagement, packProjectManagementService } from '../../../foundation/project-management/pack.js'
import { packTeamGroups, packTeamGroupsService } from '../../../foundation/team-groups/pack.js'

export type ServerComponentId =
  | 'account-access-server'
  | 'team-groups-server'
  | 'project-management-server'
  | 'collaboration-workflow-server'
  | 'data-platform-server'
  | 'session-management-server'
  | 'code-attribution-server'
  | 'data-access-server'
  | 'team-collaboration-server'

export type ClientComponentId =
  | 'account-access'
  | 'team-groups'
  | 'project-management'
  | 'hook-management'
  | 'agent-execution'
  | 'agent-management'
  | 'collaboration-workflow'
  | 'data-platform'
  | 'session-management'
  | 'code-attribution'
  | 'data-access'
  | 'team-collaboration'

interface PackedServerArtifact {
  componentId: ServerComponentId
  version: string
  bytes: Buffer
  dependencies?: ComponentDependency[]
  hostApi?: string
}

const SERVER_PACKERS: Record<ServerComponentId, (version: string, file: string) => Promise<unknown>> = {
  'account-access-server': packAccountService,
  'team-groups-server': packTeamGroupsService,
  'project-management-server': packProjectManagementService,
  'collaboration-workflow-server': packCollaborationWorkflowService,
  'data-platform-server': packDataPlatformServer,
  'session-management-server': packSessionManagementServer,
  'code-attribution-server': packCodeAttributionServer,
  'data-access-server': packDataAccessServer,
  'team-collaboration-server': packTeamCollaborationService,
}

const CLIENT_PACKERS: Record<ClientComponentId, (version: string, file: string) => Promise<BundleArtifact>> = {
  'account-access': packAccountAccess,
  'team-groups': packTeamGroups,
  'project-management': packProjectManagement,
  'hook-management': packHookManagement,
  'agent-execution': packAgentExecution,
  'agent-management': packAgentManagement,
  'collaboration-workflow': packCollaborationWorkflow,
  'data-platform': packDataPlatform,
  'session-management': packSessionManagement,
  'code-attribution': packCodeAttribution,
  'data-access': packDataAccess,
  'team-collaboration': packTeamCollaboration,
}

const packedServerCache = new Map<ServerComponentId, Promise<PackedServerArtifact>>()
const packedClientCache = new Map<ClientComponentId, Promise<BundleArtifact>>()

export function packServerCached(componentId: ServerComponentId): Promise<PackedServerArtifact> {
  const existing = packedServerCache.get(componentId)
  if (existing) return existing
  const promise = (async () => {
    const version = declaredVersions.components[componentId]
    const dir = await mkdtemp(join(realpathSync(tmpdir()), `dp-fs-srv-${componentId}-`))
    try {
      const file = join(dir, `${componentId}.json`)
      await SERVER_PACKERS[componentId](version, file)
      const bytes = await readFile(file)
      const parsed = JSON.parse(bytes.toString('utf8')) as { dependencies?: ComponentDependency[]; hostApi?: string }
      return { componentId, version, bytes, dependencies: parsed.dependencies, hostApi: parsed.hostApi }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })()
  packedServerCache.set(componentId, promise)
  return promise
}

export function packClientCached(componentId: ClientComponentId) {
  const existing = packedClientCache.get(componentId)
  if (existing) return existing
  const promise = (async () => {
    const version = declaredVersions.components[componentId]
    const dir = await mkdtemp(join(realpathSync(tmpdir()), `dp-b-hook-cpack-${componentId}-`))
    try {
      const file = join(dir, `${componentId}.json`)
      return await CLIENT_PACKERS[componentId](version, file)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })()
  packedClientCache.set(componentId, promise)
  return promise
}
