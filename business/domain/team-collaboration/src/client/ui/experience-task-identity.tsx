// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { textCopy } from '@icode-teams/plugin-sdk/ui'
import { Button, Popover, Typography } from 'antd';
import type { PreviewTask } from './experience-model.js';

type TaskIdentity = Pick<PreviewTask, 'id' | 'trial'>;

export function compactTaskKey(value: string): string {
  if (value.length <= 18) return value;
  const machineKey = value.match(/^(.{0,8}?)([a-f\d]{8})(?:-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}|[a-f\d]{12,})$/i);
  return `${machineKey ? `${machineKey[1]}${machineKey[2]}` : value.slice(0, 12)}…`;
}

export function taskDisplayId(task?: TaskIdentity): string | undefined {
  return task?.trial ? `运行 ${task.id.slice(-6)}` : task ? compactTaskKey(task.id) : undefined;
}

export function TaskIdentifier({ task, details = false, compactColumn = false }: { task?: TaskIdentity; details?: boolean; compactColumn?: boolean }) {
  if (!task) return null;
  const label = taskDisplayId(task);
  if (!details) return <span ref={textCopy([{ label: '复制任务 ID', copy: task.id }], { preview: label !== task.id || undefined })} style={{ whiteSpace: 'nowrap', ...(compactColumn ? { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis' } : {}) }}>{label}</span>;
  return <Popover trigger="click" title="任务 ID" content={<div style={{ maxWidth: 'min(360px, calc(100vw - 48px))' }}>
    <Typography.Paragraph code style={{ margin: 0, overflowWrap: 'anywhere' }} copyable={{ text: task.id, tooltips: ['复制任务 ID', '已复制'] }}>{task.id}</Typography.Paragraph>
  </div>}>
    <Button type="text" size="small" ref={textCopy([{ label: '复制任务 ID', copy: task.id }], { preview: true })} aria-label="查看完整任务 ID"  style={{ padding: '0 2px', height: 'auto', fontSize: 'inherit', color: 'inherit', flexShrink: 0 }}>{label}</Button>
  </Popover>;
}
