// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest as test } from '../../../../engineering/testing/flow-test.js'
import {
  checkedAuthCommand, checkedEncryptedEnvelope, checkedSession, checkedSourceConfig, checkedSourceList,
  type AuthSourceConfig,
} from '../../../foundation/auth-management/src/contract.js'
import { SessionStore } from '../../../foundation/auth-management/src/client/storage.js'
import { LocalSecretStore } from '../../../foundation/auth-management/src/client/secret-store.js'
import { decryptEnvelope, deriveKeyId, encryptEnvelope, ExchangeKeyMismatchError, generateNonce } from '../../../foundation/auth-management/src/shared/envelope.js'
import { loadOrCreateExchangeKey } from '../../../foundation/auth-management/src/service/rsa-key.js'
import { checkedRuntimeConfig } from '../../../../operations/applications/src/config-desired.js'
import { pluginStateErrorCode } from '../../../../framework/shared/plugin-contracts/plugins.js'

const stateError = (reason: unknown) => (reason as { code?: unknown } | undefined)?.code === pluginStateErrorCode

const apiTokenSource = {
  key: 'market', kind: 'api-token', name: '市场', targetBaseUrl: 'https://market.example.com',
  apiToken: { exchangeUrl: 'https://sso.example.com/api/tokens', responsePath: ['result.token', 'data.token'], headerName: 'X-AUTH-TOKEN' },
} as const

const sourceConfig = (value: unknown) => checkedSourceConfig(value) as AuthSourceConfig

test('auth command validation accepts every documented action and rejects malformed input', { category: 'unit', reason: 'Isolated validator and storage contract checks; no runtime business flow is exercised.' }, () => {
  assert.deepEqual(checkedAuthCommand({ action: 'list' }), { action: 'list' })
  assert.deepEqual(checkedAuthCommand({ action: 'login', sourceKey: 'market', input: { account: 'dept-1', password: 'secret-1' } }), { action: 'login', sourceKey: 'market', input: { account: 'dept-1', password: 'secret-1' } })
  assert.deepEqual(checkedAuthCommand({ action: 'complete', sourceKey: 'market' }), { action: 'complete', sourceKey: 'market' })
  assert.deepEqual(checkedAuthCommand({ action: 'invoke', sourceKey: 'market', request: { path: '/api/items', body: { page: 1 } } }), { action: 'invoke', sourceKey: 'market', request: { path: '/api/items', body: { page: 1 } } })
  assert.throws(() => checkedAuthCommand({ action: 'configure', provider: apiTokenSource }), /unsupported auth command/)
  assert.throws(() => checkedAuthCommand({ action: 'remove', sourceKey: 'market' }), /unsupported auth command/)
  assert.throws(() => checkedAuthCommand({ action: 'login', sourceKey: 'Bad_Id' }), /invalid auth source key/)
  assert.throws(() => checkedAuthCommand({ action: 'login', sourceKey: 'market', input: { account: 'x', password: '' } }), /invalid api-token credentials/)
  assert.throws(() => checkedAuthCommand({ action: 'invoke', sourceKey: 'market', request: { path: '/api/../../etc' } }), /invalid auth invoke path/)
  assert.throws(() => checkedAuthCommand({ action: 'invoke', sourceKey: 'market', request: { path: '/api', method: 'TRACE' } }), /invalid auth invoke method/)
  assert.throws(() => checkedAuthCommand({ action: 'invoke', sourceKey: 'market', request: { path: '/api', body: 'x'.repeat(300_000) } }), /exceeds 256 KiB/)
})

