// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { downloadMaterial, previewMaterial } from './file-preview.js'
import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { ProjectExecutionEnvironment } from './project-environment.js'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Alert, Button, Checkbox, Empty, Input, Modal, Select, Space, Table, Tag } from 'antd'
import { UploadOutlined } from '@ant-design/icons'
import { Region } from '@icode-teams/plugin-sdk/ui/workspace'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { checkedCommand, type ValidationResult, type PublishedTemplate, type WorkflowManifest } from '../../../contracts/contract.js'
import { checkedTaskTrialFile, checkedTaskKernelCommand, taskRestartSelection, type TaskTrialFile, type TaskTrialRestart } from '../../../../team-collaboration/contracts/task-kernel.js'
import type { WorkflowLibraryInput } from '@icode-teams/plugin-sdk/ui/workspace'
import { filterPersonOption, personOptions } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, ownerCall, ProjectRequestError, ReadView, record, useRead, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import { s } from '@icode-teams/plugin-sdk/ui/workspace'
import { canonicalWorkflowField, definitionOf, workflowDefinition, workflowExperience, workflowSource, trialCreateInput } from './workflow-live-model.js'

const trialStatusNames: Record<string,string> = {'not-started':'待开始','in-progress':'进行中','completed':'已完成','cancelled':'已取消'}
interface PendingTrial { schema: 1; subject: string; projectId: string; teamId: string; snapshot?: Record<string, unknown>; textInputs?: string[]; command: Record<string, unknown> }
const storageKey = (context: UiMountContext, input: WorkflowLibraryInput) => { const identity = contextIdentity(context); return `workflow-trial:${identity.serviceBindingId}:${identity.subject}:${input.projectId}` }
function pendingTrial(context: UiMountContext, input: WorkflowLibraryInput): PendingTrial | undefined {
  const raw = localStorage.getItem(storageKey(context, input)); if (raw === null) return
  const pending = JSON.parse(raw) as PendingTrial
  if (pending.schema !== 1 || pending.subject !== contextIdentity(context).subject || pending.projectId !== input.projectId || pending.teamId !== input.teamId || pending.command?.action !== 'task.create' || record(pending.command.scope).taskId !== pending.command.operationId) throw new Error('原试运行创建记录与当前身份不匹配')
  checkedTaskKernelCommand(pending.command)
  if (record(pending.command.scope).projectId !== input.projectId || record(pending.command.input).purpose !== 'template-trial') throw new Error('原试运行范围不匹配')
  if (pending.snapshot) { checkedCommand(pending.snapshot); if (pending.snapshot.action !== 'trial.snapshot.create' || pending.snapshot.projectId !== input.projectId || pending.snapshot.teamId !== input.teamId || record(record(pending.command.input).templateRef).snapshotId !== pending.snapshot.snapshotId) throw new Error('原草稿快照范围不匹配') }
  return pending
}
function savePending(context: UiMountContext, input: WorkflowLibraryInput, pending?: PendingTrial) {
  if (pending) localStorage.setItem(storageKey(context, input), JSON.stringify(pending)); else localStorage.removeItem(storageKey(context, input))
  window.dispatchEvent(new Event('workflow-trial-changed'))
}
const fileDigest = async (file: File) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(value => value.toString(16).padStart(2, '0')).join('')
async function readTrialFile(context: UiMountContext, fixed: TaskTrialFile) {
  if (!context.observation) throw new Error('客户端观测能力不可用')
  const response = await context.observation.tracedFetch('task.material.download', '/api/business/team-collaboration-server/content', { method: 'POST', headers: { 'content-type': 'application/json', 'x-icode-expected-identity': JSON.stringify(contextIdentity(context)) }, body: JSON.stringify({ reference: fixed.reference }), signal: context.signal })
  if (!response.ok || !response.body) { await response.body?.cancel(); throw withDiagnosticId(new ProjectRequestError(`材料下载失败（${response.status}）`, response.status), response) }
  const length = Number(response.headers.get('content-length')), hash = response.headers.get('x-icode-content-sha256')
  if (length !== fixed.sizeBytes || length > 20 * 1024 * 1024 || hash !== fixed.sha256) { await response.body.cancel(); throw new Error('附件下载依据不匹配') }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0
  try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > length) throw new Error('附件超出固定大小'); chunks.push(part.value) } } finally { await reader.cancel(); reader.releaseLock() }
  if (size !== length) throw new Error('附件下载不完整')
  const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('')
  if (digest !== fixed.sha256) throw new Error('附件摘要不匹配')
  return bytes
}
export async function readTrialText(context: UiMountContext, fixed: TaskTrialFile) {
  if (fixed.contentType !== 'text/plain' || fixed.sizeBytes > 8000) throw new Error('文本材料依据无效')
  return new TextDecoder('utf-8', { fatal: true }).decode(await readTrialFile(context, fixed))
}
function trialVersion(file: TaskTrialFile) {
  const { reference: ref, name, sizeBytes, sha256, contentType } = checkedTaskTrialFile(file, 'files')
  return { key: JSON.stringify([ref.scope.projectId, ref.scope.taskId, ref.materialId, ref.version]),
    label: 'v' + ref.version, name, componentId: 'team-collaboration-server', reference: { ...ref },
    expected: { sizeBytes, sha256, contentType } }
}
export async function downloadTrialFile(context: UiMountContext, fixed: TaskTrialFile) {
  await downloadMaterial(context, trialVersion(fixed))
}
export function TrialPreview({ context, files, file, onError, compact }: {
  context: UiMountContext; files: TaskTrialFile[]; file: TaskTrialFile; compact?: boolean; onError(message: string): void
}) {
  const opened = useRef<ReturnType<typeof previewMaterial> | undefined>(undefined)
  useEffect(() => () => opened.current?.close(), [file.reference.materialId, file.reference.version, file.reference.scope.taskId])
  return <Button size="small" type="link" onClick={() => {
    try {
      const items = files.map(trialVersion)
      const groups = [...new Map(items.map(item => [item.key, [item]])).values()]
      opened.current = previewMaterial(context, trialVersion(file), groups)
    } catch (cause) { onError(failureMessage(cause)) }
  }}>{compact ? '查看' : file.name + ' · v' + file.reference.version}</Button>
}
async function uploadTrialFile(context: UiMountContext, file: File, fixed: TaskTrialFile) {
  if (file.name !== fixed.name || file.size !== fixed.sizeBytes || (file.type || 'application/octet-stream') !== fixed.contentType || await fileDigest(file) !== fixed.sha256) throw new Error(`附件 ${fixed.name} 与创建依据不一致，请重新选择原文件`)
  const { reference } = fixed, version = { materialId: reference.materialId, version: reference.version }
  const step = (action: string, extra: Record<string, unknown>) => ownerCall(context, 'team-collaboration', { contractVersion: 1, action: `task.material.${action}`, scope: reference.scope, operationId: `${reference.materialId}-${action}`, input: { ...version, ...extra } }, context.signal)
  await step('prepare', { name: fixed.name, contentType: fixed.contentType, sizeBytes: fixed.sizeBytes, sha256: fixed.sha256 })
  if (!context.observation) throw new Error('客户端观测能力不可用')
  const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(reference)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const response = await context.observation.tracedFetch('task.material.upload', '/api/business/team-collaboration-server/content-upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-icode-content-reference': encoded, 'x-icode-expected-identity': JSON.stringify(contextIdentity(context)) }, body: file, signal: context.signal, redirect: 'error' })
  if (response.status === 409) await response.body?.cancel()
  else {
    if (!response.ok) { await response.body?.cancel(); throw withDiagnosticId(new Error(`附件上传未确认（${response.status}），请重试原文件`), response) }
    const receipt = record(await response.json())
    if (receipt.uploaded !== true || receipt.sizeBytes !== fixed.sizeBytes || receipt.sha256 !== fixed.sha256) throw new Error('附件上传回执不匹配')
  }
  await step('complete', {})
  await step('publish', {})
}

