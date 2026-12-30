// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import type { ConfigurationPort } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { isConfigurationSaveUnconfirmedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import { savedConfiguration, loadingResult, checkedConfigurationChange, type ConfigurationChange } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export function shareConfigurationRequests(request:<T>(command:Record<string,unknown>)=>Promise<T>) {
  const actions=new Set(['agent.files.list','agent.files.read','config.native.list','config.native.read','configuration.list','configuration.read','codex.config.category','pi.config','chrys.configuration.list','chrys.configuration.read','chrys.configuration.mcp'])
  const pending=new Map<string,Promise<unknown>>()
  const shared=<T>(command:Record<string,unknown>):Promise<T>=>{
    if(!actions.has(String(command.action))){pending.clear();return request<T>(command).finally(()=>pending.clear())}
    const frozen=structuredClone(command),key=JSON.stringify(frozen,(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))):value)
    let task=pending.get(key)
    if(!task){const current=Promise.resolve().then(()=>request(frozen)).finally(()=>{if(pending.get(key)===current)pending.delete(key)});task=current;pending.set(key,current)}
    return task.then(value=>structuredClone(value) as T)
  }
  const save=(request as typeof request&{configurationSave?:<T>(category:string,command:Record<string,unknown>)=>Promise<T>}).configurationSave
  return Object.assign(shared,save?{configurationSave:<T>(category:string,command:Record<string,unknown>)=>{pending.clear();return save<T>(category,command).finally(()=>pending.clear())}}:{})
}

export function shareConfigurationQueries(port: ConfigurationPort): ConfigurationPort {
  const pending = new Map<string, Promise<unknown>>()
  const query = <T>(key: unknown[], read: () => Promise<T>): Promise<T> => {
    const id = JSON.stringify([port.context, ...key])
    const existing = pending.get(id)
    if (existing) return existing as Promise<T>
    const task = Promise.resolve().then(read).finally(() => { if (pending.get(id) === task) pending.delete(id) })
    pending.set(id, task)
    return task
  }
  const list = port.list.bind(port), read = port.read.bind(port), inspect = port.inspect?.bind(port)
  const save=port.save.bind(port)
  port.save=async(category,document,content,options)=>{
    pending.clear()
    let saved
    try{saved=await save(category,document,content,options)}catch(error){
      if(isConfigurationSaveUnconfirmedError(error))error.recover=async()=>{await error.confirm();return port.save(category,document,content,options)}
      throw error
    }
    const native=saved.native as {change?:ConfigurationChange;document?:{change?:ConfigurationChange}}|undefined
    saved.change=saved.change??native?.change??native?.document?.change
    if(saved.change){
      try{saved.change=checkedConfigurationChange(saved.change)}
      catch(error){saved.change={...savedConfiguration(port.context??{tool:port.toolType??port.target,instance:port.target,scope:'user'},category,saved.revision),reason:'保存已回读；加载结果无效：'+(failureMessage(error))}}
    }
    if(!saved.change){
      saved.change=savedConfiguration(port.context??{tool:port.toolType??port.target,instance:port.target,scope:'user'},category,saved.revision)
      if(category==='model'||category==='agent')saved.change=loadingResult(saved.change,'pending','新会话或下一次创建 Agent 时读取默认配置；已有会话的显式参数保留')
    }
    saved.change={...saved.change,path:saved.path,resourceId:saved.resource.id}
    pending.clear()
    return saved
  }
  const remove=port.remove?.bind(port)
  if(remove)port.remove=async(category,document)=>{
    pending.clear()
    const result=await remove(category,document)
    pending.clear()
    return result??savedConfiguration(port.context??{tool:port.toolType??port.target,instance:port.target,scope:'user'},category,null)
  }
  port.list = (category, cwd, fresh) => {
    if (fresh) pending.clear()
    return query(['list',category,cwd,!!fresh], () => list(category,cwd,fresh))
  }
  port.read = (category, resource, cwd) => query(['read',category,resource.id,resource.source,cwd], () => read(category,resource,cwd))
  if (inspect) port.inspect = (category,cwd,fresh) => query(['inspect',category,cwd,!!fresh], () => inspect(category,cwd,fresh))
  return port
}
