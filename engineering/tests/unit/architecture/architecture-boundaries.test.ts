// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isPureInternalPackageContract, sourceOwnershipViolations } from '../../../architecture/source-boundaries.js'
import { caseTest } from '../../../testing/flow-test.js'
import assert from 'node:assert/strict'
import { access, glob, readdir, readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, posix, relative, resolve, sep } from 'node:path'

import { isBuiltin } from 'node:module'
import { build } from 'esbuild'
import ts from 'typescript'
import { isSupportedUiApi, mountUiOverlay, triggerUiDownload } from '../../../../framework/client/ui/src/contracts/ui.js'
import { collectResponsibilitySources, isPublicSourceContract, moduleCycles, responsibilityViolations, sourceBoundaryViolations, sourceReferences } from '../../../architecture/source-boundaries.js'
import { authoredRuntimeManifests, pluginDeploymentMode } from '../../../release/source-declarations.js'
import { formatTestVersionViolations, testVersionCompatibilityReport } from '../../support/release/test-version-compatibility.js'

const projectRoot = resolve(import.meta.dirname, '../../../..')
const sourceRoot = projectRoot
const sourcePathMap = JSON.parse(readFileSync(resolve(projectRoot, 'engineering/architecture/source-path-map.json'), 'utf8')) as Record<string, string>
const formalSources = Object.keys(sourcePathMap).sort()
const roots = new Set(['protocol', 'runtime', 'client', 'service', 'control', 'plugins'])

const nativeContracts = new Set([
  'engineering/release/contracts/local-release-source.ts',
  'framework/client/plugins/contracts/installation.ts',
  'framework/service/business-host/src/contracts/installation.ts',
  'operations/applications/deployment/contracts/service-runtime.ts',
  'operations/applications/deployment/contracts/server-artifact.ts',
])
const portableSourceContract = (path: string) => isPublicSourceContract(path) && /\.[cm]?tsx?$/.test(path) && !nativeContracts.has(path)

interface PublicBoundaryRegistration {
  implementation: string
  implements?: string[]
  consumers: string[]
}

