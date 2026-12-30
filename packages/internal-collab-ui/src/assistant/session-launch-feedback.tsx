// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useState, type ReactNode } from 'react'
import { Button, Space, Spin, Typography } from 'antd'
import { CheckOutlined, CloseCircleOutlined, ExclamationCircleOutlined, InfoCircleOutlined, LockOutlined } from '@ant-design/icons'

export interface SessionStepItem {
  label: string
  state: 'done' | 'active' | 'pending'
}

const SESSION_LAUNCH_ERROR_RULES: Array<[RegExp, string]> = [
  [/Same-name Skill has no official ownership marker/i, '本机已存在同名非官方 Skill，缺少官方归属标记，无法自动更新；请先移除或重命名本机同名 Skill 目录后重试。'],
  [/Official Skill ownership marker differs or is damaged/i, '本机官方 Skill 的归属标记不一致或已损坏，无法自动更新；请检查或清理该目录后重试。'],
  [/Official Skill is owned by another Teams installation/i, '本机官方 Skill 归属其他 Teams 实例，无法自动覆盖；请先处理实例归属冲突后重试。'],
  [/Official Skill was locally modified/i, '本机官方 Skill 已被本地修改，为避免覆盖变更未自动更新；请先备份或还原该目录后重试。'],
  [/read_fixed_context confirm/i, '模型在会话初始化阶段未能完成必读上下文确认，连接已释放；请重新新建会话。'],
  [/Selected (?:iCode|Claude Code) role or model changed during preparation|Selected model changed before restricted preparation|Native role or model changed after preparation/i, '所选角色或模型配置在准备期间发生变化，原请求已失效；请重新新建会话。'],
  [/The selected .+ shared Skill root changed after preparation/i, '所选 Agent 的共享 Skill 目录在准备期间发生变化，原请求已失效；请重新新建会话。'],
  [/Official Skill selection changed after the (?:context )?request was prepared|Official guidance changed before preparation|Workflow presentation guidance changed before preparation/i, '官方 Skill 或指导版本在准备期间发生变化，原请求已失效；请重新新建会话。'],
  [/plugin\s+[a-z0-9-]+\s+startup failed:.*client operation lock failed\s*\(1\):.*Access is denied/i, '本机插件启动失败，客户端数据目录或锁文件无写入权限（常见于管理员与普通权限混用）；请修复目录权限或重新安装后重试。'],
  [/plugin\s+[a-z0-9-]+\s+startup failed:/i, '本机插件启动失败，请检查客户端健康状态或重启客户端后重试。'],
  [/client operation lock failed/i, '本机客户端操作锁获取失败，请确认无冲突进程或目录权限异常后重试。'],
]

export function localizeSessionLaunchError(raw?: string): { summary?: string; detail?: string } {
  if (!raw) return {}
  const trimmed = raw.trim()
  if (!trimmed) return {}
  for (const [pattern, summary] of SESSION_LAUNCH_ERROR_RULES) {
    if (pattern.test(trimmed)) return { summary, detail: trimmed }
  }
  return { summary: trimmed }
}

export function SessionProvenanceCard({
  badge,
  title,
  rightTag,
  meta,
  highlighted = false,
}: {
  badge: ReactNode
  title: string
  rightTag?: ReactNode
  meta: ReactNode
  highlighted?: boolean
}) {
  return (
    <div
      style={{
        border: `1px solid ${highlighted ? 'var(--ui-color-primary)' : 'var(--ui-color-border)'}`,
        borderRadius: 'var(--ui-radius-card)',
        padding: '10px 14px',
        background: highlighted ? 'var(--ui-color-primary-ghost)' : 'var(--ui-color-surface-sunken)',
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-1)', minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          {badge}
          <Typography.Text strong style={{ fontSize: 'var(--ui-font-size-note)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={title}>
            {title}
          </Typography.Text>
        </div>
        {rightTag && <div style={{ flex: 'none' }}>{rightTag}</div>}
      </div>
      <div style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)', overflowWrap: 'anywhere' }}>{meta}</div>
    </div>
  )
}

export function SessionFlowConnector({ text }: { text: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px', fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)' }}>
      <span
        aria-hidden="true"
        style={{
          width: 18,
          height: 18,
          borderRadius: '50%',
          background: 'var(--ui-color-primary-soft)',
          color: 'var(--ui-color-primary-deep)',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontWeight: 700,
          flex: 'none',
        }}
      >
        ↓
      </span>
      <span>{text}</span>
    </div>
  )
}

