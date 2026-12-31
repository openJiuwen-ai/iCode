// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState } from 'react'
import { ArrowRightOutlined, CodeSandboxOutlined, CopyOutlined, FileTextOutlined, FolderOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { Alert, Button, Empty, Input, message, Space, Tag, Typography } from 'antd'
import { writeClipboardText, type UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { mountReact, s } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, ownerCall, ReadView, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import type { ProjectOverviewRegionInput, ProjectOverviewRegionIntent } from '@icode-teams/plugin-sdk/foundation/workspace'
import type { GuideFile, GuideSkill, GuideSource, ProjectAiGuide } from '../ai-guide.js'

const styles = `
.project-ai-panel {
  background: var(--ui-color-surface);
  border: var(--ui-border-block);
  border-radius: var(--ui-radius-card);
  box-shadow: var(--ui-shadow-block);
  padding: 16px 20px;
  display: grid;
  gap: 12px;
  color: var(--ui-color-text);
  min-width: 0;
  grid-template-columns: minmax(0,1fr);
}
.project-ai-panel h3 { margin: 0; font-size: 14.5px; font-weight: 650; }
.project-ai-panel .guide-summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%,185px),1fr)); gap: 16px; }
.project-ai-panel .guide-item {
  display: grid; gap: 5px; width: 100%; min-width: 0; background: transparent; border: 0; padding: 0;
  color: inherit; border-radius: 0; text-align: left; cursor: pointer; font: inherit; overflow-wrap: anywhere;
}
.project-ai-panel .guide-item:hover, .project-ai-panel .guide-item:hover .guide-note { color: var(--ui-color-primary); }
.project-ai-panel .guide-item:focus-visible { outline: 2px solid var(--ui-color-ring); outline-offset: 2px; }
.project-ai-panel .guide-summary .guide-item { align-content: start; font-size: var(--ui-font-size-note); }
.project-ai-panel .guide-note { color: var(--ui-color-text-secondary); }
.project-ai-panel .guide-summary .guide-note {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
}
.guide-layout {
  display: grid;
  grid-template-columns: minmax(260px, 300px) minmax(0, 1fr);
  gap: 18px;
  align-items: start;
}
.guide-rail {
  background: var(--ui-color-surface);
  border: var(--ui-border-block);
  border-radius: var(--ui-radius-card);
  box-shadow: var(--ui-shadow-block);
  padding: 10px;
  display: grid;
  gap: 8px;
  min-width: 0;
}
.guide-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--ui-color-muted);
}
.guide-nav-list {
  display: grid;
  gap: 2px;
}
.guide-nav-btn {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-width: 0;
  padding: 9px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ui-color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.14s ease, box-shadow 0.14s ease;
}
.guide-nav-btn:hover {
  background: var(--ui-color-fill);
}
.guide-nav-btn.is-active {
  background: var(--ui-color-primary-faint);
  box-shadow: inset 0 0 0 1px var(--ui-color-ring);
}
.guide-nav-btn:focus-visible {
  outline: 2px solid var(--ui-color-ring);
  outline-offset: 1px;
}
.guide-nav-ico {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  flex: none;
  display: inline-grid;
  place-items: center;
  font-size: 14px;
  background: var(--ui-color-surface-sunken);
  color: var(--ui-color-muted);
  border: 1px solid var(--ui-color-divider);
}
.guide-nav-btn.is-active .guide-nav-ico {
  background: var(--ui-color-primary-soft);
  color: var(--ui-color-primary);
  border-color: transparent;
}
.guide-nav-meta {
  min-width: 0;
  flex: 1;
  display: grid;
  gap: 2px;
}
.guide-nav-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-color-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.guide-nav-sub {
  font-size: 11.5px;
  color: var(--ui-color-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.guide-nav-error {
  color: var(--ui-color-warning);
}
.guide-detail {
  background: var(--ui-color-surface);
  border: var(--ui-border-block);
  border-radius: var(--ui-radius-card);
  box-shadow: var(--ui-shadow-block);
  min-width: 0;
  overflow: hidden;
}
.guide-detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 14px 20px;
  border-bottom: 1px solid var(--ui-color-divider);
}
.guide-detail-body {
  padding: 18px 22px 22px;
  display: grid;
  gap: 14px;
}
.guide-prompt-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-radius: 9px;
  background: var(--ui-color-primary-faint);
  border: 1px solid var(--ui-color-ring);
  font-size: 13px;
}
.guide-source-box {
  margin: 0;
  padding: 16px 18px;
  border-radius: 10px;
  background: var(--ui-color-surface-sunken);
  border: 1px solid var(--ui-color-divider);
  font-family: var(--ui-font-family-mono);
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--ui-color-text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 460px;
  overflow: auto;
}
@media (max-width: 820px) {
  .guide-layout {
    grid-template-columns: minmax(0, 1fr);
  }
}
`

type Props = { context: UiMountContext; projectId: string }
const isEmpty = (guide: ProjectAiGuide) => !guide.hasRules && !guide.skills.length

function useGuide({ context, projectId }: Props) {
  return useRead(context, `ai-guide:${projectId}`, async signal =>
    await ownerCall(context, 'project-management', { action: 'ai-guide.read', projectId, expectedIdentity: contextIdentity(context) }, signal) as ProjectAiGuide)
}

const scenarios = [
  { label: '跨域协作', pattern: /跨域|跨团队|跨仓|跨领域|协作|cross[- ](?:domain|team|repo)|collaborat/i, prompt: '查一下这次改动涉及哪些团队，列出需要确认的依赖。' },
  { label: '研发与验证', pattern: /研发|开发|验证|检查|测试|回归|评审|代码|交付|\b(?:review|test|debug|develop|build|code)/i, prompt: '检查本次改动，列出还需要完成的验证。' },
  { label: '部署与维护', pattern: /部署|运维|迁移|升级|回滚|deploy|migration|upgrade|rollback/i, prompt: '核对当前环境与版本，列出操作前的准备事项。' },
  { label: '仓库 Skill', pattern: /$/, prompt: '说明在当前项目中使用它需要准备哪些信息。' },
]
function scenario(skill: GuideSkill) {
  const text = skill.description
  let first = text.length
  let selected = scenarios[scenarios.length - 1]
  for (const item of scenarios) {
    const position = text.search(item.pattern)
    if (position >= 0 && position < first) {
      first = position
      selected = item
    }
  }
  return selected
}

function GuidePreview({ context, projectId, skill, initialSource, onClose }: Props & { skill?: GuideSkill; initialSource?: GuideSource; onClose(): void }) {
  const path = skill?.path ?? 'AGENTS.md'
  const { state, reload } = useRead(context, JSON.stringify(['ai-guide-source', projectId, path]), async signal => {
    if (!context.filePreview?.openFiles) throw new Error('客户端未提供文件预览能力')
    const command = { action: 'ai-guide.read', projectId, path, expectedIdentity: contextIdentity(context) }
    const source = initialSource ?? await ownerCall(context, 'project-management', command, signal) as GuideSource
    signal.throwIfAborted()
    const split = source.path.lastIndexOf('/') + 1
    const preview = context.filePreview.openFiles({
      name: skill?.title ?? '项目规范',
      layout: skill ? 'directory' : 'document',
      prefix: source.path.slice(0, split) || undefined,
      files: [
        { path: source.path.slice(split), read: async () => new TextEncoder().encode(source.content.slice(source.bodyOffset)) },
        ...source.files.map(({ path, id }) => ({
          path,
          async read(signal: AbortSignal) {
            const file = await ownerCall(context, 'project-management', { ...command, fileId: id }, signal) as GuideFile
            return Uint8Array.from(atob(file.base64), char => char.charCodeAt(0))
          },
        })),
      ],
    })
    signal.addEventListener('abort', preview.close, { once: true })
    void preview.closed.then(() => { if (!signal.aborted) onClose() })
  })
  return <ReadView state={state} retry={reload} compact>{() => null}</ReadView>
}

function OverviewAiGuide({ context, input }: { context: UiMountContext; input: ProjectOverviewRegionInput }) {
  const { projectId } = input
  const { state, reload } = useGuide({ context, projectId })
  const [rulesOpen, setRulesOpen] = useState(false)
  const hidden = input.autoHideWhenEmpty && (state.status === 'loading' || (state.status === 'ready' && isEmpty(state.value)))
  useEffect(() => {
    context.emitIntent?.({ type: 'overview.card-visibility', cardId: 'ai-guide', visible: !hidden } satisfies ProjectOverviewRegionIntent)
  }, [context, hidden])
  if (hidden) return null
  const navigate = (guideQuery?: string) => context.emitIntent?.({ type: 'overview.navigate', page: 'ai-guide', guideQuery } satisfies ProjectOverviewRegionIntent)
  return <section aria-label="AI 指南" className="project-ai-panel">
    <style>{styles}</style>
    <div style={s.between}>
      <h3>AI 指南</h3>
      <Button type="link" size="small" style={{ paddingInline: 0, height: 'auto' }} onClick={() => navigate()}>
        {state.status === 'ready' && state.value.skills.length ? `查看全部 ${state.value.skills.length} 个 Skill` : '查看指南'} <ArrowRightOutlined />
      </Button>
    </div>
    <ReadView state={state} retry={reload} compact>{guide => {
      if (isEmpty(guide)) return <GuideEmpty guide={guide} />
      const groups = scenarios.map(group => ({
        label: group.label,
        skills: guide.skills.filter(skill => scenario(skill) === group),
      })).filter(group => group.skills.length > 0)
      return <div className="guide-summary">
        {guide.hasRules && <button type="button" className="guide-item" onClick={() => setRulesOpen(true)}>
          <strong>项目规范</strong><span className="guide-note">AGENTS.md</span>
        </button>}
        {groups.map(({ label, skills }) => (
          <button key={label} type="button" className="guide-item" onClick={() => navigate(label)}>
            <strong>{label}</strong>
            <span className="guide-note">{skills.map(skill => skill.title).join('、')}</span>
          </button>
        ))}
      </div>
    }}</ReadView>
    {rulesOpen && <GuidePreview context={context} projectId={projectId} onClose={() => setRulesOpen(false)} />}
  </section>
}

export function mountProjectOverviewAiGuide(container: HTMLElement, context: UiMountContext) {
  const input = context.regionInput as ProjectOverviewRegionInput
  if (input?.schema !== 'project-overview-card-v1') throw new Error('项目概览 AI 指南上下文无效')
  if (context.preview || input.access === 'public') {
    context.emitIntent?.({ type: 'overview.card-visibility', cardId: 'ai-guide', visible: false } satisfies ProjectOverviewRegionIntent)
    return () => {}
  }
  return mountReact(container, context, <OverviewAiGuide context={context} input={input} />, { surface: 'inherit' })
}

function GuideEmpty({ guide }: { guide: ProjectAiGuide }) {
  return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={guide.directory ? '项目根目录暂无 AGENTS.md 或 Skill' : '当前项目尚未绑定工作目录'} />
}

export function mountProjectAiGuidePage(container: HTMLElement, context: UiMountContext) {
  const input = context.regionInput as { projectId?: unknown; access?: unknown; initialQuery?: unknown } | undefined
  if (!input || typeof input !== 'object' || typeof input.projectId !== 'string' || !input.projectId) {
    throw new Error('AI 指南页面上下文无效')
  }
  const projectId = input.projectId
  const initialQuery = typeof input.initialQuery === 'string' ? input.initialQuery : undefined
  if (input.access === 'public') {
    return mountReact(container, context, <Empty description="AI 指南仅项目成员可见" />, { surface: 'inherit' })
  }
  return mountReact(
    container,
    context,
    <ProjectAiGuidePage key={JSON.stringify([projectId, initialQuery])} context={context} projectId={projectId} initialQuery={initialQuery} />,
    { surface: 'inherit' },
  )
}

function formatGuideBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function GuideDetailPane({
  context,
  projectId,
  item,
  readTick,
  onOpenPreview,
  onCopy,
}: Props & {
  item: GuideSkill | 'rules'
  readTick: number
  onOpenPreview(source?: GuideSource): void
  onCopy(text: string, label: string): void
}) {
  const path = item === 'rules' ? 'AGENTS.md' : item.path
  const sourceQuery = useRead(context, JSON.stringify(['ai-guide-inline', projectId, path, readTick]), async signal =>
    await ownerCall(context, 'project-management', { action: 'ai-guide.read', projectId, path, expectedIdentity: contextIdentity(context) }, signal) as GuideSource)
  const promptText = item === 'rules' ? undefined : (item.example ?? `请使用 $${item.name}，${scenario(item).prompt}`)
  return (
    <section className="guide-detail" aria-label="AI 指南详情">
      <div className="guide-detail-head">
        <div style={{ minWidth: 0, display: 'grid', gap: 3 }}>
          <Space size={8} wrap>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 650, fontFamily: item === 'rules' ? 'var(--ui-font-family-mono)' : undefined }}>
              {item === 'rules' ? 'AGENTS.md' : item.title}
            </h3>
            {item === 'rules'
              ? <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>仓库总规范</Tag>
              : <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>{scenario(item).label}</Tag>}
          </Space>
          <div style={{ fontSize: 12, color: 'var(--ui-color-muted)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontFamily: 'var(--ui-font-family-mono)' }}>{path}</span>
            {sourceQuery.state.status === 'ready' && <>
              <span>·</span>
              <span>{formatGuideBytes(new TextEncoder().encode(sourceQuery.state.value.content).length)}</span>
              {sourceQuery.state.value.files.length > 0 && <>
                <span>·</span>
                <span>{sourceQuery.state.value.files.length} 个附属文件</span>
              </>}
            </>}
          </div>
        </div>
        <Space size={8} wrap>
          <Button size="small" icon={<CopyOutlined />} onClick={() => onCopy(path, '路径')}>复制路径</Button>
          {context.filePreview?.openFiles && (
            <Button size="small" type="primary" ghost onClick={() => onOpenPreview(sourceQuery.state.status === 'ready' ? sourceQuery.state.value : undefined)}>打开预览</Button>
          )}
        </Space>
      </div>
      <div className="guide-detail-body">
        {item !== 'rules' && item.error && (
          <Alert type="warning" showIcon title={item.error} />
        )}
        {item !== 'rules' && item.description && (
          <Typography.Paragraph style={{ margin: 0, fontSize: 13.5, lineHeight: 1.65, color: 'var(--ui-color-text-secondary)' }}>
            {item.description}
          </Typography.Paragraph>
        )}
        {promptText && (
          <div className="guide-prompt-box">
            <div style={{ minWidth: 0, flex: 1 }}>
              <span style={{ fontSize: 12, color: 'var(--ui-color-primary)', fontWeight: 600, marginRight: 8 }}>提问示例</span>
              <span style={{ color: 'var(--ui-color-text)' }}>{promptText}</span>
            </div>
            <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => onCopy(promptText, '提问示例')}>复制</Button>
          </div>
        )}
        <ReadView state={sourceQuery.state} retry={sourceQuery.reload} compact>
          {source => {
            const body = source.content.slice(source.bodyOffset ?? 0).trim()
            return <>
              {body && <pre className="guide-source-box">{body}</pre>}
              {source.files.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, color: 'var(--ui-color-muted)' }}>附属文件：</span>
                  {source.files.slice(0, 8).map(file => (
                    <Tag key={file.id} style={{ margin: 0, fontFamily: 'var(--ui-font-family-mono)', fontSize: 11.5 }}>{file.path}</Tag>
                  ))}
                  {source.files.length > 8 && <span style={{ fontSize: 12, color: 'var(--ui-color-muted)' }}>+{source.files.length - 8}</span>}
                </div>
              )}
            </>
          }}
        </ReadView>
      </div>
    </section>
  )
}

