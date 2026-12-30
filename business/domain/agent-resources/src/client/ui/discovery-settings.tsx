// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useRef, useState } from 'react'
import { Button, Checkbox, Flex, Input, Modal, Tooltip, type InputRef } from 'antd'
import { CheckOutlined, CopyOutlined, DownOutlined, EditOutlined, FolderAddOutlined, RightOutlined } from '@ant-design/icons'
import { writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import type { DiscoveryApi, DiscoverySettings, LocationResult, SkillLocation } from '../../shared/skill-discovery.js'
import { displayLocations, draftChanges, draftFrom, groupSelection, joinCustom, matches, reason, resultProblem } from './discovery-model.js'

export function DirectoryPath({ path }: { path: string }) {
  const [feedback, setFeedback] = useState('')
  const copy = async () => {
    try { await writeClipboardText(path); setFeedback('已复制') }
    catch (error) { setFeedback('复制失败，' + reason(error)) }
  }
  return <span style={{ color: 'var(--ui-color-text-secondary)', overflowWrap: 'anywhere', fontSize: 'var(--ui-font-size-note)' }}>
    <span tabIndex={0} title={path}>{path}</span>
    <Tooltip title={feedback || '复制路径'} trigger={['hover', 'focus']}>
      <Button aria-label="复制路径" size="small" type="text" icon={feedback === '已复制' ? <CheckOutlined /> : <CopyOutlined />} onClick={copy} onBlur={() => setFeedback('')} />
    </Tooltip>
    {feedback && feedback !== '已复制' && <span role="alert">{feedback}</span>}
  </span>
}
interface Props {
  api: DiscoveryApi
  settings: DiscoverySettings
  results: Map<string, LocationResult>
  failures: Map<string, string>
  target?: string
  retry(id: string): Promise<void>
  saved(added: string[]): void
  close(): void
}
const categories = [
  { id: 'user', label: '用户目录' }, { id: 'project', label: '已绑定项目' }, { id: 'custom', label: '自定义目录' },
]
export function LocationDialog({ api, settings, results, failures, target, retry, saved, close }: Props) {
  const [edited, setDraft] = useState(() => draftFrom(settings))
  const visible = edited.rows.filter(row => row.kind === 'custom' || settings.locations.some(item => item.id === row.id))
  const draft = { rows: visible, selected: new Set(visible.filter(row => edited.selected.has(row.id)).map(row => row.id)) }
  const [query, setQuery] = useState(''), [input, setInput] = useState('')
  const lastDirectory = useRef<string | undefined>(undefined)
  const [pathError, setPathError] = useState('')
  const [busy, setBusy] = useState(''), [warning, setWarning] = useState(''), [confirm, setConfirm] = useState(false)
  const [collapsed, setCollapsed] = useState<string[]>([])
  const [renaming, setRenaming] = useState<string>()
  const [notice, setNotice] = useState<{ text: string; id: string; undo?: () => void }>()
  const [focus, setFocus] = useState(target)
  const field = useRef<InputRef>(null), elements = useRef(new Map<string, HTMLElement>())
  const pathAlert = useRef<HTMLDivElement>(null)
  const changes = draftChanges(draft, settings)
  const dirty = JSON.stringify(changes) !== JSON.stringify(draftChanges(draftFrom(settings), settings))
  const unfinished = !!input.trim()
  const rows = displayLocations(draft.rows).map(row => {
    const result = results.get(row.id)
    const problem = failures.get(row.id) || (result ? resultProblem(result) : row.problem)
    return { ...row, problem }
  })
  const problems = rows.filter(row => row.problem && draft.selected.has(row.id)).length
  const dismiss = () => { if (!busy) { if (dirty || unfinished) setConfirm(true); else close() } }
  useEffect(() => {
    if (pathError) pathAlert.current?.scrollIntoView({ block: 'nearest' })
  }, [pathError])
  useEffect(() => {
    if (focus) {
      const node = elements.current.get(focus)
      if (node) { node.scrollIntoView({ block: 'center' }); node.focus({ preventScroll: true }); setFocus(undefined) }
    }
  }, [focus])
  const track = (id: string) => (element: HTMLElement | null) => { if (element) elements.current.set(id, element); else elements.current.delete(id) }
  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return
    setBusy(key); setWarning(''); setPathError('')
    try { await action() } catch (error) {
      if (key === 'join') setPathError(reason(error))
      else setWarning(reason(error))
    } finally { setBusy('') }
  }
  const choose = async () => {
    try { return await api.choose(lastDirectory.current) }
    catch (error) { lastDirectory.current = undefined; throw error }
  }
  const join = (path?: string) => run('join', async () => {
    const selected = path ?? await choose()
    if (!selected) return
    const row = await api.inspect(selected)
    lastDirectory.current = row.path
    const next = joinCustom(draft, row)
    setDraft(next.draft); setNotice(next.message ? { text: next.message, id: next.id } : undefined)
    setInput(''); setQuery('')
    setCollapsed(collapsed.filter(id => id !== 'custom')); setFocus(next.id)
  })
  const rename = (id: string, alias: string) => setDraft(current => ({
    ...current, rows: current.rows.map(row => row.id === id ? { ...row, alias } : row),
  }))
  const remove = (row: SkillLocation) => {
    const selected = new Set(draft.selected), wasSelected = selected.delete(row.id)
    const index = draft.rows.findIndex(item => item.id === row.id)
    setDraft({ rows: draft.rows.filter(item => item.id !== row.id), selected })
    setNotice({ text: '位置已移除', id: row.id, undo: () => {
      setDraft(current => {
        const restored = [...current.rows]
        restored.splice(index, 0, draft.rows[index])
        return { rows: restored, selected: wasSelected ? new Set(current.selected).add(row.id) : current.selected }
      })
      setNotice(undefined)
    } })
  }
  const submit = () => run('save', async () => {
    await api.save(changes)
    saved(changes.selected.filter(id => !settings.selected.includes(id)))
  })
  const footer = <Flex align="center" wrap gap={8}>
    <span>已选 {draft.selected.size} 个位置{problems > 0 && '，含 ' + problems + ' 个暂不可读'}</span>
    {dirty && <span style={{ color: 'var(--ui-color-warning)' }}>未保存</span>}
    {unfinished && <Button type="link" onClick={() => {
      setCollapsed(collapsed.filter(id => id !== 'custom'))
      requestAnimationFrame(() => field.current?.focus())
    }}>请先添加或清空路径</Button>}
    <Button style={{ marginLeft: 'auto' }} disabled={!!busy} onClick={dismiss}>取消</Button>
    <Button type="primary" disabled={!dirty || unfinished || !!busy} loading={busy === 'save'} onClick={submit}>
      {settings.selected.length > 0 && !draft.selected.size && !settings.projectsUnavailable ? '保存并停用' : '保存并查找'}
    </Button>
  </Flex>
  return <>
    <Modal title="发现位置" open centered width="min(860px,92vw)" mask={{ closable: false }} onCancel={dismiss} closable={!busy} footer={footer}
      styles={{ container: { display: 'flex', flexDirection: 'column', maxHeight: '80vh' }, body: { display: 'flex', flexDirection: 'column', minHeight: 0, gap: 8 } }}>
      <Input allowClear placeholder="搜索已有位置" value={query} onChange={event => setQuery(event.target.value)} />
      {notice && <span role="status">{notice.text}<Button type="link" size="small" disabled={!!busy} onClick={notice.undo ?? (() => {
        setQuery(''); setCollapsed(collapsed.filter(key => key !== 'custom')); setFocus(notice.id)
      })}>{notice.undo ? '撤销' : '查看'}</Button></span>}
      {warning && <span role="alert" style={{ color: 'var(--ui-color-danger)' }}>{warning}</span>}
      <div style={{ overflowY: 'auto', minHeight: 0 }}>
        {settings.issues.map(issue => <div role="alert" key={issue}>{issue}</div>)}
        {categories.map(group => {
          const custom = group.id === 'custom'
          const visible = rows.filter(row => (group.id === 'user' ? row.kind === 'agent' || row.kind === 'shared' : row.kind === group.id) && (row.id === renaming || matches(query, row.name, row.path)))
          if (!visible.length && !custom) return null
          const expanded = !!query.trim() || !collapsed.includes(group.id)
          const selection = groupSelection(visible, draft)
          return <section key={group.id} ref={track(group.id)} tabIndex={-1}>
            <Flex wrap align="center" style={{ background: 'var(--ui-color-fill)' }}>
              <Button type="text" aria-expanded={expanded} icon={expanded ? <DownOutlined /> : <RightOutlined />} onClick={() => setCollapsed(expanded ? [...collapsed, group.id] : collapsed.filter(id => id !== group.id))}>
                <strong>{group.label}（{selection.count}/{visible.length}）</strong>
              </Button>
              <Flex wrap align="center" style={{ marginLeft: 'auto' }}>
                {!!visible.length && <Button type="link" disabled={!!busy || selection.disabled} onClick={() => setDraft(selection.toggle())}>
                  {selection.clear ? query.trim() ? '取消匹配项' : '取消全选' : query.trim() ? '全选匹配项' : '全选'}
                </Button>}
              </Flex>
            </Flex>
            {custom && expanded && <div style={{ padding: '8px 12px' }}>
              <Flex gap={8}>
                <Input ref={field} allowClear readOnly={!!busy} value={input} placeholder="输入或粘贴 Skill 目录的本机绝对路径"
                  aria-label="自定义目录路径" status={pathError ? 'error' : undefined}
                  onChange={event => { setInput(event.target.value); setPathError('') }}
                  onPressEnter={() => { if (unfinished) void join(input.trim()) }} />
                {unfinished
                  ? <Button disabled={!!busy} onClick={() => join(input.trim())}>添加</Button>
                  : <Button disabled={!!busy} icon={<FolderAddOutlined aria-hidden />} onClick={() => join()}>选择文件夹</Button>}
              </Flex>
              {pathError && <div ref={pathAlert} role="alert" style={{ color: 'var(--ui-color-danger)' }}>{pathError}</div>}
            </div>}
            {expanded && visible.map(row => {
              const checked = draft.selected.has(row.id)
              return <div key={row.id} ref={track(row.id)} tabIndex={-1} style={{ padding: '8px 12px', borderBottom: '1px solid var(--ui-color-divider)' }}>
                <Flex align="center" wrap gap={8}>
                  <Checkbox checked={checked} disabled={!!busy || !!row.problem && !checked} onChange={() => {
                    const selected = new Set(draft.selected)
                    if (checked) selected.delete(row.id); else selected.add(row.id)
                    setDraft({ ...draft, selected })
                  }}>{renaming === row.id ? null : row.name}</Checkbox>
                  {custom && (renaming === row.id
                    ? <Input autoFocus size="small" aria-label="目录显示名称" maxLength={64} style={{ width: 200, maxWidth: '100%' }}
                        placeholder="留空使用默认名称" value={row.alias ?? ''} onChange={event => rename(row.id, event.target.value)}
                        onBlur={() => setRenaming(undefined)} onPressEnter={event => event.currentTarget.blur()} />
                    : <Tooltip title="修改显示名称"><Button size="small" type="text" aria-label="修改显示名称" disabled={!!busy}
                        icon={<EditOutlined />} onClick={() => setRenaming(row.id)} /></Tooltip>)}
                  {row.problem && <span style={{ color: 'var(--ui-color-danger)', overflowWrap: 'anywhere' }}>{row.problem}</span>}
                  {row.problem && settings.selected.includes(row.id) && <Button type="link" size="small" disabled={!!busy} onClick={() => run('retry', () => retry(row.id))}>重试</Button>}
                  {row.kind === 'custom' && <Button size="small" type="link" style={{ marginLeft: 'auto' }} disabled={!!busy} onClick={() => remove(row)}>移除位置</Button>}
                </Flex>
                <div style={{ paddingLeft: 24 }}><DirectoryPath path={row.path} /></div>
                {row.kind === 'project' && results.get(row.id)?.directories.map(dir => <div key={dir.directory} style={{ marginLeft: 24 }}>
                  <DirectoryPath path={dir.directory} />{dir.missing ? '不存在' : dir.problems.length ? '无法访问' : !dir.hits.length ? '未找到候选' : dir.hits.every(hit => hit.cardId) ? '均已添加' : '已发现'}
                </div>)}
              </div>
            })}
          </section>
        })}
      </div>
    </Modal>
    <Modal open={confirm} title="放弃修改？" okText="放弃修改" cancelText="继续编辑" onOk={close} onCancel={() => setConfirm(false)} />
  </>
}
