// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { portableMcpPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-path'
import { validateMcpPayload } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { mcpContentMaximumBytes, mcpMaximumFiles } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution'
import { createHash } from 'node:crypto'
import { nativeTemplate } from './native-template.js'
import { clientPackageMaximumBytes, isSharedResourceCategory, packageObjectKey, type PublishManifest, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { checkSkillPathsV2, extendedSkillPaths, portableSkillPath, skillPathV2 } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'

const key = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
export const validName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 160 && !value.includes('\0')
export const validVersion = (value: unknown): value is string => typeof value === 'string' && key.test(value)
export const validResourceId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
export function validUpdateVersion(release: { version: string; sha256: string; bytes: number }): boolean {
  return validVersion(release.version) && typeof release.sha256 === 'string' && /^[a-f0-9]{64}$/.test(release.sha256)
    && Number.isSafeInteger(release.bytes) && release.bytes > 0
}
export function needsSkillPathV2(source: Pick<ResourcePackage | PublishManifest, 'definition' | 'files'>) {
  return source.definition.category === 'skill' && extendedSkillPaths(source.files)
}

function validPackagePath(category: string, path: string) {
  if (category === 'mcp') return portableMcpPath(path)
  return category === 'skill' ? skillPathV2(path) : portableSkillPath(path)
}

export function checkedPackage(value: unknown, options?: { trustedContent?: boolean }): ResourcePackage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效资源包')
  const bundle = value as ResourcePackage
  const definition = bundle.definition
  if (definition?.category === 'hook') throw new Error('Hook 不属于共享资源类型')
  if (Object.keys(bundle).sort().join(',') !== 'definition,dependencies,files' || !definition || typeof definition !== 'object' || Object.keys(definition).some(key => !['category', 'name', 'description', 'toolType', 'payload'].includes(key)) || !isSharedResourceCategory(definition.category) || !validName(definition.name) || definition.toolType !== null && !validName(definition.toolType) || definition.description !== undefined && (typeof definition.description !== 'string' || definition.description.length > 16384) || !definition.payload || typeof definition.payload !== 'object' || !Array.isArray(bundle.files) || !Array.isArray(bundle.dependencies)) throw new Error('无效资源包')
  if (bundle.files.length > (definition.payload.kind === 'mcp' && definition.payload.distribution?.type === 'bundle' ? mcpMaximumFiles : 128) || bundle.dependencies.length > 32 || bundle.dependencies.some(d => !d || Object.keys(d).sort().join(',') !== 'resourceId,version' || !validName(d.resourceId) || !validVersion(d.version))) throw new Error('资源包超过边界')
  const paths = new Set<string>()
  const portablePaths = new Set<string>()
  let programBytes = 0
  for (const file of bundle.files) {
    if (!file || Object.keys(file).some(key => !['path', 'content', 'sha256', 'executable'].includes(key)) || typeof file.path !== 'string' || !validPackagePath(definition.category, file.path) || portablePaths.has(file.path.toLowerCase()) || typeof file.content !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256) || file.executable !== undefined && typeof file.executable !== 'boolean') throw new Error('资源包路径或摘要无效')
    const bytes = Buffer.from(file.content, 'base64')
    if (definition.category === 'mcp' && (programBytes += bytes.length) > mcpContentMaximumBytes) throw new Error('MCP 程序包超过解压大小限制')
    if (bytes.toString('base64') !== file.content) throw new Error('资源包文件编码无效')
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('资源包文件摘要不匹配')
    paths.add(file.path)
    portablePaths.add(file.path.toLowerCase())
  }
  if ([...portablePaths].some(path => path.split('/').slice(0, -1).some((_, index, parts) => portablePaths.has(parts.slice(0, index + 1).join('/'))))) throw new Error('资源包文件与目录路径冲突')
  if (definition.category === 'skill') {
    if (definition.payload.kind !== 'skill' || Object.keys(definition.payload).sort().join(',') !== 'content,directory,kind' || typeof definition.payload.content !== 'string' || !paths.has('SKILL.md')) throw new Error('Skill 必须包含完整的 SKILL.md')
    if (definition.payload.directory !== 'bundle:/') throw new Error('Skill 资源包不可包含本机目录路径')
    if (Buffer.from(bundle.files.find(file => file.path === 'SKILL.md')!.content, 'base64').toString('utf8') !== definition.payload.content) throw new Error('Skill 主文件与资源定义不一致')
    if (needsSkillPathV2(bundle)) checkSkillPathsV2(paths)
    const metadata = skillFrontmatter(definition.payload.content)
    if (metadata.error || metadata.name !== definition.name) throw new Error('Skill 主文件名称与发布项不一致')
    if (definition.toolType !== null) throw new Error('Skill 包必须使用通用工具类型')
  } else if (definition.category === 'mcp') {
    if (definition.toolType !== null || definition.payload.kind !== 'mcp' || Object.keys(definition.payload).some(key => !['kind', 'transport', 'command', 'args', 'env', 'url', 'headers', 'distribution'].includes(key)) || bundle.files.length && definition.payload.distribution?.type !== 'bundle') throw new Error('MCP 需要通用连接描述和对应的程序包')
    const payload = definition.payload
    validateMcpPayload(payload, bundle.files)
    if (payload.args !== undefined && (!Array.isArray(payload.args) || payload.args.some(arg => typeof arg !== 'string')) || [payload.env, payload.headers].some(values => values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values) || Object.entries(values).some(([key, item]) => !validName(key) || typeof item !== 'string')))) throw new Error('MCP 参数或环境变量无效')
    if (payload.transport === 'http') { if (payload.command !== undefined || payload.args !== undefined || payload.env !== undefined || !payload.url || !URL.canParse(payload.url) || !['http:', 'https:'].includes(new URL(payload.url).protocol)) throw new Error('无效 MCP 地址'); const url = new URL(payload.url); if (url.username || url.password || url.search || url.hash) throw new Error('MCP 地址不得包含凭据或查询参数') }
    else if (payload.transport === 'stdio') { if (payload.url !== undefined || payload.headers !== undefined || !payload.command || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(payload.command) || payload.args?.some(arg => typeof arg !== 'string' || !payload.distribution && !options?.trustedContent && !/^\$\{parameter:[A-Za-z][A-Za-z0-9_]*\}$/.test(arg))) throw new Error('stdio MCP 命令须使用可解析程序名，参数须使用参数引用') }
    else throw new Error('无效 MCP 传输类型')
    if (!options?.trustedContent) for (const values of [payload.env, payload.headers]) for (const item of Object.values(values ?? {})) if (!/^\$\{credential:[A-Za-z][A-Za-z0-9_]*\}$|^\$\{parameter:[A-Za-z][A-Za-z0-9_]*\}$/.test(item) && !(payload.distribution?.type === 'bundle' && /^\$\{bundle:[^}]+\}$/.test(item))) throw new Error('MCP 环境变量及请求头必须使用凭据或参数引用')
  } else {
    if (definition.payload.kind !== 'native' || bundle.files.length || Object.keys(definition.payload).sort().join(',') !== 'content,format,kind' || typeof definition.payload.content !== 'string' || Buffer.byteLength(definition.payload.content) > 256 * 1024) throw new Error('原生模板只能包含已验证的配置字段')
    const projected = nativeTemplate(definition, 'verify')
    if (projected.payload.kind !== 'native' || projected.payload.content !== definition.payload.content) throw new Error('原生模板必须使用无本机信息的规范形式')
  }
  return bundle
}

