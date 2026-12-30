// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UploadTicketTransport } from '@icode-teams/internal-agent-domain/agent-resources'


const retryDelaysMs = [500, 1500, 4000]
const packageFileName = 'package.json'

class DirectTransferFailed extends Error {
  constructor(readonly retryable: boolean, message: string, options: { cause?: unknown } = {}) { super(message, options) }
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new Error('上传已取消')); return }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
  const abort = () => { clearTimeout(timer); reject(signal!.reason ?? new Error('上传已取消')) }
  signal?.addEventListener('abort', abort, { once: true })
})

export function checkedUploadTicketTransport(value: unknown): UploadTicketTransport {
  const v = value as UploadTicketTransport | undefined
  const text = (input: unknown): input is string => typeof input === 'string' && input.length > 0
  const plainObject = (input: unknown): input is Record<string, unknown> => !!input && typeof input === 'object' && !Array.isArray(input)
  if (!plainObject(v) || !text(v.url) || !text(v.key) || !text(v.expiresAt) || !plainObject(v.headers) || !Array.isArray(v.successStatuses)
    || !v.successStatuses.every(status => Number.isSafeInteger(status) && status >= 200 && status < 600)
    || v.method !== 'PUT' && v.method !== 'POST') throw new Error('发布直传票据形态无效，请升级客户端后重试')
  if (v.body?.kind === 'raw' && v.method !== 'PUT') throw new Error('发布直传票据形态无效，请升级客户端后重试')
  if (v.body?.kind === 'multipart-form') {
    if (v.method !== 'POST' || v.body.fileField !== 'file' || !plainObject(v.body.fields)) throw new Error('发布直传票据形态无效，请升级客户端后重试')
    if (!Object.values(v.body.fields).every(text)) throw new Error('发布直传票据形态无效，请升级客户端后重试')
  }
  return v
}

export async function putUploadTicket(ticket: UploadTicketTransport, bytes: Buffer, options: { signal?: AbortSignal } = {}): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await transferOnce(ticket, bytes, options.signal)
      return
    } catch (error) {
      if (!(error instanceof DirectTransferFailed) || !error.retryable || attempt >= retryDelaysMs.length) throw error
      await sleep(retryDelaysMs[attempt]!, options.signal)
    }
  }
}

async function errorDetail(response: Response): Promise<string> {
  const text = await response.text()
  const trimmed = text.trim().replace(/\s+/g, ' ').slice(0, 200)
  return trimmed ? `：${trimmed}` : ''
}

async function transferOnce(ticket: UploadTicketTransport, bytes: Buffer, signal?: AbortSignal): Promise<void> {
  if (ticket.method === 'PUT') {
    let response: Response
    try {
      response = await fetch(ticket.url, { method: 'PUT', headers: { ...ticket.headers }, body: bytes as unknown as BodyInit, signal, redirect: 'error' })
    } catch (error) {
      if (signal?.aborted) throw new DirectTransferFailed(false, `发布包直传已取消：${abortReason(signal)}`, { cause: error })
      throw new DirectTransferFailed(true, '发布包直传对象存储失败（网络错误）', { cause: error })
    }
    if (!ticket.successStatuses.includes(response.status)) {
      throw new DirectTransferFailed(false, `发布包直传被对象存储拒绝（HTTP ${response.status}${await errorDetail(response)}）`)
    }
    await response.arrayBuffer()
    return
  }
  const form = new FormData()
  for (const [name, value] of Object.entries(ticket.body.kind === 'multipart-form' ? ticket.body.fields : {})) form.append(name, value)
  form.append(ticket.body.kind === 'multipart-form' ? ticket.body.fileField : 'file', new Blob([bytes as unknown as BlobPart]), packageFileName)
  let response: Response
  try {
    response = await fetch(ticket.url, { method: 'POST', body: form, signal, redirect: 'error' })
  } catch (error) {
    if (signal?.aborted) throw new DirectTransferFailed(false, `发布包直传已取消：${abortReason(signal)}`, { cause: error })
    throw new DirectTransferFailed(true, '发布包直传对象存储失败（网络错误）', { cause: error })
  }
  if (!ticket.successStatuses.includes(response.status)) {
    throw new DirectTransferFailed(false, `发布包直传被对象存储拒绝（HTTP ${response.status}${await errorDetail(response)}）`)
  }
  await response.arrayBuffer()
}

const abortReason = (signal: AbortSignal): string => signal.reason instanceof Error ? signal.reason.message : '上传已取消'
