// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dump as stringifyYaml, load as loadYaml } from 'js-yaml'
import {
  PROJECT_BLUEPRINT_MAX_BYTES,
  checkedBlueprintRelativePath,
  checkedDomainKey,
  checkedProjectBlueprint,
  type ProjectBlueprintBoundary,
  type ProjectBlueprintContractOut,
  type ProjectBlueprintDoc,
  type ProjectBlueprintDomain,
  type ProjectBlueprintDomainStatus,
  type ProjectBlueprintFlow,
  type ProjectBlueprintInput,
  type ProjectBlueprintLayer,
  type ProjectBlueprintLayerPlacement,
  type ProjectBlueprintRelation,
  type ProjectBlueprintRelationKind,
  type ProjectBlueprintRepoMapping,
  type ProjectBlueprintTopology,
} from '@icode-teams/plugin-sdk/foundation/workspace'

export interface ParseBlueprintYamlDefaults {
  sourceId?: string
  revision?: string
  sourcePath?: string
  repository?: string
}

export interface SubrepoDomainNode {
  key: string
  layerKey?: string
  parentKey?: string
  title: string
  summary: string
  status?: ProjectBlueprintDomainStatus
  objects?: string[]
  guardrails?: string[]
  boundaries: ProjectBlueprintBoundary[]
  owners: string[]
  modules: string[]
  repos?: ProjectBlueprintRepoMapping[]
  rules?: string[]
  contractsOut?: ProjectBlueprintContractOut[]
  docs: ProjectBlueprintDoc[]
}

export interface SubrepoDomainExtension {
  sourceRepo: string
  extendsDomainKey: string
  subdomains: SubrepoDomainNode[]
  rules?: string[]
  contractsOut?: ProjectBlueprintContractOut[]
  docs?: ProjectBlueprintDoc[]
  boundaries?: ProjectBlueprintBoundary[]
  relations?: ProjectBlueprintRelation[]
}

const MAX_YAML_EXPANDED_NODES = 20_000
const MAX_YAML_DEPTH = 32
const MAX_YAML_ALIASES = 256
const MAX_YAML_MERGE_KEYS = 256

function yamlError(message: string): never {
  throw Object.assign(new Error(`invalid-input: ${message}`), { status: 400, code: 'invalid-input' })
}

function assertAcyclicAndBoundedGraph(
  root: unknown,
  label: string,
  maxNodes = MAX_YAML_EXPANDED_NODES,
  maxDepth = MAX_YAML_DEPTH,
): void {
  let expandedNodes = 0
  const ancestors = new Set<object>()
  const visit = (node: unknown, depth: number): void => {
    expandedNodes += 1
    if (expandedNodes > maxNodes) {
      yamlError(`${label} YAML exceeds maximum expanded node limit (${maxNodes})`)
    }
    if (node === null || typeof node !== 'object') return
    if (depth > maxDepth) {
      yamlError(`${label} YAML exceeds maximum nesting depth (${maxDepth})`)
    }
    if (ancestors.has(node)) {
      yamlError(`${label} YAML contains circular alias reference`)
    }
    ancestors.add(node)
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          visit(node[i], depth + 1)
        }
      } else {
        for (const value of Object.values(node as Record<string, unknown>)) {
          visit(value, depth + 1)
        }
      }
    } finally {
      ancestors.delete(node)
    }
  }
  visit(root, 0)
}

function parseYamlRoot(yamlText: string, label: string): Record<string, unknown> {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    yamlError(`${label} YAML content must be a non-empty string`)
  }
  if (Buffer.byteLength(yamlText, 'utf8') > PROJECT_BLUEPRINT_MAX_BYTES) {
    yamlError(`${label} YAML exceeds maximum size (${PROJECT_BLUEPRINT_MAX_BYTES} bytes)`)
  }
  let parsed: unknown
  try {
    parsed = loadYaml(yamlText, {
      json: false,
      maxDepth: MAX_YAML_DEPTH,
      maxAliases: MAX_YAML_ALIASES,
      maxTotalMergeKeys: MAX_YAML_MERGE_KEYS,
    })
  } catch (error) {
    const yamlErr = error as { reason?: unknown; mark?: { line?: unknown; column?: unknown } } | null
    const rawReason = typeof yamlErr?.reason === 'string' ? yamlErr.reason.replace(/[\r\n]+/g, ' ').trim() : ''
    const reason = rawReason || 'YAML 语法错误'
    const line = typeof yamlErr?.mark?.line === 'number' ? yamlErr.mark.line : undefined
    const column = typeof yamlErr?.mark?.column === 'number' ? yamlErr.mark.column : 0
    const location = line !== undefined ? ` (line ${line + 1}, col ${column + 1})` : ''
    yamlError(`${label} YAML parse error: ${reason}${location}`)
  }
  assertAcyclicAndBoundedGraph(parsed, label)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    yamlError(`${label} YAML root must be a mapping object`)
  }
  return parsed as Record<string, unknown>
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    yamlError(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      yamlError(`${label} has unexpected field: ${key}`)
    }
  }
}

