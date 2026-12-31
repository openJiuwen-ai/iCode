// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, nodeMapping, arrayValues, tableName } from './portable.js'
import type {
  DeliverableWaiver,
  NodeDeliverableSpec,
  TaskWorkflowNode,
  TaskWorkflowStandard,
  UpstreamMaterialSummary,
  UpstreamResultSummary,
} from '../../contracts/task-kernel.js'
import type { TaskMaterial } from '../../contracts/task-materials.js'
import { currentApplicability, type ApplicabilityBody } from './task-kernel-applicability.js'
import type { FlowDocument } from './task-kernel-flow.js'
import { canonical } from './task-kernel-flow.js'
import type { NodeRow, ResultRef, TaskRow, Tx } from './task-kernel-common.js'
import { bad, currentNodes, time } from './task-kernel-common.js'

interface SavedTemplateBody {
  templateRef?: { nodeMapping?: Array<{ templateNodeId: string; nodeId: string }> }
  manifest?: { nodes?: TaskWorkflowNode[]; standards?: TaskWorkflowStandard[] }
}

export interface AdoptedMaterialEvidence {
  materialId: string
  version: number
  linkId: string
  resultId: string
  deliverableKey?: string
}

export interface UpstreamResultDetail extends UpstreamResultSummary {
  text: string
}

export interface UpstreamMaterialDetail extends UpstreamMaterialSummary {
  sha256?: string
  relation: 'explicit-input' | 'direct' | 'ancestor'
}

export interface UpstreamHandoffResult {
  results: UpstreamResultDetail[]
  materials: UpstreamMaterialDetail[]
  ancestorNodeIds: string[]
}

