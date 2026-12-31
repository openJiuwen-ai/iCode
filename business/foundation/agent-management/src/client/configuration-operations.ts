// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { checkedConfigurationChange, isNotCommitted, isRevisionConflict, configurationWrite, loadingResult, savedConfiguration, type ConfigurationChange, type ConfigurationQueryContext, type ResourceCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { configurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

type RecordValue=Record<string,unknown>
const record=(value:unknown):value is RecordValue=>!!value&&typeof value==='object'&&!Array.isArray(value)
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_key,value)=>record(value)?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))):value)).digest('hex')
export interface ConfigurationSaveRequest { operationId:string;adapterId:string;command:RecordValue }
export interface ConfigurationSaveOperation {
  operationId:string;adapterId:string;requestHash:string;contentHash:string;read:RecordValue;target:ConfigurationQueryContext;category:ResourceCategory
  phase:'writing'|'saved'|'failed'|'unknown';reason?:'revision-conflict';createdAt:string;change?:ConfigurationChange;revision?:string|null;fileIdentity?:string;sourceId?:string;sourceKind?:string
}
export interface ConfigurationOperationResult { operation:ConfigurationSaveOperation;result?:RecordValue;current?:RecordValue;active?:boolean }
type Invoke=(command:RecordValue)=>Promise<unknown>
const documentOf=(value:unknown)=>record(value)&&record(value.document)?value.document:undefined
const sourceId=(document:RecordValue,read:RecordValue):string|undefined=>{const native=record(document.native)?document.native:document,nested=record(native.document)?native.document:native,resource=record(nested.resource)?nested.resource:{};return typeof nested.key==='string'?nested.key:typeof resource.key==='string'?resource.key:typeof read.key==='string'?read.key:record(read.resource)&&typeof read.resource.id==='string'?read.resource.id:undefined}
const sourceKind=(document:RecordValue,read:RecordValue,category:ResourceCategory):string=>{
  const native=record(document.native)?document.native:document,nested=record(native.document)?native.document:native
  return String((record(nested.resource)?nested.resource.kind:undefined)??read.kind??read.category??category)
}
const isRead=(value:RecordValue)=>['config.native.read','agent.files.read','configuration.read','chrys.configuration.read'].includes(String(value.action))||value.action==='configuration.application'&&value.operation==='read'

export async function configurationSaveScope(command:RecordValue,target:ConfigurationQueryContext,invoke:Invoke):Promise<string[]> {
  return configurationWrite(async()=>{
    const read=configurationSaveRead(command)
    if(!read)throw new Error('无法确定配置保存目标')
    const root=target.configRoot?await configurationPath(target.configRoot):target.instance
    const source=hash([target.tool,root,read.action,read.kind,read.key,read.cwd,record(read.resource)?read.resource.id:undefined])
    if(command.action==='chrys.configuration.save'&&command.expectedRevision===null)return ['source:'+source]
    const document=documentOf(await invoke(read))
    if(!document)throw new Error('配置保存目标未返回，请重新读取配置')
    if(typeof document.path==='string')return ['source:'+source,'file:'+hash(await configurationPath(document.path))]
    if(document.source==='runtime-profile')return ['source:'+source]
    throw new Error('配置保存目标未返回文件路径，请重新读取配置')
  })
}

