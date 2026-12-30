// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ContextMenuHost } from './components/context-menu.js'
import React, { useEffect, useState } from 'react'
import { Alert, Button, ConfigProvider, Flex, Spin, Typography } from 'antd'
import type { BrowserObservation } from './contracts/browser-observation.js'
import { designSystemCss } from './design-system.js'
import { teamsTheme } from './theme.js'
import type { StartupPhase } from '../../installation/contracts/startup.js'

const labels: Record<StartupPhase, string> = { checking: '正在检查更新', downloading: '正在下载更新', installing: '正在安装更新', recovering: '正在恢复安装', starting: '正在启动客户端', ready: '正在打开工作台' }
const token = document.querySelector<HTMLMetaElement>('meta[name="startup-token"]')!.content
const style = document.createElement('style')
style.textContent = `${designSystemCss}\nbody{margin:0;background:var(--ui-color-bg);color:var(--ui-color-text);font-family:var(--ui-font-family)}.startup{min-height:100vh;padding:var(--ui-space-block)}.startup-content{width:min(560px,100%)} `
document.head.append(style)
const dark = matchMedia('(prefers-color-scheme: dark)').matches
document.documentElement.dataset.theme = dark ? 'dark' : 'light'

export function StartupPage({ observation }: { observation: BrowserObservation }) {
  const { tracedJson } = observation
  const [phase, setPhase] = useState<StartupPhase>('checking')
  const [error, setError] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const { response, value } = await tracedJson<{ phase: StartupPhase; error?: string; ready?: boolean }>('client.startup.progress', '/state', {
          headers: { authorization: `Bearer ${token}` }, signal: abort.signal,
        })
        if (!response.ok) throw new Error(`启动状态读取失败 (${response.status})`)
        setPhase(value.phase); setError(value.error)
        if (value.ready) { window.location.replace(`/done/${token}`); return }
        if (!value.error) timer = setTimeout(() => { void poll() }, 500)
      } catch (cause) {
        if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      }
    }
    void poll()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [attempt, tracedJson])
  const retry = async () => {
    try {
      const { response } = await tracedJson('client.startup.retry', '/retry', { method: 'POST', headers: { authorization: `Bearer ${token}` } })
      if (!response.ok) throw new Error(`启动重试失败 (${response.status})`)
      setError(undefined); setAttempt(value => value + 1)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
  }
  return <ConfigProvider button={{ autoInsertSpace: false }} theme={teamsTheme(dark ? 'dark' : 'light')}>
    <ContextMenuHost />
    <Flex className="startup" align="center" justify="center">
      <Flex className="startup-content" vertical gap="large">
        <Typography.Title level={3}>iCode Teams</Typography.Title>
        {error ? <><Alert type="error" title="客户端启动未完成" description={error} /><Button type="primary" onClick={() => { void retry() }}>重试</Button></>
          : <Flex gap="middle" align="center"><Spin /><Typography.Text>{labels[phase]}</Typography.Text></Flex>}
      </Flex>
    </Flex>
  </ConfigProvider>
}
