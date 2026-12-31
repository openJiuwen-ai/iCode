// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, timingSafeEqual } from 'node:crypto'

export function checkedArchiveOrigin(value: string): string {
  const origin = new URL(value)
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/'
    || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname)))) throw new Error('artifact archive origin must be an HTTPS origin or local test origin')
  return origin.origin
}

export function checkedArchiveSigningKey(value: string): string {
  if (!/^[A-Za-z0-9_-]{43,}$/.test(value)) throw new Error('artifact archive signing key must be base64url and at least 256 bits')
  return value
}

export function checkedArtifactDownloadUrl(value: string): URL {
  const url = new URL(value)
  if (url.username || url.password || (url.protocol !== 'https:'
    && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) throw new Error('artifact URL must use HTTPS or loopback HTTP')
  return url
}

export function signedArchiveUrl(originValue: string, secretValue: string, path: string, now = Date.now()): string {
  const origin = checkedArchiveOrigin(originValue)
  const secret = checkedArchiveSigningKey(secretValue)
  if (!/^\/[A-Za-z0-9._/-]+$/.test(path) || path.includes('..') || path.includes('//')) throw new Error('invalid artifact archive path')
  const expires = Math.floor(now / 1000) + 5 * 60
  const signature = createHash('md5').update(`${expires}${path}${secret}`).digest('base64url')
  const url = new URL(path, origin)
  url.searchParams.set('expires', String(expires))
  url.searchParams.set('md5', signature)
  return url.href
}

export function verifyArchiveUrl(url: URL, secretValue: string, now = Date.now()): boolean {
  const expires = url.searchParams.get('expires') ?? '', signature = url.searchParams.get('md5') ?? ''
  if (!/^\d+$/.test(expires) || !/^[A-Za-z0-9_-]{22}$/.test(signature) || url.searchParams.getAll('expires').length !== 1 || url.searchParams.getAll('md5').length !== 1
    || Number(expires) < Math.floor(now / 1000)) return false
  const expected = createHash('md5').update(`${expires}${url.pathname}${checkedArchiveSigningKey(secretValue)}`).digest('base64url')
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
}

export function clientArchiveUrl(originValue: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid client artifact digest')
  return new URL(`/client-artifacts/sha256/${digest}`, checkedArchiveOrigin(originValue)).href
}
