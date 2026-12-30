// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { toolProcessEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { createHash } from 'node:crypto'
import { skillPathStamp as pathStamp, skillsDirectoryStamp } from './skill-inventory-stamp.js'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { userSharedAgentsRoot } from './builtin-skill-install.js'
import type { ChrysInstallation } from './discovery.js'
import { supportsVerifiedWorkVersion, usesWorkdirSettingsApi } from './version.js'

const execute = promisify(execFile)
const SKILL_CATALOG_CACHE_TTL_MS = 120_000
const skillCatalogCache = new Map<string, { at: number; value?: Record<string, unknown>; roots: string[]; stamp?: string }>()
const skillCatalogInFlight = new Map<string, { run: Promise<Record<string, unknown>>; signal?: AbortSignal }>()

export function skillDiscoveryProbe(version: string, allowWarnings = false): string {
  const { settings, skills } = usesWorkdirSettingsApi(version)
    ? { settings: 'workdir', skills: 'workdir_skills_enabled' }
    : { settings: 'project_root', skills: 'project_skills_enabled' }
  return `import asyncio,dataclasses,importlib.util,json,sys
from pathlib import Path
from chrys import __version__
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import get_platform
from chrys.service.profiles.agents.loader import load_profile_from_yaml
from chrys.service.skills.adapter import create_skills_provider
if __version__ != sys.argv[4]: raise RuntimeError('runtime version changed')
if get_platform().config_dir.resolve() != Path(sys.argv[3]).resolve(): raise RuntimeError('configuration root changed')
if importlib.util.find_spec('chrys.foundation.config.env_layers') is not None:
 from chrys.foundation.config.env_layers import freeze_process_env,inject_bootstrap_dotenv
 from chrys.foundation.config.env_file import config_env_path
 freeze_process_env()
 inject_bootstrap_dotenv([Path.cwd()/'.env',config_env_path()],override=True)
else:
 from chrys.foundation.config.process_env import freeze_process_env
 freeze_process_env()
settings=load_settings(${settings}=Path.cwd())
profile=load_profile_from_yaml(Path(sys.argv[1]))
runtime=SessionEnvironment.capture()
if profile.name != sys.argv[2]: raise RuntimeError('role identity changed')
async def main():
 provider,warnings=await create_skills_provider(profile.skills,runtime=runtime,${skills}=settings.settings.${skills})
 if provider is None${allowWarnings ? '' : ' or warnings'}: raise RuntimeError('skill discovery failed: '+str(warnings))
 result={'skillSources':provider.skill_sources(),'skillDetails':[dataclasses.asdict(item) for item in provider.skill_details()],'warnings':[dataclasses.asdict(item) for item in warnings]}
 from chrys.service.skills.adapter import _collect_skill_paths
 result['discoveryRoots']=_collect_skill_paths(profile.skills,runtime,${skills}=settings.settings.${skills})
 result['skillsEnabled']=settings.settings.${skills}
 print(json.dumps(result))
asyncio.run(main())`
}

export function skillDiscoveryFailure(error: unknown): Error {
  const stderr = (error as { stderr?: unknown } | undefined)?.stderr
  const detail = typeof stderr === 'string' ? stderr.trim().slice(-1_500) : ''
  return new Error(`iCode read-only Skill discovery failed; no native session was created${detail ? `\n${detail}` : ''}`)
}

