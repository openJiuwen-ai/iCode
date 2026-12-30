// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import { checkedMissionCommand, type Mission, type MissionCommand, type MissionResource, type MissionWork } from "../../../contracts/mission.js";
import type { ResourceVersion, TaskSummary, TaskNodeDefinition, ResultDraft } from "../../../contracts/contract.js";
import { checkedResourceVersion } from "../../../contracts/commands.js";
import { ownerCall, ProjectRequestError, record } from "@icode-teams/plugin-sdk/ui/workspace";

export function missionCall(context: UiMountContext, command: MissionCommand, signal: AbortSignal): Promise<unknown> {
  try { checkedMissionCommand(command); }
  catch (cause) { throw new ProjectRequestError(cause instanceof Error ? cause.message : "任务上下文请求无效", 400); }
  return ownerCall(context, "team-collaboration", command, signal);
}
export interface MissionPage<T> { items: T[]; complete: boolean; nextCursor: string | null }
export function missionPage<T>(raw: unknown, check: (value: unknown) => T): MissionPage<T> {
  const value = record(raw);
  if (!Array.isArray(value.items) || typeof value.complete !== "boolean" || !(value.nextCursor === null || typeof value.nextCursor === "string") || value.complete !== (value.nextCursor === null) || !value.complete && (!value.items.length || !value.nextCursor)) throw new Error("任务上下文分页响应无效");
  return { items: value.items.map(check), complete: value.complete, nextCursor: value.nextCursor };
}
export function missionRecord(raw: unknown, projectId: string, missionId?: string): Mission {
  const value = record(raw);
  if (value.projectId !== projectId || typeof value.missionId !== "string" || missionId !== undefined && value.missionId !== missionId || typeof value.title !== "string" || typeof value.goal !== "string" || typeof value.ownerId !== "string" || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1 || !["open", "closed"].includes(String(value.lifecycle)) || !Array.isArray(value.participantIds) || !Array.isArray(value.sources)) throw new Error("任务上下文身份或内容不匹配");
  return value as unknown as Mission;
}
export interface MissionOverview {
  mission: Mission; formalAgreement: "confirmed" | "not-confirmed"; changeCursor: string;
  delivery: { summary: TaskSummary; latestProgress?:string|null; questions?:string[]; nodes?:Array<{nodeId:string;status:string}> } | null;
}
export async function missionOverview(context: UiMountContext, projectId: string, missionId: string, subject: string, signal: AbortSignal): Promise<MissionOverview> {
  const value = record(await missionCall(context, { action: "mission.overview", projectId, missionId }, signal));
  if (value.contractVersion !== 1 || value.subject !== subject || !["confirmed", "not-confirmed"].includes(String(value.formalAgreement)) || typeof value.changeCursor !== "string" || value.delivery !== null && typeof value.delivery !== "object") throw new Error("任务概要主体或约定状态无效");
  const mission = missionRecord(value.mission, projectId, missionId);
  if (value.delivery !== null) {
    const summary = record(record(value.delivery).summary);
    if (summary.taskId !== missionId || summary.projectId !== projectId || typeof summary.title !== "string") throw new Error("交付任务未保留统一任务身份");
  }
  return { mission, formalAgreement: value.formalAgreement as MissionOverview["formalAgreement"], delivery: value.delivery as MissionOverview["delivery"], changeCursor: value.changeCursor };
}
export async function missionList(context: UiMountContext, projectId: string, signal: AbortSignal, cursor?: string, planning: {versionId?:string;withoutVersion?:boolean} = {}) {
  return missionPage(await missionCall(context, { action: "mission.list", projectId, limit: 20, ...planning, ...(cursor ? { cursor } : {}) }, signal), value => missionRecord(value, projectId));
}
export function missionResource(raw: unknown, missionId: string): MissionResource {
  const value = record(raw), draft = checkedResourceVersion(value.draft), type = record(value.type);
  if (value.missionId !== missionId || value.resourceId !== draft.resourceId || !Number.isSafeInteger(value.revision) || typeof value.title !== "string" || typeof value.summary !== "string" || !Array.isArray(value.sections) || typeof type.id !== "string" || typeof type.version !== "string" || typeof type.digest !== "string") throw new Error("任务资料目录响应无效");
  return value as unknown as MissionResource;
}
export function missionWorkRecord(raw: unknown, projectId: string, missionId: string, actorId: string, workId: string): MissionWork {
  const value = record(raw);
  if (value.projectId !== projectId || value.missionId !== missionId || value.actorId !== actorId || value.workId !== workId || typeof value.intent !== "string" || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1 || !Array.isArray(value.attempts) || !value.attempts.length) throw new Error("任务作业身份或修订不匹配");
  for (const rawAttempt of value.attempts) {
    const attempt = record(rawAttempt), association = record(attempt.association), local = record(attempt.localReference);
    if (typeof attempt.requestId !== "string" || local.requestId !== attempt.requestId || !["not-started", "unknown", "confirmed", "failed"].includes(String(attempt.launch)) || !["not-recorded", "saved", "failed"].includes(String(association.status)) || association.status === "saved" && association.id !== workId) throw new Error("任务作业尝试与原关联不匹配");
  }
  return value as unknown as MissionWork;
}
export interface ResourceBody { resource: ResourceVersion; summary: string; sections: Array<{ id: string; title: string; content: string }>; complete: boolean; notReturned: string[] }
export async function missionResourceBody(context: UiMountContext, projectId: string, missionId: string, resource: ResourceVersion, signal: AbortSignal): Promise<ResourceBody> {
  const value = record(await missionCall(context, { action: "mission.resource.get", projectId, missionId, resource }, signal)), returned = checkedResourceVersion(value.resource);
  if (JSON.stringify(returned) !== JSON.stringify(checkedResourceVersion(resource)) || typeof value.summary !== "string" || !Array.isArray(value.sections) || value.sections.some(item => { const section = record(item); return typeof section.id !== "string" || typeof section.title !== "string" || typeof section.content !== "string"; }) || typeof value.complete !== "boolean" || !Array.isArray(value.notReturned) || value.notReturned.some(id => typeof id !== "string") || value.reading !== "returned" || value.adoption !== "not-recorded") throw new Error("任务资料正文版本不匹配");
  return value as unknown as ResourceBody;
}

export function resourceOutputs(data: FormData, definition: TaskNodeDefinition): NonNullable<ResultDraft["resources"]> {
  const outputs: NonNullable<ResultDraft["resources"]> = {};
  for (const [name, spec] of Object.entries(definition.outputResources ?? {})) {
    const selected = String(data.get(`resource:${name}`) ?? "");
    if (!selected) { if (spec.required) throw new ProjectRequestError(`请选择命名资料「${name}」的固定版本`, 400); continue; }
    try { outputs[name] = checkedResourceVersion(JSON.parse(selected)); }
    catch { throw new ProjectRequestError(`命名资料「${name}」的固定版本无效`, 400); }
  }
  return outputs;
}