function assertPublicBoundaryRegistration(sources: ReadonlyMap<string, string>, registrations: PublicBoundaryRegistration[]): void {
  assert.ok(registrations.length > 0, 'public boundaries must be registered')
  assert.equal(new Set(registrations.map(item => item.implementation)).size, registrations.length, 'duplicate protected implementation')
  const references = new Map([...sources].map(([file, source]) => [file, sourceReferences(file, source)]))
  const resolveTarget = (file: string, specifier: string): string | undefined => {
    if (!specifier.startsWith('.')) return undefined
    const target = posix.normalize(posix.join(posix.dirname(file), specifier))
    const stem = target.replace(/\.[cm]?jsx?$/, '')
    return [target, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${target}/index.ts`, `${target}/index.tsx`]
      .find(candidate => sources.has(candidate))
  }
  const directConsumers = (targetFile: string): string[] => [...references]
    .filter(([file, refs]) => refs.some(({ specifier }) => resolveTarget(file, specifier) === targetFile))
    .map(([file]) => file)
    .sort()

  const allowedKeys = new Set(['implementation', 'implements', 'consumers'])
  for (const registration of registrations) {
    assert.ok(Object.keys(registration).every(key => allowedKeys.has(key)), `unexpected public boundary keys: ${Object.keys(registration).join(', ')}`)
    assert.ok(sources.has(registration.implementation), `missing protected implementation: ${registration.implementation}`)
    assert.ok(!isPublicSourceContract(registration.implementation), `public contract belongs to source-boundaries rules, not implementation registration: ${registration.implementation}`)
    assert.equal(new Set(registration.consumers).size, registration.consumers.length, `duplicate consumer: ${registration.implementation}`)
    assert.ok(registration.consumers.length > 0, `unused protected implementation: ${registration.implementation}`)
    if (registration.implements !== undefined) {
      assert.ok(registration.implements.length > 0, `empty implements list: ${registration.implementation}`)
      assert.equal(new Set(registration.implements).size, registration.implements.length, `duplicate implemented contract: ${registration.implementation}`)
      const implementationTargets = new Set(
        (references.get(registration.implementation) ?? [])
          .map(({ specifier }) => resolveTarget(registration.implementation, specifier))
          .filter((target): target is string => target !== undefined),
      )
      for (const contract of registration.implements) {
        assert.ok(sources.has(contract), `missing implemented public contract: ${contract}`)
        assert.ok(isPublicSourceContract(contract), `implements entry must be a public contract: ${contract}`)
        assert.ok(implementationTargets.has(contract), `implementation must consume its public contract: ${registration.implementation} -> ${contract}`)
        assert.ok(directConsumers(contract).length > 0, `unused public contract: ${contract}`)
      }
    }
    const actual = directConsumers(registration.implementation)
    assert.deepEqual([...registration.consumers].sort(), actual, `review changed consumers of ${registration.implementation}`)
  }
}

caseTest('public boundary registration matches actual contracts, implementations and named consumers', { category: 'harness', reason: 'Protected implementation and assembly seams require explicit named consumer registration; pure public contracts are guarded by source-boundaries ownership rules.' }, async () => {
  const registrations = JSON.parse(await readFile(resolve(projectRoot, 'engineering/architecture/public-boundaries.json'), 'utf8')) as PublicBoundaryRegistration[]
  assertPublicBoundaryRegistration(await collectResponsibilitySources(projectRoot), registrations)
})

caseTest('progress reporting keeps business orchestration above native transports', { category: 'harness', reason: 'Retired business/shared progress paths are rejected while SDK contracts and plugin ownership stay enforced.' }, () => {
  const entry = (plugin: string) => `business/domain/${plugin}/src/client/index.ts`
  for (const plugin of ['team-collaboration', 'requirement-intake', 'user-management']) {
    assert.ok(sourceOwnershipViolations(entry(plugin), "import '../../../../shared/agent-work/progress-session.js'").length)
    assert.deepEqual(sourceOwnershipViolations(entry(plugin), "import { withProgressSession } from '@icode-teams/plugin-sdk/foundation/agent-runtime'"), [])
  }
  assert.ok(sourceOwnershipViolations('business/shared/agent-protocol/transport.ts', "import '../agent-contracts/work-report.js'").length)
  assert.ok(sourceOwnershipViolations('business/shared/agent-work/progress-session.ts', "import '../../domain/team-collaboration/src/service/store.js'").length)
})

caseTest('global assistant seams admit declarative UI providers without opening domain or host implementation imports', { category: 'harness', reason: 'Public contribution data and UI leases use @icode-teams/plugin-sdk instead of retired business/shared while keeping domain, service/UI and private implementation boundaries enforced.' }, () => {
  for (const plugin of ['project-management', 'team-collaboration', 'collaboration-workflow', 'teams-assistant', 'enterprise-connections', 'new-business']) {
    const entry = `business/domain/${plugin}/src/client/ui/assistant.ts`
    assert.ok(sourceOwnershipViolations(entry, "import type { AssistantObject } from '../../../../../shared/assistant-contracts/contract.js'").length)
    assert.deepEqual(sourceOwnershipViolations(entry, "import type { AssistantObject } from '@icode-teams/plugin-sdk/host/assistant'"), [])
    assert.deepEqual(sourceOwnershipViolations(entry, "import { createAssistantPagePublisher } from '@icode-teams/plugin-sdk/ui/assistant'"), [])
    assert.ok(sourceOwnershipViolations(`business/domain/${plugin}/src/service/assistant.ts`, "import type { AssistantObject } from '../../../../shared/assistant-contracts/contract.js'").length)
  }
  assert.ok(sourceOwnershipViolations('business/domain/teams-assistant/src/client/ui/assistant.ts', "import { render } from '../../../../team-collaboration/src/client/ui/project-experience.js'").length)
  assert.ok(sourceOwnershipViolations('business/shared/assistant-ui/page-publication.ts', "import { read } from '../../domain/team-collaboration/src/service/store.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/teams-assistant/src/client/ui/assistant.ts', "import { runtime } from '../../../../../../framework/client/ui/src/ui-state-runtime.js'").length)
})

caseTest('project testing consumes only its declared project, UI and reporting contracts', { category: 'harness', reason: 'Retired business/shared imports are rejected while plugin-local contracts and @icode-teams/plugin-sdk seams keep project storage and cross-domain implementations isolated.' }, () => {
  for (const name of ['cli', 'index']) {
    assert.ok(sourceOwnershipViolations(`business/domain/project-testing/src/client/${name}.ts`, "import '../../../../shared/agent-contracts/work-invocation.js'").length)
    assert.deepEqual(sourceOwnershipViolations(`business/domain/project-testing/src/client/${name}.ts`, "import { checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime'"), [])
  }
  assert.ok(sourceOwnershipViolations('business/domain/project-testing/src/contract.ts', "export * from '../../../shared/project-testing-contracts/contract.js'").length)
  assert.deepEqual(sourceOwnershipViolations('business/domain/project-testing/src/client/ui/index.tsx', "import { mountReact } from '@icode-teams/plugin-sdk/ui/workspace'"), [])
  assert.ok(sourceOwnershipViolations('business/domain/project-testing/src/service/store.ts', "import '../../../../shared/project-ui/components.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/project-testing/src/service/store.ts', "import '../../../project-management/src/service/store.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/project-testing/src/service/store.ts', "import '../../../../shared/project-contracts/contract.js'").length)
  assert.ok(sourceOwnershipViolations('business/foundation/project-management/src/contract.ts', "import '../../../shared/project-testing-contracts/contract.js'").length)
})

caseTest('Core component lifecycle publication does not orchestrate a business Skill owner', { category: 'harness', reason: 'Keeps the host notification seam generic after moving synchronization policy and retries to the business Owner; behavior is covered by the real Worker lifecycle and Owner sync scenarios.' }, async () => {
  const runtime = await readFile(resolve(projectRoot, 'framework/client/core/src/runtime.ts'), 'utf8')
  assert.doesNotMatch(runtime, /agent-management|agent-resources|agent-adapter-chrys|builtin\.sync/)
})

caseTest('public boundary registration rejects missing implementations and unreviewed consumers', { category: 'harness', reason: 'Positive and negative fixtures protect the registration checker itself, including contract rejection, implements verification, and type/dynamic consumers.' }, () => {
  const contract = 'framework/shared/contracts/capability.ts'
  const implementation = 'operations/applications/src/capability.ts'
  const consumer = 'console/src/new-consumer.ts'
  const assembly = 'console/src/runtime.ts'
  const sources = new Map([
    [contract, 'export interface Capability {}'],
    [implementation, "import type { Capability } from '../../../framework/shared/contracts/capability.js'"],
    [assembly, "import { createCapability } from '../../operations/applications/src/capability.js'"],
  ])
  const registration: PublicBoundaryRegistration[] = [
    { implementation, implements: [contract], consumers: [assembly] },
  ]
  assertPublicBoundaryRegistration(sources, registration)
  assert.throws(() => assertPublicBoundaryRegistration(sources, [{ implementation: contract, consumers: [implementation] }]), /not implementation registration/)
  assert.throws(() => assertPublicBoundaryRegistration(sources, [{ implementation, consumers: [assembly], legacy: true } as unknown as PublicBoundaryRegistration]), /unexpected public boundary keys/)
  assert.throws(() => assertPublicBoundaryRegistration(sources, [{ implementation, implements: [], consumers: [assembly] }]), /empty implements list/)
  assert.throws(() => assertPublicBoundaryRegistration(sources, [{ implementation, implements: [assembly], consumers: [assembly] }]), /must be a public contract/)
  sources.set(implementation, 'export const disconnected = true')
  assert.throws(() => assertPublicBoundaryRegistration(sources, registration), /implementation must consume its public contract/)
  sources.set(implementation, "import type { Capability } from '../../../framework/shared/contracts/capability.js'")
  sources.set('console/src/other-assembly.ts', "export { createCapability } from '../../operations/applications/src/capability.js'")
  assert.throws(() => assertPublicBoundaryRegistration(sources, registration), /review changed consumers/)
  sources.delete('console/src/other-assembly.ts')
  for (const source of ["export type { Capability } from '../../operations/applications/src/capability.js'", "const capability = import('../../operations/applications/src/capability.js')"]) {
    sources.set(consumer, source)
    assert.throws(() => assertPublicBoundaryRegistration(sources, registration), /review changed consumers/)
    assertPublicBoundaryRegistration(sources, [{ ...registration[0]!, consumers: [assembly, consumer] }])
  }
  sources.set(consumer, 'export const noLongerConsumes = true')
  assert.throws(() => assertPublicBoundaryRegistration(sources, [{ ...registration[0]!, consumers: [assembly, consumer] }]), /review changed consumers/)
  assertPublicBoundaryRegistration(sources, registration)
  sources.delete(contract)
  assert.throws(() => assertPublicBoundaryRegistration(sources, registration), /missing implemented public contract/)
  sources.set(contract, 'export interface Capability {}')
  sources.delete(implementation)
  assert.throws(() => assertPublicBoundaryRegistration(sources, registration), /missing protected implementation/)
})

caseTest('cross-owner public contract boundaries enforce owner direction rules', { category: 'harness', reason: 'Removing pure public contract consumer snapshots from public-boundaries.json requires static owner-direction protection across all discovered public contracts.' }, () => {
  const check = (from: string, to: string, statement?: string) => {
    const rel = posix.relative(posix.dirname(from), to).replace(/\.ts$/, '.js')
    const spec = rel.startsWith('.') ? rel : `./${rel}`
    return sourceBoundaryViolations(from, statement ?? `import type { Value } from '${spec}'`)
  }
  assert.deepEqual(check('business/domain/demo/src/client/index.ts', 'framework/shared/plugin-contracts/native-plugin.ts'), [])
  assert.deepEqual(check('business/domain/demo/src/client/ui/index.tsx', 'framework/client/ui/src/contracts/ui.ts'), [])
  assert.deepEqual(check('business/domain/demo/src/client/index.ts', 'framework/shared/cli/cli.ts'), [])
  assert.deepEqual(check('framework/client/integrations/control/src/client.ts', 'operations/applications/deployment/contracts/client-update.ts'), [])
  assert.deepEqual(check('observability/diagnostics/src/routes/queries.ts', 'console/contracts/identity.ts'), [])

  for (const [from, to, pattern] of [
    ['business/domain/demo/src/client/index.ts', 'engineering/release/contracts/releases.ts', /public host and UI plugin contracts/],
    ['business/domain/demo/src/client/index.ts', 'console/contracts/identity.ts', /public host and UI plugin contracts/],
    ['business/domain/demo/src/client/index.ts', 'observability/telemetry/contracts/evidence.ts', /public host and UI plugin contracts/],
    ['business/domain/demo/src/client/index.ts', 'framework/client/installation/contracts/client-install.ts', /public host and UI plugin contracts/],
    ['business/domain/demo/src/client/index.ts', 'framework/client/updates/contracts/updates.ts', /public host and UI plugin contracts/],
    ['business/foundation/demo/src/service/index.ts', 'framework/shared/database-contracts/database.ts', /public host and UI plugin contracts/],
    ['framework/client/core/src/runtime.ts', 'console/contracts/identity.ts', /Control console contracts/],
    ['framework/client/core/src/runtime.ts', 'business/foundation/account-access/src/client/host-access.ts', /framework mechanisms do not depend on business plugins/],
    ['framework/client/core/src/other.ts', 'business/foundation/account-access/src/contract.ts', /framework mechanisms do not depend on business plugins/],
    ['framework/client/core/src/runtime.ts', 'operations/applications/deployment/contracts/admin-deployment.ts', /deployment administration contracts/],
    ['framework/client/ui/src/app.tsx', 'operations/applications/deployment/contracts/deployment-records.ts', /deployment administration contracts/],
    ['observability/telemetry/src/telemetry.ts', 'console/contracts/identity.ts', /Control console contracts/],
    ['observability/diagnostics/src/query.ts', 'engineering/release/contracts/releases.ts', /business or engineering modules/],
    ['observability/telemetry/src/telemetry.ts', 'business/foundation/account-access/src/contract.ts', /business or engineering modules/],
  ] as const) {
    const violations = check(from, to)
    assert.ok(violations.some(message => pattern.test(message)), `${from} -> ${to}: ${violations.join('\n')}`)
  }
})

caseTest('responsibility discovery includes new source files without a migration-map entry', { category: 'harness', reason: 'New owner source must enter architecture protection without maintaining a fixed file list.' }, async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const directory = await mkdtemp(resolve(tmpdir(), 'icode-boundary-discovery-'))
  try {
    for (const owner of ['business', 'framework', 'operations', 'observability', 'engineering', 'console']) {
      await mkdir(resolve(directory, owner, 'new-feature/src'), { recursive: true })
      await writeFile(resolve(directory, owner, 'new-feature/src/new.ts'), 'export const value = 1')
    }
    await mkdir(resolve(directory, 'business/new-feature/tests'), { recursive: true })
    await writeFile(resolve(directory, 'business/new-feature/tests/fixture.ts'), 'export const fixture = 1')
    const sources = await collectResponsibilitySources(directory)
    assert.equal(sources.size, 6)
    assert.ok(sources.has('framework/new-feature/src/new.ts'))
    assert.ok(!sources.has('business/new-feature/tests/fixture.ts'))
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('unregistered discovered source obeys the complete ownership policy', { category: 'harness', reason: 'New business and foundation files must receive the same complete host/private, plugin and content boundary checks without a migration entry.' }, async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const directory = await mkdtemp(resolve(tmpdir(), 'icode-complete-boundaries-'))
  const cases = new Map([
    ['business/domain/new-plugin/src/illegal-core.ts', ["import type { Runtime } from '../../../../framework/client/core/src/runtime.js'", /public host contracts/]],
    ['business/domain/new-plugin/src/illegal-host.ts', ["export * from '../../../../framework/service/business-host/src/host/host.js'", /public host contracts/]],
    ['business/foundation/new-foundation/src/illegal-domain.ts', ["type State = import('../../../domain/new-plugin/src/contract.js').State", /foundation business must not depend on domain/]],
    ['framework/shared/new-contracts/illegal-private.ts', ["import type { Value } from '../http/http.js'", /public contract must not depend on an implementation/]],
    ['framework/shared/new-contracts/illegal-external.ts', ["export type { Stats } from 'node:fs'", /pure contract must not import external runtime/]],
    ['framework/shared/new-contracts/legal.ts', ["export type { ObserveService } from '../plugin-contracts/observation.js'", undefined]],
    ['business/domain/new-plugin/src/client/unobserved.ts', ["export const telemetry = '/api/telemetry'", /shared browser telemetry API/]],
    ['console/src/new-private-db.ts', ["export const database = 'ICODE_PG_URL'", /Control must observe business persistence through Service APIs/]],
    ['business/domain/new-plugin/src/output.ts', ["console.error('secret')", /plugin logs must use the host Logger/]],
    ['business/domain/new-plugin/src/global-style.ts', ["document.head.appendChild(node)", /must not inject global styles/]],
    ['business/domain/new-plugin/src/private-peer.ts', ["export * from '../../other-plugin/src/private.js'", /another domain plugin implementation/]],
    ['business/foundation/new-foundation/src/private-peer.ts', ["export * from '../../account-access/src/client/session.js'", /cross-plugin dependencies consume public contracts/]],
    ['business/domain/new-plugin/src/service/private-client.ts', ["export * from '../client/private.js'", /client and service implementations/]],
    ['framework/client/installation/src/private-core.ts', ["export * from '../../core/src/runtime.js'", /process contracts/]],
    ['framework/client/ui/src/private-runtime.ts', ["export * from '../../plugins/src/bundle-host.js'", /browser UI consumes portable/]],
    ['framework/client/core/src/private-new-service.ts', ["export * from '../../../service/business-host/src/new-private.js'", /another runtime implementation/]],
    ['framework/client/core/src/private-new-daemon.ts', ["export * from '../../daemon/src/new-private.js'", /another runtime implementation/]],
    ['framework/client/core/src/public-content.ts', ["export type { ContentReference } from '../../../shared/plugin-contracts/content-stream.js'", undefined]],
    ['business/foundation/account-access/src/client/content-cache.ts', ["export { saveContentResponse } from '../../../../../framework/shared/http/content-file.js'", undefined]],
    ['business/foundation/other/src/client/content-cache.ts', ["export { saveContentResponse } from '../../../../../framework/shared/http/content-file.js'", /public host contracts/]],
    ['framework/shared/new-contracts/computed-import.ts', ['const value = import(moduleName)', /pure contract must not import a computed runtime module/]],
    ['framework/shared/new-contracts/computed-require.ts', ['const value = require(moduleName)', /pure contract must not import a computed runtime module/]],
    ['business/domain/new-plugin/src/outside-owner.ts', ["export type { Value } from '../../../../external/contracts/private.js'", /outside recognized source owners/]],
    ['business/domain/new-plugin/src/legal.ts', ["import type { NativePlugin } from '../../../../framework/shared/plugin-contracts/native-plugin.js'", undefined]],
    ['business/foundation/new-foundation/src/legal.ts', ["export type { UserSummary } from '../../account-access/src/contract.js'", undefined]],
  ] as const)
  try {
    for (const owner of ['business', 'framework', 'operations', 'observability', 'engineering', 'console']) await mkdir(resolve(directory, owner), { recursive: true })
    for (const [file, [source]] of cases) {
      assert.ok(!Object.hasOwn(sourcePathMap, file), 'fixture must be absent from the migration inventory')
      await mkdir(dirname(resolve(directory, file)), { recursive: true })
      await writeFile(resolve(directory, file), source)
    }
    const sources = await collectResponsibilitySources(directory)
    assert.equal(sources.size, cases.size)
    for (const [file, [source, reason]] of cases) {
      assert.equal(sources.get(file), source)
      const violations = sourceBoundaryViolations(file, sources.get(file)!)
      if (reason) assert.ok(violations.some(message => reason.test(message)), `${file}: ${violations.join('\n')}`)
      else assert.deepEqual(violations, [], file)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('new portable contracts of every TypeScript module kind reject Node globals', { category: 'harness', reason: 'Automatic Node-free compilation must protect unregistered TS, TSX, MTS and CTS contracts while retaining the original strict compiler options.' }, async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const directory = await mkdtemp(resolve(tmpdir(), 'icode-portable-contracts-'))
  try {
    for (const owner of ['business', 'framework', 'operations', 'observability', 'engineering', 'console']) await mkdir(resolve(directory, owner), { recursive: true })
    const paths = ['ts', 'tsx', 'mts', 'cts'].map(extension => `framework/shared/new-contracts/node-${extension}.${extension}`)
    for (const file of paths) {
      assert.ok(!Object.hasOwn(sourcePathMap, file))
      await mkdir(dirname(resolve(directory, file)), { recursive: true })
      await writeFile(resolve(directory, file), 'export const value = process.pid')
    }
    const selected = [...(await collectResponsibilitySources(directory)).keys()].filter(portableSourceContract)
    assert.deepEqual(selected.sort(), paths.sort())
    const program = ts.createProgram(selected.map(file => resolve(directory, file)), { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noEmit: true, types: [] })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    for (const file of paths) assert.ok(diagnostics.some(diagnostic => diagnostic.file?.fileName.replaceAll('\\', '/') === resolve(directory, file).replaceAll('\\', '/')
      && ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n').includes('process')), `${file} must reject Node globals`)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('responsibility rules cover types, aliases, reexports and literal dynamic references', { category: 'harness', reason: 'A forbidden implementation or ownership reference cannot be hidden by a different import spelling.' }, () => {
  const file = 'framework/shared/plugin-isolation/isolated-plugin.ts'
  const target = '../../../observability/telemetry/src/telemetry.js'
  for (const source of [
    `import { setupTelemetry as renamed } from '${target}'`,
    `import type { Telemetry } from '${target}'`,
    `export * from '${target}'`,
    `const implementation = import('${target}')`,
    `const implementation = require('${target}')`,
    `type Implementation = import('${target}').Telemetry`,
  ]) assert.equal(responsibilityViolations(file, source).length, 1, source)
  assert.deepEqual(responsibilityViolations(file, "import type { ObserveService } from '../plugin-contracts/observation.js'"), [])
  assert.deepEqual(responsibilityViolations('framework/client/core/src/entry/client-core.ts', "import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'"), [])
  assert.equal(responsibilityViolations('engineering/release/contracts/releases.ts', "import type { ComponentType } from '../../../operations/applications/contracts/component-state.js'").length, 1)
  assert.equal(responsibilityViolations('framework/client/integrations/control/src/device-management.ts', "import { requests } from '../../../../../business/foundation/account-access/src/client/device-requests.js'").length, 1)
  assert.equal(responsibilityViolations('business/foundation/account-access/src/service/index.ts', "type Values = import('../../../../../operations/applications/contracts/operations.js').RuntimeConfigValues").length, 1)
  assert.equal(responsibilityViolations('engineering/release/contracts/new-contract.ts', "type State = import('../src/private.js').State").length, 1)
  assert.equal(responsibilityViolations('operations/devices/src/new.ts', "export * from '../../../console/src/state.js'").length, 1)
  assert.deepEqual(responsibilityViolations('operations/devices/src/new.ts', "import type { AdminActor } from '../../../console/contracts/identity.js'"), [])
  assert.equal(responsibilityViolations('framework/shared/plugin-isolation/plugin-worker.ts', "import { safeText } from '../../../observability/telemetry/src/telemetry-record.ts'").length, 1)
  assert.deepEqual(responsibilityViolations('framework/shared/plugin-isolation/plugin-worker.ts', "import { createWorkerObservation } from '../../../observability/telemetry/src/adapters/worker-observation.js'"), [])
  assert.equal(responsibilityViolations('operations/applications/src/admin/operation-batches.ts', "import { setupTelemetry as concrete } from '../../../../observability/telemetry/src/telemetry.js'; interface Capability { request: Pick<ReturnType<typeof concrete>, 'observe'> }").length, 1)
  assert.deepEqual(responsibilityViolations('operations/applications/src/routes/operations.ts', "import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'; interface Capability { request: { observe: ObserveService } }"), [])
  assert.deepEqual(responsibilityViolations('framework/service/business-host/src/runtime/server.ts', "import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'; function assemble(telemetry: ReturnType<typeof setupTelemetry>) {}"), [])
  assert.equal(responsibilityViolations('framework/client/ui/src/contracts/contributions.ts', 'export interface ExtensionState { enabled: boolean; version: string }').length, 1)
  assert.deepEqual(responsibilityViolations('framework/client/plugins/contracts/extension-state.ts', 'export interface ExtensionState { enabled: boolean; version: string }'), [])
  assert.equal(responsibilityViolations('framework/client/ui/src/extension-runtime.tsx', "import { observeBrowserOperation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'").length, 1)
  assert.deepEqual(responsibilityViolations('framework/client/ui/src/app.tsx', "import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'"), [])
  assert.equal(responsibilityViolations('framework/client/ui/src/client-management/apply-updates.ts', "import { tracedJson } from '../../../../../observability/telemetry/src/adapters/browser/telemetry.js'").length, 1)
  assert.equal(responsibilityViolations('operations/devices/src/routes/fleet.ts', "import { releaseEvidence } from '../../../../observability/diagnostics/src/observability/index.js'").length, 1)
  assert.deepEqual(responsibilityViolations('console/src/routes/release-evidence.ts', "import { releaseEvidence } from '../../../observability/diagnostics/src/observability/index.js'"), [])
  assert.equal(responsibilityViolations('operations/applications/src/routes/new-route.ts', "const route = '/api/node/uninstall'").length, 1)
  assert.deepEqual(responsibilityViolations('operations/devices/src/routes/lifecycle.ts', "const route = '/api/node/uninstall'"), [])
  for (const owner of ['installation', 'plugins', 'updates']) {
    const path = `framework/client/${owner}/src/example.ts`
    for (const statement of [
      "import type { FrozenHostPlan } from '../../../../operations/applications/deployment/contracts/deployment-plan.js'",
      "export { verifyIsolatedMembers } from '../../../../operations/applications/deployment/src/runtime/deployment-isolation.js'",
      "const policy = await import('../../../../operations/applications/deployment/src/runtime/deployment-plan.js')",
    ]) assert.equal(responsibilityViolations(path, statement).length, 1, statement)
  }
  assert.equal(responsibilityViolations('operations/devices/src/example.ts', "import { startDaemon } from '../../../framework/client/daemon/src/runtime.js'").length, 1)
  assert.equal(responsibilityViolations('framework/client/installation/src/desktop.ts', "import { CliRegistry } from '../../cli/src/registry.js'").length, 1)
  assert.deepEqual(responsibilityViolations('framework/client/installation/src/desktop.ts', "import { runInstalledManagementCommand } from '../../cli/src/installed-management.js'"), [])
  assert.equal(responsibilityViolations('operations/applications/deployment/install/server/install-server.ts', "import { checkedPgUrl } from '../../../../../framework/service/business-host/src/database/pg-url.js'").length, 1)
  assert.deepEqual(responsibilityViolations('operations/applications/deployment/install/server/install-server.ts', "import { checkedPgUrl } from '../../../../../framework/shared/database-contracts/pg-url.js'"), [])
  assert.equal(responsibilityViolations('framework/client/installation/src/install-plan.ts', "import { releasePlanner } from '../../../../engineering/release/src/release-plan.js'").length, 1)
  assert.deepEqual(responsibilityViolations('framework/client/installation/src/install-plan.ts', "import { releasePlanner } from '../../../shared/dependencies/release-planner.js'; import { releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'"), [])
  assert.equal(responsibilityViolations('operations/applications/deployment/src/routes/new-publication.ts', "import { commitNpmReleaseCatalog as commit } from '../../../../../engineering/release/src/npm-release-catalog.js'").length, 1)
  assert.deepEqual(responsibilityViolations('operations/applications/deployment/src/routes/new-publication.ts', "import { fetchNpmReleaseCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'"), [])
  assert.equal(responsibilityViolations('operations/applications/deployment/src/catalog.ts', "import { signedArchiveUrl } from '../../../../engineering/release/src/artifact-archive.js'").length, 1)
  assert.deepEqual(responsibilityViolations('operations/applications/deployment/install/server/download-installation.ts', "import { exportNpmArtifact } from '../../../../../engineering/release/src/npm-artifact-export.js'"), [])
  assert.equal(responsibilityViolations('framework/client/core/src/extensions/new-host.ts', "import { readFile as readInventory } from 'node:fs/promises'").length, 1)
  assert.deepEqual(responsibilityViolations('framework/client/core/src/extensions/new-host.ts', "import type { ExtensionInventory } from '../../../../../operations/applications/contracts/custom-extension.js'; const resource = Buffer.from('page')"), [])
  for (const filename of ['platform.json', 'recovery-operations.json', 'recovery-events.ndjson']) {
    assert.equal(responsibilityViolations('framework/client/daemon/src/new-runtime.ts', `const file = '${filename}'`).length, 1)
  }
  assert.deepEqual(responsibilityViolations('framework/client/updates/src/daemon-management.ts', "const file = 'platform.json'"), [])
  assert.deepEqual(responsibilityViolations('observability/telemetry/src/adapters/daemon/recovery-journal.ts', "const file = 'recovery-events.ndjson'"), [])
  assert.equal(responsibilityViolations('framework/client/core/src/new-request.ts', "const accountPlugin = 'account-access'").length, 1)
  assert.equal(responsibilityViolations('framework/client/gateway/src/server.ts', "const authPlugin = 'auth-management'").length, 1)
  assert.equal(responsibilityViolations('framework/client/plugins/src/bundle-host.ts', "const accountPlugin = 'account-access'").length, 1)
  assert.equal(responsibilityViolations('framework/shared/plugin-isolation/isolated-plugin.ts', "const authPlugin = 'auth-management'").length, 1)
  assert.equal(responsibilityViolations('framework/client/remote/src/bootstrap.ts', "const accountPlugin = 'account-access'").length, 1)
  assert.deepEqual(responsibilityViolations('framework/client/core/src/new-request.ts', 'accountAccess.didCall(pluginId, input)'), [])
  assert.equal(responsibilityViolations('console/src/routes/identity.ts', "const route = '/api/nodes/enroll'").length, 1)
  assert.deepEqual(responsibilityViolations('operations/devices/src/routes/registration.ts', "const route = '/api/nodes/enroll'"), [])
  assert.equal(responsibilityViolations('console/src/ui/new-page.ts', 'const script = "function renderTraces(records) {}"').length, 1)
  assert.equal(responsibilityViolations('console/src/ui/new-page.ts', 'function showDeploymentPreview(selection) {}').length, 1)
  assert.deepEqual(responsibilityViolations('console/src/ui/admin.ts', 'const html = \'<div id="control-server-root"></div>\''), [])
  assert.deepEqual(responsibilityViolations('observability/diagnostics/ui/client/views/diagnostics.tsx', 'function renderTraces(records) {}'), [])
  assert.equal(responsibilityViolations('operations/applications/deployment/src/routes/new-query.ts', "import type { createAdminDeploymentService as factory } from '../admin/deployments.js'; type Service = ReturnType<typeof factory>").length, 1)
  assert.equal(responsibilityViolations('operations/applications/deployment/src/routes/new-query.ts', "import { deploymentDetail } from '../delivery/deployment-query.js'").length, 1)
  assert.deepEqual(responsibilityViolations('operations/applications/deployment/src/routes/new-query.ts', "import type { AdminDeploymentService } from '../../contracts/admin-deployment.js'"), [])
  assert.equal(responsibilityViolations('operations/applications/src/routes/config.ts', 'state.current.configDesired = next').length, 1)
  assert.deepEqual(responsibilityViolations('operations/applications/src/admin/runtime-config.ts', 'state.current.configDesired = next'), [])
  const publicationConsumer = 'operations/applications/deployment/src/new-catalog.ts'
  for (const source of [
    "import * as publication from '../../../../engineering/release/src/npm-release-catalog.js'",
    "export { commitNpmReleaseCatalog as commit } from '../../../../engineering/release/src/npm-release-catalog.js'",
    "export * from '../../../../engineering/release/src/npm-release-catalog.js'",
    "const publication = await import('../../../../engineering/release/src/npm-release-catalog.js')",
    "const publication = require('../../../../engineering/release/src/npm-release-catalog.js')",
    "type Commit = typeof import('../../../../engineering/release/src/npm-release-catalog.js').commitNpmReleaseCatalog",
    "import { commitNpmReleaseCatalog as commit } from '../../../../engineering/release/src/npm-release-catalog.ts'",
  ]) assert.equal(responsibilityViolations(publicationConsumer, source).length, 1, source)
  assert.deepEqual(responsibilityViolations(publicationConsumer, "export { fetchNpmReleaseCatalog as read } from '../../../../engineering/release/src/npm-release-catalog.js'"), [])
  for (const source of ["import fs from 'node:fs'", "export type { IncomingMessage } from 'node:http'", "const fs = require('fs')", "const fs = await import('node:fs')"]) {
    assert.equal(responsibilityViolations('framework/client/ui/src/new-widget.ts', source).length, 1, source)
  }
  assert.equal(responsibilityViolations('operations/applications/ui/client/new-page.ts', "import { readFile } from 'node:fs/promises'").length, 1)
  assert.equal(responsibilityViolations('framework/client/core/src/new-host.ts', "import { install } from '../../../../operations/applications/src/client/install.js'").length, 1)
  assert.equal(responsibilityViolations('framework/client/core/src/new-request.ts', "import { start } from '../../daemon/src/runtime.js'").length, 1)
  assert.deepEqual(responsibilityViolations('framework/client/core/src/new-host.ts', "import type { CustomExtensionInstallation } from '../../../../framework/client/plugins/contracts/custom-extension.js'"), [])
  assert.deepEqual(responsibilityViolations('framework/client/core/src/runtime.ts', "import { create } from '../../../../framework/client/plugins/src/installation-services.js'"), [])
})

caseTest('module cycle analysis keeps type edges and resolves reexports and literal dynamic imports', { category: 'harness', reason: 'Type erasure and delayed loading do not hide a source ownership cycle; runtime edges remain separately inspectable.' }, () => {
  const graph = new Map([
    ['framework/a.ts', "export type { Value } from './b.js'"],
    ['framework/b.ts', "type Back = import('./a.js').Value"],
    ['engineering/a.ts', "export { checked } from './b.js'"],
    ['engineering/b.ts', "const catalog = import('./a.js')"],
    ['operations/consumer.ts', "import type { Value } from '../framework/a.js'"],
  ])
  assert.deepEqual(moduleCycles(graph), [['engineering/a.ts', 'engineering/b.ts'], ['framework/a.ts', 'framework/b.ts']])
  assert.deepEqual(moduleCycles(graph, false), [['engineering/a.ts', 'engineering/b.ts']])
  assert.equal(sourceReferences('framework/b.ts', graph.get('framework/b.ts')!)[0]!.typeOnly, true)
  assert.deepEqual(moduleCycles(new Map([['framework/a.ts', 'export interface Value {}'], ['framework/b.ts', "import type { Value } from './a.js'"]])), [])
})

caseTest('hook capabilities keep unrelated plugins and private delivery code outside their public boundary', { category: 'harness', reason: 'Protects the portable hook handler seam and rejects retired business/shared hook paths and private delivery internals.' }, () => {
  assert.deepEqual(sourceBoundaryViolations('business/foundation/hook-management/src/client/native/local-handler.ts', "import { value } from '../../../../../../framework/shared/hook-delivery/contracts/hook-handler.js'"), [])
  assert.equal(isPublicSourceContract('framework/shared/hook-delivery/contracts/hook-handler.ts'), true)
  assert.equal(isPublicSourceContract('framework/shared/hook-delivery/hook-handler.ts'), false)
  assert.equal(isPublicSourceContract('framework/shared/hook-delivery/hook-delivery.ts'), false)
  for (const [file, target] of [
    ['business/foundation/hook-management/src/client/native/code-hooks.ts', '../../../../../shared/configuration-files/native-files.js'],
    ['business/domain/hook-writer-git/src/client/index.ts', '../../../../shared/hook-writer/contract.js'],
    ['business/domain/unrelated/src/business.ts', '../../../shared/hook-writer/contract.js'],
    ['business/shared/hook-writer/registry.ts', '../../foundation/hook-management/src/business.js'],
    ['business/foundation/hook-management/src/client/native/local-handler.ts', '../../../../../../framework/shared/hook-delivery/hook-delivery.js'],
  ]) assert.ok(sourceBoundaryViolations(file!, `import { value } from '${target}'`).length > 0, file)
})

caseTest('scm client core stays a named-consumer framework seam with a public contract', { category: 'harness', reason: 'The generic SCM client moved out of the business shared scope; only the two declared consumers may import its implementation files, and the retired business/shared home is no longer whitelisted.' }, () => {
  const allowed = [
    ['business/domain/code-attribution/src/service/scm-registry.ts', '../../../../../framework/shared/scm/contract.js'],
    ['business/domain/code-attribution/src/service/index.ts', '../../../../../framework/shared/scm/scm-client.js'],
    ['business/domain/code-attribution/src/service/attribution-diff.ts', '../../../../../framework/shared/scm/pure.js'],
    ['business/foundation/scm-platform/src/service/index.ts', '../../../../../framework/shared/scm/github.js'],
    ['business/foundation/scm-platform/src/service/index.ts', '../../../../../framework/shared/scm/gitcode.js'],
    ['business/foundation/scm-platform/src/service/operations.ts', '../../../../../framework/shared/scm/transport.js'],
  ]
  for (const [file, target] of allowed) assert.deepEqual(sourceBoundaryViolations(file!, `import { value } from '${target}'`), [], file)
  assert.equal(isPublicSourceContract('framework/shared/scm/contract.ts'), true)
  for (const file of ['framework/shared/scm/github.ts', 'framework/shared/scm/codehub.ts', 'framework/shared/scm/gitcode.ts', 'framework/shared/scm/transport.ts', 'framework/shared/scm/pure.ts', 'framework/shared/scm/scm-client.ts']) {
    assert.equal(isPublicSourceContract(file), false, file)
  }
  for (const [file, target] of [
    ['business/domain/team-collaboration/src/service/index.ts', '../../../../../framework/shared/scm/github.js'],
    ['business/domain/data-platform/src/service/index.ts', '../../../../../framework/shared/scm/scm-client.js'],
    ['business/domain/session-management/src/service/index.ts', '../../../../../framework/shared/scm/scm-client.js'],
    ['business/foundation/team-groups/src/service/index.ts', '../../../../../framework/shared/scm/scm-client.js'],
    ['business/domain/code-attribution/src/service/index.ts', '../../../../shared/scm-connector/contract.js'],
  ]) assert.ok(sourceBoundaryViolations(file!, `import { value } from '${target}'`).length > 0, file)
})

caseTest('data-platform UI consumes only its SDK workspace seams and rejects retired business/shared project-ui', { category: 'harness', reason: 'Project session UI consumes @icode-teams/plugin-sdk/ui/workspace while retired business/shared/project-ui imports are rejected.' }, () => {
  const consumer = 'business/domain/data-platform/src/client/ui/shared.ts'
  assert.ok(sourceOwnershipViolations(consumer, "import { invokeUiTask } from '../../../../../shared/project-ui/data-platform-call.js'").length > 0)
  assert.ok(sourceOwnershipViolations(consumer, "import { mountReact } from '../../../../../shared/project-ui/components.js'").length > 0)
  assert.ok(sourceOwnershipViolations('business/domain/data-platform/src/client/ui/settings.ts', "import { invokeUiTask } from '../../../../../shared/project-ui/data-platform-call.js'").length > 0)
  const sessionConsumer = 'business/domain/session-management/src/client/ui/project-sessions.tsx'
  assert.ok(sourceOwnershipViolations(sessionConsumer, "import { invokeUiTask } from '../../../../../shared/project-ui/data-platform-call.js'").length > 0)
  assert.ok(sourceOwnershipViolations(sessionConsumer, "import { mountReact } from '../../../../../shared/project-ui/components.js'").length > 0)
})

caseTest('project blueprint YAML parser stays inside project-blueprint and rejects retired business/shared consumers', {
  category: 'harness', reason: 'Blueprint YAML parsing moved into business/domain/project-blueprint/src/shared/ and retired business/shared/project-blueprint is rejected.',
}, () => {
  assert.ok(sourceOwnershipViolations('business/shared/project-blueprint/blueprint-yaml.ts', "import { load } from 'js-yaml'; import { checkedProjectBlueprint } from '../project-contracts/blueprint.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/project-blueprint/src/client/blueprint-local.ts', "import { parseBlueprintYaml } from '../../../../shared/project-blueprint/blueprint-yaml.js'").length)
  assert.ok(sourceOwnershipViolations('business/foundation/project-management/src/client/blueprint-local.ts', "import { parseBlueprintYaml } from '../../../../shared/project-blueprint/blueprint-yaml.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/team-collaboration/src/client/index.ts', "import { parseBlueprintYaml } from '../../../../shared/project-blueprint/blueprint-yaml.js'").length)
})

caseTest('architecture region shares verified project inputs without importing the project manager implementation', {
  category: 'harness', reason: 'Keep project-architecture on @icode-teams/plugin-sdk seams and reject project-management internals and retired business/shared/project-git.',
}, () => {
  const client = 'business/domain/project-architecture/src/client/'
  assert.deepEqual(sourceOwnershipViolations(client+'project-architecture.ts', "import { buildGitEnvironment } from '@icode-teams/plugin-sdk/node/git-environment'"), [])
  assert.ok(sourceOwnershipViolations(client+'project-architecture.ts', "import { buildGitEnvironment } from '@icode-teams/plugin-sdk/node'").length)
  assert.ok(sourceOwnershipViolations(client+'project-architecture.ts', "import '../../../../shared/project-git/git-environment.js'").length)
  assert.ok(sourceOwnershipViolations(client+'index.ts', "import '../../../../foundation/project-management/src/client/bindings.js'").length)
  assert.ok(sourceOwnershipViolations(client+'ui/index.tsx', "import '../../../../../shared/project-git/git-environment.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/project-architecture/src/service/index.ts', "import '../../../../shared/project-git/git-environment.js'").length)
})

caseTest('native environment reader is limited to framework and SDK node seams instead of direct business imports', {
  category: 'harness', reason: 'Business plugins consume native environment helpers via @icode-teams/plugin-sdk/node rather than direct relative imports into framework/shared/process-environment.',
}, () => {
  for (const [file, target] of [
    ['business/foundation/project-management/src/client/repository.ts', '../../../../../framework/shared/process-environment/windows-environment.js'],
    ['business/foundation/project-management/src/client/ui/index.ts', '../../../../../../framework/shared/process-environment/environment.js'],
    ['business/foundation/project-management/src/service/index.ts', '../../../../../framework/shared/process-environment/environment.js'],
    ['business/foundation/agent-management/src/client/index.ts', '../../../../../framework/shared/process-environment/environment.js'],
    ['business/shared/local-terminal/windows-environment.ts', '../../../framework/shared/process-environment/environment.js'],
    ['business/shared/local-terminal/launch.ts', '../../../framework/shared/process-environment/environment.js'],
  ]) assert.ok(sourceOwnershipViolations(file!, `import '${target}'`).length)
})

caseTest('current responsibility sources obey the confirmed public boundaries and have no module cycles', { category: 'harness', reason: 'Protects the six actual owner trees, including new files, and the four identified type/runtime cycles.' }, async () => {
  const sources = await collectResponsibilitySources(projectRoot)
  for (const owner of ['business', 'framework', 'operations', 'observability', 'engineering', 'console']) {
    assert.ok([...sources.keys()].some(file => file.startsWith(`${owner}/`)), `missing owner: ${owner}`)
  }
  const violations = [...sources].flatMap(([file, source]) => [
    ...sourceBoundaryViolations(file, source),
    ...(uiMountBypass(file, source) ? [`${file}: native UI mounting must use the application composition and common adapter`] : []),
    ...(managementObservationBypass(resolve(projectRoot, file), source) ? [`${file}: native management must use the observed executor`] : []),
  ])
  const cycles = moduleCycles(sources)
  assert.deepEqual({ violations, cycles }, { violations: [], cycles: [] })
})

interface Area { root: string; kind?: 'platform' | 'business' | 'shared'; scope?: string; side?: string }

function area(path: string): Area | undefined {
  const parts = path.split('/')
  if (!roots.has(parts[0])) return
  if (parts[0] !== 'plugins') return { root: parts[0] }
  if (!['platform', 'business', 'shared'].includes(parts[1]) || !parts[2]) return
  return { root: 'plugins', kind: parts[1] as Area['kind'], scope: parts[2], side: ['client', 'service'].includes(parts[3]) ? parts[3] : undefined }
}

const contract = (path: string) => /(?:^|\/)contract(?:\.[cm]?[jt]sx?|\/)/.test(path)
const allowedExternal = (from: string) => area(from)?.root !== 'protocol' && !contract(from)
const browserGatewayModules = new Set(['client/gateway/local-state.ts', 'client/gateway/telemetry.ts'])
const browserRuntimeModules = new Set(['runtime/telemetry-record.ts'])
const browserSource = (path: string) => browserRuntimeModules.has(path) || path.startsWith('client/ui/') || browserGatewayModules.has(path)

function allowedDependency(from: string, to: string): boolean {
  const source = area(from)
  const target = area(to)
  if (!source || !target) return false
  if (target.root === 'protocol') return true
  if (contract(from) && !contract(to)) return false
  if (browserRuntimeModules.has(from)) return browserRuntimeModules.has(to)
  if (browserSource(from)) return to.startsWith('client/ui/') || browserGatewayModules.has(to) || browserRuntimeModules.has(to)
  if (source.root === 'client' && target.root === 'client') {
    const sourceProcess = from.split('/')[1]
    const targetProcess = to.split('/')[1]
    if (sourceProcess === targetProcess) return true
    if (sourceProcess === 'gateway' && targetProcess === 'ui') return true
    return sourceProcess === 'cli' && to === 'client/gateway/local-state.ts'
  }
  if (source.root === 'control' && target.root === 'plugins' && target.kind === 'platform' && contract(to)) return true
  if (source.root === 'plugins' && source.side === 'client' && to === 'client/gateway/telemetry.ts') return true
  if (from === 'plugins/business/workflow-designer/ui-graph.ts' && to === 'plugins/shared/diagram/layout.ts') return true
  if (to === 'runtime/file-lock.ts' && source.root === 'plugins' && (source.kind === 'business' || ['plugins/shared/agent-protocol/configuration-store.ts', 'plugins/shared/agent-work/configuration-session.ts'].includes(from))) return true
  if (target.root === 'runtime') return ['runtime', 'client', 'service', 'control'].includes(source.root)
  if (source.root !== 'plugins') return source.root === target.root
  if (target.root !== 'plugins') return false
  if (from === 'plugins/business/team-collaboration/ui.ts' && to === 'plugins/shared/assistant-contracts/contract/contract.ts') return true
  if (source.kind === 'shared') {
    if (target.kind !== 'shared') return false
    if (source.scope === target.scope) return true
    if (from === 'plugins/shared/intake-contracts/contract.ts' && ['plugins/shared/project-contracts/contract.ts', 'plugins/shared/agent-contracts/contract/work-launch.ts'].includes(to)) return true
    const sharedDependencies: Record<string, string[]> = {
      'agent-adapter-registry': ['agent-contracts', 'agent-protocol'],
      'agent-work': ['agent-contracts'],
      'agent-contracts': ['agent-protocol'],
      'agent-ui': ['agent-protocol'],
      'configuration-files': ['agent-protocol'],
      'hook-writer': ['agent-protocol'],
      'local-terminal': ['agent-contracts'],
    }
    return (sharedDependencies[source.scope ?? ''] ?? []).includes(target.scope ?? '')
  }
  if (target.kind === 'shared' && source.kind === 'business' && source.scope === 'team-collaboration' && target.scope === 'team-collaboration-contracts') return true
  if (source.scope === 'requirement-intake' && ['plugins/shared/agent-contracts/contract/work-launch.ts', 'plugins/shared/agent-contracts/contract/work-report.ts'].includes(to)) return true
  if (source.kind === 'business' && ['team-collaboration', 'requirement-intake'].includes(source.scope ?? '') && to === 'plugins/shared/agent-work/progress-session.ts') return true
  if (to === 'plugins/shared/intake-contracts/contract.ts') return source.kind === 'business' && ['requirement-intake', 'team-collaboration'].includes(source.scope ?? '')
  if (to === 'plugins/shared/project-git/contract/git-environment.ts') return from === 'plugins/business/project-management/client/repository.ts'
  if (to === 'plugins/shared/project-contracts/contract.ts') return source.kind === 'business' && ['project-management', 'agent-management', 'agent-execution', 'requirement-intake', 'collaboration-workflow', 'team-collaboration', 'environment-management'].includes(source.scope ?? '')
  if (to === 'plugins/shared/collaboration-workflow-contracts/contract.ts') return source.kind === 'business' && ['collaboration-workflow', 'team-collaboration'].includes(source.scope ?? '')
  if (target.kind === 'shared' && target.scope === 'project-ui') return (source.kind === 'business' || source.scope === 'project-management') && ['project-management', 'team-collaboration', 'requirement-intake', 'collaboration-workflow', 'environment-management'].includes(source.scope ?? '')
  if (['plugins/business/project-management/cli.ts', 'plugins/business/project-management/business.ts', 'plugins/platform/project-management/cli.ts', 'plugins/platform/project-management/business.ts', 'plugins/business/environment-management/cli.ts', 'plugins/business/environment-management/business.ts'].includes(from) && to === 'plugins/shared/agent-contracts/contract/work-invocation.ts') return true
  if (target.kind === 'shared') return source.kind === 'business' && ['agent-management', 'agent-resources', 'hook-management', 'hook-writer-git', 'agent-adapter-icode', 'agent-adapter-opencode', 'agent-adapter-codex', 'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy', 'agent-execution', 'team-collaboration'].includes(source.scope ?? '') && ['agent-protocol', 'agent-contracts', 'agent-adapter-registry', 'agent-ui', 'configuration-files', 'hook-writer', 'local-terminal'].includes(target.scope ?? '')
  if (source.kind === 'platform') {
    if (target.kind !== 'platform') return false
    return source.scope === target.scope || contract(to)
  }
  if (target.kind === 'platform') return contract(to)
  if (target.kind !== 'business' || source.scope !== target.scope) return false
  return !source.side || !target.side || source.side === target.side
}

function databaseBoundaryViolation(from: string, specifier: string, to?: string): boolean {
  if (specifier === 'pg') return from !== 'runtime/pg.ts'
  if (to === 'runtime/pg.ts') return !['runtime/pg-config.ts', 'service/runtime/server.ts', 'service/bundle/plugin-database.ts'].includes(from)
  if (to === 'runtime/pg-config.ts') return from !== 'service/runtime/index.ts'
  return false
}

assert.equal(databaseBoundaryViolation('plugins/business/data-access/data-platform-source.ts', 'pg'), true)
assert.equal(databaseBoundaryViolation('plugins/business/data-access/store.ts', 'pg'), true)
assert.equal(databaseBoundaryViolation('plugins/business/data-access/server.ts', 'pg'), true)

async function files(directory: string): Promise<string[]> {
  const output: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) output.push(...await files(path))
    else output.push(path)
  }
  return output
}

function imports(path: string, source: string): string[] {
  const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false)
  const output: string[] = []
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) output.push(node.moduleSpecifier.text)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      const argument = node.arguments[0]
      output.push(argument && ts.isStringLiteralLike(argument) ? argument.text : '<dynamic-module>')
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return output
}

async function productionTypeScript(directory: string): Promise<string[]> {
  const output: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!['tests', 'docs', 'node_modules', 'dist', 'coverage'].includes(entry.name)) output.push(...await productionTypeScript(resolve(directory, entry.name)))
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) output.push(resolve(directory, entry.name))
  }
  return output
}

function privateConsoleImports(file: string, source: string): string[] {
  const from = relative(projectRoot, file).split(sep).join('/')
  if (from.startsWith('console/')) return []
  return imports(file, source).filter(specifier => {
    if (!specifier.startsWith('.')) return false
    const target = relative(projectRoot, resolve(dirname(file), specifier)).split(sep).join('/')
    return target.startsWith('console/src/')
  })
}

function contractImplementationImports(file: string, source: string): string[] {
  const from = relative(projectRoot, file).split(sep).join('/')
  if (!from.split('/').includes('contracts')) return []
  return imports(file, source).filter(specifier => {
    if (!specifier.startsWith('.')) return false
    const target = relative(projectRoot, resolve(dirname(file), specifier)).split(sep).join('/')
    return target.includes('/src/') && !target.includes('/contracts/')
  })
}

function managementObservationBypass(file: string, source: string): boolean {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false)
  let bypass = false
  const protectedModules = /framework\/client\/installation\/src\/management\/(?:lifecycle|launchd|systemd|scheduled-tasks|probe)\.(?:js|ts)$/
  const visit = (node: ts.Node) => {
    let specifier: string | undefined
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      const typeOnly = clause?.isTypeOnly || (!clause?.name && bindings && ts.isNamedImports(bindings) && bindings.elements.every(e => e.isTypeOnly))
      if (!typeOnly) specifier = node.moduleSpecifier.text
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) specifier = node.moduleSpecifier.text
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require') && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) specifier = node.arguments[0].text
    if (specifier?.startsWith('.') && protectedModules.test(resolve(dirname(file), specifier).split(sep).join('/'))
      && !file.replaceAll('\\', '/').endsWith('/framework/client/installation/src/management/execute.ts')) bypass = true
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return bypass
}

function uiMountBypass(file: string, source: string): boolean {
  file = file.replace(/^framework\/client\/ui\/src\//, 'client/ui/')
  if (!file.startsWith('client/ui/')) return false
  const adapter = file === 'client/ui/components/extension-contribution.tsx'
  const runtime = file === 'client/ui/extension-runtime.tsx'
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let bypass = false
  let wrappedMount = false
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const target = posix.normalize(posix.join('/src', posix.dirname(file), node.moduleSpecifier.text)).replace(/\.js$/, '.tsx')
      if (target === '/src/client/ui/extension-runtime.tsx' && !adapter) {
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause
          if (clause && !clause.isTypeOnly) {
            const names = clause.namedBindings
            if (clause.name || names && ts.isNamespaceImport(names)) bypass = true
            if (names && ts.isNamedImports(names) && names.elements.some(e => !e.isTypeOnly && ['mountContribution', 'ExtensionPage'].includes((e.propertyName ?? e.name).text))) bypass = true
          }
        } else if (!node.isTypeOnly && (!node.exportClause || ts.isNamedExports(node.exportClause) && node.exportClause.elements.some(e => ['mountContribution', 'ExtensionPage'].includes((e.propertyName ?? e.name).text)))) bypass = true
      }
      if (target === '/src/client/ui/components/extension-contribution.tsx' && !['client/ui/app.tsx', 'client/ui/components/global-tools.tsx'].includes(file)) bypass = true
    }
    if (ts.isCallExpression(node)) {
      const expression = node.expression
      if (!runtime && ts.isPropertyAccessExpression(expression) && expression.name.text === 'mount') bypass = true
      if (expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(expression) && expression.text === 'require') {
        const argument = node.arguments[0]
        if (argument && ts.isStringLiteralLike(argument) && /(?:extension-runtime|extension-contribution)\.js$/.test(argument.text)) bypass = true
      }
    }
    if (ts.isBinaryExpression(node) && ['===', '!==', '==', '!='].includes(node.operatorToken.getText(parsed))) {
      for (const [property, value] of [[node.left, node.right], [node.right, node.left]]) {
        if (ts.isPropertyAccessExpression(property) && property.name.text === 'bundleId' && ts.isStringLiteralLike(value)) bypass = true
      }
    }
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(parsed) === 'ExtensionErrorBoundary' && node.children.some(child => ts.isJsxSelfClosingElement(child) && child.tagName.getText(parsed) === 'MountedContribution')) wrappedMount = true
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return bypass || adapter && !wrappedMount
}

const sourcePath = (file: string) => {
  const path = relative(projectRoot, file).split(sep).join('/')
  const candidates = [path, path.replace(/\.js$/, '.ts'), path.replace(/\.js$/, '.tsx')]
  const mapped = candidates.find(candidate => sourcePathMap[candidate])
  if (mapped) return sourcePathMap[mapped]
  const existing = candidates.find(candidate => existsSync(resolve(projectRoot, candidate)))
  if (!existing) return path
  const domain = /^business\/(domain|foundation)\/([^/]+)\/src\/(client|service)\/(.+)$/.exec(existing)
  if (domain) return `plugins/${domain[1] === 'domain' ? 'business' : 'platform'}/${domain[2]}/${domain[3]}/${domain[4]}`
  const contracts = /^business\/(domain|foundation)\/([^/]+)\/contracts\/(.+)$/.exec(existing)
  if (contracts) return `plugins/${contracts[1] === 'domain' ? 'business' : 'platform'}/${contracts[2]}/contract/${contracts[3]}`
  const shared = /^business\/shared\/([^/]+)\/(.+)$/.exec(existing)
  if (shared) return `plugins/shared/${shared[1]}/contract/${shared[2]}`
  return path
}

caseTest('new physical source imports retain plugin ownership and side boundaries', { category: 'harness', reason: 'Automatically discovered new sources must remain subject to the same legacy projection boundary as mapped files.' }, () => {
  const resolveSource = (file: string) => sourcePath(resolve(projectRoot, file))
  const service = resolveSource('business/domain/team-collaboration/src/service/task-kernel.js')
  const client = resolveSource('business/domain/team-collaboration/src/client/task-kernel-cli.js')
  const other = resolveSource('business/domain/collaboration-workflow/src/service/index.js')
  const pluginContract = resolveSource('business/domain/team-collaboration/contracts/task-kernel.js')
  assert.equal(allowedDependency('plugins/business/team-collaboration/service/index.ts', service), true)
  assert.equal(allowedDependency('plugins/business/team-collaboration/service/index.ts', client), false)
  assert.equal(allowedDependency('plugins/business/team-collaboration/service/index.ts', other), false)
  assert.equal(allowedDependency('plugins/business/team-collaboration/contract.ts', pluginContract), true)
  assert.equal(allowedDependency('plugins/business/team-collaboration/service/index.ts', resolveSource('business/domain/team-collaboration/src/service/nonexistent.js')), false)
})

function misplacedDomainTypes(source: string): string[] {
  const parsed = ts.createSourceFile('contracts.ts', source, ts.ScriptTarget.Latest, false)
  return parsed.statements.filter(node => ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node))
    .map(node => node.name.text).filter(name => ['UserSummary', 'UserGroup', 'UserGroupMember', 'GroupRecord', 'GroupMemberRecord', 'DirectoryUser', 'BusinessSession'].includes(name))
}

function directLogOutput(source: string): boolean {
  const parsed = ts.createSourceFile('plugin.ts', source, ts.ScriptTarget.Latest, false)
  let found = false
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && /^(?:console\.(?:log|info|warn|error|debug|trace)|process\.(?:stdout|stderr)\.write)$/.test(node.expression.getText(parsed))) found = true
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

caseTest('formal source tree keeps runtime and plugin ownership boundaries', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  await Promise.all(formalSources.map(path => access(resolve(projectRoot, path))))

  const violations: string[] = []
  for (const path of formalSources) {
    const file = resolve(projectRoot, path)
    const from = sourcePath(file)
    const source = await readFile(file, 'utf8')
    if (/\.[cm]?[jt]sx?$/.test(from)) {
      violations.push(...sourceBoundaryViolations(path, source))
      if (uiMountBypass(from, source)) violations.push(`${from}: native UI mounting must use the application composition and common adapter`)
      if (!area(from)) violations.push(`${from}: source is outside a recognized architecture area`)
      if (area(from)?.root === 'protocol') for (const name of misplacedDomainTypes(source)) violations.push(`${from}: ${name} belongs to its platform plugin contract`)
      for (const specifier of imports(file, source)) {
        if (browserSource(from) && isBuiltin(specifier)) violations.push(`${from}: browser code must not import Node module ${specifier}`)
        const isPureSdkContract = specifier === '@icode-teams/plugin-sdk/host'
          || specifier.startsWith('@icode-teams/plugin-sdk/host/')
          || specifier === '@icode-teams/plugin-sdk/foundation'
          || specifier.startsWith('@icode-teams/plugin-sdk/foundation/')
        if (!allowedExternal(from) && !specifier.startsWith('.') && !isPureSdkContract && !isPureInternalPackageContract(path, specifier)) violations.push(`${from}: pure contract must not import external runtime ${specifier}`)
        const to = specifier.startsWith('.') ? sourcePath(resolve(dirname(file), specifier)) : undefined
        if (databaseBoundaryViolation(from, specifier, to)) violations.push(`${from}: database infrastructure belongs to the Service Host`)
        if (!to) continue
        if (to.startsWith('../') || area(to) && !allowedDependency(from, to)) violations.push(`${from}: forbidden dependency on ${to}`)
      }
      if (area(from)?.root === 'control' && /\bICODE_PG_|\bPgConnection|\bpgStatus\b/.test(source)) violations.push(`${from}: Control must observe business persistence through Service APIs`)
      if (area(from)?.root === 'plugins' && /(?:<style\b|document\.(?:head|documentElement))/.test(source)) violations.push(`${from}: plugin UI must not inject global styles`)
      if (area(from)?.root === 'plugins' && directLogOutput(source)) violations.push(`${from}: plugin logs must use the host Logger`)
      if (area(from)?.root === 'plugins' && area(from)?.side === 'client' && source.includes('/api/telemetry')) violations.push(`${from}: browser plugin must use the shared browser telemetry API`)
    }
    if (file.endsWith('manifest.json')) {
      if (area(from)?.root !== 'plugins') violations.push(`${from}: plugin manifest must live under src/plugins`)
      else if (JSON.parse(source).ui && !isSupportedUiApi(JSON.parse(source).uiApi)) violations.push(`${from}: UI plugin must declare a supported uiApi`)
    }
    if (file.endsWith('.css') && area(from)?.root === 'plugins' && /(?:^|[},])\s*(?::root\b|html\b|body\b|\*)/m.test(source)) violations.push(`${from}: plugin stylesheet must not target global selectors`)
  }
  assert.deepEqual(violations, [])
})

caseTest('Control composes fleet, delivery, operations, and observability without duplicating Store ownership', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const discovered = await collectResponsibilitySources(projectRoot)
  const controlFiles = [...new Set([
    ...formalSources.filter(path => sourcePathMap[path].startsWith('control/') && path.endsWith('.ts')),
    ...[...discovered.keys()].filter(path => path.startsWith('console/src/') && path.endsWith('.ts')),
  ])].map(path => resolve(projectRoot, path))
  const sources = await Promise.all(controlFiles.map(file => readFile(file, 'utf8')))
  const assembly = sources.join('\n')
  const responsibilities = {
    fleet: 'operations/devices/src/fleet/index.ts',
    delivery: 'operations/applications/deployment/src/delivery/index.ts',
    operations: 'operations/applications/src/operations/index.ts',
    observability: 'observability/diagnostics/src/observability/index.ts',
  }
  const targets = controlFiles.flatMap((file, index) => imports(file, sources[index])
    .filter(specifier => specifier.startsWith('.'))
    .map(specifier => resolve(dirname(file), specifier).replace(/\.js$/, '.ts')))
  for (const [responsibility, path] of Object.entries(responsibilities)) {
    assert.ok(targets.includes(resolve(projectRoot, path)), `Control must compose ${responsibility}`)
    const source = await readFile(resolve(projectRoot, path), 'utf8')
    assert.doesNotMatch(source, /\b(?:readFile|writeFile|rename|createServer)\b/, `${responsibility} cannot create another Store or HTTP runtime`)
  }
  assert.equal((assembly.match(/interface Store\b/g) ?? []).length, 1, 'Control keeps one Store model')
  const server = await readFile(resolve(projectRoot, 'console/src/server.ts'), 'utf8')
  const context = await readFile(resolve(projectRoot, 'console/src/assembly/context.ts'), 'utf8')
  const calls = (name: string) => sources.reduce((total, source) => {
    const syntax = ts.createSourceFile('control.ts', source, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) total++
      ts.forEachChild(node, visit)
    }
    visit(syntax)
    return total
  }, 0)
  assert.equal(calls('createControlState'), 1, 'Control composes one business commit owner across all discovered assembly files')
  assert.match(context, /createControlState\(/, 'The shared context owns business persistence')
  assert.equal(calls('createObservationStore'), 1, 'Optional observations keep one independent queue')
  assert.match(context, /createObservationStore\(/)
  assert.match(server, /createControlApplication\(/, 'The full entry must use the production application lifecycle')
  for (let index = 0; index < controlFiles.length; index++) {
    const path = sourcePath(controlFiles[index])
    if (path.startsWith('control/routes/') || /control\/delivery\/(?:server-batch-runner|server-deployment-controller|change-set-controller)\.ts$/.test(path)) {
      assert.doesNotMatch(sources[index], /\b(?:writeFile|rename|createServer)\b/, `${path} cannot own persistence or another HTTP runtime`)
    }
  }
})

caseTest('architecture policy rejects cross-runtime and cross-business imports', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  assert.equal(allowedDependency('client/daemon/entry.ts', 'client/daemon/runtime.ts'), true)
  assert.equal(allowedDependency('client/daemon/entry.ts', 'plugins/business/agent-management/client/dsh/supervisor.ts'), false)
  assert.equal(allowedDependency('client/core/runtime.ts', 'runtime/http.ts'), true)
  assert.equal(allowedDependency('runtime/http.ts', 'protocol/contracts.ts'), true)
  assert.equal(allowedDependency('protocol/contracts.ts', 'runtime/http.ts'), false)
  assert.equal(allowedDependency('runtime/http.ts', 'client/core/runtime.ts'), false)
  assert.equal(allowedDependency('plugins/platform/account-access/contract.ts', 'runtime/http.ts'), false)
  assert.equal(allowedDependency('client/core/runtime.ts', 'protocol/client.ts'), true)
  assert.equal(allowedDependency('control/delivery/routes.ts', 'plugins/platform/team-groups/contract.ts'), true)
  assert.equal(allowedDependency('control/delivery/routes.ts', 'plugins/platform/team-groups/business.ts'), false)
  assert.equal(allowedDependency('client/core/runtime.ts', 'plugins/platform/team-groups/contract.ts'), false)
  assert.equal(allowedDependency('plugins/platform/team-groups/contract.ts', 'plugins/platform/team-groups/business.ts'), false)
  assert.equal(allowedDependency('plugins/platform/team-groups/contract.ts', 'plugins/platform/account-access/contract.ts'), true)
  assert.equal(allowedDependency('control/delivery/routes.ts', 'service/runtime/index.ts'), false)
  assert.equal(allowedDependency('plugins/business/agent-management/client/ui.ts', 'plugins/business/agent-management/client/model.ts'), true)
  assert.equal(allowedDependency('plugins/business/agent-management/client/ui.ts', 'plugins/business/agent-management/service/api.ts'), false)
  assert.equal(allowedDependency('plugins/business/agent-management/client/ui.ts', 'plugins/business/tool-management/client/api.ts'), false)
  assert.equal(allowedDependency('plugins/business/agent-execution/business.ts', 'plugins/business/agent-management/contract.ts'), false)
  assert.equal(allowedDependency('plugins/business/agent-execution/business.ts', 'plugins/business/agent-adapter-opencode/client/runtime.ts'), false)
  assert.equal(allowedDependency('plugins/business/agent-adapter-codex/client/chat.ts', 'plugins/business/agent-adapter-codex/client/app-server.ts'), true)
  assert.equal(allowedDependency('plugins/business/agent-execution/business.ts', 'plugins/business/agent-adapter-codex/client/app-server.ts'), false)
  assert.equal(allowedDependency('plugins/business/agent-adapter-pi/business.ts', 'plugins/shared/unrelated/contract.ts'), false)
  assert.equal(allowedDependency('plugins/business/project-management/ui.tsx', 'plugins/shared/project-ui/components.tsx'), true)
  assert.equal(allowedDependency('plugins/business/environment-management/ui.tsx', 'plugins/shared/project-ui/components.tsx'), true)
  assert.equal(allowedDependency('plugins/business/environment-management/service.ts', 'plugins/shared/project-contracts/contract.ts'), true)
  assert.equal(allowedDependency('plugins/business/environment-management/service.ts', 'plugins/shared/project-contracts/private.ts'), false)
  assert.equal(allowedDependency('plugins/business/environment-management/service.ts', 'plugins/business/project-management/store.ts'), false)
  assert.ok(sourceOwnershipViolations('business/domain/environment-management/src/service/project-environments.ts', "import { projectAuthorizationReadFence } from '../../../../shared/project-contracts/contract.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/environment-management/src/service/project-environments.ts', "import { store } from '../../../project-management/src/service/store.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/environment-management/src/client/cli.ts', "import { checkedWorkInvocationContext } from '../../../../shared/agent-contracts/work-invocation.js'").length)
  assert.ok(sourceOwnershipViolations('business/domain/environment-management/src/service/project-environments.ts', "import { privateValue } from '../../../../shared/agent-contracts/private.js'").length)

  assert.equal(allowedDependency('plugins/business/agent-management/ui.ts', 'plugins/shared/project-ui/components.tsx'), false)
  assert.equal(allowedDependency('plugins/business/collaboration-workflow/ui.ts', 'plugins/shared/project-ui/components.tsx'), true)
  assert.ok(sourceOwnershipViolations('business/domain/collaboration-workflow/src/client/ui/index.ts', `import type { WorkflowDefinition } from '../../../../../shared/project-ui/experience-contract.js'`).length)
  assert.ok(sourceOwnershipViolations('business/domain/collaboration-workflow/src/client/authoring.ts', `import type { WorkLaunchIntent } from '../../../../shared/agent-contracts/work-launch.js'`).length)
  const liveWorkflowUi = 'business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx'
  assert.ok(sourceOwnershipViolations(liveWorkflowUi, `import type { TaskTrialFile } from '../../../../../shared/project-ui/experience-contract.js'`).length)
  assert.ok(sourceOwnershipViolations(liveWorkflowUi, `import type { TaskTrialFile } from '../../../../../shared/team-collaboration-contracts/task-kernel.js'`).length)
  assert.deepEqual(sourceOwnershipViolations('business/domain/collaboration-workflow/src/client/ui/workflow-trial.tsx', `import { checkedTaskKernelCommand } from '../../../../team-collaboration/contracts/task-kernel.js'`), [])
  assert.ok(sourceOwnershipViolations('business/domain/collaboration-workflow/src/client/ui/workflow-trial.tsx', `import { mutate } from '../../../../team-collaboration/src/service/task-kernel.js'`).length)
  for (const file of ['cli', 'index']) assert.ok(sourceOwnershipViolations(`business/domain/collaboration-workflow/src/client/${file}.ts`, `import { checkedWorkInvocationContext } from '../../../../shared/agent-contracts/work-invocation.js'`).length)
  assert.ok(sourceOwnershipViolations('business/domain/collaboration-workflow/src/service/store.ts', `import { checkedWorkInvocationContext } from '../../../../shared/agent-contracts/work-invocation.js'`).length)
  assert.ok(sourceOwnershipViolations('business/domain/collaboration-workflow/src/client/cli.ts', `import { run } from '../../../../shared/agent-protocol/stdio-session.js'`).length)
  assert.ok(sourceOwnershipViolations('business/domain/collaboration-workflow/src/client/authoring.ts', `import { run } from '../../../../shared/agent-contracts/work-launch.js'`).length)
  assert.ok(sourceOwnershipViolations('business/shared/collaboration-workflow-contracts/authoring.ts', `import { run } from '../../domain/agent-execution/src/client/work-launch.js'`).length)
  assert.ok(sourceOwnershipViolations('business/shared/project-ui/experience-contract.ts', `import { store } from '../../domain/enterprise-connections/src/service/store.js'`).length)
  assert.deepEqual(sourceOwnershipViolations('business/domain/team-collaboration/src/service/task-sources.ts', `import { checkedCommand } from '@icode-teams/plugin-sdk/foundation/connection-vault'`), [])
  assert.ok(sourceOwnershipViolations('business/domain/user-management/src/service/index.ts', `import { checkedCommand } from '../../../../shared/enterprise-connection-contracts/contract.js'`).length)
  assert.deepEqual(sourceBoundaryViolations('business/foundation/project-management/src/client/ui/index.tsx', `import './project-experience.js'`), [])
  assert.ok(sourceBoundaryViolations('business/foundation/project-management/src/client/ui/index.tsx', `import '../../../../../domain/team-collaboration/src/client/ui/project-experience.js'`).length)
  assert.ok(sourceBoundaryViolations('business/foundation/project-management/src/client/ui/index.tsx', `import '../../service/new-private.js'`).length)
  assert.deepEqual(sourceOwnershipViolations('business/foundation/agent-management/src/client/ui/index.ts', `import { s } from '../../../../../shared/project-ui/components.js'`), ['business/foundation/agent-management/src/client/ui/index.ts -> business/shared/project-ui/components.ts: business/shared is retired; consume @icode-teams/plugin-sdk or plugin-local modules'])
  assert.equal(allowedDependency('plugins/shared/agent-adapter-registry/registry.ts', 'plugins/shared/agent-contracts/contract/adapter.ts'), true)
  assert.equal(allowedDependency('plugins/shared/agent-contracts/contract/adapter.ts', 'plugins/shared/agent-adapter-registry/registry.ts'), false)
  assert.equal(allowedDependency('plugins/shared/agent-ui/agent-files.ts', 'plugins/shared/local-terminal/service.ts'), false)
  assert.equal(allowedDependency('plugins/shared/agent-protocol/codex-app-server.ts', 'plugins/business/agent-execution/business.ts'), false)
  assert.equal(allowedDependency('plugins/business/user-management/business.ts', 'plugins/shared/agent-protocol/codex-app-server.ts'), false)
  assert.equal(allowedDependency('plugins/business/agent-management/client/ui.ts', 'plugins/platform/account-access/contract.ts'), true)
  assert.equal(allowedDependency('plugins/business/agent-management/client/ui.ts', 'plugins/platform/account-access/client.ts'), false)
  assert.equal(allowedDependency('plugins/platform/team-groups/client.ts', 'plugins/business/user-management/contract.ts'), false)
  assert.equal(allowedDependency('plugins/business/agent-management/client/ui.ts', 'protocol/ui.ts'), true)
  assert.equal(allowedDependency('plugins/business/agent-management/client/ui.ts', 'client/gateway/telemetry.ts'), true)
  assert.equal(allowedDependency('plugins/business/agent-management/client/ui.ts', 'client/ui/design-system.ts'), false)
})

caseTest('database infrastructure is owned by the Service Host instead of Control or business plugins', { category: 'harness', reason: 'Protects the business data-plane ownership boundary that generic directory dependency rules cannot express.' }, () => {
  assert.equal(databaseBoundaryViolation('runtime/pg.ts', 'pg'), false)
  assert.equal(databaseBoundaryViolation('service/runtime/server.ts', '../../runtime/pg.js', 'runtime/pg.ts'), false)
  assert.equal(databaseBoundaryViolation('control/server.ts', '../runtime/pg.js', 'runtime/pg.ts'), true)
  assert.equal(databaseBoundaryViolation('plugins/platform/account-access/service/store.ts', 'pg'), true)
  assert.equal(databaseBoundaryViolation('service/bundle/host.ts', '../../runtime/pg.js', 'runtime/pg.ts'), true)
})

caseTest('client process boundaries preserve browser helpers and static UI assembly', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  for (const from of ['daemon', 'core', 'gateway']) {
    for (const to of ['daemon', 'core', 'gateway']) {
      assert.equal(allowedDependency(`client/${from}/entry.ts`, `client/${to}/runtime.ts`), from === to)
    }
  }
  for (const from of ['client/ui/app.tsx', ...browserGatewayModules]) {
    for (const to of ['client/gateway/server.ts', 'client/core/runtime.ts', 'client/daemon/runtime.ts', 'runtime/http.ts', 'runtime/telemetry.ts']) {
      assert.equal(allowedDependency(from, to), false, `${from} -> ${to}`)
    }
    assert.equal(allowedDependency(from, 'protocol/contracts.ts'), true)
    assert.equal(allowedDependency(from, 'client/gateway/telemetry.ts'), true)
    assert.equal(allowedDependency(from, 'runtime/telemetry-record.ts'), true)
  }
  assert.equal(allowedDependency('client/gateway/server.ts', 'client/ui/design-system.ts'), true)
  assert.equal(allowedDependency('runtime/telemetry-record.ts', 'runtime/http.ts'), false)
  assert.equal(allowedDependency('runtime/telemetry-record.ts', 'client/ui/app.tsx'), false)
  assert.equal(allowedDependency('client/cli/index.ts', 'client/gateway/local-state.ts'), true)
  assert.equal(allowedDependency('client/cli/index.ts', 'client/gateway/server.ts'), false)
})

caseTest('actual UI dependency closure bundles for the browser without Node shims', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const result = await build({
    absWorkingDir: projectRoot, entryPoints: ['framework/client/ui/src/app.tsx'], bundle: true,
    write: false, platform: 'browser', format: 'esm', jsx: 'automatic', metafile: true,
  })
  assert.ok(result.outputFiles[0].contents.length > 0)
  assert.ok(Object.keys(result.metafile.inputs).every(path => !path.startsWith('src/runtime/') || browserRuntimeModules.has(path.slice(4))))
})

caseTest('production Daemon assembly follows host dependencies without business plugins', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const entry = resolve(projectRoot, 'framework/client/daemon/src/entry/client-daemon.ts')
  for (const specifier of imports(entry, await readFile(entry, 'utf8'))) {
    assert.notEqual(specifier, '<dynamic-module>', 'Daemon assembly must declare its module dependencies')
    if (!specifier.startsWith('.')) continue
    const target = sourcePath(resolve(dirname(entry), specifier))
    assert.ok(allowedDependency('client/daemon/entry.ts', target), `Daemon assembly depends on ${target}`)
  }
})

caseTest('retired business routes cannot return to Control, Daemon, or Gateway', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const retired = new Map([
    ...['console/src/server.ts', ...(await files(resolve(projectRoot, 'console/src/assembly'))).map(file => relative(projectRoot, file))]
      .map(path => [path, ['/api/auth/register', '/api/node/users', '/api/node/groups', '\\/claim']] as [string, string[]]),
    ['framework/client/daemon/src/runtime.ts', ['/api/account', '/api/groups', '/api/users', 'account.json', 'telemetry.ndjson', 'telemetry-relay', 'bindAccount']],
    ['framework/client/gateway/src/server.ts', ['/api/account', '/api/groups', '/api/users']],
    ['framework/client/daemon/src/entry/client-daemon.ts', ['account.json', 'bindAccount']],
  ])
  for (const [path, fragments] of retired) {
    const source = await readFile(resolve(projectRoot, path), 'utf8')
    for (const fragment of fragments) assert.equal(source.includes(fragment), false, `${path} restores retired business path ${fragment}`)
  }
  assert.doesNotMatch(await readFile(resolve(projectRoot, 'framework/client/daemon/src/runtime.ts'), 'utf8'), /request\.url\s*===\s*['"]\/api\/(?:telemetry|operations\/flush-telemetry)['"]/, 'Daemon restores a retired telemetry endpoint')
  assert.equal((await readFile(resolve(projectRoot, 'framework/client/gateway/src/server.ts'), 'utf8')).includes("new URL('/api/telemetry', daemonUrl)"), false)
  assert.doesNotMatch(await readFile(resolve(projectRoot, 'framework/client/gateway/src/server.ts'), 'utf8'), /operationJournal|gateway-operations/, 'normal Gateway HTTP requests must not persist a Trace journal')
  assert.equal((await readFile(resolve(projectRoot, 'framework/client/cli/src/index.ts'), 'utf8')).includes("new URL('/api/telemetry', daemonUrl)"), false)
})

caseTest('unified Daemon heartbeat is the sole Control heartbeat channel and retired update hosts stay removed', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const daemon = await readFile(resolve(projectRoot, 'framework/client/daemon/src/runtime.ts'), 'utf8')
  const core = await readFile(resolve(projectRoot, 'framework/client/core/src/runtime.ts'), 'utf8')
  const runner = await readFile(resolve(projectRoot, 'framework/client/installation/src/component-runner.ts'), 'utf8')
  const control = (await Promise.all([resolve(projectRoot, 'console/src/server.ts'), ...await files(resolve(projectRoot, 'console/src/assembly'))].map(file => readFile(file, 'utf8')))).join('\n')
  for (const fragment of ['/api/node/recovery-heartbeat', '/api/node/update-heartbeat', '/api/updates', 'update-controller', 'managedComponents', 'client-ui']) {
    assert.equal(daemon.includes(fragment), false, `Daemon restores retired path ${fragment}`)
  }
  assert.equal(core.includes('/api/node/heartbeat'), false, 'Core must not send direct Control heartbeats; Daemon owns the single unified heartbeat')
  assert.equal(core.includes('startCoreManagement'), false, 'Core must not restore direct startCoreManagement heartbeat loop')
  assert.doesNotMatch(core, /ClientUpdateHost/)
  assert.doesNotMatch(core, /new CorePlatformUpdates|new CoreDeploymentManager/)
  assert.doesNotMatch(daemon, /new BaseRecoveryCoordinator|switchCorePlatform\(/)
  assert.doesNotMatch(runner, /client-core|current\.json/, 'Runner cannot select a Core A\/B pointer')
  assert.doesNotMatch(runner, /SIGUSR2|\.restart|restartFile/, 'Runner cannot expose an unused second restart control path')
  assert.doesNotMatch(runner, /['"]client-(?:daemon|ui|web-gateway)['"]\s*:/, 'base runners cannot restore retired per-component pointer maps')
  assert.doesNotMatch(daemon, /superviseGateway|ICODE_SUPERVISE_GATEWAY|coreUrl\?:/, 'Daemon cannot regain alternate Gateway ownership or Core targeting')
  assert.doesNotMatch(control, /feature-rollouts|business-scope-versions|rollback\(componentId\)\.catch/, 'Control cannot restore retired release APIs or rollback fallback')
  assert.doesNotMatch(control, /retiredBaseComponents/, 'independent client components cannot be hidden, cancelled or erased on restart')
  for (const path of ['framework/client/installation/src/posix-desktop.sh', 'framework/client/installation/src/windows-desktop.ps1', 'framework/client/installation/src/posix-start.sh', 'framework/client/installation/src/windows-start.ps1']) {
    assert.doesNotMatch(await readFile(resolve(projectRoot, path), 'utf8'), /client-core/, `${path} cannot start Core outside Daemon supervision`)
  }
  await assert.rejects(access(resolve(projectRoot, 'src/client/core/update-host.ts')), { code: 'ENOENT' })
})

caseTest('Daemon is the only runtime launcher configured with a Core entry', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const candidates = [
    ...formalSources.filter(path => sourcePathMap[path].startsWith('client/')).map(path => resolve(projectRoot, path)),
    ...await files(resolve(projectRoot, 'engineering/development')),
    ...await files(resolve(projectRoot, 'engineering/release/build')),
    ...await files(resolve(projectRoot, 'framework/client/updates/src')),
    ...(await files(resolve(projectRoot, 'framework/client/installation/src'))).filter(path => /(?:start|desktop|\.service$)/.test(path)),
  ]
  const owners: string[] = []
  for (const file of candidates) {
    const source = await readFile(file, 'utf8')
    const launchesProcess = /\.[cm]?[jt]sx?$/.test(file) ? /\bspawn\s*\(/.test(source) : /(?:\bexec\b|ExecStart=|component-runner\.js)/.test(source)
    if (launchesProcess && /(?:client-core\.ts|core[\\/]index\.js)/.test(source)) owners.push(relative(projectRoot, file).split(sep).join('/'))
  }
  assert.deepEqual(owners, ['framework/client/daemon/src/runtime.ts'])
})

caseTest('protocol checks detect static, re-exported, required and dynamic runtime imports', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const references = imports('protocol/test.ts', `
    import type { IncomingMessage } from 'node:http'
    export { createHash } from 'node:crypto'
    const fs = require('node:fs')
    const sdk = import('@opentelemetry/api')
    const computed = import(moduleName)
  `)
  assert.deepEqual(references, ['node:http', 'node:crypto', 'node:fs', '@opentelemetry/api', '<dynamic-module>'])
  assert.equal(allowedExternal('protocol/test.ts'), false)
  assert.equal(allowedExternal('runtime/test.ts'), true)
  assert.equal(allowedExternal('plugins/platform/team-groups/contract.ts'), false)
})

caseTest('protocol ownership check rejects known identity and group declarations, including aliases', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  for (const name of ['GroupRecord', 'GroupMemberRecord', 'DirectoryUser', 'BusinessSession']) assert.deepEqual(misplacedDomainTypes(`export type ${name} = {}`), [name])
  assert.deepEqual(misplacedDomainTypes('export interface UserGroup {}\nexport type UserSummary = {}\nexport interface UserGroupMember {}'), ['UserGroup', 'UserSummary', 'UserGroupMember'])
  assert.deepEqual(misplacedDomainTypes('export interface ComponentState {}\n// export interface UserGroup {}'), [])
})

caseTest('platform protocol compiles without Node globals or Node type packages', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const sources = [...(await collectResponsibilitySources(projectRoot)).keys()]
    .filter(portableSourceContract).map(path => resolve(projectRoot, path))
  for (const path of formalSources.filter(path => sourcePathMap[path].startsWith('protocol/') && path.endsWith('.ts'))) {
    assert.ok(sources.includes(resolve(projectRoot, path)), `original portable contract must remain protected: ${path}`)
  }
  const program = ts.createProgram(sources, { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noEmit: true, types: [] })
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), [])
  const probe = resolve(projectRoot, 'framework/shared/existing-contracts/invalid-node-global.ts').replace(/\\/g, '/')
  const host = ts.createCompilerHost(program.getCompilerOptions())
  const getSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (file, languageVersion, onError, shouldCreateNewSourceFile) => file.replace(/\\/g, '/') === probe
    ? ts.createSourceFile(file, 'export const endpoint = process.env.URL; export type Platform = NodeJS.Platform', ts.ScriptTarget.Latest)
    : getSourceFile(file, languageVersion, onError, shouldCreateNewSourceFile)
  const invalid = ts.createProgram([probe], program.getCompilerOptions(), host)
  const errors = ts.getPreEmitDiagnostics(invalid).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
  assert.ok(errors.some(error => error.includes('process')))
  assert.ok(errors.some(error => error.includes('NodeJS')))
})

caseTest('plugin logging policy rejects direct output and accepts injected Logger calls', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  assert.equal(directLogOutput("console.error('secret')"), true)
  assert.equal(directLogOutput("process.stderr.write('secret')"), true)
  assert.equal(directLogOutput("ctx.logger('plugin').error('failure')"), false)
  assert.equal(directLogOutput("// console.log('documentation')"), false)
})

caseTest('Core and Service execute plugin code only through the per-plugin worker boundary', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const core = await readFile(resolve(projectRoot, 'framework/client/plugins/src/bundle-host.ts'), 'utf8')
  const service = await readFile(resolve(projectRoot, 'framework/service/business-host/src/host/host.ts'), 'utf8')
  const isolation = await readFile(resolve(projectRoot, 'framework/shared/plugin-isolation/isolated-plugin.ts'), 'utf8')
  const corePackaging = await readFile(resolve(projectRoot, 'engineering/release/build/targets/client-core.ts'), 'utf8')
  const businessPackaging = await readFile(resolve(projectRoot, 'engineering/release/build/targets/business-host.ts'), 'utf8')
  for (const source of [core, service]) {
    assert.match(source, /IsolatedPlugin\.start\(/)
    assert.doesNotMatch(source, /await import\(/, 'plugin modules cannot execute on the host event loop')
  }
  assert.match(isolation, /new Worker\(/)
  assert.match(corePackaging, /'core\/plugin-worker'/)
  assert.match(businessPackaging, /'business\/plugin-worker'/)
  assert.match(corePackaging, /writeComponentArtifact\('client-core', version, clientPlatformFiles\['client-core'\]/)
  assert.match(await readFile(resolve(projectRoot, 'engineering/release/contracts/client-platform.ts'), 'utf8'), /'core\/plugin-worker\.js'/)
})

caseTest('production processes use the managed Logger and Runner captures child output', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const paths = Object.fromEntries(await Promise.all([
    'framework/client/core/src/runtime.ts', 'framework/client/daemon/src/runtime.ts', 'framework/client/gateway/src/server.ts',
    'framework/service/business-host/src/runtime/server.ts', 'console/src/assembly/context.ts', 'framework/client/installation/src/component-runner.ts', 'operations/applications/deployment/install/server/server-updater.ts',
  ].map(async path => [path, await readFile(resolve(projectRoot, path), 'utf8')])))
  for (const path of Object.keys(paths)) assert.match(paths[path], /installLogger\(/, `${path} must install the managed Logger`)
  assert.match(paths['framework/client/installation/src/component-runner.ts'], /stdio: \['ignore', 'pipe', 'pipe', 'ipc'\]/)
  assert.doesNotMatch(paths['framework/client/installation/src/component-runner.ts'], /stdio: 'inherit'/)
  for (const path of ['console/src/index.ts', 'framework/service/business-host/src/runtime/index.ts', 'framework/client/gateway/src/server.ts']) assert.doesNotMatch(paths[path] ?? await readFile(resolve(projectRoot, path), 'utf8'), /console\.log\(/)
  assert.doesNotMatch(await readFile(resolve(projectRoot, 'framework/client/core/src/extensions/host.ts'), 'utf8'), /console\.(?:log|warn|error)\(/)
  const launchers = await Promise.all(['framework/client/installation/src/install.sh', 'framework/client/installation/src/windows-start.ps1', 'framework/client/installation/src/posix-desktop.sh'].map(path => readFile(resolve(projectRoot, path), 'utf8')))
  assert.ok(launchers.every(source => !source.includes('state/logs')), 'launchers cannot restore the retired log root')
  assert.ok(launchers.every(source => /logs[\\/]bootstrap/.test(source)), 'launcher-only emergency output stays under the install root')
})

caseTest('authoritative architecture documents keep valid local links', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const documents = [
    'README.md',
    'CONTRIBUTING.md',
    'docs/architecture/overview.md',
    'framework/docs/business-plugin.md',
    '.agents/skills/architecture-self-check/SKILL.md',
    'AGENTS.md',
  ].map(path => resolve(projectRoot, path))
  const violations: string[] = []
  const retiredClaims = ['Client Bundle → Client Daemon', 'Client Daemon 获取期望状态', 'Native 只能由 Daemon 已验签', 'Host API 3 示例', 'Daemon 本地磁盘配额', '不注册开机任务']
  for (const document of documents) {
    const source = await readFile(document, 'utf8')
    for (const match of source.matchAll(/\]\((?!https?:|#)([^)#]+)(?:#[^)]*)?\)/g)) {
      try { await access(resolve(dirname(document), match[1])) } catch { violations.push(`${relative(projectRoot, document)}: missing ${match[1]}`) }
    }
    if (/\bcd demo\b|shared\/contracts\.ts/.test(source)) violations.push(`${relative(projectRoot, document)}: contains a removed source path`)
    for (const claim of retiredClaims) if (source.includes(claim)) violations.push(`${relative(projectRoot, document)}: contains retired architecture claim ${claim}`)
  }
  assert.deepEqual(violations, [])
})


caseTest('management runtime imports cannot bypass the shared observation executor', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const product = [...(await collectResponsibilitySources(projectRoot)).keys()].map(path => resolve(projectRoot, path))
  for (const directory of ['operations/applications/deployment/install', 'engineering/release/archive', 'engineering/release/registry']) {
    product.push(...await files(resolve(projectRoot, directory)))
  }
  for (const file of new Set(product)) {
    if (file.endsWith('.ts')) assert.equal(managementObservationBypass(file, await readFile(file, 'utf8')), false, relative(projectRoot, file))
  }
  const entry = resolve(projectRoot, 'framework/client/installation/src/example.ts')
  for (const source of [
    "import { ClientLifecycle as Renamed } from './management/lifecycle.js'",
    "export * from './management/lifecycle.js'",
    "import('./management/lifecycle.js')",
  ]) assert.equal(managementObservationBypass(entry, source), true)
  assert.equal(managementObservationBypass(entry, "import type { ServiceAdapter } from './management/lifecycle.js'"), false)
  assert.equal(managementObservationBypass(entry, "import { executeManagement } from './management/execute.js'"), false)
})

caseTest('UI mounting boundary rejects aliases reexports namespace access and domain-specific dispatch', { category: 'harness', reason: 'Positive and negative AST fixtures protect the sole native mounting adapter without forbidding type-only contracts.' }, () => {
  const file = 'client/ui/views/new-entry.tsx'
  for (const source of [
    "import { mountContribution as run } from '../extension-runtime.js'; run(item, target, context)",
    "export { mountContribution as run } from '../extension-runtime.js'",
    "export * from '../extension-runtime.js'",
    "import * as runtime from '../extension-runtime.js'",
    "const runtime = await import('../extension-runtime.js')",
    "import { ExtensionContribution } from '../components/extension-contribution.js'",
    "plugin.mount(container, context)",
    "if (item.bundleId === 'unknown-business') showSpecialPage()",
  ]) assert.equal(uiMountBypass(file, source), true, source)
  assert.equal(uiMountBypass(file, "import type { OwnedSlot } from '../extension-runtime.js'"), false)
  assert.equal(uiMountBypass(file, "import { currentUiSlots } from '../extension-runtime.js'"), false)
  assert.equal(uiMountBypass('client/ui/components/extension-contribution.tsx', "import { mountContribution } from '../extension-runtime.js'; const node = <ExtensionErrorBoundary><MountedContribution /></ExtensionErrorBoundary>"), false)
  assert.equal(uiMountBypass('client/ui/components/extension-contribution.tsx', 'const node = <MountedContribution />'), true, 'removing the common error boundary must fail')
  assert.equal(uiMountBypass('client/ui/components/global-tools.tsx', "import { ExtensionContribution } from './extension-contribution.js'"), false)
  assert.equal(uiMountBypass('client/ui/components/global-tools.tsx', "import { mountContribution } from '../extension-runtime.js'"), true)
  assert.equal(uiMountBypass('client/ui/components/global-tools.tsx', "if (item.bundleId === 'teams-assistant') renderBusinessTabs()"), true)
  assert.equal(uiMountBypass('client/ui/page-registry.ts', "const pages = [{id:'agent', context:'local'}]"), false)
})

caseTest('capability source depends on public console contracts rather than console private implementation', { category: 'harness', reason: 'Checks real organized source and AST counterexamples for the Control composition boundary.' }, async () => {
  const privateReferences: string[] = []
  for (const owner of ['business', 'framework', 'operations', 'observability', 'engineering']) {
    for (const file of await productionTypeScript(resolve(projectRoot, owner))) {
      const references = privateConsoleImports(file, await readFile(file, 'utf8'))
      for (const reference of references) privateReferences.push(`${relative(projectRoot, file)}: ${reference}`)
    }
  }
  assert.deepEqual(privateReferences, [])
  const file = resolve(projectRoot, 'operations/applications/src/routes/config.ts')
  for (const source of [
    "import type { Store } from '../../../../console/src/types.js'",
    "export { createControlState } from '../../../../console/src/state.js'",
    "const state = await import('../../../../console/src/state.js')",
    "const state = require('../../../../console/src/state.js')",
  ]) assert.equal(privateConsoleImports(file, source).length, 1, source)
  assert.deepEqual(privateConsoleImports(file, "import type { AdminActor } from '../../../../console/contracts/identity.js'"), [])
  assert.deepEqual(privateConsoleImports(resolve(projectRoot, 'console/src/server.ts'), "import { createConfigRoutes } from '../../operations/applications/src/routes/config.js'"), [])
})

caseTest('owner contracts do not import source implementations', { category: 'harness', reason: 'Checks actual owner contract roots and static, dynamic, re-exported and required implementation imports.' }, async () => {
  const violations: string[] = []
  for (const owner of ['business', 'framework', 'operations', 'observability', 'engineering', 'console']) {
    for (const file of await productionTypeScript(resolve(projectRoot, owner))) {
      for (const reference of contractImplementationImports(file, await readFile(file, 'utf8'))) violations.push(`${relative(projectRoot, file)}: ${reference}`)
    }
  }
  assert.deepEqual(violations, [])
  const file = resolve(projectRoot, 'engineering/release/contracts/local-release-source.ts')
  for (const source of [
    "import type { ReleaseCatalogSnapshot } from '../src/release-catalog.js'",
    "export { buildReleaseCatalog } from '../src/release-catalog.js'",
    "const catalog = await import('../src/release-catalog.js')",
    "const catalog = require('../src/release-catalog.js')",
  ]) assert.equal(contractImplementationImports(file, source).length, 1, source)
  assert.deepEqual(contractImplementationImports(file, "import type { ReleaseCatalogSnapshot } from './catalog.js'"), [])
})


function runtimeInstallationIo(file: string, source: string): string[] {
  if (!['framework/client/plugins/src/bundle-host.ts', 'framework/client/plugins/src/validation-host.ts', 'framework/service/business-host/src/host/host.ts'].includes(relative(projectRoot, file).replace(/\\/g, '/'))) return []
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const violations: string[] = []
  const namespaces = new Set<string>()
  const functions = new Map<string, string>()
  const writers = new Set(['writeFile', 'writeFileSync', 'rename', 'renameSync', 'mkdir', 'mkdirSync'])
  const filesystem = (value: string) => ['node:fs', 'node:fs/promises', 'fs', 'fs/promises'].includes(value)
  const origin = (node: ts.Node): boolean => {
    if (ts.isAwaitExpression(node)) return origin(node.expression)
    if (ts.isIdentifier(node)) return namespaces.has(node.text)
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'promises') return origin(node.expression)
    return ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require')
      && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) && filesystem(node.arguments[0].text)
  }
  const inventoryPath = (node: ts.Node): boolean => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'inventoryFile') return true
    if (ts.isStringLiteral(node) && ['active.json', 'native-inventory.json', '.host'].includes(node.text)) return true
    return ts.forEachChild(node, inventoryPath) === true
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && filesystem(node.moduleSpecifier.text)) {
      const bindings = node.importClause?.namedBindings
      if (node.importClause?.name) namespaces.add(node.importClause.name.text)
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
      if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) {
        const imported = item.propertyName?.text ?? item.name.text
        functions.set(item.name.text, imported)
        if (writers.has(imported)) violations.push(imported)
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && origin(node.initializer)) {
      if (ts.isIdentifier(node.name)) namespaces.add(node.name.text)
      if (ts.isObjectBindingPattern(node.name)) for (const item of node.name.elements) if (ts.isIdentifier(item.name)) {
        const imported = item.propertyName && ts.isIdentifier(item.propertyName) ? item.propertyName.text : item.name.text
        functions.set(item.name.text, imported)
        if (writers.has(imported)) violations.push(imported)
      }
    }
    if (ts.isPropertyAccessExpression(node) && origin(node.expression) && writers.has(node.name.text)) violations.push(node.name.text)
    if (ts.isElementAccessExpression(node) && origin(node.expression) && ts.isStringLiteral(node.argumentExpression) && writers.has(node.argumentExpression.text)) violations.push(node.argumentExpression.text)
    if (ts.isCallExpression(node) && node.arguments.length && inventoryPath(node.arguments[0])) {
      const reader = ts.isIdentifier(node.expression) ? functions.get(node.expression.text)
        : ts.isPropertyAccessExpression(node.expression) && origin(node.expression.expression) ? node.expression.name.text : undefined
      if (reader === 'readFile' || reader === 'readFileSync') violations.push('installation inventory read')
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return violations
}

caseTest('runtime hosts delegate installation persistence and inventory decoding to their installation owners', { category: 'harness', reason: 'Protects runtime/installation responsibility boundaries with real source and aliased/dynamic filesystem counterexamples.' }, async () => {
  const service = resolve(projectRoot, 'framework/service/business-host/src/host/host.ts')
  const core = resolve(projectRoot, 'framework/client/plugins/src/bundle-host.ts')
  for (const host of [service, core]) assert.deepEqual(runtimeInstallationIo(host, await readFile(host, 'utf8')), [])
  for (const source of [
    "import { writeFile as commit } from 'node:fs/promises'; commit(file, bytes)",
    "import * as fs from 'node:fs'; fs.promises.rename(oldFile, newFile)",
    "const fs = await import('node:fs/promises'); fs['writeFile'](file, bytes)",
    "const { mkdir: prepare } = require('node:fs/promises'); prepare(dir)",
    "import { readFile as read } from 'node:fs/promises'; read(this.inventoryFile)",
    "const fs = require('node:fs/promises'); fs.readFile(join(root, 'active.json'))",
  ]) assert.ok(runtimeInstallationIo(service, source).length > 0, source)
  const reader = "import { readFile } from 'node:fs/promises'; readFile(join(root, 'manifest.json'))"
  assert.deepEqual(runtimeInstallationIo(service, reader), [])
  assert.deepEqual(runtimeInstallationIo(resolve(projectRoot, 'operations/applications/deployment/service/src/server-inventory.ts'), "import { writeFile } from 'node:fs/promises'; writeFile(file, bytes)"), [])
})

function installationImplementationImports(file: string, source: string): string[] {
  const from = relative(projectRoot, file).split(sep).join('/')
  if (!['framework/client/plugins/src/bundle-host.ts', 'framework/client/plugins/src/validation-host.ts', 'framework/service/business-host/src/host/host.ts'].includes(from)) return []
  return imports(file, source).filter(specifier => {
    if (specifier === '<dynamic-module>') return true
    if (!specifier.startsWith('.')) return false
    const target = relative(projectRoot, resolve(dirname(file), specifier)).split(sep).join('/')
    return (target.startsWith('operations/') || /^framework\/client\/plugins\/src\/(?:installation-services|bundle-inventory|bundle-archive)\.[jt]s$/.test(target)) && !target.includes('/contracts/')
  })
}

caseTest('Service runtime consumes installation contracts and leaves implementations to assembly', { category: 'harness', reason: 'Protects the runtime/installation dependency direction using real source and static, re-exported, required and dynamic counterexamples.' }, async () => {
  const host = resolve(projectRoot, 'framework/service/business-host/src/host/host.ts')
  assert.deepEqual(installationImplementationImports(host, await readFile(host, 'utf8')), [])
  for (const statement of [
    "import { create } from '../../../../../operations/applications/deployment/service/src/installation-services.js'",
    "export { create as install } from '../../../../../operations/applications/deployment/service/src/installation-services.js'",
    "const create = require('../../../../../operations/applications/deployment/service/src/installation-services.js')",
    "const create = await import('../../../../../operations/applications/deployment/service/src/installation-services.js')",
    "const create = await import(variable)",
    "import type { Inventory } from '../../../../../operations/applications/deployment/service/src/server-inventory.js'",
  ]) assert.equal(installationImplementationImports(host, statement).length, 1, statement)
  assert.deepEqual(installationImplementationImports(host, "import type { Record } from '../../../../../operations/applications/deployment/contracts/installation-state.js'"), [])
  const assembly = resolve(projectRoot, 'framework/service/business-host/src/runtime/server.ts')
  assert.deepEqual(installationImplementationImports(assembly, await readFile(assembly, 'utf8')), [])
})

caseTest('Core runtime and installation validation consume injected installation services', { category: 'harness', reason: 'Protects Core runtime dependency direction and copied-state installation assembly.' }, async () => {
  for (const path of ['framework/client/plugins/src/bundle-host.ts', 'framework/client/plugins/src/validation-host.ts']) {
    const file = resolve(projectRoot, path)
    assert.deepEqual(installationImplementationImports(file, await readFile(file, 'utf8')), [])
    assert.deepEqual(installationImplementationImports(file, "import { BundleHost } from './bundle-host.js'"), [])
    for (const statement of [
      "import { create } from '../../../../framework/client/plugins/src/installation-services.js'",
      "export { create } from '../../../../framework/client/plugins/src/installation-services.js'",
      "const create = require('../../../../framework/client/plugins/src/installation-services.js')",
      "const create = await import('../../../../framework/client/plugins/src/installation-services.js')",
      "const create = await import(variable)",
    ]) assert.equal(installationImplementationImports(file, statement).length, 1, statement)
  }
})

caseTest('Core supervision transport receives Trace propagation from its caller', { category: 'harness', reason: 'Protects the public supervision utility from importing observation implementation while preserving assembly injection.' }, async () => {
  const file = resolve(projectRoot, 'framework/client/shared/core-instance/core-instance.ts')
  const violations = (source: string) => imports(file, source).filter(specifier => {
    if (specifier === '<dynamic-module>') return true
    if (!specifier.startsWith('.')) return false
    return relative(projectRoot, resolve(dirname(file), specifier)).split(sep).join('/').startsWith('observability/')
  })
  assert.deepEqual(violations(await readFile(file, 'utf8')), [])
  for (const statement of [
    "import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'",
    "export { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'",
    "const inject = require('../../../../observability/telemetry/src/telemetry.js')",
    "const inject = await import('../../../../observability/telemetry/src/telemetry.js')",
    "const inject = await import(variable)",
  ]) assert.equal(violations(statement).length, 1, statement)
  assert.deepEqual(violations("import type { ObserveService } from '../../../shared/plugin-contracts/observation.js'"), [])
})

caseTest('business plugins may use the public shared file lock without importing runtime internals', {
  category: 'harness', reason: 'Admits the framework/shared lock primitive while preserving rejection of other runtime implementations.',
}, () => {
  assert.equal(allowedDependency('plugins/business/agent-adapter-codex/business.ts', 'runtime/file-lock.ts'), true)
  assert.equal(allowedDependency('plugins/business/agent-adapter-codex/business.ts', 'runtime/runner.ts'), false)
  assert.deepEqual(sourceOwnershipViolations('business/domain/agent-adapter-codex/src/client/index.ts', "import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'"), [])
  assert.ok(sourceOwnershipViolations('business/domain/agent-adapter-codex/src/client/index.ts', "import { acquireFileLock } from '@icode-teams/plugin-sdk/node'").length)
  assert.ok(sourceOwnershipViolations('business/shared/agent-work/configuration-session.ts', "import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'").length)
  assert.ok(sourceOwnershipViolations('business/shared/agent-work/other.ts', "import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'").length)
  assert.equal(allowedDependency('plugins/shared/agent-protocol/chrys-hooks.ts', 'runtime/file-lock.ts'), false)
  assert.equal(allowedDependency('plugins/shared/agent-protocol/contract.ts', 'runtime/file-lock.ts'), false)
})

caseTest('business and browser UI may use the portable shared async-control primitive without opening runtime internals', {
  category: 'harness', reason: 'Admits the zero-dependency framework/shared async-control primitive while keeping adjacent files and runtime implementations forbidden and enforcing Node-free portability.',
}, async () => {
  const asyncControl = 'framework/shared/async-control/async-control.ts'
  const source = await readFile(resolve(projectRoot, asyncControl), 'utf8')
  assert.deepEqual(sourceReferences(asyncControl, source), [], 'async-control must remain zero-dependency')
  const program = ts.createProgram([resolve(projectRoot, asyncControl)], {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true, noEmit: true, types: [],
  })
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [], 'async-control must compile without Node globals')

  assert.deepEqual(sourceBoundaryViolations('business/domain/agent-adapter-icode/src/client/lifecycle.ts', "import { createSingleFlight } from '../../../../../framework/shared/async-control/async-control.js'"), [])
  assert.deepEqual(sourceBoundaryViolations('business/domain/workflow-designer/src/client/ui/index.ts', "import { createLatestGuard } from '../../../../../../framework/shared/async-control/async-control.js'"), [])
  assert.deepEqual(sourceBoundaryViolations('business/foundation/account-access/src/client/index.ts', "import { createSingleFlight } from '../../../../../framework/shared/async-control/async-control.js'"), [])
  assert.deepEqual(sourceBoundaryViolations('framework/client/ui/src/use-client-framework.ts', "import { createLatestGuard } from '../../../shared/async-control/async-control.js'"), [])

  assert.ok(sourceBoundaryViolations('business/domain/agent-adapter-icode/src/client/lifecycle.ts', "import { helper } from '../../../../../framework/shared/async-control/private.js'").length > 0)
  assert.ok(sourceBoundaryViolations('business/domain/workflow-designer/src/client/ui/index.ts', "import { fetchJson } from '../../../../../../framework/shared/http/http.js'").length > 0)
  assert.ok(sourceBoundaryViolations('framework/client/ui/src/use-client-framework.ts', "import { helper } from '../../../shared/async-control/private.js'").length > 0)
})

caseTest('business domain plugins may use the shared filesystem path-safety helper without opening runtime internals', {
  category: 'harness', reason: 'Admits the node:fs-only framework/shared/atomic-file/permissions helper for non-UI business domain code and session-import-record while keeping UI, foundation, unrelated shared modules, and adjacent atomic-file internals forbidden.',
}, async () => {
  const permissionsHelper = 'framework/shared/atomic-file/permissions.ts'
  const source = await readFile(resolve(projectRoot, permissionsHelper), 'utf8')
  assert.deepEqual(
    sourceReferences(permissionsHelper, source).map(ref => ref.specifier).sort(),
    ['node:fs/promises', 'node:path'],
    'permissions helper must depend only on node:fs/promises and node:path without child_process or runtime internals',
  )

  const importPermissions = "import { assertOwnedPathPermissions, ensurePrivateDirectory } from '../../../../../framework/shared/atomic-file/permissions.js'"
  assert.deepEqual(sourceBoundaryViolations('business/domain/agent-adapter-icode/src/client/preparation-journal.ts', importPermissions), [])
  assert.deepEqual(sourceBoundaryViolations('business/domain/session-management/src/client/materialize.ts', "import { assertOwnedPathPermissions } from '../../../../../framework/shared/atomic-file/permissions.js'"), [])
  assert.ok(sourceBoundaryViolations('business/shared/agent-protocol/session-import-record.ts', "import { protectPrivatePath } from '../../../framework/shared/atomic-file/permissions.js'").length > 0)

  assert.ok(sourceBoundaryViolations('business/domain/agent-adapter-icode/src/client/ui/index.tsx', "import { protectPrivatePath } from '../../../../../../framework/shared/atomic-file/permissions.js'").length > 0)
  assert.ok(sourceBoundaryViolations('business/foundation/account-access/src/client/index.ts', importPermissions).length > 0)
  assert.ok(sourceBoundaryViolations('business/shared/agent-protocol/unrelated.ts', "import { protectPrivatePath } from '../../../framework/shared/atomic-file/permissions.js'").length > 0)
  assert.ok(sourceBoundaryViolations('business/domain/agent-adapter-icode/src/client/preparation-journal.ts', "import { atomicWrite } from '../../../../../framework/shared/atomic-file/atomic-file.js'").length > 0)
  assert.ok(sourceBoundaryViolations('framework/client/ui/src/use-client-framework.ts', "import { protectPrivatePath } from '../../../shared/atomic-file/permissions.js'").length > 0)
})

caseTest('project contract access stays limited to SDK and collaboration cluster boundaries', { category: 'harness', reason: 'Retired business/shared project contracts are rejected while @icode-teams/plugin-sdk/foundation/workspace remains public and private files stay forbidden.' }, () => {
  assert.deepEqual(sourceBoundaryViolations('business/foundation/project-management/src/contract.ts', "export * from '@icode-teams/plugin-sdk/foundation/workspace'"), [])
  assert.ok(sourceBoundaryViolations('business/foundation/project-management/src/contract.ts', "export * from '../../../shared/project-contracts/contract.js'").length > 0)
  assert.ok(sourceBoundaryViolations('business/foundation/hook-management/src/client/index.ts', "import '../../../../shared/project-contracts/contract.js'").length > 0)
  for (const name of ['store', 'github']) {
    const file = `business/domain/enterprise-connections/src/service/${name}.ts`
    assert.ok(sourceOwnershipViolations(file, "import type { ProjectRepository } from '../../../../shared/project-contracts/contract.js'").length > 0)
    assert.ok(sourceOwnershipViolations(file, "import type { Store } from '../../../../shared/project-contracts/private.js'").length > 0)
  }
  assert.ok(sourceOwnershipViolations('business/domain/enterprise-connections/src/service/team-configurations.ts', "import '../../../../shared/project-contracts/contract.js'").length > 0)
})

caseTest('project CLI consumes invocation contracts via SDK and rejects retired business/shared paths', { category: 'harness', reason: 'Retired business/shared agent-contracts imports are rejected while SDK contracts remain available.' }, () => {
  const statement = "import { checkedWorkInvocationContext } from '../../../../shared/agent-contracts/work-invocation.js'"
  for (const file of ['cli', 'index']) {
    assert.ok(sourceBoundaryViolations(`business/foundation/project-management/src/client/${file}.ts`, statement).length)
    assert.deepEqual(sourceBoundaryViolations(`business/foundation/project-management/src/client/${file}.ts`, "import { checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime'"), [])
  }
  assert.ok(sourceBoundaryViolations('business/foundation/project-management/src/service/index.ts', statement).length)
  assert.ok(sourceBoundaryViolations('business/domain/enterprise-connections/src/client/cli.ts', statement).length)
})

caseTest('neutral diagram geometry rejects retired business/shared/diagram paths', { category: 'harness', reason: 'Diagram geometry moved into its owning workflow plugins and retired business/shared/diagram is rejected.' }, () => {
  for (const plugin of ['workflow-designer', 'collaboration-workflow', 'requirement-intake']) {
    assert.ok(sourceBoundaryViolations(`business/domain/${plugin}/src/layout.ts`, "import { layerize } from '../../../shared/diagram/layout.js'").length)
    assert.ok(sourceBoundaryViolations(`business/domain/${plugin}/src/layout.ts`, "import { store } from '../../../shared/other/store.js'").length)
  }
  assert.ok(sourceBoundaryViolations('business/shared/diagram/layout.ts', "import { store } from '../../domain/collaboration-workflow/src/store.js'").length)
})

caseTest('collaboration workflow contracts admit intra-cluster contract consumers without sharing stores', { category: 'harness', reason: 'Collaboration cluster plugins consume intra-cluster contracts/ while rejecting retired business/shared paths, unrelated domains and private stores.' }, () => {
  assert.deepEqual(sourceBoundaryViolations('business/domain/team-collaboration/src/spec.ts', "import type { WorkflowManifest } from '../../collaboration-workflow/contracts/contract.js'"), [])
  assert.deepEqual(sourceBoundaryViolations('business/domain/team-collaboration/src/spec.ts', "import type { SharedTemplateVersion } from '../../collaboration-workflow/contracts/shared-templates.js'"), [])
  assert.ok(sourceBoundaryViolations('business/domain/team-collaboration/src/spec.ts', "import { store } from '../../collaboration-workflow/src/service/store.js'").length)
  assert.ok(sourceBoundaryViolations('business/domain/agent-resources/src/spec.ts', "import type { WorkflowManifest } from '../../collaboration-workflow/contracts/contract.js'").length)
  for (const plugin of ['collaboration-workflow', 'team-collaboration']) {
    assert.ok(sourceBoundaryViolations(`business/domain/${plugin}/src/spec.ts`, "import type { WorkflowManifest } from '../../../shared/collaboration-workflow-contracts/contract.js'").length)
  }
})

caseTest('shared snapshot metadata rejects retired business/shared paths in favor of internal session-ui contract', { category: 'harness', reason: 'Session sharing contracts moved to @icode-teams/internal-session-ui/session-sharing; retired business/shared edges are rejected.' }, () => {
  assert.ok(sourceBoundaryViolations('business/shared/session-sharing-contracts/contract.ts', "import type { SessionExportMetadata } from '../agent-contracts/session-export.js'").length)
  assert.ok(sourceBoundaryViolations('business/shared/agent-contracts/session-export.ts', "import type { SharedSnapshotRef } from '../session-sharing-contracts/contract.js'").length)
})

caseTest('internal domain packages enforce consumer allowlists and reject unauthorized or unregistered imports', { category: 'harness', reason: 'Private @icode-teams/internal-* packages replace platform SDK bloat while preventing arbitrary cross-domain coupling.' }, () => {
  assert.deepEqual(sourceOwnershipViolations('business/domain/data-platform/src/client/index.ts', "import { openGit } from '@icode-teams/internal-data-tools/git'"), [])
  assert.deepEqual(sourceOwnershipViolations('business/domain/team-collaboration/contracts/task-session.ts', "import type { SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'"), [])
  assert.ok(sourceOwnershipViolations('business/domain/mcp-market/src/client/index.ts', "import { openGit } from '@icode-teams/internal-data-tools/git'").some(v => v.includes('internal domain package restricted')))
  assert.ok(sourceOwnershipViolations('business/domain/agent-adapter-codex/src/client/index.ts', "import { loadChrysYaml } from '@icode-teams/internal-agent-domain/chrys-yaml'").some(v => v.includes('internal domain package restricted')))
  assert.ok(sourceOwnershipViolations('business/domain/data-platform/src/client/index.ts', "import { x } from '@icode-teams/internal-unregistered/foo'").some(v => v.includes('unregistered internal package')))
  assert.ok(sourceOwnershipViolations('business/domain/team-collaboration/contracts/work.ts', "import { panel } from '@icode-teams/internal-collab-ui/assistant'").some(v => v.includes('pure contract must not import external runtime')))
})

caseTest('statistics snapshot reader consumes internal session-sharing contract and rejects provider implementations', { category: 'harness', reason: 'The statistics consumer reads verified reported snapshots through @icode-teams/internal-session-ui/session-sharing while retired business/shared and provider implementations stay forbidden.' }, () => {
  const reader = 'business/domain/data-access/src/service/data-platform-source-snapshot.ts'
  assert.deepEqual(sourceBoundaryViolations(reader, "import { SESSION_BLOCK_BYTES } from '@icode-teams/internal-session-ui/session-sharing'"), [])
  assert.ok(sourceBoundaryViolations(reader, "import { SESSION_BLOCK_BYTES } from '../../../../shared/session-sharing-contracts/contract.js'").length)
  assert.ok(sourceBoundaryViolations(reader, "import '../../../../shared/session-sharing-contracts/private.js'").length)
  assert.ok(sourceBoundaryViolations(reader, "import '../../../data-platform/src/service/shared-session/service.js'").length)
  assert.ok(sourceBoundaryViolations(reader, "import '../../../session-management/src/service/service.js'").length)
})

caseTest('collaboration work shell contracts consume SDK agent-runtime types and reject retired business/shared', { category: 'harness', reason: 'Collaboration contracts moved into business/domain/team-collaboration/contracts/ and consume @icode-teams/plugin-sdk/foundation/agent-runtime.' }, () => {
  assert.deepEqual(sourceBoundaryViolations('business/domain/team-collaboration/contracts/work.ts', "import type { WorkLaunchIntent } from '@icode-teams/plugin-sdk/foundation/agent-runtime'"), [])
  assert.ok(sourceBoundaryViolations('business/shared/team-collaboration-contracts/work.ts', "import type { WorkLaunchIntent } from '../agent-contracts/work-launch.js'").length)
  assert.ok(sourceBoundaryViolations('business/domain/team-collaboration/contracts/work.ts', "import '../../../foundation/agent-execution/src/client/work-launch.js'").length)
})

caseTest('task session DTO composes SDK contracts and rejects retired business/shared paths', { category: 'harness', reason: 'Task session DTO lives in business/domain/team-collaboration/contracts/ and consumes pure SDK contracts while rejecting private and retired shared edges.' }, () => {
  assert.deepEqual(sourceBoundaryViolations('business/domain/team-collaboration/contracts/task-session.ts', "import type { SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'"), [])
  assert.deepEqual(sourceBoundaryViolations('business/domain/team-collaboration/contracts/task-session.ts', "import type { ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime'"), [])
  assert.ok(sourceBoundaryViolations('business/shared/team-collaboration-contracts/task-session.ts', "import type { Contract } from '../session-sharing-contracts/contract.js'").length)
  assert.ok(sourceBoundaryViolations('business/domain/team-collaboration/contracts/task-session.ts', "import '../../../domain/data-platform/src/service/shared-session/service.js'").length)
  assert.ok(sourceBoundaryViolations('business/domain/team-collaboration/contracts/task-session.ts', "import '../../../domain/session-management/src/service/service.js'").length)
})

caseTest('project session consumers reject retired business/shared DTO and UI edges', { category: 'harness', reason: 'Project session contracts moved to @icode-teams/plugin-sdk and plugin-local modules; retired business/shared paths remain rejected.' }, () => {
  const retiredEdges = [
    ['business/shared/session-sharing-contracts/project-client.ts', 'business/shared/agent-contracts/native-session.ts'],
    ['business/domain/session-management/src/client/project-client.ts', 'business/shared/session-sharing-contracts/project-client.ts'],
    ['business/domain/team-collaboration/src/client/task-session-fork.ts', 'business/shared/session-sharing-contracts/project-client.ts'],
    ['business/domain/session-management/src/client/ui/project-sessions.tsx', 'business/shared/project-contracts/contract.ts'],
    ['business/domain/session-management/src/client/ui/project-sessions.tsx', 'business/shared/project-ui/session-route.ts'],
  ] as const
  for (const [source, target] of retiredEdges) {
    const reference = posix.relative(posix.dirname(source), target).replace(/\.ts$/, '.js')
    assert.ok(sourceOwnershipViolations(source, `import type { Contract } from '${reference}'`).length > 0, `${source} -> ${target}`)
  }
})

caseTest('startup browser assembly alone connects telemetry while its view consumes injected capabilities', {
  category: 'harness', reason: 'The independent startup app has one named browser assembly; adjacent views and native imports remain forbidden.',
}, () => {
  const telemetry = "import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'"
  assert.deepEqual(sourceOwnershipViolations('framework/client/ui/src/startup-app.tsx', telemetry), [])
  assert.ok(sourceOwnershipViolations('framework/client/ui/src/startup.tsx', telemetry).length)
  assert.ok(sourceOwnershipViolations('framework/client/ui/src/startup-app.tsx', "import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'").length)
  assert.ok(sourceOwnershipViolations('framework/client/ui/src/startup-app.tsx', "import { startInstalledClient } from '../../installation/src/startup.js'").length)
})

function forbiddenObjectStorageDeleteViolations(manifestPath: string, manifest: unknown): string[] {
  const violations: string[] = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return violations
  const record = manifest as Record<string, unknown>
  const scopes: Array<[string, unknown]> = [
    ['objectStorage', record.objectStorage],
    ['service.objectStorage', (record.service as Record<string, unknown> | undefined)?.objectStorage],
    ['client.objectStorage', (record.client as Record<string, unknown> | undefined)?.objectStorage],
  ]
  for (const [location, declaration] of scopes) {
    if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)) continue
    const permissions = (declaration as Record<string, unknown>).permissions
    if (Array.isArray(permissions) && permissions.includes('delete')) {
      violations.push(`${manifestPath} (${location}): objectStorage.permissions must not include "delete"`)
    }
  }
  return violations
}

caseTest('plugin manifests must not declare objectStorage delete permission', {
  category: 'harness',
  reason: 'Enforces the repository-wide object storage policy forbidding OBS delete grants across all authored plugin manifests.',
}, async () => {
  assert.deepEqual(forbiddenObjectStorageDeleteViolations('sample/manifest.json', { service: { objectStorage: { permissions: ['upload', 'download', 'stat'] } } }), [])
  assert.equal(forbiddenObjectStorageDeleteViolations('sample/manifest.json', { service: { objectStorage: { permissions: ['upload', 'download', 'stat', 'delete'] } } }).length, 1)
  assert.equal(forbiddenObjectStorageDeleteViolations('sample/server-manifest.json', { objectStorage: { permissions: ['delete'] } }).length, 1)

  const manifestPaths: string[] = []
  for await (const path of glob('business/{domain,foundation,third-party}/**/{manifest,server-manifest}.json', {
    cwd: projectRoot,
    exclude: ['**/node_modules/**'],
  })) {
    manifestPaths.push(path)
  }
  manifestPaths.sort()
  assert.ok(manifestPaths.length > 0, 'expected at least one authored plugin manifest')

  const violations: string[] = []
  for (const manifestPath of manifestPaths) {
    const manifest = JSON.parse(await readFile(resolve(projectRoot, manifestPath), 'utf8'))
    violations.push(...forbiddenObjectStorageDeleteViolations(manifestPath, manifest))
  }
  assert.deepEqual(violations, [])
})

caseTest('release planner and cross-component pack tests keep hardcoded versions compatible with authored manifest ranges', {
  category: 'harness',
  reason: 'Runs on every code candidate to prevent test files from introducing stale hardcoded versions that violate real manifest dependency ranges.',
}, () => {
  const report = testVersionCompatibilityReport(projectRoot)
  assert.deepEqual(report.staleExceptions, [], `stale test version exceptions must be removed: ${JSON.stringify(report.staleExceptions)}`)
  assert.deepEqual(report.violations, [], formatTestVersionViolations(report.violations))
})

const BODY_MUTATION_METHODS = new Set(['append', 'appendChild', 'insertBefore', 'prepend'])
const HOST_GLOBAL_NAMES = new Set(['window', 'globalThis', 'self'])

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function isDocumentTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName) && typeNode.typeName.text === 'Document') return true
  if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) return typeNode.types.some(isDocumentTypeNode)
  if (ts.isParenthesizedTypeNode(typeNode)) return isDocumentTypeNode(typeNode.type)
  return false
}

function isHostDocumentExpression(expr: ts.Expression, docAliases: ReadonlySet<string>): boolean {
  const node = unwrapExpression(expr)
  if (ts.isIdentifier(node)) return node.text === 'document' || docAliases.has(node.text)
  if (ts.isPropertyAccessExpression(node)) {
    if (node.name.text === 'ownerDocument') return true
    if (node.name.text === 'document') {
      const base = unwrapExpression(node.expression)
      return ts.isIdentifier(base) && HOST_GLOBAL_NAMES.has(base.text)
    }
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isHostDocumentExpression(node.left, docAliases) || isHostDocumentExpression(node.right, docAliases)
    }
  }
  if (ts.isConditionalExpression(node)) {
    return isHostDocumentExpression(node.whenTrue, docAliases) || isHostDocumentExpression(node.whenFalse, docAliases)
  }
  return false
}

function containsHostDocumentBody(expr: ts.Expression, docAliases: ReadonlySet<string>): boolean {
  const node = unwrapExpression(expr)
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'body') {
    return isHostDocumentExpression(node.expression, docAliases)
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return containsHostDocumentBody(node.left, docAliases) || containsHostDocumentBody(node.right, docAliases)
    }
  }
  if (ts.isConditionalExpression(node)) {
    return containsHostDocumentBody(node.whenTrue, docAliases) || containsHostDocumentBody(node.whenFalse, docAliases)
  }
  return false
}

function pluginUiBodyMutationViolations(filePath: string, sourceText: string): string[] {
  const normalized = filePath.replaceAll('\\', '/')
  if (!/^business\/(?:domain|foundation|shared)\/.+\/ui\/.+\.[cm]?tsx?$/.test(normalized)) return []
  const scriptKind = normalized.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(normalized, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  const docAliases = new Set<string>()
  const collectAliases = (node: ts.Node): void => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && isDocumentTypeNode(node.type)) {
      docAliases.add(node.name.text)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (isDocumentTypeNode(node.type) || (node.initializer && isHostDocumentExpression(node.initializer, docAliases))) {
        docAliases.add(node.name.text)
      }
    }
    ts.forEachChild(node, collectAliases)
  }
  collectAliases(sf)

  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      if (BODY_MUTATION_METHODS.has(method) && containsHostDocumentBody(node.expression.expression, docAliases)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        violations.push(`${normalized}:${line}: business plugin UI must use mountUiOverlay/triggerUiDownload instead of direct host document.body.${method}()`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

caseTest('business plugin UI files mount overlays and download links via managed UI contracts instead of raw document.body mutations', {
  category: 'harness',
  reason: 'Prevents unowned body overlays and leaked global listeners across plugin UI mounts without relying on allowlist exemptions.',
}, async () => {
  const samplePath = 'business/domain/demo/src/client/ui/index.ts'
  for (const validSource of [
    "import { mountUiOverlay, triggerUiDownload } from '../../../../../../framework/client/ui/src/contracts/ui.js'; mountUiOverlay(overlay, signal); triggerUiDownload(url, 'a.csv', doc)",
    'const nodeEditDialog = { body: container }; nodeEditDialog.body.append(el)',
    'class Popup { tab = { document: { body: { append(_n: unknown) {} } } }; open(link: unknown) { this.tab.document.body.append(link) } }',
    'container.append(card)',
  ]) {
    assert.deepEqual(pluginUiBodyMutationViolations(samplePath, validSource), [], validSource)
  }
  for (const invalidSource of [
    'document.body.append(overlay)',
    'window.document.body.appendChild(overlay)',
    'container.ownerDocument.body.prepend(overlay)',
    'const doc = container.ownerDocument; doc.body.insertBefore(overlay, null)',
    'function open(doc: Document) { doc.body.append(overlay) }',
    "function open(doc: Document) { (doc.getElementById('root') ?? doc.body).append(overlay) }",
  ]) {
    assert.equal(pluginUiBodyMutationViolations(samplePath, invalidSource).length, 1, invalidSource)
  }

  const uiFiles: string[] = []
  for await (const path of glob('business/{domain,foundation,shared}/**/ui/**/*.{ts,tsx}', {
    cwd: projectRoot,
    exclude: ['**/node_modules/**', '**/tests/**', '**/third-party/**'],
  })) {
    uiFiles.push(path)
  }
  uiFiles.sort()
  assert.ok(uiFiles.length > 0, 'expected at least one business plugin UI file')
  const violations: string[] = []
  for (const file of uiFiles) {
    violations.push(...pluginUiBodyMutationViolations(file, await readFile(resolve(projectRoot, file), 'utf8')))
  }
  assert.deepEqual(violations, [])
})

caseTest('mountUiOverlay and triggerUiDownload enforce abort cleanup, idempotent close, and ephemeral anchor teardown', {
  category: 'unit',
  reason: 'Verifies the shared host-body UI contract primitives directly against minimal DOM stubs without browser overhead.',
}, () => {
  const makeStubEnv = () => {
    const children: unknown[] = []
    const body = {
      append(node: unknown) { children.push(node) },
    }
    const makeNode = () => {
      const node = {
        href: '',
        download: '',
        style: { display: '' },
        ownerDocument: null as unknown,
        clicked: 0,
        removed: 0,
        click() { node.clicked += 1 },
        remove() {
          node.removed += 1
          const idx = children.indexOf(node)
          if (idx >= 0) children.splice(idx, 1)
        },
      }
      return node
    }
    const doc = { body, createElement: () => makeNode() }
    return { children, doc, makeNode: () => Object.assign(makeNode(), { ownerDocument: doc }) }
  }

  {
    const env = makeStubEnv()
    const overlay = env.makeNode()
    const controller = new AbortController()
    let closes = 0
    const close = mountUiOverlay(overlay as unknown as HTMLElement, controller.signal, () => { closes += 1 })
    assert.equal(env.children.length, 1)
    controller.abort()
    assert.equal(env.children.length, 0)
    assert.equal(closes, 1)
    close()
    assert.equal(closes, 1)
  }

  {
    const env = makeStubEnv()
    const overlay = env.makeNode()
    const controller = new AbortController()
    let closes = 0
    const close = mountUiOverlay(overlay as unknown as HTMLElement, controller.signal, () => { closes += 1 })
    close()
    close()
    controller.abort()
    assert.equal(env.children.length, 0)
    assert.equal(closes, 1)
  }

  {
    const env = makeStubEnv()
    const overlay = env.makeNode()
    const controller = new AbortController()
    controller.abort()
    let closes = 0
    mountUiOverlay(overlay as unknown as HTMLElement, controller.signal, () => { closes += 1 })
    assert.equal(env.children.length, 0)
    assert.equal(closes, 1)
    assert.equal(overlay.removed, 1)
  }

  {
    const env = makeStubEnv()
    let created: ReturnType<typeof env.makeNode> | undefined
    const throwingDoc = {
      body: env.doc.body,
      createElement() {
        created = env.makeNode()
        created.click = () => { created!.clicked += 1; throw new Error('simulated click error') }
        return created
      },
    }
    assert.throws(() => triggerUiDownload('blob:demo', 'report.csv', throwingDoc as unknown as Document), /simulated click error/)
    assert.equal(created?.clicked, 1)
    assert.equal(created?.removed, 1)
    assert.equal(env.children.length, 0)
  }
})

const URL_LIKE_ENV_VAR = /_(?:URL|BASE_URL|ENDPOINT|ORIGIN)$/
const LOOPBACK_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function stripTemplateComment(line: string): string {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('#')) return ''
  return line.replace(/\s+#.*$/, '')
}

function composeServiceNames(composeText: string): Set<string> {
  const names = new Set<string>()
  let inServices = false
  for (const rawLine of composeText.split(/\r?\n/)) {
    if (/^services:\s*(?:#.*)?$/.test(rawLine)) { inServices = true; continue }
    if (inServices && /^\S/.test(rawLine) && !rawLine.trimStart().startsWith('#')) { inServices = false; continue }
    if (inServices) {
      const match = /^  ([a-z0-9][a-z0-9_-]*):\s*(?:#.*)?$/.exec(rawLine)
      if (match) names.add(match[1]!)
    }
  }
  return names
}

function deploymentTemplateEnvViolations(input: {
  composePath: string
  composeText: string
  envExamples: Array<{ path: string; text: string }>
  templateFiles: Array<{ path: string; text: string }>
}): string[] {
  const violations: string[] = []
  const emptyDeclaredVars = new Map<string, string>()
  for (const example of input.envExamples) {
    for (const rawLine of example.text.split(/\r?\n/)) {
      const line = stripTemplateComment(rawLine).trim()
      const match = /^([A-Z][A-Z0-9_]*)=$/.exec(line)
      if (match && !emptyDeclaredVars.has(match[1]!)) emptyDeclaredVars.set(match[1]!, example.path)
    }
  }

  const composeLines = input.composeText.split(/\r?\n/)
  for (let i = 0; i < composeLines.length; i++) {
    const code = stripTemplateComment(composeLines[i]!)
    if (!code) continue
    for (const match of code.matchAll(/\$\{([A-Z][A-Z0-9_]*):-([^}]+)\}/g)) {
      const varName = match[1]!
      const fallback = match[2]!
      const emptySource = emptyDeclaredVars.get(varName)
      if (emptySource) {
        violations.push(`${input.composePath}:${i + 1}: \${${varName}:-${fallback}} overrides explicit empty declaration in ${emptySource}; use \${${varName}:-} or \${${varName}-<default>}`)
      } else if (URL_LIKE_ENV_VAR.test(varName)) {
        violations.push(`${input.composePath}:${i + 1}: URL/origin variable \${${varName}:-${fallback}} must not supply a non-empty :- fallback; use \${${varName}:-} or \${${varName}-<default>}`)
      }
    }
  }

  const internalHosts = composeServiceNames(input.composeText)
  for (const file of input.templateFiles) {
    const lines = file.text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const code = stripTemplateComment(lines[i]!)
      if (!code) continue
      for (const match of code.matchAll(/\bhttp:\/\/(\[[^\]]+\]|[A-Za-z0-9._-]+)(?::\d+)?/gi)) {
        const host = match[1]!.toLowerCase()
        if (!LOOPBACK_HTTP_HOSTS.has(host) && !internalHosts.has(host)) {
          violations.push(`${file.path}:${i + 1}: plaintext http://${match[1]} is forbidden in deployment templates (only loopback or compose service hosts are allowed)`)
        }
      }
    }
  }
  return violations
}

