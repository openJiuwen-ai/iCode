// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import {
  antiReworkSeamViolations,
  collectInternalPackageSources,
  collectLayeredPluginManifests,
  collectSdkSources,
  extensionSpiManifestViolations,
  foundationAndDomainManifestViolations,
  optionalDependencyGuardViolations,
  platformReverseImportViolations,
  pluginSdkImportViolations,
  pluginSdkPurityViolations,
  type LayeredPluginManifest,
} from '../../../architecture/layered-architecture-guards.js'
import { collectResponsibilitySources } from '../../../architecture/source-boundaries.js'
import { sdkNodeExportViolations } from '../../../architecture/sdk-node-exports.js'

const projectRoot = resolve(import.meta.dirname, '../../../..')

caseTest('Guard 1: three-layer manifest checker rejects foundation->domain/driver deps and cross-cluster domain required deps', {
  category: 'harness',
  reason: 'Positive and negative synthetic fixtures verify Foundation purity (including optional ban) and domain cross-cluster required dependency restrictions.',
}, () => {
  const validManifests: LayeredPluginManifest[] = [
    {
      path: 'business/foundation/core-auth/manifest.json',
      area: 'foundation',
      pluginId: 'core-auth',
      raw: {
        id: 'core-auth',
        client: { id: 'core-auth', hostApi: '5', dependencies: [] },
        service: { componentId: 'core-auth-server', hostApi: 'server-v5', dependencies: [] },
      },
    },
    {
      path: 'business/foundation/agent-runtime/manifest.json',
      area: 'foundation',
      pluginId: 'agent-runtime',
      raw: {
        id: 'agent-runtime',
        client: {
          id: 'agent-runtime',
          hostApi: '5',
          extensions: { defines: [{ point: 'agent.adapter', version: 1 }] },
          dependencies: [{ componentId: 'core-auth', range: '>=1.0.0 <2.0.0-0' }],
        },
      },
    },
    {
      path: 'business/domain/agent-adapter-alpha/manifest.json',
      area: 'domain',
      pluginId: 'agent-adapter-alpha',
      raw: {
        id: 'agent-adapter-alpha',
        deployment: 'optional',
        client: {
          id: 'agent-adapter-alpha',
          hostApi: '5',
          extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'alpha' }] },
          dependencies: [{ componentId: 'core-auth', range: '>=1.0.0 <2.0.0-0' }],
        },
      },
    },
    {
      path: 'business/domain/feature-a/manifest.json',
      area: 'domain',
      pluginId: 'feature-a',
      raw: {
        id: 'feature-a',
        client: {
          id: 'feature-a',
          hostApi: '5',
          dependencies: [
            { componentId: 'agent-runtime', range: '>=1.0.0 <2.0.0-0' },
            { componentId: 'feature-b', range: '>=1.0.0 <2.0.0-0', optional: true },
          ],
        },
      },
    },
    {
      path: 'business/domain/feature-b/manifest.json',
      area: 'domain',
      pluginId: 'feature-b',
      raw: {
        id: 'feature-b',
        client: { id: 'feature-b', hostApi: '5', dependencies: [] },
      },
    },
  ]

  assert.deepEqual(foundationAndDomainManifestViolations(validManifests), [])

  const foundationOptionalDriverViolation = foundationAndDomainManifestViolations([
    ...validManifests.filter(m => m.pluginId !== 'agent-runtime'),
    {
      path: 'business/foundation/agent-runtime/manifest.json',
      area: 'foundation',
      pluginId: 'agent-runtime',
      raw: {
        id: 'agent-runtime',
        client: {
          id: 'agent-runtime',
          hostApi: '5',
          dependencies: [{ componentId: 'agent-adapter-alpha', range: '>=1.0.0 <2.0.0-0', optional: true }],
        },
      },
    },
  ])
  assert.equal(foundationOptionalDriverViolation.length, 1)
  assert.match(foundationOptionalDriverViolation[0]!, /foundation plugin must not depend on domain or driver/)

  const foundationUnknownDriverViolation = foundationAndDomainManifestViolations([
    ...validManifests.filter(m => m.pluginId !== 'agent-runtime'),
    {
      path: 'business/foundation/agent-runtime/manifest.json',
      area: 'foundation',
      pluginId: 'agent-runtime',
      raw: {
        id: 'agent-runtime',
        client: {
          id: 'agent-runtime',
          hostApi: '5',
          dependencies: [
            { componentId: 'connector-external', range: '>=1.0.0 <2.0.0-0', optional: true },
            { componentId: 'external-domain-widget', range: '>=1.0.0 <2.0.0-0' },
            { componentId: 'client-core', range: '>=1.0.0 <2.0.0-0' },
          ],
        },
      },
    },
  ])
  assert.equal(foundationUnknownDriverViolation.length, 2)
  assert.ok(foundationUnknownDriverViolation.some(v => v.includes('connector-external')))
  assert.ok(foundationUnknownDriverViolation.some(v => v.includes('external-domain-widget')))

  const crossClusterRequiredViolation = foundationAndDomainManifestViolations([
    ...validManifests.filter(m => m.pluginId !== 'feature-a'),
    {
      path: 'business/domain/feature-a/manifest.json',
      area: 'domain',
      pluginId: 'feature-a',
      raw: {
        id: 'feature-a',
        client: {
          id: 'feature-a',
          hostApi: '5',
          dependencies: [{ componentId: 'feature-b', range: '>=1.0.0 <2.0.0-0' }],
        },
      },
    },
  ])
  assert.equal(crossClusterRequiredViolation.length, 1)
  assert.match(crossClusterRequiredViolation[0]!, /required cross-cluster dependency/)
})

