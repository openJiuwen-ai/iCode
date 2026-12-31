// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { workflowAssistant } from './assistant-page.js'
import { DraftConflictBanner, DraftSyncTag, useWorkflowDraftSync, type PendingDraftConflict, type WorkflowConfigurationTarget } from './assistant-configuration.js'
import { SharedAuthoringDialog, type SharedAuthoringCapture, type SharedAuthoringReturn } from './assistant-shared-authoring.js'
import type { SharedAuthoringBasis, SharedWorkflowAuthoring } from '../../../contracts/authoring.js'
import type { WorkflowDraft } from '../../../contracts/authoring.js'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Empty, Input, Modal, Select, Spin, Tag, Tooltip } from 'antd'
import { BugOutlined, CodeOutlined, FileTextOutlined, PlusOutlined, SearchOutlined, SettingOutlined } from '@ant-design/icons'
import { NodeDeliverablesPanel, SharedWorkflowSettings, sharedWorkflowStyles, workflowFlowSummary } from './shared-workflow-presentation.js'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { PublishedTemplate, WorkflowDefinition, WorkflowManifest } from '../../../contracts/contract.js'
import { currentTemplateSummaries, type SharedTemplateSummary, type SharedTemplateVersion } from '../../../contracts/shared-templates.js'
import type { WorkflowLibraryInput } from '@icode-teams/plugin-sdk/ui/workspace'
import { mountReact, s } from '@icode-teams/plugin-sdk/ui/workspace'
import { CommandForm, Field, textField } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, KnownWriteFailure, ownerCall, ReadView, record, useRead, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import { WorkflowEditor } from '@icode-teams/internal-collab-ui/workflow'
import { builtinTemplateDisplayTitle, definitionOf, copyBuiltinWorkflow, newWorkflow, workflowDefinition, workflowExperience, workflowSource } from './workflow-live-model.js'
import { validateWorkflow } from './library-state.js'
import { WorkflowTrialForm, WorkflowTrialHistory } from './workflow-trial.js'
import { classifyDraftSync, readSharedDraft, sharedDraftKey, sharedDraftPrefix, type DraftSyncDisposition, type SharedWorkflowDraft, type SyncedDraftRef } from './shared-workflow-drafts.js'

