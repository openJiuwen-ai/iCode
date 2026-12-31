// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import {
  collectLayeredPluginManifests,
  collectSdkSources,
  type LayeredPluginManifest,
} from '../../../architecture/layered-architecture-guards.js'
import { collectResponsibilitySources } from '../../../architecture/source-boundaries.js'
import {
  analyzeSdkContractSurface,
  auditSdkSubpathConsumers,
  buildSdkContractBaseline,
  diffSdkContractAgainstBaseline,
  loadInternalPackagesPolicy,
  loadSdkContractBaseline,
  loadSdkContractPolicy,
  resolveSdkSubpathsFromSources,
  type InternalPackagesPolicy,
  type SdkContractPolicy,
} from '../../../architecture/sdk-contract-guards.js'

const projectRoot = resolve(import.meta.dirname, '../../../..')

function syntheticManifests(): LayeredPluginManifest[] {
  return [
    {
      path: 'business/foundation/core-identity/manifest.json',
      area: 'foundation',
      pluginId: 'core-identity',
      raw: {
        id: 'core-identity',
        client: { id: 'core-identity', hostApi: '5', dependencies: [] },
        service: { componentId: 'core-identity-server', hostApi: 'server-v5', dependencies: [] },
      },
    },
    {
      path: 'business/foundation/core-agent/manifest.json',
      area: 'foundation',
      pluginId: 'core-agent',
      raw: {
        id: 'core-agent',
        client: {
          id: 'core-agent',
          hostApi: '5',
          extensions: { defines: [{ point: 'agent.adapter', version: 1 }] },
          dependencies: [],
        },
      },
    },
    {
      path: 'business/domain/agent-adapter-nebula/manifest.json',
      area: 'domain',
      pluginId: 'agent-adapter-nebula',
      raw: {
        id: 'agent-adapter-nebula',
        client: {
          id: 'agent-adapter-nebula',
          hostApi: '5',
          extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'nebula' }] },
          dependencies: [],
        },
      },
    },
    {
      path: 'business/domain/agent-adapter-orion/manifest.json',
      area: 'domain',
      pluginId: 'agent-adapter-orion',
      raw: {
        id: 'agent-adapter-orion',
        client: {
          id: 'agent-adapter-orion',
          hostApi: '5',
          extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'orion' }] },
          dependencies: [],
        },
      },
    },
    {
      path: 'business/domain/acme-billing/manifest.json',
      area: 'domain',
      pluginId: 'acme-billing',
      raw: {
        id: 'acme-billing',
        client: { id: 'acme-billing', hostApi: '5', dependencies: [] },
        service: { componentId: 'acme-billing-server', hostApi: 'server-v5', dependencies: [] },
      },
    },
  ]
}

function syntheticPolicy(): SdkContractPolicy {
  return {
    foundationOwners: {
      identity: ['core-identity'],
      'agent-runtime': ['core-agent'],
    },
    allowedUiPrimitives: [
      'packages/plugin-sdk/src/ui/index.ts',
      'packages/plugin-sdk/src/ui/path-input.tsx',
    ],
    maxThinFoundationRuntimeStatements: 12,
  }
}

function cleanSyntheticSdk(): Map<string, string> {
  return new Map([
    [
      'packages/plugin-sdk/package.json',
      JSON.stringify({
        name: '@icode-teams/plugin-sdk',
        exports: {
          './host': { types: './src/host/index.ts', default: './src/host/index.ts' },
          './foundation/identity': { types: './src/foundation/identity.ts', default: './src/foundation/identity.ts' },
          './foundation/agent-runtime': { types: './src/foundation/agent-runtime.ts', default: './src/foundation/agent-runtime.ts' },
          './node/file-lock': { types: './src/node/file-lock.ts', default: './src/node/file-lock.ts' },
          './ui': { types: './src/ui/index.ts', default: './src/ui/index.ts' },
        },
      }),
    ],
    ['packages/plugin-sdk/src/host/index.ts', "export * from '../../../../framework/shared/plugin-contracts/plugin-context.js'"],
    ['packages/plugin-sdk/src/foundation/identity.ts', "export * from '../../../../business/foundation/core-identity/src/contract.js'"],
    [
      'packages/plugin-sdk/src/foundation/agent-runtime.ts',
      [
        'export const AGENT_ADAPTER_POINT = "agent.adapter" as const',
        'export type AdapterId = string',
        'export interface AdapterCapability { readonly adapterId: AdapterId; readonly provider: string; readonly actions: readonly string[] }',
        'export function isAdapterCapability(value: unknown): value is AdapterCapability { return Boolean(value && typeof value === "object" && "adapterId" in value) }',
        'export const notFoundError = () => ({ status: 404, code: "connector-unavailable" })',
      ].join('\n'),
    ],
    ['packages/plugin-sdk/src/node/file-lock.ts', "export * from '../../../../framework/shared/file-lock/file-lock.js'"],
    ['packages/plugin-sdk/src/ui/index.ts', "export * from '../../../../framework/client/ui/src/contracts/ui.js'"],
  ])
}

