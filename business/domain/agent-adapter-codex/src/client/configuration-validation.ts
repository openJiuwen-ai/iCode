// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { parseConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
type SkillRule = {path?:string;name?:string;enabled?:boolean}
const skillRules=(content:string):SkillRule[]=>((parseConfiguration(content,'toml').skills as {config?:SkillRule[]}|undefined)?.config??[])
export function codexSkillEnabled(content:string,path:string,name:string,initial:boolean){
  const rules=skillRules(content).filter(rule=>rule.path===path||rule.name===name)
  return rules.length?rules.every(rule=>rule.enabled!==false):initial
}
export function patchCodexSkillEnabled(content:string,path:string,name:string,enabled:boolean){
  const before=parseConfiguration(content,'toml'),rules=skillRules(content),matching=rules.filter(rule=>rule.path===path||rule.name===name)
  const headers=[...content.matchAll(/^\s*\[\[?[^\n]+\]\]?[^\n]*$/gm)]
  let next=content,found=0
  for(let i=headers.length-1;i>=0;i--){
    const header=headers[i];if(!/^\s*\[\[\s*skills\.config\s*\]\]/.test(header[0]))continue
    const start=header.index!,end=headers[i+1]?.index??content.length,block=content.slice(start,end),rule=skillRules(block)[0]
    if(!rule||rule.path!==path&&rule.name!==name)continue
    found++
    const matches=[...block.matchAll(/^([ \t]*enabled[ \t]*=[ \t]*)(true|false)([^\n]*)$/gm)]
    if(matches.length>1)throw new Error('Skill 启停规则重复，请检查高级配置')
    const changed=matches.length?block.replace(/^([ \t]*enabled[ \t]*=[ \t]*)(true|false)([^\n]*)$/m,`$1${enabled}$3`):block.replace(/\s*$/,`\nenabled = ${enabled}\n`)
    next=next.slice(0,start)+changed+next.slice(end)
  }
  if(found!==matching.length)throw new Error('此 Skill 使用了非标准 TOML 规则，请在高级配置中调整')
  if(!found){if(enabled)return content;next=content+`\n[[skills.config]]\npath = ${JSON.stringify(path)}\nenabled = false\n`}
  const expected=structuredClone(before) as Record<string,unknown>,skills=(expected.skills??={}) as {config?:SkillRule[]}
  skills.config=matching.length?rules.map(rule=>rule.path===path||rule.name===name?{...rule,enabled}:rule):[...rules,{path,enabled:false}]
  if(JSON.stringify(parseConfiguration(next,'toml'))!==JSON.stringify(expected))throw new Error('Skill 设置无法无损应用，请检查高级配置')
  return next
}
export function validateCodexConfiguration(content:string){const data=parseConfiguration(content,'toml');for(const key of ['model','model_provider','model_reasoning_effort'])if(data[key]!==undefined&&typeof data[key]!=='string')throw new Error(`${key} 必须为字符串`);const servers=data.mcp_servers;if(servers!==undefined){if(!servers||typeof servers!=='object'||Array.isArray(servers))throw new Error('mcp_servers 必须是表');for(const value of Object.values(servers)){if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('MCP Server 必须是表');const s=value as Record<string,unknown>;if(s.command!==undefined&&s.url!==undefined)throw new Error('MCP command 与 url 不能同时配置');for(const key of ['args','enabled_tools','disabled_tools'])if(s[key]!==undefined&&(!Array.isArray(s[key])||(s[key] as unknown[]).some(v=>typeof v!=='string')))throw new Error(`${key} 必须是字符串数组`)}}}
