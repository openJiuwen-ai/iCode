// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { checkedServerRelease } from '../../../../operations/applications/deployment/service/src/release-validation.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import type { ServerPluginCodeHub } from '../../../shared/plugin-contracts/server-service.js'
import { checkedPluginSchema } from '../../../shared/plugin-validation/database-schema.js'

const hostCodeHub: ServerPluginCodeHub = { tokenEncryptionKey: 'codehub-master-key', allowedHosts: ['*.corp.example', 'codehub-dev.example'] }

function artifact(id: string, providers: unknown = undefined, hostApi = 'server-v5') {
  const code = `export const version='1.0.0';
    export default async (ctx, config) => {
      ctx.provide(${JSON.stringify(id)}, {version, health:()=>true, call:async input => {
        if (input.action==='injected') return {present:Object.hasOwn(config,'scm'), value:config.scm===undefined?null:config.scm};
        throw new Error('unsupported action');
      }})
    }`
  const value = { componentId: id, featureId: id, version: '1.0.0', hostApi, ...(providers === undefined ? {} : { scm: providers }),
    entry: 'server.js', contract: 'contract.js', files: { 'server.js': code, 'contract.js': 'export {}' } }
  const bytes = Buffer.from(JSON.stringify(value))
  const release: ReleaseManifest = { componentId: id, version: '1.0.0', type: 'feature', hostApi, artifact: 'artifact.json', sha256: sha256(bytes), signature: '', publisher: 'test' }
  return { bytes, release }
}

async function harness(codehub?: ServerPluginCodeHub) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'teams-codehub-injection-')))
  const { context } = observedTestContext('codehub-injection')
  const host = new ServerBundleHost(context, createServerInstallationServices(directory), createPluginIsolationObservation,
    undefined, 5_000, 30_000, 5_000, undefined, undefined, undefined, codehub)
  return { directory, context, host }
}
async function cleanup(state: Awaited<ReturnType<typeof harness>>) {
  try { await state.host.close() } finally {
    await state.context.fiber.dispose()
    await rm(state.directory, { recursive: true, force: true })
  }
}

caseTest('CodeHub configuration is injected per scm provider declaration and an unsatisfied declaration fails the load', {
  category: 'unit',
  reason: 'Framework injection boundary and real Worker protocol for the CodeHub provider (spec §3.2.3); no business workflow or upstream CodeHub call.',
}, async () => {
  const state = await harness(hostCodeHub)
  try {
    const plain = artifact('codehub-plain')
    await state.host.apply(plain.release, plain.bytes)
    checkpoint.deepEqual(await state.host.call('codehub-plain', { action: 'injected' }), { present: false, value: null },
      'a plugin without an scm declaration never receives config.scm even when the host is configured')

    const declared = artifact('codehub-declared', { providers: { codehub: { webhook: false, patEncryption: true } } })
    await state.host.apply(declared.release, declared.bytes)
    checkpoint.deepEqual(await state.host.call('codehub-declared', { action: 'injected' }),
      { present: true, value: { codehub: { tokenEncryptionKey: 'codehub-master-key', allowedHosts: ['*.corp.example', 'codehub-dev.example'] } } },
      'a patEncryption declaration receives the CodeHub master key and the parsed trusted-host whitelist, never as environment variables')

    const loopback = await harness({ ...hostCodeHub, allowLoopbackInstance: true })
    try {
      const declared = artifact('codehub-loopback', { providers: { codehub: { webhook: false, patEncryption: true } } })
      await loopback.host.apply(declared.release, declared.bytes)
      checkpoint.deepEqual(await loopback.host.call('codehub-loopback', { action: 'injected' }),
        { present: true, value: { codehub: { ...hostCodeHub, allowLoopbackInstance: true } } },
        'the test-only loopback override is a host-options passthrough')
    } finally { await cleanup(loopback) }

    const both = artifact('scm-both-providers', { providers: { github: { webhook: true, patEncryption: true, optional: true }, codehub: { webhook: false, patEncryption: true } } })
    await state.host.apply(both.release, both.bytes)
    checkpoint.deepEqual(await state.host.call('scm-both-providers', { action: 'injected' }),
      { present: true, value: { codehub: { tokenEncryptionKey: 'codehub-master-key', allowedHosts: ['*.corp.example', 'codehub-dev.example'] } } },
      'a codehub-only host configuration leaves the github provider entry absent while codehub is injected')

    const optional = artifact('codehub-optional-configured', { providers: { codehub: { webhook: false, patEncryption: true, optional: true } } })
    await state.host.apply(optional.release, optional.bytes)
    checkpoint.deepEqual(await state.host.call('codehub-optional-configured', { action: 'injected' }),
      { present: true, value: { codehub: { tokenEncryptionKey: 'codehub-master-key', allowedHosts: ['*.corp.example', 'codehub-dev.example'] } } },
      'an explicitly optional capability keeps the same field restrictions when the host has configuration')
  } finally { await cleanup(state) }

  const none = await harness()
  try {
    const declared = artifact('codehub-unconfigured', { providers: { codehub: { webhook: false, patEncryption: true } } })
    await checkpoint.rejects(none.host.apply(declared.release, declared.bytes), /requires CodeHub configuration and the host has none/,
      'a required CodeHub declaration without host configuration fails the load explicitly')
    checkpoint.equal(none.host.components().length, 0, 'a rejected declaration leaves no candidate component behind')
    const optional = artifact('codehub-optional-unconfigured', { providers: { codehub: { webhook: false, patEncryption: true, optional: true } } })
    await none.host.apply(optional.release, optional.bytes)
    checkpoint.deepEqual(await none.host.call('codehub-optional-unconfigured', { action: 'injected' }), { present: false, value: null },
      'an explicitly optional capability is absent rather than an empty injected object')
    const githubOnly = artifact('scm-github-only-unconfigured', { providers: { github: { webhook: false, patEncryption: true, optional: true }, codehub: { webhook: false, patEncryption: true, optional: true } } })
    await none.host.apply(githubOnly.release, githubOnly.bytes)
    checkpoint.deepEqual(await none.host.call('scm-github-only-unconfigured', { action: 'injected' }), { present: false, value: null },
      'a scm declaration whose every provider is optional and unconfigured injects nothing')
  } finally { await cleanup(none) }

  const invalid = await harness({ allowedHosts: ['*.corp.example'] })
  try {
    const declared = artifact('codehub-optional-invalid', { providers: { codehub: { webhook: false, patEncryption: true, optional: true } } })
    await checkpoint.rejects(invalid.host.apply(declared.release, declared.bytes), /invalid CodeHub PAT configuration/,
      'a present but keyless optional CodeHub configuration is not treated as absent')
  } finally { await cleanup(invalid) }
})

