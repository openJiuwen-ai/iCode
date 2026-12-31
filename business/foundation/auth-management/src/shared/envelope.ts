// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants, createCipheriv, createDecipheriv, createHash, createPublicKey, privateDecrypt, publicEncrypt, randomBytes } from 'node:crypto'
import { ENVELOPE_ALG, checkedEncryptedEnvelope, sourceKey, type EncryptedEnvelope } from '../contract.js'

export interface TokenExchangePayload {
  account: string
  password: string
  sourceKey: string
  subject: string
  timestamp: number
  nonce: string
}

export class ExchangeKeyMismatchError extends Error {
  readonly code = 'exchange-key-mismatch' as const
  readonly status = 409
  constructor(message = 'exchange-key-mismatch: server encryption key has changed') { super(message) }
}

export function deriveKeyId(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('hex').slice(0, 16)
}

export function generateNonce(): string {
  return randomBytes(16).toString('base64url')
}

export function encryptEnvelope(publicKeyPem: string, keyId: string, payload: TokenExchangePayload): EncryptedEnvelope {
  const aesKey = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const encryptedKey = publicEncrypt({
    key: publicKeyPem,
    padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256',
  }, aesKey)
  return checkedEncryptedEnvelope({
    alg: ENVELOPE_ALG,
    keyId,
    encryptedKey: encryptedKey.toString('base64'),
    iv: iv.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64'),
  })
}

const decodeBase64 = (value: string, field: string): Buffer => {
  const buffer = Buffer.from(value, 'base64')
  if (buffer.toString('base64') !== value) throw new Error(`invalid envelope ${field}`)
  return buffer
}

export function decryptEnvelope(privateKeyPem: string, expectedKeyId: string, rawEnvelope: unknown): TokenExchangePayload {
  const envelope = checkedEncryptedEnvelope(rawEnvelope)
  if (envelope.keyId !== expectedKeyId) throw new ExchangeKeyMismatchError()
  const encryptedKey = decodeBase64(envelope.encryptedKey, 'encryptedKey')
  const iv = decodeBase64(envelope.iv, 'iv')
  const ciphertext = decodeBase64(envelope.ciphertext, 'ciphertext')
  const tag = decodeBase64(envelope.tag, 'tag')
  if (iv.length !== 12) throw new Error('invalid envelope iv length')
  if (tag.length !== 16) throw new Error('invalid envelope tag length')
  if (ciphertext.length === 0 || ciphertext.length > 8_192) throw new Error('invalid envelope ciphertext length')

  let aesKey: Buffer
  try {
    aesKey = privateDecrypt({
      key: privateKeyPem,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    }, encryptedKey)
  } catch {
    throw new Error('failed to decrypt envelope key')
  }
  if (aesKey.length !== 32) throw new Error('invalid envelope AES key length')

  let plaintext: string
  try {
    const decipher = createDecipheriv('aes-256-gcm', aesKey, iv)
    decipher.setAuthTag(tag)
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('failed to authenticate or decrypt envelope payload')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext)
  } catch {
    throw new Error('envelope payload is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid envelope payload')
  const record = parsed as Record<string, unknown>
  if (Object.keys(record).sort().join(',') !== 'account,nonce,password,sourceKey,subject,timestamp') throw new Error('invalid envelope payload fields')
  if (typeof record.account !== 'string' || !record.account.trim() || record.account.length > 128) throw new Error('invalid envelope account')
  if (typeof record.password !== 'string' || !record.password || record.password.length > 256) throw new Error('invalid envelope password')
  const key = sourceKey(record.sourceKey)
  if (typeof record.subject !== 'string' || !record.subject || record.subject.length > 128) throw new Error('invalid envelope subject')
  if (typeof record.timestamp !== 'number' || !Number.isInteger(record.timestamp) || record.timestamp <= 0) throw new Error('invalid envelope timestamp')
  if (typeof record.nonce !== 'string' || record.nonce.length < 16 || record.nonce.length > 128 || !/^[A-Za-z0-9._~+/=-]+$/.test(record.nonce)) throw new Error('invalid envelope nonce')
  return {
    account: record.account,
    password: record.password,
    sourceKey: key,
    subject: record.subject,
    timestamp: record.timestamp,
    nonce: record.nonce,
  }
}
