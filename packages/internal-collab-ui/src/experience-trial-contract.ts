// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface NodeDeliverableSpec {
  key: string
  name: string
  kind: 'material'
  required: boolean
  waivable?: boolean
  description: string
}

export interface ExperienceFieldSpec {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array'
  required: boolean
  description: string
  resourceType?: { id: string; version: string; digest: string }
}

export interface WorkflowNodeStandard {
  id: string
  version: string
  nodeType?: 'task-analysis'
  purpose: string
  roles: { responsible: string[]; participants: string[]; confirmers: string[] }
  inputs: Record<string, ExperienceFieldSpec>
  outputs: Record<string, ExperienceFieldSpec>
  deliverables?: NodeDeliverableSpec[]
  configuration: Record<string, ExperienceFieldSpec>
  guidance: string[]
  completion: string[]
  confirmation: string[]
  display: { icon: string; fields: string[] }
}

export interface TaskTrialRestart {
  sourceTaskId: string
  sourceNodeId: string
  sourceFlowRevision: number
  sourceRequirementRevision: number
  adoptedInputs: string[]
  adoptedResults: Array<{ nodeId: string; resultId: string; version: 1 }>
}

export interface TaskTrialFile {
  reference: { kind: 'task-material'; scope: { projectId: string; taskId: string }; materialId: string; version: number }
  name: string
  contentType: string
  sizeBytes: number
  sha256: string
}

export interface TaskTrialBasis {
  restart?: TaskTrialRestart
  participantIds: string[]
  materials: string[]
  materialFiles?: TaskTrialFile[]
  files?: TaskTrialFile[]
  directory: { bindingId: string; expectedRevision: number; selectionRevision: number } | null
}