function safeAliasJson(value: unknown, label: string): string {
  try {
    return JSON.stringify(value)
  } catch {
    yamlError(`${label} contains non-serializable or circular alias value`)
  }
}

function pickAlias<T = unknown>(
  obj: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): T | undefined {
  let foundKey: string | undefined
  let foundValue: unknown
  for (const key of keys) {
    if (obj[key] === undefined) continue
    if (foundKey !== undefined && safeAliasJson(foundValue, label) !== safeAliasJson(obj[key], label)) {
      yamlError(`${label} specifies conflicting aliases: ${foundKey} and ${key}`)
    }
    foundKey = key
    foundValue = obj[key]
  }
  return foundValue as T | undefined
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function checkedNonEmptyString(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') yamlError(`${label} must be a string`)
  const trimmed = value.trim()
  if (!trimmed || value !== trimmed || value.length > max || hasControlChars(value)) {
    yamlError(`${label} must be a trimmed non-empty string up to ${max} chars without control characters`)
  }
  return value
}

function checkedBlueprintRepoPath(value: unknown, label: string): string {
  const path = checkedNonEmptyString(value, label, 256)
  if (
    hasControlChars(path)
    || path.startsWith('/')
    || path.startsWith('\\')
    || path.includes('\\')
    || /^[A-Za-z]:/.test(path)
    || path.split('/').some(seg => seg === '..')
  ) {
    yamlError(`${label} must be a safe repository-relative path or glob without traversal or absolute prefixes`)
  }
  return path
}

function assertStringArray(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw)) {
    yamlError(`${label} must be an array of strings`)
  }
  for (let i = 0; i < raw.length; i += 1) {
    if (typeof raw[i] !== 'string') {
      yamlError(`${label}[${i}] must be a string`)
    }
  }
  return raw as string[]
}

function normalizeBoundaries(raw: unknown, label: string): ProjectBlueprintBoundary[] {
  if (raw === undefined) return []
  if (Array.isArray(raw)) {
    return raw.map((entry, idx) => {
      const item = asRecord(entry, `${label}[${idx}]`)
      assertAllowedKeys(item, ['kind', 'text'], `${label}[${idx}]`)
      if (item.kind !== 'in' && item.kind !== 'out') {
        yamlError(`${label}[${idx}].kind must be "in" or "out"`)
      }
      return {
        kind: item.kind,
        text: checkedNonEmptyString(item.text, `${label}[${idx}].text`, 400),
      }
    })
  }
  const shorthand = asRecord(raw, label)
  assertAllowedKeys(shorthand, ['in', 'out'], label)
  const result: ProjectBlueprintBoundary[] = []
  for (const kind of ['in', 'out'] as const) {
    const list = shorthand[kind]
    if (list === undefined) continue
    if (!Array.isArray(list)) yamlError(`${label}.${kind} must be an array of strings`)
    for (let i = 0; i < list.length; i += 1) {
      result.push({
        kind,
        text: checkedNonEmptyString(list[i], `${label}.${kind}[${i}]`, 400),
      })
    }
  }
  return result
}

function normalizeRepoMappings(
  raw: unknown,
  label: string,
  defaultRepo?: string,
): ProjectBlueprintRepoMapping[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) yamlError(`${label} must be an array`)
  return raw.map((entry, idx): ProjectBlueprintRepoMapping => {
    const itemLabel = `${label}[${idx}]`
    const item = asRecord(entry, itemLabel)
    assertAllowedKeys(item, ['repo', 'paths', 'sourceType', 'source_type'], itemLabel)
    const repo = item.repo !== undefined
      ? checkedNonEmptyString(item.repo, `${itemLabel}.repo`, 512)
      : defaultRepo
    const sourceType = pickAlias<unknown>(item, ['sourceType', 'source_type'], itemLabel)
    if (sourceType !== undefined && sourceType !== 'git' && sourceType !== 'subdir') {
      yamlError(`${itemLabel}.sourceType must be git or subdir`)
    }
    if (!Array.isArray(item.paths) || item.paths.length < 1) {
      yamlError(`${itemLabel}.paths must be a non-empty array of strings`)
    }
    const paths = item.paths.map((p, pIdx) => checkedBlueprintRepoPath(p, `${itemLabel}.paths[${pIdx}]`))
    return {
      ...(repo !== undefined ? { repo } : {}),
      paths,
      ...(sourceType !== undefined ? { sourceType } : {}),
    }
  })
}

