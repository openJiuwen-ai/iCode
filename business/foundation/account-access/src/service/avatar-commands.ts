// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { BusinessPrincipal } from '@icode-teams/plugin-sdk/host'
import type { PluginObjectStorage } from '@icode-teams/plugin-sdk/host/object-storage'
import type { AccountServerCommand, UserAvatar } from '../contract.js'
import { readAvatar, waitForAvatar } from './avatar-storage.js'

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const text = (value: unknown, max: number): string => {
  if (typeof value !== 'string' || !value || value.length > max) return fail(400, 'invalid account field')
  return value
}
export const avatarMaxBytes = 2 * 1024 * 1024

function imageFamily(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return undefined
}

export function createAvatarQueue() {
  let writes = Promise.resolve()
  return async <T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const preceding = writes
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    writes = preceding.then(() => gate)
    try { await waitForAvatar(preceding, signal); return await work(signal) }
    finally { release() }
  }
}

export function createAvatarCommands(options: {
  snapshot: (signal: AbortSignal) => Promise<{ users: readonly { id: string; avatar?: UserAvatar }[] }>
  queue: ReturnType<typeof createAvatarQueue>
  storage?: PluginObjectStorage
  save: (userId: string, avatar: UserAvatar, bytes: Uint8Array, signal: AbortSignal) => Promise<unknown>
}) {
  return async (input: Extract<AccountServerCommand, { action: 'avatar-get' | 'avatar-image' | 'avatar-upload' }>, principal?: BusinessPrincipal) => {
    if (!principal) return fail(401, 'business identity is required')
    const signal = AbortSignal.timeout(6000)
    const state = await options.snapshot(signal)
    const subject = principal.subject
    const user = state.users.find(user => user.id === subject)
    if (!user) return fail(401, 'invalid business identity')
    if (input.action === 'avatar-get') return user.avatar ?? null
    const storage = options.storage
    if (!storage) return fail(503, 'avatar storage is not configured on this Service')
    if (input.action === 'avatar-image') {
      return options.queue(signal, async signal => {
        const avatar = (await options.snapshot(signal)).users.find(item => item.id === subject)?.avatar
        if (!avatar) return null
        const bytes = await readAvatar(storage, avatar, signal)
        return { digest: avatar.digest, contentType: avatar.contentType, bytesBase64: Buffer.from(bytes).toString('base64') }
      })
    }
    if (input.action === 'avatar-upload') {
      const encoded = input.bytesBase64
      if (typeof encoded !== 'string' || !encoded || encoded.length > Math.ceil(avatarMaxBytes / 3) * 4 + 4) return fail(400, 'invalid avatar payload')
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.toString('base64') !== encoded) return fail(400, 'avatar payload must be base64')
      if (bytes.byteLength <= 0 || bytes.byteLength > avatarMaxBytes) return fail(400, `avatar size must be a positive number of bytes up to ${avatarMaxBytes}`)
      const declaredType = text(input.contentType, 255)
      if (/[\r\n]/.test(declaredType)) return fail(400, 'invalid avatar content type')
      const sniffed = imageFamily(bytes)
      if (!sniffed) return fail(422, 'avatar bytes are not a supported image (png, jpeg, gif or webp)')
      if (sniffed !== declaredType) return fail(422, `avatar content type ${declaredType} does not match the uploaded ${sniffed} bytes`)
      const digestValue = createHash('sha256').update(bytes).digest('hex')
      return options.save(user.id, { digest: digestValue, contentType: sniffed, size: bytes.byteLength, updatedAt: new Date().toISOString() }, new Uint8Array(bytes), signal)
    }
  }
}