caseTest('SDK contract guard accepts clean universal platform abstractions with zero false positives', {
  category: 'harness',
  reason: 'Verifies explicit exports, foundation-owned contracts, open provider/adapter types, thin framework re-exports and generic error codes pass cleanly.',
}, () => {
  const findings = analyzeSdkContractSurface({
    sdkSources: cleanSyntheticSdk(),
    manifests: syntheticManifests(),
    policy: syntheticPolicy(),
    internalPolicy: {
      packages: {
        '@icode-teams/internal-billing-ui': {
          dir: 'packages/internal-billing-ui',
          allowedConsumers: ['business/domain/acme-billing'],
          contractSubpaths: [],
        },
      },
    },
  })
  assert.deepEqual(findings, [])
})

caseTest('SDK contract guard catches unknown future domain implementations without any filename blacklist', {
  category: 'harness',
  reason: 'Verifies all structural AST and manifest ownership rules using purely synthetic domain and driver names.',
}, () => {
  const sdk = cleanSyntheticSdk()
  sdk.set(
    'packages/plugin-sdk/package.json',
    JSON.stringify({
      name: '@icode-teams/plugin-sdk',
      exports: {
        './host': './src/host/index.ts',
        './foundation/*': './src/foundation/*.ts',
        './foundation/agent-runtime/*': './src/foundation/agent-runtime/*.ts',
        './node/*': './src/node/*.ts',
        './ui': './src/ui/index.ts',
      },
    }),
  )
  sdk.set(
    'packages/plugin-sdk/src/foundation/acme-billing/contract.ts',
    'export interface InvoiceCatalog { invoiceId: string; totalCents: number }',
  )
  sdk.set(
    'packages/plugin-sdk/src/foundation/agent-runtime/nebula-model.ts',
    [
      "import { load } from 'js-yaml'",
      'export interface NebulaModelProfile { model: string }',
      'export const BUILTIN_DRIVERS = {',
      "  'agent-adapter-nebula': { label: 'Nebula' },",
      "  'agent-adapter-orion': { label: 'Orion' },",
      '}',
      'export function parseNebulaModel(raw: string, owner: { adapterId: string }) {',
      "  if (['nebula', 'orion'].includes(owner.adapterId)) return load(raw)",
      "  throw new Error('模型配置无效，请检查后重试')",
      '}',
    ].join('\n'),
  )
  sdk.set(
    'packages/plugin-sdk/src/foundation/identity-extra.ts',
    [
      "export interface PeerTransfer { provider: 'acme-git' | 'beta-git'; channel: 'acme-chat' | 'beta-chat'; componentId: 'acme-billing-server'; externalPeer: 'unknown-vertical-server' }",
      'export async function lockBilling(tx: { dialect: string; query(sql: string): Promise<void> }) {',
      "  if (tx.dialect === 'postgres') await tx.query(\"SELECT pg_advisory_xact_lock_shared(hashtext('billing'))\")",
      "  if (tx.dialect === 'mysql') await tx.query('SELECT id FROM billing__lock WHERE id=1 FOR SHARE')",
      '}',
    ].join('\n'),
  )
  sdk.set(
    'packages/plugin-sdk/src/node/custom-runner.ts',
    [
      'export function runCustomTool(arg: string): string {',
      '  const trimmed = arg.trim()',
      '  return trimmed.toUpperCase()',
      '}',
    ].join('\n'),
  )
  sdk.set(
    'packages/plugin-sdk/src/ui/billing/panel.tsx',
    [
      'export function mountBillingPanel(container: HTMLElement) {',
      "  const box = container.ownerDocument.createElement('div')",
      '  container.replaceChildren(box)',
      '}',
    ].join('\n'),
  )

  const internalPolicy: InternalPackagesPolicy = {
    packages: {
      '@icode-teams/internal-agent-shared': {
        dir: 'packages/internal-agent-shared',
        allowedConsumers: ['business/domain/agent-adapter-nebula', 'business/foundation/core-agent'],
        contractSubpaths: [],
      },
    },
  }

  const findings = analyzeSdkContractSurface({
    sdkSources: sdk,
    manifests: syntheticManifests(),
    policy: syntheticPolicy(),
    internalPolicy,
  })

  const hasRule = (file: string, rule: string) => findings.some(item => item.file === file && item.rule === rule)

  assert.ok(findings.some(item => item.rule === 'wildcard-export' && item.subject === './foundation/*'))
  assert.ok(findings.some(item => item.rule === 'wildcard-exposed-subpath' && item.subject === './foundation/agent-runtime/nebula-model'))
  assert.ok(hasRule('packages/plugin-sdk/src/foundation/acme-billing/contract.ts', 'unowned-foundation-module'))
  assert.ok(hasRule('packages/plugin-sdk/src/foundation/acme-billing/contract.ts', 'domain-identity-leak'))
  assert.ok(hasRule('packages/plugin-sdk/src/foundation/agent-runtime/nebula-model.ts', 'domain-identity-leak'))
  assert.ok(hasRule('packages/plugin-sdk/src/foundation/agent-runtime/nebula-model.ts', 'closed-extensible-contract'))
  assert.ok(hasRule('packages/plugin-sdk/src/foundation/agent-runtime/nebula-model.ts', 'non-thin-runtime-implementation'))
  assert.ok(hasRule('packages/plugin-sdk/src/foundation/agent-runtime/nebula-model.ts', 'user-facing-prose'))
  assert.ok(hasRule('packages/plugin-sdk/src/foundation/identity-extra.ts', 'closed-extensible-contract'))
  assert.ok(hasRule('packages/plugin-sdk/src/foundation/identity-extra.ts', 'database-sql-leak'))
  assert.ok(
    findings.some(
      item => item.file === 'packages/plugin-sdk/src/foundation/identity-extra.ts'
        && item.rule === 'domain-identity-leak'
        && item.subject === 'unknown-vertical-server',
    ),
  )
  assert.ok(hasRule('packages/plugin-sdk/src/node/custom-runner.ts', 'non-thin-runtime-implementation'))
  assert.ok(hasRule('packages/plugin-sdk/src/ui/billing/panel.tsx', 'unapproved-ui-module'))
  assert.ok(hasRule('packages/plugin-sdk/src/ui/billing/panel.tsx', 'imperative-dom-implementation'))
  assert.ok(findings.some(item => item.rule === 'foundation-internal-backdoor' && item.subject.includes('business/foundation/core-agent')))
})