interface DefaultType { id:string; name:string; template:{id:string;version:string;manifestSha256:string} }
const canvasSnapshot = (b?: WorkflowDefinition, v?: ReturnType<typeof workflowExperience>) => (b && v ? JSON.stringify([b, v]) : '')
function syncTaskConfigurationUrl(mode: { kind: 'draft'; templateId: string } | { kind: 'template'; templateId: string; version: string }) {
  const [path, query] = location.hash.split('?')
  if (path !== '#extension/team-collaboration/task-configuration-center') return
  const params = new URLSearchParams(query)
  if (mode.kind === 'draft') {
    params.set('draft', mode.templateId)
    params.set('template', mode.templateId)
    params.delete('version')
  } else {
    params.delete('draft')
    params.set('template', mode.templateId)
    params.set('version', mode.version)
  }
  const rest = params.toString()
  const next = `${location.pathname}${location.search}${path}${rest ? `?${rest}` : ''}`
  if (next !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(null, '', next)
}
interface SharedLibraryInput { teamId: string; canManage: boolean; canCreate: boolean; purpose?: 'manage' | 'select' | 'preview'; projectId?: string; templateId?: string; templateVersion?: string; manifestSha256?:string; draftId?: string; defaultTypes?:DefaultType[]; typeOptions?: Array<{id:string;name:string}>; projects?: Array<{id:string;name:string;teamId:string;canManage:boolean}> }
function checkedDefaultTypes(value:unknown):DefaultType[] {
  if (!Array.isArray(value)) throw new Error('任务类型关联目录无效')
  return value.map(raw => { const item=record(raw), template=record(item.template); if (typeof item.id !== 'string' || typeof item.name !== 'string' || typeof template.id !== 'string' || typeof template.version !== 'string' || typeof template.manifestSha256 !== 'string') throw new Error('任务类型关联字段无效'); return item as unknown as DefaultType })
}
export function mountSharedWorkflowLibrary(container: HTMLElement, context: UiMountContext) {
  const input = record(context.regionInput) as unknown as SharedLibraryInput
  if (typeof input.teamId !== 'string' || typeof input.canManage !== 'boolean' || typeof input.canCreate !== 'boolean') throw new Error('任务模板工作区缺少授权范围或操作权限')
  if (input.purpose === 'preview') return mountReact(container, context, <TaskTemplatePreview context={context} input={input} />)
  return mountReact(container, context, <SharedWorkflowLibrary context={context} input={input} />)
}
function TaskTemplatePreview({context,input}:{context:UiMountContext;input:SharedLibraryInput}) {
  const [selectedNodeId, setSelectedNodeId] = useState<string>()
  const query=useRead(context,`task-template-preview:${input.projectId}:${input.templateId}:${input.templateVersion}:${input.manifestSha256}`,async signal=>{
    if(!input.projectId||!input.templateId||!input.templateVersion||!input.manifestSha256)throw new Error('任务模板预览缺少固定依据')
    const fixed=versioned(await ownerCall(context,'collaboration-workflow',{action:'shared.template.read',scope:{teamId:input.teamId,projectId:input.projectId},template:{id:input.templateId,version:input.templateVersion}},signal)) as unknown as SharedTemplateVersion
    if(fixed.template?.id!==input.templateId||fixed.template.version!==input.templateVersion||fixed.manifest?.id!==input.templateId||fixed.manifest.manifestSha256!==input.manifestSha256)throw new Error('任务模板预览与选定版本或摘要不匹配')
    return fixed
  })
  return <ReadView state={query.state} retry={query.reload}>{fixed=>{
    const experience = workflowExperience(fixed.manifest, fixed.template.version)
    const activeNode = experience.nodes.find(node => node.id === selectedNodeId) ?? experience.nodes[0]
    return <section aria-label="任务模板预览" style={{display:'flex',flexDirection:'column',height:'min(70vh,850px)',minHeight:420}}><style>{sharedWorkflowStyles}</style><WorkflowEditor key={`${fixed.template.id}:${fixed.template.version}`} value={experience} onChange={()=>{}} errors={[]} readonly structured hideTaskTypes workspace onNodeSelection={setSelectedNodeId} /><NodeDeliverablesPanel nodeTitle={activeNode?.title} deliverables={activeNode?.deliverables} /></section>
  }}</ReadView>
}
function SharedWorkflowLibrary({ context, input }: { context: UiMountContext; input: SharedLibraryInput }) {
  const identity = contextIdentity(context), scope = {}
  const query = useRead(context, `shared-workflows:${input.teamId}:${input.projectId ?? ''}`, async signal => {
    const response = versioned(await ownerCall(context, 'collaboration-workflow', { action: 'shared.template.list', scope }, signal))
    if (!Array.isArray(response.templates)) throw new Error('任务模板目录无效')
    return currentTemplateSummaries(response.templates.map(raw => { const item = record(raw), ref = record(item.template); if (typeof ref.id !== 'string' || typeof ref.version !== 'string' || typeof item.title !== 'string' || typeof item.ownerId !== 'string' || !Number.isSafeInteger(item.seriesRevision) || typeof item.manifestSha256 !== 'string') throw new Error('任务模板目录字段无效'); return item as unknown as SharedTemplateSummary }))
  })
  return <ReadView state={query.state} retry={query.reload}>{entries => <SharedLibraryBody key={JSON.stringify([input.teamId, input.projectId ?? '', identity.subject, identity.serviceBindingId])} context={context} input={input} entries={entries} reload={query.reload} />}</ReadView>
}
function SharedLibraryBody({ context, input, entries, reload }: { context: UiMountContext; input: SharedLibraryInput; entries: SharedTemplateSummary[]; reload(): void }) {
  const identity = contextIdentity(context), scope = {}
  const [selected, setSelected] = useState<SharedTemplateVersion>(), [seriesRevision, setSeriesRevision] = useState(0), [returnedDraft, setReturnedDraft] = useState<WorkflowDraft>(), [returnedRequestId, setReturnedRequestId] = useState<string>(), [authoringOpen, setAuthoringOpen] = useState(false)
  const [base, setBase] = useState<WorkflowDefinition>(), [value, setValue] = useState<ReturnType<typeof workflowExperience>>(), [editing, setEditing] = useState(false), [cleanSnapshot, setCleanSnapshot] = useState('')
  const [error, setError] = useState(''), [errors, setErrors] = useState<string[]>([]), [valid, setValid] = useState(true), [publish, setPublish] = useState(false), [trial, setTrial] = useState(false), [search, setSearch] = useState(''), [deleting, setDeleting] = useState(false)
  const pendingTrialHash = useRef<string | undefined>(undefined)
  const [opening, setOpening] = useState<string>(), [settings, setSettings] = useState<{definition:WorkflowDefinition;source:string}>()
  const [syncNotice, setSyncNotice] = useState<{ revision: number; requestId: string }>(), [syncedDraft, setSyncedDraft] = useState<SyncedDraftRef>()
  const [selectedNodeId, setSelectedNodeId] = useState<string>()
  const [pendingConflict, setPendingConflict] = useState<PendingDraftConflict>(), [adoptingConflict, setAdoptingConflict] = useState(false)
  const reads = useMemo(() => ({ cache:new Map<string, Promise<SharedTemplateVersion>>(), controller:new AbortController() }), [context])
  useEffect(() => () => reads.controller.abort(), [reads])
  const readTemplate = useCallback((template:{id:string;version:string}, expectedSha?:string) => {
    const key = JSON.stringify([template.id,template.version]), cached = reads.cache.get(key)
    const checked = async (pending:Promise<SharedTemplateVersion>) => {
      const response=await pending
      if (expectedSha && response.manifest.manifestSha256!==expectedSha) { if(reads.cache.get(key)===pending)reads.cache.delete(key);throw new Error('任务模板与目录指纹不匹配') }
      return response
    }
    if (cached) { reads.cache.delete(key); reads.cache.set(key,cached); return checked(cached) }
    const promise = ownerCall(context, 'collaboration-workflow', { action:'shared.template.read', scope:{}, template }, AbortSignal.any([context.signal, reads.controller.signal])).then(raw => {
      const response = versioned(raw) as unknown as SharedTemplateVersion
      if (response.template?.id !== template.id || response.template.version !== template.version || response.manifest?.id !== template.id || !response.manifest.manifestSha256 || typeof response.ownerId !== 'string') throw new Error('任务模板版本不匹配')
      return response
    }).catch(cause => { if (reads.cache.get(key)===promise) reads.cache.delete(key); throw cause })
    reads.cache.set(key,promise)
    if (reads.cache.size>32) reads.cache.delete(reads.cache.keys().next().value!)
    return checked(promise)
  }, [context, reads])
  const [defaultTypes, setDefaultTypes] = useState(() => checkedDefaultTypes(input.defaultTypes ?? []))
  useEffect(() => {
    const changed = (event:Event) => {
      const detail=(event as CustomEvent).detail
      if (!detail || detail.identity?.subject !== identity.subject || detail.identity?.serviceBindingId !== identity.serviceBindingId || detail.teamId !== input.teamId || detail.projectId !== (input.projectId ?? '')) return
      try { setDefaultTypes(checkedDefaultTypes(detail.types)) } catch (cause) { setError(failureMessage(cause)) }
    }
    window.addEventListener('task-template-types-changed', changed)
    return () => window.removeEventListener('task-template-types-changed', changed)
  }, [identity.subject, identity.serviceBindingId, input.teamId, input.projectId])
  const workspace = useRef<HTMLElement>(null), [workspaceHeight, setWorkspaceHeight] = useState(420)
  useLayoutEffect(() => {
    const measure = () => { if (workspace.current) setWorkspaceHeight(Math.max(420, window.innerHeight - workspace.current.getBoundingClientRect().top - 16)) }
    measure(); window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  const [initialNodeId, setInitialNodeId] = useState<string>(), [restoreEpoch, setRestoreEpoch] = useState(0), [editorEpoch, setEditorEpoch] = useState(0)
  const activeNodeId = useRef<string | undefined>(undefined), handledDraftKey = useRef('')
  const nodeKey = useCallback((id:string, version:string) => `shared-workflow-node:${JSON.stringify([identity.serviceBindingId, identity.subject, input.teamId, input.projectId ?? '', id, version])}`, [identity.serviceBindingId, identity.subject, input.teamId, input.projectId])
  const initialSelection = useRef(false)
  const lastDeepLink = useRef('')
  const publication = useRef<SharedTemplateVersion | undefined>(undefined), openSequence = useRef(0)
  useEffect(() => () => { openSequence.current++; initialSelection.current = false; lastDeepLink.current = '' }, [])
  const savedText = useRef<string | null>(null), [draftError, setDraftError] = useState('')
  const open = useCallback(async (template: {id:string;version:string}, revision?: number) => {
    const sequence = ++openSequence.current
    setOpening(`${template.id}@${template.version}`)
    try {
      const entry=entries.find(item=>item.template.id===template.id && item.template.version===template.version)
      const response = await readTemplate(template,entry?.manifestSha256)
      if (context.signal.aborted || sequence !== openSequence.current) return
      if (entry && entry.manifestSha256!==response.manifest.manifestSha256) throw new Error('任务模板与目录指纹不匹配')
      if (response.template?.id !== template.id || response.template.version !== template.version || response.manifest?.id !== template.id || !response.manifest.manifestSha256 || typeof response.ownerId !== 'string') throw new Error('任务模板版本不匹配')
      const definition=definitionOf(response.manifest), experience=workflowExperience(response.manifest,response.template.version)
      const rememberedNode = sessionStorage.getItem(nodeKey(template.id, template.version)) ?? undefined
      activeNodeId.current = rememberedNode; handledDraftKey.current = ''
      savedText.current=null; setReturnedDraft(undefined); setReturnedRequestId(undefined); setSyncNotice(undefined); setSyncedDraft(undefined); setPendingConflict(undefined); setDraftError(''); setInitialNodeId(rememberedNode); setSelected(response); setSeriesRevision(revision ?? response.revision); setBase(definition); setValue(experience); setCleanSnapshot(''); setEditing(false); setError(''); setErrors([])
      if (input.purpose !== 'select' && input.purpose !== 'preview') syncTaskConfigurationUrl({ kind: 'template', templateId: response.template.id, version: response.template.version })
    } catch (cause) { if (!context.signal.aborted && sequence === openSequence.current) setError(failureMessage(cause)) }
    finally { if (!context.signal.aborted && sequence === openSequence.current) setOpening(undefined) }
  }, [context, entries, input.purpose, nodeKey, readTemplate])
  useEffect(() => {
    if (input.draftId) return
    if (input.templateId && input.templateVersion) { const key = `${input.templateId}@${input.templateVersion}`; if (lastDeepLink.current === key) return; lastDeepLink.current = key; initialSelection.current = true; const entry = entries.find(item => item.template.id === input.templateId); void open({ id: input.templateId, version: input.templateVersion }, entry?.seriesRevision); return }
    if (!initialSelection.current) { initialSelection.current = true; if (entries[0]) void open(entries[0].template, entries[0].seriesRevision) }
  }, [entries, input.draftId, input.templateId, input.templateVersion, open])
  const restore = useCallback((id: string) => {
    try {
      if (!input.canManage) throw new Error('当前范围没有维护权限')
      const draft = readSharedDraft(identity.serviceBindingId, identity.subject, input.teamId, id)
      const rememberedNode = sessionStorage.getItem(nodeKey(id, draft.published?.template.version ?? 'draft')) ?? undefined
      const restoredSynced = draft.returnedDraft && draft.returnedRequestId
        && JSON.stringify(draft.value) === JSON.stringify(workflowExperience(definitionOf(draft.returnedDraft.manifest), draft.value.version))
        ? { requestId: draft.returnedRequestId, revision: draft.returnedDraft.revision, operationId: draft.returnedDraft.operationId }
        : undefined
      openSequence.current++; initialSelection.current = true; activeNodeId.current = rememberedNode; handledDraftKey.current = ''
      setOpening(undefined); setInitialNodeId(rememberedNode); setRestoreEpoch(epoch => epoch + 1); savedText.current=localStorage.getItem(sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, id))
      setBase(draft.base); setValue(draft.value); setCleanSnapshot(canvasSnapshot(draft.base, draft.value)); setReturnedDraft(draft.returnedDraft); setReturnedRequestId(draft.returnedRequestId); setSyncedDraft(restoredSynced); setSyncNotice(undefined); setPendingConflict(undefined); setSelected(draft.published); setSeriesRevision(draft.seriesRevision); setEditing(true); setError(''); setDraftError(''); setErrors([])
      if (input.purpose !== 'select' && input.purpose !== 'preview') syncTaskConfigurationUrl({ kind: 'draft', templateId: id })
    } catch (cause) { setError(failureMessage(cause)) }
  }, [identity.serviceBindingId, identity.subject, input.canManage, input.purpose, input.teamId, nodeKey])
  useEffect(() => { if (input.draftId) restore(input.draftId) }, [input.draftId, restore])
  const isDirty = editing && (Boolean(draftError) || !valid || canvasSnapshot(base, value) !== cleanSnapshot)
  useEffect(() => {
    context.setDirty(isDirty)
    return () => context.setDirty(false)
  }, [context, isDirty])
  useEffect(() => {
    if (editing && base && value && input.canManage) {
      const draft: SharedWorkflowDraft = { schema: 1, subject: identity.subject, binding: identity.serviceBindingId, teamId: input.teamId, base, value, ...(selected ? { published: selected } : {}), ...(returnedDraft ? { returnedDraft, ...(returnedRequestId ? { returnedRequestId } : {}) } : {}), seriesRevision }
      try { const key=sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, base.id); if (localStorage.getItem(key)!==savedText.current) { setDraftError('另一处已修改本机草稿，请先恢复并核对，当前画布不会覆盖它'); return }; const content=JSON.stringify(draft); localStorage.setItem(key,content); savedText.current=content; setDraftError('') } catch (cause) { setDraftError(`草稿未保存：${failureMessage(cause)}`) }
    }
  }, [base, editing, identity.serviceBindingId, identity.subject, input.canManage, input.teamId, selected, seriesRevision, value, returnedDraft, returnedRequestId])
  const prefix = sharedDraftPrefix(identity.serviceBindingId, identity.subject, input.teamId)
  const drafts: Array<{id:string;title:string;summary:string}> = [], invalidDrafts: string[] = []
  if (editing && base && value) drafts.push({ id: base.id, title: value.title, summary: workflowFlowSummary(value) })
  for (const key of Object.keys(localStorage).filter(item => item.startsWith(prefix))) { const id = key.slice(prefix.length); try { const draft = readSharedDraft(identity.serviceBindingId, identity.subject, input.teamId, id); if (!editing || base?.id !== id || !value) drafts.push({ id, title:draft.value.title, summary:workflowFlowSummary(draft.value) }) } catch { invalidDrafts.push(id) } }
  const canSwitch = () => { if (editing && !valid) { setError('请先修正尚未应用的关系条件，再切换模板'); return false }; if (draftError) { setError('当前草稿未保存，请先恢复并核对'); return false }; return true }
  const start = (definition: WorkflowDefinition) => { if (!canSwitch()) return; const nextValue = workflowExperience(definition, '草稿'); openSequence.current++; activeNodeId.current = undefined; handledDraftKey.current = ''; setOpening(undefined); setInitialNodeId(undefined); savedText.current=null; setReturnedDraft(undefined); setReturnedRequestId(undefined); setSyncNotice(undefined); setSyncedDraft(undefined); setPendingConflict(undefined); setDraftError(''); setSelected(undefined); setSeriesRevision(0); setBase(definition); setValue(nextValue); setCleanSnapshot(canvasSnapshot(definition, nextValue)); setEditing(true); setErrors([]); if (input.purpose !== 'select' && input.purpose !== 'preview') syncTaskConfigurationUrl({ kind: 'draft', templateId: definition.id }) }
  const canvas=useMemo(()=>({base,value,selected,seriesRevision,valid,draftError,restoreEpoch,returnedDraft,returnedRequestId,editing}),[base,value,selected,seriesRevision,valid,draftError,restoreEpoch,returnedDraft,returnedRequestId,editing])
  const currentCanvas=useRef(canvas),canvasLifetime=useRef<AbortController|null>(null)
  useLayoutEffect(()=>{currentCanvas.current=canvas},[canvas])
  useLayoutEffect(()=>{const controller=new AbortController();canvasLifetime.current=controller;return()=>controller.abort()},[context.signal])
  const isProjectScope = Boolean(input.projectId)
  const canAuthor = !!base && input.canManage && (isProjectScope ? true : (selected ? selected.ownerId === identity.subject : input.canCreate))
  const objectKey=base?JSON.stringify(['shared-template',base.id,selected?.template??null,seriesRevision,restoreEpoch]):''
  const commitReturnedDraft = (draft: WorkflowDraft, requestId: string | undefined, showNotice: boolean) => {
    const nextBase = definitionOf(draft.manifest)
    const nextValue = workflowExperience(draft.manifest, '草稿')
    const preservedNode = activeNodeId.current && nextValue.nodes.some(node => node.id === activeNodeId.current)
      ? activeNodeId.current
      : nextValue.nodes[0]?.id
    activeNodeId.current = preservedNode
    setInitialNodeId(preservedNode)
    setReturnedDraft(draft)
    setReturnedRequestId(requestId)
    setBase(nextBase)
    setValue(nextValue)
    setCleanSnapshot(canvasSnapshot(nextBase, nextValue))
    setEditing(true)
    setValid(true)
    setErrors([])
    setPendingConflict(undefined)
    setEditorEpoch(epoch => epoch + 1)
    if (input.purpose !== 'select' && input.purpose !== 'preview') syncTaskConfigurationUrl({ kind: 'draft', templateId: nextBase.id })
    if (requestId) {
      setSyncedDraft({ requestId, revision: draft.revision, operationId: draft.operationId })
      if (showNotice) setSyncNotice({ revision: draft.revision, requestId })
    } else {
      setSyncedDraft(undefined)
      setSyncNotice(undefined)
    }
  }
  const compiled=async(signal:AbortSignal,pinnedBasis=false)=>{
    signal=AbortSignal.any([signal,context.signal,canvasLifetime.current!.signal]);const captured=currentCanvas.current
    if(!base||!value||!valid||draftError)throw new Error('请先完成当前画布的修改并核对草稿')
    const definition=workflowDefinition(base,value),generated=workflowSource(definition)
    const source=returnedDraft&&generated===workflowSource(definitionOf(returnedDraft.manifest))?returnedDraft.source:selected&&generated===workflowSource(definitionOf(selected.manifest))?selected.source:generated
    signal.throwIfAborted()
    if (pinnedBasis && selected && source === selected.source) return {source,manifest:selected.manifest}
    const result=record(await ownerCall(context,'collaboration-workflow',{action:'definition.validate',source},signal))
    signal.throwIfAborted();if(currentCanvas.current!==captured)throw new Error('画布已变化，请重新核对当前模板')
    if(result.valid!==true)throw new Error('当前任务模板定义未通过校验')
    return {source,manifest:result.manifest as WorkflowManifest}
  }
  const capture=async(signal:AbortSignal):Promise<SharedAuthoringCapture>=>{
    const definition=await compiled(signal,true)
    const basis:SharedAuthoringBasis={kind:'shared',...definition,expectedRevision:seriesRevision,...(selected?{template:{...selected.template,sourceSha256:selected.manifest.source.sha256,manifestSha256:selected.manifest.manifestSha256}}:{})}
    return {basis,projects:input.projects??[],...(input.projectId?{initialProjectId:input.projectId}:{})}
  }
  const prepareApply=async(value:SharedAuthoringReturn,signal:AbortSignal,options?:{force?:boolean})=>{
    signal=AbortSignal.any([signal,context.signal,canvasLifetime.current!.signal]);const captured=currentCanvas.current
    if(!canAuthor||!base)throw new Error('当前共享模板不可修改')
    const configuration='configuration' in value&&value.configuration===true
    const result=record(await ownerCall(context,'collaboration-workflow','configuration' in value?{action:'assistant.configuration.draft.get',target:value.target,requestId:value.requestId}:{action:'shared.authoring.read',projectId:value.projectId,teamId:value.teamId,requestId:value.requestId},signal))
    if(configuration&&result.canApply!==true)throw new Error('原模板依据或修改权限已变化，草稿仍可查看')
    const authoring=(configuration?{contractVersion:result.contractVersion,requestId:result.requestId,createdBy:identity.subject,basis:result.basis,draft:result.draft}:result.authoring) as SharedWorkflowAuthoring,draft=authoring?.draft
    const fixed=authoring?.basis.template
    if(authoring?.createdBy!==identity.subject||authoring.requestId!==value.requestId||!configuration&&('configuration' in value||authoring.projectId!==value.projectId||authoring.teamId!==value.teamId)||authoring.basis.kind!=='shared'||authoring.basis.manifest.id!==base.id||authoring.basis.expectedRevision!==seriesRevision||!!fixed!==!!selected||fixed&&(!selected||fixed.id!==selected.template.id||fixed.version!==selected.template.version||fixed.sourceSha256!==selected.manifest.source.sha256||fixed.manifestSha256!==selected.manifest.manifestSha256)||!draft||draft.revision!==value.draftRevision||draft.operationId!==value.operationId)throw new Error('画布依据或返回稿已变化，请重新读取并核对原请求')
    let disposition: DraftSyncDisposition = 'apply-from-basis'
    if (!options?.force) {
      const current = await compiled(signal, true)
      disposition = classifyDraftSync({
        requestId: value.requestId,
        basisSource: authoring.basis.source,
        basisManifestSha256: authoring.basis.manifest.manifestSha256,
        incomingDraft: draft,
        currentSource: current.source,
        currentManifestSha256: current.manifest.manifestSha256,
        returnedRequestId: configuration ? returnedRequestId : undefined,
        returnedDraft: configuration ? returnedDraft : undefined,
      })
      if (disposition === 'conflict' || disposition === 'stale-revision') throw new Error('画布依据或返回稿已变化，请重新读取并核对原请求')
    }
    const checked=record(await ownerCall(context,'collaboration-workflow',{action:'definition.validate',source:draft.source,manifest:draft.manifest},signal))
    if(checked.valid!==true||draft.manifest.id!==base.id)throw new Error('返回稿没有保留共享模板身份或未通过校验')
    signal.throwIfAborted();if(currentCanvas.current!==captured)throw new Error('画布已变化，请重新核对原请求')
    if (disposition === 'already-synced') return () => { setPendingConflict(undefined); setCleanSnapshot(canvasSnapshot(currentCanvas.current.base, currentCanvas.current.value)) }
    return () => {
      if (configuration) handledDraftKey.current = `${value.requestId}:${draft.revision}:${draft.operationId}`
      commitReturnedDraft(draft, configuration ? value.requestId : undefined, configuration)
    }
  }
  const configurationTarget: WorkflowConfigurationTarget | undefined = useMemo(() => base ? { scene: 'shared-template', templateId: base.id } : undefined, [base])
  const { syncError } = useWorkflowDraftSync({
    context,
    enabled: canAuthor && input.purpose !== 'select',
    target: configurationTarget,
    capability: 'collaboration-workflow.shared-authoring',
    returnedRequestId,
    returnedDraft,
    onDraftCandidate: async (requestId, summary, signal) => {
      const key = `${requestId}:${summary.revision}:${summary.operationId}`
      if (handledDraftKey.current === key) return 'unchanged'
      const captured = currentCanvas.current
      if (!canAuthor || !captured.base || !captured.value) return 'stale'
      if (captured.draftError) return 'unchanged'
      const storageKey = sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, captured.base.id)
      const localModifiedExternally = localStorage.getItem(storageKey) !== savedText.current
      const result = record(await ownerCall(context, 'collaboration-workflow', { action: 'assistant.configuration.draft.get', target: { scene: 'shared-template', templateId: captured.base.id }, requestId }, signal))
      signal.throwIfAborted()
      if (currentCanvas.current !== captured) return 'retry'
      if (result.contractVersion !== 1 || result.requestId !== requestId || typeof result.canApply !== 'boolean') throw new Error('原配置草稿响应无效')
      if (!result.canApply) { handledDraftKey.current = key; return 'stale' }
      const basis = result.basis as SharedAuthoringBasis | undefined
      const draft = result.draft as WorkflowDraft | null | undefined
      if (!basis || basis.kind !== 'shared' || basis.manifest?.id !== captured.base.id) { handledDraftKey.current = key; return 'stale' }
      const fixed = basis.template
      if (basis.expectedRevision !== captured.seriesRevision
        || !!fixed !== !!captured.selected
        || fixed && (!captured.selected || fixed.id !== captured.selected.template.id || fixed.version !== captured.selected.template.version || fixed.sourceSha256 !== captured.selected.manifest.source.sha256 || fixed.manifestSha256 !== captured.selected.manifest.manifestSha256)) {
        handledDraftKey.current = key
        return 'stale'
      }
      if (!draft || draft.manifest?.id !== captured.base.id || draft.revision !== summary.revision || draft.operationId !== summary.operationId) return 'retry'
      const checked = record(await ownerCall(context, 'collaboration-workflow', { action: 'definition.validate', source: draft.source, manifest: draft.manifest }, signal))
      signal.throwIfAborted()
      if (currentCanvas.current !== captured) return 'retry'
      if (checked.valid !== true) { handledDraftKey.current = key; return 'unchanged' }
      let disposition: DraftSyncDisposition
      if (!captured.valid || localModifiedExternally) {
        disposition = 'conflict'
      } else {
        const current = await compiled(signal, true)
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
        commitReturnedDraft(draft, requestId, true)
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
    if (!pendingConflict || adoptingConflict || !base) return
    setAdoptingConflict(true); setError('')
    try {
      const apply = await prepareApply({
        configuration: true,
        target: { scene: 'shared-template', templateId: base.id },
        requestId: pendingConflict.requestId,
        draftRevision: pendingConflict.draft.revision,
        operationId: pendingConflict.draft.operationId,
      }, context.signal, { force: true })
      if (!editing) {
        const storageKey = sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, base.id)
        savedText.current = localStorage.getItem(storageKey)
      }
      apply()
    } catch (cause) {
      if (!context.signal.aborted) setError(failureMessage(cause))
    } finally {
      if (!context.signal.aborted) setAdoptingConflict(false)
    }
  }
  const keepCurrentCanvas = () => {
    if (pendingConflict) handledDraftKey.current = `${pendingConflict.requestId}:${pendingConflict.draft.revision}:${pendingConflict.draft.operationId}`
    setPendingConflict(undefined)
  }
  const displayTitle = (entry: SharedTemplateSummary) => entry.builtin ? builtinTemplateDisplayTitle(entry.template.id, entry.title) : entry.title
  const selectedEntry = selected && entries.find(entry => entry.template.id === selected.template.id && entry.template.version === selected.template.version)
  const activeDisplayTitle = !editing && selected?.ownerId === 'builtin'
    ? builtinTemplateDisplayTitle(selected.template.id, value?.title ?? selected.manifest.title)
    : !editing && selectedEntry
      ? displayTitle(selectedEntry)
      : value?.title ?? ''
  workflowAssistant.usePage(context,base&&value?{capability:'collaboration-workflow.shared-authoring',key:objectKey,title:activeDisplayTitle,kind:'template',region:'assistant.shared-authoring',layer:input.purpose==='select'||input.purpose==='preview'?'dialog':'page',input:{templateId:base.id,canCopy:input.canCreate,target:{scene:'shared-template',templateId:base.id},...(syncedDraft?{syncedDraft}:{})},access:{view:true,modify:canAuthor,sessions:true,records:true,launch:true}}:null,async(action,signal)=>{
    if(action.objectKey!==objectKey)throw new Error('当前共享模板已切换')
    if(action.type==='authoring.prepare')return capture(signal)
    if(action.type==='authoring.copy'){
      if(!input.canCreate||!base||!canSwitch())throw new Error('当前模板不可创建副本')
      const copy=copyBuiltinWorkflow(workflowDefinition(base,value!),`workflow-${crypto.randomUUID()}`)
      return workflowAssistant.change(()=>start(copy))
    }
    if(action.type==='authoring.apply')return workflowAssistant.change(await prepareApply(action.value as SharedAuthoringReturn,signal))
    throw new Error('不支持的共享模板助手动作')
  })
  const editable = input.canManage && editing && (isProjectScope ? true : (selected ? selected.ownerId === identity.subject : input.canCreate))
  const trialInput: WorkflowLibraryInput | undefined = input.projectId ? { schema: 'project-workflow-library-v1', projectId: input.projectId, teamId: input.teamId, access: 'member', actor: { id: identity.subject, name: identity.subject }, purpose: 'manage' } : undefined
  const visible = entries.filter(entry => `${entry.title} ${displayTitle(entry)}`.toLowerCase().includes(search.toLowerCase()))
  const visibleDrafts = input.purpose === 'select' ? [] : drafts.filter(draft => draft.title.toLowerCase().includes(search.toLowerCase()))
  const duplicate = (entry: SharedTemplateSummary) => entries.filter(item => displayTitle(item) === displayTitle(entry)).length > 1
  const distinction = (entry: SharedTemplateSummary) => entry.ownerId === identity.subject ? '本人维护' : '其他成员维护'
  const active = opening ?? (!editing && selected ? `${selected.template.id}@${selected.template.version}` : undefined)
  const historical = selected && entries.some(entry => entry.template.id === selected.template.id && entry.template.version !== selected.template.version)
  const openSettings = () => {
    if (!base || !value) return
    if (!editing && selected) { setSettings({definition:definitionOf(selected.manifest),source:selected.source});return }
    try {
      const definition=workflowDefinition(base,value), generated=workflowSource(definition)
      const source=returnedDraft && generated===workflowSource(definitionOf(returnedDraft.manifest)) ? returnedDraft.source : selected && generated===workflowSource(definitionOf(selected.manifest)) ? selected.source : generated
      setSettings({definition,source})
    } catch (cause) { setErrors([failureMessage(cause)]) }
  }
  const deleteProjectTemplate = () => {
    if (!input.projectId || !selected || deleting) return
    const templateId = selected.template.id
    Modal.confirm({
      title: `删除任务模板「${activeDisplayTitle}」？`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        setDeleting(true)
        setError('')
        try {
          await ownerCall(context, 'collaboration-workflow', {
            action: 'project.template.delete',
            projectId: input.projectId,
            ...(input.teamId ? { teamId: input.teamId } : {}),
            templateId,
          }, context.signal)
          if (context.signal.aborted) return
          setSelected(undefined)
          setBase(undefined)
          setValue(undefined)
          setEditing(false)
          reload()
        } catch (cause) {
          if (!context.signal.aborted) setError(failureMessage(cause))
        } finally {
          if (!context.signal.aborted) setDeleting(false)
        }
      },
    })
  }
  const templateIcon = (id:string) => id === 'builtin.task.bug' ? <BugOutlined /> : id === 'builtin.task.feature' ? <CodeOutlined /> : <FileTextOutlined />
  return <section ref={workspace} aria-label="任务模板" className="shared-workflow-workspace" style={{ minWidth:0, height:workspaceHeight }}>
    <style>{sharedWorkflowStyles}</style>
    <aside aria-label="任务模板列表" className="shared-workflow-list">
      <div className="shared-workflow-search"><Input aria-label="搜索任务模板" placeholder="搜索模板" prefix={<SearchOutlined />} value={search} onChange={event => setSearch(event.target.value)} allowClear />{input.purpose !== 'select' && <Button aria-label="新建任务模板" icon={<PlusOutlined />} disabled={!input.canCreate} onClick={() => start(newWorkflow(`workflow-${crypto.randomUUID()}`))}>新建</Button>}</div>
      <div className="shared-workflow-entries">
        {invalidDrafts.length > 0 && <Alert type="error" title="存在无法读取的任务模板草稿" description="请核对本地草稿，未自动删除。" />}
        {visibleDrafts.map(draft => <Button key={`draft-${draft.id}`} className="shared-workflow-entry" type="text" aria-label={`恢复草稿 · ${draft.title}`} aria-pressed={editing && base?.id === draft.id} style={editing && base?.id === draft.id ? {background:'var(--ui-color-primary-soft)',borderColor:'var(--ui-color-primary)'} : undefined} title={`${draft.title} · ${draft.id}`} onClick={() => { if (editing && !valid) { setError('请先修正尚未应用的关系条件，再恢复草稿'); return }; if (draftError && base?.id!==draft.id) { setError('当前草稿未保存，请先恢复并核对'); return }; restore(draft.id) }}><span className="shared-workflow-entry-icon" aria-hidden="true"><FileTextOutlined /></span><span className="shared-workflow-entry-content"><span className="shared-workflow-entry-heading"><span className="shared-workflow-entry-title">{draft.title}</span><Tag>草稿</Tag></span><span className="shared-workflow-entry-summary">{draft.summary}</span></span></Button>)}
        {visible.map(entry => { const key = `${entry.template.id}@${entry.template.version}`, selectedIdentity = active === key || !opening && !editing && selected?.template.id === entry.template.id; return <Button key={key} className="shared-workflow-entry" title={`${entry.title} · ${entry.template.id} · ${entry.template.version} · 维护者 ${entry.ownerId}`} type="text" aria-pressed={selectedIdentity} style={selectedIdentity ? {background:'var(--ui-color-primary-soft)',borderColor:'var(--ui-color-primary)'} : undefined} onClick={() => { if (canSwitch()) void open(entry.template, entry.seriesRevision) }}><span className="shared-workflow-entry-icon" aria-hidden="true">{templateIcon(entry.template.id)}</span><span className="shared-workflow-entry-content"><span className="shared-workflow-entry-heading"><span className="shared-workflow-entry-title">{displayTitle(entry)}</span>{!entry.builtin && duplicate(entry) && <Tag>{distinction(entry)}</Tag>}{entry.builtin && !isProjectScope && <Tag>内置</Tag>}</span><TemplateFlowSummary context={context} entry={entry} readTemplate={readTemplate} refreshKey={opening === key ? opening : undefined} /></span></Button> })}
        {!visible.length && !visibleDrafts.length && <Empty description={search ? '没有匹配的任务模板' : '暂无任务模板'} />}
      </div>
    </aside>
    <section aria-label="任务模板工作区" className="shared-workflow-main">
      {error && <Alert type="error" title={error} />}{draftError && <Alert type="error" title={draftError} />}{syncError && <Alert type="warning" title={syncError} />}
      {opening ? <div style={{ padding:24 }}><Spin tip="正在加载任务模板"><div style={{ minHeight:100 }} /></Spin></div> : !base || !value ? <Empty description="请选择任务模板" /> : <>
      <div className="shared-workflow-toolbar">
        <div className="shared-workflow-title">{templateIcon(base.id)}<h2>{activeDisplayTitle}</h2>{selectedEntry && !selectedEntry.builtin && duplicate(selectedEntry) && <Tag>{distinction(selectedEntry)}</Tag>}<Tag>{editing ? '草稿' : !isProjectScope && selected?.ownerId === 'builtin' ? '内置' : '已发布'}</Tag>{syncNotice && <DraftSyncTag revision={syncNotice.revision} />}{historical && !editing && <Tag>历史版本</Tag>}</div>
        <div className="shared-workflow-actions">
          <Tooltip title="流程设置"><Button type="text" icon={<SettingOutlined />} aria-label="流程设置" onClick={openSettings} /></Tooltip>
          {canAuthor && input.purpose !== 'select' && <Button onClick={()=>setAuthoringOpen(true)}>{selected || value.nodes.length > 0 ? '通过 iCode 调整' : '通过 iCode 创建'}</Button>}
          {input.purpose !== 'select' && (selected || editable) && <Button disabled={!valid || !!draftError} onClick={() => setTrial(true)}>试运行</Button>}
          {input.purpose === 'select' && selected && !editing && <Button type="primary" onClick={() => context.emitIntent?.({ type: 'workflow.apply', workflow: value, manifest: selected.manifest, template: { kind: 'shared', ...selected.template, manifestSha256: selected.manifest.manifestSha256, nodeMapping: selected.manifest.nodes.map(node => ({ templateNodeId: node.id, nodeId: node.id })) } })}>采用任务模板</Button>}
          {input.purpose !== 'select' && input.canManage && selected && (isProjectScope || selected.ownerId === identity.subject) && !editing && <Button type="primary" onClick={() => { if (localStorage.getItem(sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, base.id)) !== null) restore(base.id); else { setCleanSnapshot(canvasSnapshot(base, value)); setEditing(true) } }}>编辑</Button>}
          {input.purpose !== 'select' && isProjectScope && input.canManage && selected && !editing && <Button danger loading={deleting} onClick={deleteProjectTemplate}>删除</Button>}
          {input.purpose !== 'select' && !isProjectScope && input.canCreate && selected?.ownerId === 'builtin' && <Button type="primary" onClick={() => start(copyBuiltinWorkflow(base, `workflow-${crypto.randomUUID()}`))}>创建副本</Button>}
          {editable && <Button type="primary" onClick={() => { const problems = valid ? validateWorkflow(value) : ['条件尚未填写完整']; setErrors(problems); if (!problems.length) setPublish(true) }}>发布版本</Button>}
        </div>
      </div>
      {pendingConflict && <DraftConflictBanner revision={pendingConflict.draft.revision} busy={adoptingConflict} onAdopt={() => void adoptConflict()} onKeep={keepCurrentCanvas} />}
      <WorkflowEditor key={`${base.id}:${selected?.template.version ?? 'draft'}:${restoreEpoch}:${editorEpoch}`} value={value} onChange={next => { setValue(next); setSyncNotice(undefined); setSyncedDraft(undefined) }} errors={errors} readonly={!editable} structured hideTaskTypes workspace onOpenDefinition={openSettings} initialNodeId={initialNodeId} onNodeSelection={id => { activeNodeId.current = id; setSelectedNodeId(id); try { sessionStorage.setItem(nodeKey(base.id, selected?.template.version ?? 'draft'), id) } catch (cause) { setError(`节点选择未保存：${failureMessage(cause)}`) } }} onValidityChange={setValid} />
      {(() => {
        const activeNode = value.nodes.find(node => node.id === (selectedNodeId ?? initialNodeId)) ?? value.nodes[0]
        return <NodeDeliverablesPanel nodeTitle={activeNode?.title} deliverables={activeNode?.deliverables} />
      })()}
      {settings && <SharedWorkflowSettings key={objectKey} {...settings} selected={selected} editable={editable} defaultTypes={defaultTypes.filter(type=>selected && type.template.id===selected.template.id && type.template.version===selected.template.version && type.template.manifestSha256===selected.manifest.manifestSha256).map(type=>type.name)} history={input.purpose !== 'select' && trialInput ? <WorkflowTrialHistory context={context} input={trialInput} /> : undefined} onClose={()=>setSettings(undefined)} onApply={async definition=>{
        if (!editable || !valid || draftError) throw new Error('请先核对当前草稿')
        if (definition.id !== base.id) throw new Error('完整定义须保留模板稳定编号')
        const captured=currentCanvas.current, source=workflowSource(definition)
        const checked=record(await ownerCall(context,'collaboration-workflow',{action:'definition.validate',source},context.signal))
        if (currentCanvas.current!==captured) throw new Error('画布已变化，请重新核对当前模板')
        if (checked.valid!==true) throw new Error(`完整定义未通过校验：${JSON.stringify(checked.diagnostics)}`)
        setBase(definitionOf(checked.manifest as WorkflowManifest)); setValue(workflowExperience(checked.manifest as WorkflowManifest,'草稿')); setReturnedDraft(undefined); setReturnedRequestId(undefined); setSyncNotice(undefined); setSyncedDraft(undefined); setPendingConflict(undefined); setErrors([]); setRestoreEpoch(epoch=>epoch+1)
      }} />}
      <Modal title="发布任务模板" open={publish} footer={null} onCancel={() => setPublish(false)} destroyOnHidden><CommandForm context={context} principal={identity.subject} scope={`shared-workflow:${base.id}:${seriesRevision}`} label="发布" onSaved={() => { const key=sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, base.id); if (localStorage.getItem(key)===savedText.current) { localStorage.removeItem(key); savedText.current=null } else setError('另一处修改的本机草稿已保留，请恢复并核对'); setPublish(false); setEditing(false); setCleanSnapshot(''); setReturnedDraft(undefined); setReturnedRequestId(undefined); setSyncNotice(undefined); setSyncedDraft(undefined); setPendingConflict(undefined); handledDraftKey.current=''; if (publication.current) { setSelected(publication.current); setBase(definitionOf(publication.current.manifest)); setValue(workflowExperience(publication.current.manifest, publication.current.template.version)); setSeriesRevision(publication.current.revision); if (input.purpose !== 'select' && input.purpose !== 'preview') syncTaskConfigurationUrl({ kind: 'template', templateId: publication.current.template.id, version: publication.current.template.version }) }; context.emitIntent?.({ type: 'shared.draft.saved' }); reload() }} send={async (data, operationId, signal) => {
        if (draftError || localStorage.getItem(sharedDraftKey(identity.serviceBindingId, identity.subject, input.teamId, base.id))!==savedText.current) throw new KnownWriteFailure('另一处已修改本机草稿，请先恢复并核对', 409)
        const version = textField(data, 'version'); if (!/^\d+\.\d+\.\d+$/.test(version)) throw new KnownWriteFailure('版本须为数字格式，如 1.0.0', 422)
        const {source,manifest}=await compiled(signal)
        if (isProjectScope && selected?.ownerId === 'builtin') {
          const result = versioned(await ownerCall(context, 'collaboration-workflow', { action: 'project.template.publish', projectId: input.projectId, ...(input.teamId ? { teamId: input.teamId } : {}), source, expectedRevision: seriesRevision, operationId }, signal))
          publication.current = undefined
          return result
        }
        const result = versioned(await ownerCall(context, 'collaboration-workflow', { action: 'shared.template.publish', scope, template: { id: base.id, version }, expectedRevision: seriesRevision, operationId, source, manifest }, signal))
        if (record(result.template).id !== base.id || result.ownerId !== identity.subject) throw new Error('任务模板发布回执不匹配')
        publication.current = result as unknown as SharedTemplateVersion
        return result
      }}><Field label="新版本" name="version" value={selected ? selected.template.version.replace(/\d+$/, n => String(Number(n) + 1)) : '1.0.0'} /></CommandForm></Modal>
      {authoringOpen&&<SharedAuthoringDialog context={context} templateId={base.id} title={activeDisplayTitle} syncedDraft={syncedDraft} capture={capture} onApply={async(value,signal)=>(await prepareApply(value,signal))()} onClose={()=>setAuthoringOpen(false)}/>}
      <Modal title="任务模板试运行" open={trial} centered width={600} footer={null} onCancel={() => { pendingTrialHash.current = undefined; setTrial(false) }} afterClose={() => { const hash = pendingTrialHash.current; pendingTrialHash.current = undefined; if (hash) location.hash = hash }} destroyOnHidden>{trial && <SharedTrialPicker context={context} selected={!editing ? selected : undefined} compiled={compiled} title={activeDisplayTitle} projects={input.projects ?? (input.projectId ? [{ id:input.projectId, teamId:input.teamId, name:input.projectId, canManage:true }] : [])} initialProjectId={input.projectId} onCreated={(projectId, taskId) => { pendingTrialHash.current = `#projects?project=${encodeURIComponent(projectId)}&tab=templates&task=${encodeURIComponent(taskId)}`; setTrial(false) }} />}</Modal>
    </>}
    </section>
  </section>
}

