// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { createBusinessHost, type BusinessHost } from './server.js'
import { requireServiceDatabase } from '../database/pg-config.js'
import { objectStorageConfigFromEnvironment, objectStorageTransferOriginFromEnvironment } from '../object-storage/config.js'
import { installShutdownHandlers } from '../../../../shared/shutdown/shutdown-signals.js'
import { parseCodehubAllowedHosts } from '../../../../shared/scm/contract.js'
import { assertSideloadAllowed, parseSideloadArgs } from '../../../../shared/plugin-sideload/sideload.js'

const root = process.env.ICODE_BUSINESS_DATA ?? '/var/lib/icode-teams/business'
const githubApp = process.env.ICODE_GITHUB_TOKEN_KEY
  ? { tokenEncryptionKey: process.env.ICODE_GITHUB_TOKEN_KEY, ...(process.env.ICODE_GITHUB_WEBHOOK_SECRET ? { webhookSecret: process.env.ICODE_GITHUB_WEBHOOK_SECRET } : {}) }
  : undefined
const codehubTokenKey = process.env.ICODE_CODEHUB_TOKEN_KEY?.trim()
const codehubAllowedHostsRaw = process.env.ICODE_CODEHUB_ALLOWED_HOSTS?.trim()
if (Boolean(codehubTokenKey) !== Boolean(codehubAllowedHostsRaw)) {
  throw new Error('ICODE_CODEHUB_TOKEN_KEY and ICODE_CODEHUB_ALLOWED_HOSTS are an explicit pair: set both to enable CodeHub enterprise connections, or neither')
}
const codehubAllowedHosts = codehubTokenKey ? parseCodehubAllowedHosts(codehubAllowedHostsRaw) : []
if (codehubTokenKey && codehubAllowedHosts.length === 0) {
  throw new Error('ICODE_CODEHUB_ALLOWED_HOSTS must contain at least one valid host entry when CodeHub is enabled')
}
const codehubApp = codehubTokenKey
  ? { tokenEncryptionKey: process.env.ICODE_CODEHUB_TOKEN_KEY!, allowedHosts: codehubAllowedHosts }
  : undefined
const gitcodeTokenKey = process.env.ICODE_GITCODE_TOKEN_KEY?.trim()
const gitcodeApp = gitcodeTokenKey
  ? { tokenEncryptionKey: process.env.ICODE_GITCODE_TOKEN_KEY! }
  : undefined
const pluginIdPattern = /^[a-z][a-z0-9-]{0,127}$/
const secretKeyPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])

async function readPluginSecretsFile(file: string | undefined): Promise<Record<string, Record<string, string>> | undefined> {
  const trimmed = file?.trim()
  if (!trimmed) return undefined
  const raw = JSON.parse(await readFile(trimmed, 'utf8')) as unknown
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('ICODE_PLUGIN_SECRETS_FILE must contain a JSON object')
  const result: Record<string, Record<string, string>> = {}
  for (const [pluginId, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (forbiddenKeys.has(pluginId) || !pluginIdPattern.test(pluginId)) throw new Error(`invalid plugin ID in ICODE_PLUGIN_SECRETS_FILE: ${pluginId}`)
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error(`invalid secrets map in ICODE_PLUGIN_SECRETS_FILE: ${pluginId}`)
    const normalized: Record<string, string> = {}
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      if (forbiddenKeys.has(key) || !secretKeyPattern.test(key)) throw new Error(`invalid secret key in ICODE_PLUGIN_SECRETS_FILE: ${pluginId}.${key}`)
      if (typeof value !== 'string' || !value || /[\r\n\0]/.test(value)) throw new Error(`invalid secret value in ICODE_PLUGIN_SECRETS_FILE: ${pluginId}.${key}`)
      normalized[key] = value
    }
    result[pluginId] = normalized
  }
  return result
}

const pluginSecrets = await readPluginSecretsFile(process.env.ICODE_PLUGIN_SECRETS_FILE)
const sideloadDirs = parseSideloadArgs(process.argv.slice(2), process.env)
if (sideloadDirs.length) {
  assertSideloadAllowed(process.env)
}
const pg = await requireServiceDatabase(process.env)
let app: BusinessHost | undefined
let exiting = false
const shutdown = (exitCode = 0) => {
  if (exiting) return
  exiting = true
  if (!app) { process.exit(exitCode); return }
  void app.close().then(() => process.exit(exitCode), error => {
    console.error('Service shutdown failed', error)
    process.exit(1)
  })
}
app = await createBusinessHost({
  host: process.env.ICODE_BUSINESS_HOST ?? '127.0.0.1',
  port: Number(process.env.ICODE_BUSINESS_PORT ?? 45840),
  dataDir: root,
  token: process.env.ICODE_BUSINESS_TOKEN ?? '',
  callToken: process.env.ICODE_BUSINESS_CALL_TOKEN ?? '',
  controlUrl: process.env.ICODE_CONTROL_URL,
  authorizerComponentId: process.env.ICODE_BUSINESS_AUTHORIZER,
  ...(process.env.ICODE_COMPONENT_VERSION && process.env.ICODE_COMPONENT_SHA256 ? { releaseIdentity: {
    version: process.env.ICODE_COMPONENT_VERSION,
    sha256: process.env.ICODE_COMPONENT_SHA256,
  } } : {}),
  pg,
  objectStorage: objectStorageConfigFromEnvironment(process.env),
  objectStorageTransferOrigin: objectStorageTransferOriginFromEnvironment(process.env),
  githubApp,
  codehubApp,
  gitcodeApp,
  ...(pluginSecrets ? { pluginSecrets } : {}),
  ...(sideloadDirs.length ? { sideloadDirs } : {}),
  ...(process.env.ICODE_PLUGIN_LIFECYCLE_TIMEOUT_MS ? { pluginLifecycleTimeoutMs: Number(process.env.ICODE_PLUGIN_LIFECYCLE_TIMEOUT_MS) } : {}),
  onDatabaseLockLost: error => {
    console.error('Service PostgreSQL exclusive host lock lost; shutting down for restart', error)
    queueMicrotask(() => shutdown(1))
  },
})

installShutdownHandlers(() => shutdown(0))
