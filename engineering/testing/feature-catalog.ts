// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedFeatureCatalog, featureCatalog, featurePathId, isSensitiveFeatureKey, normalizedFeatureOperation, type FeatureCatalog, type FeatureOperationContract, type FeaturePathContract, type ObservedFeaturePath } from '../../observability/diagnostics/src/feature-analysis.js'

interface AuditCase {
  name: string
  file: string
  status: string
  category: string
  audit?: { assertionsComplete?: boolean; lifecycle?: string; featurePaths?: ObservedFeaturePath[] }
}
interface TraceAudit { schema: number; exitCode: number | null; filtered?: boolean; options?: unknown[]; selected: string[]; cases: AuditCase[] }

function assertSafeCheckpoint(operation: FeatureOperationContract, scenario: string) {
  for (const point of operation.checkpoints) {
    if ([point.name, point.event, ...Object.keys(point.attributes ?? {}), ...Object.values(point.attributes ?? {}).map(String)].some(isSensitiveFeatureKey)) {
      throw new Error(`feature checkpoint may not assert sensitive data: ${scenario}`)
    }
  }
}

export interface FeatureCoverageGap {
  featureId: string
  missing: Array<'completed' | 'failed-or-recovered'>
}

export function featureCoverageGaps(catalog: FeatureCatalog): FeatureCoverageGap[] {
  const gaps: FeatureCoverageGap[] = []
  for (const feature of catalog.features) {
    const outcomes = new Set(feature.paths.map(path => path.outcome))
    const missing: FeatureCoverageGap['missing'] = []
    if (!outcomes.has('completed')) missing.push('completed')
    if (!outcomes.has('failed') && !outcomes.has('recovered')) missing.push('failed-or-recovered')
    if (missing.length) gaps.push({ featureId: feature.id, missing })
  }
  return gaps
}

export interface FeatureCatalogCoverageChange {
  addedFeatures: string[]
  removedFeatures: string[]
  addedPaths: Array<{ featureId: string; pathId: string; outcome: string }>
  removedPaths: Array<{ featureId: string; pathId: string; outcome: string }>
}

export function compareFeatureCatalogCoverage(previous: FeatureCatalog, next: FeatureCatalog): FeatureCatalogCoverageChange {
  const beforeFeatures = new Set(previous.features.map(feature => feature.id))
  const afterFeatures = new Set(next.features.map(feature => feature.id))
  const pathMap = (catalog: FeatureCatalog) => new Map(catalog.features.flatMap(feature => feature.paths.map(path => [
    `${feature.id}/${path.id}`, { featureId: feature.id, pathId: path.id, outcome: path.outcome },
  ] as const)))
  const beforePaths = pathMap(previous), afterPaths = pathMap(next)
  return {
    addedFeatures: [...afterFeatures].filter(id => !beforeFeatures.has(id)).sort(),
    removedFeatures: [...beforeFeatures].filter(id => !afterFeatures.has(id)).sort(),
    addedPaths: [...afterPaths].filter(([key]) => !beforePaths.has(key)).map(([, value]) => value).sort((a, b) => a.featureId.localeCompare(b.featureId) || a.pathId.localeCompare(b.pathId)),
    removedPaths: [...beforePaths].filter(([key]) => !afterPaths.has(key)).map(([, value]) => value).sort((a, b) => a.featureId.localeCompare(b.featureId) || a.pathId.localeCompare(b.pathId)),
  }
}

export function assertFeatureCatalogNotShrunk(previous: FeatureCatalog, next: FeatureCatalog) {
  const change = compareFeatureCatalogCoverage(previous, next)
  if (!change.removedFeatures.length && !change.removedPaths.length) return change
  const removed = [
    ...change.removedFeatures.map(id => `feature ${id}`),
    ...change.removedPaths.map(path => `${path.featureId}/${path.pathId} (${path.outcome})`),
  ]
  throw new Error(`feature catalog coverage shrank: ${removed.join(', ')}`)
}

export interface FeatureCatalogSourceViolation {
  featureId: string
  pathId: string
  file: string
  scenario: string
  reason: string
}

export function verifyFeatureCatalogSources(catalog: FeatureCatalog, rootDir = process.cwd()): FeatureCatalogSourceViolation[] {
  checkedFeatureCatalog(catalog)
  const violations: FeatureCatalogSourceViolation[] = []
  const fileCache = new Map<string, string | null>()
  for (const feature of catalog.features) {
    for (const path of feature.paths) {
      for (const source of path.sources) {
        let content = fileCache.get(source.file)
        if (content === undefined) {
          const fullPath = resolve(rootDir, source.file)
          content = statSync(fullPath, { throwIfNoEntry: false })?.isFile() ? readFileSync(fullPath, 'utf8') : null
          fileCache.set(source.file, content)
        }
        if (content === null) {
          violations.push({ featureId: feature.id, pathId: path.id, file: source.file, scenario: source.scenario, reason: 'source test file is missing' })
          continue
        }
        if (!content.includes(source.scenario)) {
          violations.push({ featureId: feature.id, pathId: path.id, file: source.file, scenario: source.scenario, reason: 'scenario name not found in source file' })
        }
        if (!content.includes(`'${feature.id}'`) && !content.includes(`"${feature.id}"`)) {
          violations.push({ featureId: feature.id, pathId: path.id, file: source.file, scenario: source.scenario, reason: `feature id ${feature.id} declaration not found in source file` })
        }
      }
    }
  }
  return violations
}

