// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { showRemoteDiagnostics } from '@icode-teams/plugin-sdk/ui/agent'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { createFeedback } from '@icode-teams/plugin-sdk/ui/agent'
import { attachConfigurationOperations } from '@icode-teams/plugin-sdk/ui/agent'
import { shareConfigurationRequests } from '@icode-teams/plugin-sdk/ui/agent'
import { pathTooltip } from '@icode-teams/plugin-sdk/ui/agent'
import { readAttachments, isAttached, mountAttachmentChoices, confirmAttachment } from '@icode-teams/plugin-sdk/ui/agent'
import { codexConfigurationPort } from './configuration-port.js'
import { mountHookEntries } from '@icode-teams/plugin-sdk/ui/agent'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_API_VERSION, ui, uiIconSvg, confirmAction } from '@icode-teams/plugin-sdk/ui'
import { AGENT_UI_API, type AgentUiAdapterContext, type AgentUiAdapter, type AgentCategory, type AgentCategorySummary } from '@icode-teams/plugin-sdk/ui/agent'
import { mountAgentFiles, type NativeAgentEditorOptions } from '@icode-teams/plugin-sdk/ui/agent'
import { nativeStartup, mountNativeSummary } from '@icode-teams/plugin-sdk/ui/agent'
import { skillInventoryCounts } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-skills'
import { codexCanConfigure, codexEngine } from '../../shared/codex-capabilities.js'
import { routeConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-routing'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedCodexVersion } from '../../shared/verified-version.js'
import { isPlainObject as object, parseAgentFile, patchAgentFile, validateAgentFile } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import type { CodexInstallation, CodexConfigurationSummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
declare const BUNDLE_VERSION: string
export const version=BUNDLE_VERSION
export const uiApi=UI_API_VERSION
export const agentUiApi=AGENT_UI_API
export const contributions:SlotContribution[]=[]
export default function codexUi(_ctx:Context,_config:{register(value:SlotContribution):()=>void}) {}
const button=(label:string,action:()=>void)=>{const element=document.createElement('button');element.type='button';element.className=ui.button;element.textContent=label;element.onclick=action;return element}
export const mountCodexAgentFields:NativeAgentEditorOptions['mountFields']=(container,file,_role,draft)=>{
  if(file.scope==='roles'&&_role){
    const data=parseAgentFile(draft.content(),file.format),roles=object(data.agents)?data.agents:{},raw=roles[_role.key],value=object(raw)?raw:{}
    for(const [name,title] of [['description','描述'],['config_file','角色 TOML']]){const label=document.createElement('label'),input=document.createElement('input');label.className=ui.field;label.textContent=title;input.value=typeof value[name]==='string'?value[name] as string:'';input.readOnly=true;label.append(input);container.append(label)}
    return
  }
  try {
    const data=parseAgentFile(draft.content(),file.format), config=file.scope==='roles'?object(data.agents)?data.agents:{}:data
    const fields=file.scope==='roles'?[['enabled','启用多智能体','checkbox'],['default_subagent_model','默认子智能体模型','text'],['default_subagent_reasoning_effort','默认子智能体推理强度','text'],['max_depth','最大嵌套深度','number'],['max_threads','最大子智能体数','number'],['max_concurrent_threads_per_session','每会话最大并发数','number']]:[['model','模型','text'],['model_reasoning_effort','推理强度','text']]
    for(const [name,title,type] of fields){const label=document.createElement('label'),input=document.createElement('input');label.className=ui.field;label.append(title);input.type=type;if(type==='checkbox')input.checked=config[name]===true;else input.value=config[name]===undefined?'':String(config[name]);input.addEventListener('change',()=>{try{const value=type==='checkbox'?input.checked:input.value===''?undefined:type==='number'?Number(input.value):input.value;draft.changed(patchAgentFile(file,draft.content(),name,value))}catch(error){draft.error(failureMessage(error))}},{signal:draft.signal});label.append(input);container.append(label)}
  }catch(error){draft.error(failureMessage(error))}
}
export function createAgentUi(context:AgentUiAdapterContext):AgentUiAdapter {
  return {
    async loadInstances(){
      const {installations}=await context.call<{installations:CodexInstallation[]}>({action:'instance.list'})
      const attachment = await readAttachments(context)
      return await Promise.all(installations.filter(item => isAttached(attachment, item.id)).map(async item=>{
        const request=shareConfigurationRequests(context.call)
        const port=codexCanConfigure(item)?codexConfigurationPort(item.id,request,{tool:'codex',instance:item.id,entry:codexEngine(item)!.entry,target:codexEngine(item)!.target,configRoot:item.configRoot,version:codexEngine(item)!.version,scope:'user'}):undefined
        if(port)attachConfigurationOperations(port,context.call)
        if(port&&item.configurationBinding?.state==='teams-only')port.target='Teams 配置目标 · 原生 App 目录未确认'
        const summaryPort=port?codexConfigurationPort(item.id,request,{...port.context!}):undefined
        const categories:AgentCategorySummary[]=(['agent','model','skill','mcp','hook','plugin'] as AgentCategory[]).map(category=>{const route=port?routeConfiguration(port,category):undefined;const reason=route?route.kind==='empty'?route.reason:undefined:!codexCanConfigure(item)?item.capabilityLimit??'此安装未取得已核验引擎':!item.version?'未能核对 CLI 版本，请在实例管理中复核安装':category==='plugin'?'当前适配器没有已验证的原生配置接口':undefined
          return {category,label:category==='mcp'?'MCP':category[0].toUpperCase()+category.slice(1),description:category==='agent'?'角色与子智能体配置':category==='hook'?'原生事件、动作与信任状态 · 只读':['model','skill','mcp'].includes(category)?'正在读取原生配置…':'当前适配器不提供此原生配置',...(port&&route?.kind==='shared'&&!isVerifiedCodexVersion(codexEngine(item)?.version)?{readOnlyReason:unverifiedVersionReadOnlyReason}:{}),...(reason?{unavailableReason:reason}:{})}})
        const startup=await nativeStartup(context,'codex',item.id,'启动 Codex')
        let workingDirectory=startup.cwd,summaryEpoch=0
        const refresh=async(updated:()=>void,fresh=false)=>{
          if(!port)return
          const epoch=++summaryEpoch,directory=workingDirectory
          await Promise.all((['agent','model','skill','mcp'] as const).map(async category=>{
            const summary=categories.find(row=>row.category===category)!
            summary.loading=true;delete summary.loadError;updated()
            try{
              const resources=await summaryPort!.list(category,directory,fresh)
              if(epoch!==summaryEpoch||context.signal.aborted)return
              summary.count=resources.length;summary.counts=[{label:category==='skill'?'原生发现':'配置',count:resources.filter(r=>!r.origin||r.origin.fact==='declaration'||category==='skill').length},...(category==='model'&&directory?[{label:'项目有效',count:resources.filter(r=>r.origin?.fact==='effective').length}]:[])];summary.readAt=new Date().toISOString()
              if(category==='skill'){const counts=skillInventoryCounts(resources);summary.count=counts.count;summary.counts=[{label:'原生发现',count:counts.count},...(counts.sources>counts.count?[{label:'来源',count:counts.sources}]:[])]}
              if(category==='agent'){
                const declarations=resources.filter(resource=>(!resource.origin||resource.origin.fact==='declaration')&&resource.origin?.activation!=='inactive').length
                const effective=resources.filter(resource=>resource.origin?.fact==='effective'&&resource.origin.activation!=='inactive').length
                const inactive=resources.filter(resource=>resource.origin?.activation==='inactive').length
                summary.counts=[{label:'配置',count:declarations},...(effective?[{label:'原生启用',count:effective}]:[]),...(inactive?[{label:'项目声明／未启用',count:inactive}]:[])]
              }
              if(category==='mcp'){
                summary.observation={...summary.observation,state:'loading',error:undefined}
                void summaryPort!.inspect!('mcp',directory,fresh).then(result=>{if(epoch!==summaryEpoch||context.signal.aborted)return;summary.observation={state:'ready',count:result.rows.length,readAt:result.readAt};updated()},error=>{if(epoch!==summaryEpoch||context.signal.aborted)return;summary.observation={...summary.observation,state:'error',error:failureMessage(error)};updated()})
              }
              const issues=summaryPort!.issues?.(category,directory);if(issues?.length){delete summary.count;delete summary.counts;summary.loadError='部分原生来源读取失败：'+issues.join('；')}
              summary.description=category==='mcp'?'用户配置声明 · 原生状态自动查询':category==='skill'?'原生发现 · 不表示当前会话已加载':category==='model'?'用户配置与所选项目有效结果':'原生 Agent 来源'
            }catch(error){if(epoch===summaryEpoch){delete summary.count;delete summary.counts;summary.loadError=failureMessage(error)}}
            finally{if(epoch===summaryEpoch){summary.loading=false;updated()}}
          }))
        }
        return ({id:item.id,name:`Codex · ${item.kind==='app'?'App':'CLI'}`,kind:item.kind,state:item.status,version:item.version,path:item.entry,identity:`Codex ${item.kind} · ${item.entry}`,facts:[{label:'安装路径',value:item.entry},...(item.engine?[{label:'关联引擎',value:item.engine.entry+' · '+item.engine.version}]:[]),...(item.configRoot?[{label:item.configurationBinding?.state==='teams-only'?'Teams 配置目标（App 目录未确认）':'配置目录',value:item.configRoot}]:[]),...(item.configurationBinding?.reason?[{label:'配置绑定',value:item.configurationBinding.reason}]:[]),...(item.capabilityLimit?[{label:'能力限制',value:item.capabilityLimit}]:[]),...(item.sharedConfiguration?.length?[{label:'共用 Teams 配置目标',value:item.sharedConfiguration.join('；')}]:[])],categories,startup,
      refreshSummary:refresh,
      async setWorkingDirectory(directory,updated,fresh){
        if(directory!==workingDirectory)for(const summary of categories){delete summary.count;delete summary.counts;delete summary.readAt;delete summary.loadError;delete summary.observation}
        workingDirectory=directory;await refresh(updated,fresh)
      },
      ...(port ? {configurationPort: port} : {}),
      mountConfiguration(container,mount){
        const native=document.createElement('section'),summary=document.createElement('section');container.append(native,summary)
        const editor=mountAgentFiles(native,mount,()=>({tool:'codex',id:item.id}),{operation:port?.operation,checkSave:port?.checkSave,latestOperation:port?.latestOperation,request:command=>context.call(command),validate:validateAgentFile,settingsLabel:'多智能体设置',onCategoryChange:value=>selectCategory(value),mountFields:mountCodexAgentFields,sourceNote:file=>file.scope==='roles'?'仅管理 Agent 注册段；其他 TOML 设置保留原样。':'Codex 子智能体角色 TOML。'})
        const hookResults=new Map<string,Partial<CodexConfigurationSummary>>(),hookRequests=new Map<string,number>()
        const facts=mountNativeSummary(summary,mount,{target:item.entry,categories:['model','skill','mcp','hook'],...(port?{port}:{}),renderCategory:(body,category,directory)=>{if(category!=='hook')return false;const result=hookResults.get(JSON.stringify(directory))!,hooks=result.hooks!,hookDiagnostics=result.hookDiagnostics??[];mountHookEntries(body,{entries:hooks,signal:mount.signal,note:'原生 hooks/list 清单 · 只读；启用与信任状态分别展示，不自动授信或运行 Hook。'+(hookDiagnostics.length?' 原生诊断：'+hookDiagnostics.join('；'):'')});return true},onCategoryChange:value=>selectCategory(value),readCategory:async (category,directory,fresh)=>{
          if(!['model','skill','mcp','hook'].includes(category))throw new Error('此类别没有 Codex 原生摘要接口')
          const key=JSON.stringify(directory),generation=(hookRequests.get(key)??0)+1;if(category==='hook')hookRequests.set(key,generation)
          const {configuration:c}=await context.call<{configuration:Partial<CodexConfigurationSummary>}>({action:'codex.config.category',id:item.id,category,...(directory?{cwd:directory}:{}),...(fresh?{fresh:true}:{})})
          if(category==='hook'){if(!c.hooks)throw new Error('原生 Hook 清单未返回');if(hookRequests.get(key)===generation)hookResults.set(key,c);return {hook:[]}}
          if(category==='model')return {model:[{title:'有效模型与执行策略',rows:[{label:'模型',value:c.model??'原生配置未指定'},{label:'服务商',value:c.modelProvider??'原生配置未指定'},{label:'沙盒',value:c.sandbox??'原生配置未指定'},{label:'审批',value:c.approvalPolicy??'原生配置未指定'}]}]}
          if(category==='skill'){if(!c.skills)throw new Error('原生 Skill 清单未返回');return {skill:[{title:'Skill',rows:c.skills.map(row=>({label:`${row.name} · ${row.enabled?'启用':'停用'}`,value:row.path}))}]}}
          if(!c.mcpServers)throw new Error('原生 MCP 清单未返回')
          return {mcp:[{title:'MCP',rows:c.mcpServers.map(row=>({label:row.name,value:[row.runtimeStatus??'原生未报告状态',row.toolsError?'工具发现失败：'+row.toolsError:row.tools===undefined?'未返回工具清单':row.tools+' 工具'].join(' · ')}))}]}
        }})
        let selected:AgentCategory='agent',queued=false,freshRequested=false,disposed=false
        const activate=(fresh=false)=>{freshRequested ||= fresh;if(queued)return;queued=true;queueMicrotask(()=>{
          queued=false;if(disposed||mount.signal.aborted)return
          const fresh=freshRequested;freshRequested=false
          if(selected==='agent'){editor.selectCategory(selected);editor.activate(fresh)}
          else{if(fresh)facts.invalidate?.();facts.selectCategory(selected);facts.activate()}
        })}
        const selectCategory=(category:AgentCategory)=>{selected=category;native.hidden=category!=='agent';summary.hidden=category==='agent';native.style.display=native.hidden?'none':'';summary.style.display=summary.hidden?'none':'';activate()};summary.hidden=true;summary.style.display='none'
        return {invalidate(){freshRequested=true;facts.invalidate?.()},activate,selectCategory,hasDrafts:editor.hasDrafts,isBusy:()=>editor.isBusy()||facts.isBusy(),getTargetLabel:()=>item.entry,setWorkingDirectory(directory){facts.setWorkingDirectory?.(directory)},dispose(){disposed=true;editor.dispose();facts.dispose();container.replaceChildren()}}
      },
      mountMaintenance(container){
        let disposed=false,busy=false
        const feedbackAbort = new AbortController()
        context.signal.addEventListener('abort', () => feedbackAbort.abort(), { once: true, signal: feedbackAbort.signal })
        const confirmMaintenance = async (options: Parameters<typeof confirmAction>[0]) => {
          const dialog = container.closest<HTMLDialogElement>('dialog'), wasOpen = Boolean(dialog?.open)
          if (wasOpen) { dialog!.setAttribute('data-confirming', ''); dialog!.close() }
          try { return await confirmAction(options) }
          finally { if (wasOpen) { dialog!.removeAttribute('data-confirming'); if (!disposed && container.isConnected && !container.closest('[hidden]') && !dialog!.open) dialog!.showModal() } }
        }
        const note=document.createElement('p'),detail=document.createElement('p'),actions=document.createElement('div');note.className=detail.className=ui.note;actions.className=ui.actions
        const showDetail = createFeedback(message => { detail.textContent = message }, feedbackAbort.signal)
        note.textContent=`${item.entry} · ${item.version??'原生未报告版本'} · ${item.status}`
        const inspect=button('复核当前安装',()=>void(async()=>{
          if(busy||disposed)return;busy=true;inspect.disabled=true;actions.replaceChildren()
          try{
            await context.refreshEnvironment?.()
            const {inspection}=await context.call<{inspection:Omit<CodexInstallation,'id'>}>({action:'codex.inspect',kind:item.kind,entry:item.entry})
            if(disposed)return
            showDetail(`检查结果：${inspection.target} · ${inspection.version??'原生未报告版本'} · ${inspection.status} · 配置目录 ${inspection.configRoot??'无 CLI 配置目录'}`)
            if(inspection.target!==item.target||inspection.configRoot!==item.configRoot){showDetail((detail.textContent ?? '') + '。实际目标或配置目录已变化，请通过添加入口接入为新实例。');return}
            actions.append(button('确认更新此接入',()=>void(async()=>{
              if(busy||disposed)return
              if(!await confirmMaintenance({title:'更新 Codex 接入记录',message:`已检查 ${inspection.entry}，版本 ${item.version??'未知'} → ${inspection.version??'未知'}。确认后更新此接入记录，保留实例身份和配置文件。`,confirmText:'确认更新'}))return
              if(disposed)return;busy=true
              try{
                const {installation}=await context.call<{installation:CodexInstallation}>({action:'instance.adopt',kind:inspection.kind,entry:inspection.entry,expectedTarget:inspection.target,...(inspection.version?{expectedVersion:inspection.version}:{})})
                if(installation.id!==item.id||installation.target!==inspection.target||installation.configRoot!==inspection.configRoot||installation.version!==inspection.version)throw new Error('接入更新返回的身份不一致，请重新读取并核对记录。')
                const {installations}=await context.call<{installations:CodexInstallation[]}>({action:'instance.list'}),read=installations.find(row=>row.id===item.id)
                if(!read||read.target!==installation.target||read.version!==installation.version||read.configRoot!==installation.configRoot)throw new Error('接入更新回读不一致，请重新读取并核对记录。')
                if(!disposed){Object.assign(item,read);note.textContent=`${read.entry} · ${read.version??'原生未报告版本'} · ${read.status}`;actions.replaceChildren();showDetail('已更新接入记录并回读；配置文件未改动。', 'transient');context.changed()}
              }catch(error){if(!disposed)showDetail(failureMessage(error))}finally{busy=false}
            })()))
          }catch(error){if(!disposed)showDetail(failureMessage(error))}finally{busy=false;if(!disposed)inspect.disabled=false}
        })())
        const remove=button('从 Teams 移除',()=>void(async()=>{if(busy||disposed)return;if(!await confirmMaintenance({title:'从 Teams 移除 Codex',message:'仅从 Teams 移除；保留原生安装、配置、会话和正在运行的进程。可通过添加 Agent 重新接入。卸载请使用原生安装渠道。',danger:true,confirmText:'从 Teams 移除'}))return;if(disposed)return;busy=true;try{await context.call({action:'attachment.remove',id:item.id});if(!disposed){container.closest('dialog')?.close();context.changed()}}catch(error){if(!disposed)note.textContent=failureMessage(error)}finally{busy=false}})())
        remove.dataset.removalCard='';container.append(note,inspect,detail,actions,remove);return()=>{disposed=true;feedbackAbort.abort();container.replaceChildren()}
      }})}))
    },
    mountAdoption(container,_mount,changed){
      let disposed=false,busy=false
      const tooltipAbort=new AbortController();context.signal.addEventListener('abort',()=>tooltipAbort.abort(),{once:true})
      let lookupEpoch=0,platform='',noteDetails=''
      const doc=document.createElement('div').ownerDocument
      const reattach=doc.createElement('section');container.append(reattach)
      const disposeChoices=mountAttachmentChoices(reattach,context,async()=>{const {installations}=await context.call<{installations:CodexInstallation[]}>({action:'instance.list',includeRemoved:true});return installations.map(item=>({id:item.id,label:`Codex ${item.kind} · ${item.entry}`}))},changed,{reattachOnly:true})
      const style=doc.createElement('style')
      style.textContent=`section[data-codex-lookup]{background:var(--ui-color-surface-sunken);border-radius:var(--ui-radius-card);padding:var(--ui-space-3);display:grid;gap:var(--ui-space-2);min-width:0}
[data-codex-lookup-title]{margin:0!important;font-size:var(--ui-font-size-note);font-weight:700;color:var(--ui-color-text)}
[data-codex-lookup-row]{display:flex;align-items:flex-end;gap:var(--ui-space-2);flex-wrap:wrap;min-width:0}
[data-codex-lookup-row]>label{min-width:0;margin:0}
[data-codex-lookup-row]>label[data-codex-kind]{flex:0 1 148px}
[data-codex-lookup-row]>label[data-codex-path]{flex:1 1 280px}
[data-codex-lookup-row] select,[data-codex-lookup-row] input{height:36px;box-sizing:border-box}
[data-codex-lookup-row] .ui-path-browse-btn{height:36px;min-height:36px}
[data-codex-lookup-row]>button{flex:none;height:36px;min-height:36px;white-space:nowrap}
[data-codex-result]{display:grid;gap:var(--ui-space-1);min-width:0}
[data-codex-result]:empty{display:none}
[data-codex-candidate]{display:flex;align-items:center;gap:var(--ui-space-2);width:100%;box-sizing:border-box;padding:var(--ui-space-2) var(--ui-space-3);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);text-align:left;font:inherit;color:var(--ui-color-text);cursor:pointer;min-width:0}
[data-codex-candidate]:hover{border-color:var(--ui-color-primary);color:var(--ui-color-primary)}
[data-codex-badge]{flex:none;font-size:var(--ui-font-size-eyebrow);font-weight:700;padding:1px 6px;border-radius:var(--ui-radius);background:var(--ui-color-fill);color:var(--ui-color-text-secondary)}
[data-codex-candidate-path],[data-codex-inspection-path]{flex:1;min-width:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-codex-inspection]{display:flex;align-items:center;gap:var(--ui-space-2);padding:var(--ui-space-2) var(--ui-space-3);border:1px solid var(--ui-color-primary);border-radius:var(--ui-radius);background:var(--ui-color-surface)}
[data-codex-inspection] [data-codex-badge]{background:var(--ui-color-primary-soft);color:var(--ui-color-primary)}
[data-codex-path-hint]{margin:0!important;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);line-height:1.6;overflow-wrap:anywhere}
[data-codex-actions]{display:flex;justify-content:flex-end;gap:var(--ui-space-1);flex-wrap:wrap;margin:0}`
      const lookup=doc.createElement('section');lookup.dataset.codexLookup=''
      const lookupTitle=doc.createElement('p');lookupTitle.dataset.codexLookupTitle='';lookupTitle.textContent='查找本机安装'
      const row=doc.createElement('div');row.dataset.codexLookupRow=''
      const kindLabel=doc.createElement('label'),kind=doc.createElement('select');kindLabel.dataset.codexKind='';kindLabel.className=ui.field;kindLabel.textContent='类型';kind.setAttribute('aria-label','Codex 安装类型')
      for(const value of ['cli','app']){const option=doc.createElement('option');option.value=value;option.textContent=value==='cli'?'Codex CLI':'Codex App';kind.append(option)}
      kindLabel.append(kind)
      const pathLabel=doc.createElement('label'),path=doc.createElement('input');pathLabel.dataset.codexPath='';pathLabel.className=ui.field;pathLabel.textContent='路径'
      const example=()=>platform==='win32'?(kind.value==='app'?'C:\\Program Files\\WindowsApps\\OpenAI.Codex_<版本>_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe':'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe'):platform==='darwin'?(kind.value==='app'?'/Applications/Codex.app':'/Users/me/.local/bin/codex'):'/usr/local/bin/codex'
      path.placeholder='程序的完整绝对路径';path.setAttribute('aria-label','Codex 安装路径')
      pathTooltip(path,()=>path.value||example(),tooltipAbort.signal)
      kind.addEventListener('change',()=>{++lookupEpoch;path.placeholder=example();list.replaceChildren();note.textContent=''}, {signal:tooltipAbort.signal})
      path.addEventListener('input',()=>{++lookupEpoch;list.replaceChildren();note.textContent=''}, {signal:tooltipAbort.signal})
      const pathGroup=doc.createElement('span');pathGroup.className='ui-path-input-group'
      pathGroup.append(path)
      pathLabel.append(pathGroup)
      const empty=doc.createElement('div');empty.dataset.attachmentEmpty='';empty.hidden=true
      const emptyTitle=doc.createElement('p');emptyTitle.dataset.attachmentEmptyTitle='';emptyTitle.textContent='未发现可接入的安装'
      const emptyText=doc.createElement('p');emptyText.dataset.attachmentEmptyText='';emptyText.textContent='请先通过原生安装渠道安装，再重新查找。Codex 从 PATH、~/.local/bin（macOS/Linux）和 macOS 桌面 App 内置 CLI 中查找。'
      empty.append(emptyTitle,emptyText)
      const note=doc.createElement('p');note.dataset.attachmentNote='';pathTooltip(note,()=>noteDetails,tooltipAbort.signal)
      const pathHint=doc.createElement('p');pathHint.dataset.codexPathHint='';pathHint.hidden=true
      const list=doc.createElement('div');list.dataset.codexResult=''
      const actions=doc.createElement('div');actions.dataset.codexActions=''
      const badge=(text:string)=>{const element=doc.createElement('span');element.dataset.codexBadge='';element.textContent=text;return element}
      const candidate=(item:{kind:string;entry:string})=>{
        const element=button('',()=>void inspect(item.entry,item.kind))
        element.dataset.codexCandidate='';element.setAttribute('aria-label',`${item.kind} · ${item.entry}`)
        const elementPath=doc.createElement('span');elementPath.dataset.codexCandidatePath='';elementPath.textContent=item.entry
        pathTooltip(element,()=>item.entry,tooltipAbort.signal)
        element.append(badge(item.kind),elementPath)
        return element
      }
      const discover=button('查找本机安装',()=>void(async()=>{
        if(busy||disposed)return;busy=true;discover.disabled=true;list.replaceChildren();note.textContent=''
        try{
          const status = await context.refreshEnvironment?.()
          const {candidates}=await context.call<{candidates:Array<{kind:string;entry:string}>}>({action:'codex.discover'})
          if(disposed)return
          list.replaceChildren(...candidates.map(candidate))
          empty.hidden=candidates.length>0
          if (!candidates.length && status && status.state !== 'ready') {
            empty.hidden = true
            note.textContent = '远端环境未完整读取，请重新查找或检查指定路径。'
            showRemoteDiagnostics(list, status)
          }
        }catch(error){if(!disposed)note.textContent=failureMessage(error)}finally{busy=false;if(!disposed)discover.disabled=false}
      })())
      discover.className=ui.buttonPrimary
      const check=button('检查路径',()=>void inspect(path.value,kind.value,true))
      actions.append(check)
      let pickerId:string|undefined
      const cancelPicker=async()=>{const id=pickerId;pickerId=undefined;if(id)await context.terminal({action:'terminal.agent-file.cancel',pickerId:id})}
      const reportPicker=(error:unknown)=>{note.textContent=failureMessage(error)}
      const stopPicker=()=>{++lookupEpoch;void cancelPicker().catch(reportPicker)}
      kind.addEventListener('change',()=>{void cancelPicker().catch(reportPicker)},{signal:tooltipAbort.signal})
      path.addEventListener('input',()=>{void cancelPicker().catch(reportPicker)},{signal:tooltipAbort.signal})
      const adoptionDialog=container.closest('dialog')
      adoptionDialog?.addEventListener('close',()=>{if(!adoptionDialog.hasAttribute('data-confirming'))stopPicker()},{signal:tooltipAbort.signal})
      window.addEventListener('pagehide',stopPicker,{signal:tooltipAbort.signal})
      const visibility=new MutationObserver(()=>{if(container.hidden)stopPicker()})
      visibility.observe(container,{attributes:true,attributeFilter:['hidden']})
      tooltipAbort.signal.addEventListener('abort',()=>{visibility.disconnect();stopPicker()},{once:true})
      const setChooseIdle=()=>{choose.innerHTML=uiIconSvg('folder-open',15);choose.setAttribute('aria-label','选择文件');choose.title='选择文件'}
      const choose=button('',()=>void(async()=>{
        if(context.pathPicker){
          if(busy||disposed)return
          const epoch=++lookupEpoch
          busy=true
          try{
            const result=await context.pathPicker.pick({mode:'file',title:'选择 Codex 程序',initialPath:path.value.trim()||undefined})
            if(disposed||epoch!==lookupEpoch||result.cancelled||!result.path)return
            path.value=result.path
            busy=false
            await inspect(result.path,kind.value)
          }catch(error){
            if(!disposed&&epoch===lookupEpoch)reportPicker(error)
          }finally{
            busy=false
          }
          return
        }
        if(pickerId){++lookupEpoch;await cancelPicker().catch(reportPicker);return}
        if(busy||disposed)return
        const epoch=++lookupEpoch,type=kind.value,original=path.value;busy=true
        let id:string|undefined
        try {
          const started=await context.terminal<{pickerId:string}>({action:'terminal.agent-file.start',kind:type})
          id=started.pickerId
          if(disposed||epoch!==lookupEpoch||kind.value!==type||path.value!==original)return
          pickerId=id;choose.textContent='取消选择';choose.setAttribute('aria-label','取消选择');choose.title='取消选择'
          for(;;){
            const result=await context.terminal<{state:string;path?:string;error?:string}>({action:'terminal.agent-file.status',pickerId:id})
            if(disposed||epoch!==lookupEpoch||kind.value!==type||path.value!==original)return
            if(result.state==='waiting'){await new Promise(resolve=>setTimeout(resolve,500));continue}
            if(result.state==='cancelled')return
            if(result.state==='failed')throw new Error(result.error??'文件选择失败')
            if(result.state!=='selected'||!result.path)throw new Error('系统文件选择器未返回文件路径')
            path.value=result.path;busy=false;await inspect(result.path,type);return
          }
        }catch(error){if(!disposed&&epoch===lookupEpoch)reportPicker(error)}
        finally{if(id)try{await context.terminal({action:'terminal.agent-file.cancel',pickerId:id})}catch(error){reportPicker(error)}if(pickerId===id)pickerId=undefined;busy=false;if(!disposed)setChooseIdle()}
      })());choose.className=`${ui.button} ui-path-browse-btn`;setChooseIdle();choose.hidden=!context.pathPicker
      pathGroup.append(choose)
      void context.terminal<{context:{platform?:string;filePickerAvailable?:boolean}}>({action:'terminal.list'}).then(result=>{if(disposed)return;platform=result.context.platform??'';path.placeholder=example();if(!context.pathPicker)choose.hidden=result.context.filePickerAvailable!==true},error=>{if(!disposed)note.textContent=failureMessage(error)})
      row.append(kindLabel,pathLabel,discover)
      lookup.append(lookupTitle,row)
      container.append(style,lookup,empty,list,note,pathHint,actions)
      const inspect=async(entry:string,type:string,refresh=false)=>{
        if(busy||disposed)return;busy=true
        kind.value=type;path.value=entry;const epoch=++lookupEpoch
        try{
          if(refresh) await context.refreshEnvironment?.()
          if(disposed||epoch!==lookupEpoch)return
          const {inspection}=await context.call<{inspection:Omit<CodexInstallation,'id'>}>({action:'codex.inspect',kind:type,entry})
          if(disposed||epoch!==lookupEpoch)return
          const adopt=button('接入此安装',()=>void(async()=>{
            if(busy||disposed)return;busy=true
            try{
              if(!await confirmAttachment(container,{title:'接入 Codex',message:`接入 ${inspection.entry}，保留原生安装与配置，不启动会话或终端。`,confirmText:'接入 Teams'},()=>!disposed&&epoch===lookupEpoch)||disposed||epoch!==lookupEpoch)return
              await context.call({action:'instance.adopt',kind:inspection.kind,entry:inspection.entry,expectedTarget:inspection.target,...(inspection.version?{expectedVersion:inspection.version}:{})})
              if(!disposed){changed();context.changed()}
            }catch(error){if(!disposed&&epoch===lookupEpoch)note.textContent=failureMessage(error)}
            finally{busy=false}
          })())
          adopt.className=ui.buttonPrimary
          const card=doc.createElement('div');card.dataset.codexInspection=''
          const cardPath=doc.createElement('span');cardPath.dataset.codexInspectionPath='';cardPath.textContent=inspection.entry
          pathTooltip(cardPath,()=>inspection.entry,tooltipAbort.signal)
          card.append(badge(inspection.kind),cardPath,adopt)
          list.replaceChildren(card)
          note.textContent=`${inspection.kind==='app'?'App':'CLI'} · ${inspection.version??'原生未报告版本'} · ${inspection.status}`
          noteDetails=[inspection.entry,inspection.engine&&`内置 CLI ${inspection.engine.version} · ${inspection.engine.entry}`,inspection.configurationBinding?.reason,inspection.capabilityLimit].filter(Boolean).join('\n')
        }catch(error){if(!disposed&&epoch===lookupEpoch)note.textContent=failureMessage(error)}finally{busy=false}
      }
      return()=>{disposed=true;++lookupEpoch;tooltipAbort.abort();disposeChoices();container.replaceChildren()}
    },dispose(){},
  }
}
