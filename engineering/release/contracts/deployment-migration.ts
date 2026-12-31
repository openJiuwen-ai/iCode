// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface DeploymentMigration { componentId: string; entrypoint: string; connectionEnvironment: string }
export interface PreparedDeploymentMigration extends DeploymentMigration {
  source: string; sha256: string; version: string; artifactSha256: string; sourceCommit: string
}
export function checkedDeploymentMigrations(value: unknown): DeploymentMigration[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error('invalid deployment migrations')
  const components = new Set<string>()
  for (const item of value) {
    if (!item || Object.keys(item).some(key => !['componentId', 'entrypoint', 'connectionEnvironment'].includes(key))
      || typeof item.componentId !== 'string' || !/^[a-z][a-z0-9-]{0,127}-server$/.test(item.componentId)
      || components.has(item.componentId) || typeof item.entrypoint !== 'string' || !/^[A-Za-z0-9._/-]+\.(?:ts|mjs)$/.test(item.entrypoint)
      || item.entrypoint.startsWith('/') || item.entrypoint.split('/').some((part: string) => ['', '.', '..'].includes(part))
      || typeof item.connectionEnvironment !== 'string' || !/^ICODE_[A-Z0-9_]+_URL$/.test(item.connectionEnvironment)) throw new Error('invalid or duplicate deployment migration')
    if (item.componentId === 'data-platform-server' || item.connectionEnvironment === 'ICODE_DATA_PLATFORM_DATABASE_URL' ||
        item.entrypoint === 'engineering/development/data-platform-schema.ts') {
      throw new Error('Remove the old data-platform deployment migration after importing its index into the business database')
    }
    components.add(item.componentId)
  }
  return value
}
