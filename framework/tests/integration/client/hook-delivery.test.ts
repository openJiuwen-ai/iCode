// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkedHookDeliveryRequest, checkedHookDeliveryResult, hookDeliveryHttp, hookDeliveryPath,
  hookDeliveryStatuses } from '../../../shared/hook-delivery/hook-delivery.js'
import { hookPayloadFileEnv, registerHooksDeliver, requestHookDelivery, resolveHookDeliveryUrl } from '../../../client/cli/src/hooks-deliver.js'
import { startCore } from '../../../client/core/src/runtime.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'

caseTest('checkpoint accepts a strict Hook delivery body and rejects unknown or malformed fields', { category: 'unit',
  reason: 'Locks the shared transport body contract without a running Core.', }, () => {
  assert.deepEqual(checkedHookDeliveryRequest({ registrationId: 'teams.owner.audit', event: 'pre-tool-use', payload: { a: 1 } }),
    { registrationId: 'teams.owner.audit', event: 'pre-tool-use', payload: { a: 1 } })
  assert.deepEqual(checkedHookDeliveryRequest({ registrationId: 'abc', event: 'notify' }), { registrationId: 'abc', event: 'notify' })
  assert.deepEqual(checkedHookDeliveryRequest({ registrationId: 'abc', event: 'notify', auth: 'opaque-material' }),
    { registrationId: 'abc', event: 'notify', auth: 'opaque-material' })
  for (const invalid of [
    null, [], 'body', { registrationId: 'abc' }, { event: 'notify' },
    { registrationId: 'Abc', event: 'notify' }, { registrationId: 'a', event: 'notify' }, { registrationId: 'abc', event: '' },
    { registrationId: 'abc', event: 'x'.repeat(129) }, { registrationId: 'abc', event: 'bad\u0000event' },
    { registrationId: 'abc', event: 'notify', auth: 7 }, { registrationId: 'abc', event: 'notify', auth: 'x'.repeat(4097) },
    { registrationId: 'abc', event: 'notify', auth: 'bad\u0000auth' },
    { registrationId: 'abc', event: 'notify', extra: true },
  ]) assert.throws(() => checkedHookDeliveryRequest(invalid), /registration id|Hook event name|unknown fields|object|auth/)
})

caseTest('Core maps every hook-management status onto an explicit HTTP result', { category: 'unit',
  reason: 'Pins the transport status mapping that the Core route applies verbatim.', }, () => {
  assert.deepEqual(hookDeliveryHttp({ status: 'delivered' }), { status: 200, body: { result: { status: 'delivered' } } })
  assert.deepEqual(hookDeliveryHttp({ status: 'rejected', error: { type: 'rejected', message: 'no' } }), { status: 400, body: { error: 'no' } })
  assert.deepEqual(hookDeliveryHttp({ status: 'timeout', error: { type: 'timeout', message: 'late' } }), { status: 504, body: { error: 'late' } })
  const rejectedFallback = hookDeliveryHttp({ status: 'rejected' })
  assert.ok('error' in rejectedFallback.body && rejectedFallback.body.error === 'Hook delivery rejected')
  assert.deepEqual(checkedHookDeliveryResult({ status: 'delivered' }), { status: 'delivered' })
  assert.deepEqual(checkedHookDeliveryResult({ status: 'rejected', error: { type: 'rejected', message: 'no' } }), { status: 'rejected', error: { type: 'rejected', message: 'no' } })
  for (const invalid of [null, {}, { status: 'unknown' }, { status: 'unauthorized' }, { status: 'accepted' }, { status: 'rejected', error: { message: 'x' } }, { status: 'rejected', error: { type: 'x' } }])
    assert.throws(() => checkedHookDeliveryResult(invalid), /invalid delivery/)
  assert.deepEqual(hookDeliveryStatuses, ['delivered', 'rejected', 'timeout'])
})

