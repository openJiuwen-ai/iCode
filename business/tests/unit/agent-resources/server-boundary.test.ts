// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const PLUGIN = join(REPOSITORY, 'business/domain/agent-resources')
const SOURCE = join(PLUGIN, 'src')
const MANIFEST = join(PLUGIN, 'manifest.json')

interface Source {
  path: string
  text: string
}

interface Rule {
  pattern: RegExp
  detail: string
}

const RELAY_RULES: Rule[] = [
  { pattern: /['"]resource\.content\.upload\.resolve['"]/g, detail: '中转上传 action 注册' },
  { pattern: /['"]content\.upload['"]/g, detail: '账号中转上传 action 调用' },
  { pattern: /['"]content-stream['"]/g, detail: 'content-stream 票据形态' },
  { pattern: /uploadAction/g, detail: 'manifest uploadAction 声明键' },
]

async function pluginSources(): Promise<Source[]> {
  const names = (await readdir(SOURCE, { recursive: true })).filter(name => name.endsWith('.ts'))
  const paths = names.map(name => relative(REPOSITORY, join(SOURCE, name)).split(sep).join('/')).sort()
  return await Promise.all(paths.map(async path => ({ path, text: await readFile(join(REPOSITORY, path), 'utf8') })))
}

function scan(source: Source, rule: Rule) {
  return [...source.text.matchAll(rule.pattern)].map(match => `${source.path}:${source.text.slice(0, match.index ?? 0).split('\n').length} 命中 ${rule.detail}「${match[0]}」`)
}

caseTest('agent-resources source keeps the publish data plane direct-only (no relay upload channel)', {
  category: 'unit',
  reason: 'The publish data plane is client-direct upload with a server-issued ticket (spec §三). A resurrected host relay (content.upload call, resource.content.upload.resolve registration, content-stream ticket shape, or manifest uploadAction declaration) would route publish bytes back through the server and break the zone-isolation prerequisite, so the ban is a static gate over all plugin source rather than a code-review habit.',
}, async () => {
  const sources = await pluginSources()
  await assert.ok(sources.length > 0, '没有扫描到任何插件源码，门禁形同虚设')
  await assert.ok(sources.some(source => source.path.endsWith('src/client/upload-transport.ts')), '直传传输层必须存在于扫描范围内')

  const violations = sources.flatMap(source => RELAY_RULES.flatMap(rule => scan(source, rule)))
  await assert.equal(violations.length, 0, `发布中转通道禁令命中 ${violations.length} 处：\n${violations.join('\n')}`)

  const synthetic: Source = { path: 'synthetic.ts', text: [
    "if (ticket.uploadMode === 'content-stream') {}",
    "await call('account-access', { action: 'content.upload' })",
    "if (command.action === 'resource.content.upload.resolve') {}",
    "const declared = { uploadAction: 'resource.content.upload.resolve' }",
    "import type { ContentObjectDescriptor } from 'framework/shared/plugin-contracts/content-stream.js'",
  ].join('\n') }
  const hits = RELAY_RULES.flatMap(rule => scan(synthetic, rule))
  await assert.equal(hits.length, 5, `门禁自检失败：应命中 5 处，实际 ${hits.length} 处：${hits.join('；')}`)
})

caseTest('agent-resources manifest declares only the download content channel and the direct ticket path is wired', {
  category: 'unit',
  reason: 'manifest facts pin the channel shape: contentStream may resolve download descriptors (host streams the bytes) but must never accept uploads — upload is client-direct only. The resolveAction must stay aligned with the service dispatch, and the direct ticket path must actually exist on both ends (server issues it, client uses it), so removing the relay cannot quietly remove the upload path itself.',
}, async () => {
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8')) as {
    service?: { contentStream?: { resolveAction?: unknown; uploadAction?: unknown; integrity?: unknown } }
  }
  await assert.ok(manifest.service, 'manifest 缺少 service 段')
  await assert.deepEqual(
    manifest.service!.contentStream,
    { resolveAction: 'resource.content.resolve', integrity: 'deep-verify' },
    'service.contentStream 必须声明 resolveAction = resource.content.resolve 且显式保留 integrity = deep-verify（可执行 Skill/MCP/Plugin 包发布时须做结构校验）',
  )
  await assert.equal(manifest.service!.contentStream!.uploadAction, undefined, 'contentStream.uploadAction 必须不声明：发布上传只走客户端直传')

  const dispatch = await readFile(join(SOURCE, 'service', 'index.ts'), 'utf8')
  await assert.ok(dispatch.includes("'resource.content.resolve'"), 'service/index.ts 未处理 manifest 声明的 resolveAction')

  await assert.ok(dispatch.includes("uploadMode: 'direct'"), 'service/index.ts 必须签发 direct 形态票据')
  const publishing = await readFile(join(SOURCE, 'client', 'publishing.ts'), 'utf8')
  await assert.ok(publishing.includes('putUploadTicket('), 'client/publishing.ts 必须经直传传输层上传发布包')
})
