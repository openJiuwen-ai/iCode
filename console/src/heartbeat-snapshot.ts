// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { sha256 } from '../../engineering/release/src/releases.js'
import type { FleetNode } from '../../operations/devices/src/fleet/index.js'
import type { TeamsServerOptions } from './types.js'
import { publishSnapshot } from './persistence.js'

const legacyPageSize = 16
const readConcurrency = 8
const inlineLimit = 24
const inlineBytes = 64 * 1024
const arrayCheckpointRows = 128

type Reference = { slot: 0 | 1; sha256: string }
type LegacyPage = Reference | { inline: string } | null
type Manifest = { heartbeatRevision: string; segments: Reference[]; inline: string }
type Rows = ReadonlyMap<string, string>
type Segment = { reference: Reference; rows: Rows }
export type HeartbeatLayout = { segments: readonly Segment[]; recent: Rows }
export type CommittedHeartbeatNodes = string | HeartbeatLayout

const segmentFile = (file: string, index: number, slot: number) => `${file}.nodes.segment.${index}.${slot}.json`
const serialize = (nodes: FleetNode[]) => new Map(nodes.map(node => [node.id, JSON.stringify(node)]))
const encodeRows = (rows: Rows) => `[${[...rows.values()].join(',')}]`
const manifestDigest = ({ heartbeatRevision, segments, inline }: Manifest) => sha256(Buffer.from(JSON.stringify([heartbeatRevision, segments, inline])))

const heartbeatFields = ['hostname', 'platform', 'components', 'configReports', 'lifecycle', 'lastSeenAt', 'health', 'concurrentDeploymentPlans', 'environmentPluginPolicy', 'pluginRetirement', 'pluginRetirementProtocol', 'pluginRetirementReports', 'clientUpdateProtocol', 'clientUpdateCapabilities', 'productVersionProtocol', 'productVersion', 'runtimeMode', 'clientUpdateOwner', 'attachedEndpoints'] as const
export function applyHeartbeatNodes(nodes: FleetNode[], saved: FleetNode[]): FleetNode[] {
  const applied: FleetNode[] = []
  const byId = new Map(saved.map(node => [node.id, node]))
  for (const node of nodes) {
    const heartbeat = byId.get(node.id)
    if (!heartbeat || heartbeat.credentialHash !== node.credentialHash || heartbeat.heartbeatRevision !== node.heartbeatRevision) continue
    applied.push(node)
    for (const field of heartbeatFields) {
      if (Object.hasOwn(heartbeat, field)) (node as any)[field] = heartbeat[field]
      else if (field === 'productVersionProtocol' || field === 'productVersion' || field === 'clientUpdateCapabilities') delete node[field]
    }
  }
  return applied
}

export function restoreHeartbeatNodes(nodes: FleetNode[], committed: CommittedHeartbeatNodes): void {
  if (typeof committed === 'string') {
    applyHeartbeatNodes(nodes, JSON.parse(committed))
    return
  }
  const rows: FleetNode[] = []
  for (const segment of committed.segments) {
    for (const row of segment.rows.values()) rows.push(JSON.parse(row))
  }
  for (const row of committed.recent.values()) rows.push(JSON.parse(row))
  applyHeartbeatNodes(nodes, rows)
}

async function readVerifiedPage(path: string, digest: string): Promise<string> {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid heartbeat page digest')
  let bytes: Buffer
  try { bytes = await readFile(path) }
  catch (error) { throw new Error('committed heartbeat page is unavailable', { cause: error }) }
  if (sha256(bytes) !== digest) throw new Error('heartbeat page integrity check failed')
  return bytes.toString('utf8')
}

async function readBatches<T, U>(items: readonly T[], read: (item: T, index: number) => Promise<U>): Promise<U[]> {
  const result: U[] = []
  for (let offset = 0; offset < items.length; offset += readConcurrency) {
    const batch = items.slice(offset, offset + readConcurrency)
    const completed = await Promise.allSettled(batch.map((item, i) => read(item, offset + i)))
    for (const item of completed) {
      if (item.status === 'rejected') throw item.reason
      result.push(item.value)
    }
  }
  return result
}