caseTest('SDK contract guard blocks adversarial evasion patterns for future proprietary leaks', {
  category: 'harness',
  reason: 'Verifies resistance against indirect aliases, enums, switch dialects, interpolated SQL, large const tables, mutable singletons, env/URL leaks, unowned state refs and private foundation imports.',
}, () => {
  const sdk = cleanSyntheticSdk()
  sdk.set(
    'packages/plugin-sdk/src/foundation/agent-runtime.ts',
    [
      "import type { UiStateRef, UiContributionPoint } from '../../../../framework/client/ui/src/contracts/ui-state.js'",
      "export { secretHelper } from '../../../../business/foundation/core-agent/src/service/internal.js'",
      "export const sprintState: UiStateRef<unknown, unknown> = { id: 'sprint-planner.selection', version: 1 }",
      "export const sprintPoint: UiContributionPoint<unknown> = { id: 'sprint-planner.cards', version: 1 }",
      "type VendorSet = 'jira' | 'linear' | 'zentao'",
      'export interface SyncTarget { provider: VendorSet; channel?: "slack" | "teams" | undefined }',
      "export enum ExternalVendor { Jira = 'jira', Linear = 'linear' }",
      "export type ToolRegistryMap = Record<'jira' | 'linear', { url: string }>",
      'const handlers = new Map<string, () => void>()',
      'let activeHandler: string | undefined',
      "export const CORP_API = 'https://internal.corp.example.com/v1'",
      'export const envFlag = () => process.env.SECRET_BIZ_FLAG === "1"',
      'export async function lockRow(tx: { dialect: string; query(sql: string): Promise<void> }, tbl: string) {',
      '  switch (tx.dialect) {',
      "    case 'postgres': await tx.query('select id from secret_table where id = 1'); break",
      '  }',
      '  await tx.query(`UPDATE ${tbl} SET locked = 1 WHERE id = 1`)',
      '  handlers.set(tbl, () => { activeHandler = tbl })',
      '}',
      "const VER = '1.0'",
      'export const LARGE_PLAYBOOK_TABLE = {',
      ...Array.from({ length: 30 }, (_, i) => `  step_${i}: { ver: VER, title: 'Step ${i}' },`),
      '} as const',
    ].join('\n'),
  )

  const findings = analyzeSdkContractSurface({
    sdkSources: sdk,
    manifests: syntheticManifests(),
    policy: syntheticPolicy(),
  })

  assert.ok(findings.some(item => item.rule === 'domain-identity-leak' && item.subject === 'sprint-planner.selection'))
  assert.ok(findings.some(item => item.rule === 'domain-identity-leak' && item.subject === 'sprint-planner.cards'))
  assert.ok(findings.some(item => item.rule === 'closed-extensible-contract' && item.subject.includes("provider: 'jira' | 'linear' | 'zentao'")))
  assert.ok(findings.some(item => item.rule === 'closed-extensible-contract' && item.subject.includes("channel: 'slack' | 'teams'")))
  assert.ok(findings.some(item => item.rule === 'closed-extensible-contract' && item.subject.includes('ExternalVendor')))
  assert.ok(findings.some(item => item.rule === 'closed-extensible-contract' && item.subject.includes('ToolRegistryMap')))
  assert.ok(findings.some(item => item.rule === 'database-sql-leak' && item.subject.includes("case 'postgres'")))
  assert.ok(findings.some(item => item.rule === 'database-sql-leak' && item.subject.includes('UPDATE $expr SET')))
  assert.ok(findings.some(item => item.rule === 'non-thin-runtime-implementation' && item.subject === 'handlers'))
  assert.ok(findings.some(item => item.rule === 'non-thin-runtime-implementation' && item.subject === 'activeHandler'))
  assert.ok(findings.some(item => item.rule === 'non-thin-runtime-implementation' && item.subject === 'process.env'))
  assert.ok(findings.some(item => item.rule === 'non-thin-runtime-implementation' && item.subject.includes('https://internal.corp.example.com')))
  assert.ok(findings.some(item => item.rule === 'non-thin-runtime-implementation' && item.subject.includes('core-agent/src/service/internal.ts')))
})

