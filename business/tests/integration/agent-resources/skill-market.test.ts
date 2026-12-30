// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import type { ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedPackage } from '../../../domain/agent-resources/src/shared/validation.js'
import { mapSkillPackage, embeddedSkillArtifact } from '../../../domain/skill-market/src/client/map.js'
import { downloadSkillArtifact } from '../../../domain/skill-market/src/client/upstream.js'
import { unzipEntries } from '../../../domain/skill-market/src/client/zip.js'

;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'

interface PluginService { call(input: unknown, call?: (pluginId: string, input: unknown) => Promise<unknown>): Promise<any> }
interface PluginCall { pluginId: string; input: any }

function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8)
    local.writeUInt32LE(0, 14); local.writeUInt32LE(entry.data.length, 18); local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, entry.data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10)
    central.writeUInt32LE(0, 16); central.writeUInt32LE(entry.data.length, 20); central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + entry.data.length
  }
  const centralBytes = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBytes, end])
}

const skillMd = (name: string) => Buffer.from(`---\nname: ${name}\ndescription: seeded skill\n---\n\nbody text\n`, 'utf8')
const seededZip = () => buildZip([
  { name: 'SKILL.md', data: skillMd('review-skill') },
  { name: 'scripts/run.sh', data: Buffer.from('#!/bin/sh\necho run\n', 'utf8') },
])

const oversizeEntryZip = () => {
  const archive = buildZip([{ name: 'SKILL.md', data: Buffer.from('x') }])
  const centralOffset = 30 + Buffer.byteLength('SKILL.md') + 1
  const over = 101 * 1024 * 1024
  archive.writeUInt32LE(over, centralOffset + 20)
  archive.writeUInt32LE(over, centralOffset + 24)
  return archive
}

async function mockMarket(initial: Record<string, { status?: number; body: unknown } | { bytes: Buffer }> = {}): Promise<{ server: Server; url: (path: string) => string; routes: Record<string, { status?: number; body: unknown } | { bytes: Buffer }>; close(): Promise<void> }> {
  const routes = initial
  const server = createServer((request, response) => {
    const target = routes[request.url ?? ''] ?? { status: 404, body: { code: 404, message: `no route for ${request.url}` } }
    if ('bytes' in target) { response.writeHead(200, { 'content-type': 'application/zip' }); response.end(target.bytes); return }
    response.writeHead(target.status ?? 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(target.body))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { server, routes, url: path => `http://127.0.0.1:${port}${path}`, close: () => new Promise(resolve => server.close(() => resolve(undefined))) }
}

async function skillMarketPlugin(market: { url: (path: string) => string }, handlerOverride?: (pluginId: string, input: any) => Promise<unknown>) {
  const { default: skillMarket } = await import('../../../domain/skill-market/src/client/index.js')
  let service!: PluginService
  const ctx = { provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
  await skillMarket(ctx, { dataDir: '' })
  const calls: PluginCall[] = []
  const defaultHandler = async (_pluginId: string, input: any) => {
    if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'authenticated' }] }
    if (input.action === 'invoke') {
      const { path, method, body } = input.request as { path: string; method?: string; body?: unknown }
      const response = await fetch(market.url(path), { method: method ?? 'GET', ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) })
      return { status: response.status, body: await response.json() }
    }
    if (input.action === 'login') return { state: { status: 'authenticated' } }
    throw new Error(`unexpected auth-management call: ${input.action}`)
  }
  const handler = handlerOverride ?? defaultHandler
  const call = (input: unknown) => service.call(input, async (pluginId, input) => {
    calls.push({ pluginId, input: input as any })
    return handler(pluginId, input as any)
  })
  return { calls, call }
}

