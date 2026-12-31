// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { batchBytes, batchRevision, type PublicationBatch } from "../../../release/src/publication-batch.js"
import { parseReleaseRequest, releaseComponentIds } from '../../../release/src/release-request.js'
import { sha256 } from '../../../release/src/releases.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { baseline, builtAt, createIncrementalPlan, currentDeclarations, legacyCommit, nextCommit, oldCommit, sourceFixture } from '../../support/release/incremental-source.js'

caseTest('one planner reuses only successful immutable Git reads and keeps moving refs live', {
  category: 'harness', reason: 'Counts real Git invocations while reusing the production planner across components, commits, failed reads and moving references.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-planner-process-'))
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const original = childProcess.execFileSync, calls = [];
      childProcess.execFileSync = function(file, args, options) {
        if (file === 'git') calls.push(args);
        return original.call(this, file, args, options);
      };
      syncBuiltinESMExports();
      const { createReleasePlanner } = await import('./engineering/release/incremental-plan-cli.ts');
      const { sourceDependencyDeclarations } = await import('./engineering/release/incremental-plan.ts');
      const planner = createReleasePlanner(), plans = [];
      try {
        for (const commit of ${JSON.stringify([nextCommit, oldCommit])}) {
          process.env.ICODE_GIT_COMMIT = commit;
          for (const id of ['control-cli', 'client-cli', 'control-cli']) {
            const result = await planner.plan(${JSON.stringify(root)}, ['--assemble-only', '--metadata-only', '--ref', 'feature/planner', '--channel', 'test', '--scope', id]);
            plans.push({source: result.plan.sourceCommit, id, version: result.plan.new[0].version});
          }
        }
        sourceDependencyDeclarations('HEAD');
        sourceDependencyDeclarations('HEAD');
        for (let attempt = 0; attempt < 2; attempt++) {
          try { sourceDependencyDeclarations('f'.repeat(40)); throw Error('missing commit accepted'); }
          catch (error) { if (error.message === 'missing commit accepted') throw error; }
        }
      } finally { await planner.close(); }
      console.log(JSON.stringify({calls,plans}));
    `], { encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, ICODE_RELEASE_BUILD_NUMBER: '77', ICODE_RELEASE_INPUT_METRICS: '0' } })
    checkpoint.equal(result.status, 0, result.stderr)
    const { calls, plans } = JSON.parse(result.stdout) as { calls: string[][]; plans: Array<{ source: string; id: string; version: string }> }
    for (const commit of [nextCommit, oldCommit]) {
      const reads = calls.filter(args => args.includes(commit) && args.includes('ls-tree'))
      checkpoint.equal(reads.length, 1, 'each pinned source tree is listed once')
      for (const path of ['engineering/release/versions.json', 'engineering/release/release-components.json']) {
        checkpoint.equal(calls.filter(args => args.includes('show') && args.includes(`${commit}:${path}`)).length, 1)
      }
      checkpoint.equal(plans.filter(plan => plan.source === commit).length, 3)
    }
    checkpoint.equal(calls.filter(args => args.includes('HEAD') && args.includes('ls-tree')).length, 2)
    checkpoint.equal(calls.filter(args => args.includes('f'.repeat(40)) && args.includes('ls-tree')).length, 2)
    checkpoint.ok(plans.every(plan => plan.version.endsWith('-test.77')))
  } finally { await rm(root, { recursive: true, force: true }) }
})

function analyzedSource(cache: string, commit: string, components: string[], historical = false, environment: NodeJS.ProcessEnv = {}) {
  const started = performance.now()
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { sourceInputs } from './engineering/release/incremental-plan.ts';
    console.log(JSON.stringify(await sourceInputs(${JSON.stringify(commit)}, ${JSON.stringify(components)}, ${historical})));
  `], { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ICODE_RELEASE_INPUT_CACHE: cache, ICODE_RELEASE_INPUT_METRICS: '1', ...environment } })
  return { ...result, elapsedMs: Math.round(performance.now() - started) }
}

