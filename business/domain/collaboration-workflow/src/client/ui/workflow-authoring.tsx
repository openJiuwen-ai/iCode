// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Empty, Input, Select, Space, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { WorkflowLibraryInput } from '@icode-teams/plugin-sdk/ui/workspace'
import type { WorkflowAuthoring, WorkflowAuthoringBasis, WorkflowAuthoringWorkCommand, WorkflowAuthoringWorkResult, WorkflowDraft } from '../../../contracts/authoring.js'
import { contextIdentity, ownerCall, record } from '@icode-teams/plugin-sdk/ui/workspace'
import { s } from '@icode-teams/plugin-sdk/ui/workspace'
import type { WorkLaunchInstance, WorkLaunchIntent } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

interface Options { directory: WorkLaunchIntent['directory']; root: string; instance: WorkLaunchInstance; configuration: WorkLaunchIntent['configuration'] }
interface Pending { command: Extract<WorkflowAuthoringWorkCommand, { action: 'authoring.work.prepare' }>; startAttempted: boolean }
interface History { requestId: string; createdAt: string; instruction: string; draftRevision: number }
export function WorkflowAuthoringPanel({ context, input, templateId, basis, onApply, shared=false, readonly=false }: { context: UiMountContext; input: WorkflowLibraryInput; templateId: string; basis(): Promise<WorkflowAuthoringBasis>; onApply(draft: WorkflowDraft, basis: WorkflowAuthoringBasis, record:WorkflowAuthoring): void|Promise<void>; shared?:boolean; readonly?:boolean }) {
  const identity = contextIdentity(context)
  const activeKey = `${shared?'shared-':''}workflow-authoring-active:${identity.serviceBindingId}:${identity.subject}:${input.projectId}`
  const storageKey = `${shared?'shared-':''}workflow-authoring:${identity.serviceBindingId}:${identity.subject}:${input.projectId}:${templateId}`
  const [pending, setPending] = useState<Pending | undefined>(() => { const value = sessionStorage.getItem(storageKey); return value ? JSON.parse(value) as Pending : undefined })
  const [options, setOptions] = useState<Options>(), [instruction, setInstruction] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [work, setWork] = useState<WorkflowAuthoringWorkResult>(), [authoring, setAuthoring] = useState<WorkflowAuthoring>(), [history, setHistory] = useState<History[]>([]), [selected, setSelected] = useState(pending?.command.requestId)
  const scope = useMemo(() => ({ projectId: input.projectId, teamId: input.teamId }), [input.projectId, input.teamId])
  const lifetime=useRef<AbortController|null>(null)
  useLayoutEffect(()=>{const controller=new AbortController();lifetime.current=controller;return()=>controller.abort()},[context.signal,input.projectId,templateId])
  const call = useCallback(async (command:unknown) => {const value=record(command),signal=AbortSignal.any([context.signal,lifetime.current!.signal]);const result=await ownerCall(context,'collaboration-workflow',shared?{...value,action:`shared.${value.action}`}:command,signal);signal.throwIfAborted();return result},[context,shared])
  const save = (value: Pending) => { sessionStorage.setItem(storageKey, JSON.stringify(value)); sessionStorage.setItem(activeKey, JSON.stringify({ requestId: value.command.requestId, templateId })); setPending(value); setSelected(value.command.requestId) }
  const run = async (body: () => Promise<void>) => { const signal=AbortSignal.any([context.signal,lifetime.current!.signal]);setBusy(true); setError(''); try { await body() } catch (caught) { if (!signal.aborted) setError(failureMessage(caught)) } finally { if(!signal.aborted)setBusy(false) } }
  const load = useCallback(async () => {
    const result = record(await call({ action: 'authoring.list', ...scope, templateId }))
    if (!Array.isArray(result.requests)) throw new Error('生成请求列表无效')
    setHistory(result.requests as History[])
    if(!readonly)setOptions(await call({ action: 'authoring.work.options', ...scope }) as Options)
  }, [call, scope, templateId, readonly])
  useEffect(() => { let active = true; void load().catch(caught => { if (active) setError(failureMessage(caught)) }); return () => { active = false } }, [load])
  const refresh = async (requestId: string) => {
    const value = await call({ action: 'authoring.get', ...scope, requestId }) as WorkflowAuthoring
    if (value.createdBy !== identity.subject || value.projectId !== input.projectId || value.requestId !== requestId || value.basis.manifest.id !== templateId || shared !== ('kind' in value.basis && value.basis.kind === 'shared')) throw new Error('生成稿与当前项目或模板不一致')
    setAuthoring(value)
    if (pending?.command.requestId === requestId) setWork(await call({ action: 'authoring.work.get', ...scope, requestId }) as WorkflowAuthoringWorkResult)
  }
  const prepare = async () => {
    if (!options || !pending && !instruction.trim()) throw new Error('请填写生成要求并确认项目目录与 iCode 配置')
    const value = pending ?? { command: { action: 'authoring.work.prepare' as const, ...scope, requestId: crypto.randomUUID(), instruction: instruction.trim(), basis: await basis(), directory: options.directory, owner: options.instance.owner, configuration: options.configuration }, startAttempted: false }
    save(value)
    const result = await call(value.command) as WorkflowAuthoringWorkResult
    setWork(result); setAuthoring(result.authoring)
  }
  const start = async () => {
    const persisted = sessionStorage.getItem(storageKey)
    if (!pending || !work || !persisted) throw new Error('请先准备固定生成请求')
    const current = JSON.parse(persisted) as Pending
    if (current.command.requestId !== pending.command.requestId || current.startAttempted || work.receipt.launch !== 'not-started') throw new Error('该请求已经尝试启动，请核对原请求')
    save({ ...pending, startAttempted: true })
    const result = await call({ action: 'authoring.work.start', ...scope, requestId: pending.command.requestId }) as WorkflowAuthoringWorkResult
    setWork(result); setAuthoring(result.authoring)
  }
  const reconcile = async () => {
    if (!pending) return
    const current = await call({ action: 'authoring.work.get', ...scope, requestId: pending.command.requestId }) as WorkflowAuthoringWorkResult
    if (current.receipt.requestId !== pending.command.requestId) throw new Error('启动回执与当前生成请求不一致')
    const receipt = current.receipt
    if (receipt.launch === 'not-started' && !receipt.native && !receipt.nativePreparation && !receipt.handoff && receipt.association.status === 'not-recorded') {
      setWork(current); setAuthoring(current.authoring); save({ ...pending, startAttempted: false })
      return
    }
    const result = await call({ action: 'authoring.work.reconcile', ...scope, requestId: pending.command.requestId }) as WorkflowAuthoringWorkResult
    setWork(result); setAuthoring(result.authoring)
  }
  return <div style={s.stack}>
    {error && <Alert type="error" title={error} />}
    {options && <Space wrap><Tag>{options.instance.name}</Tag><Typography.Text code>{options.root}</Typography.Text><Typography.Text>{options.configuration.role} · {options.configuration.model}</Typography.Text></Space>}
    {!readonly&&<><Input.TextArea aria-label="iCode 模板生成要求" rows={4} value={pending ? pending.command.instruction : instruction} disabled={busy || !!pending} onChange={event => setInstruction(event.target.value)} placeholder="描述需要创建或调整的流程、输入输出和确认标准" />
    <Space wrap>
      <Button loading={busy} disabled={!options || !!pending && !!work} onClick={() => { void run(prepare) }}>{pending ? '核对并重试原准备' : '准备 iCode 生成'}</Button>
      <Button type="primary" aria-label="启动当前请求" loading={busy} disabled={!work || work.receipt.preparation === 'blocked' || work.receipt.launch !== 'not-started' || !!pending?.startAttempted} onClick={() => { void run(start) }}>启动当前请求</Button>
      <Button disabled={busy || !pending} onClick={() => { void run(reconcile) }}>核对启动状态</Button>
    </Space>
    </>}{work && <Space wrap><Tag>准备：{{ blocked: '受阻', ready: '已准备', 'verification-required': '待核验' }[work.receipt.preparation]}</Tag><Tag>启动：{{ 'not-started': '未启动', unknown: '结果待核对', confirmed: '已观察到会话', failed: '失败' }[work.receipt.launch]}</Tag><Tag>资料：{{ 'not-staged': '未送达', unknown: '送达待核对', 'composer-staged': '已放入输入框', 'hook-entry-returned': '已返回读取入口' }[work.receipt.materials.delivery]}</Tag></Space>}
    {work?.receipt.handoff && <Alert type="info" title={work.receipt.handoff.message} description={work.receipt.handoff.instructions} />}
    {work?.receipt.diagnostics.map((item, index) => <Alert key={index} type={item.severity === 'info' ? 'info' : 'warning'} title={item.message} />)}
    <Space wrap><Select aria-label="模板生成请求" placeholder="最近 50 次生成请求" value={selected} style={{ minWidth: 260 }} options={history.map(item => ({ value: item.requestId, label: `${item.createdAt.slice(0, 16)} · ${item.instruction.slice(0, 30)} · 草稿 ${item.draftRevision}` }))} onChange={value => { setSelected(value); setAuthoring(undefined); setWork(undefined) }} /><Button disabled={busy || !selected} onClick={() => { void run(() => refresh(selected!)) }}>读取返回草稿</Button><Button disabled={busy} onClick={() => { void run(load) }}>刷新请求</Button></Space>
    {authoring?.draft ? <Space wrap><Tag>已返回草稿 v{authoring.draft.revision}</Tag><Typography.Text>{authoring.draft.manifest.title}</Typography.Text><Button disabled={busy} onClick={() => {void run(async()=>{await onApply(authoring.draft!,authoring.basis,authoring)})}}>载入画布审阅</Button></Space> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无返回草稿" />}
    {!readonly&&pending && <Button disabled={busy || !authoring?.draft && work?.receipt.preparation !== 'blocked' && work?.receipt.launch !== 'failed'} onClick={() => { sessionStorage.removeItem(storageKey); sessionStorage.removeItem(activeKey); setPending(undefined); setWork(undefined); setAuthoring(undefined); setSelected(undefined); setInstruction('') }}>开始另一份生成请求</Button>}
  </div>
}
