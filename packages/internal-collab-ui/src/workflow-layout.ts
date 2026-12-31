// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface Size { width: number; height: number }

export function layerize(ids: string[], edges: { src: string; dst: string }[], roots: string[] | undefined): string[][] {
  const inside = new Set(ids)
  const outgoing = new Map<string, string[]>()
  const incoming = new Map<string, number>()
  for (const id of ids) {
    outgoing.set(id, [])
    incoming.set(id, 0)
  }
  for (const edge of edges) {
    if (!inside.has(edge.src) || !inside.has(edge.dst)) continue
    outgoing.get(edge.src)?.push(edge.dst)
    incoming.set(edge.dst, (incoming.get(edge.dst) ?? 0) + 1)
  }
  const depth = new Map<string, number>()
  const starts = roots?.length ? roots.filter(id => inside.has(id)) : ids.filter(id => (incoming.get(id) ?? 0) === 0)
  const queue = [...starts]
  for (const id of starts) depth.set(id, 0)
  let guard = 0
  while (queue.length && guard < 10000) {
    guard += 1
    const current = queue.shift()!
    const base = depth.get(current) ?? 0
    for (const next of outgoing.get(current) ?? []) {
      const known = depth.get(next)
      if (known === undefined || known < base + 1) {
        depth.set(next, base + 1)
        queue.push(next)
      }
    }
  }
  const layers: string[][] = []
  const push = (level: number, id: string) => {
    while (layers.length <= level) layers.push([])
    layers[level]!.push(id)
  }
  for (const id of ids) push(depth.get(id) ?? 0, id)
  return layers
}

export function placeLayers(layers: string[][], sizeOf: (id: string) => Size, gapX = 72, gapY = 40, minWidth = 168, minHeight = 56): { positions: Map<string, { x: number; y: number }>; width: number; height: number } {
  const positions = new Map<string, { x: number; y: number }>()
  let x = 0
  let maxY = 0
  for (const layer of layers) {
    if (!layer.length) continue
    let columnWidth = 0
    let y = 0
    for (const id of layer.slice().sort()) {
      const size = sizeOf(id)
      positions.set(id, { x, y })
      y += size.height + gapY
      columnWidth = Math.max(columnWidth, size.width)
    }
    maxY = Math.max(maxY, y - gapY)
    x += columnWidth + gapX
  }
  return { positions, width: Math.max(x - gapX, minWidth), height: Math.max(maxY, minHeight) }
}
