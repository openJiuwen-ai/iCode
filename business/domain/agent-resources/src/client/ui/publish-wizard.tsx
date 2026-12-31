// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { SkillFiles } from './skill-files.js'
import type { SkillFileSelection, SkillFileCommand, SkillFileView } from '../skill-file-operations.js'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Alert, Button, Collapse, Form, Input, Modal, Select, Space, Tabs, Tooltip } from 'antd'
import { mountPublicationFiles, type PublicationFileReader } from './publication-review.js'
import { ResourceDialogTheme } from './resource-dialog-theme.js'
import { mountUiOverlay, ui } from '@icode-teams/plugin-sdk/ui'
import { reactRootIdentifierPrefix } from '@icode-teams/plugin-sdk/ui'
import { publishTargetKey, type PublishPreparation, type PublishReceipt, type PublishTarget, type ReviewedPublishTarget } from '../../shared/local-resource-contract.js'

type Plan = Extract<PublishPreparation, {state: 'options'}>
type Content = Extract<PublishPreparation, {state: 'content'}>
type Review = { content: Content }
type Draft = { version: string; note: string; owner: string; visibility: string }
type Published = Extract<PublishReceipt, {state: 'published'}>
type WizardResult = Published | 'view-publications' | null
type Notice = { kind: 'draft-created' | 'unconfirmed' | 'upload'; detail: string; warnings: string[] }
type DialogOrigin = { signal: AbortSignal; trigger: HTMLButtonElement }
type PublicationFiles = {
  open(target: PublishTarget): Promise<SkillFileView>
  call<T>(command: SkillFileCommand): Promise<T>
  release(operationId: string): void
}
type Options = DialogOrigin & {
  files?: PublicationFiles
  plan: Plan
  fixedPublicationId?: string
  canViewPublications: boolean
  readFile: PublicationFileReader
  prepare(target: PublishTarget, selection?: SkillFileSelection): Promise<Content>
  submit(content: Content, target: PublishTarget, version: string, note: string): Promise<PublishReceipt>
  failure(error: unknown): { message: string; unconfirmed: boolean }
}
const omittedFieldLabels: Record<string, string> = {
  metadata: '本地元数据',
  verify_ssl: '验证 TLS 证书',
  bypass_proxy: '绕过代理',
  http_headers: '额外请求头',
  chat_options: 'Chat 选项',
  id: '原生标识',
}
const keyOf = (value: object) => JSON.stringify(value)
const nextVersion = (version: string) => version.replace(/\d+$/, value => String(Number(value) + 1))
const ownerLabel = (owner: Plan['owners'][number]['owner'], plan: Plan) => owner.kind === 'personal' ? '个人发布' : `团队「${plan.groups.find(group => group.id === owner.groupId)?.name ?? owner.groupId}」`
const visibilityLabel = (scope: Plan['owners'][number]['visibilities'][number], plan: Plan): string => scope.kind === 'private' ? '仅自己' : scope.kind === 'public' ? '公开' : `团队共享（${plan.groups.find(group => group.id === scope.groupId)?.name ?? scope.groupId}）`
function PackageReview({ content, readFile, onBlocked }: Review & { readFile: PublicationFileReader; onBlocked: (blocked: boolean) => void }) {
  const bundle = content.review, previous = content.comparison.previous
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    mountPublicationFiles(panel.current!, content, readFile, controller.signal, onBlocked)
    return () => controller.abort()
  }, [content, readFile, onBlocked])
  const pre = (text: string) => <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 }}>{text}</pre>
  return <>
    {content.comparison.state === 'same' && <p className={ui.note}>与发布记录 {content.comparison.version} 内容一致{content.comparison.withdrawn ? '（已撤回）' : ''}</p>}
    <div ref={panel} />
    {(!bundle.files.length || bundle.definition.category === 'mcp') && <>
      {previous && content.comparison.state === 'different' && <Collapse items={[{key:'previous',label:`旧版内容（${content.comparison.version}）`,children:pre(previous.definition.payload.kind === 'native' ? previous.definition.payload.content : JSON.stringify(previous.definition.payload,null,2))}]} />}
      {pre(bundle.definition.payload.kind === 'native' ? bundle.definition.payload.content : JSON.stringify(bundle.definition.payload, null, 2))}
    </>}
  </>
}
function publishProblem(message: string): string {
  switch (message) {
    case '版本号已存在，请返回修改版本号':
    case '该版本号已发布，不可覆盖；请改用新的版本号发布':
      return '该版本号已被使用，请更换版本号。'
    case '发布归属或共享范围已变化，请重新核对':
    case '发布目标、归属或共享范围已变化，请重新准备发布并核对':
    case '发布目标、归属或共享范围已变化，请重新打开发布向导核对':
      return '资源的共享范围已发生变化，请重新核对后发布。'
    case '发布目标、归属、共享范围或来源在核对后已变化，请重新准备发布并核对':
      return '资源来源、归属或共享范围已发生变化，请重新核对后发布。'
    case '发布来源在提交前已变化，请重新准备':
    case '资源内容在核对后已变化，请重新核对后再发布':
      return '资源内容已发生变化，请重新核对后发布。'
    case '没有发布权限':
    case '没有维护权限':
    case '所选归属或共享范围不再允许发布':
      return '你已没有权限向当前范围发布资源，请重新选择。'
    case '该发布物已下架，请先到我的发布重新上架':
    case '发布物已下架，请先到我的发布重新上架':
    case '同名发布物已下架，请先重新上架':
    case '该资源已下架，请在“我的发布”重新上架':
    case '资源不可发布':
      return '该资源已下架，请前往「我的发布」重新上架。'
    case '发布票据无效':
    case '发布票据缺少有效上传方式':
    case '缺少发布上传令牌':
    case '发布上传令牌无效':
      return '暂时无法上传资源，请稍后重试。'
    case '发布直传票据形态无效，请升级客户端后重试':
      return '暂时无法上传资源，请升级客户端后重试。'
    default: return message
  }
}

