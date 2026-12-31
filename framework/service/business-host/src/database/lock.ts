// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PgHealth {
  ok: boolean
  checkedAt: string
  error?: string
}

export interface HostDatabaseLockHolder {
  pid: number
  database: string | null
  applicationName: string | null
  clientAddr: string | null
  backendStart: string | null
}

export class HostDatabaseLockError extends Error {
  readonly code = 'HOST_DATABASE_LOCK_HELD'
  constructor(message: string, readonly database: string, readonly holder?: HostDatabaseLockHolder) {
    super(message)
    this.name = 'HostDatabaseLockError'
  }
}

export interface HostDatabaseLock {
  readonly database: string
  readonly pid: number
  readonly held: boolean
  readonly lostError: Error | undefined
  release(): Promise<void>
}
