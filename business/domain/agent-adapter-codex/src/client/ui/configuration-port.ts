// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { requestConfigurationSave } from '@icode-teams/plugin-sdk/ui/agent'
import { stringify as stringifyToml } from 'smol-toml'
import { shareConfigurationQueries } from '@icode-teams/plugin-sdk/ui/agent'
import { nativeRolePort } from '@icode-teams/plugin-sdk/ui/agent'
import { mcpTargetPolicy } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-ownership-policy'
import type { ConfigurationPort, ConfigurationDocument, ConfigurationResource, ConfigurationQueryContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { field, group, recordGroups, at, parseConfiguration, patchConfiguration, decodedField, jsonValue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import type { CodexConfigurationSummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import type { AgentFileDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract'
import { patchCodexSkillEnabled, codexSkillEnabled, validateCodexConfiguration } from '../configuration-validation.js'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedCodexVersion } from '../../shared/verified-version.js'

const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]'
const SAFE_ENV_REFERENCE_KEYS = new Set(['env_key', 'bearer_token_env_var', 'env_http_headers'])
const SENSITIVE_MAP_KEYS = new Set(['headers', 'http_headers', 'env'])
const NON_SECRET_TOKEN_COUNT_KEY = /(?:^|[_-])(?:max_tokens|token_limit|tokens_limit|token_budget|context_tokens)$/i
const SENSITIVE_KEY_PATTERN = /(?:api[_-]?key|token|secret|password|passwd|credential|authorization|auth|cookie|private[_-]?key|access[_-]?key)/i

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function rewriteMcpTable(text: string, name: string, next?: Record<string, unknown>) {
  const expected = parseConfiguration(text, 'toml')
  const servers = isPlainRecord(expected.mcp_servers) ? expected.mcp_servers : {}
  if (!Object.hasOwn(servers, name) && !next) throw new Error('MCP 连接已不存在，请重新读取')
  if (next) expected.mcp_servers = { ...servers, [name]: next }
  else delete servers[name]
  let drop = false
  let result = text.split('\n').filter(line => {
    if (/^\s*\[/.test(line)) {
      const table = parseConfiguration(line + '\n', 'toml').mcp_servers
      drop = isPlainRecord(table) && Object.hasOwn(table, name)
    }
    return !drop
  }).join('\n')
  if (next) for (const [key, value] of Object.entries(next)) result = patchConfiguration(result, 'toml', ['mcp_servers', name, key], value)
  const actual = parseConfiguration(result, 'toml')
  if (!next && !Object.keys(servers).length && !actual.mcp_servers) delete expected.mcp_servers
  const compare = (value: unknown) => JSON.stringify(value, (_, row) => isPlainRecord(row) ? Object.fromEntries(Object.keys(row).sort().map(k => [k, row[k]])) : row)
  if (compare(actual) !== compare(expected)) throw new Error('MCP 配置无法仅替换当前条目，请在原生配置中核对')
  return result
}

function redactMapValues(record: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(record)) {
    result[key] = typeof value === 'string' && value.length > 0 ? REDACTED_SECRET_PLACEHOLDER : String(value ?? '')
  }
  return result
}

function redactSensitiveObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => redactSensitiveObject(item))
  if (!isPlainRecord(value)) return value
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase()
    if (SAFE_ENV_REFERENCE_KEYS.has(lower)) {
      result[key] = entry
    } else if (SENSITIVE_MAP_KEYS.has(lower) && isPlainRecord(entry)) {
      result[key] = redactMapValues(entry)
    } else if (!NON_SECRET_TOKEN_COUNT_KEY.test(key) && SENSITIVE_KEY_PATTERN.test(key)) {
      result[key] = isPlainRecord(entry) ? redactMapValues(entry) : REDACTED_SECRET_PLACEHOLDER
    } else if (isPlainRecord(entry) || Array.isArray(entry)) {
      result[key] = redactSensitiveObject(entry)
    } else {
      result[key] = entry
    }
  }
  return result
}

