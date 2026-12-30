// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Source } from '@icode-teams/plugin-sdk/node/configuration-files'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { parseConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedPiVersion } from '../shared/verified-version.js'
export const piConfigurationRoot=(environment:NodeJS.ProcessEnv=process.env)=>{const home=(process.platform==='win32'?environment.USERPROFILE:environment.HOME)||homedir(),env=environment.PI_CODING_AGENT_DIR;return env?resolve(env.startsWith('~/')?join(home,env.slice(2)):env):join(home,'.pi','agent')}
export function validatePiConfiguration(content:string){parseConfiguration(content,'json')}
export async function piConfigurationSources(runtime:{root:string;version?:string},selectedKey?:string) {
  await checkedDirectory(runtime.root)
  const readOnly = !runtime.version || isVerifiedPiVersion(runtime.version) ? {} : {readOnly: true, readOnlyReason: unverifiedVersionReadOnlyReason}
  const sources:Source[]=[],diagnostics:string[]=[]
  if(selectedKey!==undefined&&!['settings','models'].includes(selectedKey))throw new Error('Invalid Pi configuration source')
  for(const name of selectedKey?[selectedKey]:['settings','models']){
    const path=join(runtime.root,`${name}.json`)
    try {const full=await readBoundedFile(path),content=full??'{}\n';let issue:import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationIssue|undefined;try{validatePiConfiguration(content)}catch(error){issue={path,resourceId:name,scope:'document',code:'format',message:'配置文件格式有误：'+(error instanceof Error?error.message:String(error))};diagnostics.push(issue.message)}sources.push({full,document:{key:name,path,label:name==='settings'?'应用设置':'自定义模型',content,format:'json',dialect:'pi',scope:'role',revision:createHash('sha256').update(JSON.stringify([path,full??null])).digest('hex'),...(issue?{issue,rawFile:true}:{}),...(full===undefined?{newFile:true}:{}),...readOnly},merge:value=>value})}
    catch(error){if(selectedKey)throw error;diagnostics.push(`${path}：配置来源未能读取或解析`)}
  }
  return {sources,roles:[],settings:sources.some(source=>source.document.key==='settings')?'settings':undefined,diagnostics}
}
