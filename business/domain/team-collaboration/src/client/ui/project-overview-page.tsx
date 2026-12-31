// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ExclamationCircleOutlined, FolderOutlined, InfoCircleOutlined } from '@ant-design/icons'
import { Alert, Button, Empty, Tooltip } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import {
  isProjectOverviewCardId,
  type ProjectOverviewCardId,
  type ProjectOverviewConfig,
  type ProjectOverviewRegionInput,
  type ProjectOverviewRegionIntent,
} from '@icode-teams/plugin-sdk/foundation/workspace'
import { projectOverviewCardCatalog, resolveProjectOverviewCards } from './project-overview-catalog.js'
import { Region } from '@icode-teams/plugin-sdk/ui/workspace'
import type {
  ExperienceAiReadinessItem,
  ExperiencePage,
  ExperienceTaskFilter,
  ProjectExperienceInput,
  ProjectExperienceIntent,
} from '@icode-teams/plugin-sdk/ui/workspace'
import type { PreviewTask } from './experience-model.js'
import {
  OverviewChecklistCard,
  OverviewKpiStrip,
  OverviewMyWorkCard,
  OverviewTaskSummaryCard,
  useOverviewTaskSummary,
} from './project-overview-cards.js'
import { OverviewCustomizeDrawer, ProjectOverviewHeader } from './project-overview-header.js'
import { useAvailableRegions } from './region-probe.js'

const READINESS_REQUIRED_REGION: Partial<Record<ExperienceAiReadinessItem['key'], string>> = {
  blueprint: 'project.blueprint',
  quality: 'project.testing',
  environments: 'project.environments',
}

const OVERVIEW_PROBE_REGIONS: readonly string[] = [
  ...new Set([
    ...projectOverviewCardCatalog.map(meta => meta.targetRegion).filter((target): target is string => Boolean(target)),
    'project.blueprint',
    'project.testing',
    'project.environments',
  ]),
]

const OVERVIEW_DIR_PROMPT_DISMISSED_PREFIX = 'teams.overview-dir-prompt-dismissed.v1:'

function directoryPromptStorageKey(
  input: ProjectExperienceInput,
  remoteEndpointId?: string,
): string {
  const subject = input.requestIdentity?.subject ?? input.actor.id
  const serviceBindingId = input.requestIdentity?.serviceBindingId ?? 'preview'
  return `${OVERVIEW_DIR_PROMPT_DISMISSED_PREFIX}${JSON.stringify([subject, serviceBindingId, remoteEndpointId ?? 'local', input.project.id])}`
}

function readDirectoryPromptDismissed(key: string): boolean {
  if (typeof localStorage === 'undefined') return false
  return localStorage.getItem(key) === '1'
}

function writeDirectoryPromptDismissed(key: string) {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(key, '1')
}

function clearDirectoryPromptDismissed(key: string) {
  if (typeof localStorage === 'undefined') return
  localStorage.removeItem(key)
}

const overviewGridStyles = `
.project-overview-dir-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 11px 16px;
  border-radius: var(--ui-radius-card);
  border: 1px solid var(--ui-color-ring);
  background: linear-gradient(105deg, var(--ui-color-primary-faint), var(--ui-color-surface) 62%);
  box-shadow: var(--ui-shadow-block);
}
.project-overview-dir-banner[data-tone="error"] {
  border-color: var(--ui-color-danger);
  background: linear-gradient(105deg, var(--ui-color-danger-soft), var(--ui-color-surface) 65%);
}
.project-overview-dir-banner[data-tone="remote"] {
  border-color: var(--ui-color-remote-teal);
  background: linear-gradient(105deg, var(--ui-color-remote-teal-soft), var(--ui-color-surface) 65%);
}
.project-overview-dir-banner-icon {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: inline-grid;
  place-items: center;
  flex: none;
  background: var(--ui-color-primary-soft);
  color: var(--ui-color-primary-deep);
}
.project-overview-dir-banner[data-tone="error"] .project-overview-dir-banner-icon {
  background: var(--ui-color-danger-soft);
  color: var(--ui-color-danger);
}
.project-overview-dir-banner[data-tone="remote"] .project-overview-dir-banner-icon {
  background: var(--ui-color-remote-teal-soft);
  color: var(--ui-color-remote-teal);
}
.project-overview-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
}
.project-overview-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  align-items: start;
}
.project-overview-slot-full {
  grid-column: 1 / -1;
}
.project-overview-row-btn {
  transition: background-color .14s ease, border-color .14s ease;
}
.project-overview-row-btn:hover {
  background: var(--ui-color-fill) !important;
}
@media (max-width: 960px) {
  .project-overview-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 820px) {
  .project-overview-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 520px) {
  .project-overview-kpi-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
`

