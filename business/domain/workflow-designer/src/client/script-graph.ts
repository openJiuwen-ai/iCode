// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { EngineManifest, EngineManifestEdge, EngineManifestNode } from '../contract.js'
import {
  ENGINE_SCHEMA_VERSION,
  checkEngineNodeName,
  checkMaxIterations,
  checkRetry,
  checkTimeout,
  type NodeSpec,
  type PredicateSpec,
  type ScriptModel,
  type Statement,
  type ValidationIssue,
} from './script-model.js'

export const LOOP_EXIT_ALL_CONDITIONAL = 'loop_exit_all_conditional'

export interface GraphWarning {
  code: string
  nodeId: string
  message: string
}

export interface ModelValidation {
  errors: ValidationIssue[]
  warnings: GraphWarning[]
}

interface Projection {
  nodes: EngineManifestNode[]
  edges: EngineManifestEdge[]
  start: string | null
  outputs: string[]
}

interface SwitchGroup {
  group: string
  position: number | null
  default: boolean
}


function pythonNodeManifest(node: Extract<NodeSpec, { kind: 'python' }>, parentLoop: string | null): EngineManifestNode {
  return {
    id: node.id,
    kind: 'python',
    parent_loop: parentLoop,
    timeout: node.timeoutSeconds,
    retry: { max_attempts: node.retry.maxAttempts, backoff: node.retry.backoff },
    agent: null,
    callable: { name: node.fn, arity: node.arity, async: node.isAsync },
    loop: null,
  }
}

function agentNodeManifest(node: Extract<NodeSpec, { kind: 'agent' }>, parentLoop: string | null): EngineManifestNode {
  return {
    id: node.id,
    kind: 'agent',
    parent_loop: parentLoop,
    timeout: node.timeoutSeconds,
    retry: { max_attempts: node.retry.maxAttempts, backoff: node.retry.backoff },
    agent: { profile: node.profile, model: node.model, instructions_suffix: node.instructionsSuffix },
    callable: null,
    loop: null,
  }
}

function projectModel(model: ScriptModel): Projection {
  const nodes: EngineManifestNode[] = []
  const edges: EngineManifestEdge[] = []
  const outputs: string[] = []
  let start: string | null = null
  let started = false

  const emitEdge = (
    src: string,
    dst: string,
    predicate: string | null,
    group: SwitchGroup | null,
  ): void => {
    edges.push({
      id: `${src}->${dst}`,
      src,
      dst,
      conditional: predicate !== null || group !== null,
      predicate,
      switch: group as EngineManifestEdge['switch'],
    })
  }

  const walk = (statements: readonly Statement[], scope: string | null): void => {
    for (const statement of statements) {
      if (statement.kind === 'node') {
        nodes.push(statement.node.kind === 'python'
          ? pythonNodeManifest(statement.node, scope)
          : agentNodeManifest(statement.node, scope))
        continue
      }
      if (statement.kind === 'loop') {
        const bodyStart = nodes.length
        walk(statement.body, statement.id)
        const bodyIds = nodes.slice(bodyStart).map((node) => node.id)
        nodes.push({
          id: statement.id,
          kind: 'loop',
          parent_loop: scope,
          timeout: null,
          retry: { max_attempts: 1, backoff: 0 },
          agent: null,
          callable: null,
          loop: {
            entry: statement.entry,
            exit: statement.exit,
            body: bodyIds,
            until: statement.until.name,
            max_iterations: statement.maxIterations,
            on_exhausted: statement.onExhausted,
          },
        })
        continue
      }
      if (statement.kind === 'edge') {
        emitEdge(statement.src, statement.dst, statement.when === null ? null : statement.when.name, null)
        continue
      }
      if (statement.kind === 'switch') {
        statement.cases.forEach((item, position) => {
          emitEdge(statement.src, item.dst, item.when.name, { group: statement.src, position, default: false })
        })
        emitEdge(statement.src, statement.default, null, { group: statement.src, position: null, default: true })
        continue
      }
      if (statement.kind === 'join') {
        const joinId = `join:${statement.dst}`
        nodes.push({
          id: joinId,
          kind: 'join',
          parent_loop: scope,
          timeout: null,
          retry: { max_attempts: 1, backoff: 0 },
          agent: null,
          callable: statement.combine === null ? null : { name: statement.combine.name, arity: 1, async: false },
          loop: null,
        })
        for (const source of statement.sources) emitEdge(source, joinId, null, null)
        emitEdge(joinId, statement.dst, null, null)
        continue
      }
      if (statement.kind === 'chain') {
        for (let index = 0; index + 1 < statement.nodes.length; index += 1) {
          emitEdge(statement.nodes[index], statement.nodes[index + 1], null, null)
        }
        continue
      }
      if (statement.kind === 'start') {
        if (!started) { start = statement.node; started = true }
        continue
      }
      outputs.push(statement.node)
    }
  }

  walk(model.statements, null)
  return { nodes, edges, start, outputs }
}