function deriveModulesFromRepos(repos: ProjectBlueprintRepoMapping[] | undefined): string[] {
  if (!repos || repos.length === 0) return []
  const seen = new Set<string>()
  const derived: string[] = []
  for (const mapping of repos) {
    for (const rawPath of mapping.paths) {
      let cleaned = rawPath.trim()
      while (cleaned.startsWith('./')) cleaned = cleaned.slice(2)
      cleaned = cleaned.replace(/\/\*\*$/, '').replace(/\/\*$/, '').replace(/\/+$/, '')
      if (!cleaned || cleaned === '.' || cleaned === '*' || cleaned === '**') continue
      if (
        cleaned.startsWith('/')
        || cleaned.includes('\\')
        || /^[A-Za-z]:/.test(cleaned)
        || cleaned.split('/').some(seg => !seg || seg === '.' || seg === '..')
      ) {
        continue
      }
      if (!seen.has(cleaned)) {
        seen.add(cleaned)
        derived.push(cleaned)
      }
    }
  }
  return derived
}

function normalizeContractsOut(raw: unknown, label: string): ProjectBlueprintContractOut[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) yamlError(`${label} must be an array`)
  return raw.map((entry, idx): ProjectBlueprintContractOut => {
    const itemLabel = `${label}[${idx}]`
    const item = asRecord(entry, itemLabel)
    assertAllowedKeys(item, ['name', 'ref', 'summary'], itemLabel)
    const name = checkedNonEmptyString(item.name, `${itemLabel}.name`, 160)
    const ref = item.ref === undefined ? undefined : checkedBlueprintRelativePath(item.ref, `${itemLabel}.ref`)
    const summary = item.summary === undefined ? undefined : checkedNonEmptyString(item.summary, `${itemLabel}.summary`, 400)
    return {
      name,
      ...(ref !== undefined ? { ref } : {}),
      ...(summary !== undefined ? { summary } : {}),
    }
  })
}

function normalizeDocs(raw: unknown, label: string): ProjectBlueprintDoc[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) yamlError(`${label} must be an array`)
  return raw.map((entry, idx): ProjectBlueprintDoc => {
    const itemLabel = `${label}[${idx}]`
    const item = asRecord(entry, itemLabel)
    assertAllowedKeys(item, ['title', 'url', 'path', 'kind'], itemLabel)
    return item as unknown as ProjectBlueprintDoc
  })
}

function normalizeLayer(
  raw: unknown,
  label: string,
  forcedPlacement?: ProjectBlueprintLayerPlacement,
): ProjectBlueprintLayer {
  const item = asRecord(raw, label)
  assertAllowedKeys(item, ['key', 'title', 'name', 'summary', 'placement'], label)
  const title = pickAlias<unknown>(item, ['title', 'name'], label)
  if (title === undefined) yamlError(`${label} is missing required field: title`)
  if (forcedPlacement !== undefined && item.placement !== undefined && item.placement !== forcedPlacement) {
    yamlError(`${label}.placement must be ${forcedPlacement}`)
  }
  const placement = forcedPlacement ?? (item.placement as ProjectBlueprintLayerPlacement | undefined)
  return {
    key: item.key as string,
    title: title as string,
    ...(item.summary !== undefined ? { summary: item.summary as string } : {}),
    ...(placement !== undefined ? { placement } : {}),
  }
}

function normalizeRelation(raw: unknown, label: string): ProjectBlueprintRelation {
  const item = asRecord(raw, label)
  assertAllowedKeys(item, ['from', 'to', 'kind', 'contract', 'label', 'ref', 'object'], label)
  const relLabel = pickAlias<unknown>(item, ['label', 'contract'], label)
  if (relLabel === undefined) yamlError(`${label} is missing required field: contract or label`)
  return {
    from: item.from as string,
    to: item.to as string,
    label: relLabel as string,
    ...(item.kind !== undefined ? { kind: item.kind as ProjectBlueprintRelationKind } : {}),
    ...(item.object !== undefined ? { object: item.object as string } : {}),
    ...(item.ref !== undefined ? { ref: item.ref as string } : {}),
  }
}

