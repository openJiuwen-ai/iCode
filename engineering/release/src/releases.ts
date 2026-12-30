// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const sha256 = (value: NodeJS.ArrayBufferView) => createHash('sha256').update(value).digest('hex')
export const releasePayload = (componentId: string, version: string, digest: string) => Buffer.from(`${componentId}\n${version}\n${digest}`)

export function signRelease(privateKey: string, componentId: string, version: string, digest: string): string {
  return sign(null, releasePayload(componentId, version, digest), privateKey).toString('base64')
}

export function verifyRelease(publicKey: string, componentId: string, version: string, digest: string, signature: string): boolean {
  return verify(null, releasePayload(componentId, version, digest), publicKey, Buffer.from(signature, 'base64'))
}

export async function ensureDemoReleaseKeys(privateFile: string, publicFile: string): Promise<{ privateKey: string; publicKey: string }> {
  try {
    return { privateKey: await readFile(privateFile, 'utf8'), publicKey: await readFile(publicFile, 'utf8') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const pair = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    await mkdir(dirname(privateFile), { recursive: true })
    await writeFile(privateFile, pair.privateKey, { mode: 0o600 })
    await writeFile(publicFile, pair.publicKey, { mode: 0o644 })
    return { privateKey: pair.privateKey, publicKey: pair.publicKey }
  }
}

export function isCoreBundleFile(path: string): boolean {
  return /^core\/bundles\/[a-z0-9][a-z0-9-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(path)
}