const entry = { id: '1234567890123456', skillId: 'mock-skill-review', name: 'Review Skill', publisher: 'platform', latestDescription: 'Review pull requests', latestVersion: '0.1.0', updateTime: '2026-06-01T11:00:00+08:00' }
const detail = { skillId: 'mock-skill-review', name: 'Review Skill', version: '0.1.0', latestVersion: '0.1.0', description: 'Review pull requests' }

caseTest('skill market.list maps latest* records, forwards pagination and reports states explicitly', { category: 'unit', reason: 'Mocked auth-management invoke verifies the skills query endpoint, latest* field mapping and provider states.' }, async () => {
  const market = await mockMarket({ '/api/mcpService/external/skills/v2/query': { body: { code: 0, data: { data: [entry], total: 2 } } } })
  try {
    const { calls, call } = await skillMarketPlugin(market)
    const listed = await call({ action: 'market.list' })
    assert.equal(listed.state, 'ok')
    assert.deepEqual(listed.items, [{ id: '1234567890123456', skillId: 'mock-skill-review', name: 'Review Skill', description: 'Review pull requests', version: '0.1.0', publisher: 'platform', updatedAt: '2026-06-01T11:00:00+08:00' }])
    assert.equal(listed.total, 2)
    const searched = await call({ action: 'market.list', keyword: 'review', page: 2, pageSize: 5 })
    assert.equal(searched.state, 'ok')
    const invokes = calls.filter(item => item.input.action === 'invoke')
    assert.equal(invokes[0]!.input.sourceKey, 'mcp-market')
    assert.equal(invokes[0]!.input.request.path, '/api/mcpService/external/skills/v2/query')
    assert.equal(invokes[0]!.input.request.method, 'POST')
    assert.deepEqual(invokes[0]!.input.request.body, { pageNum: 1, pageSize: 12 })
    assert.deepEqual(invokes[1]!.input.request.body, { pageNum: 2, pageSize: 5, keyword: 'review' }, 'keyword must pass through as the upstream keyword field')
  } finally { await market.close() }
  {
    const { call } = await skillMarketPlugin({ url: () => { throw new Error('unused') } }, async (_pluginId, input) => {
      if (input.action === 'list') return { providers: [] }
      throw new Error('unexpected call')
    })
    assert.deepEqual(await call({ action: 'market.list' }), { state: 'not-configured', message: '管理员尚未配置企业市场认证源' })
  }
  {
    const { call } = await skillMarketPlugin({ url: () => { throw new Error('unused') } }, async (_pluginId, input) => {
      if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'anonymous' }] }
      throw new Error('unexpected call')
    })
    assert.equal((await call({ action: 'market.list' })).state, 'unauthenticated')
  }
  {
    const market = await mockMarket({ '/api/mcpService/external/skills/v2/query': { body: { code: 0, data: { data: [entry], total: 2 } } } })
    try {
      const { calls, call } = await skillMarketPlugin(market, async (_pluginId, input) => {
        if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'expired' }] }
        if (input.action === 'refresh') return { state: { status: 'authenticated' } }
        if (input.action === 'invoke') {
          const { path, method, body } = input.request as { path: string; method?: string; body?: unknown }
          const response = await fetch(market.url(path), { method: method ?? 'GET', ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) })
          return { status: response.status, body: await response.json() }
        }
        throw new Error('unexpected call')
      })
      const listed = await call({ action: 'market.list' })
      assert.equal(listed.state, 'ok')
      const refresh = calls.findIndex(item => item.input.action === 'refresh')
      const invoke = calls.findIndex(item => item.input.action === 'invoke')
      assert.ok(refresh >= 0 && invoke > refresh, 'an expired session must attempt one refresh before invoking the upstream')
    } finally { await market.close() }
  }
  {
    const { calls, call } = await skillMarketPlugin({ url: () => { throw new Error('unused') } }, async (_pluginId, input) => {
      if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'expired' }] }
      if (input.action === 'refresh') throw new Error('api-token refresh requires the credentials from this session; login again')
      throw new Error('unexpected call')
    })
    const result = await call({ action: 'market.list' })
    assert.equal(result.state, 'unauthenticated')
    assert.match(result.message, /登录/)
    assert.ok(!calls.some(entry => entry.input.action === 'invoke'), 'a failed refresh must not reach the upstream')
  }
})

