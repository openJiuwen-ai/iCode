// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join, relative, isAbsolute } from 'node:path'
import { readdir, realpath, lstat } from 'node:fs/promises'
import { dump } from 'js-yaml'
import { loadChrysYaml as load } from '@icode-teams/internal-agent-domain/chrys-yaml'
import type { ChrysConfigurationDocument } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { checkedDirectory, readBoundedFile, revision } from './files.js'
import { nativeAgents, saveNativeAgent } from './native-agent.js'
import { patchChrysConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration-fields'
import { assertProtectedAgentFields } from '../../shared/chrys-agent.js'
import type { ChrysInstallation } from '../discovery.js'
import { nativeProfileFiles, NativeConfigurationParserError, type NativeConfigurationParser } from './native-parser.js'
import type { NativeAgentInventory } from './native-agent.js'
import { supportsBuiltinProfileSource, usesProtectedBuiltinPrompts } from '../version.js'

export interface NativeProfiles { builtinDirectory: string; protectedPrompts: boolean }
export type ConfigurationProfileSource = NativeProfiles | { unavailable: true }

export async function installationNativeProfileSource(installation: Pick<ChrysInstallation, 'paths' | 'version'>) {
  const runtime = installation.paths.pyappRuntime
  const source = await nativeProfileSource(runtime?.confidence === 'verified' ? runtime.path : undefined, installation.version ?? '')
  if (usesProtectedBuiltinPrompts(installation.version) && !source) throw new Error('所选 iCode 的内置角色模板无法验证，请重新检查该实例的运行时安装')
  return source
}

export async function nativeProfileSource(prefix: string | undefined, version: string): Promise<NativeProfiles | undefined> {
  if (!prefix || !supportsBuiltinProfileSource(version)) return undefined
  const sites: string[] = []
  if (process.platform === 'win32') sites.push(join(prefix, 'Lib', 'site-packages'))
  else if (await checkedDirectory(join(prefix, 'lib'))) {
    for (const name of await readdir(join(prefix, 'lib'))) if (/^python\d+\.\d+$/.test(name)) sites.push(join(prefix, 'lib', name, 'site-packages'))
  }
  const found: NativeProfiles[] = []
  for (const site of sites) {
    if (!await checkedDirectory(site)) continue
    const names = await readdir(site)
    if (names.length > 2000) throw new Error('iCode package directory exceeds the supported size')
    const metadata = names.filter(name => /^icode[_-]tui-.*\.dist-info$/i.test(name))
    if (!metadata.length) continue
    if (metadata.length !== 1) throw new Error('iCode distribution identity is ambiguous')
    await checkedDirectory(join(site,metadata[0]))
    const text = await readBoundedFile(join(site, metadata[0], 'METADATA'))
    if (!text || !/^Name: icode[-_]tui\s*$/im.test(text) || text.match(/^Version: (.+)$/m)?.[1].trim() !== version) throw new Error('iCode package version differs from the selected installation')
    const builtinDirectory = join(site, 'chrys', 'service', 'profiles', 'agents', 'builtins')
    if (!await checkedDirectory(builtinDirectory)) throw new Error('Selected iCode builtin Agent sources are missing')
    const child=relative(await realpath(prefix),await realpath(builtinDirectory))
    if(isAbsolute(child)||child==='..'||child.startsWith('../')||child.startsWith('..\\'))throw new Error('iCode package source escapes the selected runtime')
    found.push({ builtinDirectory, protectedPrompts: usesProtectedBuiltinPrompts(version) })
  }
  if (found.length > 1) throw new Error('iCode package source is ambiguous')
  return found[0]
}

const snapshots=new Map<string,{identity:string;documents:NativeAgentInventory}>()
async function directoryIdentity(directory:string) {
  if(!await checkedDirectory(directory))return []
  const names=nativeProfileFiles(await readdir(directory),true)
  if(names.length>500)throw new Error('iCode Agent source directory exceeds the supported size')
  const identities:string[]=[]
  for(let start=0;start<names.length;start+=32)identities.push(...await Promise.all(names.slice(start,start+32).map(async name=>{const info=await lstat(join(directory,name),{bigint:true});return [name,info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs,info.mode].join(':')})))
  return identities
}
export async function readNativeProfiles(root: string, source: ConfigurationProfileSource, parser?: NativeConfigurationParser, signal?: AbortSignal): Promise<NativeAgentInventory> {
  signal?.throwIfAborted()
  if ('unavailable' in source) {
    const users = await nativeAgents(root, join(root, 'agents'), parser, true, signal)
    const issue = { kind: 'agent' as const, path: join(root, 'agents'), code: 'read' as const, message: 'iCode 内置角色来源无法验证，当前仅显示可读取的用户 Agent 配置。' }
    users.issues.push(issue)
    for (const document of users) { document.issues = [issue]; document.protectedFields = [['instructions'], ['compaction', 'last_words_template']] }
    return users
  }
  const identities = async () => {
    const values = await Promise.allSettled([directoryIdentity(source.builtinDirectory),directoryIdentity(join(root,'agents'))])
    return values.every(value=>value.status==='fulfilled') ? JSON.stringify(values.map(value=>(value as PromiseFulfilledResult<string[]>).value)) : undefined
  }
  const key=JSON.stringify([root,source,!!parser]),identity=await identities()
  const cached=snapshots.get(key)
  signal?.throwIfAborted()
  if(!parser && identity!==undefined && cached?.identity===identity)return structuredClone(cached.documents)
  const documents=await readProfileFiles(root,source,parser,signal)
  const after=await identities()
  signal?.throwIfAborted()
  if(identity!==undefined && after!==identity)throw new Error('iCode Agent sources changed while reading; read the configuration again')
  if(snapshots.size>=32)snapshots.clear()
  if(!parser && identity!==undefined && !documents.issues.length)snapshots.set(key,{identity,documents})
  return structuredClone(documents)
}

async function readProfileFiles(root: string, source: NativeProfiles, parser?: NativeConfigurationParser, signal?: AbortSignal): Promise<NativeAgentInventory> {
  let incompleteLayer = false
  const readLayer = async (directory: string): Promise<NativeAgentInventory> => {
    try { return await nativeAgents(root, directory, parser, true, signal) }
    catch (error) {
      signal?.throwIfAborted()
      if (error instanceof NativeConfigurationParserError) throw error
      incompleteLayer = true
      return Object.assign([] as ChrysConfigurationDocument[], { issues: [{kind:'agent' as const,path:directory,code:'read' as const,message:`${directory}：Agent 来源读取失败，其他来源仍可查看`}] })
    }
  }
  const builtins = await readLayer(source.builtinDirectory), users = await readLayer(join(root, 'agents'))
  const builtinMap = new Map(builtins.map(document => [document.resource.key, document]))
  const invalidBuiltins = new Set<string>()
  const result = new Map<string, ChrysConfigurationDocument>()
  for (const document of builtins) {
    const profile = load(document.content) as Record<string, unknown>
    if (typeof profile.id !== 'string' || !profile.id) {
      builtins.issues.push({kind:'agent',path:document.path??source.builtinDirectory,code:'invalid',message:`${document.resource.name}：内置角色缺少稳定身份`})
      invalidBuiltins.add(document.resource.key)
      builtinMap.delete(document.resource.key)
      continue
    }
    result.set(document.resource.key, { ...document, resource: {...document.resource,builtin:true}, path: undefined, source:'runtime-profile', revision:revision(JSON.stringify([document.revision,source,'no-user-override'])) })
  }
  for (const document of users) result.set(document.resource.key, {...document,resource:{...document.resource,builtin:builtinMap.has(document.resource.key)}})
  for (const [name, document] of result) {
    if (incompleteLayer || invalidBuiltins.has(name)) result.set(name, {...document, readOnly:true, resource:{...document.resource,readOnly:true}, issues:[...document.issues??[],...builtins.issues,...users.issues]})
  }
  if (source.protectedPrompts) for (const [name, document] of result) {
    const builtin=builtinMap.get(name)
    if (!builtin) continue
    const profile=load(document.content) as Record<string, unknown>, template=load(builtin.content) as Record<string, unknown>
    profile.instructions=template.instructions ?? ''
    profile.compaction={...(typeof profile.compaction==='object'&&profile.compaction?profile.compaction:{}),last_words_template:(template.compaction as Record<string,unknown>|undefined)?.last_words_template ?? ''}
    result.set(name,{...document,content:dump(profile,{noRefs:true,lineWidth:-1}),protectedFields:[['instructions'],['compaction','last_words_template']],revision:revision(JSON.stringify([document.revision,builtin.revision,source]))})
  }
  return Object.assign([...result.values()], { issues: [...builtins.issues, ...users.issues] })
}

export async function saveBuiltinAgent(root: string, current: ChrysConfigurationDocument, draft: string, source: NativeProfiles, parser?: NativeConfigurationParser, signal?: AbortSignal) {
  assertProtectedAgentFields(current.content, draft, current.protectedFields ?? [])
  const before = load(current.content) as Record<string, unknown>, after = load(draft) as Record<string, unknown>
  const users = await nativeAgents(root, join(root, 'agents'), parser, true, signal)
  const user = users.find(row => row.resource.key === current.resource.key)
  if (user?.readOnly) throw new Error('Agent 来源冲突，请先处理重复定义')
  let content = user?.content ?? current.content
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
  const patch = (old: unknown, next: unknown, path: string[]) => {
    if (JSON.stringify(old) === JSON.stringify(next)) return
    if (object(old) && object(next)) for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) patch(old[key], next[key], [...path, key])
    else content = patchChrysConfiguration(content, 'yaml', path, next)
  }
  patch(before, after, [])
  if (!user) for (const path of current.protectedFields ?? []) content = patchChrysConfiguration(content, 'yaml', path, undefined)
  const verify = async () => {
    const fresh = (await readNativeProfiles(root, source, parser, signal)).find(row => row.resource.key === current.resource.key)
    if (!fresh || fresh.readOnly || fresh.revision !== current.revision) throw new Error('Agent 或内置模板已变化或无法核验，请重新读取后保存')
  }
  await verify()
  const saved = await saveNativeAgent(root, current.resource, content, user?.revision ?? null, parser, signal, verify)
  try {
    const readback = (await readNativeProfiles(root, source)).find(row => row.resource.key === current.resource.key)
    if (!readback) throw new Error('Committed Agent unavailable')
    return { ...readback, saveNotice: saved.saveNotice, issues: saved.issues }
  } catch {
    return { ...saved, protectedFields: current.protectedFields, saveNotice: '已保存；角色生效信息暂未回读，请重新读取后继续修改。' }
  }
}
