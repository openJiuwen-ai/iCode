// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import { once } from 'node:events'
import { build } from 'esbuild'
import { uiCss } from '../../../../framework/client/ui/src/styles.js'
import { launchResourceUiBrowser } from './application-ui-fixtures.js'

let bundle: Promise<string> | undefined
function compiled() {
  bundle ??= build({ stdin: { resolveDir: process.cwd(), contents: `
import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
import {savedConfiguration,loadingResult} from '@icode-teams/plugin-sdk/foundation/agent-runtime';
const query=new URLSearchParams(location.search),mode=query.get('mode')||'new',nativeMode=mode.startsWith('native'),category=mode==='source-skill'?'skill':nativeMode?'plugin':mode==='mcp'?'mcp':'model';
const abort=new AbortController(),entries=[{id:'one',name:'团队审查配置',scope:'当前用户'},{id:'two',name:'部署配置',scope:'当前用户'}];
const test=window.collectionTest={calls:[],planError:mode==='plan-error',collectError:false,holdCollect:false,heldPlans:{},holdPlan:'',planOverrides:{},nativeId:'one',dirty:false,navigations:[],blockNavigation:false,pendingSave:false,saveReason:'默认模型供新会话读取；当前会话的显式模型与推理参数保留',saveError:'',saveNotice:''};
let sequence=1,contents={one:'已保存的内容 A',two:'已保存的内容 B'};
const existing={id:'saved-card',name:'团队审查配置',category,toolType:category==='skill'?null:'fixture',revision:'card-1',payload:category==='skill'?{kind:'skill',directory:'/fixture/skills/review',content:contents.one}:{kind:'native',format:'text',content:contents.one},provenance:{target:'fixture',nativeId:'one'}};
const pending = mode==='pending'||mode==='native-pending'
const bound = pending || ['bound','native-bound','other-pending'].includes(mode)
const binding = {target:'fixture',category,nativeId:'one',resourceId:existing.id,appliedRevision:pending?'card-0':existing.revision}
if (pending) existing.payload.content = '资源库中的新版本'
let state={resources:bound||['update','source-skill'].includes(mode)?[existing]:[],applications:bound?[binding]:[],revision:'catalog-1'};
if (mode==='other-pending') state.applications.push({...binding,target:'other',appliedRevision:'card-0'})
const documentOf=id=>({resource:entries.find(entry=>entry.id===id),content:contents[id],format:'text',revision:'native-'+sequence,path:'/fixture/'+id,readOnly:mode==='readonly',readOnlyReason:mode==='readonly'?'当前配置只读':undefined,native:{}});
const definition=(owner,document,content)=>({category:owner,name:document.resource.name,toolType:owner==='skill'?null:'fixture',payload:owner==='skill'?{kind:'skill',directory:'/fixture/skills/review',content}:{kind:'native',format:'text',content}});
const client={
 read:async()=>structuredClone(state),
 async collectPlan(request){
  test.calls.push({action:'plan',nativeId:request.nativeId});
  if(test.planError)throw Error('资源判定服务暂不可用');
  const resource = state.resources.find(row=>row.provenance?.nativeId===request.nativeId)
  const result=test.planOverrides[request.nativeId]??(mode==='refused'?{resource:existing,refusal:'本资源来自teams，暂不支持更新'}:{resource:mode==='recognized'?existing:resource});
  const plan = {catalogRevision:state.revision,requiresOverwrite:pending&&request.nativeId==='one'&&state.revision==='catalog-1',pending:pending||mode==='other-pending',...result}
  if(test.holdPlan===request.nativeId){
    await new Promise(resolve=>{test.heldPlans[request.nativeId]=()=>resolve()});
    test.returnedPlan=request.nativeId;
  }
  return plan;
 },
 async collect(request){
  test.calls.push({action:'collect',...structuredClone(request)});
  if(test.holdCollect)await new Promise(resolve=>{test.releaseCollect=resolve});
  if(test.collectError)throw Error('资源目录已变化，请重新读取');
  if(test.confirmSkill && !request.confirmationId)return {confirmationId:'confirm-skill',risks:['.env · 疑似密钥']};
  if(request.expectedRevision!==state.revision)throw Error('资源目录已变化，请重新读取');
  const resource={...request.definition,id:'saved-card',revision:'card-'+(++sequence),provenance:{target:'fixture',nativeId:request.nativeId}};
  state={resources:[resource],applications:[],revision:'catalog-'+sequence};
  test.savedResource=structuredClone(resource);
  return {resource,catalog:structuredClone(state)};
 },
 async save(){test.calls.push({action:'catalog-save'});throw Error('本场景不允许自动回写资源库')},
 async bind(){throw Error('本场景不允许登记新的应用关系')},
 async unbind(){throw Error('本场景不允许解除应用关系')},
};
const port={toolType:'fixture',target:'fixture',categories:nativeMode?['model']:['model','skill','mcp'],nativeOnly:nativeMode?['plugin']:[],
 async list(){return entries},async read(owner,entry){return documentOf(entry.id)},
 groups(owner,document,content){return [{title:'配置内容',fields:[{id:'content',label:'配置内容',value:content}]}]},
 patch(owner,document,content,key,value){return value},validate(){},definition,
 async save(owner,document,content){test.calls.push({action:'native-save',nativeId:document.resource.id,content});if(test.saveError)throw Error(test.saveError);contents[document.resource.id]=content;sequence++;const saved=documentOf(document.resource.id);if(test.pendingSave)saved.change=loadingResult(savedConfiguration({tool:'fixture',instance:'fixture',scope:'user'},owner,saved.revision),'pending',test.saveReason);if(test.saveNotice)saved.saveNotice=test.saveNotice;return saved},
 applyDefinition:async()=>documentOf('one')};
const context={signal:abort.signal,setDirty(value){test.dirty=value},reportError(error){test.calls.push({action:'error',message:String(error)})},
 navigation:{async go(hash){test.navigations.push(hash);if(test.navigationError)throw Error('导航服务暂不可用');return !test.blockNavigation},subscribe(){return ()=>{}},current(){return undefined}}};
const mountNative=(host,nativeContext)=>{
 const draw=()=>{host.innerHTML='<p>当前原生扩展：'+test.nativeId+'</p><button data-native-switch>切换原生配置</button><label>原生配置内容<input data-native-field value="'+contents[test.nativeId]+'"></label><button data-native-save>保存到当前 Agent</button>';
 host.querySelector('[data-native-switch]').onclick=()=>{test.nativeId=test.nativeId==='one'?'two':'one';draw()};
 host.querySelector('[data-native-field]').oninput=()=>nativeContext.setDirty(true);
 host.querySelector('[data-native-save]').onclick=()=>{contents[test.nativeId]=host.querySelector('input').value;nativeContext.setDirty(false);host.dispatchEvent(new CustomEvent('configuration-resource-saved',{bubbles:true}));draw()};};draw();
 return {activate(){},selectCategory(){},isBusy(){return false},hasDrafts(){return false},dispose(){},
 ...(mode==='native-unsupported'?{}:{resourceCategories:['plugin'],applyResource(){nativeContext.setDirty(true)},resourceDefinition(){const document=documentOf(test.nativeId);return {nativeId:test.nativeId,definition:definition('plugin',document,document.content)}}})};
};
const controller=mountConfigurationEditor(document.querySelector('main'),context,port,mountNative,mode==='no-library'?undefined:{client,target:'fixture',status:async()=>({guard:'resource-library-status-v1',state:mode==='legacy'?'legacy':'ready',...(mode==='legacy'?{paths:['/fixture/library.json']}:{})})});
test.select=owner=>controller.selectCategory(owner);
test.dispose=()=>{abort.abort();controller.dispose()};
test.readCatalog=()=>structuredClone(state);
test.readNative=()=>structuredClone(contents);
test.changeCatalog=()=>{state.revision='catalog-concurrent'};
controller.selectCategory(category);
` }, bundle: true, write: false, format: 'esm', platform: 'browser' }).then(result => result.outputFiles[0].text)
  return bundle
}

export async function collectionFixture(mode = 'new', theme = 'light') {
  const code = await compiled()
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/app.js' ? 'text/javascript' : 'text/html; charset=utf-8')
    res.end(req.url === '/app.js' ? code : `<html data-theme="${theme}"><style>${uiCss}body{margin:0;padding:24px;background:var(--ui-color-bg);color:var(--ui-color-text)}main{height:calc(100vh - 48px);min-width:0}</style><main></main><script type="module" src="/app.js"></script></html>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchResourceUiBrowser(), page = await browser.newPage({ viewport: { width: 1200, height: 850 } })
  page.setDefaultTimeout(6000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?mode=${mode}`)
  return { page, errors, async close() { await browser.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}
