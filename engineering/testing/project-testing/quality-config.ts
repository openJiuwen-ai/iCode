// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { DfxBudgetDeclaration } from './contracts/index.js'
import { record, text } from './contracts/index.js'

export type CatalogBudget = Omit<DfxBudgetDeclaration, 'budget'> & {
  budget: string | { operator: '≤' | '≥' | '='; value: number }
}

export function checkedDfxTags(value: unknown, context: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.length || value.length > 16) {
    throw new Error(`Invalid DFX tags in ${context}`)
  }
  const tags = value.map(item => text(item, 'dfx tag', 64))
  if (new Set(tags).size !== tags.length) {
    throw new Error(`Duplicate DFX tags in ${context}`)
  }
  return tags
}

export function checkedRelatedUseCases(value: unknown, context: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.length || value.length > 32) {
    throw new Error(`Invalid relatedUseCases in ${context}`)
  }
  const ids = value.map(item => text(item, 'relatedUseCase', 128))
  if (new Set(ids).size !== ids.length) {
    throw new Error(`Duplicate relatedUseCases in ${context}`)
  }
  return ids
}

export function displayBudget(spec: CatalogBudget) {
  const tags = checkedDfxTags(spec.tags, `budget "${spec.key}"`)
  const relatedUseCases = checkedRelatedUseCases(spec.relatedUseCases, `budget "${spec.key}"`)
  const { budget } = spec
  const normalized = {
    ...spec,
    ...(tags ? { tags } : {}),
    ...(relatedUseCases ? { relatedUseCases } : {}),
  }
  if (typeof budget === 'string') return { ...normalized, budget: text(budget, 'budget', 128) }
  if (!budget || !['≤', '≥', '='].includes(budget.operator) || !Number.isFinite(budget.value) || !spec.unit?.trim()) {
    throw new Error('Invalid numeric DFX budget: ' + spec.key)
  }
  return { ...normalized, budget: `${budget.operator} ${budget.value} ${spec.unit}` }
}

export interface TelemetrySchedule {
  provider: string
  stage: 'test' | 'production'
  environment: string
  intervalMinutes: number
  graceMinutes: number
  bucketMs: number
  lookbackWindows: number
}

export interface QualityConfig {
  schema: 1
  sourceId: string
  dfx?: { catalog: string; maxAgeMinutes: number }
  telemetry?: TelemetrySchedule
}

export function projectPath(root: string, path: string) {
  const full = resolve(root, text(path))
  if (isAbsolute(path) || relative(root, full).split(sep)[0] === '..') throw new Error('Expected a project-relative path')
  return full
}

function keys(value: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error('Unexpected quality configuration field: ' + key)
}

function bounded(input: unknown, min: number, max: number) {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) throw new Error('Invalid quality schedule')
}

export function qualityConfig(input: unknown): QualityConfig {
  const config = record(input)
  keys(config, ['schema', 'sourceId', 'dfx', 'telemetry'])
  if (config.schema !== 1 || (!config.dfx && !config.telemetry)) throw new Error('Invalid project quality configuration')
  text(config.sourceId, 'sourceId', 128)
  if (config.dfx !== undefined) {
    const dfx = record(config.dfx)
    keys(dfx, ['catalog', 'maxAgeMinutes'])
    projectPath('.', text(dfx.catalog))
    bounded(dfx.maxAgeMinutes, 1, 525600)
  }
  if (config.telemetry !== undefined) {
    const t = record(config.telemetry)
    keys(t, ['provider', 'stage', 'environment', 'intervalMinutes', 'graceMinutes', 'bucketMs', 'lookbackWindows'])
    text(t.provider, 'provider', 80)
    text(t.environment, 'environment', 128)
    if (t.stage !== 'test' && t.stage !== 'production') throw new Error('Expected test or production stage')
    bounded(t.intervalMinutes, 1, 1440)
    bounded(t.graceMinutes, 0, 1440)
    bounded(t.lookbackWindows, 1, 24)
    bounded(t.bucketMs, 1, 86400000)
    if (Number(t.intervalMinutes) * 60000 > 500 * Number(t.bucketMs)) throw new Error('Too many telemetry buckets')
  }
  return input as QualityConfig
}