test('auth source validation enforces HTTPS origins and bounded response paths', { category: 'unit', reason: 'Isolated validator and storage contract checks; no runtime business flow is exercised.' }, () => {
  assert.equal(sourceConfig(apiTokenSource).kind, 'api-token')
  assert.equal(sourceConfig({ key: 'hub', kind: 'oauth2', name: 'Hub', targetBaseUrl: 'https://hub.example.com', oauth2: {
    clientId: 'client-1', authorizeUrl: 'https://idp.example.com/authorize', exchangeUrl: 'https://idp.example.com/token', userinfoUrl: 'https://idp.example.com/userinfo',
    userinfoMethod: 'get', subjectClaims: ['userId'], displayNameClaims: ['name'],
  } }).kind, 'oauth2')
  assert.equal(sourceConfig({ ...apiTokenSource, targetBaseUrl: 'http://127.0.0.1:9000' }).targetBaseUrl, 'http://127.0.0.1:9000')
  assert.throws(() => sourceConfig({ ...apiTokenSource, targetBaseUrl: 'http://intranet.example.com' }), /local test origin/)
  assert.throws(() => sourceConfig({ ...apiTokenSource, apiToken: { ...apiTokenSource.apiToken, exchangeUrl: 'https://sso.example.com/tokens?client=x' } }), /HTTPS or local test endpoint/)
  assert.throws(() => sourceConfig({ ...apiTokenSource, apiToken: { ...apiTokenSource.apiToken, responsePath: ['result..token'] } }), /response path/)
  assert.throws(() => sourceConfig({ ...apiTokenSource, apiToken: { ...apiTokenSource.apiToken, responsePath: [] } }), /response path/)
  assert.throws(() => sourceConfig({ ...apiTokenSource, apiToken: { ...apiTokenSource.apiToken, headerName: 'bad header' } }), /header name/)
  assert.throws(() => sourceConfig({ ...apiTokenSource, apiToken: { ...apiTokenSource.apiToken, ttlSeconds: 30 } }), /ttl/)
  assert.throws(() => sourceConfig({ key: 'upper', kind: 'oauth2', name: 'X', targetBaseUrl: 'https://x.example.com' }), /oauth2 source requires/)
})

test('api-token login body templates mix literals with placeholders and reject anything else', { category: 'unit', reason: 'Isolated validator and storage contract checks; no runtime business flow is exercised.' }, () => {
  const apiToken = (settings: unknown) => (sourceConfig({ ...apiTokenSource, apiToken: settings }) as Extract<AuthSourceConfig, { kind: 'api-token' }>).apiToken
  assert.equal('loginBody' in apiToken(apiTokenSource.apiToken), false, 'a source without a template keeps the default login body')
  const dts = { user: '$account', username: '$account', password: '$password' }
  assert.deepEqual(apiToken({ ...apiTokenSource.apiToken, loginBody: dts }), { ...apiTokenSource.apiToken, loginBody: dts })
  assert.deepEqual(apiToken({ ...apiTokenSource.apiToken, loginBody: { grant_type: 'user-$account', password: '$password' } }).loginBody, { grant_type: 'user-$account', password: '$password' })
  const own = (entries: [string, unknown][]) => Object.fromEntries(entries)
  const limits = own([['x'.repeat(64), '$account'], ['password', '$password'], ['note', 'x'.repeat(256)]])
  assert.deepEqual(apiToken({ ...apiTokenSource.apiToken, loginBody: limits }).loginBody, limits, 'keys up to 64 characters and values up to 256 are accepted')
  for (const invalid of [
    { user: '$account', username: '$account' },
    { user: '$account', password: '$password', pin: '$pin' },
    { user: '$account', password: '$password', note: 'costs $5' },
    { 'bad key': '$account', password: '$password' },
    own([['x'.repeat(65), '$account'], ['password', '$password']]),
    own([['__proto__', '$account'], ['password', '$password']]),
    own([['constructor', '$account'], ['password', '$password']]),
    own([['prototype', '$account'], ['password', '$password']]),
    { password: '' },
    own([['password', '$password'], ['note', 'x'.repeat(257)]]),
    { password: 123456 },
    own(Array.from({ length: 9 }, (_, index) => [`f${index}`, index === 0 ? '$password' : 'x'])),
    [],
    'password=$password',
  ]) assert.throws(() => apiToken({ ...apiTokenSource.apiToken, loginBody: invalid }), /invalid api-token login body/, JSON.stringify(invalid))
})

