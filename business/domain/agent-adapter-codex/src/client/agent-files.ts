// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { homedir } from 'node:os'
import { parse as toml } from 'smol-toml'
import { isPlainObject as object, parseAgentFile, validateAgentFile } from '@icode-teams/internal-agent-adapter-ui/agent-file-parse'
import type { AgentFileDocument, AgentFileRole, AgentFileTarget } from '@icode-teams/internal-agent-adapter-ui/agent-file-contract'
import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/internal-agent-adapter-ui/configuration-messages'
import { isVerifiedCodexVersion } from '../shared/verified-version.js'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const key = (path: string, scope: string) => hash(JSON.stringify([path, scope])).slice(0, 32)
export interface Source { document: AgentFileDocument; full: string | undefined; merge(content: string): string }
export interface AgentFilesRuntime { target: AgentFileTarget; version: string; root: string; nativeRoles?: Array<Record<string, unknown>>; nativeAgentLayers?: Array<{root:string;scope:'user'|'project';enabled?:boolean;disabledReason?:string}>; roleBoundary?:string }
const outsideDirectory = (directory: string, path: string): boolean => {
  const child = relative(directory, path)
  return isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)
}
async function checkedRolePath(path: string, boundary=homedir(), configRoot?:string) {
  let actual:string
  try{actual=await realpath(path)}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Error('Role source references a missing file');throw error}
  for(const root of new Set([boundary,...(configRoot?[configRoot]:[])]))if(!outsideDirectory(root,path)&&!outsideDirectory(await realpath(root),actual))return
  throw new Error('Role source is outside the current system user home or selected project/configuration root')
}

