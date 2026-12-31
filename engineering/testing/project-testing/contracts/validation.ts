// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CatalogBlueprintIssue, CatalogInput, DeliveryReleaseInput, PrImpactSummaryInput, QualityFlow, QualityMapInput, QualityPresentation, ReleaseReadinessSnapshotInput, RunInput, TestingCommand } from './contract.js'
export function testingError(status: number, code: string, message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code })
}
function invalid(message: string): never { throw testingError(400, 'invalid-input', message) }
export function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) invalid('object required')
  return v as Record<string, unknown>
}
function fields(o: Record<string, unknown>, allowed: string[], required = allowed) {
  if (Object.keys(o).some(k => !allowed.includes(k)) || required.some(k => o[k] === undefined)) invalid('unexpected or missing fields')
}
export function text(v: unknown, name = 'text', max = 4096): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max || [...v].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) invalid(`invalid ${name}`)
  return v as string
}
function playbookText(value: unknown): string {
  if (typeof value !== 'string') invalid('invalid use case text')
  text(value.replace(/[\t\n\r]/g, ' '), 'use case text')
  return value
}
const integer = (v: unknown, min = 0, max = 1_000_000) => {
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) invalid('invalid integer')
  return v as number
}
const choice = (v: unknown, allowed: string[]) => { if (typeof v !== 'string' || !allowed.includes(v)) invalid('invalid enum') }
const list = <T>(v: unknown, parse: (value: unknown) => T, max = 1000): T[] => {
  if (!Array.isArray(v) || v.length > max) invalid('invalid or oversized list')
  return (v as unknown[]).map(parse)
}
const strings = (v: unknown, max = 1000) => list(v, x => text(x), max)
const identifier = (v: unknown) => text(v, 'identifier', 128)
const identifiers = (v: unknown) => list(v, identifier)
const unique = (values: string[]) => { if (new Set(values).size !== values.length) invalid('duplicate identity') }
export const instant = (v: unknown) => {
  const s = text(v), match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d{1,9})?(Z|([+-])(\d\d):(\d\d))$/.exec(s)
  if (!match || Number(s.slice(0, 4)) < 1 || !Number.isFinite(Date.parse(s))) invalid('invalid timestamp')
  const offset = match![2] === 'Z' ? 0 : (Number(match![4]) * 60 + Number(match![5])) * (match![3] === '+' ? 1 : -1)
  if (new Date(Date.parse(s) + offset * 60000).toISOString().slice(0, 19) !== s.slice(0, 19)) invalid('invalid timestamp')
}
export function safeTestingUrl(v: unknown): string {
  const s = text(v, 'URL'); let u: URL
  try { u = new URL(s) } catch { return invalid('invalid URL') }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.search) invalid('unsafe URL')
  return s
}
function link(v: unknown) { const o = record(v); fields(o, ['title', 'url']); text(o.title); safeTestingUrl(o.url); return o }
const links = (v: unknown) => list(v, link, 100)
function reference(value: unknown) {
  const item = record(value)
  fields(item, ['title', 'url', 'path'], ['title'])
  text(item.title)
  if (item.url === undefined && item.path === undefined) invalid('missing source location')
  if (item.url !== undefined) safeTestingUrl(item.url)
  if (item.path !== undefined) {
    const path = text(item.path)
    if (path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..') || /^[a-zA-Z]:/.test(path)) invalid('invalid repository path')
  }
  return item
}
const FORBIDDEN_PRESENTATION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
function presentationText(value: string) {
  if (value.length > 4096) invalid('oversized presentation text')
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) invalid('invalid presentation text')
  }
}
export function checkedPresentation(v: unknown): QualityPresentation {
  const root = record(v)
  let nodes = 0
  const visit = (value: unknown, depth: number) => {
    nodes += 1
    if (nodes > 2048) invalid('oversized presentation payload')
    if (value === null || typeof value === 'boolean') return
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) invalid('invalid presentation number')
      return
    }
    if (typeof value === 'string') {
      presentationText(value)
      return
    }
    if (depth >= 6) invalid('presentation nesting too deep')
    if (Array.isArray(value)) {
      if (value.length > 256) invalid('oversized presentation list')
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>)
      if (entries.length > 64) invalid('oversized presentation object')
      for (const [key, entryValue] of entries) {
        if (FORBIDDEN_PRESENTATION_KEYS.has(key)) invalid('forbidden presentation key')
        identifier(key)
        visit(entryValue, depth + 1)
      }
      return
    }
    invalid('invalid presentation value')
  }
  visit(root, 0)
  return root as QualityPresentation
}
function checkedDfxTags(value: unknown) {
  const tags = list(value, item => text(item, 'dfx tag', 64), 16)
  if (!tags.length) invalid('empty dfx tags')
  unique(tags)
}
function checkedRelatedUseCases(value: unknown) {
  const ids = list(value, identifier, 32)
  if (!ids.length) invalid('empty related use cases')
  unique(ids)
}
function checkedDfxPresentationMetadata(presentation: QualityPresentation) {
  if (presentation.kind !== 'dfx') return
  if (presentation.tags !== undefined) checkedDfxTags(presentation.tags)
  if (presentation.relatedUseCases !== undefined) checkedRelatedUseCases(presentation.relatedUseCases)
  if (Array.isArray(presentation.budgets)) {
    for (const entry of presentation.budgets) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const budget = entry as Record<string, unknown>
      if (budget.tags !== undefined) checkedDfxTags(budget.tags)
      if (budget.relatedUseCases !== undefined) checkedRelatedUseCases(budget.relatedUseCases)
    }
  }
}
function checkedCatalogProvenance(value: unknown) {
  const provenance = record(value)
  fields(provenance, ['sources', 'blueprintRevision', 'inputDigest'], ['sources'])
  const sources = list(provenance.sources, item => {
    const src = record(item)
    fields(src, ['repository', 'revision', 'role'], ['repository', 'revision'])
    safeTestingUrl(src.repository)
    text(src.revision, 'source revision', 512)
    if (src.role !== undefined) identifier(src.role)
    return src
  }, 32)
  if (!sources.length) invalid('empty catalog provenance sources')
  unique(sources.map(src => `${String(src.repository)}::${String(src.role ?? '')}`))
  if (provenance.blueprintRevision !== undefined) text(provenance.blueprintRevision, 'blueprint revision', 512)
  if (provenance.inputDigest !== undefined) text(provenance.inputDigest, 'input digest', 128)
  return provenance
}
function version(o: Record<string, unknown>) { if (o.schemaVersion !== 2) invalid('unsupported quality schema'); identifier(o.sourceId); text(o.revision, 'revision', 512) }
export function checkedCatalog(v: unknown): CatalogInput {
  const o = record(v); fields(o, ['schemaVersion', 'sourceId', 'repository', 'revision', 'capabilities', 'provenance'], ['schemaVersion', 'sourceId', 'repository', 'revision', 'capabilities']); version(o); safeTestingUrl(o.repository)
  if (o.provenance !== undefined) checkedCatalogProvenance(o.provenance)
  const caseIds: string[] = []
  const rows = list(o.capabilities, v => {
    const c = record(v)
    const required = ['key', 'title', 'method', 'owners', 'scope', 'conditions', 'limits', 'assets', 'entry', 'maintenance']
    fields(c, [...required, 'stages', 'useCases', 'architectureRules', 'presentation'], required)
    for (const k of ['title', 'method', 'scope']) text(c[k]); identifier(c.key)
    for (const k of ['owners', 'conditions', 'limits', 'assets']) strings(c[k])
    if (c.stages !== undefined) {
      const stages = list(c.stages, identifier, 32)
      if (!stages.length) invalid('empty capability stages')
      unique(stages)
    }
    const entry = record(c.entry); fields(entry, ['command', 'url'], [])
    if (!Object.keys(entry).length) invalid('empty capability entry')
    if (entry.command !== undefined) text(entry.command)
    if (entry.url !== undefined) safeTestingUrl(entry.url)
    if (c.presentation !== undefined) checkedPresentation(c.presentation)
    if (c.useCases !== undefined) {
      const cases = list(c.useCases, value => {
        const item = record(value)
        fields(
          item,
          ['id', 'group', 'title', 'actors', 'steps', 'source', 'domainKey', 'relatedDomainKeys', 'flowRefs', 'presentation'],
          ['id', 'group', 'title', 'actors', 'steps', 'source'],
        )
        identifier(item.group); playbookText(item.title); strings(item.actors, 64); reference(item.source)
        const primaryDomain = item.domainKey === undefined ? undefined : identifier(item.domainKey)
        if (item.relatedDomainKeys !== undefined) {
          const related = list(item.relatedDomainKeys, identifier, 32)
          unique(related)
          if (primaryDomain && related.includes(primaryDomain)) invalid('relatedDomainKeys must not repeat domainKey')
        }
        if (item.flowRefs !== undefined) {
          const refs = list(item.flowRefs, refValue => {
            const ref = record(refValue)
            fields(ref, ['flowKey', 'stepKey'])
            return `${identifier(ref.flowKey)}:${identifier(ref.stepKey)}`
          }, 32)
          unique(refs)
        }
        const steps = list(item.steps, step => {
          if (typeof step === 'string') return playbookText(step)
          const scenario = record(step)
          fields(scenario, ['title', 'Given', 'When', 'Then'])
          for (const value of Object.values(scenario)) playbookText(value)
          return scenario
        }, 256)
        if (!steps.length) invalid('missing use case steps')
        if (steps.some(step => typeof step !== typeof steps[0])) invalid('mixed use case step formats')
        if (item.presentation !== undefined) checkedDfxPresentationMetadata(checkedPresentation(item.presentation))
        return identifier(item.id)
      })
      caseIds.push(...cases)
    }
    if (c.architectureRules !== undefined && !list(c.architectureRules, reference, 100).length) invalid('missing architecture rules')
    links(c.maintenance); return c
  }); unique(rows.map(x => text(x.key)))
  unique(caseIds)
  return o as unknown as CatalogInput
}
export function validateCatalogBlueprintRefs(
  catalog: Pick<CatalogInput, 'sourceId' | 'capabilities'>,
  blueprint: { domains: ReadonlyArray<{ key: string; parentKey?: string }>; flows?: ReadonlyArray<QualityFlow> } | null,
): CatalogBlueprintIssue[] {
  const issues: CatalogBlueprintIssue[] = []
  const domainParent = new Map<string, string | undefined>()
  const childrenByDomain = new Map<string, string[]>()
  if (blueprint) {
    for (const domain of blueprint.domains) {
      domainParent.set(domain.key, domain.parentKey)
      if (domain.parentKey) {
        const list = childrenByDomain.get(domain.parentKey) ?? []
        list.push(domain.key)
        childrenByDomain.set(domain.parentKey, list)
      }
    }
  }
  const lineageOf = (key: string): Set<string> => {
    const lineage = new Set<string>([key])
    let cursor = domainParent.get(key)
    while (cursor && !lineage.has(cursor)) {
      lineage.add(cursor)
      cursor = domainParent.get(cursor)
    }
    const queue = [key]
    while (queue.length) {
      const current = queue.shift()!
      for (const child of childrenByDomain.get(current) ?? []) {
        if (!lineage.has(child)) {
          lineage.add(child)
          queue.push(child)
        }
      }
    }
    return lineage
  }
  const flowsByKey = new Map<string, Map<string, QualityFlow['steps'][number]>>()
  for (const flow of blueprint?.flows ?? []) {
    flowsByKey.set(flow.key, new Map(flow.steps.map(step => [step.key, step])))
  }
  for (const capability of catalog.capabilities) {
    for (const useCase of capability.useCases ?? []) {
      const hasRefs = Boolean(useCase.domainKey || useCase.relatedDomainKeys?.length || useCase.flowRefs?.length)
      if (!hasRefs) continue
      if (!blueprint) {
        issues.push({
          sourceId: catalog.sourceId,
          caseId: useCase.id,
          kind: 'missing-blueprint',
          ref: useCase.domainKey ?? useCase.flowRefs?.[0]?.flowKey ?? useCase.relatedDomainKeys?.[0] ?? '',
          message: `Use case "${useCase.id}" declares blueprint references but project has no active blueprint`,
        })
        continue
      }
      const caseDomains: string[] = []
      if (useCase.domainKey) {
        if (!domainParent.has(useCase.domainKey)) {
          issues.push({
            sourceId: catalog.sourceId,
            caseId: useCase.id,
            kind: 'unknown-domain',
            ref: useCase.domainKey,
            message: `Use case "${useCase.id}" references unknown blueprint domain "${useCase.domainKey}"`,
          })
        } else {
          caseDomains.push(useCase.domainKey)
        }
      }
      for (const related of useCase.relatedDomainKeys ?? []) {
        if (!domainParent.has(related)) {
          issues.push({
            sourceId: catalog.sourceId,
            caseId: useCase.id,
            kind: 'unknown-related-domain',
            ref: related,
            message: `Use case "${useCase.id}" references unknown related blueprint domain "${related}"`,
          })
        } else {
          caseDomains.push(related)
        }
      }
      const caseLineage = new Set<string>()
      for (const domainKey of caseDomains) {
        for (const key of lineageOf(domainKey)) caseLineage.add(key)
      }
      for (const ref of useCase.flowRefs ?? []) {
        const flowSteps = flowsByKey.get(ref.flowKey)
        if (!flowSteps) {
          issues.push({
            sourceId: catalog.sourceId,
            caseId: useCase.id,
            kind: 'unknown-flow',
            ref: ref.flowKey,
            message: `Use case "${useCase.id}" references unknown blueprint flow "${ref.flowKey}"`,
          })
          continue
        }
        const step = flowSteps.get(ref.stepKey)
        if (!step) {
          issues.push({
            sourceId: catalog.sourceId,
            caseId: useCase.id,
            kind: 'unknown-flow-step',
            ref: `${ref.flowKey}/${ref.stepKey}`,
            message: `Use case "${useCase.id}" references unknown step "${ref.stepKey}" in flow "${ref.flowKey}"`,
          })
          continue
        }
        if (caseDomains.length > 0 && step.domainKeys.length > 0 && !step.domainKeys.some(key => caseLineage.has(key))) {
          issues.push({
            sourceId: catalog.sourceId,
            caseId: useCase.id,
            kind: 'flow-step-domain-mismatch',
            ref: `${ref.flowKey}/${ref.stepKey}`,
            message: `Use case "${useCase.id}" domains (${caseDomains.join(', ')}) do not intersect flow step "${ref.flowKey}/${ref.stepKey}" domains (${step.domainKeys.join(', ')})`,
          })
        }
      }
    }
  }
  return issues
}
export function assertCatalogBlueprintRefs(
  catalog: Pick<CatalogInput, 'sourceId' | 'capabilities'>,
  blueprint: { domains: ReadonlyArray<{ key: string; parentKey?: string }>; flows?: ReadonlyArray<QualityFlow> },
): void {
  const issues = validateCatalogBlueprintRefs(catalog, blueprint)
  if (issues.length > 0) {
    invalid(issues.slice(0, 5).map(issue => issue.message).join('; '))
  }
}
export function checkedMap(v: unknown): QualityMapInput {
  const o = record(v); fields(o, ['schemaVersion', 'sourceId', 'revision', 'dimensions', 'concerns', 'links', 'methodColumns', 'stages'], ['schemaVersion', 'sourceId', 'revision', 'dimensions', 'concerns', 'links']); version(o)
  if (o.methodColumns !== undefined) {
    const columns = list(o.methodColumns, item => {
      const col = record(item)
      fields(col, ['key', 'title', 'methods'])
      identifier(col.key); text(col.title)
      const methods = list(col.methods, identifier, 16)
      if (!methods.length) invalid('empty method column')
      unique(methods)
      return col
    }, 16)
    unique(columns.map(col => text(col.key)))
  }
  if (o.stages !== undefined) {
    const stages = list(o.stages, item => {
      const stage = record(item)
      fields(stage, ['key', 'title'])
      identifier(stage.key); text(stage.title)
      return stage
    }, 16)
    unique(stages.map(stage => text(stage.key)))
  }
  const ds = list(o.dimensions, v => { const d = record(v); fields(d, ['key', 'title']); identifier(d.key); text(d.title); return d })
  unique(ds.map(d => text(d.key))); const dimensions = new Set(ds.map(d => d.key))
  const cs = list(o.concerns, v => {
    const c = record(v); fields(c, ['key', 'dimensionKey', 'parentKey', 'title', 'expectation', 'references', 'owners'], ['key', 'dimensionKey', 'title', 'references', 'owners'])
    identifier(c.key); text(c.title); identifier(c.dimensionKey); if (!dimensions.has(c.dimensionKey)) invalid('unknown quality dimension')
    if (c.parentKey !== undefined) text(c.parentKey)
    if (c.expectation !== undefined) text(c.expectation)
    links(c.references); strings(c.owners); return c
  }); unique(cs.map(c => text(c.key)))
  const byKey = new Map(cs.map(c => [c.key, c]))
  for (const c of cs) {
    const seen = new Set([c.key]); let parent = c.parentKey
    while (parent !== undefined) {
      if (seen.has(parent)) invalid('concern cycle')
      seen.add(parent); const p = byKey.get(parent)
      if (!p || p.dimensionKey !== c.dimensionKey) invalid('invalid concern parent')
      parent = p.parentKey
    }
  }
  const mappings = list(o.links, v => {
    const l = record(v); fields(l, ['concernKey', 'capability', 'scope', 'limits', 'basis'])
    if (!byKey.has(text(l.concernKey))) invalid('unknown concern')
    const c = record(l.capability); fields(c, ['sourceId', 'key']); identifier(c.sourceId); identifier(c.key)
    text(l.scope); strings(l.limits); choice(l.basis, ['declared', 'observed', 'pending']); return l
  }); unique(mappings.map(l => canonical({ concernKey: l.concernKey, capability: l.capability })))
  return o as unknown as QualityMapInput
}
const SHA256_RE = /^[a-f0-9]{64}$/
const EVIDENCE_OBJECT_KEY_RE = /^evidence\/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,254}$/
export const EVIDENCE_FRAME_CONTENT_TYPES = ['image/webp', 'image/png', 'image/jpeg'] as const
export const EVIDENCE_ARTIFACT_CONTENT_TYPES = [
  'image/webp',
  'image/png',
  'image/jpeg',
  'application/x-ndjson',
  'application/json',
  'text/plain',
] as const
export const EVIDENCE_FRAME_MAX_BYTES = 20 * 1024 * 1024
export const EVIDENCE_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024

