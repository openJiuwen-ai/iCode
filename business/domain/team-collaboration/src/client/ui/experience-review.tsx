// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useRef, useState } from "react";
import { Alert, Button, Checkbox, Drawer, Input, Radio, Space, Tag, Tooltip, Typography } from "antd";
import type { ProjectExperienceInput } from "@icode-teams/plugin-sdk/ui/workspace";
import { formatExperienceError, LiveExperienceController, type ProjectExperienceController } from "./experience-live.js";
import type { PreviewDraft, PreviewNode, PreviewTask, Submission } from "./experience-model.js";
import { canDecideNode, experienceMemberName, taskStatus } from "./experience-model.js";
import { formatDateTime, formatRelativeTime, normalizeNodeDisplayText } from "./experience-reading.js";
import type { DialogState } from "./experience-edit-session.js";
import { ux } from "./experience-style.js";

type Deliverable = NonNullable<PreviewTask["workflow"]["nodes"][number]["deliverables"]>[number];

export function orderedReviewResults(submissions: readonly Submission[]): { entry: Submission; version: number }[] {
  return submissions
    .map((entry, index) => ({ entry, index, time: Date.parse(entry.at) }))
    .sort((a, b) => (a.time - b.time) || (a.index - b.index))
    .map(({ entry }, index) => ({ entry, version: index + 1 }))
    .reverse();
}

