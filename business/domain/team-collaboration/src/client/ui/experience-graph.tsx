// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { WorkflowCanvas } from '@icode-teams/internal-collab-ui/workflow'
import type { ReactNode } from 'react'
import type { ExperienceMember } from '@icode-teams/plugin-sdk/ui/workspace'
import type { PreviewNode, PreviewTask } from './experience-model.js'
import { experienceMemberName } from './experience-model.js'
import { statusColor } from './experience-style.js'

export function TaskGraph({ task, selected, onSelect, members, people, renderOwner, renderStatus }: {
  task: PreviewTask; members: ExperienceMember[]; people?: Readonly<Record<string, string>>; selected: string; onSelect(id: string): void;
  renderOwner?(node: PreviewNode, content: ReactNode): ReactNode; renderStatus?(node: PreviewNode, content: ReactNode): ReactNode;
}) {
  return <WorkflowCanvas nodes={task.nodes.map(node => {
    const departedName = node.owner && !members.some(member => member.id === node.owner && member.name.trim()) ? people?.[node.owner]?.trim() : undefined
    return { id: node.id, title: node.title, subtitle: departedName || (node.owner ? experienceMemberName(members, node.owner, '负责人', people) : '待分派'), subtitleStatus: departedName ? '已移出' : undefined, status: node.status, color: statusColor(node.status), pending: !!(node.requested || node.applicability && node.applicability.state !== 'current'), join: task.workflow.nodes.find(item => item.id === node.id)?.join }
  })} edges={task.workflow.edges} selected={selected} onSelect={onSelect}
    renderNodeOwner={renderOwner && ((entry, content) => renderOwner(task.nodes.find(node => node.id === entry.id)!, content))}
    renderNodeStatus={renderStatus && ((entry, content) => renderStatus(task.nodes.find(node => node.id === entry.id)!, content))} />
}