caseTest('deployment compose and env templates keep empty-declared overrides and URLs fail-closed without plaintext external HTTP defaults', {
  category: 'harness',
  reason: 'Blocks compose :- fallback hijacking of explicitly empty env settings and prevents non-loopback plaintext HTTP defaults in deployment templates.',
}, async () => {
  const validCompose = [
    'services:',
    '  business:',
    '    environment:',
    '      ICODE_CONTROL_URL: http://control:45830',
    '      ICODE_PLUGIN_MARKET_REGISTRY: ${ICODE_PLUGIN_MARKET_REGISTRY:-}',
    '      ICODE_OPTIONAL_ENDPOINT: ${ICODE_OPTIONAL_ENDPOINT-https://safe.example}',
    '      ICODE_INTAKE_BACKFILL_DAYS: ${ICODE_INTAKE_BACKFILL_DAYS:-3}',
    '  control:',
    '    environment:',
    '      ICODE_BUSINESS_URL: http://business:45840',
  ].join('\n')
  const validExample = 'ICODE_PLUGIN_MARKET_REGISTRY=\nICODE_CONTROL_URL=http://127.0.0.1:45830\n# http://comment.example.com\n'
  assert.deepEqual(deploymentTemplateEnvViolations({
    composePath: 'sample/compose.yaml',
    composeText: validCompose,
    envExamples: [{ path: 'sample/server-stack.test.env.example', text: validExample }],
    templateFiles: [
      { path: 'sample/compose.yaml', text: validCompose },
      { path: 'sample/server-stack.test.env.example', text: validExample },
    ],
  }), [])

  const badCompose = [
    'services:',
    '  business:',
    '    environment:',
    '      ICODE_PLUGIN_MARKET_REGISTRY: ${ICODE_PLUGIN_MARKET_REGISTRY:-https://fallback.example}',
    '      ICODE_CUSTOM_BASE_URL: ${ICODE_CUSTOM_BASE_URL:-https://fallback.example}',
    '      ICODE_UPSTREAM: http://registry.example.com/npm',
  ].join('\n')
  const badViolations = deploymentTemplateEnvViolations({
    composePath: 'sample/compose.yaml',
    composeText: badCompose,
    envExamples: [{ path: 'sample/server-stack.test.env.example', text: 'ICODE_PLUGIN_MARKET_REGISTRY=\n' }],
    templateFiles: [{ path: 'sample/compose.yaml', text: badCompose }],
  })
  assert.equal(badViolations.length, 3, JSON.stringify(badViolations))
  assert.ok(badViolations.some(item => item.includes('ICODE_PLUGIN_MARKET_REGISTRY')))
  assert.ok(badViolations.some(item => item.includes('ICODE_CUSTOM_BASE_URL')))
  assert.ok(badViolations.some(item => item.includes('http://registry.example.com')))

  const composePath = 'operations/applications/deployment/install/server/compose.yaml'
  const composeText = await readFile(resolve(projectRoot, composePath), 'utf8')
  const envExamplePaths: string[] = []
  for await (const path of glob('operations/applications/deployment/install/**/server-stack.*.env.example', { cwd: projectRoot })) {
    envExamplePaths.push(path.replaceAll('\\', '/'))
  }
  envExamplePaths.sort()
  assert.ok(envExamplePaths.length >= 2, 'expected server-stack env example templates')
  const envExamples = await Promise.all(envExamplePaths.map(async path => ({ path, text: await readFile(resolve(projectRoot, path), 'utf8') })))

  const offlinePrefix = 'operations/applications/deployment/install/server/offline/'
  const templatePaths: string[] = []
  for await (const path of glob('operations/applications/deployment/install/**/*.{yaml,yml,example}', { cwd: projectRoot })) {
    templatePaths.push(path.replaceAll('\\', '/'))
  }
  for await (const path of glob('operations/applications/deployment/install/**/*.env*', { cwd: projectRoot })) {
    const normalized = path.replaceAll('\\', '/')
    if (!templatePaths.includes(normalized)) templatePaths.push(normalized)
  }
  templatePaths.sort()
  assert.ok(templatePaths.length >= 5, 'expected deployment install template files')
  const templateFiles = await Promise.all(templatePaths.map(async path => ({ path, text: await readFile(resolve(projectRoot, path), 'utf8') })))
  const standardTemplateFiles = templateFiles.filter(file => !file.path.startsWith(offlinePrefix))
  const offlineTemplateFiles = templateFiles.filter(file => file.path.startsWith(offlinePrefix))

  assert.deepEqual(deploymentTemplateEnvViolations({ composePath, composeText, envExamples, templateFiles: standardTemplateFiles }), [])

  if (offlineTemplateFiles.length > 0) {
    const offlineComposePath = `${offlinePrefix}compose.offline.yaml`
    const offlineComposeText = await readFile(resolve(projectRoot, offlineComposePath), 'utf8')
    const offlineEnvExamples = offlineTemplateFiles.filter(file => file.path.endsWith('.example'))
    assert.deepEqual(deploymentTemplateEnvViolations({
      composePath: offlineComposePath,
      composeText: offlineComposeText,
      envExamples: offlineEnvExamples,
      templateFiles: offlineTemplateFiles,
    }), [])
  }
})

