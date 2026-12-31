// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { ObjectStoragePermission } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { signedDataAccessRelease } from '../data-access/harness.js'
import { packServerCached, type ServerComponentId } from './boundary-components.js'

export async function createIsolatedDatabase(): Promise<{ pgUrl: string; drop(): Promise<void> }> {
  const databaseName = `dp_fs_e2e_${randomBytes(6).toString('hex')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`)
  } catch (error) {
    await admin.end()
    throw error
  }
  const url = new URL(testPgOptions().url)
  url.pathname = `/${databaseName}`
  return {
    pgUrl: url.href,
    drop: async () => {
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
      } finally {
        await admin.end()
      }
    },
  }
}

interface EnvBackup {
  restore(): void
}

export function saveEnv(keys: readonly string[]): EnvBackup {
  const snapshot = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  return {
    restore: () => {
      for (const [key, value] of Object.entries(snapshot)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    },
  }
}

export function objectBindings(components: readonly ServerComponentId[]) {
  return Object.fromEntries(components.map(componentId => {
    const permissions: ObjectStoragePermission[] = componentId === 'account-access-server'
      ? ['upload', 'download', 'stat', 'delete']
      : ['upload', 'download', 'stat']
    return [
      componentId,
      componentId === 'account-access-server'
        ? { store: 'local', permissions, maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 }
        : componentId === 'data-platform-server'
          ? { store: 'local', permissions, maxUploadBytes: 256 * 1024 * 1024, maxAccessTtlSeconds: 300 }
          : { store: 'local', permissions, maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 },
    ]
  }))
}

export async function applyServerComponents(
  hostUrl: string,
  managementToken: string,
  components: readonly ServerComponentId[],
  check?: { equal(actual: number, expected: number, message: string): void },
) {
  for (const componentId of components) {
    const { version, bytes, dependencies } = await packServerCached(componentId)
    const release = signedDataAccessRelease(componentId, version, bytes, dependencies)
    const response = await fetch(`${hostUrl}/components/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${managementToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ release, artifact: bytes.toString('base64') }),
    })
    const message = `${componentId}: ${response.status} ${await response.text()}`
    if (check) check.equal(response.status, 200, message)
    else if (response.status !== 200) throw new Error(message)
  }
}

export async function closeBoundaryResources(...steps: Array<() => unknown>) {
  const errors: unknown[] = []
  for (const step of steps) {
    try { await step() } catch (error) { errors.push(error) }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'boundary harness cleanup failed')
}
