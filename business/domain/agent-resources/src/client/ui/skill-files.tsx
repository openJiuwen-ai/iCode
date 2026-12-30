// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useRef, useState } from 'react'
import { Button, Checkbox, Flex, Spin, Tooltip, Typography } from 'antd'
import { EyeOutlined } from '@ant-design/icons'
import type { SkillFileCommand, SkillFileSelection, SkillFileView, SkillReview } from '../skill-file-operations.js'
import { describeSkillSelection, skillSelectionTree, toggleSkillDirectory, type SkillTreeItem } from '../skill-selection-model.js'
import { DirectoryPath } from './discovery-settings.js'
import { reason } from './discovery-model.js'

interface Props {
  open(): Promise<SkillFileView>
  call<T>(command: SkillFileCommand): Promise<T>
  release(operationId: string): void
  changed(selection?: SkillFileSelection): void
}
const labels = {
  required: '必选', broken: '链接失效', external: '外部附件', test: '疑似测试文件', log: '日志',
  data: '本地数据', 'local-config': '本机配置', 'not-in-previous': '上版未包含',
}
const size = (bytes: number) => bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KiB'

export function SkillFiles({ open, call, release, changed }: Props) {
  const [view, setView] = useState<SkillFileView>()
  const [review, setReview] = useState<SkillReview>()
  const [accepted, setAccepted] = useState(false)
  const [problem, setProblem] = useState('')
  const [retrying, setRetrying] = useState('')
  const [preview, setPreview] = useState<{ path: string; text: string; next?: number }>()
  const sequence = useRef({ selection: 0, preview: 0 })
  useEffect(() => {
    const serial = sequence.current
    let current = true, id: string | undefined
    void open().then(result => {
      id = result.operationId
      if (!current) { release(id); return }
      setView(result)
    }, error => { if (current) setProblem(reason(error)) })
    return () => { current = false; ++serial.selection; ++serial.preview; if (id) release(id) }
  }, [open, release])
  useEffect(() => {
    if (!view || retrying || review || problem) return
    const current = ++sequence.current.selection, { operationId, selected: paths } = view
    const timer = setTimeout(() => {
      void call<SkillReview>({ action: 'local.skill-files.review', operationId, paths }).then(
        result => { if (current === sequence.current.selection) setReview(result) },
        error => { if (current === sequence.current.selection) setProblem(reason(error)) },
      )
    }, 120)
    return () => clearTimeout(timer)
  }, [call, view, retrying, review, problem])
  const blocked = !!review?.risks.length && (view?.model.purpose.kind === 'publish' || !accepted)
  useEffect(() => {
    if (!view || !review || blocked || problem || retrying) return
    changed({ operationId: view.operationId, paths: view.selected, key: review.key, ...(accepted ? { confirmCredentials: true } : {}) })
  }, [view, review, blocked, problem, retrying, accepted, changed])
  if (!view) return problem ? <Typography.Text type="danger" role="alert">{problem}</Typography.Text> :
    <Flex align="center" gap="small" role="status"><Spin size="small" />正在读取文件与链接目标…</Flex>
  const { operationId, model, selected } = view
  const summary = describeSkillSelection(model, selected)
  const previous = model.purpose.kind === 'publish' && model.purpose.previous
  const edit = (paths: string[], retry?: string) => {
    const current = ++sequence.current.selection
    changed()
    setAccepted(false)
    setProblem('')
    setReview(undefined)
    setView({ ...view, selected: paths })
    setRetrying(retry ?? '')
    if (retry) {
      void call<{ view: SkillFileView; review: SkillReview }>({ action: 'local.skill-files.retry', operationId, path: retry, paths }).then(result => {
        if (current !== sequence.current.selection) return
        setView(result.view)
        setReview(result.review)
        setRetrying('')
      }, error => {
        if (current !== sequence.current.selection) return
        setProblem(reason(error))
        setRetrying('')
      })
    }
  }
  const showPreview = async (path: string, offset = 0) => {
    const request = ++sequence.current.preview
    setPreview({ path, text: '正在读取…' })
    try {
      const result = await call<{ content: string; totalBytes: number }>({ action: 'local.skill-files.preview', operationId, path, offset })
      if (request !== sequence.current.preview) return
      const bytes = Uint8Array.from(atob(result.content), ch => ch.charCodeAt(0))
      const next = offset + bytes.length
      const text = bytes.includes(0) ? '二进制文件' : new TextDecoder().decode(bytes)
      setPreview({ path, text, ...(next < result.totalBytes && next > offset ? { next } : {}) })
    } catch (error) { if (request === sequence.current.preview) setPreview({ path, text: reason(error) }) }
  }
  const render = (row: SkillTreeItem): React.ReactNode => {
    const name = row.path.split('/').at(-1)
    if (row.kind === 'directory') {
      return <details key={row.path} open>
        <summary>
          <Checkbox checked={row.checked} indeterminate={row.indeterminate}
            disabled={!!retrying || !row.canSelectAll && !row.indeterminate && !row.checked}
            onClick={event => event.stopPropagation()}
            onChange={event => edit(toggleSkillDirectory(model, selected, row.path, event.target.checked && row.canSelectAll))}>
            {name}/
          </Checkbox>
        </summary>
        <div style={{ paddingInlineStart: 16 }}>{row.children.map(render)}</div>
      </details>
    }
    const { choice, path } = row
    const toggle = (on: boolean) => edit(on ? [...selected, path] : selected.filter(item => item !== path), on && choice.broken ? path : undefined)
    return <div key={path}>
      <Flex align="center" wrap gap="small" style={{ minHeight: 30 }}>
        <Checkbox aria-label={path} checked={row.checked} disabled={path === 'SKILL.md' || !!retrying}
          onChange={event => toggle(event.target.checked)}>{name}</Checkbox>
        <Typography.Text type="secondary">{size(choice.bytes)}</Typography.Text>
        {row.reason && <Typography.Text type={choice.broken ? 'warning' : 'secondary'}>{labels[row.reason]}</Typography.Text>}
        {choice.broken && row.checked ? <Button type="link" size="small" loading={retrying === path}
          onClick={() => edit(selected, path)}>重试</Button> : !choice.broken && <Tooltip title="预览">
          <Button type="text" size="small" icon={<EyeOutlined />} aria-label={'预览 ' + path} onClick={() => void showPreview(path)} />
        </Tooltip>}
      </Flex>
      {choice.linkedFrom && <div>链接来源 <DirectoryPath path={choice.linkedFrom} /></div>}
    </div>
  }
  return <Flex vertical gap="small" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
    <Flex justify="space-between" wrap gap="small">
      <strong>已选 {summary.count} / {model.choices.length} 个文件 · {size(summary.bytes)}</strong>
      {previous && <span>对照 v{previous.version}</span>}
      {(!review || retrying) && !problem && <span role="status">正在核对…</span>}
    </Flex>
    <DirectoryPath path={view.entryRoot} />
    {view.entryRoot !== view.realRoot && <div>实际目录 <DirectoryPath path={view.realRoot} /></div>}
    {model.choices.some(choice => choice.linkedFrom) && <Typography.Text type="secondary">选中的链接内容会复制为普通文件，后续不随源文件更新。</Typography.Text>}
    <div role="group" aria-label="选择 Skill 文件" style={{ maxHeight: '30vh', overflow: 'auto', padding: '4px 8px', border: '1px solid var(--ui-color-border)' }}>
      {skillSelectionTree(model, selected).map(render)}
    </div>
    {preview && <div>
      <strong>{preview.path}</strong>
      <Button size="small" type="link" onClick={() => { ++sequence.current.preview; setPreview(undefined) }}>关闭预览</Button>
      <pre style={{ maxHeight: '15vh', overflow: 'auto', whiteSpace: 'pre-wrap' }}>{preview.text}</pre>
      {preview.next && <Button size="small" onClick={() => void showPreview(preview.path, preview.next)}>下一段</Button>}
    </div>}
    {model.limits.map(limit => <Typography.Text key={limit.path} type="warning">{limit.path} {limit.reason === 'outside' ? '指向附件目录之外，已跳过。' : limit.reason === 'unsupported-path' ? '路径不符合 Skill 规范，已跳过。' : '未列举完整，未展示的内容不会包含在内。'}</Typography.Text>)}
    {summary.removed.length > 0 && <Typography.Text type="warning">将从新版移除 {summary.removed.join('、')}</Typography.Text>}
    {summary.references.map(item => <Flex key={item.path} wrap align="center">
      <Typography.Text type="warning">正文引用的文件未包含 {item.path}</Typography.Text>
      {item.available && !item.broken && <Button type="link" size="small" onClick={() => edit([...selected, item.path])}>选入</Button>}
    </Flex>)}
    {problem && <Typography.Text type="danger" role="alert">{problem}</Typography.Text>}
    {!!review?.risks.length && <Typography.Text type="warning" role="alert">
      疑似包含凭据 {review.risks.map(risk => risk.path + ' · ' + risk.label).join('、')}
      {model.purpose.kind === 'copy' ? <Checkbox checked={accepted} onChange={event => { changed(); setAccepted(event.target.checked) }}>仍然另存到本机</Checkbox> : '，请移除敏感内容或取消选入后再发布。'}
    </Typography.Text>}
  </Flex>
}