caseTest('the runtime entry enables CodeHub only for a valid key/whitelist pair and refuses half or invalid input', {
  category: 'unit',
  reason: 'Exercises the real runtime entry (spec §3.2.1 pairing rule) through process startup; no database or upstream CodeHub call is reachable in this scenario.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-codehub-runtime-entry-')))
  try {
    const exit = (extra: Record<string, string>) => new Promise<{ code: number | null; output: string }>(resolve => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'framework/service/business-host/src/runtime/index.ts'], {
        env: { ...process.env, ICODE_BUSINESS_DATA: join(root, 'data'), ICODE_BUSINESS_TOKEN: 'management', ICODE_BUSINESS_CALL_TOKEN: 'calls',
          ICODE_DATABASE_URL: '', ICODE_DATABASE_URL_FILE: '', ICODE_PG_URL_FILE: '', ICODE_DATA_PLATFORM_DATABASE_URL: '',
          ICODE_PG_URL: 'postgresql://fixture:fixture@127.0.0.1:1/none', ICODE_CODEHUB_TOKEN_KEY: '', ICODE_CODEHUB_ALLOWED_HOSTS: '', ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stderr.on('data', chunk => { output += chunk })
      void once(child, 'exit').then(code => resolve({ code: (code as [number | null])[0] ?? null, output }))
    })
    const pair = await exit({ ICODE_CODEHUB_TOKEN_KEY: 'codehub-key', ICODE_CODEHUB_ALLOWED_HOSTS: '' })
    checkpoint.notEqual(pair.code, 0, 'a half-configured CodeHub environment fails startup explicitly')
    checkpoint.match(pair.output, /ICODE_CODEHUB_TOKEN_KEY and ICODE_CODEHUB_ALLOWED_HOSTS are an explicit pair/)

    const whitespaceKey = await exit({ ICODE_CODEHUB_TOKEN_KEY: '   ', ICODE_CODEHUB_ALLOWED_HOSTS: '*.corp.example' })
    checkpoint.notEqual(whitespaceKey.code, 0, 'a whitespace-only key is treated as missing and fails the pairing check')
    checkpoint.match(whitespaceKey.output, /ICODE_CODEHUB_TOKEN_KEY and ICODE_CODEHUB_ALLOWED_HOSTS are an explicit pair/)

    const emptyHosts = await exit({ ICODE_CODEHUB_TOKEN_KEY: 'codehub-key', ICODE_CODEHUB_ALLOWED_HOSTS: ' ,  , ' })
    checkpoint.notEqual(emptyHosts.code, 0, 'a comma/whitespace-only whitelist fails startup explicitly instead of booting with an empty allowlist')
    checkpoint.match(emptyHosts.output, /ICODE_CODEHUB_ALLOWED_HOSTS must contain at least one valid host entry/)

    const malformed = await exit({ ICODE_CODEHUB_TOKEN_KEY: 'codehub-key', ICODE_CODEHUB_ALLOWED_HOSTS: '*' })
    checkpoint.notEqual(malformed.code, 0, 'an invalid whitelist entry fails startup with the shared parser error')
    checkpoint.match(malformed.output, /ICODE_CODEHUB_ALLOWED_HOSTS: invalid entry "\*"/)

    const configured = await exit({ ICODE_CODEHUB_TOKEN_KEY: 'codehub-key', ICODE_CODEHUB_ALLOWED_HOSTS: '*.corp.example' })
    checkpoint.notEqual(configured.code, 0)
    checkpoint.doesNotMatch(configured.output, /CODEHUB/, 'a valid pair passes CodeHub validation and startup proceeds to the unreachable PostgreSQL failure')
    checkpoint.match(configured.output, /ECONNREFUSED|unreachable/, 'the same entry fails later on the fixture database, proving CodeHub startup validation succeeded')
  } finally { await rm(root, { recursive: true, force: true }) }
})