caseTest('SDK contract guard permits legitimate future platform evolutions without false positives', {
  category: 'harness',
  reason: 'Verifies normal English error wording, common-word driver plugin names, abstract protocol enums, new foundation/host/node/UI primitives and local Sets produce zero false positives.',
}, () => {
  const manifests: LayeredPluginManifest[] = [
    ...syntheticManifests(),
    {
      path: 'business/foundation/audit-trail/manifest.json',
      area: 'foundation',
      pluginId: 'audit-trail',
      raw: { id: 'audit-trail', service: { componentId: 'audit-trail-server', hostApi: 'server-v5' } },
    },
    {
      path: 'business/domain/agent-adapter-code/manifest.json',
      area: 'domain',
      pluginId: 'agent-adapter-code',
      raw: {
        id: 'agent-adapter-code',
        client: { id: 'agent-adapter-code', hostApi: '5', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'code' }] } },
      },
    },
    {
      path: 'business/domain/connector-file/manifest.json',
      area: 'domain',
      pluginId: 'connector-file',
      raw: {
        id: 'connector-file',
        service: { componentId: 'connector-file-server', hostApi: 'server-v5', extensions: { implements: [{ point: 'connection.connector', version: 1, id: 'file' }] } },
      },
    },
  ]

  const policy: SdkContractPolicy = {
    foundationOwners: {
      ...syntheticPolicy().foundationOwners,
      'audit-trail': ['audit-trail'],
    },
    allowedUiPrimitives: [
      ...syntheticPolicy().allowedUiPrimitives,
      'packages/plugin-sdk/src/ui/empty-state.tsx',
    ],
    maxThinFoundationRuntimeStatements: 12,
  }

  const sdk = cleanSyntheticSdk()
  sdk.set(
    'packages/plugin-sdk/package.json',
    JSON.stringify({
      name: '@icode-teams/plugin-sdk',
      exports: {
        './host': { types: './src/host/index.ts', default: './src/host/index.ts' },
        './host/runtime-provider': { types: './src/host/runtime-provider.ts', default: './src/host/runtime-provider.ts' },
        './foundation/identity': { types: './src/foundation/identity.ts', default: './src/foundation/identity.ts' },
        './foundation/audit-trail': { types: './src/foundation/audit-trail.ts', default: './src/foundation/audit-trail.ts' },
        './foundation/agent-runtime': { types: './src/foundation/agent-runtime.ts', default: './src/foundation/agent-runtime.ts' },
        './foundation/agent-runtime/hook-code': { types: './src/foundation/agent-runtime/hook-code.ts', default: './src/foundation/agent-runtime/hook-code.ts' },
        './node/file-lock': { types: './src/node/file-lock.ts', default: './src/node/file-lock.ts' },
        './node/safe-zip': { types: './src/node/safe-zip.ts', default: './src/node/safe-zip.ts' },
        './ui': { types: './src/ui/index.ts', default: './src/ui/index.ts' },
        './ui/empty-state': { types: './src/ui/empty-state.tsx', default: './src/ui/empty-state.tsx' },
      },
    }),
  )
  sdk.set('packages/plugin-sdk/src/host/runtime-provider.ts', "export * from '../../../../framework/shared/plugin-contracts/runtime-provider.js'")
  sdk.set('packages/plugin-sdk/src/foundation/audit-trail.ts', "export * from '../../../../business/foundation/audit-trail/src/contract.js'")
  sdk.set('packages/plugin-sdk/src/node/safe-zip.ts', "export * from '../../../../framework/shared/archive/safe-zip.js'")
  sdk.set(
    'packages/plugin-sdk/src/foundation/agent-runtime/hook-code.ts',
    [
      "import type { UiStateRef } from '../../../../framework/client/ui/src/contracts/ui-state.js'",
      "export type HookErrorCode = string",
      "export interface FileDescriptor { path: string }",
      "export type LifecycleState = 'pending' | 'running' | 'completed' | 'failed'",
      "export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'",
      "export interface NotificationEvent { channel: 'toast' | 'banner' | 'badge'; provider: 'host' | 'plugin'; executionTarget?: 'local' | 'remote' | (string & {}) }",
      "export const identitySelection: UiStateRef<unknown, unknown> = { id: 'core-identity.selection', version: 1 }",
      "export const AUDIT_SERVER = 'audit-trail-server' as const",
      "export const VALID_MODES: ReadonlySet<string> = new Set(['local', 'remote'])",
      'export function validateTarget(path: string, readOnly: boolean, ids: readonly string[]): string[] {',
      "  if (!path) throw new Error('Please select a file from the workspace')",
      "  if (readOnly) throw new Error('Cannot delete from read-only resource')",
      "  if (path.startsWith('!')) throw new Error('Unable to update field set by policy')",
      '  return [...new Set(ids)]',
      '}',
    ].join('\n'),
  )
  sdk.set(
    'packages/plugin-sdk/src/ui/empty-state.tsx',
    [
      "import { Empty } from 'antd'",
      "export function PlatformEmptyState({ label = '暂无数据' }: { label?: string }) { return <Empty description={label} /> }",
    ].join('\n'),
  )

  const findings = analyzeSdkContractSurface({ sdkSources: sdk, manifests, policy })
  assert.deepEqual(findings, [])
})

