// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import { isNotCommitted, revisionConflict, isConfigurationSaveCommand, type ConfigurationChange, type ConfigurationPort, type ConfigurationSaveCheck } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { ConfigurationSaveUnconfirmedError, ConfigurationSaveRejectedError, ConfigurationSaveBlockedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'

type Call=<T>(request:Record<string,unknown>)=>Promise<T>

export function isConfigurationSaveUnconfirmed(error: unknown): error is { code: string; message: string; operationId?: string } {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'configuration-save-unconfirmed' && 'message' in error && typeof error.message === 'string'
}

type OperationStatus = {
  operation: { operationId: string; phase: string; reason?: string }
  active?: boolean
  result?: { document?: { revision?: unknown; content?: unknown } }
  current?: { document?: { revision?: unknown; content?: unknown } }
}

function checkedStatus(status: OperationStatus, operationId: string): ConfigurationSaveCheck {
  if (status.operation?.operationId !== operationId) throw new Error('保存检查返回了其他操作的结果')
  const { phase } = status.operation
  if (status.active === true || phase === 'writing') return { state: 'writing' }
  if (status.active !== undefined && status.active !== false) throw new Error('保存检查返回了无效状态')
  if (phase === 'failed' && status.result === undefined && status.current === undefined)
    return status.operation.reason === 'revision-conflict' ? { state: 'failed', reason: 'revision-conflict' } : { state: 'failed' }
  if (phase === 'unknown' && status.result === undefined && status.current === undefined) return { state: 'unknown' }
  if ((phase !== 'saved' && phase !== 'unknown') || (status.result !== undefined && (phase !== 'saved' || status.current !== undefined))) {
    throw new Error('保存检查返回了无效状态')
  }
  const document = (status.result ?? status.current)?.document
  if (typeof document?.revision !== 'string' || !document.revision || typeof document.content !== 'string') {
    throw new Error('保存检查未返回完整配置')
  }
  return { state: status.result ? 'saved' : 'changed', revision: document.revision, content: document.content }
}

export async function checkConfigurationSave(call:Call,operationId:string):Promise<ConfigurationSaveCheck>{
  const status=await call<OperationStatus>({action:'configuration.operation',operationId,reconcile:true})
  return checkedStatus(status,operationId)
}

