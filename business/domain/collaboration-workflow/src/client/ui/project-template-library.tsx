// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Alert, Button, Empty, Input, Modal, Space, Tag, Tooltip, Typography } from 'antd'
import { FileTextOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { ProjectTemplateFlowSummary, ProjectTemplateRevision, ProjectTemplateSummary, ValidationResult, WorkflowDefinition } from '../../../contracts/contract.js'
import { checkedProjectTemplateDirectory } from '../../../contracts/project-directory.js'
import { mountReact, s } from '@icode-teams/plugin-sdk/ui/workspace'
import { CommandForm } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, ownerCall, ReadView, record, useRead, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import { WorkflowEditor } from '@icode-teams/internal-collab-ui/workflow'
import type { ExperienceWorkflow } from '@icode-teams/plugin-sdk/ui/workspace'
import { definitionOf, newWorkflow, workflowDefinition, workflowExperience } from './workflow-live-model.js'

const flowChipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '2px 8px',
  borderRadius: 6,
  border: '1px solid var(--ui-color-border)',
  background: 'var(--ui-color-surface-sunken)',
  color: 'var(--ui-color-text-secondary)',
  fontSize: 'var(--ui-font-size-caption)',
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
}

const parallelGroupStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 4px',
  borderRadius: 8,
  border: '1px dashed var(--ui-color-border-strong)',
  background: 'var(--ui-color-fill)',
}

function buildFlowLayers(flow: ProjectTemplateFlowSummary): Array<Array<{ id: string; title: string }>> {
  const nodeById = new Map(flow.nodes.map(node => [node.id, node]))
  const inDegree = new Map<string, number>()
  const outgoing = new Map<string, string[]>()
  const rank = new Map<string, number>()
  for (const node of flow.nodes) {
    inDegree.set(node.id, 0)
    outgoing.set(node.id, [])
    rank.set(node.id, 0)
  }
  for (const edge of flow.edges) {
    if ((edge.kind !== 'dependency' && edge.kind !== 'conditional') || edge.from === edge.to) continue
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) continue
    outgoing.get(edge.from)!.push(edge.to)
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1)
  }
  const queue = flow.nodes.filter(node => inDegree.get(node.id) === 0).map(node => node.id)
  const visited = new Set<string>()
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i]!
    visited.add(id)
    const nextRank = (rank.get(id) ?? 0) + 1
    for (const target of outgoing.get(id) ?? []) {
      if (nextRank > (rank.get(target) ?? 0)) rank.set(target, nextRank)
      const remaining = (inDegree.get(target) ?? 0) - 1
      inDegree.set(target, remaining)
      if (remaining === 0) queue.push(target)
    }
  }
  const maxRank = Math.max(0, ...rank.values())
  for (const node of flow.nodes) {
    if (!visited.has(node.id)) rank.set(node.id, maxRank + 1)
  }
  const grouped = new Map<number, Array<{ id: string; title: string }>>()
  for (const node of flow.nodes) {
    const level = rank.get(node.id) ?? 0
    const bucket = grouped.get(level) ?? []
    bucket.push(node)
    grouped.set(level, bucket)
  }
  return [...grouped.entries()].sort((a, b) => a[0] - b[0]).map(([, nodes]) => nodes)
}