function loopWarnings(nodes: EngineManifestNode[], edges: EngineManifestEdge[]): GraphWarning[] {
  const warnings: GraphWarning[] = []
  for (const node of nodes) {
    if (node.kind !== 'loop' || node.loop === null) continue
    const exitEdges = edges.filter((edge) => edge.dst === node.loop!.exit)
    if (exitEdges.length > 0 && exitEdges.every((edge) => edge.conditional)) {
      warnings.push({
        code: LOOP_EXIT_ALL_CONDITIONAL,
        nodeId: node.id,
        message: `loop '${node.id}' exit '${node.loop.exit}' only has conditional in-edges; `
          + 'an iteration with no exit value fails the run with loop_no_value.',
      })
    }
  }
  return warnings
}

export function toManifest(model: ScriptModel): EngineManifest {
  const projection = projectModel(model)
  return {
    schema_version: ENGINE_SCHEMA_VERSION,
    title: model.title,
    description: model.description,
    start: projection.start ?? '',
    outputs: projection.outputs,
    nodes: projection.nodes,
    edges: projection.edges,
    warnings: loopWarnings(projection.nodes, projection.edges).map((warning) => ({
      code: warning.code,
      node_id: warning.nodeId,
      message: warning.message,
    })),
  }
}


function addIssue(issues: ValidationIssue[], issue: ValidationIssue): void {
  if (issues.some((existing) => existing.code === issue.code && existing.subject === issue.subject && existing.message === issue.message)) return
  issues.push(issue)
}

function checkRefs(ids: readonly string[], declared: Set<string>, issues: ValidationIssue[]): void {
  for (const id of ids) {
    if (!declared.has(id)) addIssue(issues, { code: 'unknown-node', message: `引用了未知节点 ${id}`, subject: id })
  }
}

function findCycle(members: readonly string[], memberSet: Set<string>, edges: EngineManifestEdge[]): string | null {
  const outgoing = new Map<string, string[]>()
  for (const id of members) outgoing.set(id, [])
  for (const edge of edges) {
    if (memberSet.has(edge.src) && memberSet.has(edge.dst)) outgoing.get(edge.src)!.push(edge.dst)
  }
  const color = new Map<string, number>()
  for (const root of members) {
    if (color.get(root)) continue
    color.set(root, 1)
    const stack: [string, number][] = [[root, 0]]
    while (stack.length > 0) {
      const [nodeId, index] = stack[stack.length - 1]
      const targets = outgoing.get(nodeId)!
      if (index < targets.length) {
        stack[stack.length - 1] = [nodeId, index + 1]
        const target = targets[index]
        const state = color.get(target) ?? 0
        if (state === 1) return target
        if (state === 0) { color.set(target, 1); stack.push([target, 0]) }
      } else {
        color.set(nodeId, 2)
        stack.pop()
      }
    }
  }
  return null
}

function reachable(root: string, memberSet: Set<string>, edges: EngineManifestEdge[]): Set<string> {
  const outgoing = new Map<string, string[]>()
  for (const id of memberSet) outgoing.set(id, [])
  for (const edge of edges) {
    if (memberSet.has(edge.src) && memberSet.has(edge.dst)) outgoing.get(edge.src)!.push(edge.dst)
  }
  const seen = new Set<string>([root])
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const target of outgoing.get(current) ?? []) {
      if (!seen.has(target)) { seen.add(target); stack.push(target) }
    }
  }
  return seen
}

