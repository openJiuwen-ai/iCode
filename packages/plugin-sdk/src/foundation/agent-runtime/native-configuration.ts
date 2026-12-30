// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface NativeConfigurationRequest {action:'config.native.list'|'config.native.read'|'config.native.save';id?:string;cwd?:string;key?:string;content?:string;expectedRevision?:string}
export function checkedNativeConfiguration(value:Record<string,unknown>):NativeConfigurationRequest {
  if(!['config.native.list','config.native.read','config.native.save'].includes(String(value.action)))throw new Error('Invalid native configuration action')
  if(value.cwd!==undefined&&(value.action!=='config.native.read'||typeof value.key!=='string'||!value.key.startsWith('skill_')||typeof value.cwd!=='string'||!value.cwd||value.cwd.length>4096||value.cwd.includes('\0')))throw new Error('Working directory is supported only for discovered Skill reads')
  const keys=['action',...(value.cwd===undefined?[]:['cwd']),...(value.id===undefined?[]:['id']),...(value.action==='config.native.list'?[]:['key']),...(value.action==='config.native.save'?['content','expectedRevision']:[])]
  if(Object.keys(value).sort().join(',')!==keys.sort().join(',')||value.id!==undefined&&(typeof value.id!=='string'||!/^[a-f0-9-]{36}$/.test(value.id)))throw new Error('Invalid native configuration request')
  if(value.action!=='config.native.list'&&(typeof value.key!=='string'||!/^[a-z0-9_-]{1,64}$/.test(value.key)))throw new Error('Invalid native configuration key')
  if(value.action==='config.native.save'&&(typeof value.content!=='string'||value.content.length>256*1024||typeof value.expectedRevision!=='string'||!/^[a-f0-9]{64}$/.test(value.expectedRevision)))throw new Error('Invalid native configuration draft')
  return value as unknown as NativeConfigurationRequest
}
