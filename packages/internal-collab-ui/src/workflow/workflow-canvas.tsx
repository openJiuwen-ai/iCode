// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Alert, Avatar, Button, Space, Tooltip } from 'antd'
import { AimOutlined, CheckOutlined, ExclamationCircleOutlined, ExpandAltOutlined, FileTextOutlined, FullscreenOutlined, InfoCircleOutlined, MinusOutlined, PartitionOutlined, PlusOutlined, ShrinkOutlined } from '@ant-design/icons'
import { prefersReducedMotion } from '@icode-teams/plugin-sdk/ui'
import type { ExperienceWorkflowEdge } from '@icode-teams/plugin-sdk/ui/workspace'

export interface CanvasNode { id: string; title: string; subtitle?: string; subtitleStatus?: string; status?: string; color?: string; pending?: boolean; join?: 'all' | 'any'; diff?: '新增' | '修改' | '删除' }

const edgeBadgeMeta: Record<ExperienceWorkflowEdge['kind'], { text: string; color: string; bg: string } | undefined> = {
  dependency: undefined,
  conditional: { text: '◇ 条件', color: 'var(--ui-color-primary)', bg: 'var(--ui-color-primary-soft)' },
  information: { text: '⇢ 信息', color: 'var(--ui-color-muted)', bg: 'var(--ui-color-fill)' },
  rework: { text: '↺ 返工', color: 'var(--ui-color-warning)', bg: 'var(--ui-color-warning-soft)' },
}