export function validateModel(model: ScriptModel): ModelValidation {
  const errors: ValidationIssue[] = []
  const projection = projectModel(model)
  const { nodes, edges } = projection

  const declared = new Set<string>()
  const switchSources = new Set<string>()
  const starts: string[] = []
  const outputs: string[] = []

  const scan = (statements: readonly Statement[], scope: string | null): void => {
    const checkSyncPredicate = (spec: PredicateSpec | null): void => {
      if (spec?.isAsync) addIssue(errors, { code: 'predicate-async', message: `谓词 ${spec.name} 是 async：引擎要求 edge when／switch case／join combine／loop until 都是同步函数（_require_sync 会拒）`, subject: spec.name })
    }
    for (const statement of statements) {
      if (statement.kind === 'node') {
        const node = statement.node
        const nameIssue = checkEngineNodeName(node.id)
        if (nameIssue) addIssue(errors, nameIssue)
        const timeoutIssue = checkTimeout(node.timeoutSeconds)
        if (timeoutIssue) addIssue(errors, { ...timeoutIssue, subject: node.id })
        const retryIssue = checkRetry(node.retry)
        if (retryIssue) addIssue(errors, { ...retryIssue, subject: node.id })
        if (declared.has(node.id)) addIssue(errors, { code: 'duplicate-node', message: `节点 ${node.id} 被重复声明`, subject: node.id })
        declared.add(node.id)
        continue
      }
      if (statement.kind === 'loop') {
        if (scope !== null) addIssue(errors, { code: 'nested-loop', message: `不允许嵌套 loop：${statement.id} 声明于 loop ${scope} 内`, subject: statement.id })
        const nameIssue = checkEngineNodeName(statement.id)
        if (nameIssue) addIssue(errors, nameIssue)
        const iterationsIssue = checkMaxIterations(statement.maxIterations)
        if (iterationsIssue) addIssue(errors, { ...iterationsIssue, subject: statement.id })
        checkSyncPredicate(statement.until)
        declared.add(statement.id)
        scan(statement.body, statement.id)
        continue
      }
      if (statement.kind === 'edge') { checkRefs([statement.src, statement.dst], declared, errors); checkSyncPredicate(statement.when); continue }
      if (statement.kind === 'switch') {
        checkRefs([statement.src, statement.default, ...statement.cases.map((item) => item.dst)], declared, errors)
        for (const item of statement.cases) checkSyncPredicate(item.when)
        if (switchSources.has(statement.src)) addIssue(errors, { code: 'switch-twice', message: `节点 ${statement.src} 已经有 switch`, subject: statement.src })
        switchSources.add(statement.src)
        continue
      }
      if (statement.kind === 'join') {
        if (statement.sources.length === 0) addIssue(errors, { code: 'join-no-source', message: `join 到 ${statement.dst} 至少需要一个源节点`, subject: statement.dst })
        checkRefs([statement.dst, ...statement.sources], declared, errors)
        checkSyncPredicate(statement.combine)
        continue
      }
      if (statement.kind === 'chain') {
        if (statement.nodes.length < 2) addIssue(errors, { code: 'chain-too-short', message: 'chain 至少需要两个节点', subject: statement.nodes[0] ?? null })
        checkRefs(statement.nodes, declared, errors)
        continue
      }
      if (statement.kind === 'start') { starts.push(statement.node); continue }
      outputs.push(statement.node)
    }
  }
  scan(model.statements, null)

  if (starts.length === 0) addIssue(errors, { code: 'start-missing', message: '引擎要求恰好调用一次 start()', subject: null })
  else if (starts.length > 1) addIssue(errors, { code: 'start-twice', message: 'start() 只能调用一次', subject: starts[1] })
  const seenOutputs = new Set<string>()
  for (const output of outputs) {
    if (seenOutputs.has(output)) addIssue(errors, { code: 'output-twice', message: `output(${output}) 被声明两次`, subject: output })
    seenOutputs.add(output)
  }
  if (outputs.length === 0) addIssue(errors, { code: 'output-missing', message: '至少需要一个 output()', subject: null })

  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  for (const output of outputs) {
    const node = nodeById.get(output)
    if (!node) addIssue(errors, { code: 'unknown-node', message: `output 引用了未知节点 ${output}`, subject: output })
    else if (node.parent_loop !== null) addIssue(errors, { code: 'output-not-top-level', message: `output ${output} 必须指向顶层节点（引擎不允许 output 指向 loop 体内节点）`, subject: output })
  }
  const parentOf = (id: string): string | null => nodeById.get(id)?.parent_loop ?? null
  const edgeSeen = new Set<string>()
  for (const edge of edges) {
    if (edge.src === edge.dst) addIssue(errors, { code: 'self-edge', message: `自环边 ${edge.id} 会形成环`, subject: edge.src })
    if (edgeSeen.has(edge.id)) addIssue(errors, { code: 'duplicate-edge', message: `边 ${edge.id} 被重复声明`, subject: edge.id })
    edgeSeen.add(edge.id)
    if (!nodeById.has(edge.src) || !nodeById.has(edge.dst)) addIssue(errors, { code: 'unknown-node', message: `边 ${edge.id} 引用了未知节点`, subject: edge.id })
    if (parentOf(edge.src) !== parentOf(edge.dst)) addIssue(errors, { code: 'edge-crosses-loop', message: `边 ${edge.id} 跨越了 loop 边界`, subject: edge.id })
  }

  for (const node of nodes) {
    if (node.kind !== 'join') continue
    for (const outgoing of edges.filter((edge) => edge.src === node.id)) {
      const others = edges.filter((edge) => edge.dst === outgoing.dst && edge.src !== node.id).map((edge) => edge.src)
      if (others.length > 0) {
        addIssue(errors, {
          code: 'join-target-other-in-edge',
          message: `join 目标 ${outgoing.dst} 不得再有其它直接入边（来自 ${JSON.stringify([...new Set(others)])}）`,
          subject: outgoing.dst,
        })
      }
    }
  }

  const scopes = new Map<string | null, string[]>()
  for (const node of nodes) {
    const members = scopes.get(node.parent_loop) ?? []
    members.push(node.id)
    scopes.set(node.parent_loop, members)
  }

  const startNode = projection.start === null ? undefined : nodeById.get(projection.start)
  if (projection.start !== null && (!startNode || startNode.parent_loop !== null)) {
    addIssue(errors, { code: 'start-not-top-level', message: 'start 必须指向一个顶层节点', subject: projection.start })
  }
  if (startNode && startNode.parent_loop === null) {
    const roots = (scopes.get(null) ?? []).filter((id) => !edges.some((edge) => edge.dst === id))
    if (roots.length !== 1 || roots[0] !== projection.start) {
      addIssue(errors, { code: 'start-not-unique-source', message: `start 必须是唯一无入边的顶层节点（实际 ${JSON.stringify(roots)}）`, subject: projection.start })
    }
  }
  for (const node of nodes) {
    if (node.kind !== 'loop' || node.loop === null) continue
    if (edges.some((edge) => edge.dst === node.loop!.entry)) {
      addIssue(errors, { code: 'loop-entry-has-in-edge', message: `loop ${node.id} 的入口 ${node.loop.entry} 不得有入边`, subject: node.id })
    }
  }

  for (const [scopeId, members] of scopes) {
    const memberSet = new Set(members)
    const cycleAt = findCycle(members, memberSet, edges)
    if (cycleAt !== null) addIssue(errors, { code: 'cycle', message: `检测到环，闭合于 ${cycleAt}（重复请用 wf.loop()）`, subject: cycleAt })
    const root = scopeId === null
      ? (startNode && startNode.parent_loop === null ? projection.start : null)
      : nodeById.get(scopeId)?.loop?.entry ?? null
    if (root === null || !memberSet.has(root)) continue
    const reached = reachable(root, memberSet, edges)
    const unreachable = [...memberSet].filter((id) => !reached.has(id)).sort()
    if (unreachable.length > 0) {
      addIssue(errors, {
        code: 'unreachable',
        message: `节点 ${JSON.stringify(unreachable)} 从 ${scopeId === null ? 'start' : `loop ${scopeId} 入口`} 不可达`,
        subject: unreachable[0],
      })
    }
  }

  const switchGroups = new Map<string, Map<string, EngineManifestEdge[]>>()
  for (const edge of edges) {
    if (edge.switch === null) continue
    const byNode = switchGroups.get(edge.src) ?? new Map<string, EngineManifestEdge[]>()
    const group = byNode.get(edge.switch.group) ?? []
    group.push(edge)
    byNode.set(edge.switch.group, group)
    switchGroups.set(edge.src, byNode)
  }
  for (const [nodeId, byNode] of switchGroups) {
    for (const [group, groupEdges] of byNode) {
      if (group !== nodeId || groupEdges.filter((edge) => edge.switch!.default).length !== 1) {
        addIssue(errors, { code: 'switch-ambiguous-default', message: `节点 ${nodeId} 的 switch 必须恰好有一条 default 边`, subject: nodeId })
      }
    }
  }

  return { errors, warnings: loopWarnings(nodes, edges) }
}


