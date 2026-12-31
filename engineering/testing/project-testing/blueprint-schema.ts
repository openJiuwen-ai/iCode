// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const projectBlueprintSchemaVersion = 1 as const

export const PROJECT_BLUEPRINT_MAX_BYTES = 1024 * 1024
export const PROJECT_BLUEPRINT_MAX_LAYERS = 32
export const PROJECT_BLUEPRINT_MAX_DOMAINS = 300
export const PROJECT_BLUEPRINT_MAX_DEPTH = 8
export const PROJECT_BLUEPRINT_MAX_BOUNDARIES = 32
export const PROJECT_BLUEPRINT_MAX_OWNERS = 32
export const PROJECT_BLUEPRINT_MAX_MODULES = 100
export const PROJECT_BLUEPRINT_MAX_DOCS = 32
export const PROJECT_BLUEPRINT_MAX_FLOWS = 12
export const PROJECT_BLUEPRINT_MAX_FLOW_STEPS = 24
export const PROJECT_BLUEPRINT_MAX_OBJECTS = 16
export const PROJECT_BLUEPRINT_MAX_GUARDRAILS = 16
export const PROJECT_BLUEPRINT_MAX_RELATIONS = 120
export const PROJECT_BLUEPRINT_MAX_REPOS = 32
export const PROJECT_BLUEPRINT_MAX_REPO_PATHS = 64
export const PROJECT_BLUEPRINT_MAX_RULES = 32
export const PROJECT_BLUEPRINT_MAX_CONTRACTS_OUT = 32
export const BLUEPRINT_OTHER_DOMAIN_KEY = 'other' as const
export const BLUEPRINT_OTHER_DOMAIN_LABEL = '其他' as const

export type ProjectBlueprintTopology = 'layered' | 'pipeline'
export type ProjectBlueprintLayerPlacement = 'band' | 'pillar' | 'external' | 'stage' | 'support'
export type ProjectBlueprintDomainStatus = 'stable' | 'evolving' | 'planned'
export type ProjectBlueprintRelationKind = 'depends' | 'emits' | 'adapts' | 'pipeline' | 'feedback'

export interface ProjectBlueprintRepoMapping {
  repo?: string
  paths: string[]
  sourceType?: 'git' | 'subdir'
}

export interface ProjectBlueprintContractOut {
  name: string
  ref?: string
  summary?: string
}

export interface ProjectBlueprintLayer {
  key: string
  title: string
  summary?: string
  placement?: ProjectBlueprintLayerPlacement
}

export interface ProjectBlueprintBoundary {
  kind: 'in' | 'out'
  text: string
}

export type ProjectBlueprintDocKind = 'doc' | 'spec' | 'architecture' | 'code'

export interface ProjectBlueprintDoc {
  title: string
  url?: string
  path?: string
  kind?: ProjectBlueprintDocKind
}

export interface ProjectBlueprintDomain {
  key: string
  layerKey: string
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
  sourceRepo?: string
  docs: ProjectBlueprintDoc[]
}

export interface ProjectBlueprintRelation {
  from: string
  to: string
  label: string
  kind?: ProjectBlueprintRelationKind
  object?: string
  ref?: string
}

export interface ProjectBlueprintFlowStep {
  key: string
  title: string
  summary?: string
  domainKeys: string[]
}

export interface ProjectBlueprintFlow {
  key: string
  title: string
  summary?: string
  steps: ProjectBlueprintFlowStep[]
}

export interface ProjectBlueprintInput {
  schemaVersion: 1 | 2
  topology?: ProjectBlueprintTopology
  sourceId: string
  repository?: string
  revision: string
  sourcePath?: string
  sourceUrl?: string
  title?: string
  summary?: string
  layers: ProjectBlueprintLayer[]
  domains: ProjectBlueprintDomain[]
  flows?: ProjectBlueprintFlow[]
  relations?: ProjectBlueprintRelation[]
}

export interface ProjectBlueprintSnapshot extends ProjectBlueprintInput {
  contractVersion: 1
  projectId: string
  blueprintId: string
  importedAt: string
  importedBy: string
}

export interface ProjectBlueprintRead {
  contractVersion: 1
  subject: string
  projectId: string
  blueprint: ProjectBlueprintSnapshot | null
  domainOwners?: Record<string, string[]>
  permissions: { read: true; publish: boolean }
}

