// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, globSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative, resolve, dirname } from 'node:path';

const arguments_ = process.argv.slice(2);
let repeat = 1;
let repeatSeen = false;
for (let index = 0; index < arguments_.length; ) {
  const argument = arguments_[index];
  if (argument === '--repeat' || argument.startsWith('--repeat=')) {
    if (repeatSeen) {
      console.error('--repeat cannot be specified more than once.');
      process.exit(2);
    }
    repeatSeen = true;
    let rawValue;
    if (argument === '--repeat') {
      if (index + 1 >= arguments_.length) {
        console.error('--repeat requires a positive integer value.');
        process.exit(2);
      }
      rawValue = arguments_[index + 1];
      arguments_.splice(index, 2);
    } else {
      rawValue = argument.slice('--repeat='.length);
      arguments_.splice(index, 1);
    }
    if (!/^[1-9]\d*$/.test(rawValue)) {
      console.error(`Invalid --repeat value "${rawValue}": must be a positive integer (>= 1).`);
      process.exit(2);
    }
    const parsed = Number(rawValue);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      console.error(`Invalid --repeat value "${rawValue}": must be a positive integer (>= 1).`);
      process.exit(2);
    }
    repeat = parsed;
    continue;
  }
  index += 1;
}
if (repeat > 1 && process.env.ICODE_TEST_RESULTS) {
  console.error('--repeat > 1 cannot be used with ICODE_TEST_RESULTS.');
  process.exit(2);
}
const focused = arguments_[0] === '--focused';
if (focused) arguments_.shift();
if (!focused && !arguments_.length && process.env.ICODE_TEST_FILES) {
  arguments_.push(...JSON.parse(process.env.ICODE_TEST_FILES));
}

const targets = JSON.parse(readFileSync(new URL('./test-targets.json', import.meta.url)));
for (const [file, registration] of Object.entries(targets)) {
  if (!Object.hasOwn(registration, 'platforms')) continue;
  const platforms = registration.platforms;
  if (!Array.isArray(platforms) || !platforms.length || new Set(platforms).size !== platforms.length
      || platforms.some(platform => !['linux', 'win32', 'darwin'].includes(platform)) || Object.hasOwn(registration, 'platform')) {
    console.error(`Invalid registered platform scope: ${file}`);
    process.exit(2);
  }
}

const suiteIndex = arguments_.indexOf('--suite');
if (suiteIndex >= 0) {
  const suiteName = arguments_[suiteIndex + 1];
  const suites = JSON.parse(readFileSync(new URL('./test-suites.json', import.meta.url)));
  if (focused || !Object.hasOwn(suites, suiteName) || arguments_.some((value, index) =>
    index !== suiteIndex && index !== suiteIndex + 1 && !value.startsWith('-'))) {
    console.error('Choose one registered suite without additional file arguments.');
    process.exit(2);
  }
  arguments_.splice(suiteIndex, 2);
  const files = suites[suiteName];
  if (!Array.isArray(files) || !files.length || new Set(files).size !== files.length || files.some(file =>
    typeof file !== 'string' || !/^(?:business|framework|operations|observability|engineering|console)\/tests\//.test(file)
    || !file.endsWith('.test.ts') || !existsSync(file))) {
    console.error(`Registered suite ${suiteName} contains a missing or invalid test file.`);
    process.exit(2);
  }
  const supported = files.filter(file => !targets[file]?.platforms || targets[file].platforms.includes(process.platform));
  const excluded = files.filter(file => !supported.includes(file));
  if (excluded.length) console.log(`[ICODE_TEST_SUITE_PLATFORM_SCOPE] suite=${suiteName}; platform=${process.platform}; excluded=${excluded.join(',')}`);
  if (!supported.length) {
    console.error(`Registered suite ${suiteName} has no tests for platform ${process.platform}.`);
    process.exit(2);
  }
  arguments_.push(...supported);
}

const options = arguments_.filter((value) => value.startsWith('-'));
const files = arguments_.filter((value) => !value.startsWith('-'));
let testFile;
if (focused) {
  const requested = process.env.ICODE_TEST_FILE || files[0];
  if (requested) testFile = relative(process.cwd(), resolve(requested)).replaceAll('\\', '/');
  if (!testFile || files.length > 1 || (files.length && resolve(files[0]) !== resolve(requested)) ||
      !/^(?:business|framework|operations|observability|engineering|console)\/tests\//.test(testFile) ||
      testFile.includes('/../') || !testFile.endsWith('.test.ts') || !existsSync(testFile)) {
    console.error('Focused retry requires one existing *.test.ts file.');
    process.exit(2);
  }
  files[0] = testFile;
  if (process.env.ICODE_TEST_NAME) options.push(`--test-name-pattern=${process.env.ICODE_TEST_NAME}`);
}

