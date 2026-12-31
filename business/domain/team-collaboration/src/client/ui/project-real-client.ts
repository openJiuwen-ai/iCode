// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { DeliveryCommand } from "../../../contracts/commands.js";
import { checkedDeliveryCommand } from "../../../contracts/commands.js";
import type { DeliveryTask, TaskContext, TaskSummary } from "../../../contracts/contract.js";
import type { ReleaseCommand, ReleaseView } from "../../../contracts/releases.js";
import type { PublishedTemplate, VersionRef, WorkflowClientCommand } from "../../../../collaboration-workflow/contracts/contract.js";
import { ownerCall, ProjectRequestError, record, versioned } from "@icode-teams/plugin-sdk/ui/workspace";

export function deliveryCall(context: UiMountContext, command: DeliveryCommand, signal: AbortSignal) {
  try { checkedDeliveryCommand(command); } catch (error) { throw new ProjectRequestError(error instanceof Error ? error.message : "输入无效", 400); }
  return ownerCall(context, "team-collaboration", command, signal);
}
export const releaseCall = (context: UiMountContext, command: ReleaseCommand, signal: AbortSignal) => ownerCall(context, "team-collaboration", command, signal);
export const workflowCall = (context: UiMountContext, command: WorkflowClientCommand, signal: AbortSignal) => ownerCall(context, "collaboration-workflow", command, signal);
export async function taskList(context: UiMountContext, projectId: string, signal: AbortSignal): Promise<TaskSummary[]> {
  const value = versioned(await deliveryCall(context, { action: "task.summary.list", projectId }, signal));
  if (!Array.isArray(value.tasks) || value.tasks.some(item => { const task = record(item); return task.projectId !== projectId || typeof task.taskId !== "string" || typeof task.title !== "string" || !["not-started", "in-progress", "awaiting-confirmation", "confirmed"].includes(String(task.status)) || !Number.isSafeInteger(task.revision) || !Number.isSafeInteger(record(task.nodeCounts).total) || !Number.isSafeInteger(record(task.nodeCounts).confirmed); })) throw new Error("任务列表响应格式无效");
  return value.tasks as TaskSummary[];
}
export function taskRecord(value: unknown, projectId: string, taskId: string): DeliveryTask {
  const task = versioned(record(value).task), workflow = record(task.workflow), agreement = record(task.agreement);
  if (task.projectId !== projectId || task.taskId !== taskId || !Array.isArray(task.nodes) || !Array.isArray(task.results) || !Array.isArray(task.artifacts) ||
    !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges) || typeof agreement.title !== "string" || !Array.isArray(agreement.acceptanceCriteria)) throw new Error("任务详情响应格式无效");
  return task as unknown as DeliveryTask;
}
export function taskContext(value: unknown, projectId: string, taskId: string, nodeId: string): TaskContext {
  const result = versioned(value), node = record(result.node), definition = record(result.definition);
  if (result.projectId !== projectId || result.taskId !== taskId || node.nodeId !== nodeId || definition.nodeId !== nodeId ||
    !Number.isSafeInteger(node.revision) || !Array.isArray(result.allowedActions) || !Array.isArray(result.results) ||
    !Array.isArray(result.adoptions) || !Array.isArray(result.artifacts) || !Array.isArray(result.contributions)) throw new Error("节点上下文响应格式无效");
  record(result.currentBasis);
  return value as TaskContext;
}
export function releaseView(value: unknown, projectId: string, versionId: string): ReleaseView {
  const result = versioned(value), version = versioned(result.version), plan = record(version.plan);
  if (version.projectId !== projectId || version.versionId !== versionId || !Number.isSafeInteger(version.revision) ||
    typeof plan.label !== "string" || !Array.isArray(plan.features) || !Array.isArray(version.releases) || !Array.isArray(version.observations) ||
    !Array.isArray(version.evidence) || !Array.isArray(version.confirmations) || !Array.isArray(version.issues) || !Array.isArray(result.staleTasks) || !Array.isArray(result.featureTracking)) throw new Error("发布详情响应格式无效");
  return value as ReleaseView;
}
export interface TemplateChoice { template: VersionRef; title: string }
export async function templateList(context: UiMountContext, teamId: string, signal: AbortSignal): Promise<TemplateChoice[]> {
  const value = versioned(await workflowCall(context, { action: "template.list", teamId }, signal));
  if (!Array.isArray(value.templates) || value.templates.some(item => { const v = record(item), ref = record(v.template); return typeof v.title !== "string" || typeof ref.id !== "string" || typeof ref.version !== "string"; })) throw new Error("流程模板列表响应格式无效");
  return value.templates as TemplateChoice[];
}
export async function publication(context: UiMountContext, teamId: string, serialized: string, signal: AbortSignal) {
  let ref: VersionRef;
  try { const value = record(JSON.parse(serialized)); if (typeof value.id !== "string" || typeof value.version !== "string") throw new Error(); ref = { id: value.id, version: value.version }; }
  catch { throw new ProjectRequestError("请选择已发布流程版本", 400); }
  const value = versioned(await workflowCall(context, { action: "template.read", teamId, template: ref }, signal));
  const manifest = record(value.manifest);
  if (value.teamId !== teamId || record(value.template).id !== ref.id || record(value.template).version !== ref.version || typeof manifest.manifestSha256 !== "string") throw new Error("流程发布身份不匹配");
  return { provider: "collaboration-workflow", kind: "template", id: ref.id, version: ref.version, digest: (value as unknown as PublishedTemplate).manifest.manifestSha256 };
}
export const taskStatus: Record<string, string> = { "not-started": "待开始", "in-progress": "进行中", "awaiting-confirmation": "待确认", confirmed: "已确认", ready: "可推进", waiting: "等待上游", rework: "待补充", retired: "已移除", "not-required": "本次不需要", submitted: "已提交", "changes-requested": "要求补充" };

export function deliveryNodeOverview(value: Pick<TaskContext, "node" | "contributions" | "results">) {
  const result = value.node.currentResultId ? value.results.find(item => item.resultId === value.node.currentResultId && item.nodeId === value.node.nodeId) : undefined;
  if (value.node.currentResultId && !result) throw new Error("节点当前成果缺失");
  const contributions = value.contributions.filter(item => item.nodeId === value.node.nodeId).toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const conclusionStatus = !result ? "尚无结论" : value.node.status === "confirmed" && result.status === "confirmed" ? "已确认" : value.node.status === "awaiting-confirmation" && result.status === "submitted" ? "待确认" : "待更新";
  return { result, progress: contributions.findLast(item => item.kind === "progress"), question: contributions.findLast(item => item.kind === "question"), conclusionStatus };
}
