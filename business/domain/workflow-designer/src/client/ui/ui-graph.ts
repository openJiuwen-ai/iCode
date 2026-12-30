// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { layerize, placeLayers, type Size } from '@icode-teams/internal-collab-ui/workflow-layout'
import type { EngineManifest, EngineManifestEdge, EngineManifestNode } from '../../contract.js'

export const NODE_WIDTH = 168
export const NODE_HEIGHT = 56
const NODE_W = NODE_WIDTH
const NODE_H = NODE_HEIGHT
export const CANVAS_PAD = 32
const LOOP_PAD = 14
const LOOP_HEADER = 26
const LOOP_MIN_WIDTH = NODE_W + LOOP_PAD * 2

const SVG_NS = 'http://www.w3.org/2000/svg'

export const KIND_LABEL: Record<EngineManifestNode['kind'], string> = {
  agent: 'Agent 节点', python: '处理节点', join: '汇合节点', loop: '循环容器',
}

export const STATE_MARK: Record<string, string> = {
  pending: '', running: '▶', retrying: '↻', awaiting_retry: '⏸',
  completed: '✓', failed: '✗', skipped: '⤼', cancelled: '⊘',
}

export interface GraphNodeFacts {
  facts(node: EngineManifestNode): string
}

export interface ManualLayout {
  outer: Map<string, { x: number; y: number }>
  body: Map<string, { x: number; y: number }>
}

export function emptyManualLayout(): ManualLayout {
  return { outer: new Map(), body: new Map() }
}

export interface GraphOptions {
  manifest: EngineManifest
  states?: Map<string, string>
  nodeAction?: string
  edgeAction?: string
  facts?: (node: EngineManifestNode) => string
  draggable?: boolean
  manual?: ManualLayout
  onManualChange?: (manual: ManualLayout) => void
}

export interface GraphView {
  element: HTMLElement
  size: { width: number; height: number }
  setZoom(zoom: number): void
  fitZoom(): number
  resetLayout(): void
}

export interface LoopRegion {
  x: number
  y: number
  width: number
  height: number
  headerHeight: number
  padding: number
}

export interface GraphLayout {
  positions: Map<string, { x: number; y: number }>
  regions: Map<string, LoopRegion>
  width: number
  height: number
}

export function layoutGraph(manifest: EngineManifest): GraphLayout {
  const byId = new Map(manifest.nodes.map(node => [node.id, node]))
  const bodyMembers = (node: EngineManifestNode): string[] =>
    [...new Set(node.loop?.body ?? [])].filter(id => id !== node.id && byId.has(id))
  const loops = manifest.nodes.filter(node => node.kind === 'loop' && bodyMembers(node).length > 0)
  const memberOf = new Map<string, string>()
  for (const loop of loops) {
    for (const id of bodyMembers(loop)) memberOf.set(id, loop.id)
  }

  const bodies = new Map<string, { positions: Map<string, { x: number; y: number }>; width: number; height: number }>()
  for (const loop of loops) {
    const ids = bodyMembers(loop)
    const edges = manifest.edges.filter(edge => ids.includes(edge.src) && ids.includes(edge.dst))
    const entry = loop.loop!.entry
    bodies.set(loop.id, placeLayers(layerize(ids, edges, ids.includes(entry) ? [entry] : undefined), () => ({ width: NODE_W, height: NODE_H })))
  }
  const containerSize = (loopId: string): Size => {
    const body = bodies.get(loopId)!
    return {
      width: Math.max(LOOP_MIN_WIDTH, body.width + LOOP_PAD * 2),
      height: LOOP_HEADER + LOOP_PAD + body.height + LOOP_PAD,
    }
  }

  const outerIds = manifest.nodes.filter(node => !memberOf.has(node.id)).map(node => node.id)
  const outerEdges = manifest.edges.filter(edge => !memberOf.has(edge.src) && !memberOf.has(edge.dst))
  const outer = placeLayers(
    layerize(outerIds, outerEdges, outerIds.includes(manifest.start) ? [manifest.start] : undefined),
    id => (bodies.has(id) ? containerSize(id) : { width: NODE_W, height: NODE_H }),
  )

  const positions = new Map(outer.positions)
  const regions = new Map<string, LoopRegion>()
  for (const loop of loops) {
    const origin = outer.positions.get(loop.id)
    if (!origin) continue
    const size = containerSize(loop.id)
    const region: LoopRegion = {
      x: origin.x, y: origin.y, width: size.width, height: size.height,
      headerHeight: LOOP_HEADER, padding: LOOP_PAD,
    }
    regions.set(loop.id, region)
    for (const [id, point] of bodies.get(loop.id)!.positions) {
      positions.set(id, {
        x: region.x + LOOP_PAD + point.x,
        y: region.y + LOOP_HEADER + LOOP_PAD + point.y,
      })
    }
  }

  let width = outer.width
  let height = outer.height
  for (const region of regions.values()) {
    width = Math.max(width, region.x + region.width)
    height = Math.max(height, region.y + region.height)
  }
  return { positions, regions, width, height }
}

