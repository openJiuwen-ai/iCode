// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Pool } from 'pg'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packEnterpriseConnectionsService } from '../../../domain/enterprise-connections/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { packedScmPlatformArtifact } from './scm-platform-artifact.js'
import { startFakeScmGitHub } from './fake-github.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'

export interface Booted {
  app: Awaited<ReturnType<typeof createBusinessHost>>
  admin: Pool
  data: Pool
  github: Awaited<ReturnType<typeof startFakeScmGitHub>>
  call: (component: string, input: unknown, token?: string) => Promise<{ status: number; body: any }>
  ok: (component: string, input: unknown, token?: string) => Promise<any>
  install: () => Promise<void>
  applyArtifact: (id: string, version: string, bytes: Buffer) => Promise<void>
  close: () => Promise<void>
}

export async function boot(options: { root: string; githubKey: string; codehubKey: string; gitcodeKey?: string; gitcodeApiBase?: string; records: TelemetryRecord[] }): Promise<Booted> {
  const github = await startFakeScmGitHub()
  const databaseName = 'ent_' + randomUUID().replaceAll('-', '')
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  await admin.query(`CREATE DATABASE "${databaseName}"`)
  const pgUrl = new URL(testPgOptions().url)
  pgUrl.pathname = '/' + databaseName
  const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  const app = await createBusinessHost({
    dataDir: options.root, token: 'management', callToken: 'enterprise-scm-host', publicKey: keys.publicKey,
    authorizerComponentId: 'account-access-server', pg: { url: pgUrl.href, maxConnections: 8 },
    githubApp: { apiBase: github.url, tokenEncryptionKey: options.githubKey },
    codehubApp: { tokenEncryptionKey: options.codehubKey, allowedHosts: ['127.0.0.1'], allowLoopbackInstance: true },
    ...(options.gitcodeKey ? { gitcodeApp: { tokenEncryptionKey: options.gitcodeKey, ...(options.gitcodeApiBase ? { apiBase: options.gitcodeApiBase } : {}) } } : {}),
    backgroundJobs: { batchTimeoutMs: 8_000, leaseMs: 16_000, pollIntervalMs: 100 },
    recordTelemetry: record => options.records.push(record),
  })
  const call = async (component: string, input: unknown, token?: string) => {
    const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
    traceHeaders(headers)
    const r = await fetch(`${app.url}/business/${component}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
    return { status: r.status, body: await r.json() as any }
  }
  const ok = async (component: string, input: unknown, token?: string) => {
    const r = await call(component, input, token)
    if (r.status !== 200) throw Object.assign(new Error(`${component}: ${JSON.stringify(r.body)}`), { status: r.status, body: r.body })
    return r.body
  }
  const applyArtifact = async (id: string, version: string, bytes: Buffer) => {
    const artifact = JSON.parse(bytes.toString()) as { dependencies?: unknown; hostApi: string }
    const release = { componentId: id, version, dependencies: artifact.dependencies, hostApi: artifact.hostApi, publisher: 'test', type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(keys.privateKey, id, version, sha256(bytes)) }
    const r = await fetch(app.url + '/components/apply', { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
    if (r.status !== 200) throw new Error(`${id}: ${await r.text()}`)
  }
  const data = new Pool({ connectionString: pgUrl.href, max: 1 })
  data.on('error', () => undefined)
  const install = async () => {
    await applyArtifact('scm-platform-server', '0.2.8', await packedScmPlatformArtifact('0.2.8'))
    for (const [id, pack, version] of [
      ['account-access-server', packAccountService, '4.0.15'], ['team-groups-server', packTeamGroupsService, '2.0.4'],
      ['project-management-server', packProjectManagementService, '1.2.0'],
      ['data-platform-server', packDataPlatformServer, '1.2.0'], ['enterprise-connections-server', packEnterpriseConnectionsService, '2.0.4'],
      ['collaboration-workflow-server', packCollaborationWorkflowService, '1.2.0'], ['team-collaboration-server', packTeamCollaborationService, '1.2.0'],
    ] as const) {
      const file = join(options.root, id + '.json')
      await (pack as (version: string, file: string) => Promise<unknown>)(version, file)
      await applyArtifact(id, version, await readFile(file))
    }
  }
  return {
    app, admin, data, github, call, ok, install, applyArtifact,
    close: async () => {
      await app.close()
      await github.close()
      await data.end()
      await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`)
      await admin.end()
    },
  }
}