caseTest('Guard 2: SPI declaration checker enforces defines/implements version matching and dependency inversion', {
  category: 'harness',
  reason: 'Positive and negative synthetic fixtures verify extension point version matching, duplicate detection, and forbidding core/business required dependencies on SPI implementers.',
}, () => {
  const hostManifest: LayeredPluginManifest = {
    path: 'business/foundation/connection-vault/manifest.json',
    area: 'foundation',
    pluginId: 'connection-vault',
    raw: {
      id: 'connection-vault',
      service: {
        componentId: 'connection-vault-server',
        hostApi: 'server-v5',
        extensions: { defines: [{ point: 'connection.connector', version: 1 }] },
        dependencies: [],
      },
    },
  }
  const driverManifest: LayeredPluginManifest = {
    path: 'business/domain/connector-forge/manifest.json',
    area: 'domain',
    pluginId: 'connector-forge',
    raw: {
      id: 'connector-forge',
      deployment: 'optional',
      service: {
        componentId: 'connector-forge-server',
        hostApi: 'server-v5',
        extensions: { implements: [{ point: 'connection.connector', version: 1, id: 'forge' }] },
        dependencies: [{ componentId: 'connection-vault-server', range: '>=1.0.0 <2.0.0-0' }],
      },
    },
  }

  assert.deepEqual(extensionSpiManifestViolations([hostManifest, driverManifest]), [])

  const mismatch = extensionSpiManifestViolations([
    hostManifest,
    {
      ...driverManifest,
      raw: {
        id: 'connector-forge',
        deployment: 'optional',
        service: {
          componentId: 'connector-forge-server',
          hostApi: 'server-v5',
          extensions: { implements: [{ point: 'connection.connector', version: 2, id: 'forge' }] },
          dependencies: [],
        },
      },
    },
  ])
  assert.equal(mismatch.length, 1)
  assert.match(mismatch[0]!, /version mismatch/)

  const invertedDep = extensionSpiManifestViolations([
    {
      ...hostManifest,
      raw: {
        id: 'connection-vault',
        service: {
          componentId: 'connection-vault-server',
          hostApi: 'server-v5',
          extensions: { defines: [{ point: 'connection.connector', version: 1 }] },
          dependencies: [{ componentId: 'connector-forge-server', range: '>=1.0.0 <2.0.0-0', optional: true }],
        },
      },
    },
    driverManifest,
  ])
  assert.equal(invertedDep.length, 1)
  assert.match(invertedDep[0]!, /must not list implementer/)
})

