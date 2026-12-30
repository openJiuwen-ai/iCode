// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readStoredSkillManifest } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isSourceSkill, userSharedAgentsRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { inspectSkillSource, type SkillSourceInput } from '@icode-teams/plugin-sdk/node/skill-source'
import { sameSkillLocation, withinSkillDirectory, storedSkillRoot } from '@icode-teams/plugin-sdk/node/skill-source'
import { skillOwnership } from '@icode-teams/plugin-sdk/node/skill-source'
import { reviewSkillSource } from '@icode-teams/plugin-sdk/node/skill-source'
import type { ResourceFile } from '@icode-teams/internal-agent-domain/agent-resources'
import type { localResourceLibrary } from './local.js'
import { resourceIdentity } from './resource-policy.js'
import { inspectSkillContent } from './skill-library-content.js'
import { prepareSkillSelection } from './skill-selection.js'
import type { SkillSelectionPurpose } from './skill-selection-model.js'

type Picker = Awaited<ReturnType<typeof prepareSkillSelection>>
export type SkillReview = Awaited<ReturnType<Picker['review']>>
import type { SkillFileView, SkillFileSelection } from '../shared/skill-file-contract.js'
export type { SkillFileView, SkillFileSelection } from '../shared/skill-file-contract.js'
export type SkillFileCommand =
  | { action: 'local.skill-files.open'; localId: string; revision: string }
  | { action: 'local.skill-files.review'; operationId: string; paths: string[] }
  | { action: 'local.skill-files.retry'; operationId: string; paths: string[]; path: string }
  | { action: 'local.skill-files.preview'; operationId: string; path: string; offset: number }
  | { action: 'local.skill-files.cancel'; operationId: string }

type Library = ReturnType<typeof localResourceLibrary>
interface Operation {
  owner: string
  localId: string
  revision: string
  purpose: SkillSelectionPurpose
  reviewed?: { key: string; digest: string }
  abort: AbortController
  timer: ReturnType<typeof setTimeout>
  picker: Picker
  view(selected: string[]): SkillFileView
}
const stale = () => new Error('文件选择已失效，请重新打开当前资源')
function checkPaths(paths: string[]) {
  if (!Array.isArray(paths) || paths.length > 640 || !paths.every(path => typeof path === 'string' && path.length)) throw new Error('无效的文件选择')
}
function checkFields(input: object, keys: string[]) {
  if (Object.keys(input).sort().join() !== keys.sort().join()) throw new Error('无效的文件选择请求')
}

