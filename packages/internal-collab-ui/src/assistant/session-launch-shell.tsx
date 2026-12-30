// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useState, type ReactNode } from 'react'
import { Button, Modal, Radio, Tag, Tooltip, Typography } from 'antd'
import { CodeOutlined, FolderOpenOutlined, InfoCircleOutlined } from '@ant-design/icons'

const OPAQUE_PATH_SEGMENT = /^(?:[a-f0-9]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const MANAGED_WORKSPACE_SEGMENT = /^(?:configuration-workspaces|assistant-workspaces|managed-workspaces|icode-entry-workspaces|workflow-workspaces|\.teams-workspaces)$/i

export function isOpaqueWorkspacePath(value: string): boolean {
  const parts = value.replace(/\\/g, '/').split('/').filter(Boolean)
  if (!parts.length) return false
  const tail = parts.at(-1)!
  if (OPAQUE_PATH_SEGMENT.test(tail)) return true
  return parts.some(part => MANAGED_WORKSPACE_SEGMENT.test(part))
}

export function middleTruncatePath(value: string, maxLength = 46): string {
  if (isOpaqueWorkspacePath(value)) return '受管工作空间'
  if (value.length <= maxLength) return value
  const normalized = value.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 2) return `${value.slice(0, 20)}…${value.slice(-20)}`
  const prefix = normalized.startsWith('~/') ? `~/${parts[1]}` : normalized.startsWith('/') ? `/${parts[0]}` : parts[0]!
  const tail = parts.slice(-2).join('/')
  const candidate = `${prefix}/…/${tail}`
  return candidate.length <= maxLength + 6 ? candidate : `${prefix}/…/${parts.at(-1)}`
}

export function SessionLaunchModal({
  open = true,
  title = '启动协作会话',
  wide = false,
  onClose,
  footer,
  children,
}: {
  open?: boolean
  title?: string
  wide?: boolean
  onClose(): void
  footer: ReactNode
  children: ReactNode
}) {
  return (
    <Modal
      open={open}
      title={title}
      width={wide ? 880 : 560}
      onCancel={onClose}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 'var(--ui-space-1)', flexWrap: 'wrap' }}>
          {footer}
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--ui-space-2)', minWidth: 0 }}>{children}</div>
    </Modal>
  )
}

export function SessionTargetBar({ kind, children, badge }: { kind: string; children: ReactNode; badge?: ReactNode }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 'var(--ui-space-1)',
        padding: '8px 12px',
        background: 'var(--ui-color-surface-sunken)',
        border: '1px solid var(--ui-color-divider)',
        borderRadius: 'var(--ui-radius)',
        minWidth: 0,
      }}
    >
      <Tag
        style={{
          margin: 0,
          flex: 'none',
          background: 'var(--ui-color-primary-soft)',
          color: 'var(--ui-color-primary-deep)',
          borderColor: 'transparent',
          fontWeight: 600,
        }}
      >
        {kind}
      </Tag>
      <div
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: 'var(--ui-font-size-note)',
          lineHeight: 1.45,
          color: 'var(--ui-color-text)',
          overflowWrap: 'anywhere',
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
        }}
      >
        {children}
      </div>
      {badge && <div style={{ flex: 'none' }}>{badge}</div>}
    </div>
  )
}

