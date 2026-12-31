// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

type ContainerTag = 'node:24.14.1-bookworm-slim' | 'nginx:stable-alpine'
const consumers: Record<ContainerTag, string> = {
  'node:24.14.1-bookworm-slim': 'framework/tests/system/client/linux-client-install.test.ts',
  'nginx:stable-alpine': 'operations/tests/system/applications/deployment/business-ingress.test.ts',
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validate(tag: ContainerTag, value: unknown) {
  if (!object(value)) throw new Error('Invalid CI container input')
  const repository = tag.slice(0, tag.lastIndexOf(':'))
  if (value.schema !== 1 || value.protocol !== 11 || value.tag !== tag
    || typeof value.image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value.image)
    || typeof value.reference !== 'string'
    || ![repository, `docker.io/library/${repository}`].some(prefix =>
      typeof value.reference === 'string' && value.reference.startsWith(`${prefix}@`)
        && /^sha256:[a-f0-9]{64}$/.test(value.reference.slice(prefix.length + 1)))
    || typeof value.probeId !== 'string' || !/^[a-f0-9]{64}$/.test(value.probeId)) {
    throw new Error('CI container input does not match its consumer')
  }
  return { image: value.image, reference: value.reference }
}

function runtimeInput(input: { image: string; reference: string }, runtimeImage: unknown) {
  if (typeof runtimeImage !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(runtimeImage)
    || (runtimeImage !== input.image && runtimeImage !== input.reference.slice(input.reference.indexOf('@') + 1))) {
    throw new Error('CI container runtime image is missing or differs from its verified OCI input')
  }
  return { image: runtimeImage, reference: input.reference }
}

function directInput(tag: ContainerTag) {
  const args = ['engineering/testing/container_inputs.py', 'direct', JSON.stringify([consumers[tag]])]
  const root = process.env.ICODE_REPORTER_OUTPUT === undefined
    ? resolve('coverage') : dirname(resolve(process.env.ICODE_REPORTER_OUTPUT))
  mkdirSync(root, { recursive: true })
  const directory = join(root, `container-input-${randomUUID()}`)
  mkdirSync(directory, { mode: 0o700 })
  writeFileSync(join(directory, 'request.json'), JSON.stringify({ args, startedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 })
  const result = spawnSync('python3', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 180_000, maxBuffer: 1024 * 1024,
  })
  writeFileSync(join(directory, 'receipt.json'), result.stdout ?? '', { flag: 'wx', mode: 0o600 })
  writeFileSync(join(directory, 'process.json'), JSON.stringify({ status: result.status, signal: result.signal,
    error: result.error?.message ?? null, completedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 })
  console.error(`[ICODE_CONTAINER_INPUT] ${directory}`)
  if (result.error || result.status !== 0 || result.signal !== null) {
    throw new Error(`Direct CI container input resolution failed (exit ${result.status}, signal ${result.signal})`, { cause: result.error })
  }
  const receipt: unknown = JSON.parse(result.stdout)
  const key = `linux:check:docker pull ${tag}`
  if (!object(receipt) || Object.keys(receipt).sort().join(',') !== 'inputs,results'
    || !object(receipt.inputs) || Object.keys(receipt.inputs).join(',') !== tag
    || !object(receipt.results) || Object.keys(receipt.results).join(',') !== key) {
    throw new Error('Direct CI container receipt has missing or additional inputs')
  }
  const proof = receipt.inputs[tag]
  const observed = receipt.results[key]
  const input = validate(tag, proof)
  if (!object(proof) || !object(proof.source) || !object(proof.environment)
    || proof.unit !== key || proof.os !== 'linux' || proof.architecture !== 'amd64'
    || typeof proof.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(proof.fingerprint)
    || typeof proof.selection !== 'string' || !/^[a-f0-9]{64}$/.test(proof.selection)
    || Object.keys(proof.source).sort().join(',') !== 'attempt,base,head,pr,repository,run,validation'
    || typeof proof.source.head !== 'string' || !/^[a-f0-9]{40}$/.test(proof.source.head)
    || proof.source.base !== proof.source.head || proof.source.pr !== 0
    || proof.source.repository !== (process.env.GITHUB_REPOSITORY ?? 'local')
    || proof.source.run !== (process.env.GITHUB_RUN_ID ?? 'local-direct')
    || proof.source.attempt !== Number(process.env.GITHUB_RUN_ATTEMPT ?? '1')
    || proof.source.validation !== createHash('sha256').update('[]').digest('hex')
    || (process.env.ICODE_TEST_SOURCE_SHA !== undefined && proof.source.head !== process.env.ICODE_TEST_SOURCE_SHA)
    || !object(observed) || observed.status !== 'passed' || observed.complete !== true
    || observed.execution !== 'executed' || observed.started !== true || observed.exitCode !== 0
    || typeof observed.actualStartedAt !== 'string' || !Number.isFinite(Date.parse(observed.actualStartedAt))
    || typeof observed.durationSeconds !== 'number' || !Number.isFinite(observed.durationSeconds) || observed.durationSeconds < 0
    || observed.probeId !== proof.probeId || observed.image !== proof.image || observed.reference !== proof.reference
    || observed.fingerprint !== proof.fingerprint || !isDeepStrictEqual(observed.source, proof.source)
    || !isDeepStrictEqual(observed.environment, proof.environment)) {
    throw new Error('Direct CI container receipt does not prove its actual input resolution')
  }
  return runtimeInput(input, observed.runtimeImage)
}

export function containerInput(tag: ContainerTag) {
  const mode = process.env.ICODE_CI_CONTAINER_MODE
  if (mode !== undefined && mode !== 'planned' && mode !== 'direct') throw new Error('Unknown CI container input mode')
  const encoded = process.env.ICODE_CI_CONTAINER_INPUT
  if (mode === 'planned') {
    if (encoded === undefined) throw new Error('Planned CI container input is missing')
    if (encoded.length > 8192) throw new Error('CI container input exceeds its limit')
    return runtimeInput(validate(tag, JSON.parse(encoded)), process.env.ICODE_CI_CONTAINER_RUNTIME_IMAGE)
  }
  if (encoded !== undefined || process.env.ICODE_CI_CONTAINER_RUNTIME_IMAGE !== undefined) {
    throw new Error('A frozen CI container input requires planned mode')
  }
  if (mode === 'direct' || process.env.CI === 'true') return directInput(tag)
  return { image: tag, reference: tag }
}