export function WorkflowCanvas({ nodes, edges, selected, selectedEdge, edgeDiffs, onSelect, onSelectEdge, renderNodeOwner, renderNodeStatus, stretch = false, template = false }: {
  nodes: CanvasNode[]; edges: ExperienceWorkflowEdge[]; selected: string; selectedEdge?: number;
  edgeDiffs?: Array<'新增' | '删除' | undefined>;
  onSelect(id: string): void; onSelectEdge?(index: number): void;
  renderNodeOwner?(node: CanvasNode, content: ReactNode): ReactNode;
  renderNodeStatus?(node: CanvasNode, content: ReactNode): ReactNode;
  stretch?: boolean;
  template?: boolean;
}) {
  const marker = useId().replace(/:/g, '')
  const [zoom, setZoom] = useState(1)
  const [expanded, setExpanded] = useState(false)
  const [overflowRight, setOverflowRight] = useState(false)
  const [overflowLeft, setOverflowLeft] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const userZoomed = useRef(false)
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const nodeWidth = template ? 228 : 192, rankStep = template ? 292 : 248

  const layout = useMemo(() => {
    const ids = new Set(nodes.map(node => node.id)), ranks = new Map(nodes.map(node => [node.id, 0]))
    const valid = edges.filter(edge => ids.has(edge.from) && ids.has(edge.to) && (edge.kind === 'dependency' || edge.kind === 'conditional'))
    const indegrees = new Map(nodes.map(node => [node.id, valid.filter(edge => edge.to === node.id).length]))
    const incomingCount = new Map(nodes.map(node => [node.id, valid.filter(edge => edge.to === node.id).length]))
    const queue = nodes.filter(node => indegrees.get(node.id) === 0).map(node => node.id)
    for (let at = 0; at < queue.length; at++) for (const edge of valid.filter(item => item.from === queue[at])) {
      ranks.set(edge.to, Math.max(ranks.get(edge.to)!, ranks.get(edge.from)! + 1))
      indegrees.set(edge.to, indegrees.get(edge.to)! - 1)
      if (indegrees.get(edge.to) === 0) queue.push(edge.to)
    }
    const groups = new Map<number, CanvasNode[]>()
    nodes.forEach(node => { const rank = ranks.get(node.id)!; groups.set(rank, [...groups.get(rank) ?? [], node]) })
    const maxRank = Math.max(0, ...ranks.values())
    const showStages = !template && maxRank >= 3
    const rowCount = Math.max(1, ...[...groups.values()].map(group => group.length)), positions = new Map<string, { x: number; y: number }>()
    const rowPitch = template ? 120 : 104, topPad = template ? 28 : (showStages ? 36 : 16)
    for (const [rank, group] of groups) group.forEach((node, row) => positions.set(node.id, { x: 24 + rank * rankStep, y: topPad + ((rowCount - group.length) / 2 + row) * rowPitch }))
    const hasBackward = edges.some(edge => {
      const a = positions.get(edge.from), b = positions.get(edge.to)
      return !!(a && b && (edge.kind === 'rework' || b.x <= a.x))
    })
    const bottomPad = template ? 24 : (hasBackward ? 44 : 22)
    const worldHeight = template ? rowCount * 120 + 24 : Math.max(142, rowCount * rowPitch + topPad + bottomPad - (rowPitch - 88))
    const stages = [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([rank, group]) => ({
      rank,
      x: 24 + rank * rankStep,
      total: group.length,
      done: group.filter(item => item.status === '已完成' || item.status === '不适用').length,
    }))
    return {
      positions,
      incomingCount,
      stages,
      showStages,
      width: template ? maxRank * rankStep + nodeWidth + 48 : Math.max(540, maxRank * rankStep + nodeWidth + 48),
      worldHeight,
      invalid: edges.filter(edge => !ids.has(edge.from) || !ids.has(edge.to)),
    }
  }, [nodes, edges, template, nodeWidth, rankStep])

  const canExpand = !template && !stretch && layout.worldHeight > 256
  const viewportHeight = template ? layout.worldHeight : Math.min(expanded ? 480 : 256, layout.worldHeight)

  const syncOverflow = () => {
    const el = scroll.current
    if (!el) return
    setOverflowLeft(el.scrollLeft > 4)
    setOverflowRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 4)
  }

  const fit = () => {
    if (!scroll.current) return
    userZoomed.current = false
    const wRatio = (scroll.current.clientWidth - 24) / layout.width
    const hRatio = (scroll.current.clientHeight - (template ? 42 : 16)) / layout.worldHeight
    setZoom(Math.min(1, Math.max(0.25, Math.min(wRatio, hRatio))))
    scroll.current.scrollTo(0, 0)
  }

  const graphSignature = useMemo(() => nodes.map(n => n.id).join(','), [nodes])
  useLayoutEffect(() => {
    userZoomed.current = false
  }, [graphSignature])

  useLayoutEffect(() => {
    if (!scroll.current) return
    const element = scroll.current
    const resize = () => {
      if (template) {
        setZoom(Math.min(1, Math.max(0.2, (element.clientWidth - 24) / layout.width, element.clientWidth < 500 ? 0.75 : 0.2), Math.max(0.2, (element.clientHeight - 42) / layout.worldHeight)))
      } else if (!userZoomed.current && element.clientWidth > 0) {
        if (layout.width > element.clientWidth - 16) {
          const wRatio = (element.clientWidth - 16) / layout.width
          setZoom(Math.min(1, Math.max(0.55, Number(wRatio.toFixed(2)))))
        } else {
          setZoom(1)
        }
      }
      syncOverflow()
    }
    resize()
    const observer = new ResizeObserver(resize); observer.observe(element)
    return () => observer.disconnect()
  }, [template, layout.width, layout.worldHeight, graphSignature])

  useEffect(() => {
    syncOverflow()
  }, [zoom, layout.width, layout.worldHeight])

  useEffect(() => {
    if (template || !scroll.current || !layout.positions.has(selected)) return
    const el = scroll.current, p = layout.positions.get(selected)!
    const left = p.x * zoom, right = (p.x + nodeWidth) * zoom, top = p.y * zoom, bottom = (p.y + 88) * zoom
    const nextLeft = left < el.scrollLeft + 16 ? Math.max(0, left - 24) : right > el.scrollLeft + el.clientWidth - 16 ? right - el.clientWidth + 24 : el.scrollLeft
    const nextTop = top < el.scrollTop + 12 ? Math.max(0, top - 20) : bottom > el.scrollTop + el.clientHeight - 12 ? bottom - el.clientHeight + 24 : el.scrollTop
    if (nextLeft !== el.scrollLeft || nextTop !== el.scrollTop) el.scrollTo({ left: nextLeft, top: nextTop, behavior: prefersReducedMotion() ? 'instant' : 'smooth' })
  }, [selected, template, zoom, layout.positions, nodeWidth])

  const allPositions = useMemo(() => [...layout.positions.entries()], [layout.positions])

  return <section aria-label="任务流画布" style={{ position: 'relative', borderBottom: '1px solid var(--ui-color-border)', background: 'var(--ui-color-surface-sunken)', ...(!template ? { paddingBottom: 42, boxSizing: 'border-box' } : {}), ...(stretch ? { flex: template ? '0 0 30%' : '1 1 48%', minHeight: template ? 170 : 120, maxHeight: template ? 240 : undefined, overflow: 'hidden' } : {}) }}>
    {layout.invalid.length > 0 && <Alert type="error" title={`关系引用缺失节点：${layout.invalid.map(edge => `${edge.from} → ${edge.to}`).join('；')}`} />}
    <div ref={scroll} onScroll={syncOverflow} style={{ height: stretch ? '100%' : viewportHeight, overflow: 'auto', cursor: 'grab', backgroundImage: template ? 'radial-gradient(var(--ui-color-border) 0.9px, transparent 1px)' : 'radial-gradient(var(--ui-color-border) 0.6px, transparent 0.7px)', backgroundSize: template ? '16px 16px' : '20px 20px' }} onPointerDown={event => {
      const target = event.target as Element
      if (!event.currentTarget.contains(target) || target.closest('button, [role="button"]')) return
      drag.current = { x: event.clientX, y: event.clientY, left: scroll.current!.scrollLeft, top: scroll.current!.scrollTop }; event.currentTarget.setPointerCapture(event.pointerId)
    }} onPointerMove={event => { if (drag.current && scroll.current) { scroll.current.scrollLeft = drag.current.left - event.clientX + drag.current.x; scroll.current.scrollTop = drag.current.top - event.clientY + drag.current.y } }} onPointerUp={() => { drag.current = null }} onPointerCancel={() => { drag.current = null }}>
      <div style={template ? { display: 'grid', placeItems: 'center', minWidth: '100%', width: 'max-content', height: '100%', minHeight: layout.worldHeight * zoom + 42, paddingBottom: 42, boxSizing: 'border-box' } : undefined}><div style={{ width: layout.width * zoom, height: layout.worldHeight * zoom, position: 'relative' }}><div style={{ width: layout.width, height: layout.worldHeight, transform: `scale(${zoom})`, transformOrigin: 'top left', position: 'relative' }}>
        {layout.showStages && layout.stages.map(stage => (
          <div key={`stage:${stage.rank}`} aria-hidden="true" style={{ position: 'absolute', left: stage.x, top: 8, width: nodeWidth, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 4px', fontSize: 11, color: 'var(--ui-color-faint)', fontVariantNumeric: 'tabular-nums', pointerEvents: 'none' }}>
            <span>阶段 {stage.rank + 1}{stage.total > 1 ? ` · 并行 ${stage.total}` : ''}</span>
            <span>{stage.done}/{stage.total}</span>
          </div>
        ))}
        <svg aria-label="任务节点关系" width={layout.width} height={layout.worldHeight} style={{ position: 'absolute', inset: 0 }}>
          <defs><marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6" fill="context-stroke" /></marker></defs>
          {edges.map((edge, index) => {
            const a = layout.positions.get(edge.from), b = layout.positions.get(edge.to)
            if (!a || !b) return null
            const isBackward = edge.kind === 'rework' || b.x <= a.x
            const hasBlockingIntermediate = !isBackward && b.x - (a.x + nodeWidth) > rankStep - 20 && allPositions.some(([id, pos]) => id !== edge.from && id !== edge.to && pos.x > a.x + 10 && pos.x < b.x - 10 && Math.abs(pos.y - a.y) < 48 && Math.abs(pos.y - b.y) < 48)
            let d: string
            let labelX: number
            let labelY: number
            if (isBackward) {
              const sx = a.x + nodeWidth * 0.55, sy = a.y + 88
              const ex = b.x + nodeWidth * 0.45, ey = b.y + 88
              const loopY = Math.max(a.y, b.y) + 88 + 26
              d = `M${sx},${sy} C${sx},${loopY} ${ex},${loopY} ${ex},${ey + 2}`
              labelX = (sx + ex) / 2
              labelY = loopY - 6
            } else if (hasBlockingIntermediate) {
              const sx = a.x + nodeWidth, sy = a.y + 22
              const ex = b.x - 2, ey = b.y + 22
              const archY = Math.max(10, Math.min(a.y, b.y) - 18)
              d = `M${sx},${sy} C${sx + 44},${archY} ${ex - 44},${archY} ${ex},${ey}`
              labelX = (sx + ex) / 2
              labelY = archY + 5
            } else {
              const sx = a.x + nodeWidth, sy = a.y + 44
              const ex = b.x - 2, ey = b.y + 44
              const dx = Math.max(28, (ex - sx) * 0.46)
              d = `M${sx},${sy} C${sx + dx},${sy} ${ex - dx},${ey} ${ex},${ey}`
              if (ex - sx > rankStep * 0.6) {
                const targetX = ex - (rankStep - nodeWidth) / 2 + 1
                let lo = 0.5, hi = 0.98
                for (let step = 0; step < 8; step++) {
                  const mid = (lo + hi) / 2, u = 1 - mid
                  const cx = u * u * u * sx + 3 * u * u * mid * (sx + dx) + 3 * u * mid * mid * (ex - dx) + mid * mid * mid * ex
                  if (cx < targetX) lo = mid; else hi = mid
                }
                const t = (lo + hi) / 2, u = 1 - t
                labelX = u * u * u * sx + 3 * u * u * t * (sx + dx) + 3 * u * t * t * (ex - dx) + t * t * t * ex
                labelY = u * u * u * sy + 3 * u * u * t * sy + 3 * u * t * t * ey + t * t * t * ey
              } else {
                labelX = (sx + ex) / 2
                labelY = (sy + ey) / 2
              }
            }
            const active = selectedEdge === index || edge.from === selected || edge.to === selected
            const stroke = edgeDiffs?.[index] === '删除' ? 'var(--ui-color-danger)' : edgeDiffs?.[index] === '新增' ? 'var(--ui-color-success)' : active ? 'var(--ui-color-primary)' : edge.kind === 'rework' ? 'var(--ui-color-warning)' : edge.kind === 'conditional' ? 'var(--ui-color-primary)' : 'var(--ui-color-faint)'
            const name = `${edgeDiffs?.[index] ?? ''}关系 ${index + 1}：${edge.from} → ${edge.to} · ${edge.kind === 'dependency' ? '硬依赖' : edge.kind === 'information' ? '信息关联' : edge.kind === 'conditional' ? '条件依赖' : '返工'}`
            const badge = !template ? edgeBadgeMeta[edge.kind] : undefined
            return <g key={index} role={onSelectEdge ? 'button' : undefined} tabIndex={onSelectEdge ? 0 : undefined} aria-label={name} onClick={() => onSelectEdge?.(index)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelectEdge?.(index) } }} style={{ cursor: onSelectEdge ? 'pointer' : undefined }}>
              <path d={d} fill="none" stroke="transparent" strokeWidth={18} />
              <path d={d} fill="none" stroke={stroke} strokeOpacity={active || edge.kind !== 'dependency' ? 0.95 : 0.65} strokeWidth={selectedEdge === index ? 2.5 : active ? 1.8 : 1.35} strokeDasharray={edge.kind === 'dependency' ? undefined : edge.kind === 'rework' ? '4 3' : '5 4'} markerEnd={`url(#${marker})`}><title>{name}{edge.condition ? ` · ${edge.condition.nodeId}.${edge.condition.output} = ${JSON.stringify(edge.condition.equals)}` : ''}</title></path>
              {badge && <g transform={`translate(${labelX}, ${labelY})`} style={{ pointerEvents: 'none' }}>
                <rect x={-22} y={-8} width={44} height={16} rx={8} fill="var(--ui-color-surface)" stroke={stroke} strokeOpacity={0.55} strokeWidth={1} />
                <text x={0} y={3.5} textAnchor="middle" fontSize={9.5} fontWeight={500} fill={badge.color}>{badge.text}</text>
              </g>}
            </g>
          })}
        </svg>
        {nodes.map((node, index) => {
          const p = layout.positions.get(node.id)!, active = selected === node.id && selectedEdge === undefined
          const bypassed = node.status === '不适用'
          const inDeps = layout.incomingCount.get(node.id) ?? 0
          const ownerContent = <>{node.subtitle && !template && <Avatar size={16} style={{ flexShrink: 0, color: 'var(--ui-color-primary)', background: 'var(--ui-color-primary-soft)', fontSize: 10 }}>{node.subtitle.slice(0, 1)}</Avatar>}<span title={node.subtitle} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.subtitle}</span>{node.subtitleStatus && <span style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>{node.subtitleStatus}</span>}</>
          const statusContent = <>{node.diff ?? <>{node.status === '已完成' ? <CheckOutlined style={{ marginRight: 3 }} /> : node.status ? '• ' : ''}{node.status}</>}</>
          const hasControls = Boolean(renderNodeOwner || renderNodeStatus)
          const title = <div style={{ display: 'flex', gap: template ? 12 : 6, alignItems: 'center', fontSize: template ? 16 : 12.5, fontWeight: 600 }}>
              <FileTextOutlined style={{ color: active ? 'var(--ui-color-primary)' : 'var(--ui-color-muted)', fontSize: template ? 22 : 13, flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: bypassed && !active ? 'var(--ui-color-muted)' : undefined, textDecoration: node.diff === '删除' || bypassed ? 'line-through' : undefined }}>{node.title}</span>
              {!template && inDeps >= 2 && <span title={node.join === 'any' ? `任一前置完成后可开始（共 ${inDeps} 项）` : `全部 ${inDeps} 项前置完成后开始`} style={{ marginLeft: 'auto', flexShrink: 0, fontSize: 9.5, fontWeight: 500, padding: '0 5px', borderRadius: 4, background: 'var(--ui-color-fill)', color: 'var(--ui-color-muted)' }}>{node.join === 'any' ? '任一' : `汇聚${inDeps}`}</span>}
              {node.pending && <ExclamationCircleOutlined style={{ marginLeft: inDeps >= 2 ? 2 : 'auto', flexShrink: 0, color: 'var(--ui-color-warning)' }} />}
            </div>
          const footer = <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginLeft: template ? 34 : undefined, fontSize: template ? 13 : 11, gap: 6 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--ui-color-muted)', minWidth: 0, flex: 1 }}>{renderNodeOwner ? renderNodeOwner(node, ownerContent) : ownerContent}</span>
              <span style={{ color: node.color, whiteSpace: 'nowrap', fontWeight: 500, flexShrink: 0 }}>{renderNodeStatus ? renderNodeStatus(node, statusContent) : statusContent}</span>
            </div>
          return <div key={`${node.id}:${index}`} style={{ position: 'absolute', left: p.x, top: p.y, width: nodeWidth, height: 88, opacity: node.diff === '删除' ? 0.65 : 1 }}>
            <Button aria-label={`节点 ${node.title}`} aria-pressed={active} onClick={() => onSelect(node.id)} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', padding: template ? '18px 20px' : '11px 12px', textAlign: 'left', display: 'block', borderRadius: template ? 10 : 8, borderStyle: bypassed ? 'dashed' : 'solid', boxShadow: active ? '0 0 0 2px var(--ui-color-primary-ghost)' : 'none', borderColor: node.diff === '删除' ? 'var(--ui-color-danger)' : node.diff === '新增' ? 'var(--ui-color-success)' : active || node.diff === '修改' ? 'var(--ui-color-primary)' : 'var(--ui-color-border)', background: active ? 'var(--ui-color-primary-soft)' : 'var(--ui-color-surface)' }}>
              <div style={{ height: '100%', color: 'var(--ui-color-text)', lineHeight: 1.5 }}>{title}{!hasControls && <div style={{ marginTop: template ? 7 : 18 }}>{footer}</div>}</div>
            </Button>
            {hasControls && <div style={{ position: 'absolute', left: template ? 20 : 12, right: template ? 20 : 12, top: template ? 49 : 48, pointerEvents: 'none', lineHeight: 1.5 }}>{footer}</div>}
          </div>
        })}
      </div></div></div>
    </div>
    {overflowLeft && <div aria-hidden="true" style={{ position: 'absolute', left: 0, top: 0, bottom: template ? 0 : 42, width: 28, pointerEvents: 'none', background: 'linear-gradient(to right, var(--ui-color-surface-sunken), transparent)' }} />}
    {overflowRight && <div aria-hidden="true" style={{ position: 'absolute', right: 0, top: 0, bottom: template ? 0 : 42, width: 32, pointerEvents: 'none', background: 'linear-gradient(to left, var(--ui-color-surface-sunken), transparent)' }} />}
    <Tooltip title="实线：硬依赖；◇ 条件依赖；⇢ 信息参考；↺ 返工回退；汇聚N：需等待全部前置完成。点击节点查看要求与成果。"><span style={{ position: 'absolute', left: 12, bottom: 8, display: 'inline-flex', gap: 4, alignItems: 'center', color: 'var(--ui-color-muted)', fontSize: 12, cursor: 'help', padding: '2px 6px', borderRadius: 6, background: 'var(--ui-color-surface)' }}><InfoCircleOutlined /></span></Tooltip>
    <div style={{ position: 'absolute', right: 10, bottom: 7, padding: 2, border: '1px solid var(--ui-color-border)', borderRadius: 7, background: 'var(--ui-color-surface)' }}><Space size={1}>
      <Button size="small" type="text" icon={<MinusOutlined />} aria-label="缩小任务流" onClick={() => { userZoomed.current = true; setZoom(Math.max(0.25, +(zoom - 0.1).toFixed(2))) }} /><span style={{ padding: '0 4px', fontSize: 11, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>{Math.round(zoom * 100)}%</span><Button size="small" type="text" icon={<PlusOutlined />} aria-label="放大任务流" onClick={() => { userZoomed.current = true; setZoom(Math.min(2, +(zoom + 0.1).toFixed(2))) }} />
      <Tooltip title="重置 100% 缩放"><Button size="small" type="text" icon={<PartitionOutlined />} aria-label="自动布局" onClick={() => { userZoomed.current = true; setZoom(1); scroll.current?.scrollTo(0, 0) }} /></Tooltip>
      <Tooltip title="适合全部"><Button size="small" type="text" icon={<FullscreenOutlined />} aria-label="适合全部" onClick={fit} /></Tooltip>
      {canExpand && <Tooltip title={expanded ? '恢复紧凑画布高度' : '展开全高画布'}><Button size="small" type="text" icon={expanded ? <ShrinkOutlined /> : <ExpandAltOutlined />} aria-label={expanded ? '恢复紧凑画布高度' : '展开全高画布'} onClick={() => setExpanded(value => !value)} /></Tooltip>}
      <Tooltip title="聚焦节点"><Button size="small" type="text" icon={<AimOutlined />} aria-label="聚焦节点" disabled={!layout.positions.has(selected)} onClick={() => { const p = layout.positions.get(selected)!; scroll.current!.scrollTo({ left: Math.max(0, p.x * zoom - scroll.current!.clientWidth / 2 + 95 * zoom), top: Math.max(0, p.y * zoom - 80), behavior: prefersReducedMotion() ? 'instant' : 'smooth' }) }} /></Tooltip>
    </Space></div>
  </section>
}