function blueprintError(message: string): never {
  throw Object.assign(new Error(`invalid-input: ${message}`), { status: 400, code: 'invalid-input' })
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    blueprintError(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function assertKeys(obj: Record<string, unknown>, allowed: readonly string[], required: readonly string[], label: string) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) blueprintError(`${label} has unexpected field: ${key}`)
  }
  for (const key of required) {
    if (obj[key] === undefined) blueprintError(`${label} is missing required field: ${key}`)
  }
}

function checkedText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') blueprintError(`${label} must be a string`)
  const trimmed = value.trim()
  if (!trimmed || value !== trimmed || value.length > max || [...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) {
    blueprintError(`${label} must be a trimmed non-empty string up to ${max} chars without control characters`)
  }
  return value
}

function checkedIdentifier(value: unknown, label: string): string {
  const result = checkedText(value, label, 128)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(result)) {
    blueprintError(`${label} must be a valid identifier`)
  }
  return result
}

export function checkedBlueprintUrl(value: unknown, label = 'URL'): string {
  const raw = checkedText(value, label, 2048)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    blueprintError(`${label} must be a valid HTTP(S) URL`)
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search) {
    blueprintError(`${label} must be a credential-free HTTP(S) URL without query parameters`)
  }
  return raw
}

export function checkedBlueprintRelativePath(value: unknown, label = 'path'): string {
  const path = checkedText(value, label, 1024)
  if (
    path.startsWith('/')
    || path.includes('\\')
    || /^[A-Za-z]:/.test(path)
    || path.split('/').some(segment => !segment || segment === '.' || segment === '..')
  ) {
    blueprintError(`${label} must be a clean repository-relative path`)
  }
  return path
}

export function checkedBlueprintRepoSpec(value: unknown, label = 'repo'): string {
  const raw = checkedText(value, label, 512)
  if (raw.includes('?') || raw.includes('#') || /\s/.test(raw)) {
    blueprintError(`${label} must be a credential-free repository spec without query parameters, fragments or whitespace`)
  }
  if (raw.includes('://')) {
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      blueprintError(`${label} must be a valid credential-free repository URL`)
    }
    if (!['http:', 'https:', 'ssh:'].includes(parsed.protocol)) {
      blueprintError(`${label} must use http, https or ssh protocol`)
    }
    const schemeEnd = raw.indexOf('://') + 3
    const firstSlash = raw.indexOf('/', schemeEnd)
    const rawAuthority = firstSlash === -1 ? raw.slice(schemeEnd) : raw.slice(schemeEnd, firstSlash)
    if (parsed.protocol === 'ssh:') {
      if (parsed.password || (parsed.username && parsed.username !== 'git')) {
        blueprintError(`${label} must not embed credentials`)
      }
      if (rawAuthority.includes('@')) {
        const userInfo = rawAuthority.slice(0, rawAuthority.lastIndexOf('@'))
        if (userInfo !== 'git') {
          blueprintError(`${label} must not embed credentials`)
        }
      }
    } else if (parsed.username || parsed.password || rawAuthority.includes('@')) {
      blueprintError(`${label} must not embed credentials`)
    }
    if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') {
      blueprintError(`${label} must include repository host and path`)
    }
    return raw
  }
  if (raw.includes('@')) {
    if (!/^git@[A-Za-z0-9.-]+:[^/\s][^\s]*$/.test(raw)) {
      blueprintError(`${label} must be a credential-free git SCP spec`)
    }
    return raw
  }
  return raw
}

function checkedBlueprintRepoPath(value: unknown, label: string): string {
  const path = checkedText(value, label, 256)
  if (
    path.startsWith('/')
    || path.includes('\\')
    || /^[A-Za-z]:/.test(path)
    || path.split('/').some(segment => !segment || segment === '.' || segment === '..')
  ) {
    blueprintError(`${label} must be a clean repository-relative path or glob`)
  }
  return path
}

function checkedStringList(value: unknown, label: string, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    blueprintError(`${label} must be an array with at most ${maxItems} items`)
  }
  const items = value.map((item, index) => checkedText(item, `${label}[${index}]`, maxLength))
  if (new Set(items).size !== items.length) {
    blueprintError(`${label} contains duplicate entries`)
  }
  return items
}