export function generateFeatureCatalog(audits: TraceAudit[], baseline?: FeatureCatalog): FeatureCatalog {
  if (!audits.length) throw new Error('feature catalog requires at least one Trace audit')
  const paths = new Map<string, FeaturePathContract>()
  for (const audit of audits) {
    if (audit.schema !== 1 || audit.exitCode !== 0 || audit.filtered || (audit.options?.length ?? 0) > 0 || !Array.isArray(audit.selected) || !Array.isArray(audit.cases)) throw new Error('feature catalog requires complete successful Trace audits')
    const selected = audit.selected.map(file => file.replaceAll('\\', '/'))
    for (const scenario of audit.cases) {
      const observed = scenario.audit?.featurePaths
      if (!observed?.length) continue
      if (scenario.category !== 'business' || scenario.status !== 'verified' || scenario.audit?.lifecycle !== 'verified' || scenario.audit.assertionsComplete !== true) throw new Error(`feature scenario is incomplete: ${scenario.name}`)
      const declaredFeatures = new Set(observed.map(path => path.featureId))
      if (declaredFeatures.size !== 1) throw new Error(`feature scenario declares conflicting features: ${scenario.name}`)
      const origin = scenario.file.replaceAll('\\', '/')
      const matches = selected.filter(file => origin === file || origin.endsWith('/' + file))
      const file = matches[0]
      if (matches.length !== 1 || !file || file.startsWith('/') || /^[a-z]:/i.test(file) || file.split('/').includes('..')
        || !statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('invalid feature source: ' + origin)
      const source = { file, scenario: scenario.name }
      for (const path of observed) {
        if (!path.operations.length || path.operations.some(operation => !operation.checkpoints.length)) throw new Error(`feature path has no verified operation/checkpoint: ${scenario.name}`)
        for (const operation of path.operations) assertSafeCheckpoint(operation, scenario.name)
        const normalized = { actor: path.actor, trigger: path.trigger, outcome: path.outcome, operations: path.operations.map(normalizedFeatureOperation) }
        const id = featurePathId(path.featureId, normalized)
        const existing = paths.get(`${path.featureId}/${id}`)
        if (existing) {
          if (JSON.stringify({ actor: existing.actor, trigger: existing.trigger, outcome: existing.outcome, operations: existing.operations }) !== JSON.stringify(normalized)) throw new Error(`conflicting feature path: ${path.featureId}/${id}`)
          if (!existing.sources.some(value => value.file === source.file && value.scenario === source.scenario)) existing.sources.push(source)
        } else paths.set(`${path.featureId}/${id}`, { id, sources: [source], ...normalized })
      }
    }
  }
  for (const path of paths.values()) path.sources.sort((a, b) => a.file.localeCompare(b.file) || a.scenario.localeCompare(b.scenario))
  if (!paths.size) throw new Error('Trace audits contain no feature contracts')
  const grouped = new Map<string, FeaturePathContract[]>()
  for (const [key, path] of paths) { const featureId = key.slice(0, key.indexOf('/')); const group = grouped.get(featureId) ?? []; group.push(path); grouped.set(featureId, group) }
  const roots = new Map<string, string>()
  for (const [featureId, featurePaths] of grouped) for (const path of featurePaths) {
    const root = path.operations[0]
    const signature = `${root.componentId}\u0000${root.name}`
    const owner = roots.get(signature)
    if (owner && owner !== featureId) throw new Error(`feature root is assigned to multiple features: ${root.componentId}/${root.name}`)
    roots.set(signature, featureId)
  }
  const catalog = featureCatalog([...grouped].map(([id, featurePaths]) => ({ id, paths: featurePaths })))
  if (baseline) assertFeatureCatalogNotShrunk(baseline, catalog)
  return catalog
}

export function mergeFeatureCatalog(baseline: FeatureCatalog, audits: TraceAudit[], rootDir = process.cwd()): FeatureCatalog {
  const baselineViolations = verifyFeatureCatalogSources(baseline, rootDir)
  if (baselineViolations.length) {
    throw new Error(`baseline feature catalog has source drift: ${baselineViolations.map(v => `${v.featureId}/${v.file}: ${v.reason}`).join('; ')}`)
  }
  const delta = generateFeatureCatalog(audits)
  const mergedFeatures = new Map(baseline.features.map(feature => [feature.id, feature]))
  for (const feature of delta.features) {
    mergedFeatures.set(feature.id, feature)
  }
  const roots = new Map<string, string>()
  for (const [featureId, feature] of mergedFeatures) {
    for (const path of feature.paths) {
      const root = path.operations[0]
      const signature = `${root.componentId}\u0000${root.name}`
      const owner = roots.get(signature)
      if (owner && owner !== featureId) {
        throw new Error(`feature root is assigned to multiple features: ${root.componentId}/${root.name}`)
      }
      roots.set(signature, featureId)
    }
  }
  const merged = featureCatalog([...mergedFeatures.values()])
  assertFeatureCatalogNotShrunk(baseline, merged)
  return merged
}

async function readCatalogFile(file: string): Promise<FeatureCatalog> {
  const text = await readFile(resolve(file), 'utf8')
  try { return checkedFeatureCatalog(JSON.parse(text)) } catch {
    const match = /checkedFeatureCatalog\(([\s\S]*)\)\s*$/.exec(text)
    if (!match) throw new Error(`invalid feature catalog file: ${file}`)
    return checkedFeatureCatalog(JSON.parse(match[1]!))
  }
}

async function main(args: string[]) {
  const verifyIndex = args.indexOf('--verify')
  if (verifyIndex >= 0) {
    if (!args[verifyIndex + 1] || args.length !== verifyIndex + 2) {
      throw new Error('usage: feature-catalog [trace-audit...] --verify <catalog.json|catalog.ts>')
    }
    const existing = await readCatalogFile(args[verifyIndex + 1]!)
    const gaps = featureCoverageGaps(existing)
    if (gaps.length) throw new Error(`feature catalog has coverage gaps: ${gaps.map(gap => `${gap.featureId} (${gap.missing.join(', ')})`).join('; ')}`)
    const violations = verifyFeatureCatalogSources(existing)
    if (violations.length) {
      throw new Error(`feature catalog source drift detected: ${violations.map(v => `${v.featureId} (${v.file}): ${v.reason}`).join('; ')}`)
    }
    const inputs = args.slice(0, verifyIndex)
    if (inputs.length > 0) {
      const audits = await Promise.all(inputs.map(async file => JSON.parse(await readFile(resolve(file), 'utf8')) as TraceAudit))
      const regenerated = generateFeatureCatalog(audits, existing)
      const regenGaps = featureCoverageGaps(regenerated)
      if (regenGaps.length) throw new Error(`regenerated catalog has coverage gaps: ${regenGaps.map(gap => `${gap.featureId} (${gap.missing.join(', ')})`).join('; ')}`)
      if (regenerated.revision !== existing.revision) {
        const diff = compareFeatureCatalogCoverage(existing, regenerated)
        throw new Error(`feature catalog drift detected (revision mismatch): addedFeatures=${diff.addedFeatures.join(',') || 'none'} removedFeatures=${diff.removedFeatures.join(',') || 'none'} addedPaths=${diff.addedPaths.length} removedPaths=${diff.removedPaths.length}`)
      }
    }
    console.log(`[feature-catalog] verified ${existing.features.length} features (${existing.revision.slice(0, 12)})`)
    return
  }

  const outputIndex = args.indexOf('--output')
  const baselineIndex = args.indexOf('--baseline')
  const mergeBaselineIndex = args.indexOf('--merge-baseline')
  if (baselineIndex >= 0 && mergeBaselineIndex >= 0) {
    throw new Error('--baseline and --merge-baseline are mutually exclusive')
  }
  const refIndex = mergeBaselineIndex >= 0 ? mergeBaselineIndex : baselineIndex
  if (outputIndex < 1 || !args[outputIndex + 1] || args.length !== outputIndex + 2
    || refIndex === outputIndex || refIndex === outputIndex + 1
    || refIndex >= 0 && (refIndex > outputIndex || !args[refIndex + 1])) {
    throw new Error('usage: feature-catalog <trace-audit...> [--baseline <catalog> | --merge-baseline <catalog>] --output <catalog.json|catalog.ts>')
  }
  const inputs = args.filter((_, index) => index < outputIndex && !(refIndex >= 0 && (index === refIndex || index === refIndex + 1)))
  const audits = await Promise.all(inputs.map(async file => JSON.parse(await readFile(resolve(file), 'utf8')) as TraceAudit))
  const output = resolve(args[outputIndex + 1]!)
  const baseline = refIndex >= 0
    ? await readCatalogFile(args[refIndex + 1]!)
    : statSync(output, { throwIfNoEntry: false })?.isFile() ? await readCatalogFile(output) : undefined
  const catalog = mergeBaselineIndex >= 0 && baseline
    ? mergeFeatureCatalog(baseline, audits)
    : generateFeatureCatalog(audits, baseline)
  const gaps = featureCoverageGaps(catalog)
  if (gaps.length) throw new Error(`feature catalog has coverage gaps: ${gaps.map(gap => `${gap.featureId} (${gap.missing.join(', ')})`).join('; ')}`)
  const runtime = relative(dirname(output), resolve('observability/diagnostics/src/feature-analysis.js')).replaceAll('\\', '/')
  const runtimeImport = runtime.startsWith('.') ? runtime : `./${runtime}`
  const body = output.endsWith('.ts')
    ? `import { checkedFeatureCatalog } from '${runtimeImport}'\n\nexport const generatedFeatureCatalog = checkedFeatureCatalog(${JSON.stringify(catalog, null, 2)})\n`
    : `${JSON.stringify(catalog, null, 2)}\n`
  await writeFile(output, body, { flag: 'w' })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1 })
