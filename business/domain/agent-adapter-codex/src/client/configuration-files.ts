// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { relative, dirname, resolve, basename, isAbsolute, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { userSharedAgentsRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { Source } from '@icode-teams/internal-agent-adapter-ui/agent-files-node'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/internal-agent-adapter-ui/configuration-messages'
import { isVerifiedCodexVersion } from '../shared/verified-version.js'
import { validateCodexConfiguration } from './configuration-validation.js'
export { validateCodexConfiguration } from './configuration-validation.js'
export async function codexConfigurationSources(runtime:{root:string;version?:string}) {
  await checkedDirectory(runtime.root)
  const path=join(runtime.root,'config.toml'),full=await readBoundedFile(path),content=full??''
  const diagnostics: string[] = []
  try { validateCodexConfiguration(content) }
  catch { diagnostics.push(`${path}：部分配置无效；原文可读取，保存仍需通过完整校验`) }
  const readOnly = !runtime.version || isVerifiedCodexVersion(runtime.version) ? {} : {readOnly: true, readOnlyReason: unverifiedVersionReadOnlyReason}
  const source:Source={full,document:{key:'user_config',path,label:'用户配置',content,format:'toml',dialect:'codex',scope:'role',revision:createHash('sha256').update(JSON.stringify([path,full??null])).digest('hex'),...(full===undefined?{newFile:true}:{}),...readOnly},merge:value=>value}
  return {sources:[source],roles:[],settings:'user_config',diagnostics}
}

async function isSharedSkillSource(source: string, physicalFile: string) {
  const skills = join(await physicalSharedSkillRoot(userSharedAgentsRoot()), 'skills')
  const path = relative(skills, physicalFile)
  if (isAbsolute(path) || path.startsWith('..' + sep) || basename(path) !== 'SKILL.md') return false
  let directory = dirname(source)
  for (const part of dirname(path).split(sep).reverse()) {
    if (basename(directory) !== part || !await checkedDirectory(directory)) return false
    directory = dirname(directory)
  }
  return basename(directory) === 'skills' && await checkedDirectory(directory) && await realpath(directory) === skills
}

export async function codexSkillSources(runtime:{root:string;cwd?:string;selectedKey?:string;nativeSkills:Array<{name:string;path:string;enabled:boolean;scope?:string}>}) {
  const sources:Source[]=[], sourceKey=(path:string)=>'skill_'+createHash('sha256').update(path).digest('hex').slice(0,32)
  const selected=runtime.selectedKey ? runtime.nativeSkills.filter(skill=>sourceKey(skill.path)===runtime.selectedKey) : runtime.nativeSkills
  if(runtime.selectedKey&&selected.length!==1)throw new Error('Codex Skill source is no longer uniquely identified in the native inventory')
  const inside=(root:string,path:string)=>{const rel=relative(root,path);return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)}
  const projectBoundary=async(cwd:string)=>{
    let directory=resolve(cwd)
    for(;;){
      let marker
      try{marker=await lstat(join(directory,'.git'))}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
      if(marker){if(marker.isSymbolicLink()||!marker.isFile()&&!marker.isDirectory())throw new Error('Codex project boundary must not be a linked or special Git marker');return directory}
      const parent=dirname(directory);if(parent===directory)return resolve(cwd);directory=parent
    }
  }
  for(const skill of selected){
    if(!isAbsolute(skill.path))throw new Error('Codex Skill source must be absolute')
    if(basename(skill.path)!=='SKILL.md')throw new Error('Codex Skill source must identify SKILL.md')
    const roots=[homedir(),runtime.root,...(runtime.cwd&&['repo','project'].includes(skill.scope??'')?[await projectBoundary(runtime.cwd)]:[])]
    const path=await realpath(skill.path)
    let contained=false
    for(const root of roots){if(inside(root,skill.path)&&inside(await realpath(root),path)){contained=true;break}}
    if(!contained && !await isSharedSkillSource(skill.path, path))throw new Error('Codex Skill source is outside the current system user home or selected project')
    const before=await lstat(skill.path,{bigint:true})
    const content=await readBoundedFile(skill.path)
    if(content===undefined)throw new Error('Codex Skill source changed while reading')
    const after=await lstat(skill.path,{bigint:true})
    if(await realpath(skill.path)!==path||before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs)throw new Error('Codex Skill source changed while reading')
    sources.push({full:content,document:{key:sourceKey(skill.path),path,label:skill.name,content,format:'markdown',dialect:'codex',scope:'role',readOnly:true,revision:createHash('sha256').update(JSON.stringify([path,content])).digest('hex')},merge:value=>value})
  }
  return {sources,roles:[]}
}
