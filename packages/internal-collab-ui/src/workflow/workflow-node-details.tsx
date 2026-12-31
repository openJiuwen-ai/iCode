// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useMemo, useState, type ReactNode } from 'react'
import { Alert, Input, Tag, Tooltip, Typography } from 'antd'
import { CheckCircleOutlined, FileDoneOutlined, InboxOutlined, ProfileOutlined } from '@ant-design/icons'
import type { ExperienceWorkflow } from '@icode-teams/plugin-sdk/ui/workspace'
import type { WorkflowNodeStandard } from '../experience-trial-contract.js'

type Node = ExperienceWorkflow['nodes'][number]

export function effectiveWorkflowNode(node: Node, standard?: WorkflowNodeStandard) {
  const structuredInputs = !node.inputs?.trim() && !!standard
  const structuredOutputs = !node.outputs?.trim() && !!standard
  return { node: { ...node,
    instructions: node.instructions.trim() ? node.instructions : standard?.guidance.join('\n') ?? '',
    completion: node.completion?.trim() ? node.completion : standard?.completion.join('\n') ?? '',
    confirmation: node.confirmation?.trim() ? node.confirmation : standard?.confirmation.join('\n') ?? '',
    inputs: structuredInputs ? JSON.stringify(standard.inputs) : node.inputs,
    outputs: structuredOutputs ? JSON.stringify(standard.outputs) : node.outputs,
  }, structuredInputs, structuredOutputs }
}

export const workflowNodeStyles = `
.workflow-node-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 0 14px;border-bottom:1px solid var(--ui-color-border);margin-bottom:18px}
.workflow-node-heading h3{margin:0;font-size:var(--ui-font-size-h2);line-height:1.4;overflow-wrap:anywhere}
.workflow-node-groups{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:28px}
.workflow-node-column{display:flex;flex-direction:column;gap:20px;min-width:0}
.workflow-node-field{min-width:0}
.workflow-node-field h4{display:flex;align-items:center;gap:9px;margin:0 0 9px;font-size:var(--ui-font-size-h3);font-weight:600}
.workflow-node-body{padding:12px 16px;border-radius:8px;background:var(--ui-color-surface-sunken);min-height:48px;box-sizing:border-box;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere}
.workflow-node-requirements .workflow-node-column{gap:var(--ui-space-3)}
.workflow-node-requirements .workflow-node-field h4{font-size:var(--ui-font-size-body);gap:var(--ui-space-1);margin-bottom:var(--ui-space-1)}
.workflow-node-requirements .workflow-node-body{padding:0;min-height:0;border-radius:0;background:transparent}
.workflow-node-chips{display:flex;align-items:center;gap:8px;flex-wrap:wrap;white-space:normal}
.workflow-node-chips .ant-tag{margin:0;padding:3px 10px;font-size:inherit;white-space:normal;overflow-wrap:anywhere;border:0;color:var(--ui-color-text);background:var(--ui-color-primary-soft)}
.workflow-node-advanced{margin-top:24px;border-top:1px solid var(--ui-color-border);padding-top:14px}
.workflow-node-advanced>summary{cursor:pointer;font-weight:500;line-height:28px}
.workflow-node-advanced-content{display:grid;gap:16px;padding:16px 0;min-width:0}
@media(max-width:850px){.workflow-node-groups{gap:20px}}
@media(max-width:600px){.workflow-node-groups{grid-template-columns:minmax(0,1fr);gap:20px}.workflow-node-heading{align-items:flex-start}.workflow-node-heading h3{font-size:var(--ui-font-size-h3)}.workflow-node-body{padding:10px 12px}}
.workflow-editor-workspace .workflow-node-heading{padding:var(--ui-space-inner) 0; margin-bottom:var(--ui-space-3)}
.workflow-editor-workspace .workflow-node-heading h3{font-size:var(--ui-font-size-body);font-weight:600}
.workflow-editor-workspace .workflow-node-groups{grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:var(--ui-block-padding-x)}
.workflow-editor-workspace .workflow-node-column{gap:var(--ui-block-padding-y)}
.workflow-editor-workspace .workflow-node-field h4{font-size:var(--ui-font-size-note);gap:var(--ui-space-1);margin-bottom:var(--ui-space-1)}
.workflow-editor-workspace .workflow-node-field-icon{display:none}
.workflow-editor-workspace .workflow-node-body{padding:0;min-height:0;background:transparent;border-radius:0;font-size:var(--ui-font-size-note)}
.workflow-editor-workspace .workflow-node-advanced{margin-top:var(--ui-block-padding-y);padding-top:var(--ui-space-inner)}
@media(max-width:600px){.workflow-editor-workspace .workflow-node-groups{grid-template-columns:minmax(0,1fr)}}

`