export function ProjectAiGuidePage({ context, projectId, initialQuery }: Props & { initialQuery?: string }) {
  const [notice, noticeHolder] = message.useMessage()
  const { state, reload } = useGuide({ context, projectId })
  const [query, setQuery] = useState(initialQuery ?? '')
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [readTick, setReadTick] = useState(0)
  const [previewTarget, setPreviewTarget] = useState<{ item: GuideSkill | 'rules'; source?: GuideSource }>()
  const handleCopy = (text: string, label: string) => {
    void writeClipboardText(text).then(() => notice.success(`${label}已复制`)).catch(context.reportError)
  }
  return <main aria-label="AI 指南" style={{ ...s.stack, padding: '20px var(--ui-block-padding-x) 28px', gap: 16 }}>
    <style>{styles}</style>
    {noticeHolder}
    <div style={{ ...s.between, flexWrap: 'wrap', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0, fontSize: 22, fontWeight: 650, letterSpacing: '-0.015em', lineHeight: 1.25 }}>AI 指南</h1>
        {state.status === 'ready' && state.value.directory && (
          <span className="ui-pill" style={{ fontFamily: 'var(--ui-font-family-mono)' }}>
            <FolderOutlined /> {state.value.directory}
          </span>
        )}
      </div>
      <Button icon={<ReloadOutlined />} loading={state.status === 'loading'} onClick={reload}>刷新仓库</Button>
    </div>
    <ReadView state={state} retry={reload}>{guide => {
      if (isEmpty(guide)) return <section className="project-ai-panel" style={{ padding: '48px 24px' }}><GuideEmpty guide={guide} /></section>
      const term = query.trim().toLowerCase()
      const skills = guide.skills.filter(skill =>
        [skill.name, skill.title, scenario(skill).label, skill.description, skill.example].join(' ').toLowerCase().includes(term))
      const totalCount = (guide.hasRules ? 1 : 0) + guide.skills.length
      const selectedSkill = activeKey && activeKey !== 'rules'
        ? skills.find(skill => skill.path === activeKey)
        : undefined
      const resolvedItem: GuideSkill | 'rules' | undefined = activeKey === 'rules' && guide.hasRules
        ? 'rules'
        : selectedSkill
          ?? (!term && guide.hasRules ? 'rules' : skills[0] ?? (guide.hasRules ? 'rules' : undefined))
      return <div className="guide-layout">
        <section className="guide-rail" aria-label="仓库 Skill">
          <div className="guide-rail-head">
            <span>仓库 AI 上下文 · {totalCount}</span>
            {guide.directory && <span style={{ fontFamily: 'var(--ui-font-family-mono)', fontWeight: 500 }}>{guide.skills.length} Skill</span>}
          </div>
          {!!guide.skills.length && (
            <Input
              aria-label="搜索使用场景或 Skill"
              placeholder="搜索使用场景或 Skill"
              prefix={<SearchOutlined style={{ color: 'var(--ui-color-muted)' }} />}
              value={query}
              allowClear
              onChange={event => setQuery(event.target.value)}
            />
          )}
          <div className="guide-nav-list">
            {guide.hasRules && (!term || 'agents.md 项目规范 仓库总规范'.includes(term)) && (
              <button
                type="button"
                className={`guide-nav-btn${resolvedItem === 'rules' ? ' is-active' : ''}`}
                onClick={() => { setActiveKey('rules'); setReadTick(n => n + 1) }}
              >
                <span className="guide-nav-ico"><FileTextOutlined /></span>
                <span className="guide-nav-meta">
                  <span className="guide-nav-title" style={{ fontFamily: 'var(--ui-font-family-mono)' }}>AGENTS.md</span>
                  <span className="guide-nav-sub">仓库总规范</span>
                </span>
              </button>
            )}
            {skills.map(skill => {
              const active = resolvedItem !== 'rules' && resolvedItem?.path === skill.path
              return (
                <button
                  type="button"
                  key={skill.path}
                  className={`guide-nav-btn${active ? ' is-active' : ''}`}
                  onClick={() => { setActiveKey(skill.path); setReadTick(n => n + 1) }}
                >
                  <span className="guide-nav-ico"><CodeSandboxOutlined /></span>
                  <span className="guide-nav-meta">
                    <span className="guide-nav-title">{skill.title}</span>
                    <span className={`guide-nav-sub${skill.error ? ' guide-nav-error' : ''}`}>
                      {skill.error ? skill.error : `${scenario(skill).label} · ${skill.name}`}
                    </span>
                  </span>
                </button>
              )
            })}
            {!skills.length && (!guide.hasRules || (term && !'agents.md 项目规范 仓库总规范'.includes(term))) && (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={term ? '没有匹配的仓库 Skill' : '暂无仓库 Skill'}>
                {term && <Button type="link" onClick={() => setQuery('')}>查看全部</Button>}
              </Empty>
            )}
          </div>
        </section>
        {resolvedItem
          ? <GuideDetailPane
              key={resolvedItem === 'rules' ? 'rules' : resolvedItem.path}
              context={context}
              projectId={projectId}
              item={resolvedItem}
              readTick={readTick}
              onOpenPreview={source => setPreviewTarget({ item: resolvedItem, source })}
              onCopy={handleCopy}
            />
          : <section className="project-ai-panel" style={{ padding: '48px 24px' }}><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请选择左侧文档或 Skill 查看详情" /></section>}
      </div>
    }}</ReadView>
    {previewTarget && <GuidePreview context={context} projectId={projectId} skill={previewTarget.item === 'rules' ? undefined : previewTarget.item} initialSource={previewTarget.source} onClose={() => setPreviewTarget(undefined)} />}
  </main>
}
