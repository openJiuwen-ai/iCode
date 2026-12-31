// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Collapse, Empty, Input, Modal, Select, Space, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { PublishedTemplate, ValidationResult, WorkflowDefinition, WorkflowManifest, WorkflowProposal } from '../../../contracts/contract.js'
import { currentTemplateSummaries, type SharedTemplateSummary, type SharedTemplateVersion } from '../../../contracts/shared-templates.js'
import type { WorkflowLibraryInput } from '@icode-teams/plugin-sdk/ui/workspace'
import type { TaskTrialFile } from '@icode-teams/internal-collab-ui/experience-trial-contract'
import { Region, s } from '@icode-teams/plugin-sdk/ui/workspace'
import { CommandForm, PendingWrites } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, KnownWriteFailure, ownerCall, ReadView, record, useRead, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import type { WorkflowDraft } from '../../../contracts/authoring.js'
import { TrialPreview, downloadTrialFile, readTrialText, TrialRerun, TrialHistoryList, WorkflowTrialForm, WorkflowTrialHistory } from './workflow-trial.js'
import { DraftConflictBanner, DraftSyncTag, useWorkflowDraftSync, WorkflowConfigurationPanel, type ConfigurationDraftReturn, type PendingDraftConflict } from './assistant-configuration.js'
import { workflowAssistant } from './assistant-page.js'
import type { WorkflowAuthoringBasis } from '../../../contracts/authoring.js'
import { WorkflowEditor } from '@icode-teams/internal-collab-ui/workflow'
import { validateWorkflow } from './library-state.js'
import { assertPublished, builtinTemplateDisplayTitle, copyBuiltinWorkflow, definitionOf, newWorkflow, taskTypeKey, trialCreateInput, workflowDefinition, workflowExperience, workflowSource } from './workflow-live-model.js'
import { NodeDeliverablesPanel, sharedWorkflowStyles } from './shared-workflow-presentation.js'
import { classifyDraftSync, isValidDraftRequestId, sharedDraftKey, type DraftSyncDisposition, type SharedWorkflowDraft, type SyncedDraftRef } from './shared-workflow-drafts.js'

