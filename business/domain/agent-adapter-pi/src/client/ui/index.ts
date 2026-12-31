// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { attachConfigurationOperations, mountHookEntries } from '@icode-teams/internal-agent-adapter-ui'
import { readAttachments, isAttached, mountRemoval, mountAttachmentChoices } from '@icode-teams/internal-agent-adapter-ui'
import { piConfigurationPort } from './configuration-port.js'
import { mountPiPlugins, type PiPluginViewState } from './plugin-view.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_API_VERSION, ui } from '@icode-teams/plugin-sdk/ui'
import { AGENT_UI_API, type AgentUiAdapterContext, type AgentUiAdapter, type AgentCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import { nativeStartup, mountNativeSummary, type SummarySection } from '@icode-teams/internal-agent-adapter-ui'
import { routeConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-routing'
import { unsupportedConfigurationCategoryMessage, unverifiedVersionReadOnlyReason } from '@icode-teams/internal-agent-adapter-ui/configuration-messages'
import { isVerifiedPiVersion } from '../../shared/verified-version.js'
import type { AgentToolState, PiConfigurationSummary } from '../../shared/protocol-contract.js'
declare const BUNDLE_VERSION: string
export const version=BUNDLE_VERSION
export const uiApi=UI_API_VERSION
export const agentUiApi=AGENT_UI_API
export const contributions:SlotContribution[]=[]
export default function piUi(_ctx:Context,_config:{register(value:SlotContribution):()=>void}) {}
const pathRows=(paths:string[])=>paths.map((value,index)=>({label:String(index+1),value}))
export function createAgentUi(context:AgentUiAdapterContext):AgentUiAdapter {
  const port=(version?:string,entry?:string,target?:string,configRoot?:string)=>version?attachConfigurationOperations(piConfigurationPort(context.call,{tool:'pi',instance:'pi',entry,target,configRoot,version,scope:'user'}),context.call):undefined
  return {
    async loadInstances(){
      const {provider,entry,target,configRoot}=await context.call<{provider:AgentToolState;entry?:string;target?:string;configRoot?:string}>({action:'adapter.probe'})
      const attachment = await readAttachments(context)
      if(!provider.detected || !isAttached(attachment, 'pi'))return []
      const configurationPort=port(provider.version,entry,target,configRoot)
      const categories=(['agent','model','skill','mcp','hook','plugin'] as AgentCategory[]).map(category=>{
        const route=configurationPort?routeConfiguration(configurationPort,category):undefined
        const description=category==='agent'?'Pi 内置会话行为':category==='model'?'默认模型与离线模型目录':category==='skill'?'原生 Skill 路径':category==='mcp'?'当前适配器不提供 MCP 配置':category==='hook'?'Extension 中的静态回调线索 · 只读':'原生 Extension 与主题'
        const reason=route?route.kind==='empty'?route.reason??unsupportedConfigurationCategoryMessage:undefined:category==='agent'?'当前适配器没有可编辑的原生 Agent 角色配置':category==='mcp'?'Pi 原生不提供此配置能力':undefined
        return {category,label:category==='mcp'?'MCP':category[0].toUpperCase()+category.slice(1),description,...((route?.kind==='shared'||category==='plugin')&&provider.version&&!isVerifiedPiVersion(provider.version)?{readOnlyReason:unverifiedVersionReadOnlyReason}:{}),...(reason?{unavailableReason:reason}:{})}
      })
      return [{id:'pi',name:'Pi',kind:'cli',state:provider.probe?.status==='timeout'?'版本检查超时':provider.health,version:provider.version,path:entry,identity:'当前系统用户 · Pi',facts:provider.lastError?[{label:'探测结果',value:provider.lastError}]:[],categories,startup:{...await nativeStartup(context,'pi',undefined,'启动 Pi'),...(provider.health!=='healthy'?{disabledReason:provider.lastError??'Pi 当前不可用'}:{})},
      ...(provider.health!=='healthy'?{quickActionLabel:'重新探测',quickAction:async()=>{context.changed()}}:{}),
      ...(configurationPort?{configurationPort}:{}),
      mountConfiguration(container,mount){
        const configurations=new Map<AgentCategory,PiConfigurationSummary>()
        let pluginAbort: AbortController | undefined
        const state: PiPluginViewState = { selected: 'settings', query: '' }
        const clearPlugin = () => { pluginAbort?.abort(); pluginAbort = undefined }
        mount.signal.addEventListener('abort', clearPlugin, { once: true })
        const controller = mountNativeSummary(container,mount,{
          target:'当前系统用户 · Pi',categories:['model','skill','hook','plugin'],...(configurationPort?{port:configurationPort}:{}),
          renderCategory:(body, category)=>{
            const configuration=configurations.get(category)
            clearPlugin()
            if(configuration?.diagnostics?.length){const warning=container.ownerDocument.createElement('div');warning.setAttribute('role','alert');warning.textContent=configuration.diagnostics.join('；');body.append(warning)}
            if(category==='hook'){
              const hooks=container.ownerDocument.createElement('div');body.append(hooks)
              mountHookEntries(hooks,{entries:configuration?.hooks??[],signal:mount.signal,note:'仅用户 extensions 目录顶层的 pi.on 字面量注册线索；未执行扩展，未枚举导入、动态注册、配置路径、包与项目扩展，不代表实际加载清单。'})
              return true
            }
            if(category==='plugin'&&configuration){
              pluginAbort = new AbortController()
              const plugins = container.ownerDocument.createElement('div'); body.append(plugins)
              mountPiPlugins(plugins,{configuration,state,signal:pluginAbort.signal,readOnlyReason:provider.version&&!isVerifiedPiVersion(provider.version)?unverifiedVersionReadOnlyReason:'只读'})
              return true
            }
            return false
          },
          readCategory:async category=>{
            if(!['model','skill','hook','plugin'].includes(category))throw new Error('此类别没有 Pi 配置接口')
            const {configuration:c}=await context.call<{configuration:PiConfigurationSummary}>({action:'pi.config',category}); configurations.set(category,c)
            const common:SummarySection={title:'原生配置来源',rows:[{label:'配置目录',value:c.configRoot},{label:'设置文件',value:`${c.settingsPath} · ${c.settingsPresent===undefined?'读取状态未知':c.settingsPresent?'已存在':'未创建'}`}]}
            return {hook:[],plugin:[],model:[{title:'模型',rows:[{label:'默认服务商',value:c.defaultProvider??'原生配置未指定'},{label:'默认模型',value:c.defaultModel??'原生配置未指定'},{label:'自定义模型文件',value:`${c.customModelsPath} · ${c.customModelsPresent===undefined?'读取状态未知':c.customModelsPresent?'已存在':'未创建'}`},...c.models.map(model=>({label:model.provider,value:model.id}))]},common],skill:[{title:'Skill 路径',rows:pathRows([...c.configuredSkills,...c.skillDirectories])},common]}
          }
        })
        return {...controller,dispose(){clearPlugin();mount.signal.removeEventListener('abort',clearPlugin);controller.dispose()}}
      },
      mountMaintenance(container){
        container.className=ui.section
        const note=container.ownerDocument.createElement('p');note.textContent='Pi 的升级与卸载请使用原生安装渠道；从 Teams 移除不会卸载程序。'
        container.append(note)
        const dispose = mountRemoval(container, context, 'pi', 'Pi')
        return () => { dispose(); container.replaceChildren() }
      }}]
    },
    mountAdoption(container,_mount,changed){
      let refreshSupported = true
      return mountAttachmentChoices(container,context,async({refreshEnvironment})=>{const probe = await context.call<{provider:AgentToolState;entry?:string;environment:{canRefresh:boolean}}>({action:'adapter.probe',...(refreshEnvironment && !context.refreshEnvironment && refreshSupported ?{refreshEnvironment:true}:{})});const {provider,entry,environment}=probe;refreshSupported=environment.canRefresh;if(refreshEnvironment)context.lookupCompleted?.(probe);return provider.detected?[{id:'pi',label:entry?`Pi · ${entry}`:'Pi'}]:[]},changed,{lookup:{description:'按 PATH 探测，不需要填写安装路径。'},hint:'Pi 只从 PATH 中查找 pi 命令。',note:'未安装到 PATH 时，设置环境变量 ICODE_PI_COMMAND 指向可执行文件（Node 脚本用 ICODE_PI_SCRIPT 指向入口文件，两者只能设一个）后重新查找。'})
    },dispose(){},
  }
}
