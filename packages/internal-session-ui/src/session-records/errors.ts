// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { classifyBusinessFailure } from '@icode-teams/plugin-sdk/host'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'

const describeReason = (error: unknown, service: string, status?: number): string => {
  const classified = classifyBusinessFailure(error)
  if (classified.kind === 'auth') return '登录已过期或未登录，请重新登录后再试。'
  if (classified.kind === 'forbidden') return '当前账号没有执行此操作的权限，请联系管理员。'
  if (classified.kind === 'not-found') return '请求的数据不存在，可能已被删除或尚未同步。'
  if (classified.kind === 'server') return `${service}暂时不可用（${classified.status ?? 500}），请稍后重试。`
  if (classified.kind === 'offline') return '云端服务暂不可达，请恢复网络后重试（可切至「同步管理」查看本机已采集会话）。'
  if (status !== undefined && error instanceof Error) {
    if (status === 429) return '请求过于频繁，已被限流，请稍后重试。'
    if (/Unexpected .*JSON|not valid JSON|JSON\.parse/i.test(error.message)) {
      return '会话正文格式异常，暂时无法解析。'
    }
    return error.message
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return '请求已取消。'
    if (/fetch|network/i.test(error.message)) return `网络连接失败：无法访问${service}，请检查网络后重试。`
    if (error instanceof SyntaxError || /Unexpected .*JSON|not valid JSON/i.test(error.message)) {
      return '会话正文格式异常，暂时无法解析。'
    }
    return error.message
  }
  return String(error)
}

export const describeRecordsError = (error: unknown, service: string, status?: number): string =>
  failureMessage(error, describeReason(error, service, status))
