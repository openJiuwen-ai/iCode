// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { mcpTargetPolicy } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-ownership-policy'
import { supportsNativeConfigurationParser, usesWorkdirSettingsApi } from '../version.js'
import { requestConfigurationSave } from '@icode-teams/plugin-sdk/ui/agent'
import { shareConfigurationQueries } from '@icode-teams/plugin-sdk/ui/agent'
import type { ConfigurationPort, ConfigurationDocument, ConfigurationResource, ManagedCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { ChrysConfigurationTarget, ChrysConfigurationInventory, ChrysConfigurationDocument } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { at, field, group, decodedField, jsonValue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-fields'
import { chrysYamlDocument, parseChrysConfiguration as parseConfiguration, patchChrysConfiguration as patchConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration-fields'
import { modelProviders, modelDefaults, parseModel, validateModel, modelFields, modelLocalFields, modelFormat, modelApiKeyReference, normalizeModelValues, patchModelFields, assertModelRequestSecretsAvailable } from '@icode-teams/internal-agent-domain/chrys-model'
import { parseAgentDraft, validateAgentSettings, assertProtectedAgentFields } from '../../shared/chrys-agent.js'
import { dump } from 'js-yaml'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { mountModelFields } from './model-editor.js'
import { mountSkillDetails } from './skill-editor.js'
import { ui } from '@icode-teams/plugin-sdk/ui'
import { mountChrysHookFields } from './hook-fields.js'
import { mountHookEntries } from '@icode-teams/plugin-sdk/ui/agent'
import { parseIcodeHooks, patchIcodeHook, hookAction, managedHookOwner, icodeHookEvents, type HookRecord } from '@icode-teams/internal-agent-domain/icode-hooks'
interface NativeDocument { document: ChrysConfigurationDocument; server?: number; inventory: ChrysConfigurationInventory }
const modelDestinationSettings = ['verify_ssl','bypass_proxy','http_headers','chat_options']
const modelDestinationSettingLabels: Record<string, string> = { verify_ssl: '验证 TLS 证书', bypass_proxy: '绕过代理', http_headers: '额外请求头', chat_options: 'Chat 选项' }
export function chrysConfigurationPort(target:ChrysConfigurationTarget, request:<T>(command:Record<string,unknown>)=>Promise<T>):ConfigurationPort {
  let inventory:ChrysConfigurationInventory|undefined,cwd:string|undefined
  const inventories=new Map<ManagedCategory,ChrysConfigurationInventory>()
  let inventoryEpoch=0,listEpoch=0,mcpEpoch=0,readEpoch=0
  const readInventory=async(fresh?:boolean,category?:'agent'|'model'|'skill'|'hook')=>{
    const epoch=++inventoryEpoch
    const state=(await request<{inventory:ChrysConfigurationInventory}>({action:'chrys.configuration.list',readMode:'file',target,...(category?{category}:{}),...(cwd&&(!category||category==='skill'||category==='hook'&&usesWorkdirSettingsApi(target.version))?{cwd}:{}),...(fresh?{fresh:true}:{})})).inventory
    if(epoch!==inventoryEpoch)return state
    inventory=state
    const owners:ManagedCategory[]=category===undefined?['agent','model','skill','hook','mcp']:category==='agent'?['agent','model','mcp']:[category]
    for(const owner of owners)inventories.set(owner,state)
    return state
  }

  let mcpIssues: string[] = []
  const detailIssues = new Map<ManagedCategory, string[]>()
  const nativeOnly = new Set<string>()
  let enriching: Promise<unknown> | undefined, retryNativeAfter = 0
  const readMcpAgents=async(fresh?:boolean)=>{const epoch=++mcpEpoch;const result=await request<{agents:ChrysConfigurationDocument[];issues?:ChrysConfigurationInventory['issues']}>({action:'chrys.configuration.mcp',readMode:'file',target,...(fresh?{fresh:true}:{})});if(epoch===mcpEpoch)mcpIssues=result.issues?.map(issue=>issue.message)??[];return result.agents}
  const kind=(category:ManagedCategory)=>category==='mcp'?'agent':category
  const hookFormat=(document:ConfigurationDocument):'yaml'|'json'=>document.format==='json'?'json':'yaml'
  const readOnlyReason=(document:ChrysConfigurationDocument)=>document.readOnly?document.readOnlyReason??(document.resource.scope==='project'?'项目来源 · 只读':document.resource.scope==='shared'?'共享来源 · 只读':document.resource.scope==='role'?'角色路径 · 只读':document.resource.linked?'链接目录归属外部来源 · 只读':'原生来源 · 只读'):undefined
  const resource=(document:ChrysConfigurationDocument,category:ManagedCategory,server?:number):ConfigurationResource=>({id:document.resource.key+(category==='mcp'?`/mcp/${encodeURIComponent(String(at(parseConfiguration(document.content,document.format==='yaml'?'yaml':'json'),['tools','mcp',server??0,'name'])??'new'))}`:''),name:category==='mcp'?String(at(parseConfiguration(document.content,document.format==='yaml'?'yaml':'json'),['tools','mcp',server??0,'name'])??'新 MCP Server'):document.resource.name,scope:category==='mcp'?`角色：${document.resource.name}`:document.resource.scope==='project'?'当前项目':document.resource.scope==='shared'?'全局共享':document.resource.scope==='role'?'角色路径':document.resource.linked?'链接目录 · 只读':'当前系统用户',source:document.path,readOnly:document.readOnly,skill:document.resource.skill,origin:{id:target.configRoot+'#'+document.resource.kind+':'+document.resource.key+(server===undefined?'':':'+server),fact:document.source==='runtime-profile'?'effective':'declaration',scope:category==='mcp'?'agent':(document.resource.scope==='role'?'agent':document.resource.scope)??(document.resource.builtin&&document.source==='runtime-profile'?'builtin':'user'),access:document.readOnly?'read-only':'read-write',reason:readOnlyReason(document),readAt:new Date().toISOString()}})
  const wrap=(document:ChrysConfigurationDocument,category:ManagedCategory,server?:number):ConfigurationDocument=>({resource:resource(document,category,server),content:document.content,revision:document.revision,saveNotice:document.saveNotice,sharedSkillEdit:document.sharedSkillEdit,format:document.format,path:document.path,readOnly:document.readOnly,readOnlyReason:readOnlyReason(document),...(document.source==='runtime-profile'?{rawTitle:document.resource.builtin?'内置配置（YAML）':'配置定义（YAML）',formatDescription:document.readOnly?'原生定义 · 只读':document.resource.builtin?'内置定义 · 保存后生成用户 YAML 配置文件':'角色定义 · YAML 展示'}:{}),native:{document,server,inventory:inventories.get(category)!} satisfies NativeDocument})
  const modelProfile=(document:ConfigurationDocument,content:string)=>{
    const native=(document.native as NativeDocument).document, current=parseModel(content), original=parseModel(native.content)
    if(native.model)for(const [key,value] of Object.entries(native.model.effective))if(JSON.stringify(current[key])===JSON.stringify(original[key]))current[key]=value
    return current
  }
  const port:ConfigurationPort={toolType:'icode',target:target.entry,applicationTargetKind:'role',context:Object.freeze({tool:'icode',instance:target.entry,entry:target.entry,target:target.target,configRoot:target.configRoot,version:target.version,scope:'user' as const}),categories:['agent','model','skill','mcp','hook'],
    async prepareForOperation(operation) {
      if (operation === 'describe' || operation === 'draft' || operation === 'remove') await port.list('agent')
    },
    issues:category=>[...new Set([...(category==='mcp'?mcpIssues:inventories.get(category)?.issues?.map(issue=>issue.message)??[]),...detailIssues.get(category)??[]])],
    async enrichList(category, directory, signal) {
      if (!supportsNativeConfigurationParser(target.version) || !['model','agent','skill'].includes(category)) return
      while (enriching) { await Promise.allSettled([enriching]); signal.throwIfAborted() }
      if (Date.now() < retryNativeAfter) return
      const pending = request<{inventory:ChrysConfigurationInventory}>({action:'chrys.configuration.list',fresh:true,target,category,...(directory&&category==='skill'?{cwd:directory}:{})})
      enriching = pending
      try {
        const result = await pending
        if(result.inventory.issues?.some(issue=>issue.code==='parser-unavailable'))retryNativeAfter=Date.now()+30_000
        signal.throwIfAborted()
        const local=inventories.get(category)?.resources??[]
        for(const row of result.inventory.resources)if(!local.some(before=>before.kind===row.kind&&before.key===row.key))nativeOnly.add(row.kind+':'+row.key)
        inventory=result.inventory;inventories.set(category,inventory)
        return inventory.resources.filter(row=>row.kind===kind(category)).map(row=>({id:row.key,name:row.name,description:row.description,source:row.path,readOnly:row.readOnly||!!row.linked||row.scope==='shared'||row.scope==='project'||row.scope==='role',skill:row.skill,scope:row.scope==='project'?'当前项目':row.scope==='shared'?'全局共享':row.scope==='role'?'角色路径':'当前系统用户'}))
      } catch {
        signal.throwIfAborted()
        retryNativeAfter=Date.now()+30_000
        detailIssues.set(category,[...detailIssues.get(category)??[],'本地配置已显示，原生清单暂不可用。'])
        throw new Error('本地配置已显示，原生清单暂不可用。')
      } finally { if(enriching===pending)enriching=undefined }
    },
    async enrich(category, document, directory, signal) {
      if (!supportsNativeConfigurationParser(target.version) || Date.now() < retryNativeAfter || !['agent','model','mcp','skill'].includes(category)) return document
      while (enriching) { await Promise.allSettled([enriching]); signal.throwIfAborted() }
      signal.throwIfAborted()
      if (Date.now() < retryNativeAfter) return document
      const native = document.native as NativeDocument
      if(nativeOnly.has(native.document.resource.kind+':'+native.document.resource.key))return document
      const pending = request<{document:ChrysConfigurationDocument}>({action:'chrys.configuration.read',target,kind:kind(category),key:native.document.resource.key,...(directory&&category==='skill'?{cwd:directory}:{})})
      enriching = pending
      try {
        const result = await pending
        if(result.document.issues?.some(issue=>issue.code==='parser-unavailable'))retryNativeAfter=Date.now()+30_000
        signal.throwIfAborted()
        if (result.document.revision !== document.revision) return document
        detailIssues.set(category,result.document.issues?.map(issue=>issue.message)??[])
        return wrap(result.document,category,native.server)
      } catch {
        signal.throwIfAborted()
        retryNativeAfter=Date.now()+30_000
        detailIssues.set(category,['本地配置已显示，原生生效信息暂不可用。'])
        return document
      } finally { if(enriching===pending)enriching=undefined }
    },
    unavailableReason:category=>category==='plugin'?'当前 iCode 接口尚未提供 Plugin 管理能力':undefined,
    async mcpReferenceScope(){ return {source:"configRoot",path:target.configRoot} },
    async list(category,directory,fresh){const epoch=++listEpoch;++readEpoch;cwd=directory;if(fresh)retryNativeAfter=0;const agents=category==='mcp'?await readMcpAgents(fresh):[];const state=category==='mcp'?{target,resources:agents.map(agent=>agent.resource),readAt:new Date().toISOString()}:await readInventory(fresh,category);if(epoch===listEpoch){if(category==='mcp')inventory=state;inventories.set(category,state);detailIssues.delete(category)}const list:ConfigurationResource[]=[]
      for(const item of state.resources.filter(r=>r.kind===kind(category))){if(category!=='mcp'){list.push({id:item.key,name:item.name,description:item.description,source:item.path,readOnly:item.readOnly||category==='skill'&&Boolean(item.linked||item.scope==='shared'||item.scope==='project'||item.scope==='role'),skill:item.skill,scope:item.scope==='project'?'当前项目':item.scope==='shared'?'全局共享':item.scope==='role'?'角色路径':item.linked?'链接目录 · 只读':'当前系统用户'});continue}
        try {
        const document=agents.find(agent=>agent.resource.key===item.key)
        if(!document)throw new Error(`iCode 未返回角色 ${item.name} 的配置`)
        const data=parseConfiguration(document.content,document.format==='yaml'?'yaml':'json'),servers=at(data,['tools','mcp'])
        if(servers!==undefined&&!Array.isArray(servers))throw new Error('iCode tools.mcp 必须是数组')
        for(let index=0;index<(Array.isArray(servers)?servers.length:0);index++) {
          const server=Array.isArray(servers)?servers[index]:undefined
          if(!server||typeof server!=='object'||typeof server.name!=='string'||!server.name.trim()){const message=`${item.name}：第 ${index+1} 个 MCP 缺少有效名称或配置格式有误`;if(epoch===listEpoch)mcpIssues.push(message);if(!list.some(row=>row.id===item.key+'/mcp/@raw'))list.push({id:item.key+'/mcp/@raw',name:item.name+' · MCP 配置文件',scope:'角色配置',source:document.path,rawOnly:true,issue:{code:'invalid',scope:'document',message}});continue}
          list.push(resource(document,category,index))
        }
        } catch { const message=`${item.name}：MCP 配置格式有误，请检查原始配置`;if(epoch===listEpoch)mcpIssues.push(message);list.push({id:item.key+'/mcp/@raw',name:item.name+' · MCP 配置文件',scope:'角色配置',source:item.path,rawOnly:true,issue:{code:'invalid',scope:'document',message}}) }
      }return list
    },
    async read(category,item,directory){const epoch=++readEpoch;cwd=directory;const key=category==='mcp'?item.id.split('/mcp/')[0]:item.id;const needsCwd=Boolean(cwd&&(category==='skill'||category==='hook'&&key.startsWith('project_')));const {document}=await request<{document:ChrysConfigurationDocument}>({action:'chrys.configuration.read',...(nativeOnly.has(kind(category)+':'+key)?{}:{readMode:'file'}),target,kind:kind(category),key,...(needsCwd?{cwd}:{})});if(item.rawOnly)return {...wrap(document,'agent'),resource:item};const name=category==='mcp'?decodeURIComponent(item.id.split('/mcp/')[1]):undefined;const servers=category==='mcp'?at(parseConfiguration(document.content,document.format==='yaml'?'yaml':'json'),['tools','mcp']) as Array<Record<string,unknown>>|undefined:undefined;const index=name===undefined?undefined:servers?.findIndex(s=>s.name===name);if(name!==undefined&&(index===undefined||index<0))throw new Error('MCP 已不存在，请重新读取');if(epoch===readEpoch)detailIssues.set(category,document.issues?.map(issue=>issue.message)??[]);return wrap(document,category,index)},
    conflictFields(category, document, content) {
      const source = (document.native as NativeDocument).document
      if (category !== 'agent' || source.source !== 'native-file' || source.resource.builtin || document.resource.rawOnly
        || !document.path || !document.revision || document.readOnly || document.contentReadOnly) return []
      const fields = port.groups(category, document, content).flatMap(group => group.fields)
        .filter(f => !f.readOnly && !f.sensitive && !f.error && ['display_name', 'description', 'instructions'].some(key => f.id === JSON.stringify([key])))
      if (document.content !== content) {
        const other = (yaml: string) => {
          const doc = chrysYamlDocument(yaml)
          for (const f of fields) doc.deleteIn(decodedField(f.id))
          return doc.toString()
        }
        if (other(document.content) !== other(content)) return []
      }
      return fields
    },
    groups(category,document,content){if(document.resource.rawOnly)return [];const native=document.native as NativeDocument;if(category==='skill')return []
      if(category==='hook')return []
      const data=parseConfiguration(content,document.format==='yaml'?'yaml':'json')
      if(category==='model')return [group('应用设置',[],inventory?.modelDefault?.key===native.document.resource.key?'当前用户默认模型；角色绑定独立管理。':'用户默认值与角色模型绑定分别管理。')]
      if(category==='agent'){
        const f=(path:string,label:string,options:Parameters<typeof field>[3]={},defaultValue?:unknown)=>{const keys=path.split('/');for(let i=1;i<keys.length;i++){const parent=at(data,keys.slice(0,i));if(parent!==undefined&&parent!==null&&(typeof parent!=='object'||Array.isArray(parent)))return field(path,label,parent,{...options,error:'此设置所在的配置分组格式不正确，请查看原始配置。'})}return field(path,label,path==='sub_agent_only'&&data.acp?true:at(data,keys)??defaultValue,{...options,...(native.document.protectedFields?.some(keys=>keys.join('/')===path)?{readOnly:true,hint:'由 iCode 内置模板管理'}:{})})}
        const approvalChoices:Array<[string,string]>=[['auto','自动策略'],['require','每次询问'],['skip','无需审批']]
        const toolChoices:Array<[string,string]>=[['filesystem.read','读取文件'],['filesystem.write','修改文件'],['search','搜索文件'],['web_search','搜索网页'],['web_fetch','读取网页'],['shell','执行命令'],['ask_user','询问用户'],['sleep','等待'],['doc_converter','转换文档'],['todo','任务清单']]
        const shell=at(data,['tools','shell_filter']) as Record<string,unknown>|null|undefined
        const roles=inventory?.resources.filter(r=>r.kind==='agent'&&r.key!==native.document.resource.key).map(r=>[r.key,r.name] as [string,string])??[]
        const sections=[group('角色配置',[f('name','名称',{readOnly:true}),f('display_name','显示名称'),f('description','描述',{kind:'textarea'}),field('@agent-type','Agent 类型',data.acp?'acp':'builtin',{kind:'select',choices:[['builtin','内置 Agent'],['acp','外部 ACP']],hint:'切换类型会清除另一类型的配置；保存前可放弃修改。'}),f('sub_agent_only','仅作为子 Agent',{kind:'toggle',readOnly:!!data.acp},false)]),...(!data.acp?[group('模型配置',[field('@use-active-model','使用当前会话模型',!at(data,['model','profile_id']),{kind:'toggle',readOnly:!(inventory?.resources.some(r=>r.kind==='model')),hint:'主 Agent 使用会话模型；子 Agent 继承父 Agent 的模型。'}),...(at(data,['model','profile_id'])?[f('model/profile_id','绑定模型',{hint:'未绑定时使用会话模型',kind:'select',choices:[['','使用会话模型'],...(inventory?.resources.filter(r=>r.kind==='model').map(r=>[r.key,r.name] as [string,string])??[]),...(!inventory?.resources.some(r=>r.kind==='model'&&r.key===at(data,['model','profile_id']))?[[String(at(data,['model','profile_id'])),`原绑定模型无法读取：${String(at(data,['model','profile_id']))}`] as [string,string]]:[])]})]:[])])]:[]),
          group('角色指令',[f('instructions','指令',{kind:'textarea'})]),
          group('工具',[f('tools/builtins','内置工具',{kind:'checklist',choices:toolChoices},[]),f('tools/custom','自定义工具引用',{kind:'list'},[])],'勾选此角色可使用的工具。MCP Server 的连接与工具过滤在当前角色的 MCP 分组中管理。'),
          group('Skill',[f('skills/auto_load_user_agents_skills','加载用户共享 Skill',{kind:'toggle',hint:'当前运行环境 HOME 下的 .agents/skills'},true),f('skills/auto_load_cwd_agents_skills','加载工作目录 Skill',{kind:'toggle',hint:'当前工作目录下的 .agents/skills'},true),f('skills/paths','额外搜索路径',{kind:'list'},[])],at(data,['skills','auto_load_user_agents_skills'])===false?'提示：当前角色已关闭“加载用户共享 Skill”（auto_load_user_agents_skills: false），将无法自动发现 ~/.agents/skills/ 中的 Teams 官方 Skill 与共享 Skill；如需在协作作业中使用，请开启该开关。':'iCode 自身配置目录的 skills 始终参与发现；发现不代表已加载。'),
          group('子 Agent',[f('sub_agents/max_total_concurrency','总并发上限',{kind:'number'},3),f('sub_agents/agents','子 Agent',{kind:'table',columns:[{key:'profile',label:'角色',kind:'select',choices:roles},{key:'tool_name',label:'调用名称'},{key:'max_concurrency',label:'并发上限',kind:'number'},{key:'tool_description',label:'用途',kind:'textarea'}]},[])],'角色独立配置；未设置调用名称或用途时使用原生角色定义。'),
          group('审批',[f('approval/default','默认策略',{kind:'select',choices:approvalChoices},'auto'),f('approval/user_can_override','允许会话中调整策略',{kind:'toggle'},false),f('approval/overrides','按工具覆盖',{kind:'map',choices:approvalChoices}, {shell:'require','filesystem.write':'require',todo:'skip'})],'工具可用与调用是否需要审批分别配置。'),
          group('命令过滤',[{...field('@shell-filter','过滤方式',shell?shell.preset??'':'@disabled',{kind:'select',choices:[['@disabled','不启用过滤'],['read_only','只读预设'],['unrestricted','不限制预设'],['','自定义规则']]} )},...(shell?[f('tools/shell_filter/mode','规则类型',{kind:'select',choices:[['whitelist','仅允许列出的命令'],['blacklist','禁止列出的命令']]},'whitelist'),f('tools/shell_filter/commands','命令名称',{kind:'list'},[]),f('tools/shell_filter/allow_redirections','允许重定向',{kind:'toggle'},true),f('tools/shell_filter/allow_subshells','允许子 Shell',{kind:'toggle'},true)]:[])],undefined,true),
          group('脚本执行',[f('skills/script_timeout','脚本超时（秒）',{kind:'number',integer:true,min:1},300),f('skills/script_extensions','脚本扩展名',{kind:'list'},['.py','.sh','.ps1']),f('skills/inline','内联 Skill',{kind:'table',columns:[{key:'name',label:'名称'},{key:'description',label:'描述'},{key:'instructions',label:'指令',kind:'textarea'}]},[])],'脚本扩展名与执行超时作用于当前角色；内联 Skill 的资源和附件仍保留在原始文件。'),
          group('MCP Servers',[f('tools/mcp','Server',{kind:'table',columns:[{key:'name',label:'名称'},{key:'transport',label:'连接方式',kind:'select',choices:(() => { const base: Array<[string,string]> = [['stdio','本地命令（stdio）'],['http','HTTP'],['sse','SSE'],['streamable-http','Streamable HTTP']]; const servers = Array.isArray(at(data,['tools','mcp'])) ? at(data,['tools','mcp']) as Array<Record<string,unknown>> : []; for (const s of servers) { const t = typeof s?.transport === 'string' ? s.transport.trim() : ''; if (t && !base.some(([v]) => v === t)) base.push([t, `${t}（原生配置）`]) } return base })()},{key:'description',label:'描述'}]},[])],'这些 Server 仅应用于当前角色。'),
          ...(Array.isArray(at(data,['tools','mcp']))?(at(data,['tools','mcp']) as Array<Record<string,unknown>>).map((server,index)=>{
            if(!server||typeof server!=='object'||Array.isArray(server))return group('Server · '+(index+1),[field(['tools','mcp',index],'MCP Server',server,{valueType:'object'})])
            const sf=(key:string,label:string,options:Parameters<typeof field>[3]={})=>({...field(key,label,server[key]??(['verify_ssl','expose_instructions','load_prompts','enabled'].includes(key)?true:undefined),options),id:JSON.stringify(['tools','mcp',index,key])})
            const isRemote = ['http','sse','streamable-http'].includes(String(server.transport)) || (typeof server.url === 'string' && server.command === undefined)
            return group(`Server · ${server.name||index+1}`,[...(isRemote?[sf('url','服务地址'),sf('verify_ssl','验证 TLS',{kind:'toggle'}),sf('bypass_proxy','绕过代理',{kind:'toggle'}),sf('headers','请求头',{kind:'map',sensitive:true})]:[sf('command','命令'),sf('args','启动参数',{kind:'list'}),sf('env','环境变量',{kind:'map',sensitive:true})]),sf('expose_instructions','呈现 Server 指令',{kind:'toggle'}),sf('load_prompts','加载 Prompts',{kind:'toggle'}),sf('allowed_tools','允许的工具',{kind:'list',unsetLabel:'使用全部原生工具'}),sf('use_progressive_disclosure','按需加载',{kind:'toggle'}),sf('always_load','始终加载工具',{kind:'list'}),sf('tool_name_prefix','工具名称前缀'),sf('request_timeout','请求超时（秒）',{kind:'number'}),sf('enabled','启用 Server',{kind:'toggle'})])
          }):[]),
          group('自动加载记忆',[f('memory/files','记忆文件',{kind:'list'},[]),f('memory/folders','记忆目录',{kind:'list'},[])],'加载 .md 和 .txt 文件。相对路径基于会话工作目录解析；目录扫描受 iCode 原生深度和文件数量限制。'),
          group('上下文压缩',[f('compaction/last_words_max_output_tokens','LAST_WORDS 最大输出 Token',{kind:'number',min:1000,max:64000,integer:true},20000),f('compaction/last_words_template','LAST_WORDS 补充指令',{kind:'textarea'},'')],'触发阈值根据模型上下文窗口与最大输出预算计算。补充指令追加到 iCode 内置的压缩格式之后。'),
          ...(data.acp?[group('外部 ACP',[f('acp/command','可执行命令'),f('acp/args','命令参数',{kind:'list'},[]),f('acp/env','环境变量',{kind:'map',sensitive:true},{}),f('acp/cwd','工作目录'),f('acp/allow_external_cwd','允许外部工作目录',{kind:'toggle'},false),f('acp/session_mode','会话模式'),f('acp/model_id','模型 ID'),field('@acp-options','配置选项',Object.entries((at(data,['acp','config_options'])??{}) as Record<string,string|boolean>).map(([key,value])=>({key,type:typeof value,value:String(value)})),{kind:'table',columns:[{key:'key',label:'名称'},{key:'type',label:'类型',kind:'select',choices:[['string','文本'],['boolean','开关']]},{key:'value',label:'值'}]}),f('acp/best_effort_options','尽力应用选项',{kind:'toggle'},false),f('acp/result_mode','返回结果',{kind:'select',choices:[['last_segment','最后一段'],['transcript','完整记录']]},'last_segment'),f('acp/handshake_timeout_seconds','握手超时（秒）',{kind:'number'},30),f('acp/idle_timeout_seconds','空闲超时（秒）',{kind:'number'},600)])]:[])]
        const tabs:Record<string,string>={'角色配置':'基本','模型配置':'基本','角色指令':'指令','工具':'工具','审批':'工具','命令过滤':'工具','子 Agent':'子 Agent','Skill':'Skills','脚本执行':'Skills','MCP Servers':'MCP','自动加载记忆':'记忆','上下文压缩':'上下文压缩','外部 ACP':'ACP'}
        const order=['基本','指令','工具','子 Agent','Skills','MCP','记忆','上下文压缩','ACP']
        return sections.map(g=>({...g,tab:tabs[g.title]??'MCP'})).filter(g=>!data.acp||['基本','ACP'].includes(g.tab)).sort((a,b)=>order.indexOf(a.tab)-order.indexOf(b.tab))
      }
      const prefix=['tools','mcp',native.server!],server=at(data,prefix) as Record<string,unknown>;if(!server)throw new Error('MCP 条目已不存在')
      const f=(key:string,label:string,options:Parameters<typeof field>[3]={})=>({...field(key,label,server[key]??undefined,options),id:JSON.stringify([...prefix,key])})
      const transportChoices: Array<[string,string]> = [['stdio','stdio'],['http','HTTP'],['sse','SSE'],['streamable-http','Streamable HTTP']]
      const currentTransport = typeof server.transport === 'string' ? server.transport.trim() : ''
      if (currentTransport && !transportChoices.some(([v]) => v === currentTransport)) transportChoices.push([currentTransport, `${currentTransport}（原生配置）`])
      const isRemote = ['http','sse','streamable-http'].includes(currentTransport) || (typeof server.url === 'string' && server.command === undefined)
      return [group('连接定义',[f('name','Server 名称'),f('transport','传输方式',{kind:'select',choices:transportChoices}),...(isRemote?[f('url','URL'),f('headers','请求头',{kind:'map',sensitive:true})]:[f('command','命令'),f('args','启动参数',{kind:'list'}),f('env','环境变量',{kind:'map',sensitive:true})])]),group('应用与工具',[f('enabled','配置启用',{kind:'select',choices:[['','原生默认'],['true','启用'],['false','停用']]}),f('allowed_tools','允许的工具',{kind:'list',unsetLabel:'使用全部原生工具',hint:'首次添加后启用白名单，移除全部条目会禁止全部工具；点击“使用全部原生工具”可取消白名单。工具清单尚未探测。'}),f('tool_name_prefix','工具名称前缀')],`仅作用于 ${native.document.resource.name}；允许使用与调用审批分别管理。`),group('更多配置',[f('use_progressive_disclosure','按需加载',{kind:'select',choices:[['','原生默认'],['true','启用'],['false','关闭']]}),f('always_load','始终加载工具',{kind:'list'}),f('request_timeout','请求超时（秒）'),f('max_tool_result_tokens','结果 Token 上限'),f('load_prompts','加载 Prompts',{kind:'select',choices:[['','原生默认'],['true','是'],['false','否']]}),f('expose_instructions','呈现 Server 指令',{kind:'select',choices:[['','原生默认'],['true','是'],['false','否']]}),f('verify_ssl','验证 TLS',{kind:'select',choices:[['','原生默认'],['true','是'],['false','否']]}),f('bypass_proxy','绕过代理',{kind:'select',choices:[['','原生默认'],['true','是'],['false','否']]})],undefined,true)]
    },
    patch(category,document,content,id,value){
      if(id===JSON.stringify(['@acp-options'])){const rows=jsonValue(value);if(!Array.isArray(rows))throw new Error('ACP 配置选项必须是列表');const options:Record<string,string|boolean>=Object.create(null);for(const row of rows){if(!row.key||Object.hasOwn(options,row.key))throw new Error('请填写不重复的选项名称');if(row.type==='boolean'&&!['true','false'].includes(row.value))throw new Error('开关选项请填写 true 或 false');if(!['boolean','string'].includes(row.type))throw new Error('请选择选项类型');options[row.key]=row.type==='boolean'?row.value==='true':String(row.value??'')}return patchConfiguration(content,document.format==='yaml'?'yaml':'json',['acp','config_options'],options)}
      if(id===JSON.stringify(['@agent-type'])){const format=document.format==='yaml'?'yaml':'json';let next=content;const fields=value==='acp'?['instructions','tools','sub_agents','skills','memory','compaction','model','approval']:['acp'];for(const key of fields)next=patchConfiguration(next,format,[key],undefined);if(value==='acp'){next=patchConfiguration(next,format,['acp'],{command:'',args:[],env:{}});next=patchConfiguration(next,format,['sub_agent_only'],true)}return next}
      if(id===JSON.stringify(['@use-active-model'])){const format=document.format==='yaml'?'yaml':'json';const key=value==='true'?'':inventory?.resources.find(r=>r.kind==='model')?.key;if(key===undefined)throw new Error('请先添加模型配置');return patchConfiguration(content,format,['model','profile_id'],key)}
      if(id===JSON.stringify(['@shell-filter'])){const format=document.format==='yaml'?'yaml':'json';const previous=at(parseConfiguration(content,format),['tools','shell_filter']);return patchConfiguration(content,format,['tools','shell_filter'],value==='@disabled'?null:{...(previous&&typeof previous==='object'?previous:{}),preset:value})}const path=decodedField(id),leaf=String(path.at(-1)),json=new Set(['tools','mcp','skills','sub_agents','approval','memory','compaction','acp','args','env','headers','allowed_tools','always_load','builtins','custom','paths','inline','agents','overrides','commands','script_extensions','files','folders']),bool=new Set(['sub_agent_only','enabled','use_progressive_disclosure','load_prompts','expose_instructions','verify_ssl','bypass_proxy','auto_load_user_agents_skills','auto_load_cwd_agents_skills','user_can_override','allow_redirections','allow_subshells','allow_external_cwd','best_effort_options']),number=new Set(['request_timeout','max_tool_result_tokens','script_timeout','max_total_concurrency','last_words_max_output_tokens','handshake_timeout_seconds','idle_timeout_seconds']);const v=json.has(leaf)?jsonValue(value):bool.has(leaf)?value===''?undefined:JSON.parse(value):number.has(leaf)?value===''?undefined:Number(value):value;return patchConfiguration(content,document.format==='yaml'?'yaml':'json',path,v)},
    validate(category,document,content){const protectedFields=(document.native as NativeDocument).document.protectedFields;if(protectedFields?.length)assertProtectedAgentFields(document.content,content,protectedFields);if(category==='skill'){if(document.readOnly&&content===document.content&&(document.native as NativeDocument).document.skill?.nativeMetadata)return;const metadata=skillFrontmatter(content);if(metadata.error)throw new Error(metadata.error)}else if(category==='model')validateModel({...modelProfile(document,content),id:(document.native as NativeDocument).document.resource.key},inventory?.resources.filter(r=>r.kind==='model'));else if(category==='hook')parseIcodeHooks(content,hookFormat(document));else {const data=parseAgentDraft(content,document.format==='yaml'?'yaml':'json');validateAgentSettings(data);const tokens=at(data,['compaction','last_words_max_output_tokens']);if(tokens!==undefined&&(!Number.isInteger(tokens)||Number(tokens)<1000||Number(tokens)>64000))throw new Error('LAST_WORDS 输出 Token 必须是 1000 至 64000 的整数')}},
    async save(category,document,content){const native=document.native as NativeDocument;const {document:saved}=await requestConfigurationSave<{document:ChrysConfigurationDocument}>(request,category,{action:'chrys.configuration.save',target,kind:kind(category),key:native.document.resource.key,content,expectedRevision:document.revision,...(document.sharedSkillEdit?{sharedEdit:document.sharedSkillEdit}:{})});return document.resource.rawOnly?{...wrap(saved,'agent'),resource:document.resource}:wrap(saved,category,native.server)},
    canCreate(){return true},
    applicationTargets(category){return category==='mcp'?(inventory?.resources.filter(r=>r.kind==='agent').map(r=>[r.key,r.name] as [string,string])??[]):[]},
    definition(category,document,content){
      if(category==='skill'){const native=document.native as NativeDocument;if(native.document.resource.scope==='project')throw new Error('项目 Skill 随工作目录发现，不加入全局资源');if(!native.document.skill?.installationPath)throw new Error('Skill 安装目录未返回');return {category,name:document.resource.name,toolType:null,payload:{kind:'skill',directory:native.document.skill.installationPath,content}}}
      if(category==='agent'){const data=parseConfiguration(content,document.format==='yaml'?'yaml':'json'),projected:Record<string,unknown>={};for(const key of ['name','display_name','description','instructions','sub_agent_only'])if(data[key]!==undefined)projected[key]=data[key];if(typeof projected.name!=='string'||!projected.name)throw new Error('角色配置缺少有效的名称标识');return {category,name:String(projected.name),toolType:'icode',payload:{kind:'native',format:'yaml',content:dump(projected,{noRefs:true,lineWidth:-1})}}}
      if(category==='model'){
        const native=document.native as NativeDocument,format=modelFormat(document.format),profile=parseConfiguration(content,format)
        if(native.document.issues?.some(issue=>issue.code==='unsupported'))throw new Error('此模型仅显示部分配置，不能保存为完整公共资源；请先在 iCode 中处理原生文件')
        const id=native.document.resource.key
        if(Object.hasOwn(profile,'id')&&profile.id!==id)throw new Error('模型标识与原生来源不一致，请重新读取')
        assertModelRequestSecretsAvailable(profile)
        const projected=patchModelFields(content,format,{id,...(profile.api_key==='***'?{api_key:modelApiKeyReference}:{})})
        return {category,name:document.resource.name,toolType:'icode',payload:{kind:'native',format,content:projected}}
      }
      if(category==='hook'){const format=hookFormat(document),projected={version:1,hooks:parseIcodeHooks(content,format).hooks};return {category,name:document.resource.name,toolType:'icode',payload:{kind:'native',format:document.format,content:format==='json'?JSON.stringify(projected,null,2):dump(projected,{noRefs:true,lineWidth:-1})}}}
      if(category!=='mcp')return {category,name:document.resource.name,toolType:'icode',payload:{kind:'native',format:document.format,content}}
      const native=document.native as NativeDocument,server=at(parseConfiguration(content,document.format==='yaml'?'yaml':'json'),['tools','mcp',native.server!]) as Record<string,unknown>
      if(!server)throw new Error('MCP 连接不存在')
      const policyKeys=['description','enabled','allowed_tools','use_progressive_disclosure','always_load','tool_name_prefix','request_timeout','max_tool_result_tokens','load_prompts','expose_instructions'];const connectionKeys=['name','transport','command','args','env','url','headers','verify_ssl','bypass_proxy','resolve_header_templates','terminate_on_close','encoding']
      if(Object.keys(server).some(k=>!policyKeys.includes(k)&&!connectionKeys.includes(k))||Object.values(server.headers as Record<string,string>??{}).some(v=>typeof v==='string'&&v.includes('{{'))||server.verify_ssl===false||server.bypass_proxy===true||server.resolve_header_templates===false||server.terminate_on_close!=null||server.encoding!=null)return {category,name:String(server.name),toolType:'icode',payload:{kind:'native',format:'json',content:JSON.stringify(Object.fromEntries(Object.entries(server).filter(([k])=>!policyKeys.includes(k))))}}
      return {category,name:String(server.name),description:String(server.description??''),toolType:null,payload:server.transport==='http'?{kind:'mcp',transport:'http',url:String(server.url),headers:Object.fromEntries(Object.entries(server.headers as Record<string,unknown>??{}).map(([k,v])=>[k,String(v)]))}:{kind:'mcp',transport:'stdio',command:String(server.command),args:(Array.isArray(server.args)?server.args:[]).map(a=>String(a)),env:Object.fromEntries(Object.entries(server.env as Record<string,unknown>??{}).map(([k,v])=>[k,String(v)]))}}
    },
    async applyDefinition(category,definition,destination,applicationTarget){
      if(category==='skill'&&definition.payload.kind==='skill'){
        throw new Error('受管 Skill 已统一应用至跨 Agent 用户共享目录（~/.agents/skills/），不再改写 iCode 角色配置；请在“我的资源”中直接应用')
      }
      if(category==='mcp'){
        if(!inventory)await readInventory()
        const role=applicationTarget??(destination?.native as NativeDocument|undefined)?.document.resource.key??inventory!.resources.find(r=>r.kind==='agent')?.key
        if(!role||!inventory!.resources.some(r=>r.kind==='agent'&&r.key===role))throw new Error('请选择应用角色')
        const {document}=await request<{document:ChrysConfigurationDocument}>({action:'chrys.configuration.read',target,kind:'agent',key:role})
        const format=document.format==='yaml'?'yaml':'json',list=(at(parseConfiguration(document.content,format),['tools','mcp'])??[]) as Array<Record<string,unknown>>
        const connection=definition.payload.kind==='mcp'?Object.fromEntries(Object.entries(definition.payload).filter(([k])=>k!=='kind')):definition.toolType==='icode'&&definition.payload.kind==='native'?parseConfiguration(definition.payload.content,'json'):undefined
        if(!connection)throw new Error('此 MCP 原生扩展仅适用于原工具')
        let index=list.findIndex(s=>s.name===definition.name);if(index<0)index=list.length
        if(list.filter(server=>server.name===definition.name).length>1)throw new Error('MCP 名称重复，无法唯一定位目标')
        const next=[...list],old=next[index]??{enabled:true}
        const policy=mcpTargetPolicy(old,connection,['description','enabled','allowed_tools','use_progressive_disclosure','always_load','tool_name_prefix','request_timeout','max_tool_result_tokens','load_prompts','expose_instructions'],['name','transport','command','args','env','cwd','url','headers','verify_ssl','bypass_proxy','resolve_header_templates','terminate_on_close','encoding'])
        next[index]={...policy,...connection,name:definition.name,...(definition.description!==undefined?{description:definition.description}:{})}
        for(const key of connection.transport==='http'?['command','args','env','encoding']:['url','headers','resolve_header_templates','verify_ssl','bypass_proxy','terminate_on_close'])delete next[index][key]
        const content=patchConfiguration(document.content,format,['tools','mcp'],next),value=wrap({...document,content},category,index)
        return {...value,originalContent:document.content}
      }
      if(category==='hook'){
        if(!destination)throw new Error('请先选择要应用的 iCode Hook 配置')
        if(definition.toolType!=='icode'||definition.payload.kind!=='native'||definition.payload.format!==destination.format)throw new Error('请选择匹配的 iCode 用户 Hook 配置')
        if(destination.readOnly)throw new Error('只读 Hook 配置不可覆盖')
        const format=hookFormat(destination)
        let content=destination.content
        for(const hook of parseIcodeHooks(definition.payload.content,format).hooks){const existing=parseIcodeHooks(content,format).hooks.find(item=>item.id===hook.id);content=patchIcodeHook(content,format,existing?hook.id:null,hook)}
        return {...destination,content,originalContent:destination.content}
      }
      if(definition.toolType!=='icode'||definition.payload.kind!=='native')throw new Error('此配置仅适用于 iCode')
      if(category==='agent'){
        const values=parseConfiguration(definition.payload.content,'yaml'),allowed=['name','display_name','description','instructions','sub_agent_only']
        if(Object.keys(values).some(key=>!allowed.includes(key))||typeof values.name!=='string')throw new Error('Agent 模板包含未验证的目标策略或引用；请重新发布安全投影')
        let selected=destination
        if(!selected){
          if(!inventory)await readInventory()
          const existing=inventory!.resources.find(r=>r.kind==='agent'&&r.key===String(values.name))
          if(existing){const {document}=await request<{document:ChrysConfigurationDocument}>({action:'chrys.configuration.read',target,kind:'agent',key:existing.key});selected=wrap(document,'agent')}
          else selected=await port.create!('agent',String(values.name))
        }
        if(selected.readOnly)throw new Error('当前角色只读')
        let content=selected.content
        for(const [key,value] of Object.entries(values))content=patchConfiguration(content,'yaml',[key],key==='name'?(selected.native as NativeDocument).document.resource.key:value)
        return {...selected,content,originalContent:selected.content}
      }
      if(category==='model'){
        const profile=normalizeModelValues(parseConfiguration(definition.payload.content,modelFormat(definition.payload.format))),id=profile.id
        if(typeof id!=='string'||!id)throw new Error('模型资源缺少有效的原生标识')
        if(profile.api_key==='***')throw new Error('模型密钥仍被遮蔽，请从 Agent 更新公共资源或编辑资源重新填写凭据')
        assertModelRequestSecretsAvailable(profile)
        let selected=destination
        if(!selected){
          if(!inventory)await readInventory()
          if(inventory!.resources.some(r=>r.kind==='model'&&r.key===id)){const {document}=await request<{document:ChrysConfigurationDocument}>({action:'chrys.configuration.read',target,kind:'model',key:id});selected=wrap(document,'model')}
        }
        if(selected?.readOnly)throw new Error('当前资源只读')
        const targetProfile=selected?parseConfiguration(selected.content,modelFormat(selected.format)):undefined
        if(targetProfile){
          const retained=modelDestinationSettings.filter(key=>!Object.hasOwn(profile,key)&&Object.hasOwn(targetProfile,key)&&targetProfile[key]!==modelDefaults[key])
          const contextChanged=['provider','base_url','api_style'].some(key=>(profile[key]??modelDefaults[key])!==(targetProfile[key]??modelDefaults[key]))
          if(retained.length&&contextChanged){const names=retained.map(key=>modelDestinationSettingLabels[key]??key).join('、');throw new Error(`更改服务商、服务地址或 API 样式可能导致目标模型保留的本机设置（${names}）失效或引发请求异常；必须先在目标模型中确认或清理这些本机设置后再同步`)}
        }
        if(selected){
          const values:Record<string,unknown>={}
          for(const key of modelFields)if(key!=='id'&&(!modelDestinationSettings.includes(key)||Object.hasOwn(profile,key)))values[key]=profile[key]
          for(const [key,value] of Object.entries(profile))if(!modelFields.includes(key)&&!modelLocalFields.includes(key))values[key]=value
          const content=patchModelFields(selected.content,modelFormat(selected.format),{...values,id:(selected.native as NativeDocument).document.resource.key})
          return {...selected,content,originalContent:selected.content}
        }
        const content=dump(Object.fromEntries(Object.entries(profile).filter(([key])=>!modelLocalFields.includes(key))),{noRefs:true,lineWidth:-1})
        const document:ChrysConfigurationDocument={resource:{kind:'model',key:id,name:typeof profile.name==='string'?profile.name:definition.name},content,format:'yaml',revision:''}
        return {...wrap(document,'model'),revision:null}
      }
      if(destination){if(destination.readOnly)throw new Error('当前资源只读');return {...destination,content:definition.payload.content,originalContent:destination.content}}
      const created=await port.create!(category,definition.name);return {...created,content:definition.payload.content}
    },
    creation(category){return category==='agent'?{title:'新建 Agent',nameLabel:'新 Agent 名称',fields:[]}:category==='skill'?{title:'添加 Skill',nameLabel:'Skill 名称',fields:[]}:category==='hook'?{title:'新建 Hook 配置',nameLabel:'Hook 文件',fields:[],id:'hooks-yaml'}:category==='mcp'?{title:'添加 MCP',nameLabel:'Server 名称',fields:[field('role','应用角色',inventory?.resources.find(r=>r.kind==='agent')?.key,{kind:'select',choices:inventory?.resources.filter(r=>r.kind==='agent').map(r=>[r.key,r.name] as [string,string])}),field('transport','连接方式','http',{kind:'select',choices:[['http','HTTP'],['stdio','本地命令（stdio）']]}),field('connection','命令或服务地址','')]}:category==='model'?{title:'添加模型',nameLabel:'模型名称',fields:[field('provider','服务商','openai',{kind:'select',choices:modelProviders.map(([value,label])=>[value,label] as [string,string])}),field('model_id','模型 ID','')]}:undefined},
    async create(category,id,values){
      if(!inventory)await readInventory()
      const modelName=category==='model'?id:undefined
      if(category==='model'){
        if(!id.trim())throw new Error('请填写模型名称')
        do {id=crypto.randomUUID().replaceAll('-','').slice(0,12)} while(inventory!.resources.some(r=>r.kind==='model'&&r.key===id))
      }
      if(category==='mcp'){
        const [role,name,...rest]=values?.[JSON.stringify(['role'])]?[values[JSON.stringify(['role'])],id]:id.split('/')
        if(rest.length||!role||!name||!inventory!.resources.some(r=>r.kind==='agent'&&r.key===role)||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(name))throw new Error('MCP 标识请填写“角色标识/Server名称”，例如 Code/github')
        const {document}=await request<{document:ChrysConfigurationDocument}>({action:'chrys.configuration.read',target,kind:'agent',key:role})
        const format=document.format==='yaml'?'yaml':'json', data=parseConfiguration(document.content,format),servers=at(data,['tools','mcp'])
        if(servers!==undefined&&!Array.isArray(servers))throw new Error('tools.mcp 必须是数组')
        const list=Array.isArray(servers)?servers:[]
        if(list.some(s=>s&&typeof s==='object'&&s.name===name))throw new Error('此角色已有同名 MCP Server')
        const content=patchConfiguration(document.content,format,['tools','mcp'],[...list,{name,transport:values?.[JSON.stringify(['transport'])]??'stdio',...(values?.[JSON.stringify(['transport'])]==='http'?{url:values?.[JSON.stringify(['connection'])]??''}:{command:values?.[JSON.stringify(['connection'])]??'',args:[]}),enabled:false}])
        const value=wrap({...document,content},category,list.length);return {...value,originalContent:document.content}
      }
      if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)||inventory!.resources.some(r=>r.kind===category&&r.key===id))throw new Error('请填写尚未存在的有效资源标识')
      const modelProvider=()=>{const provider=values?.[JSON.stringify(['provider'])]??'openai';if(!modelProviders.some(pair=>pair[0]===provider))throw new Error('请选择受支持的服务商');return provider}
      if(category==='hook'){if(!['hooks-yaml','hooks-yml','hooks-json'].includes(id))throw new Error('iCode 仅支持 hooks.yaml、hooks.yml 与 hooks.json');const document:ChrysConfigurationDocument={resource:{kind:'hook',key:id,name:id.replace('-','.')},content:id==='hooks-json'?'{\n  "version": 1,\n  "hooks": []\n}\n':dump({version:1,hooks:[]},{noRefs:true,lineWidth:-1}),format:id==='hooks-json'?'json':'yaml',revision:''};return {...wrap(document,category),revision:null}}
      const content=category==='agent'?dump({name:id,instructions:'',model:{profile_id:''},tools:{mcp:[]}},{noRefs:true,lineWidth:-1}):category==='model'?dump({id,name:modelName,provider:modelProvider(),model_id:values?.[JSON.stringify(['model_id'])]??''},{noRefs:true,lineWidth:-1}):`---\nname: ${id}\ndescription: 请填写用途\n---\n\n`
      const document:ChrysConfigurationDocument={resource:{kind:category,key:id,name:modelName??id,...(category==='skill'?{skill:{key:id}}:{})},content,format:category==='skill'?'markdown':'yaml',revision:''}
      return {...wrap(document,category),revision:null}
    },
    canRemove(category,document){const native=document.native as NativeDocument;if(category==='skill'&&native.document.resource.scope==='shared')return false;return category==='mcp'||!native.document.resource.builtin&&(category!=='model'||inventory?.modelDefault?.key!==native.document.resource.key&&(inventory?.resources.filter(r=>r.kind==='model').length??0)>1)},
    async remove(category,document){const native=document.native as NativeDocument;if(category==='mcp'){const format=document.format==='yaml'?'yaml':'json',data=parseConfiguration(document.content,format),list=at(data,['tools','mcp']);if(!Array.isArray(list))throw new Error('MCP 清单无效');await port.save(category,document,patchConfiguration(document.content,format,['tools','mcp'],list.filter((_s,i)=>i!==native.server)));return}if(!document.revision)throw new Error('草稿尚未保存');await request({action:'chrys.configuration.delete',target,kind:kind(category),key:native.document.resource.key,expectedRevision:document.revision})},
    actions(category,document){const native=document.native as NativeDocument;return category==='model'&&document.revision&&inventory?.modelDefault?.key!==native.document.resource.key?[{label:'设为默认',async run(){const result=await request<{modelDefault:{notice?:string}}>({action:'chrys.configuration.model-default',target,key:native.document.resource.key,expectedRevision:inventory?.modelDefault?.revision??null});return {notice:result.modelDefault.notice}}}]:[]},
    mountExtras(container,category,document,draft){if(category==='model')mountModelFields(container,{...draft,profile:()=>modelProfile(document,draft.content())});if(category==='hook'){let selected:string|undefined
      const draw=()=>{const format=hookFormat(document)
        try{
          const parsed=parseIcodeHooks(draft.content(),format)
          const change=(id:string|null,value:HookRecord|null)=>{try{draft.changed(patchIcodeHook(draft.content(),format,id,value));selected=value?.id??selected;draw()}catch(error){draft.error(failureMessage(error))}}
          mountHookEntries(container,{signal:draft.signal,selected,events:icodeHookEvents,select(id){selected=id},note:'当前用户配置 · 配置启用不代表运行成功；项目 Hook 不在此范围。',entries:parsed.hooks.map(hook=>({id:hook.id,name:managedHookOwner(hook.id)?`${hook.id} · ${managedHookOwner(hook.id)} 托管`:hook.id,readOnly:Boolean(managedHookOwner(hook.id)),event:hook.event,action:hookAction(hook),matcher:hook.match?JSON.stringify(hook.match):undefined,source:document.path??document.resource.name,state:hook.enabled===false?'配置停用':'配置启用'})),...document.readOnly?{}:{edit:{error:draft.error,add(){let number=1;while(parsed.hooks.some(hook=>hook.id===`hook-${number}`))number++;change(null,{id:`hook-${number}`,event:icodeHookEvents[0],enabled:true,run:{type:'command',argv:['echo','hello']}})},remove(id){change(id,null)},fields(target,id){const hook=parsed.hooks.find(item=>item.id===id);if(hook)mountChrysHookFields(target,{hook,signal:draft.signal,write:change,error:draft.error})}}}})
        }catch(error){const note=container.ownerDocument.createElement('p');note.className=ui.note;note.textContent=`Hook 配置无法解析：${failureMessage(error)}。请展开原始配置文件修正。`;container.replaceChildren(note)}
      }
      draw()}
      if(category==='skill'){const native=document.native as NativeDocument;const skillNeedsCwd=Boolean(cwd&&(native.document.resource.key.startsWith('project_')||native.document.resource.key.startsWith('source:')));mountSkillDetails(container,{...draft,embedded:true,readOnly:document.readOnly,scope:native.document.skill,edit(){container.closest('[data-editor]')?.querySelector<HTMLDetailsElement>('[data-raw]')?.setAttribute('open','')},roleConfiguration(key){if(draft.openResource)draft.openResource('agent',key,'Skills');else draft.error('请切换 Agent 页签调整该角色的 Skill 发现策略。')},openDirectory(){void request({action:'chrys.configuration.skill-open',target,key:native.document.resource.key,...(skillNeedsCwd?{cwd}:{})}).catch(e=>draft.error(failureMessage(e)))}})}}
  };return shareConfigurationQueries(port)
}