function uploadNotice(message: string, resource: string): Notice | undefined {
  let reason: string
  if (message.startsWith('发布包直传对象存储失败（网络错误）')) reason = '网络连接异常'
  else if (message.startsWith('发布包直传被对象存储拒绝（HTTP ')) reason = '上传请求被拒绝'
  else if (message.startsWith('发布包直传已取消：')) reason = '上传已取消'
  else return
  const warnings: string[] = []
  if (message.includes('；发布异常后撤销上传令牌未完成')) warnings.push('本次上传凭证未能撤销。')
  if (message.includes('；发布操作锁释放未完成')) warnings.push('发布操作锁未能释放。')
  return {kind: 'upload', detail: `${reason}，${resource} 未能上传。`, warnings}
}

function PublicationSelection({ files, target, changed }: { files: PublicationFiles; target: ReviewedPublishTarget; changed(selection?: SkillFileSelection): void }) {
  const [open] = useState(() => () => files.open(target))
  return <SkillFiles open={open} call={files.call} release={files.release} changed={changed} />
}

function PublishWizard({ options, finish }: {options: Options; finish(result: WizardResult): void}) {
  const { plan } = options
  const targets = options.fixedPublicationId ? plan.targets.filter(item => item.publication.id === options.fixedPublicationId) : plan.targets
  const owners = options.fixedPublicationId ? [] : plan.owners
  const [active, setActive] = useState(targets.find(item => item.allowed)?.publication.id ?? (owners.length ? 'new' : targets[0]?.publication.id ?? 'none'))
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [blocked, setBlocked] = useState(false)
  const [review, setReview] = useState<Review>()
  const [selection, setSelection] = useState<SkillFileSelection>()
  const [step, setStep] = useState<'options' | 'review'>('options')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const [problem, setProblem] = useState<string>()
  const [notice, setNotice] = useState<Notice>()
  const publication = targets.find(item => item.publication.id === active)
  const owner = owners.find(item => keyOf(item.owner) === drafts[active]?.owner) ?? owners[0]
  const defaultVisibility = (choice: Plan['owners'][number]) => {
    const targetOwner = choice.owner
    const preferred = targetOwner.kind === 'group'
      ? choice.visibilities.findIndex(scope => scope.kind === 'group' && scope.groupId === targetOwner.groupId)
      : choice.visibilities.findIndex(scope => scope.kind === 'private')
    return preferred >= 0 ? preferred : 0
  }
  const visibility = owner?.visibilities.find(item => keyOf(item) === drafts[active]?.visibility) ?? (owner ? owner.visibilities[defaultVisibility(owner)] : undefined)
  const initialVersion = () => {
    if (!publication) return '1.0.0'
    let version = publication.publication.versions.at(-1)?.version ?? ''
    for (let i = 0; i <= publication.publication.versions.length; i++) {
      const next = nextVersion(version)
      version = next && next !== version ? next : '1.0.0'
      if (!publication.publication.versions.some(item => item.version === version)) return version
    }
    return ''
  }
  const draft = drafts[active] ?? { version: initialVersion(), note: '', owner: owner ? keyOf(owner.owner) : '', visibility: visibility ? keyOf(visibility) : '' }
  const update = (values: Partial<Draft>) => { if ('owner' in values || 'visibility' in values) setSelection(undefined); setDrafts(current => ({ ...current, [active]: { ...draft, ...values } })); setReview(undefined); setProblem(undefined) }
  const target: ReviewedPublishTarget | undefined = active === 'new' ? owner && visibility && { kind: 'new', owner: owner.owner, visibility }
    : publication?.allowed ? { kind: 'existing', id: publication.publication.id, owner: publication.publication.owner, visibility: publication.publication.visibility } : undefined
  const needsCopy = active === 'new' ? plan.newNeedsCopy : publication?.needsCopy
  const resource = `「${plan.source.name}」v${draft.version.trim()}`
  const unconfirmed = (warnings: string[]): Notice => ({kind: 'unconfirmed', detail: `暂时无法确认${resource} 是否已发布。`, warnings})
  const perform = async (work: () => Promise<void>, writing = false) => {
    if (pending.current || options.signal.aborted || (notice && (notice.kind !== 'upload' || writing))) return
    pending.current = true; setBusy(true); setProblem(undefined); setNotice(undefined)
    try { await work() }
    catch (error) {
      if (!options.signal.aborted) {
        const failure = options.failure(error)
        if (writing) {
          if (failure.unconfirmed) { setNotice(unconfirmed([])); return }
          const upload = review?.content.target.kind === 'existing' && uploadNotice(failure.message, resource)
          if (upload) { setNotice(upload); return }
          setReview(undefined); setStep('options')
        }
        setProblem(failure.unconfirmed ? '暂时无法读取发布内容，请稍后重试。' : publishProblem(failure.message))
      }
    }
    finally { pending.current = false; if (!options.signal.aborted) setBusy(false) }
  }
  const prepare = () => perform(async () => {
    if (!target || options.files && !selection) return
    const version = draft.version.trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(version)) throw new Error('版本号需以字母或数字开头，仅含字母、数字、点、下划线与连字符。')
    if (publication?.publication.versions.some(item => item.version === version)) throw new Error('版本号已存在，请修改版本号')
    const prepared = await options.prepare(target, selection)
    if (options.signal.aborted) return
    if (publishTargetKey(prepared.target) !== publishTargetKey(target)) throw new Error('发布目标、归属或共享范围已变化，请重新打开发布向导核对')
    setBlocked(false)
    setReview({ content: prepared }); setStep('review')
  })
  const submit = () => perform(async () => {
    if (!review || !target || blocked) return
    const receipt = await options.submit(review.content, review.content.target, draft.version.trim(), draft.note.trim())
    if (options.signal.aborted) return
    if (receipt.state === 'published') { finish(receipt); return }
    if (receipt.state === 'unconfirmed') { setNotice(unconfirmed(receipt.warnings)); return }
    const cause = receipt.message.split('本次版本未确认发布：')[1]?.split('。请到我的发布')[0]
    const upload = uploadNotice(cause ?? receipt.message, resource)
    setNotice({kind: 'draft-created', detail: upload?.detail ?? `${resource} 未发布。${publishProblem(cause ?? '')}`, warnings: [...receipt.warnings, ...(upload?.warnings ?? [])]})
  }, true)
  if (notice) {
    const uncertain = notice.kind === 'unconfirmed'
    const hint = uncertain ? '请先在「我的发布」中查看结果，避免重复提交。'
      : notice.kind === 'draft-created' ? '发布记录已保留，可在「我的发布」中重试。'
      : review?.content.comparison.state === 'no-version' ? '发布记录已保留，可以重试。' : '已发布的版本不受影响。'
    const retry = () => {
      setReview(undefined)
      setStep('options')
      if (options.files) { setSelection(undefined); setNotice(undefined) }
      else void prepare()
    }
    return <Modal open centered getContainer={false} width="min(460px, 92vw)" closable={false} maskClosable={false} onCancel={() => finish(null)}
      title={<Alert type={uncertain ? 'warning' : 'error'} showIcon style={{background: 'transparent', border: 0, padding: 0}}
        title={<h3 style={{margin: 0}}>{uncertain ? '发布结果待确认' : '发布失败'}</h3>} />}
      styles={{body: {overflowWrap: 'anywhere', maxHeight: '60vh', overflowY: 'auto'}, footer: {marginTop: 'var(--ui-space-3)'}}}
      footer={<Space wrap>
        <Button onClick={() => finish(null)}>关闭</Button>
        {notice.kind === 'upload' ? <Button type="primary" onClick={retry}>重试发布</Button>
          : options.canViewPublications && <Button type="primary" onClick={() => finish('view-publications')}>{uncertain ? '查看发布结果' : '前往我的发布'}</Button>}
      </Space>}>
      <div>{notice.detail}</div>
      <div style={{color: 'var(--ui-color-text-secondary)', marginTop: 'var(--ui-space-1)'}}>{hint}</div>
      {notice.warnings.length > 0 && <Alert type="warning" title={notice.warnings.join('；')} />}
    </Modal>
  }
  const writing = busy && step === 'review'
  const omittedFields = review?.content.omittedFields ?? []
  const omittedReadable = omittedFields.map(field => omittedFieldLabels[field] ?? field).join('、')
  const latestPubVersion = publication?.publication.versions.at(-1)?.version
  const subtitle = active === 'new'
    ? '新建独立发布记录'
    : publication
      ? `${latestPubVersion ? `已关联发布记录 v${latestPubVersion}` : '草稿发布记录'} · ${ownerLabel(publication.publication.owner, plan)}`
      : ''
  const stepBar = (current: 1 | 2) => {
    const steps: Array<[1 | 2 | 3, string]> = [[1, '版本与范围'], [2, '核对共享内容与差异'], [3, '发布完成']]
    return <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', marginBottom: 16, borderRadius: 10, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)', fontSize: 12.5 }}>
      {steps.map(([num, label], index) => {
        const done = num < current
        const activeStep = num === current
        const badgeStyle = done
          ? { background: 'var(--ui-color-success-soft)', color: 'var(--ui-color-success)' }
          : activeStep
            ? { background: 'var(--ui-color-primary)', color: 'var(--ui-color-surface)' }
            : { background: 'var(--ui-color-border-strong)', color: 'var(--ui-color-text-secondary)' }
        const textStyle = done
          ? { color: 'var(--ui-color-success)', fontWeight: 550 }
          : activeStep
            ? { color: 'var(--ui-color-primary)', fontWeight: 650 }
            : { color: 'var(--ui-color-muted)', fontWeight: 500 }
        return <span key={num} style={{ display: 'contents' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', ...textStyle }}>
            <span style={{ width: 20, height: 20, borderRadius: '50%', display: 'inline-grid', placeItems: 'center', fontSize: 11, fontWeight: 650, flexShrink: 0, ...badgeStyle }}>{done ? '✓' : num}</span>
            {label}
          </span>
          {index < steps.length - 1 && <span aria-hidden="true" style={{ flex: 1, height: 1, background: 'var(--ui-color-divider)', minWidth: 12 }} />}
        </span>
      })}
    </div>
  }
  return <Modal open getContainer={false} width="min(780px, 92vw)" destroyOnHidden
    title={<div style={{ display: 'grid', gap: 2 }}>
      <h3 style={{ margin: 0, fontSize: 18, fontWeight: 680, letterSpacing: '-0.015em' }}>{step === 'options' ? `发布资源：${plan.source.name}` : <>核对共享内容与差异{omittedFields.length > 0 && <Tooltip trigger={['hover', 'focus']} title={`本次未共享字段：${omittedReadable}，属于本机字段，暂不支持发布（本地内容仍会保留）。`}><span tabIndex={0} aria-label="查看未共享字段" style={{ cursor: 'default' }}> ⓘ</span></Tooltip>}</>}</h3>
      {step === 'options' && subtitle && <div style={{ fontSize: 12, fontWeight: 400, color: 'var(--ui-color-muted)' }}>{subtitle}</div>}
    </div>}
    keyboard={!writing} closable={!writing} maskClosable={false} onCancel={() => { if (!writing) finish(null) }}
    styles={{ body: { maxHeight: '65vh', overflowY: 'auto', scrollbarWidth: 'auto', paddingTop: 12 }, footer: { marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--ui-color-divider)' } }}
    footer={<Space>
      <Button disabled={writing} onClick={() => finish(null)}>取消</Button>
      {step === 'review' && <Button disabled={busy} onClick={() => { setStep('options'); setReview(undefined); setProblem(undefined) }}>返回修改</Button>}
      <Button type="primary" aria-label={step === 'options' ? '下一步' : '发布'} htmlType="button" disabled={!target || busy || !!options.files && !selection || (step === 'review' && blocked)} loading={busy} onClick={step === 'options' ? prepare : submit}>{step === 'options' ? '下一步' : '发布'}</Button>
    </Space>}>
    {step === 'options' ? <Form layout="vertical" noValidate disabled={busy} onFinish={prepare}>
      {stepBar(1)}
      {plan.sourceNote && <p className={ui.note} style={{ marginTop: 0, marginBottom: 12 }}>{plan.sourceNote}</p>}
      <Tabs activeKey={active} onChange={value => { setActive(value); setSelection(undefined); setReview(undefined); setProblem(undefined) }} items={[
        ...targets.map(item => ({ key: item.publication.id, label: <span title={item.reason && publishProblem(item.reason)}>{ownerLabel(item.publication.owner, plan)}</span>, disabled: busy || !item.allowed })),
        ...(owners.length ? [{ key: 'new', label: '＋ 新发布', disabled: busy }] : []),
      ]} />
      {!target && <Alert type="error" style={{ marginBottom: 12 }} title={`无法发布：${publishProblem(publication?.reason ?? '没有可用发布目标')}`} />}
      {active === 'new' ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0 12px' }}>
        <Form.Item label="归属"><Select aria-label="归属" showSearch optionFilterProp="label" listHeight={220} getPopupContainer={node => node.closest('.ant-modal-content') as HTMLElement ?? document.body} value={owner ? keyOf(owner.owner) : undefined} options={owners.map(item => ({ value: keyOf(item.owner), label: item.label }))} onChange={value => update({ owner: value, visibility: '' })} /></Form.Item>
        <Form.Item label="共享范围"><Select aria-label="共享范围" showSearch optionFilterProp="label" listHeight={220} getPopupContainer={node => node.closest('.ant-modal-content') as HTMLElement ?? document.body} value={visibility && keyOf(visibility)} options={owner?.visibilities.map(item => ({ value: keyOf(item), label: visibilityLabel(item, plan) }))} onChange={value => update({ visibility: value })} /></Form.Item>
      </div> : publication && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10, padding: '10px 14px', marginBottom: 14, borderRadius: 10, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)' }}>
        <div><div style={{ fontSize: 11.5, color: 'var(--ui-color-muted)' }}>归属</div><div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ui-color-text)', marginTop: 2 }}>{ownerLabel(publication.publication.owner, plan)}</div></div>
        <div><div style={{ fontSize: 11.5, color: 'var(--ui-color-muted)' }}>共享范围</div><div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ui-color-text)', marginTop: 2 }}>{visibilityLabel(publication.publication.visibility, plan)}</div></div>
        <div><div style={{ fontSize: 11.5, color: 'var(--ui-color-muted)' }}>最近发布记录</div><div style={{ fontSize: 13, fontWeight: 600, fontFamily: 'var(--ui-font-family-mono)', color: 'var(--ui-color-text)', marginTop: 2 }}>{latestPubVersion ? `v${latestPubVersion}` : '尚未发布过版本'}</div></div>
      </div>}
      {needsCopy && <p className={ui.note} style={{ marginTop: 0, marginBottom: 12 }}>发布成功后将保存独立维护副本，原卡及其应用关系保留。</p>}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, 180px) minmax(0, 1fr)', gap: '0 12px' }}>
        <Form.Item label="版本号" required><Input autoFocus aria-label="版本号" style={{ fontFamily: 'var(--ui-font-family-mono)' }} value={draft.version} onPressEnter={event => { event.preventDefault(); void prepare() }} onChange={event => update({ version: event.target.value })} /></Form.Item>
        <Form.Item label="版本说明（可选）"><Input aria-label="版本说明" placeholder="简述本次变更内容" maxLength={200} value={draft.note} onPressEnter={event => { event.preventDefault(); void prepare() }} onChange={event => update({ note: event.target.value })} /></Form.Item>
      </div>
    </Form> : review && <>
      {stepBar(2)}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '10px 14px', marginBottom: 12, borderRadius: 10, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)', fontSize: 13 }}>
        <span style={{ color: 'var(--ui-color-text)', fontWeight: 550 }}>{ownerLabel(review.content.target.owner, plan)} · {visibilityLabel(review.content.target.visibility, plan)}</span>
        <span style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 12.5, fontWeight: 600, padding: '1px 8px', borderRadius: 999, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)' }}>v{draft.version.trim()}</span>
      </div>
      {draft.note && <p style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--ui-color-text-secondary)' }}>{draft.note}</p>}
      {review.content.source.category === 'mcp' && review.content.review.files.length > 0
        ? <p className={ui.note} style={{ marginTop: 0 }}>本次发布使用资源原件，不包含运行目录中的本地修改和运行数据。{review.content.needsCopy && '发布成功后将创建独立维护副本，原卡及其应用关系保留。'}</p>
        : review.content.needsCopy && <p className={ui.note} style={{ marginTop: 0 }}>发布成功后将保存独立维护副本，原卡及其应用关系保留。</p>}
      <PackageReview {...review} readFile={options.readFile} onBlocked={setBlocked} />
    </>}
    {options.files && target && <fieldset disabled={busy} hidden={step !== 'options'} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <legend style={{ fontSize: 'inherit', fontWeight: 600 }}>发布包含的文件</legend>
      <PublicationSelection key={publishTargetKey(target)} files={options.files} target={target} changed={setSelection} />
    </fieldset>}
    {problem && <Alert type="error" style={{ marginTop: 12 }} title={problem} role="alert" />}
  </Modal>
}

