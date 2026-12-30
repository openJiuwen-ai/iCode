// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { configurationWrite } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { randomUUID } from 'node:crypto'
import { link, open, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, relative, isAbsolute } from 'node:path'
import { isChrysProfileId, type ChrysConfigurationIssue, type ChrysConfigurationDocument, type ChrysResource } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { maskModel, modelDefaults, parseModel, patchModel, restoreModelSecrets, validateModel } from '@icode-teams/internal-agent-domain/chrys-model'
import { checkedDirectory, revision } from './files.js'
import { availableConfigurationParser, nativeProfileFiles, type NativeConfigurationParser } from './native-parser.js'
import { readBoundedBytes } from '@icode-teams/plugin-sdk/node/configuration-files'
import { verifyCommittedDocument } from './commit.js'

export interface NativeModel { path: string; content: string; profile: Record<string, unknown>; effective?: Record<string, unknown>; selectable?: boolean; nameFold?: string; readOnly?: boolean; unsupported?: boolean; byteRevision?: string }
export type NativeModelInventory = NativeModel[] & { issues: ChrysConfigurationIssue[] }
export async function availableNativeModels(root: string, parser?: NativeConfigurationParser, signal?: AbortSignal) {
  let unavailable = false
  const rows = await nativeModels(root, parser && availableConfigurationParser(parser, () => { unavailable = true }), true, signal)
  if (unavailable) rows.issues.push({ kind: 'model', path: join(root, 'models'), code: 'parser-unavailable', message: '原生解析暂不可用，已使用 Teams 读取模型配置。' })
  return rows
}
function editableYaml(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
  if (!value || typeof value !== 'object' || seen.has(value) || seen.size > 10000) return false
  if (value instanceof Date) return Number.isFinite(value.getTime())
  seen.add(value)
  return Object.values(value).every(item => editableYaml(item, seen))
}
export async function nativeModels(root: string, parser?: NativeConfigurationParser, partial = false, signal?: AbortSignal): Promise<NativeModelInventory> {
  signal?.throwIfAborted()
  const directory = join(root, 'models')
  const result = Object.assign([] as NativeModel[], { issues: [] as ChrysConfigurationIssue[] })
  if (!await checkedDirectory(directory)) return result
  const names = await readdir(directory)
  if (names.length > 500) throw new Error('Model directory exceeds supported size')
  const files = nativeProfileFiles(names)
  const sources: Array<{ path: string; content: string; bytes: string }> = []
  for (const name of files) {
    signal?.throwIfAborted()
    const path = join(directory, name)
    try {
      const bytes = await readBoundedBytes(path)
      if (bytes === undefined) throw new Error('Source disappeared')
      const content = parser ? '' : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      sources.push({ path, content, bytes: bytes.toString('base64') })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      result.issues.push({ kind: 'model', path, code: 'read', message: `${name}：文件读取失败${code ? `（${code}）` : '或文件不安全、超过大小限制'}` })
    }
  }
  const parsed = parser ? await parser.parse(sources.map(source => ({ ...source, kind: 'model' as const })), signal) : undefined
  const byId = new Map<string, NativeModel>()
  for (let i = 0; i < sources.length; i++) {
    signal?.throwIfAborted()
    const { path, bytes } = sources[i], name = basename(path), native = parsed?.[i]
    let content = native?.content ?? sources[i].content
    if (bytes !== undefined && Buffer.from(bytes, 'base64').toString('utf8').replace(/^\uFEFF/, '') === content.replace(/^\uFEFF/, '')) content = Buffer.from(bytes, 'base64').toString('utf8')
    try {
      const current = (await readBoundedBytes(path))?.toString('base64')
      if (current !== bytes) throw new Error('Source changed')
    } catch { result.issues.push({ kind: 'model', path, code: 'read', message: `${name}：文件在读取期间发生变化，请重新读取` }); continue }
    let profile: Record<string, unknown>, unreadableRepresentation = false
    try {
      if (native && !native.value) {
        result.issues.push({ kind: 'model', path, code: native.unsupported ? 'unsupported' : 'invalid', field: native.field, message: `${name}：${native.unsupported ? '部分扩展数据保留原文，未转换为表单字段' : `${native.field ?? 'YAML'} 无效${native.location ? `（${native.location}）` : ''}`}` })
        if (!native.identity) continue
        try { profile = parseModel(content) } catch { profile = native.identity; unreadableRepresentation = true }
      } else {
        profile = native?.value ?? parseModel(content)
      }
    } catch { result.issues.push({ kind: 'model', path, code: 'invalid', field: 'YAML', message: `${name}：模型配置格式无效` }); continue }
    const id = Object.hasOwn(profile, 'id') ? profile.id : name.replace(/\.[^.]+$/, '')
    const field = !isChrysProfileId(id) ? 'id' : typeof profile.name !== 'string' || !profile.name.trim() ? 'name' : undefined
    if (field) { result.issues.push({ kind: 'model', path, code: 'invalid', field, message: `模型配置 ${name} 的 ${field} 必须是非空字符串` }); continue }
    const nonUtf8 = bytes !== undefined && Buffer.from(bytes, 'base64').toString('utf8').replace(/^\uFEFF/, '') !== content.replace(/^\uFEFF/, '')
    const unsupported = unreadableRepresentation || native?.unsupported && !editableYaml(profile)
    const row: NativeModel = { path, content, profile: { ...profile, id }, effective: native?.effective, selectable: native?.selectable, nameFold: native?.nameFold, readOnly: nonUtf8 || unsupported, unsupported, byteRevision: nonUtf8 && bytes ? revision(bytes) : undefined }
    if (nonUtf8) result.issues.push({ kind: 'model', path, code: 'unsupported', field: 'encoding', message: `${name}：原生编码只读，修改请使用 iCode；Teams 不转换文件编码` })
    const previous = byId.get(id as string)
    if (previous) {
      row.readOnly = true
      result.issues.push({ kind: 'model', path, code: 'conflict', field: 'id', message: `${basename(previous.path)}、${name}：重复模型 id；当前生效来源为 ${name}，解决冲突后可编辑` })
    }
    byId.set(id as string, row)
  }
  result.push(...byId.values())
  if (!partial && result.issues.length) throw new Error(result.issues.map(issue => issue.message).join('；'))
  return result
}
export async function readNativeModel(root: string, resource: ChrysResource, inventory?: Awaited<ReturnType<typeof nativeModels>>): Promise<ChrysConfigurationDocument> {
  const item = (inventory ?? await nativeModels(root)).find(row => row.profile.id === resource.key)
  if (!item) throw new Error('Model source is unavailable; inspect the original configuration')
  if (item.unsupported) {
    const fields = Object.fromEntries(['id', 'name', ...Object.keys(modelDefaults)].filter(key => {
      const value = item.profile[key]
      return value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isSafeInteger(value)
    }).map(key => [key, item.profile[key]]))
    const message = '此模型含 Teams 无法无损表示的数据，当前显示可读取字段；原文件保留，请在 iCode 中修改。'
    return { resource, content: JSON.stringify(maskModel(fields), null, 2), path: item.path, revision: modelRevision(item), format: 'json', source: 'native-file', readOnly: true, issues: [{ kind: 'model', path: item.path, code: 'unsupported', message }] }
  }
  const masked = maskModel(item.profile)
  let content = item.content
  for (const [field, value] of Object.entries(masked)) if (JSON.stringify(item.profile[field]) !== JSON.stringify(value)) content = patchModel(content, field, value)
  return { resource: { ...resource, name: item.profile.name as string }, content, path: item.path, revision: modelRevision(item), format: content.trimStart().startsWith('{') ? 'json' : 'yaml', source: 'native-file', readOnly: item.readOnly, ...(item.effective ? { model: { effective: maskModel(item.effective), selectable: item.selectable === true } } : {}) }
}
const modelRevision = (item: NativeModel) => revision(JSON.stringify([item.path, item.content, ...(item.byteRevision ? [item.byteRevision] : [])]))
export async function saveNativeModel(root: string, resource: ChrysResource, draft: string, expected: string | null, parser?: NativeConfigurationParser, signal?: AbortSignal) {
  return configurationWrite(async committing => {
    signal?.throwIfAborted()
    const inventory = await nativeModels(root, parser, true, signal), previous = inventory.find(row => row.profile.id === resource.key)
    if (previous?.readOnly) throw new Error('模型来源冲突或原生格式只读，请先在 iCode 中处理')
    const currentRevision = previous ? modelRevision(previous) : null
    if (expected !== currentRevision) throw new Error('Model file changed; read it again before saving. Your draft has been retained')
    const parsed = parseModel(draft)
    if ((Object.hasOwn(parsed, 'id') ? parsed.id : resource.key) !== resource.key) throw new Error('Model identity cannot change; use copy to create a new profile')
    const profile = restoreModelSecrets({ ...parsed, id: resource.key }, previous?.profile)
    for (const [field, value] of Object.entries(profile)) if (!['id', 'name', ...Object.keys(modelDefaults)].includes(field)
      && JSON.stringify(previous?.profile[field]) !== JSON.stringify(value)) throw new Error('当前适配器不识别此扩展字段；仅保留已有内容，新增或修改需扩展适配器')
    const validation = parser ? (await parser.parse([{ path: previous?.path ?? join(root, 'models', 'new.yaml'), content: JSON.stringify(profile), kind: 'model' }], signal))[0] : undefined
    if (validation && !validation.value) throw new Error(`模型配置 ${validation.field ?? 'YAML'} 无效；草稿已保留`)
    if (validation?.nameFold !== undefined && inventory.some(row => row.profile.id !== resource.key && row.nameFold === validation.nameFold)) throw new Error('名称与已有模型重复')
    validateModel(validation?.effective ?? profile, inventory.map(row => ({ key: row.profile.id as string, name: row.profile.name as string })))
    let content = draft
    for (const [field, value] of Object.entries(profile)) if (JSON.stringify(parsed[field]) !== JSON.stringify(value)) content = patchModel(content, field, value)
    if (Buffer.byteLength(content) > 256 * 1024) throw new Error('Model source exceeds supported size')
    await checkedDirectory(join(root, 'models'), true)
    if (!previous && (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(resource.key) || resource.key.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(resource.key))) throw new Error('新建模型的文件名不安全，请使用自动生成的标识')
    const path = previous?.path ?? join(root, 'models', `${resource.key}.yaml`), child = relative(join(root, 'models'), path)
    if (isAbsolute(child) || child.startsWith('..') || dirname(child) !== '.') throw new Error('模型文件写入超出配置目录')
    const staged = join(dirname(path), `.teams-${randomUUID()}.tmp`)
    const document = await readNativeModel(root, resource, Object.assign([{ path, content, profile, effective: validation?.effective, selectable: validation?.selectable }], { issues: [] }))
    try {
      const file = await open(staged, 'wx', 0o600)
      try { await file.writeFile(content); await file.sync() } finally { await file.close() }
      const checked = (await nativeModels(root, parser, true, signal)).find(row => row.profile.id === resource.key)
      if (checked?.readOnly) throw new Error('模型来源在保存前出现冲突，草稿已保留')
      if ((checked ? modelRevision(checked) : null) !== expected) throw new Error('Model source changed while preparing write; draft retained')
      signal?.throwIfAborted()
      committing()
    if (expected === null) await link(staged, path)
      else await rename(staged, path)
      return await verifyCommittedDocument(document, path, content)
    } finally { await rm(staged, { force: true }) }
  })
}

export async function deleteNativeModel(root: string, resource: ChrysResource, expected: string, parser?: NativeConfigurationParser, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const inventory = await nativeModels(root, parser, true, signal), selected = inventory.find(row => row.profile.id === resource.key)
  if (selected?.readOnly) throw new Error('所选模型来源存在冲突，无法安全移除')
  if (!selected || modelRevision(selected) !== expected) throw new Error('Model source changed; refresh before removing it')
  if (inventory.length <= 1) throw new Error('至少保留一份模型配置，请先添加另一份配置')
  signal?.throwIfAborted()
  await rm(selected.path)
  return { removed: true as const }
}
