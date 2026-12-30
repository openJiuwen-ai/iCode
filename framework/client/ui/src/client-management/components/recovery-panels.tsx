// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button } from 'antd'
import { PoweroffOutlined, ReloadOutlined } from '@ant-design/icons'
import type { PlatformState } from '../../../../updates/contracts/recovery-view.js'

interface RecoveryPanelsProps {
  force?: boolean
  checking?: boolean
  error: string
  rescueError: string
  recoveryMessage: string
  platform?: PlatformState
  recovering: boolean
  connectionNotice?: string
  onReconnect?: () => void
  onRefresh: () => void
  onRestart: () => void
}

export function RecoveryPanels({ force, checking, error, rescueError, recoveryMessage, platform, recovering, connectionNotice, onReconnect, onRefresh, onRestart }: RecoveryPanelsProps) {
  return <>
    {checking && !force && !error && !rescueError && !connectionNotice && <p role="status">正在核验客户端状态…</p>}
    {connectionNotice && !error && !rescueError && <section className="panel" role="alert" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
      <span style={{ minWidth: 0, flex: '1 1 240px', overflowWrap: 'anywhere' }}>{connectionNotice}</span>
      {onReconnect && <Button onClick={onReconnect} style={{ flexShrink: 0 }}>重新连接</Button>}
    </section>}
    {(force || error || rescueError || recoveryMessage || platform?.recoveryError) && <section className="panel" aria-labelledby="recovery-heading">
      <h2 id="recovery-heading">客户端恢复</h2>
      {error && <p role="alert">Core 当前不可用：{error}</p>}
      {rescueError ? <p role="alert">救援服务不可用：{rescueError}。请检查客户端守护进程，或使用安装器修复。</p>
        : platform ? <p>救援服务可用 · 当前 Core 版本：{platform.currentVersion}{platform.stagedVersion ? ` · 已准备版本：${platform.stagedVersion}` : ''}</p>
        : <p aria-live="polite">正在读取救援状态…</p>}
      <Button icon={<ReloadOutlined />} onClick={onRefresh}>重新检查</Button>
      <Button type="primary" icon={<PoweroffOutlined />} loading={recovering} disabled={!platform} onClick={onRestart}>{recovering ? '正在重启…' : '重启 Core'}</Button>
      {platform?.recoveryError && <p role="alert">{platform.recoveryError}</p>}
      {recoveryMessage && <p role="status">{recoveryMessage}</p>}
    </section>}

  </>
}