export function edgeLabel(edge: EngineManifestEdge): string {
  if (edge.switch) return edge.switch.default ? '默认' : (edge.predicate ?? edge.switch.group)
  if (edge.conditional) return edge.predicate ?? '条件'
  return ''
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

export function renderGraph(options: GraphOptions): GraphView {
  const { manifest } = options
  const states = options.states ?? new Map<string, string>()
  const facts = options.facts ?? (() => '')
  const draggable = options.draggable === true
  const base = layoutGraph(manifest)
  const manual: ManualLayout = {
    outer: new Map(options.manual?.outer ?? []),
    body: new Map(options.manual?.body ?? []),
  }
  const owner = new Map<string, string>()
  for (const node of manifest.nodes) {
    if (node.parent_loop && base.regions.has(node.parent_loop) && !base.regions.has(node.id)) owner.set(node.id, node.parent_loop)
  }

  const nodePos = new Map<string, { x: number; y: number }>()
  const regionOf = new Map<string, LoopRegion>()
  function sync(): void {
    for (const [id, region] of base.regions) {
      const origin = manual.outer.get(id) ?? { x: region.x, y: region.y }
      regionOf.set(id, { ...region, x: origin.x, y: origin.y })
      nodePos.set(id, { x: origin.x, y: origin.y })
    }
    for (const node of manifest.nodes) {
      if (regionOf.has(node.id)) continue
      const fallback = base.positions.get(node.id) ?? { x: 0, y: 0 }
      const loopId = owner.get(node.id)
      if (!loopId) {
        nodePos.set(node.id, manual.outer.get(node.id) ?? fallback)
        continue
      }
      const region = regionOf.get(loopId)!
      const baseOrigin = base.regions.get(loopId)!
      const offset = manual.body.get(node.id) ?? { x: fallback.x - baseOrigin.x, y: fallback.y - baseOrigin.y }
      nodePos.set(node.id, { x: region.x + offset.x, y: region.y + offset.y })
    }
  }
  sync()

  const canvas = element('div', 'wd-canvas')
  if (draggable) canvas.dataset.draggable = 'true'
  const scale = element('div', 'wd-scale')
  const content = element('div', 'wd-graph')
  content.style.width = `${base.width}px`
  content.style.height = `${base.height}px`

  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'wd-edges')

  const size = { width: base.width + CANVAS_PAD * 2, height: base.height + CANVAS_PAD * 2 }
  let content_extent = { width: base.width, height: base.height }

  function applyExtent(): void {
    let width = base.width
    let height = base.height
    for (const point of nodePos.values()) {
      width = Math.max(width, point.x + NODE_W)
      height = Math.max(height, point.y + NODE_H)
    }
    for (const region of regionOf.values()) {
      width = Math.max(width, region.x + region.width)
      height = Math.max(height, region.y + region.height)
    }
    if (width === content_extent.width && height === content_extent.height) return
    content_extent = { width, height }
    size.width = width + CANVAS_PAD * 2
    size.height = height + CANVAS_PAD * 2
    content.style.width = `${width}px`
    content.style.height = `${height}px`
    svg.setAttribute('width', String(width))
    svg.setAttribute('height', String(height))
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
    scale.style.width = `${size.width}px`
    scale.style.height = `${size.height}px`
  }

  svg.setAttribute('width', String(base.width))
  svg.setAttribute('height', String(base.height))
  svg.setAttribute('viewBox', `0 0 ${base.width} ${base.height}`)

  const anchorOut = (id: string): { x: number; y: number } | null => {
    const region = regionOf.get(id)
    if (region) return { x: region.x + region.width, y: region.y + region.height / 2 }
    const point = nodePos.get(id)
    return point ? { x: point.x + NODE_W, y: point.y + NODE_H / 2 } : null
  }
  const anchorIn = (id: string): { x: number; y: number } | null => {
    const region = regionOf.get(id)
    if (region) return { x: region.x, y: region.y + region.height / 2 }
    const point = nodePos.get(id)
    return point ? { x: point.x, y: point.y + NODE_H / 2 } : null
  }

  const nodeBoxes = new Map<string, HTMLElement>()
  const containerBoxes = new Map<string, HTMLElement>()
  const drawn: Array<{ edge: EngineManifestEdge; path: SVGPathElement; hit?: SVGPathElement; label?: SVGTextElement; labelText: string }> = []

  for (const edge of manifest.edges) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('data-edge', edge.id)
    path.setAttribute('data-edge-src', edge.src)
    path.setAttribute('data-edge-dst', edge.dst)
    if (edge.conditional) path.setAttribute('data-conditional', 'true')
    if (edge.switch?.default) path.setAttribute('data-switch-default', 'true')
    svg.append(path)
    const entry: { edge: EngineManifestEdge; path: SVGPathElement; hit?: SVGPathElement; label?: SVGTextElement; labelText: string } = { edge, path, labelText: edgeLabel(edge) }
    if (options.edgeAction) {
      const hit = document.createElementNS(SVG_NS, 'path')
      hit.setAttribute('class', 'wd-edge-hit')
      hit.setAttribute('data-action', options.edgeAction)
      hit.setAttribute('data-edge-src', edge.src)
      hit.setAttribute('data-edge-dst', edge.dst)
      svg.append(hit)
      entry.hit = hit
    }
    if (entry.labelText) {
      const text = document.createElementNS(SVG_NS, 'text')
      text.textContent = entry.labelText
      svg.append(text)
      entry.label = text
    }
    drawn.push(entry)
  }

  function drawEdges(): void {
    for (const entry of drawn) {
      const from = anchorOut(entry.edge.src)
      const to = anchorIn(entry.edge.dst)
      if (!from || !to) continue
      const bend = Math.max(20, Math.abs(to.x - from.x) / 2)
      const d = `M${from.x},${from.y} C${from.x + bend},${from.y} ${to.x - bend},${to.y} ${to.x},${to.y}`
      entry.path.setAttribute('d', d)
      entry.hit?.setAttribute('d', d)
      if (entry.label) {
        entry.label.setAttribute('x', String(Math.round((from.x + to.x) / 2)))
        entry.label.setAttribute('y', String(Math.round((from.y + to.y) / 2 - 6)))
      }
    }
  }

  for (const [loopId, region] of regionOf) {
    const node = manifest.nodes.find(entry => entry.id === loopId)
    const box = element('div', 'wd-loop-box')
    box.dataset.loop = loopId
    box.dataset.nodeId = loopId
    box.dataset.kind = 'loop'
    box.dataset.state = states.get(loopId) ?? 'pending'
    if (options.nodeAction) {
      box.dataset.action = options.nodeAction
      box.dataset.node = loopId
    }
    const mark = STATE_MARK[box.dataset.state] ?? ''
    box.append(element('span', 'wd-loop-head', `${mark ? `${mark} ` : ''}循环 ${loopId} · ≤${node?.loop?.max_iterations ?? 1} 轮`))
    containerBoxes.set(loopId, box)
    content.append(box)
  }

  content.append(svg)

  for (const node of manifest.nodes) {
    if (regionOf.has(node.id)) continue
    const box = element('button', 'wd-node')
    box.type = 'button'
    box.dataset.nodeId = node.id
    box.dataset.kind = node.kind
    box.dataset.state = states.get(node.id) ?? 'pending'
    if (options.nodeAction) {
      box.dataset.action = options.nodeAction
      box.dataset.node = node.id
    } else {
      box.disabled = true
    }
    box.title = `${node.id}（${KIND_LABEL[node.kind]}）`
    const mark = STATE_MARK[box.dataset.state] ?? ''
    const idLine = element('span', 'wd-node-id', `${mark ? `${mark} ` : ''}${node.id}`)
    const badges: string[] = [KIND_LABEL[node.kind]]
    if (manifest.start === node.id) badges.unshift('START')
    if (manifest.outputs.includes(node.id)) badges.push('OUTPUT')
    const fact = facts(node)
    const kindLine = element('span', 'wd-node-kind', `${badges.join(' · ')}${fact ? ` · ${fact}` : ''}`)
    box.append(idLine, kindLine)
    nodeBoxes.set(node.id, box)
    content.append(box)
  }

  function paint(): void {
    for (const [id, box] of containerBoxes) {
      const region = regionOf.get(id)!
      box.style.left = `${region.x}px`
      box.style.top = `${region.y}px`
      box.style.width = `${region.width}px`
      box.style.height = `${region.height}px`
    }
    for (const [id, box] of nodeBoxes) {
      const point = nodePos.get(id) ?? { x: 0, y: 0 }
      box.style.left = `${point.x}px`
      box.style.top = `${point.y}px`
    }
  }
  paint()
  drawEdges()
  applyExtent()

  scale.append(content)
  canvas.append(scale)
  let zoom = 1
  const view: GraphView = {
    element: canvas,
    size,
    setZoom(value: number) {
      zoom = Math.max(0.1, Math.min(2, value))
      scale.style.transform = `scale(${zoom})`
      scale.style.width = `${size.width}px`
      scale.style.height = `${size.height}px`
      content.style.left = `${CANVAS_PAD}px`
      content.style.top = `${CANVAS_PAD}px`
    },
    fitZoom() {
      const available = canvas.clientWidth || size.width
      return Math.max(0.1, Math.min(1, (available - 16) / size.width))
    },
    resetLayout() {
      manual.outer.clear()
      manual.body.clear()
      sync()
      paint()
      drawEdges()
      applyExtent()
      options.onManualChange?.({ outer: new Map(), body: new Map() })
    },
  }
  view.setZoom(1)
  if (!draggable) return view

  const CLICK_TOLERANCE = 3
  const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max)
  let drag: { id: string; container: boolean; startX: number; startY: number; originX: number; originY: number; moved: boolean } | null = null
  let swallowClick = false

  function beginDrag(id: string, container: boolean, event: PointerEvent): void {
    if (event.button !== 0) return
    const origin = container ? regionOf.get(id) : nodePos.get(id)
    if (!origin) return
    drag = { id, container, startX: event.clientX, startY: event.clientY, originX: origin.x, originY: origin.y, moved: false }
    swallowClick = false
    ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
    event.stopPropagation()
  }

  canvas.addEventListener('pointermove', (event: PointerEvent) => {
    if (!drag) return
    const dx = (event.clientX - drag.startX) / zoom
    const dy = (event.clientY - drag.startY) / zoom
    if (!drag.moved && Math.abs(dx) < CLICK_TOLERANCE && Math.abs(dy) < CLICK_TOLERANCE) return
    drag.moved = true
    if (drag.container) {
      manual.outer.set(drag.id, { x: drag.originX + dx, y: drag.originY + dy })
    } else {
      const loopId = owner.get(drag.id)
      const region = loopId ? regionOf.get(loopId)! : undefined
      if (!region) {
        manual.outer.set(drag.id, { x: drag.originX + dx, y: drag.originY + dy })
      } else {
        manual.body.set(drag.id, {
          x: clamp(drag.originX - region.x + dx, region.padding, region.width - region.padding - NODE_W),
          y: clamp(drag.originY - region.y + dy, region.headerHeight + region.padding, region.height - region.padding - NODE_H),
        })
      }
    }
    sync()
    paint()
    drawEdges()
    applyExtent()
    options.onManualChange?.({ outer: new Map(manual.outer), body: new Map(manual.body) })
  })

  canvas.addEventListener('pointerup', () => {
    if (!drag) return
    if (drag.moved) swallowClick = true
    drag = null
  })

  canvas.addEventListener('click', event => {
    if (!swallowClick) return
    swallowClick = false
    event.stopPropagation()
    event.preventDefault()
  }, true)

  for (const [id, box] of nodeBoxes) box.addEventListener('pointerdown', event => beginDrag(id, false, event))
  for (const [id, box] of containerBoxes) box.addEventListener('pointerdown', event => beginDrag(id, true, event))

  return view
}
