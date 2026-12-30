// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../testing/flow-test.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { inspectSource, reviewDiff, reviewWorkspace } from '../../../architecture/plugin-risk.js'

caseTest('risk scanner identifies all six resource scenarios and review questions', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const source = 'async function work(){\nreadFile(path);\nawait Promise.all(items);\nsetInterval(work,1);\nspawn(cmd);\nrm(path);\nreadFileSync(path);\n}'
  const { risks, errors } = inspectSource('plugin.ts', source, [{ start: 2, count: 1 }], 'after')
  assert.deepEqual(errors, [])
  for (const category of ['large-io', 'concurrency', 'background', 'process', 'ownership', 'blocking']) assert.ok(risks.some(item => item.category === category && item.line > 0 && item.question))
})
caseTest('changed argument and removed protection include enclosing function context', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const source = 'async function work(){\nconst limit = 100;\nawait download(url);\n}'
  assert.ok(inspectSource('plugin.ts', source, [{ start: 2, count: 1 }], 'after').risks.some(item => item.category === 'large-io'))
  const before = 'async function work(){\nif (aborted) return;\nawait download(url);\n}'
  assert.ok(inspectSource('plugin.ts', before, [{ start: 2, count: 1 }], 'before').risks.some(item => item.line === 3 && item.side === 'before'))
  assert.deepEqual(inspectSource('plugin.ts', source + '\nconst unrelated=1', [{ start: 5, count: 1 }], 'after').risks, [])
})
caseTest('docs-only diff does not report pre-existing resource code', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-risk-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  try {
    git('init'); await writeFile(join(root, 'plugin.ts'), 'readFileSync(path)')
    git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'base')
    await writeFile(join(root, 'notes.md'), '# notes')
    const report = reviewDiff(root, 'HEAD')
    assert.equal(report.status, 'complete'); assert.deepEqual(report.risks, [])
    assert.deepEqual(report.files, ['notes.md'])
    assert.equal(reviewDiff(root, 'does-not-exist').status, 'failed')
    await writeFile(join(root, 'plugin.py'), 'print(1)')
    assert.equal(reviewDiff(root, 'HEAD').status, 'partial')
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('parse failure is explicit and never a clean review', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  assert.ok(inspectSource('broken.ts', 'function {', [{ start: 1, count: 1 }], 'after').errors.length)
})

caseTest('risk scanner suggestions resolve to maintained repository tests', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const report = reviewDiff(join(import.meta.dirname, '../../../..'), 'HEAD')
  for (const path of report.suggestedTests) await access(join(import.meta.dirname, '../../../..', path))
  assert.ok(report.suggestedTests.includes('framework/tests/integration/business-host/plugin-shapes.test.ts'))
})

caseTest('frame wait hints distinguish counted waits from ordinary scheduling and sampling', {
  category: 'harness', reason: 'Review one-off paint barriers without reporting unrelated callbacks or strings.',
}, () => {
  const source = `async function read() {
    for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame)
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => requestAnimationFrame(resolve))))
    requestAnimationFrame(measure)
    if (++attempts < 8) pending = requestAnimationFrame(restore)
    const note = 'new Promise(requestAnimationFrame)'
    await new Promise(resolve => target.addEventListener('scrollend', () => requestAnimationFrame(resolve)))
  }`
  const result = inspectSource('sample.ts', source, [{ start: 1, count: 10 }], 'before')
  assert.deepEqual(result.errors, [])
  const frames = result.risks.filter(risk => risk.category === 'race-frame')
  assert.deepEqual(frames.map(risk => [risk.line, risk.context, risk.side, risk.advisory]), [
    [2, 'counted', 'before', true], [3, 'nested', 'before', true], [5, 'retry', 'before', true],
  ])
})