const target = focused ? targets[testFile] : undefined;
if (focused && target && ((target.platform && target.platform !== process.platform) || (target.remote && process.env.CI !== 'true'))) {
  console.error(`[ICODE_FOCUSED_RETRY_REMOTE_REQUIRED] file=${testFile}; runner=${target.runner}; workflow=targeted-test.yml; reason=clean-host-required`);
  process.exit(2);
}

if (focused && target?.package) {
  const npm = process.platform === 'win32'
    ? [process.execPath, join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : ['npm'];
  const packaged = spawnSync(npm[0], [...npm.slice(1), 'run', 'package'], { stdio: 'inherit' });
  if (packaged.error) console.error(`[ICODE_PACKAGE_RUNNER_ERROR] ${packaged.error.message}`);
  if (packaged.status !== 0) process.exit(packaged.status ?? 1);
  process.env.ICODE_RUN_PLATFORM_INSTALL_TESTS = 'true';
}

const output = process.env.ICODE_TEST_RESULTS;
const startedAt = new Date().toISOString();
const invocation = randomUUID();
const selected = [...new Set(files.flatMap(file => globSync(file)))].sort();
for (const [file, registration] of Object.entries(targets)) {
  const platforms = registration.platforms;
  if (!platforms) continue;
  if (selected.some(candidate => relative(process.cwd(), resolve(candidate)).replaceAll('\\', '/') === file)
      && !platforms.includes(process.platform)) {
    console.error(`[ICODE_TEST_PLATFORM_UNSUPPORTED] file=${file}; platform=${process.platform}; supported=${platforms.join(',')}`);
    process.exit(2);
  }
}
const configuredTimeout = process.env.ICODE_TEST_FILE_TIMEOUT_MS;
const registeredTimeout = selected.length === 1
  ? targets[relative(process.cwd(), resolve(selected[0])).replaceAll('\\', '/')]?.fileTimeoutMs : undefined;
const fileTimeoutMs = selected.length === 1 ? Number(configuredTimeout ?? registeredTimeout ?? 300_000) : undefined;
if (fileTimeoutMs !== undefined && (!Number.isInteger(fileTimeoutMs) || fileTimeoutMs < 1)) {
  console.error('ICODE_TEST_FILE_TIMEOUT_MS must be a positive integer.');
  process.exit(2);
}
function save(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2), { flush: true });
  renameSync(`${path}.tmp`, path);
}
function focusedPassCount(evidence, iteration) {
  if (evidence?.invocation !== invocation || evidence.iteration !== iteration || evidence.focusedFile !== testFile ||
      evidence.streamComplete !== true || !Number.isSafeInteger(evidence.focusedPassed) || evidence.focusedPassed < 0) {
    throw new Error('Missing or invalid focused test summary');
  }
  return evidence.focusedPassed;
}
const initial = { schema: 1, invocation, startedAt, platform: process.platform,
  runtime: process.version, selected, options, filtered: options.length > 0,
  complete: false, files: [], source: {
    sha: process.env.ICODE_TEST_SOURCE_SHA ?? null, base: process.env.ICODE_TEST_BASE_SHA ?? null, run: process.env.GITHUB_RUN_ID ?? null,
    attempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
  } };
