// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { MarkdownReader } from '../components/markdown-reader.js'
import { useCopyFeedback } from '../components/context-menu.js'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Alert, Button, Select, Space, Spin, Typography } from 'antd'
import { CloseOutlined, DownloadOutlined, ExportOutlined, FullscreenExitOutlined, FullscreenOutlined, LeftOutlined, MenuFoldOutlined, MenuUnfoldOutlined, RightOutlined, ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons'
import { confirmAction, type FileSetPreviewRequest, type PreviewRequest, type PreviewVersion } from '../contracts/ui.js'
import { failureMessage, type BrowserObservation } from '../contracts/browser-observation.js'
import { downloadFile, readFileContent, readPreviewEntry } from './content.js'
import { identify } from './formats.js'
import { documentHeader, readingDocument } from './documents.js'
import { FileTree } from './file-tree.js'
import { TextView } from './text-view.js'
import { sendPreview } from './window.js'

interface Props {
  request: PreviewRequest
  observation: BrowserObservation
  dialog: HTMLDialogElement
  signal: AbortSignal
  close(): void
  standalone: boolean
  run: boolean
}

function prepare(name: string, file: Parameters<typeof identify>[1]) {
  const format = identify(name, file)
  if (format.kind === 'pdf' || format.kind === 'image') {
    if (format.kind === 'pdf' && !navigator.pdfViewerEnabled) throw new Error('当前浏览器不支持 PDF 阅读')
    return { ...format, blob: new Blob([file.bytes], { type: format.mime }) }
  }
  if (format.kind === 'text') return { ...format, kind: 'text' as const }
  if (format.kind === 'markdown') return { ...format, kind: 'markdown' as const }
  try {
    return { ...format, kind: 'html' as const, reading: readingDocument(format.text), readingError: '' }
  } catch (cause) {
    return { ...format, kind: 'html' as const, reading: undefined, readingError: failureMessage(cause) }
  }
}

function Resource({ blob, image, name, zoom }: { blob: Blob; image: boolean; name: string; zoom: number }) {
  const [url, setUrl] = useState('')
  const [failed, setFailed] = useState(false)
  const pane = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState(0)
  useEffect(() => {
    const parent = pane.current
    const img = parent?.querySelector('img')
    if (!parent || !img) return
    const measure = () => {
      if (img.naturalWidth && img.naturalHeight) {
        setFit(img.naturalWidth * Math.min(1, parent.clientWidth / img.naturalWidth, parent.clientHeight / img.naturalHeight))
      }
    }
    const resize = new ResizeObserver(measure)
    resize.observe(parent)
    img.addEventListener('load', measure)
    measure()
    return () => { resize.disconnect(); img.removeEventListener('load', measure) }
  }, [url])
  useEffect(() => {
    const address = URL.createObjectURL(blob)
    setUrl(address)
    return () => URL.revokeObjectURL(address)
  }, [blob])
  if (failed) return <Alert type="error" title="文件解码失败" />
  if (!url) return <Spin />
  return image ? <div ref={pane} className="fp-image"><img alt={name} src={url} style={{ width: fit * zoom }} onError={() => setFailed(true)} /></div>
    : <iframe title={name} src={url} referrerPolicy="no-referrer" />
}

function Paper({ html, section, name, zoom }: { html: string; section?: string; name: string; zoom: number }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    const address = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    setUrl(address)
    return () => URL.revokeObjectURL(address)
  }, [html])
  return url ? <iframe sandbox="" title={name} referrerPolicy="no-referrer" style={{ zoom }} src={url + (section ? '#' + section : '')} /> : null
}

