// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: npm run test:coverage -- business/tests/integration/example.test.ts');
  process.exit(2);
}
mkdirSync(join(root, 'coverage'), { recursive: true });
const directory = mkdtempSync(join(root, 'coverage/run-'));
const raw = join(directory, 'raw');
const startedAt = new Date().toISOString();
const run = spawnSync(process.execPath, [join(root, 'engineering/testing/run-tests.mjs'), ...args], {
  cwd: root, stdio: 'inherit', env: { ...process.env, NODE_V8_COVERAGE: raw,
    NODE_DISABLE_COMPILE_CACHE: '1', ICODE_TEST_RESULTS: join(directory, 'tests.json') },
});
if (run.error) throw run.error;
const files = readdirSync(raw).filter(name => name.endsWith('.json'));
if (!files.length) throw new Error('No V8 coverage was collected');
const report = spawnSync(process.execPath, [join(root, 'node_modules/c8/bin/c8.js'), 'report',
  '--temp-directory', raw, '--reports-dir', directory,
  '--reporter=text', '--reporter=html', '--reporter=json', '--reporter=json-summary',
  '--include=business/**', '--include=framework/**', '--include=operations/**',
  '--include=observability/**', '--include=engineering/**', '--include=console/**',
  '--exclude=**/*.d.ts', '--exclude-after-remap',
], { cwd: root, stdio: 'inherit' });
if (report.error) throw report.error;
const evidence = JSON.parse(readFileSync(join(directory, 'tests.json'), 'utf8'));
writeFileSync(join(directory, 'run.json'), JSON.stringify({
  schema: 1, startedAt, finishedAt: new Date().toISOString(), arguments: args,
  invocation: evidence.invocation, runtime: process.version, platform: process.platform,
  testExitCode: run.status, signal: run.signal, testComplete: evidence.complete,
  reportExitCode: report.status, rawFiles: files.length,
  scope: 'Loaded Node.js source files only; unexecuted files are not in the denominator.',
  limitations: ['Not Trace coverage.', 'Shell, PowerShell and browser execution are not collected.',
    'Only child processes inheriting NODE_V8_COVERAGE participate; service managers require separate setup.',
    'Killed processes can lose coverage; process-tree completeness is not verified.'],
}, null, 2) + '\n');
console.log(`Coverage report: ${resolve(directory, 'index.html')}`);
console.log('Scope: loaded Node.js files only; not whole-project or Trace coverage. See run.json for limitations.');
process.exit(run.status !== 0 ? run.status ?? 1 : report.status ?? 1);