export class ConfigurationOperations {
  private readonly pending=new Map<string,Promise<ConfigurationOperationResult>>()
  private readonly jobs=new Set<Promise<void>>()
  private readonly refreshing=new Set<string>()
  private readonly latest=new Map<string,string>()
  private closed=false
  isPending(id: string): boolean { return this.pending.has(id) }
  constructor(private readonly root:string,private readonly report:(error:unknown)=>void=()=>{}){}
  private file(id:string){if(!/^[a-f0-9]{32}$/.test(id))throw new Error('无效配置操作编号');return join(this.root,id+'.json')}
  async get(id:string):Promise<ConfigurationSaveOperation|undefined>{
    let value:ConfigurationSaveOperation
    try{value=JSON.parse(await readFile(this.file(id),'utf8'))}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error}
    if(value.operationId!==id||!['writing','saved','failed','unknown'].includes(value.phase)||!value.adapterId||!value.target||!record(value.read)||!isRead(value.read)||!/^[a-f0-9]{64}$/.test(value.requestHash)||!/^[a-f0-9]{64}$/.test(value.contentHash))throw new Error('配置操作记录损坏')
    if(value.change)checkedConfigurationChange(value.change)
    return value
  }
  private async write(value:ConfigurationSaveOperation){
    await mkdir(this.root,{recursive:true,mode:0o700})
    const path=this.file(value.operationId),temp=path+'.tmp'
    const unlock=await acquireFileLock(path+'.lock',{waitMs:8_000})
    try{
      const prior=await this.get(value.operationId)
      if(prior?.phase==='saved'&&value.phase!=='saved')return
      if(prior?.change?.phase==='complete'&&value.change?.phase==='checking'&&prior.revision===value.revision)value={...value,change:prior.change}
      await writeFile(temp,JSON.stringify(value),{mode:0o600,flush:true});await rename(temp,path)
    }finally{await rm(temp,{force:true});await unlock()}
  }
  private key(value:ConfigurationSaveOperation){return hash(value.fileIdentity?[value.target.tool,value.fileIdentity]:[value.adapterId,value.target,value.category])}
  private schedule(saved:ConfigurationSaveOperation,refresh:(change:ConfigurationChange)=>Promise<ConfigurationChange>){
    if(this.closed||!saved.change||this.refreshing.has(saved.operationId))return
    const change=saved.change;this.refreshing.add(saved.operationId)
    const job=new Promise<void>(resolve=>setTimeout(resolve,50)).then(async()=>{
      if(this.closed)return
      let loaded:ConfigurationChange
      try{
        loaded=this.latest.get(this.key(saved))===saved.operationId?checkedConfigurationChange(await refresh(change)):loadingResult(change,'unconfirmed','本次保存已被后续版本覆盖')
        if(loaded.operationId!==change.operationId||loaded.revision!==change.revision||loaded.category!==change.category||hash(loaded.target)!==hash(change.target))throw new Error('加载核验结果与原保存操作不一致')
      }catch(error){loaded=loadingResult(change,'unconfirmed','保存成功，后台刷新或核验失败');this.report(error)}
      if(this.latest.get(this.key(saved))!==saved.operationId)loaded=loadingResult(change,'unconfirmed','本次保存已被后续版本覆盖；保留本次保存事实')
      await this.write({...saved,change:{...loaded,operationId:saved.operationId,phase:'complete'}})
    }).catch(this.report).finally(()=>{this.jobs.delete(job);this.refreshing.delete(saved.operationId)})
    this.jobs.add(job)
  }
  async resume(saved:ConfigurationSaveOperation,refresh:(change:ConfigurationChange)=>Promise<ConfigurationChange>){
    if(saved.change?.phase!=='checking'||this.refreshing.has(saved.operationId))return
    let newest=saved
    for(const file of await readdir(this.root))if(/^[a-f0-9]{32}\.json$/.test(file)){const other=await this.get(file.slice(0,-5));if(other?.phase==='saved'&&this.key(other)===this.key(saved)&&other.createdAt>newest.createdAt)newest=other}
    this.latest.set(this.key(saved),newest.operationId);this.schedule(saved,refresh)
  }
  private async recover(value:ConfigurationSaveOperation,invoke:Invoke):Promise<ConfigurationOperationResult>{
    if(value.phase==='failed')return {operation:value}
    const result=await invoke(value.read),document=documentOf(result)
    if(!document||typeof document.content!=='string'||typeof document.revision!=='string')throw new Error(`配置操作 ${value.operationId} 的回读结果不完整；未重复保存`)
    if(value.phase==='saved'&&document.revision===value.revision||value.phase!=='saved'&&!(value.category==='mcp'&&value.read.action==='configuration.application')&&hash(document.content)===value.contentHash){
      const change=value.change??{...savedConfiguration(value.target,value.category,document.revision,value.operationId),path:typeof document.path==='string'?document.path:undefined,savedAt:value.createdAt,phase:'complete' as const}
      const next={...value,phase:'saved' as const,revision:document.revision,change,fileIdentity:typeof document.path==='string'?await configurationPath(document.path):undefined,sourceId:sourceId(document,value.read)}
      await this.write(next)
      return {operation:next,result:{...(result as RecordValue),saved:true,document:{...document,change}}}
    }
    const next={...value,phase:value.phase==='saved'?'saved' as const:'unknown' as const,change:value.change?loadingResult(value.change,'unconfirmed','原操作已保存，但配置随后变化；请读取当前版本'):undefined}
    await this.write(next)
    return {operation:next,current:result as RecordValue}
  }
  async latestChange(adapterId:string,path:string|undefined,revision:string|null,invoke?:(operation:ConfigurationSaveOperation,command:RecordValue)=>Promise<unknown>,instanceId?:string,source?:string,kind?:string){
    const identity=path?await configurationPath(path):undefined
    let files:string[]
    try{files=await readdir(this.root)}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error}
    let latest:ConfigurationSaveOperation|undefined
    for(const file of files.filter(name=>/^[a-f0-9]{32}\.json$/.test(name))){
      let value=await this.get(file.slice(0,-5))
      if(value?.adapterId!==adapterId||instanceId&&value.target.instance!==instanceId)continue
      const nativeSource=value.sourceId??sourceId({},value.read)
      const sameSource=!!source&&nativeSource===source
      if(!value.fileIdentity&&kind&&(value.sourceKind??sourceKind({},value.read,value.category))!==kind)continue
      let matches=identity&&value.fileIdentity===identity||!value.fileIdentity&&sameSource
      if(!matches&&identity&&value.fileIdentity&&sameSource)matches=await configurationPath(value.fileIdentity)===identity
      if(!identity)matches=sameSource
      if(!matches||value.phase==='failed')continue
      if(invoke&&['writing','unknown'].includes(value.phase)&&!this.pending.has(value.operationId))value=(await this.recover(value,command=>invoke(value!,command))).operation
      if(value.revision===revision&&(!latest||value.createdAt>latest.createdAt))latest=value
    }
    return latest?.change
  }
  async status(id:string,adapterId:string,invoke:Invoke,reconcile=false):Promise<ConfigurationOperationResult>{
    const current=await this.get(id)
    if(!current||current.adapterId!==adapterId)throw new Error('未找到对应 Agent 的配置操作；未重复保存')
    if(this.pending.has(id))return {operation:current,active:true}
    if(current.phase==='failed')return {operation:current}
    if(current.phase==='saved'&&!reconcile)return {operation:current}
    return this.recover(current,invoke)
  }
  async save(request:ConfigurationSaveRequest,target:ConfigurationQueryContext,category:ResourceCategory,read:RecordValue,invoke:Invoke,refresh?:(change:ConfigurationChange)=>Promise<ConfigurationChange>):Promise<ConfigurationOperationResult>{
    if(this.closed)throw new Error('配置保存协调器已关闭')
    const digest=hash([request.adapterId,target,request.command]),existing=await this.get(request.operationId)
    if(existing){
      if(existing.requestHash!==digest)throw new Error('同一操作编号不能用于不同的配置内容或目标')
      const pending=this.pending.get(request.operationId);return pending?await pending:await this.recover(existing,invoke)
    }
    const task=(async()=>{
      const draftDocument=documentOf(request.command)??{}
      const value:ConfigurationSaveOperation={operationId:request.operationId,adapterId:request.adapterId,requestHash:digest,contentHash:hash(request.command.content??draftDocument.content),read,target,category,sourceId:sourceId(draftDocument,read),sourceKind:sourceKind(draftDocument,read,category),phase:'writing',createdAt:new Date().toISOString()}
      await mkdir(this.root,{recursive:true,mode:0o700})
      const unlock=await acquireFileLock(this.file(request.operationId)+'.begin.lock')
      try{const prior=await this.get(request.operationId);if(prior){if(prior.requestHash!==digest)throw new Error('配置操作编号已用于其他请求');return await this.recover(prior,invoke)}await this.write(value)}finally{await unlock()}
      let result:unknown
      try{result=await invoke(request.command)}catch(error){
        await this.write({ ...value, phase: isNotCommitted(error) ? 'failed' : 'unknown',
          ...(isRevisionConflict(error) ? { reason: 'revision-conflict' as const } : {}) })
        throw error
      }
      const document=documentOf(result)
      if(!document||typeof document.revision!=='string')throw new Error(`配置操作 ${request.operationId} 未返回保存版本；请核对原操作`)
      const original=record(document.change)?checkedConfigurationChange(document.change):undefined
      const actualContext=record(document.configurationContext)?document.configurationContext as unknown as ConfigurationQueryContext:undefined
      let change:ConfigurationChange={...savedConfiguration({...target,...actualContext,...original?.target,instance:target.instance},category,document.revision,request.operationId),path:typeof document.path==='string'?document.path:undefined,affectedCategories:[...new Set([category, ...original?.affectedCategories ?? []])],phase:refresh?'checking':'complete'}
      const saved={...value,target:change.target,phase:'saved' as const,revision:document.revision,change,fileIdentity:typeof document.path==='string'?await configurationPath(document.path):undefined,sourceId:sourceId(document,value.read)}
      try{
        const affected=new Set(change.affectedCategories??[change.category])
        for(const file of refresh?await readdir(this.root):[])if(/^[a-f0-9]{32}\.json$/.test(file)){
          const previous=await this.get(file.slice(0,-5))
          if(previous?.change?.phase==='checking'&&this.key(previous)===this.key(saved))for(const category of previous.change.affectedCategories??[previous.category])affected.add(category)
        }
        saved.change=change={...change,affectedCategories:[...affected]}
        await this.write(saved)
      }catch(error){change={...loadingResult(change,'unconfirmed','文件已保存并回读，但操作记录更新失败；请核对原操作'),phase:'complete'};this.report(error);return {operation:{...saved,change},result:{...(result as RecordValue),document:{...document,change}}}}
      this.latest.set(this.key(saved),request.operationId)
      if(refresh)this.schedule(saved,refresh)
      return {operation:saved,result:{...(result as RecordValue),document:{...document,change}}}
    })().finally(()=>{if(this.pending.get(request.operationId)===task)this.pending.delete(request.operationId)})
    this.pending.set(request.operationId,task)
    return await task
  }
  async close(){this.closed=true;await Promise.allSettled([...this.pending.values(),...this.jobs])}
}

export function configurationSaveRead(command:RecordValue):RecordValue|undefined{
  const action=String(command.action)
  const fields=(value:RecordValue,keys:string[])=>Object.fromEntries(keys.filter(key=>typeof value[key]==='string').map(key=>[key,value[key]]))
  const target=record(command.target)?{target:fields(command.target,action==='agent.files.save'?['tool','id']:['entry','target','configRoot','version','runtimeBindingDigest'])}:{}
  if(action==='config.native.save')return {action:'config.native.read',...fields(command,['id','key','cwd'])}
  if(action==='agent.files.save')return {action:'agent.files.read',...target,...fields(command,['key','cwd'])}
  if(action==='configuration.save')return {action:'configuration.read',...fields(command,['category','binding','key','cwd'])}
  if(action==='chrys.configuration.save')return {action:'chrys.configuration.read',...target,...fields(command,['kind','key','cwd']),...(command.sharedEdit===undefined?{}:{sharedEdit:command.sharedEdit})}
  if(action==='configuration.application'&&command.operation==='save'&&record(command.document)&&record(command.document.resource))return {action,operation:'read',...fields(command,['category']),resource:fields(command.document.resource,['id','name','scope'])}
  return undefined
}