caseTest('Guard 3: plugin-sdk import lockdown, purity and anti-rework seam checks catch violations on synthetic fixtures', {
  category: 'harness',
  reason: 'Positive and negative synthetic fixtures protect SDK import lockdown, pure subpath dependency checks, WorkInvocation opacity/executionTarget, and optional workspace repositories.',
}, () => {
  const validBusinessSources = new Map([
    ['business/domain/demo/src/client/index.ts', "import type { PluginContext } from '@icode-teams/plugin-sdk/host'; import type { WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation'"],
    ['business/foundation/agent-runtime/src/client/index.ts', "import type { PluginContext } from '@icode-teams/plugin-sdk/host'"],
  ])
  assert.deepEqual(pluginSdkImportViolations(validBusinessSources), [])

  const badBusinessSources = new Map([
    ['business/domain/demo/src/client/a.ts', "import { x } from '../../../../../framework/shared/plugin-contracts/calls.js'"],
    ['business/domain/demo/src/client/b.ts', "import { y } from '../../../../foundation/account-access/src/contract.js'"],
    ['business/domain/demo/src/client/c.ts', "import { z } from '../../../../shared/project-contracts/contract.js'"],
  ])
  assert.equal(pluginSdkImportViolations(badBusinessSources).length, 3)

  const validSdk = new Map([
    ['packages/plugin-sdk/package.json', JSON.stringify({ name: '@icode-teams/plugin-sdk', exports: { './host': './src/host/index.ts', './ui': './src/ui/index.ts', './foundation': './src/foundation/index.ts' } })],
    ['packages/plugin-sdk/src/host/index.ts', 'export interface HostContract { id: string }'],
    ['packages/plugin-sdk/src/foundation/work.ts', "export interface WorkInvocationContext { scope: Record<string, unknown>; executionTarget?: 'local' | string }"],
    ['packages/plugin-sdk/src/foundation/workspace.ts', 'export interface WorkspaceContainerCore { id: string; repositories?: readonly unknown[] }'],
  ])
  assert.deepEqual(pluginSdkPurityViolations(validSdk), [])
  assert.deepEqual(antiReworkSeamViolations(validSdk), [])

  const impureSdk = new Map([
    ...validSdk,
    ['packages/plugin-sdk/src/host/bad.ts', "import React from 'react'; import { execFile } from 'node:child_process'"],
    ['packages/plugin-sdk/src/foundation/bad.ts', "import { readFile } from 'node:fs/promises'; import { Button } from 'antd'"],
  ])
  assert.equal(pluginSdkPurityViolations(impureSdk).length, 4)

  const badSeams = new Map([
    ['packages/plugin-sdk/src/foundation/work.ts', 'export interface WorkInvocationContext { scope: { projectId: string; taskId?: string; nodeId?: string } }'],
    ['packages/plugin-sdk/src/foundation/workspace.ts', 'export interface WorkspaceContainerCore { id: string; repositories: readonly unknown[] }'],
  ])
  const seamViolations = antiReworkSeamViolations(badSeams)
  assert.ok(seamViolations.some(v => v.includes('projectId')))
  assert.ok(seamViolations.some(v => v.includes('executionTarget')))
  assert.ok(seamViolations.some(v => v.includes('repositories')))
})