export async function resolveNodeDeliverables(
  tx: Tx,
  task: TaskRow,
  nodeId: string,
  flow: FlowDocument,
): Promise<NodeDeliverableSpec[]> {
  const flowNode = flow.nodes.find(item => item.nodeId === nodeId)
  if (flowNode?.deliverables !== undefined) return flowNode.deliverables
  if (!task.template_ref && task.adopted_template_revision <= 1) return []
  const row = (await runSql<{ body: SavedTemplateBody }>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind='template' AND ${nodeMapping(tx)} ORDER BY revision DESC LIMIT 1`, [task.id, JSON.stringify([{ nodeId }])])).rows[0]
  const body = row?.body
  const mapped = body?.templateRef?.nodeMapping?.find(item => item.nodeId === nodeId)
  if (!mapped) return []
  const sourceNode = body?.manifest?.nodes?.find(item => item.id === mapped.templateNodeId)
  const standard = sourceNode && body?.manifest?.standards?.find(
    item => item.id === sourceNode.standard.id && item.version === sourceNode.standard.version,
  )
  return standard?.deliverables ?? []
}

export async function verifyDeliverablesForCompletion(
  tx: Tx,
  task: TaskRow,
  node: NodeRow,
  flow: FlowDocument,
  refs: ResultRef[],
  waivers: DeliverableWaiver[] | undefined,
  allowWaiver: boolean,
): Promise<{ adoptedMaterials: AdoptedMaterialEvidence[]; waivedDeliverables: DeliverableWaiver[] }> {
  const specs = await resolveNodeDeliverables(tx, task, node.node_id, flow)
  const requiredSpecs = specs.filter(item => item.required)
  const resultIds = refs.map(ref => ref.resultId)

  const linkRows = (await runSql<{
    link_id: string
    material_id: string
    version: number
    result_id: string
    deliverable_key: string | null
  }>(tx, `SELECT l.link_id, l.material_id, l.version, l.result_id, l.deliverable_key
       FROM ${tableName(tx,'task_kernel_material_links')} l
       JOIN ${tableName(tx,'task_kernel_material_versions')} m
         ON m.task_id = l.task_id AND m.material_id = l.material_id AND m.version = l.version
      WHERE l.task_id = $1 AND l.node_id = $2 AND l.round_id = $3
        AND l.result_id IN (${arrayValues(tx,'$4')}) AND m.state = 'published' AND l.is_current
      ORDER BY l.link_id`, [task.id, node.node_id, node.round_id, resultIds])).rows

  const versionsByMaterial = new Map<string, number>()
  for (const row of linkRows) {
    const previous = versionsByMaterial.get(row.material_id)
    if (previous !== undefined && previous !== row.version) return bad(409, 'revision-conflict', 'Selected results refer to different versions of one material; select a consistent current version before completion')
    versionsByMaterial.set(row.material_id, row.version)
  }

  const adoptedMaterials: AdoptedMaterialEvidence[] = linkRows.map(row => ({
    materialId: row.material_id,
    version: row.version,
    linkId: row.link_id,
    resultId: row.result_id,
    ...(row.deliverable_key ? { deliverableKey: row.deliverable_key } : {}),
  }))

  if (!allowWaiver && waivers?.length) {
    return bad(403, 'permission-denied', 'only node owner or business owner may waive required deliverables')
  }

  const requiredByKey = new Map(requiredSpecs.map(item => [item.key, item]))
  const waiverByKey = new Map<string, DeliverableWaiver>()
  for (const item of waivers ?? []) {
    if (!requiredByKey.has(item.key)) {
      return bad(400, 'invalid-input', `waived deliverable key "${item.key}" does not match a required deliverable`)
    }
    waiverByKey.set(item.key, { key: item.key, reason: item.reason.trim() })
  }

  if (!requiredSpecs.length) return { adoptedMaterials, waivedDeliverables: [] }

  const satisfiedKeys = new Set(linkRows.map(row => row.deliverable_key).filter((key): key is string => Boolean(key)))
  const missing: NodeDeliverableSpec[] = []
  const nonWaivableMissing: NodeDeliverableSpec[] = []
  const effectiveWaivers: DeliverableWaiver[] = []

  for (const spec of requiredSpecs) {
    if (satisfiedKeys.has(spec.key)) continue
    if (!allowWaiver) {
      if (spec.waivable === false) nonWaivableMissing.push(spec)
      continue
    }
    const waiver = waiverByKey.get(spec.key)
    if (waiver) {
      if (spec.waivable === false) {
        nonWaivableMissing.push(spec)
      } else {
        effectiveWaivers.push(waiver)
      }
    } else {
      missing.push(spec)
    }
  }

  if (nonWaivableMissing.length) {
    return bad(
      422,
      'conditions-unmet',
      `以下必需交付物不可豁免，请先发布材料并关联到本次采纳成果：${nonWaivableMissing.map(d => `${d.name}(${d.key})`).join('、')}`,
    )
  }
  if (missing.length) {
    return bad(
      422,
      'conditions-unmet',
      `缺少必需交付物（请发布材料并关联到本次采纳成果的 deliverableKey，或由有权 Owner 显式豁免）：${missing.map(d => `${d.name}(${d.key})`).join('、')}`,
    )
  }
  return { adoptedMaterials, waivedDeliverables: effectiveWaivers }
}

export async function collectUpstreamHandoff(
  tx: Tx,
  task: TaskRow,
  targetNodeId: string,
  flow: FlowDocument,
  templateNode?: { node?: TaskWorkflowNode } | null,
): Promise<UpstreamHandoffResult> {
  const nodes = await currentNodes(tx, task.id)
  const byId = new Map(nodes.map(item => [item.node_id, item]))

  const conditionalTargetIds = new Set(
    flow.edges.filter(edge => edge.kind === 'conditional').map(edge => edge.to),
  )
  const activeConditionalEdges = new Set<string>()
  if (conditionalTargetIds.size) {
    const decisionIds = [...conditionalTargetIds]
      .map(id => byId.get(id)?.applicability_decision_id)
      .filter((id): id is string => Boolean(id))
    if (decisionIds.length) {
      const decisions = (await runSql<{
        id: string
        node_id: string
        round_id: string
        body: ApplicabilityBody
      }>(tx, `SELECT id, node_id, round_id, body FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id IN (${arrayValues(tx,'$2')}) AND kind='node-applicability' AND active`, [task.id, decisionIds])).rows
      const edgeById = new Map(flow.edges.filter(e => e.id).map(e => [e.id!, e]))
      for (const decision of decisions) {
        const node = byId.get(decision.node_id)
        if (node?.applicability_decision_id !== decision.id || node.round_id !== decision.round_id || !currentApplicability(task, decision.body)) continue
        for (const source of decision.body.sources) {
          if (!source.edgeId) continue
          const edge = edgeById.get(source.edgeId)
          if (!edge || edge.kind !== 'conditional' || !edge.condition) continue
          if (Object.hasOwn(source, 'declaredValue') && canonical(source.declaredValue) === canonical(edge.condition.equals)) {
            activeConditionalEdges.add(edge.id!)
          }
        }
      }
    }
  }

  const incomingByNode = new Map<string, string[]>()
  for (const edge of flow.edges) {
    if (edge.kind === 'rework') continue
    if (edge.kind === 'conditional' && (!edge.id || !activeConditionalEdges.has(edge.id))) continue
    const list = incomingByNode.get(edge.to) ?? []
    list.push(edge.from)
    incomingByNode.set(edge.to, list)
  }

  const directPredecessors = new Set<string>(incomingByNode.get(targetNodeId) ?? [])
  const ancestors = new Set<string>()
  const queue = [...directPredecessors]
  while (queue.length) {
    const id = queue.shift()!
    if (id === targetNodeId || ancestors.has(id)) continue
    ancestors.add(id)
    for (const prev of incomingByNode.get(id) ?? []) {
      if (prev !== targetNodeId && !ancestors.has(prev)) queue.push(prev)
    }
  }

  if (!ancestors.size) return { results: [], materials: [], ancestorNodeIds: [] }

  const explicitInputNodes = new Set<string>()
  if (templateNode?.node?.inputs) {
    for (const binding of Object.values(templateNode.node.inputs)) {
      if (binding && typeof binding === 'object' && binding.kind === 'node' && ancestors.has(binding.nodeId)) {
        explicitInputNodes.add(binding.nodeId)
      }
    }
  }

  const relationOf = (nodeId: string): 'explicit-input' | 'direct' | 'ancestor' =>
    explicitInputNodes.has(nodeId) ? 'explicit-input' : directPredecessors.has(nodeId) ? 'direct' : 'ancestor'

  const completedAncestors = [...ancestors]
    .map(id => byId.get(id))
    .filter((n): n is NodeRow => Boolean(n && n.active && n.state === 'completed' && n.decision_id))

  if (!completedAncestors.length) {
    return { results: [], materials: [], ancestorNodeIds: [...ancestors].sort() }
  }

  const decisionIds = completedAncestors.map(n => n.decision_id!)
  const decisions = (await runSql<{
    id: string
    node_id: string
    round_id: string
    body: { resultRefs?: ResultRef[]; adoptedMaterials?: AdoptedMaterialEvidence[] }
  }>(tx, `SELECT id, node_id, round_id, body FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id IN (${arrayValues(tx,'$2')}) AND kind='node-complete' AND active`, [task.id, decisionIds])).rows
  const decisionById = new Map(decisions.map(d => [d.id, d]))

  const adoptedResultKeys = new Set<string>()
  const adoptedResultIds: string[] = []
  const nodeById = new Map(completedAncestors.map(n => [n.node_id, n]))
  for (const node of completedAncestors) {
    const decision = decisionById.get(node.decision_id!)
    if (!decision || decision.node_id !== node.node_id || decision.round_id !== node.round_id) continue
    for (const ref of decision.body?.resultRefs ?? []) {
      if (!ref?.resultId || ref.version !== 1) continue
      const key = `${node.node_id}\0${node.round_id}\0${ref.resultId}`
      if (!adoptedResultKeys.has(key)) {
        adoptedResultKeys.add(key)
        adoptedResultIds.push(ref.resultId)
      }
    }
  }

  if (!adoptedResultIds.length) {
    return { results: [], materials: [], ancestorNodeIds: [...ancestors].sort() }
  }

  const contentRows = (await runSql<{
    id: string
    node_id: string
    round_id: string
    body: { text?: unknown }
    actor_id: string
    created_at: Date
  }>(tx, `SELECT id, node_id, round_id, body, actor_id, created_at
       FROM ${tableName(tx,'task_kernel_content')}
      WHERE task_id = $1 AND kind = 'result' AND id IN (${arrayValues(tx,'$2')})
      ORDER BY created_at ASC, id ASC`, [task.id, adoptedResultIds])).rows

  const relationRank: Record<'explicit-input' | 'direct' | 'ancestor', number> = {
    'explicit-input': 0,
    direct: 1,
    ancestor: 2,
  }

  const results: UpstreamResultDetail[] = []
  for (const row of contentRows) {
    if (!row.node_id || !row.round_id) continue
    const key = `${row.node_id}\0${row.round_id}\0${row.id}`
    if (!adoptedResultKeys.has(key)) continue
    const node = nodeById.get(row.node_id)
    if (!node) continue
    const fullText = typeof row.body?.text === 'string' ? row.body.text : ''
    const summaryTruncated = fullText.length > 320
    results.push({
      nodeId: node.node_id,
      nodeTitle: node.title,
      roundId: node.round_id,
      relation: relationOf(node.node_id),
      resultId: row.id,
      version: 1,
      actorId: row.actor_id,
      createdAt: time(row.created_at),
      summary: fullText.slice(0, 320),
      ...(summaryTruncated ? { summaryTruncated: true } : {}),
      text: fullText,
    })
  }

  results.sort((a, b) => {
    const rankDiff = relationRank[a.relation] - relationRank[b.relation]
    if (rankDiff !== 0) return rankDiff
    const timeDiff = a.createdAt.localeCompare(b.createdAt)
    return timeDiff !== 0 ? timeDiff : a.resultId.localeCompare(b.resultId)
  })

  const pinnedLinks = new Map<string, AdoptedMaterialEvidence>()
  for (const node of completedAncestors) {
    const decision = decisionById.get(node.decision_id!)
    if (!decision || decision.node_id !== node.node_id || decision.round_id !== node.round_id) continue
    for (const evidence of decision.body.adoptedMaterials ?? []) pinnedLinks.set(evidence.linkId, evidence)
  }
  const completedNodeIds = completedAncestors.map(n => n.node_id)
  const materialRows = (await runSql<{
    link_id: string
    material_id: string
    version: number
    node_id: string
    round_id: string
    result_id: string | null
    deliverable_key: string | null
    body: TaskMaterial
  }>(tx, `SELECT l.link_id, l.material_id, l.version, l.node_id, l.round_id, l.result_id, l.deliverable_key, m.body
       FROM ${tableName(tx,'task_kernel_material_links')} l
       JOIN ${tableName(tx,'task_kernel_material_versions')} m
         ON m.task_id = l.task_id AND m.material_id = l.material_id AND m.version = l.version
      WHERE l.task_id = $1 AND m.state = 'published' AND l.node_id IN (${arrayValues(tx,'$2')})
      ORDER BY l.node_id ASC, l.material_id ASC, l.version ASC, l.link_id ASC`, [task.id, completedNodeIds])).rows

  const seenMaterials = new Set<string>()
  const materials: UpstreamMaterialDetail[] = []
  for (const row of materialRows) {
    if (!row.result_id) continue
    const resultKey = `${row.node_id}\0${row.round_id}\0${row.result_id}`
    if (!adoptedResultKeys.has(resultKey)) continue
    const nodeDecision = decisionById.get(nodeById.get(row.node_id)!.decision_id!)
    if (!Array.isArray(nodeDecision?.body.adoptedMaterials)) return bad(409, 'conditions-unmet', 'Historical completion has no pinned material evidence; an owner must review its material adoption')
    const pinned = pinnedLinks.get(row.link_id)
    if (!pinned) continue
    if (pinned.materialId !== row.material_id || pinned.version !== row.version || pinned.resultId !== row.result_id || pinned.deliverableKey !== (row.deliverable_key ?? undefined)) return bad(409, 'conditions-unmet', 'Pinned material adoption does not match its immutable association')
    const dedupeKey = `${row.node_id}\0${row.material_id}\0${row.version}`
    if (seenMaterials.has(dedupeKey)) continue
    seenMaterials.add(dedupeKey)
    const node = nodeById.get(row.node_id)
    if (!node) continue
    materials.push({
      materialId: row.material_id,
      version: row.version,
      name: row.body.name,
      kind: row.body.kind,
      ...(row.deliverable_key ? { deliverableKey: row.deliverable_key } : {}),
      ...(row.body.sourcePath ? { sourcePath: row.body.sourcePath } : {}),
      ...(row.body.source ? { source: row.body.source } : {}),
      nodeId: node.node_id,
      nodeTitle: node.title,
      resultId: row.result_id,
      ...(row.body.file ? { sizeBytes: row.body.file.sizeBytes, contentType: row.body.file.contentType, sha256: row.body.file.sha256 } : {}),
      relation: relationOf(node.node_id),
    })
  }

  materials.sort((a, b) => {
    const rankDiff = relationRank[a.relation] - relationRank[b.relation]
    if (rankDiff !== 0) return rankDiff
    const nodeDiff = a.nodeId.localeCompare(b.nodeId)
    if (nodeDiff !== 0) return nodeDiff
    const idDiff = a.materialId.localeCompare(b.materialId)
    return idDiff !== 0 ? idDiff : a.version - b.version
  })

  return {
    results,
    materials,
    ancestorNodeIds: [...ancestors].sort(),
  }
}
