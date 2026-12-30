// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ContextMenuHost } from '../../../../framework/client/ui/src/components/context-menu.js'
import { App as AntdApp, Alert, Button, ConfigProvider, Form, Input, Menu, Space } from 'antd'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { loadControlInstance, type ControlInstance } from '../data/instance.js'
import { ClientPage } from '../pages/clients/page.js'
import { ServerPage } from '../pages/server/page.js'
import { defaultServerLocation, type ServerNavigate } from '../pages/server/navigation.js'
import { controlPages, controlPage } from './pages.js'
import type { ControlTheme, ThemeController } from './theme.js'
import { controlAntdTheme, readControlThemeTokens } from './theme.js'
import { AgentInventoryPage } from '../pages/agents/page.js'
import { ProblemCenter } from '../pages/diagnostics/center.js'
import type { ControlView, NavigationController } from './navigation.js'
import type { SessionController } from './session.js'
import { createPageLease } from './page-lifecycle.js'

export interface ControlAppProps {
  session: SessionController
  navigation: NavigationController
  theme: ThemeController
}

const browserThemeTokens = () => {
  const style = getComputedStyle(document.documentElement)
  return readControlThemeTokens(name => style.getPropertyValue(name))
}

export function ControlApp({ session, navigation, theme }: ControlAppProps) {
  const sessionState = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot)
  const currentTheme = useSyncExternalStore(theme.subscribe, theme.current, theme.current)
  const tokens = useMemo(() => {
    if (currentTheme !== document.documentElement.dataset.theme) throw new Error('Control theme is not applied')
    return browserThemeTokens()
  }, [currentTheme])
  useEffect(() => navigation.start(), [navigation])
  return (
    <ConfigProvider theme={controlAntdTheme(currentTheme, tokens)}>
      <AntdApp>
        <ContextMenuHost />
        {sessionState.status === 'authenticated'
          ? <AppFrame session={session} navigation={navigation} theme={theme} currentTheme={currentTheme} />
          : <LoginView session={session} error={sessionState.status === 'anonymous' ? sessionState.error : undefined} />}
      </AntdApp>
    </ConfigProvider>
  )
}

function LoginView({ session, error: sessionError }: { session: SessionController; error?: string }) {
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  return (
    <main className="control-login">
      <section className="control-login-card" aria-labelledby="control-login-title">
        <div className="control-brand">iCode Teams</div>
        <h1 id="control-login-title">控制台登录</h1>
        {sessionError ? <Alert type="error" showIcon message={sessionError} /> : null}
        <Form layout="vertical" onFinish={async (values: { username: string; password: string }) => {
          setError('')
          setPending(true)
          try { await session.login(values.username, values.password) }
          catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)) }
          finally { setPending(false) }
        }}>
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }]}>
            <Input autoComplete="username" />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          {error ? <Form.Item><Alert type="error" showIcon message={error} /></Form.Item> : null}
          <Button type="primary" htmlType="submit" loading={pending} block>进入控制台</Button>
        </Form>
      </section>
    </main>
  )
}

function AppFrame({ session, navigation, theme, currentTheme }: ControlAppProps & { currentTheme: ControlTheme }) {
  const location = useSyncExternalStore(navigation.subscribe, navigation.snapshot, navigation.snapshot)
  const serverSession = useMemo(() => ({
    request: session.request,
    get currentUserId() {
      const state = session.snapshot()
      return state.status === 'authenticated' ? state.session.userId : undefined
    },
  }), [session])
  const navigateServer = useCallback<ServerNavigate>((patch, mode) => {
    if (!navigation.openServer) throw new Error('Control server navigation is unavailable')
    navigation.openServer(patch, mode)
  }, [navigation])
  const [instance, setInstance] = useState<ControlInstance>()
  const [instanceError, setInstanceError] = useState('')
  useEffect(() => {
    const lease = createPageLease()
    setInstance(undefined)
    setInstanceError('')
    loadControlInstance(session, lease.signal()).then(setInstance).catch(caught => {
      if (lease.active()) setInstanceError(caught instanceof Error ? caught.message : String(caught))
    })
    return () => lease.dispose()
  }, [session])
  const page = controlPage(location.view)
  const environment = instance
    ? `${instance.purpose.toUpperCase()} · ${instance.channel}`
    : instanceError ? '环境读取失败' : '正在读取环境…'
  return (
    <div className="control-shell">
      <header className="control-topbar">
        <div className="control-brand">iCode <span>Teams</span></div>
        <Space size={8} className="control-topbar-actions">
          <span className="control-environment" role="status" aria-live="polite" title={instanceError || undefined}>{environment}</span>
          <Button type="text" aria-pressed={currentTheme === 'dark'} onClick={() => theme.toggle()}>
            {currentTheme === 'dark' ? '浅色' : '深色'}
          </Button>
          <Button type="text" onClick={() => session.logout()}>退出</Button>
        </Space>
      </header>
      <div className="control-body">
        <nav className="control-sidebar" aria-label="控制台导航">
          <Menu
            mode="inline"
            selectedKeys={[location.view]}
            items={controlPages.map(item => ({ key: item.view, label: item.label }))}
            onClick={({ key }) => navigation.setView(key as ControlView)}
          />
        </nav>
        <main className="control-main" data-control-view={location.view} data-control-renderer={page.renderer} aria-labelledby="control-page-title">
          <h1 id="control-page-title">{page.label}</h1>
          <div id="control-page-slot">
            {location.view === 'clients' ? <ClientPage session={session} navigation={navigation} /> : null}
            {location.view === 'agents' ? <AgentInventoryPage session={session} onOpenTrace={traceId => navigateServer({ tab: 'traces', traceId })} onOpenLogs={scope => navigateServer({ tab: 'logs', ...scope })} /> : null}
            {location.view === 'diagnostics' ? <ProblemCenter session={session} onOpenTrace={traceId => navigateServer({ tab: 'traces', traceId })} onOpenLogs={scope => navigateServer({ tab: 'logs', ...scope })} /> : null}
            {location.view === 'server' ? <ServerPage session={serverSession} location={location.server ?? defaultServerLocation} onNavigate={navigateServer} /> : null}
          </div>
        </main>
      </div>
    </div>
  )
}
