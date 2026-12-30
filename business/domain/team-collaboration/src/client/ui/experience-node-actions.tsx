// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useRef, useState, type ReactNode } from 'react';
import { Alert, Button, Dropdown, Popover, Select, Space } from 'antd';
import { DownOutlined } from '@ant-design/icons';
import type { ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace';
import { filterPersonOption, personOptions } from '@icode-teams/plugin-sdk/ui/workspace';
import { formatExperienceError, type ProjectExperienceController } from './experience-live.js';
import { canDecideNode, taskStatus, type PreviewNode, type PreviewTask } from './experience-model.js';

export type NodeAction = 'start' | 'complete' | 'reopen' | 'progress';

export function nodeStatusActions(input: ProjectExperienceInput, task: PreviewTask, node: PreviewNode) {
  if (input.access === 'public' || task.lifecycle !== 'active' || taskStatus(task) === '已完成' || node.status === '不适用') return [];
  const direct = canDecideNode(input, task, node);
  if (node.status === '已完成') return [{ key: 'reopen' as const, label: direct ? '重开节点' : '申请重开节点', disabled: false }];
  const incoming = task.workflow.edges.filter(edge => edge.to === node.id && (edge.kind === 'dependency' || edge.kind === 'conditional'));
  const complete = incoming.filter(edge => edge.kind === 'dependency' && task.nodes.some(source => source.id === edge.from && source.status === '已完成'));
  const ready = node.applicability?.state === 'current' || (task.workflow.nodes.find(entry => entry.id === node.id)?.join === 'any' ? !incoming.length || complete.length > 0 : complete.length === incoming.length);
  const unavailable = node.applicability !== undefined && node.applicability.state !== 'current' || !ready;
  const title = unavailable ? node.applicability && node.applicability.state !== 'current' ? '请先核对节点适用性' : '请先完成前置节点' : undefined;
  return [
    ...(node.status === '待开始' ? [{ key: 'start' as const, label: direct ? '开始节点' : '申请开始节点', disabled: unavailable || !direct && node.requested?.status === '进行中', title }] : []),
    { key: 'complete' as const, label: node.requested?.status === '已完成' ? direct ? '验收' : '查看完成申请' : direct ? '完成节点' : '申请完成节点', disabled: unavailable, title },
    { key: 'progress' as const, label: '报告阻塞', disabled: false },
  ];
}

const ownerTriggerStyle = { height: 26, padding: '0 8px 0 3px', maxWidth: '100%', color: 'inherit', fontSize: 'inherit', gap: 4, borderRadius: 999, border: '1px solid var(--ui-color-border)', background: 'var(--ui-color-surface)', pointerEvents: 'auto' } as const;
const statusTriggerStyle = { height: 'auto', padding: 0, border: 0, borderRadius: 999, background: 'transparent', color: 'inherit', fontSize: 'inherit', pointerEvents: 'auto' } as const;

export function NodeStatusControl({ input, task, node, children, onAction }: {
  input: ProjectExperienceInput; task: PreviewTask; node: PreviewNode; children: ReactNode;
  onAction(node: PreviewNode, action: NodeAction): void;
}) {
  const items = nodeStatusActions(input, task, node);
  if (!items.length) return <>{children}</>;
  return <Dropdown trigger={['click']} menu={{ items, onClick: ({ key }) => onAction(node, key as NodeAction) }}>
    <Button type="text" aria-label={`变更${node.title}状态`} style={statusTriggerStyle}>{children}</Button>
  </Dropdown>;
}

export function NodeOwnerControl({ input, task, node, controller, children, onHandoff, notice }: {
  input: ProjectExperienceInput; task: PreviewTask; node: PreviewNode; controller: ProjectExperienceController; children: ReactNode;
  onHandoff(node: PreviewNode): void; notice(text: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [selectOpen, setSelectOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const disabled = input.access === 'public' || task.lifecycle !== 'active' || taskStatus(task) === '已完成' || node.status === '已完成' || node.status === '不适用';
  const assign = async (owner: string) => {
    if (inFlight.current || disabled || owner === node.owner) return;
    inFlight.current = true; setSaving(true); setError('');
    try {
      await controller.assign(input, task.id, node.id, owner, { delivered: '', unresolved: '', next: '' });
      setOpen(false);
      notice(`已更新「${node.title}」负责人`);
    } catch (cause) { setError(formatExperienceError(cause)); }
    finally { inFlight.current = false; setSaving(false); }
  };
  if (disabled) return <>{children}</>;
  return <Popover trigger="click" open={open} onOpenChange={value => { if (!inFlight.current) { setOpen(value); setSelectOpen(false); setError(''); } }} title={`分配 · ${node.title}`} content={<Space orientation="vertical" style={{ width: 240 }}>
    <Select aria-label={`分配${node.title}负责人`} showSearch filterOption={filterPersonOption} placeholder="选择负责人" style={{ width: '100%' }} value={input.members.some(member => member.id === node.owner) ? node.owner : undefined}
      options={personOptions(input.members)} loading={saving} disabled={saving} open={open && selectOpen && !saving} onOpenChange={setSelectOpen} onChange={owner => { setSelectOpen(false); void assign(owner); }} />
    {error && <Alert type="error" title={error} />}
    <Button type="link" size="small" disabled={saving} style={{ padding: 0 }} onClick={() => { setOpen(false); onHandoff(node); }}>分工与交接</Button>
  </Space>}>
    <Button type="text" aria-label={`分配${node.title}负责人`} style={{ ...ownerTriggerStyle, justifyContent: 'flex-start' }}><span style={{ display: 'inline-flex', alignItems: 'center', minWidth: 0, overflow: 'hidden', gap: 5 }}>{children}</span><DownOutlined style={{ fontSize: 9, flexShrink: 0, color: 'var(--ui-color-muted)' }} /></Button>
  </Popover>;
}
