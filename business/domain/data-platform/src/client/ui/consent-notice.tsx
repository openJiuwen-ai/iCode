// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useMemo, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { Alert, Button, Card, ConfigProvider, Space, Typography, theme } from 'antd'
import { reactRootIdentifierPrefix } from '@icode-teams/plugin-sdk/ui'
import { prefersReducedMotion, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { ConsentResult, ConsentState, StatusProjection } from '../../contract.js'
import { createInvoke } from './shared.js'

const SETTINGS_HASH = '#extension/data-platform/data-platform-settings'

export function shouldShowFirstLaunchConsentNotice(consent: ConsentState): boolean {
  return consent.enabled === true && consent.decidedAt === undefined && consent.noticeAcknowledgedAt === undefined
}

function ConsentNoticeCard({ context }: { context: ObservedUiMountContext }) {
  const [open, setOpen] = useState(false)
  const [remoteEndpoint, setRemoteEndpoint] = useState<string>()
  const [busy, setBusy] = useState<'ack' | 'disable' | 'settings' | null>(null)
  const [error, setError] = useState<string>()

  const invoke = useMemo(
    () => createInvoke(context.observation, context.signal, () => {}),
    [context.observation, context.signal],
  )

  useEffect(() => {
    if (context.preview) return
    let active = true
    void invoke<StatusProjection>({ action: 'status' }).then(
      projection => {
        if (!active || context.signal.aborted) return
        if (shouldShowFirstLaunchConsentNotice(projection.consent)) {
          setRemoteEndpoint(projection.remoteEndpoint)
          setOpen(true)
        }
      },
      cause => {
        if (!active || context.signal.aborted) return
        context.reportError(cause)
      },
    )
    return () => { active = false }
  }, [context, invoke])

  const acknowledge = async (goToSettings: boolean) => {
    if (busy) return
    setBusy(goToSettings ? 'settings' : 'ack')
    setError(undefined)
    try {
      await invoke<{ consent: ConsentState }>({ action: 'consent.acknowledgeNotice' })
      if (context.signal.aborted) return
      setOpen(false)
      if (goToSettings) {
        if (context.navigation) await context.navigation.go(SETTINGS_HASH)
        else if (typeof location !== 'undefined') location.hash = SETTINGS_HASH
      }
    } catch (cause) {
      if (!context.signal.aborted) {
        setError(failureMessage(cause))
      }
    } finally {
      if (!context.signal.aborted) setBusy(null)
    }
  }

  const disableNow = async () => {
    if (busy) return
    setBusy('disable')
    setError(undefined)
    try {
      const result = await invoke<ConsentResult>({ action: 'consent.set', enabled: false })
      if (context.signal.aborted) return
      if (result.consent.enabled) {
        setError('关闭采集上报未生效，请前往采集设置检查。')
        return
      }
      setOpen(false)
    } catch (cause) {
      if (!context.signal.aborted) {
        setError(failureMessage(cause))
      }
    } finally {
      if (!context.signal.aborted) setBusy(null)
    }
  }

  if (!open) return null

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="会话与数据上报已默认开启"
      style={{
        position: 'fixed',
        right: 'var(--ui-space-3)',
        bottom: 'var(--ui-space-3)',
        zIndex: 1000,
        width: 420,
        maxWidth: 'calc(100vw - 32px)',
        pointerEvents: 'auto',
      }}
    >
      <Card
        size="small"
        title="会话与数据上报已默认开启"
        style={{
          background: 'var(--ui-color-surface)',
          borderColor: 'var(--ui-color-border)',
          boxShadow: 'var(--ui-shadow-elevated)',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--ui-space-2)' }}>
          <Typography.Paragraph style={{ marginBottom: 0 }}>
            本机已接入 Agent 的会话和代码提交记录将统一上报。会话归属或共享到项目后，项目成员可按权限查看历史对话和原生记录，可能包含工具输入和输出。你可以在「采集设置」中统一关闭。
          </Typography.Paragraph>
          {remoteEndpoint && (
            <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-caption)' }}>
              上报目标：{remoteEndpoint}
            </Typography.Text>
          )}
          {error && <Alert type="error" title={error} />}
          <Space size={8} style={{ justifyContent: 'flex-end', width: '100%' }}>
            <Button size="small" danger loading={busy === 'disable'} disabled={busy !== null && busy !== 'disable'} onClick={() => void disableNow()}>
              关闭上报
            </Button>
            <Button size="small" loading={busy === 'settings'} disabled={busy !== null && busy !== 'settings'} onClick={() => void acknowledge(true)}>
              前往采集设置
            </Button>
            <Button size="small" type="primary" loading={busy === 'ack'} disabled={busy !== null && busy !== 'ack'} onClick={() => void acknowledge(false)}>
              我知道了
            </Button>
          </Space>
        </div>
      </Card>
    </div>
  )
}

function ConsentNoticeSurface({ container, context }: { container: HTMLElement; context: ObservedUiMountContext }) {
  const [mode, setMode] = useState<'light' | 'dark'>(() => context.appearance?.mode() ?? 'light')
  useEffect(() => context.appearance?.subscribe(() => {
    flushSync(() => setMode(context.appearance!.mode()))
  }), [context.appearance])
  const css = typeof getComputedStyle === 'function' ? getComputedStyle(container) : undefined
  const token = (name: string) => css?.getPropertyValue(name).trim() || undefined
  const dark = mode === 'dark'
  const primary = token('--ui-color-primary')
  const surface = token('--ui-color-surface')
  const elevated = token('--ui-color-elevated') ?? surface
  const text = token('--ui-color-text')
  const textSecondary = token('--ui-color-text-secondary')
  const border = token('--ui-color-border')
  return (
    <ConfigProvider
      button={{ autoInsertSpace: false }}
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
          colorPrimary: primary,
          colorLink: primary,
          colorBgContainer: surface,
          colorBgElevated: elevated,
          colorText: text,
          colorTextSecondary: textSecondary,
          colorBorder: border,
          borderRadius: 8,
          ...(prefersReducedMotion() ? { motion: false } : {}),
        },
        components: {
          Button: {
            primaryShadow: 'none',
            defaultShadow: 'none',
            ...(dark && surface ? { primaryColor: surface } : {}),
          },
        },
      }}
    >
      <ConsentNoticeCard context={context} />
    </ConfigProvider>
  )
}

export function mountConsentNotice(container: HTMLElement, context: ObservedUiMountContext): () => void {
  if (context.preview) return () => {}
  const root = createRoot(container, { identifierPrefix: reactRootIdentifierPrefix() })
  root.render(<ConsentNoticeSurface container={container} context={context} />)
  return () => root.unmount()
}
