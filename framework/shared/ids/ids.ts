// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'

export const id = () => randomUUID()
export const token = () => randomBytes(32).toString('base64url')

export function passwordHash(password: string, salt = randomBytes(16).toString('hex')): string {
  return `${salt}:${scryptSync(password, salt, 32).toString('hex')}`
}

export function passwordMatches(password: string, encoded: string): boolean {
  const [salt, expected] = encoded.split(':')
  if (!salt || !expected) return false
  const actual = scryptSync(password, salt, 32)
  const expectedBytes = Buffer.from(expected, 'hex')
  return actual.length === expectedBytes.length && timingSafeEqual(actual, expectedBytes)
}