caseTest('SDK contract ratchet blocks silent wildcard additions, runtime bloat inside debt files, and stale baselines', {
  category: 'harness',
  reason: 'Guarantees monotonic debt reduction: neither new wildcard subpaths nor extra runtime statements in baselined files can slip through.',
}, () => {
  const sdk = cleanSyntheticSdk()
  sdk.set(
    'packages/plugin-sdk/package.json',
    JSON.stringify({
      name: '@icode-teams/plugin-sdk',
      exports: {
        './host': './src/host/index.ts',
        './foundation/identity': './src/foundation/identity.ts',
        './foundation/agent-runtime/*': './src/foundation/agent-runtime/*.ts',
        './node/file-lock': './src/node/file-lock.ts',
        './ui': './src/ui/index.ts',
      },
    }),
  )
  const heavyBody = Array.from({ length: 16 }, (_, idx) => `const v${idx} = input + ${idx}`).join('\n  ')
  sdk.set(
    'packages/plugin-sdk/src/foundation/agent-runtime/legacy-helper.ts',
    `export function heavy(input: number): number {\n  ${heavyBody}\n  return v0\n}`,
  )

  const manifests = syntheticManifests()
  const policy = syntheticPolicy()
  const initialFindings = analyzeSdkContractSurface({ sdkSources: sdk, manifests, policy })
  const baseline = buildSdkContractBaseline(initialFindings, sdk)
  assert.deepEqual(diffSdkContractAgainstBaseline(initialFindings, baseline, sdk), {
    regressions: [],
    staleBaselineEntries: [],
  })

  const withSilentPureType = new Map(sdk)
  withSilentPureType.set(
    'packages/plugin-sdk/src/foundation/agent-runtime/silent-addition.ts',
    'export interface SilentFeature { flag: boolean }',
  )
  const silentDiff = diffSdkContractAgainstBaseline(
    analyzeSdkContractSurface({ sdkSources: withSilentPureType, manifests, policy }),
    baseline,
    withSilentPureType,
  )
  assert.ok(silentDiff.regressions.some(msg => msg.includes('silent-addition')))

  const withExtraStatement = new Map(sdk)
  withExtraStatement.set(
    'packages/plugin-sdk/src/foundation/agent-runtime/legacy-helper.ts',
    `export function heavy(input: number): number {\n  ${heavyBody}\n  const extra = input + 99\n  return v0 + extra\n}`,
  )
  const bloatDiff = diffSdkContractAgainstBaseline(
    analyzeSdkContractSurface({ sdkSources: withExtraStatement, manifests, policy }),
    baseline,
    withExtraStatement,
  )
  assert.ok(bloatDiff.regressions.some(msg => msg.includes('runtime-budget') && msg.includes('exceeds ceiling')))

  const withShrunkDebt = new Map(sdk)
  withShrunkDebt.set(
    'packages/plugin-sdk/src/foundation/agent-runtime/legacy-helper.ts',
    'export function heavy(input: number): number {\n  return input + 1\n}',
  )
  const shrunkDiff = diffSdkContractAgainstBaseline(
    analyzeSdkContractSurface({ sdkSources: withShrunkDebt, manifests, policy }),
    baseline,
    withShrunkDebt,
  )
  assert.equal(shrunkDiff.regressions.length, 0)
  assert.ok(shrunkDiff.staleBaselineEntries.length > 0)
})

