// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button, Select, Spin, Tag, Typography } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { WorkSessionScope } from '@icode-teams/plugin-sdk/ui/workspace'
import type {
  ICodeAssociatedSessions,
  ICodeEntryOption,
  ICodeEntryPreview,
  ICodeEntryResult,
} from '../../../contracts/icode-entry.js'
import {
  SessionEnvironmentStrip,
  SessionLaunchModal,
  SessionModeCard,
  SessionProvenanceCard,
  SessionStatusBox,
  SessionTargetBar,
  localizeSessionLaunchError,
  type SessionStepItem,
} from '@icode-teams/internal-collab-ui/assistant'
import { contextIdentity, record } from '@icode-teams/plugin-sdk/ui/workspace'
import { Region } from '@icode-teams/plugin-sdk/ui/workspace'
import { TaskIdentifier } from './experience-task-identity.js'
import { compactRecordTime, formatSessionDisplayTitle } from './experience-reading.js'

const GENERIC_CREATING_MESSAGE = /^正在创建(?:会话)?[….]*$/
const CREATING_SESSION_PHASE = /正在创建会话|等待模型|注入上下文/
const RESTORING_SESSION_PHASE = /恢复并打开原会话/
const HEX_MODEL_ID_PATTERN = /^[a-f0-9]{32}$/i

export function creatingSessionSteps(mode: 'default' | 'new', message?: string): SessionStepItem[] {
  if (mode === 'default') {
    const restoring = Boolean(message && RESTORING_SESSION_PHASE.test(message))
    return [
      { label: '核验原会话', state: restoring ? 'done' : 'active' },
      { label: '正在恢复并打开原会话', state: restoring ? 'active' : 'pending' },
    ]
  }
  const creatingSession = Boolean(message && CREATING_SESSION_PHASE.test(message))
  return [
    { label: '校验环境', state: creatingSession ? 'done' : 'active' },
    { label: '创建会话并注入上下文', state: creatingSession ? 'active' : 'pending' },
    { label: '打开窗口', state: 'pending' },
  ]
}

