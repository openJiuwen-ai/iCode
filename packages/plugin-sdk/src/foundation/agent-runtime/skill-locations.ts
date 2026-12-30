// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface SkillLocationOwner {
  adapterId: string
  instanceId?: string
  name: string
}
export interface AgentSkillLocations {
  users: {
    directory: string
    physicalPath: string
    depth: 1 | 2
    attached: boolean
    owners: SkillLocationOwner[]
    problem?: string
  }[]
  projects: { relative: string; depth: 1 | 2 }[]
  failures: { name: string; message: string }[]
}
export interface AdapterSkillLocations {
  directory: string
  depth: 1 | 2
  projects: AgentSkillLocations['projects']
}