const childEnvironmentBase = { ...process.env };
delete childEnvironmentBase.ICODE_TEST_RESULTS;
delete childEnvironmentBase.ICODE_REPORTER_OUTPUT;
delete childEnvironmentBase.ICODE_TEST_PG_URLS;
delete childEnvironmentBase.PGPASSWORD;
delete childEnvironmentBase.POSTGRES_PASSWORD;
if (focused) {
  delete childEnvironmentBase.ICODE_TEST_FILE;
  delete childEnvironmentBase.ICODE_TEST_NAME;
}
childEnvironmentBase.ICODE_TEST_INVOCATION = invocation;
delete childEnvironmentBase.NODE_TEST_CONTEXT;
let result;
const collectedCases = [];
try {
  for (let iteration = 1; iteration <= repeat; iteration += 1) {
    const caseDirectory = mkdtempSync(join(tmpdir(), 'icode-test-cases-'));
    const childEnvironment = { ...childEnvironmentBase, ICODE_TEST_CASES_DIR: caseDirectory };
    let database;
    let evidence;
    try {
      if (output || focused) {
        childEnvironment.ICODE_REPORTER_OUTPUT = output ? resolve(output) : join(caseDirectory, 'focused-results');
        save(childEnvironment.ICODE_REPORTER_OUTPUT, focused ? { ...initial, focusedFile: testFile, iteration } : initial);
      }
      if (childEnvironment.ICODE_TEST_PG_URL && !childEnvironment.ICODE_TEST_PG_RUN) {
        const { tsImport } = await import('tsx/esm/api');
        const { createTestDatabase } = await tsImport('./service-pg.ts', import.meta.url);
        database = await createTestDatabase();
        Object.assign(childEnvironment, database.environment);
      }
      result = spawnSync(process.execPath, [
        '--import', 'tsx', '--test', '--test-concurrency=1',
        '--test-reporter=spec', '--test-reporter=./engineering/testing/test-reporter.mjs',
        '--test-reporter-destination=stdout', '--test-reporter-destination=stderr',
        ...options, ...files,
      ], { stdio: 'inherit', env: childEnvironment, timeout: fileTimeoutMs, killSignal: 'SIGTERM' });

      if (result.error?.code === 'ETIMEDOUT') {
        console.error(`[ICODE_TEST_FILE_TIMEOUT] file=${selected[0]}; timeoutMs=${fileTimeoutMs}; the test child was terminated because it did not exit`);
      } else if (result.error) {
        console.error(`[ICODE_TEST_RUNNER_ERROR] ${result.error.message}`);
      }

      let passedTests;
      if (output || (focused && result.status === 0)) {
        try {
          evidence = JSON.parse(readFileSync(childEnvironment.ICODE_REPORTER_OUTPUT, 'utf8'));
          if (focused && result.status === 0) passedTests = focusedPassCount(evidence, iteration);
        } catch (error) {
          if (!focused) throw error;
          const reason = error instanceof SyntaxError ? 'Invalid reporter JSON' : error.message;
          console.error(`[ICODE_FOCUSED_RETRY_MISSING_EVIDENCE] file=${testFile}; iteration=${iteration}/${repeat}; ${reason}`);
          if (result.status === 0) result.status = 1;
        }
      }
      if (passedTests === 0) {
        console.error(`[ICODE_FOCUSED_RETRY_NO_MATCH] file=${testFile}; iteration=${iteration}/${repeat}; no test passed`);
        result.status = 1;
      }

      if (repeat > 1) {
        const status = result.status === 0 ? 'passed' : 'failed';
        const detail = result.status === 0
          ? ''
          : result.signal
            ? `; exitCode=${result.status ?? 1}; signal=${result.signal}`
            : `; exitCode=${result.status ?? 1}`;
        const count = passedTests === undefined ? '' : `; passedTests=${passedTests}`;
        console.log(`[ICODE_TEST_REPEAT] iteration=${iteration}/${repeat}; status=${status}${detail}${count}`);
      }
    } finally {
      await database?.close();
      const iterationCases = readdirSync(caseDirectory).filter(name => name.endsWith('.json')).flatMap(name => JSON.parse(readFileSync(join(caseDirectory, name), 'utf8')));
      collectedCases.push(...iterationCases);
      rmSync(caseDirectory, { recursive: true, force: true });
    }

    if (output && (!focused || evidence)) {
      save(output, { ...evidence, exitCode: result.status, signal: result.signal,
        finishedAt: new Date().toISOString(),
        complete: evidence.streamComplete === true && result.signal === null,
      });
    }
    if (result.status !== 0) break;
  }
} finally {
  if (collectedCases.length) {
    const auditOutput = process.env.ICODE_TRACE_AUDIT ?? join('coverage', `trace-audit-${invocation}.json`);
    mkdirSync(dirname(auditOutput), { recursive: true });
    writeFileSync(auditOutput, JSON.stringify({ schema: 1, invocation, selected, options, filtered: options.length > 0, platform: process.platform, exitCode: result?.status ?? null, cases: collectedCases }, null, 2));
    console.log(`[ICODE_TRACE_AUDIT] ${resolve(auditOutput)}`);
  }
}
if (focused && result.status === 0) {
  console.log(`[ICODE_FOCUSED_RETRY_PASSED] file=${testFile}; next=run PR-scope regression`);
}
process.exit(result.status ?? 1);