test('invoke admits only the whitelisted request headers and keeps the value verbatim', { category: 'unit', reason: 'Isolated validator and storage contract checks; no runtime business flow is exercised.' }, () => {
  const invoke = (headers: unknown) => checkedAuthCommand({ action: 'invoke', sourceKey: 'market', request: { path: '/api/items', headers } })
  const accept = { Accept: 'application/json, text/event-stream' }
  assert.deepEqual(invoke(accept), { action: 'invoke', sourceKey: 'market', request: { path: '/api/items', headers: accept } })
  assert.deepEqual(invoke({}), { action: 'invoke', sourceKey: 'market', request: { path: '/api/items', headers: {} } })
  for (const invalid of [
    { 'x-tenant': 'a' }, { authorization: 'Bearer stolen' }, { 'content-type': 'text/plain' }, { 'mcp-session-id': 'abc' },
    { accept: 'application/json\r\nx-injected: 1' }, { accept: 'x'.repeat(513) }, { accept: '' }, { accept: '   ' }, { accept: ' application/json' }, { accept: 'application/json ' }, { accept: '应用/json' },
    { accept: 'a', Accept: 'b' }, 'application/json', [['accept', 'a']],
  ]) assert.throws(() => invoke(invalid), /invalid auth invoke headers/, JSON.stringify(invalid))
})

test('auth session validation rejects malformed stored identities', { category: 'unit', reason: 'Isolated validator and storage contract checks; no runtime business flow is exercised.' }, () => {
  assert.equal(checkedSession({ sourceKey: 'market', kind: 'api-token', subject: { userId: 'dept-1' }, accessToken: 'token-12345678', obtainedAt: 1, expiresAt: 2 }).subject.userId, 'dept-1')
  assert.throws(() => checkedSession({ sourceKey: 'market', kind: 'oauth2', subject: { userId: 'u-1' }, accessToken: 'short', obtainedAt: 1 }), /access token/)
  assert.throws(() => checkedSession({ sourceKey: 'market', kind: 'oauth2', subject: { userId: '' }, accessToken: 'token-12345678', obtainedAt: 1 }), /subject/)
  assert.throws(() => checkedSession({ sourceKey: 'market', kind: 'legacy', subject: { userId: 'u' }, accessToken: 'token-12345678', obtainedAt: 1 }), /kind/)
})