caseTest('publication planners share archived source analysis across processes and preserve individual identities', {
  category: 'harness', reason: 'Runs real independent planner processes and compares cached batched results with the original individual analyzer.',
}, async () => {
  const cache = await mkdtemp(join(tmpdir(), 'icode-shared-inputs-'))
  try {
    const first = analyzedSource(cache, nextCommit, ['client-core', 'client-ui', 'control-cli'])
    const second = analyzedSource(cache, nextCommit, ['client-ui'])
    const historical = analyzedSource(cache, nextCommit, ['control-cli'], true)
    for (const result of [first, second, historical]) checkpoint.equal(result.status, 0, result.stderr)
    checkpoint.equal(first.stderr.trim().split('\n').length, 1)
    checkpoint.equal(JSON.parse(first.stderr.trim()).components, 3, 'default analysis must not prewarm unrequested siblings')
    checkpoint.equal(second.stderr, '')
    checkpoint.equal(historical.stderr, '')
    console.log(JSON.stringify({ benchmark: 'independent-process source analysis', coldMs: first.elapsedMs, warmMs: second.elapsedMs, historicalHitMs: historical.elapsedMs, analysis: JSON.parse(first.stderr.trim()) }))
    const individual = JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3',
      ['engineering/release/build_inputs.py', '--commit', nextCommit, '--component', 'client-core', '--component', 'client-ui'], { encoding: 'utf8' }))
    checkpoint.deepEqual(JSON.parse(first.stdout)['client-core'], individual['client-core'])
    checkpoint.deepEqual(JSON.parse(second.stdout)['client-ui'], individual['client-ui'])
    checkpoint.equal((await readdir(cache)).length, 1)
    const other = analyzedSource(cache, oldCommit, ['client-core', 'client-ui'], true)
    checkpoint.equal(other.status, 0, other.stderr)
    checkpoint.ok(other.stderr.includes('archiveMs'))
    checkpoint.notEqual(JSON.parse(other.stdout)['client-core'].sha256, individual['client-core'].sha256)
    checkpoint.equal(analyzedSource(cache, oldCommit, ['client-ui'], true).stderr, '')
    const changedEnvironment = analyzedSource(cache, nextCommit, ['client-core'], false, { PYTHONHASHSEED: '42' })
    checkpoint.equal(changedEnvironment.status, 0, changedEnvironment.stderr)
    checkpoint.ok(changedEnvironment.stderr.includes('archiveMs'))
    for (const [rulesFile, comment] of [['engineering/release/build_inputs.py', '#'], ['engineering/release/dispatcher-input.mjs', '//']]) {
      const rules = await readFile(rulesFile!, 'utf8')
      try {
        await writeFile(rulesFile!, `${rules}\n${comment} analysis rule identity regression\n`)
        const changedRules = analyzedSource(cache, nextCommit, ['client-core'])
        checkpoint.equal(changedRules.status, 0, changedRules.stderr)
        checkpoint.ok(changedRules.stderr.includes('archiveMs'), rulesFile)
        checkpoint.deepEqual(JSON.parse(changedRules.stdout)['client-core'], individual['client-core'])
      } finally { await writeFile(rulesFile!, rules) }
    }
    const file = join(cache, (await readdir(cache))[0]!)
    await writeFile(file, '{')
    const entries = await readdir(cache)
    for (const entry of entries) await writeFile(join(cache, entry), '{')
    const corrupt = analyzedSource(cache, nextCommit, ['client-core'])
    checkpoint.notEqual(corrupt.status, 0)
    checkpoint.match(corrupt.stderr, /SyntaxError/)
  } finally { await rm(cache, { recursive: true, force: true }) }
})

