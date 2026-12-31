// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const CLIENT_TIMEOUT_MESSAGE = '连接客户端服务超时，请检查网络或点击重新连接'

export function isClientTimeoutError(cause: unknown): boolean {
  for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth++) {
    const record = cause as { name?: unknown; message?: unknown; cause?: unknown }
    if (record.name === 'TimeoutError') return true
    if (typeof record.message === 'string' && /signal timed out|the operation timed out/i.test(record.message)) return true
    cause = record.cause
  }
  return false
}

export function formatClientServiceError(cause: unknown, timeoutMessage = CLIENT_TIMEOUT_MESSAGE): string {
  if (isClientTimeoutError(cause)) return timeoutMessage
  return cause instanceof Error ? cause.message : String(cause)
}
