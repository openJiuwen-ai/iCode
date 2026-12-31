// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { UiStateRuntime } from '../../../../framework/client/ui/src/ui-state-runtime.js'
import { accountIdentityState, type AccountRequestIdentity } from '../../../foundation/account-access/src/contract.js'
import { teamSelectionState } from '../../../foundation/team-groups/src/contract.js'
import { projectSelectionState } from '@icode-teams/plugin-sdk/foundation/workspace'
import { projectCapabilities } from '../../../foundation/project-management/src/shared/built-in-capabilities.js'

export function projectStateFixture(identity: AccountRequestIdentity, teamId?: string, projectId?: string) {
  const runtime = new UiStateRuntime()
  const account = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] })
  account.provide(accountIdentityState).publish({ identity, identityRevision: 'fixture-identity' }); runtime.activate(account)
  const team = runtime.prepare('team-groups', { provides: [teamSelectionState], consumes: [accountIdentityState] })
  team.provide(teamSelectionState).publish({ identity, identityRevision: 'fixture-identity', selectionRevision: 'fixture-team', teamId, teams: teamId ? [{ id: teamId, name: teamId, ownerUserId: identity.subject, ownerUsername: identity.subject, myRole: 'owner', createdAt: '2026-11-06', memberCount: 1 }] : [] }); runtime.activate(team)
  const project = runtime.prepare('project-management', { provides: [projectSelectionState], consumes: [accountIdentityState, teamSelectionState] })
  project.provide(projectSelectionState).publish({ identity, identityRevision: 'fixture-identity', teamSelectionRevision: 'fixture-team', teamId, ...(projectId && teamId ? { scope: { projectId, teamId, projectRevision: 1, rolesRevision: 0, access: 'member', capabilities: [...projectCapabilities], permissions: { read: true, contribute: true, manage: true, loadContext: true } } } : {}) }); runtime.activate(project)
  return project.access
}
