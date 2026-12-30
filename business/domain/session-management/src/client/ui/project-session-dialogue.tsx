// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Collapse, Empty, Input, Space, Tag, Typography } from 'antd'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { textCopy } from '@icode-teams/plugin-sdk/ui'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { projectDataCall } from './session-management-call.js'
import type { ProjectSessionTextPage, ProjectSessionTextTurn } from '@icode-teams/internal-session-ui/session-sharing'

interface TextSource {
  context: UiMountContext
  projectId: string
  sessionId: string
  version: string
}

async function readPage(source: TextSource, signal: AbortSignal, cursor?: string, search = false) {
  const { context, projectId, sessionId, version } = source
  const page = await projectDataCall(context, {
    action: 'project-session.text.read',
    projectId, sessionId, maxBytes: 64 * 1024,
    ...(cursor ? { cursor } : { version, lastTurns: 30, ...(search ? {} : { view: 'qa' }) }),
  }, signal) as ProjectSessionTextPage
  if (signal.aborted) throw signal.reason
  if (page.version !== version || !Array.isArray(page.turns)) throw new Error('历史对话版本或内容无效，请重新打开会话')
  if (cursor && page.nextCursor === cursor) throw new Error('历史对话读取位置未前进')
  return page
}

function DialogueText({ turn }: { turn: ProjectSessionTextTurn }) {
  return <Typography.Paragraph
    style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 }}
    data-no-copy={turn.redacted || undefined}
    ref={textCopy([{ label: '复制消息', copy: turn.content }], { block: true })}
  >{turn.content}</Typography.Paragraph>
}

function Progress({ source, turn }: { source: TextSource; turn: ProjectSessionTextTurn }) {
  const [page, setPage] = useState<ProjectSessionTextPage>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [controller] = useState(() => new AbortController())
  useEffect(() => () => controller.abort(), [controller])
  const load = async () => {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      const cursor = page ? page.nextCursor : turn.progressCursor
      if (!cursor) throw new Error('未提供中间进展读取位置')
      const result = await readPage(source, AbortSignal.any([controller.signal, source.context.signal]), cursor)
      if (result.turns.some(item => item.phase !== 'progress')) throw new Error('中间进展读取范围无效')
      setPage(previous => ({ ...result, turns: [...(previous?.turns ?? []), ...result.turns] }))
    } catch (cause) {
      if (!controller.signal.aborted) setError(failureMessage(cause))
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return <Collapse ghost size="small" onChange={keys => {
    if (keys.length && !page) void load()
  }} items={[{
    key: 'progress',
    label: `中间进展（${turn.progressCount}）`,
    children: <Space orientation="vertical" style={{ width: '100%' }}>
      {page?.turns.map(item => <DialogueText key={item.turnId} turn={item} />)}
      {error && <Alert type="error" title={error} />}
      {(busy || page?.nextCursor || error) && <Button loading={busy} onClick={() => void load()}>{error ? '重试' : '更多进展'}</Button>}
    </Space>,
  }]} />
}

export function ProjectSessionDialogue({ source, agent, searching, onCloseSearch }: {
  source: TextSource
  agent: string
  searching: boolean
  onCloseSearch(): void
}) {
  const [history, setHistory] = useState<ProjectSessionTextPage>()
  const [matches, setMatches] = useState<ProjectSessionTextPage>()
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = useRef<{ controller: AbortController; cursor?: string; term?: string } | undefined>(undefined)
  const read = useCallback(async (cursor?: string, term?: string) => {
    active.current?.controller.abort()
    const controller = new AbortController()
    active.current = { controller, cursor, term }
    const signal = AbortSignal.any([source.context.signal, controller.signal])
    setBusy(true)
    setError('')
    try {
      if (!term) {
        const page = await readPage(source, signal, cursor)
        setHistory(previous => ({ ...page, turns: [...page.turns, ...(cursor && previous ? previous.turns : [])] }))
        return
      }
      let position = cursor
      const seen = new Set<string>()
      do {
        if (position) {
          if (seen.has(position)) throw new Error('查找对话的读取位置重复')
          seen.add(position)
        }
        const page = await readPage(source, signal, position, true)
        const turns = page.turns.filter(item => item.content.toLocaleLowerCase().includes(term))
        if (turns.length || !page.nextCursor) {
          setMatches({ ...page, turns })
          break
        }
        position = page.nextCursor
      } while (!signal.aborted)
    } catch (cause) {
      if (!signal.aborted) setError(failureMessage(cause))
    } finally {
      if (active.current?.controller === controller) setBusy(false)
    }
  }, [source])
  useEffect(() => {
    void read()
    return () => active.current?.controller.abort()
  }, [read])
  const page = searching && matches ? matches : history
  const cancelSearch = () => {
    if (!active.current?.term) return
    active.current.controller.abort()
    setError('')
    setBusy(false)
  }
  const term = query.trim().toLocaleLowerCase()
  return <>
    {searching && <Space.Compact style={{ width: '100%' }}>
      <Input.Search disabled={!history} aria-label="查找本次对话" placeholder="查找本次对话" autoFocus allowClear value={query}
        onChange={event => { cancelSearch(); setMatches(undefined); setQuery(event.target.value) }}
        onSearch={() => { if (term) { setMatches(undefined); void read(undefined, term) } }} />
      {busy && history && <Button onClick={cancelSearch}>停止查找</Button>}
      <Button onClick={() => { cancelSearch(); setMatches(undefined); setQuery(''); onCloseSearch() }}>结束查找</Button>
    </Space.Compact>}
    {error && <Alert type="error" title={error} action={<Button onClick={() => void read(active.current?.cursor, active.current?.term)}>重试</Button>} />}
    {busy && <Typography.Text type="secondary">{searching && history ? '正在查找…' : '正在读取历史对话…'}</Typography.Text>}
    {page?.nextCursor && !busy && (!searching || matches) && <Button onClick={() => void read(page.nextCursor, matches ? term : undefined)}>{matches ? '查找更早的匹配' : '查看更早的对话'}</Button>}
    {page && !page.turns.length && <Empty description={matches ? '没有匹配的对话' : '暂无历史对话'} />}
    {page?.turns.map(turn => {
      const progress = turn.progressCount ? <Progress source={source} turn={turn} /> : null
      if (turn.phase === 'progress' && !turn.content) return <div key={turn.turnId}>{progress}</div>
      return <Card key={turn.turnId} size="small" title={<Space>
        {turn.role === 'user' ? '用户' : turn.role === 'assistant' ? agent : '系统'}
        {turn.phase === 'progress' && <Tag>中间进展</Tag>}
        {turn.redacted && <Tag>已脱敏</Tag>}
      </Space>}>
        <DialogueText turn={turn} />
        {progress}
      </Card>
    })}
  </>
}
