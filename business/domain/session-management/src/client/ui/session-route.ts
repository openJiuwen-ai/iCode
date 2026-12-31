// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function projectSessionRoute(
  projectId: string,
  sessionId?: string,
  teamId?: string,
  filters?: { domain?: string; task?: string },
): string {
  const query = new URLSearchParams()
  if (teamId) query.set('team', teamId)
  query.set('project', projectId); query.set('tab', 'sessions')
  if (sessionId) query.set('session', sessionId)
  if (filters?.domain) query.set('domain', filters.domain)
  if (filters?.task) query.set('task', filters.task)
  return `#projects?${query}`
}