const codehubDeclaration = { providers: { codehub: { webhook: false, patEncryption: true } } }
function bytes(hostApi: string, scm?: unknown) {
  return Buffer.from(JSON.stringify({ componentId: 'scm-declaration-server', featureId: 'scm-declaration', version: '1.0.0', hostApi,
    ...(scm === undefined ? {} : { scm }), pluginScope: { layer: 'business', id: 'scm-declaration' }, dependencies: [],
    entry: 'server.js', contract: 'contract.js', files: { 'server.js': 'export const version="1.0.0"', 'contract.js': 'export {}' } }))
}
const accepted = (hostApi: string, scm?: unknown) => {
  const artifact = bytes(hostApi, scm)
  return checkedServerRelease(describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' }), artifact, checkedPluginSchema)
}

caseTest('server bundle scm provider declarations are strictly validated before any bundle is loaded', {
  category: 'unit',
  reason: 'Isolated artifact validation of the scm capability declaration shape (spec §3.2.3); no runtime plugin flow.',
}, () => {
  checkpoint.deepEqual(accepted('server-v5', codehubDeclaration).scm, codehubDeclaration)
  checkpoint.deepEqual(accepted('server-v5', { providers: { github: { webhook: false, patEncryption: true, optional: true } } }).scm,
    { providers: { github: { webhook: false, patEncryption: true, optional: true } } }, 'the github provider keeps its semantics under the scm declaration')
  checkpoint.deepEqual(accepted('server-v5', { providers: { github: { webhook: true, patEncryption: true }, codehub: { webhook: false, patEncryption: true, optional: true } } }).scm,
    { providers: { github: { webhook: true, patEncryption: true }, codehub: { webhook: false, patEncryption: true, optional: true } } })
  checkpoint.equal(accepted('server-v5').scm, undefined, 'an undeclared bundle carries no scm declaration')

  const invalid: unknown[] = [
    {}, [], null, 'scm',
    { providers: null }, { providers: 'github' }, { providers: [] }, { providers: {} },
    { providers: { gitlab: { webhook: false, patEncryption: true } } },
    { providers: { codehub: null } }, { providers: { codehub: [] } }, { providers: { codehub: 'pat' } },
    { providers: { codehub: {} } }, { providers: { codehub: { webhook: false } } }, { providers: { codehub: { patEncryption: true } } },
    { providers: { codehub: { webhook: 'false', patEncryption: true } } }, { providers: { codehub: { webhook: false, patEncryption: 1 } } },
    { providers: { codehub: { webhook: false, patEncryption: false } } },
    { providers: { codehub: { webhook: false, patEncryption: true, optional: false } } },
    { providers: { codehub: { webhook: false, patEncryption: true, optional: null } } },
    { providers: { codehub: { webhook: false, patEncryption: true, apiBase: 'https://attacker.example' } } },
    { ...codehubDeclaration, extra: true },
  ]
  for (const shape of invalid) checkpoint.throws(() => accepted('server-v5', shape), /invalid server bundle artifact scm declaration/, `rejects ${JSON.stringify(shape)}`)
  checkpoint.throws(() => accepted('server-v4', codehubDeclaration), /invalid server bundle artifact scm declaration/, 'server-v4 cannot declare scm capabilities')
})