type PublishedOptions = DialogOrigin & {
  refresh: () => Promise<void>
  viewPublications?: () => void
  notify: (kind: 'success' | 'warning', title: string, detail: string) => void
}

function additionalWarnings(receipt: Published) {
  const warnings = new Set<string>()
  for (const text of receipt.warnings) {
    if (receipt.localLink === 'failed' && text.startsWith('线上已发布，本机关联未完成：')) continue
    if (receipt.accountHistory === 'failed' && text.startsWith('线上已发布，账号历史登记未完成：')) continue
    if (text.startsWith('发布操作锁释放未完成：')) warnings.add('本次发布尚未完成清理，请稍后再进行其他发布操作。')
    else if (receipt.createdCopy?.state !== 'partial' || !text.startsWith('副本「')) warnings.add(text)
  }
  if (receipt.createdCopy?.state === 'partial') warnings.add('本机副本已保存，部分记录未更新，请在「我的资源」中核对。')
  return [...warnings]
}

export async function showPublished(receipt: Published, options: PublishedOptions) {
  const {signal, refresh, notify, viewPublications} = options
  if (signal.aborted) return
  const resource = `「${receipt.publication.name}」v${receipt.version}`
  const localFailed = receipt.localLink === 'failed', historyFailed = receipt.accountHistory === 'failed'
  const extra = additionalWarnings(receipt)
  const pending = [
    ...(localFailed ? ['本机可能未显示本次发布记录。'] : []),
    ...(historyFailed ? ['更换设备后，可能无法通过「恢复历史获取」恢复此版本。'] : []),
    ...extra,
  ]
  let refreshFailed = false
  try { await refresh() } catch { refreshFailed = true }
  if (signal.aborted) return
  const historyOnly = historyFailed && pending.length === 1
  if (refreshFailed || localFailed || extra.length) {
    const result = await mountPublishDialog<'view' | 'refreshed'>(options, (finish, lifetime) =>
      <PublishedWarning resource={resource} pending={pending} localFailed={localFailed} refreshFailed={refreshFailed}
        historyOnly={historyOnly} canView={!!viewPublications} signal={lifetime} refresh={refresh} finish={finish} />)
    if (signal.aborted) return
    if (result === 'view') viewPublications?.()
    if (result !== 'refreshed' || !historyOnly) return
  }
  if (historyOnly) {
    notify('warning', '发布成功，历史记录可能未更新', `${resource} 已成功发布，可正常使用。但登记失败，更换设备后，可能无法通过「恢复历史获取」恢复此版本。`)
  } else notify('success', '发布成功', `${resource} 已发布。`)
}

