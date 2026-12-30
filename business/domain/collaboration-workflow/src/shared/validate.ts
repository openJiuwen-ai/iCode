// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Diagnostic, EditResult, FieldSpec, Json, NodeDeliverableSpec, NodeStandard, ValidationResult, WorkflowDefinition, WorkflowManifest, WorkflowNode } from '../contract.js'
import { canonical, parseSource, sha256 } from './source.js'
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/
const versionPattern = /^\d+\.\d+\.\d+$/
const types = ['string', 'number', 'boolean', 'object', 'array']
const matches = (v: Json, field: FieldSpec) => field.type === 'array' ? Array.isArray(v) : field.type === 'object' ? record(v) : typeof v === field.type
export function validateSource(source: string, expected?: WorkflowManifest): ValidationResult {
  const result = validateSourceDefinition(source, expected, false)
  if (!result.valid) return result
  const diagnostics = validateTaskAnalysis(result.manifest)
  return diagnostics.length ? { valid: false, diagnostics } : result
}
export function validateHistoricalBuiltinSource(source: string): ValidationResult {
  return validateSourceDefinition(source, undefined, true)
}
export function validatePinnedSource(source: string, expected: WorkflowManifest): ValidationResult {
  if (!record(expected)) return { valid: false, diagnostics: [{ code: 'MANIFEST_REQUIRED', path: 'manifest', message: 'pinned layout requires the adopted manifest' }] }
  return validateSourceDefinition(source, expected, true)
}
function validateSourceDefinition(source: string, expected: WorkflowManifest | undefined, historicalBaseline: boolean): ValidationResult {
  if (typeof source !== 'string' || source.length > 262144) return { valid: false, diagnostics: [{ code: 'SOURCE_LIMIT', path: 'source', message: 'source must be text of at most 262144 characters' }] }
  const parsed = parseSource(source)
  if (!parsed.definition) return { valid: false, diagnostics: parsed.diagnostics }
  return validateDefinition(parsed.definition, sha256(source), expected, historicalBaseline)
}
function validateDefinition(value: unknown, sourceSha256: string, expected?: WorkflowManifest, historicalBaseline = false): ValidationResult {
  const diagnostics: Diagnostic[] = []
  const issue = (code: string, path: string, message: string, nodeId?: string) => { diagnostics.push({ code, path, message, ...(nodeId ? { nodeId } : {}) }) }
  const shape = (v: unknown, keys: string[], path: string): v is Record<string, unknown> => {
    if (!record(v)) { issue('SHAPE', path, 'expected an object'); return false }
    for (const k of Object.keys(v)) if (!keys.includes(k)) issue('UNKNOWN_FIELD', `${path}.${k}`, 'unknown field')
    for (const k of keys) if (!(k in v)) issue('REQUIRED', `${path}.${k}`, 'field is required')
    return true
  }
  const str = (v: unknown, path: string, pattern?: RegExp) => { if (typeof v !== 'string' || !v.trim() || v.length > 8192 || pattern && !pattern.test(v)) issue('FIELD', path, 'invalid text value') }
  const texts = (v: unknown, path: string) => { if (!Array.isArray(v)) issue('SHAPE', path, 'expected text array'); else v.forEach((x, i) => str(x, `${path}[${i}]`)) }
  const ref = (v: unknown, path: string) => { if (shape(v, ['id', 'version'], path)) { str(v.id, `${path}.id`, idPattern); str(v.version, `${path}.version`, versionPattern) } }
  const fields = (v: unknown, path: string) => {
    if (!record(v)) { issue('SHAPE', path, 'expected field map'); return }
    for (const [k, f] of Object.entries(v)) {
      str(k, `${path}.${k}`, idPattern)
      if (!shape(f, !record(f) || f.resourceType === undefined ? ['type', 'required', 'description'] : ['type', 'required', 'description', 'resourceType'], `${path}.${k}`)) continue
      if (!types.includes(String(f.type)) || typeof f.required !== 'boolean') issue('FIELD', `${path}.${k}`, 'invalid field type/required')
      str(f.description, `${path}.${k}.description`)
      if(f.resourceType!==undefined&&shape(f.resourceType,['id','version','digest'],`${path}.${k}.resourceType`)){str(f.resourceType.id,`${path}.${k}.resourceType.id`,idPattern);str(f.resourceType.version,`${path}.${k}.resourceType.version`,idPattern);str(f.resourceType.digest,`${path}.${k}.resourceType.digest`,/^[a-f0-9]{64}$/)}
    }
  }
  let definition: WorkflowDefinition
  let fromFlat = false
  if (record(value) && !('standards' in value)) {
    fromFlat = true
    const allowedRoot = ['schemaVersion', 'id', 'title', 'category', 'taskTypes', 'nodes', 'edges']
    for (const k of Object.keys(value)) if (!allowedRoot.includes(k)) issue('UNKNOWN_FIELD', `$.${k}`, 'unknown field')
    for (const k of ['id', 'title', 'nodes', 'edges']) if (!(k in value)) issue('REQUIRED', `$.${k}`, 'field is required')
    if (value.schemaVersion !== undefined && value.schemaVersion !== 1 && value.schemaVersion !== 2) issue('SCHEMA_VERSION', 'schemaVersion', 'only schemaVersion 1 or 2 is supported')
    str(value.id, 'id', idPattern); str(value.title, 'title')
    if (value.category !== undefined) str(value.category, 'category')
    if (value.taskTypes !== undefined) {
      texts(value.taskTypes, 'taskTypes')
      if (Array.isArray(value.taskTypes) && !value.taskTypes.length) issue('REQUIRED', 'taskTypes', 'at least one task type is required when supplied')
    }
    for (const k of ['nodes', 'edges']) if (!Array.isArray(value[k]) || (value[k] as unknown[]).length > 256) issue('LIMIT', k, 'expected at most 256 entries')
    if (diagnostics.length) return { valid: false, diagnostics }
    const rawNodes = value.nodes as unknown[]
    if (!rawNodes.length) { issue('REQUIRED', 'nodes', 'at least one node is required'); return { valid: false, diagnostics } }
    const defId = value.id as string
    const synthesizedStandards: NodeStandard[] = []
    const synthesizedNodes: WorkflowNode[] = []
    const allowedNodeKeys = ['id', 'title', 'nodeType', 'purpose', 'join', 'roles', 'inputs', 'outputs', 'deliverables', 'configuration', 'guidance', 'completion', 'confirmation', 'display']
    rawNodes.forEach((n, i) => {
      const p = `nodes[${i}]`
      if (!record(n)) { issue('SHAPE', p, 'expected an object'); return }
      for (const k of Object.keys(n)) if (!allowedNodeKeys.includes(k)) issue('UNKNOWN_FIELD', `${p}.${k}`, 'unknown field')
      for (const k of ['id', 'title']) if (!(k in n)) issue('REQUIRED', `${p}.${k}`, 'field is required')
      str(n.id, `${p}.id`, idPattern); str(n.title, `${p}.title`)
      if (n.nodeType !== undefined && n.nodeType !== 'task-analysis') issue('NODE_TYPE', `${p}.nodeType`, 'nodeType must be task-analysis when supplied')
      if (n.purpose !== undefined) str(n.purpose, `${p}.purpose`)
      if (n.join !== undefined && !['all', 'any'].includes(String(n.join))) issue('FIELD', `${p}.join`, 'join must be all or any')
      let roles: NodeStandard['roles'] = { responsible: [], participants: [], confirmers: [] }
      if (n.roles !== undefined) {
        if (!record(n.roles)) issue('SHAPE', `${p}.roles`, 'expected roles object')
        else {
          for (const k of Object.keys(n.roles)) if (!['responsible', 'participants', 'confirmers'].includes(k)) issue('UNKNOWN_FIELD', `${p}.roles.${k}`, 'unknown field')
          for (const k of ['responsible', 'participants', 'confirmers'] as const) if (n.roles[k] !== undefined) texts(n.roles[k], `${p}.roles.${k}`)
          roles = {
            responsible: Array.isArray(n.roles.responsible) ? n.roles.responsible as string[] : [],
            participants: Array.isArray(n.roles.participants) ? n.roles.participants as string[] : [],
            confirmers: Array.isArray(n.roles.confirmers) ? n.roles.confirmers as string[] : [],
          }
        }
      }
      for (const k of ['inputs', 'outputs', 'configuration'] as const) if (n[k] !== undefined) fields(n[k], `${p}.${k}`)
      let deliverables: NodeDeliverableSpec[] | undefined
      if (n.deliverables !== undefined) {
        if (!Array.isArray(n.deliverables) || n.deliverables.length > 32) issue('SHAPE', `${p}.deliverables`, 'expected deliverable array of at most 32 entries')
        else {
          const seenKeys = new Set<string>()
          deliverables = []
          n.deliverables.forEach((item, j) => {
            const q = `${p}.deliverables[${j}]`
            if (!record(item)) { issue('SHAPE', q, 'expected deliverable object'); return }
            const allowedDeliverableKeys = ['key', 'name', 'kind', 'required', 'waivable', 'description']
            for (const k of Object.keys(item)) if (!allowedDeliverableKeys.includes(k)) issue('UNKNOWN_FIELD', `${q}.${k}`, 'unknown field')
            for (const k of ['key', 'name', 'required']) if (!(k in item)) issue('REQUIRED', `${q}.${k}`, 'field is required')
            str(item.key, `${q}.key`, idPattern)
            if (typeof item.key === 'string') { if (seenKeys.has(item.key)) issue('DUPLICATE_ID', `${q}.key`, 'deliverable keys must be unique within a node'); seenKeys.add(item.key) }
            str(item.name, `${q}.name`)
            if (typeof item.name === 'string' && item.name.length > 240) issue('FIELD', `${q}.name`, 'deliverable name exceeds 240 characters')
            if (item.kind !== undefined && item.kind !== 'material') issue('FIELD', `${q}.kind`, 'deliverable kind must be material')
            if (typeof item.required !== 'boolean') issue('FIELD', `${q}.required`, 'expected boolean')
            if (item.waivable !== undefined && typeof item.waivable !== 'boolean') issue('FIELD', `${q}.waivable`, 'expected boolean')
            if (item.description !== undefined) {
              str(item.description, `${q}.description`)
              if (typeof item.description === 'string' && item.description.length > 1000) issue('FIELD', `${q}.description`, 'deliverable description exceeds 1000 characters')
            }
            if (typeof item.key === 'string' && typeof item.name === 'string' && typeof item.required === 'boolean') {
              deliverables!.push({
                key: item.key,
                name: item.name,
                kind: 'material',
                required: item.required,
                ...(item.waivable !== undefined ? { waivable: item.waivable as boolean } : {}),
                description: typeof item.description === 'string' ? item.description : item.name,
              })
            }
          })
        }
      }
      for (const k of ['guidance', 'completion', 'confirmation'] as const) if (n[k] !== undefined) texts(n[k], `${p}.${k}`)
      let display: NodeStandard['display'] = { icon: 'work', fields: [] }
      if (n.display !== undefined) {
        if (!record(n.display)) issue('SHAPE', `${p}.display`, 'expected display object')
        else {
          for (const k of Object.keys(n.display)) if (!['icon', 'fields'].includes(k)) issue('UNKNOWN_FIELD', `${p}.display.${k}`, 'unknown field')
          if (n.display.icon !== undefined) str(n.display.icon, `${p}.display.icon`)
          if (n.display.fields !== undefined) texts(n.display.fields, `${p}.display.fields`)
          display = {
            icon: typeof n.display.icon === 'string' ? n.display.icon : 'work',
            fields: Array.isArray(n.display.fields) ? n.display.fields as string[] : [],
          }
        }
      }
      if (typeof n.id === 'string' && typeof n.title === 'string') {
        const standardId = `${defId}.standard.${n.id}`
        synthesizedStandards.push({
          id: standardId,
          version: '1.0.0',
          ...(n.nodeType === 'task-analysis' ? { nodeType: 'task-analysis' as const } : {}),
          purpose: typeof n.purpose === 'string' ? n.purpose : n.title,
          roles,
          inputs: (record(n.inputs) ? n.inputs : {}) as Record<string, FieldSpec>,
          outputs: (record(n.outputs) ? n.outputs : {}) as Record<string, FieldSpec>,
          ...(deliverables !== undefined ? { deliverables } : {}),
          configuration: (record(n.configuration) ? n.configuration : {}) as Record<string, FieldSpec>,
          guidance: Array.isArray(n.guidance) ? n.guidance as string[] : [],
          completion: Array.isArray(n.completion) ? n.completion as string[] : [],
          confirmation: Array.isArray(n.confirmation) ? n.confirmation as string[] : [],
          display,
        })
        synthesizedNodes.push({
          id: n.id,
          title: n.title,
          standard: { id: standardId, version: '1.0.0' },
          configuration: {},
          join: n.join === 'any' ? 'any' : 'all',
          inputs: {},
        })
      }
    })
    const taskTypes = Array.isArray(value.taskTypes)
      ? value.taskTypes as string[]
      : [typeof value.category === 'string' && value.category.trim() ? value.category : 'default']
    definition = {
      schemaVersion: 1,
      id: defId,
      title: value.title as string,
      taskTypes,
      standards: synthesizedStandards,
      nodes: synthesizedNodes,
      edges: value.edges as WorkflowDefinition['edges'],
    }
  } else {
    if (!shape(value, ['schemaVersion', 'id', 'title', 'taskTypes', 'standards', 'nodes', 'edges'], '$')) return { valid: false, diagnostics }
    if (value.schemaVersion !== 1) issue('SCHEMA_VERSION', 'schemaVersion', 'only schemaVersion 1 is supported')
    str(value.id, 'id', idPattern); str(value.title, 'title'); texts(value.taskTypes, 'taskTypes')
    for (const k of ['standards', 'nodes', 'edges']) if (!Array.isArray(value[k]) || (value[k] as unknown[]).length > 256) issue('LIMIT', k, 'expected at most 256 entries')
    if (diagnostics.length) return { valid: false, diagnostics }
    definition = value as unknown as WorkflowDefinition
    if (!definition.nodes.length || !definition.taskTypes.length) issue('REQUIRED', 'nodes', 'at least one node and task type are required')
    definition.standards.forEach((s, i) => {
      const p = `standards[${i}]`
      if (!shape(s, ['id', 'version', 'purpose', ...(record(s) && 'nodeType' in s ? ['nodeType'] : []), 'roles', 'inputs', 'outputs', ...(record(s) && 'deliverables' in s ? ['deliverables'] : []), 'configuration', 'guidance', ...(historicalBaseline && record(s) && 'skills' in s ? ['skills'] : []), 'completion', 'confirmation', 'display'], p)) return
      if (s.nodeType !== undefined && s.nodeType !== 'task-analysis') issue('NODE_TYPE', `${p}.nodeType`, 'nodeType must be task-analysis when supplied')
      str(s.id, `${p}.id`, idPattern); str(s.version, `${p}.version`, versionPattern); str(s.purpose, `${p}.purpose`)
      if (shape(s.roles, ['responsible', 'participants', 'confirmers'], `${p}.roles`)) for (const k of ['responsible', 'participants', 'confirmers'] as const) texts(s.roles[k], `${p}.roles.${k}`)
      for (const k of ['inputs', 'outputs', 'configuration'] as const) fields(s[k], `${p}.${k}`)
      if (s.deliverables !== undefined) {
        if (!Array.isArray(s.deliverables) || s.deliverables.length > 32) issue('SHAPE', `${p}.deliverables`, 'expected deliverable array of at most 32 entries')
        else {
          const seenKeys = new Set<string>()
          s.deliverables.forEach((item, j) => {
            const q = `${p}.deliverables[${j}]`
            if (!record(item)) { issue('SHAPE', q, 'expected deliverable object'); return }
            const keys = ['key', 'name', 'kind', 'required', 'description', ...('waivable' in item ? ['waivable'] : [])]
            if (!shape(item, keys, q)) return
            str(item.key, `${q}.key`, idPattern)
            if (typeof item.key === 'string') { if (seenKeys.has(item.key)) issue('DUPLICATE_ID', `${q}.key`, 'deliverable keys must be unique within a standard'); seenKeys.add(item.key) }
            str(item.name, `${q}.name`)
            if (typeof item.name === 'string' && item.name.length > 240) issue('FIELD', `${q}.name`, 'deliverable name exceeds 240 characters')
            if (item.kind !== 'material') issue('FIELD', `${q}.kind`, 'deliverable kind must be material')
            if (typeof item.required !== 'boolean') issue('FIELD', `${q}.required`, 'expected boolean')
            if (item.waivable !== undefined && typeof item.waivable !== 'boolean') issue('FIELD', `${q}.waivable`, 'expected boolean')
            str(item.description, `${q}.description`)
            if (typeof item.description === 'string' && item.description.length > 1000) issue('FIELD', `${q}.description`, 'deliverable description exceeds 1000 characters')
          })
        }
      }
      for (const k of ['guidance', 'completion', 'confirmation'] as const) texts(s[k], `${p}.${k}`)
      if (shape(s.display, ['icon', 'fields'], `${p}.display`)) { str(s.display.icon, `${p}.display.icon`); texts(s.display.fields, `${p}.display.fields`) }
      const retiredSkills = (s as unknown as Record<string, unknown>).skills
      if (historicalBaseline && retiredSkills !== undefined && !Array.isArray(retiredSkills)) issue('SHAPE', `${p}.skills`, 'expected historical skill array')
      if (historicalBaseline && Array.isArray(retiredSkills)) retiredSkills.forEach((skill, j) => {
        const q = `${p}.skills[${j}]`
        if (!record(skill)) { issue('SHAPE', q, 'invalid skill'); return }
        const keys = skill.kind === 'shared' ? ['kind', 'resourceId', 'version', 'sha256', 'required'] : ['kind', 'repositoryId', 'path', 'sha256', 'required']
        if (!shape(skill, keys, q)) return
        if (skill.kind !== 'shared' && skill.kind !== 'repository') issue('FIELD', `${q}.kind`, 'invalid skill scope')
        if (typeof skill.required !== 'boolean') issue('FIELD', `${q}.required`, 'expected boolean')
        str(skill.sha256, `${q}.sha256`, /^[a-f0-9]{64}$/)
        if (skill.kind === 'shared') { str(skill.resourceId, `${q}.resourceId`, idPattern); str(skill.version, `${q}.version`, idPattern) }
        else { str(skill.repositoryId, `${q}.repositoryId`); str(skill.path, `${q}.path`); if (typeof skill.path === 'string' && (skill.path.startsWith('/') || skill.path.includes('\\') || skill.path.split('/').some(x => !x || x === '..' || x === '.'))) issue('SKILL_PATH', `${q}.path`, 'expected repository relative path') }
      })
    })
    definition.nodes.forEach((n, i) => {
      const p = `nodes[${i}]`
      if (!shape(n, ['id', 'title', 'standard', 'configuration', 'join', 'inputs'], p)) return
      str(n.id, `${p}.id`, idPattern); str(n.title, `${p}.title`); ref(n.standard, `${p}.standard`)
      if (!record(n.configuration) || !record(n.inputs)) issue('SHAPE', p, 'configuration and inputs must be maps')
      if (!['all', 'any'].includes(n.join)) issue('FIELD', `${p}.join`, 'join must be all or any')
      if (record(n.inputs)) for (const [k, input] of Object.entries(n.inputs)) {
        const q = `${p}.inputs.${k}`
        if (!record(input)) { issue('SHAPE', q, 'invalid input reference'); continue }
        if (input.kind === 'task') { if (shape(input, ['kind', 'field'], q)) str(input.field, `${q}.field`) }
        else if (input.kind === 'node') { if (shape(input, ['kind', 'nodeId', 'output'], q)) { str(input.nodeId, `${q}.nodeId`, idPattern); str(input.output, `${q}.output`, idPattern) } }
        else if (input.kind === 'resource') {
          if (shape(input, ['kind','resourceId','version','digest','type','sections'], q)) {
            str(input.resourceId, `${q}.resourceId`, /^[a-f0-9-]{36}$/); str(input.digest, `${q}.digest`, /^[a-f0-9]{64}$/)
            if (!Number.isSafeInteger(input.version) || Number(input.version)<1) issue('FIELD',`${q}.version`,'resource version must be positive')
            if(shape(input.type,['id','version','digest'],`${q}.type`)){str(input.type.id,`${q}.type.id`,idPattern);str(input.type.version,`${q}.type.version`,idPattern);str(input.type.digest,`${q}.type.digest`,/^[a-f0-9]{64}$/)}
            texts(input.sections,`${q}.sections`)
          }
        } else issue('FIELD', q, 'input kind must be task, node or resource')
      }
    })
  }
  definition.edges.forEach((e, i) => {
    const p = `edges[${i}]`
    if (!record(e)) { issue('SHAPE', p, 'expected edge object'); return }
    const required = ['id', 'from', 'to', 'kind', 'label']
    if (!shape(e, e.condition === undefined ? required : [...required, 'condition'], p)) return
    str(e.id, `${p}.id`, idPattern); str(e.from, `${p}.from`, idPattern); str(e.to, `${p}.to`, idPattern); str(e.label, `${p}.label`)
    if (!['dependency', 'information', 'conditional', 'rework'].includes(e.kind)) issue('FIELD', `${p}.kind`, 'invalid relationship kind')
    if ((['conditional', 'rework'].includes(e.kind)) !== (e.condition !== undefined)) issue('CONDITION', p, 'conditional/rework require condition; dependency/information must not carry one')
    if (e.condition !== undefined && shape(e.condition, ['nodeId', 'output', 'equals'], `${p}.condition`)) { str(e.condition.nodeId, `${p}.condition.nodeId`, idPattern); str(e.condition.output, `${p}.condition.output`, idPattern) }
  })
  if (diagnostics.length) return { valid: false, diagnostics }
  const unique = (ids: string[], path: string) => { if (new Set(ids).size !== ids.length) issue('DUPLICATE_ID', path, 'identities must be unique') }
  unique(definition.nodes.map(n => n.id), 'nodes'); unique(definition.edges.map(e => e.id), 'edges'); unique(definition.standards.map(s => `${s.id}@${s.version}`), 'standards')
  definition.standards.forEach((s, i) => { for (const field of s.display.fields) if (!s.outputs[field] && !s.inputs[field] && !s.configuration[field]) issue('DISPLAY_FIELD', `standards[${i}].display.fields`, `unknown display field ${field}`) })
  const standards = new Map(definition.standards.map(s => [`${s.id}@${s.version}`, s]))
  const nodes = new Map(definition.nodes.map(n => [n.id, n]))
  const standardOf = (nodeId: string): NodeStandard | undefined => { const n = nodes.get(nodeId); return n ? standards.get(`${n.standard.id}@${n.standard.version}`) : undefined }
  definition.nodes.forEach((n, i) => {
    const p = `nodes[${i}]`, s = standardOf(n.id)
    if (!s) { issue('STANDARD_NOT_FOUND', `${p}.standard`, 'exact standard version is missing', n.id); return }
    if (!fromFlat) {
      for (const [k, f] of Object.entries(s.configuration)) if (f.required && !(k in n.configuration)) issue('REQUIRED', `${p}.configuration.${k}`, 'required configuration is missing', n.id)
    }
    for (const [k, v] of Object.entries(n.configuration)) if (!s.configuration[k] || !matches(v, s.configuration[k])) issue('CONFIGURATION', `${p}.configuration.${k}`, 'unknown field or wrong type', n.id)
    if (!fromFlat) {
      for (const [k, f] of Object.entries(s.inputs)) if (f.required && !(k in n.inputs)) issue('REQUIRED', `${p}.inputs.${k}`, 'required input binding is missing', n.id)
    }
    for (const [k, input] of Object.entries(n.inputs)) {
      if (!s.inputs[k]) issue('INPUT_FIELD', `${p}.inputs.${k}`, 'input is not declared by standard', n.id)
      if(input.kind==='resource' && (!s.inputs[k]?.resourceType || ['id','version','digest'].some(key=>(s.inputs[k].resourceType as any)[key]!==input.type[key as keyof typeof input.type]))) issue('RESOURCE_TYPE',`${p}.inputs.${k}`,'resource binding must match the exact declared type',n.id)
      if (input.kind === 'node') {
        const output = standardOf(input.nodeId)?.outputs[input.output]
        if (!output) issue('OUTPUT_NOT_FOUND', `${p}.inputs.${k}`, 'upstream output does not exist', n.id)
        else if (s.inputs[k] && (s.inputs[k].type !== output.type || ['id','version','digest'].some(key=>(s.inputs[k].resourceType as any)?.[key]!== (output.resourceType as any)?.[key]))) issue('INPUT_TYPE', `${p}.inputs.${k}`, 'input/output types differ', n.id)
      }
    }
  })
  definition.edges.forEach((e, i) => {
    const p = `edges[${i}]`
    if (!nodes.has(e.from) || !nodes.has(e.to) || e.from === e.to) issue('NODE_REFERENCE', p, 'edge endpoints must be distinct existing nodes')
    if (e.condition) {
      const f = standardOf(e.condition.nodeId)?.outputs[e.condition.output]
      if (!f || !matches(e.condition.equals, f)) issue('CONDITION_REFERENCE', `${p}.condition`, 'condition requires existing output and matching literal type')
      if (e.condition.nodeId !== e.from) issue('CONDITION_SOURCE', `${p}.condition.nodeId`, 'condition must refer to the source node')
    }
  })
  const deps = definition.edges.filter(e => e.kind === 'dependency' || e.kind === 'conditional')
  const indegree = new Map(definition.nodes.map(n => [n.id, deps.filter(e => e.to === n.id).length]))
  const queue = definition.nodes.filter(n => indegree.get(n.id) === 0).map(n => n.id)
  let visited = 0
  while (queue.length) { const id = queue.shift()!; visited++; for (const e of deps.filter(e => e.from === id)) { const count = indegree.get(e.to)! - 1; indegree.set(e.to, count); if (!count) queue.push(e.to) } }
  if (visited !== definition.nodes.length) issue('DEPENDENCY_CYCLE', 'edges', 'normal/conditional dependencies must form a DAG; use explicit rework edges')
  const reaches = (from: string, to: string): boolean => { const seen = new Set<string>(), q = [from]; while (q.length) { const id = q.shift()!; if (id === to) return true; if (seen.has(id)) continue; seen.add(id); q.push(...deps.filter(e => e.from === id).map(e => e.to)) } return false }
  definition.edges.forEach((e, i) => { if (e.kind === 'rework' && !reaches(e.to, e.from)) issue('REWORK_TARGET', `edges[${i}]`, 'rework must return to a normal dependency ancestor') })
  definition.nodes.forEach((n, i) => { for (const [k, input] of Object.entries(n.inputs)) if (input.kind === 'node' && (input.nodeId === n.id || !reaches(input.nodeId, n.id))) issue('INPUT_DEPENDENCY', `nodes[${i}].inputs.${k}`, 'bound output must come from a normal dependency ancestor', n.id) })
  if (diagnostics.length) return { valid: false, diagnostics }
  const body = { ...definition, source: { language: 'collaboration-ts-v1' as const, sha256: sourceSha256 } }
  const manifest: WorkflowManifest = { ...body, manifestSha256: sha256(canonical(body)) }
  if (expected !== undefined && canonical(expected) !== canonical(manifest)) return { valid: false, diagnostics: [{ code: 'MANIFEST_MISMATCH', path: 'manifest', message: 'manifest does not match the manifest rebuilt from this exact source' }] }
  return { valid: true, diagnostics: [], manifest }
}
export function editDefinition(baseRevision: number, before: WorkflowManifest, source: string): EditResult {
  if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new Error('invalid baseRevision')
  if (!record(before) || !record(before.source) || before.source.language !== 'collaboration-ts-v1' || !/^[a-f0-9]{64}$/.test(before.source.sha256)) throw Object.assign(new Error('INVALID_BASELINE: invalid baseline source reference'), { status: 400, code: 'INVALID_BASELINE' })
  const { manifestSha256: baselineHash, ...baselineBody } = before
  if (sha256(canonical(baselineBody)) !== baselineHash) throw Object.assign(new Error('INVALID_BASELINE: invalid baseline manifest digest'), { status: 400, code: 'INVALID_BASELINE' })
  const baselineDefinition = Object.fromEntries(Object.entries(before).filter(([key]) => !['source', 'manifestSha256'].includes(key)))
  const baseline = validateDefinition(baselineDefinition, before.source.sha256, before, true)
  if (!baseline.valid) throw Object.assign(new Error('INVALID_BASELINE: invalid baseline manifest'), { status: 400, code: 'INVALID_BASELINE' })
  let validation = validateSource(source)
  const changes: EditResult['changes'] = { retained: [], added: [], removed: [], replaced: [], changed: [], relationshipsChanged: false, standardsChanged: [] }
  if (validation.valid) {
    for (const s of validation.manifest.standards) {
      const prior = before.standards.find(p => p.id === s.id && p.version === s.version)
      if (prior && canonical(prior) !== canonical(s)) { validation = { valid: false, diagnostics: [{ code: 'STANDARD_VERSION_EXISTS', path: 'standards', message: 'changed standard content requires a new version' }] }; break }
    }
    if (!validation.valid) return { contractVersion: 1, baseRevision, validation, changes }
    const old = new Map(before.nodes.map(n => [n.id, n])), next = new Map(validation.manifest.nodes.map(n => [n.id, n]))
    for (const n of next.values()) {
      const prior = old.get(n.id)
      if (!prior) changes.added.push(n.id)
      else { changes.retained.push(n.id); if (canonical(prior.standard) !== canonical(n.standard)) changes.replaced.push({ nodeId: n.id, before: prior.standard, after: n.standard }); if (canonical(prior) !== canonical(n)) changes.changed.push(n.id) }
    }
    changes.relationshipsChanged = canonical(before.edges) !== canonical(validation.manifest.edges)
    changes.standardsChanged = validation.manifest.standards.filter(s => { const prior = before.standards.find(p => p.id === s.id && p.version === s.version); return !prior || canonical(prior) !== canonical(s) }).map(s => ({ id: s.id, version: s.version }))
    changes.removed = [...old.keys()].filter(id => !next.has(id))
  }
  return { contractVersion: 1, baseRevision, validation, changes }
}

export function validateTaskAnalysis(manifest: WorkflowManifest): Diagnostic[] {
  if (!manifest.nodes.length) {
    return [{ code: 'ROOT_NODE_REQUIRED', path: 'nodes', message: '流程至少需要包含一个节点。' }]
  }
  const dependencies = manifest.edges.filter(e => e.kind === 'dependency' || e.kind === 'conditional')
  const roots = manifest.nodes.filter(n => !dependencies.some(e => e.to === n.id))
  if (roots.length === 0) {
    return [{ code: 'ROOT_NODE_REQUIRED', path: 'nodes', message: '流程至少需要一个无前置依赖的入口节点。' }]
  }
  return []
}
