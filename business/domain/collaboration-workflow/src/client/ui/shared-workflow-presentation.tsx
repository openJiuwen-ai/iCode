// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useState, type ReactNode } from 'react'
import { Alert, Button, Descriptions, Input, Modal, Space, Tabs, Tag, Typography } from 'antd'
import type { NodeDeliverableSpec, SharedTemplateVersion, WorkflowDefinition } from '../../contract.js'
import { builtinTemplateDisplayTitle } from './workflow-live-model.js'

export function workflowFlowSummary(flow: { nodes:Array<{id:string;title:string}>; edges:Array<{from:string;to:string;kind:string}> }): string {
  if (flow.nodes.length === 1) return '单节点处理'
  const dependencies = flow.edges.filter(edge => edge.kind === 'dependency')
  if (dependencies.length === flow.nodes.length - 1) {
    const first = flow.nodes.filter(node => !dependencies.some(edge => edge.to === node.id))
    const ordered: string[] = [], seen = new Set<string>()
    let node = first.length === 1 ? first[0] : undefined
    while (node && !seen.has(node.id)) {
      ordered.push(node.title); seen.add(node.id)
      const outgoing = dependencies.filter(edge => edge.from === node!.id)
      if (outgoing.length !== 1) break
      node = flow.nodes.find(item => item.id === outgoing[0].to)
    }
    if (seen.size === flow.nodes.length) return ordered.join(' → ')
  }
  return `${flow.nodes.length} 个节点 · ${flow.edges.length} 条关系`
}

export const sharedWorkflowStyles = `
.shared-workflow-workspace{display:flex;overflow:hidden;color:var(--ui-color-text);border:1px solid var(--ui-color-border);background:var(--ui-color-surface)}
.shared-workflow-list{width:248px;flex:0 0 248px;min-width:0;display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--ui-color-border)}
.shared-workflow-search{display:flex;align-items:center;gap:var(--ui-space-1);padding:var(--ui-space-inner)}
.shared-workflow-search .ant-input-affix-wrapper{min-width:0;flex:1}
.shared-workflow-entries{overflow:auto;min-height:0;flex:1 1 auto;padding:0 10px 12px}
.shared-workflow-entry.ant-btn{display:flex;align-items:center;justify-content:flex-start;gap:12px;width:100%;height:64px;padding:var(--ui-space-inner);text-align:left;white-space:normal;border:1px solid transparent;border-radius:8px;box-shadow:none;color:var(--ui-color-text);background:transparent;margin:0 0 5px}
.shared-workflow-entry.ant-btn:hover{background:var(--ui-color-surface-sunken);color:var(--ui-color-text)}
.shared-workflow-entry.ant-btn[aria-pressed=true]{border-color:var(--ui-color-primary);background:var(--ui-color-primary-soft);color:var(--ui-color-text)}
.shared-workflow-entry-icon{font-size:var(--ui-font-size-body);flex-shrink:0;color:var(--ui-color-text)}
.shared-workflow-entry-content{flex:1;min-width:0;display:grid;gap:6px}
.shared-workflow-entry-heading{display:flex;align-items:center;gap:6px;min-width:0;font-size:var(--ui-font-size-note);font-weight:600;line-height:1.4}
.shared-workflow-entry-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.shared-workflow-entry-heading .ant-tag{margin:0;font-weight:400;font-size:var(--ui-font-size-caption);border:1px solid var(--ui-color-border);flex-shrink:0;color:var(--ui-color-text-secondary);background:var(--ui-color-fill)}
.shared-workflow-entry-summary{display:block;min-height:18px;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);line-height:1.5;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
.shared-workflow-main{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.shared-workflow-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:var(--ui-space-inner);padding:var(--ui-space-inner) var(--ui-card-padding);min-height:60px;box-sizing:border-box;border-bottom:1px solid var(--ui-color-border);flex-shrink:0}
.shared-workflow-title{display:flex;align-items:center;flex-wrap:wrap;gap:10px;min-width:0;flex:1 1 0}
.shared-workflow-title h2{margin:0;font-size:var(--ui-font-size-h3);font-weight:600;line-height:1.4;overflow-wrap:anywhere}
.shared-workflow-title>.anticon{font-size:var(--ui-font-size-body)}
.shared-workflow-title .ant-tag{margin:0;border:1px solid var(--ui-color-border);color:var(--ui-color-text-secondary);background:var(--ui-color-fill)}
.shared-workflow-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;flex:1 1 0}
.shared-workflow-deliverables{flex:0 0 auto;max-height:220px;overflow-y:auto;padding:var(--ui-space-1) 18px;border-top:1px solid var(--ui-color-border);background:var(--ui-color-surface-sunken);display:flex;flex-direction:column;gap:8px}
.shared-workflow-main .workflow-editor-workspace .workflow-node-advanced{margin-top:var(--ui-space-1);padding-top:var(--ui-space-1)}
.shared-workflow-deliverables-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.shared-workflow-deliverables-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px}
.shared-workflow-deliverable-card{padding:8px 12px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);display:flex;flex-direction:column;gap:4px;min-width:0}

@media(min-width:1500px){.shared-workflow-list{width:264px;flex-basis:264px}}
@media(max-width:1100px){.shared-workflow-flow-tab{display:none}.shared-workflow-toolbar{gap:8px;padding:12px 16px}}
@media(max-width:700px){.shared-workflow-workspace{min-height:760px;flex-direction:column;overflow:visible}.shared-workflow-list{width:100%;flex:0 0 168px;border-right:0;border-bottom:1px solid var(--ui-color-border)}.shared-workflow-search{padding:12px}.shared-workflow-entries{display:flex;gap:6px;overflow:auto;padding:0 10px 10px}.shared-workflow-entry.ant-btn{width:232px;flex:0 0 232px;margin:0}.shared-workflow-main{flex:1 0 570px}.shared-workflow-toolbar{padding:12px}.shared-workflow-title{flex-basis:100%}.shared-workflow-actions{width:100%;flex:1 1 100%;justify-content:flex-start}}
`

