// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, realpath, rm } from 'node:fs/promises'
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
import type { ServerPluginGitHub } from '../../../shared/plugin-contracts/server-service.js'
import { checkedPluginSchema } from '../../../shared/plugin-validation/database-schema.js'

const hostGitHub: ServerPluginGitHub = { tokenEncryptionKey: 'host-token-key', webhookSecret: 'host-webhook-secret', apiBase: 'https://github.example' }

function artifact(id: string, declared: unknown = undefined, version = '1.0.0', hostApi = 'server-v2') {
  const code = `export const version=${JSON.stringify(version)};
    export default async (ctx, config) => {
      ctx.provide(${JSON.stringify(id)}, {version, health:()=>true, call:async input => {
        if (input.action==='injected') return {present:Object.hasOwn(config,'github'), value:config.github===undefined?null:config.github};
        throw new Error('unsupported action');
      }})
    }`
  const value = { componentId: id, featureId: id, version, hostApi, ...(declared === undefined ? {} : { github: declared }),
    entry: 'server.js', contract: 'contract.js', files: { 'server.js': code, 'contract.js': 'export {}' } }
  const bytes = Buffer.from(JSON.stringify(value))
  const release: ReleaseManifest = { componentId: id, version, type: 'feature', hostApi, artifact: 'artifact.json', sha256: sha256(bytes), signature: '', publisher: 'test' }
  return { bytes, release }
}

async function harness(github?: ServerPluginGitHub) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'teams-github-injection-')))
  const { context } = observedTestContext('github-injection')
  const host = new ServerBundleHost(context, createServerInstallationServices(directory), createPluginIsolationObservation,
    undefined, 5_000, 30_000, 5_000, undefined, undefined, github)
  return { directory, context, host }
}
async function cleanup(state: Awaited<ReturnType<typeof harness>>) {
  try { await state.host.close() } finally {
    await state.context.fiber.dispose()
    await rm(state.directory, { recursive: true, force: true })
  }
}

caseTest('an absent optional peer rejects its real call without poisoning host health', { category: 'unit', reason: 'Checks actual Service Worker dispatch and peer authorization for an optional dependency.' }, async () => {
  const state = await harness()
  const dependency = { componentId: 'optional-provider', range: '>=1.0.0 <2.0.0-0', optional: true as const, actions: ['template.read'] }
  const bundle = (id: string, code: string, extra: Record<string, unknown> = {}) => {
    const value = { componentId: id, featureId: id, version: '1.0.0', hostApi: 'server-v2', entry: 'server.js', contract: 'contract.js',
      files: { 'server.js': code, 'contract.js': 'export {}' }, ...extra }
    const bytes = Buffer.from(JSON.stringify(value))
    const release: ReleaseManifest = { componentId: id, version: '1.0.0', type: 'feature', hostApi: 'server-v2', artifact: 'artifact.json', sha256: sha256(bytes), signature: '', publisher: 'test', ...(id === 'optional-consumer' ? { dependencies: [dependency] } : {}) }
    return { bytes, release }
  }
  try {
    const authority = bundle('optional-authority', `export const version='1.0.0';export default ctx=>ctx.provide('optional-authority',{version,health:()=>true,authorize:async()=>({subject:'u'}),call:async()=>null})`)
    const consumer = bundle('optional-consumer', `export const version='1.0.0';export default ctx=>ctx.provide('optional-consumer',{version,health:()=>true,call:async(input,principal,callPlugin)=>callPlugin('optional-provider',input)})`, { pluginScope: { layer: 'business', id: 'consumer' }, dependencies: [dependency] })
    const provider = bundle('optional-provider', `export const version='1.0.0';export default ctx=>ctx.provide('optional-provider',{version,health:()=>true,call:async()=>({ok:true})})`, { pluginScope: { layer: 'business', id: 'provider' }, peerActions: ['template.read'] })
    await state.host.apply(authority.release, authority.bytes)
    await state.host.apply(consumer.release, consumer.bytes)
    await checkpoint.rejects(state.host.callBusiness('optional-authority', 'optional-consumer', { action: 'template.read' }, 'token'), /requires optional-provider/)
    checkpoint.equal(state.host.components().find(item => item.id === 'optional-consumer')?.health, 'healthy')
    await state.host.apply(provider.release, provider.bytes)
    checkpoint.deepEqual(await state.host.callBusiness('optional-authority', 'optional-consumer', { action: 'template.read' }, 'token'), { ok: true })
    await checkpoint.rejects(state.host.callBusiness('optional-authority', 'optional-consumer', { action: 'template.write' }, 'token'), /cannot call/)
  } finally { await cleanup(state) }
  const incompatible = await harness()
  try {
    const authority = bundle('optional-authority', `export const version='1.0.0';export default ctx=>ctx.provide('optional-authority',{version,health:()=>true,authorize:async()=>({subject:'u'}),call:async()=>null})`)
    const consumer = bundle('optional-consumer', `export const version='1.0.0';export default ctx=>ctx.provide('optional-consumer',{version,health:()=>true,call:async(input,principal,callPlugin)=>callPlugin('optional-provider',input)})`, { pluginScope: { layer: 'business', id: 'consumer' }, dependencies: [dependency] })
    const provider = bundle('optional-provider', `export const version='1.0.0';export default ctx=>ctx.provide('optional-provider',{version,health:()=>true,call:async()=>({ok:true})})`, { pluginScope: { layer: 'business', id: 'provider' }, peerActions: ['template.write'] })
    for (const item of [authority, consumer, provider]) await incompatible.host.apply(item.release, item.bytes)
    await checkpoint.rejects(incompatible.host.callBusiness('optional-authority', 'optional-consumer', { action: 'template.read' }, 'token'), /cannot call/)
  } finally { await cleanup(incompatible) }
})

