// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const limit = 4 * 1024 * 1024, journalLimit = 16 * 1024 * 1024, skillLimit = 1024 * 1024 * 1024
const receipts = ['acquired.json', 'derived.json', 'published.json', 'subscriptions.json', 'applied.json']
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const hashPattern = /^[a-f0-9]{64}$/
const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const text = v => typeof v === 'string' && !!v && v.length <= 4096 && !v.includes('\0')
const hash = v => createHash('sha256').update(v).digest('hex')
const digest = v => hash(JSON.stringify(v))
const missing = e => e.code === 'ENOENT'
const fail = message => { throw new Error(message) }
const json = value => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value))
const bytes = value => Buffer.from(JSON.stringify(value))
const portablePart = v => v.length <= 128 && /^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/.test(v) && !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i.test(v.split('.')[0])
const portablePath = v => typeof v === 'string' && v.split('/').every(portablePart)
const skillDigest = files => digest([...files].sort((a,b) => a.path.localeCompare(b.path)).map(f => ({ path:f.path, sha256:f.sha256, ...(process.platform !== 'win32' && f.executable ? {executable:true} : {}) })))
const definition = r => Object.fromEntries(Object.entries(r).filter(([k]) => !['id','revision','provenance','mcpProgram'].includes(k)))
const inside = (root,path) => { const suffix = relative(root,path); return suffix !== '' && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..'+sep) }
function pathsFor(dataDir) {
  if(typeof dataDir!=='string'||!isAbsolute(dataDir)) fail('请提供 agent-resources/data 完整目录')
  const root = resolve(dataDir)
  if(dirname(root).split(sep).at(-1)!=='agent-resources' || root.split(sep).at(-1)!=='data') fail('请提供页面路径所对应的 agent-resources/data 完整目录，不接受其他目录')
  const manager = join(dirname(dirname(root)), 'agent-management', 'data')
  return {root,manager,source:join(manager,'configuration-resources.json'),target:join(root,'configuration-resources.json'),marker:join(root,'configuration-migration-v1.json')}
}
async function plainAncestors(path) {
  let current=resolve(path); const chain=[]
  while(dirname(current)!==current) {chain.push(current);current=dirname(current)}
  for(const parent of chain.reverse()) {
    try {const s=await lstat(parent);if(!s.isDirectory()||s.isSymbolicLink()) fail('路径含链接或非普通目录：'+parent)}
    catch(e) {if(!missing(e)) throw e}
  }
}
async function snapshot(path,maximum=limit) {
  await plainAncestors(dirname(path))
  let info
  try {info=await lstat(path)} catch(e) {if(missing(e)) return {path,bytes:null,key:null,sha256:null};throw e}
  if(!info.isFile()||info.isSymbolicLink()||info.size>maximum) fail('文件不是普通文件或超过大小限制：'+path)
  const handle=await open(path,'r'); let content
  try {
    const actual=await handle.stat()
    if(actual.dev!==info.dev||actual.ino!==info.ino||actual.size>maximum) fail('读取期间文件变化：'+path)
    const buffer=Buffer.alloc(Math.min(actual.size,maximum)+1);let size=0
    while(size<buffer.length) {const r=await handle.read(buffer,size,buffer.length-size,size);if(!r.bytesRead)break;size+=r.bytesRead}
    if(size!==actual.size||size>maximum) fail('读取期间文件长度变化：'+path)
    content=buffer.subarray(0,size)
  } finally {await handle.close()}
  return {path,bytes:content,key:digest([info.dev,info.ino,hash(content)]),sha256:hash(content),mode:info.mode}
}
const mcpPath = value => typeof value==='string' && value.length<=1024 && value.split('/').every(part=>part.length && part.length<=180 &&
  !/[<>:"\\|?*\x00-\x1f\x7f]/.test(part) && !/[. ]$/.test(part) && !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(part))
function checkDistribution(p) {
  const d=p.distribution
  if (!object(d)||p.transport!=='stdio'||p.args?.length>256||Object.keys(p.env??{}).length>128||bytes(p).length>256*1024) fail('MCP 分发信息无效')
  if (d.type==='bundle') {
    if (Object.keys(d).some(k=>!['type','format','runtime','entry','digest','platform','arch','platforms','runtimeVersion','version'].includes(k))||
      !['zip','file','mcpb'].includes(d.format)||!['node','python','binary'].includes(d.runtime)||!mcpPath(d.entry)||!text(d.digest)||!hashPattern.test(d.digest)||
      p.command!==(d.runtime==='binary'?'bundle':d.runtime)||d.runtime==='binary'&&(!d.platform||!d.arch)||
      d.arch!==undefined&&!['x64','arm64'].includes(d.arch)||d.platform!==undefined&&!['win32','linux','darwin'].includes(d.platform)||
      d.platforms!==undefined&&(!Array.isArray(d.platforms)||!d.platforms.length||d.platforms.some(s=>!['win32','linux','darwin'].includes(s)))||
      d.runtimeVersion!==undefined&&typeof d.runtimeVersion!=='string'||d.version!==undefined&&!/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(d.version)) fail('MCP 程序包信息无效')
  } else if (d.type==='npm') {
    if (p.command!=='npx'||Object.keys(d).sort().join(',')!=='name,type,version'||!text(d.name)||!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(d.name)||!text(d.version)||!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(d.version)) fail('npm 分发信息无效')
  } else if (d.type==='pypi') {
    if (p.command!=='uvx'||Object.keys(d).sort().join(',')!=='entry,name,type,version'||!text(d.name)||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(d.name)||!text(d.entry)||!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(d.entry)||!text(d.version)||!/^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/.test(d.version)) fail('PyPI 分发信息无效')
  } else fail('MCP 分发类型无效')
  for(const arg of p.args??[]) if(arg.length>4096||arg.includes('\0')||/(?:^|[=\s])(?:[A-Za-z]:[\\/]|\/|~[\\/])/.test(arg)||/\$\{(?!(?:parameter|credential):[A-Za-z][A-Za-z0-9_]*\}|bundle:[^}]+\})/.test(arg)) fail('MCP 启动参数无效')
  for(const value of [...p.args??[],...Object.values(p.env??{})]) for(const match of value.matchAll(/\$\{bundle:([^}]+)\}/g)) if(d.type!=='bundle'||!mcpPath(match[1])) fail('MCP 包内路径无效')
}
function checkIdentity(identity) {
  if(!object(identity)||Object.keys(identity).sort().join(',')!=='adapterId,instanceId,root,source'||
    ![identity.adapterId,identity.instanceId,identity.root].every(text)||!['configRoot','entry','mcpFile'].includes(identity.source)) fail('MCP 目标物理身份损坏')
}
function checkDefinition(r,version) {
  const d=definition(r),p=d.payload
  if(r.mcpProgram!==undefined&&(version<3||p?.distribution?.type!=='bundle'||!object(r.mcpProgram)||Object.keys(r.mcpProgram).sort().join(',')!=='generation,installationId,originalId'||!Object.values(r.mcpProgram).every(v=>text(v)&&uuid.test(v)))) fail('MCP 本机程序身份损坏')
  if(!['agent','model','skill','mcp','hook','plugin'].includes(d.category)||!text(d.name)||!(d.toolType===null||text(d.toolType))||!object(p)
    ||Object.keys(d).filter(k=>k!=='description').sort().join(',')!=='category,name,payload,toolType'
    ||d.description!==undefined&&(typeof d.description!=='string'||d.description.length>16384)) fail('资源定义无效：'+r.id)
  if(p.kind==='skill') {
    if(d.category!=='skill'||d.toolType!==null||!text(p.directory)||!isAbsolute(p.directory)) fail('Skill 定义无效：'+r.id)
    if(version===1?Object.keys(p).sort().join(',')!=='content,directory,kind'||typeof p.content!=='string'||Buffer.byteLength(p.content)>256*1024
      :Object.keys(p).sort().join(',')!=='contentDigest,directory,kind,manifest'||!text(p.manifest)||!isAbsolute(p.manifest)||!hashPattern.test(p.contentDigest)) fail('Skill 存储格式无效：'+r.id)
  } else if(p.kind==='native') {
    if(!text(d.toolType)||Object.keys(p).sort().join(',')!=='content,format,kind'||!text(p.format)||typeof p.content!=='string'||Buffer.byteLength(p.content)>256*1024) fail('原生配置无效：'+r.id)
  } else if(p.kind==='mcp') {
    if(d.category!=='mcp'||d.toolType!==null||!['stdio','http'].includes(p.transport)||Object.keys(p).some(k=>!['kind','transport','command','args','env','url','headers','distribution'].includes(k))) fail('MCP 配置无效：'+r.id)
    if(p.transport==='stdio'?!text(p.command)||p.url!==undefined||p.headers!==undefined:!text(p.url)||!URL.canParse(p.url)||!['http:','https:'].includes(new URL(p.url).protocol)||p.command!==undefined||p.args!==undefined||p.env!==undefined) fail('MCP 连接无效：'+r.id)
    if(p.args!==undefined&&(!Array.isArray(p.args)||p.args.some(v=>typeof v!=='string'))) fail('MCP 参数无效')
    for(const k of ['env','headers']) if(p[k]!==undefined&&(!object(p[k])||Object.entries(p[k]).some(([key,v])=>!text(key)||typeof v!=='string'))) fail('MCP 参数无效')
    if(p.distribution!==undefined) {
      if(version<3)fail('旧资源库含未发布的 MCP 分发信息，请保留原目录并联系维护人员')
      checkDistribution(p)
      if(p.distribution.type==='bundle'&&!r.mcpProgram)fail('MCP 程序缺少独立原件')
    }
  } else fail('未知资源类型：'+r.id)
  if(r.revision!==digest(d)) fail('卡片修订校验失败：'+r.name)
}
function checkTarget(value) {
  if(!text(value)) fail('实例地址损坏')
  const v=JSON.parse(value)
  if(!Array.isArray(v)||v.length!==2||!v.every(text)||JSON.stringify(v)!==value) fail('实例地址损坏')
}
function checkCatalog(v) {
  if(!object(v)||![1,2,3,4].includes(v.version)||!Array.isArray(v.resources)||!Array.isArray(v.applications)||v.resources.length>500||v.applications.length>4000) fail('资源库格式不支持')
  if(Object.keys(v).some(k=>!['version','resources','applications'].includes(k)&&!(v.version>=3&&k==='mcpInstallations'))) fail('资源库包含未知字段')
  const installations=new Map(),originals=new Set(),runs=new Set(),bindings=new Set()
  if(v.mcpInstallations!==undefined&&!Array.isArray(v.mcpInstallations))fail('MCP 安装索引损坏')
  for(const i of v.mcpInstallations??[]) {
    if(!object(i)||Object.keys(i).some(key=>!['id','name','generation','digest','resourceId','identity','deleting'].includes(key))||
      ![i.id,i.generation].every(id=>text(id)&&uuid.test(id))||!text(i.digest)||!hashPattern.test(i.digest)||!text(i.identity)||!/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(i.identity)||
      !text(i.resourceId)||!text(i.name)||i.deleting!==undefined&&i.deleting!==true||installations.has(i.id))fail('MCP 安装记录损坏')
    installations.set(i.id,i)
  }
  const ids=new Set(),addresses=new Set()
  for(const r of v.resources) {
    if(!object(r)||!text(r.id)||ids.has(r.id)) fail('资源标识重复或损坏')
    ids.add(r.id);checkDefinition(r,v.version)
    if(r.mcpProgram) {
      const {originalId,installationId,generation}=r.mcpProgram,run=installations.get(installationId)
      if(originals.has(originalId)||runs.has(installationId)||run&&(run.resourceId!==r.id||run.generation!==generation||run.digest!==r.payload.distribution.digest))fail('MCP 原件或安装归属冲突')
      originals.add(originalId);runs.add(installationId)
    }
    if(r.provenance!==undefined) {
      const p=r.provenance
      if(!object(p)||Object.keys(p).sort().join(',')!=='nativeId,target'||!text(p.nativeId)) fail('来源档案损坏')
      checkTarget(p.target)
    }
  }
  for(const a of v.applications) {
    if(!object(a)||Object.keys(a).some(k=>!['appliedRevision','category','created','nativeId','resourceId','target'].includes(k)&&!(v.version>=3&&['contentDigest','mcpTargetIdentity','mcpInstallationId','mcpBinding'].includes(k)))
      ||![a.resourceId,a.target,a.nativeId,a.appliedRevision].every(text)||a.created!==undefined&&a.created!==true||!v.resources.some(r=>r.id===a.resourceId&&r.category===a.category)) fail('应用关系损坏')
    if(a.contentDigest!==undefined&&(a.category!=='mcp'||!text(a.contentDigest)||!hashPattern.test(a.contentDigest)))fail('MCP 应用摘要损坏')
    if(a.contentDigest&&!a.mcpInstallationId)fail('MCP 应用缺少安装身份')
    if(a.mcpTargetIdentity!==undefined) {
      if(!a.contentDigest) fail('MCP 身份缺少内容摘要')
      checkIdentity(a.mcpTargetIdentity)
    }
    if(a.mcpInstallationId!==undefined) {
      const run=installations.get(a.mcpInstallationId)
      if(!a.mcpBinding||!run||run.deleting||run.resourceId!==a.resourceId||run.digest!==a.contentDigest)fail('MCP 安装身份损坏')
    }
    if(a.mcpBinding!==undefined&&(a.category!=='mcp'||!object(a.mcpBinding)||Object.keys(a.mcpBinding).sort().join(',')!=='entry,fingerprint,generation,id'||
      ![a.mcpBinding.id,a.mcpBinding.generation].every(id=>text(id)&&uuid.test(id))||
      ![a.mcpBinding.entry,a.mcpBinding.fingerprint].every(h=>text(h)&&hashPattern.test(h))))fail('MCP 接管记录损坏')
    const physical=a.target==='user-shared-skills'&&a.nativeId.startsWith('[')
    if(a.target==='user-shared-skills') {
      if(a.category!=='skill')fail('共享 Skill 关系损坏')
      if(!/^skill\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(a.nativeId) || a.nativeId.length>70) {
        const address=JSON.parse(a.nativeId)
        if(!Array.isArray(address)||address.length!==3||address[0]!=='shared-skill-v2'||!text(address[1])||!isAbsolute(address[1])||address[1].length>1024||typeof address[2]!=='string'||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(address[2])||address[2].length>64
          ||JSON.stringify([address[0],process.platform==='win32'?resolve(address[1]).toLowerCase():resolve(address[1]),address[2]])!==a.nativeId)fail('共享 Skill 地址损坏')
      }
    } else if(v.version===1) checkTarget(a.target)
    if(a.mcpBinding) {
      if(bindings.has(a.mcpBinding.id))fail('MCP 接管身份重复')
      bindings.add(a.mcpBinding.id)
    }
    const key=a.mcpBinding?JSON.stringify(['mcp',a.mcpBinding.entry]):JSON.stringify([a.target,a.category,a.nativeId,a.category==='skill'&&!physical?a.resourceId:''])
    if(addresses.has(key)) fail('应用关系地址重复');addresses.add(key)
  }
  return v
}
function checkManifest(v,id,primary) {
  if(!object(v)||v.schemaVersion!==1||v.resourceId!==id||!Array.isArray(v.files)||!v.files.length||v.files.length>128
    ||v.files.some(f=>!object(f)||!portablePath(f.path)||!hashPattern.test(f.sha256)||f.executable!==undefined&&typeof f.executable!=='boolean')
    ||new Set(v.files.map(f=>f.path)).size!==v.files.length||!v.files.some(f=>f.path==='SKILL.md'&&f.sha256===hash(primary))) fail('旧 Skill 清单归属或主文件基线不一致：'+id)
  return v
}
async function sampleSkill(directory) {
  await plainAncestors(directory)
  const result=[],observations=[];let total=0
  const visit=async(folder,prefix='')=>{
    for(const entry of await readdir(folder,{withFileTypes:true})) {
      if(!prefix&&entry.name==='.teams-resource.json') continue
      if(!portablePart(entry.name)||entry.isSymbolicLink()) fail('Skill 目录含链接或不支持的文件名：'+join(folder,entry.name))
      const path=prefix?prefix+'/'+entry.name:entry.name,full=join(folder,entry.name)
      if(entry.isDirectory()) await visit(full,path)
      else if(entry.isFile()) {
        const s=await snapshot(full,skillLimit-total)
        if(!s.bytes) fail('Skill 文件已消失：'+full)
        total+=s.bytes.length;observations.push({path:s.path,key:s.key,sha256:s.sha256})
        result.push({path,sha256:hash(s.bytes),...(process.platform!=='win32'&&(s.mode&0o111)?{executable:true}:{})})
        if(result.length>128) fail('Skill 文件超过128项')
      } else fail('Skill 中存在非普通文件：'+full)
    }
  }
  await visit(directory)
  return {files:result,observations}
}
const stableUuid=value=>{const h=hash(value).slice(0,32);return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-')}
const slot=(root,directory)=>{
  const p=relative(root,directory).split(sep),version=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
  return p[0]==='copies'&&p.length===2&&uuid.test(p[1])||p[0]==='packages'&&uuid.test(p[1])&&(p.length===3&&version.test(p[2])||p.length===5&&p[2]==='.cards'&&uuid.test(p[3])&&version.test(p[4]))
}
async function writerCore(p) {
  let core
  for(const [component,dir] of [['agent-resources',p.root],['agent-management',p.manager]]) {
    const file=await snapshot(join(dir,'resource-writer.json'),4096)
    const writer=file.bytes&&json(file.bytes)
    if(!object(writer)||writer.component!==component||writer.catalog!==3||writer.lifecycle!==3||!text(writer.core)||
      !/^\d+\/\d+(?:\.\d+)?$/.test(writer.core)||core&&writer.core!==core)
      fail('缺少本次启动的配套资源与管理插件能力，请先升级两个组件，在同一客户端打开我的资源和 Agent 管理，再完全退出并重新预检')
    core=writer.core
  }
  return core
}
async function prepare(dataDir) {
  const p=pathsFor(dataDir),input=await Promise.all([p.source,p.target,p.marker,...receipts.map(n=>join(p.root,n))].map(path=>snapshot(path)))
  for(const s of input.slice(3)) if(s.bytes) checkReceipt(s.path,json(s.bytes))
  const source=input[0].bytes?checkCatalog(json(input[0].bytes)):undefined,target=input[1].bytes?checkCatalog(json(input[1].bytes)):undefined
  if(!source&&!target) fail('没有找到资源库，请核对页面显示的路径')
  const marker=input[2].bytes&&json(input[2].bytes)
  if(input[2].bytes&&(!object(marker)||marker.schemaVersion!==1||!source||!target||marker.sourceDigest!==input[0].sha256))
    fail('Agent 资源迁移来源已变化、标记损坏或目标缺失，原文件已保留：'+p.marker)
  const authoritative=target??source
  if(target?.version>=3&&(!source||marker)) return {state:'ready',dataDir:p.root,cards:target.resources.length,applications:target.applications.length,changes:[],observations:input}
  const core=await writerCore(p)
  const legacy=target?.version===1?target:source?.version===1&&!marker?source:undefined
  if(legacy&&(target?.version>=3||source?.version>=3)) fail('旧库与已切换的资源库并存，请核对迁移记录')
  if(!legacy) {
    const changes=[],handoff=source&&!marker
    if(handoff) {
      if(target&&!input[0].bytes.equals(input[1].bytes))fail('Agent 资源迁移冲突：新旧资源目录内容不同，未修改任何文件')
      if(!target)changes.push({path:p.target,before:null,after:input[0].bytes})
      changes.push({path:p.marker,before:null,after:bytes({schemaVersion:1,sourceDigest:input[0].sha256})})
    } else {
      if(target?.version!==2)fail('只有已完成移交的格式 2 资源库可升级为格式 3')
      const candidate=checkCatalog({...target,version:3})
      changes.push({path:p.target,before:input[1].bytes,after:bytes(candidate)})
    }
    for(const c of changes)if(c.after.length>limit)fail('升级后记录超过资源库大小限制：'+c.path)
    const planKey=digest([core,input.map(s=>[s.path,s.key])])
    return {state:'upgrade',stage:handoff?'handoff':'v2-v3',core,dataDir:p.root,planKey,cards:authoritative.resources.length,applications:authoritative.applications.length,sampled:[],changes,observations:input}
  }
  for(const a of legacy.applications) if(a.target==='user-shared-skills') {
    if(!a.nativeId.startsWith('[')) fail('共享 Skill 旧应用缺少物理安装目录，不能保留完整管理能力；请维护人员核实归属并补齐地址：'+a.resourceId+' / '+a.nativeId)
    if(JSON.parse(a.nativeId)[2]!==legacy.resources.find(r=>r.id===a.resourceId).name) fail('共享 Skill 应用名称与原卡片不一致，请维护人员核对原安装：'+a.resourceId)
  }
  if(!marker&&source?.version===1&&target?.version===1&&!input[0].bytes.equals(input[1].bytes)) fail('新旧位置存在不同的 v1 资源库，需维护人员核对，未修改任何文件')
  const observations=[...input],changes=[],sampled=[],mapping=new Map(),resources=[],directories=new Set()
  for(const r of legacy.resources) {
    if(r.payload.kind!=='skill') {resources.push(r);continue}
    const directory=resolve(r.payload.directory)
    await plainAncestors(directory)
    const managed=inside(p.root,directory)&&(inside(join(p.root,'packages'),directory)||inside(join(p.root,'copies'),directory))
    if(inside(p.manager,directory)) fail('旧 Skill 原件仍在历史管理目录，请由维护人员迁入新库独立目录后再升级：'+directory)
    if(inside(p.root,directory)&&!managed) fail('旧 Skill 位于无法归属的 Teams 内容目录，请维护人员核对原件及安装关系：'+directory)
    if(managed&&legacy.applications.some(a=>a.resourceId===r.id&&a.target!=='user-shared-skills')) fail('受管 Skill 仍有逐 Agent 旧应用，无法确认安装的完整管理方式；请维护人员核对安装及角色引用：'+r.id)
    if(!managed&&legacy.applications.some(a=>a.resourceId===r.id&&a.target==='user-shared-skills')) fail('来源 Skill 存在共享安装关系，不能按来源记录升级；请维护人员核对原件归属和安装：'+r.id)
    if(managed&&!slot(p.root,directory)) fail('Skill 不在独立受管内容槽位，不能自动升级：'+directory)
    if(managed&&directories.has(directory)) fail('多个旧卡片指向同一个受管原件目录，需要维护人员核对：'+directory)
    if(managed)directories.add(directory)
    const baseline=await snapshot(directory+'.manifest.json',65536);observations.push(baseline)
    let files
    if(baseline.bytes) files=checkManifest(json(baseline.bytes),r.id,r.payload.content).files
    else if(managed) fail('受管 Skill 缺少历史文件清单，不能将当前附件伪装成原版本：'+directory+'.manifest.json')
    else {
      const current=await sampleSkill(directory);files=current.files;observations.push(...current.observations)
      if(!files.some(f=>f.path==='SKILL.md'&&f.sha256===hash(r.payload.content))) fail('来源 Skill 主文件已改变或缺失，请按备份旧正文修复后再升级：'+r.name)
      sampled.push({id:r.id,name:r.name,directory,files:files.length})
    }
    const contentDigest=skillDigest(files)
    const manifest=managed?directory+'.manifest.json':join(p.root,'skill-manifests',stableUuid(r.id+'\0'+r.revision+'\0'+contentDigest)+'.manifest.json')
    if(!managed) {
      const s=await snapshot(manifest,65536);observations.push(s)
      const desired=bytes({schemaVersion:1,resourceId:r.id,files})
      if(desired.length>65536)fail('来源 Skill 文件清单超过当前产品上限，未迁移：'+r.name)
      if(s.bytes&&!s.bytes.equals(desired)) fail('目标文件清单已存在不同内容：'+manifest)
      if(!s.bytes) changes.push({path:manifest,before:null,after:desired})
    }
    const d={...definition(r),payload:{kind:'skill',directory:r.payload.directory,contentDigest,manifest}},revision=digest(d)
    mapping.set(r.id,{old:r.revision,next:revision});resources.push({...r,...d,revision})
  }
  let candidate={...legacy,version:2,resources,applications:legacy.applications.map(a=>{
    const m=mapping.get(a.resourceId);return m&&a.appliedRevision===m.old?{...a,appliedRevision:m.next}:a
  })}
  checkCatalog(candidate)
  const normal=target?.version===2?target:!marker&&source?.version===2?source:undefined
  if(normal) {
    const equal=(a,b)=>{
      const d=definition(a),e=definition(b)
      if(d.payload.kind==='skill') {d.payload={...d.payload};e.payload={...e.payload};delete d.payload.manifest;delete e.payload.manifest}
      return digest(d)===digest(e)&&JSON.stringify(a.provenance)===JSON.stringify(b.provenance)
    }
    if(candidate.resources.length!==normal.resources.length||candidate.resources.some(r=>!normal.resources.some(n=>n.id===r.id&&equal(r,n)))) fail('旧库与正常 v2 库内容不同，拒绝覆盖或丢弃任一资源；请维护人员核对')
    for(const r of legacy.resources) {const n=normal.resources.find(n=>n.id===r.id);mapping.set(r.id,{old:r.revision,next:n.revision})}
    const apps=legacy.applications.map(a=>({...a,appliedRevision:a.appliedRevision===mapping.get(a.resourceId).old?mapping.get(a.resourceId).next:a.appliedRevision}))
    if(digest(apps)!==digest(normal.applications)) fail('旧库与正常 v2 库应用关系不同，原库已保留，请维护人员核对')
    candidate=normal;changes.length=0
  }
  if(target?.version!==2) {
    const oldCatalogRevision=digest(legacy),newCatalogRevision=digest(candidate)
    for(const i of [3,5,7]) {
      const s=input[i];if(!s.bytes) continue
      const rows=json(s.bytes)
      if(!Array.isArray(rows)) fail('关联记录格式无效：'+s.path)
      const mapped=rows.map(row=>{
        if(!object(row)||!text(row.localId)) fail('关联记录格式无效：'+s.path)
        if(i===7) return row.appliedRevision===oldCatalogRevision?{...row,appliedRevision:newCatalogRevision}:row
        const m=mapping.get(row.localId);return m&&row.localRevision===m.old?{...row,localRevision:m.next}:row
      })
      const after=bytes(mapped);if(!s.bytes.equals(after))changes.push({path:s.path,before:s.bytes,after})
    }
    changes.push({path:p.target,before:input[1].bytes,after:bytes(candidate)})
  }
  if(!marker&&source?.version===1) changes.push({path:p.source,before:input[0].bytes,after:null})
  if(!marker&&source?.version===2&&target?.version===1) changes.push({path:p.marker,before:null,after:bytes({schemaVersion:1,sourceDigest:input[0].sha256})})
  const planKey=digest([core,observations.map(s=>[s.path,s.key])])
  for(const c of changes)if(c.after&&c.after.length>limit)fail('升级后记录超过资源库大小限制：'+c.path)
  return {state:'upgrade',stage:'v1-v2',core,dataDir:p.root,planKey,cards:legacy.resources.length,applications:legacy.applications.length,sampled,changes,observations}
}
function checkReceipt(path,rows) {
  if(!Array.isArray(rows))fail('关联记录不是数组：'+path)
  const name=path.split(sep).at(-1), version=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v)
  for(const r of rows) {
    if(!object(r)||!uuid.test(r.localId))fail('关联记录的卡片标识无效：'+path)
    if(name==='applied.json') {
      if(!text(r.target)||r.target.length>256||!text(r.nativeId)||r.nativeId.length>2048||!version(r.version)||!text(r.appliedRevision))fail('应用版本记录无效：'+path)
    } else {
      if(!uuid.test(r.publicationId))fail('发布物标识无效：'+path)
      if(name==='subscriptions.json') {
        if(!['mcp-market','skill-market'].includes(r.source)||!text(r.remoteId)||!version(r.remoteVersion)||typeof r.subscribedAt!=='string')fail('订阅记录无效：'+path)
      } else {
        if(!version(r.version))fail('版本记录无效：'+path)
        if(name!=='derived.json'&&(!text(r.localRevision)||!hashPattern.test(r.sha256)||typeof r[name==='acquired.json'?'acquiredAt':'publishedAt']!=='string'))fail('来源版本记录无效：'+path)
      }
    }
  }
}
async function pendingUpgrade(dataDir) {
  const p=pathsFor(dataDir),s=await snapshot(join(p.root,'resource-upgrade-pending.json'))
  if(!s.bytes)return undefined
  const v=json(s.bytes)
  if(!object(v)||v.schema!==1||typeof v.backupDir!=='string'||dirname(v.backupDir)!==join(p.root,'upgrade-backups')||!uuid.test(v.backupDir.split(sep).at(-1)))fail('未完成升级标记无效，请维护人员核对：'+s.path)
  return v.backupDir
}
export async function inspectUpgrade(dataDir) {
  const pending=await pendingUpgrade(dataDir)
  if(pending)return {state:'pending',dataDir,backupDir:pending}
  const p=await prepare(dataDir)
  return {state:p.state,stage:p.stage,dataDir:p.dataDir,planKey:p.planKey,cards:p.cards,applications:p.applications,sampled:p.sampled??[],files:p.changes.map(c=>c.path)}
}
async function kernelLock(path) {
  await mkdir(dirname(path),{recursive:true,mode:0o700});await plainAncestors(dirname(path))
  let existed=true
  try {const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink())fail('离线升级锁路径不是普通文件：'+path)} catch(e){if(!missing(e))throw e;existed=false}
  const windows=process.platform==='win32'
  const command=windows?join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'):'flock'
  if(!windows&&process.platform!=='linux') fail('自动升级目前支持 Windows/Linux；其他平台请维护人员处理')
  const literal=path.replaceAll("'","''")
  const args=windows?['-NoLogo','-NoProfile','-NonInteractive','-Command',`$ErrorActionPreference='Stop'; $f=[IO.File]::Open('${literal}',[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); try { [Console]::Out.WriteLine('locked'); [Console]::In.ReadToEnd() | Out-Null } finally { $f.Dispose() }`]:['--nonblock',path,'/bin/sh','-c',"printf 'locked\\n'; cat >/dev/null"]
  const child=spawn(command,args,{stdio:['pipe','pipe','pipe'],windowsHide:true});let error='',timer
  child.stderr.on('data',b=>{error=(error+b).slice(-1000)})
  const closed=new Promise((ok,no)=>{child.once('error',no);child.once('close',code=>code===0?ok():no(new Error('未取得离线升级锁，请完全退出该 Teams 客户端：'+error)))})
  try {
    await Promise.race([new Promise((ok,no)=>{let line='';child.stdout.on('data',b=>{line+=b;if(/^locked\r?\n$/.test(line))ok()});timer=setTimeout(()=>no(new Error('升级锁等待超时')),30000)}),closed.then(()=>fail('锁进程提前退出'))])
  } catch(e) {child.stdin.end();child.kill();await Promise.allSettled([closed]);throw e}
  finally {clearTimeout(timer)}
  return async()=>{child.stdin.end();await closed;if(windows&&!existed)await rm(path,{force:true})}
}
async function offline(dataDir,work,options={}) {
  if(options.stopped!==true) fail('请完全退出目标 Teams 客户端，再明确指定 --stopped；仅关闭页面不够')
  const p=pathsFor(dataDir),releases=[]
  await plainAncestors(p.root)
  const clientRoot=dirname(dirname(dirname(p.root))),acquire=options.acquireLock??kernelLock
  try {
    for(const path of [join(clientRoot,'core-instance.lock'),join(p.root,'migration.lock'),join(p.root,'acquired.lock'),join(p.root,'applied.lock'),join(p.manager,'configuration-resources.lock'),join(p.root,'configuration-resources.lock'),join(p.root,'mcp-content.lock')]) releases.push(await acquire(path))
    return await work()
  } finally {
    const errors=[]
    for(const release of releases.reverse())try{await release()}catch(e){errors.push(e)}
    if(errors.length)throw new AggregateError(errors,'释放离线升级锁失败，请核对结果')
  }
}
async function atomic(path,content) {
  await plainAncestors(dirname(path));await mkdir(dirname(path),{recursive:true,mode:0o700})
  if(content===null) {await rm(path);return}
  const part=path+'.upgrade-'+randomUUID()
  try {await writeFile(part,content,{flag:'wx',flush:true,mode:0o600});await rename(part,path)}
  finally {await rm(part,{force:true})}
}
const allowed=(p,path)=>[p.source,p.target,p.marker,...receipts.map(n=>join(p.root,n))].includes(path)
  ||typeof path==='string'&&dirname(path)===join(p.root,'skill-manifests')&&uuid.test(path.split(sep).at(-1).replace(/\.manifest\.json$/,''))&&path.endsWith('.manifest.json')