function normalizeFlows(raw: unknown, label: string): ProjectBlueprintFlow[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) yamlError(`${label} must be an array`)
  return raw.map((entry, fIdx): ProjectBlueprintFlow => {
    const fLabel = `${label}[${fIdx}]`
    const item = asRecord(entry, fLabel)
    assertAllowedKeys(item, ['key', 'title', 'name', 'summary', 'steps'], fLabel)
    const title = pickAlias<unknown>(item, ['title', 'name'], fLabel)
    if (title === undefined) yamlError(`${fLabel} is missing required field: title`)
    if (!Array.isArray(item.steps)) yamlError(`${fLabel}.steps must be an array`)
    const steps = item.steps.map((rawStep, sIdx) => {
      const sLabel = `${fLabel}.steps[${sIdx}]`
      const step = asRecord(rawStep, sLabel)
      assertAllowedKeys(step, ['key', 'title', 'name', 'summary', 'domainKeys', 'domain_keys'], sLabel)
      const stepTitle = pickAlias<unknown>(step, ['title', 'name'], sLabel)
      const domainKeys = pickAlias<unknown>(step, ['domainKeys', 'domain_keys'], sLabel)
      if (stepTitle === undefined) yamlError(`${sLabel} is missing required field: title`)
      if (domainKeys === undefined) yamlError(`${sLabel} is missing required field: domainKeys`)
      return {
        key: step.key as string,
        title: stepTitle as string,
        ...(step.summary !== undefined ? { summary: step.summary as string } : {}),
        domainKeys: assertStringArray(domainKeys, `${sLabel}.domainKeys`),
      }
    })
    return {
      key: item.key as string,
      title: title as string,
      ...(item.summary !== undefined ? { summary: item.summary as string } : {}),
      steps,
    }
  })
}

function normalizeDomainCommon(
  raw: unknown,
  label: string,
  options: { requireLayerKey: boolean; defaultRepo?: string },
): SubrepoDomainNode & { sourceRepo?: string } {
  const item = asRecord(raw, label)
  assertAllowedKeys(
    item,
    [
      'key',
      'title',
      'name',
      'layerKey',
      'layer_key',
      'group',
      'stage',
      'parentKey',
      'parent_key',
      'parent',
      'summary',
      'status',
      'objects',
      'guardrails',
      'boundaries',
      'owners',
      'modules',
      'repos',
      'rules',
      'contractsOut',
      'contracts_out',
      'sourceRepo',
      'source_repo',
      'docs',
    ],
    label,
  )
  const title = pickAlias<unknown>(item, ['title', 'name'], label)
  if (title === undefined) yamlError(`${label} is missing required field: title or name`)
  const layerKey = pickAlias<unknown>(item, ['layerKey', 'layer_key', 'group', 'stage'], label)
  if (options.requireLayerKey && layerKey === undefined) {
    yamlError(`${label} is missing required field: group or layerKey`)
  }
  const parentKey = pickAlias<unknown>(item, ['parentKey', 'parent_key', 'parent'], label)
  const repos = normalizeRepoMappings(item.repos, `${label}.repos`, options.defaultRepo)
  const contractsOut = normalizeContractsOut(
    pickAlias<unknown>(item, ['contractsOut', 'contracts_out'], label),
    `${label}.contractsOut`,
  )
  const sourceRepo = pickAlias<unknown>(item, ['sourceRepo', 'source_repo'], label)
  const boundaries = normalizeBoundaries(item.boundaries, `${label}.boundaries`)
  const owners = item.owners === undefined ? [] : assertStringArray(item.owners, `${label}.owners`)
  const modules = item.modules === undefined ? deriveModulesFromRepos(repos) : assertStringArray(item.modules, `${label}.modules`)
  const objects = item.objects === undefined ? undefined : assertStringArray(item.objects, `${label}.objects`)
  const guardrails = item.guardrails === undefined ? undefined : assertStringArray(item.guardrails, `${label}.guardrails`)
  const rules = item.rules === undefined ? undefined : assertStringArray(item.rules, `${label}.rules`)
  const docs = normalizeDocs(item.docs, `${label}.docs`)

  return {
    key: item.key as string,
    ...(layerKey !== undefined ? { layerKey: layerKey as string } : {}),
    ...(parentKey !== undefined ? { parentKey: parentKey as string } : {}),
    title: title as string,
    summary: item.summary as string,
    ...(item.status !== undefined ? { status: item.status as ProjectBlueprintDomainStatus } : {}),
    ...(objects !== undefined ? { objects } : {}),
    ...(guardrails !== undefined ? { guardrails } : {}),
    boundaries,
    owners,
    modules,
    ...(repos !== undefined ? { repos } : {}),
    ...(rules !== undefined ? { rules } : {}),
    ...(contractsOut !== undefined ? { contractsOut } : {}),
    ...(sourceRepo !== undefined ? { sourceRepo: sourceRepo as string } : {}),
    docs,
  }
}

