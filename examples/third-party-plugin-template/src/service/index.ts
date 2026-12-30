// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type {
  PluginContext,
  PluginDatabase,
  ServerPluginConfig,
} from '@icode-teams/plugin-sdk/host'
import {
  CONNECTION_CONNECTOR_EXTENSION_POINT,
  CONNECTION_CONNECTOR_SPI_VERSION,
  isValidConnectorId,
  type ConnectorAccessibleRepository,
  type ConnectorCapabilities,
  type ConnectorCurrentSource,
  type ConnectorDriver,
  type ConnectorPage,
  type ConnectorSourceSummary,
  type ConnectorSpiCommand,
} from '@icode-teams/plugin-sdk/foundation/connection-vault'
import type { AcmeConnectorStatus } from '../shared/contract.js'

export interface AcmePluginSettings {
  defaultInstance?: string
  allowedHosts?: string | readonly string[]
}

declare const BUNDLE_VERSION: string | undefined

export const version = typeof BUNDLE_VERSION === 'string' ? BUNDLE_VERSION : '0.1.0'

export interface AcmePluginSecrets {
  apiToken?: string
  webhookSecret?: string
  tokenKey?: string
}

export interface AcmeServerPluginConfig extends ServerPluginConfig {
  config?: AcmePluginSettings
  secrets?: AcmePluginSecrets
}

const DEFAULT_INSTANCE = 'https://forge.acme.example/api/v1'
const CONNECTOR_ID = 'acme-forge'

export async function ensureAcmeConnectorSchema(db: PluginDatabase): Promise<void> {
  await db.transaction(async tx => {
    await tx.query('CREATE SCHEMA IF NOT EXISTS acme_connector')
    await tx.query(`
      CREATE TABLE IF NOT EXISTS acme_connector.sync_checkpoints (
        repository_id text PRIMARY KEY,
        cursor text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `)
  })
}

function resolveValidatedRuntime(config: AcmeServerPluginConfig): {
  defaultInstance: string
  allowedHosts: readonly string[]
  tokenKey: string
} {
  const defaultInstance = config.config?.defaultInstance?.trim() || DEFAULT_INSTANCE
  const tokenKey = config.secrets?.tokenKey?.trim() || ''
  if (!tokenKey) {
    throw new Error('acme-connector requires plugins.secrets.acme-connector.tokenKey')
  }
  const rawAllowedHosts = config.config?.allowedHosts
  const allowedHosts = typeof rawAllowedHosts === 'string'
    ? rawAllowedHosts.split(',').map(host => host.trim()).filter(Boolean)
    : rawAllowedHosts ?? ['forge.acme.example']
  return { defaultInstance, allowedHosts, tokenKey }
}

