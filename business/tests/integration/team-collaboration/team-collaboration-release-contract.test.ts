// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedControlToolInput } from '../../../domain/team-collaboration/src/shared/releases/control-input.js'
import { loadPackedReleaseGuidance } from '../../support/team-collaboration/release-guidance-pack.js'
import { checkedReleaseGuidance } from '../../../domain/team-collaboration/src/service/releases/guidance.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { checkedReleaseCommand } from '../../../domain/team-collaboration/src/shared/releases/validation.js'
import { summarizeUpgradeSnapshot } from '../../../domain/team-collaboration/src/client/releases/control.js'
import { registerReleaseCommands } from '../../../domain/team-collaboration/src/client/releases/cli.js'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
caseTest('release command rejects actor spoofing, unknown fields and unbounded pagination', { category: 'unit', reason: 'Pure contract and Control snapshot classification; no host or business state is simulated.' }, () => {
  assert.throws(() => checkedReleaseCommand({ action: 'release.get', projectId: 'p', versionId: 'v', actorId: 'other' }), { status: 400 })
  assert.throws(() => checkedReleaseCommand({ action: 'release.list', projectId: 'p', limit: 51 }), { status: 400 })
  assert.throws(() => checkedReleaseCommand({ action: 'release.get', projectId: 'p', versionId: 'v', root: '/tmp/local' }), { status: 400 })
  assert.throws(() => checkedReleaseCommand({ action: 'release.context', projectId: 'p', versionId: 'v', guidance: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration', version: 'old', sha256: 'a'.repeat(64) } }), { status: 400 })
})
caseTest('Control upgrade snapshot separates exact versions, offline reports, missing clients and no data', { category: 'unit', reason: 'Pure contract and Control snapshot classification; no host or business state is simulated.' }, () => {
  const query = { observationId: 'o', releaseId: 'r', featureIds: ['feature-1'], context: 'test', environment: 'test', mapping: { componentId: 'feature', version: '2.0.0', nodeIds: ['matched', 'different', 'offline', 'stale', 'absent', 'disabled', 'missing'] }, window: { from: '2026-10-20T11:59:00Z', to: '2026-10-20T12:00:00Z' } }
  const client = (id: string, version = '2.0.0') => ({ id, health: 'healthy', lastSeenAt: '2026-10-20T11:59:30Z', components: [{ id: 'feature', version, health: 'healthy', enabled: true }] })
  const snapshot = [client('matched'), client('different', '1.0.0'), { ...client('offline'), health: 'offline' }, { ...client('stale'), lastSeenAt: '2026-10-20T11:00:00Z' }, { ...client('absent'), components: [] }, { ...client('disabled'), components: [{ id: 'feature', version: '2.0.0', health: 'healthy', enabled: false }] }]
  const result = summarizeUpgradeSnapshot(snapshot, query, '2026-10-20T12:00:00Z', '2026-10-20T12:00:01Z', { version: '1.1.7', catalogRevision: 'a'.repeat(64), serverFingerprint: 'b'.repeat(64) })
  assert.deepEqual(result.counts, { matched: 1, different: 1, unknown: 4, missing: 1, total: 7 })
  assert.equal(result.state, 'available'); assert.equal(result.completeness, 'partial'); assert.match(result.source.digest!, /^[a-f0-9]{64}$/)
  const empty = summarizeUpgradeSnapshot([], query, result.startedAt, result.collectedAt, { version: '1.1.7', catalogRevision: 'a'.repeat(64), serverFingerprint: 'b'.repeat(64) })
  assert.equal(empty.state, 'no-data'); assert.equal(empty.counts?.missing, 7)
  assert.throws(() => summarizeUpgradeSnapshot({ clients: [] }, query, result.startedAt, result.collectedAt, { version: '1.1.7', catalogRevision: 'a'.repeat(64), serverFingerprint: 'b'.repeat(64) }), { status: 502 })
})
caseTest('release CLI registers explicit routes and validates before authenticated dispatch', { category: 'unit', reason: 'Pure contract and Control snapshot classification; no host or business state is simulated.' }, async () => {
  const registry = new CliRegistry(); const requests: unknown[] = []
  registerReleaseCommands(registry, async command => { requests.push(command); return { ok: true } })
  const result = await registry.run(['teams', 'releases', 'get', '--input', '{"projectId":"p","versionId":"v"}', '--json'], 'teams')
  assert.equal(result.json, true); assert.deepEqual(requests, [{ action: 'release.get', projectId: 'p', versionId: 'v' }])
  await assert.rejects(registry.run(['teams', 'releases', 'get', '--input', '{"action":"release.record","projectId":"p","versionId":"v"}'], 'teams'), { status: 400 })
  assert.equal(requests.length, 1)
})
caseTest('Control query failure remains a failed observation with no upgrade counts', { category: 'unit', reason: 'Pure contract and Control snapshot classification; no host or business state is simulated.' }, async () => {
  const { collectControlUpgrades } = await import('../../../domain/team-collaboration/src/client/releases/control.js')
  const to = new Date(Date.now() - 1_000).toISOString()
  const result = await collectControlUpgrades({ executable: '/missing-verified-cli', version: '1.1.7', catalogRevision: 'a'.repeat(64) },
    { observationId: 'failed', releaseId: 'r', featureIds: ['feature-1'], context: 'test', environment: 'test', mapping: { componentId: 'feature', version: '2.0.0', nodeIds: ['selected'] }, window: { from: new Date(Date.now() - 60_000).toISOString(), to } })
  assert.equal(result.state, 'failed'); assert.equal(result.completeness, 'none'); assert.equal(result.counts, null); assert.equal(result.source.digest, null)
  assert.equal(result.diagnostic, 'control-query-failed')
})
caseTest('installed release CLI uses fixed metadata and preserves rejection versus unknown outcomes', { category: 'unit', reason: 'Pure contract and Control snapshot classification; no host or business state is simulated.' }, async () => {
  const { executeReleaseCli, releaseCliContributions } = await import('../../../domain/team-collaboration/src/client/releases/cli.js')
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  assert.equal(checkedCliContributions(releaseCliContributions).length, 17)
  for (const route of releaseCliContributions) {
    assert.ok(route.documentation)
    for (const example of route.documentation.examples) {
      const result = await executeReleaseCli({ action: route.action, values: example.values }, async () => ({}))
      assert.equal(result.status, 'ok', route.action)
    }
  }
  const requests: unknown[] = []
  const input = { action: 'release-cli.get', values: { input: '{"projectId":"p","versionId":"v"}' } }
  const result = await executeReleaseCli(input, async (plugin, command) => { requests.push({ plugin, command }); return { version: 'observed' } })
  assert.deepEqual(result, { status: 'ok', value: { version: 'observed' } })
  assert.deepEqual(requests, [{ plugin: 'account-access', command: { action: 'invoke', componentId: 'team-collaboration-server', input: { action: 'release.get', projectId: 'p', versionId: 'v' } } }])
  const refusal = await executeReleaseCli(input, async () => { throw Object.assign(new Error('denied: missing release owner role'), { status: 403 }) })
  assert.equal(refusal.status, 'rejected')
  assert.equal(refusal.error.code, 'permission-denied')
  assert.equal(refusal.error.message, 'denied: missing release owner role')
  const conflict = await executeReleaseCli(input, async () => { throw Object.assign(new Error('version revision 3 conflicts with current 4'), { status: 409 }) })
  assert.equal(conflict.status, 'rejected')
  assert.equal(conflict.error.code, 'revision-conflict')
  assert.equal(conflict.error.message, 'version revision 3 conflicts with current 4')
  let attempts = 0
  const unknown = await executeReleaseCli(input, async () => { attempts++; throw new Error('connection closed after send') })
  assert.equal(unknown.status, 'unknown'); assert.equal(unknown.error.message, 'connection closed after send'); assert.equal(attempts, 1, 'unknown requests are not repeated with another identity')
  const spoof = await executeReleaseCli({ action: 'release-cli.get', values: { input: '{"projectId":"p","versionId":"v","actor":"other"}' } }, async () => { throw new Error('must not dispatch') })
  assert.equal(spoof.status, 'rejected')
})
caseTest('release work context fixes the selected version basis and only registered CLI reads', { category: 'unit', reason: 'Pure contract and Control snapshot classification; no host or business state is simulated.' }, async () => {
  const { releaseWorkContext } = await import('../../../domain/team-collaboration/src/client/releases/work-context.js')
  const context = releaseWorkContext({ contractVersion: 1, projectId: 'p', versionId: 'v', revision: 7, featureId: 'f', releaseId: 'r', summary: 'Review published feature', guidance: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }, contextAction: { action: 'release.context', projectId: 'p', versionId: 'v', featureId: 'f', releaseId: 'r', expectedVersionRevision: 7, guidance: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' } }, returnActions: ['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.confirm', 'release.issue'] }, [], 'verify-feature')
  assert.deepEqual(context.sources[0].revision, { kind: 'object-revision', value: 7 })
  assert.equal(context.reads[0].commandId, 'release-context'); assert.equal(context.reads[0].componentId, 'team-collaboration')
  assert.deepEqual(JSON.parse(String(context.reads[0].values.input)), { projectId: 'p', versionId: 'v', expectedVersionRevision: 7, guidance: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }, featureId: 'f', releaseId: 'r' })
  assert.deepEqual(context.basis, [], 'reading preparation does not claim business adoption')
  assert.deepEqual(context.guidance[0], { id: 'teams-collaboration', componentId: 'skill-teams-collaboration', kind: 'business-guidance' })
  assert.deepEqual(context.skills, [], 'no unverified shared Skill identity is invented')
})
caseTest('release guidance pack carries the independent Skill reference without duplicating its body', { category: 'harness', reason: 'Builds and imports the actual release guidance pack contribution; no same-name or hand-written guidance substitutes.' }, async () => {
  const { readFile } = await import('node:fs/promises')
  const { createHash } = await import('node:crypto')
  const guidance = await loadPackedReleaseGuidance('2.3.4')
  const source = await readFile(new URL('../../../../.agents/skills/teams-collaboration/SKILL.md', import.meta.url), 'utf8')
  assert.equal(guidance.id, 'teams-collaboration'); assert.equal(guidance.componentId, 'skill-teams-collaboration')
  assert.equal(Object.hasOwn(guidance, 'text'), false); assert.equal(Object.hasOwn(guidance, 'version'), false); assert.equal(Object.hasOwn(guidance, 'sha256'), false)
  assert.deepEqual(guidance.nativeSkill, { discovery: 'unverified', reading: 'unverified', adoption: 'unverified' })
  assert.throws(() => checkedReleaseGuidance({ ...guidance, text: 'same name, changed body' }), { status: 503 })
  const reference = await readFile(new URL('../../../../.agents/skills/teams-collaboration/references/release-tracking.md', import.meta.url), 'utf8'); assert.match(source, /references\/release-tracking.md/); assert.match(reference, /behavior.*usage/); assert.match(reference, /operation-id/)
  const tool = guidance.controlTool
  assert.equal(tool.id, 'release-control-upgrades'); assert.equal(tool.version, '2.3.4')
  assert.equal(createHash('sha256').update(tool.source).digest('hex'), tool.sha256)
  const preparer = await readFile(new URL('../../../../engineering/release/install-control-cli.mjs', import.meta.url), 'utf8')
  assert.equal(tool.preparer.sha256, createHash('sha256').update(preparer).digest('hex'))
  assert.throws(() => checkedReleaseGuidance({ ...guidance, controlTool: { ...tool, source: tool.source + 'changed bytes' } }), { status: 503 })
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path')
  const { execFile } = await import('node:child_process'); const { promisify } = await import('node:util')
  const directory = await mkdtemp(join(tmpdir(), 'release-installed-tool-'))
  try {
    const entry = join(directory, 'collector.mjs')
    await writeFile(entry, tool.source, { mode: 0o600, flag: 'wx' })
    const outputPath = join(directory, 'missing-input-result.json')
    await promisify(execFile)(process.execPath, [entry, '--registry', '', '--input', 'missing.json', '--output', outputPath], { cwd: directory, timeout: 10_000 }).then(() => { throw new Error('missing private input must fail') }, error => { assert.equal(error.code, 1) })
    const output = JSON.parse(await readFile(outputPath, 'utf8'))
    assert.deepEqual(output, { status: 'failed', stage: 'input', code: 'release-control-input-failed' })
    const protectedPath = join(directory, 'existing-private-result.json')
    await writeFile(protectedPath, 'keep original', { flag: 'wx' })
    await promisify(execFile)(process.execPath, [entry, '--registry', '', '--input', 'missing.json', '--output', protectedPath], { cwd: directory, timeout: 10_000 }).then(() => { throw new Error('existing output must not be replaced') }, error => { assert.equal(error.code, 1) })
    assert.equal(await readFile(protectedPath, 'utf8'), 'keep original')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('release association contracts reject native paths identities and unknown continuation fields', { category: 'unit', reason: 'Checks the public report schema without any native session or business state simulation.' }, async () => {
  const { checkedReleaseCommand } = await import('../../../domain/team-collaboration/src/shared/releases/validation.js')
  const input = { action: 'release.association.record', projectId: 'p', versionId: 'v', associationId: 'job', operationId: 'op', expectedRevision: 0,
    target: { jobKind: 'plan-version' }, receipt: { receiptSubject: 'actor', requestId: 'request', requestDigest: 'a'.repeat(64), materialsDigest: 'b'.repeat(64), localReference: { requestId: 'request' },
      mode: { kind: 'new' }, context: { versionRevision: 1, guidance: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }, sha256: 'd'.repeat(64) }, launch: 'unknown' } }
  assert.equal(checkedReleaseCommand(input).action, 'release.association.record')
  assert.throws(() => checkedReleaseCommand({ ...input, receipt: { ...input.receipt, context: { ...input.receipt.context, guidance: { ...input.receipt.context.guidance, text: 'full guidance is not a reference' } } } }), { status: 400 })
  for (const field of ['native', 'cwd', 'instancePath', 'actorId']) assert.throws(() => checkedReleaseCommand({ ...input, receipt: { ...input.receipt, [field]: 'must-stay-local' } }), { status: 400 })
  assert.throws(() => checkedReleaseCommand({ ...input, receipt: { ...input.receipt, localReference: { requestId: 'request', sessionId: 'native-id' } } }), { status: 400 })
  assert.throws(() => checkedReleaseCommand({ ...input, receipt: { ...input.receipt, mode: { kind: 'new', receiptId: 'hidden-resume' } } }), { status: 400 })
})

caseTest('Control capsule command rejects executable URLs credentials and caller-selected environments', { category: 'unit', reason: 'Checks the installed business read contract before any server or local process is invoked.' }, () => {
  const input = { action: 'release.control-tool', projectId: 'p', versionId: 'v', expectedVersionRevision: 2, releaseId: 'r', featureId: 'f', observationId: 'o',
    context: 'test', componentId: 'client-cli', componentVersion: '1.0.0', nodeIds: ['selected'], window: { from: '2026-10-20T00:00:00Z', to: '2026-10-20T01:00:00Z' } }
  assert.equal(checkedReleaseCommand(input).action, 'release.control-tool')
  for (const field of ['executable', 'url', 'registry', 'server', 'shell', 'token', 'environment']) assert.throws(() => checkedReleaseCommand({ ...input, [field]: 'forbidden' }), { status: 400 })
  const nodeIds = Array.from({ length: 200 }, (_, index) => `${index}-${'n'.repeat(116)}`)
  assert.equal(checkedReleaseCommand({ ...input, nodeIds }).action, 'release.control-tool')
  const bound = checkedControlToolInput({ contractVersion: 1, projectId: input.projectId, versionId: input.versionId, versionRevision: 2,
    query: { observationId: input.observationId, releaseId: input.releaseId, featureIds: [input.featureId], context: input.context, environment: 'test',
      mapping: { componentId: input.componentId, version: input.componentVersion, nodeIds }, window: input.window } })
  assert.equal(bound.query.mapping.nodeIds.length, 200, 'every valid maximum-size business selection remains executable by the installed tool')
})

caseTest('installed Control tool cancellation closes its real npm request and only removes owned temporary state', { category: 'harness', reason: 'Runs the packaged Node tool and real Control preparer/npm against a deliberately stalled local registry; checks process and file cleanup without fabricating business evidence.', timeout: 30_000 }, async () => {
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process'); const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path')
  const guide = await loadPackedReleaseGuidance('1.0.0-test')
  const root = await mkdtemp(join(tmpdir(), 'release-tool-cancel-'))
  const temporary = join(root, 'temporary'); await mkdir(temporary)
  const sentinel = join(root, 'unrelated-owned-fixture.txt'); await writeFile(sentinel, 'keep')
  const entry = join(root, 'collector.mjs'), input = join(root, 'input.json'), outputPath = join(root, 'result.json'), npmrc = join(root, 'private.npmrc')
  await writeFile(entry, guide.controlTool.source, { flag: 'wx', mode: 0o600 }); await writeFile(npmrc, '')
  await writeFile(input, JSON.stringify({ contractVersion: 1, projectId: 'p', versionId: 'v', versionRevision: 1,
    query: { observationId: 'o', releaseId: 'r', featureIds: ['f'], context: 'test', environment: 'test', mapping: { componentId: 'client-cli', version: '1.0.0', nodeIds: ['selected'] },
      window: { from: '2026-10-20T00:00:00Z', to: '2026-10-20T01:00:00Z' } } }))
  const server = createServer((_request, _response) => { })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  const request = once(server, 'request', { signal: AbortSignal.timeout(10_000) })
  const child = spawn(process.execPath, [entry, '--registry', `http://127.0.0.1:${port}/`, '--input', input, '--output', outputPath], { cwd: root,
    env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary, NPM_CONFIG_USERCONFIG: npmrc, NPM_CONFIG_OFFLINE: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = once(child, 'close')
  child.stdout.resume(); child.stderr.resume()
  try {
    const [, response] = await request
    const closed = once(response, 'close', { signal: AbortSignal.timeout(10_000) })
    assert.equal(child.kill('SIGTERM'), true)
    const [code] = await exited
    await closed
    assert.equal(code, 130); assert.deepEqual(JSON.parse(await readFile(outputPath, 'utf8')), { status: 'failed', stage: 'prepare', code: 'release-control-prepare-failed' })
    assert.deepEqual(await readdir(temporary), [], 'preparer, npm scratch and partial CLI prefix are inside the one removed owned directory')
    assert.equal(await readFile(sentinel, 'utf8'), 'keep')
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    try { await exited } finally { await rm(root, { recursive: true, force: true }) }
  }
})