function FileBody({ item, props, pop, runInitially }: { item: PreviewVersion; props: Props; pop(run: boolean): void; runInitially: boolean }) {
  const { signal, observation, request } = props
  const [file, setFile] = useState<PreparedFile>()
  const [error, setError] = useState('')
  const [verified, setVerified] = useState(false)
  const [busy, setBusy] = useState(false)
  const [source, setSource] = useState(false)
  const [running, setRunning] = useState<RunningDocument>()
  const revision = useRef(0)
  const [attempt, setAttempt] = useState(0)
  const approved = useRef(false)
  const initial = useRef(runInitially)
  const scope = useRef<AbortSignal>(signal)
  const interactive = 'sandbox' in HTMLIFrameElement.prototype && 'srcdoc' in HTMLIFrameElement.prototype
  const canRunHere = location.pathname === '/' && !location.hash && !location.search
  useEffect(() => {
    const life = new AbortController()
    const current = AbortSignal.any([signal, life.signal])
    scope.current = current
    setVerified(false)
    setError('')
    setFile(undefined)
    void readFileContent(observation, item, request.requestIdentity, current).then(value => {
      current.throwIfAborted()
      item.expected = value.meta
      setVerified(true)
      setFile(prepare(item.name, value))
    }).catch(cause => {
      if (!current.aborted) setError(failureMessage(cause))
    })
    return () => life.abort()
  }, [signal, observation, request, item, attempt])

  const execute = useCallback(async () => {
    if (!interactive || !file || file.kind !== 'html' || busy) return
    if (!canRunHere) { pop(true); return }
    const current = scope.current
    setBusy(true)
    try {
      if (!approved.current && !await confirmAction({
        title: '运行「' + item.name + '」' + item.label + '？',
        message: '此文件可运行脚本，也可能向外发送数据。请确认来源可信，勿输入密码或敏感信息。',
        confirmText: '继续预览', cancelText: '取消', focusCancel: true, signal: current,
      })) return
      current.throwIfAborted()
      setRunning(undefined)
      const fresh = await readFileContent(observation, item, request.requestIdentity, current)
      current.throwIfAborted()
      if (location.hash || location.search || location.pathname !== '/') throw new Error('预览地址已变化，请重新打开')
      const next = identify(item.name, fresh)
      if (next.kind !== 'html') throw new Error('文件类型已变化')
      approved.current = true
      setSource(false)
      setRunning({ revision: ++revision.current, document: documentHeader(true) + next.text })
    } catch (cause) {
      if (!current.aborted) { approved.current = false; setVerified(false); setFile(undefined); setError(failureMessage(cause)) }
    } finally { if (!current.aborted) setBusy(false) }
  }, [file, busy, interactive, canRunHere, pop, item, observation, request])
  useEffect(() => {
    if (file?.kind === 'html' && initial.current) {
      initial.current = false
      void execute()
    }
  }, [file, execute])
  const save = async () => {
    setBusy(true)
    const current = scope.current
    try { await downloadFile(observation, item, request.requestIdentity, current) }
    catch (cause) {
      if (!current.aborted) { setRunning(undefined); approved.current = false; setVerified(false); setFile(undefined); setError(failureMessage(cause)) }
    } finally { if (!current.aborted) setBusy(false) }
  }
  return <PreviewPane file={file} name={item.name} dialog={props.dialog} error={error} retry={() => setAttempt(attempt + 1)}
    busy={busy} capabilities={{
      copyFormats: ['markdown', 'html'],
      source: { active: source, toggle: () => { setRunning(undefined); setSource(!source) } },
      interaction: { supported: interactive, canRunHere, running, execute, stop: () => setRunning(undefined) },
      download: { verified, save },
    }} />
}

type PreparedFile = ReturnType<typeof prepare>
type RunningDocument = { revision: number; document: string }

interface PreviewCapabilities {
  copyFormats: readonly ('markdown' | 'html')[]
  source?: { active: boolean; toggle(): void }
  interaction?: {
    supported: boolean
    canRunHere: boolean
    running?: RunningDocument
    execute(): Promise<void>
    stop(): void
  }
  download?: { verified: boolean; save(): Promise<void> }
}

interface PreviewPaneProps {
  file?: PreparedFile
  name: string
  dialog: HTMLDialogElement
  error: string
  retry(): void
  busy?: boolean
  capabilities: PreviewCapabilities
}

function PreviewPane({ file, name, dialog, error, retry, busy, capabilities }: PreviewPaneProps) {
  const [zoom, setZoom] = useState(1)
  const [section, setSection] = useState<string>()
  const running = capabilities.interaction?.running
  const toolbar = (outline?: ReactNode, readable = false) =>
    <PreviewToolbar dialog={dialog} file={file} capabilities={capabilities} busy={busy} outline={outline} readable={readable}
      zoom={zoom} setZoom={setZoom} section={section} setSection={setSection} />
  if (!error && file?.kind === 'markdown' && !capabilities.source?.active) {
    return <MarkdownReader text={file.text} name={name} zoom={zoom} renderToolbar={toolbar} />
  }
  return <>
    {toolbar()}
    {error ? <Alert type="error" title={error} action={<Button onClick={retry}>重试</Button>} />
      : !file ? <Spin style={{ margin: 'auto' }} />
      : running ? <iframe key={running.revision} title={name} style={{ zoom }} sandbox="allow-scripts" referrerPolicy="no-referrer"
          allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'; usb 'none'"
          srcDoc={running.document} />
      : <PreviewContent file={file} name={name} zoom={zoom} section={section} source={capabilities.source?.active} />}
  </>
}