caseTest('GitHub configuration is injected per artifact declaration and an unsatisfied declaration fails the load', { category: 'unit', reason: 'Framework injection boundary and real Worker protocol; no business workflow or upstream GitHub call.' }, async () => {
  const state = await harness(hostGitHub)
  try {
    const plain = artifact('github-plain')
    await state.host.apply(plain.release, plain.bytes)
    checkpoint.deepEqual(await state.host.call('github-plain', { action: 'injected' }), { present: false, value: null },
      'a server-v2 plugin without a github declaration never receives config.github even when the host is configured')

    const both = artifact('github-both', { webhook: true, patEncryption: true })
    await state.host.apply(both.release, both.bytes)
    checkpoint.deepEqual(await state.host.call('github-both', { action: 'injected' }), { present: true, value: hostGitHub },
      'a plugin declaring webhook and patEncryption receives exactly the declared host parts')

    const webhookOnly = artifact('github-webhook', { webhook: true, patEncryption: false })
    await state.host.apply(webhookOnly.release, webhookOnly.bytes)
    checkpoint.deepEqual(await state.host.call('github-webhook', { action: 'injected' }), { present: true, value: { webhookSecret: 'host-webhook-secret' } },
      'a webhook-only declaration carries no PAT encryption key and no API base')

    const patOnly = artifact('github-pat', { webhook: false, patEncryption: true }, '1.0.0', 'server-v3')
    await state.host.apply(patOnly.release, patOnly.bytes)
    checkpoint.deepEqual(await state.host.call('github-pat', { action: 'injected' }), { present: true, value: { tokenEncryptionKey: 'host-token-key', apiBase: 'https://github.example' } },
      'server-v3 declares PAT encryption alone and receives the key plus the host API base')
    const optional = artifact('github-optional-configured', { webhook: true, patEncryption: true, optional: true })
    await state.host.apply(optional.release, optional.bytes)
    checkpoint.deepEqual(await state.host.call('github-optional-configured', { action: 'injected' }), { present: true, value: hostGitHub },
      'an explicitly optional capability keeps the same field restrictions when the host has configuration')

    const incomplete = artifact('github-incomplete', { webhook: true })
    await checkpoint.rejects(state.host.apply(incomplete.release, incomplete.bytes), /invalid server bundle artifact github declaration/,
      'an incomplete declaration is rejected by the load path, not only by isolated validation')
  } finally { await cleanup(state) }

  const partial = await harness({ tokenEncryptionKey: 'host-token-key' })
  try {
    const declared = artifact('github-partial', { webhook: true, patEncryption: true })
    await partial.host.apply(declared.release, declared.bytes)
    checkpoint.deepEqual(await partial.host.call('github-partial', { action: 'injected' }), { present: true, value: { tokenEncryptionKey: 'host-token-key' } },
      'an unconfigured host webhook secret is not invented')
  } finally { await cleanup(partial) }

  const invalid = await harness({})
  try {
    const declared = artifact('github-optional-invalid', { webhook: true, patEncryption: true, optional: true })
    await checkpoint.rejects(invalid.host.apply(declared.release, declared.bytes), /invalid GitHub PAT configuration/,
      'a present but incomplete optional PAT configuration is not treated as absent')
  } finally { await cleanup(invalid) }

  const none = await harness()
  try {
    const declared = artifact('github-unconfigured', { webhook: true, patEncryption: true })
    await checkpoint.rejects(none.host.apply(declared.release, declared.bytes), /requires GitHub configuration and the host has none/)
    checkpoint.equal(none.host.components().length, 0, 'a rejected declaration leaves no candidate component behind')
    const plain = artifact('github-plain-unconfigured')
    await none.host.apply(plain.release, plain.bytes)
    checkpoint.deepEqual(await none.host.call('github-plain-unconfigured', { action: 'injected' }), { present: false, value: null },
      'the same host still loads an undeclared plugin: the declaration, not host configuration, is the boundary')
    const optional = artifact('github-optional-unconfigured', { webhook: true, patEncryption: true, optional: true })
    await none.host.apply(optional.release, optional.bytes)
    checkpoint.deepEqual(await none.host.call('github-optional-unconfigured', { action: 'injected' }), { present: false, value: null },
      'an explicitly optional capability is absent rather than an empty injected object')
  } finally { await cleanup(none) }
})