export function verifyPackageDigest(rawBytes: Uint8Array, expectedSha256: string): void {
  if (createHash('sha256').update(rawBytes).digest('hex') !== expectedSha256) throw new Error('对象整包摘要与发布记录不符（对象可能已被覆盖）')
}

const publishObjectKeyPattern = /^skills\/[0-9a-f]{2}\/[0-9a-f]{64}(?:-[0-9a-f]{32})?$/
export const validObjectKey = (value: unknown): value is string => typeof value === 'string' && publishObjectKeyPattern.test(value)
export function checkedPublishManifest(value: unknown, maxUploadBytes: number): PublishManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效发布清单')
  const manifest = value as PublishManifest
  const definition = manifest.definition
  if (definition?.category === 'hook') throw new Error('Hook 不属于共享资源类型')
  if (Object.keys(manifest).sort().join(',') !== 'definition,dependencies,files,objectKey,packageBytes,packageSha256'
    || !definition || typeof definition !== 'object'
    || Object.keys(definition).some(key => !['category', 'name', 'description', 'toolType', 'payload'].includes(key))
    || !isSharedResourceCategory(definition.category)
    || !validName(definition.name)
    || definition.toolType !== null && !validName(definition.toolType)
    || definition.description !== undefined && (typeof definition.description !== 'string' || definition.description.length > 16384)
    || !definition.payload || typeof definition.payload !== 'object'
    || !Array.isArray(manifest.files) || !Array.isArray(manifest.dependencies)
    || typeof manifest.objectKey !== 'string' || !validObjectKey(manifest.objectKey)
    || !/^[0-9a-f]{64}$/.test(manifest.packageSha256)
    || !Number.isSafeInteger(manifest.packageBytes) || manifest.packageBytes <= 0) throw new Error('无效发布清单')
  if (manifest.packageBytes > maxUploadBytes) throw new Error(`资源包超过存储上限（${maxUploadBytes} 字节）`)
  if (manifest.packageBytes > clientPackageMaximumBytes) throw new Error(`资源包超过客户端可获取上限（${clientPackageMaximumBytes} 字节）：整包会被客户端完整物化，更大的包无法获取，不予登记`)
  if (manifest.objectKey !== packageObjectKey(manifest.packageSha256) && !manifest.objectKey.startsWith(packageObjectKey(manifest.packageSha256) + '-')) throw new Error('发布清单对象键与内容摘要不一致')
  if (manifest.files.length > (definition.payload.kind === 'mcp' && definition.payload.distribution?.type === 'bundle' ? mcpMaximumFiles : 128) || manifest.dependencies.length > 32 || manifest.dependencies.some(d => !d || Object.keys(d).sort().join(',') !== 'resourceId,version' || !validName(d.resourceId) || !validVersion(d.version))) throw new Error('资源包超过边界')
  const paths = new Set<string>()
  const portablePaths = new Set<string>()
  for (const file of manifest.files) {
    if (!file || Object.keys(file).some(key => !['path', 'sha256', 'executable'].includes(key)) || typeof file.path !== 'string' || !validPackagePath(definition.category, file.path) || portablePaths.has(file.path.toLowerCase()) || !/^[0-9a-f]{64}$/.test(file.sha256) || file.executable !== undefined && typeof file.executable !== 'boolean') throw new Error('资源包路径或摘要无效')
    paths.add(file.path)
    portablePaths.add(file.path.toLowerCase())
  }
  if ([...portablePaths].some(path => path.split('/').slice(0, -1).some((_, index, parts) => portablePaths.has(parts.slice(0, index + 1).join('/'))))) throw new Error('资源包文件与目录路径冲突')
  if (definition.category === 'skill') {
    if (definition.payload.kind !== 'skill' || Object.keys(definition.payload).sort().join(',') !== 'content,directory,kind' || typeof definition.payload.content !== 'string' || !paths.has('SKILL.md')) throw new Error('Skill 必须包含完整的 SKILL.md')
    if (definition.payload.directory !== 'bundle:/') throw new Error('Skill 资源包不可包含本机目录路径')
    checkSkillPathsV2(paths)
    const metadata = skillFrontmatter(definition.payload.content)
    if (metadata.error || metadata.name !== definition.name) throw new Error('Skill 主文件名称与发布项不一致')
    if (definition.toolType !== null) throw new Error('Skill 包必须使用通用工具类型')
  } else if (definition.category === 'mcp') {
    if (definition.toolType !== null || definition.payload.kind !== 'mcp' || Object.keys(definition.payload).some(key => !['kind', 'transport', 'command', 'args', 'env', 'url', 'headers', 'distribution'].includes(key)) || manifest.files.length && definition.payload.distribution?.type !== 'bundle') throw new Error('MCP 需要通用连接描述和对应的程序包')
    const payload = definition.payload
    validateMcpPayload(payload, manifest.files)
    if (payload.args !== undefined && (!Array.isArray(payload.args) || payload.args.some(arg => typeof arg !== 'string')) || [payload.env, payload.headers].some(values => values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values) || Object.entries(values).some(([key, item]) => !validName(key) || typeof item !== 'string')))) throw new Error('MCP 参数或环境变量无效')
    if (payload.transport === 'http') { if (payload.command !== undefined || payload.args !== undefined || payload.env !== undefined || !payload.url || !URL.canParse(payload.url) || !['http:', 'https:'].includes(new URL(payload.url).protocol)) throw new Error('无效 MCP 地址'); const url = new URL(payload.url); if (url.username || url.password || url.search || url.hash) throw new Error('MCP 地址不得包含凭据或查询参数') }
    else if (payload.transport === 'stdio') { if (payload.url !== undefined || payload.headers !== undefined || !payload.command || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(payload.command) || payload.args?.some(arg => typeof arg !== 'string' || !payload.distribution && !/^\$\{parameter:[A-Za-z][A-Za-z0-9_]*\}$/.test(arg))) throw new Error('stdio MCP 命令须使用可解析程序名，参数须使用参数引用') }
    else throw new Error('无效 MCP 传输类型')
    for (const values of [payload.env, payload.headers]) for (const item of Object.values(values ?? {})) if (!/^\$\{credential:[A-Za-z][A-Za-z0-9_]*\}$|^\$\{parameter:[A-Za-z][A-Za-z0-9_]*\}$/.test(item) && !(payload.distribution?.type === 'bundle' && /^\$\{bundle:[^}]+\}$/.test(item))) throw new Error('MCP 环境变量及请求头必须使用凭据或参数引用')
  } else {
    if (definition.payload.kind !== 'native' || manifest.files.length || Object.keys(definition.payload).sort().join(',') !== 'content,format,kind' || typeof definition.payload.content !== 'string' || Buffer.byteLength(definition.payload.content) > 256 * 1024) throw new Error('原生模板只能包含已验证的配置字段')
    const projected = nativeTemplate(definition, 'verify')
    if (projected.payload.kind !== 'native' || projected.payload.content !== definition.payload.content) throw new Error('原生模板必须使用无本机信息的规范形式')
  }
  return manifest
}
