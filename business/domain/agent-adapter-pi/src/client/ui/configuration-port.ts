// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { requestConfigurationSave } from '@icode-teams/plugin-sdk/ui/agent'
import { shareConfigurationQueries } from '@icode-teams/plugin-sdk/ui/agent'
import type { PiConfigurationSummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import type { ConfigurationPort, ConfigurationDocument, ConfigurationResource, ConfigurationQueryContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { field, group, recordGroups, at, parseConfiguration, patchConfiguration, decodedField, jsonValue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import type { AgentFileDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedPiVersion } from '../../shared/verified-version.js'

const REDACTED_SECRET = '[REDACTED]'
const SENSITIVE_VALUE_KEY = /(?:api[_-]?key|token|secret|password|passwd|credential|authorization|auth|cookie|private)/i
const SENSITIVE_MAP_KEY = /^(?:headers|environment|env)$/i

function redactMapValues(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' ? REDACTED_SECRET : redactSensitiveValue(v)]),
  )
}

function redactSensitiveValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => redactSensitiveValue(item))
  if (!value || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_MAP_KEY.test(k)) {
      result[k] = typeof v === 'string' ? REDACTED_SECRET : redactMapValues(v)
    } else if (SENSITIVE_VALUE_KEY.test(k)) {
      result[k] = typeof v === 'string' ? REDACTED_SECRET : redactSensitiveValue(v)
    } else {
      result[k] = redactSensitiveValue(v)
    }
  }
  return result
}

