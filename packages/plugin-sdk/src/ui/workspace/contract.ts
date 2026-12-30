// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity as checkedUiIdentity, type ClientRequestIdentity } from "../../../../../framework/shared/plugin-contracts/calls.js";
export type UiRequestIdentity = ClientRequestIdentity;
export { checkedUiIdentity };
export interface ProjectLocation { nodeId?: string; releaseId?: string; featureId?: string }
export interface DemoTaskDraft {
  id: string;
  title: string;
  type: string;
  owner: string;
  version: string;
  due: string;
  status: string;
  goal: string;
  scope: string;
  criteria: string[];
  sourceIds: string[];
  origin: string;
}
export type ProjectPage = "content" | "management" | "delivery" | "release" | "settings";
export const projectPages = [
  ["content", "概览"],
  ["management", "任务"],
  ["delivery", "协同工作区"],
  ["settings", "设置"],
  ["release", "发布跟踪"],
] as const;
export interface IntakeDemoInput {
  schema: "intake-demo-v1";
  workspace?: DemoWorkspaceInput;
  role: string;
  tasks: DemoTaskDraft[];
}
export interface IntakeDemoIntent {
  type: "demo.task-draft";
  draft: DemoTaskDraft;
}
export function isTaskDraftIntent(value: unknown): value is IntakeDemoIntent {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<IntakeDemoIntent>,
    d = v.draft;
  return (
    v.type === "demo.task-draft" &&
    !!d &&
    [
      "id",
      "title",
      "type",
      "owner",
      "version",
      "due",
      "status",
      "goal",
      "scope",
      "origin",
    ].every((key) => typeof d[key as keyof DemoTaskDraft] === "string") &&
    Array.isArray(d.criteria) &&
    d.criteria.every((x) => typeof x === "string") &&
    Array.isArray(d.sourceIds) &&
    d.sourceIds.every((x) => typeof x === "string")
  );
}

