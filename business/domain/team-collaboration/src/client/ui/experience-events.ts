// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiRequestIdentity } from '@icode-teams/plugin-sdk/ui/workspace'

export const taskSessionChangesEvent = 'teams-task-session-changes'
export interface TaskSessionChangesDetail { identity: UiRequestIdentity; projectId: string; taskId: string }
export function publishTaskSessionChanges(identity: UiRequestIdentity | undefined, projectId: string, taskId: string) {
  if (identity && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<TaskSessionChangesDetail>(taskSessionChangesEvent, {detail:{identity,projectId,taskId}}))
}