export function ReviewDrawer({
  open,
  input,
  controller,
  state,
  task,
  node,
  dialogState,
  setDialog,
  notice,
  isAnalysis,
  requiredDeliverables,
  willCompleteTask,
  otherOpenRequiredCount,
  completion,
}: {
  open: boolean;
  input: ProjectExperienceInput;
  controller: ProjectExperienceController;
  state: ReturnType<ProjectExperienceController["getSnapshot"]>;
  task: PreviewTask;
  node: PreviewNode;
  dialogState: DialogState;
  setDialog(next: Partial<DialogState>): void;
  notice(text: string): void;
  isAnalysis: boolean;
  requiredDeliverables: readonly Deliverable[];
  willCompleteTask: boolean;
  otherOpenRequiredCount: number;
  completion?: string;
}) {
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [waivers, setWaivers] = useState<Record<string, { checked: boolean; reason: string }>>({});
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const readonly = input.access === "public";
  const taskStopped = task.lifecycle !== "active" || taskStatus(task) === "已完成";
  const current = task.requirements.at(-1);
  const flowVersion = Number(task.workflow.version);
  const draftKey = `${input.actor.id}:${task.id}:${node.id}:complete`;
  const draft = state.drafts[draftKey] ?? {};
  const saveDraft = (key: string, patch: PreviewDraft) => controller instanceof LiveExperienceController
    ? controller.draft(key, patch, { taskId: task.id, nodeId: node.id })
    : controller.draft(key, patch);
  const people: Readonly<Record<string, string>> = { ...state.people, ...task.people };
  const memberName = (id: string, role: string) => experienceMemberName(input.members, id, role, people);
  const canDecide = canDecideNode(input, task, node);
  const pendingCompletion = node.requested?.status === "已完成" ? node.requested : undefined;
  const results = orderedReviewResults(node.submissions);
  const selectedResultId = draft.submissionId ?? dialogState.completionResultId ?? pendingCompletion?.resultId ?? results[0]?.entry.id ?? "";
  const selectedResult = node.submissions.find(entry => entry.id === selectedResultId);
  useEffect(() => {
    if (!open) return;
    return () => {
      if (controller instanceof LiveExperienceController) controller.materials?.closePreview();
    };
  }, [controller, selectedResultId, open]);
  const needsConfirmation = state.live && (isAnalysis || willCompleteTask);
  const downstream = task.workflow.edges
    .filter(edge => edge.from === node.id)
    .map(edge => task.nodes.find(entry => entry.id === edge.to))
    .filter((entry): entry is PreviewNode => !!entry);
  const flowLine = willCompleteTask
    ? downstream.length ? "通过后任务完成" : "通过后任务完成，无后续节点"
    : downstream.length
      ? `通过后进入：${downstream.map(entry => normalizeNodeDisplayText(entry.title)).join("、")}`
      : otherOpenRequiredCount > 0 ? `通过后本节点完成，另有 ${otherOpenRequiredCount} 个节点未完成` : "通过后本节点完成";
  const confirmationLabel = isAnalysis && willCompleteTask
    ? `确认任务目标已达成，并沿用流程 v${flowVersion}`
    : isAnalysis ? `确认沿用流程 v${flowVersion}` : "确认任务目标已达成";
  const basis = JSON.stringify([open, task.id, node.id, node.status, node.submissions.length, current?.version, task.workflow.version]);
  const previousBasis = useRef(basis);
  useEffect(() => {
    if (saving || previousBasis.current === basis) return;
    previousBasis.current = basis;
    setConfirmed(false); setWaivers({}); setRejecting(false); setRejectReason(""); setError("");
  }, [basis, saving]);

  const materialMatches = (m: PreviewTask["materials"][number], predicate: (entry: { nodeId?: string; submissionId?: string; deliverableKey?: string }) => boolean) =>
    m.links ? m.links.some(entry => entry.current === true && predicate(entry)) : predicate(m);
  const deliverableStatuses = requiredDeliverables.map(spec => {
    const hasNodeDeliverable = task.materials.some(m => materialMatches(m, entry => entry.nodeId === node.id && entry.deliverableKey === spec.key));
    const ready = Boolean(selectedResultId) && task.materials.some(m => materialMatches(m, entry => entry.nodeId === node.id && entry.submissionId === selectedResultId && entry.deliverableKey === spec.key));
    const status: "ready" | "pending-selection" | "unlinked-result" | "missing" = ready
      ? "ready"
      : !selectedResultId && hasNodeDeliverable ? "pending-selection" : hasNodeDeliverable ? "unlinked-result" : "missing";
    const files = task.materials.filter(m => m.kind === '文件' && m.links?.some(link =>
      link.current && link.nodeId === node.id && link.roundId === node.roundId &&
      link.submissionId === selectedResultId && link.deliverableKey === spec.key));
    return { spec, ready, status, files };
  });
  const waivedList = deliverableStatuses
    .filter(({ spec, ready }) => !ready && spec.waivable !== false && waivers[spec.key]?.checked)
    .map(({ spec }) => ({ key: spec.key, reason: (waivers[spec.key]?.reason ?? "").trim() }));

  const close = () => { setError(""); setRejecting(false); setRejectReason(""); setDialog({ dialog: "" }); };
  const perform = async (action: () => Promise<void>) => {
    if (saving) return;
    setError("");
    setSaving(true);
    try { await action(); } catch (cause) { setError(formatExperienceError(cause)); } finally { setSaving(false); }
  };
  const approve = () => perform(async () => {
    if (taskStopped) throw new Error("请先重开任务后再推进");
    if (waivedList.some(item => !item.reason)) throw new Error("请填写豁免理由");
    await controller.complete(
      input, task.id, node.id, selectedResultId,
      confirmed && willCompleteTask,
      confirmed && isAnalysis ? { flowRevision: flowVersion } : undefined,
      waivedList.length ? waivedList : undefined,
    );
    controller.clearDraft(draftKey);
    close();
    notice(canDecide ? "已验收通过" : "验收申请已提交，等待 Owner 验收");
  });
  const reject = () => perform(async () => {
    const reason = rejectReason.trim();
    if (!reason) throw new Error("请填写退回原因");
    await controller.rejectCompletion(input, task.id, node.id, reason);
    controller.clearDraft(draftKey);
    close();
    notice("已退回修改");
  });
  const startReject = () => {
    if (pendingCompletion) { setRejecting(true); return; }
    setDialog({ dialog: "sessions" });
  };

  const requestDisabledReason = saving
    ? undefined
    : readonly
      ? "只读访问无法申请验收"
      : taskStopped
        ? "任务已结束，请先重开后再申请"
        : !node.submissions.length
          ? "请先提交验证成果后再申请验收"
          : !selectedResultId
            ? "请先选择要申请验收的成果"
            : needsConfirmation && !confirmed
              ? `请先勾选「${confirmationLabel}」`
              : undefined;
  const approveDisabledReason = saving
    ? undefined
    : readonly
      ? "只读访问无法执行验收"
      : taskStopped
        ? "任务已结束，请先重开后再验收"
        : !node.submissions.length
          ? "请先提交验证成果后再验收通过"
          : !selectedResultId
            ? "请先选择要验收的成果"
            : needsConfirmation && !confirmed
              ? `请先勾选「${confirmationLabel}」`
              : undefined;
  const requestButton = <Button type="primary" loading={saving} disabled={readonly || taskStopped || saving || !node.submissions.length || !selectedResultId || (needsConfirmation && !confirmed)} onClick={() => void approve()}>提交验收申请</Button>;
  const approveButton = <Button type="primary" loading={saving} disabled={readonly || taskStopped || saving || !node.submissions.length || !selectedResultId || (needsConfirmation && !confirmed)} onClick={() => void approve()}>验收通过</Button>;

  const footer = !canDecide
    ? <Space style={{ display: "flex", justifyContent: "flex-end" }}>
        <Button disabled={saving} onClick={() => { saveDraft(`${input.actor.id}:${task.id}:${node.id}:submit`, { status: "已完成" }); setDialog({ dialog: "submit" }); }}>提交新成果</Button>
        {requestDisabledReason
          ? <Tooltip title={requestDisabledReason}><span style={{ display: "inline-flex" }}>{requestButton}</span></Tooltip>
          : requestButton}
      </Space>
    : rejecting
      ? <Space style={{ display: "flex", justifyContent: "flex-end" }}>
          <Button disabled={saving} onClick={() => { setRejecting(false); setError(""); }}>取消</Button>
          <Button type="primary" danger loading={saving} disabled={readonly || taskStopped || saving || !rejectReason.trim()} onClick={() => void reject()}>确认退回</Button>
        </Space>
      : <Space style={{ display: "flex", justifyContent: "flex-end" }}>
          {pendingCompletion
            ? <Button disabled={readonly || taskStopped || saving} onClick={startReject}>退回修改</Button>
            : <Tooltip title="在 iCode 中发起返工"><Button disabled={readonly || taskStopped || saving} onClick={startReject}>退回修改</Button></Tooltip>}
          {approveDisabledReason
            ? <Tooltip title={approveDisabledReason}><span style={{ display: "inline-flex" }}>{approveButton}</span></Tooltip>
            : approveButton}
        </Space>;

  return <Drawer
    title={`${canDecide ? "验收" : "申请验收"} · ${task.title}`}
    open={open}
    onClose={close}
    size="min(600px, 100vw)"
    destroyOnHidden
    closable={!saving}
    mask={{ closable: !saving }}
    keyboard={!saving}
    footer={footer}
  >
    <div style={{ ...ux.stack, gap: 16 }}>
      {error && <Alert type="error" title={error} showIcon />}
      <strong style={{ fontSize: 16 }}>{node.title}</strong>
      {completion && <p style={{ ...ux.copy, margin: 0 }}>{normalizeNodeDisplayText(completion)}</p>}
      {results.length === 0
        ? <Typography.Text type="secondary">当前节点暂无成果</Typography.Text>
        : <Radio.Group
            aria-label="验收成果"
            value={selectedResultId || undefined}
            disabled={saving || rejecting}
            onChange={event => saveDraft(draftKey, { ...draft, submissionId: event.target.value })}
            style={{ display: "grid", gap: 8, width: "100%" }}
          >
            {results.map(({ entry, version }) => {
              const selected = entry.id === selectedResultId;
              return <Radio
                key={entry.id}
                value={entry.id}
                aria-label={`成果 v${version}`}
                style={{
                  display: "flex", alignItems: "flex-start", margin: 0, padding: "12px 14px", borderRadius: 8, width: "100%",
                  border: `1px solid ${selected ? "var(--ui-color-primary)" : "var(--ui-color-border)"}`,
                  background: selected ? "var(--ui-color-primary-faint)" : "var(--ui-color-surface)",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ ...ux.row, gap: 6 }}>
                    <strong>v{version}</strong>
                    <span style={{ color: "var(--ui-color-text-secondary)" }}>{memberName(entry.author, "提交者")}</span>
                    <time style={ux.muted} dateTime={entry.at} title={formatDateTime(entry.at)}>{formatRelativeTime(entry.at)}</time>
                    {pendingCompletion?.resultId === entry.id && <Tag color="processing" style={{ margin: 0 }}>待验收</Tag>}
                  </div>
                  <Typography.Paragraph
                    style={{ margin: "6px 0 0", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--ui-color-text)" }}
                    ellipsis={{ rows: 2, expandable: "collapsible", symbol: expanded => expanded ? "收起" : "展开" }}
                  >{entry.text}</Typography.Paragraph>
                </div>
              </Radio>;
            })}
          </Radio.Group>}
      {selectedResult && current && selectedResult.basis !== current.version && <Alert type="warning" showIcon title={`所选成果依据要求 v${selectedResult.basis}，当前为 v${current.version}`} />}
      {deliverableStatuses.length > 0 && <div style={{ ...ux.stack, gap: 8 }}>
        {deliverableStatuses.map(({ spec, status, files }) => {
          const waiver = waivers[spec.key] ?? { checked: false, reason: "" };
          const tagColor = status === "ready" ? "success" : status === "pending-selection" ? "blue" : "warning";
          const tagLabel = status === "ready" ? "已就绪" : status === "pending-selection" ? "已发布 · 请先选成果" : status === "unlinked-result" ? "未关联所选成果" : "待上传";
          return <div key={spec.key} style={{ padding: "8px 10px", borderRadius: 8, border: ux.line, background: "var(--ui-color-surface-sunken)" }}>
            <div style={{ ...ux.row, justifyContent: "space-between" }}>
              <Space size={6} wrap>
                <strong>{spec.name}</strong>
                <Tag style={{ margin: 0 }} color={tagColor}>{tagLabel}</Tag>
                {spec.waivable === false && status !== "ready" && status !== "pending-selection" && <Tag style={{ margin: 0 }}>不可豁免</Tag>}
              </Space>
              {status !== "ready" && status !== "pending-selection" && <Button size="small" onClick={() => { saveDraft(`${input.actor.id}:${task.id}:${node.id}:material`, { materialScope: "node", submissionId: selectedResultId || undefined, deliverableKey: spec.key }); setDialog({ dialog: "material" }); }}>去添加材料</Button>}
            </div>
            {controller instanceof LiveExperienceController && files.map(file =>
              <Button type="link" key={`${file.id}:${file.version}`} size="small" onClick={() => {
                try { controller.previewMaterial(task.id, file, files.map(item => [item])); }
                catch (cause) { setError(formatExperienceError(cause)); }
              }}>{file.title} · v{file.version}</Button>)}
            {status !== "ready" && status !== "pending-selection" && canDecide && spec.waivable !== false && <div style={{ marginTop: 8, ...ux.stack, gap: 6 }}>
              <Checkbox checked={waiver.checked} disabled={saving} onChange={event => setWaivers(prev => ({ ...prev, [spec.key]: { ...waiver, checked: event.target.checked } }))}>Owner 豁免</Checkbox>
              {waiver.checked && <Input aria-label={`豁免理由：${spec.name}`} placeholder="豁免理由" maxLength={500} value={waiver.reason} disabled={saving} onChange={event => setWaivers(prev => ({ ...prev, [spec.key]: { ...waiver, reason: event.target.value } }))} />}
            </div>}
          </div>;
        })}
      </div>}
      {state.live && <div role="note" aria-label="验收后流程" style={{ ...ux.stack, gap: 8, paddingTop: 12, borderTop: ux.line }}>
        <span style={{ color: "var(--ui-color-text-secondary)" }}>{flowLine}</span>
        {needsConfirmation && <Checkbox checked={confirmed} disabled={saving || rejecting} onChange={event => setConfirmed(event.target.checked)}>{confirmationLabel}</Checkbox>}
      </div>}
      {rejecting && <Input.TextArea
        aria-label="退回原因"
        placeholder="退回原因"
        autoFocus
        rows={4}
        maxLength={2000}
        value={rejectReason}
        disabled={saving}
        onChange={event => setRejectReason(event.target.value)}
      />}
    </div>
  </Drawer>;
}
