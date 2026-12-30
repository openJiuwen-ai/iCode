// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type BuiltInProjectCapability =
  | 'project.manage'
  | 'workflow.manage'
  | 'env.use'
  | 'env.manage'
  | 'env.prod'
  | 'testcase.use'
  | 'testcase.manage'
  | 'task.use'
  | 'task.manage'

export const projectCapabilities: readonly BuiltInProjectCapability[] = [
  'project.manage',
  'workflow.manage',
  'env.use',
  'env.manage',
  'env.prod',
  'testcase.use',
  'testcase.manage',
  'task.use',
  'task.manage',
] as const

export const defaultMemberCapabilities: readonly BuiltInProjectCapability[] = ['env.use', 'testcase.use', 'task.use'] as const

const capabilitySet = new Set<string>(projectCapabilities)

export function isProjectCapability(value: unknown): value is BuiltInProjectCapability {
  return typeof value === 'string' && capabilitySet.has(value)
}
