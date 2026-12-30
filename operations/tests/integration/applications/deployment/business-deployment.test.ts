// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createProductRelease } from '../../../../../engineering/release/src/product-release.js'
import { fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { createHash } from 'node:crypto'
import { Pool } from 'pg'
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { singleAccountFixture, testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { checkedBusinessSpec, checkBusinessPluginPlatforms, renderBusinessIngress, stackValues, type BusinessDeploymentSpec } from '../../../../applications/deployment/install/business/spec.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { rejectLegacyAnalyticsDatabase } from '../../../../applications/deployment/install/server/database-url.js'
import { checkedDeploymentMigrations } from '../../../../../engineering/release/contracts/deployment-migration.js'
import { prepareBusinessDatabase } from '../../../../applications/deployment/install/business/database.js'
import { command, deployBusiness, retainArchivedServerSelection } from '../../../../applications/deployment/install/business/deploy-business.js'
import { activateBusinessProduct, recoverArchivedServerPreview, businessDeploymentOverview, businessDeploymentReleases, businessVerificationClientArtifact, reconcileBusinessStorage, remoteBusiness, runBusinessControl, verifyBusinessStorage } from '../../../../applications/deployment/install/business/remote.js'
import { assertTraceOperation } from '../../../../../engineering/testing/trace.js'
import { mainTaskJournal } from '../../../../applications/deployment/src/main-task-journal.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { metricsInvalidProbeToken, metricsLoopbackScript, parseLoopbackMetricsReport, verifyMetricsExposure, verifyPublicMetricsClosed } from '../../../../applications/deployment/install/business/metrics-exposure.js'

function specification(): BusinessDeploymentSpec {
  return { schema: 1, instance: 'test-independent', environment: 'test', target: 'root@test-host', release: '1.0.1-test.42',
    stackEnvFile: '/private/test.env', registryConfigFile: '/private/registry.json', database: { connectionFile: '/private/database', name: 'teams_test' },
    secrets: [{ source: '/private/token', target: '/opt/icode-teams/test-secrets/npm-token' }],
    ingress: { site: 'test-independent', hostname: 'test.example.com', port: 52480, certificate: '/certs/test/fullchain.pem', certificateKey: '/certs/test/privkey.pem' },
    controlCli: { prefix: '/private/control-cli', version: '1.0.0-test.42' }, plugins: [{ componentId: 'data-access-server', version: '0.0.1-test.42' }] }
}

caseTest('MAIN server deployment inspects the fixed pending candidate without reopening ordinary catalog selection', {
  category: 'harness', reason: 'Runs the remote deployment consumer through a controlled CLI child; the actual Control admission and HTTP Trace are checked in main-candidate.test.ts.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-main-inspection-')), id = 'a'.repeat(64), calls = join(root, 'calls.json'), mode = join(root, 'mode')
  const releases = [{ componentId: 'fixture-server', version: '1.0.0', sha256: 'b'.repeat(64) }]
  try {
    await writeFile(mode, 'correct')
    await writeFile(join(root, 'control-cli.js'), `const fs=require('node:fs'); const args=process.argv.slice(2), file=${JSON.stringify(calls)};
const calls=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[]; calls.push(args);fs.writeFileSync(file,JSON.stringify(calls));
const mode=fs.readFileSync(${JSON.stringify(mode)},'utf8');
if(args.includes('--view')) console.log(JSON.stringify({selection:mode==='missing'?'ordinary':'deployment-only',candidateId:mode==='wrong'?'0'.repeat(64):${JSON.stringify(id)},releases:${JSON.stringify(releases)}}));
else console.log(JSON.stringify({releases:${JSON.stringify(releases)}}));`)
    const main = { staging: root, spec: { ...specification(), purpose: 'main' as const, release: '1.0.0', candidate: { source: '/fixture/candidate.json', id } } }
    const overview = await businessDeploymentOverview(main)
    checkpoint.deepEqual(await businessDeploymentReleases(main, overview), releases)
    const core: ReleaseManifest = { componentId: 'client-core', version: '1.0.0', sha256: 'c'.repeat(64), artifact: 'http://127.0.0.1/fixture', publisher: 'icode-teams-official', hostApi: 'component-v1' }
    checkpoint.deepEqual(businessVerificationClientArtifact(main.spec, [core]), core, 'current candidate components do not require the historical clientInstall marker')
    checkpoint.throws(() => businessVerificationClientArtifact(specification(), [core]), /no published client artifact/)
    checkpoint.equal(JSON.parse(await readFile(calls, 'utf8')).length, 1, 'verify must reuse the captured candidate inspection instead of the closed ordinary releases list')
    checkpoint.deepEqual(JSON.parse(await readFile(calls, 'utf8'))[0].slice(0, 4), ['server', 'overview', '--view', 'deployment'])
    for (const invalid of ['wrong', 'missing']) { await writeFile(mode, invalid); await checkpoint.rejects(businessDeploymentOverview(main), /fixed MAIN candidate/) }
    const dev = { staging: root, spec: specification() }, prod = { staging: root, spec: { ...specification(), purpose: 'prod' as const, environment: 'prod' as const } }
    for (const other of [dev, prod]) {
      await businessDeploymentReleases(other, await businessDeploymentOverview(other))
      const latest = JSON.parse(await readFile(calls, 'utf8')).slice(-2)
      checkpoint.deepEqual(latest.map((args: string[]) => args.slice(0, 2)), [['server', 'overview'], ['releases', 'list']])
      checkpoint.ok(latest.every((args: string[]) => !args.includes('--view')))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('archived server recovery preserves a terminal rollback when binding an exact successor', {
  category: 'harness', reason: 'Reproduces a rolled-back TEST server selection through actual CLI children and durable task journals; recovery must query exact manifests and preserve the failed request rather than replay it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-archived-recovery-'))
  const oldId = 'a'.repeat(64), nextId = 'b'.repeat(64), origin = 'https://test.example.com'
  const releases = ['control-host', 'business-host', 'data-platform-server'].map((componentId, index) => ({ componentId, version: '1.0.0-test.42', sha256: String(index + 1).repeat(64) })) as ReleaseManifest[]
  const targets = releases.map(({ componentId, version }) => ({ componentId, version }))
  const selection = { requestKey: 'c'.repeat(64), requestExpiresAt: '2020-01-01T00:00:00Z', scope: 'server', nodeIds: [], targets, enableTargets: targets.map(item => item.componentId) }
  const preview = { id: nextId, createdBy: 'admin', createdActor: { userId: 'admin' }, requestSelection: selection, selection,
    plan: { hosts: [{ nodeId: 'server', role: 'server', components: releases.map(release => ({ enabled: true, change: true, release })) }] } }
  const baseline = { identity: { purpose: 'dev', channel: 'test', origin }, next: { preview }, original: {
    preview: { ...preview, id: oldId, withdrawnAt: '2020-01-01T00:00:01Z' }, execution: { withdrawnAt: '2020-01-01T00:00:01Z', hosts: [{ nodeId: 'server', phase: 'rolled-back', error: 'L1 schema mismatch' }] },
  } }
  const file = join(root, 'responses.json'), calls = join(root, 'calls.json')
  const input = { staging: root, stack: `ICODE_ARTIFACT_ARCHIVE_ORIGIN=${origin}\n`, targets, resumePreviewIds: { server: nextId },
    spec: { ...specification(), releases, deployment: { strategy: 'explicit' as const, components: targets.map(item => item.componentId), disabled: [], settings: {}, planId: oldId } } }
  try {
    await writeFile(file, JSON.stringify(baseline))
    await writeFile(join(root, 'control-cli.js'), `const fs=require('node:fs'), args=process.argv.slice(2), file=${JSON.stringify(calls)};
const calls=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[];calls.push(args);fs.writeFileSync(file,JSON.stringify(calls));
const state=JSON.parse(fs.readFileSync(${JSON.stringify(file)},'utf8'));
if(args[0]==='server'&&args[1]==='identity') console.log(JSON.stringify(state.identity));
else if(args[0]==='deployments'&&args[1]==='show') console.log(JSON.stringify(args[args.indexOf('--id')+1]===${JSON.stringify(oldId)}?state.original:state.next));
else throw new Error('recovery must never create or restart an execution');`)
    const recovered = await recoverArchivedServerPreview(input)
    checkpoint.equal(recovered.preview.id, nextId)
    checkpoint.equal(recovered.previousPreviewId, oldId)
    await writeFile(file, JSON.stringify({ ...baseline, identity: { ...baseline.identity, origin: `${origin}/` } }))
    checkpoint.deepEqual(await recoverArchivedServerPreview(input), recovered, 'CLI URL normalization preserves the same Control endpoint')
    await writeFile(file, JSON.stringify(baseline))
    const journal = await mainTaskJournal(join(root, 'task'))
    const oldBinding = { previewId: oldId, targets, plugins: [] }
    await journal.save('selection', oldBinding)
    const nextBinding = { previewId: nextId, previousPreviewId: oldId, targets, plugins: [] }
    await retainArchivedServerSelection(journal, nextBinding)
    const restarted = await mainTaskJournal(join(root, 'task'))
    checkpoint.deepEqual(await restarted.read('selection'), nextBinding)
    checkpoint.deepEqual(await restarted.read(`selection-${oldId}`), oldBinding)
    const observedBinding = { previewId: nextId, targets, plugins: [] }
    await retainArchivedServerSelection(restarted, observedBinding)
    checkpoint.deepEqual(await restarted.read('selection'), nextBinding, 're-observing the successor preserves its predecessor identity')
    checkpoint.deepEqual(await restarted.read(`selection-${oldId}`), oldBinding)
    await checkpoint.rejects(retainArchivedServerSelection(restarted, { previewId: 'd'.repeat(64) }), /original retained selection/)
    const rolledBack = JSON.parse(JSON.stringify(baseline))
    delete (rolledBack.original.preview as { withdrawnAt?: string }).withdrawnAt
    delete (rolledBack.original.execution as { withdrawnAt?: string }).withdrawnAt
    await writeFile(file, JSON.stringify(rolledBack))
    checkpoint.deepEqual(await recoverArchivedServerPreview(input), recovered, 'a terminal rollback needs no impossible withdrawal')
    checkpoint.deepEqual(JSON.parse(await readFile(file, 'utf8')), rolledBack, 'the failed execution and its error remain unchanged')
    const same = await recoverArchivedServerPreview({ ...input, spec: { ...input.spec, deployment: { ...input.spec.deployment, planId: nextId } } })
    checkpoint.equal(same.preview.id, nextId)
    checkpoint.equal(same.previousPreviewId, undefined)
    const cases: Array<[string, (value: any) => void]> = [
      ['wrong purpose', value => { value.identity.purpose = 'main' }],
      ['wrong channel', value => { value.identity.channel = 'prod' }],
      ['wrong origin', value => { value.identity.origin = 'https://other.example.com' }],
      ['wrong path', value => { value.identity.origin = `${origin}/other` }],
      ['wrong port', value => { value.identity.origin = 'https://test.example.com:8443/' }],
      ['wrong preview', value => { value.next.preview.id = oldId }],
      ['client scope', value => { value.next.preview.selection.scope = 'all' }],
      ['client devices', value => { value.next.preview.selection.nodeIds = ['client'] }],
      ['wrong targets', value => { value.next.preview.selection.targets[0].version = '9.9.9' }],
      ['wrong enable members', value => { value.next.preview.selection.enableTargets.pop() }],
      ['latest selection', value => { value.next.preview.selection.allLatest = true }],
      ['missing request identity', value => { delete value.next.preview.requestSelection }],
      ['wrong request expiry', value => { value.next.preview.selection.requestExpiresAt = 'invalid' }],
      ['wrong frozen SHA', value => { value.next.preview.plan.hosts[0].components[0].release.sha256 = 'f'.repeat(64) }],
      ['missing frozen target', value => { value.next.preview.plan.hosts[0].components.pop() }],
      ['extra changed component', value => { value.next.preview.plan.hosts[0].components.push({ enabled: true, change: true, release: { componentId: 'unselected-server' } }) }],
      ['extra host', value => { value.next.preview.plan.hosts.push({ nodeId: 'client', role: 'client', components: [] }) }],
      ['withdrawn successor', value => { value.next.preview.withdrawnAt = '2020-01-01T00:00:01Z' }],
      ['failed successor', value => { value.next.execution = { hosts: [{ phase: 'rolled-back' }] } }],
      ['old not withdrawn', value => { delete value.original.preview.withdrawnAt }],
      ['old execution not withdrawn', value => { delete value.original.execution.withdrawnAt }],
      ['old still running', value => { value.original.execution.hosts[0].phase = 'restoring' }],
      ['old different actor', value => { value.original.preview.createdBy = 'other' }],
      ['old different selection', value => { value.original.preview.selection.targets.pop() }],
    ]
    for (const [name, mutate] of cases) {
      const invalid = JSON.parse(JSON.stringify(baseline)); mutate(invalid)
      await writeFile(file, JSON.stringify(invalid))
      await checkpoint.rejects(recoverArchivedServerPreview(input), /archived recovery|original archived/, name)
    }
    for (const phase of ['preparing', 'ready', 'applying', 'restoring', 'failed', 'completed', 'superseded', 'revoked', 'unknown']) {
      const invalid = JSON.parse(JSON.stringify(rolledBack))
      invalid.original.execution.hosts[0]!.phase = phase
      await writeFile(file, JSON.stringify(invalid))
      await checkpoint.rejects(recoverArchivedServerPreview(input), /original archived/, phase)
    }
    for (const mutate of [
      (value: any) => { delete value.original.execution },
      (value: any) => { value.original.execution.hosts = [] },
      (value: any) => { value.original.execution.hosts[0].nodeId = 'client' },
      (value: any) => { value.original.execution.hosts.push({ nodeId: 'client', phase: 'applying' }) },
      (value: any) => { value.original.preview.createdActor = { userId: 'other' } },
      (value: any) => { value.original.preview.selection.targets.pop() },
    ]) {
      const invalid = JSON.parse(JSON.stringify(rolledBack)); mutate(invalid)
      await writeFile(file, JSON.stringify(invalid))
      await checkpoint.rejects(recoverArchivedServerPreview(input), /original archived/)
    }
    checkpoint.ok(JSON.parse(await readFile(calls, 'utf8')).every((args: string[]) => args[0] === 'server' && args[1] === 'identity' || args[0] === 'deployments' && args[1] === 'show'), 'recovery only queries original records')
    checkpoint.deepEqual(await restarted.read('selection'), nextBinding, 'rejected requests cannot replace the retained successor')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('business deployment waits through Control timeouts on the original frozen ID', {
  category: 'harness', reason: 'A real CLI child can time out while its server deployment continues; observing again must not resubmit it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-control-wait-'))
  const id = 'a'.repeat(64), calls = join(root, 'calls.json')
  try {
    await writeFile(join(root, 'control-cli.js'), `const fs = require('node:fs');
const file = ${JSON.stringify(calls)};
const calls = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
calls.push(process.argv.slice(2)); fs.writeFileSync(file, JSON.stringify(calls));
if (calls.length <= 2) { console.log(JSON.stringify({ timeout: true, deploymentId: ${JSON.stringify(id)}, execution: { hosts: [{phase: 'preparing'}] } })); process.exitCode = 4; }
else console.log(JSON.stringify({ requestId: ${JSON.stringify(id)}, plan: { id: ${JSON.stringify(id)} }, hosts: [{nodeId: 'server', phase: 'completed'}] }));`)
    const args = ['deployments', 'wait', '--id', id, '--timeout', '180']
    const result = await runBusinessControl({ staging: root, spec: specification() }, args)
    checkpoint.equal(result.requestId, id)
    checkpoint.equal(result.hosts[0].phase, 'completed')
    checkpoint.deepEqual(JSON.parse(await readFile(calls, 'utf8')), Array.from({ length: 3 }, () => [...args, '--context', 'deploy-test-independent', '--json']))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('business deployment preserves failed deferred malformed and mismatched Control results', {
  category: 'harness', reason: 'Only the documented wait timeout for the same ID permits another observation; errors and other commands must stop.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-control-errors-'))
  const id = 'b'.repeat(64), calls = join(root, 'calls.json')
  const cases = [
    { code: 1, result: { error: 'real deployment failure' }, pattern: /real deployment failure/ },
    { code: 1, result: { hosts: [{ phase: 'failed', error: 'artifact digest mismatch' }] }, pattern: /artifact digest mismatch/ },
    { code: 4, result: { timeout: true, deploymentId: 'c'.repeat(64) }, pattern: /timeout does not match/ },
    { code: 4, result: { timeout: false, deploymentId: id }, pattern: /timeout does not match/ },
    { code: 4, result: { timeout: true, deploymentId: id, error: 'failure' }, pattern: /timeout does not match/ },
    { code: 4, raw: '{invalid', pattern: /JSON|property/i },
    { code: 0, result: { outcome: 'deferred-offline', deploymentId: id }, pattern: /did not prove completion/ },
    { code: 0, result: { requestId: id, hosts: [{ phase: 'preparing' }] }, pattern: /did not prove completion/ },
    { code: 0, result: { requestId: 'c'.repeat(64), hosts: [{ phase: 'completed' }] }, pattern: /did not prove completion/ },
    { code: 0, result: { requestId: id, hosts: [{ phase: 'failed' }] }, pattern: /did not prove completion/ },
    { code: 4, result: { timeout: true, deploymentId: id }, command: 'preview', pattern: /terminal result did not succeed/ },
  ]
  try {
    for (const item of cases) {
      await writeFile(calls, '[]')
      await writeFile(join(root, 'control-cli.js'), `const fs = require('node:fs'); const file = ${JSON.stringify(calls)};
const calls = JSON.parse(fs.readFileSync(file, 'utf8')); calls.push(process.argv.slice(2)); fs.writeFileSync(file, JSON.stringify(calls));
console.log(${JSON.stringify(item.raw ?? JSON.stringify(item.result))}); process.exitCode = ${item.code};`)
      await checkpoint.rejects(runBusinessControl({ staging: root, spec: specification() }, ['deployments', item.command ?? 'wait', '--id', id, '--timeout', '180']), item.pattern)
      checkpoint.equal(JSON.parse(await readFile(calls, 'utf8')).length, 1)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('deployment command reaps its child before reporting failed input', {
  category: 'harness', reason: 'Runs a controlled child with a closed input pipe; deployment failure must wait for owned process cleanup.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-command-input-'))
  const file = join(root, 'pid')
  let pid: number | undefined
  try {
    const source = "require('fs').writeFileSync(process.argv[1],String(process.pid));require('fs').closeSync(0);setInterval(()=>{},1000)"
    await checkpoint.rejects(command(process.execPath, ['-e', source, file], 'x'.repeat(16 * 1024 * 1024)), { code: 'EPIPE' })
    pid = Number(await readFile(file, 'utf8'))
    checkpoint.throws(() => process.kill(pid!, 0), { code: 'ESRCH' })
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGKILL') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('deployment command drains output and preserves spawn and exit failures', {
  category: 'harness', reason: 'Checks real process output and error delivery through the shared deployment command entry.',
}, async () => {
  checkpoint.equal((await command(process.execPath, ['-e', "process.stdout.write('x'.repeat(1024*1024))"])).length, 1024 * 1024)
  await checkpoint.rejects(command(join(tmpdir(), 'icode-command-does-not-exist'), []), { code: 'ENOENT' })
  await checkpoint.rejects(command(process.execPath, ['-e', "process.stderr.write('fixture failure');process.exitCode=7"]), /failed \(7\): fixture failure/)
})

caseTest('business deployment rejects malformed private input before any remote execution', {
  category: 'harness', reason: 'Exercises the actual orchestrator and remote entry boundaries; invalid input cannot reach SSH or resource mutation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-deployment-guard-'))
  try {
    const file = join(root, 'spec.json')
    await writeFile(file, JSON.stringify({ ...specification(), target: 'host;rm -rf /' }), { mode: 0o600 })
    await checkpoint.rejects(() => deployBusiness('apply', file, join(root, 'output')), /invalid business deployment/)
    await checkpoint.rejects(() => remoteBusiness({ action: 'prepare', spec: specification(), staging: '/tmp/other/../escape', stack: '', databaseConnection: '', secrets: [], nginx: '' }), /requires root|invalid business staging/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('business deployment retains failed preflight operation evidence without credentials', {
  category: 'trace-contract', reason: 'Exercises the actual orchestration entry, its durable operation lifecycle and credential exclusion on failed preflight.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-deployment-trace-'))
  try {
    const s = specification(); s.stackEnvFile = join(root, 'stack.env'); s.database.connectionFile = join(root, 'missing-database')
    const file = join(root, 'spec.json'), output = join(root, 'output')
    await writeFile(file, JSON.stringify(s), { mode: 0o600 })
    await writeFile(s.stackEnvFile, 'ICODE_DEPLOYMENT_ENVIRONMENT=test\nICODE_ADMIN_USERNAME=admin\nICODE_ADMIN_PASSWORD=must-not-appear-in-evidence\n', { mode: 0o600 })
    await checkpoint.rejects(() => deployBusiness('apply', file, output), /ENOENT/)
    const files = await readdir(join(output, 'operations'))
    const source = (await Promise.all(files.map(name => readFile(join(output, 'operations', name), 'utf8')))).join('')
    const records = source.trim().split('\n').map(line => JSON.parse(line) as TelemetryRecord)
    const operation = assertTraceOperation(records, { name: 'business.deploy', status: 'error', componentId: 'business-deployer' })
    checkpoint.ok(operation.operationId)
    checkpoint.doesNotMatch(source, /must-not-appear-in-evidence/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('business deployment rejects ambiguous ownership, credentials and production release selections', {
  category: 'harness', reason: 'Protects the deployment configuration boundary before SSH or database mutations.',
}, async () => {
  checkpoint.deepEqual(checkedBusinessSpec(specification()), specification())
  for (const change of [
    { environment: 'prod' }, { target: 'root@host;touch /tmp/injected' }, { stackEnvFile: '/private/../secret' },
    { secrets: [{ source: '/private/token', target: '/opt/icode-teams/prod-secrets/token' }] },
    { secrets: [specification().secrets[0], specification().secrets[0]] },
    { plugins: [{ componentId: 'data-access-server', version: 'latest' }] }, { unexpected: true },
    { database: { connectionFile: '/private/db', name: 'teams;DROP DATABASE other' } },
    { ingress: { ...specification().ingress, hostname: 'test.example.com;return 200' } },
  ]) await checkpoint.rejects(async () => checkedBusinessSpec({ ...specification(), ...change }), /invalid|explicit|specification/)
  await checkpoint.rejects(async () => stackValues('KEY=first\nKEY=second\n'), /duplicate/)
})

caseTest('business ingress uses the configured instance and proxies verified lazy downloads', {
  category: 'harness', reason: 'Prevents fixed legacy domains, static empty export aliases and unsafe nginx interpolation.',
}, async () => {
  const values = { ICODE_CONTROL_BIND_PORT: '46830', ICODE_BUSINESS_BIND_PORT: '46840' }
  const output = renderBusinessIngress(specification(), values, 'a'.repeat(43))
  checkpoint.match(output, /listen 52480 ssl/)
  checkpoint.match(output, /server_name test\.example\.com/)
  checkpoint.match(output, /proxy_pass http:\/\/127\.0\.0\.1:46830/)
  checkpoint.match(output, /proxy_pass http:\/\/127\.0\.0\.1:46840/)
  const metricsAt = output.indexOf('location = /metrics { return 404; }')
  checkpoint.ok(metricsAt >= 0 && metricsAt < output.indexOf('location / {'), 'public ingress rejects /metrics before the Control fallback')
  checkpoint.equal(output.includes('location ^~ /metrics/ { return 404; }'), true, 'nested metrics paths are rejected too')
  checkpoint.equal(output.slice(metricsAt, output.indexOf('location /business/')).includes('proxy_pass'), false, 'metrics is never forwarded upstream')
  checkpoint.match(output, /secure_link_md5 "\$secure_link_expires\$\{uri\}/)
  checkpoint.match(output, /return 403/); checkpoint.match(output, /return 410/)
  checkpoint.doesNotMatch(output, /duckdns|alias |prod-secrets/)
  await checkpoint.rejects(async () => renderBusinessIngress(specification(), { ...values, ICODE_CONTROL_BIND_PORT: '80; return 200' }, 'a'.repeat(43)), /backend port/)
  await checkpoint.rejects(async () => renderBusinessIngress(specification(), values, 'key"; return 200'), /signing key/)
})

caseTest('business ingress serves exported artifacts statically via try_files when archive root is configured and falls back to Control only on cache miss', {
  category: 'harness', reason: 'Guards local-nginx zero-copy artifact delivery while keeping secure_link verification before disk lookup and rejecting unsafe archive paths.',
}, async () => {
  const values = {
    ICODE_CONTROL_BIND_PORT: '46830',
    ICODE_BUSINESS_BIND_PORT: '46840',
    ICODE_ARTIFACT_ARCHIVE_ROOT_HOST: '/var/lib/icode-artifacts-main/sha256',
  }
  const output = renderBusinessIngress(specification(), values, 'a'.repeat(43))
  const artifactBlockStart = output.indexOf('location ~ "^/artifacts/sha256/([a-f0-9]{64})$"')
  const exportFallbackStart = output.indexOf('location @control_artifact_export')
  checkpoint.ok(artifactBlockStart >= 0 && exportFallbackStart > artifactBlockStart, 'static artifact location precedes @control_artifact_export fallback')
  const artifactBlock = output.slice(artifactBlockStart, exportFallbackStart)
  checkpoint.match(artifactBlock, /secure_link \$arg_md5,\$arg_expires;/)
  checkpoint.match(artifactBlock, /return 403;/)
  checkpoint.match(artifactBlock, /return 410;/)
  checkpoint.match(artifactBlock, /root \/var\/lib\/icode-artifacts-main;/)
  checkpoint.match(artifactBlock, /try_files \/sha256\/\$1 @control_artifact_export;/)
  checkpoint.equal(artifactBlock.includes('proxy_pass'), false, 'static hit path must not proxy_pass directly into Control Node.js')
  checkpoint.match(output.slice(exportFallbackStart), /proxy_pass http:\/\/127\.0\.0\.1:46830;/)
  await checkpoint.rejects(async () => renderBusinessIngress(specification(), { ...values, ICODE_ARTIFACT_ARCHIVE_ROOT_HOST: '../etc/passwd' }, 'a'.repeat(43)), /artifact archive root/)
  await checkpoint.rejects(async () => renderBusinessIngress(specification(), { ...values, ICODE_ARTIFACT_ARCHIVE_ROOT_HOST: '/var/lib/bad; return 200' }, 'a'.repeat(43)), /artifact archive root/)
})

caseTest('metrics exposure verification requires public rejection and loopback authentication', {
  category: 'harness', reason: 'Guards the deployment verifier that keeps /metrics reachable only from the host loopback with its configured token.',
}, async () => {
  const origin = 'https://test.example.com'
  const token = 'configured-metrics-token-0123456789abcdef'
  const closed = async () => ({ status: 404, text: async () => '<html><head><title>404 Not Found</title></head></html>' })
  const calls: Array<{ url: string; method?: string; authorization?: string }> = []
  const publicClosed: Parameters<typeof verifyMetricsExposure>[0]['request'] = async (url, init) => {
    calls.push({ url, method: init?.method, authorization: init?.headers?.authorization })
    return closed()
  }
  const report = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    configured: true,
    unauthenticated: { status: 401, contentType: 'application/json; charset=utf-8', prometheus: false },
    invalid: { status: 401, contentType: 'application/json; charset=utf-8', prometheus: false },
    authenticated: { status: 200, contentType: 'text/plain; version=0.0.4; charset=utf-8', prometheus: true },
    ...overrides,
  })
  let script = ''
  const result = await verifyMetricsExposure({ origin, profile: 'test', token, request: publicClosed, run: async value => { script = value; return report() } })
  checkpoint.deepEqual(result, { publicClosed: true, loopback: 'authenticated' })
  checkpoint.ok(script.includes('ICODE_METRICS_TOKEN') && script.includes('/opt/icode-teams/') && !script.includes(token), 'loopback probe reads the installed token remotely')
  checkpoint.deepEqual(calls.map(item => `${item.method} ${item.url}`), [
    'GET https://test.example.com/metrics', 'GET https://test.example.com/metrics', 'GET https://test.example.com/metrics',
    'HEAD https://test.example.com/metrics', 'HEAD https://test.example.com/metrics', 'HEAD https://test.example.com/metrics',
  ])
  checkpoint.deepEqual(calls.filter(item => item.authorization === `Bearer ${metricsInvalidProbeToken}`).length, 2)
  checkpoint.deepEqual(calls.filter(item => item.authorization === `Bearer ${token}`).length, 2)
  checkpoint.deepEqual(calls.filter(item => item.authorization === undefined).length, 2)
  checkpoint.equal(parseLoopbackMetricsReport(JSON.stringify({ configured: false, closed: { status: 404, contentType: 'application/json; charset=utf-8', prometheus: false } })), 'disabled')
  checkpoint.equal(parseLoopbackMetricsReport(`trace line\n${report()}\n`), 'authenticated')
  await checkpoint.rejects(verifyPublicMetricsClosed(origin, token, async () => ({ status: 401, text: async () => '{"error":"unauthorized"}' })), /public ingress must reject \/metrics/)
  await checkpoint.rejects(verifyPublicMetricsClosed(origin, token, async () => ({ status: 200, text: async () => '# HELP icode_x x\n' })), /public ingress must reject \/metrics/)
  await checkpoint.rejects(verifyPublicMetricsClosed(origin, token, async () => ({ status: 404, text: async () => '# TYPE icode_process_uptime_seconds gauge\n' })), /leaked Prometheus metrics/)
  await checkpoint.rejects(verifyPublicMetricsClosed(origin, metricsInvalidProbeToken, closed), /probe token must differ/)
  for (const [change, pattern] of [
    [{ unauthenticated: { status: 200, contentType: 'text/plain; version=0.0.4; charset=utf-8', prometheus: true } }, /reject missing credentials/],
    [{ invalid: { status: 404, contentType: 'application/json; charset=utf-8', prometheus: false } }, /reject invalid credentials/],
    [{ authenticated: { status: 401, contentType: 'application/json; charset=utf-8', prometheus: false } }, /accept the configured token/],
    [{ authenticated: { status: 200, contentType: 'text/html', prometheus: true } }, /unexpected content type/],
    [{ authenticated: { status: 200, contentType: 'text/plain; version=0.0.4; charset=utf-8', prometheus: false } }, /did not return Prometheus metric families/],
    [{ configured: false, closed: { status: 200, contentType: 'text/plain; version=0.0.4; charset=utf-8', prometheus: true } }, /stay closed/],
    [{ configured: 'yes' }, /configured flag required/],
    [{ unauthenticated: { status: '401' } }, /invalid loopback metrics report/],
  ] as Array<[Record<string, unknown>, RegExp]>) {
    await checkpoint.rejects(verifyMetricsExposure({ origin, profile: 'test', token, request: publicClosed, run: async () => report(change) }), pattern)
  }
  await checkpoint.rejects(verifyMetricsExposure({ origin, profile: 'test', token, request: publicClosed, run: async () => 'not json' }), /not JSON/)
  await checkpoint.rejects(verifyMetricsExposure({ origin, profile: 'test', request: publicClosed, run: async () => '' }), /empty loopback metrics report/)
  await checkpoint.rejects(async () => verifyMetricsExposure({ origin, profile: 'test', token, request: publicClosed, run: async () => { throw new Error('ssh failed') } }), /ssh failed/)
  checkpoint.throws(() => metricsLoopbackScript('../test'), /invalid server installation profile/)
  checkpoint.match(metricsLoopbackScript('prod'), /"prod"/)
})

caseTest('business planning rejects the observed missing ARM64 tool before installation', {
  category: 'harness', reason: 'Regression for the real ARM64 requirement-intake deployment failure; no alternate binary or skipped plugin may mask the missing publication.',
}, async () => {
  const s = specification(); s.plugins = [{ componentId: 'requirement-intake-server', version: '1.0.0-test.42' }]
  const release: ReleaseManifest = { componentId: 'requirement-intake-server', version: '1.0.0-test.42', artifact: 'server.json', sha256: 'c'.repeat(64), publisher: 'icode-teams-official',
    type: 'feature', hostApi: 'server-v2', tools: [{ name: '@larksuite/cli', version: '1.0.96', entry: 'scripts/run.js', platforms: { 'linux-x64': { tarball: 'cli-x64.tgz', sha256: 'a'.repeat(64) } } }] }
  const releases = { 'requirement-intake-server': { '1.0.0-test.42': release } }
  await checkpoint.rejects(async () => checkBusinessPluginPlatforms(s, releases, 'linux-arm64'), /no linux-arm64 payload/)
  checkBusinessPluginPlatforms(s, releases, 'linux-x64')
  release.tools![0].platforms['linux-arm64'] = { tarball: 'cli-arm64.tgz', sha256: 'b'.repeat(64) }
  checkBusinessPluginPlatforms(s, releases, 'linux-arm64')
  checkpoint.equal(Object.keys(release.tools![0].platforms).length, 2)
})

caseTest('business database preflight requires a pre-existing writable database and an ordinary login', {
  category: 'harness', reason: 'Verifies the DBA boundary with no database owner or cluster privileges.',
}, async () => {
  const fixture = await singleAccountFixture()
  const { admin, name, pg } = fixture
  try {
    const supplied = new URL(pg.url)
    supplied.pathname = '/unreachable_maintenance_db'
    await checkpoint.rejects(prepareBusinessDatabase(testPgOptions().url, name), /ordinary PostgreSQL login/)
    await checkpoint.rejects(prepareBusinessDatabase(pg.url, 'wrong;DROP DATABASE postgres'), /invalid business database/)
    await checkpoint.rejects(prepareBusinessDatabase(pg.url, name + '_missing'), /3D000/)
    await admin.query(`REVOKE CREATE ON DATABASE "${name}" FROM "${name}"`)
    await checkpoint.rejects(prepareBusinessDatabase(pg.url, name), /requires CREATE/)
    await admin.query(`GRANT CREATE ON DATABASE "${name}" TO "${name}"`)
    await admin.query('CREATE TABLE preserved_business_data AS SELECT 1 AS id')
    for (let i = 0; i < 2; i++) {
      const result = await prepareBusinessDatabase(supplied.href, name)
      checkpoint.equal(result.action, 'retain')
      checkpoint.equal(result.connection, pg.url)
    }
    checkpoint.deepEqual((await admin.query('SELECT * FROM preserved_business_data')).rows, [{ id: 1 }])
    await admin.query('CREATE SCHEMA service_host')
    await checkpoint.rejects(prepareBusinessDatabase(pg.url, name), /single-account migration/)
  } finally { await fixture.close() }
})

caseTest('generated storage files plan without writes and apply immutably with readable protected ownership', { category: 'harness', reason: 'Exercises the exact remote file installation boundary on isolated files; no SSH, user installation or cloud credentials are used.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-remote-storage-'))
  const content = JSON.stringify({ schemaVersion: 1, stores: {}, bindings: {} })
  const sha256 = createHash('sha256').update(content).digest('hex')
  const file = { source: '/local/generated.json', target: join(root, 'config', `object-storage-${sha256}.json`), sha256 }
  const spec = { objectStorage: file }, values = { ICODE_OBJECT_STORAGE_CONFIG_FILE: file.target }
  try {
    checkpoint.equal((await reconcileBusinessStorage(spec, values, content, false)).action, 'create')
    await checkpoint.rejects(stat(join(root, 'config')), { code: 'ENOENT' })
    const mask = process.umask(0o077)
    try { await reconcileBusinessStorage(spec, values, content, true) }
    finally { process.umask(mask) }
    checkpoint.equal(await readFile(file.target, 'utf8'), content)
    checkpoint.equal((await stat(file.target)).mode & 0o777, 0o644)
    checkpoint.equal((await stat(file.target)).uid, process.getuid!())
    checkpoint.equal((await stat(join(root, 'config'))).mode & 0o777, 0o755)
    checkpoint.equal((await reconcileBusinessStorage(spec, values, content, true)).action, 'retain')
    for (const health of [{}, { objectStorage: { configured: false } }, { objectStorage: { configured: true, configurationSha256: '0'.repeat(64) } }]) await checkpoint.rejects(verifyBusinessStorage(spec, values, content, health), /has not loaded/)
    checkpoint.equal((await verifyBusinessStorage(spec, values, content, { objectStorage: { configured: true, configurationSha256: sha256 } })).action, 'retain')
    await checkpoint.rejects(verifyBusinessStorage({}, {}, undefined, { objectStorage: { configured: true, configurationSha256: sha256 } }), /undeclared/)
    await checkpoint.rejects(reconcileBusinessStorage(spec, values, content + ' ', true), /digest differs/)
    await checkpoint.rejects(reconcileBusinessStorage(spec, {}, content, false), /path or content/)
    await checkpoint.rejects(reconcileBusinessStorage({}, values, content, true), /undeclared/)
    await writeFile(file.target, 'foreign-content')
    await checkpoint.rejects(reconcileBusinessStorage(spec, values, content, true), /immutable/)
    checkpoint.equal(await readFile(file.target, 'utf8'), 'foreign-content')
    await rm(file.target)
    const foreign = join(root, 'foreign.json'); await writeFile(foreign, content)
    await symlink(foreign, file.target)
    await checkpoint.rejects(reconcileBusinessStorage(spec, values, content, true), /regular file/)
    checkpoint.equal(await readFile(foreign, 'utf8'), content)
    await rm(file.target)
    await chmod(join(root, 'config'), 0o777)
    await checkpoint.rejects(reconcileBusinessStorage(spec, values, content, true), /ownership or permissions/)
    checkpoint.deepEqual(await reconcileBusinessStorage({}, {}, undefined, false), { action: 'disabled' })
    const valid = { ...specification(), objectStorage: { ...file, target: `/opt/icode-teams/test-config/object-storage-${sha256}.json` } }
    checkpoint.deepEqual(checkedBusinessSpec(valid).objectStorage, valid.objectStorage)
    for (const target of ['/etc/foreign.json', `/opt/icode-teams/prod-config/object-storage-${sha256}.json`]) checkpoint.throws(() => checkedBusinessSpec({ ...valid, objectStorage: { ...valid.objectStorage, target } }), /invalid generated/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('storage verification checks actual deployed key bytes rather than treating configuration health as credential readiness', { category: 'harness', reason: 'Uses isolated real files to reject changed and removed deployment credentials even when Host config health matches.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-verify-obs-key-')), keyFile = join(root, 'keys.json')
  const keys = JSON.stringify({ accessKey: 'verify-access', secretKey: 'verify-secret' })
  const content = JSON.stringify({ schemaVersion: 1, stores: { objects: { provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bucket', basePrefix: 'test/plugins/', credentials: { type: 'ak-sk-file', file: keyFile } } }, bindings: {} })
  const sha256 = createHash('sha256').update(content).digest('hex')
  const spec = { objectStorage: { source: '/local/generated.json', target: join(root, 'config', `object-storage-${sha256}.json`), sha256 } }
  const values = { ICODE_OBJECT_STORAGE_CONFIG_FILE: spec.objectStorage.target }
  const health = { objectStorage: { configured: true, configurationSha256: sha256 } }, secrets = [{ target: keyFile, content: keys }]
  try {
    await writeFile(keyFile, keys, { mode: 0o600 })
    await reconcileBusinessStorage(spec, values, content, true)
    checkpoint.equal((await verifyBusinessStorage(spec, values, content, health, secrets)).action, 'retain')
    await checkpoint.rejects(verifyBusinessStorage(spec, values, content, health), /credential file differs/)
    await writeFile(keyFile, JSON.stringify({ accessKey: 'changed-access', secretKey: 'changed-secret' }))
    await checkpoint.rejects(verifyBusinessStorage(spec, values, content, health, secrets), /credential file differs/)
    await rm(keyFile)
    await checkpoint.rejects(verifyBusinessStorage(spec, values, content, health, secrets), /private regular JSON/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('server application activation retries the original deployment and rejects a different returned identity', {
  category: 'unit', reason: 'Executes the deployment completion consumer with a frozen official server product and controlled Control responses; proves retries retain the original identity without creating another deployment.',
}, async () => {
  const server = createProductRelease('server', '1.0.0', ['control-host', 'business-host'].map(id => fixtureRelease(id, '1.0.0', [], { hostApi: 'server-host-v1' })), '2026-11-16T00:00:00.000Z')
  const spec = { products: { server }, deployment: { strategy: 'explicit' as const, planId: 'a'.repeat(64), components: [], disabled: [], settings: {} } }
  const calls: string[][] = []
  let fail = true
  const command = async (args: string[]) => { calls.push(args); if (fail) throw new Error('activation response lost'); return { releaseId: server.id, deploymentId: spec.deployment.planId } }
  await checkpoint.rejects(activateBusinessProduct(spec, command), /response lost/)
  fail = false
  await activateBusinessProduct(spec, command)
  checkpoint.deepEqual(calls[0], calls[1])
  checkpoint.deepEqual(calls[1], ['releases', 'product-activate-server', '--version', server.version, '--deployment-id', spec.deployment.planId])
  await checkpoint.rejects(activateBusinessProduct(spec, async () => ({ releaseId: 'b'.repeat(64), deploymentId: spec.deployment.planId })), /identity differs/)
  await checkpoint.rejects(activateBusinessProduct({ products: { server } }, command), /original server deployment/)
  await activateBusinessProduct({}, async () => { throw new Error('historical deployment has no application version to activate') })
})
for (const hasJobs of [false, true]) caseTest(`legacy upgrade transfers selected schemas atomically and preserves data across replay (background jobs: ${hasJobs})`, {
  category: 'harness', reason: 'Runs the DBA script on real legacy owners and exercises the upgraded login without granting role management.',
}, async () => {
  const fixture = await singleAccountFixture()
  const { admin, name, pg } = fixture
  const component = name.replaceAll('_', '-')
  const legacy = `icode-plugin-${component}`
  const client = await admin.connect()
  const app = new Pool({ connectionString: pg.url, max: 1 })
  try {
    const migration = await readFile('operations/applications/deployment/install/business/migrate-single-account.sql', 'utf8')
    await client.query(`CREATE ROLE "${legacy}" LOGIN`)
    await client.query(`GRANT "${legacy}" TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`)
    await client.query(`CREATE SCHEMA sample AUTHORIZATION "${legacy}"`)
    await client.query(`SET ROLE "${legacy}"`)
    await client.query('CREATE TABLE sample.items (id bigserial PRIMARY KEY, label text)')
    await client.query("INSERT INTO sample.items(label) VALUES ('retained')")
    await client.query('RESET ROLE')
    if (hasJobs) {
      await client.query('CREATE SCHEMA service_host')
      await client.query('CREATE TABLE service_host.jobs (id integer)')
    }
    await client.query("SELECT set_config('icode.target_login',$1,false),set_config('icode.previous_host',current_user,false),set_config('icode.plugin_schemas',$2,false)",
      [name, JSON.stringify({ sample: component })])
    await client.query('CREATE SCHEMA omitted')
    await client.query(`ALTER SCHEMA omitted OWNER TO "${legacy}"`)
    await checkpoint.rejects(client.query(migration), /Missing legacy plugin schemas/)
    await client.query('ROLLBACK')
    checkpoint.equal((await client.query("SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname='sample'")).rows[0].owner, legacy)
    await client.query('DROP SCHEMA omitted')
    await client.query(migration)
    await client.query(migration)
    await prepareBusinessDatabase(pg.url, name)
    if (hasJobs) await app.query('ALTER TABLE service_host.jobs ADD COLUMN status text')
    else checkpoint.equal((await app.query("SELECT to_regnamespace('service_host') AS schema")).rows[0].schema, null)
    await app.query('ALTER TABLE sample.items ADD COLUMN active boolean')
    await app.query("INSERT INTO sample.items(label) VALUES ('new')")
    checkpoint.deepEqual((await app.query('SELECT id::int,label FROM sample.items ORDER BY id')).rows,
      [{ id: 1, label: 'retained' }, { id: 2, label: 'new' }])
    checkpoint.equal((await app.query("SELECT obj_description('sample'::regnamespace,'pg_namespace') AS marker")).rows[0].marker, `icode-plugin:${component}`)
  } finally {
    client.release(true)
    await app.end()
    await fixture.close()
    const cluster = new Pool({ connectionString: testPgOptions().url, max: 1 })
    try { await cluster.query(`DROP ROLE IF EXISTS "${legacy}"`) } finally { await cluster.end() }
  }
})

caseTest('explicit database selection rejects mismatched targets and nonpersistent SQLite files', { category: 'unit', reason: 'Database deployment configuration contract, without a business operation.' }, async () => {
  const connection = 'sqlite:///var/lib/icode-teams/business/teams.db'
  checkpoint.deepEqual(await prepareBusinessDatabase(connection, 'teams'), { connection, database: 'teams', action: 'local-file' })
  await checkpoint.rejects(prepareBusinessDatabase(connection, 'other'), /differs/)
  await checkpoint.rejects(prepareBusinessDatabase(connection, 'teams', 3306), /probe port/)
  await checkpoint.rejects(prepareBusinessDatabase('sqlite:///tmp/teams.db', 'teams'), /SQLite requires/)
  await checkpoint.rejects(prepareBusinessDatabase('mysql://user@mysql/other', 'teams'), /differs/)
  await checkpoint.rejects(prepareBusinessDatabase('mysql://user@mysql/teams?multipleStatements=true', 'teams'), /MySQL requires/)
  await checkpoint.rejects(prepareBusinessDatabase('mysql://user@127.0.0.1/teams?ssl=true', 'teams'), /DNS hostname/)
  await checkpoint.rejects(prepareBusinessDatabase('mysql://user@mysql/teams?ssl=true', 'teams', 3306), /DNS endpoint/)
  if (process.env.ICODE_TEST_MYSQL_URL) {
    const url = new URL(process.env.ICODE_TEST_MYSQL_URL)
    const prepared = await prepareBusinessDatabase(url.href, url.pathname.slice(1))
    checkpoint.equal(prepared.action, 'retain')
  }
})

caseTest('retired analytics configuration cannot route a deployment to an empty index', {
  category: 'unit', reason: 'Retired deployment input is rejected before any host or plugin is activated.',
}, () => {
  const name = 'ICODE_DATA_PLATFORM_DATABASE_URL'
  for (const value of ['postgresql://analytics:secret@example.org/index', 'mysql://analytics@mysql/analytics?ssl=true', 'sqlite:///var/lib/icode-teams/business/analytics.db']) {
    checkpoint.throws(() => rejectLegacyAnalyticsDatabase({ [name]: value }), (error: Error) =>
      error.message.includes(name) && !error.message.includes(value))
  }
  rejectLegacyAnalyticsDatabase({})
  rejectLegacyAnalyticsDatabase({ [name]: '' })
  const legacy = { componentId: 'data-platform-server', entrypoint: 'engineering/development/data-platform-schema.ts', connectionEnvironment: name }
  checkpoint.throws(() => checkedDeploymentMigrations([legacy]), /old data-platform/)
  checkpoint.throws(() => checkedDeploymentMigrations([{ ...legacy, componentId: 'fixture-server', entrypoint: 'fixture.ts' }]), /old data-platform/)
})
