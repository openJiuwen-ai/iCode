// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ConfigurationFollowupError, isConfigurationSaveUnconfirmedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import { applicationFreshness, catalogSourceSkill, loadingResult, savedConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { McpWrite } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { ConfigurationPort, ConfigurationCatalogClient, ConfigurationCollectPlan, ConfigurationCatalog, ConfigurationDocument, ConfigurationResource, ManagedCategory, ResourceCategory, SharedConfigurationResource, ConfigurationDefinition, StoredConfigurationDefinition } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export type CollectionPlan = ConfigurationCollectPlan & { nativeId: string; definition: ConfigurationDefinition }

const definitionKey=(definition:ConfigurationDefinition|StoredConfigurationDefinition)=>{
  const payload=definition.payload.kind==='mcp'?definition.payload.transport==='http'?{kind:'mcp',transport:'http',url:definition.payload.url,headers:definition.payload.headers??{}}:{kind:'mcp',transport:'stdio',command:definition.payload.command,args:definition.payload.args??[],env:definition.payload.env??{}}:definition.payload
  return JSON.stringify({category:definition.category,name:definition.name,toolType:definition.toolType,description:definition.description??'',payload},(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))):value)
}
const hasTemplate = (value: string) => /\$\{(?:credential|parameter):[A-Za-z][A-Za-z0-9_]*\}/.test(value)
export function configurationLibrary(port:ConfigurationPort, client:ConfigurationCatalogClient, target:string) {
  let catalog:ConfigurationCatalog={resources:[],applications:[],revision:null}
  const bindings = (category: ResourceCategory, nativeId: string) => catalog.applications.filter(a => a.target === target && a.category === category && a.nativeId === nativeId)
  const binding=(category:ResourceCategory,nativeId:string)=>{const links=bindings(category,nativeId);return links.length===1?links[0]:undefined}
  const sourceSkill = (resource: SharedConfigurationResource | undefined) => !!resource && catalogSourceSkill(catalog, resource)
  return {
    async read(){catalog=await client.read();return catalog},
    choices(category:ManagedCategory){return catalog.resources.filter(r=>r.category===category&&(r.toolType===null||r.toolType===port.toolType)&&!sourceSkill(r)&&r.category!=='mcp')},
    resourceOf(_category:ManagedCategory,id:string){return catalog.resources.find(r=>r.id===id)},
    isSourceSkill:(r:SharedConfigurationResource)=>sourceSkill(r),
    linked(category: ResourceCategory, nativeId: string) {
      const row = binding(category, nativeId)
      const boundResource = row ? catalog.resources.find(r => r.id === row.resourceId) : undefined
      if (row && boundResource) return { resource: boundResource, pending: applicationFreshness(boundResource, row) === 'outdated', applications: catalog.applications.filter(a => a.resourceId === boundResource.id), via: 'application' as const }
      const hits = catalog.resources.filter(r => r.category === category && r.provenance?.target === target && r.provenance.nativeId === nativeId)
      if (hits.length !== 1) return undefined
      const resource = hits[0]!
      return { resource, pending: false, applications: catalog.applications.filter(a => a.resourceId === resource.id), via: 'provenance' as const }
    },
    grouped(category:ManagedCategory,resources:ConfigurationResource[]){
      const groups=new Map<string,ConfigurationResource[]>();for(const r of resources){const link=binding(category,r.id),key=link?.resourceId??'native:'+r.id;const items=groups.get(key)??[];items.push(r);groups.set(key,items)}
      return [...groups.values()]
    },
    async definition(category:ManagedCategory,document:ConfigurationDocument,content:string):Promise<ConfigurationDefinition> {
      if(port.definition)return await port.definition(category,document,content)
      if(!port.toolType)throw new Error('适配器未声明工具类型，无法添加到我的资源')
      return {category,name:document.resource.name,toolType:port.toolType,payload:{kind:'native',format:document.format,content}}
    },
    async collect(plan: CollectionPlan, confirmedOverwrite?: true, confirmationId?: string) {
      if (!client.collect) throw new Error('当前资源服务不支持添加到我的资源')
      const { nativeId, definition, catalogRevision: expectedRevision } = plan
      const result = await client.collect({ target, category: definition.category, nativeId, definition, expectedRevision, ...(confirmedOverwrite ? { confirmedOverwrite } : {}), ...(confirmationId ? { confirmationId } : {}) })
      if ('confirmationId' in result) return result
      if(!result.catalog.revision)throw new Error('资源版本不可用')
      catalog=result.catalog
      const resource=catalog.resources.find(r=>r.id===result.resource.id)
      if(!resource)throw new Error('资源收编结果不可用')
      return { ...resource, warnings: result.warnings }
    },
    async collectPlan(category:ManagedCategory,document:ConfigurationDocument){
      if(document.resource.rawOnly)throw new Error('请先修复原始配置文件，再添加到我的资源。')
      const definition = await this.definition(category, document, document.content)
      const plan = await this.planDefinition(document.resource.id, definition)
      if (plan && plan.catalogRevision !== catalog.revision) throw new Error('我的资源已变化，请重新读取配置')
      return plan
    },
    async planDefinition(nativeId: string, definition: ConfigurationDefinition): Promise<CollectionPlan | undefined> {
      if (!client.collectPlan) return undefined
      const plan = await client.collectPlan({ target, category: definition.category, nativeId, definition })
      if (typeof plan.requiresOverwrite !== 'boolean' || (plan.requiresOverwrite && !plan.resource)
        || (plan.catalogRevision !== null && (typeof plan.catalogRevision !== 'string' || !plan.catalogRevision))) throw new Error('资源更新判定不完整，请重新读取')
      return { ...plan, nativeId, definition }
    },
    updateCandidate(nativeId: string, definition: ConfigurationDefinition, previous?: ConfigurationDefinition) {
      const link = this.linked(definition.category, nativeId)
      if (link?.via !== 'application' || link.resource.payload.kind === 'skill' || link.resource.category === 'mcp') return
      const key = definitionKey(link.resource)
      const next = definitionKey(definition)
      if (hasTemplate(key) || key === next || (previous && definitionKey(previous) === next)) return
      return link
    },
    async draft(category:ManagedCategory,resource:SharedConfigurationResource,destination?:ConfigurationDocument,applicationTarget?:string){
      if(destination?.resource.rawOnly)throw new Error('请先修复原始配置文件，再应用公共资源。')
      if(resource.category!==category||resource.toolType!==null&&resource.toolType!==port.toolType)throw new Error('此资源不适用于当前 Agent 工具')
      if(resource.payload.kind==='mcp'&&resource.payload.distribution)throw new Error('程序型 MCP 请从“我的资源”选择目标并应用，以保护程序文件与本机路径')
      if(!port.applyDefinition)throw new Error('当前适配器尚未提供此类资源的应用能力')
      const draft=await port.applyDefinition(category,resource,destination,applicationTarget);await port.validate(category,draft,draft.content);return draft
    },
    async acknowledge(category:ManagedCategory,document:ConfigurationDocument,resource:SharedConfigurationResource,created?:boolean,mcpWrite?:McpWrite){
      if(category==='mcp'&&!mcpWrite)throw new Error('请从“我的资源”预览并应用 MCP')
      if(!mcpWrite)catalog=await client.read()
      if(!catalog.revision)throw new Error('资源目录已不存在')
      try{catalog=await client.bind({resourceId:resource.id,target,category,nativeId:document.resource.id,appliedRevision:resource.revision,...(mcpWrite?{mcpBinding:mcpWrite.binding}:{}),...(created?{created:true}:{})},catalog.revision)}catch(error){throw new Error('目标配置已写入，但应用关系登记失败，请重新读取后核对：'+(error instanceof Error?error.message:String(error)),{cause:error})}
    },
    async save(category:ManagedCategory,document:ConfigurationDocument,content:string,applied?:SharedConfigurationResource,options?:{created?:boolean;cwd?:string;expectedNativeId?:string;operationId?:string;resolvedInputs?:true;mcpWrite?:McpWrite;beforeSave?:()=>Promise<void>}){
      if(applied&&document.resource.rawOnly)throw new Error('请先修复原始配置文件，再应用公共资源。')
      if(category==='mcp'&&applied&&(!options?.mcpWrite||options.mcpWrite.operationId!==options.operationId))throw new Error('请从“我的资源”预览并应用 MCP')
      if (options?.expectedNativeId !== undefined && document.resource.id !== options.expectedNativeId) throw new Error('同步草稿指向其他原生条目，未写入目标')
      if (category === 'skill' && document.sharedSkillEdit) {
        if (applied) throw new Error('共享安装编辑不能用于资源应用或同步')
        return port.save(category, document, content)
      }
      const link=this.linked(category,document.resource.id)
      const priorBindings = bindings(category, document.resource.id)
      const priorBinding = priorBindings.length === 1 ? priorBindings[0] : priorBindings.find(row => row.resourceId === applied?.id)
      const acquired=(applied||link)?await client.isAcquired?.((applied??link!.resource).id):false
      if(acquired&&!applied&&link&&link.resource.payload.kind==='skill'&&content!==document.content)throw new Error('已获取 Skill 内容不可直接修改；请另存本地副本')
      if(acquired&&!applied&&link&&link.resource.payload.kind!=='skill'){
        const original = link.resource.payload.kind==='mcp'&&link.resource.payload.distribution ? await this.definition(category,document,document.content) : link.resource
        if(definitionKey(await this.definition(category,document,content))!==definitionKey(original))throw new Error('已获取版本不可直接修改；请在“我的资源”中另存本地副本后再编辑')
      }
      if(!options?.resolvedInputs&&(applied||link)&&hasTemplate(content))throw new Error('请先在目标 Agent 中填写凭据与本机参数，再保存应用草稿')
      if(category==='mcp'&&applied&&(await this.definition(category,document,content)).name!==(applied?.name??link!.resource.name))throw new Error('公共 MCP 名称用于应用标识；改名请创建新的资源')
      const checked=await client.read();if(checked.revision!==catalog.revision)throw new Error('我的资源已变化，请重新读取后保存');
      if (applied?.payload.kind === 'skill') {
        if (!client.checkApplication) throw new Error('当前资源客户端不支持 Skill 应用预检查')
        if (!checked.revision) throw new Error('资源目录版本不可用')
        await client.checkApplication(applied.id, checked.revision)
      }
      let detached=false
      const finish=async(saved:ConfigurationDocument):Promise<ConfigurationDocument>=>{
        try {
          if (options?.resolvedInputs && !options.mcpWrite && saved.content !== content) throw new Error('原生保存回读与本次生成配置不一致，请核对实际目标；应用关系未更新')
          if(options?.expectedNativeId!==undefined&&saved.resource.id!==options.expectedNativeId)throw new Error(`原生配置已保存到 ${saved.resource.id}，可能已产生其他条目；应用关系未更新，请核对原生配置`)
          if (category === 'mcp' && !applied) return saved
          if(!detached&&saved.resource.id!==document.resource.id&&priorBindings.length){
            if(!priorBinding)throw new Error('原生配置已保存，但原条目关联多项资源；请从对应资源卡取消应用')
            await this.removed(category,document.resource.id,priorBinding.resourceId)
          }
          detached=true
          if(applied)await this.acknowledge(category,saved,applied,options?.created,options?.mcpWrite)
          else if(saved.resource.id!==document.resource.id&&link?.via==='application'&&!link.pending){
            await this.acknowledge(category,saved,link.resource,priorBinding?.created)
          }
          return saved
        }catch(error){throw new ConfigurationFollowupError(saved,async()=>{
          const disk=await port.read(category,saved.resource,options?.cwd??port.context?.cwd)
          if(disk.revision!==saved.revision||disk.path!==saved.path)throw new Error('本地配置已再次变化，请重新读取后核对关联。')
          return finish(saved)
        },error)}
      }
      await options?.beforeSave?.()
      let saved:ConfigurationDocument
      try {
        saved = await port.save(category,document,content,options?.operationId ? {operationId:options.operationId,...(options.mcpWrite ? {mcpWrite:options.mcpWrite} : {})} : undefined)
      } catch(error) {
        if(isConfigurationSaveUnconfirmedError(error)&&error.recover){const recover=error.recover;error.recover=async()=>finish(await recover())}
        throw error
      }
      return finish(saved)
    },
    async remove(category: ManagedCategory, document: ConfigurationDocument) {
      if (!port.remove) throw new Error('此配置不可移除')
      const checked = await client.read()
      if (checked.revision !== catalog.revision) throw new Error('我的资源已变化，请重新读取后移除')
      const nativeId = document.resource.id
      const rows = bindings(category, nativeId)
      if (rows.length > 1) throw new Error('此配置关联多项资源；请从对应资源卡取消应用')
      const change=await port.remove(category, document)
      const row = rows[0]
      if (row && category === 'mcp' && (await client.read()).revision !== checked.revision) throw new Error('原生操作已完成，但应用关系未解绑；资源目录已变化，请从“我的资源”核对')
      if (row && category !== 'mcp') {
        try { await this.removed(category, nativeId, row.resourceId) }
        catch (error) { throw new Error(`原生操作已完成，但应用关系未解绑；请重新读取后核对：${error instanceof Error ? error.message : String(error)}`, { cause: error }) }
      }
      if (row && category === 'mcp') return loadingResult(change ?? savedConfiguration(port.context ?? { tool: port.toolType ?? port.target, instance: target, scope: 'user' }, category, null), 'unconfirmed', '原生连接已移除，请从“我的资源”核对原应用关系')
      return change
    },
    async removed(category: ManagedCategory, nativeId: string, resourceId: string) {
      if (category === 'mcp') throw new Error('请从“我的资源”预览取消 MCP 应用，不允许直接解绑')
      if (!resourceId) throw new Error('取消关联需要指定资源')
      const matches = bindings(category, nativeId).filter(row => row.resourceId === resourceId)
      if (matches.length !== 1) throw new Error('无法定位指定的应用关系，请重新读取')
      if (!catalog.revision) throw new Error('资源目录版本不可用')
      catalog = await client.unbind(target, category, nativeId, resourceId, catalog.revision)
    }
  }
}