caseTest('race hints distinguish readiness, detached work, settlement and delay contexts without asserting defects', {
  category: 'harness', reason: 'Exercises syntax candidates including renamed imports, member calls and polling; findings remain advisory even when synchronization may exist elsewhere.',
}, () => {
  const source = `import { startCore as boot } from './core.js';
import { setTimeout as pause } from 'node:timers/promises';
async function work() {
  await boot(options);
  await fixture.installClientBaseline(releases);
  void heartbeat();
  await Promise.race([work, timeout]);
  while (!ready) { await new Promise(resolve => setTimeout(resolve, 20)); }
  await pause(0);
  await pause(50);
  await new Promise((resolve, reject) => setTimeout(() => reject(new Error('late')), 500));
}`
  const { risks, errors } = inspectSource('fixture.ts', source, [{ start: 1, count: 100 }], 'after')
  assert.deepEqual(errors, [])
  const hints = risks.filter(risk => risk.category.startsWith('race-'))
  assert.equal(hints.filter(hint => hint.category === 'race-readiness').length, 2)
  assert.ok(hints.some(hint => hint.category === 'race-background'))
  assert.ok(hints.some(hint => hint.category === 'race-lifetime'))
  assert.deepEqual(hints.filter(hint => hint.category === 'race-delay').map(hint => hint.context), ['polling', 'event-loop-turn', 'delay', 'deadline'])
  assert.ok(hints.every(hint => hint.advisory === true && hint.side === 'after' && hint.line > 0))
})

caseTest('race hints ignore comments, strings and unrelated functions while retaining removed-side evidence', {
  category: 'harness', reason: 'Constrains false positives and ensures diff review does not silently lose deleted lifecycle behavior.',
}, () => {
  const source = `// await startCore(); Promise.race([]); void work();
const text = 'await startCore();';
async function changed() { return 1; }
async function untouched() { await startCore(options); }
`
  assert.deepEqual(inspectSource('fixture.ts', source, [{ start: 1, count: 3 }], 'after').risks.filter(risk => risk.category.startsWith('race-')), [])
  const before = inspectSource('fixture.ts', source, [{ start: 4, count: 1 }], 'before').risks.filter(risk => risk.category.startsWith('race-'))
  assert.equal(before.length, 1)
  assert.equal(before[0].side, 'before')
  const nested = 'async function test() { await new Promise(resolve => { function unrelated() { setTimeout(resolve, 10) } }); }'
  assert.equal(inspectSource('fixture.ts', nested, [{ start: 1, count: 1 }], 'after').risks.filter(risk => risk.category === 'race-delay').length, 0)
})

caseTest('race hints expose phase cleanup, active-task admission and future-only observers as review candidates', {
  category: 'harness', reason: 'Known Codex and canvas patterns remain discoverable without claiming cross-function ordering proof or rejecting synchronized implementations.',
}, () => {
  const source = `async function prepare() {
    try { record.receipt.stage = 'prepared'; await save(record); }
    finally { await release(); running.delete(key); }
  }
  async function load() { if (this.running.has(key)) { return read(); } }
  async function canvas() { const next = page.waitForRequest(matches); await focus(); await next; }
  async function safe() { record.stage = 'loaded'; }
  function absent() { if (!pending) return; }
  // page.waitForResponse(matches); record.stage = 'ready';
  const text = "if (inFlight) return saved";
  `
  const { risks, errors } = inspectSource('fixture.ts', source, [{ start: 1, count: 100 }], 'before')
  assert.deepEqual(errors, [])
  const hints = risks.filter(risk => ['race-transition', 'race-admission', 'race-observer'].includes(risk.category))
  assert.deepEqual(hints.map(risk => risk.category), ['race-transition', 'race-admission', 'race-observer'])
  assert.ok(hints.every(hint => hint.advisory && hint.side === 'before'))
  assert.equal(inspectSource('fixture.ts', source, [{ start: 8, count: 1 }], 'after').risks.filter(risk => risk.category === 'race-transition').length, 0)
})