export function skillFileOperations(dataDir: string, local: Library) {
  const pending = new Map<string, Operation>()
  const agentsRoot = userSharedAgentsRoot()
  const close = (id: string) => {
    const item = pending.get(id)
    if (!item) return
    pending.delete(id)
    clearTimeout(item.timer)
    item.abort.abort()
  }
  function current(owner: string, id: string) {
    const item = pending.get(id)
    if (!item || item.owner !== owner) throw stale()
    return item
  }
  async function open(owner: string, localId: string, revision: string, purpose: SkillSelectionPurpose): Promise<SkillFileView> {
    if (!owner || !localId || !revision || typeof localId !== 'string' || typeof revision !== 'string') throw stale()
    const inventory = await local.readInventory()
    const { resource, key } = resourceIdentity(inventory, localId)
    if (resource.revision !== revision || resource.payload.kind !== 'skill') throw stale()
    const abort = new AbortController()
    const expiresAt = Date.now() + 900_000
    const sourceCard = isSourceSkill(dataDir, resource)
    const directory = resource.payload.directory
    let input: SkillSourceInput
    let check
    let access: SkillSourceInput['assertAllowed']
    if (sourceCard) {
      const result = await reviewSkillSource(dataDir, agentsRoot, inventory.catalog, resource)
      if (result.state !== 'ready') throw new Error('原 Skill 目录已失效或改变，请先在来源卡重新指定目录')
      if (purpose.kind === 'publish' && result.review.changes.length) throw new Error('Skill 来源已变化，请先核对并更新来源卡再发布')
      check = result.check
      input = { ...result.source, signal: abort.signal, assertAllowed: location => access(location) }
    } else {
      const state = await inspectSkillContent(dataDir, resource, inventory.catalog.resources)
      if (!state?.canCopy) throw new Error(state?.problem ?? '无法核实受管 Skill 的归属')

      const expectedRealRoot = await storedSkillRoot(directory)
      const assertAllowed: SkillSourceInput['assertAllowed'] = async location => {
        if (location.links.length || !withinSkillDirectory(expectedRealRoot, location.realPath)) throw new Error('受管副本中不允许包含链接：' + location.path)
      }
      input = { entryRoot: directory, expectedRealRoot, managedName: resource.name, origin: { kind: 'local' }, signal: abort.signal, assertAllowed }
      check = await inspectSkillSource(input)
      if (purpose.kind === 'publish') {
        const primary = check.snapshot.entries.find(file => file.path === 'SKILL.md')
        const baseline = await readStoredSkillManifest(resource)
        if (primary?.kind !== 'file' || primary.sha256 !== baseline.files.find(file => file.path === 'SKILL.md')?.sha256) throw new Error('Skill 主文件已变化，请重新读取本地资源')
      }
    }
    const root = check.snapshot
    const assertCurrent = async () => {
      const latest = await local.readInventory()
      const actual = resourceIdentity(latest, localId)
      if (actual.resource.revision !== revision || actual.key !== key) throw stale()
      if (sourceCard) {
        const owners = await skillOwnership(dataDir, agentsRoot, latest.catalog)
        if (await owners.existing(root.entryRoot, root.realRoot) !== localId) throw stale()
        access = owners.readAccess()
      } else if (!sameSkillLocation(await storedSkillRoot(directory), root.realRoot)) throw stale()
    }
    const picker = await prepareSkillSelection(input, check, { purpose, expiresAt, assertCurrent })
    const { operationId } = picker
    if (pending.size >= 32) throw new Error('文件选择窗口过多，请先关闭其他窗口')
    const view = (selected: string[]) => ({ operationId, model: picker.model, selected: [...selected], entryRoot: root.entryRoot, realRoot: root.realRoot })
    const timer = setTimeout(() => close(operationId), Math.max(1, expiresAt - Date.now()))
    timer.unref()
    pending.set(operationId, { localId, revision, purpose, owner, picker, timer, abort, view })
    return view(picker.initial)
  }
  async function handle(owner: string, command: SkillFileCommand) {
    if (command.action === 'local.skill-files.open') {
      checkFields(command, ['action', 'localId', 'revision'])
      return open(owner, command.localId, command.revision, { kind: 'copy' })
    }
    if (command.action === 'local.skill-files.cancel' && !pending.has(command.operationId)) return null
    const item = current(owner, command.operationId)
    const fields = ['action', 'operationId']
    switch (command.action) {
      case 'local.skill-files.review':
        checkFields(command, [...fields, 'paths'])
        checkPaths(command.paths)
        item.reviewed = undefined
        return item.picker.review(command.paths)
      case 'local.skill-files.retry': {
        checkFields(command, [...fields, 'paths', 'path'])
        checkPaths(command.paths)
        item.reviewed = undefined
        const { selected, review } = await item.picker.retry(command.path, command.paths)
        return { view: item.view(selected), review }
      }
      case 'local.skill-files.preview':
        checkFields(command, [...fields, 'path', 'offset'])
        return item.picker.preview(command.path, command.offset)
      case 'local.skill-files.cancel':
        checkFields(command, fields)
        close(command.operationId)
        return null
      default: throw new Error('不支持的文件选择请求')
    }
  }
  async function capture(owner: string, localId: string, selected: SkillFileSelection, target?: string): Promise<ResourceFile[]> {
    if (!selected || typeof selected !== 'object') throw stale()
    checkFields(selected, ['operationId', 'paths', 'key', ...(selected.confirmCredentials === undefined ? [] : ['confirmCredentials'])])
    checkPaths(selected.paths)
    const item = current(owner, selected.operationId)
    if (item.localId !== localId || (target === undefined ? item.purpose.kind !== 'copy' :
      item.purpose.kind !== 'publish' || target !== item.purpose.target)) throw stale()
    if (selected.confirmCredentials !== undefined && (selected.confirmCredentials !== true || target !== undefined)) throw stale()
    const result = await item.picker.capture(selected.paths, selected.key, selected.confirmCredentials)
    if (current(owner, selected.operationId) !== item) throw stale()
    if (result.kind === 'publish') return result.files
    return result.files.map(({ path, bytes, sha256, executable }) => ({
      path, content: bytes.toString('base64'), sha256, ...(executable ? { executable } : {}),
    }))
  }
  async function copy(owner: string, localId: string, name: string, selection: SkillFileSelection, verify: () => Promise<void>) {
    const files = await capture(owner, localId, selection)
    const inventory = await local.readInventory()
    const item = current(owner, selection.operationId)
    if (resourceIdentity(inventory, localId).resource.revision !== item.revision) throw stale()
    const snapshot = await local.captureCopySnapshot(inventory, localId, name, { kind: 'selected', files })
    await verify()
    current(owner, selection.operationId)
    close(selection.operationId)
    return local.commitCapturedCopy(snapshot, undefined, inventory.catalog.revision)
  }
  function restrictTo(owner: string) {
    for (const [id, item] of pending) if (item.owner !== owner) close(id)
  }
  function publication(owner: string, selection: SkillFileSelection) {
    const item = current(owner, selection.operationId)
    if (item.purpose.kind !== 'publish') throw stale()
    return {
      previous: item.purpose.previous,
      reviewed(digest: string) {
        current(owner, selection.operationId)
        item.reviewed = { key: selection.key, digest }
      },
      requireReview(digest: string) {
        current(owner, selection.operationId)
        if (item.reviewed?.key !== selection.key || item.reviewed?.digest !== digest) throw new Error('发布内容已变化，请重新核对本次文件选择')
      },
    }
  }
  return { handle, open, copy, capture, close, restrictTo, publication }
}