const PROCESS_LAUNCH_CALLEES = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'execute'])

function isTaskkillCommandExpression(expr: ts.Expression): boolean {
  const node = unwrapExpression(expr)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return /(?:^|[\\/])taskkill(?:\.exe)?$/i.test(node.text.trim())
  }
  if (ts.isTemplateExpression(node)) {
    const tail = node.templateSpans.at(-1)?.literal.text ?? ''
    return /(?:^|[\\/])taskkill(?:\.exe)?$/i.test(tail.trim())
  }
  if (ts.isCallExpression(node)) {
    const callee = ts.isIdentifier(node.expression)
      ? node.expression.text
      : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ''
    if (callee === 'join' || callee === 'resolve') {
      const lastArg = node.arguments.at(-1)
      return Boolean(lastArg && isTaskkillCommandExpression(lastArg))
    }
  }
  return false
}

function directTaskkillViolations(filePath: string, sourceText: string): string[] {
  const normalized = filePath.replaceAll('\\', '/')
  if (!/^business\/(?:domain|foundation|shared)\/.+\.[cm]?tsx?$/.test(normalized)) return []
  const scriptKind = normalized.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(normalized, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ''
      if (PROCESS_LAUNCH_CALLEES.has(callee) && isTaskkillCommandExpression(node.arguments[0]!)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        violations.push(`${normalized}:${line}: business code must use framework/shared/shutdown/process-tree.ts instead of direct ${callee}(taskkill)`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

caseTest('business plugins use the shared process-tree primitive instead of direct taskkill launches or runtime internals', {
  category: 'harness',
  reason: 'Enforces tight boundary admission for framework/shared/shutdown/process-tree.ts and prevents business code from re-introducing ad-hoc or bare-PATH taskkill calls.',
}, async () => {
  const processTreeHelper = 'framework/shared/shutdown/process-tree.ts'
  const helperSource = await readFile(resolve(projectRoot, processTreeHelper), 'utf8')
  assert.deepEqual(
    sourceReferences(processTreeHelper, helperSource).map(ref => ref.specifier).sort(),
    ['node:child_process', 'node:path', 'node:util'],
    'process-tree helper must depend only on Node process/path/util builtins',
  )

  const importProcessTree = "import { signalProcessTree } from '../../../../../framework/shared/shutdown/process-tree.js'"
  assert.deepEqual(sourceBoundaryViolations('business/domain/agent-adapter-icode/src/client/runtime-command.ts', importProcessTree), [])
  assert.deepEqual(sourceBoundaryViolations('business/domain/requirement-intake/src/service/feishu-cli-transport.ts', importProcessTree), [])
  const analysisTree = "import { terminateProcessTree } from '../../../framework/shared/shutdown/process-tree.js'"
  assert.ok(sourceBoundaryViolations('business/shared/agent-protocol/analysis-process.ts', analysisTree).length > 0)
  assert.ok(sourceBoundaryViolations('business/shared/agent-protocol/other.ts', analysisTree).length > 0)

  assert.ok(sourceBoundaryViolations('business/domain/agent-adapter-icode/src/client/ui/index.tsx', "import { signalProcessTree } from '../../../../../../framework/shared/shutdown/process-tree.js'").length > 0)
  assert.ok(sourceBoundaryViolations('business/foundation/account-access/src/client/index.ts', importProcessTree).length > 0)
  assert.ok(sourceBoundaryViolations('business/shared/agent-protocol/unrelated.ts', "import { signalProcessTree } from '../../../framework/shared/shutdown/process-tree.js'").length > 0)
  assert.ok(sourceBoundaryViolations('business/domain/agent-adapter-icode/src/client/runtime-command.ts', "import { installShutdownHandlers } from '../../../../../framework/shared/shutdown/shutdown-signals.js'").length > 0)
  assert.ok(sourceBoundaryViolations('framework/client/ui/src/use-client-framework.ts', "import { signalProcessTree } from '../../../shared/shutdown/process-tree.js'").length > 0)

  const samplePath = 'business/domain/demo/src/client/runner.ts'
  for (const valid of [
    "import { signalProcessTree } from '../../../../../framework/shared/shutdown/process-tree.js'; await signalProcessTree(pid, 'SIGKILL')",
    "// spawn('taskkill', ['/pid', '1', '/t', '/f'])",
    "spawn(process.execPath, ['--version'])",
  ]) {
    assert.deepEqual(directTaskkillViolations(samplePath, valid), [], valid)
  }
  for (const invalid of [
    "spawn('taskkill', ['/pid', String(pid), '/t', '/f'])",
    "execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'])",
    "spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'])",
    "execute(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'])",
  ]) {
    assert.equal(directTaskkillViolations(samplePath, invalid).length, 1, invalid)
  }

  const businessFiles: string[] = []
  for await (const path of glob('business/{domain,foundation,shared}/**/*.{ts,tsx}', {
    cwd: projectRoot,
    exclude: ['**/node_modules/**', '**/tests/**', '**/third-party/**'],
  })) {
    businessFiles.push(path)
  }
  businessFiles.sort()
  assert.ok(businessFiles.length > 0, 'expected business production source files')
  const violations: string[] = []
  for (const file of businessFiles) {
    violations.push(...directTaskkillViolations(file, await readFile(resolve(projectRoot, file), 'utf8')))
  }
  assert.deepEqual(violations, [])
})

function isStdinPropertyAccess(node: ts.Expression): boolean {
  let current: ts.Expression = node
  while (ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current) || ts.isAsExpression(current)) {
    current = current.expression
  }
  if (!ts.isPropertyAccessExpression(current) || current.name.text !== 'stdin') return false
  let owner: ts.Expression = current.expression
  while (ts.isNonNullExpression(owner) || ts.isParenthesizedExpression(owner)) owner = owner.expression
  return !(ts.isIdentifier(owner) && owner.text === 'process')
}

function isChainedStdinErrorCall(node: ts.Expression): boolean {
  let current: ts.Expression = node
  while (ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current)) current = current.expression
  if (!ts.isCallExpression(current) || !ts.isPropertyAccessExpression(current.expression)) return false
  const method = current.expression.name.text
  return (method === 'on' || method === 'once') && isStdinPropertyAccess(current.expression.expression)
}

function directSubprocessStdinViolations(filePath: string, sourceText: string): string[] {
  const normalized = filePath.replaceAll('\\', '/')
  if (normalized === 'framework/shared/shutdown/child-stdin.ts') return []
  if (!/^(?:business|framework|console|engineering|operations|observability)\/.+\.[cm]?tsx?$/.test(normalized)) return []
  if (/(?:^|\/)(?:tests|third-party|node_modules)\//.test(normalized)) return []
  const scriptKind = normalized.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(normalized, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      const receiver = node.expression.expression
      if (method === 'end' && (isStdinPropertyAccess(receiver) || isChainedStdinErrorCall(receiver))) {
        const firstArg = node.arguments[0]
        const isCallbackOnly = Boolean(firstArg && (ts.isArrowFunction(firstArg) || ts.isFunctionExpression(firstArg)))
        if (node.arguments.length >= 1 && !isCallbackOnly) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          violations.push(`${normalized}:${line}: production code must use endChildStdin() from framework/shared/shutdown/child-stdin.ts instead of direct .stdin.end(...)`)
        }
      } else if ((method === 'on' || method === 'once') && isStdinPropertyAccess(receiver) && node.arguments.length >= 2) {
        const eventArg = node.arguments[0]!
        const handlerArg = node.arguments[1]!
        if (ts.isStringLiteralLike(eventArg) && eventArg.text === 'error'
          && ts.isIdentifier(handlerArg) && /^reject(?:Promise)?$/i.test(handlerArg.text)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          violations.push(`${normalized}:${line}: production code must not attach a bare Promise reject handler to .stdin.${method}('error', ${handlerArg.text}) without distinguishing EPIPE; use endChildStdin()`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

caseTest('production code uses the shared endChildStdin primitive instead of direct .stdin.end(payload) or bare stdin EPIPE rejects', {
  category: 'harness',
  reason: 'Prevents Node Writable.end(\'\') EPIPE races and uncaught stdin error crashes across subprocess callers by enforcing framework/shared/shutdown/child-stdin.ts.',
}, async () => {
  const helperPath = 'framework/shared/shutdown/child-stdin.ts'
  const helperSource = await readFile(resolve(projectRoot, helperPath), 'utf8')
  assert.deepEqual(
    sourceReferences(helperPath, helperSource).map(ref => ref.specifier),
    [],
    'child-stdin helper must remain zero-dependency',
  )

  const importDomain = "import { endChildStdin } from '../../../../../framework/shared/shutdown/child-stdin.js'"
  assert.deepEqual(sourceBoundaryViolations('business/domain/project-architecture/src/client/architecture-local.ts', importDomain), [])
  assert.ok(sourceBoundaryViolations('business/shared/agent-protocol/analysis-process.ts', "import { endChildStdin } from '../../../framework/shared/shutdown/child-stdin.js'").length > 0)
  assert.ok(sourceBoundaryViolations('business/domain/project-architecture/src/client/ui/index.tsx', "import { endChildStdin } from '../../../../../../framework/shared/shutdown/child-stdin.js'").length > 0)
  assert.ok(sourceBoundaryViolations('business/foundation/account-access/src/client/index.ts', importDomain).length > 0)
  assert.ok(sourceBoundaryViolations('business/shared/agent-protocol/unrelated.ts', "import { endChildStdin } from '../../../framework/shared/shutdown/child-stdin.js'").length > 0)
  assert.ok(sourceBoundaryViolations('framework/client/ui/src/use-client-framework.ts', "import { endChildStdin } from '../../../shared/shutdown/child-stdin.js'").length > 0)

  const samplePath = 'business/domain/demo/src/client/runner.ts'
  for (const valid of [
    "endChildStdin(proc.stdin, input, { onError: reject })",
    "child.stdin.end()",
    "child.stdin?.end()",
    "child.stdin.end(() => done())",
    "process.stdin.on('error', reject)",
  ]) {
    assert.deepEqual(directSubprocessStdinViolations(samplePath, valid), [], valid)
  }
  for (const invalid of [
    "proc.stdin!.on('error', reject).end(input)",
    "child.stdin?.end(input)",
    "child.stdin.end('')",
    "child.stdin!.end(JSON.stringify(payload))",
    "child.stdin.once('error', reject)",
  ]) {
    assert.ok(directSubprocessStdinViolations(samplePath, invalid).length >= 1, invalid)
  }

  const productionFiles: string[] = []
  for await (const path of glob('{business,framework,console,engineering,operations,observability}/**/*.{ts,tsx}', {
    cwd: projectRoot,
    exclude: ['**/node_modules/**', '**/tests/**', '**/third-party/**', '**/dist/**'],
  })) {
    productionFiles.push(path)
  }
  productionFiles.sort()
  assert.ok(productionFiles.length > 0, 'expected production source files')
  const violations: string[] = []
  for (const file of productionFiles) {
    violations.push(...directSubprocessStdinViolations(file, await readFile(resolve(projectRoot, file), 'utf8')))
  }
  assert.deepEqual(violations, [])
})

caseTest('direct objectStorage declarations in domain plugins are frozen to the explicit legacy allowlist', { category: 'harness', reason: 'New domain plugins must use managed ContentTransfer/contentStream policies instead of inventing bespoke OBS ticket or server re-read loops.' }, async () => {
  const allowedLegacyDomainStoragePlugins = new Set([
    'agent-resources',
    'data-platform',
    'team-collaboration',
  ])
  const manifests: string[] = []
  for await (const path of glob('business/domain/*/manifest.json', { cwd: projectRoot })) manifests.push(path)
  manifests.sort()
  assert.ok(manifests.length > 0, 'expected domain plugin manifests')
  const unauthorized: string[] = []
  const observed = new Set<string>()
  for (const file of manifests) {
    const pluginId = file.replaceAll('\\', '/').split('/')[2]!
    const parsed = JSON.parse(await readFile(resolve(projectRoot, file), 'utf8')) as {
      service?: { objectStorage?: unknown; contentStream?: { integrity?: unknown } }
    }
    if (parsed.service?.objectStorage !== undefined) {
      observed.add(pluginId)
      if (!allowedLegacyDomainStoragePlugins.has(pluginId)) unauthorized.push(pluginId)
    }
    if (parsed.service?.contentStream?.integrity !== undefined) {
      assert.ok(
        ['transport-md5', 'manifest-only', 'deep-verify'].includes(String(parsed.service.contentStream.integrity)),
        `invalid contentStream integrity in ${file}`,
      )
    }
  }
  assert.deepEqual(unauthorized, [], 'new domain plugins must not add unmanaged direct objectStorage grants without explicit review')
  for (const pluginId of allowedLegacyDomainStoragePlugins) {
    assert.ok(observed.has(pluginId), `remove migrated plugin from legacy objectStorage allowlist: ${pluginId}`)
  }
})

const DISCRETE_SEMVER_LITERAL = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const EMBEDDED_DISCRETE_VERSION_PATTERN = /\bversion\b[^;\n]{0,60}\bin\s*[\(\[]\s*['"]v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?['"]|\bversion\b[^;\n]{0,40}[!=]=\s*['"]v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?['"]/i

function stringLiteralText(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
    return stringLiteralText(node.expression)
  }
  return undefined
}

function isSemverLiteral(node: ts.Node): boolean {
  const text = stringLiteralText(node)
  return text !== undefined && DISCRETE_SEMVER_LITERAL.test(text)
}

function discreteVersionAllowlistViolations(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const violations: string[] = []
  const report = (node: ts.Node, message: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    violations.push(`${file}:${line + 1}: ${message}`)
  }
  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && [
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
    ].includes(node.operatorToken.kind)) {
      if (isSemverLiteral(node.left) || isSemverLiteral(node.right)) {
        report(node, `exact semver comparison (${node.getText(sf)})`)
      }
    }
    if (ts.isCaseClause(node) && isSemverLiteral(node.expression)) {
      report(node, `exact semver switch case (${node.getText(sf)})`)
    }
    if (ts.isArrayLiteralExpression(node) && node.elements.length > 0 && node.elements.every(el => isSemverLiteral(el))) {
      report(node, `discrete semver allowlist array (${node.getText(sf)})`)
    }
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
      if (EMBEDDED_DISCRETE_VERSION_PATTERN.test(node.text)) {
        report(node, 'embedded script discrete semver allowlist')
      }
    }
    if (ts.isTemplateExpression(node)) {
      const combined = node.head.text + node.templateSpans.map(span => '${...}' + span.literal.text).join('')
      if (EMBEDDED_DISCRETE_VERSION_PATTERN.test(combined)) {
        report(node, 'embedded script discrete semver allowlist')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

caseTest('agent adapters and protocol use semver minimum baselines instead of discrete version allowlists', {
  category: 'harness',
  reason: 'Prevents re-introducing hardcoded discrete CLI version allowlists that silently break every time an external Agent CLI ships a new minor or patch release.',
}, async () => {
  const sample = 'business/domain/agent-adapter-demo/src/client/version-check.ts'
  for (const valid of [
    "export const verifiedDemoMinVersion = '0.155.1'",
    "export const ok = (v: string) => semverAtLeast(v, '0.161.0')",
    "if (installation.version !== runtime.version) throw new Error('changed')",
    "if (host === '127.0.0.1') return true",
    "const clientInfo = { name: 'icode-teams', version: '0.2.0' }",
    "const py = `assert installed_version == payload['version'] and parts >= (0, 37, 0)`",
  ]) {
    assert.deepEqual(discreteVersionAllowlistViolations(sample, valid), [], valid)
  }
  for (const invalid of [
    "if (target?.version === '0.38.0') return true",
    "if (version !== '0.85.1') throw new Error('unverified')",
    "const sourceVersions = new Set(['0.31.0', '0.37.0', '0.38.0'])",
    "if (!['0.37.0', '0.38.0'].includes(installation.version ?? '')) return undefined",
    "export const verifiedCodexVersions = ['0.155.1', '0.160.1', '0.172.0'] as const",
    "switch (version) { case '0.38.0': return 2 }",
    "const py = `assert payload['version'] in ('0.37.0','0.38.0')`",
  ]) {
    assert.ok(discreteVersionAllowlistViolations(sample, invalid).length > 0, invalid)
  }

  const targetFiles: string[] = []
  for (const pattern of [
    'business/domain/agent-adapter-*/src/**/*.{ts,tsx}',
    'business/domain/agent-management/src/**/*.{ts,tsx}',
    'business/domain/hook-management/src/**/*.{ts,tsx}',
    'business/shared/agent-protocol/**/*.{ts,tsx}',
  ]) {
    for await (const path of glob(pattern, { cwd: projectRoot, exclude: ['**/node_modules/**', '**/tests/**'] })) {
      targetFiles.push(path)
    }
  }
  targetFiles.sort()
  assert.ok(targetFiles.length > 0, 'expected adapter/protocol source files')
  const violations: string[] = []
  for (const file of targetFiles) {
    violations.push(...discreteVersionAllowlistViolations(file, await readFile(resolve(projectRoot, file), 'utf8')))
  }
  assert.deepEqual(violations, [], 'adapters must use semver baselines and runtime/schema verification instead of discrete version allowlists')
})

const LEGACY_ASYNC_SET_INTERVAL_MAX: Record<string, number> = {
  'business/domain/agent-management/src/service/chrys-release-catalog/server.ts': 1,
  'business/domain/data-access/src/service/enrichment-worker.ts': 1,
  'business/domain/data-access/src/service/sync-worker.ts': 1,
  'business/foundation/project-management/src/client/ui/selection-provider.ts': 1,
  'business/domain/team-collaboration/src/client/ui/experience-live.ts': 2,
  'business/domain/team-collaboration/src/client/ui/index.ts': 1,
  'business/domain/workflow-designer/src/client/ownership.ts': 1,
  'business/domain/workflow-designer/src/client/ui/index.ts': 1,
  'business/foundation/account-access/src/client/ui/identity-provider.ts': 1,
  'business/foundation/account-access/src/client/ui/index.ts': 1,
  'business/foundation/account-access/src/client/ui/startup-gate.ts': 3,
  'business/foundation/auth-management/src/client/ui/index.ts': 1,
  'business/foundation/team-groups/src/client/ui/selection-provider.ts': 1,
  'console/src/ui/pages/clients/operations.tsx': 1,
  'console/src/ui/pages/clients/push.tsx': 1,
  'console/src/ui/pages/server/logs.tsx': 1,
  'console/src/ui/pages/server/page.tsx': 1,
  'framework/client/core/src/runtime.ts': 1,
  'framework/client/daemon/src/runtime.ts': 1,
  'framework/client/installation/src/component-runner.ts': 1,
  'framework/client/plugins/src/bundle-host.ts': 1,
  'framework/client/ui/src/use-remote-endpoints.ts': 1,
  'framework/service/business-host/src/database/background-jobs.ts': 1,
  'framework/shared/native-relay/native-relay.ts': 1,
  'framework/shared/remote-tunnel/src/mux.ts': 1,
}

function asyncSetIntervalViolations(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const asyncLikeNames = new Set<string>()
  const hasAsyncModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword))
  const bodyHasAsyncWork = (node: ts.Node): string | undefined => {
    let reason: string | undefined
    const visit = (current: ts.Node) => {
      if (reason) return
      if (ts.isFunctionLike(current) && current !== node && hasAsyncModifier(current)) {
        reason = 'nested async callback'
        return
      }
      if (ts.isAwaitExpression(current)) { reason = 'await expression'; return }
      if (ts.isVoidExpression(current) && ts.isCallExpression(current.expression)) { reason = 'void async call'; return }
      if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)
        && ['then', 'catch', 'finally'].includes(current.expression.name.text)) {
        reason = `.${current.expression.name.text}() promise chain`
        return
      }
      if (ts.isIdentifier(current) && current.text === 'Promise') { reason = 'Promise usage'; return }
      ts.forEachChild(current, visit)
    }
    visit(node)
    return reason
  }
  const collectDecls = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name
      && (hasAsyncModifier(node) || (node.body && bodyHasAsyncWork(node.body)))) {
      asyncLikeNames.add(node.name.text)
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isFunctionLike(node.initializer)
      && (hasAsyncModifier(node.initializer) || (node.initializer.body && bodyHasAsyncWork(node.initializer.body)))) {
      asyncLikeNames.add(node.name.text)
    }
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)
      && (hasAsyncModifier(node) || (node.body && bodyHasAsyncWork(node.body)))) {
      asyncLikeNames.add(node.name.text)
    }
    ts.forEachChild(node, collectDecls)
  }
  collectDecls(sf)

  const collectTransitive = (node: ts.Node) => {
    const check = (name: string, body?: ts.Node) => {
      if (!body || asyncLikeNames.has(name)) return
      let callsAsync = false
      const walk = (current: ts.Node) => {
        if (callsAsync) return
        if (ts.isCallExpression(current)) {
          const callee = ts.isIdentifier(current.expression) ? current.expression.text
            : ts.isPropertyAccessExpression(current.expression) ? current.expression.name.text : undefined
          if (callee && asyncLikeNames.has(callee)) callsAsync = true
        }
        ts.forEachChild(current, walk)
      }
      walk(body)
      if (callsAsync) asyncLikeNames.add(name)
    }
    if (ts.isFunctionDeclaration(node) && node.name) check(node.name.text, node.body)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isFunctionLike(node.initializer)) check(node.name.text, node.initializer.body)
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) check(node.name.text, node.body)
    ts.forEachChild(node, collectTransitive)
  }
  collectTransitive(sf)

  const hits: Array<{ line: number; detail: string }> = []
  const visit = (node: ts.Node, params = new Set<string>()) => {
    let nextParams = params
    if (ts.isFunctionLike(node)) {
      nextParams = new Set(params)
      for (const param of node.parameters) {
        if (ts.isIdentifier(param.name)) nextParams.add(param.name.text)
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression) ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined
      if (callee === 'setInterval' && node.arguments.length >= 1) {
        const cb = node.arguments[0]
        let detail: string | undefined
        if (ts.isFunctionLike(cb)) {
          if (hasAsyncModifier(cb)) detail = 'async callback in setInterval'
          else if (cb.body) {
            detail = bodyHasAsyncWork(cb.body)
            if (!detail) {
              const findCall = (current: ts.Node) => {
                if (detail) return
                if (ts.isCallExpression(current)) {
                  const id = ts.isIdentifier(current.expression) ? current.expression.text
                    : ts.isPropertyAccessExpression(current.expression) ? current.expression.name.text : undefined
                  if (id && asyncLikeNames.has(id)) detail = `calls async/promise fn "${id}"`
                }
                ts.forEachChild(current, findCall)
              }
              findCall(cb.body)
            }
          }
        } else if (ts.isIdentifier(cb) && asyncLikeNames.has(cb.text)) {
          detail = `passes async/promise fn "${cb.text}" directly to setInterval`
        } else if (ts.isPropertyAccessExpression(cb) && asyncLikeNames.has(cb.name.text)) {
          detail = `passes async/promise method "${cb.name.text}" directly to setInterval`
        } else if (ts.isIdentifier(cb) && nextParams.has(cb.text)) {
          detail = `passes opaque callback parameter "${cb.text}" to setInterval`
        }
        if (detail) {
          hits.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, detail })
        }
      }
    }
    ts.forEachChild(node, child => visit(child, nextParams))
  }
  visit(sf)
  const normalized = file.replaceAll('\\', '/')
  const maxAllowed = LEGACY_ASYNC_SET_INTERVAL_MAX[normalized] ?? 0
  if (hits.length <= maxAllowed) return []
  return hits.slice(maxAllowed).map(hit => `${normalized}:${hit.line}: avoid async setInterval (${hit.detail}); schedule the next tick with setTimeout after settlement`)
}