caseTest('persistent release input cache bounds retained entries while preserving fresh and unrelated files', {
  category: 'harness', reason: 'Prevents unbounded growth in the persistent runner cache while keeping recent cache entries intact and leaving unrelated files untouched.',
}, async () => {
  const cache = await mkdtemp(join(tmpdir(), 'icode-bounded-inputs-'))
  try {
    const baseTime = new Date('2026-01-01T00:00:00.000Z').getTime()
    const synthetic = Array.from({ length: 66 }, (_, index) => `${index.toString(16).padStart(64, '0')}.json`)
    for (let index = 0; index < synthetic.length; index++) {
      const file = join(cache, synthetic[index]!)
      await writeFile(file, '{}')
      const when = new Date(baseTime + index * 1000)
      await utimes(file, when, when)
    }
    await writeFile(join(cache, 'unrelated.txt'), 'keep')
    const written = analyzedSource(cache, nextCommit, ['client-core'])
    checkpoint.equal(written.status, 0, written.stderr)
    const names = await readdir(cache)
    const jsonEntries = names.filter(name => /^[a-f0-9]{64}\.json$/.test(name))
    checkpoint.equal(jsonEntries.length, 64)
    checkpoint.ok(names.includes('unrelated.txt'), 'non-cache files must not be removed')
    checkpoint.equal(jsonEntries.includes(synthetic[0]!), false, 'oldest cache entries are evicted first')
    checkpoint.equal(jsonEntries.includes(synthetic[1]!), false)
    checkpoint.equal(jsonEntries.includes(synthetic[2]!), false)
    checkpoint.equal(jsonEntries.includes(synthetic[65]!), true, 'most recent prior entries remain cached')
    checkpoint.equal(analyzedSource(cache, nextCommit, ['client-core']).stderr, '', 'newly persisted entry remains readable')
  } finally { await rm(cache, { recursive: true, force: true }) }
})

caseTest('shared historical missing inputs never authorize strict current analysis and failures are not cached', {
  category: 'harness', reason: 'Uses real source commits missing required inputs; verifies null reuse only for historical requests and retries failures explicitly.',
}, async () => {
  const cache = await mkdtemp(join(tmpdir(), 'icode-missing-shared-inputs-'))
  const historical = sourceFixture(nextCommit, { 'engineering/release/release-components.json': null })
  try {
    const first = analyzedSource(cache, historical, ['account-access'], true)
    checkpoint.equal(first.status, 0, first.stderr)
    checkpoint.deepEqual(JSON.parse(first.stdout), { 'account-access': null })
    checkpoint.equal(analyzedSource(cache, historical, ['account-access'], true).stderr, '')
    for (let attempt = 0; attempt < 2; attempt++) {
      const strict = analyzedSource(cache, historical, ['account-access'])
      checkpoint.notEqual(strict.status, 0)
      checkpoint.match(strict.stderr, /MissingBuildInput/)
    }
    const entries = await readdir(cache)
    checkpoint.equal(entries.length, 1)
    checkpoint.deepEqual(JSON.parse(await readFile(join(cache, entries[0]!), 'utf8')).inputs, { 'account-access': null })
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = analyzedSource(cache, nextCommit, ['unknown-component'])
      checkpoint.notEqual(failed.status, 0)
      checkpoint.match(failed.stderr, /unknown build component/)
      checkpoint.equal((await readdir(cache)).length, 1, 'failed analysis must not create a successful cache entry')
    }
  } finally { await rm(cache, { recursive: true, force: true }) }
})

