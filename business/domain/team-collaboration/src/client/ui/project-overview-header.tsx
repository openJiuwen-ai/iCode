// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  CheckOutlined,
  CopyOutlined,
  DownOutlined,
  ExclamationCircleOutlined,
  FolderOutlined,
  LinkOutlined,
  SlidersOutlined,
} from '@ant-design/icons'
import { Alert, Button, Drawer, Input, Popover, Space, Switch, Tag, Tooltip, Typography } from 'antd'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import type {
  ProjectOverviewCardId,
  ProjectOverviewCardSetting,
  ProjectOverviewConfig,
} from '@icode-teams/plugin-sdk/foundation/workspace'
import { editableOverviewCardSettings, projectOverviewCardCatalog } from './project-overview-catalog.js'
import type { ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace'
import { experienceMemberName } from './experience-model.js'
import { ux } from './experience-style.js'

const REPO_SEARCH_THRESHOLD = 8

function repositoryWebUrl(value: string | undefined): string | undefined {
  if (!value || value !== value.trim() || !URL.canParse(value)) return undefined
  const url = new URL(value)
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? value : undefined
}

type RepoEntry = NonNullable<ProjectExperienceInput['project']['repositories']>[number]

function RepositoryListPopover({
  repositories,
  primaryRepositoryId,
}: {
  repositories: readonly RepoEntry[]
  primaryRepositoryId?: string
}) {
  const [query, setQuery] = useState('')
  const [copiedId, setCopiedId] = useState<string>('')
  const [copyError, setCopyError] = useState<string>('')
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
  }, [])

  const ordered = useMemo(() => {
    const primary = repositories.find(r => r.repositoryId === primaryRepositoryId) ?? repositories[0]
    if (!primary) return []
    return [primary, ...repositories.filter(r => r.repositoryId !== primary.repositoryId)]
  }, [repositories, primaryRepositoryId])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return ordered
    return ordered.filter(r =>
      r.identity.toLowerCase().includes(q) || (r.remoteUrl ?? '').toLowerCase().includes(q),
    )
  }, [ordered, query])

  const primaryId = ordered[0]?.repositoryId

  const copyAddress = (repo: RepoEntry) => {
    const target = repositoryWebUrl(repo.remoteUrl) ?? repo.identity
    if (!target || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setCopyError('当前环境不支持剪贴板复制')
      return
    }
    setCopyError('')
    void writeClipboardText(target).then(
      () => {
        setCopiedId(repo.repositoryId)
        if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = undefined
          setCopiedId(prev => (prev === repo.repositoryId ? '' : prev))
        }, 1500)
      },
      (cause: unknown) => {
        setCopyError(failureMessage(cause, '复制失败，请手动选中复制'))
      },
    )
  }

  return (
    <div role="region" aria-label="项目仓库列表" style={{ width: 420, maxWidth: '80vw', display: 'grid', gap: 10 }}>
      {copyError && <Alert type="error" title={copyError} showIcon />}
      {repositories.length > REPO_SEARCH_THRESHOLD && (
        <Input
          size="small"
          allowClear
          aria-label="搜索项目仓库"
          placeholder={`搜索 ${repositories.length} 个仓库`}
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
      )}
      <div style={{ maxHeight: 340, overflowY: 'auto', display: 'grid', gap: 2 }}>
        {filtered.length === 0 ? (
          <div style={{ padding: '16px 8px', textAlign: 'center', color: 'var(--ui-color-muted)', fontSize: 'var(--ui-font-size-note)' }}>
            没有匹配的仓库
          </div>
        ) : filtered.map(repo => {
          const href = repositoryWebUrl(repo.remoteUrl)
          const isPrimary = repo.repositoryId === primaryId
          const copied = copiedId === repo.repositoryId
          return (
            <div
              key={repo.repositoryId}
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0,1fr) auto',
                gap: 8,
                alignItems: 'center',
                padding: '6px 8px',
                borderRadius: 'var(--ui-radius)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                {href ? (
                  <Typography.Link
                    href={href}
                    title={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--ui-font-size-note)' }}
                  >
                    <LinkOutlined /> <span>{repo.identity}</span>
                  </Typography.Link>
                ) : (
                  <Typography.Text
                    title={repo.identity}
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--ui-font-size-note)' }}
                  >
                    {repo.identity}
                  </Typography.Text>
                )}
                {isPrimary && (
                  <Tag style={{ margin: 0, flex: 'none', color: 'var(--ui-color-primary-deep)', background: 'var(--ui-color-primary-soft)', borderColor: 'transparent' }}>
                    主仓
                  </Tag>
                )}
              </div>
              <Tooltip title={copied ? '已复制' : '复制地址'}>
                <Button
                  type="text"
                  size="small"
                  aria-label={`复制 ${repo.identity}`}
                  icon={copied ? <CheckOutlined style={{ color: 'var(--ui-color-success)' }} /> : <CopyOutlined />}
                  onClick={() => copyAddress(repo)}
                />
              </Tooltip>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function shortDirectoryLabel(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return rawPath.trim()
  const parts = trimmed.split(/[\\/]+/).filter(Boolean)
  if (parts.length <= 2) return trimmed
  return `…/${parts.slice(-2).join('/')}`
}

export function ProjectOverviewHeader({
  input,
  createActions,
  remoteEndpoint,
  onConfigureDirectory,
  onOpenCustomize,
}: {
  input: ProjectExperienceInput
  createActions: ReactNode
  remoteEndpoint?: { id: string; name: string }
  onConfigureDirectory?: () => void
  onOpenCustomize?: () => void
}) {
  const repositories = input.project.repositories ?? []
  const primaryRepo = repositories.find(r => r.repositoryId === input.primaryRepositoryId) ?? repositories[0]
  const primaryHref = repositoryWebUrl(primaryRepo?.remoteUrl)
  const localPath = input.project.localPath.trim()
  const localPathDiagnostic = input.localPathDiagnostic?.trim() || ''
  const directoryLabel = remoteEndpoint
    ? (remoteEndpoint.name ? `远端目录（${remoteEndpoint.name}）` : '远端目录')
    : '本机目录'
  const showDirectoryMeta = input.access !== 'public' && Boolean(onConfigureDirectory)

  return (
    <section aria-label="项目基本情况" style={{ display: 'grid', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: 'var(--ui-color-text)', overflowWrap: 'anywhere' }}>
            {input.project.name}
          </h2>
          <Tag
            style={{
              margin: 0,
              ...(input.project.isPublic
                ? { color: 'var(--ui-color-primary-deep)', background: 'var(--ui-color-primary-soft)', borderColor: 'transparent' }
                : {}),
            }}
          >
            {input.project.isPublic ? '公开可读' : '团队成员'}
          </Tag>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {createActions}
          {input.access === 'owner' && onOpenCustomize && (
            <Tooltip title="定制概览卡片">
              <Button icon={<SlidersOutlined />} aria-label="定制概览" onClick={onOpenCustomize}>
                定制概览
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      {input.project.description && (
        <Typography.Paragraph style={{ ...ux.copy, margin: 0, fontSize: 'var(--ui-font-size-note)' }}>
          {input.project.description}
        </Typography.Paragraph>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: '6px 18px', flexWrap: 'wrap', fontSize: 'var(--ui-font-size-note)', color: 'var(--ui-color-muted)' }}>
        <span>
          所属团队 <strong style={{ color: 'var(--ui-color-text-secondary)', fontWeight: 500 }} title={input.project.teamId}>{input.project.teamName || input.project.teamId}</strong>
        </span>
        <span>
          业务 Owner <strong style={{ color: 'var(--ui-color-text-secondary)', fontWeight: 500 }} title={input.project.ownerId}>{experienceMemberName(input.members, input.project.ownerId, input.project.ownerId)}</strong>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          <span>代码仓库</span>
          {!primaryRepo ? (
            <span style={{ color: 'var(--ui-color-faint)' }}>暂无仓库</span>
          ) : (
            <>
              {primaryHref ? (
                <Typography.Link href={primaryHref} title={primaryHref} target="_blank" rel="noopener noreferrer" style={{ overflowWrap: 'anywhere' }}>
                  <LinkOutlined /> {primaryRepo.identity}
                </Typography.Link>
              ) : (
                <Typography.Text title={primaryRepo.identity} style={{ overflowWrap: 'anywhere' }}>
                  {primaryRepo.identity}
                </Typography.Text>
              )}
              {repositories.length > 1 && (
                <Popover
                  trigger="click"
                  placement="bottomLeft"
                  title={`项目仓库（${repositories.length}）`}
                  content={<RepositoryListPopover key={input.project.id} repositories={repositories} primaryRepositoryId={primaryRepo.repositoryId} />}
                >
                  <Button size="small" type="default" aria-label={`查看全部 ${repositories.length} 个仓库`} style={{ height: 22, paddingInline: 8, fontSize: 'var(--ui-font-size-caption)' }}>
                    共 {repositories.length} 个仓库 <DownOutlined style={{ fontSize: 10 }} />
                  </Button>
                </Popover>
              )}
            </>
          )}
        </span>
        {showDirectoryMeta && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span>{directoryLabel}</span>
            {localPathDiagnostic ? (
              <Tooltip title={localPathDiagnostic}>
                <button
                  type="button"
                  data-overview-directory-trigger="invalid"
                  aria-label={`重新配置${directoryLabel}`}
                  onClick={onConfigureDirectory}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: '1px solid var(--ui-color-danger)',
                    background: 'var(--ui-color-danger-soft)',
                    color: 'var(--ui-color-danger)',
                    font: 'inherit',
                    fontSize: 'var(--ui-font-size-caption)',
                    fontWeight: 550,
                    cursor: 'pointer',
                  }}
                >
                  <ExclamationCircleOutlined />
                  <span>目录已失效</span>
                </button>
              </Tooltip>
            ) : localPath ? (
              <Tooltip title={`${localPath}（点击修改）`}>
                <button
                  type="button"
                  data-overview-directory-trigger="configured"
                  aria-label={`修改${directoryLabel}`}
                  onClick={onConfigureDirectory}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: '1px solid var(--ui-color-border)',
                    background: 'var(--ui-color-surface)',
                    color: 'var(--ui-color-text-secondary)',
                    font: 'inherit',
                    fontSize: 'var(--ui-font-size-caption)',
                    cursor: 'pointer',
                    maxWidth: 260,
                  }}
                >
                  <FolderOutlined style={{ color: 'var(--ui-color-muted)', flexShrink: 0 }} />
                  <code style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {shortDirectoryLabel(localPath)}
                  </code>
                </button>
              </Tooltip>
            ) : (
              <Tooltip title={`仅当前账号与当前设备生效，点击配置${directoryLabel}`}>
                <button
                  type="button"
                  data-overview-directory-trigger="missing"
                  aria-label={`配置${directoryLabel}`}
                  onClick={onConfigureDirectory}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: '1px dashed var(--ui-color-ring)',
                    background: 'var(--ui-color-primary-faint)',
                    color: 'var(--ui-color-primary-deep)',
                    font: 'inherit',
                    fontSize: 'var(--ui-font-size-caption)',
                    fontWeight: 550,
                    cursor: 'pointer',
                  }}
                >
                  <FolderOutlined />
                  <span>未配置 · 去设置</span>
                </button>
              </Tooltip>
            )}
          </span>
        )}
      </div>
    </section>
  )
}