const declaration = { webhook: true, patEncryption: true }
function bytes(hostApi: string, github?: unknown) {
  return Buffer.from(JSON.stringify({ componentId: 'github-declaration-server', featureId: 'github-declaration', version: '1.0.0', hostApi,
    ...(github === undefined ? {} : { github }), pluginScope: { layer: 'business', id: 'github-declaration' }, dependencies: [],
    entry: 'server.js', contract: 'contract.js', files: { 'server.js': 'export const version="1.0.0"', 'contract.js': 'export {}' } }))
}
const accepted = (hostApi: string, github?: unknown) => {
  const artifact = bytes(hostApi, github)
  return checkedServerRelease(describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' }), artifact, checkedPluginSchema)
}

caseTest('server bundle GitHub declarations are strictly validated before any bundle is loaded', { category: 'unit', reason: 'Isolated artifact validation of the capability declaration shape; no runtime plugin flow.' }, () => {
  checkpoint.deepEqual(accepted('server-v2', declaration).github, declaration)
  checkpoint.deepEqual(accepted('server-v3', { webhook: false, patEncryption: true }).github, { webhook: false, patEncryption: true })
  checkpoint.deepEqual(accepted('server-v3', { webhook: true, patEncryption: true, optional: true }).github, { webhook: true, patEncryption: true, optional: true })
  checkpoint.equal(accepted('server-v2').github, undefined, 'an undeclared bundle carries no declaration')
  for (const invalid of [{}, { webhook: true }, { patEncryption: true }, { webhook: 'true', patEncryption: true }, { webhook: true, patEncryption: 1 },
    { webhook: false, patEncryption: false }, { ...declaration, optional: false }, { ...declaration, optional: null }, { ...declaration, optional: 'true' },
    { ...declaration, apiBase: 'https://attacker.example' }, [], null, 'webhook']) {
    checkpoint.throws(() => accepted('server-v2', invalid), /invalid server bundle artifact github declaration/, `rejects ${JSON.stringify(invalid)}`)
  }
  checkpoint.throws(() => accepted('server-v1', declaration), /invalid server bundle artifact github declaration/, 'server-v1 cannot declare GitHub capabilities')
})