function PublishedWarning({ resource, pending, localFailed, historyOnly, refreshFailed, canView, signal, refresh, finish }: {
  resource: string; pending: string[]; localFailed: boolean; historyOnly: boolean; refreshFailed: boolean; canView: boolean
  signal: AbortSignal; refresh: () => Promise<void>; finish(result: 'view' | 'refreshed' | null): void
}) {
  const [state, setState] = useState<'failed' | 'retrying' | 'retry-failed' | 'ready'>(refreshFailed ? 'failed' : 'ready')
  const retrying = state === 'retrying', needsRefresh = state !== 'ready'
  const refreshOnly = !pending.length
  const localOnly = localFailed && pending.length === 1 && !needsRefresh
  const title = refreshOnly ? '发布成功，页面刷新失败' : localOnly ? '发布成功，本机记录未更新' : '发布成功，部分记录未更新'
  const retry = async () => {
    if (signal.aborted || retrying) return
    setState('retrying')
    try { await refresh() } catch {
      if (!signal.aborted) setState('retry-failed')
      return
    }
    if (signal.aborted) return
    if (refreshOnly || historyOnly) finish('refreshed')
    else setState('ready')
  }
  return <Modal open centered getContainer={false} width="min(480px, 92vw)" closable={false} maskClosable={false} onCancel={() => finish(null)}
    title={<Alert type="warning" showIcon style={{background: 'transparent', border: 0, padding: 0}} title={<h3 style={{margin: 0}}>{title}</h3>} />}
    styles={{body: {overflowWrap: 'anywhere', maxHeight: '60vh', overflowY: 'auto'}, footer: {marginTop: 'var(--ui-space-3)'}}}
    footer={<Space wrap>
      <Button onClick={() => finish(null)}>{refreshOnly ? '稍后再说' : '关闭'}</Button>
      {needsRefresh && <Button type={localFailed && canView ? 'default' : 'primary'} onClick={retry} loading={retrying}>重新刷新</Button>}
      {localFailed && canView && <Button type="primary" onClick={() => finish('view')}>前往我的发布</Button>}
    </Space>}>
    <div>{resource} 已成功发布{refreshOnly ? '。' : '，无需重新发布。'}</div>
    <div style={{color: 'var(--ui-color-text-secondary)', marginTop: 'var(--ui-space-1)'}}>
      {refreshOnly ? '当前页面可能仍显示旧数据，请重新刷新。'
        : localOnly ? '「我的资源」中可能未显示本次发布记录，你可以前往「我的发布」查看实际版本。'
        : <ul style={{margin: 0, paddingInlineStart: '1.5em'}}>{pending.map(item => <li key={item}>{item}</li>)}
          {needsRefresh && <li>当前页面未能刷新。</li>}</ul>}
    </div>
    {state === 'retry-failed' && <Alert type="error" role="alert" title="刷新失败，请检查网络后重试。" style={{marginTop: 'var(--ui-space-2)'}} />}
  </Modal>
}

export function showPublishWizard(options: Options): Promise<WizardResult> {
  return mountPublishDialog<NonNullable<WizardResult>>(options, (finish, signal) =>
    <PublishWizard options={{...options, signal}} finish={finish} />)
}

function mountPublishDialog<T>({ signal, trigger }: DialogOrigin, render: (finish: (result: T | null) => void, lifetime: AbortSignal) => ReactNode): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null)
  return new Promise(resolve => {
    const lifetime = new AbortController()
    const host = document.createElement('div')
    const root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
    let finished = false
    let unmount = () => host.remove()
    const finish = (receipt: T | null) => {
      if (finished) return
      finished = true; lifetime.abort(); root.unmount(); unmount(); resolve(receipt)
      requestAnimationFrame(() => {
        if (!signal.aborted && trigger.isConnected && document.activeElement === document.body) trigger.focus()
      })
    }
    host.dataset.noCopy = ''
    unmount = mountUiOverlay(host, signal, ()=>finish(null))
    if (!finished) root.render(<ResourceDialogTheme host={host}>{render(finish, AbortSignal.any([signal, lifetime.signal]))}</ResourceDialogTheme>)
  })
}