caseTest('SDK consumer-scope auditor classifies unused, single-consumer, main-only and cross-repo subpaths', {
  category: 'harness',
  reason: 'Provides deterministic multi-repo consumer classification to spot SDK subpaths that belong in a single plugin or internal package.',
}, () => {
  const subpaths = resolveSdkSubpathsFromSources(cleanSyntheticSdk())
  const mainSources = new Map([
    ['business/domain/acme-billing/src/client/a.ts', "import '@icode-teams/plugin-sdk/host'; import '@icode-teams/plugin-sdk/foundation/identity'; import '@icode-teams/plugin-sdk/ui'"],
    ['business/domain/agent-adapter-nebula/src/client/b.ts', "import '@icode-teams/plugin-sdk/host'; import '@icode-teams/plugin-sdk/foundation/identity'"],
    ['business/foundation/core-agent/src/client/c.ts', "import '@icode-teams/plugin-sdk/foundation/agent-runtime'"],
  ])
  const externalSources = new Map([
    ['business/domain/ext-plugin/src/client/e.ts', "import '@icode-teams/plugin-sdk/host'"],
  ])

  const report = auditSdkSubpathConsumers('@icode-teams/plugin-sdk', subpaths, mainSources, externalSources)
  const bySubpath = new Map(report.map(item => [item.subpath, item]))
  assert.equal(bySubpath.get('./host')?.classification, 'cross-repo')
  assert.equal(bySubpath.get('./foundation/identity')?.classification, 'main-only')
  assert.equal(bySubpath.get('./foundation/agent-runtime')?.classification, 'single-consumer')
  assert.equal(bySubpath.get('./ui')?.classification, 'single-consumer')
  assert.equal(bySubpath.get('./node/file-lock')?.classification, 'unused')
})

