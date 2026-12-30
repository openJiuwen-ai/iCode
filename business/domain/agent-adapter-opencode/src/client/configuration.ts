// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseTree, findNodeAtLocation, parse as jsonc, modify, applyEdits, type ParseError } from 'jsonc-parser'
import { isPlainObject as object, parseAgentFile } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import type { AgentFileDocument, AgentFileRole } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import type { Source, AgentFilesRuntime } from '@icode-teams/plugin-sdk/node/configuration-files'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedOpenCodeVersion } from '../shared/verified-version.js'
import { openCodeFileDialect, openCodeVersionDialect } from './configuration-contract.js'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const key = (path: string, scope: string) => hash(JSON.stringify([path, scope])).slice(0, 32)
function roles(data: Record<string, unknown>, files: string[], builtin = false): AgentFileRole[] {
  return Object.entries(data).filter(([, value]) => object(value)).map(([name, value]) => ({ key: name, name, description: typeof (value as Record<string, unknown>).description === 'string' ? (value as Record<string, unknown>).description as string : '', mode: typeof (value as Record<string, unknown>).mode === 'string' ? (value as Record<string, unknown>).mode as string : 'all', builtin, files: [...files] }))
}
export async function openCodeSources(runtime: AgentFilesRuntime): Promise<{ sources: Source[]; roles: AgentFileRole[]; settings?: string; diagnostics?: string[] }> {
  const result: Source[] = [], entries: AgentFileRole[] = []
  const diagnostics: string[] = []
  let unreadableConfig = false
  const readOnly = isVerifiedOpenCodeVersion(runtime.version) ? {} : { readOnly: true as const, readOnlyReason: unverifiedVersionReadOnlyReason }
  const make = (path: string, full: string | undefined, content: string, format: AgentFileDocument['format'], scope: AgentFileDocument['scope'], dialect: AgentFileDocument['dialect'], merge: Source['merge'], label: string): Source => ({ document: { key: key(path, `${scope}:${label}`), path, label, content, format, scope, dialect, revision: hash(JSON.stringify([path, full ?? null])), ...readOnly }, full, merge })
  if (runtime.target.tool !== 'opencode') throw new Error('OpenCode adapter does not own this target')
  if (!await checkedDirectory(runtime.root)) throw new Error('OpenCode user configuration directory is unavailable')
  for (const filename of ['opencode.json', 'opencode.jsonc']) {
    const path = join(runtime.root, filename)
    try {
    const full = await readBoundedFile(path)
    if (full === undefined) continue
    const errors: ParseError[] = [], data = jsonc(full, errors, { allowTrailingComma: true })
    if (errors.length || !object(data)) throw new Error('OpenCode configuration JSONC is malformed')
    const dialect = openCodeFileDialect(runtime.version, data)
    for (const property of dialect === 'opencode-v1' ? ['mode', 'agent'] : ['agents']) {
    const node = findNodeAtLocation(parseTree(full, [], { allowTrailingComma: true })!, [property])
    if (node && node.type !== 'object') throw new Error('OpenCode Agent definitions must be an object')
    const content = node ? full.slice(node.offset, node.offset + node.length) : '{}'
    const source = make(path, full, content, 'jsonc', 'roles', dialect, draft => {
      parseAgentFile(draft, 'jsonc')
      if (node) return full.slice(0, node.offset) + draft + full.slice(node.offset + node.length)
      return applyEdits(full, modify(full, [property], parseAgentFile(draft, 'jsonc'), { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
    }, `${filename} · ${property} 原生段`)
    result.push(source)
    if (property === 'mode') source.document.forcedMode = 'primary'
    entries.push(...roles(object(data[property]) ? data[property] : {}, [source.document.key]).map(role => property === 'mode' ? { ...role, mode: 'primary' } : role))
    }
    } catch { unreadableConfig=true; diagnostics.push(`${path}：Agent 配置未能读取或解析`) }
  }
  if (!result.length&&!unreadableConfig) {
    const path = join(runtime.root, 'opencode.jsonc')
    const dialect=openCodeVersionDialect(runtime.version)??'opencode-v2',property=dialect==='opencode-v1'?'agent':'agents'
    const source = make(path, undefined, '{}', 'jsonc', 'roles', dialect, draft => `{\n  "${property}": ${draft}\n}\n`, `opencode.jsonc · ${property} 原生段`); source.document.newFile = true; result.push(source)
  }
  const scan = async (directory: string, prefix: string, primary: boolean) => {
    if (!await checkedDirectory(directory)) return
    const files = await readdir(directory, { withFileTypes: true })
    if (files.length > 500 || result.length > 500) throw new Error('OpenCode Agent inventory exceeds the supported size')
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, file.name), name = prefix + file.name
      try {
      if (file.isSymbolicLink()) throw new Error('Linked Agent sources require explicit source resolution')
      if (file.isDirectory()) { if (!primary) await scan(path, name + '/', primary); continue }
      if (!file.isFile() || !file.name.endsWith('.md')) continue
      const full = await readBoundedFile(path)
      if (full === undefined) throw new Error('OpenCode role changed while reading')
      const data = parseAgentFile(full, 'markdown'), roleName = name.slice(0, -3)
      const dialect = openCodeFileDialect(runtime.version, data, true)
      const source = make(path, full, full, 'markdown', 'role', dialect, draft => draft, '角色 MD + YAML 文件头')
      source.document.role = roleName; if (primary) source.document.forcedMode = 'primary'; result.push(source)
      entries.push(...roles({ [roleName]: data }, [source.document.key]).map(role => primary ? { ...role, mode: 'primary' } : role))
      } catch { diagnostics.push(`${path}：Agent 来源未能读取或解析`) }
    }
  }
  for (const directory of ['agent', 'agents', 'mode', 'modes']) {
    try { await scan(join(runtime.root, directory), '', directory === 'mode' || directory === 'modes') }
    catch { diagnostics.push(`${join(runtime.root,directory)}：Agent 目录未能读取`) }
  }
  const merged = new Map<string, AgentFileRole>()
  for (const role of entries) { const previous = merged.get(role.key); merged.set(role.key, { ...role, files: [...new Set([...(previous?.files ?? []), ...role.files])] }) }
  for (const native of runtime.nativeRoles ?? []) {
    const name = native.id as string, existing = merged.get(name)
    const builtin = ['build', 'plan', 'general', 'explore', 'compaction', 'summary', 'title'].includes(name)
    if (existing) { merged.set(name, { ...existing, name: typeof native.name === 'string' ? native.name : existing.name, description: typeof native.description === 'string' ? native.description : existing.description, mode: native.mode as string, hidden: native.hidden === true, builtin, source: builtin ? 'user-override' : 'file' }); continue }
    const dialect=openCodeVersionDialect(runtime.version)??'opencode-v2'
    const label = '原生运行时定义（只读；请求头遮蔽）', path = `${dialect==='opencode-v1'?'opencode agent list':'opencode debug agents'} · 用户配置目录`
    const snapshot = structuredClone(native)
    if (object(snapshot.request) && object(snapshot.request.headers)) snapshot.request.headers = Object.fromEntries(Object.keys(snapshot.request.headers).map(header => [header, '***']))
    const content = JSON.stringify(snapshot, null, 2), source = make(path, content, content, 'jsonc', 'role', dialect, () => { throw new Error('Native runtime definitions are read-only; edit a user Agent source to override') }, label + ' · ' + name)
    source.document.role = name; source.document.readOnly = true; source.document.sourceScope=builtin?'builtin':'user'; source.document.source='runtime'; result.push(source)
    merged.set(name, { key: name, name: typeof native.name === 'string' ? native.name : name, description: typeof native.description === 'string' ? native.description : '', mode: native.mode as string, builtin, source: 'runtime', hidden: native.hidden === true, files: [source.document.key] })
  }
  return { sources: result, roles: [...merged.values()], diagnostics, settings: result.find(source => source.document.scope === 'roles')?.document.key }
}