caseTest('Guard 4: optional dependency AST guard requires hasPeerPlugin for optional service peers and regions.has/observe for external mounts', {
  category: 'harness',
  reason: 'Positive and negative synthetic fixtures verify server optional callPeer gating and frontend external regions.mount probing.',
}, () => {
  const manifests: LayeredPluginManifest[] = [
    {
      path: 'business/domain/consumer/manifest.json',
      area: 'domain',
      pluginId: 'consumer',
      raw: {
        id: 'consumer',
        client: { id: 'consumer', hostApi: '5', contributions: [{ id: 'own-slot', slot: 'region', target: 'consumer.own' }] },
        service: {
          componentId: 'consumer-server',
          hostApi: 'server-v5',
          dependencies: [{ componentId: 'optional-peer-server', range: '>=1.0.0 <2.0.0-0', optional: true }],
        },
      },
    },
  ]

  const guardedSources = new Map([
    [
      'business/domain/consumer/src/service/index.ts',
      "export async function run(callPeer: any, hasPeerPlugin: any) { if (!hasPeerPlugin('optional-peer-server')) return null; return callPeer('optional-peer-server', { action: 'ping' }) }",
    ],
    [
      'business/domain/consumer/src/client/ui/view.tsx',
      "export function mount(ctx: any, el: HTMLElement) { if (ctx.regions.has('other.slot')) ctx.regions.mount(el, { target: 'other.slot', context: ctx }) }",
    ],
    [
      'business/domain/consumer/src/client/ui/own.tsx',
      "export function mountOwn(ctx: any, el: HTMLElement) { ctx.regions.mount(el, { target: 'consumer.own', context: ctx }) }",
    ],
    [
      'packages/plugin-sdk/src/ui/workspace/region.tsx',
      "export function Region({ ctx, el, target }: any) { if (!ctx.regions.has(target)) return null; return ctx.regions.mount(el, { target, context: ctx }) }",
    ],
    [
      'business/domain/consumer/src/client/ui/tabs.tsx',
      "export function Tabs({ ctx, el, allTabs }: any) { const tabs = allTabs.filter((t: any) => ctx.regions.has(t.target)); return tabs.map((t: any) => ctx.regions.mount(el, { target: t.target, context: ctx })) }",
    ],
  ])
  assert.deepEqual(optionalDependencyGuardViolations(manifests, guardedSources), [])

  const unguardedSources = new Map([
    [
      'business/domain/consumer/src/service/index.ts',
      "export async function run(callPeer: any) { return callPeer('optional-peer-server', { action: 'ping' }) }",
    ],
    [
      'business/domain/consumer/src/client/ui/view.tsx',
      "export function mount(ctx: any, el: HTMLElement) { if (ctx.regions.has('slot.a')) ctx.regions.mount(el, { target: 'slot.a', context: ctx }); ctx.regions.mount(el, { target: 'slot.b', context: ctx }) }",
    ],
    [
      'packages/plugin-sdk/src/ui/workspace/unguarded.tsx',
      "export function BadRegion({ ctx, el, target }: any) { return ctx.regions.mount(el, { target, context: ctx }) }",
    ],
  ])
  const violations = optionalDependencyGuardViolations(manifests, unguardedSources)
  assert.equal(violations.length, 3)
  assert.ok(violations.some(v => v.includes('hasPeerPlugin')))
  assert.ok(violations.some(v => v.includes("'slot.b'") && v.includes('regions.has or regions.observe')))
  assert.ok(violations.some(v => v.includes('packages/plugin-sdk/src/ui/workspace/unguarded.tsx')))
})

caseTest('Guard 5: platform and engineering reverse-import guard rejects business domain imports in framework, console, engineering and operations', {
  category: 'harness',
  reason: 'Positive and negative synthetic fixtures verify unidirectional dependency from business to platform/engineering.',
}, () => {
  const valid = new Map([
    ['console/src/routes/example.ts', "import type { UserGroup } from '../../../business/foundation/team-groups/src/contract.js'"],
    ['console/src/assembly/context.ts', "import { read } from '../../../business/foundation/account-access/src/management/management-projection.js'"],
    ['engineering/release/build/targets/plugins.ts', "import { pack } from '../../../../business/domain/demo/pack.js'"],
  ])
  assert.deepEqual(platformReverseImportViolations(valid), [])

  const invalid = new Map([
    ['framework/client/core/src/bad.ts', "import { x } from '../../../../business/domain/demo/src/client/index.js'"],
    ['operations/applications/src/bad.ts', "import { x } from '../../../business/domain/demo/src/service/index.js'"],
    ['console/src/routes/bad.ts', "import { x } from '../../../business/domain/demo/src/contract.js'"],
    ['engineering/testing/tool.ts', "import { x } from '../../business/domain/project-testing/src/contract.js'"],
    ['engineering/testing/tool2.ts', "import { x } from '../../business/shared/project-testing-contracts/contract.js'"],
  ])
  assert.equal(platformReverseImportViolations(invalid).length, 5)
})