caseTest('Third-party thin SDK framework/sdk passes contract purity guard with zero violations', {
  category: 'harness',
  reason: 'Uses framework/sdk as the live gold-standard control group confirming zero false positives on pure universal platform contracts.',
}, async () => {
  const [manifests, policy] = await Promise.all([
    collectLayeredPluginManifests(projectRoot),
    loadSdkContractPolicy(projectRoot),
  ])
  const fwSdkSources = new Map<string, string>()
  fwSdkSources.set('framework/sdk/package.json', await readFile(resolve(projectRoot, 'framework/sdk/package.json'), 'utf8'))
  const srcEntries = await readdir(resolve(projectRoot, 'framework/sdk/src'))
  for (const name of srcEntries.sort()) {
    if (!name.endsWith('.ts')) continue
    fwSdkSources.set(`framework/sdk/src/${name}`, await readFile(resolve(projectRoot, 'framework/sdk/src', name), 'utf8'))
  }

  const findings = analyzeSdkContractSurface({
    sdkSources: fwSdkSources,
    manifests,
    policy: {
      foundationOwners: policy.foundationOwners,
      allowedUiPrimitives: ['framework/sdk/src/ui.ts'],
      maxThinFoundationRuntimeStatements: policy.maxThinFoundationRuntimeStatements,
    },
    sdkRootPrefix: 'framework/sdk/',
  })
  assert.deepEqual(findings, [])
})

