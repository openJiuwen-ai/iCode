// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { glob, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { authoredRuntimeManifests } from '../../../release/source-declarations.js'
import { checkedVersionDeclarations } from '../../../release/refresh-component-versions.js'
import { checkedVersionDeclarations as checkedPublicationDeclarations, validatePlannedDependencies } from '../../../release/incremental-plan.js'
import { compareReleaseVersions } from '../../../release/contracts/release-versions.js'
import { checkedDependencyDeclarations } from '../../../../framework/shared/plugin-validation/declarations.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import {
  formatTestVersionViolations,
  loadTestVersionCompatibilityContext,
  scanTestSourceVersionCompatibility,
  testVersionCompatibilityReport,
} from '../../support/release/test-version-compatibility.js'

caseTest('declared release versions satisfy the current authored component dependency ranges', { category: 'harness', reason: 'Checks actual version data and working-tree manifests using production validators without building or publishing fixtures.' }, async () => {
  const raw = JSON.parse(await readFile('engineering/release/versions.json', 'utf8'))
  const declared = checkedVersionDeclarations(raw)
  checkpoint.deepEqual(checkedPublicationDeclarations(raw), { deliveryVersion: declared.deliveryVersion, clientVersion: declared.clientVersion, serverVersion: declared.serverVersion, components: declared.components })
  const base = process.env.ICODE_TEST_BASE_SHA ?? 'HEAD'
  const before = JSON.parse(execFileSync('git', ['show', `${base}:engineering/release/versions.json`], { encoding: 'utf8' }))
  checkpoint.ok(compareReleaseVersions(declared.deliveryVersion, before.deliveryVersion) >= 0, 'delivery version must not decrease')
  for (const field of ['clientVersion', 'serverVersion'] as const) {
    checkpoint.ok(declared[field], `${field} must be declared`)
    if (before[field]) checkpoint.ok(compareReleaseVersions(declared[field]!, before[field]) >= 0, `${field} must not decrease`)
  }
  for (const [id, version] of Object.entries(declared.components)) if (Object.hasOwn(before.components, id)) {
    checkpoint.ok(compareReleaseVersions(version, before.components[id]) >= 0, `${id} version must not decrease`)
  }
  const dependencies = new Map<string, import('../../../../framework/shared/plugin-contracts/declarations.js').ComponentDependency[]>()
  for await (const file of glob('business/{domain,foundation,third-party}/**/{manifest,server-manifest}.json', { exclude: ['**/node_modules/**'] })) {
    for (const manifest of authoredRuntimeManifests(file.replaceAll('\\', '/'), JSON.parse(await readFile(file, 'utf8')))) {
      const id = manifest.componentId ?? manifest.id
      if (!id || !(id in declared.components)) continue
      checkpoint.equal(dependencies.has(id), false, `duplicate authored component: ${id}`)
      dependencies.set(id, checkedDependencyDeclarations(manifest.dependencies, id))
    }
  }
  const planned = Object.entries(declared.components).map(([componentId, version]) => ({
    componentId, version, dependencies: dependencies.get(componentId),
  }))
  validatePlannedDependencies(planned)
  const floorChecks: Array<[string | null, string, string[], string]> = [
    [null, 'account-access-server', ['4.0.14', '4.0.14-test.9', '5.0.0'], '4.0.15-test.1'],
    [null, 'team-groups-server', ['2.0.20', '2.0.20-test.1', '3.0.0'], '2.0.21-test.1'],
    [null, 'account-access', ['1.4.20', '1.4.20-test.1', '2.0.0'], '1.4.21-test.1'],
    ['team-collaboration-server', 'account-access-server', ['2.0.0', '3.1.0', '4.0.14', '4.0.14-test.1', '5.0.0'], '4.0.15-test.1'],
    ['project-management-server', 'account-access-server', ['2.0.0', '3.0.10', '3.0.10-test.1', '5.0.0'], '3.1.0-test.1'],
    ['team-collaboration', 'account-access', ['1.0.0', '1.3.0', '1.3.4', '1.3.4-test.1', '2.0.0'], '1.3.5-test.1'],
    ['project-management', 'account-access', ['1.0.0', '1.3.0', '1.3.4', '1.3.4-test.1', '2.0.0'], '1.3.5-test.1'],
  ]
  for (const [consumerId, targetId, rejected, accepted] of floorChecks) {
    const dep = consumerId ? dependencies.get(consumerId)?.find(item => item.componentId === targetId) : undefined
    if (consumerId) checkpoint.ok(dep, `${consumerId} must declare ${targetId}`)
    const plan = (version: string) => consumerId
      ? [{ componentId: consumerId, version: declared.components[consumerId]!, dependencies: [dep!] }, { componentId: targetId, version, dependencies: [] }]
      : planned.map(item => item.componentId === targetId ? { ...item, version } : item)
    for (const version of rejected) checkpoint.throws(() => validatePlannedDependencies(plan(version)), new RegExp(`${consumerId ?? ''}.*requires ${targetId}`))
    validatePlannedDependencies(plan(accepted))
  }
  for (const invalid of [{ ...raw, clientVersion: '0.0.1-test.1' }, { ...raw, serverVersion: undefined }]) {
    checkpoint.throws(() => checkedVersionDeclarations(invalid), /invalid or incomplete/)
    checkpoint.throws(() => checkedPublicationDeclarations(invalid), /invalid application/)
  }
  for (const invalid of [null, { ...raw, deliveryVersion: 'invalid' }, { ...raw, components: [] },
    { ...raw, components: { ...raw.components, unknown: '1.0.0' } },
    { ...raw, components: { ...raw.components, 'client-core': '1.0.0-test.1' } }]) {
    checkpoint.throws(() => checkedVersionDeclarations(invalid), /invalid or incomplete component version declarations/)
    checkpoint.throws(() => checkedPublicationDeclarations(invalid), /invalid component release declarations/)
  }
})

