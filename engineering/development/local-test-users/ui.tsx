// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Alert, Button, Card, Space, Tag, Tooltip, Typography } from 'antd'
import type { Context } from '@deepseek-ai/cordis'
import type { UiMountContext } from '../../../framework/client/ui/src/contracts/ui.js'
import { reactRootIdentifierPrefix } from '../../../framework/client/ui/src/contracts/react-root.js'
import type { SlotContribution } from '../../../framework/client/ui/src/contracts/slot-contribution.js'
import { componentId, contributions, type TestUser } from './contract.js'

declare const BUNDLE_VERSION: string
declare const LOCAL_TEST_USERS: TestUser[]
export const version = BUNDLE_VERSION
export const uiApi = '6'
export { contributions }

function TestUsers({ context }: { context: UiMountContext }) {
  const [current, setCurrent] = useState<string>(), [pending, setPending] = useState(''), [error, setError] = useState('')
  const call = async (pluginId: string, input: unknown, signal: AbortSignal = context.signal) => {
    if (!context.observation) throw new Error('客户端观测能力不可用')
    const { response, value } = await context.observation.tracedJson<{ result?: unknown; error?: string }>('local-test-users.call', `/api/bundles/${pluginId}/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal })
    if (!response.ok) throw new Error(value.error ?? `请求失败 (${response.status})`)
    return value.result
  }
  useEffect(() => {
    void (async () => {
      await call(componentId, { action: 'status' })
      const status = await call('account-access', { action: 'status' }) as { account?: { username?: string } }
      if (typeof status?.account?.username !== 'string') throw new Error('请先登录本地验收账号')
      if (!context.signal.aborted) setCurrent(status.account.username)
    })().catch(cause => { if (!context.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) })
  }, [context])
  const switchUser = async (user: TestUser) => {
    setPending(user.username); setError('')
    try {
      const result = await call('account-access', { action: 'login', username: user.username, password: user.password }, AbortSignal.timeout(30_000)) as { account?: { username?: string } }
      if (result?.account?.username !== user.username) throw new Error('登录返回账号与所选用户不一致，请刷新核对')
      location.reload()
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setPending('') }
  }
  return <section style={{ display: 'grid', gap: 'var(--ui-space-block)', maxWidth: 760 }}>
    <Space><Typography.Title level={3} style={{ margin: 0 }}>切换测试账号</Typography.Title><Tooltip title="切换后会刷新当前客户端；其他已打开页面也使用新账号。团队成员关系和权限以实际数据为准。"><Tag>本地验收</Tag></Tooltip></Space>
    {error && <Alert type="error" title={error} action={<Button onClick={() => location.reload()}>刷新核对</Button>} />}
    {LOCAL_TEST_USERS.map(user => <Card key={user.username} size="small"><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--ui-space-inner)' }}><Space orientation="vertical" size={0}><Typography.Text strong>{user.label}</Typography.Text><Typography.Text type="secondary">{user.username}</Typography.Text></Space>{current === user.username ? <Tag color="purple">当前用户</Tag> : <Button aria-label={`切换到 ${user.username}`} disabled={!current || !!pending} loading={pending === user.username} onClick={() => void switchUser(user)}>切换到 {user.username}</Button>}</div></Card>)}
    <Space><Button href="#team-settings?tab=members">团队成员</Button><Button type="primary" href="#projects">进入项目</Button></Space>
  </section>
}

export function mount(container: HTMLElement, context: UiMountContext) {
  const root = createRoot(container, { identifierPrefix: reactRootIdentifierPrefix() }); root.render(<TestUsers context={context} />)
  return () => root.unmount()
}
export default function localTestUsersUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) { return contributions.map(config.register) }
