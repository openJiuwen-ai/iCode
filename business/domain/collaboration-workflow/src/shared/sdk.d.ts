// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { WorkflowDefinition } from '../contract.js'
declare global {
  function defineWorkflow(definition: WorkflowDefinition): WorkflowDefinition
}
export {}