function tomlParts(content: string) {
  const pattern = /^\s*\[([^\]\r\n]+)\]\s*(?:#.*)?$/gm
  const marks = [...content.matchAll(pattern)]
  const segments = [{ start: 0, end: marks[0]?.index ?? content.length, agent: false }]
  for (let i = 0; i < marks.length; i++) segments.push({ start: marks[i].index!, end: marks[i + 1]?.index ?? content.length, agent: /^agents(?:\.|$)/.test(marks[i][1].trim()) })
  return segments
}
function roles(data: Record<string, unknown>, files: string[], builtin = false): AgentFileRole[] {
  return Object.entries(data).filter(([, value]) => object(value)).map(([name, value]) => ({ key: name, name, description: typeof (value as Record<string, unknown>).description === 'string' ? (value as Record<string, unknown>).description as string : '', mode: typeof (value as Record<string, unknown>).mode === 'string' ? (value as Record<string, unknown>).mode as string : 'all', builtin, files: [...files] }))
}
export async function codexSources(runtime: AgentFilesRuntime): Promise<{ sources: Source[]; roles: AgentFileRole[]; settings?: string; diagnostics?: string[]; declarations?: AgentFileRole[] }> {
  const result: Source[] = [], entries: AgentFileRole[] = []
  const diagnostics: string[] = []
  let settings: Source | undefined
  const readOnly = isVerifiedCodexVersion(runtime.version) ? {} : { readOnly: true as const, readOnlyReason: unverifiedVersionReadOnlyReason }
  const make = (path: string, full: string | undefined, content: string, format: AgentFileDocument['format'], scope: AgentFileDocument['scope'], dialect: AgentFileDocument['dialect'], merge: Source['merge'], label: string): Source => ({ document: { key: key(path, `${scope}:${label}`), path, label, content, format, scope, dialect, revision: hash(JSON.stringify([path, full ?? null])), ...readOnly }, full, merge })
  await checkedDirectory(runtime.root)
  if (runtime.target.tool !== 'codex') throw new Error('Codex adapter owns only Codex native files')
  try {
    const path = join(runtime.root, 'config.toml'), full = await readBoundedFile(path)
    const data = toml(full ?? '') as Record<string, unknown>
    if (data.agents !== undefined && !object(data.agents)) throw new Error('Codex agents registration must be a table')
    if (Object.hasOwn(data, 'agents') && !tomlParts(full ?? '').some(part => part.agent)) throw new Error('Inline agents registration requires native file editing outside this scoped editor')
    const content = tomlParts(full ?? '').filter(part => part.agent).map(part => (full ?? '').slice(part.start, part.end)).join('')
    settings = make(path, full, content, 'toml', 'roles', 'codex', draft => {
      const parsed = parseAgentFile(draft, 'toml')
      if (Object.keys(parsed).some(name => name !== 'agents')) throw new Error('This editor owns only Codex agents registration, not other configuration')
      const parts = tomlParts(full ?? ''), first = parts.findIndex(part => part.agent)
      if (first < 0) return `${full ?? ''}${full && !full.endsWith('\n') ? '\n' : ''}${draft}`
      return parts.map((part, i) => i === first ? draft : part.agent ? '' : (full ?? '').slice(part.start, part.end)).join('')
    }, 'config.toml · Agent 注册段')
    result.push(settings)
    for (const role of roles(object(data.agents) ? data.agents : {}, [settings.document.key])) {
      try {
      role.mode = 'subagent'
      const declaration = (data.agents as Record<string, Record<string, unknown>>)[role.key]
      if (declaration.config_file !== undefined) {
        if (typeof declaration.config_file !== 'string') throw new Error('Codex role config_file must be a string')
        const path = resolve(runtime.root, declaration.config_file)
        await checkedRolePath(path,runtime.roleBoundary,runtime.root)
        const full = await readBoundedFile(path)
        if (full === undefined) throw new Error(`Codex role ${role.key} references a missing file`)
        await checkedRolePath(path,runtime.roleBoundary,runtime.root)
        const parsed=parseAgentFile(full, 'toml')
        if(semverAtLeast(runtime.version,'0.161.0')){
          if(parsed.name!==undefined){if(typeof parsed.name!=='string'||!parsed.name.trim())throw new Error('Codex role name must be non-empty');role.key=parsed.name.trim();role.name=role.key}
          if(parsed.description!==undefined){if(typeof parsed.description!=='string'||!parsed.description.trim())throw new Error('Codex role description must be non-empty');role.description=parsed.description.trim()}
        }
        const source = make(path, full, full, 'toml', 'role', 'codex', draft => draft, '角色 TOML')
        source.document.role = role.key; result.push(source); role.files.unshift(source.document.key)
      }
      if(declaration.config_file===undefined){
        const source=make(path,full,content,'toml','roles','codex',settings.merge,'注册角色 '+role.key)
        source.document.role=role.key;result.push(source);role.files.unshift(source.document.key)
      }
      entries.push(role)
      } catch { diagnostics.push(`Codex Agent ${role.key}：引用来源读取失败或不安全`) }
    }
  } catch { diagnostics.push(`${join(runtime.root,'config.toml')}：Agent 注册配置未能读取或解析`) }
    if(runtime.nativeAgentLayers){
      const merged=new Map(entries.map(role=>[role.key,role])),declared=new Set(result.filter(source=>source.document.scope==='role').map(source=>source.document.path))
      const declarations:AgentFileRole[]=[]
      for(const source of result)source.document.activation='effective'
      for(const layer of runtime.nativeAgentLayers){
        const inactive=layer.enabled===false,reason=inactive?'项目声明／未启用／只读':undefined
        if(layer.scope==='project'){
          let project:Awaited<ReturnType<typeof codexSources>>
          try{project=await codexSources({target:runtime.target,version:runtime.version,root:layer.root,roleBoundary:dirname(layer.root)})}
          catch(error){const code=(error as NodeJS.ErrnoException).code;diagnostics.push(`项目声明读取失败 ${layer.root}：${code==='EACCES'||code==='EPERM'||code==='ENOENT'?code:'格式或引用无效'}`);continue}
          diagnostics.push(...(project.diagnostics??[]).map(message=>`项目声明读取失败 ${layer.root}：${message}`))
          for(const source of project.sources){
            source.document.readOnly=true;source.document.readOnlyReason=reason??'项目 Agent · 只读';source.document.sourceScope='project';source.document.activation=inactive?'inactive':'effective';source.document.activationReason=inactive?layer.disabledReason:undefined
            if(source.document.scope==='role')declared.add(source.document.path)
            if(!inactive||source.document.content.trim())result.push(source)
          }
          for(const role of project.roles){
            if(inactive){declarations.push(role);continue}
            const previous=merged.get(role.key),ownFile=role.files.some(key=>project.sources.find(source=>source.document.key===key)?.document.scope==='role')
            const inherited=previous?.files.filter(key=>result.find(source=>source.document.key===key)?.document.scope==='role')??[]
            merged.set(role.key,{...role,description:role.description||previous?.description||'',files:ownFile?role.files:[...inherited,...role.files]})
          }
        }
        const scan=async(directory:string)=>{
          if(!await checkedDirectory(directory))return
          const files=await readdir(directory,{withFileTypes:true})
          for(const file of files.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
            if(result.length>500)throw new Error('Codex Agent inventory exceeds the supported size')
            const path=join(directory,file.name)
            try {
            if(file.isSymbolicLink())throw new Error('Linked Codex Agent sources require explicit source resolution')
            if(file.isDirectory()){await scan(path);continue}
            if(!file.isFile()||!file.name.endsWith('.toml')||declared.has(path))continue
            await checkedRolePath(path,layer.scope==='project'?dirname(layer.root):runtime.root)
            const full=await readBoundedFile(path)
            if(full===undefined)throw new Error('Codex Agent source changed during discovery')
            let data:Record<string,unknown>
            try{data=parseAgentFile(full,'toml')}
            catch{diagnostics.push(`Codex 忽略无效 Agent 来源 ${path}：TOML 格式无效`);continue}
            const missing=['name','developer_instructions'].find(field=>typeof data[field]!=='string'||!(data[field] as string).trim())
            if(missing||data.description!==undefined&&(typeof data.description!=='string'||!data.description.trim())){diagnostics.push(`Codex 忽略无效 Agent 来源 ${path}：requires ${missing??'a non-empty description'}`);continue}
            const name=(data.name as string).trim(),source=make(path,full,full,'toml','role','codex',draft=>draft,'独立 Agent TOML')
            source.document.readOnly=true;source.document.readOnlyReason=reason??'独立 Agent 格式 · 只读';source.document.sourceScope=layer.scope;source.document.role=name;source.document.activation=inactive?'inactive':'effective';source.document.activationReason=inactive?layer.disabledReason:undefined
            if(inactive){result.push(source);declarations.push({key:name,name,description:typeof data.description==='string'?data.description:'',mode:'subagent',builtin:false,source:'file',files:[source.document.key]});continue}
            const previous=merged.get(name),sameLayer=previous&&previous.files.some(key=>result.find(value=>value.document.key===key)?.document.path.startsWith(layer.root+sep))
            if(sameLayer){diagnostics.push(`Codex 忽略同一配置层的重复 Agent ${name}：${path}`);continue}
            const description=typeof data.description==='string'?data.description.trim():previous?.description
            if(!description){diagnostics.push(`Codex 忽略无效 Agent 来源 ${path}：requires description`);continue}
            result.push(source)
            merged.set(name,{key:name,name,description,mode:'subagent',builtin:false,source:'file',files:[source.document.key]})
            } catch { diagnostics.push(`${path}：Agent 来源读取失败或不安全`) }
          }
        }
        try { await scan(join(layer.root,'agents')) }
        catch { diagnostics.push(`${join(layer.root,'agents')}：Agent 目录未能读取`) }
      }
      if(diagnostics.length)for(const source of result)if(source.document.activation==='effective')delete source.document.activation
      return {sources:result,roles:[...merged.values()],settings:settings?.document.key,diagnostics,declarations}
    }
    return { sources: result, roles: entries, settings: settings?.document.key, diagnostics }
}
export async function validateCodexSaved(source: Source, content: string, runtime: AgentFilesRuntime) {
  if (source.document.scope !== 'roles') return
  const configuration = toml(content) as Record<string, unknown>
  for (const declaration of Object.values(object(configuration.agents) ? configuration.agents : {})) {
    if (!object(declaration) || declaration.config_file === undefined) continue
    if (typeof declaration.config_file !== 'string') throw new Error('Codex role config_file must be a string')
    const path = resolve(runtime.root, declaration.config_file)
    await checkedRolePath(path,undefined,runtime.root)
    const roleContent = await readBoundedFile(path)
    if (roleContent === undefined) throw new Error('Registered Codex role references a missing file; original registration remains unchanged')
    await checkedRolePath(path,undefined,runtime.root)
    validateAgentFile({ ...source.document, scope: 'role', role: undefined }, roleContent)
  }
}
