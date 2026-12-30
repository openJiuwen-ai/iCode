// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState } from 'react'
import { ArrowUpOutlined } from '@ant-design/icons'
import { WorkflowNodeAdvanced, WorkflowNodeDetails, workflowNodeStyles } from './workflow-node-details.js'
import { Alert, Button, Descriptions, Input, Modal, Select, Tabs, Typography } from 'antd'
import type { ExperienceWorkflow, ExperienceWorkflowEdge } from '@icode-teams/plugin-sdk/ui/workspace'
import { WorkflowCanvas } from './workflow-canvas.js'
import { s } from '@icode-teams/plugin-sdk/ui/workspace'
export const nodeStandardFields = [['inputs', '输入依据'], ['outputs', '预期交付'], ['completion', '完成条件'], ['confirmation', '确认要求']] as const
export const relationshipNames = { dependency: '硬依赖 · 前置完成条件', information: '信息 · 依据关系', conditional: '条件 · 满足输出条件后开展', rework: '返工 · 补充工作' }
export function WorkflowEditor({ value, onChange, errors, readonly = false, comparison, structured = false, hideTaskTypes = false, onValidityChange, workspace = false, initialNodeId, onNodeSelection, onOpenDefinition }: { value: ExperienceWorkflow; onChange(value: ExperienceWorkflow): void; errors: string[]; readonly?: boolean; comparison?: ExperienceWorkflow; structured?: boolean; hideTaskTypes?: boolean; onValidityChange?(valid: boolean): void; workspace?: boolean; initialNodeId?:string; onNodeSelection?(id:string):void; onOpenDefinition?():void }) {
  const [selected, setSelected] = useState(value.nodes.some(node => node.id === initialNodeId) ? initialNodeId! : value.nodes[0]?.id ?? ''), [selectedEdge, setSelectedEdge] = useState<number>(), [deleting, setDeleting] = useState(false)
  const [tab, setTab] = useState('selection'), [fullDetails, setFullDetails] = useState(false)
  const [conditionValid, setConditionValid] = useState(true)
  useEffect(() => { onValidityChange?.(conditionValid) }, [conditionValid, onValidityChange])
  const patch = (change: Partial<ExperienceWorkflow>) => { if (!readonly) onChange({ ...value, ...change }) }
  const removed = comparison?.nodes.filter(item => !value.nodes.some(current => current.id === item.id)) ?? []
  const activeSelected = value.nodes.some(item => item.id === selected) || removed.some(item => item.id === selected)
    ? selected
    : selected === '' && comparison ? '' : value.nodes[0]?.id ?? ''
  const removedEdges = comparison?.edges.filter(item => !value.edges.some(current => current.from === item.from && current.to === item.to && current.kind === item.kind)) ?? []
  const canvasEdges = [...value.edges, ...removedEdges]
  const activeSelectedEdge = selectedEdge !== undefined && selectedEdge < canvasEdges.length ? selectedEdge : undefined
  const node = value.nodes.find(item => item.id === activeSelected), edge = activeSelectedEdge === undefined ? undefined : value.edges[activeSelectedEdge]
  const changeNode = (change: Record<string, string>) => patch({ nodes: value.nodes.map(item => item.id === activeSelected ? { ...item, ...change } : item) })
  const changeEdge = (change: Partial<ExperienceWorkflowEdge>) => patch({ edges: value.edges.map((item, at) => at === activeSelectedEdge ? { ...item, ...change } : item) })
  const nodes = [...value.nodes.map(item => { const previous = comparison?.nodes.find(old => old.id === item.id); return { id: item.id, title: item.title, subtitle: item.role, diff: comparison ? !previous ? '新增' as const : JSON.stringify(previous) !== JSON.stringify(item) ? '修改' as const : undefined : undefined } }), ...removed.map(item => ({ id: item.id, title: item.title, subtitle: item.role, diff: '删除' as const }))]
  const edgeDiffs = [...value.edges.map(item => comparison && !comparison.edges.some(old => old.from === item.from && old.to === item.to && old.kind === item.kind) ? '新增' as const : undefined), ...removedEdges.map(() => '删除' as const)]
  const affected = value.edges.filter(item => item.from === activeSelected || item.to === activeSelected)
  return <div className={workspace ? 'workflow-editor-workspace' : undefined} style={workspace ? { display:'flex', flexDirection:'column', flex:'1 1 auto', minHeight:0, minWidth:0 } : undefined}>
    {!readonly && <div style={{ ...s.row, padding: 12, borderBottom: '1px solid var(--ui-color-border)' }}>
      <Button onClick={() => { const id = `node-${crypto.randomUUID().slice(0, 8)}`; patch({ nodes: [...value.nodes, { id, title: '新增工作', role: '任务负责人', instructions: '补充作业要求和完成标准。' }] }); setSelected(id); onNodeSelection?.(id); setSelectedEdge(undefined); setTab('selection') }}>添加节点</Button>
      <Button disabled={value.nodes.length < 2} onClick={() => { const from = node?.id ?? value.nodes[0]!.id, to = value.nodes.find(item => item.id !== from)!.id; setSelectedEdge(value.edges.length); patch({ edges: [...value.edges, { from, to, kind: 'dependency' }] }); setTab('selection') }}>添加关系</Button>
      <Button danger disabled={!node && !edge} onClick={() => edge ? patch({ edges: value.edges.filter((_, at) => at !== activeSelectedEdge) }) : setDeleting(true)}>{edge ? '删除关系' : '删除节点'}</Button>
      <Button onClick={() => setTab('definition')}>{workspace ? '编辑模板信息' : '模板定义'}</Button>
    </div>}
    {workspace && <style>{workflowNodeStyles}</style>}
    <WorkflowCanvas template={workspace} nodes={nodes} edges={canvasEdges} edgeDiffs={edgeDiffs} selected={activeSelected} selectedEdge={activeSelectedEdge} onSelect={id => { setSelected(id); onNodeSelection?.(id); setSelectedEdge(undefined); setTab('selection') }} onSelectEdge={index => { setSelectedEdge(index); setTab('selection') }} stretch={workspace} />
    <div style={{ padding: '0 20px 20px', background: workspace ? 'var(--ui-color-surface)' : 'var(--ui-color-surface-sunken)', ...(workspace ? { flex:'1 1 auto', minHeight:170, overflow:'auto' } : {}) }}>
      {errors.length > 0 && <Alert type="error" title="定义需调整" description={errors.map(error => <div key={error}><Button type="link" style={{ padding: 0, height: 'auto', whiteSpace: 'normal', textAlign: 'left' }} onClick={() => {
        const relation = value.edges.findIndex(item => error.includes(`${item.from} → ${item.to}`))
        if (relation >= 0) setSelectedEdge(relation)
        else { const invalid = value.nodes.find(item => error.includes(item.id)); if (invalid) { setSelected(invalid.id); setSelectedEdge(undefined) } else setTab('definition') }
      }}>{error}</Button></div>)} style={{ marginBottom: 12 }} />}
      {workspace ? <div className="workflow-node-heading"><h3>{tab === 'definition' ? '流程设置' : edge ? '关系详情' : node?.title ?? '选择节点'}</h3>{tab === 'definition' ? <Button type="text" onClick={() => setTab('selection')}>返回节点</Button> : node && !edge && <Button type="link" onClick={() => setFullDetails(true)}>完整详情 <ArrowUpOutlined rotate={45} /></Button>}</div> : <Tabs tabBarStyle={{ height: 52, marginBottom: 16 }} activeKey={tab} onChange={setTab} items={[{ key: 'selection', label: edge ? '关系详情' : '节点详情' }, { key: 'definition', label: '定义与展开规则' }]} />}
      {tab === 'definition' ? <div style={s.stack}>
        <label>模板名称<Input aria-label="模板名称" readOnly={readonly} value={value.title} onChange={event => patch({ title: event.target.value })} /></label>
        {!hideTaskTypes && <label>{structured ? '适用任务类型键' : '适用类型'}<Input aria-label={structured ? '适用任务类型键' : '适用类型'} readOnly={readonly} value={value.taskTypes.join('、')} onChange={event => patch({ taskTypes: event.target.value.split(/[、,，]/).map(item => item.trim()).filter(Boolean) })} /></label>}
        {workspace && onOpenDefinition && <Button onClick={onOpenDefinition}>完整定义与高级配置</Button>}
        {!structured && <label>业务规则与展开约束<Input.TextArea aria-label="业务规则" readOnly={readonly} rows={4} value={value.description} onChange={event => patch({ description: event.target.value })} /></label>}
      </div> : edge && workspace && readonly ? <Descriptions column={1} items={[{key:'from',label:'起点',children:value.nodes.find(node=>node.id===edge.from)?.title ?? edge.from},{key:'to',label:'终点',children:value.nodes.find(node=>node.id===edge.to)?.title ?? edge.to},{key:'kind',label:'关系类型',children:relationshipNames[edge.kind]},...(edge.condition ? [{key:'condition',label:'条件',children:`${edge.condition.nodeId}.${edge.condition.output} = ${JSON.stringify(edge.condition.equals)}`}] : [])]} /> : edge ? <div style={s.stack}>
        <label>起点<Select aria-label={`关系 ${activeSelectedEdge! + 1} 起点`} disabled={readonly} style={{ width: '100%' }} value={edge.from} options={value.nodes.map(item => ({ value: item.id, label: `${item.title} · ${item.id}` }))} onChange={from => changeEdge({ from, ...(edge.condition ? { condition: { ...edge.condition, nodeId: from } } : {}) })} /></label>
        <label>终点<Select aria-label={`关系 ${activeSelectedEdge! + 1} 终点`} disabled={readonly} style={{ width: '100%' }} value={edge.to} options={value.nodes.map(item => ({ value: item.id, label: `${item.title} · ${item.id}` }))} onChange={to => changeEdge({ to })} /></label>
        <label>关系类型<Select aria-label={`关系 ${activeSelectedEdge! + 1} 类型`} disabled={readonly} style={{ width: '100%' }} value={edge.kind} options={Object.entries(relationshipNames).map(([key, label]) => ({ value: key, label }))} onChange={kind => changeEdge({ kind, condition: ['conditional', 'rework'].includes(kind) ? edge.condition ?? { nodeId: edge.from, output: '', equals: null } : undefined })} /></label>
        {['conditional', 'rework'].includes(edge.kind) && <><label>条件输出字段<Input aria-label="条件输出字段" readOnly={readonly} value={edge.condition?.output ?? ''} onChange={event => changeEdge({ condition: { nodeId: edge.from, output: event.target.value, equals: edge.condition?.equals ?? null } })} /></label><label>等于（JSON 值）<ConditionValue key={`${activeSelectedEdge}:${edge.from}:${edge.kind}`} readonly={readonly} onValidityChange={setConditionValid} value={edge.condition?.equals ?? null} onChange={equals => changeEdge({ condition: { nodeId: edge.from, output: edge.condition?.output ?? '', equals } })} /></label></>}
      </div> : node && workspace ? <div key={node.id}><WorkflowNodeDetails node={node} readonly={readonly} structured={structured} onChange={changeNode} /><details className="workflow-node-advanced"><summary>高级设置</summary><WorkflowNodeAdvanced node={node} includeInstructions={false} readonly={readonly} onChange={changeNode}>{onOpenDefinition && <Button style={{ justifySelf:'start' }} onClick={onOpenDefinition}>输入绑定与完整定义</Button>}</WorkflowNodeAdvanced></details></div> : node ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,280px),1fr))', gap: 16, padding: 16, border: '1px solid var(--ui-color-border)', borderRadius: 7, background: 'var(--ui-color-surface)' }}>
        <Descriptions style={{ gridColumn: '1/-1' }} size="small" items={[{ key: 'id', label: '稳定编号', children: node.id }]} />
        <label>节点名称<Input aria-label="节点名称" readOnly={readonly} value={node.title} onChange={event => changeNode({ title: event.target.value })} /></label>
        <label>负责角色<Input aria-label="负责角色" readOnly={readonly} value={node.role} onChange={event => changeNode({ role: event.target.value })} /></label>
        <label>作业要求<Input.TextArea aria-label="作业要求" readOnly={readonly} rows={2} value={node.instructions} onChange={event => changeNode({ instructions: event.target.value })} /></label>
        {nodeStandardFields.map(([field, label]) => <label key={field}>{label}{structured && ['inputs', 'outputs'].includes(field) ? '（字段定义 JSON）' : ''}<Input.TextArea aria-label={label} readOnly={readonly} rows={2} value={node[field] ?? ''} onChange={event => changeNode({ [field]: event.target.value })} /></label>)}
      </div> : <Typography.Text type="secondary">{activeSelectedEdge !== undefined && activeSelectedEdge >= value.edges.length ? '此关系将在应用修改稿后删除；放弃修改可保留。' : removed.some(item => item.id === activeSelected) ? '此节点将在应用修改稿后删除；放弃修改可保留。' : '选择画布上的节点或关系。'}</Typography.Text>}
    </div>
    {workspace && node && <Modal title={`${node.title} · 完整详情`} open={fullDetails} footer={null} width={900} onCancel={() => setFullDetails(false)} destroyOnHidden><WorkflowNodeDetails node={node} readonly={readonly} structured={structured} full onChange={changeNode} /><WorkflowNodeAdvanced node={node} includeInstructions={false} readonly={readonly} onChange={changeNode}>{onOpenDefinition && <Button onClick={onOpenDefinition}>输入绑定与完整定义</Button>}</WorkflowNodeAdvanced></Modal>}
    <Modal title="删除节点及关联关系" open={deleting} onCancel={() => setDeleting(false)} okText="确认删除" okButtonProps={{ danger: true }} onOk={() => { patch({ nodes: value.nodes.filter(item => item.id !== activeSelected), edges: value.edges.filter(item => item.from !== activeSelected && item.to !== activeSelected) }); setSelected(''); setDeleting(false) }}>
      <p>删除「{node?.title}」及 {affected.length} 条关联关系。已发布版本、试运行快照及成果仍保留。</p>{affected.map((item, index) => <div key={index}>{item.from} → {item.to} · {relationshipNames[item.kind]}</div>)}
    </Modal>
  </div>
}

function ConditionValue({ value, readonly, onChange, onValidityChange }: { value: NonNullable<ExperienceWorkflowEdge['condition']>['equals']; readonly: boolean; onValidityChange(valid: boolean): void; onChange(value: NonNullable<ExperienceWorkflowEdge['condition']>['equals']): void }) {
  const [text, setText] = useState(JSON.stringify(value)), [error, setError] = useState('')
  useEffect(() => { onValidityChange(!error); return () => onValidityChange(true) }, [error, onValidityChange])
  return <><Input aria-label="条件 JSON 值" readOnly={readonly} value={text} onChange={event => { setText(event.target.value); try { const parsed = JSON.parse(event.target.value); onChange(parsed); setError('') } catch { setError('请输入合法 JSON；当前文字尚未应用。') } }} />{error && <Alert type="error" title={error} />}</>
}
