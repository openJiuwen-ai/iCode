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
import type { ServerPluginGitCode } from '../../../shared/plugin-contracts/server-service.js'
import { checkedPluginSchema } from '../../../shared/plugin-validation/database-schema.js'

const hostGitCode: ServerPluginGitCode = { tokenEncryptionKey: 'gitcode-master-key', apiBase: 'https://api.gitcode.com/api/v5' }

function artifact(id: string, providers: unknown = undefined, hostApi = 'server-v5') {
  const code = `export const version='1.0.0';
    export default async (ctx, config) => {
      ctx.provide(${JSON.stringify(id)}, {version, health:()=>true, call:async input => {
        if (input.action==='injected') return {present:Object.hasOwn(config,'scm'), value:config.scm===undefined?null:config.scm};
        throw new Error('unsupported action');
      }})
    }`
  const value = {
    componentId: id, featureId: id, version: '1.0.0', hostApi, ...(providers === undefined ? {} : { scm: providers }),
    entry: 'server.js', contract: 'contract.js', files: { 'server.js': code, 'contract.js': 'export {}' },
  }
  const bytes = Buffer.from(JSON.stringify(value))
  const release: ReleaseManifest = { componentId: id, version: '1.0.0', type: 'feature', hostApi, artifact: 'artifact.json', sha256: sha256(bytes), signature: '', publisher: 'test' }
  return { bytes, release }
}

async function harness(gitcode?: ServerPluginGitCode) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'teams-gitcode-injection-')))
  const { context } = observedTestContext('gitcode-injection')
  const host = new ServerBundleHost(context, createServerInstallationServices(directory), createPluginIsolationObservation,
    undefined, 5_000, 30_000, 5_000, undefined, undefined, undefined, undefined, undefined, gitcode)
  return { directory, context, host }
}

async function cleanup(state: Awaited<ReturnType<typeof harness>>) {
  try { await state.host.close() } finally {
    await state.context.fiber.dispose()
    await rm(state.directory, { recursive: true, force: true })
  }
}

caseTest('GitCode configuration is injected per scm provider declaration and unsatisfied or invalid declarations fail explicitly', {
  category: 'unit',
  reason: 'Framework injection boundary and real Worker protocol for the GitCode provider; no business workflow or upstream GitCode call.',
}, async () => {
  const state = await harness(hostGitCode)
  try {
    const plain = artifact('gitcode-plain')
    await state.host.apply(plain.release, plain.bytes)
    checkpoint.deepEqual(await state.host.call('gitcode-plain', { action: 'injected' }), { present: false, value: null })

    const declared = artifact('gitcode-declared', { providers: { gitcode: { webhook: false, patEncryption: true } } })
    await state.host.apply(declared.release, declared.bytes)
    checkpoint.deepEqual(await state.host.call('gitcode-declared', { action: 'injected' }),
      { present: true, value: { gitcode: { tokenEncryptionKey: 'gitcode-master-key', apiBase: 'https://api.gitcode.com/api/v5' } } })

    const allThree = artifact('scm-three-providers', {
      providers: {
        github: { webhook: false, patEncryption: true, optional: true },
        codehub: { webhook: false, patEncryption: true, optional: true },
        gitcode: { webhook: false, patEncryption: true, optional: true },
      },
    })
    await state.host.apply(allThree.release, allThree.bytes)
    checkpoint.deepEqual(await state.host.call('scm-three-providers', { action: 'injected' }),
      { present: true, value: { gitcode: { tokenEncryptionKey: 'gitcode-master-key', apiBase: 'https://api.gitcode.com/api/v5' } } })
  } finally {
    await cleanup(state)
  }

  const none = await harness()
  try {
    const required = artifact('gitcode-unconfigured', { providers: { gitcode: { webhook: false, patEncryption: true } } })
    await checkpoint.rejects(none.host.apply(required.release, required.bytes), /requires GitCode configuration and the host has none/)
    checkpoint.equal(none.host.components().length, 0)

    const optional = artifact('gitcode-optional-unconfigured', { providers: { gitcode: { webhook: false, patEncryption: true, optional: true } } })
    await none.host.apply(optional.release, optional.bytes)
    checkpoint.deepEqual(await none.host.call('gitcode-optional-unconfigured', { action: 'injected' }), { present: false, value: null })
  } finally {
    await cleanup(none)
  }

  const invalid = await harness({ apiBase: 'https://api.gitcode.com/api/v5' })
  try {
    const optional = artifact('gitcode-optional-invalid', { providers: { gitcode: { webhook: false, patEncryption: true, optional: true } } })
    await checkpoint.rejects(invalid.host.apply(optional.release, optional.bytes), /invalid GitCode PAT configuration/)
  } finally {
    await cleanup(invalid)
  }
})

caseTest('release validation accepts scm.providers.gitcode and runtime entry accepts ICODE_GITCODE_TOKEN_KEY without a host whitelist', {
  category: 'unit',
  reason: 'Verifies release-validation schema acceptance for gitcode and runtime startup parsing without external database or network calls.',
  timeout: 30_000,
}, async () => {
  const valid = artifact('gitcode-release', { providers: { gitcode: { webhook: false, patEncryption: true, optional: true } } })
  const checked = checkedServerRelease(describePlugin(valid.bytes, { artifact: 'artifact.json', publisher: 'test' }), valid.bytes, checkedPluginSchema)
  checkpoint.deepEqual(checked.scm, { providers: { gitcode: { webhook: false, patEncryption: true, optional: true } } })

  const invalid = artifact('gitcode-bad-provider', { providers: { gitlab: { webhook: false, patEncryption: true } } })
  checkpoint.throws(() => checkedServerRelease(describePlugin(invalid.bytes, { artifact: 'artifact.json', publisher: 'test' }), invalid.bytes, checkedPluginSchema), /invalid server bundle artifact scm declaration/)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-gitcode-runtime-entry-')))
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', 'framework/service/business-host/src/runtime/index.ts'], {
      env: {
        PATH: process.env.PATH,
        ICODE_BUSINESS_DATA: root,
        ICODE_GITCODE_TOKEN_KEY: 'gitcode-runtime-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', chunk => { output += String(chunk) })
    child.stderr.on('data', chunk => { output += String(chunk) })
    const [code] = await once(child, 'exit') as [number | null]
    checkpoint.notEqual(code, 0)
    checkpoint.match(output, /ICODE_PG_URL|PostgreSQL|database/i)
    checkpoint.equal(output.includes('gitcode-runtime-key'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