caseTest('production background loops use post-settlement setTimeout instead of async setInterval', {
  category: 'harness',
  reason: 'Prevents new wall-clock setInterval loops from driving async DB/RPC work that can overlap, hammer dependencies on slow ticks, or collapse error-observation windows.',
}, async () => {
  const sample = 'business/domain/demo/src/service/worker.ts'
  for (const valid of [
    'const timer = setInterval(() => { count += 1 }, 1000)',
    'const confirm = () => { process.kill(pid, 0) }; const timer = setInterval(confirm, 250)',
    'const refresh = () => { running ??= work().finally(() => { running = undefined; timer = setTimeout(refresh, 500) }) }',
  ]) {
    assert.deepEqual(asyncSetIntervalViolations(sample, valid), [], valid)
  }
  for (const invalid of [
    'setInterval(async () => { await poll() }, 1000)',
    'setInterval(() => { void poll() }, 1000)',
    'async function poll() {}; setInterval(poll, 1000)',
    'const refresh = () => { running ??= Promise.resolve().then(apply) }; setInterval(refresh, 250)',
    'const registerPoller = (tick: () => void, ms: number) => setInterval(tick, ms)',
  ]) {
    assert.ok(asyncSetIntervalViolations(sample, invalid).length > 0, invalid)
  }
  assert.deepEqual(asyncSetIntervalViolations('business/domain/data-access/src/service/sync-worker.ts', 'const refresh = () => { void poll() }; setInterval(refresh, 250)'), [])
  assert.ok(asyncSetIntervalViolations('business/domain/data-access/src/service/sync-worker.ts', 'const refresh = () => { void poll() }; setInterval(refresh, 250); setInterval(refresh, 250)').length > 0)

  const targetFiles: string[] = []
  for (const pattern of [
    'business/**/*.{ts,tsx}',
    'framework/**/*.{ts,tsx}',
    'console/**/*.{ts,tsx}',
    'observability/**/*.{ts,tsx}',
  ]) {
    for await (const path of glob(pattern, { cwd: projectRoot, exclude: ['**/node_modules/**', '**/tests/**', '**/*.test.ts', '**/*.d.ts'] })) {
      targetFiles.push(path)
    }
  }
  targetFiles.sort()
  assert.ok(targetFiles.length > 0, 'expected production source files')
  const violations: string[] = []
  for (const file of targetFiles) {
    violations.push(...asyncSetIntervalViolations(file, await readFile(resolve(projectRoot, file), 'utf8')))
  }
  assert.deepEqual(violations, [], 'new async background loops must use post-settlement setTimeout instead of setInterval')
})