export function ScopedICodeView({
  context,
  projectName,
  access,
  scope,
  target,
  knownTarget,
  recentRequestId,
  selectedRequestId,
  sessions,
  sessionsError,
  preview,
  option,
  mode,
  userChosen,
  loading,
  newLoading,
  recentLoading,
  newError,
  recentError,
  busy,
  pending,
  verifying,
  recoverable,
  uncertainExhausted,
  directoryEditing,
  directorySetup,
  directoryRequired,
  agentSetup,
  error,
  result,
  operationId,
  onChoose,
  onSelectSession,
  onLoadMoreSessions,
  onAction,
  onRestartFresh,
  onReload,
  onOpenDirectorySetup,
  onCancelDirectorySetup,
  onDirectoryConfigured,
  onOpenAgentSetup,
  onDismiss,
}: {
  context: UiMountContext
  projectName: string
  access: string
  scope: WorkSessionScope
  target: { projectId: string; taskId?: string; nodeId?: string }
  knownTarget?: { taskKey?: string; taskTitle?: string; nodeTitle?: string }
  recentRequestId?: string
  selectedRequestId?: string
  sessions?: ICodeAssociatedSessions
  sessionsError?: string
  preview?: Partial<ICodeEntryPreview>
  option?: ICodeEntryOption
  mode: 'default' | 'new'
  userChosen: boolean
  loading: boolean
  newLoading: boolean
  recentLoading: boolean
  newError?: string
  recentError?: string
  busy: boolean
  pending: boolean
  verifying: boolean
  recoverable: boolean
  uncertainExhausted: boolean
  directoryEditing: boolean
  directorySetup: boolean
  directoryRequired: boolean
  agentSetup: boolean
  error?: string
  result?: ICodeEntryResult
  operationId?: string
  onChoose(mode: 'default' | 'new'): void
  onSelectSession(requestId: string): void
  onLoadMoreSessions(): void
  onAction(): void
  onRestartFresh(): void
  onReload(): void
  onOpenDirectorySetup(): void
  onCancelDirectorySetup(): void
  onDirectoryConfigured(): void
  onOpenAgentSetup(): void
  onDismiss(): void
}) {
  const kindText = scope.kind === 'node' ? '任务节点' : scope.kind === 'task' ? '任务' : '项目'
  const recentOpt = selectedRequestId && preview?.recent?.sourceRequestId === selectedRequestId ? preview.recent : recentRequestId ? preview?.recent : undefined
  const hasOtherAvailableSession = Boolean(
    selectedRequestId && sessions?.sessions.some(item => item.requestId !== selectedRequestId && item.available),
  )
  const newOpt = preview?.newSession
  const selectedError = mode === 'new' ? newError : recentError
  const openedNotice = result?.status === 'opened'
  const requestEnded = !openedNotice && result?.reason === 'request-ended'
  const refreshUnconfirmed = requestEnded && result?.context === 'not-refreshed'
  const isUnknown = !openedNotice && !requestEnded && !verifying && !pending && (uncertainExhausted || Boolean(recoverable && result?.status === 'attention' && !result.recovery))
  const isAttentionCheck = !openedNotice && !requestEnded && !verifying && !pending && !isUnknown && Boolean(recoverable && result?.status === 'attention' && result.recovery === 'retry')
  const isOpenedUnlinked = isAttentionCheck && Boolean(result?.sessionId)
  const canRestartFresh = isAttentionCheck && !recentRequestId && !directoryEditing && Boolean(newOpt?.available)
  const isFailed = !openedNotice && !requestEnded && !verifying && !pending && !isUnknown && (
    Boolean(recoverable && result?.status === 'attention') ||
    Boolean(error) ||
    Boolean(recentRequestId && recentError) ||
    Boolean(!loading && !directoryEditing && (mode === 'new' || Boolean(recentRequestId)) && option && !option.available)
  )
  const selectionDisabled = busy || pending || verifying || uncertainExhausted
  const directoryLocked = selectionDisabled || isUnknown || openedNotice
  const localizedFailure = localizeSessionLaunchError(error ?? selectedError ?? result?.message ?? option?.reason)
  const defaultSettled = userChosen || Boolean(sessionsError) || (sessions !== undefined && !recentLoading)
  const agentNeeded = !loading && (option?.setup === 'agent' || result?.setup === 'agent')
  const showReloadButton = !pending && !verifying && !recoverable && !openedNotice && (
    Boolean(error) ||
    Boolean(recentError) ||
    Boolean(newError) ||
    Boolean(sessionsError) ||
    Boolean(!recentLoading && selectedRequestId && recentOpt && !recentOpt.available) ||
    Boolean(!newLoading && !directoryEditing && mode === 'new' && newOpt && !newOpt.available)
  )

  const creatingSteps: SessionStepItem[] = creatingSessionSteps(mode, result?.message)

  const primaryLabel = verifying || (busy && isUnknown)
    ? '正在确认会话状态'
    : pending || busy
      ? mode === 'default' ? '正在打开原会话…' : '正在创建…'
      : openedNotice
        ? '关闭'
        : isUnknown
          ? '刷新启动状态'
          : isAttentionCheck
            ? '核对状态'
            : recoverable
              ? mode === 'default' ? '重试打开' : '重试创建'
              : mode === 'default'
                ? '打开原会话'
                : '新建会话'

  const diagnosticId = operationId ?? result?.requestId

  const displayTaskTitle = preview?.taskTitle ?? knownTarget?.taskTitle
  const displayNodeTitle = preview?.nodeTitle ?? knownTarget?.nodeTitle
  const pendingDescription =
    mode === 'default'
      ? result?.message && !GENERIC_CREATING_MESSAGE.test(result.message.trim())
        ? result.message
        : '正在恢复并打开原会话…'
      : result?.message ?? '首次准备可能耗时数分钟。关闭窗口不会取消后台创建，重新打开可恢复进度。'

  const awaitingDefaultSessions = !recentRequestId && !userChosen && !sessionsError && sessions === undefined
  const primaryDisabled =
    pending ||
    verifying ||
    (!openedNotice && (
      loading ||
      awaitingDefaultSessions ||
      directoryEditing ||
      (recoverable ? false : !option?.available || Boolean(error) || Boolean(selectedError) || (mode === 'default' && !selectedRequestId))
    ))

  const footer = access === 'public' ? (
    <Button onClick={onDismiss}>关闭</Button>
  ) : pending || verifying ? (
    <>
      <Button aria-label="收起窗口" onClick={onDismiss}>收起窗口</Button>
      <Button type="primary" aria-label={primaryLabel} loading disabled>{primaryLabel}</Button>
    </>
  ) : openedNotice ? (
    <Button type="primary" aria-label="关闭" onClick={onAction}>关闭</Button>
  ) : refreshUnconfirmed ? (
    <>
      {!recentRequestId && <Button disabled={busy} onClick={() => onChoose('new')}>选择新建会话</Button>}
      <Button type="primary" aria-label="关闭" onClick={onDismiss}>关闭</Button>
    </>
  ) : (
    <>
      <Button aria-label={isUnknown ? '关闭' : '取消'} onClick={onDismiss}>{isUnknown ? '关闭' : '取消'}</Button>
      {agentNeeded && <Button onClick={onOpenAgentSetup}>准备 Agent</Button>}
      {showReloadButton && <Button disabled={busy} onClick={onReload}>重新读取</Button>}
      {canRestartFresh && <Button aria-label="重新发起" disabled={busy || newLoading} onClick={onRestartFresh}>重新发起</Button>}
      <Button type="primary" aria-label={primaryLabel} loading={busy} disabled={primaryDisabled} onClick={onAction}>
        {primaryLabel}
      </Button>
    </>
  )

  return (
    <SessionLaunchModal title={recentRequestId ? '打开本机原会话' : '启动协作会话'} wide={agentSetup} onClose={onDismiss} footer={footer}>
      <SessionTargetBar kind={kindText} badge={access === 'public' ? <Tag style={{ margin: 0 }}>只读</Tag> : undefined}>
        <span style={{ color: 'var(--ui-color-muted)' }}>{preview?.projectName ?? projectName}</span>
        {target.taskId && (
          <>
            <span style={{ color: 'var(--ui-color-muted)' }}> / </span>
            <TaskIdentifier task={{ id: target.taskId }} details />
            {displayTaskTitle && <> · <strong>{displayTaskTitle}</strong></>}
          </>
        )}
        {displayNodeTitle && (
          <>
            <span style={{ color: 'var(--ui-color-muted)' }}> / </span>
            <strong>{displayNodeTitle}</strong>
          </>
        )}
      </SessionTargetBar>

      {access === 'public' ? (
        <SessionStatusBox tone="readonly" title="公开访问不能启动成员工作上下文" description="请使用项目成员账号登录后启动本机协作会话。" />
      ) : (
        <>
          {recentRequestId ? (
            recentLoading ? (
              <SessionStatusBox tone="creating" steps={[{ label: '正在核验所选本机会话', state: 'active' }]} />
            ) : recentOpt?.session ? (
              <SessionProvenanceCard
                highlighted
                badge={
                  <Tag style={{ margin: 0, background: recentOpt.available ? 'var(--ui-color-success-soft)' : 'var(--ui-color-warning-soft)', color: recentOpt.available ? 'var(--ui-color-success)' : 'var(--ui-color-warning)', borderColor: 'transparent' }}>
                    {!recentOpt.available ? '不可用' : recentOpt.session.state === 'open' ? '已打开' : recentOpt.session.state === 'restorable' ? '已关闭，可恢复' : '待核对'}
                  </Tag>
                }
                title={formatSessionDisplayTitle(recentOpt.session.title, { nodeTitle: displayNodeTitle, cwd: recentOpt.cwd, timestamp: recentOpt.session.successfulAt, includeTime: false })}
                meta={<><span>本人本机会话</span>{recentOpt.session.successfulAt && <span> · 最近使用 {compactRecordTime(recentOpt.session.successfulAt)}</span>}</>}
              />
            ) : null
          ) : (
            <div role="radiogroup" aria-label="会话选择" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--ui-space-1)' }}>
              <SessionModeCard
                value="default"
                regionLabel="关联会话"
                title="返回原会话"
                checked={mode === 'default'}
                disabled={selectionDisabled || recoverable || recentLoading || sessions?.sessions.length === 0 || (Boolean(selectedRequestId) && !recentOpt?.available && !hasOtherAvailableSession)}
                meta={
                  recentLoading ? (
                    <span role="status" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Spin size="small" /><span>正在读取会话…</span></span>
                  ) : recentOpt?.exists ? (
                    <Tag style={{ margin: 0, background: !recentOpt.available ? 'var(--ui-color-warning-soft)' : 'var(--ui-color-success-soft)', color: !recentOpt.available ? 'var(--ui-color-warning)' : 'var(--ui-color-success)', borderColor: 'transparent' }}>
                      {!recentOpt.available ? '不可用' : recentOpt.session?.state === 'open' ? '已打开' : recentOpt.session?.state === 'restorable' ? '已关闭，可恢复' : '待核对'}
                    </Tag>
                  ) : sessions?.sessions.length === 0 ? (
                    <span>当前范围暂无会话</span>
                  ) : undefined
                }
                onSelect={() => onChoose('default')}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, width: '100%' }}>
                  {(Boolean(sessions?.sessions.length) || (!sessions && !sessionsError)) && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%', minWidth: 0 }}>
                      <Select
                        size="small"
                        aria-label="选择关联会话"
                        style={{ width: '100%', minWidth: 0 }}
                        value={selectedRequestId}
                        placeholder={!sessions && !sessionsError ? '正在加载关联会话…' : sessions?.sessions.length ? '选择要继续的会话' : '暂无关联会话'}
                        loading={!sessions && !sessionsError}
                        notFoundContent={!sessions && !sessionsError ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Spin size="small" /><span>正在加载关联会话…</span></span> : '暂无关联会话'}
                        disabled={selectionDisabled || recoverable}
                        onChange={onSelectSession}
                        onSelect={value => {
                          if (value === selectedRequestId && mode !== 'default') onSelectSession(value)
                        }}
                        options={sessions?.sessions.map(item => ({
                          value: item.requestId,
                          label: `${formatSessionDisplayTitle(item.title, { nodeTitle: displayNodeTitle, timestamp: item.successfulAt, includeTime: false })}${item.successfulAt ? ` · ${compactRecordTime(item.successfulAt)}` : ''}${!item.available ? ' · 不可用' : ''}`,
                        }))}
                      />
                      {sessions?.hasMore && sessions.nextOffset !== undefined && (
                        <div><Button size="small" disabled={selectionDisabled || recoverable} onClick={onLoadMoreSessions}>更多会话</Button></div>
                      )}
                    </div>
                  )}
                  {sessionsError && <Typography.Text type="warning" style={{ fontSize: 'var(--ui-font-size-caption)' }}>{sessionsError}</Typography.Text>}
                  {!recentLoading && selectedRequestId && recentOpt && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, fontSize: 'var(--ui-font-size-caption)' }}>
                      {recentOpt.session && (
                        <>
                          <Typography.Text strong style={{ fontSize: 'var(--ui-font-size-caption)', overflowWrap: 'anywhere' }}>
                            {formatSessionDisplayTitle(recentOpt.session.title, { nodeTitle: displayNodeTitle, cwd: recentOpt.cwd, timestamp: recentOpt.session.successfulAt, includeTime: false })}
                          </Typography.Text>
                          {recentOpt.session.successfulAt && (
                            <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }} title={new Date(recentOpt.session.successfulAt).toLocaleString('zh-CN')}>
                              最近使用 {compactRecordTime(recentOpt.session.successfulAt)}
                            </Typography.Text>
                          )}
                        </>
                      )}
                      {!recentOpt.available && (
                        <Typography.Text type="warning" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
                          {recentOpt.reason ?? '暂无可继续的会话'}
                        </Typography.Text>
                      )}
                    </div>
                  )}
                  {recentError && <Typography.Text type="warning" style={{ fontSize: 'var(--ui-font-size-caption)' }}>{recentError}</Typography.Text>}
                </div>
              </SessionModeCard>

              <SessionModeCard
                value="new"
                title="新建会话"
                checked={mode === 'new' && defaultSettled}
                disabled={selectionDisabled}
                meta={
                  newLoading ? (
                    <span role="status" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Spin size="small" /><span>正在检查配置…</span></span>
                  ) : pending && mode === 'new' ? (
                    <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>准备中</Tag>
                  ) : (verifying || isUnknown) && mode === 'new' ? (
                    <Tag style={{ margin: 0, background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)', borderColor: 'transparent' }}>待确认状态</Tag>
                  ) : recentLoading && newOpt?.available ? (
                    <Tag style={{ margin: 0, background: 'var(--ui-color-success-soft)', color: 'var(--ui-color-success)', borderColor: 'transparent' }}>配置已就绪</Tag>
                  ) : selectedRequestId && recentOpt && !recentOpt.available && mode === 'new' ? (
                    <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'transparent' }}>已自动切换</Tag>
                  ) : undefined
                }
                subtitle={newError}
                subtitleTone="warning"
                onSelect={() => onChoose('new')}
              />
            </div>
          )}

          {!loading && !directoryEditing && option && (
            <SessionEnvironmentStrip
              cwd={option.cwd}
              cwdAction={
                option.cwd && !recentRequestId && mode === 'new' && !directoryLocked ? (
                  <Button size="small" type="link" style={{ padding: 0, height: 'auto', fontSize: 'var(--ui-font-size-caption)' }} onClick={onOpenDirectorySetup}>更换目录</Button>
                ) : undefined
              }
              cwdLockedText={option.cwd ? (directoryLocked ? '已锁定' : mode === 'default' ? '原会话目录' : undefined) : undefined}
              instanceName={option.instanceName}
              roleName={option.roleName}
              modelName={option.modelName && !HEX_MODEL_ID_PATTERN.test(option.modelName.trim()) ? option.modelName : undefined}
            />
          )}

          {!loading && directoryEditing && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--ui-space-1)' }}>
              <Region
                context={context}
                target="assistant.project-directory"
                input={{ requestIdentity: contextIdentity(context), projectId: target.projectId, presentation: 'inline' }}
                onIntent={intent => {
                  if (record(intent).type !== 'assistant.configured') throw new Error('未知目录配置意图')
                  onDirectoryConfigured()
                }}
              />
              {directorySetup && !directoryRequired && <div><Button size="small" onClick={onCancelDirectorySetup}>取消修改目录</Button></div>}
            </div>
          )}

          {agentSetup && <Region context={context} target="agent.setup" />}

          {pending && (
            <SessionStatusBox
              tone="creating"
              steps={creatingSteps}
              description={pendingDescription}
            />
          )}
          {verifying && (
            <SessionStatusBox
              tone="unknown"
              title="正在确认会话状态"
              description="正在查询原请求的处理结果，未确认前不会重复创建会话。"
              detailId={diagnosticId}
            />
          )}
          {openedNotice && (
            <SessionStatusBox
              tone="unknown"
              title="会话已打开"
              description={error ?? result?.message ?? '会话已打开。'}
              detailId={diagnosticId}
            />
          )}
          {refreshUnconfirmed && <SessionStatusBox tone="unknown" title={result.message} detailId={diagnosticId} />}
          {requestEnded && !refreshUnconfirmed && (
            <SessionStatusBox
              tone="failed"
              title="原请求已结束"
              description={localizedFailure.summary ?? '原请求已结束，未创建会话。'}
              detailId={diagnosticId}
              detailNote={localizedFailure.detail}
            />
          )}
          {isUnknown && (
            <SessionStatusBox
              tone="unknown"
              title="暂未收到启动确认"
              description={localizedFailure.summary ?? '会话可能已在后台创建或仍在准备。请先刷新启动状态，未确认结束前不能另建新会话。'}
              detailId={diagnosticId}
              detailNote={localizedFailure.detail}
            />
          )}
          {!pending && !verifying && !openedNotice && !isUnknown && !isFailed && preview?.manualGuidance && (
            <SessionStatusBox
              tone="guide"
              title="Linux 环境请主动启动 iCode"
              description={preview.manualGuidance}
            />
          )}
          {isFailed && (
            <SessionStatusBox
              tone={isOpenedUnlinked ? 'unknown' : 'failed'}
              title={
                isOpenedUnlinked
                  ? '会话已打开，但关联未完成'
                  : agentNeeded && !error && !selectedError && !result
                    ? 'Agent 暂不可用'
                    : mode === 'default'
                      ? '未能打开原会话'
                      : '未能创建会话'
              }
              description={localizedFailure.summary ?? '请检查配置后重试。'}
              detailId={diagnosticId}
              detailNote={
                isOpenedUnlinked && result?.sessionId
                  ? [localizedFailure.detail, `原生会话 ID：${result.sessionId}`].filter(Boolean).join('\n')
                  : localizedFailure.detail
              }
            />
          )}
        </>
      )}
    </SessionLaunchModal>
  )
}