export function SessionDraftTray({
  title = '原会话返回草稿',
  badge,
  subtitle,
  actions,
  extra,
}: {
  title?: string
  badge?: ReactNode
  subtitle?: ReactNode
  actions: ReactNode
  extra?: ReactNode
}) {
  return (
    <div
      style={{
        border: '1px dashed var(--ui-color-ring)',
        background: 'var(--ui-color-primary-ghost)',
        borderRadius: 'var(--ui-radius-card)',
        padding: '9px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-1)', flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <Space size={6} wrap>
            <Typography.Text strong style={{ fontSize: 'var(--ui-font-size-caption)' }}>{title}</Typography.Text>
            {badge}
          </Space>
          {subtitle && <div style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)' }}>{subtitle}</div>}
        </div>
        <Space size={6} wrap>{actions}</Space>
      </div>
      {extra}
    </div>
  )
}

export function SessionStatusBox({
  tone,
  title,
  description,
  steps,
  detailId,
  detailNote,
}: {
  tone: 'creating' | 'unknown' | 'failed' | 'readonly' | 'guide'
  title?: string
  description?: ReactNode
  steps?: SessionStepItem[]
  detailId?: string
  detailNote?: string
}) {
  const [openDetail, setOpenDetail] = useState(false)
  const palette =
    tone === 'creating' || tone === 'guide'
      ? { bg: 'var(--ui-color-primary-faint)', border: 'var(--ui-color-ring)', fg: 'var(--ui-color-primary-deep)' }
      : tone === 'unknown'
        ? { bg: 'var(--ui-color-warning-soft)', border: 'var(--ui-color-warning)', fg: 'var(--ui-color-warning)' }
        : tone === 'failed'
          ? { bg: 'var(--ui-color-danger-soft)', border: 'var(--ui-color-danger)', fg: 'var(--ui-color-danger)' }
          : { bg: 'var(--ui-color-surface-sunken)', border: 'var(--ui-color-border)', fg: 'var(--ui-color-text)' }
  const failureText = typeof description === 'string' ? description : ''
  const suffix = /（诊断 ID：([a-f0-9]{32})）$/
  const evidence = suffix.exec(detailNote ?? '') ?? suffix.exec(failureText)
  const evidenceId = evidence?.[1] ?? detailId
  const hasDetail = Boolean(evidenceId || detailNote)

  return (
    <div
      role={tone === 'failed' || tone === 'unknown' ? 'alert' : 'status'}
      aria-live="polite"
      style={{
        borderRadius: 'var(--ui-radius-card)',
        padding: '10px 12px',
        background: palette.bg,
        border: `1px solid ${palette.border}`,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        minWidth: 0,
      }}
    >
      {steps && steps.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 'var(--ui-font-size-caption)', fontWeight: 600 }}>
          {steps.map((step, index) => (
            <span key={step.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {index > 0 && <span style={{ width: 12, height: 1, background: 'var(--ui-color-border)' }} />}
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  color: step.state === 'done' ? 'var(--ui-color-success)' : step.state === 'active' ? 'var(--ui-color-primary-deep)' : 'var(--ui-color-faint)',
                }}
              >
                {step.state === 'done' ? <CheckOutlined /> : step.state === 'active' ? <Spin size="small" /> : '○'}
                <span>{step.label}</span>
              </span>
            </span>
          ))}
        </div>
      )}
      {title && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-1)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 'var(--ui-font-size-note)', color: palette.fg }}>
            {tone === 'unknown' ? <ExclamationCircleOutlined /> : tone === 'failed' ? <CloseCircleOutlined /> : tone === 'readonly' ? <LockOutlined /> : tone === 'guide' ? <InfoCircleOutlined /> : null}
            <span>{title}</span>
          </span>
          {hasDetail && (
            <Button size="small" type="link" style={{ padding: 0, height: 'auto', fontSize: 'var(--ui-font-size-caption)', color: palette.fg }} onClick={() => setOpenDetail(v => !v)}>
              {openDetail ? '收起详情' : '详情'}
            </Button>
          )}
        </div>
      )}
      {description && <div style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-text-secondary)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>{typeof description === 'string' ? description.replace(suffix, '') : description}</div>}
      {hasDetail && openDetail && (
        <div style={{ padding: '6px 8px', borderRadius: 'var(--ui-radius)', background: 'var(--ui-color-surface)', border: '1px solid var(--ui-color-divider)', fontSize: 'var(--ui-font-size-caption)', display: 'flex', flexDirection: 'column', gap: 2, overflowWrap: 'anywhere' }}>
          {evidenceId && (
            <div>
              <Typography.Text type="secondary">诊断 ID </Typography.Text>
              <Typography.Text code copyable={{ text: evidenceId }}>{evidenceId}</Typography.Text>
            </div>
          )}
          {detailNote && <Typography.Text type="secondary">{detailNote.replace(suffix, '')}</Typography.Text>}
        </div>
      )}
    </div>
  )
}