function checkedModuleList(value: unknown, label: string): string[] {
  const items = checkedStringList(value, label, PROJECT_BLUEPRINT_MAX_MODULES, 256)
  for (const item of items) {
    if (
      item.startsWith('/')
      || item.includes('\\')
      || /^[A-Za-z]:/.test(item)
      || item.split('/').some(segment => !segment || segment === '.' || segment === '..')
    ) {
      blueprintError(`${label} contains invalid module path or identifier: ${item}`)
    }
  }
  return items
}

function checkedDoc(value: unknown, label: string): ProjectBlueprintDoc {
  const item = asObject(value, label)
  assertKeys(item, ['title', 'url', 'path', 'kind'], ['title'], label)
  const title = checkedText(item.title, `${label}.title`, 200)
  if (item.url === undefined && item.path === undefined) {
    blueprintError(`${label} requires at least one of url or path`)
  }
  const url = item.url === undefined ? undefined : checkedBlueprintUrl(item.url, `${label}.url`)
  const path = item.path === undefined ? undefined : checkedBlueprintRelativePath(item.path, `${label}.path`)
  let kind: ProjectBlueprintDocKind | undefined
  if (item.kind !== undefined) {
    if (!['doc', 'spec', 'architecture', 'code'].includes(String(item.kind))) {
      blueprintError(`${label}.kind must be doc, spec, architecture or code`)
    }
    kind = item.kind as ProjectBlueprintDocKind
  }
  return {
    title,
    ...(url !== undefined ? { url } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(kind !== undefined ? { kind } : {}),
  }
}

function checkedBoundary(value: unknown, label: string): ProjectBlueprintBoundary {
  const item = asObject(value, label)
  assertKeys(item, ['kind', 'text'], ['kind', 'text'], label)
  if (item.kind !== 'in' && item.kind !== 'out') {
    blueprintError(`${label}.kind must be "in" or "out"`)
  }
  return {
    kind: item.kind,
    text: checkedText(item.text, `${label}.text`, 400),
  }
}

export function checkedProjectBlueprint(value: unknown): ProjectBlueprintInput {
  let encodedLength: number
  try {
    encodedLength = new TextEncoder().encode(JSON.stringify(value)).length
  } catch {
    blueprintError('blueprint must be JSON-serializable')
  }
  if (encodedLength > PROJECT_BLUEPRINT_MAX_BYTES) {
    blueprintError(`blueprint exceeds ${PROJECT_BLUEPRINT_MAX_BYTES} bytes`)
  }

  const root = asObject(value, 'blueprint')
  assertKeys(
    root,
    ['schemaVersion', 'topology', 'sourceId', 'repository', 'revision', 'sourcePath', 'sourceUrl', 'title', 'summary', 'layers', 'domains', 'flows', 'relations'],
    ['schemaVersion', 'sourceId', 'revision', 'layers', 'domains'],
    'blueprint',
  )
  if (root.schemaVersion !== 1 && root.schemaVersion !== 2) {
    blueprintError(`unsupported blueprint schemaVersion: ${String(root.schemaVersion)}`)
  }
  const schemaVersion = root.schemaVersion as 1 | 2
  let topology: ProjectBlueprintTopology | undefined
  if (root.topology !== undefined) {
    if (root.topology !== 'layered' && root.topology !== 'pipeline') {
      blueprintError('blueprint.topology must be layered or pipeline')
    }
    topology = root.topology
  }

  const sourceId = checkedIdentifier(root.sourceId, 'blueprint.sourceId')
  const revision = checkedText(root.revision, 'blueprint.revision', 256)
  const repository = root.repository === undefined ? undefined : checkedBlueprintUrl(root.repository, 'blueprint.repository')
  const sourcePath = root.sourcePath === undefined ? undefined : checkedBlueprintRelativePath(root.sourcePath, 'blueprint.sourcePath')
  const sourceUrl = root.sourceUrl === undefined ? undefined : checkedBlueprintUrl(root.sourceUrl, 'blueprint.sourceUrl')
  const title = root.title === undefined ? undefined : checkedText(root.title, 'blueprint.title', 160)
  const summary = root.summary === undefined ? undefined : checkedText(root.summary, 'blueprint.summary', 1000)

  if (!Array.isArray(root.layers) || root.layers.length < 1 || root.layers.length > PROJECT_BLUEPRINT_MAX_LAYERS) {
    blueprintError(`blueprint.layers must contain 1..${PROJECT_BLUEPRINT_MAX_LAYERS} items`)
  }
  const layers: ProjectBlueprintLayer[] = root.layers.map((raw, index) => {
    const label = `blueprint.layers[${index}]`
    const item = asObject(raw, label)
    assertKeys(item, ['key', 'title', 'summary', 'placement'], ['key', 'title'], label)
    const layerSummary = item.summary === undefined ? undefined : checkedText(item.summary, `${label}.summary`, 500)
    let placement: ProjectBlueprintLayerPlacement | undefined
    if (item.placement !== undefined) {
      if (item.placement !== 'band' && item.placement !== 'pillar' && item.placement !== 'external' && item.placement !== 'stage' && item.placement !== 'support') {
        blueprintError(`${label}.placement must be band, pillar, external, stage or support`)
      }
      placement = item.placement
    }
    return {
      key: checkedIdentifier(item.key, `${label}.key`),
      title: checkedText(item.title, `${label}.title`, 120),
      ...(layerSummary !== undefined ? { summary: layerSummary } : {}),
      ...(placement !== undefined ? { placement } : {}),
    }
  })
  const layerKeys = new Set(layers.map(layer => layer.key))
  if (layerKeys.size !== layers.length) {
    blueprintError('blueprint.layers contains duplicate layer keys')
  }

  if (!Array.isArray(root.domains) || root.domains.length < 1 || root.domains.length > PROJECT_BLUEPRINT_MAX_DOMAINS) {
    blueprintError(`blueprint.domains must contain 1..${PROJECT_BLUEPRINT_MAX_DOMAINS} items`)
  }
  const domains: ProjectBlueprintDomain[] = root.domains.map((raw, index) => {
    const label = `blueprint.domains[${index}]`
    const item = asObject(raw, label)
    assertKeys(
      item,
      ['key', 'layerKey', 'parentKey', 'title', 'summary', 'status', 'objects', 'guardrails', 'boundaries', 'owners', 'modules', 'repos', 'rules', 'contractsOut', 'sourceRepo', 'docs'],
      ['key', 'layerKey', 'title', 'summary', 'boundaries', 'owners', 'modules', 'docs'],
      label,
    )
    const key = checkedIdentifier(item.key, `${label}.key`)
    const layerKey = checkedIdentifier(item.layerKey, `${label}.layerKey`)
    if (!layerKeys.has(layerKey)) {
      blueprintError(`${label}.layerKey references unknown layer: ${layerKey}`)
    }
    const parentKey = item.parentKey === undefined ? undefined : checkedIdentifier(item.parentKey, `${label}.parentKey`)
    let status: ProjectBlueprintDomainStatus | undefined
    if (item.status !== undefined) {
      if (item.status !== 'stable' && item.status !== 'evolving' && item.status !== 'planned') {
        blueprintError(`${label}.status must be stable, evolving or planned`)
      }
      status = item.status
    }
    const objects = item.objects === undefined
      ? undefined
      : checkedStringList(item.objects, `${label}.objects`, PROJECT_BLUEPRINT_MAX_OBJECTS, 64)
    const guardrails = item.guardrails === undefined
      ? undefined
      : checkedStringList(item.guardrails, `${label}.guardrails`, PROJECT_BLUEPRINT_MAX_GUARDRAILS, 240)
    if (!Array.isArray(item.boundaries) || item.boundaries.length > PROJECT_BLUEPRINT_MAX_BOUNDARIES) {
      blueprintError(`${label}.boundaries must be an array with at most ${PROJECT_BLUEPRINT_MAX_BOUNDARIES} items`)
    }
    if (!Array.isArray(item.docs) || item.docs.length > PROJECT_BLUEPRINT_MAX_DOCS) {
      blueprintError(`${label}.docs must be an array with at most ${PROJECT_BLUEPRINT_MAX_DOCS} items`)
    }
    const repos = item.repos === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(item.repos) || item.repos.length > PROJECT_BLUEPRINT_MAX_REPOS) {
            blueprintError(`${label}.repos must be an array with at most ${PROJECT_BLUEPRINT_MAX_REPOS} items`)
          }
          return item.repos.map((rawRepo, rIdx): ProjectBlueprintRepoMapping => {
            const repoLabel = `${label}.repos[${rIdx}]`
            const repoObj = asObject(rawRepo, repoLabel)
            assertKeys(repoObj, ['repo', 'paths', 'sourceType'], ['paths'], repoLabel)
            const repo = repoObj.repo === undefined ? undefined : checkedBlueprintRepoSpec(repoObj.repo, `${repoLabel}.repo`)
            const paths = checkedStringList(repoObj.paths, `${repoLabel}.paths`, PROJECT_BLUEPRINT_MAX_REPO_PATHS, 256)
              .map((entry, pIdx) => checkedBlueprintRepoPath(entry, `${repoLabel}.paths[${pIdx}]`))
            if (paths.length < 1) blueprintError(`${repoLabel}.paths must contain at least 1 path or glob`)
            let sourceType: 'git' | 'subdir' | undefined
            if (repoObj.sourceType !== undefined) {
              if (repoObj.sourceType !== 'git' && repoObj.sourceType !== 'subdir') {
                blueprintError(`${repoLabel}.sourceType must be git or subdir`)
              }
              sourceType = repoObj.sourceType
            }
            return {
              ...(repo !== undefined ? { repo } : {}),
              paths,
              ...(sourceType !== undefined ? { sourceType } : {}),
            }
          })
        })()
    const rules = item.rules === undefined
      ? undefined
      : checkedStringList(item.rules, `${label}.rules`, PROJECT_BLUEPRINT_MAX_RULES, 512)
    const contractsOut = item.contractsOut === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(item.contractsOut) || item.contractsOut.length > PROJECT_BLUEPRINT_MAX_CONTRACTS_OUT) {
            blueprintError(`${label}.contractsOut must be an array with at most ${PROJECT_BLUEPRINT_MAX_CONTRACTS_OUT} items`)
          }
          return item.contractsOut.map((rawContract, cIdx): ProjectBlueprintContractOut => {
            const cLabel = `${label}.contractsOut[${cIdx}]`
            const cObj = asObject(rawContract, cLabel)
            assertKeys(cObj, ['name', 'ref', 'summary'], ['name'], cLabel)
            const name = checkedText(cObj.name, `${cLabel}.name`, 160)
            const ref = cObj.ref === undefined ? undefined : checkedBlueprintRelativePath(cObj.ref, `${cLabel}.ref`)
            const summary = cObj.summary === undefined ? undefined : checkedText(cObj.summary, `${cLabel}.summary`, 400)
            return { name, ...(ref !== undefined ? { ref } : {}), ...(summary !== undefined ? { summary } : {}) }
          })
        })()
    const sourceRepo = item.sourceRepo === undefined ? undefined : checkedBlueprintRepoSpec(item.sourceRepo, `${label}.sourceRepo`)
    return {
      key,
      layerKey,
      ...(parentKey !== undefined ? { parentKey } : {}),
      title: checkedText(item.title, `${label}.title`, 160),
      summary: checkedText(item.summary, `${label}.summary`, 1000),
      ...(status !== undefined ? { status } : {}),
      ...(objects !== undefined ? { objects } : {}),
      ...(guardrails !== undefined ? { guardrails } : {}),
      boundaries: item.boundaries.map((entry, bIndex) => checkedBoundary(entry, `${label}.boundaries[${bIndex}]`)),
      owners: checkedStringList(item.owners, `${label}.owners`, PROJECT_BLUEPRINT_MAX_OWNERS, 120),
      modules: checkedModuleList(item.modules, `${label}.modules`),
      ...(repos !== undefined ? { repos } : {}),
      ...(rules !== undefined ? { rules } : {}),
      ...(contractsOut !== undefined ? { contractsOut } : {}),
      ...(sourceRepo !== undefined ? { sourceRepo } : {}),
      docs: item.docs.map((entry, dIndex) => checkedDoc(entry, `${label}.docs[${dIndex}]`)),
    }
  })

  const domainsByKey = new Map<string, ProjectBlueprintDomain>()
  for (const domain of domains) {
    if (domainsByKey.has(domain.key)) {
      blueprintError(`blueprint.domains contains duplicate domain key: ${domain.key}`)
    }
    domainsByKey.set(domain.key, domain)
  }

  for (const domain of domains) {
    const seen = new Set<string>([domain.key])
    let parentKey = domain.parentKey
    let depth = 0
    while (parentKey !== undefined) {
      if (seen.has(parentKey)) {
        blueprintError(`blueprint.domains contains a cycle involving ${domain.key}`)
      }
      const parent = domainsByKey.get(parentKey)
      if (!parent) {
        blueprintError(`blueprint domain ${domain.key} references unknown parentKey: ${parentKey}`)
      }
      if (parent.layerKey !== domain.layerKey) {
        blueprintError(`blueprint domain ${domain.key} parent ${parentKey} belongs to a different layer`)
      }
      seen.add(parentKey)
      depth += 1
      if (depth > PROJECT_BLUEPRINT_MAX_DEPTH) {
        blueprintError(`blueprint domain hierarchy exceeds maximum depth ${PROJECT_BLUEPRINT_MAX_DEPTH}`)
      }
      parentKey = parent.parentKey
    }
  }

  let flows: ProjectBlueprintFlow[] | undefined
  if (root.flows !== undefined) {
    if (!Array.isArray(root.flows) || root.flows.length > PROJECT_BLUEPRINT_MAX_FLOWS) {
      blueprintError(`blueprint.flows must be an array with at most ${PROJECT_BLUEPRINT_MAX_FLOWS} items`)
    }
    flows = root.flows.map((raw, fIndex) => {
      const label = `blueprint.flows[${fIndex}]`
      const item = asObject(raw, label)
      assertKeys(item, ['key', 'title', 'summary', 'steps'], ['key', 'title', 'steps'], label)
      const flowKey = checkedIdentifier(item.key, `${label}.key`)
      const flowTitle = checkedText(item.title, `${label}.title`, 160)
      const flowSummary = item.summary === undefined ? undefined : checkedText(item.summary, `${label}.summary`, 500)
      if (!Array.isArray(item.steps) || item.steps.length < 1 || item.steps.length > PROJECT_BLUEPRINT_MAX_FLOW_STEPS) {
        blueprintError(`${label}.steps must contain 1..${PROJECT_BLUEPRINT_MAX_FLOW_STEPS} items`)
      }
      const steps: ProjectBlueprintFlowStep[] = item.steps.map((rawStep, sIndex) => {
        const stepLabel = `${label}.steps[${sIndex}]`
        const step = asObject(rawStep, stepLabel)
        assertKeys(step, ['key', 'title', 'summary', 'domainKeys'], ['key', 'title', 'domainKeys'], stepLabel)
        const stepKey = checkedIdentifier(step.key, `${stepLabel}.key`)
        const stepTitle = checkedText(step.title, `${stepLabel}.title`, 120)
        const stepSummary = step.summary === undefined ? undefined : checkedText(step.summary, `${stepLabel}.summary`, 500)
        const domainKeys = checkedStringList(step.domainKeys, `${stepLabel}.domainKeys`, 32, 128)
        if (domainKeys.length < 1) {
          blueprintError(`${stepLabel}.domainKeys must reference at least one domain`)
        }
        for (const domainKey of domainKeys) {
          if (!domainsByKey.has(domainKey)) {
            blueprintError(`${stepLabel}.domainKeys references unknown domain: ${domainKey}`)
          }
        }
        return {
          key: stepKey,
          title: stepTitle,
          ...(stepSummary !== undefined ? { summary: stepSummary } : {}),
          domainKeys,
        }
      })
      if (new Set(steps.map(step => step.key)).size !== steps.length) {
        blueprintError(`${label}.steps contains duplicate step keys`)
      }
      return {
        key: flowKey,
        title: flowTitle,
        ...(flowSummary !== undefined ? { summary: flowSummary } : {}),
        steps,
      }
    })
    if (new Set(flows.map(flow => flow.key)).size !== flows.length) {
      blueprintError('blueprint.flows contains duplicate flow keys')
    }
  }

  let relations: ProjectBlueprintRelation[] | undefined
  if (root.relations !== undefined) {
    if (!Array.isArray(root.relations) || root.relations.length > PROJECT_BLUEPRINT_MAX_RELATIONS) {
      blueprintError(`blueprint.relations must be an array with at most ${PROJECT_BLUEPRINT_MAX_RELATIONS} items`)
    }
    const seenPairs = new Set<string>()
    relations = root.relations.map((raw, rIndex) => {
      const label = `blueprint.relations[${rIndex}]`
      const item = asObject(raw, label)
      assertKeys(item, ['from', 'to', 'label', 'kind', 'object', 'ref'], ['from', 'to', 'label'], label)
      const from = checkedIdentifier(item.from, `${label}.from`)
      const to = checkedIdentifier(item.to, `${label}.to`)
      if (!domainsByKey.has(from)) {
        blueprintError(`${label}.from references unknown domain: ${from}`)
      }
      if (!domainsByKey.has(to)) {
        blueprintError(`${label}.to references unknown domain: ${to}`)
      }
      if (from === to) {
        blueprintError(`${label} cannot self-reference domain: ${from}`)
      }
      const pairKey = `${from}->${to}`
      if (seenPairs.has(pairKey)) {
        blueprintError(`blueprint.relations contains duplicate relation: ${from} -> ${to}`)
      }
      seenPairs.add(pairKey)
      const relLabel = checkedText(item.label, `${label}.label`, 120)
      let kind: ProjectBlueprintRelationKind | undefined
      if (item.kind !== undefined) {
        if (item.kind !== 'depends' && item.kind !== 'emits' && item.kind !== 'adapts' && item.kind !== 'pipeline' && item.kind !== 'feedback') {
          blueprintError(`${label}.kind must be depends, emits, adapts, pipeline or feedback`)
        }
        kind = item.kind
      }
      const object = item.object === undefined ? undefined : checkedText(item.object, `${label}.object`, 64)
      const ref = item.ref === undefined ? undefined : checkedBlueprintRelativePath(item.ref, `${label}.ref`)
      return {
        from,
        to,
        label: relLabel,
        ...(kind !== undefined ? { kind } : {}),
        ...(object !== undefined ? { object } : {}),
        ...(ref !== undefined ? { ref } : {}),
      }
    })
  }

  return {
    schemaVersion,
    ...(topology !== undefined ? { topology } : {}),
    sourceId,
    ...(repository !== undefined ? { repository } : {}),
    revision,
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(summary !== undefined ? { summary } : {}),
    layers,
    domains,
    ...(flows !== undefined ? { flows } : {}),
    ...(relations !== undefined ? { relations } : {}),
  }
}

