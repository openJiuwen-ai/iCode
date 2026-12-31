// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedWorkflowAuthoringBasis, fields, identifier, object, type WorkflowAuthoringBasis, type WorkflowDraft } from '../../contracts/authoring.js'
import { ConfigurationSessions, type ConfigurationSessionDefinition } from '@icode-teams/internal-collab-ui/configuration-session'
import { checkBusinessInvocationAuthority, type ConfigurationInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { validatePinnedSource, validateSource } from '../shared/validate.js'
import { canonical, sha256 } from '../shared/source.js'
import { checkedConfigurationBrowse, collaborationCommands } from './cli.js'
import { authoringSourceRules } from './authoring.js'
import { builtinTemplateDisplayTitle } from './template-names.js'

function fail(message: string, status = 400): never { throw Object.assign(new Error(message), { status }) }
export function workflowConfigurationAssistant(config: ClientPluginConfig) {
  const service = async (input: unknown, call: CallClientPlugin, cachedIdentity?: unknown) => {
    const expectedIdentity = cachedIdentity ?? await call('account-access', { action: 'request-identity' })
    return call('account-access', { action: 'invoke-bound', componentId: 'collaboration-workflow-server', expectedIdentity, input })
  }
  const authorize = async (target: Readonly<Record<string, unknown>>, call: CallClientPlugin, initial?: unknown, original?: ConfigurationSessionDefinition): Promise<ConfigurationSessionDefinition> => {
    const shared = target.scene === 'shared-template'
    fields(target as Record<string, unknown>, ['scene', 'templateId', ...(shared ? [] : ['projectId', 'teamId'])])
    if (!shared && target.scene !== 'project-template') fail('Invalid workflow configuration scene')
    identifier(target.templateId)
    const expectedIdentity = await call('account-access', { action: 'request-identity' })
    let canModify: boolean, revision: number
    if (shared) {
      const access = object(await service({ action: 'shared.template.authoring-access', scope: {}, templateId: target.templateId }, call, expectedIdentity))
      if (access.contractVersion !== 1 || access.templateId !== target.templateId || !Number.isSafeInteger(access.revision) || access.revision < 0 || typeof access.canModify !== 'boolean') fail('Invalid shared definition authorization')
      canModify = access.canModify; revision = access.revision
    } else {
      identifier(target.projectId); identifier(target.teamId)
      const access = object(await service({ action: 'template.authoring-access', projectId: target.projectId, teamId: target.teamId, templateId: target.templateId }, call, expectedIdentity))
      if (access.contractVersion !== 1 || access.templateId !== target.templateId || !Number.isSafeInteger(access.revision) || access.revision < 0 || typeof access.canModify !== 'boolean') fail('Invalid project definition authorization')
      canModify = access.canModify; revision = access.revision
    }
    const supplied = initial === undefined ? original?.basis : object(initial).basis
    let basis: WorkflowAuthoringBasis | undefined
    if (supplied !== undefined) {
      const raw = { ...object(supplied) }; if (shared) { if (raw.kind !== 'shared') fail('Shared configuration requires a shared definition basis'); delete raw.kind }
      basis = checkedWorkflowAuthoringBasis(raw)
      if (initial !== undefined || !original) {
        const validation = validatePinnedSource(basis.source, basis.manifest)
        if (!validation.valid || validation.manifest.id !== target.templateId) fail('The fixed definition is invalid', 422)
      }
      if (!canModify && !original?.canModify && !basis.template) fail('Read-only discussion requires a fixed published basis', 422)
      if (basis.template) {
        if (basis.template.id !== target.templateId) fail('The original published template basis changed', 409)
        if (initial !== undefined || !original) {
          const fixed = object(await service(shared ? { action: 'shared.template.read', scope: {}, template: { id: basis.template.id, version: basis.template.version } } : { action: 'template.read', teamId: target.teamId, projectId: target.projectId, template: { id: basis.template.id, version: basis.template.version } }, call, expectedIdentity))
          const published = fixed
          if (published.template?.id !== basis.template.id || published.template?.version !== basis.template.version || published.manifest?.source?.sha256 !== basis.template.sourceSha256 || published.manifest?.manifestSha256 !== basis.template.manifestSha256) fail('The original published template basis changed', 409)
          if (!canModify && !original?.canModify && (published.source !== basis.source || published.manifest.manifestSha256 !== basis.manifest.manifestSha256)) fail('Read-only discussion requires the exact published definition', 409)
        }
      } else if (revision > 0 && initial !== undefined) fail('An existing definition requires its fixed published basis', 409)
      if (initial !== undefined && canModify && revision !== basis.expectedRevision) fail('The template series changed before configuration preparation', 409)
      canModify = canModify && revision === basis.expectedRevision
    }
    if (initial !== undefined && !basis) fail('Configuration preparation requires the captured original source')
    const read = shared ? 'shared-authoring-read' : 'authoring-read', save = shared ? 'shared-draft-save' : 'draft-save'
    const browsing = ['shared-templates', 'shared-template-read', ...(!shared ? ['templates', 'template-read', 'standard-read', 'operation', 'trial-snapshot-read', 'proposal-list', 'proposal-read'] : ['trial-snapshot-read'])]
    const writableCommands = [...(canModify ? [save] : []), 'shared-template-publish', 'trial-snapshot-create', ...(!shared ? ['proposal-submit'] : []), 'edit']
    const argv = (id: string) => ['business', ...collaborationCommands.find(command => command.id === id)!.definition.path]
    const operations = { list: { argv: [...argv('shared-templates'), '--limit', '20', '--versions', 'current', '--json'] }, detail: { argv: [...argv('shared-template-read'), '--summary', '--json'], requiredOptions: ['template', 'version'] }, edit: { argv: [...argv(read), '--json'] }, ...(!shared ? { projectList: { argv: [...argv('templates'), '--limit', '20', '--versions', 'current', '--json'] }, projectDetail: { argv: [...argv('template-read'), '--summary', '--json'], requiredOptions: ['template', 'version'] } } : {}) }
    const teamBound = new Set(['templates', 'template-read', 'standard-read', 'operation', 'trial-snapshot-create', 'trial-snapshot-read', 'proposal-submit', 'proposal-list', 'proposal-read'])
    const projectBound = new Set(['templates', 'template-read', 'trial-snapshot-create', 'trial-snapshot-read', 'proposal-submit', 'proposal-list', 'proposal-read'])
    return { ...(basis ? { preparationPresentation: { kind: 'workflow-overview-v1' as const, materialId: 'workflow-overview' as const, readOnly: !canModify } } : {}), title: builtinTemplateDisplayTitle(String(target.templateId), basis?.manifest.title ?? '任务模板'), context: { target, operations, read: { componentId: 'collaboration-workflow', commandId: read, values: {} } }, summary: `本次聚焦当前${shared ? '共享' : '项目'}任务模板。可使用完整业务 CLI 读取模板详情，并按用户要求直接新建、修改、发布或删除项目模板（实际写操作由服务端按项目业务 Owner / 团队 Owner 角色权限校验）。`, canView: true, canLaunch: true, canModify, requiresBasis: true, ...(supplied !== undefined ? { basis: object(supplied) } : {}), capability: { contractVersion: 1, capability: `collaboration-workflow.${shared ? 'shared' : 'project'}-authoring`, guidance: { skill: 'teams-configuration', topics: ['workflow-authoring'] }, commands: [read, ...browsing, ...writableCommands, 'validate', 'layout'].map(commandId => ({ componentId: 'collaboration-workflow', commandId, bindInvocation: true, ...(!shared && teamBound.has(commandId) ? { fixedValues: { team: String(target.teamId), ...(projectBound.has(commandId) ? { project: String(target.projectId) } : {}) } } : {}) })) } }
  }
  const sessions = new ConfigurationSessions('collaboration-workflow', config, authorize, collaborationCommands, definition => {
    const basis = definition.basis as unknown as WorkflowAuthoringBasis
    const validation = validatePinnedSource(basis.source, basis.manifest)
    if (!validation.valid) fail('The fixed workflow overview source is invalid', 422)
    const manifest = validation.manifest
    return { kind: 'workflow-overview-v1', readOnly: !definition.canModify,
      basis: { kind: 'captured-basis', templateId: manifest.id, sourceSha256: manifest.source.sha256, manifestSha256: manifest.manifestSha256, expectedRevision: basis.expectedRevision, ...(basis.template ? { templateVersion: basis.template.version } : {}) },
      title: builtinTemplateDisplayTitle(manifest.id, manifest.title), nodes: manifest.nodes.map(node => ({ id: node.id, title: node.title, join: node.join })), edges: manifest.edges }
  })
  const basisOf = (saved: { definition: ConfigurationSessionDefinition }) => {
    const basis = saved.definition.basis
    if (!basis) fail('The configuration request has no captured source', 409)
    return basis as unknown as WorkflowAuthoringBasis
  }
  return { sessions,
    async draft(target: Record<string, unknown>, requestId: string, call: CallClientPlugin) {
      const saved = await sessions.inspect(target, requestId, call)
      return { contractVersion: 1, requestId, basis: basisOf(saved), draft: saved.data?.draft ?? null, canApply: saved.definition.canModify && saved.currentDefinition.canModify }
    },
    async execute(commandId: string, input: Record<string, unknown>, invocation: ConfigurationInvocationContext, call: CallClientPlugin) {
      const permission = await sessions.permission(invocation, call), saved = permission.original, shared = saved.target.scene === 'shared-template'
      const read = shared ? 'shared-authoring-read' : 'authoring-read', save = shared ? 'shared-draft-save' : 'draft-save', requestId = invocation.locator.requestId
      if (input.requestId !== undefined && input.requestId !== requestId) fail('Draft request differs from the original native configuration', 403)
      const browsing = checkedConfigurationBrowse(commandId, input)
      if (browsing) {
        if (commandId.startsWith('shared-')) {
          if (Object.keys(object(input.scope)).length) fail('Shared configuration browsing cannot borrow another scope', 403)
        } else {
          if (shared || input.projectId !== saved.target.projectId || input.teamId !== saved.target.teamId) fail('Template query differs from the original project', 403)
        }
        const expectedIdentity = checkBusinessInvocationAuthority(invocation, await call('account-access', { action: 'request-identity' }))
        const result = await call('account-access', { action: 'invoke-bound', componentId: 'collaboration-workflow-server', expectedIdentity, input })
        checkBusinessInvocationAuthority(invocation, await call('account-access', { action: 'request-identity' }))
        return result
      }
      if (['shared-template-publish', 'trial-snapshot-create', 'trial-snapshot-read', 'proposal-submit', 'proposal-list', 'proposal-read', 'standard-read', 'operation'].includes(commandId)) {
        if (commandId === 'shared-template-publish') {
          if (Object.keys(object(input.scope)).length) fail('Shared template publication cannot borrow another scope', 403)
        } else if (!shared) {
          if (input.teamId !== saved.target.teamId) fail('Workflow operation differs from the original team', 403)
          if (input.projectId !== undefined && input.projectId !== saved.target.projectId) fail('Workflow operation differs from the original project', 403)
        }
        const expectedIdentity = checkBusinessInvocationAuthority(invocation, await call('account-access', { action: 'request-identity' }))
        const result = await call('account-access', { action: 'invoke-bound', componentId: 'collaboration-workflow-server', expectedIdentity, input })
        checkBusinessInvocationAuthority(invocation, await call('account-access', { action: 'request-identity' }))
        return result
      }
      if (input.projectId !== undefined || input.teamId !== undefined) fail('Local configuration cannot borrow a project execution environment', 403)
      if (commandId === read) {
        const basis = basisOf(saved), draft = saved.data?.draft as WorkflowDraft | undefined, sourceFile = `.teams/collaboration/${basis.manifest.id}.ts`
        const path = (id: string) => ['business', ...collaborationCommands.find(command => command.id === id)!.definition.path]
        return { authoring: { contractVersion: 1, requestId, basis, draft: draft ?? null, readonly: !saved.definition.canModify || !saved.currentDefinition.canModify }, ...(saved.definition.canModify && saved.currentDefinition.canModify ? { editing: { sourceFile, sourceRules: authoringSourceRules, draftRevision: draft?.revision ?? 0, validate: { argv: [...path('validate'), '--source-file', sourceFile, '--receipt', '--json'] }, save: { argv: [...path(save), '--source-file', sourceFile, '--expected-revision', String(draft?.revision ?? 0), '--receipt', '--json'], requiredOptions: ['operation-id'] } } } : {}) }
      }
      if (commandId !== save) fail('Unsupported template configuration command')
      identifier(input.operationId)
      if (!Number.isSafeInteger(input.expectedDraftRevision) || Number(input.expectedDraftRevision) < 0 || typeof input.source !== 'string') fail('Invalid draft revision or source')
      const validation = validateSource(input.source, input.manifest as WorkflowDraft['manifest'])
      if (!validation.valid || validation.manifest.id !== saved.target.templateId) fail('Draft must retain its original template identity and valid source', 422)
      const digest = sha256(canonical(input))
      return sessions.transact(invocation, call, async (data, original) => {
        const operations = object(data.operations ?? {}), prior = operations[String(input.operationId)]
        if (prior) { if (prior.digest !== digest) fail('Operation ID already pins another draft', 409); return { data, result: { contractVersion: 1, requestId, draft: prior.draft, replayed: true } } }
        if (Object.keys(operations).length >= 128) fail('Draft operation history requires explicit maintenance', 413)
        const draft = data.draft as WorkflowDraft | undefined
        if ((draft?.revision ?? 0) !== input.expectedDraftRevision) fail('Draft revision changed; reread the original request', 409)
        if (basisOf(original).manifest.id !== validation.manifest.id) fail('Original definition identity changed', 409)
        const next: WorkflowDraft = { revision: Number(input.expectedDraftRevision) + 1, source: input.source as string, manifest: validation.manifest, operationId: String(input.operationId), savedAt: new Date().toISOString() }
        return { data: { ...data, draft: next, operations: { ...operations, [String(input.operationId)]: { digest, draft: next } } }, result: { contractVersion: 1, requestId, draft: next, replayed: false } }
      })
    },
  }
}
