// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export * from '../contracts/task-sources.js'
export * from '../contracts/task-materials.js'
export * from '../contracts/task-relations.js'
export * from '../contracts/commands.js'
export * from './shared/releases/contract.js'
export * from '../contracts/contract.js'
export * from '../contracts/task-kernel.js'
export * from '../contracts/task-configuration.js'
export * from '../contracts/task-replica.js'
export type { CollaborationWorkCommand, CollaborationWorkSelection } from '../contracts/work.js'

export const CONTRACT_VERSION = '1' as const

export const SYNC_CALL_BOUND_MS = 24_000

export interface TeamDeliveryProjectSummary {
  projectId: string
  name: string
  total: number
  completed: number
  inProgress: number
  notStarted: number
  cancelled: number
  bugCount: number
}

export interface TeamDeliveryDomainSummary {
  domainKey: string
  total: number
  completed: number
  inProgress: number
  notStarted: number
  cancelled: number
  bugCount: number
  bugRate: number
  medianCycleHours: number | null
}

export interface TeamDeliveryLinkedSession {
  taskId: string
  projectId: string
  displayKey: string
  title: string
  primaryDomain: string | null
  status: string
  sessionIds: string[]
}

export interface TeamDeliverySummaryResponse {
  contractVersion: 1
  teamId: string
  from?: string
  to?: string
  projects: TeamDeliveryProjectSummary[]
  totals: {
    total: number
    completed: number
    inProgress: number
    notStarted: number
    cancelled: number
    bugCount: number
    bugRate: number
    medianCycleHours: number | null
  }
  byDomain: TeamDeliveryDomainSummary[]
  linkedSessions: TeamDeliveryLinkedSession[]
}

export interface TeamDeliverySummaryCommand {
  action: 'team.delivery.summary'
  teamId?: string
  mine?: boolean
  from?: string
  to?: string
}

export type TeamCollabCommand =
  | { action: 'status' }
  | TeamDeliverySummaryCommand

export type TeamCollabResponse = { available: true; version: string; userId?: string }

const ISO_UTC_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/
const TEAM_DELIVERY_SUMMARY_KEYS = new Set(['action', 'teamId', 'mine', 'from', 'to'])

function isIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 32) return false
  const match = ISO_UTC_TIMESTAMP.exec(value)
  if (!match) return false
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return false
  const date = new Date(parsed)
  return date.getUTCFullYear() === Number(match[1])
    && date.getUTCMonth() + 1 === Number(match[2])
    && date.getUTCDate() === Number(match[3])
    && date.getUTCHours() === Number(match[4])
    && date.getUTCMinutes() === Number(match[5])
    && date.getUTCSeconds() === Number(match[6])
}

export function checkedCommand(value: unknown): TeamCollabCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid team collaboration command')
  const input = value as Record<string, unknown>
  if (input.action === 'status' && Object.keys(input).length === 1) return { action: 'status' }
  if (input.action === 'team.delivery.summary') {
    for (const key of Object.keys(input)) {
      if (!TEAM_DELIVERY_SUMMARY_KEYS.has(key)) throw new Error('invalid team collaboration command')
    }
    if (input.mine !== undefined && typeof input.mine !== 'boolean') {
      throw new Error('invalid team collaboration command')
    }
    const mine = input.mine === true
    if (input.teamId !== undefined) {
      if (
        typeof input.teamId !== 'string'
        || input.teamId.length === 0
        || input.teamId.length > 128
        || input.teamId.trim() !== input.teamId
        || input.teamId.includes('\0')
      ) {
        throw new Error('invalid team collaboration command')
      }
    } else if (!mine) {
      throw new Error('invalid team collaboration command')
    }
    if (input.from !== undefined && !isIsoUtcTimestamp(input.from)) {
      throw new Error('invalid team collaboration command')
    }
    if (input.to !== undefined && !isIsoUtcTimestamp(input.to)) {
      throw new Error('invalid team collaboration command')
    }
    if (input.from !== undefined && input.to !== undefined && !(Date.parse(input.from) < Date.parse(input.to))) {
      throw new Error('invalid team collaboration command')
    }
    return {
      action: 'team.delivery.summary',
      ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
      ...(input.mine !== undefined ? { mine: input.mine } : {}),
      ...(input.from !== undefined ? { from: input.from } : {}),
      ...(input.to !== undefined ? { to: input.to } : {}),
    }
  }
  throw new Error('invalid team collaboration command')
}
