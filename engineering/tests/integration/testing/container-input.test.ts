// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, chmodSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import { containerInput } from '../../../testing/container-input.js'

const tag = 'nginx:stable-alpine'
const input = { schema: 1, protocol: 11, tag, image: `sha256:${'a'.repeat(64)}`,
  reference: `nginx@sha256:${'b'.repeat(64)}`, probeId: 'c'.repeat(64),
  fingerprint: 'd'.repeat(64), selection: 'f'.repeat(64), os: 'linux', architecture: 'amd64',
  unit: `linux:check:docker pull ${tag}`, environment: { system: 'qualified-test' },
  source: { repository: 'owner/repo', pr: 0, head: 'e'.repeat(40), base: 'e'.repeat(40), run: '11', attempt: 1,
    validation: createHash('sha256').update('[]').digest('hex') } }
const receipt = { inputs: { [tag]: input }, results: { [`linux:check:docker pull ${tag}`]: {
  status: 'passed', complete: true, execution: 'executed', started: true, image: input.image,
  reference: input.reference, runtimeImage: input.image, probeId: input.probeId, fingerprint: input.fingerprint, source: input.source,
  environment: input.environment, exitCode: 0, actualStartedAt: '2026-10-16T15:00:00Z', durationSeconds: 0.5,
} } }

function environment(values: Record<string, string | undefined>, run: () => void) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    run()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function directFixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'icode-container-direct-'))
  const executable = join(root, 'python3')
  writeFileSync(executable, `#!${process.execPath}\n`
    + "const fs=require('node:fs');fs.appendFileSync(process.env.ICODE_CONTAINER_TEST_CALLS,JSON.stringify(process.argv.slice(2))+'\\n');"
    + "process.stdout.write(process.env.ICODE_CONTAINER_TEST_RECEIPT);process.stderr.write('original Docker probe log\\n');process.exit(Number(process.env.ICODE_CONTAINER_TEST_STATUS));\n")
  chmodSync(executable, 0o700)
  try {
    environment({ CI: 'true', ICODE_CI_CONTAINER_MODE: undefined, ICODE_CI_CONTAINER_INPUT: undefined, ICODE_CI_CONTAINER_RUNTIME_IMAGE: undefined,
      ICODE_REPORTER_OUTPUT: join(root, 'focused', 'results.json'), PATH: root + delimiter + process.env.PATH,
      ICODE_CONTAINER_TEST_CALLS: join(root, 'calls.jsonl'), ICODE_CONTAINER_TEST_RECEIPT: JSON.stringify(receipt),
      ICODE_CONTAINER_TEST_STATUS: '0', GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '11',
      GITHUB_RUN_ATTEMPT: '1', ICODE_TEST_SOURCE_SHA: 'e'.repeat(40) }, () => run(root))
  } finally { rmSync(root, { recursive: true }) }
}

caseTest('container consumers require their exact planned input and keep explicit local defaults', {
  category: 'harness', reason: 'Protects immutable CI container inputs and rejects missing or mismatched bindings.',
}, () => {
  environment({ CI: undefined, ICODE_CI_CONTAINER_MODE: undefined, ICODE_CI_CONTAINER_INPUT: undefined, ICODE_CI_CONTAINER_RUNTIME_IMAGE: undefined }, () => {
    assert.deepEqual(containerInput(tag), { image: tag, reference: tag })
    process.env.ICODE_CI_CONTAINER_MODE = 'planned'
    assert.throws(() => containerInput(tag), /input is missing/)
    process.env.ICODE_CI_CONTAINER_INPUT = JSON.stringify(input)
    assert.throws(() => containerInput(tag), /runtime image is missing/)
    process.env.ICODE_CI_CONTAINER_RUNTIME_IMAGE = input.image
    assert.deepEqual(containerInput(tag), { image: input.image, reference: input.reference })
    const child = input.reference.split('@')[1]
    process.env.ICODE_CI_CONTAINER_RUNTIME_IMAGE = child
    assert.deepEqual(containerInput(tag), { image: child, reference: input.reference },
      'Docker engines may name the verified local image by its child manifest instead of its configuration')
    for (const runtime of ['', tag, `sha256:${'9'.repeat(64)}`]) {
      process.env.ICODE_CI_CONTAINER_RUNTIME_IMAGE = runtime
      assert.throws(() => containerInput(tag), /runtime image is missing or differs/)
    }
    process.env.ICODE_CI_CONTAINER_RUNTIME_IMAGE = input.image
    assert.throws(() => containerInput('node:24.14.1-bookworm-slim'), /does not match/)
    for (const changed of [{ ...input, reference: tag }, { ...input, protocol: 4 }, { ...input, protocol: 5 }, { ...input, protocol: 6 },
      { ...input, protocol: 7 }, { ...input, protocol: 8 }, { ...input, protocol: 9 }, { ...input, protocol: 10 }, { ...input, protocol: 12 },
      { ...input, image: tag }, { ...input, reference: `dockerXio/library/nginx@sha256:${'b'.repeat(64)}` }]) {
      process.env.ICODE_CI_CONTAINER_INPUT = JSON.stringify(changed)
      assert.throws(() => containerInput(tag), /does not match/)
    }
    process.env.ICODE_CI_CONTAINER_INPUT = '{broken'
    assert.throws(() => containerInput(tag), SyntaxError)
    process.env.ICODE_CI_CONTAINER_MODE = 'direct'
    assert.throws(() => containerInput(tag), /requires planned mode/)
    process.env.ICODE_CI_CONTAINER_MODE = 'unknown'
    assert.throws(() => containerInput(tag), /Unknown/)
  })
})