export function SharedWorkflowSettings({ definition, source, selected, editable, defaultTypes, history, onApply, onClose }: { definition: WorkflowDefinition; source: string; selected?: SharedTemplateVersion; editable: boolean; defaultTypes: string[]; history?: ReactNode; onApply(definition: WorkflowDefinition): Promise<void>; onClose(): void }) {
  const initial = JSON.stringify(definition, null, 2)
  const [text, setText] = useState(initial), [error, setError] = useState(''), [applying, setApplying] = useState(false), [tab, setTab] = useState('flow')
  const close = () => {
    if (text !== initial) Modal.confirm({ title:'放弃未应用的配置修改？', okText:'放弃修改', cancelText:'继续编辑', onOk:onClose })
    else onClose()
  }
  const apply = async () => {
    setApplying(true); setError('')
    try { await onApply(JSON.parse(text) as WorkflowDefinition); onClose() }
    catch (cause) { setError(failureMessage(cause)) }
    finally { setApplying(false) }
  }
  return <Modal title="流程设置" open width={900} onCancel={close} closable={!applying} mask={{ closable: !applying }} keyboard={!applying} footer={<Space><Button disabled={applying} onClick={close}>关闭</Button>{editable && <Button type="primary" loading={applying} onClick={() => void apply()}>应用到草稿</Button>}</Space>}>
    {error && <Alert type="error" title={error} />}
    <Tabs activeKey={tab} onChange={setTab} items={[
      { key:'flow', label:'流程设置', children:<div style={{display:'grid',gap:20}}><Descriptions column={1} items={[{key:'name',label:'模板名称',children:!editable && selected?.ownerId === 'builtin' ? builtinTemplateDisplayTitle(selected.template.id, definition.title) : definition.title},{key:'flow',label:'节点与依赖',children:workflowFlowSummary(definition)},{key:'types',label:'关联任务类型',children:defaultTypes.length ? defaultTypes.map(name=><Tag key={name}>{name}</Tag>) : '未关联任务类型'}]} />{editable && <Button style={{justifySelf:'start'}} onClick={()=>setTab('definition')}>编辑完整定义</Button>}{history}</div> },
      { key:'definition', label:'完整定义', children:editable ? <Input.TextArea aria-label="完整定义 JSON" value={text} onChange={event=>setText(event.target.value)} autoSize={{minRows:14,maxRows:24}} style={{fontFamily:'monospace'}} /> : <pre style={{maxHeight:'55vh',overflow:'auto',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{text}</pre> },
      { key:'version', label:'源码与版本', children:<div style={{display:'grid',gap:16}}>{selected && <Descriptions column={1} items={[{key:'id',label:'稳定编号',children:selected.template.id},{key:'version',label:'版本',children:selected.template.version},{key:'owner',label:'维护者',children:selected.ownerId},{key:'manifest',label:editable?'已发布版本指纹':'版本指纹',children:<Typography.Text style={{overflowWrap:'anywhere'}}>{selected.manifest.manifestSha256}</Typography.Text>},{key:'source',label:editable?'已发布源码指纹':'源码指纹',children:<Typography.Text style={{overflowWrap:'anywhere'}}>{selected.manifest.source.sha256}</Typography.Text>}]} />}<Typography.Text strong>{editable ? '当前草稿源码' : '固定版本源码'}</Typography.Text><pre style={{maxHeight:'45vh',overflow:'auto',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{source}</pre></div> },
    ]} />
  </Modal>
}

export function NodeDeliverablesPanel({ nodeTitle, deliverables }: { nodeTitle?: string; deliverables?: NodeDeliverableSpec[] }) {
  if (!deliverables?.length) return null
  return (
    <section aria-label="交付物要求" className="shared-workflow-deliverables">
      <div className="shared-workflow-deliverables-head">
        <Typography.Text strong>交付物要求</Typography.Text>
        {nodeTitle && <Tag style={{ margin: 0 }}>{nodeTitle}</Tag>}
        <Tag style={{ margin: 0 }}>{deliverables.length} 项</Tag>
      </div>
      <div className="shared-workflow-deliverables-list">
        {deliverables.map(item => (
          <div key={item.key} className="shared-workflow-deliverable-card">
            <Space size={6} wrap>
              <Typography.Text strong>{item.name}</Typography.Text>
              <Typography.Text code style={{ fontSize: 'var(--ui-font-size-caption)' }}>{item.key}</Typography.Text>
            </Space>
            <Space size={4} wrap>
              <Tag style={{ margin: 0 }}>{item.kind === 'material' ? '材料' : item.kind}</Tag>
              <Tag style={{ margin: 0, ...(item.required ? { color: 'var(--ui-color-primary)', background: 'var(--ui-color-primary-soft)', borderColor: 'transparent' } : {}) }}>{item.required ? '必需' : '可选'}</Tag>
              <Tag color={item.waivable ? 'warning' : undefined} style={{ margin: 0 }}>{item.waivable ? '可豁免' : '不可豁免'}</Tag>
            </Space>
            {item.description && (
              <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>{item.description}</Typography.Text>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}
