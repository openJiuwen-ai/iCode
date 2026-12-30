// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useMemo, useState } from 'react'
import { Alert, Button, Checkbox, Empty, Input, Modal, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography, message } from 'antd'
import { InfoCircleOutlined, KeyOutlined, PlusOutlined, StopOutlined } from '@ant-design/icons'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type {
  ApiTokenCreated,
  ApiTokenScope,
  ApiTokenScopeMetadata,
  ApiTokenSummary,
} from '../../../../../foundation/account-access/src/contract.js'
import { s } from '@icode-teams/plugin-sdk/ui/workspace'
import { ownerCall, ReadView, useRead } from '@icode-teams/plugin-sdk/ui/workspace'

const EXPIRY_OPTIONS = [
  { value: 30, label: '30 天' },
  { value: 90, label: '90 天' },
  { value: 180, label: '180 天' },
  { value: 365, label: '365 天' },
]

function formatTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

function tokenStatus(item: ApiTokenSummary): { label: string; tone?: 'ok' | 'warn' } {
  if (item.revokedAt) return { label: '已吊销' }
  if (Date.parse(item.expiresAt) <= Date.now()) return { label: '已过期', tone: 'warn' }
  return { label: '生效中', tone: 'ok' }
}

export function ProjectApiTokensPanel({
  context,
  projectId,
}: {
  context: UiMountContext
  projectId: string
}) {
  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [scopes, setScopes] = useState<ApiTokenScope[]>([])
  const [expiresInDays, setExpiresInDays] = useState<number>(90)
  const [submitting, setSubmitting] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [createdToken, setCreatedToken] = useState<ApiTokenCreated | null>(null)
  const [error, setError] = useState<string | null>(null)

  const query = useRead<ApiTokenSummary[]>(
    context,
    `project-api-tokens:${projectId}`,
    async signal => {
      const response = await ownerCall(context, 'project-management', { action: 'project.api-token.list', projectId }, signal) as { items?: ApiTokenSummary[] }
      return Array.isArray(response?.items) ? response.items : []
    },
  )

  const scopesQuery = useRead<ApiTokenScopeMetadata[]>(
    context,
    `project-api-token-scopes:${projectId}`,
    async signal => {
      const response = await ownerCall(context, 'project-management', { action: 'project.api-token.scopes', projectId }, signal) as { scopes?: ApiTokenScopeMetadata[] }
      return Array.isArray(response?.scopes) ? response.scopes : []
    },
  )

  const registeredScopes = useMemo(
    () => (scopesQuery.state.status === 'ready' ? scopesQuery.state.value : []),
    [scopesQuery.state],
  )
  const scopeById = useMemo(
    () => new Map<string, ApiTokenScopeMetadata>(registeredScopes.map(item => [item.id, item])),
    [registeredScopes],
  )

  const handleCreate = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setError('请输入 Token 用途名称')
      return
    }
    const validSelectedScopes = scopes.filter(scope => scopeById.has(scope))
    if (!validSelectedScopes.length) {
      setError('请至少选择一个权限范围')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const created = await ownerCall(
        context,
        'project-management',
        {
          action: 'project.api-token.create',
          projectId,
          name: trimmed,
          scopes: validSelectedScopes,
          expiresInDays,
        },
        new AbortController().signal,
      ) as ApiTokenCreated
      setCreateOpen(false)
      setName('')
      setScopes([])
      setExpiresInDays(90)
      setCreatedToken(created)
      query.reload()
    } catch (cause) {
      setError(failureMessage(cause))
    } finally {
      setSubmitting(false)
    }
  }

  const handleRevoke = async (tokenId: string) => {
    setRevokingId(tokenId)
    try {
      await ownerCall(context, 'project-management', { action: 'project.api-token.revoke', projectId, tokenId }, new AbortController().signal)
      void message.success('Token 已吊销')
      query.reload()
    } catch (cause) {
      void message.error(failureMessage(cause))
    } finally {
      setRevokingId(null)
    }
  }

  return (
    <section aria-label="项目 API Token" style={{ ...s.panel, display: 'grid', gap: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Space size={8} align="center">
          <KeyOutlined style={{ color: 'var(--ui-color-primary)' }} />
          <Typography.Title level={4} style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>API Token</Typography.Title>
          <Tooltip title="自动化程序可按所选范围访问当前项目，权限随签发人的项目权限变化。项目管理员可查看和吊销令牌，明文仅在创建时展示一次。">
            <InfoCircleOutlined aria-label="API Token 说明" style={{ color: 'var(--ui-color-muted)' }} />
          </Tooltip>
        </Space>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => { setError(null); setCreateOpen(true) }}>
          创建 Token
        </Button>
      </div>

      <ReadView
        state={query.state}
        retry={query.reload}
      >
        {items => items.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无 API Token" />
        ) : (
          <Table<ApiTokenSummary>
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={items}
            scroll={{ x: 760 }}
            columns={[
              {
                title: '用途',
                dataIndex: 'name',
                key: 'name',
                render: (value: string, record: ApiTokenSummary) => (
                  <Space direction="vertical" size={2}>
                    <Typography.Text strong>{value}</Typography.Text>
                    <Typography.Text data-no-copy code style={{ fontSize: 12 }}>{record.tokenPrefix}…</Typography.Text>
                  </Space>
                ),
              },
              {
                title: '创建人',
                key: 'creator',
                render: (_: unknown, record: ApiTokenSummary) => {
                  const primary = record.createdByDisplayName || record.createdByUsername || record.userId
                  return record.createdByDisplayName && record.createdByUsername && record.createdByDisplayName !== record.createdByUsername ? (
                    <Tooltip title={record.createdByUsername}>
                      <span>{primary}</span>
                    </Tooltip>
                  ) : (
                    <span>{primary}</span>
                  )
                },
              },
              {
                title: '范围',
                dataIndex: 'scopes',
                key: 'scopes',
                render: (value: ApiTokenScope[]) => (
                  <Space size={[4, 4]} wrap>
                    {value.map(scope => {
                      const meta = scopeById.get(scope)
                      return meta ? (
                        <Tooltip key={scope} title={meta.description}>
                          <Tag style={{ margin: 0 }}>{scope}</Tag>
                        </Tooltip>
                      ) : (
                        <Tag key={scope} style={{ margin: 0 }}>{scope}</Tag>
                      )
                    })}
                  </Space>
                ),
              },
              {
                title: '状态',
                key: 'status',
                render: (_: unknown, record: ApiTokenSummary) => {
                  const state = tokenStatus(record)
                  return <span className="ui-pill" data-dot="true" data-tone={state.tone}>{state.label}</span>
                },
              },
              {
                title: '过期时间',
                dataIndex: 'expiresAt',
                key: 'expiresAt',
                render: (value: string) => <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--ui-color-muted)' }}>{formatTime(value)}</span>,
              },
              {
                title: '最近使用',
                dataIndex: 'lastUsedAt',
                key: 'lastUsedAt',
                render: (value: string | null) => <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--ui-color-muted)' }}>{formatTime(value)}</span>,
              },
              {
                title: '操作',
                key: 'actions',
                width: 96,
                render: (_: unknown, record: ApiTokenSummary) => (
                  record.revokedAt ? (
                    <span style={{ color: 'var(--ui-color-muted)' }}>—</span>
                  ) : (
                    <Popconfirm
                      title="确认吊销该 Token？"
                      okText="吊销"
                      okButtonProps={{ danger: true }}
                      cancelText="取消"
                      onConfirm={() => handleRevoke(record.id)}
                    >
                      <Button size="small" danger type="link" icon={<StopOutlined />} loading={revokingId === record.id}>
                        吊销
                      </Button>
                    </Popconfirm>
                  )
                ),
              },
            ]}
          />
        )}
      </ReadView>

      <Modal
        open={createOpen}
        title="创建项目 API Token"
        okText="创建"
        cancelText="取消"
        confirmLoading={submitting}
        okButtonProps={{ disabled: scopesQuery.state.status !== 'ready' || registeredScopes.length === 0 }}
        onOk={handleCreate}
        onCancel={() => { if (!submitting) setCreateOpen(false) }}
        destroyOnHidden
        width={480}
      >
        <div style={{ display: 'grid', gap: 14, paddingTop: 8 }}>
          {error && <Alert type="error" showIcon title={error} />}
          <div style={{ display: 'grid', gap: 6 }}>
            <Typography.Text strong>用途名称</Typography.Text>
            <Input
              value={name}
              maxLength={128}
              placeholder="例如：GitHub Actions 质量同步"
              onChange={event => setName(event.target.value)}
            />
          </div>
          <div style={{ display: 'grid', gap: 6 }}>
            <Typography.Text strong>权限范围</Typography.Text>
            <ReadView state={scopesQuery.state} retry={scopesQuery.reload} compact>
              {availableScopes => availableScopes.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可用权限范围" />
              ) : (
                <Checkbox.Group
                  value={scopes}
                  onChange={values => setScopes(values as ApiTokenScope[])}
                  style={{ display: 'grid', gap: 8 }}
                >
                  {availableScopes.map(scope => (
                    <Checkbox key={scope.id} value={scope.id}>
                      <Space size={6}>
                        <Typography.Text code>{scope.id}</Typography.Text>
                        <span style={{ color: 'var(--ui-color-muted)' }}>{scope.label}</span>
                        {scope.description && (
                          <Tooltip title={scope.description}>
                            <InfoCircleOutlined style={{ color: 'var(--ui-color-muted)' }} />
                          </Tooltip>
                        )}
                      </Space>
                    </Checkbox>
                  ))}
                </Checkbox.Group>
              )}
            </ReadView>
          </div>
          <div style={{ display: 'grid', gap: 6 }}>
            <Typography.Text strong>有效期</Typography.Text>
            <Select
              value={expiresInDays}
              options={EXPIRY_OPTIONS}
              onChange={value => setExpiresInDays(value)}
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={createdToken !== null}
        title="已创建 API Token"
        footer={<Button type="primary" onClick={() => setCreatedToken(null)}>我已保存</Button>}
        onCancel={() => setCreatedToken(null)}
        destroyOnHidden
        width={520}
      >
        {createdToken && (
          <div style={{ display: 'grid', gap: 12, paddingTop: 8 }}>
            <Alert type="warning" showIcon title="明文密钥仅显示一次，关闭后无法再次查看" />
            <div style={{ padding: '10px 12px', borderRadius: 'var(--ui-radius-card)', background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)' }}>
              <Typography.Text data-no-copy copyable code style={{ wordBreak: 'break-all' }}>{createdToken.token}</Typography.Text>
            </div>
            <Space size={6} wrap>
              {createdToken.scopes.map(scope => <Tag key={scope}>{scope}</Tag>)}
              <span style={{ color: 'var(--ui-color-muted)', fontSize: 'var(--ui-font-size-note)' }}>
                到期：{formatTime(createdToken.expiresAt)}
              </span>
            </Space>
          </div>
        )}
      </Modal>
    </section>
  )
}