async function loadJournal(backupDir) {
  const s=await snapshot(join(backupDir,'journal.json'),journalLimit),v=s.bytes&&json(s.bytes)
  if(!object(v)||v.schema!==1||!Array.isArray(v.files)||v.files.length>508||!Array.isArray(v.guards)||!Array.isArray(v.sampled)||!text(v.dataDir)) fail('升级备份清单无效')
  const p=pathsFor(v.dataDir)
  if(dirname(backupDir)!==join(p.root,'upgrade-backups')||!uuid.test(backupDir.split(sep).at(-1))) fail('备份不在该资源库的专属升级备份目录')
  if(v.stage==='v2-v3'&&(v.files.length!==1||v.files[0]?.path!==p.target)) fail('格式 2 到 3 恢复仅允许切换资源总账，请保留原备份并核对')
  const paths=new Set()
  for(let i=0;i<v.files.length;i++) {
    const f=v.files[i]
    if(!object(f)||!allowed(p,f.path)||paths.has(f.path)||![f.before,f.after].every(h=>h===null||typeof h==='string'&&hashPattern.test(h))) fail('升级备份包含非法文件路径或摘要')
    paths.add(f.path)
    for(const phase of ['before','after']) if(f[phase]!==null) {
      const s=await snapshot(join(backupDir,`${i}.${phase}`))
      if(!s.bytes||hash(s.bytes)!==f[phase]) fail('升级备份校验失败：'+phase)
      f[phase+'Bytes']=s.bytes
    } else f[phase+'Bytes']=null
  }
  if(v.stage==='v2-v3') {
    const {beforeBytes,afterBytes}=v.files[0]
    const original=beforeBytes&&checkCatalog(json(beforeBytes))
    if(original?.version!==2||!afterBytes?.equals(bytes({...original,version:3}))) fail('恢复备份中存在格式切换以外的更改，未恢复任何文件')
  }
  return v
}
async function executeJournal(backupDir,rollback,options) {
  const v=await loadJournal(backupDir)
  const marker=join(v.dataDir,'resource-upgrade-pending.json'),pending=await pendingUpgrade(v.dataDir)
  if(pending&&pending!==backupDir)fail('存在其他未完成升级，未恢复任何文件')
  if(v.stage) {
    const core=await writerCore(pathsFor(v.dataDir))
    if(!pending&&v.stage==='v2-v3'&&core!==v.core)fail('切换后客户端已重新启动，无法排除新的外部写入，请使用配套修复版本')
  }
  for(const g of v.guards) {
    if(!object(g)||!text(g.path)||!(g.sha256===null||hashPattern.test(g.sha256)))fail('升级原始快照损坏')
    const s=await snapshot(g.path,skillLimit)
    if(s.sha256!==g.sha256)fail('升级后未修改的依赖文件已有变化，请维护人员核对：'+g.path)
  }
  if(!rollback)for(const sample of v.sampled) {
    if(!object(sample)||!text(sample.directory)||!hashPattern.test(sample.digest))fail('来源 Skill 快照无效')
    if(skillDigest((await sampleSkill(sample.directory)).files)!==sample.digest)fail('来源 Skill 自预检后已变化，不能将旧快照作为新基线：'+sample.directory)
  }
  for(const f of v.files) {
    const s=await snapshot(f.path),h=s.bytes===null?null:hash(s.bytes)
    if(h!==f.before&&h!==f.after) fail('备份后文件已被其他操作改变，停止恢复：'+f.path)
  }
  if(!pending)await atomic(marker,bytes({schema:1,backupDir}))
  const list=rollback?[...v.files].reverse():v.files
  for(const f of list) {
    const current=await snapshot(f.path),h=current.bytes===null?null:hash(current.bytes)
    if(h!==f.before&&h!==f.after) fail('提交前文件已变化，停止恢复：'+f.path)
    const phase=rollback?'before':'after'
    if(h!==f[phase]) {await atomic(f.path,f[phase+'Bytes']);await options.afterWrite?.(f.path)}
  }
  if(await pendingUpgrade(v.dataDir)!==backupDir)fail('升级期间恢复标记已变化，请核对')
  await rm(marker)
  return {state:rollback?'rolled-back':'upgraded',backupDir,dataDir:v.dataDir}
}
export async function applyUpgrade(dataDir,planKey,options={}) {
  return offline(dataDir,async()=>{
    const pending=await pendingUpgrade(dataDir)
    if(pending)fail('上次升级尚未结束，请使用 --resume 或 --rollback：'+pending)
    const p=await prepare(dataDir)
    if(p.state==='ready') return {state:'ready',dataDir:p.dataDir}
    if(p.planKey!==planKey) fail('预检后资源或文件已变化，请重新 --inspect 并确认；本次未迁移')
    const pendingPath=join(p.dataDir,'resource-upgrade-pending.json')
    const backupDir=join(p.dataDir,'upgrade-backups',randomUUID())
    await plainAncestors(dirname(backupDir))
    await mkdir(dirname(backupDir),{recursive:true,mode:0o700})
    await mkdir(backupDir,{mode:0o700})
    for(let i=0;i<p.observations.length&&i<8;i++) if(p.observations[i].bytes!==null) await writeFile(join(backupDir,`original-${i}`),p.observations[i].bytes,{flag:'wx',flush:true,mode:0o600})
    const files=[]
    for(let i=0;i<p.changes.length;i++) {
      const c=p.changes[i]
      files.push({path:c.path,before:c.before===null?null:hash(c.before),after:c.after===null?null:hash(c.after)})
      for(const phase of ['before','after']) if(c[phase]!==null) await writeFile(join(backupDir,`${i}.${phase}`),c[phase],{flag:'wx',flush:true,mode:0o600})
    }
    const guards=p.observations.filter(s=>!files.some(f=>f.path===s.path)&&!p.sampled.some(d=>inside(d.directory,s.path))).map(s=>({path:s.path,sha256:s.sha256}))
    const sampled=[]
    for(const sample of p.sampled)sampled.push({directory:sample.directory,digest:skillDigest((await sampleSkill(sample.directory)).files)})
    const journal=bytes({schema:1,stage:p.stage,core:p.core,dataDir:p.dataDir,files,guards,sampled})
    if(journal.length>journalLimit)fail('升级日志超过16MiB，原库未迁移，请维护人员分批核对；备份目录：'+backupDir)
    await writeFile(join(backupDir,'journal.json'),journal,{flag:'wx',flush:true,mode:0o600})
    await loadJournal(backupDir)
    if((await prepare(dataDir)).planKey!==planKey) fail('准备备份期间内容已变化，原库未迁移；请重新预检')
    await atomic(pendingPath,bytes({schema:1,backupDir}))
    try {return await executeJournal(backupDir,false,options)}
    catch(e) {throw new Error(`升级未全部完成，保持客户端退出。可 --resume 或 --rollback，备份目录：${backupDir}；${e.message}`,{cause:e})}
  },options)
}
export async function recoverUpgrade(backupDir,rollback,options={}) {
  backupDir=resolve(backupDir)
  const v=await loadJournal(backupDir)
  return offline(v.dataDir,()=>executeJournal(backupDir,rollback,options),options)
}
async function main(args) {
  const flags=new Map()
  for(let i=0;i<args.length;i++) {const name=args[i];if(flags.has(name)||!['--inspect','--apply','--resume','--rollback','--data-dir','--plan-key','--stopped'].includes(name))fail('未知或重复参数：'+name);flags.set(name,['--data-dir','--plan-key','--resume','--rollback'].includes(name)?args[++i]:true)}
  const modes=['--inspect','--apply','--resume','--rollback'].filter(k=>flags.has(k))
  if(modes.length!==1) fail('用法：--inspect --data-dir <完整agent-resources/data路径>；--apply --data-dir <同路径> --plan-key <预检值> --stopped；或 --resume/--rollback <备份目录> --stopped')
  const options={stopped:flags.get('--stopped')===true}
  const result=flags.has('--inspect')?await inspectUpgrade(flags.get('--data-dir')):flags.has('--apply')?await applyUpgrade(flags.get('--data-dir'),flags.get('--plan-key'),options):await recoverUpgrade(flags.get(modes[0]),modes[0]==='--rollback',options)
  process.stdout.write(JSON.stringify(result,null,2)+'\n')
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(e=>{process.stderr.write(e.message+'\n');process.exitCode=1})
