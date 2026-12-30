// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { codeHookCandidates, type CodeHook } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-code'
import { createHash } from 'node:crypto'
import { runtimeContextDigest } from '@icode-teams/plugin-sdk/node/local-terminal'
import { readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, relative } from 'node:path'
import { applyEdits, modify, parseTree, findNodeAtLocation } from 'jsonc-parser'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import type { AgentFilesRuntime, Source } from '@icode-teams/plugin-sdk/node/configuration-files'
import type { AgentFileDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import { configurationIssue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import { openCodeCategories, openCodeFileDialect, openCodeVersionDialect, parseOpenCodeConfiguration, skillMetadata, validateOpenCodeConfiguration, type OpenCodeCategory, type OpenCodeConfiguration } from './configuration-contract.js'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedOpenCodeVersion } from '../shared/verified-version.js'
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const configurationBinding = (runtime: AgentFilesRuntime & { launchBinding: string }, entry: string, target: string) => runtimeContextDigest({ adapterId: 'opencode', entry, target, launchBinding: runtime.launchBinding, configRoot: runtime.root, version: runtime.version })
export async function openCodeCategorySources(runtime: AgentFilesRuntime, requested?: OpenCodeCategory|'hook', discovery: {cwd?:string;home?:string} = {}) {
  if (!await checkedDirectory(runtime.root)) throw new Error('OpenCode user configuration directory is unavailable')
  const readOnly = isVerifiedOpenCodeVersion(runtime.version) ? {} : {readOnly: true as const, readOnlyReason: unverifiedVersionReadOnlyReason}
  const sources: Source[] = [], files: OpenCodeConfiguration['files'] = [], resources: OpenCodeConfiguration['resources'] = {model: [], skill: [], mcp: [], plugin: []}
  let model: string | undefined
  const hooks: CodeHook[] = []
  const diagnostics:string[]=[]
  let pluginBytes = 0
  const make = (path: string, full: string | undefined, content: string, category: OpenCodeCategory, label: string, dialect: AgentFileDocument['dialect'], merge: Source['merge'], format: AgentFileDocument['format'] = 'jsonc') => {
    const key = hash([path, category]).slice(0, 32)
    const document: AgentFileDocument = {key, path, content, label, dialect, format, scope: 'role', revision: hash([path, full ?? null]), ...(full === undefined ? {newFile: true} : {}), ...readOnly}
    const source = {document, full, merge}; sources.push(source)
    files.push({key, path, label, category, dialect: dialect as 'opencode-v1' | 'opencode-v2'})
    return source
  }
  const v2Skills=openCodeVersionDialect(runtime.version)==='opencode-v2',home=discovery.home??homedir(),cwd=discovery.cwd??runtime.root
  if(!isAbsolute(home)||!isAbsolute(cwd))throw new Error('OpenCode Skill context requires absolute paths')
  const ancestors:string[]=[]
  if(discovery.cwd){let directory=resolve(cwd);for(;;){ancestors.unshift(directory);const parent=dirname(directory);if(parent===directory)break;directory=parent}}
  const roots = v2Skills?[
    join(home,'.claude','skills'),...ancestors.map(dir=>join(dir,'.claude','skills')),
    join(home,'.agents','skills'),...ancestors.map(dir=>join(dir,'.agents','skills')),
    join(runtime.root,'skills'),...ancestors.map(dir=>join(dir,'.opencode','skills')),
  ]:[join(runtime.root, 'skill'), join(runtime.root, 'skills')]
  const projectRoots=new Set(ancestors.flatMap(dir=>['.opencode','.agents','.claude'].map(name=>join(dir,name,'skills'))).filter(path=>![join(home,'.agents','skills'),join(home,'.claude','skills')].includes(path)))
  const found: Array<{path: string; full: string | undefined}> = []
  let incomplete = false
  for (const filename of requested==='hook'?[]:['opencode.json', 'opencode.jsonc']) {
    const path = join(runtime.root, filename)
    try { const full = await readBoundedFile(path); if (full !== undefined) found.push({path, full}) }
    catch (error) { incomplete=true; diagnostics.push(`${path}：配置文件未能读取`);for(const category of requested?openCodeCategories.filter(value=>value===requested):openCodeCategories){const key=hash([path,category]).slice(0,32);files.push({key,path,label:filename,category,dialect:openCodeVersionDialect(runtime.version)??'opencode-v2',issue:configurationIssue(error,{path,resourceId:key,scope:'document'})})} }
  }
  if (!found.length&&!incomplete&&requested!=='hook') found.push({path: join(runtime.root, 'opencode.jsonc'), full: undefined})
  for (const {path, full} of found) {
    try {
    const data = parseOpenCodeConfiguration(full ?? '{}'), dialect = full===undefined?openCodeVersionDialect(runtime.version)??'opencode-v2':openCodeFileDialect(runtime.version,data), v1 = dialect === 'opencode-v1'
    const properties: Record<OpenCodeCategory, string[]> = {model: ['model', ...(v1 ? ['small_model', 'provider', 'enabled_providers', 'disabled_providers'] : ['providers'])], skill: ['skills', v1 ? 'permission' : 'permissions'], mcp: ['mcp', v1 ? 'permission' : 'permissions'], plugin: [v1 ? 'plugin' : 'plugins']}
    for (const category of requested?openCodeCategories.filter(category=>category===requested):openCodeCategories) {
      const tree = parseTree(full ?? '{}', [], {allowTrailingComma: true})!
      const content = '{\n' + properties[category].filter(key => Object.hasOwn(data, key)).map(key => { const node = findNodeAtLocation(tree, [key])!; return '  ' + JSON.stringify(key) + ': ' + full!.slice(node.offset, node.offset + node.length) }).join(',\n') + '\n}'
      const source = make(path, full, content, category, `${path.split(/[\\/]/).at(-1)} · ${category} 原生配置段`, dialect, draft => {
        const value = parseOpenCodeConfiguration(draft)
        if (Object.keys(value).some(key => !properties[category].includes(key))) throw new Error('此编辑器只能修改当前配置类别的原生字段')
        let result = full ?? '{}\n'
        for (const key of properties[category]) {
          const original = findNodeAtLocation(parseTree(result, [], {allowTrailingComma: true})!, [key])
          const edited = findNodeAtLocation(parseTree(draft, [], {allowTrailingComma: true})!, [key])
          if (original && edited) result = result.slice(0, original.offset) + draft.slice(edited.offset, edited.offset + edited.length) + result.slice(original.offset + original.length)
          else result = applyEdits(result, modify(result, [key], value[key], {formattingOptions: {insertSpaces: true, tabSize: 2}}))
        }
        return result
      })
      try { validateOpenCodeConfiguration(source.document, content) }
      catch { diagnostics.push(`${path} · ${category}：存在无效配置项，请检查原文件`);files.at(-1)!.issue={path,resourceId:source.document.key,scope:'document',code:'invalid',message:'部分设置有误，请检查原始配置文件。'} }
      const scope = '当前系统用户 · 所有工作目录；项目配置可覆盖'
      if (category === 'model') {
        if (typeof data.model === 'string') model = data.model
        const providers = data[v1 ? 'provider' : 'providers']
        if (object(providers)) for (const [name, provider] of Object.entries(providers)) {
          try { validateOpenCodeConfiguration(source.document, JSON.stringify({[v1?'provider':'providers']:{[name]:provider}})) }
          catch { diagnostics.push(`${path} · Provider ${name}：声明无效`); continue }
          const models = object(provider) && object(provider.models) ? Object.keys(provider.models) : []
          resources.model.push({name, description: `${models.length} 个用户定义模型${models.length ? ' · ' + models.join('、') : ''}`, key: source.document.key, path, scope})
        }
      } else if (category === 'mcp') {
        const mcp = object(data.mcp) ? data.mcp : {}, servers = v1 ? mcp : object(mcp.servers) ? mcp.servers : {}
        for (const [name, server] of Object.entries(servers)) {
          try { validateOpenCodeConfiguration(source.document, JSON.stringify({mcp:v1?{[name]:server}:{servers:{[name]:server}}})) }
          catch { diagnostics.push(`${path} · MCP ${name}：设置有误`); resources.mcp.push({name,description:'设置有误',key:source.document.key,path,scope,issue:{path,resourceId:source.document.key+'/mcp/'+encodeURIComponent(name),scope:'document',code:'invalid',message:'此 MCP 的设置有误，请检查连接方式、地址或启动命令。'}});continue }
          if(object(server))resources.mcp.push({name, description: `${server.type} · ${(v1 ? server.enabled !== false : server.disabled !== true) ? '配置启用' : '配置停用'}（未探测连接）`, key: source.document.key, path, scope})
        }
      } else if (category === 'plugin') {
        const plugins = data[v1 ? 'plugin' : 'plugins']
        if (Array.isArray(plugins)) for (const plugin of plugins) {
          try { validateOpenCodeConfiguration(source.document,JSON.stringify({[v1?'plugin':'plugins']:[plugin]})) }
          catch { diagnostics.push(`${path}：Plugin 声明无效`); continue }
          const name = typeof plugin === 'string' ? plugin : Array.isArray(plugin) ? String(plugin[0]) : object(plugin) ? String(plugin.package) : ''
          resources.plugin.push({name, description: /^file:|^\.\.?\/|^\//.test(name) ? '本地声明 · 相对路径以此配置文件目录为准' : '包声明 · 原生运行时安装 / 加载', key: source.document.key, path, scope})
        }
      } else {
        const configured = v1 && object(data.skills) ? [...(Array.isArray(data.skills.paths) ? data.skills.paths : []), ...(Array.isArray(data.skills.urls) ? data.skills.urls : [])] : Array.isArray(data.skills) ? data.skills : []
        for (const item of configured) {
          if (typeof item !== 'string') continue
          if (/^https?:\/\//.test(item)) resources.skill.push({name: item, description: 'URL 发现源 · 此处未下载，不计作已安装 Skill', key: source.document.key, scope})
          else roots.push(item.startsWith('~/') ? join(home, item.slice(2)) : isAbsolute(item) ? item : resolve(v2Skills?cwd:runtime.root, item))
        }
      }
    }
    } catch { incomplete=true; diagnostics.push(`${path}：配置格式错误，原文仍可查看`)
      for(const category of requested?openCodeCategories.filter(value=>value===requested):openCodeCategories){
        if(files.some(file=>file.path===path&&file.category===category))continue
        const source=make(path,full,full??'',category,basename(path),openCodeVersionDialect(runtime.version)??'opencode-v2',draft=>draft)
        source.document.rawFile=true
        source.document.issue={path,resourceId:source.document.key,scope:'document',code:'format',message:'配置格式错误，请在原始配置文件中修复。'}
        Object.assign(files.at(-1)!,{rawOnly:true,issue:source.document.issue})
      }
    }
  }
  if(v2Skills&&(!requested||requested==='skill'))for(const directory of [...ancestors,...ancestors.map(dir=>join(dir,'.opencode'))])for(const filename of ['opencode.json','opencode.jsonc']){
    const path=join(directory,filename)
    try{
    const content=await readBoundedFile(path);if(content===undefined)continue
    const data=parseOpenCodeConfiguration(content)
    if(data.skills!==undefined&&!Array.isArray(data.skills))throw new Error('Malformed project Skill sources')
    for(const item of data.skills??[]){if(typeof item!=='string')throw new Error('Malformed project Skill source');if(!/^https?:\/\//.test(item)){const path=item.startsWith('~/')?join(home,item.slice(2)):resolve(cwd,item);roots.push(path);projectRoots.add(path)}}
    }catch(error){diagnostics.push(`${path}: ${error instanceof Error?error.message:String(error)}`)}
  }
  const seenFiles = new Map<string,OpenCodeConfiguration['resources']['skill'][number]>()
  const selected=new Map<string,string>(),canonicalRoot=await realpath(runtime.root)
  let visited = 0
  const scan = async (directory: string, base: string, depth=0):Promise<void> => {
    if (!await checkedDirectory(directory)) return
    const entries = await readdir(directory, {withFileTypes: true})
    const boundary=v2Skills&&entries.some(entry=>entry.name==='SKILL.md')
    for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
      if (++visited > 2000) throw new Error('OpenCode Skill inventory exceeds the supported size')
      if(v2Skills&&(entry.name.startsWith('.')||entry.name==='node_modules'||boundary&&entry.name!=='SKILL.md'))continue
      const path = join(directory, entry.name)
      try {
      if (entry.isSymbolicLink()) throw new Error('Linked Skill sources require explicit source resolution')
      if (entry.isDirectory()) {if(!v2Skills||depth<6)await scan(path, base,depth+1); continue}
      if (!entry.isFile() || !(entry.name === 'SKILL.md' || directory === base && entry.name.endsWith('.md'))) continue
      const actual = await realpath(path)
      const canonical=process.platform==='win32'?actual.toLowerCase():actual,seen=seenFiles.get(canonical)
      if (seen) {if(seen.skillId&&seen.key)selected.set(seen.skillId,seen.key);continue}
      const content = await readBoundedFile(path)
      if (content === undefined) throw new Error('OpenCode Skill source changed during reading')
      const metadata = skillMetadata(content), skillId=entry.name==='SKILL.md'?basename(directory):entry.name.slice(0,-3)
      const name = typeof metadata.name === 'string' ? metadata.name : v2Skills?skillId:directory===base?entry.name.slice(0,-3):undefined
      if (!name) continue
      const source = make(path, content, content, 'skill', `${name} · Skill Markdown`, 'opencode-v2', draft => draft, 'markdown')
      const local=relative(canonicalRoot,actual),external=local==='..'||local.startsWith('..'+(process.platform==='win32'?'\\':'/'))||isAbsolute(local)
      const project=projectRoots.has(base)
      if(external){source.document.readOnly=true;source.document.readOnlyReason=project?'项目 Skill 来源 · 只读':'共享 Skill 来源 · 只读';source.document.sourceScope=project?'project':'shared'}
      resources.skill.push({name, ...(v2Skills?{skillId}:{}), canonicalSourceId: actual, description: typeof metadata.description === 'string' ? metadata.description : '原生 Skill 文件', path, key: source.document.key, scope: external?project?'当前项目 · 只读':'全局共享 · 只读':'当前系统用户'})
      seenFiles.set(canonical,resources.skill.at(-1)!);if(v2Skills)selected.set(skillId,source.document.key)
      }catch(error){diagnostics.push(`${path}: ${error instanceof Error?error.message:String(error)}`)}
    }
  }
  for (const root of !requested||requested==='skill'?roots:[]) {
    resources.skill.push({name: root, path: root, description: '本地发现目录 · 不代表运行时已加载', scope: '按当前工作目录读取'})
    try{await scan(root, root)}catch(error){diagnostics.push(`${root}: ${error instanceof Error?error.message:String(error)}`)}
  }
  if(v2Skills){
    for(const row of resources.skill)if(row.skillId&&row.key)row.description+=' · '+(selected.get(row.skillId)===row.key?'本地声明优先来源（运行时未核验）':'被同 ID 本地声明覆盖')
    resources.skill.sort((a,b)=>Number(!!b.skillId&&selected.get(b.skillId)===b.key)-Number(!!a.skillId&&selected.get(a.skillId)===a.key))
  }
  for (const directory of !requested||requested==='plugin'||requested==='hook'?['plugin', 'plugins']:[]) {
    const root = join(runtime.root, directory)
    try {
    if (!await checkedDirectory(root)) continue
    for (const entry of await readdir(root, {withFileTypes: true})) {
      try {
      if (entry.isSymbolicLink()) throw new Error('Linked Plugin sources require explicit source resolution')
      if (entry.isFile() && /\.(ts|js)$/.test(entry.name)) {
        const path = join(root, entry.name), content = await readBoundedFile(path)
        if (content === undefined) throw new Error('OpenCode Plugin changed during reading')
        pluginBytes += Buffer.byteLength(content)
        if (pluginBytes > 1024 * 1024) throw new Error('OpenCode Plugin source inventory exceeds the supported size')
        hooks.push(...codeHookCandidates(content, path, 'opencode'))
        resources.plugin.push({name: entry.name, path, description: '本地自动发现 · 源码文件（此页不执行插件）', scope: '当前系统用户 · 所有工作目录'})
      }
      } catch { diagnostics.push(`${join(root,entry.name)}：Plugin 来源未能读取`) }
    }
    } catch { diagnostics.push(`${root}：Plugin 目录未能读取`) }
  }
  return {sources, roles: [], files, resources, model:incomplete?undefined:model, hooks, diagnostics}
}
