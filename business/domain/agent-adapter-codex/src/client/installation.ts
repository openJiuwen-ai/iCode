// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { toolProcessEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { execFile } from 'node:child_process'
import { access, lstat, realpath, stat, readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, delimiter, extname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path'
import { promisify } from 'node:util'
import { createRequire as createPackageRequire } from 'node:module'
import { verifyCodexAppServer } from './verify.js'
import { linuxCliSearchDirectories, resolveCliEntry } from '@icode-teams/plugin-sdk/node/local-terminal'
import { resolveClientEnvironment } from '@icode-teams/plugin-sdk/node/process-environment'
import { darwinCliSearchDirectories, resolveCodexProcessEnvironment } from './process-env.js'
import { windowsCodexPackages } from './windows-installation.js'
import { configurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { launchContextDigest, launchPathIdentity } from '@icode-teams/plugin-sdk/node/local-terminal'
export type { CodexKind, CodexCandidate, CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import type { CodexKind, CodexCandidate, CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

const execute = promisify(execFile)
const configurationInspections=new Map<string,Promise<{entry:string;target:string;version:string;configRoot:string}>>()

const cliName = process.platform === 'win32' ? 'codex.exe' : 'codex'
export const configRoot = () => {const configured=toolProcessEnvironment().CODEX_HOME;if(configured!==undefined&&(!configured||!isAbsolute(configured)))throw new Error('CODEX_HOME 必须是非空绝对路径');return resolve(configured??join(homedir(),'.codex'))}

export async function resolveCodexNpmEngine(entry: string,host:{platform?:NodeJS.Platform;arch?:string}={}): Promise<string> {
  const architecture=host.arch??process.arch
  if ((host.platform??process.platform) !== 'win32' || !/codex\.(cmd|ps1)$/i.test(basename(entry))) return entry
  const root = join(dirname(entry), 'node_modules', '@openai', 'codex')
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const shim = await readFile(entry, 'utf8')
  if (pkg.name !== '@openai/codex' || pkg.bin?.codex !== 'bin/codex.js' || !/node_modules[\\/]+@openai[\\/]+codex[\\/]+bin[\\/]+codex\.js/.test(shim)) throw new Error('Codex npm 入口身份未通过核验')
  if (!(await stat(join(root,'bin','codex.js'))).isFile()) throw new Error('Codex npm 启动脚本损坏')
  const platform = `codex-win32-${architecture}`
  if (pkg.optionalDependencies?.['@openai/'+platform] !== `npm:@openai/codex@${pkg.version}-win32-${architecture}`) throw new Error('Codex npm 平台依赖声明无效')
  const native = dirname(createPackageRequire(join(root, 'package.json')).resolve('@openai/'+platform+'/package.json'))
  const nativePackage = JSON.parse(await readFile(join(native, 'package.json'), 'utf8'))
  if (nativePackage.name !== '@openai/codex' || nativePackage.version!==`${pkg.version}-win32-${architecture}` || pkg.optionalDependencies?.['@openai/'+platform]!==`npm:@openai/codex@${nativePackage.version}` || !Array.isArray(nativePackage.os) || !nativePackage.os.includes('win32') || !Array.isArray(nativePackage.cpu) || !nativePackage.cpu.includes(architecture)) throw new Error('Codex npm 引擎包身份无效')
  const vendors = await readdir(join(native, 'vendor'))
  const triple = architecture === 'arm64' ? 'aarch64-pc-windows-msvc' : architecture === 'x64' ? 'x86_64-pc-windows-msvc' : undefined
  if (!triple || !vendors.includes(triple)) throw new Error('Codex npm 引擎架构不受支持')
  const engine = join(native, 'vendor', triple, 'bin', 'codex.exe')
  if (!(await stat(engine)).isFile()) throw new Error('Codex npm 引擎损坏')
  return await realpath(engine)
}

export function darwinAppBundledCliEntries(appTarget: string): string[] {
  return [
    join(appTarget, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
    join(appTarget, 'Contents', 'Resources', 'codex'),
  ]
}

async function linkedAppEngine(entries: string | readonly string[], deadlineMs?: number) {
  const candidates = typeof entries === 'string' ? [entries] : entries
  for (const entry of candidates) {
    try {
      await lstat(entry)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const checked = await inspectCodexConfiguration(entry, deadlineMs)
    return {
      engine: { entry: checked.entry, target: checked.target, version: checked.version },
      configRoot: checked.configRoot,
      configurationBinding: {
        state: 'teams-only' as const,
        reason: '此目录用于 Teams 启动的关联引擎；原生 App 的实际 CODEX_HOME 与已有聊天加载状态尚未确认',
      },
    }
  }
  return { capabilityLimit: 'App 内置 CLI 未安装；配置与 Teams 会话能力不可用' }
}

export function expandCodexOverrideEntries(overrideCommand: string, platform: NodeJS.Platform = process.platform): string[] {
  const pathApi = platform === 'win32' ? win32 : posix
  const resolved = platform === process.platform ? resolve(overrideCommand) : pathApi.resolve(overrideCommand)
  const extension = platform === process.platform ? extname(resolved) : pathApi.extname(resolved)
  return platform === 'win32' && !extension
    ? [`${resolved}.exe`, `${resolved}.cmd`, resolved]
    : [resolved]
}

export async function discoverCodex(extraEntries: Array<Pick<CodexCandidate, 'kind' | 'entry'>> = []): Promise<CodexCandidate[]> {
    const environment = await resolveClientEnvironment({ inherited: toolProcessEnvironment() })
    const overrideCommand = (
      process.platform === 'win32'
        ? Object.entries(environment).find(([key]) => key.toUpperCase() === 'ICODE_CODEX_COMMAND')?.[1]
        : environment.ICODE_CODEX_COMMAND
    )?.trim()
    const overrideEntries: string[] = []
    if (overrideCommand) {
      if (overrideCommand.includes('\0')) throw new Error('ICODE_CODEX_COMMAND is invalid')
      if (isAbsolute(overrideCommand)) {
        overrideEntries.push(...expandCodexOverrideEntries(overrideCommand))
      } else if (overrideCommand.includes(sep) || (process.platform === 'win32' && overrideCommand.includes('/'))) {
        throw new Error('ICODE_CODEX_COMMAND path must be absolute')
      } else {
        try {
          overrideEntries.push(await resolveCliEntry(overrideCommand, environment))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    const desktopCli = process.platform === 'darwin' ? [
      '/Applications/ChatGPT.app',
      '/Applications/Codex.app',
      join(homedir(), 'Applications', 'ChatGPT.app'),
      join(homedir(), 'Applications', 'Codex.app'),
    ].flatMap(darwinAppBundledCliEntries) : []
    const entries = overrideCommand
      ? [...overrideEntries]
      : process.platform === 'win32'
        ? (environment.PATH ?? '').split(delimiter).filter(Boolean).flatMap(dir => [join(dir, cliName), join(dir, 'codex.cmd')])
        : process.platform === 'linux'
          ? (await linuxCliSearchDirectories(environment)).map(dir => join(dir, cliName))
          : [...(await darwinCliSearchDirectories(environment)).map(dir => join(dir, cliName)), ...desktopCli]
    entries.push(...extraEntries.filter(item => item.kind === 'cli').map(item => item.entry))
    const apps = overrideCommand
      ? []
      : process.platform === 'darwin'
        ? ['/Applications/ChatGPT.app', join(homedir(), 'Applications', 'ChatGPT.app'), '/Applications/Codex.app', join(homedir(), 'Applications', 'Codex.app')]
        : process.platform === 'win32' ? (await windowsCodexPackages()).map(item => item.entry) : []
    apps.push(...extraEntries.filter(item => item.kind === 'app').map(item => item.entry))
    const candidates: CodexCandidate[] = []
    const seen = new Set<string>()
    for (const [kind, values] of [['cli', entries], ['app', apps]] as const) {
      for (const entry of values) {
        try { await lstat(entry) } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        const actual=kind==='cli'?await resolveCodexNpmEngine(entry):entry
        const target=await realpath(actual)
        const info = await stat(target)
        if (kind === 'cli' ? !info.isFile() : process.platform === 'win32' ? !info.isFile() : !info.isDirectory()) throw new Error(`Codex ${kind === 'cli' ? 'CLI' : 'App'} entry must be a ${kind === 'cli' || process.platform === 'win32' ? 'file' : 'directory'}`)
        const key = `${kind}:${process.platform==='win32'?target.toLowerCase():target}`
        if (seen.has(key)) continue
        seen.add(key)
        candidates.push({ kind, entry: resolve(actual), target })
      }
    }
    return candidates
  }

export async function inspectCodexConfiguration(entry: string, deadlineMs?:number, environment?: NodeJS.ProcessEnv) {
  if (!isAbsolute(entry)) throw new Error('Codex path must be absolute')
  const absolute = resolve(await resolveCodexNpmEngine(entry)), item = await lstat(absolute), target = await realpath(absolute)
  if (!item.isFile() && !item.isSymbolicLink()) throw new Error('Codex CLI entry must be a file')
  await access(target, 1)
  const env = await resolveCodexProcessEnvironment(environment)
  const root=await configurationPath(configRoot()),info=await stat(target,{bigint:true})
  const launchBinding = launchContextDigest({adapterId:'codex',entry:absolute,target,command:absolute,args:[],files:[await launchPathIdentity(absolute)],environment:env,configRoot:root})
  const key=JSON.stringify([launchBinding,String(info.ino),String(info.mtimeNs),String(info.ctimeNs),String(info.size)])
  const current=configurationInspections.get(key)
  if(current)return current
  const reading=execute(absolute, ['--version'], { env, timeout: deadlineMs===undefined?5_000:Math.max(1,Math.min(5_000,deadlineMs-Date.now())), killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 16_384 }).then(async ({stdout,stderr})=>{
    const version = `${stdout}\n${stderr}`.match(/\bcodex-cli\s+(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/)?.[1]
    if (!version) throw new Error('Codex CLI returned an unrecognized version')
    const latest = resolve(await resolveCodexNpmEngine(entry)), currentTarget = await realpath(latest)
    if (launchContextDigest({adapterId:'codex',entry:latest,target:currentTarget,command:latest,args:[],files:[await launchPathIdentity(latest)],environment:env,configRoot:await configurationPath(configRoot())}) !== launchBinding) throw new Error('Codex launch context changed during version probe')
    return {entry:absolute,target,version,configRoot:root}
  }).finally(()=>{if(configurationInspections.get(key)===reading)configurationInspections.delete(key)})
  configurationInspections.set(key,reading)
  return reading
}


export async function inspectCodex(
  kind: CodexKind,
  entry: string,
  deadlineMs = Date.now() + 25_000,
  inspectors?: {
    inspectConfiguration?: typeof inspectCodexConfiguration
    verifyAppServer?: typeof verifyCodexAppServer
  },
): Promise<Omit<CodexInstallation, 'id'>> {
    const budget=(limit=5_000)=>deadlineMs===undefined?limit:Math.max(1,Math.min(limit,deadlineMs-Date.now()))
    if (!isAbsolute(entry)) throw new Error('Codex path must be absolute')
    const absolute = resolve(entry)
    const item = await lstat(absolute)
    const target = await realpath(absolute)
    if (kind === 'cli') {
      const environment = await resolveCodexProcessEnvironment()
      const inspectConfig = inspectors?.inspectConfiguration ?? inspectCodexConfiguration
      const verifyApp = inspectors?.verifyAppServer ?? verifyCodexAppServer
      const checked=await inspectConfig(absolute,deadlineMs,environment)
      const account=await verifyApp(checked.entry,checked.configRoot,deadlineMs,environment)
      return {kind,...checked,installationIdentity:'cli:'+checked.target,configurationBinding:{state:'verified'},checkedAt:new Date().toISOString(),status:account.authenticated?'ready':'needs-auth'}
    }
    if (process.platform === 'win32') {
      if (!item.isFile() || !/\.exe$/i.test(absolute)) throw new Error('Windows App 路径必须是桌面主程序 EXE')
      const packages = await windowsCodexPackages()
      const app = packages.find(value => resolve(value.entry).toLowerCase() === target.toLowerCase())
      if (!app) throw new Error('所选 EXE 不属于已核验的 Codex 桌面应用包，或应用包结构不受支持')
      return {kind,entry:absolute,target,version:app.version,appVersion:app.version,installationIdentity:app.identity,...await linkedAppEngine(join(app.root,'app','resources','codex.exe'),deadlineMs),checkedAt:new Date().toISOString(),status:'external-app'}
    }
    if (process.platform !== 'darwin') throw new Error('当前系统不支持 Codex 桌面 App')
    if (!item.isDirectory()) throw new Error('Codex App entry must be an application directory')
    if (!['ChatGPT.app', 'Codex.app'].includes(basename(absolute))) throw new Error('Selected application is not ChatGPT.app or Codex.app')
    const info = join(target, 'Contents', 'Info.plist')
    const id = (await execute('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', info], { timeout: budget(), windowsHide: true })).stdout.trim()
    if (id !== 'com.openai.codex') throw new Error('Selected application is not the OpenAI desktop app with Codex')
    await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', absolute], { timeout: budget(20_000), windowsHide: true })
    const signature = await execute('/usr/bin/codesign', ['-dv', '--verbose=2', absolute], { timeout: budget(), windowsHide: true })
    if (!`${signature.stdout}\n${signature.stderr}`.split('\n').includes('TeamIdentifier=2DC432GLL2')) throw new Error('Selected Codex-capable App is not signed by OpenAI')
    const executable = (await execute('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', info], { timeout: budget(), windowsHide: true })).stdout.trim()
    const appExecutable = join(target, 'Contents', 'MacOS', executable)
    if (!(await stat(appExecutable)).isFile()) throw new Error('Codex App executable is missing')
    const version = (await execute('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', info], { timeout: budget(), windowsHide: true })).stdout.trim()
    return { kind, entry: absolute, target, ...(version ? { version,appVersion:version } : {}),installationIdentity:id+':'+target,...await linkedAppEngine(darwinAppBundledCliEntries(target),deadlineMs), checkedAt: new Date().toISOString(), status: 'external-app' }
  }

export async function relocateCodex(item: CodexInstallation,deadline=Date.now()+25_000): Promise<CodexInstallation> {
  if(item.kind==='app'&&process.platform==='darwin')return {id:item.id,...await inspectCodex('app',item.entry,deadline)}
  if (item.kind !== 'app' || process.platform !== 'win32' || !item.installationIdentity) return item
  const app = (await windowsCodexPackages()).find(value => value.identity === item.installationIdentity)
  if (!app) throw new Error('Codex App 已卸载；未找到原安装身份')
  return {id:item.id,...await inspectCodex('app',app.entry,deadline)}
}
