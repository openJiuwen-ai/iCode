// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { UiRequestIdentity } from "@icode-teams/plugin-sdk/ui/workspace";
import { bindRequestIdentity, ownerCall, record, versioned } from "@icode-teams/plugin-sdk/ui/workspace";
import type { ProjectClientCommand, ProjectRead, BindingInventory } from "@icode-teams/plugin-sdk/foundation/workspace";

import { waitUiState, requireUiState } from '@icode-teams/plugin-sdk/ui/state'
export { requireUiState };
import { accountIdentityState } from "../../../../../foundation/account-access/src/contract.js";
import { teamSelectionState } from "../../../../../foundation/team-groups/src/contract.js";
type ProjectIndex = { projects: ProjectRead[]; subject: string; requestIdentity: UiRequestIdentity };
const projectIndexCache = new Map<string, { expires: number; value: ProjectIndex }>();
const projectIndexPending = new Map<string, { promise: Promise<ProjectIndex>; controller: AbortController }>();
const projectIndexTtlMs = 5_000;
class ProjectIndexInvalidated extends Error {}
let projectIndexGeneration = 0;
const projectIndexListeners = new Set<() => void>();
export function subscribeProjectIndex(listener: () => void) {
  projectIndexListeners.add(listener);
  return () => { projectIndexListeners.delete(listener); };
}
export function projectIndexRevision() { return projectIndexGeneration; }
export function invalidateProjectIndex() {
  projectIndexGeneration++;
  projectIndexCache.clear();
  for (const entry of projectIndexPending.values()) entry.controller.abort(new ProjectIndexInvalidated("Project index observation replaced"));
  projectIndexPending.clear();
  for (const listener of projectIndexListeners) listener();
}

function awaitProjectIndex(promise: Promise<ProjectIndex>, signal: AbortSignal): Promise<ProjectIndex> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

export async function callProject(context: UiMountContext, command: ProjectClientCommand, signal: AbortSignal) {
  const result = await ownerCall(context, "project-management", command, signal);
  if (command.action === "project.create" || command.action === "project.update") invalidateProjectIndex();
  return result;
}
export function projectRead(value: unknown, projectId?: string): ProjectRead {
  const v = versioned(value), project = record(v.project), permissions = record(v.permissions);

  if (typeof v.subject !== "string" || !v.subject || typeof project.projectId !== "string" ||
    (projectId !== undefined && project.projectId !== projectId) || typeof project.teamId !== "string" ||
    typeof project.name !== "string" || typeof project.description !== "string" ||
    !Number.isSafeInteger(project.revision) || !Array.isArray(project.resources) ||
    !Array.isArray(project.repositories) || project.repositories.some(r => !r || typeof r.repositoryId !== "string" || typeof r.remoteUrl !== "string" || typeof r.identity !== "string") ||
    permissions.read !== true || typeof permissions.write !== "boolean") throw new Error("项目响应不符合公开合同");
  return value as ProjectRead;
}
export async function listProjects(context: UiMountContext, signal: AbortSignal): Promise<ProjectRead[]> {
  const v = versioned(await callProject(context, { action: "project.list", ...(context.teamId ? { teamId: context.teamId } : {}) }, signal));
  if (!Array.isArray(v.projects)) throw new Error("项目列表格式无效");
  return v.projects.map(item => projectRead(item));
}
export async function projectIndex(context: UiMountContext, signal: AbortSignal): Promise<ProjectIndex> {
  const state = requireUiState(context), account = await waitUiState(state, accountIdentityState, signal), team = await waitUiState(state, teamSelectionState, signal);
  if (!account.identity || account.identityRevision !== team.identityRevision) throw new Error("项目索引的团队与账号修订不一致");
  const requestIdentity = account.identity;
  bindRequestIdentity(signal, requestIdentity);
  signal.throwIfAborted();
  if (context.teamId && context.teamId !== team.teamId) throw new Error("项目索引团队与当前选择不一致");
  const key = JSON.stringify([requestIdentity, account.identityRevision, team.selectionRevision, context.teamId ?? null]);
  for (const [cachedKey, entry] of projectIndexCache) if (entry.expires <= Date.now()) projectIndexCache.delete(cachedKey);
  const cached = projectIndexCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  if (!projectIndexPending.has(key)) {
    const generation = projectIndexGeneration, controller = new AbortController();
    const sharedSignal = AbortSignal.any([controller.signal, state.signal, AbortSignal.timeout(30_000)]);
    const invalidate = () => {
      const nextAccount = state.read(accountIdentityState), nextTeam = state.read(teamSelectionState);
      if (nextAccount.status !== "ready" || nextTeam.status !== "ready" || nextAccount.value.identityRevision !== account.identityRevision || nextTeam.value.selectionRevision !== team.selectionRevision) controller.abort(new ProjectIndexInvalidated("Project index scope replaced"));
    };
    const disposers = [state.subscribe(accountIdentityState, invalidate), state.subscribe(teamSelectionState, invalidate)];
    bindRequestIdentity(sharedSignal, requestIdentity);
    const promise = (async () => {
      const projects = await listProjects({ ...context, signal: sharedSignal }, sharedSignal);
      sharedSignal.throwIfAborted();
      if (projects.some(item => item.subject !== requestIdentity.subject)) throw new Error("读取项目期间账号已变化，请重新读取");
      const value = { projects, subject: requestIdentity.subject, requestIdentity };
      if (generation === projectIndexGeneration) projectIndexCache.set(key, { expires: Date.now() + projectIndexTtlMs, value });
      return value;
    })();
    projectIndexPending.set(key, { promise, controller });
    const settled = () => { for (const dispose of disposers) dispose(); if (projectIndexPending.get(key)?.promise === promise) projectIndexPending.delete(key) };
    promise.then(settled, settled);
  }
  try { return await awaitProjectIndex(projectIndexPending.get(key)!.promise, signal); }
  catch (cause) {
    signal.throwIfAborted(); context.signal.throwIfAborted();
    if (cause instanceof ProjectIndexInvalidated) return projectIndex(context, signal);
    throw cause;
  }
}
export function bindingInventory(value: unknown): BindingInventory {
  const v = versioned(value), selection = record(v.selection);
  if (!Array.isArray(v.bindings) || !Number.isSafeInteger(selection.revision) ||
    !(selection.bindingId === null || typeof selection.bindingId === "string") || v.bindings.some(item => {
      const b = record(item); return typeof b.bindingId !== "string" || typeof b.root !== "string" || !Number.isSafeInteger(b.revision);
    })) throw new Error("本机目录响应格式无效");
  return value as BindingInventory;
}