function sdkScannerFixture() {
  const sdk = 'packages/plugin-sdk/src/'
  const scanner = 'framework/shared/security/secret-scanner.ts'
  const target = '../../../../framework/shared/security/secret-scanner.js'
  const sources = new Map([
    [scanner, 'export function scanTextForSecrets() {} export function createStreamingSecretScanner() {} export interface SecretFinding {} export interface StreamingSecretScanner {}'],
    ['framework/shared/skill.ts', "import { scanTextForSecrets, type SecretFinding } from './security/secret-scanner.js'; export type SkillCredentialRisk = SecretFinding & { path: string }; export function inspectSkill() { scanTextForSecrets() }"],
  ])
  const reexport = `export * from '${target}'`
  const exports = { './node': './src/node/index.ts', './node/*': './src/node/*.ts' }
  const paths = { '@icode-teams/plugin-sdk/node': [sdk + 'node/index.ts'], '@icode-teams/plugin-sdk/node/*': [sdk + 'node/*.ts'] }
  const manifest = (extra = {}) => JSON.stringify({ name: '@icode-teams/plugin-sdk', exports: { ...exports, ...extra } })
  const sdkSources = new Map([
    ['packages/plugin-sdk/package.json', manifest()],
    [sdk + 'node/index.ts', reexport],
    [sdk + 'node/secret-scanner.ts', reexport],
    [sdk + 'node/skill-source.ts', "export * from '../../../../framework/shared/skill.js'"],
    [sdk + 'node/helper.ts', 'export function scanTextForSecrets() {}'],
  ])
  const check = (changes: Record<string, string>, aliases = {}) =>
    sdkNodeExportViolations(sources, new Map([...sdkSources, ...Object.entries(changes)]), { ...paths, ...aliases }).join('\n')
  return { sdk, scanner, sources, target, reexport, manifest, check }
}

caseTest('SDK scanner exports retain their public paths and runtime values while Skill wrappers stay public', {
  category: 'harness', reason: 'Track actual declarations through SDK aliases and distinguish them from new Skill APIs.',
}, () => {
  const { sdk, scanner, sources, target, reexport, manifest, check } = sdkScannerFixture()
  assert.equal(check({}), '')
  assert.match(check({ [sdk + 'node/helper.ts']: "export * from './missing.js'" }), /helper\.ts.*missing\.js/)
  assert.match(check({ [sdk + 'node/index.ts']: `export { type scanTextForSecrets, createStreamingSecretScanner, type SecretFinding, type StreamingSecretScanner } from '${target}'` }), /值导出 scanTextForSecrets/)
  assert.equal(check({ [sdk + 'node/index.ts']: `export { scanTextForSecrets, createStreamingSecretScanner, type SecretFinding, type StreamingSecretScanner } from '${target}'` }), '')
  assert.match(check({ ['packages/plugin-sdk/package.json']: manifest({ './alias': './src/node/index.ts' }) }), /exports.*alias/)
  assert.match(check({}, { '@alias': [sdk + 'node/secret-scanner.ts'] }), /paths.*@alias/)
  assert.match(check({ [sdk + 'node/index.ts']: `export type * from '${target}'` }), /值导出 scanTextForSecrets/)
  assert.match(check({ [sdk + 'node/index.ts']: reexport + '; export function scanTextForSecrets() {}' }), /值导出 scanTextForSecrets/)
  assert.match(check({ [sdk + 'node/secret-scanner.ts']: 'export {}' }), /secret-scanner\.ts.*SecretFinding/)
  for (const from of [target, './index.js', './secret-scanner.js', '@icode-teams/plugin-sdk/node']) {
    assert.match(check({ [sdk + 'node/helper.ts']: `import { scanTextForSecrets } from '${from}'; export const scan = scanTextForSecrets` }), /helper\.ts.*直接依赖/)
  }
  sources.set('framework/shared/forward.ts', "export { scanTextForSecrets as inspect } from './security/secret-scanner.js'")
  for (const clause of ['*', '{ inspect as find }', '* as nested']) {
    const errors = check({ [sdk + 'node/helper.ts']: `export ${clause} from '../../../../framework/shared/forward.js'` })
    assert.match(errors, /node\/helper.*额外导出/)
  }
  sources.set(scanner, 'export interface SecretFinding {}')
  assert.match(check({}), /保留 scanTextForSecrets/)
  sources.delete(scanner)
  assert.match(check({}), /secret-scanner\.ts.*无法读取/)
})

caseTest('SDK helpers cannot wrap restricted imports using alternate path spellings', {
  category: 'harness', reason: 'Check SDK dependencies even when the public symbol is a new wrapper.',
}, () => {
  const { sdk, check } = sdkScannerFixture()
  const helper = sdk + 'node/helper.ts'
  for (const from of ['./', '../node/', './secret-scanner.ts', '@icode-teams/plugin-sdk/node/', '@icode-teams/plugin-sdk/node//index', '@icode-teams/plugin-sdk/node/index.js', '@icode-teams/plugin-sdk/node/./secret-scanner']) {
    const source = `import { scanTextForSecrets } from '${from}'; export function inspect() { scanTextForSecrets() }`
    assert.match(check({ [helper]: source }), /helper\.ts.*直接依赖/, from)
  }
  assert.match(check({ [helper]: "export const load = () => import(('./secret-scanner.js' as const))" }), /helper\.ts.*直接依赖/)
  assert.equal(check({ [helper]: "export const load = () => import(('./skill-source.js' as const))" }), '')
})

