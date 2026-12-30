// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PreviewRequest } from '../contracts/ui.js'

const prefix = '#file-preview='
const timeout = 10_000
const protocol = 'teams-preview-v1'
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('')
interface Transfer { request: PreviewRequest; run: boolean }

export function isPreviewWindow() {
  return location.hash.startsWith(prefix) || history.state?.filePreview === protocol
}

export function previewWindowKey() {
  const hash = location.hash
  if (!hash.startsWith(prefix)) return
  const key = hash.slice(prefix.length)
  history.replaceState({ filePreview: protocol }, '', '/')
  if (!/^[a-f0-9]{48}$/.test(key)) return
  return key
}

export function sendPreview(value: Transfer, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const key = nonce()
    const channel = new BroadcastChannel(protocol + ':' + key)
    let challenge: string | undefined
    const finish = (error?: Error) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      channel.close()
      if (error) reject(error)
      else resolve()
    }
    const abort = () => finish(new Error('预览已关闭'))
    const timer = setTimeout(() => finish(new Error('新窗口未响应，请检查浏览器弹窗权限')), timeout)
    signal.addEventListener('abort', abort, { once: true })
    channel.onmessage = ({ data }) => {
      if (data?.type === 'ready' && !challenge && typeof data.challenge === 'string' && /^[a-f0-9]{48}$/.test(data.challenge)) {
        challenge = data.challenge
        channel.postMessage({ type: 'offer', challenge, value })
      } else if (data?.type === 'received' && challenge && challenge === data.challenge) finish()
    }
    window.open('/' + prefix + key, '_blank', 'noopener,noreferrer')
  })
}

export function receivePreview(key: string) {
  return new Promise<Transfer>((resolve, reject) => {
    const channel = new BroadcastChannel(protocol + ':' + key)
    const challenge = nonce()
    const timer = setTimeout(() => { channel.close(); reject(new Error('预览已失效，请从文件入口重新打开')) }, timeout)
    channel.onmessage = ({ data }) => {
      if (data?.type !== 'offer' || data.challenge !== challenge) return
      clearTimeout(timer)
      channel.postMessage({ type: 'received', challenge })
      channel.close()
      resolve(data.value)
    }
    channel.postMessage({ type: 'ready', challenge })
  })
}
