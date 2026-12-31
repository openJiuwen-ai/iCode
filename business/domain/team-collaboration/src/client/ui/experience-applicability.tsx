// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useState } from 'react';
import { Alert, Button, Checkbox, Collapse, Input, Modal, Select, Space, Tag } from 'antd';
import type { ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace';
import { canManageTask, type PreviewNode } from './experience-model.js';
import { formatExperienceError, LiveExperienceController } from './experience-live.js';
import type { ApplicabilityBasis } from './experience-applicability-model.js';
import { ux } from './experience-style.js';

export function LiveApplicabilityPanel({ controller, input, taskId, node }: { controller: LiveExperienceController; input: ProjectExperienceInput; taskId: string; node: PreviewNode }) {
  const [basis, setBasis] = useState<ApplicabilityBasis>(), [declared, setDeclared] = useState<Record<string, string>>({}), [reason, setReason] = useState('');
  const [verdict, setVerdict] = useState<'applicable' | 'not-applicable'>('applicable'), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [submittedFingerprint, setSubmittedFingerprint] = useState<string | null>(null);
  const [taskGoalAchieved, setTaskGoalAchieved] = useState(false);
  const view = controller.view(taskId), current = controller.applicabilityBasis(taskId, node.id), result = node.applicability;
  if (!result) return null;
  const willCompleteTask = !view.nodes.some(entry => entry.active && entry.required && entry.nodeId !== node.id && entry.round.state !== 'completed' && entry.round.state !== 'not-applicable');
  const mayJudge = canManageTask(input, { owner: view.task.ownerId ?? '' }) && view.access === 'member' && node.status !== '已完成' && !['completed', 'cancelled'].includes(view.task.status);
  const staleDraft = !busy && !!basis && submittedFingerprint !== basis.fingerprint && basis.fingerprint !== current.fingerprint;
  const undecided = basis?.incoming.some(source => source.kind === 'conditional' && (!['completed', 'not-applicable'].includes(source.state) || !source.decisionId));
  const readBasis = () => { setSubmittedFingerprint(null); setBasis(current); setDeclared({}); setError(''); };
  const staleTitle = node.status === '已完成' ? '判断依据已变更，请重开节点后重新核对' : '判断依据已变更，等待任务负责人或业务 Owner 重新核对';
  const title = result.state === 'stale' ? staleTitle : result.state === 'required' ? '条件尚未判断，等待业务Owner确认' : `业务Owner已判断：${result.verdict === 'not-applicable' ? '不适用' : '适用'}`;
  return <>
    <Alert style={{ marginTop: 14 }} type={result.state === 'current' ? 'info' : 'warning'} title={title} description={result.reason} action={mayJudge ? <Button size="small" onClick={readBasis}>判断节点适用性</Button> : undefined} />
    <Modal title="业务Owner判断节点适用性" open={!!basis && mayJudge} footer={null} onCancel={() => { if (!busy) { setSubmittedFingerprint(null); setBasis(undefined); } }} width={760} destroyOnHidden>
      <div style={{ ...ux.stack, paddingTop: 12 }}>
        {error && <Alert type="error" title={error} />}
        {staleDraft && <Alert type="warning" title="判断依据已变更，原草稿保留；请重新读取并人工核对" action={<Button onClick={readBasis}>重新读取判断依据</Button>} />}
        <Space><Tag>要求 v{basis?.requirementRevision}</Tag><Tag>流程 v{basis?.flowRevision}</Tag><Tag>{basis?.join === 'any' ? '任一依赖成立' : '全部依赖成立'}</Tag></Space>
        {basis?.incoming.map(source => <section key={source.edgeId} style={ux.card}>
          <strong>{source.title}</strong><Space style={{ marginLeft: 10 }}><Tag>{source.state === 'completed' ? '来源已完成' : source.state === 'not-applicable' ? '来源不适用' : '来源尚未决定'}</Tag><Tag>来源修订 {source.revision}</Tag></Space>
          {source.state === 'completed' && <Collapse ghost size="small" items={[{ key: 'evidence', label: '核对来源成果', children: controller.getSnapshot().tasks.find(task => task.id === taskId)?.nodes.find(node => node.id === source.nodeId)?.submissions.filter(result => controller.getSnapshot().tasks.find(task => task.id === taskId)?.nodes.find(node => node.id === source.nodeId)?.completions?.some(completion => completion.resultId === result.id)).map(result => <p key={result.id} style={ux.copy}>{result.text}</p>) }]} />}
          {source.kind === 'conditional' && <><p style={ux.copy}>条件：{source.output} = {JSON.stringify(source.equals)}</p>{source.state === 'completed' ? <Input.TextArea aria-label={`人工声明 ${source.title} ${source.output}`} placeholder="核对来源成果后填写 JSON 值；例如 true、数字或带引号的文字" rows={2} value={declared[source.edgeId] ?? ''} disabled={busy || staleDraft} onChange={event => setDeclared(previous => ({ ...previous, [source.edgeId]: event.target.value }))} /> : source.state === 'not-applicable' ? <p style={ux.muted}>沿用来源的不适用决定，无声明值。</p> : <Alert type="warning" title="来源尚未形成有效判断依据" />}</>}
        </section>)}
        <Select aria-label="节点适用性结论" value={verdict} disabled={busy || staleDraft} onChange={setVerdict} options={[{ value: 'applicable', label: '适用，后续可按流程推进' }, { value: 'not-applicable', label: '不适用，不计为完成成果' }]} />
        <Input.TextArea aria-label="节点适用性判断理由" value={reason} disabled={busy || staleDraft} onChange={event => setReason(event.target.value)} placeholder="说明人工核对依据及判断理由" rows={3} />
        {verdict === 'not-applicable' && willCompleteTask && <Checkbox checked={taskGoalAchieved} onChange={event => setTaskGoalAchieved(event.target.checked)}>如此判断将结束整个任务，我确认任务目标已达成</Checkbox>}
        <Button type="primary" aria-label="提交适用性判断" loading={busy} disabled={staleDraft || undecided || !reason.trim() || !!controller.getSnapshot().pendingOperation} onClick={() => { void (async () => { if (!basis) return; setBusy(true); setError(''); setSubmittedFingerprint(basis.fingerprint); try { await controller.decideApplicability(basis, verdict, declared, reason, willCompleteTask && taskGoalAchieved); setBasis(undefined); setDeclared({}); setReason(''); setTaskGoalAchieved(false); } catch (cause) { setSubmittedFingerprint(null); setError(formatExperienceError(cause)); } finally { setBusy(false); } })(); }}>提交适用性判断</Button>
      </div>
    </Modal>
  </>;
}