export function checkedEvidenceObjectKey(value: unknown): string {
  const key = text(value, 'evidence objectKey', 256)
  if (!EVIDENCE_OBJECT_KEY_RE.test(key) || key.endsWith('/') || key.includes('//') || key.split('/').some(part => !part || part === '.' || part === '..')) {
    invalid('invalid evidence objectKey')
  }
  return key
}

function checkedSha256(value: unknown, field = 'sha256'): string {
  const digest = text(value, field, 64)
  if (!SHA256_RE.test(digest)) invalid(`invalid ${field}`)
  return digest
}

function checkedTargetBox(value: unknown) {
  const box = record(value)
  fields(box, ['x', 'y', 'w', 'h', 'kind'], ['x', 'y', 'w', 'h'])
  const x = Number(box.x), y = Number(box.y), w = Number(box.w), h = Number(box.h)
  if (
    typeof box.x !== 'number' || typeof box.y !== 'number' || typeof box.w !== 'number' || typeof box.h !== 'number'
    || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)
    || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.0001 || y + h > 1.0001
  ) {
    invalid('invalid targetBox coordinates')
  }
  if (box.kind !== undefined) choice(box.kind, ['click', 'focus'])
  return box
}

function checkedStepOutcome(value: unknown) {
  const s = record(value)
  fields(s, ['stageId', 'stepId', 'status', 'durationMs', 'command', 'actual', 'error', 'checks', 'metrics', 'frames'], ['stageId', 'stepId', 'status'])
  identifier(s.stageId)
  identifier(s.stepId)
  choice(s.status, ['passed', 'failed', 'error', 'skipped'])
  if (s.durationMs !== undefined) integer(s.durationMs, 0, Number.MAX_SAFE_INTEGER)
  if (s.command !== undefined) text(s.command, 'step command', 1024)
  if (s.actual !== undefined) {
    const rawActual = playbookText(s.actual)
    if (rawActual.length > 2048) invalid('oversized step actual')
  }
  if (s.error !== undefined) {
    const rawError = playbookText(s.error)
    if (rawError.length > 2048) invalid('oversized step error')
  }
  if (s.checks !== undefined) {
    list(s.checks, item => {
      const chk = record(item)
      fields(chk, ['label', 'passed', 'detail'], ['label', 'passed'])
      text(chk.label, 'check label', 256)
      if (typeof chk.passed !== 'boolean') invalid('boolean required')
      if (chk.detail !== undefined) text(chk.detail, 'check detail', 1024)
      return chk
    }, 32)
  }
  if (s.metrics !== undefined) {
    list(s.metrics, item => {
      const m = record(item)
      fields(m, ['label', 'value', 'status'], ['label', 'value'])
      text(m.label, 'metric label', 128)
      text(m.value, 'metric value', 128)
      if (m.status !== undefined) choice(m.status, ['ok', 'warn', 'fail'])
      return m
    }, 32)
  }
  if (s.frames !== undefined) {
    list(s.frames, item => {
      const frame = record(item)
      fields(frame, ['label', 'objectKey', 'sha256', 'sizeBytes', 'contentType', 'targetBox'], ['label', 'objectKey', 'sha256', 'sizeBytes', 'contentType'])
      text(frame.label, 'frame label', 256)
      checkedEvidenceObjectKey(frame.objectKey)
      checkedSha256(frame.sha256, 'frame sha256')
      integer(frame.sizeBytes, 1, EVIDENCE_FRAME_MAX_BYTES)
      choice(frame.contentType, [...EVIDENCE_FRAME_CONTENT_TYPES])
      if (frame.targetBox !== undefined) checkedTargetBox(frame.targetBox)
      return frame
    }, 16)
  }
  return s
}