caseTest('Hook delivery CLI maps Core HTTP statuses and local failures to exit codes', { category: 'unit',
  reason: 'Injected fetch isolates the client exit-code contract without a live Core.', }, async () => {
  const seen: Array<RequestInit | undefined> = []
  const respond = (status: number, body: unknown) => (async (_url: string, init?: RequestInit) => {
    seen.push(init)
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const request = { registrationId: 'abc', event: 'notify', payload: { ok: true }, auth: 'hook-secret' }

  assert.deepEqual(await requestHookDelivery('http://127.0.0.1:1' + hookDeliveryPath, request, 30_000, respond(200, { result: { status: 'delivered' } })),
    { exitCode: 0, value: { status: 'delivered' } })
  const headers = seen[0]?.headers as Record<string, string>
  assert.equal(headers.authorization, undefined)
  assert.equal(seen[0]?.body, JSON.stringify(request))

  assert.deepEqual(await requestHookDelivery('http://127.0.0.1:1' + hookDeliveryPath, request, 30_000, respond(400, { error: 'event rejected' })),
    { exitCode: 1, error: 'event rejected' })
  assert.deepEqual(await requestHookDelivery('http://127.0.0.1:1' + hookDeliveryPath, request, 30_000, respond(504, { error: 'delivery timed out' })),
    { exitCode: 2, error: 'delivery timed out' })
  const abort = (async () => { throw new Error('The operation was aborted due to timeout') }) as unknown as typeof fetch
  assert.deepEqual(await requestHookDelivery('http://127.0.0.1:1' + hookDeliveryPath, request, 30_000, abort),
    { exitCode: 2, failure: 'unavailable', error: 'Hook delivery did not complete: The operation was aborted due to timeout' })
  assert.equal(await resolveHookDeliveryUrl({ defaultCoreUrl: 'http://127.0.0.1:46833' }), `http://127.0.0.1:46833${hookDeliveryPath}`)
})

caseTest('the deliver CLI reads the hook payload file from the iCode environment when the flag is absent', { category: 'unit',
  reason: 'The argv-form native run cannot expand variables (Windows CMD never expands $VAR), so the payload file reaches the CLI only through CHRYS_HOOK_PAYLOAD_FILE; an explicit --payload-file still wins over the environment.', }, async () => {
  const { CliRegistry } = await import('../../../client/cli/src/registry.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-payload-env-'))
  const fromEnvironment = join(root, 'env.json'), fromFlag = join(root, 'flag.json')
  await writeFile(fromEnvironment, JSON.stringify({ source: 'environment' }))
  await writeFile(fromFlag, JSON.stringify({ source: 'flag' }))
  const requests: unknown[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_url: string | undefined, init?: RequestInit) => {
    requests.push(init?.body === undefined ? undefined : JSON.parse(String(init.body)))
    return new Response(JSON.stringify({ result: { status: 'delivered' } }), { status: 200 })
  }) as typeof fetch
  const previous = process.env[hookPayloadFileEnv]
  try {
    const registry = new CliRegistry()
    registerHooksDeliver(registry, { defaultCoreUrl: 'http://127.0.0.1:1' })
    const run = () => registry.run(['hooks', 'deliver', '--registration', 'teams.owner.audit', '--event', 'session_start'], 'fixture')
    process.env[hookPayloadFileEnv] = fromEnvironment
    assert.equal((await run()).exitCode, 0)
    assert.deepEqual(requests[0], { registrationId: 'teams.owner.audit', event: 'session_start', deadlineMs: 30_000, payload: { source: 'environment' } })
    assert.equal((await registry.run(['hooks', 'deliver', '--registration', 'teams.owner.audit', '--event', 'session_start', '--payload-file', fromFlag], 'fixture')).exitCode, 0)
    assert.deepEqual(requests[1], { registrationId: 'teams.owner.audit', event: 'session_start', deadlineMs: 30_000, payload: { source: 'flag' } })
    delete process.env[hookPayloadFileEnv]
    assert.equal((await run()).exitCode, 0)
    assert.deepEqual(requests[2], { registrationId: 'teams.owner.audit', event: 'session_start', deadlineMs: 30_000 })
  } finally {
    if (previous === undefined) delete process.env[hookPayloadFileEnv]; else process.env[hookPayloadFileEnv] = previous
    globalThis.fetch = originalFetch
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Core serves the Hook route before the credential gate and passes auth through to hook-management', { category: 'unit',
  reason: 'Runs the real Core HTTP route against an isolated teams-source hook-management bundle; no installation credential is sent and no hook token exists.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hook-delivery-'))
  const manifest: FeatureBundleManifest = { id: 'hook-management', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs' }
  const artifactPath = join(root, 'bundle')
  await mkdir(artifactPath)
  await writeFile(join(artifactPath, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(artifactPath, 'contract.mjs'), 'export const api = "1"')
  await writeFile(join(artifactPath, 'business.mjs'), `export const version = '1.0.0'; export default ctx => ctx.provide('hook-management', {
    version, health: () => true, call: async input => {
      if (input.action !== 'hooks.deliver') throw new Error('unexpected action ' + String(input.action))
      if (input.registrationId === 'teams.owner.secure' && input.auth !== 'hook-secret') return { status: 'rejected', error: { type: 'auth', message: 'owner auth rejected' } }
      if (input.event === 'reject-me') return { status: 'rejected', error: { type: 'rejected', message: 'event rejected' } }
      if (input.event === 'time-me-out') return { status: 'timeout', error: { type: 'timeout', message: 'delivery timed out' } }
      if (input.event === 'boom') throw new Error('hook-management exploded')
      return { status: 'delivered', auth: input.auth ?? null }
    } })`)
  const core = await startCore({ port: 0, credential: 'hook-delivery-secret', dataDir: root, initialBundles: [{ manifest, artifactPath }] })
  const deliver = (body: unknown) => fetch(`http://127.0.0.1:${core.port}${hookDeliveryPath}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    const cli = async (argv: string[], extra: Record<string, string> = {}) => {
      try {
        const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'framework/client/cli/src/index.ts', ...argv], {
          env: { ...process.env, ICODE_CORE_URL: `http://127.0.0.1:${core.port}`, ICODE_PLUGIN_CLI_BINDING: 'bound-session-fixture', ...extra }, timeout: 15000,
        })
        return { code: 0, ...result }
      } catch (error) { return error as { code: number; stdout: string; stderr: string } }
    }
    const args = ['hooks', 'deliver', '--registration', 'teams.owner.audit', '--event', 'notify']
    const boundDelivery = await cli(args)
    assert.equal(boundDelivery.code, 0, boundDelivery.stderr)
    assert.equal(JSON.parse(boundDelivery.stdout).status, 'delivered')
    assert.equal((await cli(['hooks', 'deliver', '--registration', 'teams.owner.secure', '--event', 'notify'], { ICODE_HOOK_AUTH: 'hook-secret' })).code, 0)
    const invalidAuth = await cli(['hooks', 'deliver', '--registration', 'teams.owner.secure', '--event', 'notify'], { ICODE_HOOK_AUTH: 'wrong' })
    assert.notEqual(invalidAuth.code, 0); assert.match(invalidAuth.stderr, /owner auth rejected/)
    const rejectedEvent = await cli(['hooks', 'deliver', '--registration', 'teams.owner.audit', '--event', 'reject-me'])
    assert.notEqual(rejectedEvent.code, 0); assert.match(rejectedEvent.stderr, /event rejected/)
    const incompleteHandler = await cli(['hooks', 'handler'])
    assert.equal(incompleteHandler.code, 2)
    assert.match(incompleteHandler.stderr, /missing required parameter: registration/)
    for (const argv of [['hooks', 'install'], ['hooks', '--help'], ['local-state'], ['plugin-list']]) {
      const result = await cli(argv); assert.equal(result.code, 2); assert.match(result.stderr, /only its bound business commands/)
    }
    assert.notEqual((await cli([...args, '--caller', 'data-platform'])).code, 0)
    const missingRegistration = await deliver({ event: 'notify' })
    assert.equal(missingRegistration.status, 400)
    assert.match(String((await missingRegistration.json() as { error: string }).error), /registration id/)

    const missingEvent = await deliver({ registrationId: 'abc' })
    assert.equal(missingEvent.status, 400)
    assert.match(String((await missingEvent.json() as { error: string }).error), /event name/)

    const invalidBody = await deliver({ registrationId: 'abc', event: 'notify', extra: 1 })
    assert.equal(invalidBody.status, 400)

    const delivered = await deliver({ registrationId: 'teams.owner.audit', event: 'notify', payload: { ok: true } })
    assert.equal(delivered.status, 200)
    assert.deepEqual(await delivered.json(), { result: { status: 'delivered', auth: null } })

    const authenticated = await deliver({ registrationId: 'teams.owner.audit', event: 'notify', auth: 'hook-secret' })
    assert.equal(authenticated.status, 200)
    assert.deepEqual(await authenticated.json(), { result: { status: 'delivered', auth: 'hook-secret' } })

    const rejected = await deliver({ registrationId: 'abc', event: 'reject-me' })
    assert.equal(rejected.status, 400)
    assert.deepEqual(await rejected.json(), { error: 'event rejected' })

    const timedOut = await deliver({ registrationId: 'abc', event: 'time-me-out' })
    assert.equal(timedOut.status, 504)
    assert.deepEqual(await timedOut.json(), { error: 'delivery timed out' })

    const thrown = await deliver({ registrationId: 'abc', event: 'boom' })
    assert.equal(thrown.status, 400)
    assert.match((await thrown.json() as { error: string }).error, /hook-management exploded/)
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})