caseTest('business plugins including user-guide pack.ts are forbidden from importing engineering modules', {
  category: 'harness',
  reason: 'Enforces strictly unidirectional engineering -> business dependencies after moving user-guide index synthesis orchestration out of business/domain/user-guide/src/client/pack.ts into engineering/user-guide/pack.ts.',
}, () => {
  assert.ok(
    sourceOwnershipViolations('business/domain/user-guide/src/client/pack.ts', "import { buildUserGuideIndexInMemory } from '../../../../../engineering/user-guide/sync.js'").length > 0,
  )
  assert.ok(
    sourceOwnershipViolations('business/domain/user-guide/src/client/pack.ts', "import { packUserGuideFromSources } from '../../../../../engineering/user-guide/pack.js'").length > 0,
  )
  assert.ok(sourceOwnershipViolations('business/domain/user-guide/src/client/index.ts', "import { buildUserGuideIndexInMemory } from '../../../../../engineering/user-guide/sync.js'").length > 0)
  assert.ok(sourceOwnershipViolations('business/domain/user-guide/src/client/ui/index.tsx', "import { buildUserGuideIndexInMemory } from '../../../../../../engineering/user-guide/sync.js'").length > 0)
  assert.ok(sourceOwnershipViolations('business/domain/other/src/client/pack.ts', "import { buildUserGuideIndexInMemory } from '../../../../../engineering/user-guide/sync.js'").length > 0)
  assert.ok(sourceOwnershipViolations('business/domain/user-guide/src/client/pack.ts', "import { sha256 } from '../../../../../engineering/release/src/releases.js'").length > 0)
  assert.deepEqual(
    sourceOwnershipViolations('engineering/user-guide/pack.ts', "import { packUserGuide } from '../../business/domain/user-guide/pack.js'"),
    [],
  )
})

