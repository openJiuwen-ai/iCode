// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from 'react'
import { Button, Select, Spin, Tag, Typography } from 'antd'
import type { AssistantObject } from '@icode-teams/plugin-sdk/foundation/assistant'
import {
  SessionEnvironmentStrip,
  SessionInfoHint,
  SessionLaunchModal,
  SessionModeCard,
  SessionTargetBar,
} from './session-launch-shell.js'
import { SessionStatusBox, localizeSessionLaunchError, type SessionStepItem } from './session-launch-feedback.js'

export interface ConfigurationSessionDraftSummary {
  revision: number
  operationId: string
  savedAt: string
}

export interface ConfigurationSessionItem {
  requestId: string
  title: string
  createdAt: string
  preparation: string
  context: string
  start: string
  starting?: boolean
  abandoned?: boolean
  canAbandon?: boolean
  opened: boolean
  handoff?: { message: string; instructions?: string }
  diagnostic?: string
  roleName?: string
  modelName?: string
  roleId?: string
  modelId?: string
  native?: { sessionId: string; cwd?: string }
  draft?: ConfigurationSessionDraftSummary
}

export interface ConfigurationOptionsView {
  title: string
  canLaunch: boolean
  canModify?: boolean
  manualGuidance?: string
  environment?: {
    available: boolean
    reason?: string
    instanceName?: string
    roleName?: string
    modelName?: string
    roleId?: string
    modelId?: string
  }
}

export const configurationStatusLabel = (item: ConfigurationSessionItem) =>
  item.abandoned
    ? '已放弃'
    : item.starting
      ? '正在启动 iCode'
      : item.start === 'started' && item.context === 'loaded'
        ? '已启动'
        : item.start === 'unknown' || item.context === 'unknown'
          ? '待确认状态'
          : item.start === 'failed'
            ? '启动失败'
            : item.preparation === 'failed'
              ? '准备失败'
              : item.context === 'awaiting-read'
                ? '等待会话读取配置'
                : item.preparation === 'prepared'
                  ? '准备完成'
                  : item.preparation === 'preparing'
                    ? '正在准备配置会话'
                    : '尚未启动'

const hexModelIdPattern = /^[a-f0-9]{32}$/i

export function localizeConfigurationError(raw?: string): { summary?: string; detail?: string } {
  if (!raw) return {}
  const trimmed = raw.trim()
  if (!trimmed) return {}
  const rules: Array<[RegExp, string]> = [
    [/An original configuration request is unresolved|Another original configuration request remains unresolved/i, '存在未决的配置会话请求，请先刷新核对状态，或放弃该异常请求后再新建会话。'],
    [/Official Skill selection changed after the (?:context )?request was prepared/i, '官方 Skill 版本已更新，原配置请求已过期；请放弃该异常请求并重新新建会话。'],
    [/Selected iCode role or model changed during preparation|Native role or model changed after preparation/i, '所选 iCode 角色或模型配置在准备期间发生变化，原配置请求已失效；请放弃该异常请求并重新新建会话。'],
    [/Cannot reset a context preparation that already has native progress|Cannot fail a context preparation that already has native progress/i, '原配置请求已产生原生准备记录，无法直接重置；请刷新核对原会话，或放弃该异常请求并重新新建会话。'],
    [/Original configuration session was not found in this account/i, '当前账号下未找到对应的配置会话记录，请刷新列表或新建会话。'],
    [/Workflow preparation permission changed/i, '当前模板的操作权限已变化，请关闭窗口后从模板页面重新打开。'],
    [/Select an available iCode instance in Agent management/i, '请先在 Agent 管理中选择可用的本机 iCode 实例。'],
    [/The selected Agent configuration or user Skill is unavailable/i, '所选 iCode 角色、模型或官方 Skill 不可用，请在 Agent 管理中核对配置。'],
    [/The business user Skill is missing or ambiguous/i, '所需的官方 Skill 缺失或存在冲突，请先同步官方 Skill 后重试。'],
    [/The original configuration session has not been confirmed restored/i, '原配置会话尚未确认恢复，请检查本机 iCode 终端状态后重试。'],
    [/模型尚未通过固定 reader 确认全部必读材料/, '模型在首轮准备中尚未完成必读上下文确认，未交接终端；请重试或放弃后新建会话。'],
  ]
  for (const [pattern, summary] of rules) {
    if (pattern.test(trimmed)) return { summary, detail: trimmed }
  }
  return localizeSessionLaunchError(trimmed)
}

const kindLabel = (object: AssistantObject) =>
  object.kind === 'template'
    ? object.access.modify ? '任务模板' : '只读模板'
    : object.kind === 'task-type'
      ? '任务类型'
      : object.kind === 'connection' || object.kind === 'connection-directory'
        ? '企业连接'
        : '任务配置'