export function OverviewCustomizeDrawer({
  open,
  config,
  hasBlueprint,
  availableRegions,
  hasIncompleteChecklist,
  absentCardIds,
  saving,
  error,
  onClose,
  onSave,
}: {
  open: boolean
  config: ProjectOverviewConfig | undefined
  hasBlueprint?: boolean
  availableRegions?: ReadonlySet<string>
  hasIncompleteChecklist: boolean
  absentCardIds: ReadonlySet<ProjectOverviewCardId>
  saving: boolean
  error?: string
  onClose: () => void
  onSave: (next: ProjectOverviewConfig) => void
}) {
  const availableRegionsKey = availableRegions ? [...availableRegions].sort().join('\0') : null
  const [draftCards, setDraftCards] = useState<ProjectOverviewCardSetting[]>(() =>
    editableOverviewCardSettings(config, { hasBlueprint, availableRegions }),
  )
  const [checklistDismissed, setChecklistDismissed] = useState<boolean>(Boolean(config?.checklistDismissed))
  const [wasOpen, setWasOpen] = useState(open)
  const [dirty, setDirty] = useState(false)
  const [syncedKey, setSyncedKey] = useState(() => JSON.stringify([config ?? null, hasBlueprint ?? null, availableRegionsKey]))

  const currentSourceKey = JSON.stringify([config ?? null, hasBlueprint ?? null, availableRegionsKey])
  if (open && !wasOpen) {
    setWasOpen(true)
    setDirty(false)
    setSyncedKey(currentSourceKey)
    setDraftCards(editableOverviewCardSettings(config, { hasBlueprint, availableRegions }))
    setChecklistDismissed(Boolean(config?.checklistDismissed))
  } else if (!open && wasOpen) {
    setWasOpen(false)
    setDirty(false)
  } else if (open && !dirty && currentSourceKey !== syncedKey) {
    setSyncedKey(currentSourceKey)
    setDraftCards(editableOverviewCardSettings(config, { hasBlueprint, availableRegions }))
    setChecklistDismissed(Boolean(config?.checklistDismissed))
  }

  const metaById = useMemo(() => new Map(projectOverviewCardCatalog.map(m => [m.id, m])), [])

  const toggleCard = (id: ProjectOverviewCardId, enabled: boolean) => {
    setDirty(true)
    setDraftCards(prev => prev.map(item => (item.id === id ? { ...item, enabled } : item)))
  }

  const moveCard = (index: number, delta: -1 | 1) => {
    setDirty(true)
    setDraftCards(prev => {
      const target = index + delta
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved!)
      return next
    })
  }

  const handleSave = () => {
    onSave({
      cards: draftCards,
      ...(checklistDismissed ? { checklistDismissed: true } : {}),
    })
  }

  const handleResetDefault = () => {
    onSave({})
  }

  return (
    <Drawer
      title="定制项目概览"
      open={open}
      onClose={onClose}
      size="default"
      styles={{ wrapper: { width: 420 } }}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Button disabled={saving} onClick={handleResetDefault}>恢复默认</Button>
          <Space>
            <Button disabled={saving} onClick={onClose}>取消</Button>
            <Button type="primary" loading={saving} onClick={handleSave}>保存</Button>
          </Space>
        </div>
      }
    >
      <div style={{ display: 'grid', gap: 16 }}>
        {error && <Alert type="error" title={error} />}

        <div style={{ display: 'grid', gap: 4 }}>
          {draftCards.map((item, index) => {
            const meta = metaById.get(item.id)
            if (!meta) return null
            const absent = absentCardIds.has(item.id)
            return (
              <div
                key={item.id}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0,1fr) auto auto',
                  gap: 8,
                  alignItems: 'center',
                  padding: '10px 12px',
                  border: '1px solid var(--ui-color-border)',
                  borderRadius: 'var(--ui-radius)',
                  background: 'var(--ui-color-surface)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span style={{ fontWeight: 500, color: 'var(--ui-color-text)' }}>{meta.title}</span>
                  {absent && <Tag style={{ margin: 0 }}>扩展未安装</Tag>}
                </div>
                <Space size={2}>
                  <Button
                    type="text"
                    size="small"
                    aria-label={`上移 ${meta.title}`}
                    icon={<ArrowUpOutlined />}
                    disabled={index === 0 || saving}
                    onClick={() => moveCard(index, -1)}
                  />
                  <Button
                    type="text"
                    size="small"
                    aria-label={`下移 ${meta.title}`}
                    icon={<ArrowDownOutlined />}
                    disabled={index === draftCards.length - 1 || saving}
                    onClick={() => moveCard(index, 1)}
                  />
                </Space>
                <Switch
                  size="small"
                  aria-label={`显示 ${meta.title}`}
                  checked={item.enabled}
                  disabled={saving}
                  onChange={checked => toggleCard(item.id, checked)}
                />
              </div>
            )
          })}
        </div>

        {hasIncompleteChecklist && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 12px',
              borderTop: '1px solid var(--ui-color-divider)',
            }}
          >
            <span style={{ color: 'var(--ui-color-text-secondary)', fontSize: 'var(--ui-font-size-note)' }}>显示启动清单</span>
            <Switch
              size="small"
              aria-label="显示启动清单"
              checked={!checklistDismissed}
              disabled={saving}
              onChange={checked => {
                setDirty(true)
                setChecklistDismissed(!checked)
              }}
            />
          </div>
        )}
      </div>
    </Drawer>
  )
}