function NodeField({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return <section className="workflow-node-field" aria-label={title}><h4><span className="workflow-node-field-icon">{icon}</span>{title}</h4>{children}</section>
}

function ReadNodeText({text,full=false}:{text:string;full?:boolean}) {
  const [expanded,setExpanded]=useState(false)
  const characters=Array.from(text),limited=!full&&!expanded&&characters.length>360
  return <><Typography.Paragraph style={{margin:0,whiteSpace:'pre-wrap'}} ellipsis={full||expanded?false:{rows:4,expandable:!limited,symbol:'展开'}}>{limited?`${characters.slice(0,360).join('')}…`:text}</Typography.Paragraph>{limited&&<Typography.Link onClick={()=>setExpanded(true)}>展开全文</Typography.Link>}</>
}

function FieldNames({ text, kind }: { text?: string; kind: '输入' | '产出' }) {
  const result = useMemo(() => {
    try {
      const parsed: unknown = JSON.parse(text || '{}')
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('须为字段定义对象')
      return { fields: parsed as Record<string, unknown> }
    } catch (cause) {
      return { error: failureMessage(cause instanceof SyntaxError ? new Error('流程字段 JSON 格式无效') : cause, cause instanceof Error ? cause.message : String(cause)) }
    }
  }, [text])
  if (!result.fields) return <Alert type="error" title={`${kind}字段定义无效`} description={result.error} />
  const { fields } = result
  const entries = Object.entries(fields)
  return <div className={`workflow-node-body${kind === '输入' ? ' workflow-node-chips' : ''}`}>
    {entries.length ? entries.map(([key, value]) => {
      const field = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
      if (!field || typeof field.description !== 'string') return <Alert key={key} type="error" title={`字段 ${key} 缺少有效描述`} />
      const name = field.description || key
      return kind === '输入' ? <Tooltip key={key} title={`${key} · ${field.required ? '必填' : '选填'}`}><Tag>{name}</Tag></Tooltip> : <div key={key}><Tooltip title={`${key} · ${field.required ? '必填' : '选填'}`}>{name}</Tooltip></div>
    }) : <Typography.Text type="secondary">未配置{kind}字段</Typography.Text>}
  </div>
}

export function WorkflowNodeDetails({ node, readonly, structured, structuredInputs = structured, structuredOutputs = structured, full = false, onChange }: { node: Node; readonly: boolean; structured: boolean; structuredInputs?:boolean; structuredOutputs?:boolean; full?: boolean; onChange(change: Record<string, string>): void }) {
  const instructions = node.instructions
  return <div className="workflow-node-groups">
    <style>{workflowNodeStyles}</style>
    <div className="workflow-node-column">
      <NodeField title="工作要求" icon={<ProfileOutlined />}>
        {readonly ? <div className="workflow-node-body">{instructions ? <ReadNodeText key={instructions} text={instructions} full={full}/> : <Typography.Text type="secondary">未填写工作要求</Typography.Text>}</div> : <Input.TextArea aria-label="作业要求" autoSize={{ minRows: 2, maxRows: 8 }} value={node.instructions} onChange={event => onChange({ instructions: event.target.value })} />}
      </NodeField>
      {readonly && node.confirmation?.trim() && <NodeField title="确认要求" icon={<CheckCircleOutlined />}><div className="workflow-node-body"><ReadNodeText key={node.confirmation} text={node.confirmation} full={full}/></div></NodeField>}
      <NodeField title="完成条件" icon={<CheckCircleOutlined />}>
        {readonly ? <div className="workflow-node-body">{node.completion ? <ReadNodeText key={node.completion} text={node.completion} full={full}/> : <Typography.Text type="secondary">未填写完成条件</Typography.Text>}</div> : <Input.TextArea aria-label="完成条件" autoSize={{ minRows: 2, maxRows: 6 }} value={node.completion ?? ''} onChange={event => onChange({ completion: event.target.value })} />}
      </NodeField>
    </div>
    <div className="workflow-node-column">
      <NodeField title="输入依据" icon={<InboxOutlined />}>
        {readonly ? structuredInputs ? <FieldNames text={node.inputs} kind="输入" /> : <div className="workflow-node-body">{node.inputs ? <ReadNodeText key={node.inputs} text={node.inputs} full={full}/> : '未配置输入依据'}</div> : <Input.TextArea aria-label="输入依据" placeholder={structured ? '字段定义 JSON' : undefined} autoSize={{ minRows: 2, maxRows: 6 }} value={node.inputs ?? ''} onChange={event => onChange({ inputs: event.target.value })} />}
      </NodeField>
      <NodeField title="预期产出" icon={<FileDoneOutlined />}>
        {readonly ? structuredOutputs ? <FieldNames text={node.outputs} kind="产出" /> : <div className="workflow-node-body">{node.outputs ? <ReadNodeText key={node.outputs} text={node.outputs} full={full}/> : '未配置预期产出'}</div> : <Input.TextArea aria-label="预期交付" placeholder={structured ? '字段定义 JSON' : undefined} autoSize={{ minRows: 2, maxRows: 6 }} value={node.outputs ?? ''} onChange={event => onChange({ outputs: event.target.value })} />}
      </NodeField>
    </div>
  </div>
}

export function WorkflowNodeAdvanced({ node, readonly, onChange, children, includeInstructions = true }: { node: Node; readonly: boolean; includeInstructions?: boolean; onChange(change: Record<string, string>): void; children?: ReactNode }) {
  return <div className="workflow-node-advanced-content">
    {!readonly && <label>节点名称<Input aria-label="节点名称" value={node.title} onChange={event => onChange({ title: event.target.value })} /></label>}
    <label>负责角色{readonly ? <div>{node.role || '未配置'}</div> : <Input aria-label="负责角色" value={node.role} onChange={event => onChange({ role: event.target.value })} />}</label>
    {readonly ? includeInstructions && node.instructions.includes('\n') && <section aria-label="完整工作要求"><Typography.Text strong>完整工作要求</Typography.Text><div className="workflow-node-body">{node.instructions}</div></section> : null}
    {!readonly && <label>确认要求<Input.TextArea aria-label="确认要求" autoSize={{ minRows: 2, maxRows: 6 }} value={node.confirmation ?? ''} onChange={event => onChange({ confirmation: event.target.value })} /></label>}
    <div>稳定编号 <Typography.Text code>{node.id}</Typography.Text></div>
    {children}
  </div>
}