async function loadLegacyPages(file: string, nodes: FleetNode[], pages: LegacyPage[], baseSha256?: string) {
  if (pages.length !== Math.ceil(nodes.length / legacyPageSize)) throw new Error('invalid heartbeat page count')
  const rows: FleetNode[] = baseSha256 === undefined ? [] : JSON.parse(await readVerifiedPage(`${file}.nodes.base.json`, baseSha256))
  if (!Array.isArray(rows)) throw new Error('invalid heartbeat base snapshot')
  const blocks = await readBatches(pages, async (page, index) => {
    if (page === null) return []
    if (!page || typeof page !== 'object') throw new Error('invalid heartbeat page reference')
    let data: string
    if ('inline' in page) {
      if (typeof page.inline !== 'string') throw new Error('invalid inline heartbeat page')
      data = page.inline
    } else {
      if (page.slot !== 0 && page.slot !== 1) throw new Error('invalid heartbeat page slot')
      data = await readVerifiedPage(`${file}.nodes.${index}.${page.slot}.json`, page.sha256)
    }
    const entries = JSON.parse(data)
    const start = index * legacyPageSize
    if (!Array.isArray(entries) || entries.length !== Math.min(legacyPageSize, nodes.length - start)
      || entries.some((row, offset) => row?.id !== nodes[start + offset]!.id)) throw new Error('invalid heartbeat page content')
    return entries
  })
  for (const block of blocks) rows.push(...block)
  applyHeartbeatNodes(nodes, rows)
}

async function loadSegments(file: string, nodes: FleetNode[], manifest: Manifest & { sha256: string }): Promise<HeartbeatLayout> {
  if (manifest.sha256 !== manifestDigest(manifest)) throw new Error('heartbeat manifest integrity check failed')
  const { segments: references, inline } = manifest
  if (references.length > Math.floor(Math.log2(nodes.length)) + 1) throw new Error('invalid heartbeat segment count')
  const ids = new Set(nodes.map(node => node.id))
  const saved: FleetNode[] = []
  const decode = (data: string) => {
    const entries = JSON.parse(data)
    if (!Array.isArray(entries) || entries.length > nodes.length || entries.some(row => !ids.has(row?.id))) {
      throw new Error('invalid heartbeat segment content')
    }
    const rows = serialize(entries)
    if (rows.size !== entries.length) throw new Error('duplicate node in heartbeat segment')
    for (const row of entries) saved.push(row)
    return rows
  }
  const data = await readBatches(references, async (reference, index) => {
    if (!reference || (reference.slot !== 0 && reference.slot !== 1)) throw new Error('invalid heartbeat segment slot')
    return readVerifiedPage(segmentFile(file, index, reference.slot), reference.sha256)
  })
  const segments = references.map((reference, index) => ({ reference, rows: decode(data[index]!) }))
  for (const [index, segment] of segments.entries()) {
    if (!segment.rows.size || (index > 0 && segments[index - 1]!.rows.size < 2 * segment.rows.size)) {
      throw new Error('invalid heartbeat segment size')
    }
  }
  const recent = decode(inline)
  if (recent.size > inlineLimit || (!recent.size && !segments.length)) throw new Error('invalid inline heartbeat count')
  applyHeartbeatNodes(nodes, saved)
  return { segments, recent }
}

export type LoadedHeartbeatSnapshot = { format: 'array' | 'manifest'; layout: HeartbeatLayout }

