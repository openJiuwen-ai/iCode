// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { endChildStdin } from '@icode-teams/plugin-sdk/node/child-stdin'
import type { ChrysInstallation } from '../discovery.js'
import { loadChrysYaml } from '@icode-teams/internal-agent-domain/chrys-yaml'
import { agentModelProfileId } from '../../shared/chrys-agent.js'
import { supportsNativeConfigurationParser } from '../version.js'

export interface NativeParseInput { path: string; content: string; bytes?: string; kind: 'model' | 'agent' | 'settings' }
export interface NativeParseResult { value?: Record<string, unknown>; content?: string; effective?: Record<string, unknown>; agent?: { modelProfileId: string }; selectable?: boolean; nameFold?: string; field?: string; location?: string; unsupported?: boolean; identity?: { id: string; name: string }; validation?: 'local' }
export interface NativeConfigurationParser {
  parse(inputs: NativeParseInput[], signal?: AbortSignal): Promise<NativeParseResult[]>
  resolve(selector: string, models: Array<{ id: string; name: string }>, signal?: AbortSignal): Promise<string | undefined>
}
export function nativeProfileFiles(files: string[], skipHidden = false): string[] {
  const names = files.filter(name => !skipHidden || !name.startsWith('.')).sort((a, b) => {
    const x = Array.from(a), y = Array.from(b)
    for (let i = 0; i < Math.min(x.length, y.length); i++) { const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!; if (d) return d }
    return x.length - y.length
  })
  return ['yaml', 'yml'].flatMap(ext => names.filter(name => (process.platform === 'win32' ? name.toLowerCase() : name).endsWith('.' + ext)))
}

const program = String.raw`
import sys,json,logging,os,math,base64,re,yaml
from pathlib import Path
from importlib.metadata import version
logging.disable(logging.CRITICAL)
payload=json.loads(sys.stdin.buffer.read().decode('utf-8'))
installed_version=version('icode-tui')
version_match=re.match(r'^(\d+)\.(\d+)\.(\d+)',installed_version)
assert installed_version==payload['version'] and version_match is not None and tuple(int(part) for part in version_match.groups())>=(0,37,0)
assert os.path.normcase(os.path.realpath(sys.prefix))==os.path.normcase(payload['prefix'])
from chrys.service.profiles import file_scan
assert Path(file_scan.__file__).resolve().is_relative_to(Path(sys.prefix).resolve())
from chrys.service.profiles.models.loader import _parse_profile as model_parse
from chrys.service.profiles.agents.loader import _parse_profile as agent_parse
from chrys.service.profiles.models.schema import is_model_profile_selectable,ModelProfile
from dataclasses import asdict
from chrys.foundation.text.encoding import decode_bytes
def plain(value):
    if value is None or type(value) in (str,bool): return value
    if type(value) is int:
        if abs(value)>9007199254740991: raise ValueError('representation')
        return value
    if type(value) is float and math.isfinite(value): return value
    if type(value) is list: return [plain(v) for v in value]
    if type(value) is dict and all(type(k) is str for k in value): return {k:plain(v) for k,v in value.items()}
    raise ValueError('representation')
if payload.get('action')=='resolve':
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.resolver import resolve_profile_selector
    registry=ModelProfileRegistry()
    for model in payload['models']: registry.register(ModelProfile(**model))
    model=resolve_profile_selector(registry,payload['selector'])
    print(json.dumps({'key':model.id if model else None}));sys.exit()
result=[]
for item in payload['inputs']:
    try:
        text=decode_bytes(base64.b64decode(item['bytes']),errors='strict') if item.get('bytes') else item['content']
        raw=(yaml.safe_load(text) if text.strip() else None) if item['kind']=='settings' else file_scan.read_profile_mapping(text)
        if item['kind']=='settings' and raw is None: raw={}
        if not isinstance(raw,dict): raise ValueError('mapping')
        profile=model_parse(Path(item['path']),text) if item['kind']=='model' else agent_parse(Path(item['path']),text) if item['kind']=='agent' else None
    except Exception as error:
        cause=error.__cause__
        mark=getattr(cause,'problem_mark',None) or getattr(error,'problem_mark',None)
        result.append({'field':getattr(error,'field',None) or 'YAML','location':f'{mark.line+1}:{mark.column+1}' if mark else ''});continue
    try:
        row={'value':plain(raw),'content':text}
        if item['kind']=='model': row.update(effective=plain(asdict(profile)),selectable=is_model_profile_selectable(profile),nameFold=profile.name.casefold())
        if item['kind']=='agent': row['agent']={'modelProfileId':profile.model.profile_id}
        result.append(row)
    except (ValueError,RecursionError):
        # Valid native data that a JSON-based form cannot represent must not be silently changed.
        result.append({'unsupported':True,'content':text,'field':'representation','identity':{'id':profile.id,'name':profile.name} if item['kind']=='model' else None})
print(json.dumps(result,ensure_ascii=True,allow_nan=False))
`