export function SessionModeCard({
  value,
  checked,
  disabled = false,
  title,
  ariaLabel,
  meta,
  subtitle,
  subtitleTone = 'default',
  loading = false,
  regionLabel,
  children,
  onSelect,
}: {
  value: string
  checked: boolean
  disabled?: boolean
  title: string
  ariaLabel?: string
  meta?: ReactNode
  subtitle?: ReactNode
  subtitleTone?: 'default' | 'muted' | 'warning'
  loading?: boolean
  regionLabel?: string
  children?: ReactNode
  onSelect(): void
}) {
  const subtitleColor =
    subtitleTone === 'warning' ? 'var(--ui-color-warning)' : subtitleTone === 'muted' ? 'var(--ui-color-faint)' : 'var(--ui-color-text-secondary)'
  const card = (
    <div
      onClick={event => {
        if (disabled) return
        if ((event.target as HTMLElement).closest('.ant-select, .ant-select-dropdown, button')) return
        onSelect()
      }}
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        gap: 6,
        minHeight: subtitle || loading || children ? 60 : 46,
        padding: '10px 14px',
        borderRadius: 'var(--ui-radius-card)',
        border: `1px solid ${checked ? 'var(--ui-color-primary)' : disabled ? 'var(--ui-color-divider)' : 'var(--ui-color-border)'}`,
        background: checked ? 'var(--ui-color-primary-ghost)' : disabled ? 'var(--ui-color-surface-sunken)' : 'var(--ui-color-surface)',
        boxShadow: checked ? '0 0 0 1px var(--ui-color-primary) inset' : undefined,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled && !checked ? 0.78 : 1,
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-1)', minWidth: 0 }}>
        <Radio
          value={value}
          checked={checked}
          disabled={disabled}
          aria-label={ariaLabel ?? title}
          onChange={() => { if (!disabled) onSelect() }}
          style={{ marginInlineEnd: 0, fontWeight: 600, color: disabled && !checked ? 'var(--ui-color-muted)' : 'var(--ui-color-text)' }}
        >
          {title}
        </Radio>
        {meta && <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: 'none', fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)' }}>{meta}</div>}
      </div>
      {children && <div style={{ paddingInlineStart: 24, minWidth: 0 }}>{children}</div>}
      {loading ? (
        <div style={{ paddingInlineStart: 24 }}>
          <div style={{ height: 10, width: '55%', maxWidth: 200, borderRadius: 4, background: 'var(--ui-color-fill)' }} />
        </div>
      ) : (
        subtitle !== undefined &&
        subtitle !== null && (
          <div style={{ paddingInlineStart: 24, fontSize: 'var(--ui-font-size-caption)', color: subtitleColor, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {subtitle}
          </div>
        )
      )}
    </div>
  )
  return regionLabel ? <section aria-label={regionLabel}>{card}</section> : card
}

export function SessionInfoHint({ title }: { title: string }) {
  return (
    <Tooltip title={title}>
      <InfoCircleOutlined style={{ color: 'var(--ui-color-muted)', fontSize: 13, cursor: 'help' }} />
    </Tooltip>
  )
}

export function SessionEnvironmentStrip({
  cwd,
  cwdControl,
  cwdAction,
  cwdLockedText,
  instanceName,
  roleName,
  modelName,
  instanceControl,
  instanceAction,
}: {
  cwd?: string
  cwdControl?: ReactNode
  cwdAction?: ReactNode
  cwdLockedText?: string
  instanceName?: string
  roleName?: string
  modelName?: string
  instanceControl?: ReactNode
  instanceAction?: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const opaqueCwd = Boolean(cwd && isOpaqueWorkspacePath(cwd))
  const truncated = cwd ? middleTruncatePath(cwd) : undefined
  const isTruncated = Boolean(cwd && !opaqueCwd && truncated !== cwd)
  const runtimeItems = [instanceName, roleName, modelName].filter((item): item is string => Boolean(item))
  const hasCwd = Boolean(cwd || cwdControl || cwdAction)
  const hasRuntime = Boolean(runtimeItems.length > 0 || instanceControl || instanceAction)
  if (!hasCwd && !hasRuntime) return null

  return (
    <div role="region" aria-label="运行环境" style={{ border: '1px solid var(--ui-color-border)', borderRadius: 'var(--ui-radius-card)', background: 'var(--ui-color-surface-sunken)', overflow: 'hidden', minWidth: 0 }}>
      {hasCwd && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-1)', padding: '8px 12px', borderBottom: hasRuntime ? '1px solid var(--ui-color-divider)' : undefined, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
            {!cwdControl && <FolderOpenOutlined style={{ color: 'var(--ui-color-muted)', flex: 'none' }} />}
            {cwdControl ??
              (cwd ? (
                opaqueCwd ? (
                  <Typography.Text style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-text)' }}>
                    受管工作空间
                  </Typography.Text>
                ) : (
                  <>
                    <Typography.Text
                      title={cwd}
                      style={{
                        fontFamily: 'var(--ui-font-family-mono)',
                        fontSize: 'var(--ui-font-size-caption)',
                        color: 'var(--ui-color-text)',
                        minWidth: 0,
                        overflow: expanded ? 'visible' : 'hidden',
                        textOverflow: expanded ? 'clip' : 'ellipsis',
                        whiteSpace: expanded ? 'normal' : 'nowrap',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {expanded ? cwd : truncated}
                    </Typography.Text>
                    <Typography.Text copyable={{ text: cwd }} style={{ flex: 'none', fontSize: 'var(--ui-font-size-caption)' }} />
                    {isTruncated && (
                      <Button size="small" type="link" style={{ padding: 0, height: 'auto', fontSize: 'var(--ui-font-size-caption)' }} onClick={() => setExpanded(v => !v)}>
                        {expanded ? '收起' : '完整路径'}
                      </Button>
                    )}
                  </>
                )
              ) : (
                <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>尚未设置工作目录</Typography.Text>
              ))}
          </div>
          {cwdAction ?? (cwdLockedText ? <span style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-faint)', flex: 'none' }}>{cwdLockedText}</span> : null)}
        </div>
      )}
      {hasRuntime && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-1)', padding: '8px 12px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 1, minWidth: 0, fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-text-secondary)' }}>
            <CodeOutlined style={{ color: 'var(--ui-color-muted)', flex: 'none' }} />
            {instanceControl ??
              runtimeItems.map((item, idx) => (
                <span key={`${idx}-${item}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {idx > 0 && <span style={{ color: 'var(--ui-color-disabled)' }}>·</span>}
                  <span>{item}</span>
                </span>
              ))}
          </div>
          {instanceAction && <div style={{ flex: 'none' }}>{instanceAction}</div>}
        </div>
      )}
    </div>
  )
}
