// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Button, Card, Space, Tag, Typography } from 'antd'
import {
  UI_REGION_PROBE_API_VERSION,
  reactRootIdentifierPrefix,
  type ObservedUiMountContext,
  type SlotContribution,
} from '@icode-teams/plugin-sdk/ui'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import type { AcmeConnectorStatus } from '../../shared/contract.js'

declare const BUNDLE_VERSION: string | undefined

export const version = typeof BUNDLE_VERSION === 'string' ? BUNDLE_VERSION : '0.1.0'
export const uiApi = UI_REGION_PROBE_API_VERSION

export const contributions: SlotContribution[] = [
  {
    id: 'acme-connector-status',
    slot: 'region',
    title: 'Acme 连接器状态',
    target: 'connections.provider.status',
  },
]

function AcmeConnectorStatusCard({ context }: { context: ObservedUiMountContext }) {
  const [status, setStatus] = useState<AcmeConnectorStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setErrorText(null)
    try {
      const { value } = await context.observation.tracedJson<AcmeConnectorStatus>(
        'acme.connector.status',
        '/business/acme-connector/call',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'acme.status' }),
          signal: context.signal,
        },
      )
      setStatus(value)
    } catch (error) {
      setErrorText(failureMessage(error))
      context.reportError(error)
    } finally {
      setLoading(false)
    }
  }, [context])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return (
    <Card
      size="small"
      title="Acme Forge"
      extra={
        <Button size="small" loading={loading} onClick={() => void refresh()}>
          刷新
        </Button>
      }
      style={{
        background: 'var(--ui-color-surface)',
        borderColor: 'var(--ui-color-border)',
        color: 'var(--ui-color-text)',
      }}
    >
      {errorText ? (
        <Typography.Text style={{ color: 'var(--ui-color-danger)' }}>
          {errorText}
        </Typography.Text>
      ) : (
        <Space size={8} wrap>
          <Tag color={status?.configured ? 'success' : 'default'}>
            {status?.configured ? '已连接' : '检查中'}
          </Tag>
          <Typography.Text style={{ color: 'var(--ui-color-text-secondary)' }}>
            {status?.instance ?? '—'}
          </Typography.Text>
          {status ? (
            <Typography.Text style={{ color: 'var(--ui-color-text-secondary)' }}>
              同步位点：{status.checkpointCount}
            </Typography.Text>
          ) : null}
        </Space>
      )}
    </Card>
  )
}

export function mount(container: HTMLElement, context: ObservedUiMountContext): () => void {
  const root = createRoot(container, { identifierPrefix: reactRootIdentifierPrefix() })
  root.render(<AcmeConnectorStatusCard context={context} />)
  return () => {
    root.unmount()
  }
}
