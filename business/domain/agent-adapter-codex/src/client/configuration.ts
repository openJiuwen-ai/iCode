// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { stat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { CodexAppServer, CodexRpcError } from './app-server.js'
import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import type { CodexConfigurationSummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

type Category='model'|'skill'|'mcp'|'hook'
type RecordValue = Record<string, unknown>
const record = (value: unknown): value is RecordValue => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function readCodexConfiguration(command: string, configRoot: string, category?: undefined, cwd?: string, version?: string, deadlineMs?: number, shared?: CodexAppServer): Promise<CodexConfigurationSummary>
export function readCodexConfiguration(command: string, configRoot: string, category: 'model' | 'skill' | 'mcp' | 'hook', cwd?: string, version?: string, deadlineMs?: number, shared?: CodexAppServer): Promise<Partial<CodexConfigurationSummary>>
export async function readCodexConfiguration(command: string, configRoot: string, category?: 'model' | 'skill' | 'mcp' | 'hook', cwd = homedir(), version?: string, deadlineMs?: number, shared?: CodexAppServer): Promise<Partial<CodexConfigurationSummary>> {
  if(!isAbsolute(cwd)||!(await stat(cwd)).isDirectory())throw new Error('Codex 工作目录必须是有效的绝对目录')
  const connection = shared ?? new CodexAppServer(command, configRoot, undefined, undefined, {cwd,deadlineMs})
  const timings:Array<{method:string;elapsedMs:number}>=[]
  const request=async(method:string,params:unknown,timeoutMs:number)=>{const started=performance.now();const result=await connection.request(method,params,timeoutMs,deadlineMs);timings.push({method,elapsedMs:Math.round(performance.now()-started)});return result}
  try {
    if(!shared)await connection.start()
    const readMcp = async () => {
      const data: unknown[] = [], cursors = new Set<string>(), started = performance.now()
      let cursor: string | undefined
      do {
        const remaining = 20_000 - (performance.now() - started)
        if (remaining <= 0) throw new Error('Codex MCP 分页查询超时；已读取的页面不作为完整清单')
        const value = await request('mcpServerStatus/list', {limit:100,...(cursor?{cursor}:{}),...(semverAtLeast(version,'0.161.0')?{detail:'toolsAndAuthOnly'}:{})}, remaining)
        if(!record(value)||!Array.isArray(value.data)||value.nextCursor!==undefined&&value.nextCursor!==null&&typeof value.nextCursor!=='string')throw new Error('Codex returned an invalid MCP page')
        data.push(...value.data)
        if(data.length>500)throw new Error('Codex MCP inventory exceeds the supported size')
        cursor=typeof value.nextCursor==='string'?value.nextCursor:undefined
        if(cursor){if(cursors.has(cursor))throw new Error('Codex MCP pagination cursor repeated');cursors.add(cursor)}
      } while(cursor)
      return {data}
    }
    const [configValue, skillsValue, mcpValue, hooksValue] = await Promise.all([
      (!category || category === 'model') ? request('config/read', { cwd, includeLayers: false }, 20_000) : Promise.resolve(undefined),
      (!category || category === 'skill') ? request('skills/list', { cwds: [cwd], forceReload: true }, 20_000) : Promise.resolve(undefined),
      (!category || category === 'mcp') ? readMcp() : Promise.resolve(undefined),
      category === 'hook' ? request('hooks/list', { cwds: [cwd] }, 20_000) : Promise.resolve(undefined),
    ])
    if ((!category || category === 'model') && (!record(configValue) || !record(configValue.config))) throw new Error('Codex returned an invalid configuration response')
    if ((!category || category === 'skill') && (!record(skillsValue) || !Array.isArray(skillsValue.data))) throw new Error('Codex returned an invalid skill response')
    if ((!category || category === 'mcp') && (!record(mcpValue) || !Array.isArray(mcpValue.data))) throw new Error('Codex returned an invalid MCP response')
    const skills: CodexConfigurationSummary['skills'] = [], skillDiagnostics:string[]=[]
    for (const group of (record(skillsValue) ? skillsValue.data as unknown[] : [])) {
      if (!record(group) || !Array.isArray(group.skills)) throw new Error('Codex returned an invalid skill group')
      if(group.errors!==undefined){
        if(!Array.isArray(group.errors))throw new Error('Codex returned invalid Skill diagnostics')
        for(const error of group.errors){if(!record(error)||typeof error.path!=='string'||typeof error.message!=='string')throw new Error('Codex returned an invalid Skill diagnostic');skillDiagnostics.push(`${error.path}: ${error.message}`)}
      }
      for (const raw of group.skills) {
        if (!record(raw) || typeof raw.name !== 'string' || typeof raw.path !== 'string' || typeof raw.enabled !== 'boolean') throw new Error('Codex returned an invalid skill')
        if (skills.length >= 500) throw new Error('Codex skill inventory exceeds the supported size')
        let canonicalSourceId: string | undefined
        try { const path = await realpath(raw.path); canonicalSourceId = process.platform === 'win32' ? path.toLowerCase() : path }
        catch (error) { skillDiagnostics.push(`${raw.path}: Skill source identity could not be resolved: ${error instanceof Error ? error.message : String(error)}`) }
        skills.push({ name: raw.name, path: raw.path, enabled: raw.enabled, canonicalSourceId, ...(typeof raw.scope==='string'?{scope:raw.scope}:{}), sourceKey: 'skill_'+createHash('sha256').update(raw.path).digest('hex').slice(0,32) })
      }
    }
    const mcpServers: CodexConfigurationSummary['mcpServers'] = (record(mcpValue) ? mcpValue.data as unknown[] : []).map(raw => {
      if (!record(raw) || typeof raw.name !== 'string' || !record(raw.tools)) throw new Error('Codex returned an invalid MCP server')
      if(raw.toolsError!=null&&typeof raw.toolsError!=='string'||raw.pluginId!=null&&typeof raw.pluginId!=='string')throw new Error('Codex returned invalid MCP source or discovery diagnostics')
      return { name: raw.name, ...(typeof raw.toolsError==='string'?{toolsError:'原生工具发现失败（未返回工具清单）'}:{tools:Object.keys(raw.tools).length}),...(raw.pluginId===null||typeof raw.pluginId==='string'?{pluginId:raw.pluginId}:{}),
        ...(typeof raw.runtimeStatus === 'string' ? { runtimeStatus: raw.runtimeStatus } : {}) }
    })
    const hooks: NonNullable<CodexConfigurationSummary['hooks']> = [], hookDiagnostics: string[] = []
    if (category === 'hook') {
      if (!record(hooksValue) || !Array.isArray(hooksValue.data)) throw new Error('Codex hooks/list 返回无效；当前版本的 Hook 接口未确认')
      for (const group of hooksValue.data) {
        if (!record(group) || !Array.isArray(group.hooks) || !Array.isArray(group.warnings) || !Array.isArray(group.errors)) throw new Error('Codex Hook 分组响应无效')
        for (const warning of group.warnings) { if (typeof warning !== 'string') throw new Error('Codex Hook 警告无效'); hookDiagnostics.push(warning) }
        for (const error of group.errors) { if (!record(error) || typeof error.path !== 'string' || typeof error.message !== 'string') throw new Error('Codex Hook 错误无效'); hookDiagnostics.push(`${error.path}: ${error.message}`) }
        for (const raw of group.hooks) {
          if (!record(raw) || !['key','eventName','sourcePath','source','trustStatus','handlerType'].every(key => typeof raw[key] === 'string') || typeof raw.enabled !== 'boolean' || typeof raw.isManaged !== 'boolean') throw new Error('Codex Hook 元数据无效')
          const type = String(raw.handlerType)
          if (!['command','mcpTool','prompt','agent'].includes(type)) throw new Error('Codex 返回未识别的 Hook 动作类型')
          const action = type === 'command' ? raw.command : type === 'mcpTool' ? `${raw.server}/${raw.tool}` : type === 'prompt' ? '提示词处理器' : 'Agent 处理器'
          if (typeof action !== 'string') throw new Error('Codex Hook 动作无效')
          hooks.push({ id: String(raw.key), name: String(raw.eventName), event: String(raw.eventName), action, source: `${raw.source} · ${raw.sourcePath}`, state: raw.enabled ? '配置启用' : '配置停用', trust: String(raw.trustStatus), ...(typeof raw.matcher === 'string' ? {matcher:raw.matcher} : {}), details: { timeoutSec: raw.timeoutSec, managed: raw.isManaged, ...(typeof raw.pluginId === 'string' ? { plugin: raw.pluginId } : {}) } })
        }
      }
      if (hooks.length > 500) throw new Error('Codex Hook 清单超过支持范围')
    }
    const config = record(configValue) ? configValue.config as RecordValue : {}
    const field = (name: string) => typeof config[name] === 'string' ? config[name] as string : undefined
    return { ...(category === 'hook' ? {hooks,hookDiagnostics} : {}), readAt: new Date().toISOString(), configRoot, cwd, diagnostics: [...connection.timings.filter(item=>item.method==='initialize'),...timings],
      ...(field('model') ? { model: field('model') } : {}),
      ...(field('model_provider') ? { modelProvider: field('model_provider') } : {}),
      ...(field('sandbox_mode') ? { sandbox: field('sandbox_mode') } : {}),
      ...(field('approval_policy') ? { approvalPolicy: field('approval_policy') } : {}),
      ...(!category || category === 'skill' ? {skills,skillDiagnostics} : {}), ...(!category || category === 'mcp' ? {mcpServers} : {}) }
  } finally { if(!shared)await connection.close() }
}

interface LightConnection { connection:CodexAppServer; start:Promise<void>; active:number; idle?:NodeJS.Timeout }
export class CodexConfigurationReader {
  private readonly reads=new Map<string,{at:number;pending:Promise<Partial<CodexConfigurationSummary>>}>()
  private readonly lights=new Map<string,LightConnection>()
  private readonly connections=new Set<CodexAppServer>()
  private readonly closing=new Map<CodexAppServer,Promise<void>>()
  private readonly mcps=new Map<string,CodexAppServer>()
  private readonly layerReads=new Map<string,Promise<unknown>>()
  private disposed=false
  constructor(private readonly command:string,private readonly root:string,private readonly version?:string){}
  read(category?:Category,cwd=homedir(),fresh=false,deadlineMs=Date.now()+25_000):Promise<Partial<CodexConfigurationSummary>> {
    if(this.disposed)return Promise.reject(new Error('Codex configuration reader is closed'))
    const key=JSON.stringify([category,cwd]),cached=this.reads.get(key)
    if(!fresh&&cached&&Date.now()-cached.at<60_000)return cached.pending.then(value=>structuredClone(value))
    if(this.reads.size>=64)this.reads.clear()
    const pending=(async()=>{
      if(!category||category==='mcp'){
        if(fresh){const previous=this.mcps.get(key);if(previous)await this.close(previous)}
        return this.mcpQuery(key,category,cwd,deadlineMs)
      }
      return this.lightQuery(cwd,deadlineMs,connection=>readCodexConfiguration(this.command,this.root,category,cwd,this.version,deadlineMs,connection))
    })()
    const entry={at:Date.now(),pending};this.reads.set(key,entry)
    void pending.catch(()=>{if(this.reads.get(key)===entry)this.reads.delete(key)})
    return pending.then(value=>structuredClone(value))
  }
  layers(cwd=homedir(),deadlineMs=Date.now()+25_000,fresh=false):Promise<unknown>{
    if(this.disposed)return Promise.reject(new Error('Codex configuration reader is closed'))
    const previous=this.layerReads.get(cwd);if(previous&&!fresh)return previous.then(value=>structuredClone(value))
    const pending=this.lightQuery(cwd,deadlineMs,connection=>connection.request('config/read',{cwd,includeLayers:true},20_000,deadlineMs)).finally(()=>{if(this.layerReads.get(cwd)===pending)this.layerReads.delete(cwd)})
    this.layerReads.set(cwd,pending);return pending.then(value=>structuredClone(value))
  }
  private async mcpQuery(key:string,category:Category|undefined,cwd:string,deadlineMs:number){
    if(this.disposed)throw new Error('Codex configuration reader is closed')
    if(this.mcps.size>=8)throw new Error('Codex MCP query capacity exceeded')
    const connection=new CodexAppServer(this.command,this.root,undefined,undefined,{cwd,deadlineMs})
    this.connections.add(connection);this.mcps.set(key,connection)
    try{if(!isAbsolute(cwd)||!(await stat(cwd)).isDirectory())throw new Error('Codex working directory must be a valid absolute directory');await connection.start();return category?await readCodexConfiguration(this.command,this.root,category,cwd,this.version,deadlineMs,connection):await readCodexConfiguration(this.command,this.root,undefined,cwd,this.version,deadlineMs,connection)}
    finally{if(this.mcps.get(key)===connection)this.mcps.delete(key);await this.close(connection)}
  }
  private async lightQuery<T>(cwd:string,deadlineMs:number,query:(connection:CodexAppServer)=>Promise<T>):Promise<T>{
    if(!isAbsolute(cwd)||!(await stat(cwd)).isDirectory())throw new Error('Codex working directory must be a valid absolute directory')
    if(this.disposed)throw new Error('Codex configuration reader is closed')
    let slot=this.lights.get(cwd)
    if(!slot){
      if(this.lights.size>=8)throw new Error('Codex configuration query capacity exceeded')
      const connection=new CodexAppServer(this.command,this.root,undefined,undefined,{cwd,deadlineMs})
      this.connections.add(connection);slot={connection,start:connection.start(),active:0};this.lights.set(cwd,slot)
    }
    const current=slot;clearTimeout(current.idle);current.active++
    try{
      const started=performance.now()
      await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(new CodexRpcError('initialization-timeout','initialize',Math.round(performance.now()-started))),Math.max(1,deadlineMs-Date.now()));current.start.then(()=>{clearTimeout(timer);resolve()},error=>{clearTimeout(timer);reject(error)})})
      if(this.disposed)throw new Error('Codex configuration reader is closed')
      return await query(current.connection)
    }catch(error){if(this.lights.get(cwd)===current)this.lights.delete(cwd);throw error}
    finally{
      current.active--
      if(!current.active){
        if(this.disposed||this.lights.get(cwd)!==current)await this.close(current.connection)
        else{current.idle=setTimeout(()=>{if(this.lights.get(cwd)===current)this.lights.delete(cwd);void this.close(current.connection)},2_000);current.idle.unref()}
      }
    }
  }
  invalidate(){this.reads.clear()}
  private close(connection:CodexAppServer){
    const previous=this.closing.get(connection);if(previous)return previous
    const pending=connection.close().finally(()=>{this.connections.delete(connection);this.closing.delete(connection)})
    this.closing.set(connection,pending);return pending
  }
  async dispose(){this.disposed=true;this.invalidate();for(const slot of this.lights.values())clearTimeout(slot.idle);this.lights.clear();await Promise.all([...this.connections].map(connection=>this.close(connection)))}
}