export function piConfigurationPort(request:<T>(command:Record<string,unknown>)=>Promise<T>,context?:ConfigurationQueryContext):ConfigurationPort {
  let skillSummary:PiConfigurationSummary|undefined,skillError:string|undefined
  const wrap=(document:AgentFileDocument,resource:ConfigurationResource):ConfigurationDocument=>({resource:{...resource,rawOnly:document.rawFile,issue:document.issue,origin:{id:document.path+'#'+resource.id,fact:'declaration',scope:'user',access:document.readOnly?'read-only':'read-write',reason:document.readOnlyReason,readAt:new Date().toISOString()}},issues:document.issue?[document.issue]:undefined,content:document.content,revision:document.revision,format:'json',path:document.path,readOnly:document.readOnly,readOnlyReason:document.readOnlyReason,native:document})
  const port:ConfigurationPort={toolType:'pi',target:'当前系统用户 · Pi',context:Object.freeze(context??{tool:'pi',instance:'pi',scope:'user'}),categories:['model','skill'],
    nativeOnly:['hook','plugin'],
    versionWarning:context?.version&&!isVerifiedPiVersion(context.version)?unverifiedVersionReadOnlyReason:undefined,
    unavailableReason:category=>category==='agent'?'当前适配器没有可编辑的原生 Agent 角色配置':category==='mcp'?'Pi 原生不提供此配置能力':undefined,
    issues:category=>category==='skill'?[...skillSummary?.diagnostics??[],...skillError?[skillError]:[]]:[],
    async list(category){if(category==='skill'){try{skillSummary=(await request<{configuration:PiConfigurationSummary}>({action:'pi.config',category:'skill'})).configuration;skillError=undefined}catch(error){skillSummary=undefined;skillError='Skill 发现范围读取失败：'+(error instanceof Error?error.message:String(error))}};return category==='model'?[{id:'settings',name:'默认模型与应用设置',scope:'当前系统用户'},{id:'models',name:'自定义 Provider 与模型',scope:'当前系统用户'}]:[{id:'settings',name:'Skill 发现设置',scope:'当前系统用户'}]},
    async read(_category,resource){const {document}=await request<{document:AgentFileDocument}>({action:'config.native.read',key:resource.id});return wrap(document,resource)},
    groups(category,document,content){if(document.resource.rawOnly)return [];const data=parseConfiguration(content,'json');if(category==='skill')return [group('发现范围',[],skillSummary?[...skillSummary.skillDirectories,...skillSummary.configuredSkills].join(' · ')+'；发现源不是运行时加载清单。':'读取实际原生发现范围后显示。'),group('发现设置',[field('skills','显式 Skill 路径',data.skills,{kind:'list'})],'显式发现源；不等于禁用其他自动发现目录，也不是运行时加载清单。')];if(document.resource.id==='settings')return [group('应用设置',[field('defaultProvider','默认 Provider',data.defaultProvider,{valueType:'string'}),field('defaultModel','默认模型',data.defaultModel,{valueType:'string'}),field('defaultThinkingLevel','默认 Thinking Level',data.defaultThinkingLevel,{valueType:'string'})],'登录凭据由 Pi 原生认证管理，不读取 auth.json。')];const providers=data.providers as Record<string,Record<string,unknown>>|undefined;return [group('连接与模型定义',[field('providers','Provider 与模型（JSON）',providers,{kind:'textarea'})],'每个 Provider 的 API、地址、认证引用与模型能力保留原生形式。'),...recordGroups(['providers'],'Provider',providers,(name,p)=>group(name,[field(['providers',name,'baseUrl'],'Base URL',p.baseUrl),field(['providers',name,'api'],'API 协议',p.api),field(['providers',name,'apiKey'],'认证引用',p.apiKey,{kind:'password'})]))]},
    patch(_category,_document,content,id,value){const path=decodedField(id),key=String(path.at(-1));return patchConfiguration(content,'json',path,['skills','providers'].includes(key)?jsonValue(value):value||undefined)},
    validate(_category,_document,content){const data=parseConfiguration(content,'json');if(data.skills!==undefined&&(!Array.isArray(data.skills)||data.skills.some(v=>typeof v!=='string')))throw new Error('skills 必须是路径数组')},
    definition(category,document,content){const data=parseConfiguration(content,'json'),projected=category==='skill'?{skills:data.skills}:document.resource.id==='settings'?Object.fromEntries(Object.entries(data).filter(([k])=>['defaultProvider','defaultModel','defaultThinkingLevel'].includes(k))):redactSensitiveValue(data);return {category,name:document.resource.name,toolType:'pi',payload:{kind:'native',format:'json',content:JSON.stringify(projected,null,2)}}},
    async applyDefinition(category,definition,destination){if(category==='skill'&&definition.payload.kind==='skill')throw new Error('受管 Skill 已统一应用至跨 Agent 用户共享目录（~/.agents/skills/），不再改写 Pi settings.json；请在“我的资源”中直接应用');if(definition.toolType!=='pi'||definition.payload.kind!=='native'||!destination||destination.readOnly||destination.format!==definition.payload.format)throw new Error('请选择匹配的 Pi 原生配置');const values=parseConfiguration(definition.payload.content,'json');const keys=category==='skill'?['skills']:destination.resource.id==='settings'?['defaultProvider','defaultModel','defaultThinkingLevel']:Object.keys(values);if(Object.keys(values).some(k=>!keys.includes(k)))throw new Error('模板含有其他类别字段，请重新保存公共资源');let content=destination.content;for(const [key,value] of Object.entries(values))content=patchConfiguration(content,'json',[key],value);return {...destination,content,originalContent:destination.content}},
    canCreate(category){return category==='model'},
    async create(_category,name){if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(name))throw new Error('请填写有效的 Provider 名称');const {document}=await request<{document:AgentFileDocument}>({action:'config.native.read',key:'models'});const data=parseConfiguration(document.content,'json');if(at(data,['providers',name])!==undefined)throw new Error('Provider 名称已存在');const content=patchConfiguration(document.content,'json',['providers',name],{baseUrl:'',api:'openai-completions',apiKey:'',models:[]});return {...wrap({...document,content},{id:'models',name:'自定义 Provider 与模型',scope:'当前系统用户'}),originalContent:document.content}},
    async save(category,document,content){const {document:saved,saved:verified}=await requestConfigurationSave<{document:AgentFileDocument;saved:boolean}>(request,category,{action:'config.native.save',key:document.resource.id,content,expectedRevision:document.revision});if(!verified)throw new Error('Pi 保存未回读');return wrap(saved,document.resource)}
  };return shareConfigurationQueries(port)
}