export function parseBlueprintYaml(
  yamlText: string,
  defaults?: ParseBlueprintYamlDefaults,
): ProjectBlueprintInput {
  const root = parseYamlRoot(yamlText, 'blueprint')
  assertAllowedKeys(
    root,
    [
      'version',
      'schemaVersion',
      'topology',
      'sourceId',
      'source_id',
      'repository',
      'revision',
      'sourcePath',
      'source_path',
      'sourceUrl',
      'source_url',
      'title',
      'summary',
      'layers',
      'stages',
      'support',
      'domains',
      'flows',
      'relations',
    ],
    'blueprint',
  )

  const schemaVersion = pickAlias<unknown>(root, ['schemaVersion', 'version'], 'blueprint')
  if (schemaVersion !== 1 && schemaVersion !== 2) {
    yamlError(`blueprint version must be 1 or 2, got: ${String(schemaVersion)}`)
  }

  let topology = root.topology as ProjectBlueprintTopology | undefined
  if (topology !== undefined && topology !== 'layered' && topology !== 'pipeline') {
    yamlError('blueprint.topology must be layered or pipeline')
  }

  const hasLayers = root.layers !== undefined
  const hasStages = root.stages !== undefined
  const hasSupport = root.support !== undefined

  if (hasLayers && (hasStages || hasSupport)) {
    yamlError('blueprint cannot declare both layers and stages/support')
  }
  if ((hasStages || hasSupport) && topology === 'layered') {
    yamlError('blueprint.stages/support require topology: pipeline')
  }

  let layers: ProjectBlueprintLayer[]
  if (hasStages || hasSupport) {
    topology ??= 'pipeline'
    if (!Array.isArray(root.stages) || root.stages.length === 0) {
      yamlError('pipeline blueprint requires a non-empty stages array')
    }
    const stageLayers = root.stages.map((raw, idx) => normalizeLayer(raw, `blueprint.stages[${idx}]`, 'stage'))
    let supportLayers: ProjectBlueprintLayer[] = []
    if (root.support !== undefined) {
      if (!Array.isArray(root.support)) yamlError('blueprint.support must be an array')
      supportLayers = root.support.map((raw, idx) => normalizeLayer(raw, `blueprint.support[${idx}]`, 'support'))
    }
    layers = [...stageLayers, ...supportLayers]
  } else {
    if (!Array.isArray(root.layers) || root.layers.length === 0) {
      yamlError('blueprint requires a non-empty layers (or stages) array')
    }
    layers = root.layers.map((raw, idx) => normalizeLayer(raw, `blueprint.layers[${idx}]`))
  }

  if (!Array.isArray(root.domains) || root.domains.length === 0) {
    yamlError('blueprint.domains must be a non-empty array')
  }
  const domains: ProjectBlueprintDomain[] = root.domains.map((raw, idx) => {
    const normalized = normalizeDomainCommon(raw, `blueprint.domains[${idx}]`, { requireLayerKey: true })
    return {
      ...normalized,
      layerKey: normalized.layerKey!,
    }
  })

  const relations = root.relations === undefined
    ? undefined
    : (() => {
        if (!Array.isArray(root.relations)) yamlError('blueprint.relations must be an array')
        return root.relations.map((raw, idx) => normalizeRelation(raw, `blueprint.relations[${idx}]`))
      })()

  const flows = normalizeFlows(root.flows, 'blueprint.flows')

  const sourceId = pickAlias<unknown>(root, ['sourceId', 'source_id'], 'blueprint') ?? defaults?.sourceId ?? 'repository'
  const revision = root.revision ?? defaults?.revision
  const repository = root.repository ?? defaults?.repository
  const sourcePath = pickAlias<unknown>(root, ['sourcePath', 'source_path'], 'blueprint') ?? defaults?.sourcePath
  const sourceUrl = pickAlias<unknown>(root, ['sourceUrl', 'source_url'], 'blueprint')

  return checkedProjectBlueprint({
    schemaVersion,
    ...(topology !== undefined ? { topology } : {}),
    sourceId,
    ...(repository !== undefined ? { repository } : {}),
    revision,
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    ...(root.title !== undefined ? { title: root.title } : {}),
    ...(root.summary !== undefined ? { summary: root.summary } : {}),
    layers,
    domains,
    ...(flows !== undefined ? { flows } : {}),
    ...(relations !== undefined ? { relations } : {}),
  })
}