caseTest('workspace risk scan includes tracked and untracked source, excludes ignored files and never fails for hints', {
  category: 'harness', reason: 'Checks real Git inventory, CLI exit semantics and explicit incomplete parsing without adding a CI risk gate.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-risk-all-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  const script = fileURLToPath(new URL('../../../architecture/plugin-risk.ts', import.meta.url))
  try {
    git('init')
    await writeFile(join(root, 'tracked.ts'), 'void background();')
    await writeFile(join(root, '.gitignore'), 'ignored.ts\n')
    git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'base')
    await writeFile(join(root, 'new.ts'), 'async function work() { await startCore(options) }')
    await writeFile(join(root, 'ignored.ts'), 'function {')
    await writeFile(join(root, 'notes.md'), '# notes')
    const report = reviewWorkspace(root)
    assert.equal(report.status, 'complete')
    assert.deepEqual(report.files, ['new.ts', 'tracked.ts'])
    assert.ok(report.risks.some(risk => risk.category === 'race-readiness'))
    assert.ok(report.risks.some(risk => risk.category === 'race-background'))
    const run = () => execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), script, '--all'], { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    assert.equal(JSON.parse(run()).status, 'complete', 'nonempty hints must exit zero')
    await writeFile(join(root, 'broken.ts'), 'function {')
    assert.equal(reviewWorkspace(root).status, 'partial')
    assert.throws(run, (error: any) => error.status === 2 && JSON.parse(error.stdout).errors.length > 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('advisory hints flag schema upgrade constraints, startup gates, recursive rm, and hand-rolled locks without false positives', {
  category: 'harness',
  reason: 'Covers the four high-frequency review risk signals while verifying comments, safe defaults, non-recursive removals, and the shared file-lock module stay quiet.',
}, () => {
  const riskySource = [
    'async function activate(db: any) {',
    '  await assertConditionalAccessCapability(db)',
    '  await db.query(`CREATE UNIQUE INDEX idx_users_email ON users(email)`)',
    '  await db.query("ALTER TABLE sessions ADD COLUMN tenant_id TEXT NOT NULL")',
    '  await rm(workDir, { recursive: true, force: true })',
    '  await mkdir(lockDir)',
    '  await open(lockFilePath, "wx")',
    '}',
  ].join('\n')
  const { risks, errors } = inspectSource('business/domain/demo/src/service/index.ts', riskySource, [{ start: 1, count: 20 }], 'after')
  assert.deepEqual(errors, [])
  const upgradeCategories = risks.filter(risk =>
    ['upgrade-schema-constraint', 'upgrade-startup-gate', 'destructive-rm-ownership', 'hand-rolled-lock'].includes(risk.category),
  )
  assert.equal(upgradeCategories.filter(risk => risk.category === 'upgrade-schema-constraint').length, 2)
  assert.equal(upgradeCategories.filter(risk => risk.category === 'upgrade-startup-gate').length, 1)
  assert.equal(upgradeCategories.filter(risk => risk.category === 'destructive-rm-ownership').length, 1)
  assert.equal(upgradeCategories.filter(risk => risk.category === 'hand-rolled-lock').length, 2)
  assert.ok(upgradeCategories.every(risk => risk.advisory === true && risk.line > 0 && risk.question.length > 0))

  const safeSource = [
    '// CREATE UNIQUE INDEX idx_comment ON t(a); rm(dir, { recursive: true }); mkdir(lockDir)',
    'async function handleRequest(db: any) {',
    '  await assertConditionalAccessCapability(db)',
    '  await db.query("ALTER TABLE sessions ADD COLUMN tenant_id TEXT NOT NULL DEFAULT \'\'")',
    '  await rm(singleFile)',
    '  await mkdir(outputDir, { recursive: true })',
    '  await writeFile(dataFile, "payload")',
    '}',
  ].join('\n')
  const safeRisks = inspectSource('business/domain/demo/src/service/index.ts', safeSource, [{ start: 1, count: 20 }], 'after').risks
    .filter(risk => ['upgrade-schema-constraint', 'upgrade-startup-gate', 'destructive-rm-ownership', 'hand-rolled-lock'].includes(risk.category))
  assert.deepEqual(safeRisks, [])

  const sharedLockSource = 'export async function acquire() { await mkdir(lockPath); await open(lockFile, "wx") }'
  const sharedLockHints = inspectSource('framework/shared/file-lock/src/lock.ts', sharedLockSource, [{ start: 1, count: 5 }], 'after').risks
    .filter(risk => risk.category === 'hand-rolled-lock')
  assert.deepEqual(sharedLockHints, [])
})
