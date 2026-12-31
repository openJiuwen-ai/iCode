// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { open, rename, rm, mkdir, link } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { configurationWrite } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { assertNativeFileSize, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import type { AgentFileCommand, AgentFileDocument, AgentFileInventory, AgentFileRole, AgentFileTarget } from './agent-file-contract.js'
import { validateAgentFile } from './agent-file-parse.js'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export interface Source { document: AgentFileDocument; full: string | undefined; merge(content: string): string }
export interface AgentFilesRuntime { target: AgentFileTarget; version: string; root: string; nativeRoles?: Array<Record<string, unknown>>; nativeAgentLayers?: Array<{ root: string; scope: 'user' | 'project'; enabled?: boolean; disabledReason?: string }> }
export type SourceResolver = (runtime: AgentFilesRuntime) => Promise<{ sources: Source[]; roles: AgentFileRole[]; declarations?: AgentFileRole[]; settings?: string; diagnostics?: string[] }>
export async function agentFiles(command: AgentFileCommand, runtime: AgentFilesRuntime, sources: SourceResolver, validateSaved?: (source: Source, content: string, runtime: AgentFilesRuntime) => Promise<void>, validateDraft = validateAgentFile) {
  const perform = async (committing: () => void) => {
    const state = await sources(runtime)
    if (command.action === 'agent.files.list') return { inventory: { target: runtime.target, root: runtime.root, version: runtime.version, roles: state.roles, ...(state.declarations?.length ? { declarations: state.declarations } : {}), readAt: new Date().toISOString(), sources: state.sources.map(({ document: { key, path, sourceScope, source, readOnly, readOnlyReason, activation, activationReason, scope, label, role } }) => ({ key, path, sourceScope, source, readOnly, readOnlyReason, activation, activationReason, scope, label, role })), ...(state.settings ? { settings: state.settings } : {}), ...(state.diagnostics?.length ? { diagnostics: state.diagnostics } : {}) } satisfies AgentFileInventory }
    const source = state.sources.find(row => row.document.key === command.key)
    if (!source) throw new Error('Native Agent source is no longer in this installation inventory')
    if (command.action === 'agent.files.read') return { document: { ...source.document, ...(state.diagnostics?.length ? { diagnostics: state.diagnostics } : {}), configurationContext: { tool: runtime.target.tool, instance: 'id' in runtime.target ? runtime.target.id : runtime.target.tool, configRoot: runtime.root, version: runtime.version, scope: 'user' as const } } }
    if (source.document.readOnly) throw new Error('Native runtime Agent definitions are read-only; edit a user Agent source to override')
    validateDraft(source.document, command.content)
    if (source.document.revision !== command.expectedRevision) throw new Error('Native file changed; current draft retained. Reload the source before saving')
    const content = source.merge(command.content)
    assertNativeFileSize(content)
    if (validateSaved) await validateSaved(source, content, runtime)
    const staged = join(dirname(source.document.path), `.teams-${randomUUID()}.tmp`)
    await mkdir(dirname(staged), { recursive: true, mode: 0o700 })
    try {
      const file = await open(staged, 'wx', 0o600)
      try { await file.writeFile(content); await file.sync() } finally { await file.close() }
      const latest = await readBoundedFile(source.document.path)
      if (hash(JSON.stringify([source.document.path, latest ?? null])) !== command.expectedRevision) throw new Error('Native file changed while preparing save; draft retained')
      committing()
      if (source.full === undefined) await link(staged, source.document.path)
      else await rename(staged, source.document.path)
      const updated = (await sources(runtime)).sources.find(row => row.document.key === command.key)
      if (!updated || await readBoundedFile(source.document.path) !== content) throw new Error('Native save could not be verified; inspect the original source')
      return { document: { ...updated.document, configurationContext: { tool: runtime.target.tool, instance: 'id' in runtime.target ? runtime.target.id : runtime.target.tool, configRoot: runtime.root, version: runtime.version, scope: 'user' as const } }, saved: true }
    } finally { await rm(staged, { force: true }) }
  }
  return command.action === 'agent.files.save' ? configurationWrite(perform) : perform(() => {})
}