export function parseSubrepoDomainYaml(
  yamlText: string,
  sourceRepo: string,
): SubrepoDomainExtension {
  const checkedSourceRepo = checkedNonEmptyString(sourceRepo, 'sourceRepo', 512)
  const root = parseYamlRoot(yamlText, `subrepo(${checkedSourceRepo})`)
  assertAllowedKeys(
    root,
    [
      'version',
      'schemaVersion',
      'extends',
      'extends_domain',
      'extendsDomainKey',
      'domain',
      'subdomains',
      'domains',
      'rules',
      'contracts_out',
      'contractsOut',
      'docs',
      'boundaries',
      'relations',
    ],
    `subrepo(${checkedSourceRepo})`,
  )

  const version = pickAlias<unknown>(root, ['schemaVersion', 'version'], `subrepo(${checkedSourceRepo})`)
  if (version !== undefined && version !== 1 && version !== 2) {
    yamlError(`subrepo(${checkedSourceRepo}) version must be 1 or 2`)
  }

  const rawExtends = pickAlias<unknown>(
    root,
    ['extendsDomainKey', 'extends_domain', 'extends', 'domain'],
    `subrepo(${checkedSourceRepo})`,
  )
  const extendsDomainKey = checkedDomainKey(rawExtends, `subrepo(${checkedSourceRepo}).extends`)

  const rawSubdomains = pickAlias<unknown>(root, ['subdomains', 'domains'], `subrepo(${checkedSourceRepo})`)
  let subdomains: SubrepoDomainNode[] = []
  if (rawSubdomains !== undefined) {
    if (!Array.isArray(rawSubdomains)) {
      yamlError(`subrepo(${checkedSourceRepo}).subdomains must be an array`)
    }
    subdomains = rawSubdomains.map((raw, idx) => {
      const node = normalizeDomainCommon(raw, `subrepo(${checkedSourceRepo}).subdomains[${idx}]`, {
        requireLayerKey: false,
        defaultRepo: checkedSourceRepo,
      })
      const copy: SubrepoDomainNode & { sourceRepo?: string } = { ...node }
      delete copy.sourceRepo
      return copy
    })
  }

  const rules = root.rules === undefined
    ? undefined
    : (() => {
        if (!Array.isArray(root.rules)) yamlError(`subrepo(${checkedSourceRepo}).rules must be an array`)
        return root.rules.map((item, idx) => checkedNonEmptyString(item, `subrepo(${checkedSourceRepo}).rules[${idx}]`, 512))
      })()

  const contractsOut = normalizeContractsOut(
    pickAlias<unknown>(root, ['contractsOut', 'contracts_out'], `subrepo(${checkedSourceRepo})`),
    `subrepo(${checkedSourceRepo}).contractsOut`,
  )

  const docs = root.docs === undefined
    ? undefined
    : normalizeDocs(root.docs, `subrepo(${checkedSourceRepo}).docs`)

  const boundaries = root.boundaries === undefined
    ? undefined
    : normalizeBoundaries(root.boundaries, `subrepo(${checkedSourceRepo}).boundaries`)

  const relations = root.relations === undefined
    ? undefined
    : (() => {
        if (!Array.isArray(root.relations)) yamlError(`subrepo(${checkedSourceRepo}).relations must be an array`)
        return root.relations.map((raw, idx) => normalizeRelation(raw, `subrepo(${checkedSourceRepo}).relations[${idx}]`))
      })()

  return {
    sourceRepo: checkedSourceRepo,
    extendsDomainKey,
    subdomains,
    ...(rules !== undefined ? { rules } : {}),
    ...(contractsOut !== undefined ? { contractsOut } : {}),
    ...(docs !== undefined ? { docs } : {}),
    ...(boundaries !== undefined ? { boundaries } : {}),
    ...(relations !== undefined ? { relations } : {}),
  }
}

