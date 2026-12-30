// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { load as yamlLoad } from 'js-yaml'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationLibrary } from '../../../foundation/agent-management/src/client/configuration-library.js'
import type { ConfigurationDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { materializeMcp } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { at, parseConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import { parseMcpImport } from '../../../domain/agent-resources/src/client/mcp-import-parser.js'
import { agentFiles } from '@icode-teams/plugin-sdk/node/configuration-files'
import type { AgentFileCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import type { ConfigurationPort } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { codexConfigurationPort } from '../../../domain/agent-adapter-codex/src/client/ui/configuration-port.js'
import { codexConfigurationSources } from '../../../domain/agent-adapter-codex/src/client/configuration-files.js'
import { validateCodexConfiguration } from '../../../domain/agent-adapter-codex/src/client/configuration-validation.js'
import { openCodeConfigurationPort } from '../../../domain/agent-adapter-opencode/src/client/ui/configuration-port.js'
import { openCodeCategorySources } from '../../../domain/agent-adapter-opencode/src/client/categories.js'
import { validateOpenCodeConfiguration } from '../../../domain/agent-adapter-opencode/src/client/configuration-contract.js'
import { dshConfigurationPort } from '../../../domain/agent-adapter-dsh/src/client/ui/configuration-port.js'
import { dshCategorySources, saveDshPatchDocument } from '../../../domain/agent-adapter-dsh/src/client/categories.js'
import { resolveDshLaunch } from '../../../domain/agent-adapter-dsh/src/client/launch.js'
import { claudeCodeConfigurationPort } from '../../../domain/agent-adapter-claude-code/src/client/ui/configuration-port.js'
import { claudeCategorySources, saveClaudeDocument } from '../../../domain/agent-adapter-claude-code/src/client/categories.js'
import { resolveClaudeLaunch } from '../../../domain/agent-adapter-claude-code/src/client/launch.js'
import { checkMcpProgramInputs } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { chrysConfigurationPort } from '../../../domain/agent-adapter-icode/src/client/ui/configuration-port.js'
import { createCache } from '../../../domain/agent-adapter-icode/src/client/inventory-cache.js'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const hasValue = (value: unknown, expected: string): boolean => value === expected || !!value && typeof value === 'object' && Object.values(value).some(value => hasValue(value, expected))
const unchanged = async () => {}

caseTest('应用前核对真实程序目录，别名和文件 URL 不能跨卡引用', { category: 'unit', reason: '通过实际应用入口使用的路径检查核对链接目标、文件 URL 及同前缀的外部目录。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp inputs '))
  try {
    const runs = join(root, 'mcp-programs', 'runs')
    const owned = join(runs, '01234567-89ab-4cde-8fab-0123456789ab'), other = owned + '-other', alias = join(root, 'alias')
    await mkdir(owned, { recursive: true })
    await mkdir(other)
    await writeFile(join(owned, 'server.js'), 'owned')
    await writeFile(join(other, 'server.js'), 'other')
    await symlink(owned, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const script = join(alias, 'server.js')
    for (const input of [script, '--import=' + pathToFileURL(script).href, join(alias, 'future')]) {
      await assert.rejects(checkMcpProgramInputs([input]), /不能引用/)
      await checkMcpProgramInputs([input], owned)
    }
    await rm(alias)
    await symlink(other, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await checkMcpProgramInputs([script])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('维护清单绕过 iCode 预热缓存，不能把新连接遗漏为完整空清单', { category: 'unit', reason: '使用真实适配器端口、调度器和生产缓存；预热空角色清单后在原生侧添加角色，维护清单必须传 fresh 并返回新 MCP。' }, async () => {
  const cache = createCache<unknown>(), target = { entry: '/fixture/icode', target: '/fixture/icode', configRoot: '/fixture/config', version: '0.38.0' }
  let agents: unknown[] = [], loads = 0
  const port = chrysConfigurationPort(target, async <T>(command: Record<string, unknown>) => {
    if (command.action !== 'chrys.configuration.mcp') throw new Error('Unexpected native request')
    return await cache.read('mcp', command.fresh === true, async () => { loads++; return { agents, issues: [] } }) as T
  })
  assert.deepEqual(await port.list('mcp'), [])
  agents = [{ resource: { kind: 'agent', key: 'Code', name: 'Code', scope: 'user' }, content: 'name: Code\ntools:\n  mcp:\n    - name: added\n      transport: stdio\n      command: node\n      args: ["/fixture/server.js"]\n', path: '/fixture/config/agents/Code.yaml', revision: 'native-new', format: 'yaml' }]
  assert.deepEqual(await port.list('mcp'), [], '普通展示仍可在缓存窗口内复用')
  const legacy = await answerConfigurationApplication(port, { action: 'configuration.application', operation: 'list', category: 'mcp' }) as { complete: boolean; resources: unknown[] }
  assert.deepEqual(legacy.resources, []); assert.equal(legacy.complete, false, '旧协议的缓存清单不能证明连接已经不存在')
  const result = await answerConfigurationApplication(port, { action: 'configuration.application', operation: 'list', category: 'mcp', referenceVersion: 2 }) as { complete: boolean; resources: Array<{ name: string }> }
  assert.equal(result.complete, true); assert.equal(result.resources[0]?.name, 'added'); assert.equal(loads, 2)
})

caseTest('应用前读取路径遇到权限或磁盘错误必须中止', { category: 'unit', reason: '模拟真实路径解析失败，防止把不可读的程序当作允许引用的外部路径。' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-proof-errors-'))
  try {
    const script = join(root, 'server.js'); await writeFile(script, 'owned')
    const original = fs.realpath
    let code = 'EACCES'
    t.mock.method(fs, 'realpath', async (...args: Parameters<typeof original>) => { if (args[0] === script) throw Object.assign(new Error('injected filesystem failure'), { code }); return original(...args) })
    syncBuiltinESMExports()
    await assert.rejects(checkMcpProgramInputs([script]), { code: 'EACCES' })
    code = 'EIO'
    await assert.rejects(checkMcpProgramInputs([script]), { code: 'EIO' })
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

for (const tool of ['codex', 'opencode', 'dsh', 'claude-code'] as const) caseTest(`${tool} 不把无法枚举的 MCP 声明当作完整空清单，并返回实际目标位置`, { category: 'unit', reason: '真实原生文件包含畸形表或尚未纳入编辑范围的子声明，必须显式标记不完整；目标身份来自实际读取来源而不是安装目录猜测。' }, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'mcp-inventory-'))
  try {
    const { port, file } = await nativePort(tool, root)
    const scope = await answerConfigurationApplication(port, { action: 'configuration.application', operation: 'reference-scope', referenceVersion: 2 }) as { referenceVersion: number; source: string; root: string }
    assert.equal(scope.referenceVersion, 2); assert.equal(scope.root, tool === 'claude-code' ? file : root)
    const invalid = tool === 'codex' ? ['mcp_servers = []\n', '[profiles.other.mcp_servers.hidden]\ncommand = "node"\n'] : tool === 'opencode' ? ['{"mcp":{"servers":[]}}'] : tool === 'dsh' ? ['- id: mcp-manager\n  config:\n    servers: !!js "getServers()"\n', '- insert:\n    - name: "@deepseek-ai/dsh-mcp-manager/server"\n      config: !!js "getConnection()"\n'] : tool === 'claude-code' ? ['{"mcpServers":[]}', '{"mcpServers":{"broken":false}}', '{"projects":{"/fixture":{"mcpServers":{"hidden":{"command":"node"}}}}}'] : ['{"mcpServers":[]}', '{"mcpServers":{"broken":false}}']
    for (const text of invalid) {
      await writeFile(file, text)
      let complete = false
      try { complete = (await answerConfigurationApplication(port, { action: 'configuration.application', operation: 'list', category: 'mcp', referenceVersion: 2 }) as { complete: boolean }).complete } catch { }
      assert.equal(complete, false, tool + ': ' + text)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function nativePort(tool: 'codex' | 'opencode' | 'dsh' | 'claude-code', root: string): Promise<{ port: ConfigurationPort; freshPort?: () => ConfigurationPort; file: string; format: 'toml' | 'yaml' | 'json' | 'jsonc' }> {
  const binding = 'isolated-binding', context = { tool, instance: tool, scope: 'user' as const }
  if (tool === 'codex') {
    const file = join(root, 'config.toml'), runtime = { root, target: { tool: 'codex' as const, id: '11111111-1111-4111-8111-111111111111' }, version: '0.155.1' }
    await writeFile(file, 'model = "keep-model"\n[mcp_servers.keep]\nurl = "https://keep.test/mcp"\n[future]\nvalue = "keep-secret"\n')
    const request = async <T>(command: Record<string, unknown>): Promise<T> => {
      if (!['config.native.read', 'config.native.save'].includes(String(command.action))) throw new Error('Unexpected Codex command')
      return await agentFiles({ ...command, action: String(command.action).replace('config.native.', 'agent.files.'), target: runtime.target } as AgentFileCommand, runtime, codexConfigurationSources, undefined, (_document, content) => validateCodexConfiguration(content)) as T
    }
    return { port: codexConfigurationPort(runtime.target.id, request, { ...context, version: runtime.version }), file, format: 'toml' }
  }
  if (tool === 'opencode') {
    const file = join(root, 'opencode.jsonc'), runtime = { root, target: { tool: 'opencode' as const }, version: '2.0.9' }
    await writeFile(file, '{\n// retained comment\n"mcp":{"servers":{"keep":{"type":"remote","url":"https://keep.test/mcp"}}},"future":"keep-secret"}')
    const sources = () => openCodeCategorySources(runtime, 'mcp', { home: root })
    const request = async <T>(command: Record<string, unknown>): Promise<T> => {
      const state = await sources()
      if (command.action === 'configuration.list') return { configuration: { ...state, binding, root, version: runtime.version } } as T
      if (command.binding !== binding) throw new Error('Wrong OpenCode binding')
      if (command.action === 'configuration.read' || command.action === 'configuration.save') return await agentFiles({ ...command, action: command.action.replace('configuration.', 'agent.files.'), target: runtime.target } as AgentFileCommand, runtime, sources, undefined, validateOpenCodeConfiguration) as T
      throw new Error('Unexpected OpenCode command')
    }
    const freshPort = () => openCodeConfigurationPort(request, { ...context, version: runtime.version })
    return { port: freshPort(), freshPort, file, format: 'jsonc' }
  }
  if (tool === 'dsh') {
    const file = join(root, 'cordis.patch.yml'), launch = await resolveDshLaunch(process.execPath, process.execPath, process.env)
    const runtime = { root, agentsHome: join(root, 'agents'), version: '0.2.3-alpha.3', entry: process.execPath, target: process.execPath, launch, launchBinding: launch.binding }
    await writeFile(file, '- insert:\n    - id: keep\n      name: other-plugin\n      config:\n        future: keep-secret\n')
    const request = async <T>(command: Record<string, unknown>): Promise<T> => {
      const state = await dshCategorySources(runtime)
      if (command.action === 'configuration.list') return { configuration: { ...state, binding, root, agentsHome: runtime.agentsHome, version: runtime.version } } as T
      if (command.binding !== binding) throw new Error('Wrong DSH binding')
      const source = state.sources.find(source => source.document.key === command.key)
      if (!source) throw new Error('Missing DSH source')
      if (command.action === 'configuration.read') return { document: source.document } as T
      if (command.action === 'configuration.save') return await saveDshPatchDocument(runtime, source, String(command.content), String(command.expectedRevision), unchanged) as T
      throw new Error('Unexpected DSH command')
    }
    return { port: dshConfigurationPort(request, { ...context, version: runtime.version }), file, format: 'yaml' }
  }
  {
    const file = join(root, '.claude.json'), launch = await resolveClaudeLaunch(process.execPath, process.execPath, process.env)
    const runtime = { configRoot: root, mcpFile: file, version: '2.1.12', entry: process.execPath, target: process.execPath, launch, launchBinding: launch.binding }
    await writeFile(file, JSON.stringify({ mcpServers: { keep: { type: 'http', url: 'https://keep.test/mcp' } }, future: 'keep-secret' }))
    const request = async <T>(command: Record<string, unknown>): Promise<T> => {
      const state = await claudeCategorySources(runtime, 'mcp')
      if (command.action === 'configuration.list') return { configuration: { ...state, binding, root, mcpFile: file, version: runtime.version } } as T
      if (command.binding !== binding) throw new Error('Wrong Claude binding')
      const source = state.sources.find(source => source.document.key === command.key)
      if (!source) throw new Error('Missing Claude source')
      if (command.action === 'configuration.read') return { document: source.document } as T
      if (command.action === 'configuration.save') return await saveClaudeDocument(source, String(command.content), String(command.expectedRevision), unchanged) as T
      throw new Error('Unexpected Claude command')
    }
    return { port: claudeCodeConfigurationPort(request, { ...context, version: runtime.version }), file, format: 'json' }
  }
}

for (const tool of ['codex', 'opencode', 'dsh', 'claude-code'] as const) caseTest(`MCP managed program writes and cancels the real ${tool} configuration without distribution metadata`, { category: 'unit', reason: 'Production source resolvers, ports and atomic native writers use isolated files. This proves format conversion and cancellation, not actual Agent process loading.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), `mcp-${tool}-files-`))
  try {
    const libraryRoot = join(root, 'library'), nativeRoot = join(root, 'native'); await mkdir(nativeRoot)
    const content = mcpContentStore(libraryRoot, acquireFileLock), source = 'process.stdin.resume()', files = [{ path: 'server.js', content: Buffer.from(source).toString('base64'), sha256: hash(source) }]
    const bundle = parseMcpImport(files, 'server.js', { type: 'bundle', name: 'bundled-demo', runtime: 'node', entry: 'server.js' }).bundle
    const distribution = bundle.definition.payload.kind === 'mcp' ? bundle.definition.payload.distribution : undefined
    if (distribution?.type !== 'bundle') throw new Error('Expected bundle')
    const store = configurationResourceStore(libraryRoot), catalog = await store.save(bundle.definition, null, undefined, undefined, { mcpFiles: files })
    await store.prepareMcpInstallation(catalog.resources[0]!)
    const [installation] = await store.listMcpInstallations()
    assert.ok(installation)
    assert.notEqual(installation.directory, content.originalDirectory(catalog.resources[0]!))
    const materialized = await materializeMcp(catalog.resources[0]!, content), { port, freshPort, file, format } = await nativePort(tool, nativeRoot)
    const { document: draft } = await answerConfigurationApplication(port, { action: 'configuration.application', operation: 'draft', category: 'mcp', resource: materialized }) as { document: ConfigurationDocument }; await port.validate('mcp', draft, draft.content)
    const parseDisk = (value: string) => format === 'yaml' ? yamlLoad(value) : parseConfiguration(value, format)
    let saved = await port.save('mcp', draft, draft.content)
    const disk = parseDisk(await readFile(file, 'utf8'))
    assert.ok(hasValue(disk, join(installation.directory, 'server.js')))
    assert.ok(hasValue(disk, 'keep-secret'))
    if (tool === 'codex') assert.equal(at(disk, ['mcp_servers', 'bundled-demo', 'enabled']), true, 'A newly applied program is enabled in the saved Codex configuration')
    if (tool === 'opencode') assert.equal(at(disk, ['mcp', 'servers', 'bundled-demo', 'disabled']), false, 'A newly applied program is enabled in the saved OpenCode configuration')
    assert.equal(hasValue(disk, 'bundle'), false); assert.equal(JSON.stringify(disk).includes('distribution'), false)
    const target = JSON.stringify([tool, tool]), resource = catalog.resources[0]!
    const nativeLibrary = configurationLibrary(port, { ...store, isAcquired: async () => true }, target)
    await nativeLibrary.read()
    assert.equal(nativeLibrary.choices('mcp').length, 0, 'the plain editor cannot select a descriptor that requires backend materialization')
    saved = await nativeLibrary.save('mcp', saved, saved.content)
    assert.deepEqual((await store.read()).resources[0], resource, 'saving an acquired native connection does not overwrite the portable distribution')
    if (freshPort) {
      const reread = await answerConfigurationApplication(freshPort(), { action: 'configuration.application', operation: 'read', category: 'mcp', resource: saved.resource }) as { document: ConfigurationDocument }
      assert.equal(reread.document.resource.id, saved.resource.id)
      assert.equal(reread.document.content, saved.content, 'operation reconciliation can read through a newly created adapter port')
    }
    assert.ok((await port.list('mcp', undefined, true)).some(resource => resource.name === 'bundled-demo'))
    await port.remove!('mcp', saved)
    assert.equal((await port.list('mcp', undefined, true)).some(resource => resource.name === 'bundled-demo'), false)
    assert.ok(hasValue(parseDisk(await readFile(file, 'utf8')), 'keep-secret'))
    assert.deepEqual(await content.readOriginal(resource), files)
    assert.equal(await readFile(join(installation.directory, 'server.js'), 'utf8'), source, 'native cancellation cannot delete a possibly running program')
  } finally { await rm(root, { recursive: true, force: true }) }
})
