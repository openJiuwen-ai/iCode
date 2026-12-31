// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { link, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { loadChrysYaml as load } from '@icode-teams/internal-agent-domain/chrys-yaml'
import { nativeModels } from './native-model.js'
import { readBoundedFile, revision } from './files.js'
import { patchChrysConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration-fields'
import { validateModel } from '@icode-teams/internal-agent-domain/chrys-model'
import type { NativeConfigurationParser } from './native-parser.js'
import { verifyCommittedDocument } from './commit.js'

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
export function settingValue(document:Record<string,unknown>,key:string):unknown {
  let value:unknown
  const visit=(mapping:Record<string,unknown>,prefix:string)=>{
    for(const [name,item] of Object.entries(mapping)){
      const path=prefix?`${prefix}.${name}`:name
      if(path===key)value=item
      else if(key.startsWith(path+'.')){if(!object(item))throw new Error(`iCode settings ${path} must be a mapping`);visit(item,path)}
    }
  }
  visit(document,'');return value
}
export async function readModelDefault(root: string, inventory?: Awaited<ReturnType<typeof nativeModels>>, parser?: NativeConfigurationParser, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const content = await readBoundedFile(join(root, 'settings.yaml'))
  let doc: unknown
  try { doc = parser || content === undefined || !content.trim() ? {} : load(content) } catch { throw new Error('iCode settings YAML is malformed') }
  if (parser && content !== undefined) {
    const row = (await parser.parse([{ path: join(root, 'settings.yaml'), content, kind: 'settings' }], signal))[0]
    if (!row.value) throw new Error('iCode settings YAML is malformed or cannot be represented safely')
    doc = row.value
  }
  if (!object(doc)) throw new Error('iCode settings must be a mapping')
  const value = settingValue(doc,'model.profile.active')
  if (value !== undefined && typeof value !== 'string') throw new Error('iCode default model selector must be a string')
  const selector = typeof value === 'string' ? value : ''
  const models = inventory ?? await nativeModels(root, parser, true, signal)
  const exact = models.filter(row => row.profile.name === selector), folded = models.filter(row => String(row.profile.name).toLocaleLowerCase() === selector.toLocaleLowerCase())
  const matched = models.find(row => row.profile.id === selector) ?? (exact.length === 1 ? exact[0] : exact.length === 0 && folded.length === 1 ? folded[0] : undefined)
  const key = parser ? await parser.resolve(selector, models.map(row => ({ id: row.profile.id as string, name: row.profile.name as string })), signal) : matched?.profile.id as string | undefined
  return { key, selector, revision: content === undefined ? null : revision(content) }
}

export async function setModelDefault(root: string, key: string, expected: string | null, parser?: NativeConfigurationParser, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const selected = (await nativeModels(root, parser, true, signal)).find(row => row.profile.id === key)
  if (!selected) throw new Error('Selected model no longer exists')
  if (selected.selectable === false) throw new Error('模型配置尚不完整，请先在模型配置中补全')
  if (selected.selectable !== true) validateModel(selected.profile)
  const current = await readModelDefault(root, undefined, parser, signal)
  if (current.revision !== expected) throw new Error('Default model settings changed; refresh before setting the default')
  const path = join(root, 'settings.yaml'), source = await readBoundedFile(path)
  const original=source===undefined||!source.trim()?{}:load(source)
  if(!object(original))throw new Error('iCode settings must be a mapping')
  let selectedPath:string[]|undefined
  const find=(mapping:Record<string,unknown>,prefix:string,path:string[])=>{
    for(const [key,value] of Object.entries(mapping)){
      const name=prefix?prefix+'.'+key:key,next=[...path,key]
      if(name==='model.profile.active')selectedPath=next
      else if('model.profile.active'.startsWith(name+'.')&&object(value))find(value,name,next)
    }
  }
  find(original,'',[])
  const content=patchChrysConfiguration(source?.trim()?source:'{}\n','yaml',selectedPath??['model','profile','active'],key)
  if(parser){const verified=(await parser.parse([{path,content,kind:'settings'}],signal))[0];if(!verified.value||settingValue(verified.value,'model.profile.active')!==key)throw new Error('原生默认模型配置校验失败')}
  const staged = join(root, `.teams-default-${randomUUID()}.tmp`)
  try {
    const file = await open(staged, 'wx', 0o600)
    try { await file.writeFile(content); await file.sync() } finally { await file.close() }
    if ((await readModelDefault(root, undefined, parser, signal)).revision !== expected) throw new Error('Default model settings changed during write preparation')
    signal?.throwIfAborted()
    if (expected === null) await link(staged, path)
    else await rename(staged, path)
    const receipt = await verifyCommittedDocument({ resource: { kind: 'model', key, name: selected.profile.name as string }, content, revision: revision(content), format: 'yaml' }, path, content)
    return { key, selector: key, revision: receipt.revision, notice: receipt.saveNotice }
  } finally { await rm(staged, { force: true }) }
}