export interface DemoWorkTarget {
  page: "management" | "delivery" | "release";
  item?: string;
  sources?: string[];
  task?: string;
  node?: string;
  version?: string;
  phase?: "prep" | "post";
  feature?: string;
}
export interface DemoWorkContext {
  projectId: string;
  key: string;
  target: DemoWorkTarget;
  title: string;
  short: string;
  location: string;
  status: string;
  action: string;
  alternatives: string[];
  inputs: string[];
  criteria: string[];
  resultTitle: string;
  resultText: string;
  owner: string;
}
export interface DemoWorkDraft {
  jobId: string;
  context: DemoWorkContext;
}
export interface DemoWorkspaceInput {
  schema: "project-workspace-v2";
  selection?: { id: number; target: DemoWorkTarget };
  closeDetails?: number;
  draft?: DemoWorkDraft;
}
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
export function workKey(target: DemoWorkTarget): string {
  if (target.page === "management")
    return `management:${target.item}${target.sources?.length ? ":" + [...target.sources].sort().join("+") : ""}`;
  if (target.page === "delivery")
    return `delivery:${target.task}:${target.node}`;
  return `release:${target.version}:${target.phase}:${target.feature ?? "version"}`;
}
export function isWorkTarget(value: unknown): value is DemoWorkTarget {
  if (
    !isRecord(value) ||
    !["management", "delivery", "release"].includes(String(value.page))
  )
    return false;
  if (
    ["item", "task", "node", "version", "feature"].some(
      (key) => value[key] !== undefined && typeof value[key] !== "string",
    )
  )
    return false;
  if (value.sources !== undefined && !isStringArray(value.sources))
    return false;
  if (value.page === "management") return typeof value.item === "string";
  if (value.page === "delivery")
    return typeof value.task === "string" && typeof value.node === "string";
  return (
    typeof value.version === "string" &&
    ["prep", "post"].includes(String(value.phase))
  );
}
export function isWorkContext(value: unknown): value is DemoWorkContext {
  return (
    isRecord(value) &&
    isWorkTarget(value.target) &&
    [
      "projectId",
      "key",
      "title",
      "short",
      "location",
      "status",
      "action",
      "resultTitle",
      "resultText",
      "owner",
    ].every((key) => typeof value[key] === "string") &&
    ["alternatives", "inputs", "criteria"].every((key) =>
      isStringArray(value[key]),
    ) &&
    value.key === workKey(value.target)
  );
}
export function isWorkspaceInput(value: unknown): value is DemoWorkspaceInput {
  if (!isRecord(value) || value.schema !== "project-workspace-v2") return false;
  if (
    value.selection !== undefined &&
    (!isRecord(value.selection) ||
      !Number.isSafeInteger(value.selection.id) ||
      !isWorkTarget(value.selection.target))
  )
    return false;
  if (
    value.closeDetails !== undefined &&
    !Number.isSafeInteger(value.closeDetails)
  )
    return false;
  return (
    value.draft === undefined ||
    (isRecord(value.draft) &&
      typeof value.draft.jobId === "string" &&
      isWorkContext(value.draft.context))
  );
}
export interface RealProjectView {
  schema: "project-workspace-real-v1";
  projectId: string;
  teamId: string;
  subject: string;
  canWrite: boolean;
  requestIdentity: UiRequestIdentity;
  location?: ProjectLocation;
  managementView?: "inputs" | "discussions";
  work?: RealWorkTarget | null;
}
export interface RealProjectStageSelection {stage:"content"|"inputs"|"discussions"|"versions"|"delivery"|"release";inputs:Array<{sourceId:string;inputId:string;digest:string}>;sourceIds:string[];objects?:Array<{kind:"discussion"|"mission"|"task";id:string;revision:number}>}
function validStageSelection(value:unknown):value is RealProjectStageSelection {
  if(!isRecord(value)||!["content","inputs","discussions","versions","delivery","release"].includes(String(value.stage))||!isStringArray(value.sourceIds)||!Array.isArray(value.inputs))return false;
  if(value.objects!==undefined&&(!Array.isArray(value.objects)||value.objects.length>100||!value.objects.every(o=>isRecord(o)&&["discussion","mission","task"].includes(String(o.kind))&&typeof o.id==="string"&&Number.isSafeInteger(o.revision))))return false;
  return value.inputs.length<=100&&value.sourceIds.length<=100&&value.inputs.every(ref=>isRecord(ref)&&typeof ref.sourceId==="string"&&typeof ref.inputId==="string"&&typeof ref.digest==="string"&&/^[a-f0-9]{64}$/.test(ref.digest));
}
export type RealWorkTarget = { projectId: string; title: string } & (
  | { kind: "project-stage"; selection: RealProjectStageSelection; purpose: string }
  | { kind: "discussion"; discussionId: string; revision: number }
  | { kind: "mission"; missionId: string; intent: string }
  | { kind: "task-node"; taskId: string; nodeId: string }
  | { kind: "release"; versionId: string; jobKind: "plan-version" | "prepare-release" | "track-release" | "verify-feature"; featureId?: string; releaseId?: string }
);
export function realWorkTarget(value: unknown, projectId: string): RealWorkTarget {
  if (!isRecord(value) || value.projectId !== projectId || typeof value.title !== "string" ||
    !(value.kind === "project-stage" && validStageSelection(value.selection) && typeof value.purpose === "string" && !!value.purpose.trim() ||
      value.kind === "mission" && typeof value.missionId === "string" && !!value.missionId && typeof value.intent === "string" && !!value.intent.trim() ||
      value.kind === "discussion" && typeof value.discussionId === "string" && Number.isSafeInteger(value.revision) ||
      value.kind === "task-node" && typeof value.taskId === "string" && typeof value.nodeId === "string" ||
      value.kind === "release" && typeof value.versionId === "string" && ["plan-version", "prepare-release", "track-release", "verify-feature"].includes(String(value.jobKind)) &&
      (value.featureId === undefined || typeof value.featureId === "string") && (value.releaseId === undefined || typeof value.releaseId === "string"))) throw new Error("真实作业显示引用无效");
  return value as unknown as RealWorkTarget;
}
export function realProjectView(value: unknown): RealProjectView {
  if (!isRecord(value) || value.schema !== "project-workspace-real-v1" ||
    typeof value.projectId !== "string" || !value.projectId ||
    typeof value.teamId !== "string" || !value.teamId ||
    typeof value.subject !== "string" || !value.subject || typeof value.canWrite !== "boolean" ||
    (value.managementView !== undefined && value.managementView !== "inputs" && value.managementView !== "discussions"))
    throw new Error("真实项目显示上下文无效");
  if (value.location !== undefined && (!isRecord(value.location) || Object.entries(value.location).some(([key, item]) => !["nodeId", "releaseId", "featureId"].includes(key) || typeof item !== "string" || !item))) throw new Error("项目显示位置无效");
  if (checkedUiIdentity(value.requestIdentity).subject !== value.subject) throw new Error("项目显示主体与请求身份不匹配");
  return value as unknown as RealProjectView;
}