function PreviewToolbar({ dialog, file, capabilities, busy, zoom, setZoom, section, setSection, outline, readable }:
  Pick<PreviewPaneProps, 'dialog' | 'file' | 'capabilities' | 'busy'> & {
    outline?: ReactNode; readable: boolean
    zoom: number; setZoom(value: number): void; section?: string; setSection(value: string): void
  }) {
  const { copy, holder } = useCopyFeedback(() => dialog)
  const doc = file?.kind === 'html' || file?.kind === 'markdown' ? file : undefined
  const source = doc && capabilities.source
  const interaction = doc?.kind === 'html' ? capabilities.interaction : undefined
  const { download } = capabilities
  const running = interaction?.running
  const activeDoc = !source?.active && !running ? doc : undefined
  const copyable = activeDoc && capabilities.copyFormats.includes(activeDoc.kind) ? activeDoc : undefined
  const html = activeDoc?.kind === 'html' ? activeDoc.reading : undefined
  const anchors = html?.anchors
  const showOutline = anchors && anchors.length > 1
  const zoomable = file?.kind === 'image' || !!running || !!html?.visible || readable
  if (!copyable && !outline && !showOutline && !source && !interaction && !zoomable && !download) return null
  return <div className="fp-tools" role="group" aria-label="文件预览工具栏">
    {holder}
    {copyable && <Button onClick={() => void copy(copyable.text)}>{copyable.kind === 'markdown' ? '复制 Markdown' : '复制 HTML'}</Button>}
    {outline}
    {showOutline && <Select aria-label="文档目录" placeholder="文档目录" value={section} onChange={setSection}
      className="fp-outline" options={anchors.map(a => ({ value: a.id, label: a.title }))} />}
    {source && <Button disabled={busy} onClick={source.toggle}>{source.active ? '阅读' : '源码'}</Button>}
    {interaction && !interaction.supported && <Alert type="warning" title="当前浏览器不支持受限交互" />}
    {interaction?.supported && <>
      {running && <Button disabled={busy} onClick={interaction.stop}>停止</Button>}
      <Button type="primary" disabled={busy} onClick={() => void interaction.execute()}>{running ? '重置' : interaction.canRunHere ? '运行交互' : '在新窗口运行'}</Button>
      {running && <Typography.Text type="secondary">本地运行</Typography.Text>}
    </>}
    <span style={{ flex: 1 }} />
    {zoomable && <ZoomControls zoom={zoom} setZoom={setZoom} />}
    {download && <Button aria-label="下载" disabled={busy || !download.verified} icon={<DownloadOutlined />} onClick={() => void download.save()}>下载</Button>}
  </div>
}

function PreviewContent({ file, name, zoom, section, source }: {
  file: PreparedFile; name: string; zoom: number; section?: string; source?: boolean
}) {
  if ('blob' in file) return <Resource blob={file.blob} name={name} image={file.kind === 'image'} zoom={zoom} />
  if (source || file.kind === 'text' || file.kind === 'markdown') {
    return <TextView text={file.text} language={file.kind === 'html' ? 'xml' : file.kind === 'markdown' ? 'markdown' : file.language} />
  }
  if (file.readingError) return <Alert type="error" title={file.readingError} />
  return <>
    {file.reading?.restricted && <Alert type="info" title="已限制外部资源" />}
    {file.reading?.visible ? <Paper html={file.reading.html} section={section} zoom={zoom} name={name} />
      : <Alert type="info" title="此文件可能需要运行脚本才能显示内容" />}
  </>
}

function ZoomControls({ zoom, setZoom }: { zoom: number; setZoom(value: number): void }) {
  return <Space.Compact>
    <Button aria-label="缩小" disabled={zoom <= 0.5} icon={<ZoomOutOutlined />} onClick={() => setZoom(zoom - 0.25)} />
    <Button onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</Button>
    <Button aria-label="放大" disabled={zoom >= 3} icon={<ZoomInOutlined />} onClick={() => setZoom(zoom + 0.25)} />
  </Space.Compact>
}