function stableJson(value: unknown): string {
  const normalize = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(normalize)
    if (current !== null && typeof current === 'object') {
      const sorted: Record<string, unknown> = {}
      for (const key of Object.keys(current as Record<string, unknown>).sort()) {
        sorted[key] = normalize((current as Record<string, unknown>)[key])
      }
      return sorted
    }
    return current
  }
  return JSON.stringify(normalize(value))
}

function diffStringList(label: string, ours: readonly unknown[], engine: readonly unknown[], diffs: string[]): void {
  const max = Math.max(ours.length, engine.length)
  for (let index = 0; index < max; index += 1) {
    if (index >= ours.length) diffs.push(`${label}[${index}]: 客户端缺失（引擎=${JSON.stringify(engine[index])}）`)
    else if (index >= engine.length) diffs.push(`${label}[${index}]: 客户端多余（${JSON.stringify(ours[index])}）`)
    else if (stableJson(ours[index]) !== stableJson(engine[index])) {
      diffs.push(`${label}[${index}]: 客户端=${JSON.stringify(ours[index])} 引擎=${JSON.stringify(engine[index])}`)
    }
  }
}

function diffNodes(ours: readonly EngineManifestNode[], engine: readonly EngineManifestNode[], diffs: string[]): void {
  const oursById = new Map(ours.map((node) => [node.id, node]))
  const engineById = new Map(engine.map((node) => [node.id, node]))
  for (const id of engineById.keys()) if (!oursById.has(id)) diffs.push(`节点缺失: ${id}`)
  for (const id of oursById.keys()) if (!engineById.has(id)) diffs.push(`节点多余: ${id}`)
  const fields: (keyof EngineManifestNode)[] = ['kind', 'parent_loop', 'timeout', 'retry', 'agent', 'callable', 'loop']
  for (const [id, engineNode] of engineById) {
    const oursNode = oursById.get(id)
    if (!oursNode) continue
    for (const field of fields) {
      if (field === 'agent') {
        const oursAgent = oursNode.agent
        const engineAgent = engineNode.agent
        const same = (oursAgent === null) === (engineAgent === null)
          && (oursAgent === null || engineAgent === null || (
            oursAgent.profile === engineAgent.profile
            && oursAgent.model === engineAgent.model
            && (oursAgent.instructions_suffix === null || oursAgent.instructions_suffix === engineAgent.instructions_suffix)
          ))
        if (!same) diffs.push(`节点 ${id}.agent: 客户端=${JSON.stringify(oursAgent)} 引擎=${JSON.stringify(engineAgent)}`)
        continue
      }
      if (stableJson(oursNode[field]) !== stableJson(engineNode[field])) {
        diffs.push(`节点 ${id}.${field}: 客户端=${JSON.stringify(oursNode[field])} 引擎=${JSON.stringify(engineNode[field])}`)
      }
    }
  }
}

