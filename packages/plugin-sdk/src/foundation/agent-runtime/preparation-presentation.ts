// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface WorkflowPreparationPresentation {
  kind: 'workflow-overview-v1'
  materialId: 'workflow-overview'
  readOnly: boolean
}

export interface WorkflowOverviewMaterial {
  kind: 'workflow-overview-v1'
  readOnly: boolean
  basis: { kind: 'captured-basis'; templateId: string; sourceSha256: string; manifestSha256: string; expectedRevision: number; templateVersion?: string }
  title: string
  nodes: Array<{ id: string; title: string; join: 'all' | 'any' }>
  edges: Array<{ id: string; from: string; to: string; kind: 'dependency' | 'information' | 'conditional' | 'rework'; label: string; condition?: { nodeId: string; output: string; equals: unknown } }>
}

export function checkedPreparationPresentation(value: unknown): WorkflowPreparationPresentation {
  const input = value as WorkflowPreparationPresentation
  if (!input || Object.keys(input).sort().join(',') !== 'kind,materialId,readOnly'
    || input.kind !== 'workflow-overview-v1' || input.materialId !== 'workflow-overview' || typeof input.readOnly !== 'boolean') throw new Error('Invalid preparation presentation')
  return input
}