function checkedDfxMetric(value: unknown) {
  const m = record(value)
  fields(m, ['key', 'label', 'budget', 'actual', 'delta', 'status'], ['label', 'actual', 'status'])
  if (m.key !== undefined) identifier(m.key)
  text(m.label, 'dfx metric label', 256)
  if (m.budget !== undefined) text(m.budget, 'dfx metric budget', 128)
  text(m.actual, 'dfx metric actual', 128)
  if (m.delta !== undefined) text(m.delta, 'dfx metric delta', 128)
  choice(m.status, ['passed', 'warn', 'failed'])
  return m
}

function checkedDfxViolation(value: unknown) {
  const item = record(value)
  fields(item, ['label', 'detail'], ['label'])
  text(item.label, 'violation label', 256)
  if (item.detail !== undefined) text(item.detail, 'violation detail', 1024)
  return item
}

function checkedEvidenceArtifact(value: unknown) {
  const item = record(value)
  fields(item, ['label', 'objectKey', 'sha256', 'sizeBytes', 'contentType'], ['label', 'objectKey', 'sha256', 'sizeBytes', 'contentType'])
  text(item.label, 'artifact label', 256)
  checkedEvidenceObjectKey(item.objectKey)
  checkedSha256(item.sha256, 'artifact sha256')
  integer(item.sizeBytes, 1, EVIDENCE_ARTIFACT_MAX_BYTES)
  choice(item.contentType, [...EVIDENCE_ARTIFACT_CONTENT_TYPES])
  return item
}

