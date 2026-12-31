// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type NoticeLevel = 'info' | 'success' | 'warning' | 'error'
export interface UiNotice {
  id: string
  revision: string
  title: string
  message?: string
  level: NoticeLevel
}
export interface UiAttention extends UiNotice {
  action?: { label: string } & ({ href: string; onInvoke?: never } | { onInvoke: () => void | Promise<void>; href?: never })
}
export interface UiNotifications {
  notify(notice: UiNotice): void
  attention(notice: UiAttention): void
  resolveAttention(id: string): void
}