const hiddenFileInputStyle: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
}

function TrialFilePicker({ label, ariaLabel, files, disabled, onChange }: { label: string; ariaLabel: string; files: File[]; disabled: boolean; onChange(files: File[]): void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span>{label}</span>
      <input
        ref={inputRef}
        aria-label={ariaLabel}
        type="file"
        multiple
        disabled={disabled}
        style={hiddenFileInputStyle}
        onChange={event => onChange(Array.from(event.target.files ?? []))}
      />
      <Space wrap size={6}>
        <Button icon={<UploadOutlined />} disabled={disabled} onClick={() => inputRef.current?.click()}>选择文件</Button>
        {files.map((file, index) => (
          <Tag
            key={`${file.name}:${file.size}:${index}`}
            closable={!disabled}
            onClose={() => onChange(files.filter((_, at) => at !== index))}
            style={{ margin: 0 }}
          >
            {file.name}
          </Tag>
        ))}
      </Space>
    </div>
  )
}

export function WorkflowTrialForm({ context, input, published, compiled, title = '', types = [], typeLabels, shared = false, initialGoal = '', initialMaterials = [], initialTextFiles = [], initialFiles = [], restart, onCreated }: { context: UiMountContext; input: WorkflowLibraryInput; published?: PublishedTemplate; compiled?(signal: AbortSignal): Promise<{ source: string; manifest: WorkflowManifest }>; title?: string; types?: string[]; typeLabels?: Record<string, string>; shared?: boolean; initialGoal?: string; initialMaterials?: string[]; initialTextFiles?: TaskTrialFile[]; initialFiles?: TaskTrialFile[]; restart?: TaskTrialRestart; onCreated(taskId: string): void }) {
  const [pending, setPending] = useState(() => pendingTrial(context, input)), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [name, setName] = useState(`${title} · 试运行`), [goal, setGoal] = useState(initialGoal), [criteria, setCriteria] = useState(''), [typeKey, setTypeKey] = useState(types[0]), [responsible, setResponsible] = useState(contextIdentity(context).subject), [participants, setParticipants] = useState<string[]>([contextIdentity(context).subject]), [materials, setMaterials] = useState(initialMaterials.join('\n'))
  const [files, setFiles] = useState<File[]>([]), [environmentRevision,setEnvironmentRevision]=useState(0), [setup,setSetup]=useState<'directory'|'agent'>()
  const identity = contextIdentity(context)
  const readEnvironment=(signal:AbortSignal)=>ownerCall(context,'team-collaboration',{action:'icode.environment.preview',projectId:input.projectId},signal) as Promise<ProjectExecutionEnvironment>
  const environment=useRead(context,`trial-environment:${input.projectId}:${environmentRevision}`,readEnvironment)
  const execute = async () => {
    if (busy) return
    setBusy(true); setError('')
    try {
      let frozen = pending
      if (!frozen) {
        if (!name.trim() || !goal.trim() || !criteria.trim()) throw new Error('请填写试运行名称、输入要求和完成标准')
        const operationId = crypto.randomUUID(), snapshotId = crypto.randomUUID()
        const participantIds = [...new Set([responsible, ...participants])]
        const materialInputs = materials.split('\n').filter(item => item.trim().length > 0)
        if (initialTextFiles.length + materialInputs.length > 20 || materialInputs.some(item => item.length > 2000)) throw new Error('输入材料最多 20 项，每项不超过 2000 字')
        if (materialInputs.some(item => new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(item)) !== item)) throw new Error('输入材料包含无法保存的字符')
        const textUploads = materialInputs.map((value, index) => new File([value], `trial-input-${index + 1}.txt`, { type: 'text/plain' }))
        const fixedTextFiles: TaskTrialFile[] = [...initialTextFiles, ...await Promise.all(textUploads.map(async file => ({ reference: { kind: 'task-material' as const, scope: { projectId: input.projectId, taskId: operationId }, materialId: crypto.randomUUID(), version: 1 }, name: file.name, contentType: file.type, sizeBytes: file.size, sha256: await fileDigest(file) })))]
        if (initialFiles.length + files.length > 20 || files.some(file => file.size > 20 * 1024 * 1024)) throw new Error('附件最多 20 个，每个不超过 20 MiB')
        const fixedFiles: TaskTrialFile[] = [...initialFiles, ...await Promise.all(files.map(async file => ({ reference: { kind: 'task-material' as const, scope: { projectId: input.projectId, taskId: operationId }, materialId: crypto.randomUUID(), version: 1 }, name: file.name, contentType: file.type || 'application/octet-stream', sizeBytes: file.size, sha256: await fileDigest(file) })))]
        const preparedEnvironment=await readEnvironment(context.signal)
        if(!preparedEnvironment.available)throw new Error(preparedEnvironment.reason)
        const directory={bindingId:preparedEnvironment.binding.bindingId,expectedRevision:preparedEnvironment.binding.revision,selectionRevision:preparedEnvironment.selectionRevision}
        const definition = published ?? (compiled ? await compiled(context.signal) : undefined)
        if (!definition) throw new Error('当前草稿定义不可用')
        const basis = published ?? { manifest: definition.manifest, snapshotId }
        frozen = { schema: 1, subject: identity.subject, projectId: input.projectId, teamId: input.teamId, ...(materialInputs.length ? { textInputs: materialInputs } : {}),
          ...(!published ? { snapshot: { action: 'trial.snapshot.create', projectId: input.projectId, teamId: input.teamId, snapshotId, operationId: crypto.randomUUID(), source: definition.source, manifest: definition.manifest } } : {}),
          command: { contractVersion: 1, action: 'task.create', scope: { projectId: input.projectId, taskId: operationId }, operationId, input: trialCreateInput(basis, name.trim(), goal.trim(), criteria.trim(), responsible, typeKey, { participantIds, materials: [], directory, ...(fixedTextFiles.length ? { materialFiles: fixedTextFiles } : {}), ...(fixedFiles.length ? { files: fixedFiles } : {}), ...(restart ? { restart } : {}) }, shared) } }
        savePending(context, input, frozen); setPending(frozen)
      }
      if (frozen.snapshot) {
        const receipt = versioned(await ownerCall(context, 'collaboration-workflow', frozen.snapshot, context.signal))
        if (receipt.projectId !== input.projectId || receipt.teamId !== input.teamId || receipt.snapshotId !== frozen.snapshot.snapshotId || receipt.operationId !== frozen.snapshot.operationId || receipt.createdBy !== identity.subject || receipt.source !== frozen.snapshot.source || canonicalWorkflowField(receipt.manifest) !== canonicalWorkflowField(frozen.snapshot.manifest)) throw new Error('草稿快照回执与固定请求不匹配')
      }
      const response = versioned(await ownerCall(context, 'team-collaboration', frozen.command, context.signal)), task = record(record(response.data).task)
      if (response.state !== 'committed' || response.subject !== identity.subject || response.operationId !== frozen.command.operationId || task.projectId !== input.projectId || task.taskId !== frozen.command.operationId || task.purpose !== 'template-trial') throw new Error('试运行创建回执不完整，请重试原操作核对')
      const fixedTexts = ((record(record(frozen.command.input).trialBasis).materialFiles ?? []) as TaskTrialFile[]).filter(item => item.reference.scope.taskId === task.taskId)
      if (fixedTexts.length !== (frozen.textInputs?.length ?? 0) || frozen.textInputs?.some(value => typeof value !== 'string')) throw new Error('固定文本材料恢复记录不完整')
      const fixedFiles = ((record(record(frozen.command.input).trialBasis).files ?? []) as TaskTrialFile[]).filter(item => item.reference.scope.taskId === task.taskId)
      const matchedFiles: Array<{ file: File; fixed: TaskTrialFile }> = []
      for (const fixed of fixedFiles) {
        const candidates = files.filter(file => file.name === fixed.name && file.size === fixed.sizeBytes && (file.type || 'application/octet-stream') === fixed.contentType)
        let match: File | undefined
        for (const candidate of candidates) if (await fileDigest(candidate) === fixed.sha256) { match = candidate; break }
        if (!match) throw new Error(`请重新选择固定附件 ${fixed.name} 后重试`)
        matchedFiles.push({ file: match, fixed })
      }
      for (const [index, fixed] of fixedTexts.entries()) await uploadTrialFile(context, new File([frozen.textInputs![index]], fixed.name, { type: 'text/plain' }), fixed)
      for (const { file, fixed } of matchedFiles) await uploadTrialFile(context, file, fixed)
      savePending(context, input); setPending(undefined); onCreated(String(task.taskId))
    } catch (cause) { setError(failureMessage(cause)) } finally { setBusy(false) }
  }
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0 }}>
    {error && <Alert type="error" title={error} />}
    <div style={{ ...s.stack, maxHeight: 'calc(100vh - 300px)', minHeight: 160, overflowY: 'auto', paddingRight: 4 }}>
      {!pending&&<ReadView state={environment.state} retry={environment.reload}>{value=><div style={s.stack}>{value.available?<Space wrap><span>工作目录：{value.root}</span><Button type="link" onClick={()=>setSetup('directory')}>修改</Button><span>{value.plan.instanceName} · {value.plan.roleName} · {value.plan.modelName}</span></Space>:<Alert type="warning" title={value.reason} action={<Button onClick={()=>setSetup(value.setup)}>{value.setup==='directory'?'设置本机项目根目录':'准备 iCode'}</Button>}/>}<Button onClick={()=>setEnvironmentRevision(revision=>revision+1)}>重新检查环境</Button></div>}</ReadView>}
      <Modal title={setup==='directory'?'本机项目目录':'准备 iCode'} open={!!setup} footer={null} onCancel={()=>{setSetup(undefined);setEnvironmentRevision(revision=>revision+1)}} destroyOnHidden>{setup&&<Region context={context} target={setup==='directory'?'assistant.project-directory':'agent.setup'} input={setup==='directory'?{requestIdentity:identity,projectId:input.projectId,presentation:'inline'}:{}} onIntent={()=>{setSetup(undefined);setEnvironmentRevision(revision=>revision+1)}}/>}</Modal>
      {pending ? <><Alert type="warning" title="已固定原草稿和试运行请求" description="核对并重试会沿用原快照、任务及操作编号。后续画布编辑不会修改这次试运行。" /><TrialFilePicker label="重新选择固定附件" ariaLabel="重新选择固定附件" files={files} disabled={busy} onChange={setFiles} /></> : <>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: 12 }}>
          <label>任务类型<Select aria-label="试运行任务类型" value={typeKey} onChange={setTypeKey} options={types.map(value => ({ value, label: typeLabels?.[value] ?? value }))} disabled={busy} style={{ width: '100%' }} /></label>
          {input.members && <label>初始节点负责人<Select aria-label="试运行负责人" showSearch filterOption={filterPersonOption} value={responsible} onChange={setResponsible} options={personOptions(input.members)} disabled={busy} style={{ width: '100%' }} /></label>}
        </div>
        {input.members && <label>参与成员<Select mode="multiple" aria-label="试运行参与成员" showSearch filterOption={filterPersonOption} value={participants} onChange={setParticipants} options={personOptions(input.members)} disabled={busy} style={{ width: '100%' }} /></label>}

        <label>试运行名称<Input aria-label="试运行名称" value={name} onChange={event => setName(event.target.value)} disabled={busy} /></label>
        <label>测试需求<Input.TextArea aria-label="测试需求与输入材料" value={goal} onChange={event => setGoal(event.target.value)} disabled={busy} /></label>
        <label>完成标准<Input.TextArea aria-label="试运行完成标准" value={criteria} onChange={event => setCriteria(event.target.value)} disabled={busy} /></label>
        <label>输入材料（每行一项）<Input.TextArea aria-label="试运行输入材料" value={materials} onChange={event => setMaterials(event.target.value)} disabled={busy} /></label>
        {!!initialTextFiles.length && <div>已采用文本材料：{initialTextFiles.length} 项</div>}
        {!!initialFiles.length && <div>已采用附件：{initialFiles.map((file, index) => <TrialPreview key={index} context={context} files={initialFiles} file={file} onError={setError} />)}</div>}
        <TrialFilePicker label="文件附件" ariaLabel="试运行文件附件" files={files} disabled={busy} onChange={setFiles} />
      </>}
    </div>
    <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 12, borderTop: '1px solid var(--ui-color-border)', flexShrink: 0 }}>
      <Button type="primary" disabled={!pending&&(environment.state.status!=='ready'||!environment.state.value.available)} aria-label={pending ? '核对并重试原试运行' : '建立试运行任务'} loading={busy} onClick={() => { void execute() }}>{pending ? '核对并重试原试运行' : '建立试运行任务'}</Button>
    </div>
  </div>
}