export async function readonlyNativeSkillCatalog(dataDir: string, installation: ChrysInstallation, cwd: string, role: { name: string; content: string }, options: { allowWarnings?: boolean; fresh?: boolean; signal?: AbortSignal } = {}) {
  options.signal?.throwIfAborted()
  const python = installation.paths.python, config = installation.paths.config
  if (!supportsVerifiedWorkVersion(installation.version) || !installation.environment || python?.confidence !== 'verified' || !python.path || config?.confidence !== 'verified' || !config.path || !isAbsolute(cwd) || !role.name || role.name.length > 128 || /[\\/\0]/.test(role.name) || ['.', '..'].includes(role.name) || Buffer.byteLength(role.content) > 256_000) throw new Error('Selected iCode has no verified read-only Skill discovery capability')
  const configRoot = await realpath(config.path)
  const sharedSkillsDir = join(userSharedAgentsRoot(installation.environment), 'skills')
  const roleSha = createHash('sha256').update(role.content).digest('hex')
  const key = JSON.stringify([installation.entry, installation.target, installation.version, installation.runtimeBindingDigest ?? '', python.path, configRoot, cwd, role.name, roleSha, createHash('sha256').update(JSON.stringify(installation.environment)).digest('hex'), !!options.allowWarnings])
  const cached = skillCatalogCache.get(key)
  const normalizeRootKey = (dir: string) => {
    const resolved = resolve(dir)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const deduplicateRoots = (candidates: readonly string[]) => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const candidate of candidates) {
      const normalized = normalizeRootKey(candidate)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      out.push(candidate)
    }
    return { roots: out, keys: seen }
  }
  const { roots, keys: preScannedRootKeys } = deduplicateRoots([
    sharedSkillsDir,
    join(configRoot, 'skills'),
    join(cwd, '.agents', 'skills'),
    join(cwd, '.chrys', 'skills'),
    ...cached?.roots ?? [],
  ])
  const stamp = async () => JSON.stringify(await Promise.all([
    pathStamp(python.path!), pathStamp(join(configRoot, 'settings.yaml')), pathStamp(join(cwd, '.chrys', 'settings.yaml')),
    ...roots.map(root => skillsDirectoryStamp(root, options.signal)),
  ]))
  const before = await stamp()
  options.signal?.throwIfAborted()
  const flightKey = JSON.stringify([key, before])
  if (!options.fresh && cached?.value && cached.stamp === before && Date.now() - cached.at < SKILL_CATALOG_CACHE_TTL_MS) return structuredClone(cached.value)
  const pending = skillCatalogInFlight.get(flightKey)
  if (pending && !options.fresh && pending.signal === options.signal) return structuredClone(await pending.run)
  const run: Promise<Record<string, unknown>> = Promise.resolve().then(async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const root = await mkdtemp(join(dataDir, 'skill-catalog-')), file = join(root, `${role.name}.yaml`)
    try {
      await writeFile(file, role.content, { flag: 'wx', mode: 0o600 })
      let stdout: string
      try { ({ stdout } = await execute(python.path!, ['-I', '-B', '-c', skillDiscoveryProbe(installation.version!, options.allowWarnings), file, role.name, configRoot, installation.version!], { cwd, env: { ...toolProcessEnvironment(), ...installation.environment }, signal: options.signal, timeout: 30_000, maxBuffer: 2_000_000, windowsHide: true })) }
      catch (error) { options.signal?.throwIfAborted(); throw skillDiscoveryFailure(error) }
      let reply: unknown
      try { reply = JSON.parse(stdout) } catch { throw new Error('Invalid native Skill discovery response') }
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error('Invalid native Skill discovery response')
      const record: Record<string, unknown> = { ...reply as Record<string, unknown>, readAt: new Date().toISOString() }
      if (skillCatalogCache.size >= 32) skillCatalogCache.clear()
      const nativeRoots = record.discoveryRoots
      if (nativeRoots !== undefined && (!Array.isArray(nativeRoots) || !nativeRoots.every(root => typeof root === 'string' && isAbsolute(root)))) throw new Error('Invalid native Skill discovery roots')
      const { roots: observed } = deduplicateRoots([...roots, ...(nativeRoots as string[] | undefined) ?? []])
      const stable = observed.every(root => preScannedRootKeys.has(normalizeRootKey(root))) && before === await stamp()
      options.signal?.throwIfAborted()
      if (skillCatalogInFlight.get(flightKey)?.run === run) skillCatalogCache.set(key, { at: Date.now(), roots: observed, ...(stable && nativeRoots ? { stamp: before, value: structuredClone(record) } : {}) })
      return record
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  skillCatalogInFlight.set(flightKey, { run, signal: options.signal })
  try { return structuredClone(await run) } finally { if (skillCatalogInFlight.get(flightKey)?.run === run) skillCatalogInFlight.delete(flightKey) }
}