export function checkedProjectBlueprintSnapshot(value: unknown): ProjectBlueprintSnapshot {
  const item = asObject(value, 'blueprintSnapshot')
  const { contractVersion, projectId, blueprintId, importedAt, importedBy, ...rest } = item
  if (contractVersion !== 1) blueprintError('blueprintSnapshot.contractVersion must be 1')
  const blueprint = checkedProjectBlueprint(rest)
  return {
    contractVersion: 1,
    projectId: checkedIdentifier(projectId, 'blueprintSnapshot.projectId'),
    blueprintId: checkedIdentifier(blueprintId, 'blueprintSnapshot.blueprintId'),
    importedAt: checkedText(importedAt, 'blueprintSnapshot.importedAt', 64),
    importedBy: checkedIdentifier(importedBy, 'blueprintSnapshot.importedBy'),
    ...blueprint,
  }
}

export type DomainAttributionSource = 'explicit' | 'repo-path' | 'member-domain' | 'project-fallback' | 'task-inherited'

export interface DomainAttributionResult {
  contractVersion: 1
  matched: boolean
  projectId: string | null
  domainKey: string | null
  attributionSource: DomainAttributionSource | 'unbound'
  repoIdentity?: string
  reason: string
}

export function checkedDomainKey(value: unknown, label = 'domainKey'): string {
  if (typeof value !== 'string') blueprintError(`${label} must be a string`)
  const trimmed = value.trim()
  if (!trimmed || trimmed !== value || trimmed.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(trimmed)) {
    blueprintError(`${label} must be a valid domain identifier`)
  }
  return trimmed
}
