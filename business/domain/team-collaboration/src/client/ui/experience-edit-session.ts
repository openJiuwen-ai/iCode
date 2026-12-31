// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ExperienceWorkflow, ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace';
import { contextIdentity } from '@icode-teams/plugin-sdk/ui/workspace';
import type { PreviewDraft } from './experience-model.js';

export type ExperienceDialog = '' | 'create' | 'requirements' | 'type' | 'transfer-owner' | 'cancel' | 'reopen' | 'submit' | 'progress' | 'complete' | 'assign' | 'material' | 'sessions' | 'sources' | 'workflow' | 'share' | 'external';
export interface DialogState { dialog: ExperienceDialog; workflow: ExperienceWorkflow; nodeTarget?: { taskId: string; nodeId: string }; related?: string; completionResultId?: string; ownerTransfer?: { taskId: string; ownerId: string | null; taskRevision: number }; workflowPurpose?: 'select' | 'edit-instance' }
interface EditingState { drafts: Map<string, Record<string, PreviewDraft>>; dialogs: Map<string, { owner: symbol; value: DialogState }>; owners: Set<symbol> }
const sessions = new WeakMap<AbortSignal, Map<string, EditingState>>();
const dialogKey = (taskId?: string, nodeId?: string) => JSON.stringify([taskId ?? null, nodeId ?? null]);

export function openExperienceEditing(context: Parameters<typeof contextIdentity>[0], input: ProjectExperienceInput) {
  if (!context.state) throw new Error('任务编辑需要当前 UI 状态作用域');
  const lifetime = context.state.signal;
  const signal = AbortSignal.any([lifetime, context.signal]);
  signal.throwIfAborted();
  const identity = contextIdentity(context);
  if (identity.subject !== input.actor.id) throw new Error('任务编辑主体与当前身份不一致');
  let scopes = sessions.get(lifetime);
  if (!scopes) {
    scopes = new Map(); sessions.set(lifetime, scopes);
    const owned = scopes;
    lifetime.addEventListener('abort', () => { for (const state of owned.values()) { state.drafts.clear(); state.dialogs.clear(); state.owners.clear(); }; owned.clear(); sessions.delete(lifetime); }, { once: true });
  }
  const ownedScopes = scopes;
  const scope = JSON.stringify([identity, input.actor.id, input.project.id, input.project.teamId, input.access]);
  let editing = scopes.get(scope);
  if (!editing) { editing = { drafts: new Map(), dialogs: new Map(), owners: new Set() }; scopes.set(scope, editing); }
  const current = editing;
  const owner = Symbol(scope); current.owners.add(owner);
  for (const dialog of current.dialogs.values()) if (!current.owners.has(dialog.owner)) dialog.owner = owner;
  let active = true;
  const assertActive = () => { signal.throwIfAborted(); if (!active) throw new DOMException('Editor owner retired', 'AbortError'); };
  context.signal.addEventListener('abort', () => {
    active = false;
    current.owners.delete(owner);
    if (!current.owners.size && !current.drafts.size && !current.dialogs.size && ownedScopes.get(scope) === current) ownedScopes.delete(scope);
  }, { once: true });
  return {
    signal,
    pause() { active = false; current.owners.delete(owner); },
    resume() { signal.throwIfAborted(); active = true; current.owners.add(owner); },
    drafts(taskId?: string, nodeId?: string) { assertActive(); return structuredClone(current.drafts.get(dialogKey(taskId, nodeId)) ?? {}); },
    draft(key: string, patch: PreviewDraft, taskId?: string, nodeId?: string) {
      assertActive();
      const scope = dialogKey(taskId, nodeId), drafts = current.drafts.get(scope) ?? {};
      drafts[key] = { ...drafts[key], ...structuredClone(patch) }; current.drafts.set(scope, drafts);
    },
    clearDraft(key: string) {
      assertActive();
      for (const [scope, drafts] of current.drafts) { delete drafts[key]; if (!Object.keys(drafts).length) current.drafts.delete(scope); }
    },
    dialog(taskId?: string, nodeId?: string) {
      signal.throwIfAborted();
      const previous = current.dialogs.get(dialogKey(taskId, nodeId));
      return previous?.owner === owner ? structuredClone(previous.value) : undefined;
    },
    rememberDialog(taskId: string | undefined, nodeId: string | undefined, value: DialogState) {
      assertActive();
      const key = dialogKey(taskId, nodeId);
      const previous = current.dialogs.get(key);
      if (value.dialog) current.dialogs.set(key, { owner, value: structuredClone(value) });
      else if (!previous || previous.owner === owner || !current.owners.has(previous.owner)) current.dialogs.delete(key);
    },
  };
}
export type ExperienceEditing = ReturnType<typeof openExperienceEditing>;