function TemplateFlowSummary({ context, entry, readTemplate, refreshKey }: { context:UiMountContext; entry:SharedTemplateSummary; readTemplate(template:{id:string;version:string}, expectedSha?:string):Promise<SharedTemplateVersion>; refreshKey?:string }) {
  const element=useRef<HTMLSpanElement>(null), [visible,setVisible]=useState(false)
  useEffect(()=>{
    const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting)){setVisible(true);observer.disconnect()}},{root:element.current?.closest('.shared-workflow-entries')})
    observer.observe(element.current!);return()=>observer.disconnect()
  },[])
  const query=useRead(context,`template-flow:${entry.template.id}:${entry.template.version}:${entry.manifestSha256}:${visible}:${refreshKey ?? ''}`,async()=>{
    if (!visible) return ''
    const fixed=await readTemplate(entry.template,entry.manifestSha256)
    if (fixed.manifest.manifestSha256!==entry.manifestSha256) throw new Error('模板流程与目录指纹不匹配')
    return workflowFlowSummary(fixed.manifest)
  })
  const state=query.state
  return <span ref={element} className="shared-workflow-entry-summary" title={state.status==='ready' ? state.value : state.status==='loading' ? '正在读取流程' : failureMessage(state.error)}>{state.status==='ready' ? state.value : state.status==='loading' ? '正在读取流程…' : <span style={{color:'var(--ui-color-danger)'}}>流程读取失败，点击重试</span>}</span>
}