function PreviewHeader({ dialog, close, standalone, name, label, leading, onPop }: Pick<Props, 'dialog' | 'close' | 'standalone'> & {
  name: string; label: ReactNode; leading?: ReactNode; onPop?(): void
}) {
  const [full, setFull] = useState(standalone)
  useEffect(() => {
    dialog.classList.toggle('fp-full', full)
    const dismiss = () => {
      if (full && !standalone) setFull(false)
      else close()
    }
    const cancel = (event: Event) => {
      event.preventDefault()
      dismiss()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (Array.from(document.querySelectorAll('dialog[open]')).at(-1) !== dialog) return
      if (dialog.querySelector('.ant-select-open,[aria-haspopup="true"][aria-expanded="true"],[data-teams-context-menu],[data-text-copy]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      dismiss()
    }
    const stopSelectEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
    }
    dialog.addEventListener('cancel', cancel)
    dialog.addEventListener('keydown', stopSelectEscape)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      dialog.removeEventListener('cancel', cancel)
      dialog.removeEventListener('keydown', stopSelectEscape)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [dialog, full, standalone, close])
  return <div className="fp-tools">
    {leading}
    <Typography.Text strong ellipsis={{ tooltip: name }} style={{ minWidth: 80, flex: 1, fontSize: 17 }}>{name}</Typography.Text>
    {label}
    {!standalone && <>
      {onPop && <Button aria-label="新窗口打开" title="新窗口打开" icon={<ExportOutlined />} onClick={onPop} />}
      <Button aria-label={full ? '退出全屏' : '全屏'} icon={full ? <FullscreenExitOutlined /> : <FullscreenOutlined />} onClick={() => setFull(!full)} />
    </>}
    <Button aria-label="关闭预览" icon={<CloseOutlined />} onClick={close} />
  </div>
}

type FileEntry = FileSetPreviewRequest['files'][number]

function EntryBody({ entry, name, dialog, signal }: Pick<Props, 'dialog' | 'signal'> & { entry: FileEntry; name: string }) {
  const [file, setFile] = useState<PreparedFile>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const life = new AbortController()
    const current = AbortSignal.any([life.signal, signal])
    void readPreviewEntry(entry, current).then(value => {
      current.throwIfAborted()
      setFile(prepare(entry.path, value))
    }).catch(cause => {
      if (!current.aborted) setError(failureMessage(cause))
    })
    return () => life.abort()
  }, [entry, signal, attempt])
  return <PreviewPane file={file} name={name} dialog={dialog} error={error}
    retry={() => { setError(''); setAttempt(attempt + 1) }} capabilities={{ copyFormats: ['markdown'] }} />
}

export function FileSetViewer({ request, dialog, close, signal }: Pick<Props, 'dialog' | 'close' | 'signal'> & { request: FileSetPreviewRequest }) {
  const [entry, select] = useState(request.files[0])
  const [expanded, setExpanded] = useState(true)
  const showTree = request.layout === 'directory'
  const name = entry === request.files[0] ? request.name : entry.path
  const toggle = expanded ? '收起文件树' : '展开文件树'
  const path = (request.prefix ?? '') + entry.path
  return <>
    <PreviewHeader dialog={dialog} close={close} standalone={false} name={request.name}
      leading={showTree && <Button type="text" aria-label={toggle} title={toggle} aria-expanded={expanded}
        icon={expanded ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />} onClick={() => setExpanded(!expanded)} />}
      label={<Typography.Text type="secondary" ellipsis={{ tooltip: path }} className="fp-path">{path}</Typography.Text>} />
    <div className="fp-layout">
      {showTree && <aside className="fp-sidebar" aria-label="文件树" hidden={!expanded}>
        <FileTree files={request.files} selected={entry.path} onSelect={select} />
      </aside>}
      <div className="fp-content">
        <EntryBody key={entry.path} entry={entry} signal={signal} dialog={dialog} name={name} />
      </div>
    </div>
  </>
}

export function Viewer(props: Props) {
  const { request, dialog, close, standalone, signal } = props
  const [index, setIndex] = useState(() => request.groups.findIndex(g => g.key === request.initialGroupKey))
  const group = request.groups[index]
  const [selected, setSelected] = useState(group.initialKey)
  const item = group.versions.find(v => v.key === selected)!
  const [message, setMessage] = useState('')
  const [initial, setInitial] = useState(props.run)
  const select = (next: number, key: string) => { setIndex(next); setSelected(key); setInitial(false); setMessage('') }
  const pop = (run: boolean) => {
    setMessage('')
    void sendPreview({ request: { ...request, groups: [{ ...group, initialKey: selected }], initialGroupKey: group.key }, run }, signal)
      .catch(error => { if (!signal.aborted) setMessage(failureMessage(error)) })
  }
  return <>
    <PreviewHeader dialog={dialog} close={close} standalone={standalone} name={item.name} onPop={() => pop(false)}
      label={group.versions.length > 1 ? <Select aria-label="版本" value={selected} onChange={value => select(index, value)}
        options={group.versions.map(v => ({ value: v.key, label: [v.label, ...v.badges ?? []].join(' · ') }))} />
        : <Typography.Text type="secondary">{[item.label, ...item.badges ?? []].join(' · ')}</Typography.Text>} />
    {message && <Alert type="warning" title={message} />}
    <FileBody key={JSON.stringify([group.key, item.key])} item={item} props={props} pop={pop} runInitially={initial} />
    {request.groups.length > 1 && <div className="fp-tools" style={{ justifyContent: 'center' }}>
      <Button aria-label="上一份" disabled={!index} icon={<LeftOutlined />} onClick={() => select(index - 1, request.groups[index - 1].initialKey)} />
      {index + 1} / {request.groups.length}
      <Button aria-label="下一份" disabled={index + 1 === request.groups.length} icon={<RightOutlined />} onClick={() => select(index + 1, request.groups[index + 1].initialKey)} />
    </div>}
  </>
}
