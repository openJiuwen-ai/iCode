// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useRef, useState } from 'react'
import { Alert, App as AntdApp, Button } from 'antd'
import { clientNotifications, type OwnedAttention } from '../notifications.js'

function sameAttentions(left: readonly OwnedAttention[], right: readonly OwnedAttention[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  return left.every((item, index) => {
    const other = right[index]
    return item.key === other.key
      && item.revision === other.revision
      && item.level === other.level
      && item.title === other.title
      && item.message === other.message
      && item.action?.label === other.action?.label
      && item.action?.href === other.action?.href
      && item.action?.onInvoke === other.action?.onInvoke
  })
}

export function NotificationSurface({ suppressed = false }: { suppressed?: boolean }) {
  const center = clientNotifications()
  const { notification } = AntdApp.useApp()
  const [attentions, setAttentions] = useState(() => center.snapshot())
  const attentionsRef = useRef(attentions)
  useEffect(() => {
    const refresh = () => {
      const next = center.snapshot()
      if (sameAttentions(attentionsRef.current, next)) return
      attentionsRef.current = next
      setAttentions(next)
    }
    refresh()
    return center.subscribe(refresh)
  }, [center])
  useEffect(() => {
    if (suppressed) {
      notification.destroy()
      return
    }
    return center.subscribeNotify(notice => notification[notice.level]({
      key: notice.key, title: notice.title, description: notice.message, duration: 5, placement: 'bottomRight',
    }))
  }, [center, notification, suppressed])
  if (suppressed) return null
  return <div className="framework-attentions" aria-label="需要关注的信息">{attentions.map(item => <Alert
    key={item.key + item.revision} type={item.level} showIcon title={item.title} description={item.message}
    closable={{ 'aria-label': `关闭提示：${item.title}`, onClose: () => center.dismiss(item.key, item.revision) }}
    action={item.action && <Button size="small" href={item.action.href} onClick={item.action.onInvoke}>{item.action.label}</Button>}
  />)}</div>
}
