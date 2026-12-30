// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ProjectWork, ProjectWorkLaunchCommand } from '../../../contracts/work.js';
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { IntakeWorkClientCommand, DiscussionWorkAssociation } from "@icode-teams/plugin-sdk/foundation/intake-collaboration";
import type { CollaborationWorkCommand, CollaborationWorkSelection, MissionLaunchCommand } from "../../../contracts/work.js";
import type { TaskSessionAssociation } from "../../../contracts/contract.js";
import type { ReleaseAssociationResponse } from "../../../contracts/releases.js";
import type { RealWorkTarget } from "@icode-teams/plugin-sdk/ui/workspace";
import { contextIdentity, ownerCall, record, versioned } from "@icode-teams/plugin-sdk/ui/workspace";
import { captureWrite, clearPending } from "@icode-teams/plugin-sdk/ui/workspace";
import type { MissionWork } from "../../../contracts/mission.js";
import type { DirectoryBinding } from "@icode-teams/plugin-sdk/foundation/workspace";
import type { ReportedWorkSession } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import type { SessionOptions, SessionOwner, SessionCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { WorkLaunchInstance, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { missionCall, missionList, missionPage, missionWorkRecord } from "./project-real-mission-api.js";
import { deliveryCall, releaseCall, taskList } from "./project-real-client.js";

export interface RealWorkJob { associationId: string; requestId: string; revision?: number; target: RealWorkTarget; needsCheck: boolean; preparationPending?: boolean; reported?: ReportedWorkSession }
export interface OwnedWorkCommand { componentId: "requirement-intake" | "team-collaboration"; command: IntakeWorkClientCommand | CollaborationWorkCommand | MissionLaunchCommand | ProjectWorkLaunchCommand }
export interface RealWorkReply {
  receipt: WorkLaunchReceipt; associationId?: string; associationRevision?: number;
  partial: boolean; diagnostic?: string; work?: MissionWork; projectWork?: ProjectWork;
}
export async function invokeWork(context: UiMountContext, request: OwnedWorkCommand, target: RealWorkTarget, principal: string, signal: AbortSignal): Promise<RealWorkReply> {
  if (!("requestId" in request.command)) throw new Error("作业请求缺少固定身份");
  if (request.componentId === "requirement-intake" && context.regions?.has && !context.regions.has("task.intake")) throw new Error("需求采集插件未启用，无法执行讨论作业操作");
  const workCallTimeoutMs = 600_000;
  const requestId = request.command.requestId;
  const mutating = !request.command.action.endsWith(".get");
  const identityKey = "operationId" in request.command ? "operationId" : "requestId";
  const identity = "operationId" in request.command ? request.command.operationId : requestId;
  const requestIdentity = contextIdentity(context);
  const scope = `${requestIdentity.serviceBindingId}:${principal}:${target.projectId}:${request.command.action}:${identity}`;
  const capture = mutating ? captureWrite(signal, localStorage, principal, scope, identity, requestIdentity, identityKey) : null;
  try {
    const reply = decodeWorkReply(await ownerCall(context, request.componentId, request.command, signal, { timeoutMs: workCallTimeoutMs }), target, requestId, principal);
    if ("workId" in request.command && reply.associationId !== request.command.workId) throw new Error("任务回执未保留原 workId");
    if (capture?.current() && !reply.partial) clearPending(localStorage, scope, identity);
    return reply;
  } finally { capture?.dispose(); }
}
function selection(target: Exclude<RealWorkTarget, { kind: "discussion" | "mission" | "project-stage" }>): CollaborationWorkSelection {
  return target.kind === "task-node" ? { kind: "task-node", projectId: target.projectId, taskId: target.taskId, nodeId: target.nodeId }
    : { kind: "release", projectId: target.projectId, versionId: target.versionId, jobKind: target.jobKind, ...(target.featureId ? { featureId: target.featureId } : {}), ...(target.releaseId ? { releaseId: target.releaseId } : {}) };
}
export function workReadCommand(target: RealWorkTarget, action: "get" | "start" | "reconcile", job: Pick<RealWorkJob, "requestId" | "associationId">): OwnedWorkCommand {
  if (target.kind === "project-stage") return {componentId:"team-collaboration",command:{action:`project.launch.${action}`,projectId:target.projectId,workId:job.associationId,requestId:job.requestId}};
  if (target.kind === "mission") return { componentId: "team-collaboration", command: { action: `mission.launch.${action}`, projectId: target.projectId, missionId: target.missionId, workId: job.associationId, requestId: job.requestId } };
  return target.kind === "discussion" ? { componentId: "requirement-intake", command: { action: `discussion.work.${action}`, projectId: target.projectId, discussionId: target.discussionId, requestId: job.requestId, associationId: job.associationId } }
    : { componentId: "team-collaboration", command: { action: `collaboration.work.${action}`, selection: selection(target), requestId: job.requestId, ...(target.kind === "release" ? { associationId: job.associationId } : {}) } };
}
export function reviewProjectWorkCommand(target: Extract<RealWorkTarget, { kind: 'project-stage' }>, job: Pick<RealWorkJob, 'requestId' | 'associationId'>): OwnedWorkCommand {
  return { componentId: 'team-collaboration', command: { action: 'project.launch.review', projectId: target.projectId, workId: job.associationId, requestId: job.requestId } };
}
export function prepareWorkCommand(target: RealWorkTarget, requestId: string, owner: WorkLaunchInstance["owner"], binding: DirectoryBinding, associationId: string, configuration: { role: string; model: string }): OwnedWorkCommand {
  if (!configuration?.role?.trim() || !configuration?.model?.trim()) throw new Error("请明确选择原生角色与模型");
  const selectedConfiguration = { role: configuration.role, model: configuration.model };
  const directory = { bindingId: binding.bindingId, expectedRevision: binding.revision };
  if (target.kind === "project-stage") return {componentId:"team-collaboration",command:{action:"project.launch.prepare",projectId:target.projectId,workId:associationId,requestId,expectedRevision:0,selection:target.selection,purpose:target.purpose,owner,directory,configuration:selectedConfiguration,mode:{kind:"new"}}};
  if (target.kind === "mission") return { componentId: "team-collaboration", command: { action: "mission.launch.prepare", projectId: target.projectId, missionId: target.missionId, workId: associationId, requestId, intent: target.intent, expectedRevision: 0, owner, directory, configuration: selectedConfiguration, mode: { kind: "new" } } };
  return target.kind === "discussion" ? { componentId: "requirement-intake", command: { action: "discussion.work.prepare", projectId: target.projectId, discussionId: target.discussionId, requestId, expectedRevision: target.revision, owner, directory, configuration: selectedConfiguration } }
    : { componentId: "team-collaboration", command: { action: "collaboration.work.prepare", selection: selection(target), requestId, owner, directory, configuration: selectedConfiguration, mode: { kind: "new" }, ...(target.kind === "release" ? { association: { associationId, expectedRevision: 0 } } : {}) } };
}
export function savedContextWorkCommand(target: RealWorkTarget, requestId: string, settings: BoundWorkSettings, original: RealWorkReply): OwnedWorkCommand {
  if(target.kind !== "project-stage" || !original.projectWork) throw new Error("原项目作业上下文不可用");
  const work=original.projectWork;
  if(work.projectId!==target.projectId || original.associationId!==work.workId)throw new Error("原项目作业身份不匹配");
  const command=prepareWorkCommand(target,requestId,settings.instance.owner,settings.directory,work.workId,settings.configuration);
  if(command.command.action!=="project.launch.prepare")throw new Error("项目作业准备入口不匹配");
  return {...command,command:{...command.command,expectedRevision:work.revision,selection:work.selection,purpose:work.purpose}};
}
export function continueWorkCommand(target: RealWorkTarget, requestId: string, job: RealWorkJob, original: RealWorkReply): OwnedWorkCommand {
  if (original.receipt.recovery?.status === "missing") throw new Error("原会话未保存或已删除，无法继续恢复");
  if (original.receipt.diagnostics?.some(item => item.code === "session-mismatch") || original.receipt.hook?.status === "unavailable") throw new Error("原生恢复或 Hook 尚未核验，不能继续会话");
  if (original.partial || !original.receipt.native || original.receipt.launch !== "confirmed" || original.receipt.association.status !== "saved" || original.receipt.association.id !== job.associationId) throw new Error("原生身份或原关联尚未核验，不能继续会话");
  if(target.kind === "project-stage"){
    if(!original.projectWork)throw new Error("原项目作业不可用");
    return {componentId:"team-collaboration",command:{action:"project.launch.prepare",projectId:target.projectId,workId:job.associationId,requestId,expectedRevision:original.projectWork.revision,selection:original.projectWork.selection,purpose:original.projectWork.purpose,owner:original.receipt.intent.owner,directory:original.receipt.intent.directory,configuration:original.receipt.intent.configuration,mode:{kind:"continue",receiptId:job.requestId,associationId:job.associationId}}};
  }
  if (target.kind === "mission") {
    if (!original.work || original.work.workId !== job.associationId) throw new Error("原任务工作修订不可用");
    return { componentId: "team-collaboration", command: { action: "mission.launch.prepare", projectId: target.projectId, missionId: target.missionId, workId: job.associationId, requestId, expectedRevision: original.work.revision, intent: original.work.intent, owner: original.receipt.intent.owner, directory: original.receipt.intent.directory, configuration: original.receipt.intent.configuration, mode: { kind: "continue", receiptId: job.requestId, associationId: job.associationId } } };
  }
  if (target.kind === "discussion") {
    if (!original.associationRevision) throw new Error("原讨论关联修订不可用");
    return { componentId: "requirement-intake", command: { action: "discussion.work.continue", projectId: target.projectId, discussionId: target.discussionId, requestId, expectedRevision: target.revision, associationId: job.associationId, expectedAssociationRevision: original.associationRevision } };
  }
  if (target.kind === "release" && !original.associationRevision) throw new Error("原发布关联修订不可用");
  return { componentId: "team-collaboration", command: { action: "collaboration.work.prepare", selection: selection(target), requestId,
    owner: original.receipt.intent.owner, directory: original.receipt.intent.directory, configuration: original.receipt.intent.configuration,
    mode: { kind: "continue", receiptId: job.requestId, associationId: job.associationId }, ...(target.kind === "release" ? { association: { associationId: job.associationId, expectedRevision: original.associationRevision! } } : {}) } };
}
export function repairWorkCommand(target: RealWorkTarget, job: RealWorkJob, reply: RealWorkReply, operationId: string): OwnedWorkCommand {
  if (target.kind === "project-stage" || target.kind === "mission") return workReadCommand(target, "reconcile", job);
  if (target.kind === "discussion") return { componentId: "requirement-intake", command: { action: "discussion.work.associate", projectId: target.projectId, discussionId: target.discussionId, requestId: job.requestId, associationId: job.associationId } };
  if (target.kind === "task-node") return { componentId: "team-collaboration", command: { action: "collaboration.work.attach", selection: selection(target) as Extract<CollaborationWorkSelection, { kind: "task-node" }>, requestId: job.requestId, operationId } };
  if (!reply.associationRevision) throw new Error("发布关联修订不可用");
  return { componentId: "team-collaboration", command: { action: "collaboration.work.attach", selection: selection(target) as Extract<CollaborationWorkSelection, { kind: "release" }>, requestId: job.requestId, operationId, associationId: job.associationId, expectedRevision: reply.associationRevision } };
}
export async function workChoices(context: UiMountContext, target: RealWorkTarget, signal: AbortSignal): Promise<WorkLaunchInstance[]> {
  const command: OwnedWorkCommand = target.kind === "project-stage" ? {componentId:"team-collaboration",command:{action:"project.launch.instances",projectId:target.projectId,selection:target.selection}} : target.kind === "mission" ? { componentId: "team-collaboration", command: { action: "mission.launch.instances", projectId: target.projectId, missionId: target.missionId } } : target.kind === "discussion" ? { componentId: "requirement-intake", command: { action: "discussion.work.instances", projectId: target.projectId, discussionId: target.discussionId } }
    : { componentId: "team-collaboration", command: { action: "collaboration.work.instances", selection: selection(target) } };
  if (command.componentId === "requirement-intake" && context.regions?.has && !context.regions.has("task.intake")) throw new Error("需求采集插件未启用，无法读取讨论作业实例");
  const value = versioned(await ownerCall(context, command.componentId, command.command, signal));
  if (!Array.isArray(value.instances) || value.instances.some(item => { const v = record(item), owner = record(v.owner), capability = record(v.capability); return typeof v.name !== "string" || typeof owner.adapterId !== "string" || typeof owner.instanceId !== "string" || owner.environment !== "local" || !["supported", "unsupported", "unavailable"].includes(String(capability.status)); })) throw new Error("原生实例选择响应无效");
  return value.instances as WorkLaunchInstance[];
}
export async function workBindings(context: UiMountContext, projectId: string, principal: string, signal: AbortSignal): Promise<DirectoryBinding[]> {
  const project = versioned(await ownerCall(context, "project-management", { action: "project.get", projectId }, signal));
  if (project.subject !== principal || record(project.project).projectId !== projectId) throw new Error("读取目录期间账号或项目已变化");
  const value = versioned(await ownerCall(context, "project-management", { action: "binding.list", projectId }, signal));
  if (!Array.isArray(value.bindings) || value.bindings.some(item => { const v = record(item); return v.projectId !== projectId || typeof v.bindingId !== "string" || typeof v.root !== "string" || !Number.isSafeInteger(v.revision); })) throw new Error("项目本机目录列表响应无效");
  return value.bindings as DirectoryBinding[];
}
export interface BoundWorkSettings { instance: WorkLaunchInstance; directory: DirectoryBinding; configuration: { role: string; model: string }; roleLabel: string; modelLabel: string }
export function selectedWorkInstance(instances: WorkLaunchInstance[]): WorkLaunchInstance {
  const selected = instances.filter(item => item.selected === true);
  if (selected.length !== 1) throw new Error("请先在 Agent 管理中关联并选择当前 iCode 实例");
  if (selected[0].disabledReason || selected[0].capability.status !== "supported") throw new Error(selected[0].disabledReason ?? selected[0].capability.reason ?? "当前 iCode 实例不支持启动工作");
  return selected[0];
}
export async function boundWorkSettings(context: UiMountContext, target: RealWorkTarget, principal: string, signal: AbortSignal): Promise<BoundWorkSettings> {
  const instance = selectedWorkInstance(await workChoices(context, target, signal));
  const project = versioned(await ownerCall(context, "project-management", { action: "project.get", projectId: target.projectId }, signal));
  if (project.subject !== principal || record(project.project).projectId !== target.projectId) throw new Error("读取启动配置期间账号或项目已变化");
  const directory = versioned(await ownerCall(context, "project-management", { action: "binding.resolve", projectId: target.projectId }, signal));
  if (directory.valid !== true) throw new Error(`请在项目内容中修正本机目录：${typeof directory.diagnostic === "string" ? directory.diagnostic : "尚未关联有效的本机目录"}`);
  const binding = record(directory.binding);
  if (directory.subject !== principal || binding.projectId !== target.projectId || typeof binding.root !== "string" || typeof binding.bindingId !== "string" || !Number.isSafeInteger(binding.revision)) throw new Error("项目当前目录响应不匹配");
  const defaults = versioned(await ownerCall(context, "agent-management", { action: "work.defaults", owner: instance.owner }, signal));
  const owner = record(defaults.owner), configuration = record(defaults.configuration);
  if (owner.adapterId !== instance.owner.adapterId || owner.instanceId !== instance.owner.instanceId || owner.environment !== instance.owner.environment || ["role", "model", "roleLabel", "modelLabel"].some(key => typeof configuration[key] !== "string" || !(configuration[key] as string).trim())) throw new Error("当前 iCode 实例的默认启动配置无效");
  return { instance, directory: binding as unknown as DirectoryBinding, configuration: { role: configuration.role as string, model: configuration.model as string }, roleLabel: configuration.roleLabel as string, modelLabel: configuration.modelLabel as string };
}
export async function startBoundWork(context: UiMountContext, target: RealWorkTarget, principal: string, settings: BoundWorkSettings, requestId: string, associationId: string, signal: AbortSignal, savedContext?: RealWorkReply): Promise<RealWorkReply> {
  const command=savedContext && target.kind === "project-stage" ? savedContextWorkCommand(target,requestId,settings,savedContext) : prepareWorkCommand(target, requestId, settings.instance.owner, settings.directory, associationId, settings.configuration);
  const prepared = await invokeWork(context, command, target, principal, signal);
  if (!workAvailability(prepared).canStart || !prepared.associationId) return prepared;
  signal.throwIfAborted();
  return invokeWork(context, workReadCommand(target, "start", { requestId, associationId: prepared.associationId }), target, principal, signal);
}
export async function startExistingWork(context: UiMountContext, job: RealWorkJob, principal: string, original: RealWorkReply, continuationRequestId: string, signal: AbortSignal): Promise<RealWorkReply> {
  const availability = workAvailability(original);
  if (original.receipt.requestId !== job.requestId || original.associationId !== job.associationId) throw new Error("原作业与启动回执不匹配");
  if (availability.canReconcile) return invokeWork(context, workReadCommand(job.target, "reconcile", job), job.target, principal, signal);
  if (availability.canStart) return invokeWork(context, workReadCommand(job.target, "start", job), job.target, principal, signal);
  if (!availability.canContinue) throw new Error("当前作业暂不能启动，请在作业列表查看原因");
  const prepared = await invokeWork(context, continueWorkCommand(job.target, continuationRequestId, job, original), job.target, principal, signal);
  if (!workAvailability(prepared).canStart || !prepared.associationId) return prepared;
  signal.throwIfAborted();
  return invokeWork(context, workReadCommand(job.target, "start", { requestId: continuationRequestId, associationId: prepared.associationId }), job.target, principal, signal);
}
export function decodeWorkReply(value: unknown, target: RealWorkTarget, requestId: string, principal: string): RealWorkReply {
  const reply = record(value), receipt = versioned(reply.receipt), intent = record(receipt.intent), authority = record(receipt.authority), materials = record(receipt.materials);
  if (receipt.requestId !== requestId || authority.subject !== principal || typeof authority.serviceBinding !== "string" || !authority.serviceBinding || intent.projectId !== target.projectId ||
    !["not-started", "unknown", "confirmed", "failed"].includes(String(receipt.launch)) || !["blocked", "ready", "verification-required"].includes(String(receipt.preparation)) ||
    !["not-staged", "unknown", "composer-staged", "hook-entry-returned"].includes(String(materials.delivery)) || materials.submitted !== "unverified" || materials.read !== "unverified" || materials.adopted !== "unverified" || materials.composerCurrent !== "unverified" || !Array.isArray(receipt.diagnostics) || !Array.isArray(receipt.skills)) throw new Error("业务作业回执与当前主体或请求不匹配");
  if (receipt.launch === "confirmed") {
    const native = record(receipt.native), owner = record(intent.owner);
    if (typeof native.sessionId !== "string" || !native.sessionId || native.adapterId !== owner.adapterId || native.instanceId !== owner.instanceId || native.environment !== owner.environment) throw new Error("原生会话观察身份不匹配");
  }
  if (receipt.nativePreparation !== undefined) {
    const nativePreparation = record(receipt.nativePreparation);
    if (!['create-unknown', 'created', 'send-unknown', 'attention', 'prepared', 'open-unknown', 'opened'].includes(String(nativePreparation.stage)) || nativePreparation.diagnostic !== undefined && typeof nativePreparation.diagnostic !== 'string') throw new Error('原生准备状态无效');
  }
  if (receipt.nativeReview !== undefined && record(receipt.nativeReview).status !== 'opened') throw new Error('原生会话查看状态无效');
  const observedAssociation = record(receipt.association);
  if (!["not-recorded", "saved", "failed"].includes(String(observedAssociation.status))) throw new Error("原生作业关联状态无效");
  if (receipt.hook !== undefined) {
    const hook = record(receipt.hook);
    if (!["ready", "unavailable"].includes(String(hook.status)) || hook.mechanism !== "native-hooks" || hook.sessionPersisted !== "unverified" || ["observedAt", "promptReturnedAt"].some(key => hook[key] !== undefined && typeof hook[key] !== "string")) throw new Error("受管 Hook 回执无效");
  }
  if (receipt.recovery !== undefined) {
    const recovery = record(receipt.recovery);
    if (!["available", "missing"].includes(String(recovery.status)) || typeof recovery.sessionId !== "string" || !recovery.sessionId || typeof recovery.checkedAt !== "string" || !Number.isFinite(Date.parse(recovery.checkedAt))) throw new Error("会话恢复检查响应无效");
    if (receipt.native && record(receipt.native).sessionId !== recovery.sessionId) throw new Error("会话恢复检查身份不匹配");
  }
  if(target.kind === "project-stage"){
    const work=record(reply.projectWork),business=record(intent.business);
    if(work.actorId!==principal||work.projectId!==target.projectId||typeof work.workId!=="string"||!Number.isSafeInteger(work.revision)||!Array.isArray(work.attempts)||!work.attempts.some(item=>record(item).requestId===requestId)||business.purpose!=="project-stage"||!Array.isArray(business.objects)||!business.objects.some(item=>record(item).type==="project-work"&&record(item).id===work.workId)||observedAssociation.status==="saved"&&observedAssociation.id!==work.workId)throw new Error("项目作业回执身份不匹配");
    return {receipt:receipt as unknown as WorkLaunchReceipt,associationId:work.workId,associationRevision:work.revision as number,projectWork:work as unknown as ProjectWork,partial:reply.state==="partial",...(typeof reply.diagnostic==="string"?{diagnostic:reply.diagnostic}:{})};
  }
  if (target.kind === "mission") {
    const work = missionWorkRecord(reply.work, target.projectId, target.missionId, principal, String(record(reply.work).workId));
    const objects = record(intent.business).objects;
    if (!Array.isArray(objects) || !objects.some(item => { const ref = record(item); return ref.type === "mission" && ref.id === target.missionId; }) || !objects.some(item => { const ref = record(item); return ref.type === "work" && ref.id === work.workId; }) || !work.attempts.some(attempt => attempt.requestId === requestId) || observedAssociation.status === "saved" && observedAssociation.id !== work.workId) throw new Error("任务作业回执未保留原工作身份");
    return { receipt: receipt as unknown as WorkLaunchReceipt, associationId: work.workId, associationRevision: work.revision, work, partial: reply.state === "partial", ...(typeof reply.diagnostic === "string" ? { diagnostic: reply.diagnostic } : {}) };
  }
  const association = reply.association === null || reply.association === undefined ? undefined : record(reply.association);
  if (association && typeof association.associationId !== "string") throw new Error("业务关联响应无效");
  const repair = reply.associationRepair === undefined ? undefined : record(reply.associationRepair);
  return { receipt: receipt as unknown as WorkLaunchReceipt, ...(association ? { associationId: association.associationId as string, ...(typeof association.revision === "number" ? { associationRevision: association.revision } : {}) } : {}), partial: reply.state === "partial" || repair?.status === "failed", ...(typeof reply.diagnostic === "string" ? { diagnostic: reply.diagnostic } : typeof repair?.message === "string" ? { diagnostic: repair.message } : reply.contextChange ? { diagnostic: "讨论依据已变化，本次继续请求已采用业务重新授权的资料；原会话历史保持。" } : {}) };
}
async function launchTargetJobs(context: UiMountContext, target: RealWorkTarget, principal: string, signal: AbortSignal): Promise<RealWorkJob[]> {
  if(target.kind === "project-stage")return (await stageJobs(context,target.projectId,principal,signal)).filter(job=>job.target.kind==="project-stage"&&JSON.stringify({...job.target.selection,objects:job.target.selection.objects?.map(ref=>({kind:ref.kind,id:ref.id}))})===JSON.stringify({...target.selection,objects:target.selection.objects?.map(ref=>({kind:ref.kind,id:ref.id}))}));
  if (target.kind === "mission") {
    const jobs: RealWorkJob[] = [], cursors = new Set<string>(), seen = new Set<string>();
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const page = missionPage(await missionCall(context, { action: "mission.works", projectId: target.projectId, missionId: target.missionId, limit: 20, ...(cursor ? { cursor } : {}) }, signal), record);
      for (const item of page.items) {
        if (typeof item.workId !== "string" || typeof item.actorId !== "string" || seen.has(item.workId)) throw new Error("任务工作索引身份无效");
        seen.add(item.workId);
        if (item.actorId !== principal) continue;
        const full = record(await missionCall(context, { action: "mission.work.get", projectId: target.projectId, missionId: target.missionId, workId: item.workId }, signal));
        if (full.subject !== principal) throw new Error("任务工作读取主体已变化");
        const work = missionWorkRecord(full.work, target.projectId, target.missionId, principal, item.workId), latest = work.attempts[work.attempts.length - 1];
        jobs.push({ associationId: work.workId, requestId: latest.requestId, revision: work.revision, target: { ...target, intent: work.intent }, needsCheck: latest.launch === "unknown" || latest.association.status !== "saved" });
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw new Error("任务工作游标未推进");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return jobs;
  }
  if (target.kind === "discussion") {
    if (context.regions?.has && !context.regions.has("task.intake")) return [];
    const value = record(await ownerCall(context, "requirement-intake", { action: "discussion.work.list", projectId: target.projectId, discussionId: target.discussionId } satisfies IntakeWorkClientCommand, signal));
    if (!Array.isArray(value.associations)) throw new Error("讨论作业索引响应无效");
    return value.associations.map(item => {
      const a = record(item);
      if (a.createdBy !== principal || a.projectId !== target.projectId || a.discussionId !== target.discussionId || typeof a.associationId !== "string" || typeof a.latestRequestId !== "string" || !Number.isSafeInteger(a.revision) || !Array.isArray(a.attempts)) throw new Error("讨论作业索引范围无效");
      const association = a as unknown as DiscussionWorkAssociation;
      return { associationId: association.associationId, requestId: association.latestRequestId, revision: association.revision, target, needsCheck: association.attempts.some(attempt => attempt.state === "reserved") };
    });
  }
  if (target.kind === "task-node") {
    const value = record(await deliveryCall(context, { action: "delivery.session.list", projectId: target.projectId, taskId: target.taskId }, signal));
    if (!Array.isArray(value.sessions) || !Array.isArray(value.states) || value.completion !== "unverified") throw new Error("任务作业索引响应无效");
    return value.sessions.map(item => record(item)).filter(item => item.nodeId === target.nodeId).map(item => {
      if (item.actorId !== principal || typeof item.associationId !== "string" || !Array.isArray(item.attempts) || !item.attempts.length) throw new Error("任务作业索引范围无效");
      const association = item as unknown as TaskSessionAssociation;
      const state = (value.states as unknown[]).map(record).find(entry => entry.associationId === association.associationId);
      if (!state || state.completion !== "unverified" || !Array.isArray(state.attempts)) throw new Error("任务作业核对状态缺失");
      const latest = association.attempts[association.attempts.length - 1];
      return { associationId: association.associationId, requestId: latest.requestId, target, needsCheck: state.attempts.some(attempt => { const a = record(attempt); return a.launch === "unknown" || a.launchAssociation !== "saved"; }) };
    });
  }
  return (await releaseJobs(context, target.projectId, target.versionId, principal, signal)).filter(job => job.target.kind === "release" && job.target.jobKind === target.jobKind && job.target.featureId === target.featureId && job.target.releaseId === target.releaseId);
}
export async function releaseJobs(context: UiMountContext, projectId: string, versionId: string, principal: string, signal: AbortSignal): Promise<RealWorkJob[]> {
  const jobs: RealWorkJob[] = [], seen = new Set<string>();
  let offset = 0, total = 1;
  while (offset < total) {
    signal.throwIfAborted();
    const page = versioned(await releaseCall(context, { action: "release.association.list", projectId, versionId, offset, limit: 20 }, signal));
    if (record(page.principal).subject !== principal || !Array.isArray(page.associations) || !Number.isSafeInteger(page.total) || (page.total as number) < 0) throw new Error("发布作业索引响应无效");
    total = page.total as number;
    if (!page.associations.length && offset < total) throw new Error("发布作业分页未提供完整结果");
    offset += page.associations.length;
    for (const item of page.associations) {
      const a = record(item);
      if (typeof a.associationId !== "string" || seen.has(a.associationId)) throw new Error("发布作业关联身份或分页不一致，请重新读取");
      seen.add(a.associationId);
      const full = versioned(await releaseCall(context, { action: "release.association.get", projectId, versionId, associationId: a.associationId }, signal));
      if (record(full.principal).subject !== principal || full.projectId !== projectId || full.versionId !== versionId || !Array.isArray(full.attempts) || !full.attempts.length || !Array.isArray(full.reports)) throw new Error("发布作业详情索引无效");
      const association = full as unknown as ReleaseAssociationResponse, latest = association.attempts[association.attempts.length - 1];
      const originalTarget = association.target, latestReport = association.reports.filter(report => report.requestId === latest.requestId).at(-1);
      const launch = latestReport ? latestReport.launch : latest.launch;
      const plan = latest.snapshot.version.plan;
      const feature = originalTarget.featureId ? plan.features.find(item => item.featureId === originalTarget.featureId) : undefined;
      const target: RealWorkTarget = { kind: "release", projectId, versionId, ...originalTarget, title: `${plan.label}${feature ? ` · ${feature.title}` : ""}` };
      jobs.push({ associationId: association.associationId, requestId: latest.requestId, revision: association.revision, target, needsCheck: launch === "unknown" || launch === "not-started" });
    }
  }
  return jobs;
}

async function launchProjectJobs(context: UiMountContext, projectId: string, principal: string, signal: AbortSignal): Promise<RealWorkJob[]> {
  const jobs: RealWorkJob[] = await stageJobs(context,projectId,principal,signal), seen = new Set<string>();
  let missionCursor: string | undefined;
  const missionCursors = new Set<string>(), missionIds = new Set<string>();
  do {
    const page = await missionList(context, projectId, signal, missionCursor);
    for (const mission of page.items) {
      if (missionIds.has(mission.missionId)) throw new Error("任务索引出现重复身份，请重新读取");
      missionIds.add(mission.missionId);
      jobs.push(...await launchTargetJobs(context, { kind: "mission", projectId, missionId: mission.missionId, title: mission.title, intent: mission.goal }, principal, signal));
    }
    missionCursor = page.nextCursor ?? undefined;
    if (missionCursor && missionCursors.has(missionCursor)) throw new Error("任务索引游标未推进");
    if (missionCursor) missionCursors.add(missionCursor);
  } while (missionCursor);
  if (!context.regions?.has || context.regions.has("task.intake")) {
    let after: string | undefined;
    do {
      const page = record(await ownerCall(context, "requirement-intake", { action: "collaboration.discussion.list", contractVersion: 1, projectId, limit: 20, ...(after ? { after } : {}) }, signal));
      if (!Array.isArray(page.items) || !(page.nextAfter === undefined || typeof page.nextAfter === "string")) throw new Error("项目讨论分页响应无效");
      for (const item of page.items) {
        const discussion = record(item);
        if (discussion.projectId !== projectId || typeof discussion.discussionId !== "string" || !Number.isSafeInteger(discussion.revision) || typeof discussion.backgroundSummary !== "string" || seen.has(discussion.discussionId)) throw new Error("项目讨论分页范围变化，请重新读取");
        seen.add(discussion.discussionId);
        jobs.push(...await launchTargetJobs(context, { kind: "discussion", projectId, discussionId: discussion.discussionId, revision: discussion.revision as number, title: discussion.backgroundSummary || "任务讨论" }, principal, signal));
      }
      if (page.nextAfter === after && after !== undefined) throw new Error("讨论分页游标未推进");
      after = page.nextAfter as string | undefined;
    } while (after !== undefined);
  }
  const tasks = await taskList(context, projectId, signal);
  for (const task of tasks) {
    const sessions = record(await deliveryCall(context, { action: "delivery.session.list", projectId, taskId: task.taskId }, signal));
    if (!Array.isArray(sessions.sessions)) throw new Error("项目任务作业索引无效");
    const nodeIds = new Set(sessions.sessions.map(item => { const a = record(item); if (typeof a.nodeId !== "string") throw new Error("任务节点引用无效"); return a.nodeId; }));
    for (const nodeId of nodeIds) jobs.push(...await launchTargetJobs(context, { kind: "task-node", projectId, taskId: task.taskId, nodeId, title: task.title }, principal, signal));
  }
  let offset = 0, total = 1;
  const versions = new Set<string>();
  while (offset < total) {
    const page = versioned(await releaseCall(context, { action: "release.list", projectId, offset, limit: 20 }, signal));
    if (!Array.isArray(page.versions) || !Number.isSafeInteger(page.total) || (page.total as number) < 0 || !page.versions.length && offset < (page.total as number)) throw new Error("项目版本分页响应无效");
    total = page.total as number; offset += page.versions.length;
    for (const item of page.versions) {
      const version = record(item);
      if (typeof version.versionId !== "string" || versions.has(version.versionId)) throw new Error("版本分页范围变化，请重新读取");
      versions.add(version.versionId);
      jobs.push(...await releaseJobs(context, projectId, version.versionId, principal, signal));
    }
  }
  return jobs;
}

export function workAvailability(value: RealWorkReply) {
  const receipt = value.receipt;
  const mismatch = receipt.diagnostics.some(item => item.code === "session-mismatch");
  const missing = receipt.recovery?.status === "missing";
  const pending = receipt.launch === "unknown" && (!receipt.handoff || receipt.handoff.kind === "manual-required");
  return {
    canStart: !value.partial && !missing && receipt.preparation !== "blocked" && receipt.launch === "not-started" && !mismatch,
    canContinue: !value.partial && !missing && receipt.launch === "confirmed" && !!receipt.native && receipt.association.status === "saved" && receipt.association.id === value.associationId && !mismatch,
    canReconcile: !!value.associationId && (pending || missing),

    requiresVerification: receipt.preparation === "verification-required",
  };
}

export function workWaitingMessage(value: RealWorkReply): string {
  const receipt = value.receipt;
  if (receipt.handoff?.kind === "manual-required") {
    return receipt.handoff.instructions
      ? `${receipt.handoff.message}\n${receipt.handoff.instructions}`
      : receipt.handoff.message;
  }
  if (receipt.nativePreparation) {
    const status = receipt.nativePreparation;
    if (status.diagnostic) return status.diagnostic;
    const diagnostic = receipt.diagnostics.findLast(item => item.code === 'result-unknown' || item.code === 'native-failed');
    if (diagnostic && status.stage !== 'opened') return diagnostic.message;
    if (status.stage === 'create-unknown') return '原生会话创建结果未知，请核对原请求；不会重复创建。';
    if (status.stage === 'created') return '原生会话已创建，等待首轮准备。';
    if (status.stage === 'send-unknown') return '首轮发送结果未知，请核对原请求；不会重复发送。';
    if (status.stage === 'prepared') return '首轮准备已完成，等待打开同一会话。';
    if (status.stage === 'open-unknown') return '终端打开结果待核对；不会重复打开。';
    if (status.stage === 'opened') return '首轮准备已完成，同一协作会话已在终端打开。';
  }
  if (receipt.recovery?.status === "missing") return "原 iCode 会话未保存或已删除，当前无法恢复。空会话需发送首条消息后才会保存。可以新开会话处理当前环节，已有业务记录会保留。";
  if (receipt.launch === "confirmed") return "iCode 已启动，可以直接工作。首次上报进展或结论后，会话会关联到对应环节。";
  if (receipt.handoff) return "已请求打开 iCode。通过 Skill + CLI 读取上下文并上报进展后，将登记会话关联。";
  return "尚未确认终端是否打开。请检查 iCode 窗口；业务进展通过 CLI 主动同步。";
}

export type WorkConfigurationOptions = Pick<SessionOptions, "roles" | "models">;
export async function workConfigurationOptions(context: UiMountContext, owner: SessionOwner, signal: AbortSignal): Promise<WorkConfigurationOptions> {
  const reply = record(await ownerCall(context, "agent-management", { action: "native.call", owner, command: { action: "native.options" } satisfies SessionCommand }, signal));
  const options = record(reply.options);
  const choices = (raw: unknown) => {
    if (!Array.isArray(raw)) throw new Error("原生角色或模型选项响应无效");
    const seen = new Set<string>();
    return raw.map(item => { const value = record(item); if (typeof value.id !== "string" || !value.id.trim() || typeof value.label !== "string" || !value.label.trim() || seen.has(value.id)) throw new Error("原生角色或模型选项身份无效"); seen.add(value.id); return { id: value.id, label: value.label }; });
  };
  return { roles: choices(options.roles), models: choices(options.models) };
}
export function selectedWorkConfiguration(options: WorkConfigurationOptions, role: string, model: string) {
  if (!role || !model || !options.roles.some(item => item.id === role) || !options.models.some(item => item.id === model)) throw new Error("请选择当前实例中的原生角色与模型");
  return { role, model };
}

async function stageJobs(context:UiMountContext,projectId:string,principal:string,signal:AbortSignal):Promise<RealWorkJob[]>{
  const jobs:RealWorkJob[]=[],seen=new Set<string>(),cursors=new Set<string>();let after:string|undefined;
  do{
    const page=record(await ownerCall(context,"team-collaboration",{action:"project.work.list",projectId,limit:20,...(after?{after}:{})},signal));
    if(page.subject!==principal||!Array.isArray(page.items))throw new Error("项目作业列表主体变化");
    for(const raw of page.items){const work=record(raw) as unknown as ProjectWork;if(work.projectId!==projectId||work.actorId!==principal||seen.has(work.workId))throw new Error("项目作业分页范围变化");seen.add(work.workId);const latest=work.attempts.at(-1);jobs.push({preparationPending:!latest,associationId:work.workId,revision:work.revision,requestId:latest?.requestId??work.reservedRequestId,needsCheck:!latest||latest.launch==="unknown"||latest.association.status!=="saved",target:{kind:"project-stage",projectId,title:work.purpose,purpose:work.purpose,selection:work.selection}});}
    if(page.nextAfter!==undefined&&(typeof page.nextAfter!=="string"||page.nextAfter===after))throw new Error("项目作业游标未推进");after=page.nextAfter as string|undefined;if(after){if(cursors.has(after))throw new Error("项目作业游标重复，请重新读取");cursors.add(after);}
  }while(after);
  return jobs;
}


async function reportedSessions(context: UiMountContext, projectId: string, principal: string, signal: AbortSignal): Promise<ReportedWorkSession[]> {
  const value = versioned(await ownerCall(context, "agent-management", { action: "work.session.list", projectId }, signal));
  if (value.subject !== principal || !Array.isArray(value.sessions) || value.sessions.some(item => {
    const r = record(item);
    return r.subject !== principal || r.projectId !== projectId || typeof r.associationId !== "string" || !Array.isArray(record(r.business).objects) || typeof record(r.native).sessionId !== "string";
  })) throw new Error("进展会话关联响应无效");
  return value.sessions as ReportedWorkSession[];
}
function reportTarget(item: ReportedWorkSession, jobs: RealWorkJob[]): RealWorkTarget {
  const original = jobs.find(job => item.source.launch && job.requestId === item.source.launch.requestId);
  if (original && sameReportTarget(item, original.target, [])) return original.target;
  const id = (type: string) => item.business.objects.find(ref => ref.type === type)?.id;
  const common = { projectId: item.projectId, title: "已上报进展的会话" };
  if (id("task") && id("node")) return { ...common, kind: "task-node", taskId: id("task")!, nodeId: id("node")!, title: `任务节点 · ${id("node")}` };
  if (id("requirement-discussion")) return { ...common, kind: "discussion", discussionId: id("requirement-discussion")!, revision: 1, title: "任务讨论" };
  if (id("version")) return { ...common, kind: "release", versionId: id("version")!, jobKind: item.business.purpose as "plan-version" | "prepare-release" | "track-release" | "verify-feature", ...(id("feature") ? { featureId: id("feature") } : {}), ...(id("release") ? { releaseId: id("release") } : {}), title: "发布跟踪" };
  if (id("mission")) return { ...common, kind: "mission", missionId: id("mission")!, intent: "继续处理任务", title: "任务进展" };
  const stage = jobs.find(job => job.associationId === id("project-work"));
  if (stage) return stage.target;
  throw new Error("已上报会话缺少可识别的业务范围");
}
function sameReportTarget(item: ReportedWorkSession, target: RealWorkTarget, jobs: RealWorkJob[]): boolean {
  const id = (type: string) => item.business.objects.find(ref => ref.type === type)?.id;
  if (target.kind === "task-node") return id("task") === target.taskId && id("node") === target.nodeId;
  if (target.kind === "discussion") return id("requirement-discussion") === target.discussionId;
  if (target.kind === "mission") return id("mission") === target.missionId;
  if (target.kind === "project-stage") return jobs.some(job => job.associationId === id("project-work") || item.source.launch && job.requestId === item.source.launch.requestId)
    || !!target.selection.objects?.some(ref => ref.id === id(ref.kind === "discussion" ? "requirement-discussion" : ref.kind === "task" ? "task" : "mission"));
  return id("version") === target.versionId && item.business.purpose === target.jobKind && id("feature") === target.featureId && id("release") === target.releaseId;
}
function mergeReported(jobs: RealWorkJob[], sessions: ReportedWorkSession[], target?: RealWorkTarget): RealWorkJob[] {
  const selected = target ? sessions.filter(item => sameReportTarget(item, target, jobs)) : sessions;
  const reported: RealWorkJob[] = selected.map(item => ({ associationId: item.associationId, requestId: item.operationId, needsCheck: false, reported: item, target: target ?? reportTarget(item, jobs) }));
  return [...reported, ...jobs.filter(job => !selected.some(item => item.source.launch && job.requestId === item.source.launch.requestId))];
}
export async function targetJobs(context: UiMountContext, target: RealWorkTarget, principal: string, signal: AbortSignal): Promise<RealWorkJob[]> {
  const jobs = await launchTargetJobs(context, target, principal, signal);
  return mergeReported(jobs, await reportedSessions(context, target.projectId, principal, signal), target);
}
export async function scopedProjectJobs(context: UiMountContext, target: Extract<RealWorkTarget, { kind: "project-stage" }>, principal: string, signal: AbortSignal): Promise<RealWorkJob[]> {
  const jobs = await launchTargetJobs(context, target, principal, signal);
  const sessions = (await reportedSessions(context, target.projectId, principal, signal)).filter(item => jobs.some(job => item.business.objects.some(ref => ref.type === "project-work" && ref.id === job.associationId) || item.source.launch?.requestId === job.requestId));
  return mergeReported(jobs, sessions, target);
}
export async function projectJobs(context: UiMountContext, projectId: string, principal: string, signal: AbortSignal): Promise<RealWorkJob[]> {
  const jobs = await launchProjectJobs(context, projectId, principal, signal);
  return mergeReported(jobs, await reportedSessions(context, projectId, principal, signal));
}