export function configurationSaveFailure(error: unknown): string {
  if (isConfigurationSaveUnconfirmed(error)) return failureMessage(error, error.message)
  return `保存失败：${failureMessage(error)}。草稿已保留。`
}
export function configurationTransport(call:Call,adapterId:string){
  type Pending = {id:string; scope:string[]; result?:unknown; error?:unknown}
  const pending=new Map<string,Pending>()
  const release=(key:string,entry:Pending)=>{
    if(pending.get(key)===entry)pending.delete(key)
  }
  const reconcile=async(operationId:string)=>{
    const status=await call<OperationStatus>({action:'configuration.operation',adapterId,operationId,reconcile:true})
    const check=checkedStatus(status,operationId)
    for(const [key,entry] of pending){
      if(entry.id!==operationId)continue
      if(check.state==='saved')entry.result=status.result
      else if(check.state==='changed'||check.state==='failed')release(key,entry)
    }
    return {status,check}
  }
  const request=async<T>(command:Record<string,unknown>,category?:string):Promise<T>=>{
    if(command.action==='configuration.operation'||command.action==='configuration.operation.latest'){
      if(command.action==='configuration.operation'&&command.reconcile===true){
        if(typeof command.operationId!=='string'||!command.operationId)throw new Error('无效配置操作编号')
        return (await reconcile(command.operationId)).status as T
      }
      return call<T>({...command,adapterId})
    }
    if(!isConfigurationSaveCommand(command))return call<T>({action:'adapter.call',adapterId,command})
    command=structuredClone(command)
    const key=JSON.stringify([category,command]),existing=pending.get(key)
    if(existing){const result=await confirm(existing);release(key,existing);return result as T}
    const {scope}=await call<{scope:string[]}>({action:'configuration.operation.target',adapterId,command})
    if(!Array.isArray(scope)||!scope.length||scope.some(value=>typeof value!=='string'||!value))throw new Error('无法确认配置文件的保存目标，请重新读取配置。')
    const other=[...pending.values()].find(value=>value.result===undefined&&value.scope.some(identity=>scope.includes(identity)))
    if(other)throw new ConfigurationSaveBlockedError(other.id,async()=>{
      const {check}=await reconcile(other.id)
      if(check.state==='changed'||check.state==='saved')return check.state
      if(check.state==='failed')return 'not-committed'
      throw new Error(check.state==='writing'?'上次保存仍在处理中，请稍后检查。':'暂时无法确认上次保存结果，请稍后检查。')
    })
    const entry:Pending={id:Array.from(crypto.getRandomValues(new Uint8Array(16)),value=>value.toString(16).padStart(2,'0')).join(''),scope}
    pending.set(key,entry)
    try{const result=await call<T>({action:'adapter.call',adapterId,command,operationId:entry.id,...(category?{configurationCategory:category}:{})});release(key,entry);return result}
    catch(error){
      entry.error=error
      if(isNotCommitted(error)){release(key,entry);throw new ConfigurationSaveRejectedError(error)}
      const result=await confirm(entry);release(key,entry);return result as T
    }
  }
  const confirm=async(entry:Pending):Promise<unknown>=>{
    if(entry.result!==undefined)return entry.result
    let receipt:Awaited<ReturnType<typeof reconcile>>
    try{receipt=await reconcile(entry.id)}
    catch(error){throw new ConfigurationSaveUnconfirmedError(entry.id,()=>confirm(entry),error)}
    if(receipt.check.state==='saved')return receipt.status.result
    if(receipt.check.state==='failed' && receipt.check.reason==='revision-conflict')
      throw new ConfigurationSaveRejectedError(revisionConflict('配置文件已在别处修改，请核对最新内容。'))
    if(receipt.check.state==='failed')throw new ConfigurationSaveRejectedError(new Error('已确认本次保存未写入文件，草稿已保留。请重新读取配置后重试。',{cause:entry.error}))
    if(receipt.check.state==='changed'){
      const changed=new ConfigurationSaveUnconfirmedError(entry.id,async()=>{throw changed},entry.error,true)
      throw changed
    }
    throw new ConfigurationSaveUnconfirmedError(entry.id,()=>confirm(entry),entry.error)
  }
  return Object.assign(request,{configurationOperations:true,configurationSave:<T>(category:string,command:Record<string,unknown>)=>request<T>(command,category)})
}
export function requestConfigurationSave<T>(request:Call,category:string,command:Record<string,unknown>):Promise<T>{const save=(request as Call&{configurationSave?:<T>(category:string,command:Record<string,unknown>)=>Promise<T>}).configurationSave;return save?save<T>(category,command):request<T>(command)}
export function attachConfigurationOperations(port:ConfigurationPort,request:Call){
  if(!(request as Call&{configurationOperations?:boolean}).configurationOperations)return port
  port.operation=async operationId=>(await request<{operation:{change?:ConfigurationChange}}>({action:'configuration.operation',operationId})).operation.change
  port.checkSave=operationId=>checkConfigurationSave(request,operationId)
  port.latestOperation=async(path,revision,sourceId,sourceKind)=>(await request<{change?:ConfigurationChange}>({action:'configuration.operation.latest',...(path?{path}:{}),...(sourceId?{sourceId}:{}),...(sourceKind?{sourceKind}:{}),revision,...(port.context?.instance?{instanceId:port.context.instance}:{})})).change
  return port
}

export function watchConfigurationOperation(read:(id:string)=>Promise<ConfigurationChange|undefined>,initial:ConfigurationChange,signal:AbortSignal,updated:(change:ConfigurationChange)=>void){
  let timer:ReturnType<typeof setTimeout>|undefined,closed=false
  const stop=()=>{closed=true;if(timer)clearTimeout(timer);signal.removeEventListener('abort',stop)}
  signal.addEventListener('abort',stop,{once:true})
  const check=async()=>{
    if(closed||signal.aborted)return
    try{const value=await read(initial.operationId);if(closed||signal.aborted)return;if(!value)throw new Error('未找到保存操作');if(value.operationId!==initial.operationId||value.revision!==initial.revision)throw new Error('保存操作版本不一致');updated(value);if(value.phase==='checking')timer=setTimeout(()=>void check(),500);else stop()}
    catch(error){if(!closed&&!signal.aborted)updated({...initial,state:'unconfirmed',phase:'complete',reason:'配置已保存；后台结果查询失败：'+(failureMessage(error))});stop()}
  }
  if(initial.phase==='checking')timer=setTimeout(()=>void check(),100)
  return stop
}
