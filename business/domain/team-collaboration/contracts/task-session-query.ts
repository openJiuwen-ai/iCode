// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface TaskSessionDiscoveryFilter { query?: string; from?: string; before?: string }
export interface TaskSessionListCommand {
  action: 'task.session.list'; scope: {projectId:string;taskId:string;nodeId?:string}
  after: string; from?: string; before?: string; limit?: number
}
export function checkTaskSessionDates(value: {from?:unknown;before?:unknown}): void {
  for (const date of [value.from,value.before]) if (date !== undefined && (typeof date!=='string' || date.length>40 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(date) || !Number.isFinite(Date.parse(date)))) throw Object.assign(new Error('Invalid session query time; include an ISO timezone'),{status:400})
  if(value.from && value.before && Date.parse(value.from as string)>=Date.parse(value.before as string)) throw Object.assign(new Error('Invalid session query time range'),{status:400})
}
