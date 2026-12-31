// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { deriveKeyId } from '../shared/envelope.js'

export interface ExchangeKeyPair {
  keyId: string
  privateKeyPem: string
  publicKeyPem: string
}

const KEY_FILE = 'exchange-rsa.pem'

function validatedPair(privateKeyPem: string): ExchangeKeyPair {
  const privateKey = createPrivateKey(privateKeyPem)
  if (privateKey.asymmetricKeyType !== 'rsa') throw new Error('exchange key must be an RSA private key')
  const details = privateKey.asymmetricKeyDetails
  if (!details?.modulusLength || details.modulusLength < 2048) throw new Error('exchange RSA key must be at least 2048 bits')
  const publicKeyPem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString()
  return { keyId: deriveKeyId(publicKeyPem), privateKeyPem, publicKeyPem }
}

export async function loadOrCreateExchangeKey(dataDir: string): Promise<ExchangeKeyPair> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, KEY_FILE)
  try {
    const pem = await readFile(file, 'utf8')
    return validatedPair(pem)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`exchange RSA key is unreadable or damaged: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(privateKey, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
  return validatedPair(privateKey)
}