test('the session store follows the first-install, atomic-write and corrupt-reject discipline', { category: 'unit', reason: 'Isolated validator and storage contract checks; no runtime business flow is exercised.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-store-'))
  try {
    const sessions = await SessionStore.open(join(root, 'data'))
    const file = join(root, 'data', 'sessions.json')
    assert.equal(await readFile(file, 'utf8'), '[]')
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
    await sessions.upsert(checkedSession({ sourceKey: 'market', kind: 'api-token', subject: { userId: 'dept-1' }, accessToken: 'token-12345678', obtainedAt: 1, expiresAt: 2 }))
    const reopened = await SessionStore.open(join(root, 'data'))
    assert.equal(reopened.get('market')?.subject.userId, 'dept-1')
    await reopened.remove('market')
    assert.equal((await SessionStore.open(join(root, 'data'))).get('market'), undefined)
    await writeFile(file, '[{"sourceKey":"market","sourceKey":"market"}]', 'utf8')
    await assert.rejects(() => SessionStore.open(join(root, 'data')), (reason: unknown) => stateError(reason) && /invalid/.test(String(reason)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing session file inside an initialized directory is an explicit error, not a reset', { category: 'unit', reason: 'Isolated validator and storage contract checks; no runtime business flow is exercised.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-init-'))
  try {
    const dataDir = join(root, 'existing')
    await SessionStore.open(dataDir)
    await rm(join(dataDir, 'sessions.json'))
    await assert.rejects(() => SessionStore.open(dataDir), (reason: unknown) => stateError(reason) && /missing from initialized storage/.test(String(reason)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('server-exchange-token, get-token and resolve-env contracts enforce ICODE_TEAMS_ prefix and input shape', { category: 'unit', reason: 'Isolated validator contract checks for server-exchange-token, get-token and resolve-env commands.' }, () => {
  const shared = sourceConfig({
    key: 'enterprise-x-auth-token',
    kind: 'server-exchange-token',
    name: '企业部门账号',
    serverExchange: {
      exchangeUrl: 'https://sso.example.com/api/ssoproxysvr/v2/w3tokens',
      responsePath: ['result.token', 'result.newToken', 'data.token', 'data.newToken', 'token'],
      headerName: 'X-AUTH-TOKEN',
      ttlSeconds: 86_400,
      envVar: 'ICODE_TEAMS_X_AUTH_TOKEN',
    },
  })
  assert.equal(shared.kind, 'server-exchange-token')
  assert.equal(checkedSourceList([shared]).length, 1)
  assert.throws(() => sourceConfig({
    key: 'enterprise-x-auth-token',
    kind: 'server-exchange-token',
    name: '企业部门账号',
    serverExchange: {
      exchangeUrl: 'https://sso.example.com/api/ssoproxysvr/v2/w3tokens',
      responsePath: ['result.token'],
      headerName: 'X-AUTH-TOKEN',
      envVar: 'X_AUTH_TOKEN',
    },
  }), /must start with ICODE_TEAMS_/)

  assert.deepEqual(checkedAuthCommand({ action: 'get-token', sourceKey: 'enterprise-x-auth-token' }), { action: 'get-token', sourceKey: 'enterprise-x-auth-token' })
  assert.deepEqual(checkedAuthCommand({ action: 'get-token', sourceKey: 'enterprise-x-auth-token', forceRefresh: true }), { action: 'get-token', sourceKey: 'enterprise-x-auth-token', forceRefresh: true })
  assert.throws(() => checkedAuthCommand({ action: 'get-token', sourceKey: 'Bad_Key' }), /invalid auth source key/)
  assert.throws(() => checkedAuthCommand({ action: 'get-token', sourceKey: 'enterprise-x-auth-token', forceRefresh: 'yes' }), /invalid get-token forceRefresh/)

  assert.deepEqual(checkedAuthCommand({ action: 'resolve-env' }), { action: 'resolve-env' })
  assert.deepEqual(checkedAuthCommand({ action: 'resolve-env', credentialKeys: ['enterprise-x-auth-token'] }), { action: 'resolve-env', credentialKeys: ['enterprise-x-auth-token'] })
  assert.throws(() => checkedAuthCommand({ action: 'resolve-env', credentialKeys: ['Bad_Key'] }), /invalid auth source key/)

  assert.doesNotThrow(() => checkedRuntimeConfig({
    key: 'enterprise-x-auth-token',
    kind: 'server-exchange-token',
    name: '企业部门账号',
    exchangeUrl: 'https://sso.example.com/api/ssoproxysvr/v2/w3tokens',
    responsePath: 'result.token, result.newToken, data.token, data.newToken, token',
    headerName: 'X-AUTH-TOKEN',
    ttlSeconds: 86_400,
    envVar: 'ICODE_TEAMS_X_AUTH_TOKEN',
  }))
})

test('encrypted envelope and persistent RSA keypair round-trip cleanly and reject tampering or key mismatch', { category: 'unit', reason: 'Cryptographic envelope and persistent RSA key lifecycle unit verification.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-rsa-'))
  try {
    const first = await loadOrCreateExchangeKey(root)
    const second = await loadOrCreateExchangeKey(root)
    assert.equal(first.keyId, second.keyId, 'RSA keypair must persist across restarts instead of regenerating')
    assert.equal(first.publicKeyPem, second.publicKeyPem)
    assert.equal(deriveKeyId(first.publicKeyPem), first.keyId)

    const payload = {
      account: 'dept-user',
      password: 'secret-password-!@#',
      sourceKey: 'enterprise-x-auth-token',
      subject: 'teams-user-1',
      timestamp: Math.floor(Date.now() / 1_000),
      nonce: generateNonce(),
    }
    const envelope = encryptEnvelope(first.publicKeyPem, first.keyId, payload)
    assert.deepEqual(checkedEncryptedEnvelope(envelope), envelope)
    assert.deepEqual(decryptEnvelope(first.privateKeyPem, first.keyId, envelope), payload)

    assert.throws(() => decryptEnvelope(first.privateKeyPem, '0123456789abcdef', envelope), err => err instanceof ExchangeKeyMismatchError)
    const tamperedTag = { ...envelope, tag: Buffer.alloc(16, 7).toString('base64') }
    assert.throws(() => decryptEnvelope(first.privateKeyPem, first.keyId, tamperedTag), /authenticate or decrypt/)

    await writeFile(join(root, 'exchange-rsa.pem'), 'not-a-pem', 'utf8')
    await assert.rejects(() => loadOrCreateExchangeKey(root), /unreadable or damaged/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('LocalSecretStore encrypts credentials at rest with 0600 files and rejects incomplete or corrupt vaults', { category: 'unit', reason: 'Local AES-256-GCM secret store persistence, permissions, and corruption handling verification.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-vault-'))
  try {
    const dir = join(root, 'data')
    const store = await LocalSecretStore.open(dir)
    const keyFile = join(dir, 'vault.key')
    const encFile = join(dir, 'credentials.enc.json')
    if (process.platform !== 'win32') {
      assert.equal((await stat(keyFile)).mode & 0o777, 0o600)
      assert.equal((await stat(encFile)).mode & 0o777, 0o600)
    }
    await store.set('enterprise-x-auth-token', { account: 'dept-1', password: 'my-super-secret-password' })
    const rawDisk = await readFile(encFile, 'utf8')
    assert.ok(!rawDisk.includes('my-super-secret-password'), 'password must never be stored in plaintext on disk')
    assert.ok(!rawDisk.includes('dept-1'), 'account must be encrypted inside ciphertext on disk')

    const reopened = await LocalSecretStore.open(dir)
    const loaded = reopened.get('enterprise-x-auth-token')
    assert.equal(loaded?.account, 'dept-1')
    assert.equal(loaded?.password, 'my-super-secret-password')

    await reopened.remove('enterprise-x-auth-token')
    assert.equal((await LocalSecretStore.open(dir)).get('enterprise-x-auth-token'), undefined)

    await writeFile(encFile, '{"schemaVersion":1,"entries":{"enterprise-x-auth-token":{"iv":"AAAA","tag":"BBBB","ciphertext":"CCCC","updatedAt":1}}}', 'utf8')
    await assert.rejects(() => LocalSecretStore.open(dir), (reason: unknown) => stateError(reason) && /damaged/.test(String(reason)))

    await rm(keyFile)
    await assert.rejects(() => LocalSecretStore.open(dir), (reason: unknown) => stateError(reason) && /incomplete/.test(String(reason)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('auth CLI enforces secret passwords, excludes credential-extraction actions, and rejects malformed inputs without side effects', { category: 'unit', reason: 'Verifies auth-management CLI contribution schema, secret env enforcement, security exclusions, and parameter validation.' }, async () => {
  const { authCliContributions, executeAuthCli } = await import('../../../foundation/auth-management/src/client/cli.js')
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const { CliRegistry } = await import('../../../../framework/shared/cli/cli-registry.js')
  const checked = checkedCliContributions(authCliContributions)
  assert.equal(checked.length, 6)
  assert.equal(checked.filter(item => item.effect === 'read').length, 2)
  assert.equal(checked.filter(item => item.effect === 'write').length, 4)
  const actions = new Set(checked.map(item => item.action))
  for (const forbidden of ['get-token', 'resolve-env', 'invoke', 'handoffExport', 'handoffImport']) {
    assert.equal(actions.has(forbidden), false)
    assert.equal(actions.has(`auth-cli.${forbidden}`), false)
  }

  const registry = new CliRegistry()
  for (const contribution of checked) {
    registry.register({ definition: contribution.definition, execute: async values => ({ exitCode: 0, value: values }) })
  }
  await assert.rejects(
    registry.run(['auth', 'login', '--source', 'market', '--account', 'dept-1', '--password', 'plaintext-secret', '--operation-id', 'op-1'], 'icode-teams'),
    /secret option; pass its value via --password-env/,
  )
  const previous = process.env.TEST_AUTH_CLI_PASSWORD
  process.env.TEST_AUTH_CLI_PASSWORD = 'env-secret-password'
  try {
    const parsed = await registry.run(['auth', 'login', '--source', 'market', '--account', 'dept-1', '--password-env', 'TEST_AUTH_CLI_PASSWORD', '--operation-id', 'op-2'], 'icode-teams')
    assert.equal(parsed.exitCode, 0)
    assert.deepEqual({ ...(parsed.value as Record<string, unknown>) }, { source: 'market', account: 'dept-1', password: 'env-secret-password', 'operation-id': 'op-2' })
  } finally {
    if (previous === undefined) delete process.env.TEST_AUTH_CLI_PASSWORD
    else process.env.TEST_AUTH_CLI_PASSWORD = previous
  }

  const calls: unknown[] = []
  const dispatch = async (command: unknown) => { calls.push(command); return command }
  assert.deepEqual(await executeAuthCli({ action: 'auth-cli.list', values: {} }, dispatch), { status: 'ok', value: { action: 'list' } })
  assert.deepEqual(await executeAuthCli({ action: 'auth-cli.diagnose', values: { source: 'market' } }, dispatch), { status: 'ok', value: { action: 'diagnose', sourceKey: 'market' } })
  assert.deepEqual(await executeAuthCli({ action: 'auth-cli.login', values: { source: 'market', account: 'dept-1', password: 'secret', 'operation-id': 'op-cred' } }, dispatch), { status: 'ok', value: { action: 'login', sourceKey: 'market', input: { account: 'dept-1', password: 'secret' } } })
  assert.deepEqual(await executeAuthCli({ action: 'auth-cli.login', values: { source: 'hub', 'operation-id': 'op-oauth' } }, dispatch), { status: 'ok', value: { action: 'login', sourceKey: 'hub' } })
  assert.deepEqual(await executeAuthCli({ action: 'auth-cli.complete', values: { source: 'hub', 'operation-id': 'op-comp' } }, dispatch), { status: 'ok', value: { action: 'complete', sourceKey: 'hub' } })
  assert.deepEqual(await executeAuthCli({ action: 'auth-cli.refresh', values: { source: 'market', 'operation-id': 'op-ref' } }, dispatch), { status: 'ok', value: { action: 'refresh', sourceKey: 'market' } })
  assert.deepEqual(await executeAuthCli({ action: 'auth-cli.logout', values: { source: 'market', 'operation-id': 'op-out' } }, dispatch), { status: 'ok', value: { action: 'logout', sourceKey: 'market' } })

  const beforeRejections = calls.length
  for (const invalid of [
    { action: 'auth-cli.get-token', values: { source: 'market' } },
    { action: 'auth-cli.resolve-env', values: {} },
    { action: 'auth-cli.invoke', values: { source: 'market' } },
    { action: 'auth-cli.login', values: { source: 'market', account: 'dept-1', 'operation-id': 'op-half-1' } },
    { action: 'auth-cli.login', values: { source: 'market', password: 'secret', 'operation-id': 'op-half-2' } },
    { action: 'auth-cli.login', values: { source: 'Bad_Source', 'operation-id': 'op-bad-src' } },
    { action: 'auth-cli.logout', values: { source: 'market' } },
  ]) {
    const res = await executeAuthCli(invalid, dispatch)
    assert.equal(res.status, 'rejected', JSON.stringify(invalid))
  }
  assert.equal(calls.length, beforeRejections, 'rejected CLI calls must have no side effects')
})

test('auth CLI operation-id cache hashes credentials via SHA-256, rejects conflicts, and never caches pending OAuth2 or failures', { category: 'unit', reason: 'Verifies owner-level operation-id replay/conflict cache for auth-management CLI writes, SHA-256 credential hashing, pending OAuth2 exclusion, failure exclusion, and plugin Owner wiring.' }, async () => {
  const { executeAuthCli, createAuthCliOperationCache } = await import('../../../foundation/auth-management/src/client/cli.js')
  const { packAuthManagement } = await import('../../../foundation/auth-management/src/client/pack.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')

  const entries = new Map<string, { readonly digest: string; readonly value: unknown }>()
  const spyCache = {
    get: (id: string) => entries.get(id),
    set: (id: string, entry: { readonly digest: string; readonly value: unknown }) => { entries.set(id, entry) },
  }
  const calls: unknown[] = []
  let seq = 0
  const dispatch = async (cmd: { action: string; sourceKey?: string; input?: unknown }) => {
    calls.push(cmd)
    seq++
    if (cmd.action === 'login' && !cmd.input) {
      return {
        state: { id: cmd.sourceKey ?? '', kind: 'oauth2', name: 'Hub', status: 'authorizing' },
        authorizeUrl: `https://idp.example.com/authorize?attempt=${seq}`,
      }
    }
    return { state: { id: cmd.sourceKey ?? '', kind: 'api-token', name: '市场', status: cmd.action === 'logout' ? 'anonymous' : 'authenticated', seq } }
  }

  const secretPassword = 'super-secret-auth-password-456'
  const loginFirst = await executeAuthCli(
    { action: 'auth-cli.login', values: { source: 'market', account: 'dept-1', password: secretPassword, 'operation-id': 'op-auth-login' } },
    dispatch,
    spyCache,
  )
  assert.equal(loginFirst.status, 'ok')
  assert.equal(calls.length, 1)
  const loginEntry = entries.get('op-auth-login')
  assert.ok(loginEntry)
  assert.match(loginEntry.digest, /^[a-f0-9]{64}$/)
  assert.equal(JSON.stringify(loginEntry).includes(secretPassword), false, 'plaintext password must never be stored in cache')
  assert.equal('values' in (loginEntry as unknown as Record<string, unknown>), false)

  const loginReplay = await executeAuthCli(
    { action: 'auth-cli.login', values: { 'operation-id': 'op-auth-login', password: secretPassword, account: 'dept-1', source: 'market' } },
    dispatch,
    spyCache,
  )
  assert.deepEqual(loginReplay, loginFirst)
  assert.equal(calls.length, 1)

  for (const conflicting of [
    { action: 'auth-cli.login', values: { source: 'market', account: 'dept-1', password: 'wrong-password', 'operation-id': 'op-auth-login' } },
    { action: 'auth-cli.login', values: { source: 'market', account: 'dept-2', password: secretPassword, 'operation-id': 'op-auth-login' } },
    { action: 'auth-cli.login', values: { source: 'other', account: 'dept-1', password: secretPassword, 'operation-id': 'op-auth-login' } },
    { action: 'auth-cli.logout', values: { source: 'market', 'operation-id': 'op-auth-login' } },
  ]) {
    const res = await executeAuthCli(conflicting, dispatch, spyCache)
    assert.equal(res.status, 'rejected')
    assert.equal(res.error.code, 'revision-conflict')
  }
  assert.equal(calls.length, 1)

  const cache = createAuthCliOperationCache()
  for (const item of [
    { req: { action: 'auth-cli.complete', values: { source: 'hub', 'operation-id': 'op-comp' } }, conflict: { action: 'auth-cli.complete', values: { source: 'market', 'operation-id': 'op-comp' } } },
    { req: { action: 'auth-cli.refresh', values: { source: 'market', 'operation-id': 'op-ref' } }, conflict: { action: 'auth-cli.logout', values: { source: 'market', 'operation-id': 'op-ref' } } },
    { req: { action: 'auth-cli.logout', values: { source: 'market', 'operation-id': 'op-out' } }, conflict: { action: 'auth-cli.refresh', values: { source: 'market', 'operation-id': 'op-out' } } },
  ]) {
    const before: number = calls.length
    const first = await executeAuthCli(item.req, dispatch, cache)
    assert.equal(first.status, 'ok')
    assert.equal(calls.length, before + 1)
    const replay = await executeAuthCli(item.req, dispatch, cache)
    assert.deepEqual(replay, first)
    assert.equal(calls.length, before + 1)
    const conflict = await executeAuthCli(item.conflict, dispatch, cache)
    assert.equal(conflict.status, 'rejected')
    assert.equal(conflict.error.code, 'revision-conflict')
    assert.equal(calls.length, before + 1)
  }

  const beforeOAuth = calls.length
  const oauth1 = await executeAuthCli({ action: 'auth-cli.login', values: { source: 'hub', 'operation-id': 'op-oauth2' } }, dispatch, spyCache)
  assert.equal(oauth1.status, 'ok')
  assert.equal(entries.has('op-oauth2'), false, 'pending oauth2 login start must not be cached')
  const oauth2 = await executeAuthCli({ action: 'auth-cli.login', values: { source: 'hub', 'operation-id': 'op-oauth2' } }, dispatch, spyCache)
  assert.equal(oauth2.status, 'ok')
  assert.equal(calls.length, beforeOAuth + 2, 'pending oauth2 login must not replay from cache')

  const pendingState = await executeAuthCli(
    { action: 'auth-cli.complete', values: { source: 'hub', 'operation-id': 'op-pending-state' } },
    async () => ({ status: 'pending' }),
    spyCache,
  )
  assert.equal(pendingState.status, 'ok')
  assert.equal(entries.has('op-pending-state'), false)

  let failCalls = 0
  const rejectedRes = await executeAuthCli(
    { action: 'auth-cli.login', values: { source: 'market', account: 'dept-1', password: secretPassword, 'operation-id': 'op-auth-fail-rej' } },
    async () => { failCalls++; throw new Error('invalid-credentials: bad password') },
    spyCache,
  )
  assert.equal(rejectedRes.status, 'rejected')
  assert.equal(rejectedRes.error.code, 'permission-denied')
  assert.equal(entries.has('op-auth-fail-rej'), false)
  const retryAfterRej = await executeAuthCli(
    { action: 'auth-cli.login', values: { source: 'market', account: 'dept-1', password: secretPassword, 'operation-id': 'op-auth-fail-rej' } },
    async () => { failCalls++; return { state: { id: 'market', kind: 'api-token', name: '市场', status: 'authenticated' } } },
    spyCache,
  )
  assert.equal(retryAfterRej.status, 'ok')
  assert.equal(failCalls, 2)

  let unkCalls = 0
  const unknownRes = await executeAuthCli(
    { action: 'auth-cli.refresh', values: { source: 'market', 'operation-id': 'op-auth-fail-unk' } },
    async () => { unkCalls++; throw new Error('connection reset') },
    spyCache,
  )
  assert.equal(unknownRes.status, 'unknown')
  assert.equal(entries.has('op-auth-fail-unk'), false)
  const retryAfterUnk = await executeAuthCli(
    { action: 'auth-cli.refresh', values: { source: 'market', 'operation-id': 'op-auth-fail-unk' } },
    async () => { unkCalls++; return { state: { id: 'market', kind: 'api-token', name: '市场', status: 'authenticated' } } },
    spyCache,
  )
  assert.equal(retryAfterUnk.status, 'ok')
  assert.equal(unkCalls, 2)

  const root = await mkdtemp(join(tmpdir(), 'icode-auth-cli-owner-'))
  const { context } = observedTestContext('auth-cli-owner')
  try {
    const packed = await packAuthManagement('1.0.0', join(root, 'auth.json'))
    const mod = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packed.files['business.js']!).toString('base64')}`)
    await context.plugin(mod.default, { dataDir: join(root, 'data'), businessUrl: 'http://127.0.0.1:1' })
    const plugin = context.get('auth-management') as { call(input: unknown, callPlugin?: unknown): Promise<unknown> }
    let sourceFetches = 0
    const callPlugin = async (_target: string, req: unknown) => {
      const action = (req as { input?: { action?: string } }).input?.action
      if (action === 'sources') {
        sourceFetches++
        return [apiTokenSource]
      }
      throw new Error(`unexpected server action ${String(action)}`)
    }
    const ownerFirst = await plugin.call({ action: 'auth-cli.logout', values: { source: 'market', 'operation-id': 'owner-logout-1' } }, callPlugin) as { status: string; value?: unknown }
    assert.equal(ownerFirst.status, 'ok')
    assert.equal(sourceFetches, 1)
    const ownerReplay = await plugin.call({ action: 'auth-cli.logout', values: { source: 'market', 'operation-id': 'owner-logout-1' } }, callPlugin)
    assert.deepEqual(ownerReplay, ownerFirst)
    assert.equal(sourceFetches, 1, 'owner-level replay must not call server again')
    const ownerConflict = await plugin.call({ action: 'auth-cli.refresh', values: { source: 'market', 'operation-id': 'owner-logout-1' } }, callPlugin) as { status: string; error?: { code: string } }
    assert.equal(ownerConflict.status, 'rejected')
    assert.equal(ownerConflict.error?.code, 'revision-conflict')
    assert.equal(sourceFetches, 1, 'owner-level conflict must cause zero side effects')
  } finally {
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