caseTest('release planner and cross-component pack tests keep hardcoded versions compatible with authored manifest ranges', {
  category: 'harness',
  reason: 'Prevents stale hardcoded fixture versions in planner and multi-component pack tests from drifting behind tightened manifest dependency ranges.',
}, () => {
  const projectRoot = resolve(import.meta.dirname, '../../../..')
  const context = loadTestVersionCompatibilityContext(projectRoot)

  const plannerStale = scanTestSourceVersionCompatibility('synthetic/planner.test.ts', `
    import { createIncrementalPlan } from '../incremental-plan.js'
    flowTest('stale planner fixture', { category: 'business' }, async () => {
      await publication(await artifact('account-access', '1.3.5-test.6'))
      await createIncrementalPlan(root, request, commit)
    })
    caseTest('unrelated unit case in same file', { category: 'unit', reason: 'isolated' }, () => {
      const core = release('client-core', '1.0.0')
      return core
    })
  `, context)
  checkpoint.equal(plannerStale.length, 1)
  checkpoint.equal(plannerStale[0]?.rule, 'planner-incompat')
  checkpoint.equal(plannerStale[0]?.componentId, 'account-access')

  const packStale = scanTestSourceVersionCompatibility('synthetic/pack.test.ts', `
    import { caseTest as test } from '../flow-test.js'
    import { packAccountAccess, packAccountService } from '../account-access/pack.js'
    import { packTeamGroups, packTeamGroupsService } from '../team-groups/pack.js'
    test('direct stale pack', { category: 'unit', reason: 'x' }, async () => {
      await packAccountService('3.1.4', 'a.json')
      await packAccountAccess('1.4.10', 'b.json')
    })
    test('const folded and helper wrapped stale pack', { category: 'unit', reason: 'x' }, async () => {
      const v = '1.0.0'
      await packTeamGroupsService(v, 's.json')
      await packTeamGroups(v, 'c.json')
      await apply('account-access-server', packAccountService, '3.1.4')
      await packAccountAccess('1.4.10', 'c2.json')
    })
    test('negative assertion is ignored', { category: 'unit', reason: 'x' }, async () => {
      await assert.rejects(packAccountService('1.0.0', 'bad.json'))
      await packAccountAccess('1.4.10', 'ok.json')
    })
  `, context)
  checkpoint.deepEqual(
    packStale.map(item => [item.rule, item.componentId, item.version]),
    [
      ['pack-incompat', 'account-access-server', '3.1.4'],
      ['pack-incompat', 'team-groups-server', '1.0.0'],
      ['pack-incompat', 'account-access-server', '3.1.4'],
    ],
  )

  const report = testVersionCompatibilityReport(projectRoot)
  checkpoint.deepEqual(report.staleExceptions, [], `stale test version exceptions must be removed: ${JSON.stringify(report.staleExceptions)}`)
  checkpoint.deepEqual(report.violations, [], formatTestVersionViolations(report.violations))
})