function TemplateFlowCell({ flow }: { flow?: ProjectTemplateFlowSummary }) {
  if (!flow || flow.nodes.length === 0) return <Typography.Text type="secondary">—</Typography.Text>
  const layers = buildFlowLayers(flow)
  const titleById = new Map(flow.nodes.map(node => [node.id, node.title]))
  const reworkEdges = flow.edges.filter(edge => edge.kind === 'rework')
  const conditionalEdges = flow.edges.filter(edge => edge.kind === 'conditional')
  const fullPath = layers.map(layer => (layer.length > 1 ? `(${layer.map(n => n.title).join(' ∥ ')})` : layer[0]!.title)).join(' → ')
  const edgeTitle = (edge: ProjectTemplateFlowSummary['edges'][number]) => `${titleById.get(edge.from) ?? edge.from} → ${titleById.get(edge.to) ?? edge.to}`
  const tooltipLines = [
    fullPath,
    ...(reworkEdges.length ? [`返工：${reworkEdges.map(edgeTitle).join('，')}`] : []),
    ...(conditionalEdges.length ? [`条件分支：${conditionalEdges.map(edgeTitle).join('，')}`] : []),
  ]
  const collapsed = layers.length > 4
  const visibleStages: Array<{ kind: 'layer'; key: string; nodes: Array<{ id: string; title: string }> } | { kind: 'more'; key: string; count: number }> = collapsed
    ? [
        ...layers.slice(0, 3).map((nodes, idx) => ({ kind: 'layer' as const, key: `l-${idx}`, nodes })),
        { kind: 'more' as const, key: 'more', count: layers.length - 4 },
        { kind: 'layer' as const, key: `l-${layers.length - 1}`, nodes: layers[layers.length - 1]! },
      ]
    : layers.map((nodes, idx) => ({ kind: 'layer' as const, key: `l-${idx}`, nodes }))

  return (
    <Tooltip title={<div style={{ display: 'grid', gap: 4 }}>{tooltipLines.map((line, index) => <span key={index}>{line}</span>)}</div>}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        {visibleStages.map((stage, index) => (
          <span key={stage.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {index > 0 && <span aria-hidden="true" style={{ color: 'var(--ui-color-disabled)', fontSize: 11, userSelect: 'none' }}>→</span>}
            {stage.kind === 'more' ? (
              <span style={{ ...flowChipStyle, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>+{stage.count}</span>
            ) : stage.nodes.length > 1 ? (
              <span style={parallelGroupStyle}>
                {stage.nodes.map((node, nodeIdx) => (
                  <span key={node.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    {nodeIdx > 0 && <span aria-hidden="true" style={{ color: 'var(--ui-color-disabled)', fontSize: 10, userSelect: 'none' }}>∥</span>}
                    <span style={{ ...flowChipStyle, background: 'var(--ui-color-surface)' }}>{node.title}</span>
                  </span>
                ))}
              </span>
            ) : (
              <span style={flowChipStyle}>{stage.nodes[0]!.title}</span>
            )}
          </span>
        ))}
        {reworkEdges.length > 0 && (
          <Tag style={{ margin: 0, fontSize: 'var(--ui-font-size-eyebrow)', lineHeight: '18px', background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)', borderColor: 'transparent', borderRadius: 6 }}>
            {reworkEdges.length > 1 ? `返工 ×${reworkEdges.length}` : '含返工'}
          </Tag>
        )}
        {conditionalEdges.length > 0 && (
          <Tag style={{ margin: 0, fontSize: 'var(--ui-font-size-eyebrow)', lineHeight: '18px', background: 'var(--ui-color-info-soft)', color: 'var(--ui-color-info)', borderColor: 'transparent', borderRadius: 6 }}>
            {conditionalEdges.length > 1 ? `条件 ×${conditionalEdges.length}` : '含条件'}
          </Tag>
        )}
      </div>
    </Tooltip>
  )
}

export function mountProjectTemplateLibrary(container: HTMLElement, context: UiMountContext) {
  const input = record(context.regionInput)
  if (typeof input.projectId !== 'string' || !input.projectId || typeof input.teamId !== 'string' || !input.teamId) throw new Error('项目模板范围无效')
  const refreshVersion = typeof input.refreshVersion === 'number' ? input.refreshVersion : 0
  const watchExternalChanges = input.watchExternalChanges === true
  return mountReact(container, context, <ProjectTemplateLibrary context={context} projectId={input.projectId} teamId={input.teamId} refreshVersion={refreshVersion} watchExternalChanges={watchExternalChanges} />, { surface: 'inherit' })
}
export function ProjectTemplateLibrary({ context, projectId, teamId, refreshVersion = 0, watchExternalChanges = false }: {context:UiMountContext;projectId:string;teamId:string;refreshVersion?:number;watchExternalChanges?:boolean}) {
  const [selected,setSelected] = useState<string>(), [creating,setCreating] = useState(false), [dirty,setDirty] = useState(false), [discard,setDiscard] = useState(false)
  const editorContext=useMemo(()=>({...context,setDirty(value:boolean){setDirty(value);context.setDirty(value)}}),[context])
  const close=()=>{if(dirty)setDiscard(true);else{setSelected(undefined);setCreating(false)}}
  const query = useRead(context, `project-templates:${projectId}`, async signal => {
    const access = versioned(await ownerCall(context,'project-management',{action:'project.access.resolve',projectId},signal)), permissions = record(access.permissions)
    if (access.subject !== contextIdentity(context).subject || access.projectId !== projectId || access.teamId !== teamId || typeof permissions.manage !== 'boolean') throw new Error('项目模板权限无效')
    if (access.access !== 'member') return {templates:[] as ProjectTemplateSummary[],editable:false,member:false}
    const directory=record(await ownerCall(context,'collaboration-workflow',{action:'project.template.list',projectId,teamId},signal))
    const templates=checkedProjectTemplateDirectory(directory,projectId), management=record(directory.permissions)
    if(typeof management.manage!=='boolean')throw new Error('模板维护权限无效')
    return {templates,editable:management.manage,member:true}
  })
  const lastRefreshVersion = useRef(refreshVersion)
  const lastAutoReloadAt = useRef(0)
  const reloadRef = useRef(query.reload)
  useEffect(() => {
    reloadRef.current = query.reload
  }, [query.reload])
  useEffect(() => {
    if (refreshVersion !== lastRefreshVersion.current) {
      lastRefreshVersion.current = refreshVersion
      lastAutoReloadAt.current = Date.now()
      reloadRef.current()
    }
  }, [refreshVersion])
  useEffect(() => {
    if (creating || selected || !watchExternalChanges) return
    const triggerReload = () => {
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastAutoReloadAt.current < 1500) return
      lastAutoReloadAt.current = now
      reloadRef.current()
    }
    window.addEventListener('focus', triggerReload)
    document.addEventListener('visibilitychange', triggerReload)
    return () => {
      window.removeEventListener('focus', triggerReload)
      document.removeEventListener('visibilitychange', triggerReload)
    }
  }, [creating, selected, watchExternalChanges])
  const tileTones = ['var(--ui-color-primary)', 'var(--ui-color-remote-rose)', 'var(--ui-color-remote-teal)', 'var(--ui-color-remote-amber)', 'var(--ui-color-remote-indigo)']
  return <section aria-label="项目任务模板" style={s.stack}>
    <ReadView state={query.state} retry={query.reload}>{data => <>
      <header style={{ ...s.row, justifyContent: 'space-between', padding: '0 2px' }}>
        <Space size={8}>
          <Typography.Title level={4} style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>任务模板</Typography.Title>
          <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 22, height: 20, padding: '0 7px', borderRadius: 999, background: 'var(--ui-color-fill)', color: 'var(--ui-color-text-secondary)', fontSize: 11.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{data.templates.length}</span>
        </Space>
        <Space size={8}>
          <Tooltip title="刷新"><Button aria-label="刷新" icon={<ReloadOutlined aria-hidden="true" />} onClick={query.reload} /></Tooltip>
          {data.editable && <Button type="primary" icon={<PlusOutlined aria-hidden="true" />} onClick={()=>{setSelected(undefined);setCreating(true)}}>新建模板</Button>}
        </Space>
      </header>
      {!data.member ? (
        <div style={{ background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)', padding: '40px 24px' }}>
          <Empty description="仅项目成员可查看模板目录" />
        </div>
      ) : data.templates.length === 0 ? (
        <div style={{ background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)', padding: '40px 24px' }}>
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无任务模板" />
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 320px), 1fr))', gap: 14, minWidth: 0 }}>
          {data.templates.map((item, idx) => {
            const tone = tileTones[idx % tileTones.length]!
            const stageCount = item.flow?.nodes.length ?? 0
            return (
              <article
                key={item.id}
                style={{
                  background: 'var(--ui-color-surface)',
                  border: 'var(--ui-border-block)',
                  borderRadius: 'var(--ui-radius-card)',
                  boxShadow: 'var(--ui-shadow-block)',
                  padding: '16px 18px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 14,
                  minWidth: 0,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, minWidth: 0 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <span
                      aria-hidden="true"
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: 9,
                        display: 'inline-grid',
                        placeItems: 'center',
                        flex: 'none',
                        color: tone,
                        background: `color-mix(in srgb, ${tone} 13%, transparent)`,
                        border: `1px solid color-mix(in srgb, ${tone} 22%, transparent)`,
                        fontSize: 15,
                      }}
                    >
                      <FileTextOutlined />
                    </span>
                    <Button
                      type="link"
                      style={{ paddingInline: 0, height: 'auto', fontSize: 15, fontWeight: 650, color: 'var(--ui-color-text)' }}
                      onClick={() => { setCreating(false); setSelected(item.id) }}
                    >
                      {item.title}
                    </Button>
                  </span>
                  {item.isDefault ? (
                    <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent', borderRadius: 999, padding: '0 9px', fontSize: 11.5, fontWeight: 600 }}>默认</Tag>
                  ) : null}
                </div>
                <div style={{ flex: 1 }}>
                  <TemplateFlowCell flow={item.flow} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 10, borderTop: '1px solid var(--ui-color-divider)', fontSize: 12, color: 'var(--ui-color-muted)' }}>
                  <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {stageCount > 0 ? `${stageCount} 个阶段 · ` : ''}修订 v{item.latestRevision}
                  </span>
                  <Space size={6}>
                    {!item.isDefault && data.editable && (
                      <CommandForm context={context} principal={contextIdentity(context).subject} scope={`template-default:${projectId}:${item.id}`} label="设为默认" buttonType="text" buttonSize="small" onSaved={query.reload} send={async(_data,operationId,signal)=>ownerCall(context,'collaboration-workflow',{action:'project.template.set-default',projectId,teamId,templateId:item.id,operationId},signal)}>{null}</CommandForm>
                    )}
                    <Button type="link" size="small" style={{ paddingInline: 0, height: 'auto', fontSize: 12.5, fontWeight: 550 }} onClick={() => { setCreating(false); setSelected(item.id) }}>
                      {data.editable ? '编辑模板' : '查看模板'}
                    </Button>
                  </Space>
                </div>
              </article>
            )
          })}
        </div>
      )}
      <Modal title={creating?'新建项目模板':data.templates.find(item=>item.id===selected)?.title ?? '项目模板'} open={creating||!!selected} onCancel={close} footer={null} width={1100} destroyOnHidden>
        {(creating||selected) && <TemplateRead key={`${projectId}:${selected ?? 'new'}`} context={editorContext} projectId={projectId} teamId={teamId} templateId={selected} editable={data.editable} saved={()=>{setSelected(undefined);setCreating(false);context.setDirty(false);query.reload()}} />}
      </Modal>
      <Modal title="放弃未发布修改？" open={discard} onCancel={()=>setDiscard(false)} onOk={()=>{setDiscard(false);setSelected(undefined);setCreating(false)}} okText="放弃修改" cancelText="继续编辑"/>
    </>}</ReadView>
  </section>
}
function TemplateRead({context,projectId,teamId,templateId,editable,saved}:{context:UiMountContext;projectId:string;teamId:string;templateId?:string;editable:boolean;saved():void}) {
  const query = useRead(context, `project-template:${projectId}:${templateId ?? 'new'}`, async signal => {
    if (!templateId) return undefined
    const value = versioned(await ownerCall(context,'collaboration-workflow',{action:'project.template.read',projectId,teamId,templateId},signal)) as unknown as ProjectTemplateRevision
    if (value.projectId !== projectId || value.id !== templateId || value.deletedAt !== null) throw new Error('模板已变化，请重新读取')
    return value
  })
  return <ReadView state={query.state} retry={query.reload}>{revision=><TemplateEditor context={context} projectId={projectId} teamId={teamId} revision={revision} editable={editable} saved={saved}/>}</ReadView>
}
function TemplateEditor({context,projectId,teamId,revision,editable,saved}:{context:UiMountContext;projectId:string;teamId:string;revision?:ProjectTemplateRevision;editable:boolean;saved():void}) {
  const [source,setSource]=useState(()=>revision?.source ?? JSON.stringify(newWorkflow(`template-${crypto.randomUUID()}`),null,2)), [dirty,setDirty]=useState(false)
  const [canvas,setCanvas]=useState<ExperienceWorkflow>(),base=useRef<WorkflowDefinition|undefined>(undefined)
  const checked=useRead(context,`project-template-validation:${source}`,async signal=>ownerCall(context,'collaboration-workflow',{action:'definition.validate',source},signal) as Promise<ValidationResult>)
  const validation=checked.state.status==='ready'?checked.state.value:undefined
  useEffect(()=>{if(validation?.valid){base.current=definitionOf(validation.manifest);setCanvas(previous=>previous ?? workflowExperience(validation.manifest,String(revision?.revision ?? 0)))}},[validation,revision?.revision])
  useEffect(()=>{context.setDirty(dirty);return()=>context.setDirty(false)},[context,dirty])
  const preview=<>
    {checked.state.status!=='ready'&&<ReadView state={checked.state} retry={checked.reload}>{()=>null}</ReadView>}
    {validation?.valid===false&&<Alert type="error" title="模板定义无效" description={validation.diagnostics.map(item=>item.message).join('；')}/>}
    {canvas&&<WorkflowEditor value={canvas} structured hideTaskTypes readonly={!editable} errors={[]} onChange={value=>{
      if(!base.current)throw new Error('模板定义尚未读取')
      setCanvas(value);setSource(JSON.stringify(workflowDefinition(base.current,value),null,2));setDirty(true)
    }}/>}
  </>

  return <div style={s.stack}>
    <Tag>{revision ? `修订 ${revision.revision}` : '尚未发布'}</Tag>
    {editable ? <CommandForm context={context} principal={contextIdentity(context).subject} scope={`project-template-publish:${projectId}:${revision?.id ?? 'new'}:${revision?.revision ?? 0}`} label="发布模板" canSubmit={validation?.valid===true} onSaved={saved} send={async(_data,operationId,signal)=>{
      if(!validation?.valid) throw new Error('请先修正模板定义')
      if(revision && validation.manifest.id!==revision.id) throw new Error('不能修改已有模板标识')
      return ownerCall(context,'collaboration-workflow',{action:'project.template.publish',projectId,teamId,source,expectedRevision:revision?.revision ?? 0,operationId},signal)
    }}>
      <Input.TextArea aria-label="模板定义" value={source} rows={12} style={{fontFamily:'monospace'}} onChange={event=>{setSource(event.target.value);setCanvas(undefined);setDirty(true)}}/>
      {preview}
    </CommandForm> : preview}
    {editable && revision && !revision.isDefault && <CommandForm context={context} principal={contextIdentity(context).subject} scope={`project-template-delete:${projectId}:${revision.id}:${revision.revision}`} label="删除模板" buttonType="default" danger canSubmit={!dirty} onSaved={saved} send={async(_data,operationId,signal)=>ownerCall(context,'collaboration-workflow',{action:'project.template.delete',projectId,teamId,templateId:revision.id,expectedRevision:revision.revision,operationId},signal)}>{null}</CommandForm>}
    {dirty && <Button onClick={()=>{setSource(revision?.source ?? JSON.stringify(newWorkflow(`template-${crypto.randomUUID()}`),null,2));setCanvas(undefined);setDirty(false)}}>放弃修改</Button>}
  </div>
}