caseTest('package.fetch resolves the artifact through the link endpoint and maps a valid zip into a skill package', { category: 'unit', reason: 'A loopback mock market serves detail, link and zip bytes end to end through the guarded downloader.' }, async () => {
  const market = await mockMarket()
  try {
    const port = (market.server.address() as AddressInfo).port
    Object.assign(market.routes, {
      '/api/mcpService/external/skills/v1/get?skillId=mock-skill-review': { body: { code: 0, data: detail } },
      '/api/mcpService/external/skills/link/v1/get?skillId=mock-skill-review&version=0.1.0': { body: { code: 0, data: { downloadUrl: `http://127.0.0.1:${port}/artifact.zip` } } },
      '/artifact.zip': { bytes: seededZip() },
    })
    const { call } = await skillMarketPlugin(market)
    const fetched = await call({ action: 'package.fetch', id: 'mock-skill-review' })
    assert.equal(fetched.version, '0.1.0')
    const bundle = fetched.bundle as ResourcePackage
    assert.equal(bundle.definition.category, 'skill')
    assert.equal(bundle.definition.name, 'review-skill', 'the definition name comes from the SKILL.md frontmatter, not the market display name')
    assert.equal((bundle.definition.payload as { content: string }).content, skillMd('review-skill').toString('utf8'))
    assert.deepEqual(bundle.files.map(file => file.path).sort(), ['SKILL.md', 'scripts/run.sh'])
    assert.equal(checkedPackage(bundle).definition.name, 'review-skill', 'the mapped package must pass default checkedPackage without trustedContent')
  } finally { await market.close() }
})

caseTest('package.fetch accepts the embedded artifactBody form without the link endpoint', { category: 'unit', reason: 'The chrys-compatible artifactBody detail form must resolve without any download call.' }, async () => {
  const embedded = { ...detail, artifactBody: seededZip().toString('base64') }
  const market = await mockMarket({
    [`/api/mcpService/external/skills/v1/get?skillId=mock-skill-review`]: { body: { code: 0, data: embedded } },
  })
  try {
    const { calls, call } = await skillMarketPlugin(market)
    const fetched = await call({ action: 'package.fetch', id: 'mock-skill-review' })
    assert.equal((fetched.bundle as ResourcePackage).definition.name, 'review-skill')
    assert.ok(!calls.some(item => item.input.action === 'invoke' && String(item.input.request.path).includes('link/')), 'the embedded body must not hit the link endpoint')
  } finally { await market.close() }
  assert.equal(embeddedSkillArtifact(embedded)?.kind, 'body')
})

