// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

export async function configurationPath(path:string):Promise<string> {
  const absolute=resolve(path)
  let resolved:string
  try { resolved=await realpath(absolute) }
  catch(error) {
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error
    let absent=false
    try{await lstat(absolute)}catch(infoError){if((infoError as NodeJS.ErrnoException).code!=='ENOENT')throw infoError;absent=true}
    if(!absent)throw new Error('配置路径存在，但其真实目标无法解析',{cause:error})
    const parent=dirname(absolute);if(parent===absolute)throw error
    resolved=join(await configurationPath(parent),basename(absolute))
  }
  return resolved
}

export async function sameConfigurationPath(first:string,second:string):Promise<boolean> {
  return await configurationPath(first)===await configurationPath(second)
}