caseTest('direct CI resolves one explicit consumer through the shared resolver and preserves its receipt', {
  category: 'harness', reason: 'Protects focused CI entrypoints that execute container tests without a PR plan.',
}, () => directFixture(root => {
  assert.deepEqual(containerInput(tag), { image: input.image, reference: input.reference })
  const calls = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(calls, [['engineering/testing/container_inputs.py', 'direct',
    JSON.stringify(['operations/tests/system/applications/deployment/business-ingress.test.ts'])]])
  const directories = readdirSync(join(root, 'focused'))
  assert.equal(directories.length, 1)
  const directory = join(root, 'focused', directories[0])
  assert.equal(readFileSync(join(directory, 'receipt.json'), 'utf8'), JSON.stringify(receipt))
  assert.equal(JSON.parse(readFileSync(join(directory, 'process.json'), 'utf8')).status, 0)
  process.env.ICODE_CI_CONTAINER_MODE = 'planned'
  assert.throws(() => containerInput(tag), /input is missing/)
  assert.equal(readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').length, 1,
    'Missing planned input must never initiate a new direct probe')
}))

caseTest('direct CI preserves failed and malformed receipts and never retries or selects a tag', {
  category: 'harness', reason: 'Resolution, receipt and transport failures must fail explicitly at the original entrypoint.',
}, () => directFixture(root => {
  for (const [status, raw, expected] of [
    ['17', 'original failure output', /resolution failed/],
    ['0', '{broken', SyntaxError],
    ['0', JSON.stringify({ inputs: {}, results: {} }), /missing or additional/],
    ['0', JSON.stringify({ ...receipt, results: { [`linux:check:docker pull ${tag}`]: {
      ...receipt.results[`linux:check:docker pull ${tag}`], started: false,
    } } }), /actual input resolution/],
  ] as const) {
    process.env.ICODE_CONTAINER_TEST_STATUS = status
    process.env.ICODE_CONTAINER_TEST_RECEIPT = raw
    assert.throws(() => containerInput(tag), expected)
  }
  const directories = readdirSync(join(root, 'focused'))
  assert.equal(directories.length, 4)
  const rawOutputs = directories.map(directory => readFileSync(join(root, 'focused', directory, 'receipt.json'), 'utf8'))
  assert.ok(rawOutputs.includes('original failure output'))
  assert.ok(rawOutputs.includes('{broken'))
  assert.equal(readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').length, 4,
    'Each independent invocation must issue exactly one request, even on failure')
}))

caseTest('direct CI rejects absent and incorrectly bound source and fingerprint fields on both receipt sides', {
  category: 'harness', reason: 'A successful resolver process cannot turn missing or unrelated receipt identities into valid evidence.',
}, () => directFixture(root => {
  for (const fault of ['missing-source', 'missing-fingerprint', 'wrong-fingerprint', 'wrong-source', 'wrong-unit']) {
    const changed = JSON.parse(JSON.stringify(receipt))
    const proof = changed.inputs[tag]
    const result = changed.results[`linux:check:docker pull ${tag}`]
    if (fault === 'missing-source') { delete proof.source; delete result.source }
    if (fault === 'missing-fingerprint') { delete proof.fingerprint; delete result.fingerprint }
    if (fault === 'wrong-fingerprint') { proof.fingerprint = 'invalid'; result.fingerprint = 'invalid' }
    if (fault === 'wrong-source') { proof.source.run = 'different-run'; result.source.run = 'different-run' }
    if (fault === 'wrong-unit') proof.unit = 'linux:unrelated.test.ts'
    process.env.ICODE_CONTAINER_TEST_RECEIPT = JSON.stringify(changed)
    assert.throws(() => containerInput(tag), /actual input resolution/, fault)
  }
  assert.equal(readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').length, 5)
  assert.equal(readdirSync(join(root, 'focused')).length, 5)
}))

caseTest('direct CI binds its local runtime image to the verified OCI graph', {
  category: 'harness', reason: 'Different Docker engine image IDs must identify the same immutable manifest or configuration.',
}, () => directFixture(root => {
  const child = input.reference.split('@')[1]
  const observed = receipt.results[`linux:check:docker pull ${tag}`]
  process.env.ICODE_CONTAINER_TEST_RECEIPT = JSON.stringify({ ...receipt, results: {
    [`linux:check:docker pull ${tag}`]: { ...observed, runtimeImage: child },
  } })
  assert.deepEqual(containerInput(tag), { image: child, reference: input.reference })
  for (const runtimeImage of [undefined, '', tag, `sha256:${'9'.repeat(64)}`]) {
    process.env.ICODE_CONTAINER_TEST_RECEIPT = JSON.stringify({ ...receipt, results: {
      [`linux:check:docker pull ${tag}`]: { ...observed, runtimeImage },
    } })
    assert.throws(() => containerInput(tag), /runtime image is missing or differs/)
  }
  assert.equal(readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').length, 5,
    'Invalid runtime identities fail without starting a replacement probe')
  assert.equal(readdirSync(join(root, 'focused')).length, 5)
}))