caseTest('SDK restricted entries use the effective mapping even when another pattern covers the same name', {
  category: 'harness', reason: 'Check the actual consumer path in the package and TypeScript configuration independently.',
}, () => {
  const { sdk, manifest, check } = sdkScannerFixture()
  const fromPackage = (extra: Record<string, unknown>) => check({ 'packages/plugin-sdk/package.json': manifest(extra) })
  assert.match(fromPackage({ './node/secret-*': './src/missing/*.ts' }), /exports.*node\/secret-scanner/)
  assert.match(fromPackage({ './node/*dex': './src/missing/*.ts' }), /exports.*node\/index/)
  assert.match(fromPackage({ './node/secret-*': { types: './src/node/secret-*.ts', default: './src/missing/*.ts' } }), /exports\.default.*node\/secret-scanner/)
  assert.match(fromPackage({ './node/secret-*': { types: './src/missing/*.ts', default: './src/node/secret-*.ts' } }), /exports\.types.*node\/secret-scanner/)
  assert.match(check({}, { '@icode-teams/plugin-sdk/node/secret-*': [sdk + 'missing/*.ts'] }), /paths.*node\/secret-scanner/)
  assert.equal(fromPackage({ './node/secret-*': './src/node/secret-*.ts' }), '')
  assert.equal(check({}, { '@other': [sdk + 'node/helper.js'] }), '')
  assert.match(check({}, { '@other': [sdk + 'node/secret-scanner.js'] }), /paths.*@other/)
  assert.match(check({}, { '@other/*': [sdk + 'node/*.js'] }), /paths.*@other\/secret-scanner/)
})

caseTest('SDK scanner entry files may forward the implementation but may not consume it', {
  category: 'harness', reason: 'Both entry files are subject to dependency checks, and the dedicated entry stays a pure re-export.',
}, () => {
  const { sdk, target, reexport, check } = sdkScannerFixture()
  for (const file of ['node/index.ts', 'node/secret-scanner.ts']) {
    const append = (statement: string) => check({ [sdk + file]: reexport + '; ' + statement })
    for (const statement of [
      "export * from './index.js'",
      "export * from './secret-scanner.js'",
      `import { scanTextForSecrets } from '${target}'; export const inspect = (s: string) => scanTextForSecrets(s)`,
      `import type { SecretFinding } from '${target}'`,
      `const load = () => import('${target}')`,
      `require('${target}')`,
    ]) assert.match(append(statement), /直接依赖/, file + ' ' + statement)
  }
  const extra = (statement: string) => check({ [sdk + 'node/secret-scanner.ts']: reexport + '; ' + statement })
  assert.match(extra('export const extra = 1'), /额外导出.*extra/)
  assert.match(extra("import './helper.js'"), /直接依赖/)
  assert.match(extra("export { scanTextForSecrets as inspect } from './helper.js'"), /直接依赖/)
  assert.equal(check({ [sdk + 'node/index.ts']: reexport + "; export * from './skill-source.js'" }), '')
})

caseTest('SDK framework import errors recommend the entry available to the caller', {
  category: 'harness', reason: 'An SDK migration hint must be valid in the importing service or client.',
}, () => {
  const hint = (path: string) => pluginSdkImportViolations(new Map([
    ['business/domain/agent-resources/src/' + path, "import '../../../../../framework/shared/security/secret-scanner.js'"],
  ])).join('\n')
  for (const path of ['service/index.ts', 'service/store.ts']) {
    assert.match(hint(path), /plugin-sdk\/node\/secret-scanner/)
    assert.doesNotMatch(hint(path), /node\/skill-source/)
  }
  assert.match(hint('client/index.ts'), /node\/skill-source/)
  assert.doesNotMatch(hint('client/index.ts'), /plugin-sdk\/node\/secret-scanner/)
})

