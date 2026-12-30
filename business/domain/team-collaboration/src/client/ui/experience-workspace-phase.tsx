// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from 'react';
import { Tag } from 'antd';
import { LockOutlined } from '@ant-design/icons';
import { taskStatus, type PreviewNode, type PreviewTask } from './experience-model.js';

export type WorkspacePhase = '待开始' | '进行中' | '待验收' | '返工中' | '阻塞' | '已完成' | '不适用' | '已取消';
export type WorkspacePrimary = { kind: 'icode'; label: '用 Agent 开始' | '用 Agent 继续处理' | '用 Agent 处理返工' } | { kind: 'review'; label: '验收' };

export function workspacePhase(task: PreviewTask, node: PreviewNode): WorkspacePhase {
  if (task.lifecycle === 'cancelled') return '已取消';
  if (node.status === '已完成' || taskStatus(task) === '已完成') return '已完成';
  if (node.status === '不适用') return '不适用';
  if (node.requested?.status === '已完成') return '待验收';
  if (node.round !== undefined && node.round > 1) return '返工中';
  return node.status;
}

export function workspacePrimary(phase: WorkspacePhase, role: { assignee: boolean; decider: boolean }): WorkspacePrimary | undefined {
  if (phase === '待验收') return role.decider ? { kind: 'review', label: '验收' } : undefined;
  if (!role.assignee) return undefined;
  if (phase === '待开始') return { kind: 'icode', label: '用 Agent 开始' };
  if (phase === '进行中' || phase === '阻塞') return { kind: 'icode', label: '用 Agent 继续处理' };
  if (phase === '返工中') return { kind: 'icode', label: '用 Agent 处理返工' };
  return undefined;
}

const neutral = { color: 'var(--ui-color-text-secondary)', background: 'var(--ui-color-fill)', dot: 'var(--ui-color-faint)' };
export const phaseTone: Record<WorkspacePhase, { color: string; background: string; dot: string }> = {
  待开始: neutral,
  进行中: { color: 'var(--ui-color-info)', background: 'var(--ui-color-info-soft)', dot: 'var(--ui-color-info)' },
  待验收: { color: 'var(--ui-color-warning)', background: 'var(--ui-color-warning-soft)', dot: 'var(--ui-color-warning)' },
  阻塞: { color: 'var(--ui-color-warning)', background: 'var(--ui-color-warning-soft)', dot: 'var(--ui-color-warning)' },
  返工中: { color: 'var(--ui-color-danger)', background: 'var(--ui-color-danger-soft)', dot: 'var(--ui-color-danger)' },
  已完成: { color: 'var(--ui-color-success)', background: 'var(--ui-color-success-soft)', dot: 'var(--ui-color-success)' },
  不适用: { ...neutral, color: 'var(--ui-color-muted)' },
  已取消: { ...neutral, color: 'var(--ui-color-muted)' },
};

export function PhaseBadge({ phase, readonly = false, size = 'large', nodeTitle, trailing }: { phase: WorkspacePhase; readonly?: boolean; size?: 'large' | 'small'; nodeTitle?: string; trailing?: ReactNode }) {
  const tone = phaseTone[phase];
  return <Tag
    aria-label={size === 'large' ? `节点状态：${phase}${readonly ? '，只读' : ''}` : undefined}
    icon={readonly ? <LockOutlined /> : undefined}
    style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: 6, color: tone.color, background: tone.background, borderColor: 'transparent', borderRadius: 999, padding: size === 'large' ? '2px 12px' : '0 8px', fontSize: size === 'large' ? 13 : 12, fontWeight: 500, transition: 'color 200ms, background-color 200ms' }}>
    {!readonly && <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: tone.dot, flexShrink: 0 }} />}
    {nodeTitle ? `${nodeTitle} · ${phase}` : phase}
    {trailing}
  </Tag>;
}

export function lastActivity(task: PreviewTask): number | undefined {
  const times = [
    ...task.events.map(item => item.at),
    ...task.requirements.map(item => item.at),
    ...task.materials.map(item => item.at),
    ...task.nodes.flatMap(node => [...node.submissions.map(item => item.at), ...(node.completions ?? []).map(item => item.at)]),
    ...(task.completedAt ? [task.completedAt] : []),
  ].map(value => Date.parse(value)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : undefined;
}
