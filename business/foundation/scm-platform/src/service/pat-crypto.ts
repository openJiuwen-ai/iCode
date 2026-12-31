// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { isValidVaultKeyId } from '@icode-teams/plugin-sdk/foundation/connection-vault'

export const DEFAULT_LEGACY_KEY_ID = 'legacy:env'

export function legacyConnectorKeyId(connectorId: string): string {
  return `legacy:${connectorId}`
}

export interface ScmTokenKeyConfig {
  tokenEncryptionKey?: string
  keyId?: string
  keysById?: Readonly<Record<string, string>>
}

const missingKey = (): never => { throw Object.assign(new Error('PAT encryption is not configured'), { status: 503 }) }

export function resolveKeyMaterial(keyConfig: ScmTokenKeyConfig, requestedKeyId?: string): { keyId: string; secret: string } {
  if (requestedKeyId !== undefined) {
    if (!isValidVaultKeyId(requestedKeyId)) {
      throw Object.assign(new Error(`invalid vault key id: ${requestedKeyId}`), { status: 400 })
    }
    if (keyConfig.keysById && Object.hasOwn(keyConfig.keysById, requestedKeyId)) {
      const secret = keyConfig.keysById[requestedKeyId]
      if (secret) return { keyId: requestedKeyId, secret }
    }
    if (keyConfig.tokenEncryptionKey && (requestedKeyId === keyConfig.keyId || requestedKeyId === DEFAULT_LEGACY_KEY_ID)) {
      return { keyId: requestedKeyId, secret: keyConfig.tokenEncryptionKey }
    }
    throw new Error(`unknown vault key id: ${requestedKeyId}`)
  }
  const activeKeyId = keyConfig.keyId ?? DEFAULT_LEGACY_KEY_ID
  if (keyConfig.keysById && Object.hasOwn(keyConfig.keysById, activeKeyId)) {
    const secret = keyConfig.keysById[activeKeyId]
    if (secret) return { keyId: activeKeyId, secret }
  }
  if (keyConfig.tokenEncryptionKey) {
    return { keyId: activeKeyId, secret: keyConfig.tokenEncryptionKey }
  }
  return missingKey()
}

const encryptionKey = (keyConfig: ScmTokenKeyConfig, keyId?: string): { keyId: string; key: Buffer } => {
  const material = resolveKeyMaterial(keyConfig, keyId)
  return { keyId: material.keyId, key: createHash('sha256').update(material.secret).digest() }
}

export function encryptPatWithKeyId(keyConfig: ScmTokenKeyConfig, pat: string, requestedKeyId?: string): { ciphertext: string; keyId: string } {
  const { keyId, key } = encryptionKey(keyConfig, requestedKeyId)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(pat, 'utf8'), cipher.final()])
  const ciphertext = [iv, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join(':')
  return { ciphertext, keyId }
}

export function encryptPat(keyConfig: ScmTokenKeyConfig, pat: string, requestedKeyId?: string): string {
  return encryptPatWithKeyId(keyConfig, pat, requestedKeyId).ciphertext
}

export function decryptPat(keyConfig: ScmTokenKeyConfig, ciphertext: string, keyId?: string): string {
  const parts = ciphertext.split(':')
  if (parts.length !== 3) throw new Error('invalid PAT ciphertext')
  const [iv, tag, data] = parts.map(part => Buffer.from(part, 'base64url'))
  const { key } = encryptionKey(keyConfig, keyId)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('failed to decrypt PAT (token encryption key may have changed)')
  }
}

export function hmacDigest(keyConfig: ScmTokenKeyConfig, canonicalPayload: string, keyId?: string): string {
  const { secret } = resolveKeyMaterial(keyConfig, keyId)
  return createHmac('sha256', secret).update(canonicalPayload, 'utf8').digest('hex')
}