caseTest('SDK exports validate source mappings before TypeScript extension substitution', {
  category: 'harness', reason: 'The source manifest drives both emitted JS and declaration paths.',
}, () => {
  const { sdk, manifest, check } = sdkScannerFixture()
  const pkg = 'packages/plugin-sdk/package.json'
  for (const target of ['./src/node/helper.js', './src/node/helper.d.ts', './src/node/../node/helper.ts',
    './src/node/helper.ts?x', './src/node/helper', './src/node/missing.ts', './src/node/*.ts',
    { types: './src/node/helper.ts', default: './src/node/skill-source.ts' }]) {
    assert.match(check({ [pkg]: manifest({ './demo': target }) }), /exports.*demo/)
  }
  const helper = './src/node/helper.ts'
  for (const key of ['demo', './', './a//b', './../demo', './a\\b', './foo#bar']) {
    assert.match(check({ [pkg]: manifest({ [key]: helper }) }), /exports/)
  }
  assert.equal(check({ [pkg]: manifest({ './demo': helper }) }), '')
  assert.match(check({ [pkg]: manifest({ './demo': helper }) }, {
    '@icode-teams/plugin-sdk/demo': [sdk + 'node/skill-source.ts'],
  }), /paths.*demo.*helper/)
  assert.equal(check({ [pkg]: manifest({ './demo': helper }) }, {
    '@icode-teams/plugin-sdk/demo': [sdk + 'node/helper.js'],
  }), '')
})

caseTest('SDK wildcard mappings distinguish real matches, overlapping characters and TypeScript-only aliases', {
  category: 'harness', reason: 'Preserve effective mappings while checking nonempty package entries and resolvable empty substitutions separately.',
}, () => {
  const { sdk, manifest, check } = sdkScannerFixture()
  const entries = (extra: Record<string, string>, files = {}) => check({ 'packages/plugin-sdk/package.json': manifest(extra), ...files })
  assert.match(entries({ './alias/*': './src/node/*ecret-*canner.ts' }), /exports.*alias/)
  assert.match(entries({ './alias/**': './src/node/*.ts' }), /exports.*alias/)
  assert.match(entries({ './alias/*': './src/node/helper.ts' }), /exports.*alias/)
  const short = { [sdk + 'node/s.ts']: 'export const s = 1' }
  assert.match(entries({ './alias/*': './src/node/s*s.ts' }, short), /exports.*alias/)
  assert.equal(entries({ './alias/*': './src/node/s*s.ts' }, { ...short, [sdk + 'node/sXs.ts']: 'export const x = 1' }), '')
  assert.match(entries({ './alias/secret-scanner*': './src/node/secret-scanner*.ts' }), /exports.*alias/)
  for (const stem of ['secret-scanner*', '*secret-scanner']) {
    const files = { [sdk + 'node/' + stem.replace('*', 'x') + '.ts']: 'export const x = 1' }
    assert.match(entries({ ['./alias/' + stem]: './src/node/' + stem + '.ts' }, files), /alias\/secret-scanner.*受限/)
    assert.equal(entries({ './alias/*': './src/node/' + stem + '.ts' }, files), '')
  }
  assert.equal(entries({ './node/h*': './src/node/h*.ts', './node/helper': './src/node/helper.ts' }), '')
})

caseTest('SDK conditional exports cannot hide a scanner alias or crash the guard', {
  category: 'harness', reason: 'Reject unsupported export structures with the manifest location and subpath.',
}, () => {
  const { manifest, check } = sdkScannerFixture()
  const helper = './src/node/helper.ts'
  assert.match(check({ 'packages/plugin-sdk/package.json': '{"name":"@icode-teams/plugin-sdk","exports":null}' }), /package\.json.*exports/)
  for (const entry of [
    { import: './src/node/secret-scanner.ts', types: helper, default: helper },
    { types: helper, node: './src/node/index.ts', default: helper },
    { types: helper, default: { require: helper } }, null, [helper],
  ]) assert.match(check({ 'packages/plugin-sdk/package.json': manifest({ './other': entry }) }), /package\.json.*other/)
})