caseTest('download and mapping guardrails reject unsafe urls, oversize artifacts, non-zip bytes and skill-less zips', { category: 'unit', reason: 'Red-line regressions for the guarded downloader and the skill package mapping.' }, async () => {
  await assert.rejects(downloadSkillArtifact('http://192.0.2.1/artifact.zip'), /https/)
  await assert.rejects(downloadSkillArtifact('http://192.0.2.1/a.zip?token=1'), /https/)
  await assert.rejects(downloadSkillArtifact('https://user:pw@example.test/a.zip'), /https/)
  {
    const market = await mockMarket({ '/signed.zip?AWSAccessKeyId=k&Expires=1&Signature=s': { bytes: seededZip() }, '/big.zip': { bytes: Buffer.alloc(64, 1) } })
    try {
      const presigned = await downloadSkillArtifact(market.url('/signed.zip?AWSAccessKeyId=k&Expires=1&Signature=s'), { timeoutMs: 5_000 })
      assert.ok(presigned.length > 0)
      await assert.rejects(downloadSkillArtifact(market.url('/big.zip'), { limitBytes: 8, timeoutMs: 5_000 }), /大小限制/)
      await assert.rejects(downloadSkillArtifact(market.url('/missing'), { timeoutMs: 5_000 }))
    } finally { await market.close() }
  }
  {
    const market = await mockMarket({ '/notazip': { bytes: Buffer.from('plain text') } })
    try { await assert.rejects(downloadSkillArtifact(market.url('/notazip'), { timeoutMs: 5_000 }), /zip/) } finally { await market.close() }
  }
  assert.throws(() => mapSkillPackage(detail, buildZip([{ name: 'README.md', data: Buffer.from('no skill') }])), /SKILL\.md/)
  assert.throws(() => mapSkillPackage(detail, buildZip([{ name: 'SKILL.md', data: Buffer.from('no frontmatter') }])), /元数据/)
  assert.throws(() => mapSkillPackage(detail, Buffer.from('not a zip at all')), /zip/)
  assert.deepEqual(unzipEntries(seededZip()).map(item => item.path), ['SKILL.md', 'scripts/run.sh'])
  {
    const big = unzipEntries(buildZip([{ name: 'SKILL.md', data: Buffer.alloc(17 * 1024 * 1024, 0) }]))
    assert.equal(big.length, 1)
    assert.equal(big[0]!.path, 'SKILL.md')
    assert.equal(big[0]!.content.length, 17 * 1024 * 1024)
    assert.throws(() => unzipEntries(oversizeEntryZip()), /zip 条目超过大小限制/)
  }
  {
    const nestedZip = buildZip([
      { name: 'mock-skill-review/SKILL.md', data: skillMd('review-skill') },
      { name: 'mock-skill-review/scripts/run.sh', data: Buffer.from('#!/bin/sh\necho run\n', 'utf8') },
    ])
    const pack = mapSkillPackage(detail, nestedZip)
    assert.equal(pack.bundle.definition.name, 'review-skill', 'a single top-level directory with SKILL.md is stripped before mapping (real market convention, spec §6)')
    assert.deepEqual(pack.bundle.files.map(file => file.path).sort(), ['SKILL.md', 'scripts/run.sh'])
    assert.equal(checkedPackage(pack.bundle).definition.name, 'review-skill')
  }
  assert.throws(() => mapSkillPackage(detail, buildZip([
    { name: 'mock-skill-review/SKILL.md', data: skillMd('review-skill') },
    { name: 'other/README.md', data: Buffer.from('x') },
  ])), /多个顶层目录/)
  assert.throws(() => mapSkillPackage(detail, buildZip([
    { name: 'mock-skill-review/SKILL.md', data: skillMd('review-skill') },
    { name: 'mock-skill-review/../escape.sh', data: Buffer.from('x') },
  ])), /非法路径/)
  assert.throws(() => mapSkillPackage(detail, buildZip([{ name: '/etc/SKILL.md', data: skillMd('x') }])), /非法路径/)
  {
    const pack = mapSkillPackage(detail, buildZip([
      { name: 'SKILL.md', data: skillMd('review-skill') },
      { name: 'scripts/review_support/__init__.py', data: Buffer.from('', 'utf8') },
    ]))
    assert.deepEqual(pack.bundle.files.map(file => file.path).sort(), ['SKILL.md', 'scripts/review_support/__init__.py'])
    assert.equal(checkedPackage(pack.bundle).definition.name, 'review-skill', 'underscore-leading __init__.py passes the portable path check')
  }
  const dotFiles = checkedPackage(mapSkillPackage(detail, buildZip([
    { name: 'SKILL.md', data: skillMd('review-skill') },
    { name: '.gitignore', data: Buffer.from('node_modules\n', 'utf8') },
    { name: 'examples/.env.local', data: Buffer.from('MODE=demo\n', 'utf8') },
  ])).bundle)
  assert.deepEqual(dotFiles.files.map(file => file.path).sort(), ['.gitignore', 'SKILL.md', 'examples/.env.local'])
  for (const name of ['.git/config', 'scripts/.hidden/run.py', '.teams-resource.json', 'tools/.teams-builtin-skill.json', '.teams-install.lock']) {
    assert.throws(() => checkedPackage(mapSkillPackage(detail, buildZip([
      { name: 'SKILL.md', data: skillMd('review-skill') },
      { name, data: Buffer.from('x', 'utf8') },
    ])).bundle), /资源包路径或摘要无效/, name)
  }
  assert.throws(() => checkedPackage(mapSkillPackage(detail, buildZip([
    { name: 'SKILL.md', data: skillMd('review-skill') },
    { name: 'CON', data: Buffer.from('x', 'utf8') },
  ])).bundle), /资源包路径或摘要无效/, 'Windows reserved names stay rejected after the underscore relaxation')
})

