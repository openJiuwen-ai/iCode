// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { requestConfigurationSave } from '@icode-teams/plugin-sdk/ui/agent'
import { shareConfigurationQueries } from '@icode-teams/plugin-sdk/ui/agent'
import { nativeRolePort } from '@icode-teams/plugin-sdk/ui/agent'
import { mcpTargetPolicy } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-ownership-policy'
import type { ConfigurationPort, ConfigurationDocument, ConfigurationResource, ConfigurationQueryContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { field, group, recordGroups, at, patchConfiguration, decodedField, jsonValue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import type { AgentFileDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedOpenCodeVersion } from '../../shared/verified-version.js'
import { parseOpenCodeConfiguration, validateOpenCodeConfiguration, type OpenCodeConfiguration, type OpenCodeCategory } from '../configuration-contract.js'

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

export function openCodeConfigurationPort(request:<T>(command:Record<string,unknown>)=>Promise<T>,context?:ConfigurationQueryContext):ConfigurationPort {
  const inventories=new Map<string,OpenCodeConfiguration>()
  const activeCwd=new Map<string,string|undefined>()
  const categoryGenerations=new Map<string,number>()
  const diagnostics=new Map<string,string[]>(),queries=new Map<string,number>()
  const cacheKey=(category:string,directory?:string)=>JSON.stringify([category,directory??null])
  const currentInventory=(category:string,directory?:string)=>{
    const resolvedCwd=directory!==undefined?directory:activeCwd.get(category)
    const state=inventories.get(cacheKey(category,resolvedCwd))
    return state?{inventory:state,cwd:resolvedCwd}:undefined
  }
  const fileTargets = (category:string) => {
    const inventory = currentInventory(category)?.inventory
    const files = inventory?.files.filter(file => file.category === category) ?? []
    const verified = inventory && isVerifiedOpenCodeVersion(inventory.version)
    const preferred = files.find(file => file.path.endsWith('opencode.json')) ?? files[0]
    const writable = files.filter(file => !file.issue && !file.rawOnly && verified)
    const choices = writable.map(file => [file.key, file.path] as [string,string])
    return { preferred, writable, choices, multiple: files.length > 1 }
  }
  const readTarget = async (category:string, selected?:string) => {
    const cached = currentInventory(category)
    if (!cached) throw new Error('请先读取配置')
    const { preferred, writable } = fileTargets(category)
    if (!writable.length) throw new Error('没有可写的 OpenCode 配置文件，请先处理文件读取或格式问题。')
    const file = writable.find(item => item.key === (selected || preferred?.key))
    if (!file) throw new Error('原配置文件不可用，请重新选择写入文件。')
    const { document } = await request<{document:AgentFileDocument}>({
      action:'configuration.read', category, ...(cached.cwd ? {cwd:cached.cwd} : {}), binding:cached.inventory.binding, key:file.key,
    })
    if (document.key !== file.key || document.path !== file.path || document.readOnly || document.rawFile || document.issue) {
      throw new Error('所选配置文件已变化或不可写，请重新读取。')
    }
    validateOpenCodeConfiguration(document, document.content)
    return { cached, file, document }
  }
  const roles=nativeRolePort({tool:'opencode'},request)
  const wrap=(document:AgentFileDocument,resource:ConfigurationResource,binding?:string,directory?:string):ConfigurationDocument=>({resource:{...resource,rawOnly:document.rawFile,issue:document.issue,origin:{id:document.path+'#'+resource.id,fact:'declaration',scope:document.sourceScope??'user',access:document.readOnly?'read-only':'read-write',reason:document.readOnlyReason,readAt:new Date().toISOString()}},issues:document.issue?[document.issue]:undefined,content:document.content,revision:document.revision,format:document.format,path:document.path,readOnly:document.readOnly,readOnlyReason:document.readOnlyReason,native:{...document,binding,cwd:directory}})
  const port:ConfigurationPort = {toolType:'opencode',target:'当前系统用户 · OpenCode',context:Object.freeze(context??{tool:'opencode',instance:'opencode',scope:'user'}),categories:['agent','model','skill','mcp'],
    async prepareForOperation(operation, category) {
      if ((operation === 'read' || operation === 'draft' || operation === 'remove') && category) await port.list(category)
    },
    nativeOnly:['hook','plugin'],
    versionWarning:context?.version&&!isVerifiedOpenCodeVersion(context.version)?unverifiedVersionReadOnlyReason:undefined,
    issues:(category,directory)=>category==='agent'?roles.diagnostics():diagnostics.get(cacheKey(category,directory))??[],
    async mcpReferenceScope(){ const {configuration}=await request<{configuration:OpenCodeConfiguration}>({action:"configuration.list",category:"mcp"});return {source:"configRoot",path:configuration.root} },
    async list(category,directory){
      if(category==='agent')return roles.list()
      activeCwd.set(category,directory)
      const epoch=(categoryGenerations.get(category)??0)+1
      categoryGenerations.set(category,epoch)
      const key=cacheKey(category,directory),query=(queries.get(key)??0)+1;queries.set(key,query)
      const state=(await request<{configuration:OpenCodeConfiguration}>({action:'configuration.list',category,...(directory?{cwd:directory}:{})})).configuration
      if(epoch===categoryGenerations.get(category)){
        inventories.set(key,state)
        if(queries.get(key)===query)diagnostics.set(key,state.diagnostics??[])
      }
      if(category==='mcp'){
        const list:ConfigurationResource[]=state.resources.mcp.filter(resource=>resource.key).map(resource=>({id:resource.key+'/mcp/'+encodeURIComponent(resource.name),name:resource.name,scope:resource.scope,source:resource.path,issue:resource.issue}))
        for(const file of state.files.filter(file=>file.category==='mcp'&&file.issue&&(file.rawOnly||!state.resources.mcp.some(resource=>resource.key===file.key))))list.push({id:file.key,name:file.label,scope:'配置文件',source:file.path,issue:file.issue,rawOnly:true})
        return list
      }
      return [...state.files.filter(f=>f.category===category&&!state.resources[category as OpenCodeCategory].some(r=>r.key===f.key&&r.path?.endsWith('.md'))).map(f=>({id:f.key,name:f.label,scope:'当前系统用户',source:f.path,issue:f.issue,rawOnly:f.rawOnly})),...state.resources[category as OpenCodeCategory].filter(r=>r.key&&r.path?.endsWith('.md')).map(r=>({id:r.key!,name:r.name,description:r.description,scope:r.scope,source:r.path,...(category==='skill'?{skill:{key:r.skillId??r.name,sourceId:r.canonicalSourceId??r.path}}:{})}))]
    },
    async read(category,resource,directory){
      if(category==='agent')return roles.read(resource)
      const state=inventories.get(cacheKey(category,directory))
      if(!state||activeCwd.get(category)!==directory)throw new Error('请先读取当前目录清单')
      const binding=state.binding
      const {document}=await request<{document:AgentFileDocument}>({action:'configuration.read',category,...(directory?{cwd:directory}:{}),binding,key:category==='mcp'?resource.id.split('/mcp/')[0]:resource.id})
      return wrap(document,resource,binding,directory)
    },
    groups(category,document,content){if(category==='agent')return roles.groups(document,content);const native=document.native as AgentFileDocument;if(native.rawFile||document.resource.rawOnly)return [];if(native.format==='markdown')return [group('作用范围',[field('skill_path','安装路径',document.path,{readOnly:true})],document.resource.scope+'；文件已发现，不等于角色已允许或运行时已加载。'),group('查看内容',[field('skill_preview','Skill 内容',content,{kind:'textarea',readOnly:true})],undefined,true)];const data=parseOpenCodeConfiguration(content),v1=native.dialect==='opencode-v1'
      if(category==='model'){const key=v1?'provider':'providers',providers=data[key] as Record<string,Record<string,unknown>>|undefined;return [group('应用设置',[field('model','默认模型',data.model),...(v1?[field('small_model','小任务模型',data.small_model)]:[])],'角色绑定在 Agent 页签；variant 是命名参数组合，不是新模型。'),...recordGroups([key],'Provider',providers,(name,p)=>group(`连接定义 · ${name}`,[field([key,name,'name'],'名称',p.name),field(v1?[key,name,'options','baseURL']:[key,name,'api','url'],'服务地址',at(p,v1?['options','baseURL']:['api','url']))])),group('其他配置',[field(key,'Provider / Model / Variant（JSON）',providers,{kind:'textarea'})],'保留原生认证与参数覆盖关系。',true)]}
      if(category==='skill')return [group('发现设置',[field(v1?'skills/paths':'skills','发现路径 / URL',v1?at(data,['skills','paths']):data.skills,{kind:'list'}),...(v1?[field('skills/urls','URL 发现源',at(data,['skills','urls']),{kind:'list'})]:[])],'搜索路径不是已安装清单。角色 Skill 权限在 Agent 页签管理；此页不下载 URL 内容。')]
      const prefix=v1?['mcp']:['mcp','servers'],servers=at(data,prefix) as Record<string,Record<string,unknown>>|undefined
      return [...Object.entries(servers??{}).filter(([name])=>name===document.resource.name).flatMap(([name,s])=>{if(!s||typeof s!=='object'||Array.isArray(s))return [group('连接定义 · '+name,[field([...prefix,name],name,s,{valueType:'object'})])];const f=(key:string,label:string,options:Parameters<typeof field>[3]={})=>({...field(key,label,s[key],options),id:JSON.stringify([...prefix,name,key])});return [group(`连接定义 · ${name}`,[f('type','原生类型（local / remote）'),...(s.type==='remote'?[f('url','URL'),f('headers','请求头',{kind:'map',sensitive:true})]:[f('command','启动命令与参数',{kind:'list'}),f('environment','环境变量',{kind:'map',sensitive:true})])]),group(`应用设置 · ${name}`,[f(v1?'enabled':'disabled',v1?'配置启用（true / false）':'配置停用（true / false）')],'配置声明；尚未探测连接。')] }),group('工具权限',[field(v1?'permission':'permissions','工具权限规则',data[v1?'permission':'permissions'],v1?{kind:'map',choices:[['allow','允许'],['ask','询问'],['deny','禁止']]}:{kind:'table',columns:[{key:'action',label:'工具名 / 匹配规则'},{key:'resource',label:'资源匹配'},{key:'effect',label:'策略',kind:'select',choices:[['allow','允许'],['ask','询问'],['deny','禁止']]}]})],v1?'V1 工具权限映射，角色权限可覆盖。':'V2 按工具名 / 通配匹配的 allow / ask / deny 规则；顺序与其他工具权限共同生效。'),group('更多配置',[],'其他原生 MCP 选项可在下方原始配置文件中编辑。',true)]
    },
    patch(category,document,content,id,value){if(category==='agent')return roles.patch(document,content,id,value);const path=decodedField(id),key=String(path.at(-1));return patchConfiguration(content,'jsonc',path,['skills','paths','urls','mcp','provider','providers','command','environment','headers','enabled','disabled','permission','permissions'].includes(key)?jsonValue(value):value||undefined)},
    validate(category,document,content){if(category==='agent')roles.validate(document,content);else validateOpenCodeConfiguration(document.native as AgentFileDocument,content)},
    definition(category,document,content){
      if(category==='skill'&&document.format==='markdown'){if(document.resource.scope.startsWith('当前项目'))throw new Error('项目 Skill 随工作目录发现，不加入全局资源');if(!document.path)throw new Error('Skill 安装路径未返回');return {category,name:document.resource.name,toolType:null,payload:{kind:'skill',directory:document.path.replace(/[\\/]SKILL\.md$/i,''),content}}}
      if(category==='model'){
        const sanitized=redactSensitiveValue(parseOpenCodeConfiguration(content))
        return {category,name:document.resource.name,toolType:'opencode',payload:{kind:'native',format:document.format,content:JSON.stringify(sanitized,null,2)}}
      }
      if(category!=='mcp')return {category,name:document.resource.name,toolType:'opencode',payload:{kind:'native',format:document.format,content}}
      const native=document.native as AgentFileDocument,server=at(parseOpenCodeConfiguration(content),[...(native.dialect==='opencode-v1'?['mcp']:['mcp','servers']),document.resource.name]) as Record<string,unknown>
      if(!server)throw new Error('MCP Server 不存在')
      if(Object.keys(server).some(k=>!['type','url','headers','command','environment','enabled','disabled','oauth','timeout'].includes(k))||server.oauth!==undefined&&server.oauth!==false||server.timeout!==undefined){
        const sanitized=redactSensitiveValue(Object.fromEntries(Object.entries(server).filter(([k])=>!['enabled','disabled'].includes(k))))
        return {category,name:document.resource.name,toolType:'opencode',payload:{kind:'native',format:'json',content:JSON.stringify(sanitized)}}
      }
      const safeHeaders=redactMapValues(server.headers) as Record<string,string>
      const safeEnv=redactMapValues(server.environment) as Record<string,string>
      return {category,name:document.resource.name,toolType:null,payload:server.type==='remote'?{kind:'mcp',transport:'http',url:String(server.url),headers:safeHeaders}:{kind:'mcp',transport:'stdio',command:String((server.command as string[])?.[0]??''),args:(server.command as string[])?.slice(1)??[],env:safeEnv}}
    },
    applicationTargetKind:'file',
    applicationTargets(category){
      if (category !== 'mcp') return []
      const { multiple, choices } = fileTargets(category)
      return multiple ? choices : []
    },
    async applyDefinition(category,definition,destination,applicationTarget){
      if(category==='skill'&&definition.payload.kind==='skill'){
        throw new Error('受管 Skill 已统一应用至跨 Agent 用户共享目录（~/.agents/skills/），不再改写 opencode.jsonc；请在“我的资源”中直接应用')
      }
      if(category==='mcp'){
        const boundFile = destination?.resource.id.split('/mcp/')[0]
        if (boundFile && applicationTarget && boundFile !== applicationTarget) throw new Error('应用文件与原配置不一致，请重新读取。')
        const {cached,file,document} = await readTarget('mcp', applicationTarget ?? boundFile)
        const v1=document.dialect==='opencode-v1',path=v1?['mcp',definition.name]:['mcp','servers',definition.name],data=parseOpenCodeConfiguration(document.content)
        const connection=definition.payload.kind==='mcp'?definition.payload.transport==='http'?{type:'remote',url:definition.payload.url,headers:definition.payload.headers??{}}:{type:'local',command:[definition.payload.command,...definition.payload.args??[]],environment:definition.payload.env??{}}:definition.toolType==='opencode'&&definition.payload.kind==='native'?parseOpenCodeConfiguration(definition.payload.content):undefined
        if(!connection)throw new Error('此 MCP 原生连接仅适用于原工具')
        const old=at(data,path) as Record<string,unknown>|undefined
        const policy=mcpTargetPolicy(old??{[v1?'enabled':'disabled']:v1},connection,['enabled','disabled','timeout'],['type','command','environment','url','headers','oauth','cwd'])
        const next={...policy,...connection}
        const content=patchConfiguration(document.content,'jsonc',path,next)
        return {...wrap({...document,content},{id:file.key+'/mcp/'+encodeURIComponent(definition.name),name:definition.name,scope:'当前系统用户'},cached.inventory.binding,cached.cwd),originalContent:document.content}
      }
      if(definition.toolType!=='opencode'||definition.payload.kind!=='native'||!destination||destination.readOnly||destination.format!==definition.payload.format)throw new Error('请选择匹配的可编辑原生配置')
      if(category==='agent'&&destination.resource.name!==definition.name)throw new Error('原生 Agent 配置仅可应用到同名角色')
      return {...destination,content:definition.payload.content,originalContent:destination.content}
    },
    creation(category){
      if (category !== 'mcp' && category !== 'model') return undefined
      const { multiple, choices, preferred } = fileTargets(category)
      const fields = []
      if (multiple && choices.length) {
        if (!choices.some(([key]) => key === preferred?.key)) choices.unshift(['', '请选择写入文件'])
        fields.push(field('file', '写入文件', choices[0]![0], {kind:'select', choices}))
      }
      if (category === 'mcp') return {title:'添加 MCP',nameLabel:'Server 名称',fields}
      return fields.length ? {title:'添加模型服务商',nameLabel:'Provider 名称',fields} : undefined
    },
    canRemove(category){return category==='mcp'},
    async remove(category,document){if(category!=='mcp')throw new Error('此类别不支持取消应用');const native=document.native as AgentFileDocument;const path=native.dialect==='opencode-v1'?['mcp',document.resource.name]:['mcp','servers',document.resource.name];await port.save(category,document,patchConfiguration(document.content,'jsonc',path,undefined))},
    canCreate(category){return (!context?.version||isVerifiedOpenCodeVersion(context.version))&&(category==='model'||category==='mcp')},
    async create(category,name,values){
      if (category !== 'mcp' && category !== 'model') throw new Error('此类别不支持新建配置')
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(name)) throw new Error('请填写有效的名称')
      const {cached,file,document} = await readTarget(category,values?.[JSON.stringify(['file'])])
      const v1=document.dialect==='opencode-v1',path=category==='mcp'?(v1?['mcp',name]:['mcp','servers',name]):[v1?'provider':'providers',name];const data=parseOpenCodeConfiguration(document.content);if(at(data,path)!==undefined)throw new Error('名称已存在');const content=patchConfiguration(document.content,'jsonc',path,category==='mcp'?{type:'local',command:[''],[v1?'enabled':'disabled']:!v1}:{name,models:{}});return {...wrap({...document,content},{id:category==='mcp'?file.key+'/mcp/'+encodeURIComponent(name):file.key,name:category==='mcp'?name:file.label,scope:'当前系统用户'},cached.inventory.binding,cached.cwd),originalContent:document.content}},
    async save(category,document,content){
      if(category==='agent')return roles.save(document,content)
      const target=document.native as AgentFileDocument&{binding?:string;cwd?:string}
      if(!target.binding)throw new Error('OpenCode 草稿缺少原始安装绑定，请重新读取')
      const {document:saved,saved:verified}=await requestConfigurationSave<{document:AgentFileDocument;saved:boolean}>(request,category,{action:'configuration.save',category,...(target.cwd?{cwd:target.cwd}:{}),binding:target.binding,key:category==='mcp'?document.resource.id.split('/mcp/')[0]:document.resource.id,content,expectedRevision:document.revision})
      if(!verified)throw new Error('OpenCode 保存未回读')
      return wrap(saved,document.resource,target.binding,target.cwd)
    }
  }
  return shareConfigurationQueries(port)
}
