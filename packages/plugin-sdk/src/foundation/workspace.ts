// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type * from './workspace-types.js'
export {
  BLUEPRINT_OTHER_DOMAIN_KEY,
  projectAssistantPage,
} from '../../../../business/foundation/project-management/contracts/workspace-types.js'
export * from './workspace-overview.js'
export * as projectRepositoryValidation from './workspace-repository.js'
export {
  acquireWorkspaceAuthorizationReadFence,
  acquireProjectAuthorizationReadFence,
} from '../../../../business/foundation/project-management/contracts/authorization-fence.js'
export * from '../../../../business/foundation/project-management/contracts/workspace.js'