caseTest('market.entry resolves each same-skillId entry by record id without cross-version bleed', { category: 'unit', reason: 'Two market records sharing one skillId but different ids/versions must each return its own latestVersion via record.id matching (spec S8); the check-update path must not bleed to the other record.' }, async () => {
  const entryA = { ...entry, id: '7000000000000000001', latestVersion: '1.4.1' }
  const entryB = { ...entry, id: '7000000000000000002', latestVersion: '2.0.0' }
  const market = await mockMarket({ '/api/mcpService/external/skills/v2/query': { body: { code: 0, data: { data: [entryA, entryB], total: 2 } } } })
  try {
    const { call } = await skillMarketPlugin(market)
    assert.equal((await call({ action: 'market.entry', id: '7000000000000000001', skillId: 'mock-skill-review' })).version, '1.4.1', 'entry A resolves its own latestVersion, not the shared skillId global latest')
    assert.equal((await call({ action: 'market.entry', id: '7000000000000000002', skillId: 'mock-skill-review' })).version, '2.0.0', 'entry B resolves its own latestVersion')
    await assert.rejects(call({ action: 'market.entry', id: '9999999999999999', skillId: 'mock-skill-review' }), /已下架/, 'a delisted record id is reported explicitly, not silently')
  } finally { await market.close() }
})

