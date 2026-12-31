// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync, writeFileSync, renameSync, realpathSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

export default async function* report(source) {
  const failedFiles = new Set();
  const tightTimeouts = [];
  const leakedResources = [];
  const rawTightRatio = Number(process.env.ICODE_TIGHT_TIMEOUT_RATIO ?? '0.7');
  const tightTimeoutRatio = Number.isFinite(rawTightRatio) && rawTightRatio > 0 && rawTightRatio <= 1 ? rawTightRatio : 0.7;
  const output = process.env.ICODE_REPORTER_OUTPUT;
  const evidence = output ? JSON.parse(readFileSync(output, 'utf8')) : undefined;
  const files = new Map();
  const normalize = file => relative(realpathSync(process.cwd()), realpathSync(file)).replaceAll('\\', '/');
  const focusedFile = evidence?.focusedFile && normalize(evidence.focusedFile);
  let focusedPassed = 0;
  const save = () => {
    if (!output) return;
    evidence.files = [...files.values()];
    writeFileSync(`${output}.tmp`, JSON.stringify(evidence, null, 2), { flush: true });
    renameSync(`${output}.tmp`, output);
  };
  for await (const event of source) {
    const data = { ...event.data };
    let classified;
    if (['test:dequeue', 'test:pass', 'test:fail'].includes(event.type) && data.file && data.file.replaceAll('\\', '/').endsWith('/engineering/testing/flow-test.ts')) {
      const directory = process.env.ICODE_TEST_CASES_DIR;
      if (!directory) throw new Error('categorized test registration directory is missing');
      const matches = readdirSync(directory).filter(name => name.endsWith('.json'))
        .flatMap(name => JSON.parse(readFileSync(join(directory, name), 'utf8')))
        .filter(row => row.name === data.name);
      if (matches.length !== 1) throw new Error(`ambiguous or missing categorized scenario: ${data.name}`);
      classified = matches[0];
      if (evidence && classified.invocation !== evidence.invocation) throw new Error('categorized scenario invocation mismatch');
      data.file = classified.file;
      data.line = classified.line;
      data.column = classified.column;
      if (event.type === 'test:pass' && !data.skip && !data.todo && classified.status !== 'verified') throw new Error('categorized scenario lacks completed verification');
    }
    if (event.type === 'test:fail') failedFiles.add(data.file?.replaceAll('\\', '/') ?? 'unknown');
    if (event.type === 'test:pass' && !data.skip && !data.todo && typeof classified?.timeoutMs === 'number' && classified.timeoutMs > 0 && typeof data.details?.duration_ms === 'number') {
      const ratio = data.details.duration_ms / classified.timeoutMs;
      if (ratio >= tightTimeoutRatio) {
        tightTimeouts.push({
          file: data.file ? normalize(data.file) : 'unknown',
          line: data.line ?? 0,
          name: data.name,
          durationMs: Math.round(data.details.duration_ms),
          timeoutMs: classified.timeoutMs,
          ratio,
        });
      }
    }
    if (event.type === 'test:pass' && !data.skip && !data.todo && classified?.leakedResources && Object.keys(classified.leakedResources).length > 0) {
      leakedResources.push({
        file: data.file ? normalize(data.file) : 'unknown',
        line: data.line ?? 0,
        name: data.name,
        leaked: classified.leakedResources,
      });
    }
    if (!evidence) continue;
    if (data.file && ['test:dequeue', 'test:pass', 'test:fail', 'test:summary'].includes(event.type)) {
      const file = normalize(data.file);
      if (!files.has(file)) files.set(file, { file, started: false, complete: false, status: 'incomplete', scenarios: [] });
      const record = files.get(file);
      if (event.type === 'test:dequeue') record.started = true;
      if (event.type === 'test:pass' || event.type === 'test:fail') {
        if (file === focusedFile && !record.counts && event.type === 'test:pass' && data.details.type === 'test' && !data.skip && !data.todo) {
          focusedPassed++;
        }
        record.scenarios.push({ name: data.name, line: data.line, column: data.column,
          nesting: data.nesting, status: data.skip ? 'skipped' : data.todo ? 'todo' : event.type === 'test:pass' ? 'passed' : 'failed',
          durationMs: data.details.duration_ms, ...(classified ? { category: classified.category, contract: classified.status, ...(classified.caseId ? { caseId: classified.caseId } : {}), ...(typeof classified.timeoutMs === 'number' ? { timeoutMs: classified.timeoutMs } : {}), ...(classified.audit ? { traceAudit: classified.audit } : {}), ...(classified.reason ? { reason: classified.reason } : {}) } : {}) });
      }
      if (event.type === 'test:summary') {
        const c = data.counts;
        record.counts = c;
        record.durationMs = data.duration_ms;
        record.complete = !evidence.filtered && c.tests > 0 && c.skipped === 0 && c.todo === 0 && c.cancelled === 0
          && (file !== focusedFile || !data.success || focusedPassed > 0);
        record.status = !data.success || c.failed > 0 ? 'failed' : record.complete ? 'passed' : 'incomplete';
        save();
      }
    }
    if (event.type === 'test:summary' && !data.file) {
      const focused = files.get(focusedFile);
      const counts = focused?.counts;
      if (data.success && counts && focused.status !== 'failed' && counts.cancelled === 0 && counts.passed >= focusedPassed) {
        evidence.focusedPassed = focusedPassed;
      }
      if (focused && !counts?.tests) {
        focused.scenarios = focused.scenarios.filter(scenario => scenario.status !== 'passed');
      }
      evidence.streamComplete = true;
      evidence.durationMs = data.duration_ms;
      save();
    }
  }
  for (const item of tightTimeouts) {
    yield `[ICODE_TIGHT_TIMEOUT_WARNING] file=${item.file}:${item.line}; name=${JSON.stringify(item.name)}; durationMs=${item.durationMs}; timeoutMs=${item.timeoutMs}; ratio=${item.ratio.toFixed(2)} (exceeds ${Math.round(tightTimeoutRatio * 100)}% budget; risk of CI concurrency timeout)\n`;
  }
  for (const item of leakedResources) {
    const summary = Object.entries(item.leaked).sort(([a], [b]) => a.localeCompare(b)).map(([kind, delta]) => `${kind}:+${delta}`).join(',');
    yield `[ICODE_LEAKED_RESOURCE_WARNING] file=${item.file}:${item.line}; name=${JSON.stringify(item.name)}; leaked=${summary} (active handles remained after test cleanup; risk of cross-test flakiness or file timeout)\n`;
  }
  if (failedFiles.size) {
    yield `[ICODE_FOCUSED_RETRY_REQUIRED] files=${[...failedFiles].sort().join(',')}; next=npm run test:focus -- <file> [--test-name-pattern=<name>]\n`;
  }
}
