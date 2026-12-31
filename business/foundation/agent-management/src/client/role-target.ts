// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const isRoleApplicationTarget = (role: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(role)

export function formatRoleApplicationNativeId(role: string, category: 'mcp' | 'skill', name: string): string {
  if (!isRoleApplicationTarget(role) || !name || (category === 'skill' && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))) {
    throw new Error('应用角色或资源标识无效')
  }
  return `${role}/${category}/${category === 'mcp' ? encodeURIComponent(name) : name}`
}

export function parseRoleApplicationNativeId(nativeId: string): { role: string; category: 'mcp' | 'skill'; name: string } | undefined {
  const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/(mcp|skill)\/(.+)$/.exec(nativeId)
  if (!match) return undefined
  const role = match[1]!
  const category = match[2]! as 'mcp' | 'skill'
  const encoded = match[3]!
  let name: string
  try {
    name = category === 'mcp' ? decodeURIComponent(encoded) : encoded
  } catch (error) {
    throw new Error('MCP 应用标识编码无效', { cause: error })
  }
  if (!name || (category === 'skill' && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))) return undefined
  if (formatRoleApplicationNativeId(role, category, name) !== nativeId) return undefined
  return { role, category, name }
}