function SharedTrialPicker({ context, selected, compiled, title, projects, initialProjectId, onCreated }: { context:UiMountContext; selected?:SharedTemplateVersion; compiled(signal:AbortSignal):Promise<{source:string;manifest:WorkflowManifest}>; title:string; projects:Array<{id:string;name:string;teamId:string;canManage:boolean}>; initialProjectId?:string; onCreated(projectId:string, taskId:string):void }) {
  const [projectId, setProjectId] = useState(initialProjectId)
  const project = projects.find(item => item.id === projectId)
  const identity = contextIdentity(context)
  const query = useRead(context, `shared-trial-types:${projectId ?? ''}`, async signal => {
    if (!project) return {types:[],members:[]}
    const access = versioned(await ownerCall(context, 'project-management', { action:'project.access.resolve', projectId:project.id }, signal))
    if (access.projectId !== project.id || access.teamId !== project.teamId || access.subject !== identity.subject || access.access !== 'member') throw new Error('试运行需要项目成员权限')
    const result = versioned(await ownerCall(context, 'team-collaboration', { contractVersion:1, action:'task.configuration.effective', projectId:project.id }, signal))
    if (!Array.isArray(result.entries)) throw new Error('项目任务类型无效')
    const types = result.entries.map(value => { const item=record(value); if (typeof item.typeId !== 'string' || typeof item.name !== 'string') throw new Error('项目任务类型无效'); return { id:item.typeId, name:item.name } })
    const members:Array<{id:string;name:string}>=[];let cursor:string|undefined
    do {
      const page=versioned(await ownerCall(context,'project-management',{action:'project.members.search',projectId:project.id,limit:100,...(cursor?{cursor}:{})},signal))
      if(page.subject!==identity.subject||page.projectId!==project.id||!Array.isArray(page.members)||typeof page.hasMore!=='boolean')throw new Error('项目成员目录无效')
      for(const raw of page.members){const member=record(raw);if(typeof member.userId!=='string'||typeof member.username!=='string')throw new Error('项目成员目录无效');members.push({id:member.userId,name:member.username})}
      if(members.length>10000)throw new Error('项目成员超过试运行选择范围')
      if(page.hasMore&&(typeof page.nextCursor!=='string'||page.nextCursor===cursor))throw new Error('项目成员分页无效')
      cursor=page.hasMore?String(page.nextCursor):undefined
    }while(cursor)
    return {types,members}
  })
  const input: WorkflowLibraryInput | undefined = project ? { schema:'project-workflow-library-v1', projectId:project.id, teamId:project.teamId, access:'member', actor:{id:identity.subject,name:identity.subject}, purpose:'manage' } : undefined
  const published: PublishedTemplate | undefined = project && selected ? { ...selected, teamId:project.teamId, projectId:project.id, publishedBy:selected.ownerId } : undefined
  return <section style={s.stack}><label>试运行项目<Select aria-label="试运行项目" value={projectId} style={{width:'100%'}} options={projects.map(item => ({value:item.id,label:item.name}))} onChange={setProjectId} /></label>{project && input && <ReadView state={query.state} retry={query.reload}>{({types,members}) => <WorkflowTrialForm key={project.id} context={context} input={{...input,members}} published={published} compiled={compiled} shared title={title} types={types.map(item => item.id)} typeLabels={Object.fromEntries(types.map(item => [item.id,item.name]))} onCreated={taskId => onCreated(project.id, taskId)} />}</ReadView>}</section>
}