function checkTelemetry(run: Record<string, unknown>) {
  const data = record(run.telemetry)
  const required = ['provider', 'stage', 'coverage', 'bucketMs', 'metrics']
  fields(data, [...required, 'maxAgeMinutes'], required)
  if (data.maxAgeMinutes !== undefined) integer(data.maxAgeMinutes, 1, 2880)
  text(data.provider, 'provider', 80)
  text(data.coverage, 'coverage', 512)
  choice(data.stage, ['test', 'production'])
  const width = integer(data.bucketMs, 1, 86_400_000)
  const duration = Date.parse(String(run.finishedAt)) - Date.parse(String(run.startedAt))
  if (!run.startedAt || !run.finishedAt || !(duration > 0) || Math.ceil(duration / width) > 500) invalid('invalid telemetry window')
  if (run.caseOutcomes !== undefined || run.counts !== undefined || record(run.target).kind !== 'deployment'
    || run.profile !== 'dfx-telemetry' || run.outcome !== 'passed') invalid('telemetry cannot declare test results')
  const measurement = (value: unknown) => {
    if (value !== null && !Number.isFinite(value)) invalid('invalid telemetry measurement')
  }
  const keys = list(data.metrics, item => {
    const metric = record(item)
    fields(metric, ['key', 'label', 'unit', 'value', 'caseId', 'description', 'points'], ['key', 'label', 'unit', 'value'])
    text(metric.label, 'metric label', 128)
    text(metric.unit, 'metric unit', 32)
    if (metric.description !== undefined) text(metric.description, 'metric description', 512)
    if (metric.caseId !== undefined) identifier(metric.caseId)
    measurement(metric.value)
    if (metric.points !== undefined && list(metric.points, measurement, 500).length !== Math.ceil(duration / width)) invalid('telemetry bucket count differs from window')
    return JSON.stringify([metric.caseId, identifier(metric.key)])
  }, 64)
  if (!keys.length) invalid('missing telemetry metrics')
  unique(keys)
}

