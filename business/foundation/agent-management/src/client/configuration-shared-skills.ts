// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dirname } from 'node:path'
import { checkedSkillResourceKey, skillRelativePath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { configurationWrite, USER_SHARED_SKILLS_TARGET, type ConfigurationCatalogClient, type SharedSkillEditTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { configurationPath, sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { checkedSharedSkillEditTarget, inspectSharedSkillEdit, sameSharedSkillEditTarget, saveSharedSkillEdit } from '@icode-teams/plugin-sdk/node/configuration-files'
import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'

type Command = Record<string, unknown>
type Native = (command: Command) => Promise<unknown>

interface SharedSkillConfigurationTarget {
  entry: string
  target: string
  configRoot: string
  version: string
  runtimeBindingDigest?: string
}

interface SharedSkillConfigurationDocument {
  resource: {
    key: string
    scope?: string
    path?: string
    description?: string
    [key: string]: unknown
  }
  content: string
  revision: string
  path?: string
  readOnly?: boolean
  readOnlyReason?: string
  sharedSkillRoot?: string
  sharedSkillEdit?: SharedSkillEditTarget
  skill?: Record<string, unknown>
  saveNotice?: string
  [key: string]: unknown
}

interface SharedSkillSaveCommand {
  action: string
  target: SharedSkillConfigurationTarget
  kind: 'skill'
  key: string
  content: string
  expectedRevision: string | null
}

function checkedSharedSkillSaveCommand(value: Record<string, unknown>): SharedSkillSaveCommand {
  const target = value.target as Partial<SharedSkillConfigurationTarget> | undefined
  if (!target || typeof target !== 'object' || Array.isArray(target)
    || Object.keys(target).sort().join(',') !== (target.runtimeBindingDigest === undefined ? 'configRoot,entry,target,version' : 'configRoot,entry,runtimeBindingDigest,target,version')
    || (target.runtimeBindingDigest !== undefined && !/^[a-f0-9]{64}$/.test(target.runtimeBindingDigest))
    || ![target.entry, target.target, target.configRoot, target.version].every(item => typeof item === 'string' && item.length > 0 && item.length <= 4096)) {
    throw new Error('Invalid shared Skill configuration target')
  }
  if (typeof value.action !== 'string' || !value.action.endsWith('.configuration.save') || value.kind !== 'skill') {
    throw new Error('无效的共享 Skill 保存请求')
  }
  checkedSkillResourceKey(value.key)
  if (typeof value.content !== 'string' || value.content.length > 256 * 1024) {
    throw new Error('Shared Skill configuration exceeds the supported size')
  }
  if (value.expectedRevision !== null && (typeof value.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(value.expectedRevision))) {
    throw new Error('Invalid shared Skill configuration revision')
  }
  if (Object.keys(value).sort().join(',') !== 'action,content,expectedRevision,key,kind,target') {
    throw new Error('Invalid shared Skill configuration command')
  }
  return value as unknown as SharedSkillSaveCommand
}

export function sharedSkillConfiguration(catalog: Pick<ConfigurationCatalogClient, 'read'>, serviceOrigin: () => string) {
  const authorize: Parameters<typeof inspectSharedSkillEdit>[2] = async (root, name, marker) => {
    if (marker.serviceOrigin !== serviceOrigin() || marker.name !== undefined && marker.name !== name) return false
    const state = await catalog.read()
    const address = sharedSkillAddress(root, name)
    return state.resources.some(resource => resource.id === marker.resourceId && resource.category === 'skill' && resource.name === name)
      && state.applications.some(row => row.resourceId === marker.resourceId && row.target === USER_SHARED_SKILLS_TARGET && row.nativeId === address && row.category === 'skill')
  }
  const inspect = async (document: SharedSkillConfigurationDocument) => {
    if (!document.sharedSkillRoot || !document.path || document.resource.scope !== 'shared' || !document.resource.key.startsWith('shared_')) throw new Error('共享 Skill 来源未由适配器确认')
    const result = await inspectSharedSkillEdit(document.sharedSkillRoot, skillRelativePath(document.resource.key.slice(7)), authorize)
    if (await configurationPath(document.path) !== result.target.fileIdentity || document.content !== result.content || document.revision !== result.revision) throw new Error('共享 Skill 在读取期间发生变化，请重新读取')
    return result
  }
  const read = async (command: Command, invoke: Native) => {
    const { sharedEdit, ...native } = command
    const expected = sharedEdit === undefined ? undefined : checkedSharedSkillEditTarget(sharedEdit)
    const response = await invoke(native) as { document?: SharedSkillConfigurationDocument }
    const document = response.document
    if (!document?.sharedSkillRoot) {
      if (expected) throw new Error('共享 Skill 原来源已不可用，未改用其他文件')
      return response
    }
    try {
      const current = await inspect(document)
      if (expected && !sameSharedSkillEditTarget(current.target, expected)) throw new Error('共享 Skill 原来源或安装归属已变化，原操作核对停止')
      const target = command.target as { version?: string } | undefined
      const reason = current.readOnlyReason ?? (!semverAtLeast(target?.version, '0.29.2') ? '版本未验证' : undefined)
      if (expected && reason) throw new Error(reason)
      return { ...response, document: { ...document, readOnly: !!reason, readOnlyReason: reason, ...(reason ? {} : { sharedSkillEdit: current.target }) } }
    } catch (error) {
      if (expected) throw error
      return { ...response, document: { ...document, readOnly: true, readOnlyReason: error instanceof Error ? error.message : String(error) } }
    }
  }
  return {
    async invoke(_adapterId: string, command: Command, native: Native) {
      const action = typeof command.action === 'string' ? command.action : ''
      if (action.endsWith('.configuration.read')) return read(command, native)
      if (!action.endsWith('.configuration.save') || command.kind !== 'skill' || typeof command.key !== 'string' || !command.key.startsWith('shared_')) {
        if (command.sharedEdit !== undefined) throw new Error('共享 Skill 编辑信息不能用于其他配置')
        return native(command)
      }
      return configurationWrite(async committing => {
        const { sharedEdit, ...input } = command
        const expected = checkedSharedSkillEditTarget(sharedEdit), checked = checkedSharedSkillSaveCommand(input)
        if (!checked.expectedRevision) throw new Error('共享 Skill 编辑仅支持已有文件，请重新读取')
        const readAction = `${checked.action.slice(0, -'.save'.length)}.read`
        const readCommand = { action: readAction, kind: 'skill', key: checked.key, target: checked.target, readMode: 'file', sharedEdit: expected }
        const before = (await read(readCommand, native)).document!
        if (!before.sharedSkillEdit || before.readOnly) throw new Error(before.readOnlyReason ?? '共享 Skill 只读')
        const saved = await saveSharedSkillEdit(before.sharedSkillRoot!, expected.relativePath, expected, checked.expectedRevision, checked.content, authorize, acquireFileLock, async () => { await read(readCommand, native) }, committing)
        return { saved: true, document: { ...before, content: saved.content, revision: saved.revision, path: saved.path,
          resource: { ...before.resource, path: saved.path, description: saved.description }, sharedSkillEdit: saved.target,
          skill: before.skill ? { ...before.skill, installationPath: dirname(saved.path) } : undefined,
          saveNotice: '共享 Skill 已保存；后续加载该文件的 Agent 将使用修改后的内容。' } }
      })
    },
  }
}
