// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginObjectStorage } from '@icode-teams/plugin-sdk/host/object-storage'
import type { UserAvatar } from '../contract.js'

const maximumBytes = 2 * 1024 * 1024
const key = (digest: string) => `avatars/sha256/${digest}`
export async function readAvatar(storage: PluginObjectStorage, avatar: UserAvatar, signal: AbortSignal): Promise<Uint8Array> {
  const access = await storage.createDownloadAccess({ key: key(avatar.digest), expiresInSeconds: 30 }, { signal })
  const response = await fetch(access.url, { method: access.method, headers: access.headers, signal, redirect: 'error' })
  if (!access.successStatuses.includes(response.status) || !response.body) throw new Error('avatar download failed')
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maximumBytes || size > avatar.size) { await reader.cancel(); throw new Error('avatar exceeds its committed size') }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = Buffer.concat(chunks)
  if (bytes.length !== avatar.size || response.headers.get('content-type') !== avatar.contentType || createHash('sha256').update(bytes).digest('hex') !== avatar.digest) throw new Error('avatar bytes differ from the committed reference')
  return bytes
}
export async function storeAvatar(storage: PluginObjectStorage, avatar: UserAvatar, bytes: Uint8Array, signal: AbortSignal): Promise<boolean> {
  const previous = await storage.stat({ key: key(avatar.digest) }, { signal })
  if (previous.found) {
    if (previous.sizeBytes !== avatar.size || previous.contentType !== avatar.contentType) throw new Error('avatar object metadata conflicts with the upload')
    await readAvatar(storage, avatar, signal)
    return false
  }
  const access = await storage.createUploadAccess({ key: key(avatar.digest), sizeBytes: bytes.byteLength, contentType: avatar.contentType, expiresInSeconds: 30 }, { signal })
  let body: BodyInit
  if (access.body.kind === 'raw') body = new Uint8Array(bytes)
  else {
    const form = new FormData()
    for (const [name, value] of Object.entries(access.body.fields)) form.set(name, value)
    form.set(access.body.fileField, new Blob([new Uint8Array(bytes)], { type: avatar.contentType }), 'avatar')
    body = form
  }
  const response = await fetch(access.url, { method: access.method, headers: access.headers, body, signal, redirect: 'error' })
  await response.body?.cancel()
  if (!access.successStatuses.includes(response.status)) throw new Error('avatar upload failed')
  await readAvatar(storage, avatar, signal)
  return true
}

export function waitForAvatar<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new Error('avatar operation exceeded its time budget'))
    signal.addEventListener('abort', aborted, { once: true })
    pending.then(value => { signal.removeEventListener('abort', aborted); resolve(value) }, error => { signal.removeEventListener('abort', aborted); reject(error) })
  })
}

export function checkAvatarQuota(users: readonly { id: string; avatar?: UserAvatar }[], userId: string, next: UserAvatar): void {
  const objects = new Map<string, number>()
  for (const user of users) {
    const avatar = user.id === userId ? next : user.avatar
    if (avatar) objects.set(avatar.digest, avatar.size)
  }
  const bytes = [...objects.values()].reduce((sum, size) => sum + size, 0)
  if (bytes > 64 * 1024 * 1024 || objects.size > 10000) throw Object.assign(new Error('account avatar active-object quota is exhausted'), { status: 413 })
}
