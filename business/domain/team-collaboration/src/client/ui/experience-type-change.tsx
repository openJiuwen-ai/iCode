// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Form, Select, Space, Tag } from 'antd';
import type { TaskFlowDefinition, TaskTypePreview } from '../../../contracts/task-kernel.js';
import { WorkflowCanvas } from '@icode-teams/internal-collab-ui/workflow';
import { LiveExperienceController } from './experience-live.js';
import { canManageTask, type PreviewTask } from './experience-model.js';
import { ux } from './experience-style.js';

const stateName = (state: string) => ({ pending: '待开始', 'in-progress': '进行中', recheck: '待复核', completed: '已完成', 'not-applicable': '不适用' })[state] ?? state;
const failure = (cause: unknown) => {
  return failureMessage(cause, typeChangeReason(cause));
};
const typeChangeReason = (cause: unknown) => {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/permission|business owner|task owner|membership/i.test(message)) return '没有修改权限，请由任务负责人或项目业务 Owner 确认变更。';
  if (/configuration|configured template|basis-changed/i.test(message)) return '任务类型或默认模板配置已变化，请重新选择并预览。';
  if (/changed|revision|stale/i.test(message)) return '任务已有更新，请重新预览后提交。';
  if (/closed|cancelled|completed task/i.test(message)) return '任务已结束，请按现有规则重开后修改类型。';
  if (/retir|confirmation-required/i.test(message)) return '请先确认现有节点的停用影响。';
  return message;
};

export function TypeFlowPreview({ flow }: { flow: TaskFlowDefinition }) {
  const [selected, setSelected] = useState('');
  return <WorkflowCanvas nodes={flow.nodes.map(node => ({ id: node.nodeId, title: node.title, status: '待开始' }))} edges={flow.edges} selected={selected} onSelect={setSelected} />;
}

export function TaskTypeChange({ controller, task, saved }: { controller: LiveExperienceController; task: PreviewTask; saved(message: string, nodeId?: string): void }) {
  const [typeKey, setTypeKey] = useState(task.typeKey);
  const [applyTemplate, setApplyTemplate] = useState(false);
  const [preview, setPreview] = useState<TaskTypePreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  const savingLock = useRef(false);
  const canManage = canManageTask(controller.input, task);
  const taskRevision = controller.view(task.id).task.revision;
  const options = controller.getSnapshot().configurationTypes ?? [];
  const choices = task.typeKey && !options.some(option => option.id === task.typeKey) ? [{ id: task.typeKey, name: task.type, disabled: true }, ...options] : options;
  useEffect(() => {
    if (savingLock.current) return;
    let active = true;
    setPreview(undefined); setConfirmed(false); setError('');
    if (!applyTemplate || !typeKey) { setLoading(false); return () => { active = false; }; }
    setLoading(true);
    void controller.previewTypeChange(task.id, typeKey).then(value => { if (active && !savingLock.current) setPreview(value); }).catch(cause => { if (active && !savingLock.current) setError(failure(cause)); }).finally(() => { if (active && !savingLock.current) setLoading(false); });
    return () => { active = false; };
  }, [controller, task.id, typeKey, applyTemplate, attempt, taskRevision]);
  const save = async () => {
    if (busy || savingLock.current || !typeKey || applyTemplate && !preview) return;
    savingLock.current = true;
    setBusy(true); setError('');
    try {
      await controller.changeType(task.id, typeKey, applyTemplate ? preview : undefined, confirmed);
      const nodeId = canManage && applyTemplate ? controller.firstActiveNodeId(task.id) : undefined;
      saved(canManage ? applyTemplate ? '任务类型与默认流程已更新，原节点记录已保留。' : '任务类型已修改，当前流程保持不变。' : '类型变更已提交，等待任务负责人或业务 Owner 确认。', nodeId);
    } catch (cause) {
      savingLock.current = false;
      setError(failure(cause));
      setBusy(false);
    }
  };
  return <Form layout="vertical" onFinish={() => void save()} style={ux.stack}>
    {error && <Alert type="error" title={error} showIcon />}
    <Form.Item label="任务类型" required style={{ marginBottom: 0 }}><Select aria-label="任务类型" value={typeKey} options={choices.map(option => ({ value: option.id, label: option.name, disabled: 'disabled' in option && option.disabled === true }))} onChange={setTypeKey} disabled={busy} /></Form.Item>
    <Checkbox checked={applyTemplate} disabled={busy} onChange={event => setApplyTemplate(event.target.checked)}>同时应用此类型的默认任务模板</Checkbox>
    {loading && <span role="status">正在预览流程变更…</span>}
    {applyTemplate && preview && <>
      <div style={ux.stack}><strong>停用现有节点</strong><Space wrap>{preview.retiringNodes.map(node => <Tag key={node.nodeId}>{node.title} · {stateName(node.round.state)}</Tag>)}</Space></div>
      <div style={ux.stack}><strong>新流程</strong><TypeFlowPreview flow={preview.flow} /></div>
      {preview.hasExecutionRecords && <Checkbox checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)}>确认停用现有节点；进展、成果、决策与会话记录保留为历史</Checkbox>}
    </>}
    <Space style={{ justifyContent: 'flex-end' }}>
      {applyTemplate && <Button disabled={busy || loading} onClick={() => setAttempt(value => value + 1)}>重新预览</Button>}
      <Button type="primary" htmlType="submit" aria-label={canManage ? '保存类型变更' : '提交类型变更'} loading={busy} disabled={!typeKey || !options.some(option => option.id === typeKey) || loading || applyTemplate && (!preview || preview.hasExecutionRecords && !confirmed)}>{canManage ? '保存' : '提交变更'}</Button>
    </Space>
  </Form>;
}