export function mergeSubrepoDomains(
  base: ProjectBlueprintInput,
  extensions: SubrepoDomainExtension[],
): ProjectBlueprintInput {
  const validatedBase = checkedProjectBlueprint(base)
  if (extensions.length === 0) return validatedBase

  const domains: ProjectBlueprintDomain[] = validatedBase.domains.map(d => ({
    ...d,
    boundaries: [...d.boundaries],
    owners: [...d.owners],
    modules: [...d.modules],
    docs: [...d.docs],
    ...(d.objects ? { objects: [...d.objects] } : {}),
    ...(d.guardrails ? { guardrails: [...d.guardrails] } : {}),
    ...(d.repos ? { repos: d.repos.map(r => ({ ...r, paths: [...r.paths] })) } : {}),
    ...(d.rules ? { rules: [...d.rules] } : {}),
    ...(d.contractsOut ? { contractsOut: d.contractsOut.map(c => ({ ...c })) } : {}),
  }))

  const domainByKey = new Map<string, ProjectBlueprintDomain>(domains.map(d => [d.key, d]))
  const relations: ProjectBlueprintRelation[] = validatedBase.relations ? validatedBase.relations.map(r => ({ ...r })) : []

  for (const ext of extensions) {
    const parent = domainByKey.get(ext.extendsDomainKey)
    if (!parent) {
      yamlError(`subrepo extension (${ext.sourceRepo}) references unknown domain: ${ext.extendsDomainKey}`)
    }

    if (ext.rules && ext.rules.length > 0) {
      const mergedRules = new Set(parent.rules ?? [])
      for (const rule of ext.rules) mergedRules.add(rule)
      parent.rules = [...mergedRules]
    }

    if (ext.contractsOut && ext.contractsOut.length > 0) {
      const existing = parent.contractsOut ?? []
      const seen = new Set(existing.map(c => `${c.name}\0${c.ref ?? ''}`))
      const next = [...existing]
      for (const contract of ext.contractsOut) {
        const sig = `${contract.name}\0${contract.ref ?? ''}`
        if (!seen.has(sig)) {
          seen.add(sig)
          next.push({ ...contract })
        }
      }
      parent.contractsOut = next
    }

    if (ext.docs && ext.docs.length > 0) {
      const seen = new Set(parent.docs.map(d => `${d.title}\0${d.path ?? ''}\0${d.url ?? ''}`))
      for (const doc of ext.docs) {
        const sig = `${doc.title}\0${doc.path ?? ''}\0${doc.url ?? ''}`
        if (!seen.has(sig)) {
          seen.add(sig)
          parent.docs.push({ ...doc })
        }
      }
    }

    if (ext.boundaries && ext.boundaries.length > 0) {
      const seen = new Set(parent.boundaries.map(b => `${b.kind}\0${b.text}`))
      for (const boundary of ext.boundaries) {
        const sig = `${boundary.kind}\0${boundary.text}`
        if (!seen.has(sig)) {
          seen.add(sig)
          parent.boundaries.push({ ...boundary })
        }
      }
    }

    for (const sub of ext.subdomains) {
      if (domainByKey.has(sub.key)) {
        yamlError(`subrepo extension (${ext.sourceRepo}) defines duplicate domain key: ${sub.key}`)
      }
      if (sub.layerKey !== undefined && sub.layerKey !== parent.layerKey) {
        yamlError(`subrepo domain ${sub.key} layerKey (${sub.layerKey}) must match parent domain layer (${parent.layerKey})`)
      }
      const repos = sub.repos?.map(r => ({
        repo: r.repo ?? ext.sourceRepo,
        paths: [...r.paths],
        ...(r.sourceType !== undefined ? { sourceType: r.sourceType } : {}),
      }))
      const mergedDomain: ProjectBlueprintDomain = {
        key: sub.key,
        layerKey: parent.layerKey,
        parentKey: sub.parentKey ?? parent.key,
        title: sub.title,
        summary: sub.summary,
        ...(sub.status !== undefined ? { status: sub.status } : {}),
        ...(sub.objects !== undefined ? { objects: [...sub.objects] } : {}),
        ...(sub.guardrails !== undefined ? { guardrails: [...sub.guardrails] } : {}),
        boundaries: sub.boundaries.map(b => ({ ...b })),
        owners: [...sub.owners],
        modules: [...sub.modules],
        ...(repos !== undefined ? { repos } : {}),
        ...(sub.rules !== undefined ? { rules: [...sub.rules] } : {}),
        ...(sub.contractsOut !== undefined ? { contractsOut: sub.contractsOut.map(c => ({ ...c })) } : {}),
        sourceRepo: ext.sourceRepo,
        docs: sub.docs.map(d => ({ ...d })),
      }
      domains.push(mergedDomain)
      domainByKey.set(mergedDomain.key, mergedDomain)
    }

    if (ext.relations && ext.relations.length > 0) {
      for (const rel of ext.relations) {
        relations.push({ ...rel })
      }
    }
  }

  return checkedProjectBlueprint({
    ...validatedBase,
    domains,
    ...(relations.length > 0 ? { relations } : {}),
  })
}

