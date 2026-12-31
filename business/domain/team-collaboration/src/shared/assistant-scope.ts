// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BusinessCliCapability } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { taskReadActions, taskWriteActions } from './task-cli-actions.js'

const taskMaterialCliGrants = [
  { componentId: 'team-collaboration', commandId: 'task-material-upload', inputContract: 'task.material.local-upload.v1', outputContract: 'task.material.upload-receipt.v1' },
  { componentId: 'team-collaboration', commandId: 'task-material-download', inputContract: 'task.material.local-download.v1', outputContract: 'task.material.download-receipt.v1' },
  { componentId: 'team-collaboration', commandId: 'task-material-deliver', inputContract: 'task.material.deliver.v1', outputContract: 'task.material.deliver-receipt.v1' },
  ...(['reference', 'complete', 'publish', 'link', 'get', 'list'] as const).map(action => ({
    componentId: 'team-collaboration',
    commandId: `task-material-${action}`,
    inputContract: 'task.material.command.v1',
    outputContract: 'task.material.result.v1',
  })),
]

const taskExtensionCliGrants = [
  'task-session-list', 'task-session-get', 'task-session-options', 'task-session-link', 'task-session-unlink', 'task-session-batch-link',
  'task-session-fork-prepare', 'task-session-fork-load', 'task-session-fork-get', 'task-session-fork-open',
  'task-context-initial-prepare', 'task-context-resume-prepare', 'task-context-load', 'task-context-get', 'task-context-reconcile',
  'task-relation-add', 'task-relation-remove', 'task-relation-list',
].map(commandId => ({
  componentId: 'team-collaboration',
  commandId,
  inputContract: 'task.extension.command.v1',
  outputContract: 'task.extension.result.v1',
}))

const projectManagementCliGrants = [
  { componentId: 'project-management', commandId: 'project-members-search', bindInvocation: true as const },
  ...[
    'project-authority', 'project-list', 'project-search', 'project-get', 'project-access-resolve',
    'project-resources', 'project-membership', 'project-create', 'project-update', 'workspace-inspect',
    'binding-list', 'binding-selected', 'binding-match', 'binding-set', 'binding-select', 'binding-resolve',
    'binding-verify-snapshot', 'binding-repository-resolve',
  ].map(commandId => ({ componentId: 'project-management', commandId })),
]

const teamGroupsCliGrants = [
  'team-list', 'team-directory', 'team-permissions', 'team-members', 'team-pending', 'team-discover',
  'team-operation', 'team-create', 'team-update', 'team-delete', 'team-add-member', 'team-remove-member',
  'team-set-member-role', 'team-request-join', 'team-approve-join', 'team-reject-join',
  'team-cancel-pending', 'team-leave-group',
].map(commandId => ({ componentId: 'team-groups', commandId }))

const workflowCliGrants = [
  'project-list', 'project-read', 'project-publish', 'project-delete', 'project-set-default',
  'shared-templates', 'shared-template-read', 'shared-template-publish',
  'templates', 'template-read', 'standard-read',
  'trial-snapshot-create', 'trial-snapshot-read',
  'proposal-submit', 'proposal-list', 'proposal-read',
  'operation', 'validate', 'layout', 'edit',
].map(commandId => ({ componentId: 'collaboration-workflow', commandId }))

const dataPlatformCliGrants = [
  'sessions-capture', 'sessions-shared-queue-status', 'sessions-shared-queue-drain',
].map(commandId => ({ componentId: 'data-platform', commandId }))

const sessionManagementCliGrants = [
  'sessions-project-list', 'sessions-project-get', 'sessions-project-claim',
  'sessions-project-versions', 'sessions-project-lineage', 'sessions-project-references',
  'sessions-project-revoke', 'sessions-project-read', 'sessions-project-options',
  'sessions-project-fork-prepare', 'sessions-project-fork-get',
  'sessions-project-fork-load', 'sessions-project-fork-open',
].map(commandId => ({ componentId: 'session-management', commandId }))

export function taskAssistantSessionScope(scope: { taskId?: string; nodeId?: string }, trial = false): BusinessCliCapability {
  return {
    contractVersion: 1, capability: 'team-collaboration.task-work',
    commands: [
      { componentId: 'team-collaboration', commandId: 'unified-task-read', inputContract: 'team-collaboration.task.command.v1', outputContract: 'team-collaboration.task.result.v1', actions: [...taskReadActions] },
      { componentId: 'team-collaboration', commandId: 'unified-task-write', inputContract: 'team-collaboration.task.command.v1', outputContract: 'team-collaboration.task.result.v1', actions: [...taskWriteActions] },
      ...taskMaterialCliGrants,
      ...taskExtensionCliGrants,
      { componentId: 'team-collaboration', commandId: 'task-configuration-read', inputContract: 'team-collaboration.task-configuration.command.v1', outputContract: 'team-collaboration.task-configuration.result.v1', actions: ['task.configuration.effective', 'task.configuration.application.get'] },
      { componentId: 'team-collaboration', commandId: 'task-configuration-write', inputContract: 'team-collaboration.task-configuration.command.v1', outputContract: 'team-collaboration.task-configuration.result.v1', actions: ['task.configuration.project.adopt'] },
      { componentId: 'team-collaboration', commandId: 'project-work-read', actions: ['context', 'get', 'list'] },
      { componentId: 'team-collaboration', commandId: 'project-work-write', actions: ['update'] },
      ...projectManagementCliGrants,
      ...teamGroupsCliGrants,
      ...workflowCliGrants,
      ...dataPlatformCliGrants,
      ...sessionManagementCliGrants,
    ],
    guidance: { skill: 'teams-collaboration', topics: trial ? ['template-trial'] : scope.taskId ? ['task-collaboration'] : ['task-management'] },
  }
}