caseTest('SDK contract guard penetrates thin foundation re-exports and blocks violations hidden in foundation contracts', {
  category: 'harness',
  reason: 'Verifies that moving proprietary code behind a thin re-export in business/foundation/*/contracts/ cannot bypass domain leak, prose, SQL, external parser, or closed-whitelist guards.',
}, () => {
  const sdk = cleanSyntheticSdk()
  sdk.set(
    'packages/plugin-sdk/package.json',
    JSON.stringify({
      name: '@icode-teams/plugin-sdk',
      exports: {
        './host': { types: './src/host/index.ts', default: './src/host/index.ts' },
        './foundation/identity': { types: './src/foundation/identity.ts', default: './src/foundation/identity.ts' },
        './foundation/agent-runtime': { types: './src/foundation/agent-runtime.ts', default: './src/foundation/agent-runtime.ts' },
        './foundation/agent-runtime/sneaky': { types: './src/foundation/agent-runtime/sneaky.ts', default: './src/foundation/agent-runtime/sneaky.ts' },
        './node/file-lock': { types: './src/node/file-lock.ts', default: './src/node/file-lock.ts' },
        './ui': { types: './src/ui/index.ts', default: './src/ui/index.ts' },
      },
    }),
  )
  sdk.set(
    'packages/plugin-sdk/src/foundation/agent-runtime/sneaky.ts',
    "export * from '../../../../../business/foundation/core-agent/contracts/sneaky.js'\n",
  )

  const cleanReexported = new Map<string, string>([
    [
      'business/foundation/core-identity/src/contract.ts',
      [
        'export interface IdentityRecord { subject: string }',
        'export function checkedIdentity(raw: unknown): IdentityRecord {',
        "  if (!raw || typeof raw !== 'object') throw new Error('Invalid identity payload')",
        '  const rec = raw as Record<string, unknown>',
        "  if (typeof rec.subject !== 'string' || !rec.subject.trim()) throw new Error('Missing subject')",
        '  const parts = rec.subject.split(":")',
        '  if (parts.length > 4) throw new Error("Too many segments")',
        '  const normalized = rec.subject.trim()',
        '  const length = normalized.length',
        '  if (length > 128) throw new Error("Subject too long")',
        '  const hasSpace = normalized.includes(" ")',
        '  if (hasSpace) throw new Error("Invalid whitespace")',
        '  const hasNull = normalized.includes("\\0")',
        '  if (hasNull) throw new Error("Invalid null byte")',
        '  return { subject: normalized }',
        '}',
      ].join('\n'),
    ],
    [
      'business/foundation/core-agent/contracts/sneaky.ts',
      "export interface AgentRef { id: string }\nexport function isValidAgentRef(v: unknown): v is AgentRef { return Boolean(v && typeof v === 'object') }\n",
    ],
  ])

  const cleanFindings = analyzeSdkContractSurface({
    sdkSources: sdk,
    reexportedSources: cleanReexported,
    manifests: syntheticManifests(),
    policy: syntheticPolicy(),
  })
  assert.deepEqual(cleanFindings, [])

  const dirtyReexported = new Map(cleanReexported)
  dirtyReexported.set(
    'business/foundation/core-agent/contracts/sneaky.ts',
    [
      "import { parse } from 'js-yaml'",
      "export type BadAdapterId = 'nebula' | 'orion'",
      "export const SNEAKY_TARGET = 'agent-adapter-nebula'",
      "export const SNEAKY_SQL = 'SELECT id FROM sneaky_table FOR UPDATE'",
      "export function parseSneaky(text: string) { if (!text) throw new Error('配置格式错误'); return parse(text) }",
    ].join('\n'),
  )

  const dirtyFindings = analyzeSdkContractSurface({
    sdkSources: sdk,
    reexportedSources: dirtyReexported,
    manifests: syntheticManifests(),
    policy: syntheticPolicy(),
  })
  const rules = new Set(dirtyFindings.map(item => item.rule))
  assert.ok(rules.has('non-thin-runtime-implementation'), 'must catch external parser hidden in re-exported foundation contract')
  assert.ok(rules.has('closed-extensible-contract'), 'must catch closed extensible union hidden in re-exported foundation contract')
  assert.ok(rules.has('domain-identity-leak'), 'must catch domain identity hidden in re-exported foundation contract')
  assert.ok(rules.has('database-sql-leak'), 'must catch SQL hidden in re-exported foundation contract')
  assert.ok(rules.has('user-facing-prose'), 'must catch CJK prose hidden in re-exported foundation contract')
})

caseTest('Workspace @icode-teams/plugin-sdk contract ratchet has zero regressions and zero stale baseline entries', {
  category: 'harness',
  reason: 'Enforces strict monotonic containment of all remaining SDK proprietary debt and blocks any new proprietary business code from entering plugin-sdk.',
}, async () => {
  const [manifests, sdkSources, reexportedSources, policy, internalPolicy, baseline] = await Promise.all([
    collectLayeredPluginManifests(projectRoot),
    collectSdkSources(projectRoot),
    collectResponsibilitySources(projectRoot),
    loadSdkContractPolicy(projectRoot),
    loadInternalPackagesPolicy(projectRoot),
    loadSdkContractBaseline(projectRoot),
  ])

  const findings = analyzeSdkContractSurface({
    sdkSources,
    reexportedSources,
    manifests,
    policy,
    internalPolicy,
  })
  const { regressions, staleBaselineEntries } = diffSdkContractAgainstBaseline(findings, baseline, sdkSources)

  assert.deepEqual(regressions, [], `SDK contract purity regressions:\n${regressions.join('\n')}`)
  assert.deepEqual(staleBaselineEntries, [], `Stale SDK contract baseline entries:\n${staleBaselineEntries.join('\n')}`)
})