export function ProjectOverviewPage({
  context,
  input,
  isLive,
  refreshKey,
  previewTasks,
  createActions,
  onSelectTask,
}: {
  context: UiMountContext
  input: ProjectExperienceInput
  isLive: boolean
  refreshKey: string
  previewTasks: readonly PreviewTask[]
  createActions: ReactNode
  onSelectTask: (taskId: string, nodeId?: string) => void
}) {
  const [customizeOpen, setCustomizeOpen] = useState(false)
  const [lastSavedAt, setLastSavedAt] = useState<number | undefined>(input.overviewConfigState?.savedAt)
  const [regionVisibility, setRegionVisibility] = useState<Partial<Record<ProjectOverviewCardId, boolean>>>({})
  const [absentCards, setAbsentCards] = useState<Partial<Record<ProjectOverviewCardId, boolean>>>({})
  const [dismissedDirPrompts, setDismissedDirPrompts] = useState<Record<string, boolean>>({})
  const [trackedProjectId, setTrackedProjectId] = useState(input.project.id)

  if (trackedProjectId !== input.project.id) {
    setTrackedProjectId(input.project.id)
    setRegionVisibility({})
    setAbsentCards({})
    setCustomizeOpen(false)
  }

  if (input.overviewConfigState?.savedAt && input.overviewConfigState.savedAt !== lastSavedAt) {
    setLastSavedAt(input.overviewConfigState.savedAt)
    if (customizeOpen && !input.overviewConfigState.error) {
      setCustomizeOpen(false)
    }
  }

  const navigate = useCallback((page: ExperiencePage, taskFilter?: ExperienceTaskFilter) => {
    context.emitIntent?.({
      type: 'experience.navigate',
      page,
      ...(taskFilter ? { taskFilter } : {}),
    } satisfies ProjectExperienceIntent)
  }, [context])

  const configureDirectory = useCallback(() => {
    context.emitIntent?.({
      type: 'experience.configure-path',
      purpose: 'configure-only',
    } satisfies ProjectExperienceIntent)
  }, [context])

  const localPath = input.project.localPath.trim()
  const localPathDiagnostic = input.localPathDiagnostic?.trim() || ''
  const remoteEndpoint = context.remoteEndpoint
  const dirPromptKey = directoryPromptStorageKey(input, remoteEndpoint?.id)
  const dirDismissScope = `${dirPromptKey}:${localPath ? 'bound' : 'empty'}`

  useEffect(() => {
    if (isLive && localPath) {
      clearDirectoryPromptDismissed(dirPromptKey)
    }
  }, [isLive, localPath, dirPromptKey])

  const dirBannerDismissed = dismissedDirPrompts[dirDismissScope]
    ?? (isLive ? readDirectoryPromptDismissed(dirPromptKey) : false)

  const dismissDirBanner = useCallback(() => {
    if (isLive) writeDirectoryPromptDismissed(dirPromptKey)
    setDismissedDirPrompts(prev => ({ ...prev, [dirDismissScope]: true }))
  }, [isLive, dirPromptKey, dirDismissScope])

  const showDirectoryBanner = input.access !== 'public'
    && (Boolean(localPathDiagnostic) || (!localPath && !dirBannerDismissed))
  const isMultiRepo = (input.project.repositories?.length ?? 0) > 1
  const directoryLabel = remoteEndpoint
    ? (remoteEndpoint.name ? `远端目录（${remoteEndpoint.name}）` : '远端目录')
    : '本机工作目录'
  const directoryTooltip = isMultiRepo
    ? '仅当前账号与当前设备生效；配置后 Agent 与终端可自动识别该项目，多仓项目可绑定同时包含这些仓库的目录。'
    : '仅当前账号与当前设备生效；配置后 Agent 与终端可自动识别该项目。'
  const directoryBannerTone = localPathDiagnostic ? 'error' : remoteEndpoint ? 'remote' : 'default'

  const saveConfig = useCallback((config: ProjectOverviewConfig) => {
    context.emitIntent?.({
      type: 'experience.overview-config',
      config,
    } satisfies ProjectExperienceIntent)
  }, [context])

  const handleRegionIntent = useCallback((raw: unknown) => {
    if (!raw || typeof raw !== 'object') return
    const intent = raw as ProjectOverviewRegionIntent
    if (intent.type === 'overview.card-visibility') {
      setRegionVisibility(prev => (prev[intent.cardId] === intent.visible ? prev : { ...prev, [intent.cardId]: intent.visible }))
      return
    }
    if (intent.type === 'overview.navigate') {
      if (intent.page === 'ai-guide') {
        context.emitIntent?.({ type: 'experience.navigate', page: intent.page, guideQuery: intent.guideQuery } satisfies ProjectExperienceIntent)
      } else if (intent.page === 'tasks' && intent.domainKey) {
        navigate('tasks', { preset: 'active', domainKeys: [intent.domainKey] })
      } else {
        navigate(intent.page)
      }
    }
  }, [context, navigate])

  const availableRegions = useAvailableRegions(context, OVERVIEW_PROBE_REGIONS)
  const hasBlueprint = (availableRegions ? availableRegions.has('project.blueprint') : true)
    && (input.hasBlueprint ?? Boolean(input.blueprintFlows?.length))

  const readinessItems = useMemo(() => {
    const items = input.aiReadiness ?? []
    if (!availableRegions) return items
    return items.filter(item => {
      const requiredRegion = READINESS_REQUIRED_REGION[item.key]
      return !requiredRegion || availableRegions.has(requiredRegion)
    })
  }, [input.aiReadiness, availableRegions])
  const hasIncompleteChecklist = readinessItems.length > 0 && readinessItems.some(item => item.status !== 'ready')
  const showChecklist = input.access !== 'public' && hasIncompleteChecklist && !input.overviewConfig?.checklistDismissed

  const overviewConfig = useMemo<ProjectOverviewConfig | undefined>(() => {
    if (!input.overviewConfig) return undefined
    const cards = input.overviewConfig.cards?.filter(
      (entry): entry is { id: ProjectOverviewCardId; enabled: boolean } => isProjectOverviewCardId(entry.id),
    )
    return {
      ...(input.overviewConfig.checklistDismissed !== undefined ? { checklistDismissed: input.overviewConfig.checklistDismissed } : {}),
      ...(cards !== undefined ? { cards } : {}),
    }
  }, [input.overviewConfig])

  const resolvedCards = useMemo(
    () => resolveProjectOverviewCards(overviewConfig, {
      access: input.access,
      hasBlueprint,
      availableRegions,
    }),
    [overviewConfig, input.access, hasBlueprint, availableRegions],
  )

  const summaryRead = useOverviewTaskSummary({
    context,
    projectId: input.project.id,
    actorId: input.actor.id,
    access: input.access,
    requestIdentity: input.requestIdentity,
    isLive,
    refreshKey,
    previewTasks,
  })

  const absentCardSet = useMemo(() => {
    const set = new Set<ProjectOverviewCardId>()
    for (const [id, absent] of Object.entries(absentCards)) {
      if (absent) set.add(id as ProjectOverviewCardId)
    }
    return set
  }, [absentCards])

  const compactMembers = useMemo(
    () => input.members.map(m => ({ id: m.id, name: m.name })),
    [input.members],
  )

  return (
    <div data-overview-page="true" style={{ width: '100%', padding: '20px var(--ui-block-padding-x) 28px', display: 'grid', gap: 16, alignContent: 'start' }}>
      <style>{overviewGridStyles}</style>

      <ProjectOverviewHeader
        input={input}
        createActions={createActions}
        remoteEndpoint={remoteEndpoint}
        onConfigureDirectory={input.access !== 'public' ? configureDirectory : undefined}
        onOpenCustomize={input.access === 'owner' ? () => {
          if (input.overviewConfigState?.error) {
            context.emitIntent?.({ type: 'experience.overview-config-clear-error' } satisfies ProjectExperienceIntent)
          }
          setCustomizeOpen(true)
        } : undefined}
      />

      {showDirectoryBanner && (
        <section
          aria-label="工作目录配置提示"
          className="project-overview-dir-banner"
          data-overview-directory-banner={localPathDiagnostic ? 'invalid' : 'missing'}
          data-tone={directoryBannerTone}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: '1 1 280px' }}>
            <span className="project-overview-dir-banner-icon" aria-hidden="true">
              {localPathDiagnostic ? <ExclamationCircleOutlined /> : <FolderOutlined />}
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
              <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--ui-color-text)' }}>
                {localPathDiagnostic ? `${directoryLabel}不可用` : `尚未配置${directoryLabel}`}
              </span>
              {localPathDiagnostic && (
                <span style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-danger)', fontWeight: 500 }}>
                  {localPathDiagnostic}
                </span>
              )}
              <Tooltip title={directoryTooltip}>
                <InfoCircleOutlined aria-label={`${directoryLabel}说明`} style={{ fontSize: 13, color: 'var(--ui-color-muted)', cursor: 'help' }} />
              </Tooltip>
            </div>
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none' }}>
            {!localPathDiagnostic && (
              <Button type="text" size="small" onClick={dismissDirBanner} style={{ color: 'var(--ui-color-muted)' }}>
                暂不提示
              </Button>
            )}
            <Button type="primary" size="small" onClick={configureDirectory}>
              {localPathDiagnostic ? '重新配置' : '立即配置'}
            </Button>
          </div>
        </section>
      )}

      {input.overviewConfigState?.error && !customizeOpen && (
        <Alert
          type="error"
          title={input.overviewConfigState.error}
          closable
          onClose={() => context.emitIntent?.({ type: 'experience.overview-config-clear-error' } satisfies ProjectExperienceIntent)}
        />
      )}

      {showChecklist && (
        <OverviewChecklistCard
          items={readinessItems}
          canDismiss={input.access === 'owner'}
          onNavigate={page => navigate(page)}
          onDismiss={() => saveConfig({ ...overviewConfig, checklistDismissed: true })}
        />
      )}

      <OverviewKpiStrip
        summaryRead={summaryRead}
        memberCount={input.members.length}
        repositoryCount={input.project.repositories?.length ?? 0}
      />

      {resolvedCards.length === 0 ? (
        <div style={{ background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)', padding: 24 }}>
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前未启用任何概览卡片">
            {input.access === 'owner' && (
              <Button type="primary" onClick={() => setCustomizeOpen(true)}>定制概览</Button>
            )}
          </Empty>
        </div>
      ) : (
        <div className="project-overview-grid">
          {resolvedCards.map(card => {
            const { meta, autoHideWhenEmpty } = card
            if (meta.id === 'my-work') {
              return (
                <div key={meta.id} style={{ minWidth: 0 }}>
                  <OverviewMyWorkCard
                    context={context}
                    input={input}
                    isLive={isLive}
                    refreshKey={refreshKey}
                    previewTasks={previewTasks}
                    onSelectTask={onSelectTask}
                    onOpenMine={() => navigate('tasks', { preset: 'mine' })}
                  />
                </div>
              )
            }
            if (meta.id === 'task-summary') {
              return (
                <div key={meta.id} style={{ minWidth: 0 }}>
                  <OverviewTaskSummaryCard
                    context={context}
                    projectId={input.project.id}
                    actorId={input.actor.id}
                    access={input.access}
                    requestIdentity={input.requestIdentity}
                    isLive={isLive}
                    refreshKey={refreshKey}
                    previewTasks={previewTasks}
                    onFilterTasks={filter => navigate('tasks', filter)}
                    summaryRead={summaryRead}
                  />
                </div>
              )
            }
            if (!meta.targetRegion) return null
            const hiddenByRegion = absentCards[meta.id] === true
              || regionVisibility[meta.id] === false
              || (autoHideWhenEmpty && regionVisibility[meta.id] !== true)
            const regionInput: ProjectOverviewRegionInput = {
              schema: 'project-overview-card-v1',
              projectId: input.project.id,
              teamId: input.project.teamId,
              access: input.access,
              ...(input.capabilities ? { capabilities: input.capabilities as ProjectOverviewRegionInput['capabilities'] } : {}),
              autoHideWhenEmpty,
              ...(meta.id === 'domains' ? { members: compactMembers } : {}),
              ...(input.requestIdentity !== undefined ? { requestIdentity: input.requestIdentity } : {}),
            }
            return (
              <div
                key={meta.id}
                className={meta.span === 'full' ? 'project-overview-slot-full' : undefined}
                style={{ minWidth: 0, ...(hiddenByRegion ? { display: 'none' } : {}) }}
              >
                <Region
                  context={context}
                  target={meta.targetRegion}
                  input={regionInput}
                  onIntent={handleRegionIntent}
                  optional
                  onAbsent={absent => setAbsentCards(prev => (prev[meta.id] === absent ? prev : { ...prev, [meta.id]: absent }))}
                />
              </div>
            )
          })}
        </div>
      )}

      {input.access === 'owner' && (
        <OverviewCustomizeDrawer
          open={customizeOpen}
          config={overviewConfig}
          hasBlueprint={hasBlueprint}
          availableRegions={availableRegions}
          hasIncompleteChecklist={hasIncompleteChecklist}
          absentCardIds={absentCardSet}
          saving={Boolean(input.overviewConfigState?.saving)}
          error={input.overviewConfigState?.error}
          onClose={() => setCustomizeOpen(false)}
          onSave={saveConfig}
        />
      )}
    </div>
  )
}