caseTest('SDK explicit type-only exports cannot shadow a scanner value from a star export', {
  category: 'harness', reason: 'The final public name must still support calls by a TypeScript consumer.',
}, () => {
  const { sdk, target, reexport, check } = sdkScannerFixture()
  for (const file of ['node/index.ts', 'node/secret-scanner.ts']) {
    for (const clause of ['type { scanTextForSecrets }', '{ type scanTextForSecrets }']) {
      assert.match(check({ [sdk + file]: `${reexport}; export ${clause} from '${target}'` }), /值导出 scanTextForSecrets/)
    }
    assert.equal(check({ [sdk + file]: `${reexport}; export { scanTextForSecrets, type SecretFinding } from '${target}'` }), '')
  }
})

caseTest('SDK business-return anti-regression guard rejects domain business modules and internal package imports in plugin-sdk', {
  category: 'harness',
  reason: 'Prevents plugin-owned protocols, single-adapter helpers and internal domain packages from drifting back into @icode-teams/plugin-sdk.',
}, () => {
  const manifest = JSON.stringify({
    name: '@icode-teams/plugin-sdk',
    exports: { './host': './src/host/index.ts', './ui': './src/ui/index.ts', './foundation': './src/foundation/index.ts' },
  })
  const base = new Map<string, string>([
    ['packages/plugin-sdk/package.json', manifest],
    ['packages/plugin-sdk/src/host/index.ts', 'export interface Host {}'],
  ])
  assert.deepEqual(pluginSdkPurityViolations(base), [])

  const withQuality = new Map(base)
  withQuality.set('packages/plugin-sdk/src/foundation/quality-testing/contract.ts', 'export interface CatalogInput {}')
  assert.ok(pluginSdkPurityViolations(withQuality).some(v => v.includes('domain-private or plugin-owned business module')))

  const withAdapterSpecific = new Map(base)
  withAdapterSpecific.set('packages/plugin-sdk/src/foundation/agent-runtime/chrys-model.ts', 'export const x = 1')
  assert.ok(pluginSdkPurityViolations(withAdapterSpecific).some(v => v.includes('domain-private or plugin-owned business module')))

  const withInternalImport = new Map(base)
  withInternalImport.set('packages/plugin-sdk/src/ui/index.ts', "export * from '@icode-teams/internal-session-ui/session-records'")
  assert.ok(pluginSdkPurityViolations(withInternalImport).some(v => v.includes('must not depend on internal domain package')))
})

caseTest('Stage 1 workspace architecture guards pass with zero violations', {
  category: 'harness',
  reason: 'Enforces all 5 Stage 1 layered architecture guards across the real workspace manifests, sources and @icode-teams/plugin-sdk.',
}, async () => {
  const [manifests, sources, sdkSources, internalSources, config] = await Promise.all([
    collectLayeredPluginManifests(projectRoot),
    collectResponsibilitySources(projectRoot),
    collectSdkSources(projectRoot),
    collectInternalPackageSources(projectRoot),
    readFile(resolve(projectRoot, 'tsconfig.json'), 'utf8'),
  ])

  const g1 = foundationAndDomainManifestViolations(manifests)
  const g2 = extensionSpiManifestViolations(manifests)
  const g3a = pluginSdkImportViolations(sources)
  const g3b = pluginSdkPurityViolations(sdkSources)
  const g3c = antiReworkSeamViolations(sdkSources, sources)
  const sdkExports = sdkNodeExportViolations(sources, sdkSources, JSON.parse(config).compilerOptions.paths)
  const g4 = optionalDependencyGuardViolations(manifests, new Map([...sources, ...sdkSources, ...internalSources]))
  const g5 = platformReverseImportViolations(sources)

  assert.deepEqual(g1, [], `Guard 1 (Three-layer manifest purity):\n${g1.join('\n')}`)
  assert.deepEqual(g2, [], `Guard 2 (SPI manifest declarations):\n${g2.join('\n')}`)
  assert.deepEqual(g3a, [], `Guard 3a (SDK import lockdown):\n${g3a.join('\n')}`)
  assert.deepEqual(g3b, [], `Guard 3b (SDK purity):\n${g3b.join('\n')}`)
  assert.deepEqual(g3c, [], `Guard 3c (Anti-rework seams):\n${g3c.join('\n')}`)
  assert.deepEqual(sdkExports, [], sdkExports.join('\n'))
  assert.deepEqual(g4, [], `Guard 4 (Optional dependency guards):\n${g4.join('\n')}`)
  assert.deepEqual(g5, [], `Guard 5 (Platform/engineering reverse imports):\n${g5.join('\n')}`)
})