function resolveTargetTitle(object: AssistantObject, optionsTitle?: string): string {
  const kind = kindLabel(object)
  const genericTitles = new Set([kind, '任务模板', '只读模板', '任务类型', '企业连接', '任务配置', '项目任务配置'])
  const objectTitle = object.title?.trim() ?? ''
  const optionTitle = optionsTitle?.trim() ?? ''
  if (objectTitle && !genericTitles.has(objectTitle)) return objectTitle
  if (optionTitle && !genericTitles.has(optionTitle)) return optionTitle
  return objectTitle || optionTitle || kind
}

export function ConfigurationLaunchView({
  presentation,
  object,
  options,
  optionsReady,
  sessions,
  hasMore,
  nextOffset,
  listLoading,
  busy,
  abandoning = false,
  checking,
  phase,
  mode,
  selectedId,
  error,
  requestId,
  selected,
  reviewOnly,
  canContinueUnresolved,
  abandonTargetId,
  actions,
  draftSlot,
  onSelectMode,
  onSelectSession,
  onLoadMore,
  onRun,
  onAbandon,
  onClose,
}: {
  presentation: 'dialog' | 'inline'
  object: AssistantObject
  options?: ConfigurationOptionsView
  optionsReady: boolean
  sessions?: ConfigurationSessionItem[]
  hasMore?: boolean
  nextOffset?: number
  listLoading: boolean
  busy: boolean
  abandoning?: boolean
  checking: boolean
  phase: string
  mode: 'default' | 'new'
  selectedId?: string
  error: string
  requestId?: string
  selected?: ConfigurationSessionItem
  reviewOnly: boolean
  canContinueUnresolved: boolean
  abandonTargetId?: string
  actions?: ReactNode
  draftSlot?: ReactNode
  onSelectMode(mode: 'default' | 'new'): void
  onSelectSession(id: string): void
  onLoadMore(offset: number): void
  onRun(action: 'prepare' | 'get' | 'resume', original?: string): void
  onAbandon?(requestId: string): void
  onClose(): void
}) {
  const canLaunch = object.access.launch && options?.canLaunch !== false
  const envUnavailable = options?.environment?.available === false
  const locked = busy || abandoning || checking || reviewOnly
  const activeId = requestId ?? selected?.requestId
  const isStarted = selected?.start === 'started' && !selected.abandoned
  const isFailed = !busy && !reviewOnly && Boolean(error || envUnavailable || (!selected?.abandoned && (selected?.start === 'failed' || selected?.preparation === 'failed')))
  const targetTitle = resolveTargetTitle(object, options?.title)
  const localizedError = localizeConfigurationError(error || selected?.diagnostic)
  const localizedFailure = localizeConfigurationError(error || options?.environment?.reason || selected?.diagnostic)

  const rawModelName = mode === 'default' && selected?.modelName ? selected.modelName : options?.environment?.modelName
  const selectedModelId = mode === 'default' ? (selected?.modelId ?? selected?.modelName) : options?.environment?.modelId
  const resolvedModelName =
    rawModelName && hexModelIdPattern.test(rawModelName)
      ? options?.environment?.modelId && selectedModelId === options.environment.modelId
        && options.environment.modelName && !hexModelIdPattern.test(options.environment.modelName)
        ? options.environment.modelName
        : undefined
      : rawModelName

  const rawRoleName = mode === 'default' && selected?.roleName ? selected.roleName : options?.environment?.roleName
  const selectedRoleId = mode === 'default' ? (selected?.roleId ?? selected?.roleName) : options?.environment?.roleId
  const resolvedRoleName =
    rawRoleName && options?.environment?.roleId && selectedRoleId === options.environment.roleId
      && options.environment.roleName && rawRoleName === selectedRoleId
      ? options.environment.roleName
      : rawRoleName

  const primaryLabel = mode === 'default'
    ? (!selected || selected.abandoned ? '打开原会话' : '继续创建')
    : (activeId ? '继续创建' : '新建会话')

  const creatingSteps: SessionStepItem[] =
    phase === '正在打开原会话'
      ? [{ label: '核验原会话', state: 'done' }, { label: '唤起 iCode 窗口', state: 'active' }]
      : [
          { label: '校验环境与配置依据', state: phase.includes('正在启动') ? 'done' : 'active' },
          { label: '创建会话并注入上下文', state: phase.includes('正在启动') ? 'active' : 'pending' },
          { label: '打开窗口', state: 'pending' },
        ]

  const abandonButton = abandonTargetId && onAbandon ? (
    <Button danger loading={abandoning} disabled={checking || busy} onClick={() => onAbandon(abandonTargetId)}>
      放弃异常请求并新建
    </Button>
  ) : null

  const footerButtons = !canLaunch ? (
    <><Button onClick={onClose}>关闭</Button>{actions}</>
  ) : busy ? (
    <>
      {presentation === 'dialog' && <Button onClick={onClose}>收起窗口</Button>}
      {activeId && <Button loading={checking} onClick={() => onRun('get', activeId)}>刷新启动状态</Button>}
      <Button type="primary" loading disabled>{phase === '正在打开原会话' ? '正在打开…' : '正在创建…'}</Button>
    </>
  ) : reviewOnly ? (
    <>
      {presentation === 'dialog' && <Button onClick={onClose}>关闭</Button>}
      {actions}
      {abandonButton}
      {canContinueUnresolved && activeId && (
        <Button disabled={checking || abandoning} onClick={() => onRun('prepare', activeId)}>继续创建</Button>
      )}
      {activeId && (
        <Button type="primary" loading={checking} disabled={abandoning} onClick={() => onRun('get', activeId)}>刷新启动状态</Button>
      )}
    </>
  ) : (
    <>
      {presentation === 'dialog' && <Button onClick={onClose}>取消</Button>}
      {actions}
      {abandonButton}
      {activeId && !selected?.abandoned && (
        <Button loading={checking} disabled={abandoning} onClick={() => onRun('get', activeId)}>刷新启动状态</Button>
      )}
      {isStarted ? (
        <Button type="primary" disabled={checking || abandoning} onClick={() => onRun('resume', selected!.requestId)}>打开原会话</Button>
      ) : (
        <Button
          type="primary"
          loading={!optionsReady}
          disabled={checking || abandoning || !optionsReady || envUnavailable || (mode === 'default' && (!selected || selected.abandoned))}
          onClick={() => onRun('prepare', selected?.requestId)}
        >
          {primaryLabel}
        </Button>
      )}
    </>
  )

  const body = (
    <>
      <SessionTargetBar kind={kindLabel(object)} badge={!object.access.modify ? <Tag style={{ margin: 0 }}>只读</Tag> : undefined}>
        <strong>{targetTitle}</strong>
      </SessionTargetBar>
      {!canLaunch ? (
        <SessionStatusBox tone="readonly" title="当前对象不支持直接启动会话" description={object.reason ?? '当前账号无启动此对象配置会话的权限。'} />
      ) : (
        <>
          <div role="radiogroup" aria-label="会话选择" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--ui-space-1)' }}>
            <SessionModeCard
              value="default"
              regionLabel="关联会话"
              title="返回原会话"
              checked={mode === 'default'}
              disabled={locked || listLoading || (!sessions?.length && !hasMore)}
              loading={listLoading && !sessions}
              meta={
                listLoading && !sessions ? (
                  <span role="status" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Spin size="small" /><span>查询最近会话…</span></span>
                ) : selected && mode === 'default' ? (
                  <Tag style={{ margin: 0, background: isStarted ? 'var(--ui-color-success-soft)' : 'var(--ui-color-primary-soft)', color: isStarted ? 'var(--ui-color-success)' : 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>
                    {configurationStatusLabel(selected)}
                  </Tag>
                ) : sessions?.length ? (
                  <span>共 {sessions.length}{hasMore ? '+' : ''} 条记录</span>
                ) : (
                  <span>暂无本机记录</span>
                )
              }
              subtitle={mode !== 'default' && selected ? selected.title : sessions?.length === 1 && !selected ? sessions[0].title : undefined}
              onSelect={() => onSelectMode('default')}
            >
              {mode === 'default' && Boolean(sessions?.length || hasMore) && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <Select
                    size="small"
                    aria-label="关联会话"
                    style={{ width: '100%' }}
                    value={selectedId}
                    placeholder={sessions?.length ? '选择要打开的原会话' : '暂无关联会话'}
                    disabled={locked}
                    onChange={onSelectSession}
                    options={sessions?.map(item => ({
                      value: item.requestId,
                      label: `${item.title} · ${new Date(item.createdAt).toLocaleString('zh-CN')} · ${configurationStatusLabel(item)}`,
                    }))}
                  />
                  {selected && (
                    <div style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-text-secondary)', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <Typography.Text strong style={{ fontSize: 'var(--ui-font-size-caption)' }}>{selected.title}</Typography.Text>
                    </div>
                  )}
                  {hasMore && nextOffset !== undefined && (
                    <div><Button size="small" disabled={locked} onClick={() => onLoadMore(nextOffset)}>更多会话</Button></div>
                  )}
                </div>
              )}
            </SessionModeCard>
            <SessionModeCard
              value="new"
              title="新建会话"
              checked={mode === 'new'}
              disabled={locked}
              meta={
                busy && mode === 'new' ? (
                  <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>{selected ? configurationStatusLabel(selected) : '准备中'}</Tag>
                ) : reviewOnly && mode === 'new' ? (
                  <Tag style={{ margin: 0, background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)', borderColor: 'transparent' }}>待确认状态</Tag>
                ) : selected && mode === 'new' ? (
                  <Tag style={{ margin: 0, background: isStarted ? 'var(--ui-color-success-soft)' : 'var(--ui-color-primary-soft)', color: isStarted ? 'var(--ui-color-success)' : 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>
                    {configurationStatusLabel(selected)}
                  </Tag>
                ) : !optionsReady ? (
                  <span role="status" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Spin size="small" /><span>检测本机环境…</span></span>
                ) : listLoading && optionsReady && !envUnavailable ? (
                  <Tag style={{ margin: 0, background: 'var(--ui-color-success-soft)', color: 'var(--ui-color-success)', borderColor: 'transparent' }}>配置已就绪</Tag>
                ) : (
                  <>
                    <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>当前配置</Tag>
                    <SessionInfoHint title="以当前配置为依据创建独立新会话；保留旧会话与旧草稿，不会自动保存或发布业务配置。" />
                  </>
                )
              }
              onSelect={() => onSelectMode('new')}
            />
          </div>

          <SessionEnvironmentStrip
            cwdControl={<Typography.Text style={{ fontSize: 'var(--ui-font-size-caption)' }}>{mode === 'default' ? '原受管配置工作空间' : '受管配置工作空间'}</Typography.Text>}
            cwdLockedText={locked ? '已锁定' : mode === 'default' ? '原会话空间' : '自动隔离'}
            instanceName={options?.environment?.instanceName ?? (optionsReady && !envUnavailable ? 'iCode' : undefined)}
            roleName={resolvedRoleName}
            modelName={resolvedModelName}
          />

          {draftSlot}

          {busy && (
            <SessionStatusBox
              tone="creating"
              steps={creatingSteps}
              description={phase ? `${phase}。关闭窗口不会取消后台创建，重新打开可恢复状态。` : '首次准备可能耗时数分钟。关闭窗口不会取消后台创建，重新打开可恢复进度。'}
            />
          )}
          {!busy && selected?.handoff?.instructions && (
            <SessionStatusBox
              tone="guide"
              title={selected.handoff.message || '请在终端手动启动会话'}
              description={
                <div style={{ padding: '6px 8px', borderRadius: 'var(--ui-radius)', background: 'var(--ui-color-surface)', border: '1px solid var(--ui-color-divider)', overflowX: 'auto' }}>
                  <Typography.Text
                    code
                    copyable={{ text: selected.handoff.instructions }}
                    style={{
                      fontFamily: 'var(--ui-font-family-mono)',
                      fontSize: 'var(--ui-font-size-caption)',
                      whiteSpace: 'pre-wrap',
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {selected.handoff.instructions}
                  </Typography.Text>
                </div>
              }
            />
          )}
          {!busy && reviewOnly && !selected?.handoff?.instructions && (
            <SessionStatusBox
              tone="unknown"
              title="暂未收到启动确认"
              description={localizedError.summary || '会话可能已在后台创建或仍在准备。请先刷新启动状态，或放弃该异常请求后再新建会话。'}
              detailId={activeId}
              detailNote={[selected ? `当前状态：${configurationStatusLabel(selected)}` : undefined, localizedError.detail].filter(Boolean).join('；') || undefined}
            />
          )}
          {!busy && !reviewOnly && !isFailed && !selected?.handoff?.instructions && options?.manualGuidance && (
            <SessionStatusBox
              tone="guide"
              title="Linux 环境请主动启动 iCode"
              description={options.manualGuidance}
            />
          )}
          {isFailed && (
            <SessionStatusBox
              tone="failed"
              title="未能创建会话"
              description={localizedFailure.summary || '请检查本机 iCode 配置后重试。'}
              detailId={activeId}
              detailNote={localizedFailure.detail}
            />
          )}
        </>
      )}
    </>
  )

  if (presentation === 'dialog') {
    return <SessionLaunchModal title="启动协作会话" onClose={onClose} footer={footerButtons}>{body}</SessionLaunchModal>
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--ui-space-2)', minWidth: 0 }}>
      {body}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 'var(--ui-space-1)', flexWrap: 'wrap' }}>{footerButtons}</div>
    </div>
  )
}
