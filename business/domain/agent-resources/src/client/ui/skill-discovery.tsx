// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button, Checkbox, Empty, Flex, Input, Modal, Select, notification } from 'antd'
import { DownOutlined, FolderOpenOutlined, ReloadOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons'
import { ui } from '@icode-teams/plugin-sdk/ui'
import type { CandidateReference, DiscoveryApi, DiscoveryPlan, DiscoverySettings, LocationResult, SkillHit } from '../../shared/skill-discovery.js'
import { displayLocations, groupResults, initialLimit, matches, reason, resultProblem, retainedActivities, type RowActivity } from './discovery-model.js'
import { DirectoryPath, LocationDialog } from './discovery-settings.js'

function candidateReference(plan: DiscoveryPlan, hit: SkillHit): CandidateReference {
  return { candidateId: hit.candidateId, locationId: hit.locationId, planId: plan.planId, revision: plan.revision }
}
function SkillPreview({ hit, describe }: { hit: SkillHit; describe?: () => Promise<string | null> }) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<{ text?: string | null; error?: string }>()
  const request = useRef(0)
  const toggle = async () => {
    const generation = ++request.current
    setOpen(!open)
    if (open || !describe) return
    setPreview(undefined)
    try {
      const text = await describe()
      if (generation === request.current) setPreview({ text })
    } catch (cause) {
      if (generation === request.current) setPreview({ error: reason(cause) })
    }
  }
  return <div style={{ flex: '1 1 180px', minWidth: 0 }}>
    <Button type="text" disabled={!describe} aria-expanded={open} icon={open ? <DownOutlined aria-hidden /> : <RightOutlined aria-hidden />}
      style={{ height: 'auto', whiteSpace: 'normal', maxWidth: '100%', textAlign: 'left' }} onClick={toggle}>
      <span>{hit.parent && <span style={{ color: 'var(--ui-color-text-secondary)' }}>{hit.parent} / </span>}{hit.name}</span>
    </Button>
    {open && <Flex vertical gap={4} style={{ padding: '4px 12px 6px 32px' }}>
      {preview?.error ? <span role="alert">{preview.error}</span> : <span role="status" style={{ whiteSpace: 'pre-wrap' }}>{preview ? preview.text ?? '暂无简介' : '正在读取简介…'}</span>}
      <DirectoryPath path={hit.entry} />
    </Flex>}
  </div>
}
interface Props {
  api: DiscoveryApi
  active: boolean
  added(cardId: string): Promise<void>
  showAdded(cardId: string): Promise<void>
}
export function SkillDiscovery({ api, active, added, showAdded }: Props) {
  const [plan, setPlan] = useState<DiscoveryPlan>()
  const [results, setResults] = useState(new Map<string, LocationResult>())
  const [ready, setReady] = useState(new Set<string>())
  const [failures, setFailures] = useState(new Map<string, string>())
  const [activities, setActivities] = useState(new Map<string, RowActivity>())
  const [locations, setLocations] = useState<{ settings: DiscoverySettings; target?: string }>()
  const [recent, setRecent] = useState<string[]>([]), [progress, setProgress] = useState(0)
  const [query, setQuery] = useState(''), [source, setSource] = useState('')
  const [pendingOnly, setPendingOnly] = useState(false)
  const [feedback, feedbackHolder] = notification.useNotification()
  const [error, setError] = useState(''), [opening, setOpening] = useState(false)
  const [expanded, setExpanded] = useState(new Map<string, boolean>()), [limits, setLimits] = useState(new Map<string, number>())
  const [detail, setDetail] = useState<RowActivity>()
  const round = useRef(0), currentPlan = useRef<DiscoveryPlan | undefined>(undefined), running = useRef(false)
  const node = useRef<HTMLDivElement>(null), anchor = useRef<{ id: string; y: number } | undefined>(undefined)
  const adding = useRef(new Set<string>())
  const [busy, setBusy] = useState(new Set<string>())
  const remember = useCallback(() => {
    const first = [...(node.current?.querySelectorAll<HTMLElement>('[data-hit]') ?? [])].find(row => row.getBoundingClientRect().top >= 0)
    if (first) anchor.current = { id: first.dataset.hit!, y: first.getBoundingClientRect().top }
  }, [])
  useLayoutEffect(() => {
    const saved = anchor.current
    if (!saved) return
    anchor.current = undefined
    const row = [...(node.current?.querySelectorAll<HTMLElement>('[data-hit]') ?? [])].find(item => item.dataset.hit === saved.id)
    if (!row) return
    let parent = row.parentElement
    while (parent && !/auto|scroll/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement
    const host = parent ?? document.scrollingElement
    if (host) host.scrollTop += row.getBoundingClientRect().top - saved.y
  }, [results])
  const cancel = useCallback((previous?: DiscoveryPlan) => {
    if (!previous) return
    void api.cancel(previous.planId).catch(cause => setError(reason(cause)))
  }, [api])
  const withdraw = useCallback((id: string, message: string) => {
    const omit = <T extends DiscoverySettings,>(settings: T) => ({
      ...settings, locations: settings.locations.filter(row => row.id !== id), selected: settings.selected.filter(key => key !== id),
      issues: [...new Set([...settings.issues, message])], projectsUnavailable: true,
    })
    if (currentPlan.current) currentPlan.current = omit(currentPlan.current)
    setPlan(previous => previous && omit(previous))
    setLocations(previous => previous && { ...previous, settings: omit(previous.settings) })
    setSource(previous => previous === id || (currentPlan.current?.selected.length ?? 0) < 2 ? '' : previous)
    setDetail(previous => previous?.hit.locationId === id ? undefined : previous)
    setResults(previous => { const next = new Map(previous); next.delete(id); return next })
    setFailures(previous => { const next = new Map(previous); next.delete(id); return next })
    setReady(previous => { const next = new Set(previous); next.delete(id); return next })
    setActivities(previous => new Map([...previous].filter(([, row]) => row.hit.locationId !== id)))
  }, [])
  const scan = useCallback(async (request: DiscoveryPlan, id: string) => {
    let message = ''
    try {
      const result = await api.scan(request.planId, id)
      if (request.planId !== currentPlan.current?.planId || !currentPlan.current.selected.includes(id)) return
      if (result.locationId !== id) throw new Error('发现位置响应不匹配')
      if (result.withdrawn) { withdraw(id, result.withdrawn); return }
      setActivities(old => retainedActivities(old, result))
      message = resultProblem(result)
      remember()
      setReady(old => new Set(old).add(id))
      setResults(previous => new Map(previous).set(id, result))
    } catch (cause) {
      if (request.planId !== currentPlan.current?.planId || !currentPlan.current.selected.includes(id)) return
      message = reason(cause)
      setReady(old => { const next = new Set(old); next.delete(id); return next })
      setActivities(old => new Map([...old].filter(([, row]) => row.hit.locationId !== id)))
      setResults(previous => { const next = new Map(previous); next.delete(id); return next })
    }
    setFailures(previous => {
      const next = new Map(previous)
      if (message) next.set(id, message); else next.delete(id)
      return next
    })
  }, [api, remember, withdraw])
  const refresh = useCallback(async (force: boolean, newlySelected: string[] = [], saved = false) => {
    if (!force && running.current) return
    const generation = ++round.current
    running.current = true
    const current = () => generation === round.current
    const previous = currentPlan.current
    currentPlan.current = undefined
    cancel(previous)
    setReady(new Set())
    setFailures(new Map())
    setProgress(-1); setError(''); setRecent(newlySelected)
    if (previous?.locations.some(location => location.kind === 'project')) {
      const local = previous.locations.filter(row => row.kind !== 'project')
      setPlan({ ...previous, locations: local })
      setResults(old => new Map([...old].filter(([id]) => local.some(location => location.id === id))))
    }
    if (saved) { setResults(new Map()); setPlan(undefined); setFailures(new Map()) }
    setActivities(old => new Map([...old].filter(([, row]) => row.result.state === 'confirmation' || !force && row.result.state !== 'adding')))
    setDetail(undefined)
    try {
      let request = await api.plan(force, 'local')
      if (!request || !Array.isArray(request.locations) || !Array.isArray(request.selected) || !request.planId) throw new Error('发现响应无效，请升级组件')
      if (!current()) { cancel(request); return }
      const started = new Set<string>()
      let early: Promise<void>[] = []
      if (request.pending) {
        const first = request
        currentPlan.current = first
        const retained = previous?.revision === first.revision ? previous.locations.filter(row => row.kind === 'agent') : []
        setPlan({ ...first, locations: [...first.locations, ...retained] })
        setResults(old => new Map([...old].filter(([id]) => previous?.revision === first.revision && (first.selected.includes(id) || retained.some(row => row.id === id)))))
        const ids = [...first.selected].sort((a, b) => Number(newlySelected.includes(b)) - Number(newlySelected.includes(a))).slice(0, 3)
        early = ids.map(id => {
          started.add(id)
          return scan(first, id)
        })
        request = await api.plan(force, { resume: first.planId })
        if (!current()) return
        if (request.pending || request.planId !== first.planId || request.revision !== first.revision) throw new Error('发现范围已变化，请重新查找')
      }
      currentPlan.current = request
      setPlan(request)
      setActivities(old => new Map([...old].filter(([, row]) => request.selected.includes(row.hit.locationId))))
      if (!request.selected.length) setQuery('')
      setFailures(old => new Map([...old].filter(([id]) => started.has(id) && request.selected.includes(id))))
      setResults(old => new Map([...old].filter(([id]) => (started.has(id) || previous?.revision === request.revision) && request.selected.includes(id))))
      setSource(old => request.selected.length < 2 || !request.selected.includes(old) || newlySelected.some(id => id !== old) ? '' : old)
      const todo = request.selected.filter(id => !started.has(id)).sort((a, b) => Number(newlySelected.includes(b)) - Number(newlySelected.includes(a)))
      setProgress(todo.length + early.length)
      const worker = async () => {
        while (current() && todo.length) {
          const id = todo.shift()!
          await scan(request, id)
          if (current()) setProgress(count => count - 1)
        }
      }
      const finishEarly = early.map(async done => {
        await done
        if (current()) setProgress(count => count - 1)
        await worker()
      })
      await Promise.all([...finishEarly, ...Array.from({ length: Math.min(4 - early.length, todo.length) }, worker)])
    } catch (cause) {
      if (current()) {
        cancel(currentPlan.current); currentPlan.current = undefined
        setError(reason(cause)); setPlan(undefined); setResults(new Map()); setFailures(new Map())
      }
    } finally {
      if (current()) { running.current = false; setProgress(0) }
    }
  }, [api, cancel, scan])
  useEffect(() => {
    if (active) void refresh(false)
    else {
      setRecent([])
      if (running.current) {
        round.current++; cancel(currentPlan.current); currentPlan.current = undefined
        running.current = false; setProgress(0)
      }
    }
  }, [active, refresh, cancel])
  useEffect(() => () => { round.current++; cancel(currentPlan.current); currentPlan.current = undefined }, [cancel])
  const settled = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (progress || !plan || settled.current === plan.planId) return
    settled.current = plan.planId
    if (recent.length && query.trim() && [...results.values()].some(result => recent.includes(result.locationId) &&
      result.directories.some(dir => dir.hits.some(hit => !matches(query, hit.name))))) setQuery('')
  }, [progress, recent, results, query, plan])
  const openSettings = async (target?: string) => {
    setOpening(true)
    const generation = round.current
    try {
      const settings = await api.settings()
      if (round.current !== generation) return
      setLocations({ settings, target })
      const valid = (id: string) => settings.selected.includes(id)
      setResults(old => new Map([...old].filter(([id]) => valid(id))))
      setFailures(old => new Map([...old].filter(([id]) => valid(id))))
      if (plan && plan.revision === settings.revision) {
        for (const id of plan.selected) if (!valid(id)) withdraw(id, settings.issues.join('，') || '发现位置已变化，请重新选择')
      } else if (plan) {
        round.current++; cancel(currentPlan.current); currentPlan.current = undefined
        running.current = false; setProgress(0); setPlan(undefined)
        setError(settings.issues.join('，') || '发现位置已变化，请重新查找')
      }
    } catch (cause) { setError(reason(cause)) } finally { setOpening(false) }
  }
  const navigate = (cardId: string) => { void showAdded(cardId).catch(cause => setError(reason(cause))) }
  const change = (hit: SkillHit, result?: RowActivity['result']) => setActivities(old => {
    const next = new Map(old)
    if (result) next.set(hit.rootKey, { hit, result }); else next.delete(hit.rootKey)
    return next
  })
  const add = async (hit: SkillHit, confirmationId?: string) => {
    if (!plan || !ready.has(hit.locationId) || adding.current.has(hit.rootKey)) return
    const generation = round.current
    adding.current.add(hit.rootKey)
    setBusy(new Set(adding.current))
    change(hit, { state: 'adding' })
    try {
      const result = await api.add(candidateReference(plan, hit), confirmationId)
      if (generation !== round.current || !currentPlan.current?.selected.includes(hit.locationId)) return
      if (result.state === 'failed' && result.withdrawn) { withdraw(hit.locationId, result.message); return }
      change(hit, result)
      if (result.state === 'added' || result.state === 'existing') {
        if (pendingOnly) {
          const title = `「${hit.name}」已添加到我的资源`
          if (result.warnings?.length) feedback.warning({ title, description: result.warnings.map(item => <div key={item}>{item}</div>), duration: 0 })
          else feedback.success({ title, duration: 2 })
        }
        try { await added(result.cardId) } catch (cause) { setError('已添加，卡片刷新失败，' + reason(cause)) }
      }
    } catch (cause) { if (generation === round.current) change(hit, { state: 'failed', message: reason(cause), rediscover: false }) }
    finally { adding.current.delete(hit.rootKey); setBusy(new Set(adding.current)) }
  }
  const addedAction = (cardId: string, reminder?: RowActivity) => <span style={{ color: 'var(--ui-color-success)' }}>✓ 已添加
    <Button type="link" onClick={() => navigate(cardId)}>查看卡片</Button>
    {reminder && <Button type="link" onClick={() => setDetail(reminder)}>查看提醒</Button>}
  </span>
  const action = (hit: SkillHit) => {
    if (busy.has(hit.rootKey)) return <Button loading>添加中</Button>
    const activity = activities.get(hit.rootKey)
    if (!activity || activity.hit.candidateId !== hit.candidateId) return hit.cardId ? addedAction(hit.cardId)
      : <Button disabled={!ready.has(hit.locationId) || activity?.result.state === 'adding'} onClick={() => add(hit)}>添加到我的资源</Button>
    const result = activity.result
    if (result.state === 'adding') return <Button loading>添加中</Button>
    if (result.state === 'confirmation') return <span>待确认<Button type="link" disabled={!ready.has(hit.locationId)} onClick={() => setDetail(activity)}>查看风险</Button></span>
    if (result.state === 'failed') return <span role="alert">{result.message}<Button type="link" onClick={() => result.rediscover ? refresh(true) : add(hit)}>{result.rediscover ? '重新查找' : '重试'}</Button></span>
    return addedAction(result.cardId, result.warnings?.length ? activity : undefined)
  }
  const selected = useMemo(() => displayLocations(plan?.locations.filter(row => plan.selected.includes(row.id)) ?? []), [plan])
  const filter = selected.length > 1 && selected.some(row => row.id === source) ? source : ''
  const matched = groupResults(selected, results, recent, activities, query, filter)
  const groups = pendingOnly ? matched.map(group => ({
    ...group, rows: group.rows.filter(hit => {
      const state = activities.get(hit.rootKey)?.result.state
      return !hit.cardId && state !== 'added' && state !== 'existing'
    }),
  })).filter(group => group.rows.length) : matched
  const hasHits = [...results.values()].some(result => result.directories.some(dir => dir.hits.length))
  const issues = !!failures.size || !!plan?.issues.length
  const empty = () => {
    if (progress || groups.length) return null
    if (!plan || (issues && !hasHits)) return <Empty description={!plan || results.size === 0 || failures.size === plan.selected.length ? '本地资源查找失败' : '部分位置查找失败，暂未发现资源'}><Button onClick={() => refresh(true)}>重新查找</Button></Empty>
    if (pendingOnly && matched.length) return <Empty description={issues ? '已查到的 Skill 均已添加' : '当前范围内的 Skill 均已添加'}>
      <Button onClick={() => setPendingOnly(false)}>显示全部</Button>
    </Empty>
    if (hasHits && (query.trim() || filter)) return <Empty description="未找到匹配的资源">
      {filter ? <Button onClick={() => setSource('')}>改查全部已选位置</Button> : <Button onClick={() => setQuery('')}>清空搜索</Button>}
    </Empty>
    return <Empty description={!plan.selected.length ? '尚未设置发现位置' : '未发现本地 Skill'} />
  }
  return <Flex ref={node} vertical gap={12} style={{ overflowWrap: 'anywhere', containerType: 'inline-size' }}>
    {feedbackHolder}
    <style>{`
      .skill-discovery-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .skill-discovery-tools .discovery-filters{display:flex;flex:1;min-width:0;gap:8px}
      @container (max-width: 760px){.skill-discovery-tools .discovery-filters{order:1;flex-basis:100%}}
      @container (max-width: 390px){.skill-discovery-tools .discovery-filters{flex-direction:column}}
    `}</style>
    <div className="skill-discovery-tools">
      <Button type="primary" icon={<FolderOpenOutlined aria-hidden />} loading={opening} onClick={() => openSettings()}>
        {`管理发现位置（已选 ${plan ? selected.length : '…'}）`}
      </Button>
      <div className="discovery-filters">
        <Input allowClear prefix={<SearchOutlined />} aria-label="搜索本地资源" placeholder="搜索 Skill 名称" value={query}
          style={{ flex: '1 1 auto', minWidth: 0, maxWidth: 480 }} onChange={event => { setQuery(event.target.value); setLimits(new Map()) }} />
        {selected.length > 1 && <Select aria-label="来源筛选" style={{ width: 170, maxWidth: '100%', flexShrink: 0 }} value={filter}
          popupMatchSelectWidth={false} styles={{ popup: { root: { maxWidth: 'min(420px,90vw)' } } }}
          onChange={id => { setSource(id); setLimits(new Map()) }}
          options={[{ value: '', label: '全部已选位置' }, ...selected.map(row => ({
            value: row.id, label: row.name + (row.kind === 'shared' ? ' · ~/.agents/skills' : ''), title: row.path,
          }))]} />}
      </div>
      <Checkbox checked={pendingOnly} onChange={event => setPendingOnly(event.target.checked)}>只显示未添加</Checkbox>
      <button type="button" className={ui.overflowBtn} data-bordered="true" aria-label="刷新" title="刷新" style={{ marginLeft: 'auto' }} disabled={!!progress} onClick={() => refresh(true)}><ReloadOutlined style={{ fontSize: 14 }} /></button>
    </div>
    {error && <div role="alert">{error}</div>}
    {plan?.issues.map(issue => <div role="alert" key={issue}>{issue}</div>)}
    {!!failures.size && <div role="alert">{failures.size} 个位置无法访问<Button type="link" onClick={() => openSettings(failures.keys().next().value)}>查看详情</Button></div>}
    {groups.map((group, index) => {
      const { location, id, rows } = group
      const open = !!query.trim() || (expanded.get(id) ?? (recent.includes(location.id) || groups.length <= 3 || index === 0 || rows.some(row => activities.has(row.rootKey))))
      const limit = limits.get(id) ?? initialLimit(!!filter, rows.length)
      let addedCount = 0, pendingCount = 0
      const visible = rows.length <= limit ? rows : rows.filter(hit => hit.cardId ? ++addedCount <= limit : ++pendingCount <= limit)
      return <section key={id} style={{ border: '1px solid var(--ui-color-border)', borderRadius: 'var(--ui-radius)' }}>
        <Flex wrap align="center" gap={4} style={{ background: 'var(--ui-color-fill)', padding: '6px 12px' }}>
          <Button type="text" aria-expanded={open} icon={open ? <DownOutlined /> : <RightOutlined />} onClick={() => setExpanded(new Map(expanded).set(id, !open))}>
            <strong>{location.name}（{rows.length}{query.trim() && '/' + group.total}）</strong>
          </Button>
          <DirectoryPath path={group.directory} />
        </Flex>
        {open && visible.map(hit => <Flex wrap align="center" justify="space-between" data-hit={hit.candidateId} key={hit.rootKey} style={{ borderTop: '1px solid var(--ui-color-divider)', padding: '6px 16px' }}>
          <SkillPreview key={active && ready.has(hit.locationId) ? plan?.planId : 'inactive'} hit={hit}
            describe={active && plan && ready.has(hit.locationId) ? () => api.describe(candidateReference(plan, hit)) : undefined} />
          {action(hit)}
        </Flex>)}
        {open && rows.length > visible.length && <Button type="link" onClick={() => setLimits(new Map(limits).set(id, limit + 20))}>加载更多</Button>}
      </section>
    })}
    {!!progress && <div role="status">{progress < 0 ? '正在核实发现位置…' : '正在查找其余 ' + progress + ' 个位置…'}</div>}
    {empty()}
    {locations && <LocationDialog {...locations} api={api} results={results} failures={failures}
      retry={async id => { if (!currentPlan.current) throw new Error('请重新查找'); await scan(currentPlan.current, id) }}
      saved={ids => { setLocations(undefined); void refresh(true, ids, true) }} close={() => setLocations(undefined)} />}
    {detail?.result.state === 'confirmation' && <Modal open title="查看风险" okText="继续添加" cancelText="取消"
      onCancel={() => { change(detail.hit); setDetail(undefined) }}
      onOk={() => { if (detail.result.state === 'confirmation') void add(detail.hit, detail.result.confirmationId); setDetail(undefined) }}>
      <DirectoryPath path={detail.hit.entry} />
      {detail.result.risks.map(item => <p key={item}>{item}</p>)}
    </Modal>}
    {detail && (detail.result.state === 'added' || detail.result.state === 'existing') && <Modal open title="查看提醒" footer={null} onCancel={() => setDetail(undefined)}>
      {detail.result.warnings?.map(item => <p key={item}>{item}</p>)}
    </Modal>}
  </Flex>
}