caseTest('direct tar and ws imports are restricted to bounded framework seams and vetted release tools', {
  category: 'harness',
  reason: 'Enforces class-of-problem archive extraction and WebSocket connection-bounding invariants statically across all responsibility owners.',
}, () => {
  for (const forbiddenTar of [
    'business/domain/demo/src/service/archive.ts',
    'operations/applications/deployment/src/service-tools.ts',
    'framework/client/plugins/src/local-plugin-package.ts',
    'console/src/routes/upload.ts',
  ]) {
    for (const source of ["import { extract } from 'tar'", "import { pack } from 'tar-stream'", "require('tar-stream/headers.js')", "import('tar-stream')"]) {
      assert.ok(sourceOwnershipViolations(forbiddenTar, source).some(m => m.includes('framework/shared/archive/safe-tar.ts')), forbiddenTar)
    }
  }
  assert.deepEqual(sourceOwnershipViolations('framework/shared/archive/safe-tar.ts', "import { pack } from 'tar-stream'"), [])
  assert.ok(sourceOwnershipViolations('framework/shared/archive/safe-tar.ts', "import { extract } from 'tar'").length)
  assert.ok(sourceOwnershipViolations('engineering/release/src/npm-artifacts.ts', "import { extract } from 'tar-stream'").length)

  for (const forbiddenWs of [
    'business/domain/demo/src/client/ws.ts',
    'console/src/ws.ts',
    'framework/service/business-host/src/ws.ts',
  ]) {
    assert.ok(
      sourceOwnershipViolations(forbiddenWs, "import { WebSocketServer } from 'ws'").some(m => m.includes('bounded framework transport seams')),
      forbiddenWs,
    )
  }
  assert.deepEqual(sourceOwnershipViolations('framework/client/gateway/src/client-event-hub.ts', "import WebSocket, { WebSocketServer } from 'ws'"), [])
  assert.deepEqual(sourceOwnershipViolations('framework/shared/native-relay/native-relay.ts', "import WebSocket, { WebSocketServer } from 'ws'"), [])
})

