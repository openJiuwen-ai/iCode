// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity as checkedUiIdentity, type ClientRequestIdentity } from "../../../../../framework/shared/plugin-contracts/calls.js";
export type UiRequestIdentity = ClientRequestIdentity;
export { checkedUiIdentity };
export interface ProjectLocation { nodeId?: string; releaseId?: string; featureId?: string }
export type ProjectPage = "content" | "management" | "delivery" | "release" | "settings";
export const projectPages = [
  ["content", "概览"],
  ["management", "任务"],
  ["delivery", "协同工作区"],
  ["settings", "设置"],
  ["release", "发布跟踪"],
] as const;
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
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