interface SavedDraft { schema: 1; projectId: string; subject: string; base: WorkflowDefinition; value: ReturnType<typeof workflowExperience>; published?: PublishedTemplate; expectedRevision: number; returnedDraft?: WorkflowDraft; returnedRequestId?: string; authoringRevision?: number }
const draftPrefix = (binding: string, subject: string, projectId: string) => `workflow-canvas-draft:${binding}:${subject}:${projectId}:`
interface Entry { builtin?: boolean; template: { id: string; version: string }; title: string; seriesRevision: number; revision: number }
async function readLibrary(context: UiMountContext, input: WorkflowLibraryInput, signal: AbortSignal) {
  const identity = contextIdentity(context)
  const access = versioned(await ownerCall(context, 'project-management', { action: 'project.access.resolve', projectId: input.projectId }, signal)), permissions = record(access.permissions)
  if (access.subject !== identity.subject || access.projectId !== input.projectId || access.teamId !== input.teamId || !['member', 'public'].includes(String(access.access)) || permissions.read !== true || typeof permissions.manage !== 'boolean' || !Array.isArray(access.capabilities)) throw new Error('模板项目授权范围不一致')
  const response = versioned(await ownerCall(context, 'collaboration-workflow', { action: 'template.list', projectId: input.projectId, teamId: input.teamId }, signal))
  if (!Array.isArray(response.templates)) throw new Error('模板列表格式无效')
  const entries = response.templates.map(value => { const item = record(value), template = record(item.template); if (item.projectId !== input.projectId || item.teamId !== input.teamId || typeof template.id !== 'string' || typeof template.version !== 'string' || typeof item.title !== 'string' || !Number.isSafeInteger(item.seriesRevision) || !Number.isSafeInteger(item.revision)) throw new Error('模板列表包含其他项目或无效版本'); return item as unknown as Entry })
  let referenced: Entry | undefined
  if (input.templateId && input.templateVersion && input.templateVersion !== 'draft' && !entries.some(item => item.template.id === input.templateId && item.template.version === input.templateVersion)) {
    const fixed = assertPublished(await ownerCall(context, 'collaboration-workflow', { action:'template.read', projectId:input.projectId, teamId:input.teamId, template:{id:input.templateId,version:input.templateVersion} }, signal), input.projectId, input.teamId)
    if (!fixed.builtin || fixed.template.id !== input.templateId || fixed.template.version !== input.templateVersion) throw new Error('指定的固定模板不在当前目录')
    referenced = { template:fixed.template, title:fixed.manifest.title, revision:fixed.revision, seriesRevision:fixed.revision, builtin:true }
  }
  return { entries, currentEntries: currentTemplateSummaries(entries), referenced, canManage: access.access === 'member' && Array.isArray(access.capabilities) && access.capabilities.includes('workflow.manage'), member: access.access === 'member' }
}
export function LiveWorkflowLibrary({ context, input }: { context: UiMountContext; input: WorkflowLibraryInput }) {
  const query = useRead(context, `workflow-library:${input.projectId}`, signal => readLibrary(context, input, signal))
  return <ReadView state={query.state} retry={query.reload}>{library => <LiveLibrary key={`${input.projectId}:${contextIdentity(context).subject}`} context={context} input={input} library={library} reload={query.reload} />}</ReadView>
}
function LiveLibrary({ context, input, library, reload }: { context: UiMountContext; input: WorkflowLibraryInput; library: Awaited<ReturnType<typeof readLibrary>>; reload(): void }) {
  const identity = contextIdentity(context)
  const routedKey = input.templateId && input.templateVersion === 'draft' ? draftPrefix(identity.serviceBindingId, identity.subject, input.projectId) + input.templateId : undefined
  const { routedDraft, routedError } = useMemo(() => {
    let routedDraft: SavedDraft | undefined, routedError = ''
    if (routedKey) {
      try {
        const raw = localStorage.getItem(routedKey)
        if (raw) {
          const candidate = JSON.parse(raw) as SavedDraft
          if (candidate.schema !== 1 || candidate.subject !== identity.subject || candidate.projectId !== input.projectId || candidate.base?.id !== input.templateId || candidate.value?.id !== input.templateId || candidate.returnedRequestId !== undefined && (!isValidDraftRequestId(candidate.returnedRequestId) || !candidate.returnedDraft)) throw new Error('草稿身份或内容无效')
          routedDraft = candidate
        }
      } catch (error) {
        routedError = failureMessage(error instanceof SyntaxError ? new Error('本机流程草稿 JSON 格式无效') : error, '指定草稿无法读取：' + (error instanceof Error ? error.message : String(error)))
      }
    }
    return { routedDraft, routedError }
  }, [routedKey, identity.subject, input.projectId, input.templateId])
  const [selected, setSelected] = useState<Entry | undefined>(() => input.templateId && input.templateVersion !== 'draft' ? library.entries.find(item => item.template.id === input.templateId && item.template.version === input.templateVersion) ?? library.referenced : undefined), [fresh, setFresh] = useState<WorkflowDefinition | undefined>(() => routedDraft?.base), [restored, setRestored] = useState<SavedDraft | undefined>(() => routedDraft), [search, setSearch] = useState(''), [draftRevision, setDraftRevision] = useState(0)
  useEffect(() => { const update = () => setDraftRevision(n => n + 1); window.addEventListener('workflow-canvas-draft-changed', update); return () => window.removeEventListener('workflow-canvas-draft-changed', update) }, [])
  const prefix = draftPrefix(identity.serviceBindingId, identity.subject, input.projectId)
  const drafts: SavedDraft[] = [], invalidDrafts: string[] = []
  if (library.member) for (const key of Object.keys(localStorage).filter(key => key.startsWith(prefix))) { try { const draft = JSON.parse(localStorage.getItem(key)!) as SavedDraft; if (draft.schema !== 1 || draft.projectId !== input.projectId || draft.subject !== identity.subject || !draft.base?.id || draft.value?.id !== draft.base.id || key !== prefix + draft.base.id || !Number.isSafeInteger(draft.expectedRevision) || draft.expectedRevision < 0 || draft.returnedRequestId !== undefined && (!isValidDraftRequestId(draft.returnedRequestId) || !draft.returnedDraft)) throw new Error('草稿身份或版本无效'); drafts.push(draft) } catch { invalidDrafts.push(key.slice(prefix.length)) } }
  const [recoveryError, setRecoveryError] = useState('')
  const active = sessionStorage.getItem(`workflow-authoring-active:${identity.serviceBindingId}:${identity.subject}:${input.projectId}`)
  const recover = async () => {
    try {
      if (!active) return
      const locator = record(JSON.parse(active))
      const response = record(await ownerCall(context, 'collaboration-workflow', { action: 'authoring.get', projectId: input.projectId, teamId: input.teamId, requestId: locator.requestId }, context.signal))
      if (response.createdBy !== identity.subject || response.projectId !== input.projectId) throw new Error('原生成请求身份不匹配')
      const basis = record(response.basis), manifest = basis.manifest as WorkflowManifest
      if (manifest.id !== locator.templateId) throw new Error('原生成模板不匹配')
      const saved = drafts.find(draft => draft.base.id === manifest.id)
      setSelected(undefined); setRestored(saved); setFresh(saved?.base ?? definitionOf(manifest)); setRecoveryError('')
    } catch (error) { setRecoveryError(failureMessage(error)) }
  }
  if (input.purpose === 'manage' && input.taskId) return <TrialWorkspace context={context} input={input} library={library} />
  if (input.purpose === 'edit-instance') return <InstanceEditor context={context} input={input} editable={library.member} />
  return <section aria-label="任务模板工作区" style={{ minWidth: 0, background: 'var(--ui-color-surface)' }}>
    <header style={{ ...s.between, flexWrap: 'wrap', gap: 8, padding: '12px 20px', borderBottom: '1px solid var(--ui-color-border)' }}><Space><Typography.Title level={4} style={{ margin: 0 }}>任务模板</Typography.Title>{!library.member && <Tag>只读访问</Tag>}</Space><Space wrap>{library.member && input.purpose === 'manage' && <WorkflowTrialHistory context={context} input={input} />}{library.canManage && active && <Button onClick={() => { void recover() }}>恢复 iCode 生成</Button>}{(selected || fresh) && <Button onClick={() => { setSelected(undefined); setFresh(undefined); setRestored(undefined) }}>返回模板库</Button>}{library.canManage && <Button onClick={() => { setRestored(undefined); setFresh(newWorkflow(`workflow-${crypto.randomUUID()}`)); setSelected(undefined) }}>新建模板</Button>}</Space></header>
    {recoveryError && <Alert type="error" title={recoveryError} />}
    {routedError && <Alert type="error" title={routedError} />}
    {input.templateId && !input.taskId && !fresh && !selected && <Alert type="error" title="指定模板版本或本机草稿不存在" />}
    {invalidDrafts.length > 0 && <Alert type="error" title={`本机草稿无法读取：${invalidDrafts.join("、")}；原记录已保留`} />}
    <PendingWrites context={context} principal={identity.subject} projectId={input.projectId} />
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
      <aside aria-label="模板目录" data-draft-revision={draftRevision} style={{ width: 280, maxWidth: '100%', padding: 12, borderRight: '1px solid var(--ui-color-border)' }}><Input.Search aria-label="搜索任务模板" value={search} onChange={event => setSearch(event.target.value)} allowClear /><div style={s.stack}>{library.currentEntries.filter(entry => `${entry.title} ${entry.template.version}`.includes(search)).map(entry => <Button key={`${entry.template.id}@${entry.template.version}`} aria-label={entry.title} type={selected === entry ? 'primary' : 'text'} style={{ textAlign: 'left', height: 'auto', whiteSpace: 'normal' }} onClick={() => { setFresh(undefined); setRestored(undefined); setSelected(entry); if (input.purpose === 'manage') context.emitIntent?.({ type: 'experience.navigate', page: 'templates', templateId: entry.template.id, templateVersion: entry.template.version }) }}>{entry.title} · {entry.builtin ? '内置 · ' : ''}{entry.template.version}</Button>)}{drafts.map(draft => <Button key={`draft:${draft.base.id}`} type="text" aria-label={`恢复草稿 ${draft.value.title}`} onClick={() => { setSelected(undefined); setFresh(draft.base); setRestored(draft); if (input.purpose === 'manage') context.emitIntent?.({ type: 'experience.navigate', page: 'templates', templateId: draft.base.id, templateVersion: 'draft' }) }}>草稿 · {draft.value.title}</Button>)}{!library.entries.length && !drafts.length && <Empty description="尚无项目模板" />}</div></aside>
      <div style={{ flex: '1 1 620px', minWidth: 0 }}>{fresh ? <TemplateEditor key={fresh.id} context={context} input={input} base={fresh} published={restored?.published} restored={restored} library={library} onPublished={() => { setFresh(undefined); setRestored(undefined); setSelected(undefined); reload() }} /> : selected ? <FixedTemplate key={`${selected.template.id}:${selected.template.version}`} context={context} input={input} entry={selected} library={library} reload={reload} select={setSelected} copy={definition => { setSelected(undefined); setRestored(undefined); setFresh(copyBuiltinWorkflow(definition, `workflow-${crypto.randomUUID()}`)) }} /> : <Empty description="选择模板查看画布" />}</div>
    </div>
  </section>
}
function TrialWorkspace({ context, input, library }: { context: UiMountContext; input: WorkflowLibraryInput; library: Awaited<ReturnType<typeof readLibrary>> }) {
  const [adoptError, setAdoptError] = useState(''), [adopting, setAdopting] = useState(false), [rerunOpen, setRerunOpen] = useState(false)
  const pendingRerunTaskId = useRef<string | undefined>(undefined)
  const returnKey = JSON.stringify([input.projectId, input.taskId, input.requestIdentity])
  const [returnTarget, setReturnTarget] = useState<{key:string; basis:{templateId:string;templateKind:unknown;templateVersion:string}}>()
  const query = useRead(context, `trial-basis:${input.projectId}:${input.taskId}`, async signal => {
    setReturnTarget(undefined)
    const response = versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.view.get', scope: { projectId: input.projectId, taskId: input.taskId } }, signal))
    const task = record(response.task), template = record(task.templateRef)
    if (task.projectId !== input.projectId || task.taskId !== input.taskId || task.purpose !== 'template-trial' || typeof template.id !== 'string') throw new Error('指定记录不是当前项目的模板试运行')
    const scope = { projectId: input.projectId, taskId: input.taskId }
    const saved = record(versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.template.get', scope }, signal)).template), manifest = record(saved.manifest), trialBasis = record(saved.trialBasis)
    const savedRef = record(saved.templateRef)
    if (manifest.id !== template.id || typeof manifest.title !== 'string' || savedRef.id !== template.id || savedRef.kind !== template.kind || template.kind !== undefined && !['shared','draft-snapshot'].includes(String(template.kind))) throw new Error('试运行模板或输入依据不一致')
    if (template.kind === 'shared' && (typeof template.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(template.version) || savedRef.kind !== 'shared' || savedRef.version !== template.version || typeof template.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(template.manifestSha256) || template.manifestSha256 !== savedRef.manifestSha256 || template.manifestSha256 !== manifest.manifestSha256)) throw new Error('试运行共享模板固定版本或摘要不一致')
    if (template.kind === undefined && (typeof template.version !== 'string' || savedRef.version !== template.version) || template.kind === 'draft-snapshot' && (typeof template.snapshotId !== 'string' || savedRef.snapshotId !== template.snapshotId)) throw new Error('试运行模板固定依据不一致')
    const basis = { templateId: template.id, templateKind: template.kind, templateVersion: template.kind === 'draft-snapshot' ? 'draft' : String(template.version) }
    if (!signal.aborted) setReturnTarget({ key:returnKey, basis })
    const requirement = record(versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.requirements.get', scope, input: {revision:1} }, signal)).requirement)
    if (!Array.isArray(trialBasis.participantIds) || !Array.isArray(trialBasis.materials) || typeof requirement.goal !== 'string' || typeof requirement.completionCriteria !== 'string') throw new Error('试运行模板或输入依据不一致')
    if (trialBasis.materialFiles !== undefined && !Array.isArray(trialBasis.materialFiles)) throw new Error('试运行文本材料依据无效')
    const textMaterials = await Promise.all(((trialBasis.materialFiles ?? []) as TaskTrialFile[]).map(file => readTrialText(context, file)))
    return { ...basis, title: builtinTemplateDisplayTitle(template.id, manifest.title), trialBasis, requirement, textMaterials }
  })
  const navigateToTemplate = (basis: { templateId:string; templateKind:unknown; templateVersion:string }, exactProject: boolean) => {
    if (basis.templateKind === 'shared') location.hash = `#extension/team-collaboration/task-configuration-center?team=${encodeURIComponent(input.teamId)}&project=${encodeURIComponent(input.projectId)}&template=${encodeURIComponent(basis.templateId)}&version=${encodeURIComponent(basis.templateVersion)}`
    else context.emitIntent?.({ type:'experience.navigate', page:'templates', ...(exactProject || basis.templateKind === undefined ? { templateId:basis.templateId, templateVersion:basis.templateVersion } : {}) })
  }
  const adopt = async () => {
    setAdopting(true); setAdoptError('')
    try {
      const scope = { projectId: input.projectId, taskId: input.taskId }
      const snapshot = versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.template.get', scope }, context.signal))
      const saved = record(snapshot.template), manifest = saved.manifest as WorkflowManifest, reference = record(saved.templateRef)
      if (!manifest?.id || manifest.id !== reference.id || typeof saved.source !== 'string' || !Array.isArray(reference.nodeMapping) || reference.nodeMapping.some(item => { const mapping = record(item); return mapping.nodeId !== mapping.templateNodeId })) throw new Error('试运行模板依据不能安全映射，请核对原模板')
      const validated = record(await ownerCall(context, 'collaboration-workflow', { action: 'definition.layout', source: saved.source, manifest }, context.signal)).validation as ValidationResult
      if (!validated.valid) throw new Error('试运行模板依据校验失败')
      const result = versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.flow.get', scope }, context.signal)), flow = record(result.flow)
      if (!Array.isArray(flow.nodes) || !Array.isArray(flow.edges)) throw new Error('试运行流程格式无效')
      if (reference.kind === 'shared') {
        if (typeof reference.version !== 'string') throw new Error('试运行缺少固定共享版本')
        const fixed = versioned(await ownerCall(context, 'collaboration-workflow', { action: 'shared.template.read', scope: { teamId: input.teamId, projectId: input.projectId }, template: { id: manifest.id, version: reference.version } }, context.signal)) as unknown as SharedTemplateVersion
        const identity = contextIdentity(context)
        if (fixed.manifest?.manifestSha256 !== manifest.manifestSha256 || fixed.ownerId !== 'builtin' && fixed.ownerId !== identity.subject) throw new Error('仅模板维护者可采纳运行结构')
        if (fixed.ownerId === 'builtin' && !library.canManage) throw new Error('内置模板须由业务 Owner 创建副本')
        const listing = versioned(await ownerCall(context, 'collaboration-workflow', { action: 'shared.template.list', scope: { teamId: input.teamId, projectId: input.projectId } }, context.signal))
        if (!Array.isArray(listing.templates)) throw new Error('共享模板目录无效')
        const series = (listing.templates as SharedTemplateSummary[]).find(item => item.template.id === manifest.id)
        if (fixed.ownerId !== 'builtin' && (!series || series.seriesRevision !== fixed.revision)) throw new Error('共享模板已有新版本，请先核对再采纳结构')
        const base = fixed.ownerId === 'builtin' ? copyBuiltinWorkflow(definitionOf(manifest), `workflow-${crypto.randomUUID()}`) : definitionOf(manifest)
        const original = workflowExperience(base, '草稿')
        const nodes = flow.nodes.map(item => { const node = record(item), old = original.nodes.find(entry => entry.id === node.nodeId); if (typeof node.nodeId !== 'string' || typeof node.title !== 'string') throw new Error('试运行节点格式无效'); return { id: node.nodeId, title: node.title, nodeType: old?.nodeType, join:node.join, role: old?.role ?? '任务负责人', instructions: typeof node.instructions === 'string' && node.instructions ? node.instructions : old?.instructions ?? '', inputs: typeof node.inputs === 'string' && node.inputs ? node.inputs : old?.inputs ?? '', outputs: typeof node.outputs === 'string' && node.outputs ? node.outputs : old?.outputs ?? '', completion: typeof node.completion === 'string' && node.completion ? node.completion : old?.completion ?? '', confirmation: typeof node.confirmation === 'string' && node.confirmation ? node.confirmation : old?.confirmation ?? '' } })
        const value = { ...original, nodes, edges: structuredClone(flow.edges) } as ReturnType<typeof workflowExperience>
        const key = sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, base.id)
        if (localStorage.getItem(key) !== null) throw new Error('已有同一共享模板草稿，请先核对；本次不会覆盖它')
        const draft: SharedWorkflowDraft = { schema: 1, subject: identity.subject, binding: identity.serviceBindingId, teamId: input.teamId, base, value, ...(fixed.ownerId === 'builtin' ? {} : { published: fixed }), seriesRevision: fixed.ownerId === 'builtin' ? 0 : fixed.revision }
        localStorage.setItem(key, JSON.stringify(draft))
        location.hash = `#extension/team-collaboration/task-configuration-center?team=${encodeURIComponent(input.teamId)}&project=${encodeURIComponent(input.projectId)}&draft=${encodeURIComponent(base.id)}`
        return
      }
      const series = library.entries.find(item => item.template.id === manifest.id)
      let published: PublishedTemplate | undefined
      if (reference.kind !== 'draft-snapshot') {
        if (typeof reference.version !== 'string') throw new Error('试运行缺少固定版本')
        published = assertPublished(await ownerCall(context, 'collaboration-workflow', { action: 'template.read', projectId: input.projectId, teamId: input.teamId, template: { id: manifest.id, version: reference.version } }, context.signal), input.projectId, input.teamId)
        if (published.manifest.manifestSha256 !== manifest.manifestSha256 || !published.builtin && series?.seriesRevision !== published.revision) throw new Error('模板已更新，请先核对当前版本后再采纳结构')
      } else if (series) throw new Error('草稿试运行依据对应已有项目模板，请先核对当前草稿后再采纳结构')
      if (published?.builtin && !library.canManage) throw new Error('内置模板须由业务 Owner 创建项目副本')
      let base = definitionOf(manifest)
      if (published?.builtin) { base = copyBuiltinWorkflow(base, `workflow-${crypto.randomUUID()}`); published = undefined }
      const original = workflowExperience(base, '草稿')
      const nodes = flow.nodes.map(item => {
        const node = record(item), old = original.nodes.find(entry => entry.id === node.nodeId)
        if (typeof node.nodeId !== 'string' || typeof node.title !== 'string') throw new Error('试运行节点格式无效')
        return { id: node.nodeId, title: node.title, nodeType: old?.nodeType, join:node.join, role: old?.role ?? '任务负责人', instructions: typeof node.instructions === 'string' && node.instructions ? node.instructions : old?.instructions ?? '', inputs: typeof node.inputs === 'string' && node.inputs ? node.inputs : old?.inputs ?? '', outputs: typeof node.outputs === 'string' && node.outputs ? node.outputs : old?.outputs ?? '', completion: typeof node.completion === 'string' && node.completion ? node.completion : old?.completion ?? '', confirmation: typeof node.confirmation === 'string' && node.confirmation ? node.confirmation : old?.confirmation ?? '' }
      })
      const value = { ...original, nodes, edges: structuredClone(flow.edges) } as ReturnType<typeof workflowExperience>
      const identity = contextIdentity(context), key = draftPrefix(identity.serviceBindingId, identity.subject, input.projectId) + base.id
      if (localStorage.getItem(key) !== null) throw new Error('已有同一模板的本机草稿，请先恢复并核对；本次不会覆盖它')
      const draft: SavedDraft = { schema: 1, projectId: input.projectId, subject: identity.subject, base, value, ...(published ? { published } : {}), expectedRevision: published?.revision ?? 0 }
      localStorage.setItem(key, JSON.stringify(draft)); window.dispatchEvent(new Event('workflow-canvas-draft-changed'))
      context.emitIntent?.({ type: 'experience.navigate', page: 'templates', templateId: base.id, templateVersion: 'draft' })
    } catch (error) { setAdoptError(failureMessage(error)) } finally { setAdopting(false) }
  }
  if (!input.project || !input.members || !input.scene) throw new Error('模板调试工作区上下文不完整')
  const trialInput = { schema: 'project-experience-v1', project: input.project, actor: input.actor, members: input.members, access: input.access, page: 'workspace', scene: input.scene, taskId: input.taskId, nodeId: input.nodeId, templateTrial: true, requestIdentity: input.requestIdentity }
  return <section aria-label="模板调试工作区" style={{ display: "flex", flexDirection: "column", flex: "1 0 auto" }}><header style={{ ...s.between, flexWrap: 'wrap', gap: 8, padding: '12px 20px' }}><Typography.Title level={4} style={{ margin: 0 }}>任务模板 · 模板调试</Typography.Title><Space wrap style={{ minWidth: 0, maxWidth: '100%' }}>{library.member && <Button onClick={() => setRerunOpen(true)}>从节点重跑</Button>}{library.member && <Button loading={adopting} onClick={() => { void adopt() }}>采纳运行结构到草稿</Button>}<Button disabled={!returnTarget || returnTarget.key !== returnKey || query.state.status === 'ready' && query.state.refreshing === true} onClick={() => { if (returnTarget?.key === returnKey) navigateToTemplate(returnTarget.basis, false) }}>返回模板</Button></Space></header>{adoptError && <Alert type="error" title={adoptError} />}<Modal title="从节点重跑" open={rerunOpen} centered footer={null} width={800} onCancel={() => { pendingRerunTaskId.current = undefined; setRerunOpen(false) }} afterClose={() => { const taskId = pendingRerunTaskId.current; pendingRerunTaskId.current = undefined; if (taskId) context.emitIntent?.({ type: 'experience.navigate', page: 'templates', taskId }) }} destroyOnHidden>{rerunOpen && <TrialRerun context={context} input={input} onCreated={taskId => { pendingRerunTaskId.current = taskId; setRerunOpen(false) }} />}</Modal><ReadView state={query.state} retry={query.reload}>{basis => <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'stretch', flex: '1 0 auto' }}><aside aria-label="试运行记录" style={{ width: 280, maxWidth: '100%', padding: 12, borderRight: '1px solid var(--ui-color-border)' }}><Space wrap><strong>{basis.title}</strong><Tag>{basis.templateVersion === 'draft' ? '固定草稿快照' : basis.templateVersion}</Tag><Button onClick={() => navigateToTemplate(basis, true)}>编辑模板</Button></Space><TrialHistoryList context={context} input={input} templateId={basis.templateId} compact /><Collapse size="small" items={[{key:'basis',label:'创建时输入与采用依据',children:<div style={s.stack}><div>需求：{String(basis.requirement.goal)}</div><div>完成标准：{String(basis.requirement.completionCriteria)}</div><div>参与成员：{(basis.trialBasis.participantIds as string[]).map(id => input.members?.find(member => member.id === id)?.name ?? id).join('、')}</div>{(basis.trialBasis.materials as string[]).map((item,index) => <div key={index}>材料：{item}</div>)}{basis.textMaterials.map((item,index) => <div key={`text-${index}`} style={{overflowWrap:'anywhere'}}>材料：{item}</div>)}{Array.isArray(basis.trialBasis.files) && basis.trialBasis.files.map((raw,index) => { const file = record(raw); return <div key={index} style={{overflowWrap:'anywhere'}}>附件：<TrialPreview context={context} files={basis.trialBasis.files as TaskTrialFile[]} file={raw as TaskTrialFile} onError={setAdoptError} /> · SHA-256 {String(file.sha256)}<Button type="link" onClick={() => { setAdoptError(''); void downloadTrialFile(context, raw as TaskTrialFile).catch(error => setAdoptError(failureMessage(error))) }}>下载</Button></div> })}{!!basis.trialBasis.directory && <div>目录依据：{String(record(basis.trialBasis.directory).bindingId)} · 修订 {String(record(basis.trialBasis.directory).expectedRevision)}</div>}{!!basis.trialBasis.restart && <div>重跑依据：{String(record(basis.trialBasis.restart).sourceTaskId)} · {String(record(basis.trialBasis.restart).sourceNodeId)}<pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{JSON.stringify({inputs:record(basis.trialBasis.restart).adoptedInputs,results:record(basis.trialBasis.restart).adoptedResults}, null, 2)}</pre></div>}</div>}]}/></aside><div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 620px', minWidth: 0 }}><Region stretch context={context} target="project.experience" input={trialInput} onIntent={intent => { const value = record(intent); if (value.type === 'experience.selection') return; if (value.type === 'experience.navigate') context.emitIntent?.({ ...value, page: 'templates' }); else context.emitIntent?.(value) }} /></div></div>}</ReadView></section>
}
function FixedTemplate({ context, input, entry, library, reload, select, copy }: { context: UiMountContext; input: WorkflowLibraryInput; entry: Entry; library: Awaited<ReturnType<typeof readLibrary>>; reload(): void; select(entry: Entry | undefined): void; copy(definition: WorkflowDefinition): void }) {
  const query = useRead(context, `fixed-template:${entry.template.id}:${entry.template.version}`, async signal => {
    const published = assertPublished(await ownerCall(context, 'collaboration-workflow', { action: 'template.read', projectId: input.projectId, teamId: input.teamId, template: entry.template }, signal), input.projectId, input.teamId)
    const validated = record(await ownerCall(context, 'collaboration-workflow', { action: 'definition.layout', source: published.source, manifest: published.manifest }, signal)).validation as ValidationResult
    if (!validated.valid) throw new Error('固定模板的 source/manifest 校验失败')
    return published
  })
  return <><Select aria-label="模板版本" style={{ margin: 16, minWidth: 200 }} value={entry.template.version} options={[...(!library.entries.some(item => item.template.id === entry.template.id && item.template.version === entry.template.version) ? [{ value: entry.template.version, label: entry.template.version }] : []), ...library.entries.filter(item => item.template.id === entry.template.id).map(item => ({ value: item.template.version, label: item.template.version }))]} onChange={version => { const next = library.entries.find(item => item.template.id === entry.template.id && item.template.version === version)!; select(next); if (input.purpose === 'manage') context.emitIntent?.({ type: 'experience.navigate', page: 'templates', templateId: next.template.id, templateVersion: next.template.version }) }} /><ReadView state={query.state} retry={query.reload}>{published => <TemplateEditor key={`${published.template.id}:${published.template.version}`} context={context} input={input} base={definitionOf(published.manifest)} published={published} library={library} onCopy={() => copy(definitionOf(published.manifest))} onPublished={() => { select(undefined); reload() }} />}</ReadView></>
}
function TemplateEditor({ context, input, base: initial, published, restored, library, onCopy }: { context: UiMountContext; input: WorkflowLibraryInput; base: WorkflowDefinition; published?: PublishedTemplate; restored?: SavedDraft; onCopy?(): void; library: Awaited<ReturnType<typeof readLibrary>>; onPublished(published: PublishedTemplate): void }) {
  const [base, setBase] = useState(initial), [value, setValue] = useState(() => restored?.value ?? workflowExperience(initial, published?.template.version ?? '草稿')), [editing, setEditing] = useState(!published || !!restored)
  const [cleanSnapshot, setCleanSnapshot] = useState(() => JSON.stringify([initial, restored?.value ?? workflowExperience(initial, published?.template.version ?? '草稿')]))
  const [errors, setErrors] = useState<string[]>([]), [raw, setRaw] = useState<string>(), [trial, setTrial] = useState(false), [trialId, setTrialId] = useState<string>(), [proposalOpen, setProposalOpen] = useState(false), [proposalsOpen, setProposalsOpen] = useState(false)
  const [conditionValid, setConditionValid] = useState(true)
  const [authoringOpen, setAuthoringOpen] = useState(false), [returnedDraft, setReturnedDraft] = useState<WorkflowDraft | undefined>(() => restored?.returnedDraft), [returnedRequestId, setReturnedRequestId] = useState<string | undefined>(() => restored?.returnedRequestId), [authoringRevision, setAuthoringRevision] = useState<number | undefined>(() => restored?.authoringRevision)
  const [editorEpoch, setEditorEpoch] = useState(0), [initialNodeId, setInitialNodeId] = useState<string>(), [selectedNodeId, setSelectedNodeId] = useState<string>(), activeNodeId = useRef<string | undefined>(undefined), handledDraftKey = useRef('')
  const [syncNotice, setSyncNotice] = useState<{ revision: number; requestId: string }>(), [pendingConflict, setPendingConflict] = useState<PendingDraftConflict>(), [adoptingConflict, setAdoptingConflict] = useState(false)
  const [syncedDraft, setSyncedDraft] = useState<SyncedDraftRef | undefined>(() => restored?.returnedDraft && restored?.returnedRequestId && JSON.stringify(restored.value) === JSON.stringify(workflowExperience(definitionOf(restored.returnedDraft.manifest), restored.value.version)) ? { requestId: restored.returnedRequestId, revision: restored.returnedDraft.revision, operationId: restored.returnedDraft.operationId } : undefined)
  const sharing = useRef(false), [savingShared, setSavingShared] = useState(false)
  const identity = contextIdentity(context), editable = editing && library.member && !published?.builtin
  const savedKey = draftPrefix(identity.serviceBindingId, identity.subject, input.projectId) + base.id
  const savedText = useRef<string | null>(restored ? localStorage.getItem(savedKey) : null)
  const [initialRevision] = useState(() => restored?.expectedRevision ?? Math.max(0, ...library.entries.filter(item => item.template.id === initial.id).map(item => item.seriesRevision)))
  const [draftError, setDraftError] = useState('')
  const canvas = useMemo(() => ({ base, value, published, expectedRevision: authoringRevision ?? initialRevision, conditionValid, draftError, canManage: library.canManage, returnedDraft, returnedRequestId, editing }), [base, value, published, authoringRevision, initialRevision, conditionValid, draftError, library.canManage, returnedDraft, returnedRequestId, editing])
  const currentCanvas = useRef(canvas), canvasLifetime = useRef<AbortController | null>(null)
  useLayoutEffect(() => { currentCanvas.current = canvas }, [canvas])
  useLayoutEffect(() => { const controller = new AbortController(); canvasLifetime.current = controller; return () => controller.abort() }, [context.signal])
  useEffect(() => { if (!editable) return; try { const current = localStorage.getItem(savedKey); if (current !== savedText.current) { setDraftError('另一处已修改本机草稿，请先恢复并核对，当前画布不会覆盖它'); return }; const saved: SavedDraft = { schema: 1, projectId: input.projectId, subject: identity.subject, base, value, ...(published ? { published } : {}), expectedRevision: initialRevision, ...(returnedDraft ? { returnedDraft, ...(returnedRequestId ? { returnedRequestId } : {}) } : {}), ...(authoringRevision !== undefined ? { authoringRevision } : {}) }; const text = JSON.stringify(saved); localStorage.setItem(savedKey, text); savedText.current = text; setDraftError(''); window.dispatchEvent(new Event('workflow-canvas-draft-changed')) } catch (error) { setDraftError(`草稿无法保存：${failureMessage(error)}`) } }, [editable, savedKey, input.projectId, identity.subject, base, value, published, initialRevision, returnedDraft, returnedRequestId, authoringRevision])
  const dirty = editable && (Boolean(draftError) || !conditionValid || JSON.stringify([base, value]) !== cleanSnapshot)
  useEffect(() => { context.setDirty(dirty); return () => context.setDirty(false) }, [context, dirty])
  const commitReturnedDraft = (draft: WorkflowDraft, basisExpectedRevision: number, requestId: string | undefined, showNotice: boolean) => {
    const nextBase = definitionOf(draft.manifest)
    const nextValue = workflowExperience(draft.manifest, '草稿')
    const preservedNode = activeNodeId.current && nextValue.nodes.some(node => node.id === activeNodeId.current)
      ? activeNodeId.current
      : nextValue.nodes[0]?.id
    activeNodeId.current = preservedNode
    setInitialNodeId(preservedNode)
    setAuthoringRevision(basisExpectedRevision)
    setReturnedDraft(draft)
    setReturnedRequestId(requestId)
    setBase(nextBase)
    setValue(nextValue)
    setCleanSnapshot(JSON.stringify([nextBase, nextValue]))
    setEditing(true)
    setConditionValid(true)
    setErrors([])
    setPendingConflict(undefined)
    setEditorEpoch(epoch => epoch + 1)
    if (requestId) {
      setSyncedDraft({ requestId, revision: draft.revision, operationId: draft.operationId })
      if (showNotice) setSyncNotice({ revision: draft.revision, requestId })
    } else {
      setSyncedDraft(undefined)
      setSyncNotice(undefined)
    }
  }
  const compiled = async (signal: AbortSignal): Promise<{ source: string; manifest: WorkflowManifest }> => {
    signal = AbortSignal.any([signal, context.signal, canvasLifetime.current!.signal])
    const captured = canvas
    if (currentCanvas.current !== captured) throw new KnownWriteFailure('画布已变化，请重新核对当前模板', 409)
    if (draftError) throw new KnownWriteFailure(draftError, 409)
    if (editable && localStorage.getItem(savedKey) !== savedText.current) { const message = '另一处已修改本机草稿，请先恢复并核对'; setDraftError(message); throw new KnownWriteFailure(message, 409) }
    if (!conditionValid) throw new KnownWriteFailure('条件 JSON 文字尚未合法，不能发布旧值', 422)
    const definition = workflowDefinition(base, value)
    if (!definition.taskTypes.every(taskTypeKey)) throw new KnownWriteFailure('适用类型须填写稳定任务类型键（如 default），显示名称不能替代类型键', 422)
    const generated=workflowSource(definition)
    const source = returnedDraft && generated === workflowSource(definitionOf(returnedDraft.manifest)) ? returnedDraft.source : published && generated===workflowSource(definitionOf(published.manifest)) ? published.source : generated
    const validation = await ownerCall(context, 'collaboration-workflow', { action: 'definition.validate', source }, signal) as ValidationResult
    signal.throwIfAborted()
    if (currentCanvas.current !== captured) throw new KnownWriteFailure('画布已变化，请重新核对当前模板', 409)
    if (!validation.valid) { const problems = validation.diagnostics.map(item => `${item.path}: ${item.message}`); setErrors(problems); throw new KnownWriteFailure(problems.join('\n'), 422) }
    setErrors([]); return { source, manifest: validation.manifest }
  }
  const beginRaw = () => { try { setRaw(JSON.stringify(workflowDefinition(base, value), null, 2)); setErrors([]) } catch (error) { setErrors([failureMessage(error)]) } }
  const expectedRevision = authoringRevision ?? initialRevision
  const matchesPublishedBasis = (basis: WorkflowAuthoringBasis, currentPublished: PublishedTemplate | undefined) => {
    const fixed = basis.template
    return !!fixed === !!currentPublished && (!fixed || (!!currentPublished && fixed.id === currentPublished.template.id && fixed.version === currentPublished.template.version && fixed.sourceSha256 === currentPublished.manifest.source.sha256 && fixed.manifestSha256 === currentPublished.manifest.manifestSha256))
  }
  const applyDraft = async (draft: WorkflowDraft, basis: WorkflowAuthoringBasis, signal: AbortSignal, options?: { requestId?: string; force?: boolean }) => {
    signal = AbortSignal.any([signal, context.signal, canvasLifetime.current!.signal])
    const captured = canvas
    if (currentCanvas.current !== captured) throw new Error('画布已变化，请重新核对原请求')
    if (!library.canManage || published?.builtin) throw new Error('当前模板不能通过 iCode 修改')
    if (basis.expectedRevision !== expectedRevision || draft.manifest.id !== base.id || !matchesPublishedBasis(basis, published)) throw new Error('画布或采用依据已变化，生成稿已保留，请返回原请求核对')
    let disposition: DraftSyncDisposition = 'apply-from-basis'
    if (!options?.force) {
      const current = await compiled(signal)
      disposition = classifyDraftSync({
        requestId: options?.requestId ?? '',
        basisSource: basis.source,
        basisManifestSha256: basis.manifest.manifestSha256,
        incomingDraft: draft,
        currentSource: current.source,
        currentManifestSha256: current.manifest.manifestSha256,
        returnedRequestId: options?.requestId ? returnedRequestId : undefined,
        returnedDraft: options?.requestId ? returnedDraft : undefined,
      })
      if (disposition === 'conflict' || disposition === 'stale-revision') throw new Error('画布或采用依据已变化，生成稿已保留，请返回原请求核对')
    }
    const validation = await ownerCall(context, 'collaboration-workflow', { action: 'definition.validate', source: draft.source, manifest: draft.manifest }, signal) as ValidationResult
    signal.throwIfAborted()
    if (!validation.valid || currentCanvas.current !== captured) throw new Error('画布或返回稿已变化，请重新核对原请求')
    if (disposition === 'already-synced') { setPendingConflict(undefined); setCleanSnapshot(JSON.stringify([currentCanvas.current.base, currentCanvas.current.value])); setAuthoringOpen(false); return }
    if (options?.requestId) handledDraftKey.current = `${options.requestId}:${draft.revision}:${draft.operationId}`
    commitReturnedDraft(draft, basis.expectedRevision, options?.requestId, Boolean(options?.requestId))
    setAuthoringOpen(false)
  }
  const projectTarget = useMemo(() => ({ scene: 'project-template' as const, projectId: input.projectId, teamId: input.teamId, templateId: base.id }), [input.projectId, input.teamId, base.id])
  const { syncError } = useWorkflowDraftSync({
    context,
    enabled: library.canManage && !published?.builtin && input.purpose !== 'select',
    target: projectTarget,
    capability: 'collaboration-workflow.project-authoring',
    returnedRequestId,
    returnedDraft,
    onDraftCandidate: async (requestId, summary, signal) => {
      const key = `${requestId}:${summary.revision}:${summary.operationId}`
      if (handledDraftKey.current === key) return 'unchanged'
      const captured = currentCanvas.current
      if (!captured.canManage || captured.published?.builtin) return 'stale'
      if (captured.draftError) return 'unchanged'
      const localModifiedExternally = localStorage.getItem(savedKey) !== savedText.current
      const result = record(await ownerCall(context, 'collaboration-workflow', { action: 'assistant.configuration.draft.get', target: projectTarget, requestId }, signal))
      signal.throwIfAborted()
      if (currentCanvas.current !== captured) return 'retry'
      if (result.contractVersion !== 1 || result.requestId !== requestId || typeof result.canApply !== 'boolean') throw new Error('原配置草稿响应无效')
      if (!result.canApply) { handledDraftKey.current = key; return 'stale' }
      const basis = result.basis as WorkflowAuthoringBasis | undefined
      const draft = result.draft as WorkflowDraft | null | undefined
      if (!basis || basis.manifest?.id !== captured.base.id || basis.expectedRevision !== captured.expectedRevision || !matchesPublishedBasis(basis, captured.published)) {
        handledDraftKey.current = key
        return 'stale'
      }
      if (!draft || draft.manifest?.id !== captured.base.id || draft.revision !== summary.revision || draft.operationId !== summary.operationId) return 'retry'
      const validation = await ownerCall(context, 'collaboration-workflow', { action: 'definition.validate', source: draft.source, manifest: draft.manifest }, signal) as ValidationResult
      signal.throwIfAborted()
      if (currentCanvas.current !== captured) return 'retry'
      if (!validation.valid) { handledDraftKey.current = key; return 'unchanged' }
      let disposition: DraftSyncDisposition
      if (!captured.conditionValid || localModifiedExternally) {
        disposition = 'conflict'
      } else {
        const current = await compiled(signal)
        signal.throwIfAborted()
        if (currentCanvas.current !== captured) return 'retry'
        disposition = classifyDraftSync({
          requestId,
          basisSource: basis.source,
          basisManifestSha256: basis.manifest.manifestSha256,
          incomingDraft: draft,
          currentSource: current.source,
          currentManifestSha256: current.manifest.manifestSha256,
          returnedRequestId: captured.returnedRequestId,
          returnedDraft: captured.returnedDraft,
        })
      }
      if (currentCanvas.current !== captured) return 'retry'
      if (disposition === 'apply-from-basis' || disposition === 'apply-next-revision') {
        handledDraftKey.current = key
        commitReturnedDraft(draft, basis.expectedRevision, requestId, true)
        return 'applied'
      }
      if (disposition === 'already-synced' || disposition === 'stale-revision') {
        handledDraftKey.current = key
        return 'unchanged'
      }
      handledDraftKey.current = key
      setPendingConflict({ requestId, basis, draft })
      return 'conflict'
    },
  })
  const adoptConflict = async () => {
    if (!pendingConflict || adoptingConflict) return
    setAdoptingConflict(true); setErrors([])
    try {
      const result = record(await ownerCall(context, 'collaboration-workflow', { action: 'assistant.configuration.draft.get', target: projectTarget, requestId: pendingConflict.requestId }, context.signal))
      const draft = result.draft as WorkflowDraft | null | undefined
      if (result.canApply !== true || result.requestId !== pendingConflict.requestId || !draft || draft.revision !== pendingConflict.draft.revision || draft.operationId !== pendingConflict.draft.operationId) {
        throw new Error('原配置依据、权限或返回稿已变化')
      }
      if (!editing) savedText.current = localStorage.getItem(savedKey)
      await applyDraft(draft, result.basis as WorkflowAuthoringBasis, context.signal, { requestId: pendingConflict.requestId, force: true })
    } catch (cause) {
      if (!context.signal.aborted) setErrors([failureMessage(cause)])
    } finally {
      if (!context.signal.aborted) setAdoptingConflict(false)
    }
  }
  const keepCurrentCanvas = () => {
    if (pendingConflict) handledDraftKey.current = `${pendingConflict.requestId}:${pendingConflict.draft.revision}:${pendingConflict.draft.operationId}`
    setPendingConflict(undefined)
  }
  const createSharedCopy = async () => {
    if (sharing.current) return
    sharing.current = true; setSavingShared(true)
    try {
      const { manifest } = await compiled(context.signal)
      const shared = copyBuiltinWorkflow(definitionOf(manifest), `workflow-${crypto.randomUUID()}`)
      const key = sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, shared.id)
      if (localStorage.getItem(key) !== null) throw new Error('已有同一共享模板草稿，请先核对')
      const draft: SharedWorkflowDraft = { schema: 1, subject: identity.subject, binding: identity.serviceBindingId, teamId: input.teamId, base: shared, value: workflowExperience(shared, '草稿'), seriesRevision: 0 }
      localStorage.setItem(key, JSON.stringify(draft))
      context.setDirty(false)
      location.hash = `#extension/team-collaboration/task-configuration-center?team=${encodeURIComponent(input.teamId)}&project=${encodeURIComponent(input.projectId)}&draft=${encodeURIComponent(shared.id)}`
    } catch (cause) { setErrors([failureMessage(cause)]) }
    finally { sharing.current = false; setSavingShared(false) }
  }
  const displayTitle = !editing && published?.builtin ? builtinTemplateDisplayTitle(published.template.id, value.title) : value.title
  const assistantKey = JSON.stringify(['project-template', input.projectId, base.id, published?.template.version ?? 'draft'])
  workflowAssistant.usePage(context, {
    capability: 'collaboration-workflow.project-authoring', key: assistantKey, title: displayTitle, kind: 'template', region: 'assistant.workflow',
    input: { projectId: input.projectId, teamId: input.teamId, templateId: base.id, canCopy:library.canManage, target: projectTarget, ...(syncedDraft ? { syncedDraft } : {}) },
    access: { view: true, modify: library.canManage && !published?.builtin, sessions:library.member, records:library.member, launch:library.member },
    layer: input.purpose === 'edit-instance' || input.purpose === 'select' ? 'dialog' : 'page',
  }, async (action, signal) => {
    if (action.type === 'authoring.copy')return createSharedCopy()
    if (action.type === 'authoring.prepare') {
      const basis: WorkflowAuthoringBasis = { ...await compiled(signal), expectedRevision, ...(published ? { template: { ...published.template, sourceSha256: published.manifest.source.sha256, manifestSha256: published.manifest.manifestSha256 } } : {}) }
      signal.throwIfAborted()
      return { input, templateId: base.id, basis }
    }
    if (!library.canManage || published?.builtin) throw new Error('当前模板不能通过 iCode 修改')
    if (action.type !== 'authoring.apply') throw new Error('未知模板处理动作')
    const locator = action.value as ConfigurationDraftReturn
    if (locator?.configuration !== true || locator.target.scene !== 'project-template' || locator.target.projectId !== input.projectId || locator.target.teamId !== input.teamId || locator.target.templateId !== base.id) throw new Error('返回稿不属于当前项目模板')
    const result = record(await ownerCall(context, 'collaboration-workflow', { action: 'assistant.configuration.draft.get', target: locator.target, requestId: locator.requestId }, signal)), draft = result.draft as WorkflowDraft
    if (result.canApply !== true || result.requestId !== locator.requestId || !draft || draft.revision !== locator.draftRevision || draft.operationId !== locator.operationId) throw new Error('原配置依据、权限或返回稿已变化')
    await applyDraft(draft, result.basis as WorkflowAuthoringBasis, signal, { requestId: locator.requestId })
    return { applied: true }
  })
  return <div>
    {draftError && <Alert type="error" title={draftError} />}{syncError && <Alert type="warning" title={syncError} />}
    <div style={{ ...s.between, flexWrap: 'wrap', gap: 8, padding: '12px 20px' }}><Space wrap><Typography.Title level={4} style={{ margin: 0 }}>{displayTitle}</Typography.Title><Tag>{editing ? '未发布修改' : `${published?.builtin ? '内置 · ' : ''}${published?.template.version}`}</Tag>{syncNotice && <DraftSyncTag revision={syncNotice.revision} />}</Space><Space wrap>{library.canManage && !published?.builtin && <Button onClick={() => setAuthoringOpen(true)}>{published || value.nodes.length > 0 ? "通过 iCode 调整" : "通过 iCode 创建"}</Button>}{published && !editing && library.member && (published.builtin ? library.canManage && <Button onClick={onCopy}>创建项目副本</Button> : <Button onClick={() => setEditing(true)}>{library.canManage ? '修改模板' : '创建修改稿'}</Button>)}{published && !published.builtin && library.canManage && <Button disabled={editing} onClick={() => setProposalsOpen(true)}>成员修改稿</Button>}<Button onClick={beginRaw}>完整定义</Button>{editable && <><Button onClick={() => { void compiled(context.signal).catch(error => setErrors([failureMessage(error)])) }}>检查定义</Button>{library.canManage ? <Button type="primary" loading={savingShared} onClick={() => void createSharedCopy()}>创建共享模板</Button> : published && <Button type="primary" onClick={() => setProposalOpen(true)}>提交修改稿</Button>}</>}{library.member && input.purpose === 'manage' && <Button onClick={() => setTrial(true)}>新建试运行</Button>}{published && !editing && input.purpose === 'select' && library.member && <Button type="primary" onClick={() => { const template = trialCreateInput(published, '', '', '', identity.subject).templateRef; context.emitIntent?.({ type: 'workflow.apply', workflow: workflowExperience(published.manifest, published.template.version), template, manifest: published.manifest }) }}>应用固定版本</Button>}</Space></div>
    {pendingConflict && <DraftConflictBanner revision={pendingConflict.draft.revision} busy={adoptingConflict} onAdopt={() => void adoptConflict()} onKeep={keepCurrentCanvas} />}
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}><div style={{ flex: '1 1 600px', minWidth: 0 }}><style>{sharedWorkflowStyles}</style><WorkflowEditor structured onValidityChange={setConditionValid} key={`${base.id}:${base.standards.map(s => s.version).join(',')}:${editorEpoch}`} value={value} initialNodeId={initialNodeId} onNodeSelection={id => { activeNodeId.current = id; setSelectedNodeId(id) }} onChange={next => { setValue(next); setErrors([]); setSyncNotice(undefined); setSyncedDraft(undefined) }} readonly={!editable} errors={errors} />{(() => { const activeNode = value.nodes.find(node => node.id === (selectedNodeId ?? initialNodeId)) ?? value.nodes[0]; return <NodeDeliverablesPanel nodeTitle={activeNode?.title} deliverables={activeNode?.deliverables} /> })()}</div>{authoringOpen && library.canManage && <WorkflowConfigurationPanel context={{ ...context, emitIntent(intent: unknown) { if (record(intent).type === 'assistant.close') setAuthoringOpen(false); else context.emitIntent?.(intent) } }} target={projectTarget} title={displayTitle} syncedDraft={syncedDraft} basis={async () => ({ ...await compiled(context.signal), expectedRevision, ...(published ? { template: { ...published.template, sourceSha256: published.manifest.source.sha256, manifestSha256: published.manifest.manifestSha256 } } : {}) })} onApply={async (draft, basis, result) => { await applyDraft(draft, basis, context.signal, { requestId: result.requestId }); setAuthoringOpen(false) }} />}</div>
    {trialId && <Alert type="success" title="试运行任务已创建" action={<Button onClick={() => context.emitIntent?.({ type: 'experience.navigate', page: 'templates', taskId: trialId })}>打开试运行任务</Button>} />}
    <Modal title="完整任务流定义" open={raw !== undefined} width={880} onCancel={() => setRaw(undefined)} footer={editable ? <Button type="primary" onClick={() => { try { const parsed = JSON.parse(raw!) as WorkflowDefinition; if (parsed.id !== base.id) throw new Error('修改稿不能替换模板稳定编号'); const projection = workflowExperience(parsed, value.version); setBase(parsed); setValue(projection); setReturnedDraft(undefined); setReturnedRequestId(undefined); setSyncNotice(undefined); setSyncedDraft(undefined); setPendingConflict(undefined); setEditorEpoch(epoch => epoch + 1); setRaw(undefined); setErrors([]) } catch (error) { setErrors([failureMessage(error)]) } }}>应用到未发布修改</Button> : null}><Input.TextArea aria-label="完整任务流 JSON" value={raw} readOnly={!editable} rows={22} onChange={event => setRaw(event.target.value)} />{errors.map((error, index) => <Alert key={index} type="error" title={error} />)}</Modal>

    <Modal title="提交模板修改稿" open={proposalOpen && editable && !library.canManage} footer={null} onCancel={() => setProposalOpen(false)} destroyOnHidden>{published && <CommandForm context={context} principal={identity.subject} scope={`workflow-proposal:${input.projectId}:${base.id}:${expectedRevision}`} label="提交修改稿" onSaved={() => { setProposalOpen(false); setEditing(false) }} send={async (_data, operationId, signal) => { const definition = await compiled(signal); const result = record(await ownerCall(context, 'collaboration-workflow', { action: 'proposal.submit', projectId: input.projectId, teamId: input.teamId, proposalId: operationId, operationId, template: published.template, expectedRevision, basisSha256: published.manifest.manifestSha256, ...definition }, signal)); if (result.proposalId !== operationId || result.createdBy !== identity.subject || result.projectId !== input.projectId) throw new Error('修改稿回执与原请求不一致'); return { ...result, contractVersion: 1 } }}>{null}</CommandForm>}</Modal>
    <Modal title="成员修改稿" open={proposalsOpen && library.canManage} footer={null} onCancel={() => setProposalsOpen(false)} destroyOnHidden>{published && proposalsOpen && <ProposalList context={context} input={input} published={published} expectedRevision={expectedRevision} onAdopt={proposal => { setBase(definitionOf(proposal.manifest)); setValue(workflowExperience(proposal.manifest, '草稿')); setReturnedDraft(undefined); setReturnedRequestId(undefined); setSyncNotice(undefined); setSyncedDraft(undefined); setPendingConflict(undefined); setEditorEpoch(epoch => epoch + 1); setEditing(true); setErrors([]); setProposalsOpen(false) }} />}</Modal>
    <Modal title="新建模板试运行" open={trial && library.member} centered width={600} footer={null} onCancel={() => setTrial(false)} destroyOnHidden>{trial && <WorkflowTrialForm context={context} input={input} published={!editing ? published : undefined} compiled={compiled} title={displayTitle} types={value.taskTypes} onCreated={taskId => { setTrialId(taskId); setTrial(false) }} />}</Modal>
  </div>
}
function ProposalList({ context, input, published, expectedRevision, onAdopt }: { context: UiMountContext; input: WorkflowLibraryInput; published: PublishedTemplate; expectedRevision: number; onAdopt(proposal: WorkflowProposal): void }) {
  const [cursor, setCursor] = useState<string>(), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  type Summary = Pick<WorkflowProposal, 'proposalId' | 'projectId' | 'teamId' | 'template' | 'expectedRevision' | 'basisSha256' | 'createdBy'> & { title: string }
  const query = useRead(context, `workflow-proposals:${input.projectId}:${published.template.id}:${cursor ?? ''}`, async signal => {
    const result = versioned(await ownerCall(context, 'collaboration-workflow', { action: 'proposal.list', projectId: input.projectId, teamId: input.teamId, templateId: published.template.id, ...(cursor ? {cursor} : {}) }, signal))
    if (!Array.isArray(result.proposals) || typeof result.hasMore !== 'boolean' || result.proposals.some(item => { const value = record(item); return value.projectId !== input.projectId || value.teamId !== input.teamId || record(value.template).id !== published.template.id || typeof value.proposalId !== 'string' || typeof value.title !== 'string' }) || result.hasMore && (typeof result.nextCursor !== 'string' || result.nextCursor === cursor)) throw new Error('成员修改稿范围或分页不一致')
    return { proposals: result.proposals as Summary[], next: result.hasMore ? String(result.nextCursor) : undefined }
  })
  const adopt = async (summary: Summary) => { setBusy(true); setError(''); try { const proposal = versioned(await ownerCall(context, 'collaboration-workflow', { action: 'proposal.read', projectId: input.projectId, teamId: input.teamId, proposalId: summary.proposalId }, context.signal)) as unknown as WorkflowProposal; if (proposal.proposalId !== summary.proposalId || proposal.projectId !== input.projectId || proposal.teamId !== input.teamId || proposal.createdBy !== summary.createdBy || proposal.basisSha256 !== summary.basisSha256 || proposal.expectedRevision !== summary.expectedRevision || proposal.template.id !== published.template.id || proposal.template.version !== published.template.version) throw new Error('修改稿依据与列表不一致'); const checked = await ownerCall(context, 'collaboration-workflow', {action:'definition.validate',source:proposal.source,manifest:proposal.manifest},context.signal) as ValidationResult; if (!checked.valid) throw new Error('修改稿定义校验失败'); onAdopt(proposal) } catch (cause) { setError(failureMessage(cause)) } finally { setBusy(false) } }
  return <ReadView state={query.state} retry={query.reload}>{result => <div style={s.stack}>{error && <Alert type="error" title={error} />}{result.proposals.length ? result.proposals.map(proposal => <div key={proposal.proposalId} style={s.panel}><Space wrap><strong>{proposal.title}</strong><Tag>{proposal.createdBy}</Tag><Tag>{proposal.template.version}</Tag><Button loading={busy} disabled={proposal.expectedRevision !== expectedRevision || proposal.template.version !== published.template.version || proposal.basisSha256 !== published.manifest.manifestSha256} onClick={() => { void adopt(proposal) }}>载入画布审阅</Button></Space>{proposal.expectedRevision !== expectedRevision && <Alert type="warning" title="模板版本已变化，请与提交人核对后重新提交" />}</div>) : <Empty description="尚无成员修改稿" />}<Space>{cursor && <Button onClick={() => setCursor(undefined)}>回到首页</Button>}{result.next && <Button onClick={() => setCursor(result.next)}>下一页</Button>}</Space></div>}</ReadView>
}
function InstanceEditor({ context, input, editable }: { context: UiMountContext; input: WorkflowLibraryInput; editable: boolean }) {
  const [value, setValue] = useState(() => structuredClone(input.current!)), [errors, setErrors] = useState<string[]>([]), [conditionValid, setConditionValid] = useState(true)
  return <section><WorkflowEditor onValidityChange={setConditionValid} value={value} onChange={setValue} readonly={!editable} errors={errors} />{editable && <Button type="primary" onClick={() => { const problems = conditionValid ? validateWorkflow(value) : ['条件 JSON 文字尚未合法']; setErrors(problems); if (!problems.length) context.emitIntent?.({ type: 'workflow.apply', workflow: value }) }}>返回任务审阅修改</Button>}</section>
}