export function WorkflowTrialHistory({ context, input }: { context: UiMountContext; input: WorkflowLibraryInput }) {
  const [open, setOpen] = useState(false), [recover, setRecover] = useState(false), [revision, setRevision] = useState(0)
  const pendingNavigateTaskId = useRef<string | undefined>(undefined)
  useEffect(() => { const update = () => setRevision(value => value + 1); window.addEventListener('workflow-trial-changed', update); return () => window.removeEventListener('workflow-trial-changed', update) }, [])
  const pending = localStorage.getItem(storageKey(context, input)) !== null
  return <Space data-revision={revision}><Button onClick={() => setOpen(true)}>试运行历史</Button>{pending && <Button onClick={() => setRecover(true)}>恢复试运行创建</Button>}
    <Modal title="项目模板试运行" open={open} onCancel={() => setOpen(false)} footer={null} width={800} destroyOnHidden>{open && <TrialHistoryList context={context} input={input} />}</Modal>
    <Modal title="恢复固定试运行" open={recover} centered width={600} onCancel={() => { pendingNavigateTaskId.current = undefined; setRecover(false) }} afterClose={() => { const taskId = pendingNavigateTaskId.current; pendingNavigateTaskId.current = undefined; if (taskId) context.emitIntent?.({ type: 'experience.navigate', page: 'templates', taskId }) }} footer={null} destroyOnHidden>{recover && <WorkflowTrialForm context={context} input={input} onCreated={taskId => { pendingNavigateTaskId.current = taskId; setRecover(false) }} />}</Modal>
  </Space>
}
export function TrialHistoryList({ context, input, templateId, compact = false }: { context: UiMountContext; input: WorkflowLibraryInput; templateId?: string; compact?: boolean }) {
  const [cursor, setCursor] = useState<string>()
  const query = useRead(context, `workflow-trials:${input.projectId}:${templateId ?? ''}:${cursor ?? ''}`, async signal => {
    const result = versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.list', scope: { projectId: input.projectId }, input: { purpose: 'template-trial', limit: 20, ...(templateId ? { templateId } : {}), ...(cursor ? { cursor } : {}) } }, signal))
    if (!Array.isArray(result.tasks) || result.tasks.some(value => { const task = record(value); return task.projectId !== input.projectId || task.purpose !== 'template-trial' || typeof task.status !== 'string' || !Object.hasOwn(trialStatusNames,task.status) || templateId && record(task.templateRef).id !== templateId || typeof task.taskId !== 'string' }) || typeof result.hasMore !== 'boolean' || result.hasMore && (typeof result.nextCursor !== 'string' || result.nextCursor === cursor)) throw new Error('试运行历史响应范围不一致')
    return { tasks: result.tasks as Array<{ taskId: string; title: string; status: string; templateRef: { kind?: string; snapshotId?: string; version?: string } }>, nextCursor: result.hasMore ? String(result.nextCursor) : undefined }
  })
  return <ReadView state={query.state} retry={query.reload}>{result => <>{compact ? <div style={s.stack}>{result.tasks.length ? result.tasks.map(task=><Button key={task.taskId} type="text" block style={{height:'auto',padding:8,textAlign:'left',whiteSpace:'normal'}} onClick={()=>context.emitIntent?.({type:'experience.navigate',page:'templates',taskId:task.taskId})}><span style={{display:'flex',width:'100%',flexDirection:'column',gap:4,alignItems:'flex-start'}}><span>{task.title}</span><span style={{fontSize:12,color:'var(--ui-color-text-secondary)'}}>{task.templateRef.kind==='draft-snapshot'?'固定草稿快照':task.templateRef.version} · {trialStatusNames[task.status]}</span></span></Button>) : <Empty description="尚无试运行任务"/>}</div> : <Table rowKey="taskId" pagination={false} locale={{ emptyText: <Empty description="尚无试运行任务" /> }} dataSource={result.tasks} columns={[{ title: '试运行', render: (_, task) => <Button type="link" onClick={() => context.emitIntent?.({ type: 'experience.navigate', page: 'templates', taskId: task.taskId })}>{task.title}</Button> }, { title: '采用依据', render: (_, task) => task.templateRef.kind === 'draft-snapshot' ? '固定草稿快照' : task.templateRef.version }, { title: '状态', dataIndex: 'status' }]} />}<Space>{cursor && <Button onClick={() => setCursor(undefined)}>回到首页</Button>}{result.nextCursor && <Button onClick={() => setCursor(result.nextCursor)}>下一页</Button>}</Space></>}</ReadView>
}