export function serializeBlueprintToYaml(blueprint: ProjectBlueprintInput): string {
  const checked = checkedProjectBlueprint(blueprint)
  const topology: ProjectBlueprintTopology = checked.topology ?? 'layered'
  const doc: Record<string, unknown> = {
    version: checked.schemaVersion,
    topology,
    sourceId: checked.sourceId,
    ...(checked.repository !== undefined ? { repository: checked.repository } : {}),
    revision: checked.revision,
    ...(checked.sourcePath !== undefined ? { sourcePath: checked.sourcePath } : {}),
    ...(checked.sourceUrl !== undefined ? { sourceUrl: checked.sourceUrl } : {}),
    ...(checked.title !== undefined ? { title: checked.title } : {}),
    ...(checked.summary !== undefined ? { summary: checked.summary } : {}),
  }

  const allPipelinePlacements = topology === 'pipeline'
    && checked.layers.every(l => l.placement === 'stage' || l.placement === 'support')

  if (allPipelinePlacements) {
    const stages = checked.layers
      .filter(l => l.placement === 'stage')
      .map(l => ({ key: l.key, title: l.title, ...(l.summary !== undefined ? { summary: l.summary } : {}) }))
    const support = checked.layers
      .filter(l => l.placement === 'support')
      .map(l => ({ key: l.key, title: l.title, ...(l.summary !== undefined ? { summary: l.summary } : {}) }))
    doc.stages = stages
    if (support.length > 0) doc.support = support
  } else {
    doc.layers = checked.layers.map(l => ({
      key: l.key,
      title: l.title,
      ...(l.placement !== undefined ? { placement: l.placement } : {}),
      ...(l.summary !== undefined ? { summary: l.summary } : {}),
    }))
  }

  doc.domains = checked.domains.map(d => {
    const hasRepos = Boolean(d.repos && d.repos.length > 0)
    return {
      key: d.key,
      title: d.title,
      group: d.layerKey,
      ...(d.parentKey !== undefined ? { parent: d.parentKey } : {}),
      summary: d.summary,
      ...(d.status !== undefined ? { status: d.status } : {}),
      ...(d.objects !== undefined && d.objects.length > 0 ? { objects: d.objects } : {}),
      ...(d.guardrails !== undefined && d.guardrails.length > 0 ? { guardrails: d.guardrails } : {}),
      ...(d.rules !== undefined && d.rules.length > 0 ? { rules: d.rules } : {}),
      ...(d.boundaries.length > 0 ? { boundaries: d.boundaries } : {}),
      ...(d.owners.length > 0 ? { owners: d.owners } : {}),
      ...(d.repos !== undefined && d.repos.length > 0 ? { repos: d.repos } : {}),
      ...(d.modules.length > 0 || hasRepos ? { modules: d.modules } : {}),
      ...(d.contractsOut !== undefined && d.contractsOut.length > 0 ? { contracts_out: d.contractsOut } : {}),
      ...(d.sourceRepo !== undefined ? { sourceRepo: d.sourceRepo } : {}),
      ...(d.docs.length > 0 ? { docs: d.docs } : {}),
    }
  })

  if (checked.relations && checked.relations.length > 0) {
    doc.relations = checked.relations.map(r => ({
      from: r.from,
      to: r.to,
      ...(r.kind !== undefined ? { kind: r.kind } : {}),
      contract: r.label,
      ...(r.object !== undefined ? { object: r.object } : {}),
      ...(r.ref !== undefined ? { ref: r.ref } : {}),
    }))
  }

  if (checked.flows && checked.flows.length > 0) {
    doc.flows = checked.flows.map(f => ({
      key: f.key,
      title: f.title,
      ...(f.summary !== undefined ? { summary: f.summary } : {}),
      steps: f.steps.map(s => ({
        key: s.key,
        title: s.title,
        ...(s.summary !== undefined ? { summary: s.summary } : {}),
        domainKeys: s.domainKeys,
      })),
    }))
  }

  return stringifyYaml(doc, { lineWidth: 120, noRefs: true })
}
