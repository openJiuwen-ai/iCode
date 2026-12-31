// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ChrysSkillScope {
  installationPath: string
  scope: 'user' | 'shared' | 'project' | 'role'
  projectEnabled?: boolean
  nativeMetadata?: { name: string; description?: string }
  roles: Array<{ key: string; name: string; paths: string[]; sharedUser: boolean; project: boolean; inlineNames: string[]; scriptTimeout: number; scriptExtensions: string[]; discovery?: 'selected' | 'shadowed' | 'absent' | 'unavailable'; selectedSource?: string; observedAt?: string }>
  attachments: Array<{ path: string; size: number; content?: string; note?: string }>
  inventorySource: string
}

export function skillScopeSummary(scope?: ChrysSkillScope): string {
  if (scope?.scope === 'role') return '角色路径 · 只读'
  if (scope?.scope === 'shared') return `全局共享 · ${scope.roles.filter(role => role.sharedUser).length} 个角色允许加载`
  if (scope?.scope === 'project') return `项目级 · ${scope.projectEnabled === true ? '按角色设置加载' : scope.projectEnabled === false ? 'iCode 项目 Skill 开关未开启' : '项目加载开关尚未核验'} · ${scope.roles.filter(role => role.project).length} 个角色允许加载`
  return scope ? '用户级 · 配置声明' : '新草稿 · 保存到当前实例的用户 Skill 目录'
}
