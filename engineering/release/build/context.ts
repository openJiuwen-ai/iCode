// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PackagePlanInput {
  deliveryVersion: string
  builtinSkillVersions?: Record<string, string>
  request?: { scope: string }
  new: Array<{ componentId: string; version: string }>
  reuse: Array<{ componentId: string; version: string }>
}

export interface PackageBuildContext {
  readonly plan?: PackagePlanInput
  readonly version: string
  readonly finalVersions: ReadonlyMap<string, string>
  readonly declaredSkillVersions: Readonly<Record<string, string>>
  has(id: string): boolean
  componentVersion(id: string): string
}
