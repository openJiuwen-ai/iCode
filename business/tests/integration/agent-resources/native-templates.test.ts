// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationOwnerKey, publicationScopeKey } from '../../../domain/agent-resources/src/service/publication-policy.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { packAgentResourcesService } from '../../../domain/agent-resources/src/service/pack.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { sha256 as artifactSha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { Pool } from 'pg'
import type { SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { preparePackage, preparePublicationPackage } from '../../../domain/agent-resources/src/client/package.js'
import { checkedPackage, checkedPublishManifest, sha256 } from '../../../domain/agent-resources/src/shared/validation.js'
import { nativeTemplate } from '../../../domain/agent-resources/src/shared/native-template.js'
import { checkedPublishPreparation } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'
import { parseModel, modelFields } from '@icode-teams/internal-agent-domain/chrys-model'
import { dump } from 'js-yaml'
import { resourcePublicationStore } from '../../../domain/agent-resources/src/service/store.js'
import { packageObjectKey, type PublishedResource, type PublishManifest, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { parseIcodeHooks, patchIcodeHook } from '@icode-teams/internal-agent-domain/icode-hooks'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'

const objectStorage: PluginObjectStorage = {
  limits: { permissions: ['upload', 'download', 'stat'], maxAccessTtlSeconds: 300, maxUploadBytes: 1024 * 1024 * 1024 },
  async createUploadAccess({ key }) { return { key, url: `https://object-facility.invalid/${key}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'PUT', body: { kind: 'raw' } } },
  async createDownloadAccess({ key }) { return { key, url: `https://object-facility.invalid/${key}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'GET' } },
  async stat() { return { found: false } },
  async delete() { throw new Error('objectStorage.delete must never be called by agent-resources-server') },
}
const manifestOf = (bundle: ResourcePackage): PublishManifest => {
  const serialized = JSON.stringify(bundle)
  const packageSha = sha256(serialized)
  return { definition: bundle.definition, files: bundle.files.map(({ path, sha256, executable }) => ({ path, sha256, ...(executable ? { executable } : {}) })), dependencies: bundle.dependencies, objectKey: packageObjectKey(packageSha), packageSha256: packageSha, packageBytes: Buffer.byteLength(serialized) }
}

const resource = (category: SharedConfigurationResource['category'], toolType: string, name: string, format: string, content: string): SharedConfigurationResource => ({ id: randomUUID(), revision: 'local', category, name, toolType, payload: { kind: 'native', format, content } })

caseTest('packed Agent resources service loads in standalone ESM without workspace dependencies or ambient require', {
  category: 'harness', reason: 'The production artifact is imported by a fresh ESM Node process with filesystem access restricted to the artifact directory, then installed and restored in a real Business Host with an isolated database. This executes bundled CommonJS builtin requires that source tests and successful builds miss.', timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-service-esm-'))
  try {
    const artifactPath = join(root, 'artifact.json')
    await packAgentResourcesService('1.0.0', artifactPath)
    const artifact = JSON.parse(await readFile(artifactPath, 'utf8')) as { entry: string; files: Record<string, string> }
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
    await Promise.all(Object.entries(artifact.files).map(([name, content]) => writeFile(join(root, name), content)))
    const program = `import assert from 'node:assert/strict'; import { pathToFileURL } from 'node:url';
assert.equal(typeof require, 'undefined');
const plugin = await import(pathToFileURL(process.argv[1]).href);
assert.equal(plugin.version, '1.0.0'); assert.equal(typeof plugin.default, 'function');
console.log('standalone-service-loaded');`
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^NODE_(OPTIONS|PATH)$/i.test(name)))
    const result = await promisify(execFile)(process.execPath, ['--permission', `--allow-fs-read=${root}`, '--input-type=module', '-e', program, join(root, artifact.entry)], { cwd: root, env, windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024 })
    assert.equal(result.stdout.trim(), 'standalone-service-loaded')
    const pg = testPgOptions(), database = 'resource_esm_' + randomUUID().replaceAll('-', '')
    const admin = new Pool({ connectionString: pg.url, max: 1 })
    let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined, databaseCreated = false
    try {
      await admin.query(`CREATE DATABASE "${database}"`); databaseCreated = true
      const url = new URL(pg.url); url.pathname = '/' + database
      const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
      const options = { dataDir: join(root, 'host'), token: 'isolated-management', callToken: 'isolated-service', publicKey: keys.publicKey, pg: { url: url.href, maxConnections: 2 }, objectStorage: {
        schemaVersion: 1 as const, stores: { local: { provider: 'fs' as const, root: join(root, 'objects'), basePrefix: 'plugins/' } }, bindings: {
          'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'] as Array<'upload' | 'download' | 'stat' | 'delete'>, maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
          'agent-resources-server': { store: 'local', permissions: ['upload', 'download', 'stat'] as Array<'upload' | 'download' | 'stat'>, maxUploadBytes: 268435456, maxAccessTtlSeconds: 300 },
        },
      } }
      app = await createBusinessHost(options)
      for (const [id, version, pack] of [['account-access-server', '3.1.4', packAccountService], ['team-groups-server', '2.0.4', packTeamGroupsService], ['agent-resources-server', '1.0.0', packAgentResourcesService]] as const) {
        const path = join(root, id + '.json'); await pack(version, path)
        const bytes = await readFile(path), manifest = JSON.parse(bytes.toString('utf8'))
        const digest = artifactSha256(bytes)
        const release = { componentId: id, version, dependencies: manifest.dependencies, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: manifest.hostApi, sha256: digest, signature: signRelease(keys.privateKey, id, version, digest) }
        const response: Response = await fetch(app.url + '/components/apply', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-management' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
        assert.equal(response.status, 200, await response.text())
      }
      const verifyLoaded = async () => {
        const response = await fetch(app!.url + '/components', { headers: { authorization: 'Bearer isolated-management' } })
        assert.equal(response.status, 200)
        const components = await response.json() as Array<{ id: string; health: string; version: string }>
        const component = components.find(item => item.id === 'agent-resources-server')
        assert.ok(component)
        assert.equal(component.health, 'healthy')
        assert.equal(component.version, '1.0.0')
      }
      await verifyLoaded()
      await app.close(); app = undefined
      app = await createBusinessHost(options)
      await verifyLoaded()
    } finally {
      try { await app?.close() } finally {
        try { if (databaseCreated) await admin.query(`DROP DATABASE "${database}"`) } finally { await admin.end() }
      }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode Model projection extracts API key and rejects credential-bearing service addresses', { category: 'unit', reason: 'Pure native configuration projection and validation against fixed inputs.' }, async () => {
  const source = resource('model', 'icode', 'Shared', 'yaml', 'id: shared\nname: Shared\nprovider: openai\nmodel_id: gpt-4\napi_key: local-secret\nbase_url: https://api.example.test/v1\n')
  const bundle = await preparePackage(source)
  assert.equal(JSON.stringify(bundle).includes('local-secret'), false)
  assert.match((bundle.definition.payload as { content: string }).content, /\$\{credential:MODEL_API_KEY\}/)
  assert.equal(checkedPackage(bundle).definition.category, 'model')
  await assert.rejects(preparePackage(resource('model', 'icode', 'Shared', 'yaml', 'id: shared\nname: Shared\nprovider: openai\nmodel_id: gpt-4\nbase_url: https://api.example.test/?token=secret\n')), /凭据或查询/)
})

for (const format of ['yaml', 'json'] as const) caseTest(`iCode ${format} model publication excludes only reviewed local annotations and leaves the source intact`, { category: 'unit', reason: 'Fixed independent model values prove local preservation, selective exclusion, secret references, native equivalent scalars and server/receiver agreement.' }, async () => {
  const profile = { id: '123456789e12', name: 'Shared', provider: 'openai', model_id: 'example', api_key: 'private-model-key', max_context_tokens: 100000, vision: true, stream: null, thinking_block_binding: false, metadata: { private_note: 'private-annotation', nested: { token: 'annotation-secret' } }, verify_ssl: false, bypass_proxy: true, http_headers: '{"Authorization":"header-secret"}', chat_options: '{"reasoning_effort":"high","extra_headers":{"api-key":"option-secret"}}' }
  const source = resource('model', 'icode', 'Shared', format, format === 'json' ? JSON.stringify(profile) : 'id: 123456789e12\n' + dump(Object.fromEntries(Object.entries(profile).filter(([key]) => key !== 'id'))))
  const snapshot = structuredClone(source)
  const { bundle, omittedFields } = await preparePublicationPackage(source)
  assert.deepEqual(omittedFields, ['metadata', 'verify_ssl', 'bypass_proxy', 'http_headers', 'chat_options'])
  assert.deepEqual(source, snapshot)
  assert.equal(bundle.definition.payload.kind, 'native')
  if (bundle.definition.payload.kind !== 'native') throw new Error('Native expected')
  assert.equal(bundle.definition.payload.format, 'yaml')
  assert.deepEqual(parseModel(bundle.definition.payload.content), { id: '123456789e12', name: 'Shared', provider: 'openai', model_id: 'example', api_key: '${credential:MODEL_API_KEY}', max_context_tokens: 100000, vision: true, stream: true, thinking_block_binding: 'off' })
  assert.deepEqual(Object.keys(parseModel(bundle.definition.payload.content)), ['id', 'name', 'provider', 'model_id', 'api_key', 'thinking_block_binding', 'max_context_tokens', 'stream', 'vision'])
  const reordered = await preparePublicationPackage(resource('model', 'icode', 'Shared', 'yaml', 'id: shared\nvision: true\nmodel_id: example\nname: Shared\nhttp_read_timeout: 450\nprovider: openai\n'))
  assert.deepEqual(Object.keys(parseModel((reordered.bundle.definition.payload as { content: string }).content)), ['id', 'name', 'provider', 'model_id', 'http_read_timeout', 'vision'])
  for (const secret of ['private-model-key', 'private-annotation', 'annotation-secret', 'header-secret', 'reasoning_effort', 'option-secret']) assert.equal(JSON.stringify(bundle).includes(secret), false)
  assert.deepEqual(nativeTemplate(bundle.definition, 'verify'), bundle.definition)
  assert.deepEqual(checkedPublishManifest(manifestOf(bundle), 1024 * 1024).definition, bundle.definition)
  assert.deepEqual(checkedPackage(bundle), bundle)
  assert.deepEqual(await preparePackage({ ...source, payload: bundle.definition.payload }), bundle, 'a canonical package is stable when prepared again')
})

caseTest('native publication verification rejects local annotations and unsafe or unknown fields even when preparation is bypassed', { category: 'unit', reason: 'Direct package and manifest inputs exercise both server and receiver trust boundaries independently from the projection producer.' }, async () => {
  const base = { id: 'shared', name: 'Shared', provider: 'openai', model_id: 'example' }
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ metadata: {} }, /未验证字段 metadata/],
    [{ future_runtime_option: true }, /未验证字段 future_runtime_option/],
    [{ api_key: 'plaintext-secret' }, /凭据必须使用引用/],
    [{ verify_ssl: false }, /未开放共享.*verify_ssl/],
    [{ bypass_proxy: true }, /未开放共享.*bypass_proxy/],
    [{ http_headers: '{"Authorization":"secret"}' }, /未开放共享.*http_headers/],
    [{ chat_options: '{"metadata":{"tag":"runtime-option"}}' }, /未开放共享.*chat_options/],
    [{ max_context_tokens: '100000' }, /字段值类型/],
  ]
  for (const [extra, message] of cases) {
    const source = resource('model', 'icode', 'Shared', 'yaml', dump({ ...base, ...extra }))
    const bundle: ResourcePackage = { definition: { category: source.category, name: source.name, toolType: source.toolType, payload: source.payload as Extract<ResourcePackage['definition']['payload'], { kind: 'native' }> }, files: [], dependencies: [] }
    assert.throws(() => checkedPackage(bundle), message)
    assert.throws(() => checkedPublishManifest(manifestOf(bundle), 1024 * 1024), message)
    if (Object.hasOwn(extra, 'future_runtime_option') || Object.hasOwn(extra, 'max_context_tokens')) await assert.rejects(preparePackage({ ...source, payload: { kind: 'native', format: 'yaml', content: dump({ ...base, metadata: {}, bypass_proxy: true, chat_options: '{"reasoning_effort":"high"}', ...extra }) } }), message)
  }
})

caseTest('unshared model settings do not invalidate old default-only packages or hide invalid source identity', { category: 'unit', reason: 'Literal legacy bytes exercise package and manifest acceptance independently from new preparation. Source identity errors remain explicit even alongside settings that are intentionally excluded.' }, async () => {
  const content = "id: shared\nname: Shared\nmodel_id: example\nverify_ssl: true\nbypass_proxy: false\nhttp_headers: ''\nchat_options: ''\n"
  const source = resource('model', 'icode', 'Shared', 'yaml', content)
  const bundle: ResourcePackage = { definition: { category: source.category, name: source.name, toolType: source.toolType, payload: source.payload as Extract<ResourcePackage['definition']['payload'], { kind: 'native' }> }, files: [], dependencies: [] }
  assert.deepEqual(checkedPackage(bundle), bundle)
  assert.deepEqual(checkedPublishManifest(manifestOf(bundle), 1024 * 1024).definition, bundle.definition)
  const prepared = await preparePublicationPackage(source)
  assert.deepEqual(prepared.omittedFields, ['verify_ssl', 'bypass_proxy', 'http_headers', 'chat_options'])
  assert.deepEqual(prepared.bundle.definition.payload, { kind: 'native', format: 'yaml', content: 'id: shared\nname: Shared\nmodel_id: example\n' })
  for (const [patch, message] of [[{ name: 'Other' }, /名称必须与资源名称一致/], [{ id: '' }, /原生标识必须是非空字符串/], [{ id: 123 }, /原生标识必须是非空字符串/]] as const) {
    await assert.rejects(preparePackage({ ...source, payload: { kind: 'native', format: 'yaml', content: dump(Object.assign({ id: 'shared', name: 'Shared', model_id: 'example', bypass_proxy: true, chat_options: '{"reasoning_effort":"high"}' }, patch)) } }), message)
  }
})

caseTest('publication exclusion is scoped to reviewed template fields rather than removing unknown native semantics', { category: 'unit', reason: 'Each supported native template rejects a non-shareable extension without echoing its value; preparation and both trust boundaries keep the same allowlists.' }, async () => {
  const inputs = [
    resource('model', 'icode', 'Shared', 'yaml', 'id: shared\nname: Shared\nmodel_id: example\nchat_options: \'{"reasoning_effort":"high"}\'\nfuture_option: private-marker\n'),
    resource('model', 'codex', 'Shared', 'toml', 'model = "example"\n[model_providers.safe]\nname = "Safe"\nhttp_headers = "private-marker"\n'),
    resource('model', 'pi', 'Shared', 'json', '{"defaultModel":"example","providers":{"secret":"private-marker"}}'),
    resource('agent', 'icode', 'Shared', 'yaml', 'id: local\nname: Shared\ntools: {secret: private-marker}\n'),
    resource('plugin', 'opencode', 'Shared', 'json', '{"plugins":["@example/plugin@1.2.3"],"env":{"secret":"private-marker"}}'),
  ]
  for (const source of inputs) {
    const before = structuredClone(source)
    const error = (value: unknown) => value instanceof Error && /包含未验证字段/.test(value.message) && !value.message.includes('private-marker')
    await assert.rejects(preparePackage(source), error)
    const bundle: ResourcePackage = { definition: { category: source.category, name: source.name, toolType: source.toolType, payload: source.payload as Extract<ResourcePackage['definition']['payload'], { kind: 'native' }> }, files: [], dependencies: [] }
    assert.throws(() => checkedPackage(bundle), error)
    assert.throws(() => checkedPublishManifest(manifestOf(bundle), 1024 * 1024), error)
    assert.deepEqual(source, before)
  }
})

caseTest('Codex Provider empty optional environment key remains publishable without relaxing reference validation', { category: 'unit', reason: 'Teams creates Providers with an empty optional env_key. This fixed native document must pass preparation, server and receiver checks while malformed nonempty variable names still fail.' }, async () => {
  const source = resource('model', 'codex', 'Shared', 'toml', 'model = "example"\nmodel_provider = "safe"\n[model_providers.safe]\nname = "Safe"\nbase_url = "https://api.example.test"\nenv_key = ""\n')
  const before = structuredClone(source), bundle = await preparePackage(source)
  if (source.payload.kind !== 'native' || bundle.definition.payload.kind !== 'native') throw new Error('Native expected')
  assert.deepEqual(checkedPackage(bundle), bundle)
  assert.deepEqual(checkedPublishManifest(manifestOf(bundle), 1024 * 1024).definition, bundle.definition)
  assert.deepEqual(await preparePackage({ ...source, payload: bundle.definition.payload }), bundle)
  assert.deepEqual(source, before)
  for (const invalid of ['not a variable', 'private-marker&token', '1TOKEN']) {
    await assert.rejects(preparePackage({ ...source, payload: { ...source.payload, content: source.payload.content.replace('env_key = ""', `env_key = ${JSON.stringify(invalid)}`) } }), /凭据环境变量名称无效/)
  }
})

caseTest('native MCP extensions keep an explicit unsupported boundary until publication and application adaptation exist', { category: 'unit', reason: 'Native-only connections cannot be silently converted to generic MCP by dropping their identity, authentication or working-directory semantics.' }, async () => {
  for (const tool of ['icode', 'codex', 'opencode']) {
    const source = resource('mcp', tool, 'Extended MCP', 'json', JSON.stringify({ transport: 'stdio', command: 'node', args: ['server.mjs'], cwd: '/private/working-directory', oauth: { secret: 'private-marker' } }))
    const before = structuredClone(source)
    await assert.rejects(preparePackage(source), /原生类别尚无可验证的共享投影/)
    const bundle: ResourcePackage = { definition: { category: source.category, name: source.name, toolType: source.toolType, payload: source.payload as Extract<ResourcePackage['definition']['payload'], { kind: 'native' }> }, files: [], dependencies: [] }
    assert.throws(() => checkedPackage(bundle), /MCP 需要通用连接描述和对应的程序包/)
    assert.throws(() => checkedPublishManifest(manifestOf(bundle), 1024 * 1024), /MCP 需要通用连接描述和对应的程序包/)
    assert.deepEqual(source, before)
  }
})

caseTest('existing canonical model bytes and model identity remain unchanged by publication policy', { category: 'unit', reason: 'Literal canonical bytes protect existing package digests rather than deriving the expected serialization from the implementation.' }, async () => {
  const content = 'id: shared\nname: Shared\nprovider: openai\nmodel_id: example\napi_key: ${credential:MODEL_API_KEY}\nvision: true\n'
  const source = resource('model', 'icode', 'Shared', 'yaml', content)
  const { bundle, omittedFields } = await preparePublicationPackage(source)
  assert.equal(bundle.definition.payload.kind === 'native' && bundle.definition.payload.content, content)
  assert.deepEqual(omittedFields, [])
  assert.equal(parseModel(content).id, 'shared', 'model id is runtime identity, unlike Agent instance id')
})

caseTest('adding native model vocabulary does not implicitly authorize publication of a new runtime field', { category: 'unit', reason: 'A controlled vocabulary extension proves that local model support and publication permission remain independent review boundaries.' }, async () => {
  const nativeFields = modelFields as string[]
  nativeFields.push('future_runtime_option')
  try {
    await assert.rejects(preparePackage(resource('model', 'icode', 'Shared', 'yaml', 'id: shared\nname: Shared\nmodel_id: example\nfuture_runtime_option: private-option\n')), /未验证字段 future_runtime_option/)
  } finally { nativeFields.pop() }
})

caseTest('publication preparation validates exclusion reports without putting them into the package contract', { category: 'unit', reason: '发布预览允许省略排除字段报告，拒绝格式错误的报告和缺少预览元数据的整包回复。' }, () => {
  const reply = { state: 'content', source: { id: 'local' }, target: { kind: 'new', owner: { kind: 'personal', subject: 'user' }, visibility: { kind: 'private' } }, sourceFingerprint: 'a'.repeat(64), identity: { contractVersion: 1, subject: 'user', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, review: { definition: { category: 'mcp', name: 'demo', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/' } }, files: [], dependencies: [] }, packageSha256: 'b'.repeat(64), needsCopy: false, comparison: { state: 'no-version' } }
  assert.equal(checkedPublishPreparation(reply).state, 'content')
  assert.throws(() => checkedPublishPreparation({ ...reply, review: undefined, bundle: reply.review }), /必要业务事实/)
  for (const target of [undefined, { kind: 'existing', id: 'only-id' }, { ...reply.target, visibility: { kind: 'group' } }]) {
    assert.throws(() => checkedPublishPreparation({ ...reply, target }), /必要业务事实/)
  }
  assert.equal(checkedPublishPreparation({ ...reply, omittedFields: ['metadata'] }).state, 'content')
  for (const omittedFields of [[], 'metadata', [1], ['metadata', 'metadata'], [''], ['metadata\nsecret']]) assert.throws(() => checkedPublishPreparation({ ...reply, omittedFields }), /必要业务事实/)
})

caseTest('native templates keep only supported Agent, Model and Agent Plugin fields', { category: 'unit', reason: 'Pure native configuration projection and validation against fixed inputs.' }, async () => {
  const values = [
    resource('model', 'codex', 'Default model', 'toml', 'model = "gpt-4"\n[model_providers.safe]\nbase_url = "https://api.example.test"\nenv_key = "SAFE_TOKEN"\n'),
    resource('model', 'pi', 'Default model', 'json', '{"defaultProvider":"openai","defaultModel":"gpt-4"}'),
    resource('agent', 'icode', 'Code', 'yaml', 'id: builtin-code\nname: Code\ndescription: Shared role\ninstructions: Review code\n'),
    resource('plugin', 'opencode', 'Plugins', 'jsonc', '{"plugins":["@example/agent-plugin@1.2.3"]}'),
  ]
  for (const value of values) {
    const bundle = await preparePackage(value)
    assert.equal(checkedPackage(bundle).definition.category, value.category)
    assert.equal(bundle.files.length, 0)
    assert.deepEqual(nativeTemplate(bundle.definition, 'verify'), bundle.definition)
    assert.deepEqual(await preparePackage({ ...value, payload: bundle.definition.payload as SharedConfigurationResource['payload'] }), bundle)
  }
  const agent = await preparePackage(values[2]); assert.equal((agent.definition.payload as {content:string}).content.includes('builtin-code'), false)
  await assert.rejects(preparePackage(resource('agent', 'icode', 'Code', 'yaml', 'name: Code\nskills:\n  paths: [/home/user/skill]\n')), /未验证字段/)
  await assert.rejects(preparePackage(resource('plugin', 'opencode', 'Plugins', 'jsonc', '{"plugins":["file:/home/user/plugin.js"]}')), /固定版本/)
  await assert.rejects(preparePackage(resource('hook', 'icode', 'hooks.yaml', 'yaml', 'version: 1\nhooks:\n  - id: bad\n    event: before_tool_call\n    run: {type: shell, shell: "echo secret"}\n')), /Hook 不属于共享资源类型/)
})

caseTest('native Hook configuration remains editable without a sharing projection', { category: 'unit', reason: 'Existing native Hook edit contracts remain available when Hook sharing is disabled.' }, () => {
  const target = 'version: 1\nsettings:\n  timeout: 5\nhooks:\n  - id: keep\n    event: session_start\n    run: {type: command, argv: [echo, safe]}\n'
  const incoming = parseIcodeHooks('version: 1\nhooks:\n  - id: audit\n    event: before_tool_call\n    run: {type: command, argv: [audit-tool, local-value]}\n', 'yaml').hooks[0]
  const merged = patchIcodeHook(target, 'yaml', null, incoming)
  assert.deepEqual(parseIcodeHooks(merged, 'yaml').hooks.map(item => item.id), ['keep', 'audit'])
  assert.equal(parseIcodeHooks(merged, 'yaml').settings?.timeout, 5)
  assert.match(merged, /local-value/)
})

caseTest('Service version metadata records native credential references without storing source tokens', { category: 'unit', reason: 'Pure native configuration projection and validation against fixed inputs.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-native-publication-'))
  try {
    const bundle = await preparePackage(resource('model', 'icode', 'Shared', 'yaml', 'id: shared\nname: Shared\nprovider: openai\nmodel_id: gpt-4\napi_key: local-secret\n'))
    const manifest = manifestOf(bundle)
    const present: PluginObjectStorage = { ...objectStorage, async stat({ key }) { return key === manifest.objectKey ? { found: true, sizeBytes: manifest.packageBytes, changeTag: manifest.packageSha256, contentType: 'application/json' } : { found: false } } }
    const store = resourcePublicationStore(root, present)
    const item: PublishedResource = { id: randomUUID(), owner: { kind: 'personal', subject: randomUUID() }, visibility: { kind: 'private' }, name: 'Shared', category: 'model', toolType: 'icode', status: 'draft', versions: [], createdAt: new Date().toISOString() }
    await store.update(data => { data.resources.push(item) })
    const published = await store.publish({ id: item.id, ownerKey: publicationOwnerKey(item.owner), scopeKey: publicationScopeKey(item.visibility) }, '1.0.0', manifest, undefined, item.owner.kind === 'personal' ? item.owner.subject : 'unknown')
    assert.deepEqual(published.versions[0].credentialRefs, ['MODEL_API_KEY'])
    assert.equal(published.versions[0].objectKey, manifest.objectKey)
    assert.equal(published.versions[0].publishedBy, item.owner.kind === 'personal' ? item.owner.subject : 'unknown')
    assert.equal(JSON.stringify(await store.read()).includes('local-secret'), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})