function diffEdges(ours: readonly EngineManifestEdge[], engine: readonly EngineManifestEdge[], diffs: string[]): void {
  const oursById = new Map(ours.map((edge) => [edge.id, edge]))
  const engineById = new Map(engine.map((edge) => [edge.id, edge]))
  for (const id of engineById.keys()) if (!oursById.has(id)) diffs.push(`边缺失: ${id}`)
  for (const id of oursById.keys()) if (!engineById.has(id)) diffs.push(`边多余: ${id}`)
  const fields: (keyof EngineManifestEdge)[] = ['src', 'dst', 'conditional', 'predicate', 'switch']
  for (const [id, engineEdge] of engineById) {
    const oursEdge = oursById.get(id)
    if (!oursEdge) continue
    for (const field of fields) {
      if (stableJson(oursEdge[field]) !== stableJson(engineEdge[field])) {
        diffs.push(`边 ${id}.${field}: 客户端=${JSON.stringify(oursEdge[field])} 引擎=${JSON.stringify(engineEdge[field])}`)
      }
    }
  }
}

export function diffManifest(ours: EngineManifest, engine: EngineManifest): string[] {
  const diffs: string[] = []
  if (ours.schema_version !== engine.schema_version) diffs.push(`schema_version: 客户端=${ours.schema_version} 引擎=${engine.schema_version}`)
  if (ours.title !== engine.title) diffs.push(`title: 客户端=${JSON.stringify(ours.title)} 引擎=${JSON.stringify(engine.title)}`)
  if (ours.description !== engine.description) diffs.push(`description: 客户端=${JSON.stringify(ours.description)} 引擎=${JSON.stringify(engine.description)}`)
  if (ours.start !== engine.start) diffs.push(`start: 客户端=${JSON.stringify(ours.start)} 引擎=${JSON.stringify(engine.start)}`)
  diffStringList('outputs', ours.outputs, engine.outputs, diffs)
  diffNodes(ours.nodes, engine.nodes, diffs)
  diffEdges(ours.edges, engine.edges, diffs)
  diffStringList('warnings', ours.warnings, engine.warnings, diffs)
  return diffs
}
