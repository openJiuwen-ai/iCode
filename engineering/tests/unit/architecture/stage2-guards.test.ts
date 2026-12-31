// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import { checkExternalPluginFiles } from '../../../architecture/external-plugin-guard.js'
import { deploymentHardcodingViolations } from '../../../architecture/stage2-deployment-guards.js'
import { collectResponsibilitySources } from '../../../architecture/source-boundaries.js'

const projectRoot = resolve(import.meta.dirname, '../../../..')

caseTest('Guard 6: external plugin checker accepts clean SDK-based plugins and rejects violations', {
  category: 'harness',
  reason: 'Verifies external plugin static gates covering manifest, SDK imports, style tokens, AST whitelists, pg/fetch/DOM bans, and third-party prefix/privilege limits.',
}, () => {
  const cleanManifest = {
    id: 'acme-widget',
    client: {
      id: 'acme-widget',
      version: '1.0.0',
      hostApi: '5',
      uiApi: '10',
      business: 'client.js',
      contract: 'contract.js',
      ui: 'ui.js',
      startup: 'optional',
      pluginScope: { layer: 'business', id: 'acme-widget' },
    },
    service: {
      componentId: 'acme-widget-server',
      featureId: 'acme-widget',
      version: '1.0.0',
      hostApi: 'server-v5',
      entry: 'service.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id: 'acme-widget' },
    },
  }
  const cleanFiles = new Map([
    ['src/client/index.ts', "import type { PluginContext } from '@icode-teams/plugin-sdk/host'; export function init(ctx: PluginContext) { return ctx }"],
    ['src/client/ui/view.tsx', "import { Button } from 'antd'; export function View({ obs }: any) { return <Button onClick={() => obs.tracedFetch('/api/ping')} style={{ color: 'var(--ui-color-text)' }}>Go</Button> }"],
    ['src/service/index.ts', "import type { ServerPluginConfig } from '@icode-teams/plugin-sdk/host'; export async function init(cfg: ServerPluginConfig) { return cfg.database }"],
  ])
  const cleanResult = checkExternalPluginFiles(cleanManifest, cleanFiles, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(cleanResult.ok, true, JSON.stringify(cleanResult.violations))
  for (const callee of ['require', '(require)', '(require as NodeRequire)!']) {
    const check = (name: string) => checkExternalPluginFiles(cleanManifest,
      new Map([...cleanFiles, ['src/service/load.ts', `${callee}('${name}' as const)`]]),
      { sourceKind: 'third-party', prefix: 'acme-' })
    assert.equal(check('@icode-teams/plugin-sdk/node').ok, true)
    assert.ok(check('pg').violations.some(item => item.rule === 'forbidden-pg'), callee)
  }

  const badManifest = {
    id: 'unprefixed-widget',
    client: {
      id: 'unprefixed-widget',
      version: '1.0.0',
      hostApi: '6',
      business: 'client.js',
      contract: 'contract.js',
      startup: 'required',
      sourceKind: 'teams',
      hostOnlyActions: ['secret.admin'],
      pluginScope: { layer: 'business', id: 'unprefixed-widget' },
    },
  }
  const badFiles = new Map([
    ['src/client/index.ts', "import { x } from '../../../framework/shared/plugin-contracts/calls.js'; export const y = x"],
    ['src/client/ui/view.tsx', "export function Bad() { document.body.innerHTML = 'x'; fetch('/api/bad'); const c = '#ff00aa'; return c }"],
    ['src/client/route.ts', "export function pick(item: { adapterId: string }) { return ['alpha', 'beta'].includes(item.adapterId) }"],
    ['src/service/db.ts', "import { Pool } from 'pg'; export const pool = new Pool()"],
  ])
  const badResult = checkExternalPluginFiles(badManifest, badFiles, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(badResult.ok, false)
  const rules = new Set(badResult.violations.map(item => item.rule))
  assert.ok(rules.has('third-party-boundary'), `expected third-party-boundary in ${JSON.stringify(badResult.violations)}`)
  assert.ok(rules.has('sdk-import'), `expected sdk-import in ${JSON.stringify(badResult.violations)}`)
  assert.ok(rules.has('style-token'), `expected style-token in ${JSON.stringify(badResult.violations)}`)
  assert.ok(rules.has('whitelist-policy'), `expected whitelist-policy in ${JSON.stringify(badResult.violations)}`)
  assert.ok(rules.has('forbidden-pg'), `expected forbidden-pg in ${JSON.stringify(badResult.violations)}`)
  assert.ok(rules.has('forbidden-fetch'), `expected forbidden-fetch in ${JSON.stringify(badResult.violations)}`)
  assert.ok(rules.has('forbidden-dom'), `expected forbidden-dom in ${JSON.stringify(badResult.violations)}`)

  const privilegedClientFields: Array<[string, unknown]> = [
    ['hostOnlyActions', ['secret.op']],
    ['hostIdentity', { contractVersion: 1, statusAction: 's', contentCredentialAction: 'c', marketCredentialAction: 'm', identityMutationActions: ['l'] }],
    ['remoteDelegation', { contractVersion: 1, channel: 'account' }],
    ['remoteDelegatedActions', ['plan']],
    ['tools', []],
    ['hostDispatch', true],
    ['cliScopeResolver', { action: 'resolve', contractVersion: 1, commands: [] }],
    ['clientInstall', { default: true, capabilities: ['agents'] }],
  ]
  for (const [field, value] of privilegedClientFields) {
    const res = checkExternalPluginFiles({
      ...cleanManifest,
      client: { ...cleanManifest.client, [field]: value },
    }, cleanFiles, { sourceKind: 'third-party', prefix: 'acme-' })
    assert.equal(res.ok, false, `expected client ${field} to be rejected for third-party`)
    assert.ok(res.violations.some(v => v.rule === 'third-party-boundary'), `expected third-party-boundary for client ${field}`)
  }

  const privilegedServiceFields: Array<[string, unknown]> = [
    ['apiTokenDelegations', [{ targetComponentId: 'team-groups-server', actions: ['membership.resolve'] }]],
    ['github', { webhook: false, patEncryption: true }],
    ['scm', { providers: { github: { webhook: false, patEncryption: true } } }],
    ['credentialIdentity', true],
    ['backgroundJobs', { startAction: 'a.start', statusAction: 'a.status', cancelAction: 'a.cancel', retryAction: 'a.retry' }],
    ['initializationActions', ['init.run']],
    ['objectStorage', { bucket: 'default', maxObjectBytes: 1024, maxAccessTtlSeconds: 60, permissions: ['download'] }],
    ['contentStream', { resolveAction: 'content.resolve' }],
    ['tools', []],
  ]
  for (const [field, value] of privilegedServiceFields) {
    const res = checkExternalPluginFiles({
      ...cleanManifest,
      service: { ...cleanManifest.service, [field]: value },
    }, cleanFiles, { sourceKind: 'third-party', prefix: 'acme-' })
    assert.equal(res.ok, false, `expected service ${field} to be rejected for third-party`)
    assert.ok(res.violations.some(v => v.rule === 'third-party-boundary'), `expected third-party-boundary for service ${field}`)
  }

  const badSchema = checkExternalPluginFiles({
    ...cleanManifest,
    service: { ...cleanManifest.service, database: { schema: 'project_blueprint' } },
  }, cleanFiles, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(badSchema.ok, false)
  assert.ok(badSchema.violations.some(v => v.rule === 'third-party-boundary' && v.message.includes('database.schema')))

  const goodSchema = checkExternalPluginFiles({
    ...cleanManifest,
    service: { ...cleanManifest.service, database: { schema: 'acme_widget' } },
  }, cleanFiles, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(goodSchema.ok, true, JSON.stringify(goodSchema.violations))

  const badTokenScope = checkExternalPluginFiles({
    ...cleanManifest,
    service: {
      ...cleanManifest.service,
      apiTokenScopes: [{ id: 'tasks:read', label: 'Spoof', description: 'Spoof official scope', actions: ['acme.list'] }],
    },
  }, cleanFiles, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(badTokenScope.ok, false)
  assert.ok(badTokenScope.violations.some(v => v.rule === 'third-party-boundary'))

  const goodTokenScope = checkExternalPluginFiles({
    ...cleanManifest,
    service: {
      ...cleanManifest.service,
      apiTokenScopes: [{ id: 'acme:read', label: 'Acme Read', description: 'Read acme data', actions: ['acme.list'] }],
    },
  }, cleanFiles, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(goodTokenScope.ok, true, JSON.stringify(goodTokenScope.violations))

  for (const badExt of [
    { defines: [{ point: 'agent.adapter', version: 1 }] },
    { defines: [{ point: 'other.custom', version: 1 }] },
    { implements: [{ point: 'workspace.role-capabilities', version: 1, id: 'acme-role' }] },
    { implements: [{ point: 'connection.connector', version: 1, id: 'github' }] },
  ]) {
    const extRes = checkExternalPluginFiles({
      ...cleanManifest,
      service: { ...cleanManifest.service, extensions: badExt },
    }, cleanFiles, { sourceKind: 'third-party', prefix: 'acme-' })
    assert.equal(extRes.ok, false, `expected extensions ${JSON.stringify(badExt)} to fail`)
    assert.ok(extRes.violations.some(v => v.rule === 'third-party-boundary'))
  }
})

caseTest('Guard 7: deployment zero-business-hardcoding static guard catches forbidden patterns on synthetic fixtures', {
  category: 'harness',
  reason: 'Positive and negative synthetic fixtures verify banning business env whitelists, chrys bootstrap lock, requiredCompanionPlugins, and static pluginCatalog hard dependency.',
}, () => {
  const cleanSources = new Map([
    ['operations/applications/deployment/contracts/server-bootstrap.ts', "export const bootstrapComponentIds = ['account-access-server', 'auth-management-server', 'team-groups-server', 'agent-resources-server'] as const"],
    ['operations/applications/deployment/src/environment-plugins.ts', 'export function resolveEnvironmentPlugins(policy: unknown) { return policy }'],
    ['operations/applications/deployment/install/business/runtime-inputs.ts', "export const businessEnvironmentKeys = ['ICODE_METRICS_TOKEN', 'ICODE_PG_MAX_CONNECTIONS'] as const"],
    ['console/src/assembly/context.ts', 'export const ok = true'],
  ])
  assert.deepEqual(deploymentHardcodingViolations(cleanSources), [])

  const dirtySources = new Map([
    ['operations/applications/deployment/contracts/server-bootstrap.ts', "export const bootstrapComponentIds = ['account-access-server', 'chrys-release-catalog-server'] as const"],
    ['operations/applications/src/admin/server-feature-lifecycle.ts', "export const locked = ['account-access-server', 'chrys-release-catalog-server']"],
    ['console/src/routes/chrys-lock.ts', "export const pinned = 'chrys-release-catalog-server'"],
    ['operations/applications/deployment/src/environment-plugins.ts', "import { pluginCatalog } from '../../../../engineering/release/contracts/plugin-catalog.generated.js'; const requiredCompanionPlugins = {}; void pluginCatalog; void requiredCompanionPlugins"],
    ['operations/applications/deployment/src/runtime/plugin-selection.ts', "import { pluginCatalog } from '../../../../../engineering/release/contracts/plugin-catalog.generated.js'; void pluginCatalog"],
    ['operations/applications/deployment/install/business/runtime-inputs.ts', "export const businessEnvironmentKeys = ['ICODE_FEISHU_APP_ID', 'ICODE_GITHUB_TOKEN_KEY', 'ICODE_CHRYS_ARCHIVE_ORIGIN'] as const"],
    ['console/src/routes/bad.ts', "export const k = 'ICODE_CODEHUB_TOKEN_KEY'"],
  ])
  const violations = deploymentHardcodingViolations(dirtySources)
  assert.ok(violations.some(v => v.includes('server-bootstrap.ts') && v.includes('chrys-release-catalog-server')))
  assert.ok(violations.some(v => v.includes('server-feature-lifecycle.ts') && v.includes('chrys-release-catalog-server')))
  assert.ok(violations.some(v => v.includes('chrys-lock.ts') && v.includes('chrys-release-catalog-server')))
  assert.ok(violations.some(v => v.includes('requiredCompanionPlugins')))
  assert.ok(violations.some(v => v.includes('plugin-catalog.generated')))
  assert.ok(violations.some(v => v.includes('ICODE_FEISHU_APP_ID')))
  assert.ok(violations.some(v => v.includes('ICODE_CODEHUB_TOKEN_KEY')))
})

caseTest('Guard 7 workspace check: operations/ and console/ contain zero business hardcoding', {
  category: 'harness',
  reason: 'Enforces Stage 2 Guard 7 across real workspace operations/ and console/ sources.',
}, async () => {
  const sources = await collectResponsibilitySources(projectRoot)
  const violations = deploymentHardcodingViolations(sources)
  assert.deepEqual(violations, [], `Guard 7 violations:\n${violations.join('\n')}`)
})
