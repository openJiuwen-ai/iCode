// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { WorkLaunchAuthority, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

export function workServiceBinding(configured: string | undefined): string {
  if (!configured) throw Object.assign(new Error('bound business service is required for work'), { status: 503 })
  const url = new URL(configured)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Object.assign(new Error('invalid bound business service'), { status: 503 })
  return url.href
}
export function workAuthority(subject: unknown, serviceBinding: string): WorkLaunchAuthority {
  if (typeof subject !== 'string' || !subject || subject.length > 128 || /[\p{Cc}\p{Cs}]/u.test(subject)) throw Object.assign(new Error('authorized work material lacks its authenticated principal'), { status: 503 })
  return { subject, serviceBinding }
}
export function requireReceiptAuthority(receipt: WorkLaunchReceipt, expected: WorkLaunchAuthority): void {
  if (receipt?.authority?.subject !== expected.subject || receipt.authority.serviceBinding !== expected.serviceBinding) throw Object.assign(new Error('work receipt authority differs from the authorized material'), { status: 409 })
}
