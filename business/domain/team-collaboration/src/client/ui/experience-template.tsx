// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Button, Collapse, Tag } from 'antd';
import type { TaskNodeContext, TaskView, TaskWorkflowField } from '../../../contracts/task-kernel.js';
import type { LiveExperienceController } from './experience-live.js';
import { normalizeNodeDisplayText } from './experience-reading.js';
import { ux } from './experience-style.js';

export type FixedNodeTemplate = TaskNodeContext['templateNode'];

function fixedNodeTemplate(view: TaskView, context: TaskNodeContext, projectId: string, taskId: string, nodeId: string, subject: string) {
  const fail = () => { throw new Error('固定节点标准与当前任务依据不一致'); };
  if (context.contractVersion !== 1 || context.subject !== subject || context.task.projectId !== projectId || context.task.taskId !== taskId || context.node.nodeId !== nodeId || context.access !== 'member'
    || typeof context.node.active !== 'boolean' || context.task.flowRevision !== view.task.flowRevision || context.flow.revision !== view.flow.revision
    || JSON.stringify(context.flow.templateRef) !== JSON.stringify(view.flow.templateRef) || JSON.stringify(context.task.templateRef) !== JSON.stringify(view.task.templateRef)) return fail();

  const creation = view.task.templateRef;
  const expected = context.node.active ? view.flow.templateRef ?? creation : creation?.nodeMapping.some(item => item.nodeId === nodeId) ? creation : undefined;
  const expectedMapping = expected?.nodeMapping.find(item => item.nodeId === nodeId);
  const pinned = context.templateNode;
  if (!pinned) { if (expectedMapping) return fail(); return null; }
  const mappings = pinned.templateRef.nodeMapping.filter(item => item.nodeId === nodeId);
  if (mappings.length !== 1 || mappings[0]!.templateNodeId !== pinned.node.id || pinned.node.standard.id !== pinned.standard.id || pinned.node.standard.version !== pinned.standard.version
    || context.node.active && !expectedMapping || expectedMapping && JSON.stringify(pinned.templateRef) !== JSON.stringify(expected)) return fail();
  return pinned;
}

const normalized = (text: string) => text.trim().replace(/\s+/g, ' ');
function unshown(lines: string[], shown: string[]) {
  const existing = new Set(shown.flatMap(text => [text, ...text.split(/\r?\n/)]).map(normalized));
  return [...new Set(lines)].filter(line => normalized(line) && !existing.has(normalized(line)));
}
function readableFields(fields: Record<string, TaskWorkflowField>, shown: string[]) {
  return unshown(Object.values(fields).map(field => field.description), shown);
}

export function LiveTemplateStandard({ controller, taskId, nodeId, render }: { controller: LiveExperienceController; taskId: string; nodeId: string; render?: (value: TaskNodeContext['templateNode']) => ReactNode }) {
  const view = controller.view(taskId), basisKey = JSON.stringify([view.task.templateRef, view.task.flowRevision, view.flow.revision, view.flow.templateRef]), member = view.access === 'member', hasTemplate = Boolean(view.flow.templateRef || view.task.templateRef), subject = controller.input.actor.id;
  const [value, setValue] = useState<TaskNodeContext['templateNode']>(), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true; setValue(undefined); setError('');
    if (!member || !hasTemplate) return;
    void (async () => {
      try {
        const context = await controller.call({ contractVersion: 1, action: 'node.context.get', scope: { projectId: controller.input.project.id, taskId, nodeId } }) as TaskNodeContext;
        const pinned = fixedNodeTemplate(controller.view(taskId), context, controller.input.project.id, taskId, nodeId, subject);
        if (active) setValue(pinned);
      } catch (cause) { if (active) setError(failureMessage(cause)); }
    })();
    return () => { active = false; };
  }, [controller, taskId, nodeId, basisKey, member, hasTemplate, subject, retry]);
  if (!member || !hasTemplate || value === null) return render ? render(null) : null;
  if (error) return <Alert type="error" title={error} action={<Button onClick={() => setRetry(value => value + 1)}>重读固定标准</Button>} />;
  if (!value) return <span style={ux.muted}>读取固定节点标准…</span>;
  if (render) return render(value);
  return <TemplateStandardDetails value={value} shown={view.flow.nodes.filter(node => node.nodeId === nodeId).flatMap(node => [node.instructions, node.outputs, node.completion].filter((text): text is string => text !== undefined))} />;
}

export function TemplateStandardDetails({ value, shown, provenanceOnly = false }: { provenanceOnly?:boolean; value: NonNullable<TaskNodeContext['templateNode']>; shown: string[] }) {
  const standard = value.standard;
  const sections = [
    ['作业要求', unshown(standard.guidance, shown)],
    ['完成条件', unshown(standard.completion, shown)],
    ['所需输入', readableFields(standard.inputs, shown)],
    ['预期交付', readableFields(standard.outputs, shown)],
  ] as const;
  return <div style={ux.stack}>
    {!provenanceOnly && sections.filter(([, lines]) => lines.length).map(([title, lines]) => <div key={title}><strong>{title}</strong><p style={ux.copy}>{normalizeNodeDisplayText(lines.join('\n'))}</p></div>)}
    <Collapse size="small" ghost items={[{ key: 'standard', label: '标准与依据详情', children: <div style={ux.stack}>
      <div>节点标准 <Tag>{standard.id}@{standard.version}</Tag></div>
      {([['模板固定引用', value.templateRef], ['原始节点标准', standard], ['采用的输入绑定', value.node.inputs], ['采用的配置', value.node.configuration]] as const).map(([title, fields]) => <div key={title}><strong>{title}</strong><pre style={{ ...ux.copy, overflowX: 'auto' }}>{JSON.stringify(fields, null, 2)}</pre></div>)}
    </div> }]} />
  </div>;
}
