// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationChange } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { loadingResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { isVerifiedCodexVersion } from '../shared/verified-version.js'

export interface CodexRefreshTarget {
  sessions:string[]
  engineVersion?:string
  request(method:string,params:unknown,timeout:number):Promise<unknown>
}
export async function refreshCodexMcp(change:ConfigurationChange,version:string|undefined,targets:CodexRefreshTarget[],deadline=Date.now()+20_000):Promise<ConfigurationChange> {
  if(!isVerifiedCodexVersion(version))return loadingResult(change,'unconfirmed','此引擎版本的 MCP 重新加载能力未验证')
  if(!targets.some(target=>target.sessions.length))return loadingResult(change,'pending','新启动或重新连接的 Teams 会话读取配置；原生 App 已有聊天与外部终端未取得加载证据')
  const results=await Promise.allSettled(targets.filter(target=>target.sessions.length).map(async target=>{
    if(!isVerifiedCodexVersion(target.engineVersion))throw new Error('目标会话引擎的重新加载协议未验证')
    const request=(method:string,params:unknown)=>{const remaining=deadline-Date.now();if(remaining<=0)throw new Error('MCP 刷新核验超时');return target.request(method,params,Math.min(5_000,remaining))}
    await request('config/mcpServer/reload',null)
    for(const threadId of target.sessions){
      const seen=new Set<string>();let cursor:string|undefined
      do {
        const response=await request('mcpServerStatus/list',{threadId,limit:100,...(cursor?{cursor}:{})}) as {data?:unknown[];nextCursor?:unknown}
        if(!response||!Array.isArray(response.data)||response.nextCursor!=null&&typeof response.nextCursor!=='string')throw new Error('会话 MCP 状态回复不完整')
        cursor=typeof response.nextCursor==='string'?response.nextCursor:undefined
        if(cursor){if(seen.has(cursor)||seen.size>=5)throw new Error('会话 MCP 分页结果不完整');seen.add(cursor)}
      }while(cursor)
    }
  }))
  const failed=results.filter(result=>result.status==='rejected')
  const sessions=targets.flatMap(target=>target.sessions),scope=`目标会话：${sessions.slice(0,100).join('、')}${sessions.length>100?` 等 ${sessions.length} 个`:''}`
  if(failed.length)return loadingResult(change,'unconfirmed',`MCP 刷新或会话核验未完成（${failed.length}/${results.length} 个承载进程）；保存结果已保留。${scope}`)
  return loadingResult(change,'pending',`已请求 ${sessions.length} 个 Teams 会话重新加载 MCP；原生协议在下一次允许的加载时机刷新。会话状态查询尚不能证明采用本次文件版本；不包含原生 App 聊天与外部终端。${scope}`)
}
