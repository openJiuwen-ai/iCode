// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { codeHookCandidates } from './hook-code.js'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
export async function readCodeHooks(root:string,directories:string[],kind:'pi'|'opencode') {
  const hooks=[];let bytes=0,files=0
  for(const name of directories) {
    const directory=join(root,name)
    if(!await checkedDirectory(directory)) continue
    const entries=await readdir(directory,{withFileTypes:true})
    if(entries.length>500) throw new Error('Native Hook source directory exceeds the size limit')
    for(const item of entries) {
      if(item.isSymbolicLink()) throw new Error('Linked native Hook sources require explicit source resolution')
      if(!item.isFile()||!/\.(ts|js|mjs|cjs)$/.test(item.name)) continue
      const path=join(directory,item.name),content=await readBoundedFile(path)
      if(content===undefined) throw new Error('Native Hook source changed during reading')
      bytes+=Buffer.byteLength(content);files++
      if(bytes>1024*1024||files>500) throw new Error('Native Hook source inventory exceeds the size limit')
      hooks.push(...codeHookCandidates(content,path,kind))
    }
  }
  return hooks
}
