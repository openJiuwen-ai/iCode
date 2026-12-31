// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { attachConfigurationOperations } from '@icode-teams/internal-agent-adapter-ui'
import { shareConfigurationRequests } from '@icode-teams/internal-agent-adapter-ui'
import { readAttachments, isAttached, mountRemoval, mountAttachmentChoices } from '@icode-teams/internal-agent-adapter-ui'
import { skillInventoryCounts } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-skills'
import { openCodeConfigurationPort } from './configuration-port.js'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/internal-agent-adapter-ui/configuration-messages'
import { isVerifiedOpenCodeVersion } from '../../shared/verified-version.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_API_VERSION, ui } from '@icode-teams/plugin-sdk/ui'
import { AGENT_UI_API, agentCategories, type AgentUiAdapterContext, type AgentUiAdapter, type AgentUiInstance, type AgentCategorySummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import { mountAgentFiles } from '@icode-teams/internal-agent-adapter-ui'
import { nativeStartup } from '@icode-teams/internal-agent-adapter-ui'
import { isPlainObject as object, parseAgentFile, patchAgentFile, validateAgentFile } from '@icode-teams/internal-agent-adapter-ui/agent-file-parse'
import { mountOpenCodeConfiguration } from './configuration-ui.js'
import type { OpenCodeConfiguration } from '../configuration-contract.js'
import type { AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_API_VERSION
export const agentUiApi = AGENT_UI_API
export const contributions: SlotContribution[] = []
export default function openCodeUi(_ctx: Context, _config: { register(value: SlotContribution): () => void }) {}
export function createAgentUi(context: AgentUiAdapterContext): AgentUiAdapter {
  let disposed = false
  return {
    async loadInstances() {
      const state = await context.call<{provider: AgentToolState; entry?: string}>({action:'adapter.probe'})
      const attachment = await readAttachments(context)
      if (!state.provider.detected || !isAttached(attachment, 'opencode')) return []
      const {provider} = state
      const descriptions = {agent:'原生角色定义与配置文件',model:'原生 Provider 与模型配置',skill:'本地 Skill 文件、发现路径与作用范围',mcp:'Server 声明与配置启用状态',hook:'Plugin 静态回调线索 · 未确认加载',plugin:'原生包声明与本地自动发现插件'}
      const categories: AgentCategorySummary[] = agentCategories.map(category=>({category,label:category==='mcp'?'MCP':category[0].toUpperCase()+category.slice(1),description:descriptions[category],loading:true,...(provider.version&&!isVerifiedOpenCodeVersion(provider.version)&&category!=='hook'?{readOnlyReason:unverifiedVersionReadOnlyReason}:{})}))
      const request=shareConfigurationRequests(context.call)
      const configurationPort=provider.version?openCodeConfigurationPort(request,{tool:'opencode',instance:'opencode',entry:state.entry,version:provider.version,scope:'user'}):undefined
      if(configurationPort)attachConfigurationOperations(configurationPort,context.call)
      const summaryPort=configurationPort?openCodeConfigurationPort(request,{...configurationPort.context!}):undefined
      let summaryRead: Promise<void> | undefined, summaryLoaded = false, summaryEpoch=0,workingDirectory:string|undefined
      const instance: AgentUiInstance = {id:'opencode',name:'OpenCode',kind:'cli',state:provider.health,version:provider.version,path:state.entry,identity:'当前系统用户 · OpenCode',facts:[],categories,startup:{...await nativeStartup(context,'opencode','opencode','启动 OpenCode'),...(provider.health !== 'healthy' ? {disabledReason:provider.lastError??'OpenCode 当前不可用'} : {})},
      async refreshSummary(updated, fresh=false){
        if(disposed)return
        if(summaryRead&&!fresh){await summaryRead;return}
        if(summaryLoaded&&!fresh)return
        const epoch=++summaryEpoch,directory=workingDirectory
        for(const summary of categories){summary.loading=true;delete summary.loadError}
        updated()
        const task=Promise.all(categories.map(async summary=>{
          try{
            const category=summary.category
            if(['agent','model','skill','mcp'].includes(category)&&configurationPort){
              const resources=await summaryPort!.list(category as 'agent'|'model'|'skill'|'mcp',directory,fresh)
              if(disposed||epoch!==summaryEpoch)return
              summary.count=resources.length;summary.countLabel='配置'
              if(category==='skill'){const discovered=resources.filter(resource=>resource.skill),counts=skillInventoryCounts(discovered);summary.count=counts.count;summary.countLabel='本地发现';summary.counts=[{label:'配置',count:resources.length-discovered.length},{label:'本地发现',count:counts.count},...(counts.sources>counts.count?[{label:'来源',count:counts.sources}]:[])]}
            }else if(category==='hook'||category==='plugin'){
              const {configuration}=await request<{configuration:OpenCodeConfiguration}>({action:'configuration.list',category})
              if(disposed||epoch!==summaryEpoch)return
              if(category==='hook'){if(!configuration.hooks)throw Error('静态 Hook 扫描未返回');summary.count=configuration.hooks.length;summary.countLabel='扫描线索'}
              else {const declared=configuration.resources.plugin.filter(resource=>resource.key).length;summary.count=declared;summary.countLabel='配置';summary.counts=[{label:'配置',count:declared},{label:'扫描线索',count:configuration.resources.plugin.length-declared}]}
            }
            if(disposed||epoch!==summaryEpoch)return
            const issues=['agent','model','skill','mcp'].includes(category)?summaryPort?.issues?.(category as 'agent'|'model'|'skill'|'mcp',directory):[]
            if(issues?.length)summary.loadError='部分来源读取失败：'+issues.join('；')
            summary.description=descriptions[category];summary.readAt=new Date().toISOString()
          }catch(error){if(!disposed&&epoch===summaryEpoch){delete summary.count;delete summary.counts;summary.loadError=failureMessage(error)}}
          finally{if(!disposed&&epoch===summaryEpoch){summary.loading=false;updated()}}
        })).then(()=>{if(epoch===summaryEpoch)summaryLoaded=true})
        summaryRead=task
        try{await task}finally{if(summaryRead===task)summaryRead=undefined}
      },
      async setWorkingDirectory(directory,updated,fresh){
        const changed=workingDirectory!==directory;workingDirectory=directory
        if(changed){summaryLoaded=false;for(const summary of categories){delete summary.count;delete summary.counts;delete summary.readAt;delete summary.loadError}}
        await instance.refreshSummary!(updated,fresh||changed)
      },
      ...(configurationPort?{configurationPort}:{}),
        mountConfiguration(container,mount) {
          return mountOpenCodeConfiguration(container, {...context, ...mount}, (panel, setDirty, selectCategory) => {
          const controller = mountAgentFiles(panel,{...mount,setDirty},()=>({tool:'opencode'}),{
            operation:configurationPort?.operation,checkSave:configurationPort?.checkSave,latestOperation:configurationPort?.latestOperation,request:command=>context.call({...command}),validate:validateAgentFile,settingsLabel:'原生角色定义',onCategoryChange:selectCategory,
            sourceNote:document=>document.readOnly ? '原生运行时定义 · 只读；用户同名覆盖在独立原生文件中编辑' : '当前系统用户配置目录 · 不读取项目约束',
            mountFields(fields,document,role,draft) {
              if (document.scope === 'roles' && !role) { fields.textContent='在原生配置段中定义角色；选择角色后可调整模型与主 / 子智能体。';return }
              const parsed=parseAgentFile(draft.content(),document.format)
              const value=document.scope === 'roles' ? parsed[role?.key??''] : parsed
              if (!object(value)) return
              for(const [name,label] of [['model','关联模型'],['mode','主 / 子智能体']] as const){
                const field=fields.ownerDocument.createElement('label');field.className=ui.field;field.textContent=label
                const control=name === 'mode' ? fields.ownerDocument.createElement('select') : fields.ownerDocument.createElement('input')
                if(control instanceof HTMLSelectElement)for(const [id,text] of [['','使用原生默认'],['primary','主智能体'],['subagent','子智能体'],['all','主 / 子智能体']]){const option=fields.ownerDocument.createElement('option');option.value=id;option.textContent=text;control.append(option)}
                control.setAttribute('aria-label',label)
                control.value=typeof value[name] === 'string' ? value[name] as string : ''
                if(name === 'mode' && document.forcedMode){control.value=document.forcedMode;control.disabled=true;control.dataset.nativeFixed='true'}
                control.addEventListener('change',()=>{try{draft.changed(patchAgentFile({...document,...(document.scope === 'roles'?{role:role!.key}:{})},draft.content(),name,control.value||undefined))}catch(error){draft.error(failureMessage(error))}},{signal:draft.signal});field.append(control);fields.append(field)
              }
            },
          })
          return {...controller,getTargetLabel:()=>controller.getTarget() ? '当前系统用户 · OpenCode' : undefined}
          })
        },
        mountMaintenance(container){
        container.className=ui.section
        const note=container.ownerDocument.createElement('p');note.textContent='OpenCode 的升级与卸载请使用原生安装渠道；从 Teams 移除不会卸载程序。'
        container.append(note)
        const dispose = mountRemoval(container, context, 'opencode', 'OpenCode')
        return () => { dispose(); container.replaceChildren() }
        },
      }
      workingDirectory=instance.startup.cwd
      return [instance]
    },
    mountAdoption(container,_mount,changed){
      let refreshSupported = true
      return mountAttachmentChoices(container,context,async({refreshEnvironment})=>{
        const probe = await context.call<{provider:AgentToolState;entry?:string;environment:{canRefresh:boolean}}>({action:'adapter.probe',...(refreshEnvironment && !context.refreshEnvironment && refreshSupported ?{refreshEnvironment:true}:{})})
        const { provider, entry, environment } = probe
        refreshSupported = environment.canRefresh
        if (refreshEnvironment) context.lookupCompleted?.(probe)
        if(!provider.detected || provider.health !== 'healthy'){
          if (refreshEnvironment && !context.lookupCompleted) changed()
          throw new Error(provider.lastError??'OpenCode 启动检测未通过，请重新查找')
        }
        return [{id:'opencode',label:entry?`OpenCode · ${entry}`:'OpenCode'}]
      },changed,{lookup:{label:'重新查找',description:'按 PATH 或 ICODE_OPENCODE_COMMAND 查找并验证 OpenCode。'}})
    },dispose(){disposed=true},
  }
}