caseTest('missing historical component build inputs require a new build', {
  category: 'unit', reason: 'Reproduces a pinned historical source missing the required component pack input.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-release-plan-'))
  try {
    await baseline(root, { sourceCommit: legacyCommit })
    const request = parseReleaseRequest(['--ref', 'feature/legacy', '--channel', 'test', '--scope', 'account-access'])
    const plan = await createIncrementalPlan(root, request, nextCommit)
    const account = plan.new.find(item => item.componentId === 'account-access')
    checkpoint.ok(account)
    checkpoint.deepEqual(account.reason, ['historical build inputs cannot prove reuse'])
    checkpoint.deepEqual(plan.reuse, [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('historical source without the component inventory requires a new build and current source still rejects it', {
  category: 'unit', reason: 'Reproduces the real test publication blocked by a source commit predating the component inventory.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-inventory-plan-'))
  const historical = sourceFixture(nextCommit, { 'engineering/release/release-components.json': null })
  try {
    await baseline(root, { sourceCommit: historical })
    const request = parseReleaseRequest(['--ref', 'feature/legacy-inventory', '--channel', 'test', '--scope', 'account-access'])
    const plan = await createIncrementalPlan(root, request, nextCommit)
    checkpoint.deepEqual(plan.new.find(item => item.componentId === 'account-access')!.reason, ['historical build inputs cannot prove reuse'])
    checkpoint.deepEqual(plan.reuse, [])
    for (const prewarm of [[], ['--all-components']]) {
      const current = spawnSync('python3', ['engineering/release/build_inputs.py', '--commit', historical, '--component', 'account-access', ...prewarm], { encoding: 'utf8' })
      checkpoint.notEqual(current.status, 0)
      checkpoint.match(current.stderr, /MissingBuildInput: missing build input: engineering\/release\/release-components.json/)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('corrupt historical component inventory fails planning instead of becoming a new-build reason', {
  category: 'unit', reason: 'Only the observed missing file is classified as unverifiable input; corrupted metadata remains an explicit failure.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-corrupt-inventory-plan-'))
  const historical = sourceFixture(nextCommit, { 'engineering/release/release-components.json': '{' }, true)
  try {
    await baseline(root, { sourceCommit: historical })
    const request = parseReleaseRequest(['--ref', 'feature/corrupt-inventory', '--channel', 'test', '--scope', 'account-access'])
    await checkpoint.rejects(createIncrementalPlan(root, request, nextCommit), /JSONDecodeError/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('metadata snapshot and exact reuse transfer ignore unrelated committed artifacts', {
  category: 'unit', reason: 'Measures transfer volume against committed historical blobs and verifies snapshot, reuse integrity, and concurrent changes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-transfer-source-'))
  const local = await mkdtemp(join(tmpdir(), 'icode-transfer-local-'))
  const full = await mkdtemp(join(tmpdir(), 'icode-transfer-full-'))
  const run = (args: string[]) => execFileSync('python3', ['engineering/release/archive_transfer.py', ...args, '--local'], { encoding: 'utf8' })
  try {
    const original = await baseline(root)
    await writeFile(join(root, '.publish.lock'), '')
    let unrelatedBytes = 0
    for (let index = 1; index <= 12; index++) {
      const id = 'client-daemon', version = `0.0.${index}-test.1`
      const artifact = Buffer.alloc(1024 * 1024, index), digest = sha256(artifact)
      const directory = join(root, 'releases', id, version)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'artifact.json'), artifact)
      await writeFile(join(root, 'sha256', digest), artifact)
      await writeFile(join(root, 'client-sha256', digest), artifact)
      const metadata = Buffer.from(JSON.stringify({ componentId: id, version, source: { ref: 'old', commit: oldCommit }, builtAt, publisher: 'test', hostApi: 'component-v1', artifact: 'artifact.json', sha256: digest, size: artifact.length, dependencies: [] }))
      await writeFile(join(directory, 'manifest.json'), metadata)
      const batch: PublicationBatch = { schemaVersion: 1, scope: 'components', version, sourceCommit: oldCommit, components: [id],
        files: [
          { path: `releases/${id}/${version}/artifact.json`, size: artifact.length, sha256: digest },
          { path: `releases/${id}/${version}/manifest.json`, size: metadata.length, sha256: sha256(metadata) },
          { path: `sha256/${digest}`, size: artifact.length, sha256: digest },
          { path: `client-sha256/${digest}`, size: artifact.length, sha256: digest },
        ].sort((a, b) => a.path.localeCompare(b.path)) }
      await writeFile(join(root, 'batches', `${batchRevision(batch)}.json`), batchBytes(batch))
      unrelatedBytes += artifact.length * 3
    }
    const oldStart = performance.now()
    execFileSync('tar', ['-cf', join(full, 'archive.tar'), '-C', root, 'batches', 'releases', 'sha256', 'client-sha256'])
    const oldMs = performance.now() - oldStart
    const oldBytes = (await readFile(join(full, 'archive.tar'))).length
    const oldExtract = join(full, 'extracted')
    await mkdir(oldExtract)
    const oldExtractStart = performance.now()
    execFileSync('tar', ['-xf', join(full, 'archive.tar'), '-C', oldExtract])
    const oldExtractMs = performance.now() - oldExtractStart
    const snapshot = JSON.parse(run(['snapshot', root, local])) as { revision: string; transferBytes: number; transferMs: number; extractMs: number }
    const request = parseReleaseRequest(['--ref', 'feature/transfer', '--channel', 'test', '--scope', 'account-access'])
    const planStart = performance.now()
    const plan = await createIncrementalPlan(local, request, nextCommit, { metadataOnly: true })
    const planMs = performance.now() - planStart
    checkpoint.ok(plan.reuse.length > 0)
    const planFile = join(full, 'plan.json'), listFile = join(full, 'reuse.txt')
    await writeFile(planFile, JSON.stringify(plan))
    const list = execFileSync('node', ['--import', 'tsx', 'engineering/release/reuse-files.ts', 'list', local, planFile], { encoding: 'utf8' })
    await writeFile(listFile, list)
    const hydration = JSON.parse(run(['hydrate', root, local, '--list-file', listFile, '--revision', snapshot.revision])) as { transferBytes: number; transferMs: number; extractMs: number }
    const verificationStart = performance.now()
    execFileSync('node', ['--import', 'tsx', 'engineering/release/reuse-files.ts', 'verify', local, planFile])
    const verificationMs = performance.now() - verificationStart
    checkpoint.ok(unrelatedBytes > 30 * 1024 * 1024)
    checkpoint.ok(snapshot.transferBytes + hydration.transferBytes < oldBytes / 5)
    checkpoint.ok(!list.includes('1.0.0-test.1'))
    const reused = plan.reuse[0]!
    const artifactFile = join(local, 'releases', reused.componentId, reused.version, 'artifact.json')
    await writeFile(artifactFile, 'damaged')
    await checkpoint.rejects(Promise.resolve().then(() => execFileSync('node', ['--import', 'tsx', 'engineering/release/reuse-files.ts', 'verify', local, planFile], { stdio: 'pipe' })), /historical artifact checksum mismatch/)
    await rm(artifactFile)
    await checkpoint.rejects(Promise.resolve().then(() => execFileSync('node', ['--import', 'tsx', 'engineering/release/reuse-files.ts', 'verify', local, planFile], { stdio: 'pipe' })), /ENOENT/)
    await rm(join(root, 'releases', reused.componentId, reused.version, 'artifact.json'))
    const missing = spawnSync('python3', ['engineering/release/archive_transfer.py', 'hydrate', root, full, '--list-file', listFile, '--revision', snapshot.revision, '--local'], { encoding: 'utf8' })
    checkpoint.ok(missing.status !== 0 && missing.stderr.includes('No such file or directory'))
    await writeFile(join(root, 'batches', `${'f'.repeat(64)}.json`), '{}')
    const changed = spawnSync('python3', ['engineering/release/archive_transfer.py', 'hydrate', root, full, '--list-file', listFile, '--revision', snapshot.revision, '--local'], { encoding: 'utf8' })
    checkpoint.ok(changed.status !== 0 && changed.stderr.includes('baseline changed'))
    console.log(JSON.stringify({ benchmark: 'local committed Archive fixture', oldMs: Math.round(oldMs), oldExtractMs: Math.round(oldExtractMs), oldBytes,
      snapshot, planMs: Math.round(planMs), hydration, verificationMs: Math.round(verificationMs), excludedBytes: unrelatedBytes }))
  } finally {
    await rm(root, { recursive: true, force: true }); await rm(local, { recursive: true, force: true }); await rm(full, { recursive: true, force: true })
  }
})

caseTest('metadata-only planning preserves first release, full reuse, and exact retry', {
  category: 'unit', reason: 'Covers metadata snapshot planning before artifacts are present, including committed retry proof.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-metadata-plan-'))
  const metadata = await mkdtemp(join(tmpdir(), 'icode-metadata-only-'))
  try {
    const first = parseReleaseRequest(['--ref', 'feature/first', '--channel', 'test', '--scope', 'server-full'])
    const initial = await createIncrementalPlan(metadata, first, nextCommit, { metadataOnly: true })
    checkpoint.equal(initial.reuse.length, 0)
    checkpoint.ok(initial.new.some(item => item.componentId === 'server-install'))
    const request = parseReleaseRequest(['--ref', 'main', '--channel', 'prod', '--scope', 'all'])
    const operationKey = sha256(Buffer.from(JSON.stringify({ request, sourceCommit: nextCommit })))
    const original = await baseline(root, { operationKey, sourceCommit: nextCommit, componentVersions: currentDeclarations.components, withDependencies: true })
    const { cpSync } = await import('node:fs')
    cpSync(join(root, 'batches'), join(metadata, 'batches'), { recursive: true })
    for (const id of [...releaseComponentIds, 'server-install', 'platform', 'bootstrap']) {
      const name = id === 'platform' ? 'bom.json' : 'manifest.json'
      const version = original.members.find(member => member.componentId === id)!.version
      const source = join(root, 'releases', id, version, name)
      const target = join(metadata, 'releases', id, version)
      await mkdir(target, { recursive: true })
      await writeFile(join(target, name), await readFile(source))
    }
    const retry = await createIncrementalPlan(metadata, request, nextCommit, { metadataOnly: true })
    checkpoint.ok(retry.existingCombinationId)
    checkpoint.equal(retry.verificationMembers?.length, releaseComponentIds.length + 3)
    for (const scope of ['server-full', 'client-full', 'components', 'all']) {
      const unchanged = await createIncrementalPlan(metadata, parseReleaseRequest(['--ref', 'feature/unchanged', '--channel', 'test', '--scope', scope]), nextCommit, { metadataOnly: true })
      checkpoint.equal(unchanged.existingCombinationId, undefined, 'a branch publication cannot reuse the main default combination identity')
      if (scope === 'client-full') checkpoint.equal(unchanged.reuse.some(item => item.componentId === 'server-install'), false)
      if (scope === 'server-full') checkpoint.equal(unchanged.reuse.some(item => item.componentId === 'platform'), false)
      checkpoint.equal(unchanged.projectDefault, false)
    }
  } finally { await rm(root, { recursive: true, force: true }); await rm(metadata, { recursive: true, force: true }) }
})

caseTest('release input planner fetches the exact archived source commit when checkout excludes its branch', {
  category: 'unit', reason: 'A historical published commit may remain fetchable on origin while absent from the workflow checkout.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-release-source-'))
  const source = join(root, 'source'), checkout = join(root, 'checkout')
  const fixtureEnv = { ...process.env, GIT_TRACE2_EVENT: '0' }
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', env: fixtureEnv }).trim()
  const python = "from pathlib import Path; import runpy,sys; runpy.run_path(sys.argv[1])['ensure_source_commit'](Path(sys.argv[2]), sys.argv[3], sys.argv[4] == '1')"
  try {
    await mkdir(source)
    execFileSync('git', ['init', '--initial-branch=main', source], { env: fixtureEnv })
    await writeFile(join(source, 'main.txt'), 'main')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'main')
    git('checkout', '--orphan', 'archived')
    await writeFile(join(source, 'archived.txt'), 'archived')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'archived')
    const archivedCommit = git('rev-parse', 'HEAD')
    git('checkout', 'main')
    execFileSync('git', ['clone', '--no-local', '--single-branch', '--branch', 'main', source, checkout], { env: fixtureEnv })
    const check = (commit: string, fetch: boolean) => execFileSync('python3', ['-c', python, 'engineering/release/build_inputs.py', checkout, commit, fetch ? '1' : '0'], {
      encoding: 'utf8', env: { ...fixtureEnv, PYTHONDONTWRITEBYTECODE: '1' }, stdio: 'pipe',
    })
    await checkpoint.rejects(Promise.resolve().then(() => check(archivedCommit, false)), /build source commit is unavailable/)
    check(archivedCommit, true)
    checkpoint.equal(execFileSync('git', ['-C', checkout, 'cat-file', '-t', archivedCommit], { encoding: 'utf8', env: fixtureEnv }).trim(), 'commit')
    await checkpoint.rejects(Promise.resolve().then(() => check('f'.repeat(40), true)), /build source commit fetch failed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