export function checkedRun(v: unknown): RunInput {
  const o = record(v)
  fields(o, ['telemetry', 'schemaVersion', 'sourceId', 'catalogId', 'mapId', 'external', 'target', 'testRevision', 'profile', 'environment', 'scope', 'outcome', 'summary', 'report', 'counts', 'caseOutcomes', 'startedAt', 'finishedAt'], ['schemaVersion', 'sourceId', 'external', 'target', 'profile', 'environment', 'scope', 'outcome', 'summary', 'report'])
  if (o.schemaVersion !== 2) invalid('unsupported quality schema')
  for (const k of ['sourceId', 'profile', 'summary']) text(o[k])
  for (const k of ['catalogId', 'mapId', 'testRevision']) if (o[k] !== undefined) text(o[k])
  const e = record(o.external); fields(e, ['runId', 'jobId', 'attempt']); identifier(e.runId); identifier(e.jobId); integer(e.attempt, 1)
  const t = record(o.target); fields(t, ['kind', 'identity', 'label', 'repository', 'revision', 'artifactDigest'], ['kind', 'identity', 'label'])
  choice(t.kind, ['source', 'artifact', 'deployment']); text(t.identity, 'target identity', 512); text(t.label)
  if (t.repository !== undefined) safeTestingUrl(t.repository)
  if (t.revision !== undefined) text(t.revision)
  if (t.kind === 'source' && (t.repository === undefined || t.revision === undefined)) invalid('source target requires revision and repository')
  if (t.artifactDigest !== undefined && !/^[a-f0-9]{64}$/.test(text(t.artifactDigest))) invalid('invalid artifact digest')
  if (t.kind === 'artifact' && t.artifactDigest === undefined) invalid('artifact target requires immutable digest')
  const env = record(o.environment); fields(env, ['name', 'envId', 'revision', 'dimensions'], ['name', 'dimensions']); text(env.name)
  if (env.envId !== undefined) text(env.envId)
  if (env.revision !== undefined) integer(env.revision, 1)
  const dims = record(env.dimensions); if (Object.keys(dims).length > 32) invalid('too many dimensions')
  for (const [k, value] of Object.entries(dims)) { text(k); text(value) }
  const scope = record(o.scope); fields(scope, ['capabilityKeys', 'selectors', 'limits'])
  unique(identifiers(scope.capabilityKeys)); unique(strings(scope.selectors, 10_000)); strings(scope.limits)
  if (o.catalogId !== undefined && o.testRevision === undefined) invalid('catalog reference requires test revision')
  if ((scope.capabilityKeys as string[]).length && o.catalogId === undefined) invalid('capability scope requires catalog revision')
  if (o.mapId !== undefined && o.catalogId === undefined) invalid('map reference requires catalog revision')
  choice(o.outcome, ['passed', 'failed', 'error', 'cancelled']); link(o.report)
  if (o.counts !== undefined) {
    const c = record(o.counts); fields(c, ['unit', 'total', 'passed', 'failed', 'error', 'skipped', 'missing', 'executed', 'inherited'], ['unit', 'total', 'passed', 'failed', 'error', 'skipped', 'missing'])
    choice(c.unit, ['check', 'case', 'batch'])
    for (const k of Object.keys(c).filter(k => k !== 'unit')) integer(c[k])
    if (['passed', 'failed', 'error', 'skipped', 'missing'].reduce((sum, k) => sum + Number(c[k]), 0) !== c.total) invalid('counts do not sum to total')
    if (Number(c.executed ?? 0) + Number(c.inherited ?? 0) > Number(c.total)) invalid('execution counts exceed total')
    if (o.outcome === 'passed' && (c.total === 0 || Number(c.failed) + Number(c.error) + Number(c.missing) + Number(c.skipped) > 0)) invalid('passing summary has incomplete counts')
  }
  if (o.caseOutcomes !== undefined) {
    const outcomes = list(o.caseOutcomes, item => {
      const c = record(item)
      fields(c, ['caseId', 'status', 'title', 'durationMs', 'reportAnchor', 'stepOutcomes', 'dfxMetrics', 'violations', 'artifacts'], ['caseId', 'status'])
      identifier(c.caseId)
      choice(c.status, ['passed', 'failed', 'error', 'skipped'])
      if (c.title !== undefined) text(c.title)
      if (c.durationMs !== undefined) integer(c.durationMs, 0, Number.MAX_SAFE_INTEGER)
      if (c.reportAnchor !== undefined) text(c.reportAnchor)
      if (c.stepOutcomes !== undefined) {
        const steps = list(c.stepOutcomes, checkedStepOutcome, 64)
        unique(steps.map(step => `${String(step.stageId)}:${String(step.stepId)}`))
      }
      if (c.dfxMetrics !== undefined) list(c.dfxMetrics, checkedDfxMetric, 64)
      if (c.violations !== undefined) list(c.violations, checkedDfxViolation, 64)
      if (c.artifacts !== undefined) {
        const artifacts = list(c.artifacts, checkedEvidenceArtifact, 16)
        unique(artifacts.map(a => String(a.objectKey)))
      }
      return c
    }, 1000)
    unique(outcomes.map(x => String(x.caseId)))
    if (o.outcome === 'passed' && outcomes.some(x => x.status !== 'passed')) invalid('passing summary has non-passing case outcomes')
  }
  if (o.startedAt !== undefined) instant(o.startedAt)
  if (o.finishedAt !== undefined) instant(o.finishedAt)
  if (o.startedAt !== undefined && o.finishedAt !== undefined && Date.parse(String(o.finishedAt)) < Date.parse(String(o.startedAt))) invalid('run finished before start')
  if (o.telemetry !== undefined) checkTelemetry(o)
  return o as unknown as RunInput
}
function integrationOnlyList(v: unknown) {
  const items = list(v, item => {
    const c = record(item)
    fields(c, ['componentId', 'area'])
    identifier(c.componentId); text(c.area)
    return c
  })
  unique(items.map(c => String(c.componentId)))
  return items
}
export function checkedPrImpact(v: unknown): PrImpactSummaryInput {
  const o = record(v)
  fields(o, ['schemaVersion', 'sourceId', 'prNumber', 'mergeCommit', 'headCommit', 'baseCommit', 'title', 'prUrl', 'businessSummary', 'summaryExemptReason', 'changedComponents', 'affectedAreas', 'requiredCaseIds', 'standaloneE2eIds', 'integrationOnlyComponents', 'escalation', 'recordedAt'], ['schemaVersion', 'sourceId', 'prNumber', 'headCommit', 'baseCommit', 'title', 'changedComponents', 'affectedAreas', 'requiredCaseIds', 'standaloneE2eIds', 'integrationOnlyComponents', 'escalation'])
  if (o.schemaVersion !== 2) invalid('unsupported quality schema')
  identifier(o.sourceId); integer(o.prNumber, 1)
  for (const k of ['headCommit', 'baseCommit', 'title']) text(o[k])
  if (o.mergeCommit !== undefined) text(o.mergeCommit)
  if (o.prUrl !== undefined) safeTestingUrl(o.prUrl)
  if (o.businessSummary === undefined && o.summaryExemptReason === undefined) invalid('businessSummary or summaryExemptReason required')
  if (o.businessSummary !== undefined) playbookText(o.businessSummary)
  if (o.summaryExemptReason !== undefined) text(o.summaryExemptReason)
  const changed = list(o.changedComponents, item => {
    const c = record(item)
    fields(c, ['componentId', 'tier', 'coverage', 'area'], ['componentId', 'tier'])
    identifier(c.componentId); choice(c.tier, ['domain', 'foundation', 'platform'])
    if (c.coverage !== undefined) choice(c.coverage, ['e2e', 'integration-only'])
    if (c.area !== undefined) text(c.area)
    return c
  })
  unique(changed.map(c => String(c.componentId)))
  unique(strings(o.affectedAreas))
  unique(identifiers(o.requiredCaseIds))
  unique(identifiers(o.standaloneE2eIds))
  integrationOnlyList(o.integrationOnlyComponents)
  choice(o.escalation, ['none', 'skeleton', 'platform-review'])
  if (o.recordedAt !== undefined) instant(o.recordedAt)
  return o as unknown as PrImpactSummaryInput
}
export function checkedReleaseReadiness(v: unknown): ReleaseReadinessSnapshotInput {
  const o = record(v)
  fields(o, ['schemaVersion', 'sourceId', 'fromCommit', 'toCommit', 'fromLabel', 'targetVersion', 'status', 'platformEscalationAdvised', 'platformChangedComponents', 'foundationChangedComponents', 'releaseScopeByArea', 'caseFreshness', 'rerunCommands', 'integrationOnlyComponents', 'generatedAt'], ['schemaVersion', 'sourceId', 'fromCommit', 'toCommit', 'targetVersion', 'status', 'platformEscalationAdvised', 'platformChangedComponents', 'foundationChangedComponents', 'releaseScopeByArea', 'caseFreshness', 'rerunCommands', 'integrationOnlyComponents', 'generatedAt'])
  if (o.schemaVersion !== 2) invalid('unsupported quality schema')
  identifier(o.sourceId)
  for (const k of ['fromCommit', 'toCommit', 'targetVersion']) text(o[k])
  if (o.fromLabel !== undefined) text(o.fromLabel)
  choice(o.status, ['ready', 'needs_verification'])
  if (typeof o.platformEscalationAdvised !== 'boolean') invalid('boolean required')
  unique(identifiers(o.platformChangedComponents))
  unique(identifiers(o.foundationChangedComponents))
  const areas = list(o.releaseScopeByArea, item => {
    const g = record(item)
    fields(g, ['area', 'prs', 'components', 'integrationOnlyComponents'])
    text(g.area)
    list(g.prs, prItem => {
      const p = record(prItem)
      fields(p, ['prNumber', 'title', 'prUrl', 'mergeCommit', 'businessSummary', 'summaryExemptReason', 'components'], ['prNumber', 'title', 'components'])
      integer(p.prNumber, 1); text(p.title)
      if (p.prUrl !== undefined) safeTestingUrl(p.prUrl)
      if (p.mergeCommit !== undefined) text(p.mergeCommit)
      if (p.businessSummary !== undefined) playbookText(p.businessSummary)
      if (p.summaryExemptReason !== undefined) text(p.summaryExemptReason)
      unique(identifiers(p.components))
      return p
    })
    unique(identifiers(g.components))
    unique(identifiers(g.integrationOnlyComponents))
    return g
  })
  unique(areas.map(g => String(g.area)))
  const cases = list(o.caseFreshness, item => {
    const c = record(item)
    fields(c, ['caseId', 'title', 'area', 'runner', 'skeleton', 'status', 'triggerReasons', 'lastPassCommit', 'lastPassVersion', 'lastPassAt', 'lastReport', 'latestStatus', 'staleComponents'], ['caseId', 'title', 'area', 'runner', 'skeleton', 'status', 'triggerReasons'])
    identifier(c.caseId); text(c.title); text(c.area)
    choice(c.runner, ['windows', 'linux', 'standalone', 'platform'])
    if (typeof c.skeleton !== 'boolean') invalid('boolean required')
    choice(c.status, ['fresh_pass', 'stale', 'uncovered', 'blocked'])
    strings(c.triggerReasons)
    if (c.lastPassCommit !== undefined) text(c.lastPassCommit)
    if (c.lastPassVersion !== undefined) text(c.lastPassVersion)
    if (c.lastPassAt !== undefined) instant(c.lastPassAt)
    if (c.lastReport !== undefined) link(c.lastReport)
    if (c.latestStatus !== undefined) choice(c.latestStatus, ['passed', 'failed', 'error', 'skipped'])
    if (c.staleComponents !== undefined) unique(identifiers(c.staleComponents))
    return c
  })
  unique(cases.map(c => String(c.caseId)))
  if (o.status === 'ready' && cases.some(c => c.status !== 'fresh_pass')) invalid('ready status requires all cases to be fresh_pass')
  const rc = record(o.rerunCommands)
  fields(rc, ['windows', 'linux', 'standalone'], ['standalone'])
  if (rc.windows !== undefined) text(rc.windows)
  if (rc.linux !== undefined) text(rc.linux)
  const standalone = list(rc.standalone, item => {
    const s = record(item)
    fields(s, ['id', 'title', 'command'])
    identifier(s.id); text(s.title); text(s.command)
    return s
  })
  unique(standalone.map(s => String(s.id)))
  integrationOnlyList(o.integrationOnlyComponents)
  instant(o.generatedAt)
  return o as unknown as ReleaseReadinessSnapshotInput
}
const deliveryStatuses = ['planned', 'in_progress', 'released', 'rolled_back']
export function checkedDeliveryRelease(v: unknown): DeliveryReleaseInput {
  const o = record(v)
  fields(
    o,
    ['schemaVersion', 'sourceId', 'releaseKey', 'targetVersion', 'title', 'currentStage', 'status', 'stages', 'plannedAt', 'releasedAt', 'updatedAt', 'hotfix', 'rolledBack', 'fromCommit', 'toCommit', 'fromLabel', 'prNumbers', 'changeSummary', 'readinessId', 'runIds', 'links'],
    ['schemaVersion', 'sourceId', 'releaseKey', 'targetVersion', 'currentStage', 'status', 'stages', 'updatedAt', 'links'],
  )
  if (o.schemaVersion !== 2) invalid('unsupported quality schema')
  identifier(o.sourceId)
  identifier(o.releaseKey)
  text(o.targetVersion, 'targetVersion', 128)
  if (o.title !== undefined) text(o.title, 'title', 512)
  text(o.currentStage, 'currentStage', 128)
  choice(o.status, deliveryStatuses)
  const stages = list(o.stages, item => {
    const s = record(item)
    fields(s, ['stage', 'status', 'reachedAt', 'note'], ['stage', 'status'])
    text(s.stage, 'stage', 128)
    choice(s.status, deliveryStatuses)
    if (s.reachedAt !== undefined) instant(s.reachedAt)
    if (s.note !== undefined) text(s.note, 'stage note', 512)
    return s
  }, 32)
  if (!stages.length) invalid('at least one delivery stage is required')
  const stageNames = stages.map(s => String(s.stage))
  unique(stageNames)
  if (!stageNames.includes(String(o.currentStage))) invalid('currentStage must match one of stages')
  if (o.plannedAt !== undefined) instant(o.plannedAt)
  if (o.releasedAt !== undefined) instant(o.releasedAt)
  instant(o.updatedAt)
  if (o.hotfix !== undefined && typeof o.hotfix !== 'boolean') invalid('boolean required')
  if (o.rolledBack !== undefined && typeof o.rolledBack !== 'boolean') invalid('boolean required')
  if (o.rolledBack === true && o.status !== 'rolled_back') invalid('rolledBack release must have rolled_back status')
  if (o.rolledBack === false && o.status === 'rolled_back') invalid('rolled_back status conflicts with rolledBack=false')
  for (const k of ['fromCommit', 'toCommit', 'fromLabel', 'readinessId']) if (o[k] !== undefined) text(o[k], k, 256)
  if (o.prNumbers !== undefined) {
    const nums = list(o.prNumbers, x => integer(x, 1), 500)
    unique(nums.map(String))
  }
  if (o.changeSummary !== undefined) playbookText(o.changeSummary)
  if (o.runIds !== undefined) unique(list(o.runIds, identifier, 200))
  links(o.links)
  return o as unknown as DeliveryReleaseInput
}
export function checkedTestingCommand(v: unknown): TestingCommand {
  if (new TextEncoder().encode(JSON.stringify(v)).length > 2 * 1024 * 1024) invalid('quality input exceeds 2 MiB')
  const o = record(v); identifier(o.projectId); const action = text(o.action), common = ['action', 'projectId'], writes = ['operationId']
  if (action === 'quality.source.put') {
    fields(o, [...common, ...writes, 'sourceId', 'definition', 'expectedRevision']); identifier(o.sourceId); integer(o.expectedRevision)
    const d = record(o.definition); fields(d, ['name', 'provider', 'namespace', 'externalProject', 'reportingSubjects'])
    for (const k of ['name', 'provider', 'namespace', 'externalProject']) text(d[k], k, 512)
    const subjects = list(d.reportingSubjects, identifier, 32); if (!subjects.length) invalid('reporting subjects required'); unique(subjects)
  } else if (action === 'quality.catalog.publish') {
    fields(o, [...common, ...writes, 'catalog', 'activate', 'expectedRevision']); checkedCatalog(o.catalog); integer(o.expectedRevision)
    if (typeof o.activate !== 'boolean') invalid('boolean required')
  } else if (action === 'quality.map.publish') {
    fields(o, [...common, ...writes, 'map', 'expectedMapId']); checkedMap(o.map); if (o.expectedMapId !== null) text(o.expectedMapId)
  } else if (action === 'quality.map.get') {
    fields(o, [...common, 'mapId'], common); if (o.mapId !== undefined) text(o.mapId)
  } else if (action === 'quality.catalog.get') {
    fields(o, [...common, 'sourceId', 'catalogId'], common)
    if ((o.sourceId === undefined) === (o.catalogId === undefined)) invalid('choose catalogId or sourceId')
    text(o.sourceId ?? o.catalogId)
  } else if (action === 'quality.run.import') { fields(o, [...common, ...writes, 'run']); checkedRun(o.run) }
  else if (action === 'quality.dfx.latest') {
    fields(o, [...common, 'limit', 'offset'], common)
    if (o.limit !== undefined) integer(o.limit, 1, 100)
    if (o.offset !== undefined) integer(o.offset)
  } else if (action === 'quality.case.latest') {
    fields(o, [...common, 'sourceId', 'targetIdentity', 'targetQuery', 'caseIds', 'offset', 'limit'], common)
    if (o.targetQuery !== undefined) {
      text(o.targetQuery, 'targetQuery', 512)
      if (o.targetIdentity !== undefined) invalid('choose an exact target or a search term')
    }
    for (const k of ['targetIdentity', 'sourceId']) if (o[k] !== undefined) text(o[k], k, 512)
    if (o.caseIds !== undefined) {
      const ids = list(o.caseIds, identifier, 200)
      if (!ids.length) invalid('empty caseIds filter')
      unique(ids)
    }
    if (o.offset !== undefined) integer(o.offset)
    if (o.limit !== undefined) integer(o.limit, 1, 100)
  } else if (action === 'quality.case.history') {
    fields(o, [...common, 'sourceId', 'caseId', 'targetIdentity', 'targetQuery', 'offset', 'limit'], [...common, 'sourceId', 'caseId'])
    identifier(o.sourceId)
    identifier(o.caseId)
    if (o.targetQuery !== undefined) {
      text(o.targetQuery, 'targetQuery', 512)
      if (o.targetIdentity !== undefined) invalid('choose an exact target or a search term')
    }
    if (o.targetIdentity !== undefined) text(o.targetIdentity, 'targetIdentity', 512)
    if (o.offset !== undefined) integer(o.offset)
    if (o.limit !== undefined) integer(o.limit, 1, 100)
  } else if (action === 'quality.run.list') {
    fields(o, [...common, 'dfxOnly', 'telemetryOnly', 'targetIdentity', 'targetQuery', 'sourceId', 'includeOutcomes', 'hasCaseOutcomes', 'offset', 'limit'], common)
    if (o.targetQuery !== undefined) {
      text(o.targetQuery, 'targetQuery', 512)
      if (o.targetIdentity !== undefined) invalid('choose an exact target or a search term')
    }
    for (const k of ['targetIdentity', 'sourceId']) if (o[k] !== undefined) text(o[k])
    if (o.dfxOnly !== undefined && typeof o.dfxOnly !== 'boolean') invalid('boolean required')
    if (o.dfxOnly && o.telemetryOnly) invalid('telemetry and DFX test filters are mutually exclusive')
    if (o.telemetryOnly !== undefined && typeof o.telemetryOnly !== 'boolean') invalid('boolean required')
    if (o.includeOutcomes !== undefined && typeof o.includeOutcomes !== 'boolean') invalid('boolean required')
    if (o.hasCaseOutcomes !== undefined && typeof o.hasCaseOutcomes !== 'boolean') invalid('boolean required')
    if (o.offset !== undefined) integer(o.offset)
    if (o.limit !== undefined) integer(o.limit, 1, 100)
  } else if (action === 'quality.run.get') { fields(o, [...common, 'runId']); text(o.runId) }
  else if (action === 'quality.pr-impact.import') { fields(o, [...common, ...writes, 'impact']); checkedPrImpact(o.impact) }
  else if (action === 'quality.pr-impact.list') {
    fields(o, [...common, 'sourceId', 'prNumber', 'offset', 'limit'], common)
    if (o.sourceId !== undefined) text(o.sourceId)
    if (o.prNumber !== undefined) integer(o.prNumber, 1)
    if (o.offset !== undefined) integer(o.offset)
    if (o.limit !== undefined) integer(o.limit, 1, 100)
  } else if (action === 'quality.readiness.publish') { fields(o, [...common, ...writes, 'readiness']); checkedReleaseReadiness(o.readiness) }
  else if (action === 'quality.readiness.list') {
    fields(o, [...common, 'sourceId', 'targetVersion', 'offset', 'limit'], common)
    if (o.sourceId !== undefined) text(o.sourceId)
    if (o.targetVersion !== undefined) text(o.targetVersion)
    if (o.offset !== undefined) integer(o.offset)
    if (o.limit !== undefined) integer(o.limit, 1, 100)
  } else if (action === 'quality.readiness.get') {
    fields(o, [...common, 'readinessId'], common)
    if (o.readinessId !== undefined) text(o.readinessId)
  } else if (action === 'quality.release.publish') {
    fields(o, [...common, ...writes, 'release'])
    checkedDeliveryRelease(o.release)
  } else if (action === 'quality.release.list') {
    fields(o, [...common, 'sourceId', 'targetVersion', 'status', 'from', 'to', 'offset', 'limit'], common)
    if (o.sourceId !== undefined) text(o.sourceId)
    if (o.targetVersion !== undefined) text(o.targetVersion, 'targetVersion', 128)
    if (o.status !== undefined) choice(o.status, deliveryStatuses)
    if (o.from !== undefined) instant(o.from)
    if (o.to !== undefined) instant(o.to)
    if (o.from !== undefined && o.to !== undefined && Date.parse(String(o.to)) < Date.parse(String(o.from))) invalid('release query range end precedes start')
    if (o.offset !== undefined) integer(o.offset)
    if (o.limit !== undefined) integer(o.limit, 1, 100)
  } else if (action === 'quality.release.get') {
    fields(o, [...common, 'releaseId', 'sourceId', 'releaseKey'], common)
    if (o.releaseId !== undefined) {
      text(o.releaseId)
      if (o.sourceId !== undefined || o.releaseKey !== undefined) invalid('choose releaseId or sourceId+releaseKey')
    } else if ((o.sourceId === undefined) !== (o.releaseKey === undefined)) {
      invalid('sourceId and releaseKey must be provided together')
    } else if (o.sourceId !== undefined) {
      identifier(o.sourceId)
      identifier(o.releaseKey)
    }
  } else if (action === 'quality.source.list' || action === 'quality.overview.get') fields(o, common)
  else invalid('unknown quality command')
  if (o.operationId !== undefined) identifier(o.operationId)
  return o as unknown as TestingCommand
}
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
}
