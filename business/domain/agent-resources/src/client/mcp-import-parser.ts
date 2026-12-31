// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { ConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { McpDistribution } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution-contract'
import { checkedMcpDistribution, mcpContentDigest, type McpContentFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { McpImportForm } from '../shared/mcp-import-contract.js'
import { checkedPackage } from '../shared/validation.js'

export function mcpDistributionRequirement(value: McpDistribution): string {
  if (value.type === 'npm') return '需要本机 Node.js / npx；Agent 首次运行时可能联网下载 npm 包及其依赖'
  if (value.type === 'pypi') return '需要本机 uv / uvx；Agent 首次运行时可能联网下载 PyPI 包及其依赖'
  const version = value.runtimeVersion ? ' ' + value.runtimeVersion : ''
  const platforms = value.platforms ? '；适用系统：' + value.platforms.join(' / ') : value.platform ? '；适用系统：' + value.platform : ''
  return (value.runtime === 'node' ? `需要本机 Node.js${version}；程序依赖须已包含在包中` : value.runtime === 'python' ? `需要本机 Python${version}；程序依赖须已包含在包中或由管理员准备` : `需要 ${value.platform} / ${value.arch}`) + platforms
}

const digestText = (value: string) => createHash('sha256').update(value).digest('hex')
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string'
const ref = /^\$\{(?:credential|parameter):[A-Za-z][A-Za-z0-9_]*\}$/
const sensitiveReference = (key: string) => '${credential:' + key.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]/, 'VALUE_').toUpperCase() + '}'
export function publicValues(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  if (!record(value) || Object.entries(value).some(([key, value]) => !/^[A-Za-z][A-Za-z0-9_-]*$/.test(key) || !text(value))) throw new Error('环境变量或请求头需要字符串键值表')
  return Object.fromEntries(Object.entries(value).map(([key, value]) => [key, (ref.test(value as string) || /^\$\{bundle:[^}]+\}$/.test(value as string)) ? value : sensitiveReference(key)])) as Record<string, string>
}
function jsonFile(files: McpContentFile[], path: string): Record<string, unknown> | undefined {
  const file = files.find(file => file.path === path)
  if (!file) return undefined
  if (Buffer.byteLength(file.content, 'base64') > 1024 * 1024) throw new Error(`${path} 超过 1 MiB`)
  const parsed = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
  if (!record(parsed)) throw new Error(`${path} 需要 JSON 对象`)
  return parsed
}
export function suggestMcpForm(files: McpContentFile[], fileName: string, initial: McpImportForm): McpImportForm {
  const form = { ...initial }
  const manifest = jsonFile(files, 'manifest.json')
  const mcpb = form.type === 'mcpb' || /\.mcpb$/i.test(fileName) || manifest?.manifest_version !== undefined
  if (mcpb && !manifest) throw new Error('MCPB 必须在包根目录包含 manifest.json')
  if (mcpb && form.type !== 'mcpb' && form.type !== 'auto') throw new Error('MCPB 文件必须按 MCPB 形式导入，请检查清单和启动方式')
  if (mcpb && manifest) {
    if (!['0.3', '0.4'].includes(String(manifest.manifest_version))) throw new Error('首版仅支持 MCPB manifest_version 0.3 / 0.4 的 Node、Python、binary 类型')
    if (!record(manifest.server) || !['node', 'python', 'binary'].includes(String(manifest.server.type))) throw new Error('此 MCPB 需要自动安装或其他运行方式，首版不支持')
    if (!text(manifest.version) || !text(manifest.description) || !record(manifest.author) || !text(manifest.author.name)) throw new Error('MCPB 缺少版本、描述或作者')
    const server = manifest.server, config = server.mcp_config
    if (Object.keys(server).some(key => !['type', 'entry_point', 'mcp_config'].includes(key))) throw new Error('MCPB 包含不支持的服务器启动或安装属性')
    if (manifest.user_config !== undefined && !record(manifest.user_config)) throw new Error('MCPB user_config 必须为对象')
    if (record(config) && config.env !== undefined && !record(config.env)) throw new Error('MCPB env 需要字符串键值表')
    if (config !== undefined && (!record(config) || Object.keys(config).some(key => !['command', 'args', 'env'].includes(key)))) throw new Error('此 MCPB 使用了首版不支持的启动覆盖或属性')
    const entry = server.entry_point
    if (!text(entry) || !entry.trim()) throw new Error('MCPB 缺少 entry_point')
    const runtime = server.type as 'node' | 'python' | 'binary'
    if (form.runtime && form.runtime !== runtime || form.entry && form.entry !== entry) throw new Error('MCPB 入口和程序类型必须与清单一致')
    const expectedCommand = runtime === 'binary' ? ['${__dirname}/' + entry, entry] : runtime === 'python' ? ['python', 'python3'] : [runtime]
    if (record(config) && config.command !== undefined && !expectedCommand.includes(String(config.command))) throw new Error('MCPB 启动命令与 server.type 不一致，首版不支持此启动方式')
    const args = record(config) && config.args !== undefined ? config.args : []
    if (!Array.isArray(args) || !args.every(text)) throw new Error('MCPB args 必须是字符串数组')
    const tail = runtime === 'binary' ? args : args.length ? args.slice(1) : []
    if (runtime !== 'binary' && args.length && !['${__dirname}/' + entry, entry].includes(args[0])) throw new Error('MCPB 第一个启动参数必须指向声明的入口')
    const convert = (value: string) => value.replace(/^\$\{__dirname\}\/([^\r\n]+)$/, (_match, path: string) => '${bundle:' + path + '}').replace(/\$\{user_config\.([A-Za-z][A-Za-z0-9_]*)\}/g, (_, key: string) => {
      const settings = record(manifest.user_config) ? manifest.user_config[key] : undefined
      if (!record(settings) || settings.multiple === true || !['string', 'number', 'boolean', 'directory', 'file'].includes(String(settings.type))) throw new Error('MCPB 用户配置缺失或使用了首版不支持的多值类型')
      return '${' + (settings.sensitive ? 'credential:' : 'parameter:') + key + '}'
    })
    const env = record(config) && record(config.env) ? Object.fromEntries(Object.entries(config.env).map(([key, value]) => { if (!text(value)) throw new Error('MCPB env 必须为字符串'); return [key, convert(value)] })) : {}
    const compatibility = manifest.compatibility
    if (compatibility !== undefined && (!record(compatibility) || Object.keys(compatibility).some(key => !['platforms', 'runtimes'].includes(key)))) throw new Error('MCPB 包含特定客户端限制，不能作为通用资源导入')
    if (record(compatibility) && compatibility.platforms !== undefined) {
      if (!Array.isArray(compatibility.platforms) || !compatibility.platforms.length || compatibility.platforms.some(value => !['win32', 'linux', 'darwin'].includes(String(value)))) throw new Error('MCPB 系统限制格式无效')
      form.platforms = compatibility.platforms as NonNullable<McpImportForm['platforms']>
    }
    if (record(compatibility) && compatibility.runtimes !== undefined) {
      if (!record(compatibility.runtimes) || Object.keys(compatibility.runtimes).some(key => key !== runtime) || compatibility.runtimes[runtime] !== undefined && !text(compatibility.runtimes[runtime])) throw new Error('MCPB 运行时约束无效或包含其他运行方式')
      form.runtimeVersion = String(compatibility.runtimes[runtime] ?? '').replaceAll(',', ' ') || undefined
    }
    form.upstreamVersion = manifest.version as string
    return { ...form, type: 'mcpb', name: form.name || String(manifest.name ?? ''), description: form.description ?? String(manifest.description), runtime, entry, args: form.args ?? tail.map(convert), env: form.env ?? env }
  }
  if (form.type === 'auto' && (fileName.toLowerCase().endsWith('.json') || form.config)) {
    const source = form.config ?? Buffer.from(files[0]?.content ?? '', 'base64').toString('utf8')
    if (Buffer.byteLength(source) > 1024 * 1024) throw new Error('MCP JSON 超过 1 MiB')
    let value: unknown = JSON.parse(source)
    if (!record(value)) throw new Error('MCP JSON 需要对象')
    if (value.mcpServers !== undefined) {
      if (!record(value.mcpServers)) throw new Error('mcpServers 需要对象')
      const entries = Object.entries(value.mcpServers)
      const entry = form.serverName ? entries.find(([name]) => name === form.serverName) : entries.length === 1 ? entries[0] : undefined
      if (!entry) throw new Error(`配置包含多个 MCP，请填写要导入的服务名称：${entries.map(([name]) => name).join('、')}`)
      form.name ||= entry[0]; value = entry[1]
    }
    if (!record(value) || Object.keys(value).some(key => !['type', 'transport', 'command', 'args', 'env', 'url', 'headers'].includes(key))) throw new Error('仅支持单个连接对象或 mcpServers；存在未支持的工具属性，请明确选择形式并补齐')
    if (value.type !== undefined && !['stdio', 'http', 'streamable-http'].includes(String(value.type)) || value.transport !== undefined && !['stdio', 'http', 'streamable-http'].includes(String(value.transport))) throw new Error('首版不支持此 MCP 通信方式')
    const http = value.url !== undefined
    if ([value.type, value.transport].some(type => type !== undefined && (!text(type) || (type === 'stdio') === http)) ||
      (http ? value.command !== undefined || value.env !== undefined || value.args !== undefined : value.headers !== undefined)) {
      throw new Error('连接同时包含相互冲突的 HTTP 和本机启动字段，请只保留一种通信方式')
    }
    if (http) {
      if (!text(value.url)) throw new Error('HTTP 地址必须为字符串')
      return { ...form, type: 'http', url: value.url, headers: publicValues(value.headers), config: source }
    }
    const args = value.args
    if (!Array.isArray(args) || !args.every(text)) throw new Error('配置缺少有效的启动参数')
    if (!text(value.command)) throw new Error('配置缺少有效的启动命令')
    const command = value.command.replace(/\.cmd$/i, '')
    if (command === 'npx') {
      const tail = args[0] === '-y' || args[0] === '--yes' ? args.slice(1) : args
      const match = /^((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@(.+)$/.exec(tail[0] ?? '')
      if (!match) throw new Error('npm 引用需要固定版本，例如 @example/mcp@1.2.3；请选择 npm 并补齐')
      return { ...form, type: 'npm', packageName: match[1], packageVersion: match[2], args: tail.slice(1), env: publicValues(value.env), config: source }
    }
    if (command === 'uvx') {
      if (args[0] !== '--from' || !/^[^=]+==[^=]+$/.test(args[1] ?? '') || !args[2]) throw new Error('PyPI 配置需要 uvx --from 包名==固定版本 启动命令；请选择 PyPI 并补齐')
      const [packageName, packageVersion] = args[1].split('==')
      return { ...form, type: 'pypi', packageName, packageVersion, entry: args[2], args: args.slice(3), env: publicValues(value.env), config: source }
    }
    throw new Error('此配置仅描述本机程序，无法取得程序文件；请上传程序包并补齐入口')
  }
  if (form.type === 'auto') {
    const pkg = jsonFile(files, 'package.json'), bin = pkg?.bin
    const declared = text(bin) ? bin : record(bin) ? Object.keys(bin).length === 1 ? Object.values(bin)[0] : undefined : pkg?.main
    const candidate = text(declared) ? declared.replace(/^\.\//, '') : files.length === 1 ? files[0]!.path : undefined
    const runtime = candidate && /\.(?:mjs|cjs|js)$/.test(candidate) ? 'node' : candidate && /\.py$/.test(candidate) ? 'python' : undefined
    return { ...form, type: 'bundle', ...(runtime ? { runtime } : {}), ...(candidate ? { entry: candidate } : {}), name: form.name || String(pkg?.name ?? fileName.replace(/\.[^.]+$/, '')) }
  }
  return form
}

export function parseMcpImport(files: McpContentFile[], fileName: string, input: McpImportForm) {
  const form = suggestMcpForm(files, fileName, input)
  if (!form.name?.trim()) throw new Error('请填写 MCP 名称')
  let distribution: McpDistribution | undefined
  let payload: Extract<ConfigurationDefinition['payload'], { kind: 'mcp' }>
  let content: McpContentFile[] = []
  if (form.type === 'http') payload = { kind: 'mcp', transport: 'http', url: form.url, headers: publicValues(form.headers) }
  else {
    if (form.type === 'npm' || form.type === 'pypi') distribution = checkedMcpDistribution({ type: form.type, name: form.packageName, version: form.packageVersion, ...(form.type === 'pypi' ? { entry: form.entry } : {}) })
    else if (form.type === 'mcpb' || form.type === 'bundle') {
      content = files.map(file => form.runtime === 'binary' && file.path === form.entry ? { ...file, executable: true } : file)
      if (form.type === 'mcpb') {
        const manifest = jsonFile(files, 'manifest.json')!
        const server = manifest.server as Record<string, unknown>, config = server.mcp_config as Record<string, unknown> | undefined
        const settings = record(manifest.user_config) ? { ...manifest.user_config } : {}
        for (const [key, value] of Object.entries(settings)) if (record(value) && value.sensitive) { settings[key] = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'default')) }
        if (config && record(config.env)) {
          config.env = Object.fromEntries(Object.entries(config.env).map(([key, value]) => {
            if (text(value) && !/^\$\{user_config\.[A-Za-z][A-Za-z0-9_]*\}$/.test(value) && !/^\$\{__dirname\}\/[^${}\r\n]+$/.test(value)) {
              const reference = sensitiveReference(key).slice('${credential:'.length, -1)
              settings[reference] = { type: 'string', title: key, required: true, sensitive: true }
              return [key, '${user_config.' + reference + '}']
            }
            return [key, value]
          }))
        }
        if (Object.keys(settings).length) manifest.user_config = settings
        const sanitized = JSON.stringify(manifest, null, 2)
        content = content.map(file => file.path === 'manifest.json' ? { ...file, content: Buffer.from(sanitized).toString('base64'), sha256: '' } : file)
        content = content.map(file => file.path === 'manifest.json' ? { ...file, sha256: digestText(sanitized) } : file)
      }
      distribution = checkedMcpDistribution({ type: 'bundle', format: form.type === 'mcpb' ? 'mcpb' : /\.zip$/i.test(fileName) ? 'zip' : 'file', runtime: form.runtime, entry: form.entry, digest: mcpContentDigest(content), ...(form.platform ? { platform: form.platform } : {}), ...(form.arch ? { arch: form.arch } : {}), ...(form.platforms ? { platforms: form.platforms } : {}), ...(form.runtimeVersion ? { runtimeVersion: form.runtimeVersion } : {}), ...(form.upstreamVersion ? { version: form.upstreamVersion } : {}) })
    } else throw new Error('请选择 HTTP、npm、PyPI 或程序包')
    const command = distribution.type === 'npm' ? 'npx' : distribution.type === 'pypi' ? 'uvx' : distribution.runtime === 'binary' ? 'bundle' : distribution.runtime
    payload = { kind: 'mcp', transport: 'stdio', command, args: form.args ?? [], env: publicValues(form.env), distribution }
  }
  const bundle = checkedPackage({ definition: { category: 'mcp', name: form.name.trim(), ...(form.description ? { description: form.description } : {}), toolType: null, payload }, files: content, dependencies: [] })
  const publicForm = { ...form, config: undefined, env: payload.env, headers: payload.headers }
  return { bundle, form: publicForm, format: distribution?.type === 'bundle' ? distribution.format.toUpperCase() : distribution?.type ?? 'HTTP', requirements: distribution ? mcpDistributionRequirement(distribution) : '需要接收者能够访问此 HTTP 服务；凭据在应用时填写' }
}
