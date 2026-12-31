// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { Button, Popover } from 'antd'
import { LoadingOutlined } from '@ant-design/icons'

interface SyncStatusPillProps {
  notice: string
  terminal: boolean
  reconnecting: boolean
  onReconnect: () => void
  cloudOffline?: boolean
  cloudReconnecting?: boolean
  cloudReason?: string
  onReconnectCloud?: () => void
}

export function SyncStatusPill({ notice, terminal, reconnecting, onReconnect, cloudOffline = false, cloudReconnecting = false, cloudReason, onReconnectCloud }: SyncStatusPillProps) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState(notice)
  const trigger = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  if (notice && notice !== reason) setReason(notice)
  const eventIssue = Boolean(reconnecting || notice)
  const showCloudOffline = !eventIssue && cloudOffline
  const label = reconnecting ? '正在重连' : notice ? terminal ? '同步已暂停' : '同步中断' : showCloudOffline ? (cloudReconnecting ? '正在重连' : '离线') : ''
  const pillState = eventIssue
    ? (reconnecting ? 'reconnecting' : terminal ? 'paused' : 'interrupted')
    : (cloudReconnecting ? 'reconnecting' : 'offline')
  const loading = eventIssue ? reconnecting : cloudReconnecting
  const panelReason = eventIssue
    ? reason
    : (cloudReason || '本机服务运行中，暂未连接云端，本地功能仍可正常使用。')
  const handleReconnect = eventIssue ? onReconnect : (onReconnectCloud ?? onReconnect)
  if (!label && open) setOpen(false)
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !open) return
    event.stopPropagation()
    setOpen(false)
    trigger.current?.focus()
  }
  return <span className="sync-status" role="status" aria-label="同步状态">{label && <Popover
    trigger="click"
    placement="bottomRight"
    open={open}
    onOpenChange={setOpen}
    content={<div id={panelId} className="sync-status-panel" role="dialog" aria-label={label} onKeyDown={closeOnEscape}>
      <p>{panelReason}</p>
      <Button type="primary" autoFocus loading={loading} onClick={handleReconnect}>重新连接</Button>
    </div>}
  >
    <Button ref={trigger} type="text" size="small" className="sync-status-pill" data-state={pillState}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? panelId : undefined} onKeyDown={closeOnEscape}
      icon={loading ? <LoadingOutlined aria-hidden /> : <span className="sync-status-dot" aria-hidden="true" />}>{label}</Button>
  </Popover>}</span>
}
