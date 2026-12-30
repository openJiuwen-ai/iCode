// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { codeHookCandidates, type CodeHook } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-code'
import { execFile } from 'node:child_process'
import { promisify, stripVTControlCharacters } from 'node:util'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolvePiCommand, type PiCommand } from '../shared/pi-command.js'
import type { PiConfigurationSummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'

const execute = promisify(execFile)
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const json = (content: string): unknown => {
  try { return JSON.parse(content) }
  catch { throw new Error('Pi configuration JSON is malformed; inspect the original file') }
}

export async function readPiConfiguration(options: { category?: 'model' | 'skill' | 'hook' | 'plugin'; root?: string; home?: string; run?: typeof execute; environment?: NodeJS.ProcessEnv; invocation?: PiCommand } = {}): Promise<PiConfigurationSummary> {
  const home = options.home ?? homedir()
  const environment = options.environment ?? process.env
  const envRoot = environment.PI_CODING_AGENT_DIR
  const root = options.root ?? (envRoot ? resolve(envRoot.startsWith('~/') ? join(home, envRoot.slice(2)) : envRoot) : join(home, '.pi', 'agent'))
  await checkedDirectory(root)
  const settingsPath = join(root, 'settings.json'), customModelsPath = join(root, 'models.json')
  const readModels = !options.category || options.category === 'model'
  const readExtensions = !options.category || options.category === 'hook' || options.category === 'plugin'
  const diagnostics: string[] = []
  const readState: NonNullable<PiConfigurationSummary['readState']> = {model:readModels?'ready':'not-requested',skill:!options.category||options.category==='skill'?'ready':'not-requested',hook:!options.category||options.category==='hook'?'ready':'not-requested',plugin:!options.category||options.category==='plugin'?'ready':'not-requested'}
  const failed = (path:string, categories:Array<keyof typeof readState>) => { diagnostics.push(`${path}：来源读取失败或配置无效`); for(const category of categories)if(readState[category]!=='not-requested')readState[category]='partial' }
  let content:string|undefined, modelContent:string|undefined, settings:Record<string,unknown> = {}, settingsReadable=true, modelsReadable=true
  try { content=await readBoundedFile(settingsPath);const parsed=content===undefined?{}:json(content);if(!record(parsed))throw new Error('Invalid settings');settings=parsed }
  catch { settingsReadable=false;failed(settingsPath,['model','skill','hook','plugin']) }
  if(readModels)try { modelContent=await readBoundedFile(customModelsPath);if(modelContent!==undefined&&!record(json(modelContent)))throw new Error('Invalid models') }
  catch { modelsReadable=false;failed(customModelsPath,['model']) }
  const models: PiConfigurationSummary['models'] = []
  if (readModels) {
  try {
  const command = options.invocation ?? resolvePiCommand({}, environment)
  const result = await (options.run ?? execute)(command.command, [...command.args, '--offline', '--list-models'], { timeout: 10_000, maxBuffer: 512 * 1024, windowsHide: true, env: environment })
  const lines = stripVTControlCharacters(String(result.stdout)).trim().split(/\r?\n/)
  if (!/^No models available\b/.test(lines[0])) {
    if (!/^provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/.test(lines[0])) throw new Error('Pi returned an unsupported model list format')
    for (const line of lines.slice(1).filter(line => line.trim())) {
      const fields = line.trim().split(/\s+/)
      if (fields.length !== 6) throw new Error('Pi returned an invalid model entry')
      models.push({ provider: fields[0], id: fields[1] })
    }
  }
  } catch { failed('Pi offline model catalog',['model']); if(!models.length)readState.model='failed' }
  }
  const extensionRoot = join(root, 'extensions')
  let extensionFiles:string[]=[]
  try { if(readExtensions&&await checkedDirectory(extensionRoot))extensionFiles=(await readdir(extensionRoot,{withFileTypes:true})).filter(entry=>entry.isFile()&&/\.(?:ts|js|mjs|cjs)$/.test(entry.name)).map(entry=>join(extensionRoot,entry.name)).sort() }
  catch { failed(extensionRoot,['hook','plugin']) }
  const paths = (name: string) => {
    const value = settings[name]
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) { failed(`${settingsPath} · ${name}`,name==='skills'?['skill']:['hook','plugin']);return [] }
    return value as string[]
  }
  const hooks: CodeHook[] = []
  let extensionBytes = 0
  for (const path of !options.category || options.category === 'hook' ? extensionFiles : []) {
    try {
    const source = await readBoundedFile(path)
    if (source === undefined) throw new Error('Pi Extension changed during reading')
    extensionBytes += Buffer.byteLength(source)
    if (extensionBytes > 1024 * 1024) throw new Error('Pi Extension source inventory exceeds the supported size')
    hooks.push(...codeHookCandidates(source, path, 'pi'))
    } catch { failed(path,['hook']) }
  }
  const configuredSkills = !options.category||options.category==='skill'?paths('skills'):[]
  const configuredExtensions = readExtensions?paths('extensions'):[]
  const field = (name: string) => typeof settings[name] === 'string' ? settings[name] as string : undefined
  return { ...(options.category ? { category: options.category } : {}),readState, diagnostics, configRoot: root, readAt: new Date().toISOString(), settingsPath, settingsPresent: settingsReadable ? content !== undefined : undefined, customModelsPath,...(readModels?{customModelsPresent:modelsReadable?modelContent!==undefined:undefined}:{}),
    ...(field('theme') ? { theme: field('theme') } : {}), ...(field('defaultProvider') ? { defaultProvider: field('defaultProvider') } : {}), ...(field('defaultModel') ? { defaultModel: field('defaultModel') } : {}),
    models, hooks, extensionFiles, configuredSkills, configuredExtensions, skillDirectories: [join(root, 'skills'), join(home, '.agents', 'skills')] }
}