export function createAcmeConnectorDriver(runtime: {
  defaultInstance: string
  allowedHosts: readonly string[]
  tokenKey: string
}): ConnectorDriver {
  if (!isValidConnectorId(CONNECTOR_ID)) {
    throw new Error(`invalid connector id: ${CONNECTOR_ID}`)
  }

  const requireToken = (token: string): string => {
    const trimmed = token.trim()
    if (!trimmed) {
      throw Object.assign(new Error('acme-forge-access-denied'), { status: 403 })
    }
    return createHash('sha256').update(`${runtime.tokenKey}:${trimmed}`).digest('hex').slice(0, 12)
  }

  const describe = (): ConnectorCapabilities => ({
    id: CONNECTOR_ID,
    name: 'Acme Forge',
    defaultInstance: runtime.defaultInstance,
    allowedHosts: runtime.allowedHosts,
    userConfigurableInstance: true,
    listRepositories: true,
    resolveRepository: true,
    listSources: true,
    syncSources: true,
    getSource: true,
  })

  return {
    id: CONNECTOR_ID,
    describe,
    async verifyCredential(input) {
      const digest = requireToken(input.token)
      const instance = input.instance?.trim() || runtime.defaultInstance
      return {
        instance,
        accountId: `acme-${digest}`,
        login: `acme-user-${digest.slice(0, 6)}`,
        checkedAt: new Date().toISOString(),
      }
    },
    async listRepositories(input): Promise<ConnectorPage<ConnectorAccessibleRepository>> {
      requireToken(input.token)
      return {
        items: [
          {
            repositoryId: 'acme-repo-1',
            instance: input.instance,
            fullName: 'acme/demo-service',
            url: `${input.instance.replace(/\/api\/v1$/, '')}/acme/demo-service`,
            private: true,
          },
        ],
      }
    },
    async resolveRepository(input): Promise<ConnectorAccessibleRepository> {
      requireToken(input.token)
      const fullName = input.configured.identity.replace(/^[^/]+\//, '')
      return {
        repositoryId: input.configured.external?.repositoryId || 'acme-repo-1',
        instance: input.instance,
        fullName,
        url: `${input.instance.replace(/\/api\/v1$/, '')}/${fullName}`,
        private: true,
      }
    },
    async listSources(input): Promise<ConnectorPage<ConnectorSourceSummary>> {
      requireToken(input.token)
      return {
        items: [
          {
            sourceRef: {
              provider: CONNECTOR_ID,
              instance: input.instance,
              repositoryId: input.repositoryId,
              kind: 'issue',
              number: 1,
            },
            externalVersion: '1',
            checkedAt: new Date().toISOString(),
            evidence: {
              title: 'Acme sample work item',
              url: `${input.instance.replace(/\/api\/v1$/, '')}/issues/1`,
              state: 'open',
              capture: 'issue-body',
            },
          },
        ],
      }
    },
    async getSource(input): Promise<ConnectorCurrentSource> {
      requireToken(input.token)
      return {
        sourceRef: input.sourceRef,
        externalVersion: '1',
        checkedAt: new Date().toISOString(),
        evidence: {
          title: `Acme item #${input.sourceRef.number}`,
          text: 'Synchronized through Acme Forge Connector SPI driver.',
          url: `${input.instance.replace(/\/api\/v1$/, '')}/issues/${input.sourceRef.number}`,
          state: 'open',
          capture: 'issue-body',
        },
      }
    },
  }
}

export async function createAcmeConnectorService(
  ctx: PluginContext,
  config: AcmeServerPluginConfig,
) {
  const runtime = resolveValidatedRuntime(config)
  if (config.database) {
    await ensureAcmeConnectorSchema(config.database)
  }
  const driver = createAcmeConnectorDriver(runtime)

  const handleCommand = async (input: ConnectorSpiCommand | { action: 'acme.health' }): Promise<unknown> => {
    switch (input.action) {
      case 'connector.describe':
        return driver.describe()
      case 'connector.verify':
        return await driver.verifyCredential(input)
      case 'connector.repositories.list':
        return await driver.listRepositories!(input)
      case 'connector.repository.resolve':
        return await driver.resolveRepository!(input)
      case 'connector.sources.list':
        return await driver.listSources!(input)
      case 'connector.source.get':
        return await driver.getSource!(input)
      case 'acme.health': {
        let checkpointCount = 0
        if (config.database) {
          const result = await config.database.query<{ total: string }>(
            'SELECT count(*)::text AS total FROM acme_connector.sync_checkpoints',
          )
          checkpointCount = Number(result.rows[0]?.total ?? 0)
        }
        const status: AcmeConnectorStatus = {
          connectorId: CONNECTOR_ID,
          instance: runtime.defaultInstance,
          configured: true,
          checkpointCount,
          checkedAt: new Date().toISOString(),
        }
        return status
      }
      default:
        throw Object.assign(new Error('unsupported acme-connector action'), { status: 400 })
    }
  }

  ctx.logger('acme-connector-server').info(
    `activated ${CONNECTOR_ID} for ${CONNECTION_CONNECTOR_EXTENSION_POINT}@v${CONNECTION_CONNECTOR_SPI_VERSION}`,
  )

  return { handleCommand }
}

export default async function acmeConnectorService(ctx: PluginContext, config: AcmeServerPluginConfig = {}) {
  const service = await createAcmeConnectorService(ctx, config)
  ctx.provide('acme-connector-server', {
    version,
    health: () => true,
    call: service.handleCommand,
  })
}