caseTest('production code uses specific SDK Node entries regardless of import syntax or owner', {
  category: 'harness', reason: 'Require actionable diagnostics for aggregate and direct SDK source imports without blocking Skill APIs.',
}, () => {
  for (const file of [
    'business/domain/agent-resources/src/service/store.ts', 'business/foundation/example/src/service/test.ts',
    'framework/shared/sample.ts', 'operations/src/sample.ts', 'console/src/sample.ts',
    'engineering/architecture/sample.ts', 'observability/telemetry/sample.ts',
  ]) {
    for (const source of [
      "import { acquireFileLock as lock } from '@icode-teams/plugin-sdk/node'",
      "import type { SecretFinding } from '@icode-teams/plugin-sdk/node/index'",
      "export * as tools from '@icode-teams/plugin-sdk/node/'",
      "import tools = require('@icode-teams/plugin-sdk/node/index.js')",
      "type Issue = import('@icode-teams/plugin-sdk/node').SecretFinding",
      "const tools = require('@icode-teams/plugin-sdk/node/index.ts')",
      "const tools = import(`@icode-teams/plugin-sdk/node`)",
    ]) {
      const errors = sourceOwnershipViolations(file, source)
      assert.ok(errors.some(error => error.includes(file) && error.includes('node/file-lock')), `${file} ${source}`)
    }
    assert.deepEqual(sourceOwnershipViolations(file, "import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'"), [])
    assert.deepEqual(sourceOwnershipViolations(file, "import type { SkillCredentialRisk } from '@icode-teams/plugin-sdk/node/skill-source'"), [])
  }
  for (const file of ['engineering/architecture/sample.ts', 'framework/shared/sample.ts']) {
    for (const ref of ['../../packages/plugin-sdk/src/node/index.js', '../../packages/plugin-sdk/src/node', '../../packages/plugin-sdk/src/node/secret-scanner.ts', '@icode-teams/plugin-sdk/node/secret-scanner']) {
      assert.ok(sourceOwnershipViolations(file, `export * from '${ref}'`).some(error => error.includes(ref)), ref)
    }
  }
  for (const file of ['business/domain/other/src/service/store.ts', 'business/domain/agent-resources/src/service/publish.ts']) {
    assert.ok(sourceOwnershipViolations(file, "import type { SecretFinding } from '@icode-teams/plugin-sdk/node/secret-scanner'").some(error => error.includes('node/skill-source')))
  }
})

caseTest('SDK imports recognize equivalent paths but require the canonical publication entry', {
  category: 'harness', reason: 'Resolve SDK paths consistently in production sources without granting new scanner access.',
}, () => {
  const client = 'business/domain/agent-resources/src/client/index.ts'
  const service = 'business/domain/agent-resources/src/service/store.ts'
  for (const subpath of ['node//index', 'node/./index', 'node/a/../index', 'node//secret-scanner', 'node/./secret-scanner', 'node/file-lock/../secret-scanner', 'node/secret-scanner.js']) {
    const specifier = '@icode-teams/plugin-sdk/' + subpath
    for (const file of [client, service]) {
      assert.ok(sourceOwnershipViolations(file, `import type { SecretFinding } from '${specifier}'`).some(error => error.includes(specifier)), specifier)
    }
  }
  for (const from of ['../../../../../packages/plugin-sdk/src/node/secret-scanner.js', '@icode-teams/plugin-sdk/node//secret-scanner']) {
    const serviceErrors = sourceOwnershipViolations(service, `import '${from}'`).join('\n')
    assert.match(serviceErrors, /请通过 @icode-teams\/plugin-sdk\/node\/secret-scanner/)
    assert.doesNotMatch(serviceErrors, /node\/skill-source/)
    const clientErrors = sourceOwnershipViolations(client, `import '${from}'`).join('\n')
    assert.match(clientErrors, /node\/skill-source/)
    assert.doesNotMatch(clientErrors, /请通过 @icode-teams\/plugin-sdk\/node\/secret-scanner/)
  }
  assert.match(sourceOwnershipViolations(client, "import '../../../../../framework/shared/security/secret-scanner.js'").join('\n'), /node\/skill-source/)
})

caseTest('SDK dynamic imports recognize wrapped literals without resolving variable expressions', {
  category: 'harness', reason: 'Keep static import and require checks consistent for erased TypeScript expressions.',
}, () => {
  const file = 'business/domain/agent-resources/src/client/index.ts'
  for (const source of [
    "await import(('@icode-teams/plugin-sdk/node'))",
    "await import('@icode-teams/plugin-sdk/node/secret-scanner' as const)",
    "require(('@icode-teams/plugin-sdk/node/index' satisfies string)!)",
    "require(<string>'@icode-teams/plugin-sdk/node')",
    "(require as NodeRequire)('@icode-teams/plugin-sdk/node' as const)",
    "(<NodeRequire>require)('@icode-teams/plugin-sdk/node/index')",
    "(require satisfies NodeRequire)!('@icode-teams/plugin-sdk/node')",
    "(require)('@icode-teams/plugin-sdk/node')",
  ]) assert.ok(sourceOwnershipViolations(file, source).some(error => error.includes('plugin-sdk/node')), source)
  assert.deepEqual(sourceOwnershipViolations(file, "await import(('@icode-teams/plugin-sdk/node/file-lock' as const))"), [])
  assert.deepEqual(sourceReferences(file, "await import(path as string)"), [])
  assert.deepEqual(sourceReferences(file, "obj.require('pg'); (require)(path); require('p' + 'g')"), [])
})

caseTest('secret scanner and Control observability audit wiring keep their architecture seams', {
  category: 'harness',
  reason: 'Limit credential detection to the shared Skill checker and publication service while keeping observability separate from Control.',
}, async () => {
  const skillCheck = "import { createStreamingSecretScanner } from '../security/secret-scanner.js'"
  assert.deepEqual(sourceOwnershipViolations('framework/shared/agent-runtime-utils/skill-document.ts', skillCheck), [])
  const sdkScanner = "import { scanTextForSecrets } from '@icode-teams/plugin-sdk/node/secret-scanner'"
  assert.deepEqual(sourceOwnershipViolations('business/domain/agent-resources/src/service/index.ts', sdkScanner), [])
  assert.deepEqual(sourceOwnershipViolations('business/domain/agent-resources/src/service/store.ts', sdkScanner), [])
  assert.ok(sourceOwnershipViolations('business/domain/agent-resources/src/client/index.ts', sdkScanner).length > 0)
  assert.ok(sourceOwnershipViolations('business/domain/agent-resources/src/shared/validation.ts', sdkScanner).length > 0)
  assert.ok(sourceOwnershipViolations('business/domain/agent-resources/src/client/index.ts',
    "import { scanTextForSecrets } from '../../../../../framework/shared/security/secret-scanner.js'").length > 0)
  assert.deepEqual(
    sourceOwnershipViolations(
      'business/domain/agent-resources/src/service/index.ts',
      "import { scanTextForSecrets } from '../../../../../framework/shared/security/secret-scanner.js'",
    ),
    [],
  )
  assert.deepEqual(
    sourceOwnershipViolations(
      'business/domain/agent-resources/src/service/store.ts',
      "import { createStreamingSecretScanner } from '../../../../../framework/shared/security/secret-scanner.js'",
    ),
    [],
  )
  assert.ok(
    sourceOwnershipViolations(
      'business/domain/agent-resources/src/shared/validation.ts',
      "import { scanTextForSecrets } from '../../../../../framework/shared/security/secret-scanner.js'",
    ).length > 0,
  )
  assert.ok(
    sourceOwnershipViolations(
      'business/domain/demo/src/service/index.ts',
      "import { scanTextForSecrets } from '../../../../../framework/shared/security/secret-scanner.js'",
    ).length > 0,
  )
  assert.ok(
    sourceOwnershipViolations(
      'observability/diagnostics/src/routes/queries.ts',
      "import type { ControlSecurityAuditInput } from '../../../../console/contracts/audit.js'",
    ).length > 0,
  )
  const obsAssembly = await readFile(resolve(projectRoot, 'console/src/assembly/observability.ts'), 'utf8')
  assert.match(obsAssembly, /createServerLogRoutes\(\{[\s\S]*onExport/)
  assert.match(obsAssembly, /createDiagnosticQueryRoutes\(\{[\s\S]*onExport/)
})

caseTest('Control consumes only type-only foundation contracts and confines foundation management adapters to console/src/assembly/', {
  category: 'harness',
  reason: 'Prevents route/UI/non-assembly layers from importing business implementations, confines foundation src/management adapters to console/src/assembly/, isolates src/management from plugin client/service implementations, and confirms the retired business/shared/management-projection -> http.ts exemption stays removed.',
}, async () => {
  for (const [from, stmt] of [
    ['console/src/routes/account-devices.ts', "import type { AccountManagementSnapshot, DirectoryUser } from '../../../business/foundation/account-access/src/contract.js'"],
    ['console/src/cli/client.ts', "import type { Session } from '../../../business/foundation/account-access/contracts/session.js'"],
    ['console/src/ui/data/clients.ts', "import type { UserGroup } from '../../../../business/foundation/team-groups/src/contract.js'"],
    ['console/src/assembly/access.ts', "import { verifiedDeviceClaim } from '../../../business/foundation/account-access/src/management/device-claim-access.js'"],
    ['console/src/assembly/context.ts', "import { readBusinessAccounts } from '../../../business/foundation/account-access/src/management/management-projection.js'"],
    ['console/src/assembly/context.ts', "import { readBusinessGroups } from '../../../business/foundation/team-groups/src/management/management-projection.js'"],
    ['console/src/assembly/management.ts', "import { authenticateManagementAccount } from '../../../business/foundation/account-access/src/management/management-identity-client.js'"],
    ['business/foundation/account-access/src/management/management-projection.ts', "import { uuid, date } from '@icode-teams/plugin-sdk/foundation/identity'"],
    ['business/foundation/team-groups/src/management/management-projection.ts', "import { uuid, date } from '@icode-teams/plugin-sdk/foundation/identity'"],
  ] as const) {
    assert.deepEqual(sourceBoundaryViolations(from, stmt), [], `${from}: ${stmt}`)
  }

  for (const [from, stmt, pattern] of [
    ['console/src/routes/account-devices.ts', "import { verifiedDeviceClaim } from '../../../business/foundation/account-access/src/management/device-claim-access.js'", /only be consumed by console\/src\/assembly/],
    ['console/src/ui/data/clients.ts', "import { readBusinessGroups } from '../../../../business/foundation/team-groups/src/management/management-projection.js'", /only be consumed by console\/src\/assembly/],
    ['console/src/service-client.ts', "import { readBusinessAccounts } from '../../business/foundation/account-access/src/management/management-projection.js'", /only be consumed by console\/src\/assembly/],
    ['engineering/release/src/tool.ts', "import { readBusinessAccounts } from '../../../business/foundation/account-access/src/management/management-projection.js'", /only be consumed by console\/src\/assembly/],
    ['operations/devices/src/fleet.ts', "import { verifiedDeviceClaim } from '../../../business/foundation/account-access/src/management/device-claim-access.js'", /only be consumed by console\/src\/assembly/],
    ['console/src/routes/account-devices.ts', "import { accountIdentityState } from '../../../business/foundation/account-access/src/contract.js'", /type-only foundation business contracts/],
    ['console/src/assembly/context.ts', "import { readBusinessAccounts } from '../../../business/foundation/account-access/src/client/management-projection.js'", /exclusively in console\/src\/assembly/],
    ['console/src/assembly/context.ts', "import type { Task } from '../../../business/domain/team-collaboration/src/contract.js'", /type-only foundation business contracts/],
    ['console/src/assembly/context.ts', "import { uuid } from '../../../business/shared/management-projection/validation.js'", /type-only foundation business contracts/],
    ['business/foundation/account-access/src/client/index.ts', "import { readBusinessAccounts } from '../management/management-projection.js'", /isolated from plugin client and service implementations/],
    ['business/foundation/account-access/src/service/index.ts', "import { verifiedDeviceClaim } from '../management/device-claim-access.js'", /isolated from plugin client and service implementations/],
    ['business/foundation/account-access/src/management/management-projection.ts', "import { login } from '../client/index.js'", /isolated from plugin client and service implementations/],
    ['business/foundation/account-access/src/management/management-projection.ts', "import { store } from '../service/index.js'", /isolated from plugin client and service implementations/],
    ['business/shared/management-projection/validation.ts', "import { bearer } from '../../../framework/shared/http/http.js'", /public host contracts/],
    ['business/domain/demo/src/client/management-projection.ts', "import { uuid } from '../../../../shared/management-projection/validation.js'", /business\/shared is retired/],
  ] as const) {
    const violations = sourceBoundaryViolations(from, stmt)
    assert.ok(violations.some(message => pattern.test(message)), `${from}: ${stmt}\n${violations.join('\n')}`)
  }

  const accessAssembly = await readFile(resolve(projectRoot, 'console/src/assembly/access.ts'), 'utf8')
  assert.match(accessAssembly, /createAccountDeviceRoutes\(\{[\s\S]*verifyDeviceClaim/)
})

function optionalPluginDependencyViolations(manifests: ReadonlyArray<{ path: string; raw: unknown }>): string[] {
  const parsed = manifests.map(({ path, raw }) => {
    const runtimes = authoredRuntimeManifests(path, raw)
    const pluginId = (raw as { id: string }).id
    const mode = pluginDeploymentMode(path, raw)
    return { path, pluginId, mode, runtimes }
  })
  const optionalComponentOwners = new Map<string, string>()
  for (const plugin of parsed) {
    if (plugin.mode !== 'optional') continue
    for (const runtime of plugin.runtimes) {
      const componentId = runtime.componentId ?? runtime.id
      if (typeof componentId === 'string') optionalComponentOwners.set(componentId, plugin.pluginId)
    }
  }
  const violations: string[] = []
  for (const plugin of parsed) {
    for (const runtime of plugin.runtimes) {
      const declarerComponentId = runtime.componentId ?? runtime.id ?? plugin.pluginId
      if (runtime.dependencies === undefined) continue
      if (!Array.isArray(runtime.dependencies)) {
        violations.push(`${plugin.path} (${declarerComponentId}): dependencies must be an array`)
        continue
      }
      for (const dependency of runtime.dependencies) {
        if (!dependency || typeof dependency !== 'object' || Array.isArray(dependency)) continue
        const entry = dependency as { componentId?: unknown; optional?: unknown }
        if (typeof entry.componentId !== 'string') continue
        const targetOwner = optionalComponentOwners.get(entry.componentId)
        if (targetOwner === undefined || targetOwner === plugin.pluginId) continue
        if (entry.optional !== true) {
          violations.push(
            `${plugin.path} (${declarerComponentId}) declares non-optional dependency on optional plugin component ${entry.componentId} (owned by ${targetOwner})`,
          )
        }
      }
    }
  }
  return violations
}

caseTest('optional extension plugins are never required dependencies of other plugins in workspace manifests', {
  category: 'harness',
  reason: 'Dynamically discovers all business domain and foundation manifests and verifies no plugin declares a required dependency on a component owned by a different optional-deployment plugin.',
}, async () => {
  const manifests: Array<{ path: string; raw: unknown }> = []
  for (const area of ['business/domain', 'business/foundation']) {
    const entries = await readdir(resolve(projectRoot, area), { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const manifestPath = `${area}/${entry.name}/manifest.json`
      const raw = JSON.parse(await readFile(resolve(projectRoot, manifestPath), 'utf8'))
      manifests.push({ path: manifestPath, raw })
    }
  }
  assert.ok(manifests.length > 0, 'expected business plugin manifests')
  assert.deepEqual(optionalPluginDependencyViolations(manifests), [])
})

caseTest('optional plugin dependency checker rejects required cross-plugin dependencies and permits optional or self dependencies', {
  category: 'harness',
  reason: 'Positive and negative synthetic fixtures protect the optional-plugin dependency static guard against regressions.',
}, () => {
  const optionalAlpha = {
    path: 'business/domain/optional-alpha/manifest.json',
    raw: {
      id: 'optional-alpha',
      deployment: 'optional',
      client: {
        id: 'optional-alpha',
        hostApi: '4',
        dependencies: [{ componentId: 'optional-alpha-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }],
      },
      service: {
        componentId: 'optional-alpha-server',
        hostApi: 'server-v2',
        dependencies: [],
      },
    },
  }
  const optionalBeta = {
    path: 'business/domain/optional-beta/manifest.json',
    raw: {
      id: 'optional-beta',
      deployment: 'optional',
      client: {
        id: 'optional-beta',
        hostApi: '4',
        dependencies: [
          { componentId: 'optional-beta-server', range: '>=1.0.0 <2.0.0-0', host: 'service' },
          { componentId: 'optional-alpha', range: '>=1.0.0 <2.0.0-0', optional: true },
        ],
      },
      service: {
        componentId: 'optional-beta-server',
        hostApi: 'server-v2',
        dependencies: [{ componentId: 'optional-alpha-server', range: '>=1.0.0 <2.0.0-0', optional: true }],
      },
    },
  }
  const coreFeature = {
    path: 'business/domain/core-feature/manifest.json',
    raw: {
      id: 'core-feature',
      client: {
        id: 'core-feature',
        hostApi: '4',
        dependencies: [
          { componentId: 'core-feature-server', range: '>=1.0.0 <2.0.0-0', host: 'service' },
          { componentId: 'optional-alpha', range: '>=1.0.0 <2.0.0-0', optional: true },
        ],
      },
      service: {
        componentId: 'core-feature-server',
        hostApi: 'server-v2',
        dependencies: [{ componentId: 'optional-alpha-server', range: '>=1.0.0 <2.0.0-0', optional: true }],
      },
    },
  }
  const basePlatform = {
    path: 'business/foundation/base-platform/manifest.json',
    raw: {
      id: 'base-platform',
      client: { id: 'base-platform', hostApi: '4', dependencies: [] },
      service: { componentId: 'base-platform-server', hostApi: 'server-v2', dependencies: [] },
    },
  }

  assert.deepEqual(optionalPluginDependencyViolations([optionalAlpha, optionalBeta, coreFeature, basePlatform]), [])

  const coreClientRequiredViolation = optionalPluginDependencyViolations([
    optionalAlpha,
    {
      ...coreFeature,
      raw: {
        ...coreFeature.raw,
        client: {
          ...coreFeature.raw.client,
          dependencies: [{ componentId: 'optional-alpha', range: '>=1.0.0 <2.0.0-0' }],
        },
      },
    },
  ])
  assert.equal(coreClientRequiredViolation.length, 1)
  assert.match(coreClientRequiredViolation[0]!, /core-feature.*optional-alpha/)

  const coreServiceRequiredViolation = optionalPluginDependencyViolations([
    optionalAlpha,
    {
      ...coreFeature,
      raw: {
        ...coreFeature.raw,
        service: {
          ...coreFeature.raw.service,
          dependencies: [{ componentId: 'optional-alpha-server', range: '>=1.0.0 <2.0.0-0' }],
        },
      },
    },
  ])
  assert.equal(coreServiceRequiredViolation.length, 1)
  assert.match(coreServiceRequiredViolation[0]!, /core-feature-server.*optional-alpha-server/)

  const foundationRequiredViolation = optionalPluginDependencyViolations([
    optionalAlpha,
    {
      ...basePlatform,
      raw: {
        ...basePlatform.raw,
        client: {
          ...basePlatform.raw.client,
          dependencies: [{ componentId: 'optional-alpha', range: '>=1.0.0 <2.0.0-0' }],
        },
      },
    },
  ])
  assert.equal(foundationRequiredViolation.length, 1)
  assert.match(foundationRequiredViolation[0]!, /base-platform.*optional-alpha/)

  const optionalToOptionalClientViolation = optionalPluginDependencyViolations([
    optionalAlpha,
    {
      ...optionalBeta,
      raw: {
        ...optionalBeta.raw,
        client: {
          ...optionalBeta.raw.client,
          dependencies: [
            { componentId: 'optional-beta-server', range: '>=1.0.0 <2.0.0-0', host: 'service' },
            { componentId: 'optional-alpha', range: '>=1.0.0 <2.0.0-0' },
          ],
        },
      },
    },
  ])
  assert.equal(optionalToOptionalClientViolation.length, 1)
  assert.match(optionalToOptionalClientViolation[0]!, /optional-beta.*optional-alpha/)

  const optionalToOptionalServiceViolation = optionalPluginDependencyViolations([
    optionalAlpha,
    {
      ...optionalBeta,
      raw: {
        ...optionalBeta.raw,
        service: {
          ...optionalBeta.raw.service,
          dependencies: [{ componentId: 'optional-alpha-server', range: '>=1.0.0 <2.0.0-0' }],
        },
      },
    },
  ])
  assert.equal(optionalToOptionalServiceViolation.length, 1)
  assert.match(optionalToOptionalServiceViolation[0]!, /optional-beta-server.*optional-alpha-server/)
})

caseTest('repository architecture principles and intents manifests reference valid live modules', {
  category: 'unit',
  reason: 'Validates .agents/teams/architecture.json and .agents/teams/architecture-intents.json schema and module paths against the current workspace tree.',
}, () => {
  const principlesDoc = JSON.parse(readFileSync(resolve(projectRoot, '.agents/teams/architecture.json'), 'utf8')) as {
    version?: unknown
    principles?: unknown
  }
  assert.equal(principlesDoc.version, 1)
  assert.ok(Array.isArray(principlesDoc.principles) && principlesDoc.principles.length > 0)
  const declaredPrinciples = new Set<string>()
  for (const principle of principlesDoc.principles) {
    assert.equal(typeof principle, 'string')
    assert.ok(principle.trim().length > 0)
    declaredPrinciples.add(principle)
  }

  const intentsDoc = JSON.parse(readFileSync(resolve(projectRoot, '.agents/teams/architecture-intents.json'), 'utf8')) as {
    version?: unknown
    intents?: unknown
  }
  assert.equal(intentsDoc.version, 1)
  assert.ok(Array.isArray(intentsDoc.intents) && intentsDoc.intents.length > 0)
  const seenIds = new Set<string>()
  for (const raw of intentsDoc.intents) {
    assert.ok(raw && typeof raw === 'object')
    const intent = raw as {
      id?: unknown
      title?: unknown
      scope?: { level?: unknown; target?: unknown }
      status?: unknown
      rule?: { kind?: unknown; principle?: unknown; target?: unknown }
    }
    assert.equal(typeof intent.id, 'string')
    assert.ok(!seenIds.has(intent.id as string), `duplicate intent id: ${String(intent.id)}`)
    seenIds.add(intent.id as string)
    assert.equal(typeof intent.title, 'string')
    assert.ok(['draft', 'accepted', 'retired'].includes(String(intent.status)))
    if (intent.scope?.level === 'domain') {
      assert.ok(existsSync(resolve(projectRoot, '.agents/teams/blueprint.yaml')), `domain scope requires local .agents/teams/blueprint.yaml: ${String(intent.id)}`)
    }
    if (intent.scope?.level === 'module') {
      assert.equal(typeof intent.scope.target, 'string')
      assert.ok(existsSync(resolve(projectRoot, intent.scope.target as string)), `missing module scope target: ${String(intent.scope.target)}`)
    }
    if (intent.rule?.kind === 'principle') {
      assert.ok(declaredPrinciples.has(String(intent.rule.principle)), `undeclared principle: ${String(intent.rule.principle)}`)
    }
    if (intent.rule?.kind === 'forbid-dependency') {
      assert.equal(typeof intent.rule.target, 'string')
      assert.ok(existsSync(resolve(projectRoot, intent.rule.target as string)), `missing forbid-dependency target: ${String(intent.rule.target)}`)
    }
  }
})

function directProdYamlParseViolations(filePath: string, sourceText: string): string[] {
  const normalized = filePath.replaceAll('\\', '/')
  if (!/^operations\/applications\/deployment\/(?:.*\/)?production[^/]*\.ts$/.test(normalized)) return []
  if (/(?:^|\/)tests\//.test(normalized)) return []
  const sf = ts.createSourceFile(normalized, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let callsParseBusinessYaml = false
  let callsBindProductionYaml = false
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === 'parseBusinessYaml') callsParseBusinessYaml = true
      if (node.expression.text === 'bindProductionYaml') callsBindProductionYaml = true
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (callsParseBusinessYaml && !callsBindProductionYaml) {
    return [`${normalized}: PROD runtime entrypoint calling parseBusinessYaml() must bind via bindProductionYaml() first`]
  }
  return []
}

caseTest('all PROD deployment entrypoints bind prod.yaml via bindProductionYaml before calling parseBusinessYaml', {
  category: 'unit',
  reason: 'Prevents PROD runtime CLIs from parsing raw prod.yaml and failing on unexpanded bootstrap-only variables such as PROD_SERVER_INSTALL_VERSION.',
}, async () => {
  assert.deepEqual(
    directProdYamlParseViolations('operations/applications/deployment/production-demo.ts', 'parseBusinessYaml(bindProductionYaml(src, url, file))'),
    [],
  )
  assert.equal(
    directProdYamlParseViolations('operations/applications/deployment/production-demo.ts', 'parseBusinessYaml(src)').length,
    1,
  )

  const checked: string[] = []
  const violations: string[] = []
  for await (const path of glob('operations/applications/deployment/**/production*.ts', {
    cwd: projectRoot,
    exclude: ['**/tests/**', '**/node_modules/**'],
  })) {
    checked.push(path)
    const content = await readFile(resolve(projectRoot, path), 'utf8')
    violations.push(...directProdYamlParseViolations(path, content))
  }
  assert.ok(checked.length >= 2, `expected at least 2 production entrypoints, found: ${checked.join(', ')}`)
  assert.deepEqual(violations, [])
})
