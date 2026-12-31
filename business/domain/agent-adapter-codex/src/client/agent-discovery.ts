// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dirname, isAbsolute, basename, relative, sep } from 'node:path'
import { homedir } from 'node:os'
import { stat } from 'node:fs/promises'
import { CodexAppServer, isRecord } from './app-server.js'

export interface CodexAgentLayer { root: string; scope: 'user' | 'project'; enabled?:boolean; disabledReason?:string }
export async function codexAgentLayers(command: string, root: string, cwd = homedir(), deadlineMs?:number, query?:()=>Promise<unknown>): Promise<CodexAgentLayer[]> {
  if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('Codex Agent 工作目录必须是有效的绝对目录')
  const rpc = query?undefined:new CodexAppServer(command, root, undefined, undefined, {cwd,deadlineMs})
  try {
    if(rpc)await rpc.start()
    const result = query?await query():await rpc!.request('config/read', {cwd,includeLayers:true},20_000)
    if (!isRecord(result) || !Array.isArray(result.layers)) throw new Error('Codex 未返回配置层；项目 Agent 发现未完成')
    const layers: CodexAgentLayer[] = [{root,scope:'user'}]
    for (const layer of result.layers) {
      if (!isRecord(layer) || !isRecord(layer.name)) throw new Error('Codex 配置层无效')
      if (layer.name.type !== 'project') continue
      if(layer.disabledReason!=null&&typeof layer.disabledReason!=='string')throw new Error('Codex 项目配置层状态无效')
      const folder=layer.name.dotCodexFolder
      if(typeof folder!=='string'||!isAbsolute(folder)||basename(folder)!=='.codex')throw new Error('Codex 项目配置层路径无效')
      const rel=relative(dirname(folder),cwd)
      if(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))throw new Error('Codex 项目配置层不属于所选工作目录')
      if(!layers.some(value=>value.root===folder))layers.push({root:folder,scope:'project',...(typeof layer.disabledReason==='string'?{enabled:false,disabledReason:layer.disabledReason}:{})})
    }
    return layers.sort((a,b)=>a.scope===b.scope?a.root.length-b.root.length:a.scope==='user'?-1:1)
  } finally { await rpc?.close() }
}