export function codexConfigurationPort(id:string,request:<T>(command:Record<string,unknown>)=>Promise<T>,context?:ConfigurationQueryContext):ConfigurationPort {
  let cwd:string|undefined,userReadOnly:boolean|undefined
  const issues=new Map<string,readonly string[]>(),generations=new Map<string,number>()
  const roles=nativeRolePort({tool:'codex',id},request)
  const wrap=(document:AgentFileDocument,resource:ConfigurationResource):ConfigurationDocument=>({resource,content:document.content,revision:document.revision,format:'toml',path:document.path,readOnly:document.readOnly,readOnlyReason:document.readOnlyReason,native:document})
  const port:ConfigurationPort = {toolType:'codex',target:'当前系统用户 · Codex 配置目标',context:Object.freeze(context??{tool:'codex',instance:id,scope:'user'}),categories:['agent','model','skill','mcp'],
    nativeOnly:['hook'],observationMode:'automatic',
    versionWarning:context?.version&&!isVerifiedCodexVersion(context.version)?unverifiedVersionReadOnlyReason:undefined,
    unavailableReason:category=>category==='plugin'?'当前适配器没有已验证的原生配置接口':undefined,
    issues:(category,directory)=>issues.get(JSON.stringify([category,directory]))??[],
    async mcpReferenceScope(){
      const {document}=await request<{document:AgentFileDocument}>({action:'config.native.read',id,key:'user_config'})
      const parent=document.path.slice(0,Math.max(document.path.lastIndexOf('/'),document.path.lastIndexOf('\\'))+1)
      if(!parent)throw new Error('Codex 未返回绝对配置文件位置')
      return {source:'configRoot',path:parent}
    },
    async list(category,directory,fresh){
      cwd=directory
      const key=JSON.stringify([category,directory]),generation=(generations.get(key)??0)+1;generations.set(key,generation)
      if(category==='agent'){const resources=await roles.list(directory,fresh);if(generations.get(key)===generation)issues.set(key,roles.diagnostics(directory));return resources}
      if(category==='skill'){
        const {configuration}=await request<{configuration:Partial<CodexConfigurationSummary>}>({action:'codex.config.category',id,category:'skill',...(directory?{cwd:directory}:{}),...(fresh?{fresh:true}:{})})
        if(!configuration.skills)throw new Error('原生 Skill 清单未返回')
        if(generations.get(key)===generation)issues.set(key,configuration.skillDiagnostics??[])
        return configuration.skills.map(skill=>{
          if(!skill.sourceKey)throw new Error('原生 Skill 来源标识未返回')
          const scope=['repo','project'].includes(skill.scope??'')?'project' as const:skill.scope==='system'?'builtin' as const:'user' as const
          return {id:skill.sourceKey,name:skill.name,skill:{key:skill.name,sourceId:skill.canonicalSourceId??skill.path},scope:(scope==='project'?'当前项目 · ':scope==='builtin'?'内置 · ':'当前系统用户 · ')+(skill.enabled?'配置启用 · 未确认加载':'配置停用'),source:skill.path,readOnly:true,origin:{id:skill.sourceKey,fact:'effective' as const,scope,access:'read-only' as const,reason:'原生发现；正文只读',readAt:configuration.readAt}}
        })
      }
      const project:ConfigurationResource[] = category==='model'&&directory?[{id:'model:project',name:'所选项目的有效模型',scope:'当前项目 · 只读',source:directory,readOnly:true,origin:{id:'config/read:'+directory,fact:'effective',scope:'project',access:'read-only',reason:'项目有效结果不写回用户配置'}}]:[]
      let document:AgentFileDocument
      try{document=(await request<{document:AgentFileDocument}>({action:'config.native.read',id,key:'user_config'})).document}
      catch(error){const message='用户配置文件读取失败：'+(error instanceof Error?error.message:String(error));if(generations.get(key)===generation)issues.set(key,[message]);userReadOnly=true;return [{id:'config:raw',name:'用户配置文件',scope:'当前系统用户',issue:{scope:'document',code:'read',message}},...project]}
      let data:Record<string,unknown>
      try{data=parseConfiguration(document.content,'toml')}catch(error){const message='配置文件格式有误：'+(error instanceof Error?error.message:String(error));if(generations.get(key)===generation)issues.set(key,[...document.diagnostics??[],message]);userReadOnly=document.readOnly===true;return [{id:'config:raw',name:'用户配置文件',scope:'当前系统用户',source:document.path,rawOnly:true,issue:{code:'format',message,path:document.path}},...project]}
      if(generations.get(key)===generation)issues.set(key,document.diagnostics??[])
      userReadOnly=document.readOnly===true
      const origin=(key:string)=>({id:document.path+'#'+key,fact:'declaration' as const,scope:'user' as const,access:document.readOnly?'read-only' as const:'read-write' as const,reason:document.readOnlyReason,readAt:new Date().toISOString()})
      if(category==='mcp'){
        const diagnostics = [...document.diagnostics ?? []]
        if(data.mcp_servers!==undefined&&!isPlainRecord(data.mcp_servers))diagnostics.push('mcp_servers 结构无法完整枚举')
        if(isPlainRecord(data.profiles)&&Object.values(data.profiles).some(profile=>isPlainRecord(profile)&&Object.hasOwn(profile,'mcp_servers')))diagnostics.push('Profile 中的 MCP 声明尚未纳入全局核对')
        if(generations.get(key)===generation)issues.set(key,diagnostics)
        if(data.mcp_servers!==undefined&&!isPlainRecord(data.mcp_servers))return [{id:'config:raw',name:'MCP 配置',scope:'当前系统用户',source:document.path,rawOnly:true,issue:{code:'invalid',message:'MCP 设置需要一组 Server 配置，请在原始配置文件中修复。'}}]
        return Object.keys(isPlainRecord(data.mcp_servers)?data.mcp_servers:{}).map(name=>({id:`mcp:${name}`,name,scope:'当前系统用户',source:document.path,readOnly:document.readOnly,description:'配置声明 · 原生状态自动查询',origin:origin('mcp_servers.'+name)}))
      }
      return [{id:category,name:'默认模型与 Provider',scope:'当前系统用户',source:document.path,origin:origin(category)},...(directory?[{id:'model:project',name:'所选项目的有效模型',scope:'当前项目 · 只读',source:directory,readOnly:true,origin:{id:'config/read:'+directory,fact:'effective' as const,scope:'project' as const,access:'read-only' as const,reason:'项目有效结果不写回用户配置'}}]:[])]
    },
    async read(category,resource,directory){
      if(category==='agent')return roles.read(resource,directory)
      if(resource.id==='model:project'){
        if(!directory)throw new Error('项目有效配置需要工作目录')
        const {configuration}=await request<{configuration:Partial<CodexConfigurationSummary>}>({action:'codex.config.category',id,category:'model',cwd:directory})
        return {resource,content:JSON.stringify(configuration,null,2),revision:null,format:'json',readOnly:true,readOnlyReason:'所选项目的有效结果 · 只读',native:configuration}
      }
      const {document}=await request<{document:AgentFileDocument}>({action:'config.native.read',id,key:resource.id.startsWith('skill_')?resource.id:'user_config',...(resource.id.startsWith('skill_')&&directory?{cwd:directory}:{})})
      if(category==='skill'){
        let settings:AgentFileDocument
        try{settings=(await request<{document:AgentFileDocument}>({action:'config.native.read',id,key:'user_config'})).document;parseConfiguration(settings.content,'toml')}
        catch(error){return {resource,content:document.content,format:document.format,revision:document.revision,path:document.path,readOnly:true,readOnlyReason:'启用设置无法读取，正文仍可查看',issues:[{scope:'metadata',message:'Skill 启用设置读取失败：'+(error instanceof Error?error.message:String(error))}],native:{skillContent:document.content,skillPath:resource.source,settingsUnavailable:true}}}
        return {...wrap(settings,resource),...(resource.origin?.scope==='project'?{readOnly:true,readOnlyReason:'项目 Skill · 只读'}:{}),native:{skillContent:document.content,skillPath:resource.source,initialEnabled:resource.scope.includes('配置启用')}}
      }
      return {...wrap(document,resource),format:document.format,readOnly:document.readOnly}
    },
    async inspect(category,directory,fresh){
      if(category!=='mcp')throw new Error('此类别没有独立原生状态查询')
      const {configuration}=await request<{configuration:Partial<CodexConfigurationSummary>}>({action:'codex.config.category',id,category:'mcp',...(directory?{cwd:directory}:{}),...(fresh?{fresh:true}:{})})
      if(!configuration.mcpServers||!configuration.readAt)throw new Error('原生 MCP 状态未返回')
      const servers = configuration.mcpServers
      const failures = servers.filter(row => row.toolsError).length
      const discovered = servers.length ? `Codex 已发现 ${servers.length} 个 MCP 服务` : 'Codex 未发现 MCP 服务'
      const summary = failures ? `${discovered} · ${failures} 项工具列表读取失败` : discovered
      return {
        context: { ...port.context!, cwd: directory, scope: directory ? 'project' : 'user' },
        fact: 'runtime', readAt: configuration.readAt, summary, valueLabel: '工具数',
        rows: servers.map(row => ({
          id: JSON.stringify([row.pluginId, row.name]), name: row.name,
          source: row.pluginId ? '插件 · ' + row.pluginId : 'Codex',
          scope: directory ? 'project' as const : 'user' as const,
          status: row.runtimeStatus === 'connected' ? '已连接' : row.runtimeStatus === 'disconnected' ? '未连接' : row.runtimeStatus,
          value: row.toolsError ? '工具列表读取失败' : row.tools === undefined ? '未返回工具列表' : String(row.tools),
        })),
      }
    },
    groups(category,document,content){if(document.resource.rawOnly)return [];if(category==='agent')return roles.groups(document,content);if(document.resource.id==='model:project'){const c=document.native as Partial<CodexConfigurationSummary>;return [group('项目有效结果',[field('effective-model','模型',c.model,{readOnly:true}),field('effective-provider','Provider',c.modelProvider,{readOnly:true}),field('effective-sandbox','沙盒',c.sandbox,{readOnly:true}),field('effective-approval','审批',c.approvalPolicy,{readOnly:true})])]}if(category==='skill'){const skill=document.native as {skillContent:string;skillPath:string;initialEnabled:boolean;settingsUnavailable?:boolean};if(skill.settingsUnavailable)return [group('Skill 内容',[field('skill_preview','Skill 内容',skill.skillContent,{kind:'textarea',readOnly:true})])];return [group('应用设置',[field('skill_enabled','启用此 Skill',codexSkillEnabled(content,skill.skillPath,document.resource.name,skill.initialEnabled),{kind:'toggle'})],'作用于当前系统用户的新会话；配置启用不代表已在当前会话加载。'),group('来源与作用范围',[field('skill_path','安装路径',skill.skillPath,{readOnly:true})],document.resource.scope+' · 来自 Codex 原生发现清单。'),group('查看内容',[field('skill_preview','Skill 内容',skill.skillContent,{kind:'textarea',readOnly:true})],undefined,true)]}const data=parseConfiguration(content,'toml')
      if(category==='model'){const providers=data.model_providers as Record<string,Record<string,unknown>>|undefined;return [group('应用设置',[field('model','默认模型',data.model,{valueType:'string'}),field('model_provider','Provider',data.model_provider),field('model_reasoning_effort','推理强度',data.model_reasoning_effort)],'角色绑定在 Agent 页签管理；不覆盖已存在会话。'),...recordGroups(['model_providers'],'Provider',providers,(name,p)=>group(`连接定义 · ${name}`,[field(['model_providers',name,'name'],'名称',p.name),field(['model_providers',name,'base_url'],'Base URL',p.base_url),field(['model_providers',name,'env_key'],'认证环境变量',p.env_key),field(['model_providers',name,'wire_api'],'API 协议',p.wire_api)],'登录凭据不复制为 API Key；完整 Provider 参数在原始配置中保留。'))]}
      const name=document.resource.id.slice(4),server=at(data,['mcp_servers',name]) as Record<string,unknown>|undefined;if(server===undefined)throw new Error('MCP Server 已不存在，请重新读取清单');if(!isPlainRecord(server))return [group('连接定义',[field(['mcp_servers',name],name,server,{valueType:'object'})])]
      const f=(key:string,label:string,options:Parameters<typeof field>[3]={})=>field(['mcp_servers',name,key],label,server[key],options)
      return [group('连接定义',[...(server.url?[f('url','URL'),f('bearer_token_env_var','认证环境变量'),f('http_headers','请求头',{kind:'map',sensitive:true}),f('env_http_headers','请求头环境变量',{kind:'map'})]:[f('command','命令'),f('args','启动参数',{kind:'list'}),f('env','环境变量',{kind:'map',sensitive:true})])]),group('应用与工具',[f('enabled','配置启用',{kind:'select',choices:[['','原生默认'],['true','启用'],['false','停用']]}),f('enabled_tools','允许的工具',{kind:'list',unsetLabel:'使用全部原生工具',hint:'首次添加后启用白名单；移除所有条目会禁用全部工具。'}),f('disabled_tools','禁止的工具',{kind:'list',unsetLabel:'取消工具黑名单',hint:'在白名单之后应用；不会自动授予免审批权限。'})],'当前用户的配置声明；原生状态自动查询；配置启用不代表已连接。'),group('更多配置',[f('startup_timeout_sec','启动超时（秒）'),f('tool_timeout_sec','工具超时（秒）')],undefined,true)]
    },
    patch(category,document,content,id,value){if(category==='agent')return roles.patch(document,content,id,value);if(category==='skill'){const skill=document.native as {skillPath:string};return patchCodexSkillEnabled(content,skill.skillPath,document.resource.name,value==='true')}const path=decodedField(id),key=String(path.at(-1));const v=['env','http_headers','env_http_headers','args','enabled_tools','disabled_tools','enabled','startup_timeout_sec','tool_timeout_sec'].includes(key)?jsonValue(value):value===''?undefined:value;return patchConfiguration(content,'toml',path,v)},
    validate(category,document,content){if(category==='agent')roles.validate(document,content);else if(!document.readOnly)validateCodexConfiguration(content)},
    definition(category,document,content){
      if(document.resource.origin?.activation==='inactive')throw new Error('未启用的项目声明仅供查看，不作为生效 Agent 导出')
      if(document.resource.id==='model:project')throw new Error('项目有效模型仅供查看，不作为用户配置模板写回')
      if(category==='skill'){if(document.resource.scope.startsWith('当前项目'))throw new Error('项目 Skill 随工作目录发现，不加入全局资源');const skill=document.native as {skillContent:string;skillPath:string};if(!skill.skillPath)throw new Error('Skill 来源路径未返回');return {category,name:document.resource.name,toolType:null,payload:{kind:'skill',directory:skill.skillPath.replace(/[\\/]SKILL\.md$/i,''),content:skill.skillContent}}}
      if(category==='model'){const data=parseConfiguration(content,'toml'),keys=['model','model_provider','model_reasoning_effort','model_reasoning_summary','model_verbosity','model_context_window','model_auto_compact_token_limit','model_providers'],filtered=Object.fromEntries(Object.entries(data).filter(([k])=>keys.includes(k)));if(isPlainRecord(filtered.model_providers))filtered.model_providers=redactSensitiveObject(filtered.model_providers);return {category,name:document.resource.name,toolType:'codex',payload:{kind:'native',format:'toml',content:stringifyToml(filtered)}}}
      if(category!=='mcp')return {category,name:document.resource.name,toolType:'codex',payload:{kind:'native',format:document.format,content}}
      const server=at(parseConfiguration(content,'toml'),['mcp_servers',document.resource.name]) as Record<string,unknown>
      if(!server)throw new Error('MCP 连接已不存在')
      const policyKeys=['enabled','enabled_tools','disabled_tools','startup_timeout_sec','startup_timeout_ms','tool_timeout_sec','required'],nativeKeys=['cwd','bearer_token_env_var','env_http_headers'];if(Object.keys(server).some(k=>!['url','http_headers','command','args','env',...nativeKeys,...policyKeys].includes(k))||nativeKeys.some(k=>server[k]!==undefined))return {category,name:document.resource.name,toolType:'codex',payload:{kind:'native',format:'json',content:JSON.stringify(redactSensitiveObject(Object.fromEntries(Object.entries(server).filter(([k])=>!policyKeys.includes(k)))))}}
      return {category,name:document.resource.name,toolType:null,payload:server.url?{kind:'mcp',transport:'http',url:String(server.url),headers:isPlainRecord(server.http_headers)?redactMapValues(server.http_headers):{}}:{kind:'mcp',transport:'stdio',command:String(server.command),args:server.args as string[]??[],env:isPlainRecord(server.env)?redactMapValues(server.env):{}}}
    },
    async applyDefinition(category,definition,destination){
      if(category==='skill'&&definition.payload.kind==='skill'){
        throw new Error('受管 Skill 已统一应用至跨 Agent 用户共享目录（~/.agents/skills/），不再写入 ~/.codex/skills 或改写 config.toml；请在“我的资源”中直接应用')
      }
      if(category==='mcp'){
        const {document}=await request<{document:AgentFileDocument}>({action:'config.native.read',id,key:'user_config'}),data=parseConfiguration(document.content,'toml'),path=['mcp_servers',definition.name]
        const connection=definition.payload.kind==='mcp'?definition.payload.transport==='http'?{url:definition.payload.url,http_headers:definition.payload.headers??{}}:{command:definition.payload.command,args:definition.payload.args??[],env:definition.payload.env??{}}:definition.toolType==='codex'&&definition.payload.kind==='native'?parseConfiguration(definition.payload.content,'json'):undefined
        if(!connection)throw new Error('此 MCP 原生连接仅适用于原工具')
        const old=at(data,path) as Record<string,unknown>|undefined
        const policy=mcpTargetPolicy(old,connection,['enabled','enabled_tools','disabled_tools','startup_timeout_sec','startup_timeout_ms','tool_timeout_sec','required'],['command','args','env','cwd','env_vars','url','http_headers','env_http_headers','bearer_token_env_var','oauth_resource','scopes'])
        const next={...(!old?{enabled:true}:policy),...Object.fromEntries(Object.entries(connection).filter(([,v])=>!isPlainRecord(v)||Object.keys(v).length))}
        const content=rewriteMcpTable(document.content,definition.name,next)
        return {...wrap({...document,content},{id:'mcp:'+definition.name,name:definition.name,scope:'当前系统用户'}),originalContent:document.content}
      }
      if(definition.toolType!=='codex'||definition.payload.kind!=='native'||!destination||destination.format!==definition.payload.format||destination.readOnly||category==='skill')throw new Error('请选择匹配的可编辑原生配置；Skill 需要先安装到原生发现目录')
      if(category==='model'){let content=destination.content;const data=parseConfiguration(definition.payload.content,'toml'),keys=['model','model_provider','model_reasoning_effort','model_reasoning_summary','model_verbosity','model_context_window','model_auto_compact_token_limit','model_providers'];if(Object.keys(data).some(k=>!keys.includes(k)))throw new Error('模型模板含有其他类别字段，请重新保存公共资源');const patch=(path:string[],value:unknown)=>{if(value&&typeof value==='object'&&!Array.isArray(value)){for(const [key,v] of Object.entries(value))patch([...path,key],v)}else content=patchConfiguration(content,'toml',path,value)};for(const [key,value] of Object.entries(data))patch([key],value);return {...destination,content,originalContent:destination.content}}
      if(category==='agent'&&destination.resource.name!==definition.name)throw new Error('原生 Agent 配置仅可应用到同名角色，避免覆盖角色注册')
      return {...destination,content:definition.payload.content,originalContent:destination.content}
    },
    canCreate(category){return userReadOnly===false&&(category==='model'||category==='mcp')},
    creation(category){return category==='mcp'?{title:'添加 MCP',nameLabel:'Server 名称',fields:[field('transport','连接方式','stdio',{kind:'select',choices:[['stdio','本地命令（stdio）'],['http','HTTP']]}),field('connection','命令或服务地址','',{hint:'本地连接填写可执行命令，HTTP 连接填写完整 URL；参数、环境变量可在下一步设置。'})]}:undefined},
    async create(category,name,values){if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(name))throw new Error('请填写有效的名称');const {document}=await request<{document:AgentFileDocument}>({action:'config.native.read',id,key:'user_config'});if(document.readOnly)throw new Error(document.readOnlyReason??'当前配置只读');let content=document.content;const data=parseConfiguration(content,'toml');const key=category==='mcp'?'mcp_servers':'model_providers';if(at(data,[key,name])!==undefined)throw new Error('名称已存在');if(category==='mcp'){const transport=values?.[JSON.stringify(['transport'])]??'stdio',connection=values?.[JSON.stringify(['connection'])]??'';if(!['stdio','http'].includes(transport))throw new Error('连接方式无效');if(transport==='http'&&!/^https?:\/\//.test(connection))throw new Error('请填写 HTTP / HTTPS 服务地址');content=patchConfiguration(content,'toml',[key,name,transport==='http'?'url':'command'],connection);content=patchConfiguration(content,'toml',[key,name,'enabled'],false)}else{content=patchConfiguration(content,'toml',[key,name,'name'],name);content=patchConfiguration(content,'toml',[key,name,'base_url'],'');content=patchConfiguration(content,'toml',[key,name,'env_key'],'')};return {...wrap({...document,content},{id:category==='mcp'?`mcp:${name}`:'model',name:category==='mcp'?name:'默认模型与 Provider',scope:'当前系统用户'}),originalContent:document.content}},
    async save(category,document,content){if(document.readOnly)throw new Error(document.readOnlyReason??'当前配置只读');if(category==='agent')return roles.save(document,content);const {document:saved,saved:verified}=await requestConfigurationSave<{document:AgentFileDocument;saved:boolean}>(request,category,{action:'config.native.save',id,key:'user_config',content,expectedRevision:document.revision});if(!verified)throw new Error('Codex 配置未回读');return {...wrap(saved,document.resource),change:saved.change,native:category==='skill'?document.native:saved}},
    canRemove(category){return category==='skill'||category==='mcp'},
    async remove(category,document){if(category==='mcp'){const name=document.resource.id.startsWith('mcp:')?document.resource.id.slice(4):document.resource.name;if(!name)throw new Error('MCP Server 标识无效');return (await port.save('mcp',document,rewriteMcpTable(document.content,name))).change}if(category!=='skill')throw new Error('此配置不可通过资源应用页移除');const skill=document.native as {skillPath:string};const disabled=patchCodexSkillEnabled(document.content,skill.skillPath,document.resource.name,false);return (await port.save('skill',document,disabled)).change},
  }
  return shareConfigurationQueries(port)
}