interface RerunBasis { manifest: WorkflowManifest; flow: {nodes: Array<{nodeId:string;nodeType?:string;[key:string]:any}>; edges: Array<{from:string;to:string;kind:string;[key:string]:any}>}; goal: string; materials: string[]; textFiles: TaskTrialFile[]; textValues: string[]; files: TaskTrialFile[]; flowRevision: number; requirementRevision: number; results: Array<{id: string; nodeId: string; text: string}> }
export function TrialRerun({ context, input, onCreated }: { context: UiMountContext; input: WorkflowLibraryInput; onCreated(taskId: string): void }) {
  const [nodeId, setNodeId] = useState(input.nodeId ?? ''), [inputs, setInputs] = useState<string[]>([]), [results, setResults] = useState<Record<string, string>>({}), [prepared, setPrepared] = useState<{source:string;manifest:WorkflowManifest;goal:string;materials:string[];textFiles:TaskTrialFile[];files:TaskTrialFile[];restart: TaskTrialRestart}>(), [error, setError] = useState('')
  const query = useRead(context, `trial-rerun:${input.projectId}:${input.taskId}`, async signal => {
    const scope = { projectId: input.projectId, taskId: input.taskId }
    const view = versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.view.get', scope }, signal)), task = record(view.task), requirement = record(view.requirement), flow = record(view.flow)
    if (task.projectId !== input.projectId || task.taskId !== input.taskId || task.purpose !== 'template-trial' || !Number.isSafeInteger(task.flowRevision) || !Number.isSafeInteger(task.requirementRevision) || typeof requirement.goal !== 'string' || !Array.isArray(flow.nodes) || !Array.isArray(flow.edges)) throw new Error('来源试运行依据不完整')
    const template = record(versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.template.get', scope }, signal)).template), manifest = template.manifest as WorkflowManifest, trialBasis = record(template.trialBasis)
    if (!manifest?.id || typeof template.source !== 'string' || !Array.isArray(trialBasis.materials) || trialBasis.materials.some(item => typeof item !== 'string') || trialBasis.files !== undefined && !Array.isArray(trialBasis.files) || trialBasis.materialFiles !== undefined && !Array.isArray(trialBasis.materialFiles)) throw new Error('来源试运行输入快照不完整')
    const textFiles = (trialBasis.materialFiles ?? []) as TaskTrialFile[], textValues = await Promise.all(textFiles.map(file => readTrialText(context, file)))
    const validation = record(await ownerCall(context, 'collaboration-workflow', { action: 'definition.layout', source: template.source, manifest }, signal)).validation as ValidationResult
    if (!validation.valid) throw new Error('来源模板快照校验失败')
    const found: Array<{id:string;nodeId:string;text:string}> = []; let cursor: string | undefined
    for (let page = 0; page < 32; page++) {
      const result = versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'content.list', scope, input: { kind: 'result', limit: 100, ...(cursor ? { cursor } : {}) } }, signal))
      if (!Array.isArray(result.content)) throw new Error('来源成果列表无效')
      for (const raw of result.content) { const item = record(raw); if (item.kind !== 'result' || item.version !== 1 || typeof item.id !== 'string' || typeof item.nodeId !== 'string') throw new Error('来源成果引用无效'); if (found.length >= 100) throw new Error('来源成果超过 100 项，请先整理后重跑'); const full = record(versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'content.get', scope, input: {kind:'result',id:item.id,version:1} }, signal)).content), body = record(full.body); if (full.id !== item.id || full.nodeId !== item.nodeId || typeof body.text !== 'string') throw new Error('来源成果内容无效'); found.push({id:item.id,nodeId:item.nodeId,text:body.text}) }
      if (!result.hasMore) return { manifest, flow, goal: requirement.goal, materials: trialBasis.materials, textFiles, textValues, files: trialBasis.files ?? [], flowRevision: Number(task.flowRevision), requirementRevision: Number(task.requirementRevision), results: found } as RerunBasis
      if (typeof result.nextCursor !== 'string' || result.nextCursor === cursor) throw new Error('来源成果分页无效'); cursor = result.nextCursor
    }
    throw new Error('来源成果超过可读取范围')
  })
  return <ReadView state={query.state} retry={query.reload}>{basis => {
    if (prepared) return <WorkflowTrialForm context={context} input={input} title={`${basis.manifest.title} · 重跑`} types={prepared.manifest.taskTypes} initialGoal={prepared.goal} initialMaterials={prepared.materials} initialTextFiles={prepared.textFiles} initialFiles={prepared.files} restart={prepared.restart} compiled={async () => prepared} onCreated={onCreated} />
    const selected = nodeId || String(basis.flow.nodes[0]?.nodeId ?? '')
    const predecessors = [...new Set(basis.flow.edges.filter(edge => edge.to === selected && ['dependency','conditional'].includes(edge.kind)).map(edge => String(edge.from)))]
    const choices: { value: string; label: string; file?: TaskTrialFile }[] = [
      { value: 'requirement', label: `任务要求：${basis.goal}` },
      ...basis.materials.map((label, index) => ({ value: `material-${index}`, label })),
      ...basis.textValues.map((label, index) => ({ value: `material-file-${index}`, label })),
      ...basis.files.map((file, index) => ({ value: `file-${index}`, label: `附件：${file.name} · 版本 ${file.reference.version}`, file })),
    ]
    const prepare = async () => { try {
      if (!inputs.length) throw new Error('请明确选择要采用的原输入')
      const join = basis.flow.nodes.find(node => node.nodeId === selected)?.join
      if (predecessors.length && (join === 'any' ? !predecessors.some(id => results[id]) : predecessors.some(id => !results[id]))) throw new Error(join === 'any' ? '请至少选择一个前置成果' : '请为每个前置节点明确选择成果')
      const selection = taskRestartSelection(basis.flow, selected), reachable = selection.nodeIds
      const base = definitionOf(basis.manifest), original = workflowExperience(base, '草稿')
      const nodes = basis.flow.nodes.filter(node => reachable.has(String(node.nodeId))).map(node => { const old = original.nodes.find(item => item.id === node.nodeId); if (typeof node.nodeId !== 'string' || typeof node.title !== 'string') throw new Error('来源节点无效'); return { id: node.nodeId, title: node.title, nodeType: old?.nodeType, join:node.join, role: old?.role ?? '任务负责人', instructions: typeof node.instructions === 'string' && node.instructions ? node.instructions : old?.instructions ?? '', inputs: typeof node.inputs === 'string' && node.inputs ? node.inputs : old?.inputs ?? '', outputs: typeof node.outputs === 'string' && node.outputs ? node.outputs : old?.outputs ?? '', completion: typeof node.completion === 'string' && node.completion ? node.completion : old?.completion ?? '', confirmation: typeof node.confirmation === 'string' && node.confirmation ? node.confirmation : old?.confirmation ?? '' } })
      const edges = selection.edges as typeof original.edges
      const source = workflowSource(workflowDefinition(base, { ...original, nodes, edges }))
      const validation = await ownerCall(context, 'collaboration-workflow', { action: 'definition.validate', source }, context.signal) as ValidationResult
      if (!validation.valid) throw new Error('重跑流程不能满足任务分析与依赖合同，请检查来源子图；旧模板须先发布任务分析新版本。')
      const adoptedMaterials = basis.materials.filter((_item, index) => inputs.includes(`material-${index}`))
      const restart = { sourceTaskId: input.taskId!, sourceNodeId: selected, sourceFlowRevision: basis.flowRevision, sourceRequirementRevision: basis.requirementRevision, adoptedInputs: inputs, adoptedResults: predecessors.filter(id => !!results[id]).map(id => ({ nodeId: id, resultId: results[id], version: 1 as const })) }
      setPrepared({ source, manifest: validation.manifest, goal: inputs.includes('requirement') ? basis.goal : '', materials: adoptedMaterials, textFiles: basis.textFiles.filter((_item, index) => inputs.includes(`material-file-${index}`)), files: basis.files.filter((_item, index) => inputs.includes(`file-${index}`)), restart }); setError('')
    } catch (cause) { setError(failureMessage(cause)) } }
    return <div style={s.stack}>{error && <Alert type="error" title={error} />}<label>起始节点<Select aria-label="重跑起始节点" value={selected} options={basis.flow.nodes.map(node => ({ value: String(node.nodeId), label: String(node.title) }))} onChange={value => { setNodeId(value); setResults({}) }} style={{width:'100%'}} /></label><div>明确采用的原输入<Checkbox.Group value={inputs}
      onChange={values => setInputs(choices.filter(item => values.includes(item.value)).map(item => item.value))}>
      {choices.map(({ value, label, file }) => <Space key={value}>
        <Checkbox value={value}>{label}</Checkbox>
        {file && <TrialPreview compact context={context} files={basis.files} file={file} onError={setError} />}
      </Space>)}
    </Checkbox.Group></div>{predecessors.map(id => <label key={id}>前置成果 · {basis.flow.nodes.find(node => node.nodeId === id)?.title ?? id}<Select aria-label={`前置成果 ${id}`} value={results[id]} options={basis.results.filter(item => item.nodeId === id).map(item => ({ value: item.id, label: `${item.text.slice(0, 100)} · ${item.id}` }))} onChange={value => setResults(current => ({...current,[id]:value}))} style={{width:'100%'}} /></label>)}<Button type="primary" onClick={() => { void prepare() }}>采用输入并准备任务分析</Button></div>
  }}</ReadView>
}