export class NativeConfigurationParserError extends Error {}

export const localConfigurationParser: NativeConfigurationParser = {
  async parse(inputs, signal) {
    return inputs.map(input => {
      signal?.throwIfAborted()
      try {
        const content = input.bytes ? new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(input.bytes, 'base64')) : input.content
        const value = loadChrysYaml(content) ?? (input.kind === 'settings' ? {} : undefined)
        if (!value || typeof value !== 'object' || Array.isArray(value)) return { field: 'YAML' }
        return { value: value as Record<string, unknown>, content, validation: 'local' as const, ...(input.kind === 'agent' ? { agent: { modelProfileId: agentModelProfileId(value as Record<string, unknown>) } } : {}) }
      } catch { return { field: 'YAML' } }
    })
  },
  async resolve(selector, models, signal) {
    signal?.throwIfAborted()
    const id = models.find(model => model.id === selector)
    const exact = models.filter(model => model.name === selector)
    const folded = models.filter(model => model.name.toLocaleLowerCase() === selector.toLocaleLowerCase())
    return id?.id ?? (exact.length === 1 ? exact[0].id : exact.length === 0 && folded.length === 1 ? folded[0].id : undefined)
  },
}

export function availableConfigurationParser(parser: NativeConfigurationParser, report: () => void): NativeConfigurationParser {
  let unavailable = false
  const call = async <T>(native: () => Promise<T>, local: () => Promise<T>, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (unavailable) { report(); return local() }
    try { return await native() }
    catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof NativeConfigurationParserError)) throw error
      unavailable = true
      report()
      return local()
    }
  }
  return {
    parse: (inputs, signal) => call(() => parser.parse(inputs, signal), () => localConfigurationParser.parse(inputs, signal), signal),
    resolve: (selector, models, signal) => call(() => parser.resolve(selector, models, signal), () => localConfigurationParser.resolve(selector, models, signal), signal),
  }
}

export async function installationConfigurationParser(installation: Pick<ChrysInstallation, 'paths' | 'version' | 'environment'>, timeout = 20_000): Promise<NativeConfigurationParser | undefined> {
  if (!supportsNativeConfigurationParser(installation.version)) return undefined
  const { python, pyappRuntime } = installation.paths
  const invoke = async (input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    signal?.throwIfAborted()
    if (python?.confidence !== 'verified' || !python.path || pyappRuntime?.confidence !== 'verified' || !pyappRuntime.path) throw new NativeConfigurationParserError('所选 iCode 的配置解析运行时无法验证，请重新检查安装')
    let prefix: string
    try { prefix = await realpath(pyappRuntime.path) }
    catch { throw new NativeConfigurationParserError('所选 iCode 的配置解析运行时无法读取') }
    signal?.throwIfAborted()
    const payload = JSON.stringify({ ...input, prefix, version: installation.version })
    if (Buffer.byteLength(payload) > 8 * 1024 * 1024) throw new Error('iCode 配置读取总量超过支持范围')
    return await new Promise((resolve, reject) => {
      const child = execFile(python.path!, ['-I', '-B', '-c', program], { env: installation.environment, signal, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        if (signal?.aborted) { reject(signal.reason); return }
        if (error) { reject(new NativeConfigurationParserError('iCode 原生配置解析失败，请检查所选安装的运行时')); return }
        try { resolve(JSON.parse(stdout)) } catch { reject(new NativeConfigurationParserError('iCode 原生配置解析结果无效')) }
      })
      endChildStdin(child.stdin, payload, { onError: () => { child.kill() } })
    })
  }
  return {
    async parse(inputs, signal) {
      signal?.throwIfAborted()
      if (!inputs.length) return []
      const result = await invoke({ inputs }, signal)
      if (!Array.isArray(result) || result.length !== inputs.length || result.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new NativeConfigurationParserError('iCode 原生配置解析结果不匹配')
      return result as NativeParseResult[]
    },
    async resolve(selector, models, signal) {
      const result = await invoke({ action: 'resolve', selector, models }, signal) as { key?: unknown }
      if (!result || result.key !== null && typeof result.key !== 'string') throw new NativeConfigurationParserError('iCode 模型选择结果无效')
      return typeof result.key === 'string' ? result.key : undefined
    },
  }
}