caseTest('resource.subscribe installs a skill market package with source skill-market and default validation', { category: 'unit', reason: 'Mocked skill-market/account-access calls isolate the kind-routed subscription orchestration and local persistence.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-skill-subscribe-'))
  try {
    const dataDir = join(root, 'agent-resources', 'data')
    const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
    let service!: PluginService
    const carrier = observedTestContext('resource-subscription')
    t.after(() => carrier.context.fiber.dispose())
    const ctx = { observe: carrier.context.observe, effect() {}, provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
    await agentResources(ctx, { dataDir })
    const zip = seededZip()
    const bundle: ResourcePackage = mapSkillPackage(detail, zip).bundle
    const calls: PluginCall[] = []
    const callPlugin = async (pluginId: string, input: any) => {
      calls.push({ pluginId, input })
      if (pluginId === 'skill-market' && input.action === 'package.fetch') return { bundle, version: '0.1.0' }
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      if (pluginId === 'account-access' && input.action === 'invoke-bound' && input.input?.action === 'acquisition.record') return {}
      if (pluginId === 'account-access' && input.action === 'status') return { account: { userId: 'user-1', username: 'alice' } }
      throw new Error(`unexpected plugin call: ${pluginId} ${input.action}`)
    }
    const subscribed = await service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: '1234567890123456', skillId: 'mock-skill-review' }, callPlugin)
    assert.equal(subscribed.state, 'ok')
    const listed = await service.call({ action: 'local.list' })
    const resource = listed.catalog.resources.find((item: { name: string }) => item.name === 'review-skill')
    assert.ok(resource, 'the subscribed skill must appear in the local catalog')
    assert.equal(resource.category, 'skill')
    const recorded = JSON.parse(await readFile(join(dataDir, 'subscriptions.json'), 'utf8')) as Array<Record<string, unknown>>
    const directory = (resource.payload as { directory: string }).directory
    assert.match(relative(join(dataDir, 'packages', recorded[0]!.publicationId as string, '.cards'), directory).replaceAll('\\', '/'), /^[0-9a-f-]{36}\/0\.1\.0$/)
    assert.equal(JSON.parse(await readFile(directory + '.manifest.json', 'utf8')).resourceId, resource.id)
    const installed = join((resource.payload as { directory: string }).directory, 'scripts', 'run.sh')
    assert.equal(await readFile(installed, 'utf8'), '#!/bin/sh\necho run\n', 'zip members must be written into the managed package directory')
    assert.equal(recorded[0]!.source, 'skill-market')
    assert.equal(recorded[0]!.remoteId, '1234567890123456')
    assert.equal(recorded[0]!.skillId, 'mock-skill-review')
    const again = await service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: '1234567890123456', skillId: 'mock-skill-review' }, callPlugin)
    assert.equal(again.localId, subscribed.localId, 'resubscribing the same version must reuse the local resource')
    const updated = await service.call({ action: 'resource.check-update', localId: subscribed.localId }, async (pluginId: string, input: any) => {
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      assert.equal(pluginId, 'skill-market', 'a skill-market subscription must query the skill-market plugin')
      assert.equal(input.action, 'market.entry', 'check-update resolves latestVersion via market.entry keyed by record id, not package.fetch')
      assert.equal(input.id, '1234567890123456', 'the record id (remoteId) is the association key')
      assert.equal(input.skillId, 'mock-skill-review', 'skillId is forwarded as the keyword fetch key')
      return { version: '0.2.0' }
    })
    assert.equal(updated.state, 'available')
    assert.equal(updated.recordedVersion, '0.1.0')
    assert.deepEqual(updated.next, { action: 'resource.subscribe', kind: 'skill', remoteId: '1234567890123456', skillId: 'mock-skill-review', version: '0.2.0', updateBasis: { localId: subscribed.localId, sourceKey: JSON.stringify(['skill-market', '1234567890123456', 'mock-skill-review', recorded[0]!.publicationId]), recordedVersion: '0.1.0', targetVersion: '0.2.0' } })
    await assert.rejects(service.call(updated.next, async (pluginId: string, input: any) => {
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      if (pluginId === 'skill-market' && input.action === 'package.fetch') return { bundle, version: 'wrong-target' }
      throw new Error('unexpected call after wrong target')
    }), /市场返回版本与请求目标不符/)
    await assert.rejects(service.call({ action: 'resource.check-update', localId: subscribed.localId }, async (pluginId, input: any) => pluginId === 'account-access' && input.action === 'request-identity' ? {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)} : ({ version: '' })), /市场返回的版本无效/)
    const acquisitionFile = join(dataDir, 'acquired.json'), acquisitionText = await readFile(acquisitionFile, 'utf8')
    for (const records of [[], JSON.parse(acquisitionText).map((item: any) => ({ ...item, version: 'changed' }))]) {
      await writeFile(acquisitionFile, JSON.stringify(records))
      const page = await service.call({ action: 'local.list' })
      const entry = page.cards[subscribed.localId].actions.checkUpdate
      assert.equal(entry.visible, true)
      assert.equal(entry.enabled, false)
      const blocked = await service.call({ action: 'resource.check-update', localId: subscribed.localId }, async () => { throw new Error('must not query a mismatched source') })
      assert.equal(blocked.state, 'blocked')
      assert.equal(blocked.message, entry.reason)
      await assert.rejects(service.call(updated.next, callPlugin), /市场订阅与获取记录不一致/)
    }
    await writeFile(acquisitionFile, acquisitionText)
    await writeFile(join(dataDir, 'subscriptions.json'), JSON.stringify([...recorded, ...recorded]))
    assert.equal((await service.call({ action: 'resource.check-update', localId: subscribed.localId }, callPlugin)).state, 'blocked')
    await writeFile(join(dataDir, 'subscriptions.json'), JSON.stringify(recorded))
    const packageDir = join(dataDir, 'packages')
    assert.deepEqual((await readdir(packageDir)).length, 1, 'resubscription must not duplicate package directories')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.subscribe treats the same skillId at different ids as independent subscriptions', { category: 'unit', reason: 'Mocked skill-market/account-access calls verify that the id association key (S8) keeps two market entries sharing one skillId as separate local resources instead of collapsing them by skillId.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-skill-id-dedup-'))
  try {
    const dataDir = join(root, 'agent-resources', 'data')
    const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
    let service!: PluginService
    const carrier = observedTestContext('resource-subscription')
    t.after(() => carrier.context.fiber.dispose())
    const ctx = { observe: carrier.context.observe, effect() {}, provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
    await agentResources(ctx, { dataDir })
    const bundle: ResourcePackage = mapSkillPackage(detail, seededZip()).bundle
    const callPlugin = async (pluginId: string, input: any) => {
      if (pluginId === 'skill-market' && input.action === 'package.fetch') return { bundle, version: input.version ?? '0.1.0' }
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      if (pluginId === 'account-access' && input.action === 'invoke-bound' && input.input?.action === 'acquisition.record') return {}
      if (pluginId === 'account-access' && input.action === 'status') return { account: { userId: 'user-1', username: 'alice' } }
      throw new Error(`unexpected plugin call: ${pluginId} ${input.action}`)
    }
    const first = await service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: 'id-A', skillId: 'mock-skill-review', version: '0.1.0' }, callPlugin)
    assert.equal(first.state, 'ok')
    const second = await service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: 'id-B', skillId: 'mock-skill-review', version: '0.2.0' }, callPlugin)
    assert.equal(second.state, 'ok')
    assert.notEqual(second.localId, first.localId, 'a different market entry (different id) sharing one skillId must install as a separate local resource')
    const recorded = JSON.parse(await readFile(join(dataDir, 'subscriptions.json'), 'utf8')) as Array<Record<string, unknown>>
    assert.equal(recorded.length, 2, 'both market entries must keep their own subscription records')
    assert.deepEqual(recorded.map(item => item.remoteId).sort(), ['id-A', 'id-B'])
    assert.equal(recorded.every(item => item.skillId === 'mock-skill-review'), true, 'skillId is preserved as the upstream fetch key but does not collapse the two entries')
    assert.deepEqual((await readdir(join(dataDir, 'packages'))).length, 2, 'each market entry must occupy its own package directory')
    recorded[1]!.remoteId = 'id-A'
    recorded[1]!.skillId = 'other-fetch-key'
    await writeFile(join(dataDir, 'subscriptions.json'), JSON.stringify(recorded))
    let remoteLookups = 0
    const next = await service.call({action:'resource.check-update',localId:second.localId},async()=>{remoteLookups++;throw new Error('ambiguous source must not query')})
    assert.equal(next.state,'blocked'); assert.match(next.message,/市场来源关联了多个本地资源/); assert.equal(remoteLookups,0)
    assert.deepEqual(JSON.parse(await readFile(join(dataDir,'subscriptions.json'),'utf8')),recorded)

  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.check-update resolves each same-skillId subscription against its own market entry without cross-version bleed', { category: 'unit', reason: 'Two subscriptions sharing one skillId must each check-update against its own record id (spec S8); the list-keyed market.entry path must not bleed the latest version of one entry into the other.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-skill-check-update-'))
  try {
    const dataDir = join(root, 'agent-resources', 'data')
    const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
    let service!: PluginService
    const carrier = observedTestContext('resource-subscription')
    t.after(() => carrier.context.fiber.dispose())
    const ctx = { observe: carrier.context.observe, effect() {}, provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
    await agentResources(ctx, { dataDir })
    const bundle: ResourcePackage = mapSkillPackage(detail, seededZip()).bundle
    const callPlugin = async (pluginId: string, input: any) => {
      if (pluginId === 'skill-market' && input.action === 'package.fetch') return { bundle, version: input.version ?? '0.1.0' }
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      if (pluginId === 'account-access' && input.action === 'invoke-bound' && input.input?.action === 'acquisition.record') return {}
      if (pluginId === 'account-access' && input.action === 'status') return { account: { userId: 'user-1', username: 'alice' } }
      throw new Error(`unexpected plugin call: ${pluginId} ${input.action}`)
    }
    const first = await service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: 'id-A', skillId: 'mock-skill-review', version: '1.4.1' }, callPlugin)
    const second = await service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: 'id-B', skillId: 'mock-skill-review', version: '2.0.0' }, callPlugin)
    const latestByRecordId: Record<string, string> = { 'id-A': '1.4.1', 'id-B': '2.0.0' }
    const resolve = async (pluginId: string, input: any) => {
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      if (pluginId === 'skill-market' && input.action === 'market.entry') return { version: latestByRecordId[input.id] ?? '0.0.0' }
      throw new Error(`unexpected plugin call: ${pluginId} ${input.action}`)
    }
    const checkA = await service.call({ action: 'resource.check-update', localId: first.localId }, resolve)
    assert.deepEqual(checkA, { state: 'same', recordedVersion: '1.4.1', targetVersion: '1.4.1' }, 'entry A at its latest must report no update, never bleed to entry B 2.0.0')
    const checkB = await service.call({ action: 'resource.check-update', localId: second.localId }, resolve)
    assert.deepEqual(checkB, { state: 'same', recordedVersion: '2.0.0', targetVersion: '2.0.0' }, 'entry B resolves its own latestVersion')
    latestByRecordId['id-A'] = '1.5.0'
    const checkAUpgraded = await service.call({ action: 'resource.check-update', localId: first.localId }, resolve)
    assert.equal(checkAUpgraded.state, 'available')
    assert.equal(checkAUpgraded.next.remoteId, 'id-A')
    assert.equal(checkAUpgraded.next.updateBasis.localId, first.localId)
    assert.equal(checkAUpgraded.targetVersion, '1.5.0')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('market.login maps credential and connectivity failures to actionable guidance', { category: 'unit', reason: 'Provider failures cross the plugin boundary as messages: skill-market must translate the known classes (401 credentials, unreachable endpoint) like mcp-market while passing unknown errors through unchanged.' }, async () => {
  const market = await mockMarket()
  try {
    const loginFailureText = async (loginError: Error): Promise<string> => {
      const { call } = await skillMarketPlugin(market, async (_pluginId, input) => {
        if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'authenticated' }] }
        if (input.action === 'login') throw loginError
        throw new Error(`unexpected auth-management call: ${input.action}`)
      })
      try {
        await call({ action: 'market.login', account: 'dept-1', password: 'wrong' })
        throw new Error('login must fail')
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }
    assert.equal(await loginFailureText(new Error('token endpoint rejected the credentials (401)')), '账号或密码错误，请重新输入')
    assert.equal(await loginFailureText(new Error('auth endpoint unreachable: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)')), '无法连接企业市场：服务器证书不受本机信任，请联系管理员')
    assert.equal(await loginFailureText(new Error('auth endpoint unreachable: connect ECONNREFUSED 192.0.2.12:443 (ECONNREFUSED)')), '无法连接企业市场：网络不可达，请检查网络后重试')
    assert.equal(await loginFailureText(new Error('token endpoint rejected the credentials (503)')), 'token endpoint rejected the credentials (503)', '非 401 的端点拒绝不当作密码错误')
  } finally { await market.close() }
})
