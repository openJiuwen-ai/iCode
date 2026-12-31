// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface TaskConfigurationEffectiveCommand {
  contractVersion: 1
  action: 'task.configuration.effective'
  projectId: string
}

export interface ConfigurationScope { teamId?: string; projectId?: string }
export interface ConfigurationTemplate { id: string; version: string; manifestSha256: string }
export interface ConfigurationSelection { typeId: string; typeRevision: number; template: ConfigurationTemplate }
export type TaskConfigurationWriteCommand =
  | { contractVersion: 1; action: 'task.configuration.project.adopt'; scope: ConfigurationScope; operationId: string; input: { expectedRevision: number; catalogDigest: string } }
  | { contractVersion: 1; action: 'task.configuration.permissions'; scope: ConfigurationScope }
  | { contractVersion: 1; action: 'task.configuration.type.list'; scope: ConfigurationScope; query?: string; offset?: number; limit?: number }
  | { contractVersion: 1; action: 'task.configuration.type.get'; scope: ConfigurationScope; typeId: string }
  | { contractVersion: 1; action: 'task.configuration.application.get'; scope: ConfigurationScope }
  | { contractVersion: 1; action: 'task.configuration.type.publish'; scope: ConfigurationScope; operationId: string; input: { id: string; expectedRevision: number; name: string; description: string; template: ConfigurationTemplate } }
  | { contractVersion: 1; action: 'task.configuration.application.replace'; scope: ConfigurationScope; operationId: string; input: { expectedRevision: number; entries: ConfigurationSelection[] } }

export function checkedTaskConfigurationCommand(value: unknown): TaskConfigurationWriteCommand {
  const invalid = (): never => { throw new Error('invalid configuration command') }
  const object = (item: unknown): Record<string, unknown> => { if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid(); return item as Record<string, unknown> }
  const shape = (item: Record<string, unknown>, keys: string[]) => { if (Object.keys(item).sort().join(',') !== keys.slice().sort().join(',')) invalid() }
  const id = (item: unknown) => typeof item === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item)
  const revision = (item: unknown, min = 0) => Number.isSafeInteger(item) && Number(item) >= min
  const ref = (item: unknown) => { const r = object(item); shape(r, ['id', 'version', 'manifestSha256']); if (!id(r.id) || typeof r.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(r.version) || typeof r.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.manifestSha256)) invalid() }
  const command = object(value)
  try { if (new TextEncoder().encode(JSON.stringify(command)).length > 60000) return invalid() } catch { return invalid() }
  if (command.contractVersion !== 1 || typeof command.action !== 'string') return invalid()
  const scope = object(command.scope)
  if (Object.keys(scope).some(key => !['teamId', 'projectId'].includes(key)) || scope.teamId !== undefined && !id(scope.teamId) || scope.projectId !== undefined && (!id(scope.projectId) || !id(scope.teamId))) return invalid()
  if (command.action === 'task.configuration.type.list') {
    shape(command, ['contractVersion', 'action', 'scope', ...['query', 'offset', 'limit'].filter(key => Object.hasOwn(command, key))])
    if (command.query !== undefined && (typeof command.query !== 'string' || !command.query.trim() || command.query !== command.query.trim() || command.query.length > 240 || command.query.includes('\0')) || command.offset !== undefined && !revision(command.offset) || command.limit !== undefined && (!revision(command.limit, 1) || Number(command.limit) > 50)) return invalid()
  }
  else if (command.action === 'task.configuration.permissions' || command.action === 'task.configuration.application.get') { shape(command, ['contractVersion', 'action', 'scope']); if (command.action === 'task.configuration.application.get' && !scope.projectId) return invalid() }
  else if (command.action === 'task.configuration.type.get') { shape(command, ['contractVersion', 'action', 'scope', 'typeId']); if (!id(command.typeId)) return invalid() }
  else if (command.action === 'task.configuration.project.adopt') {
    shape(command, ['contractVersion','action','scope','operationId','input'])
    const input = object(command.input); shape(input, ['expectedRevision','catalogDigest'])
    if (!scope.projectId || !id(command.operationId) || !revision(input.expectedRevision) || typeof input.catalogDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.catalogDigest)) invalid()
  }
  else if (command.action === 'task.configuration.type.publish' || command.action === 'task.configuration.application.replace') {
    shape(command, ['contractVersion', 'action', 'scope', 'operationId', 'input'])
    if (!id(command.operationId)) return invalid()
    const input = object(command.input)
    if (command.action === 'task.configuration.type.publish') {
      shape(input, ['id', 'expectedRevision', 'name', 'description', 'template'])
      if (!id(input.id) || !revision(input.expectedRevision) || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120 || typeof input.description !== 'string' || input.description.length > 2000) return invalid()
      ref(input.template)
    } else {
      shape(input, ['expectedRevision', 'entries'])
      if (!scope.projectId || !revision(input.expectedRevision) || !Array.isArray(input.entries) || input.entries.length > 128) return invalid()
      const seen = new Set<string>()
      for (const raw of input.entries) { const entry = object(raw); shape(entry, ['typeId', 'typeRevision', 'template']); if (!id(entry.typeId) || !revision(entry.typeRevision, 1) || seen.has(String(entry.typeId))) return invalid(); seen.add(String(entry.typeId)); ref(entry.template) }
    }
  } else return invalid()
  return command as unknown as TaskConfigurationWriteCommand
}

export function checkedTaskConfigurationEffective(value: unknown): TaskConfigurationEffectiveCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid configuration command')
  const command = value as Record<string, unknown>
  if (Object.keys(command).sort().join(',') !== 'action,contractVersion,projectId' || command.contractVersion !== 1
    || command.action !== 'task.configuration.effective' || typeof command.projectId !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(command.projectId)) throw new Error('invalid configuration command')
  return command as unknown as TaskConfigurationEffectiveCommand
}