export async function loadHeartbeatSnapshot(file: string, nodes: FleetNode[]): Promise<LoadedHeartbeatSnapshot | undefined> {
  let raw: string
  try { raw = await readFile(`${file}.nodes.json`, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const saved = JSON.parse(raw)
  if (Array.isArray(saved)) {
    const applied = applyHeartbeatNodes(nodes, saved)
    return { format: 'array', layout: { segments: [], recent: serialize(applied) } }
  }
  if (!saved || typeof saved.heartbeatRevision !== 'string'
    || !(saved.version === 1 && Array.isArray(saved.pages) || saved.version === 2 && Array.isArray(saved.segments) && typeof saved.inline === 'string')) {
    throw new Error('invalid heartbeat node snapshot')
  }
  if (saved.heartbeatRevision !== nodes[0]?.heartbeatRevision) return { format: 'manifest', layout: { segments: [], recent: new Map() } }
  if (saved.version === 2) return { format: 'manifest', layout: await loadSegments(file, nodes, saved) }
  await loadLegacyPages(file, nodes, saved.pages, saved.baseSha256)
  return { format: 'manifest', layout: { segments: [], recent: serialize(nodes) } }
}

async function publishArray(file: string, recent: Rows): Promise<number> {
  const json = encodeRows(recent)
  await publishSnapshot(`${file}.nodes.json`, json)
  return json.length
}

export type HeartbeatWriterOptions = Pick<TeamsServerOptions, 'oldestHeartbeatReader'> & { layout?: HeartbeatLayout }

type NodeIndex = (node: FleetNode) => number

function nodePrefix(node: FleetNode): string {
  return JSON.stringify({ ...node, heartbeatRevision: undefined }).slice(0, -1)
}

export function prepareArrayCheckpoint(root: { nodes: FleetNode[] }, oldestReader: TeamsServerOptions['oldestHeartbeatReader']) {
  if (root.nodes.length < arrayCheckpointRows || oldestReader === 'segmented') return
  const prefix = JSON.stringify({ ...root, nodes: undefined }).slice(0, -1)
  const revisions = root.nodes.map(node => node.heartbeatRevision)
  let parts = root.nodes.map(nodePrefix)
  return (rows: FleetNode[], indexOf: NodeIndex, revision: string) => {
    const changed = rows.map(row => {
      const index = indexOf(row)
      const node = JSON.parse(parts[index] + '}') as FleetNode
      node.heartbeatRevision = revisions[index]
      return node
    })
    if (applyHeartbeatNodes(changed, rows).length !== rows.length) throw new Error('heartbeat checkpoint does not match the committed fleet')
    const next = parts.slice()
    for (const node of changed) next[indexOf(node)] = nodePrefix(node)
    const suffix = `,"heartbeatRevision":${JSON.stringify(revision)}}`
    const snapshot = `${prefix},"nodes":[${next.join(suffix + ',')}${suffix}]}`
    return {
      snapshot,
      committed() {
        parts = next
        revisions.fill(revision)
      },
    }
  }
}

export async function prepareHeartbeatLayout(file: string, nodes: FleetNode[], loaded: LoadedHeartbeatSnapshot | undefined, oldestReader: TeamsServerOptions['oldestHeartbeatReader']) {
  if (loaded?.format === 'manifest' && oldestReader !== 'segmented') {
    const recent = serialize(nodes)
    await publishArray(file, recent)
    return { segments: [], recent }
  }
  return loaded?.layout
}

async function publish(file: string, heartbeatRevision: string, prior: readonly Segment[], recent: Map<string, string>): Promise<HeartbeatLayout> {
  const segments = prior.slice()
  let dependency: { file: string; bytes: Buffer } | undefined
  let inline = recent.size <= inlineLimit ? encodeRows(recent) : undefined
  if (inline === undefined || (recent.size > 1 && Buffer.byteLength(inline) > inlineBytes)) {
    while (segments.length && segments.at(-1)!.rows.size < 2 * recent.size) {
      for (const [id, row] of segments.pop()!.rows) {
        if (!recent.has(id)) recent.set(id, row)
      }
    }
    const index = segments.length
    const slot = prior[index]?.reference.slot === 0 ? 1 : 0
    const bytes = Buffer.from(encodeRows(recent))
    const reference: Reference = { slot, sha256: sha256(bytes) }
    dependency = { file: segmentFile(file, index, slot), bytes }
    segments.push({ reference, rows: recent })
    recent = new Map()
    inline = '[]'
  }
  const manifest = { heartbeatRevision, segments: segments.map(segment => segment.reference), inline }
  await publishSnapshot(`${file}.nodes.json`, JSON.stringify({ version: 2, ...manifest, sha256: manifestDigest(manifest) }), dependency)
  return { segments, recent }
}

export function createHeartbeatWriter(file: string, initial: FleetNode[], options: HeartbeatWriterOptions = {}) {
  let layout: HeartbeatLayout = options.layout ?? { segments: [], recent: new Map() }
  if (layout.segments.length && options.oldestHeartbeatReader !== 'segmented') throw new Error('heartbeat segments require array conversion before writing')
  const byId = new Map(initial.map((node, index) => [node.id, index]))
  const size = initial.length
  let publishedChars = 0
  const deferred = new Set<number>()
  const indexOf = (node: FleetNode) => {
    const index = byId.get(node.id)
    if (index === undefined) throw new Error('heartbeat node outside committed fleet')
    return index
  }
  return {
    defer(nodes: FleetNode[]) {
      for (const node of nodes) deferred.add(indexOf(node))
    },
    get pending() { return deferred.size > 0 },
    async write(nodes: FleetNode[], changed: FleetNode[], checkpoint?: {
      rootChars: number
      publish(rows: FleetNode[], indexOf: NodeIndex): Promise<void>
    }): Promise<HeartbeatLayout> {
      if (nodes.length !== size) throw new Error('heartbeat node inventory changed without a root commit')
      const dirty = new Set(deferred)
      for (const node of changed) dirty.add(indexOf(node))
      const full = size <= legacyPageSize || (!changed.length && dirty.size === size)
      const heartbeatRevision = nodes[0]?.heartbeatRevision
      if (!full && !heartbeatRevision) throw new Error('invalid heartbeat snapshot generation')
      const recent = full ? serialize(nodes) : new Map(layout.recent)
      if (!full) {
        for (const index of dirty) {
          const node = nodes[index]!
          recent.set(node.id, JSON.stringify(node))
        }
      }
      if (!full && heartbeatRevision && options.oldestHeartbeatReader === 'segmented') {
        layout = await publish(file, heartbeatRevision, layout.segments, recent)
      } else if (checkpoint && recent.size >= arrayCheckpointRows && publishedChars >= checkpoint.rootChars) {
        await checkpoint.publish(JSON.parse(encodeRows(recent)), indexOf)
        layout = { segments: [], recent: new Map() }
        publishedChars = 0
      } else {
        publishedChars += await publishArray(file, recent)
        layout = { segments: [], recent }
      }
      deferred.clear()
      return layout
    },
  }
}
