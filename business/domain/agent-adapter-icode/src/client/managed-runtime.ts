// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { acquireFileLock, windowsSystemRoot } from '@icode-teams/plugin-sdk/node/file-lock'
import type { ChrysRuntimeBindingInput } from '../shared/chrys.js'
import { materializeChrysRoot } from './runtime.js'
import { runtimeContextDigest, launchEnvironmentDigest } from '@icode-teams/plugin-sdk/node/local-terminal'

type Runner = (command: string, args: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv; cwd?: string; maxOutputBytes?: number; rejectTruncated?: boolean }) => Promise<{ code: number; output: string }>
interface FilePin { path: string; sha256: string; size: number; target: string; mode: number }
interface Binding {
  schemaVersion: 1; revision: number; operationId: string; requestDigest: string; owner: string
  root: string; entry: string; interpreter: string; runtimeDirectory: string; configRoot: string; sessionRoot: string; version: string
  launcher: FilePin; launcherArtifact: FilePin; runtimeArtifact: FilePin; tree: FilePin[]
}
export interface ManagedRuntimeInspection {
  entry: string; target: string; version: string; configRoot: string; sessionRoot: string; interpreter: string; prefix: string
  bindingDigest: string; revision: number; environment: Record<string, string>
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const filename = (dataDir: string, entry: string) => join(dataDir, 'managed-runtimes', `${digest(resolve(entry))}.json`)
const inside = (root: string, path: string) => { const part = relative(root, path); return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part) }
const version = (value: unknown): value is string => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const fileCache = new Map<string, { identity: string; pin: FilePin }>()
let windowsOwner: Promise<string> | undefined
const nativeInspections = new Map<string, Promise<unknown>>()
async function currentOwner(): Promise<string> {
  if (process.platform !== 'win32') return String(process.getuid!())
  return windowsOwner ??= promisify(execFile)(join(windowsSystemRoot(), 'System32/whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 4096 }).then(({ stdout }) => {
    const owner = /^"(?:""|[^"])*","(S-1-[0-9-]+)"\s*$/.exec(stdout.trim())?.[1]
    if (!owner) throw new Error('Managed runtime owner identity is unavailable')
    return owner
  }).catch(error => { windowsOwner = undefined; throw error })
}
async function owned(path: string) {
  const info = await lstat(path)
  if (process.platform !== 'win32' && String(info.uid) !== await currentOwner()) throw new Error('Managed runtime belongs to another system user')
  return info
}
async function pin(root: string, path: string): Promise<FilePin> {
  if (!isAbsolute(path) || !inside(root, path)) throw new Error('Managed runtime file is outside its bound root')
  await owned(path)
  const target = await realpath(path)
  if (!inside(root, target)) throw new Error('Managed runtime link escapes its bound root')
  const before = await stat(target, { bigint: true })
  if (!before.isFile() || before.size > 512n * 1024n * 1024n) throw new Error('Invalid managed runtime file')
  if (process.platform !== 'win32' && String(before.uid) !== await currentOwner()) throw new Error('Managed runtime target belongs to another system user')
  const identity = [target, before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs, before.mode].join(':')
  const previous = fileCache.get(path)
  if (previous?.identity === identity) return previous.pin
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(target)) hash.update(chunk)
  const after = await stat(target, { bigint: true })
  if (identity !== [target, after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs, after.mode].join(':') || await realpath(path) !== target) throw new Error('Managed runtime changed during verification')
  const value = { path, target, size: Number(before.size), mode: Number(before.mode) & 0o777, sha256: hash.digest('hex') }
  if (fileCache.size >= 100000) fileCache.clear()
  fileCache.set(path, { identity, pin: value })
  return value
}
async function snapshot(root: string): Promise<FilePin[]> {
  const paths: string[] = [], pending = [root]
  let directoriesSeen = 0
  while (pending.length) {
    const directories = pending.splice(0, 32)
    directoriesSeen += directories.length
    if (directoriesSeen > 10000) throw new Error('Managed runtime directory inventory exceeds capacity')
    await Promise.all(directories.map(async directory => {
      if (!(await owned(directory)).isDirectory() || await realpath(directory) !== directory) throw new Error('Managed runtime directory must be canonical')
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) pending.push(path)
        else paths.push(path)
        if (paths.length + pending.length > 50000) throw new Error('Managed runtime exceeds binding capacity')
      }
    }))
  }
  const files: FilePin[] = []
  let bytes = 0
  for (let offset = 0; offset < paths.length; offset += 32) {
    const group = await Promise.all(paths.slice(offset, offset + 32).map(path => pin(root, path)))
    files.push(...group)
    bytes += group.reduce((total, file) => total + file.size, 0)
    if (bytes > 4 * 1024 ** 3) throw new Error('Managed runtime exceeds binding capacity')
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

const environment = (binding: Pick<Binding, 'root' | 'sessionRoot'>, base: Record<string, string>): Record<string, string> => ({
  ...base, PYTHONDONTWRITEBYTECODE: '1', CHRYS_SESSION_ROOT_DIR: binding.sessionRoot,
  PYTHONPATH: '', PYTHONHOME: '', LD_PRELOAD: '', DYLD_INSERT_LIBRARIES: '',
})
const inspection = `import json,sys,os,hashlib,zipfile,sysconfig
from chrys.orchestration.startup import bootstrap_runtime
from chrys.foundation.platform import get_platform
from chrys.foundation.config.settings import resolve_session_root_dir
import chrys
bootstrap_runtime(dotenv_override=True,configure_stdio=False,setup_telemetry=False)
wheel=sys.argv[1]
if wheel:
    site=sysconfig.get_path('purelib')
    with zipfile.ZipFile(wheel) as archive:
        members=[n for n in archive.namelist() if not n.endswith('/') and (n.startswith('chrys/') or n.endswith('.dist-info/METADATA'))]
        if sum(archive.getinfo(n).file_size for n in members)>512*1024*1024 or any(archive.getinfo(n).file_size>64*1024*1024 for n in members): raise RuntimeError('native wheel exceeds verification capacity')
        if not members or len(members)>20000: raise RuntimeError('invalid native wheel inventory')
        for name in members:
            if name.startswith('/') or '..' in name.split('/'): raise RuntimeError('unsafe native wheel path')
            path=os.path.join(site,*name.split('/'))
            if not os.path.isfile(path) or hashlib.sha256(open(path,'rb').read()).digest()!=hashlib.sha256(archive.read(name)).digest(): raise RuntimeError('installed native package differs from its wheel')
if os.path.realpath(chrys.__file__)!=os.path.realpath(os.path.join(sysconfig.get_path('purelib'),'chrys','__init__.py')): raise RuntimeError('native package is shadowed outside its bound distribution')
p=get_platform()
print(json.dumps({'version':chrys.__version__,'python':sys.executable,'prefix':sys.prefix,'config':str(p.config_dir),'sessionRoot':str(resolve_session_root_dir(create=False))}))`
async function nativeInfo(binding: Binding, base: Record<string, string>, run: Runner, wheel: boolean) {
  const result = await run(binding.interpreter, ['-I', '-B', '-c', inspection, wheel ? binding.runtimeArtifact.path : ''], { cwd: binding.root, env: environment(binding, base), timeoutMs: 10000, maxOutputBytes: 65536, rejectTruncated: true })
  if (result.code !== 0) throw new Error(`Bound runtime inspection failed (${result.code})`)
  const value = JSON.parse(result.output.trim()) as Record<string, unknown>
  if (!value || Object.keys(value).sort().join(',') !== 'config,prefix,python,sessionRoot,version' || !version(value.version)
    || !['python', 'prefix', 'config', 'sessionRoot'].every(key => typeof value[key] === 'string' && isAbsolute(value[key] as string))) throw new Error('Invalid bound runtime response')
  if (value.version !== binding.version || await realpath(value.python as string) !== await realpath(binding.interpreter)
    || await realpath(value.prefix as string) !== binding.runtimeDirectory || await realpath(value.config as string) !== binding.configRoot
    || await realpath(value.sessionRoot as string) !== binding.sessionRoot) throw new Error('Bound runtime version or directory identity changed')
  return value
}
function checked(raw: unknown): Binding {
  const v = raw as Binding
  if (!v || Object.keys(v).sort().join(',') !== ['schemaVersion','revision','operationId','requestDigest','owner','root','entry','interpreter','runtimeDirectory','configRoot','sessionRoot','version','launcher','launcherArtifact','runtimeArtifact','tree'].sort().join(',') || v.schemaVersion !== 1 || !Number.isSafeInteger(v.revision) || v.revision < 1 || !sha(v.requestDigest) || !version(v.version)
    || typeof v.operationId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(v.operationId) || typeof v.owner !== 'string'
    || !['root', 'entry', 'interpreter', 'runtimeDirectory', 'configRoot', 'sessionRoot'].every(key => typeof v[key as keyof Binding] === 'string' && isAbsolute(v[key as keyof Binding] as string))
    || !Array.isArray(v.tree) || !v.tree.length || v.tree.length > 50000) throw new Error('Invalid managed runtime binding; explicit owner rebind is required')
  for (const item of [v.launcher, v.launcherArtifact, v.runtimeArtifact, ...v.tree]) if (!item || Object.keys(item).sort().join(',') !== 'mode,path,sha256,size,target' || !isAbsolute(item.path) || !isAbsolute(item.target) || !sha(item.sha256) || !Number.isSafeInteger(item.size) || item.size < 0 || !Number.isSafeInteger(item.mode) || item.mode < 0 || item.mode > 0o777) throw new Error('Invalid managed runtime file pin')
  return v
}
async function readBinding(dataDir: string, entry: string): Promise<Binding | undefined> {
  const path = filename(dataDir, entry)
  let info
  try { info = await owned(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error('Invalid managed runtime binding file')
  const handle = await open(path, 'r')
  try {
    const before = await handle.stat()
    if (before.ino !== info.ino || before.dev !== info.dev || before.size !== info.size) throw new Error('Managed runtime binding changed while opening')
    const buffer = Buffer.alloc(before.size + 1)
    let size = 0
    while (size < buffer.length) { const result = await handle.read(buffer, size, buffer.length - size, size); if (!result.bytesRead) break; size += result.bytesRead }
    const after = await handle.stat()
    const current = await lstat(path)
    if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || !current.isFile() || current.ino !== before.ino || current.dev !== before.dev) throw new Error('Managed runtime binding changed while reading')
    return checked(JSON.parse(buffer.subarray(0, size).toString('utf8')))
  } finally { await handle.close() }
}
async function verifyContext(binding: Binding, root: string) {
  if (binding.owner !== await currentOwner()) throw new Error('Managed runtime binding belongs to another system user')
  if (binding.root !== root || await realpath(root) !== root || !(await owned(root)).isDirectory()) throw new Error('Managed runtime belongs to another root')
  for (const path of [binding.runtimeDirectory, binding.configRoot, binding.sessionRoot]) if (!inside(root, path) || await realpath(path) !== path || !(await owned(path)).isDirectory()) throw new Error('Managed runtime data directory changed')
  if (binding.entry !== join(root, 'bin', process.platform === 'win32' ? 'icode.exe' : 'icode') || binding.runtimeDirectory !== join(root, 'runtime', 'python') || !inside(binding.runtimeDirectory, binding.interpreter)) throw new Error('Managed runtime entry or interpreter is outside its installation')
  for (const path of [binding.entry, binding.interpreter]) {
    await owned(path)
    const target = await realpath(path), info = await stat(target)
    if (!info.isFile() || !inside(root, target)) throw new Error('Managed runtime executable is outside its installation')
    const expected = path === binding.entry ? binding.launcher : binding.tree.find(file => file.path === path)
    if (!expected || expected.target !== target) throw new Error('Managed runtime executable target changed')
    await owned(target)
    await access(target, process.platform === 'win32' ? 0 : 1)
  }
}
async function verify(binding: Binding, root: string) {
  await verifyContext(binding, root)
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  for (const expected of [binding.launcher, binding.launcherArtifact, binding.runtimeArtifact]) if (!same(await pin(root, expected.path), expected)) throw new Error('Managed runtime launcher or artifact changed; explicit rebind is required')
  if (!same(await snapshot(binding.runtimeDirectory), binding.tree)) throw new Error('Managed runtime files changed; explicit rebind is required')
}
function contextDigest(binding: Binding, base: Record<string, string>) {
  return runtimeContextDigest({ adapterId: 'chrys', kind: 'managed-runtime', entry: binding.entry, target: binding.launcher.target,
    version: binding.version, configRoot: binding.configRoot, sessionRoot: binding.sessionRoot, interpreter: binding.interpreter,
    runtimeRoot: binding.runtimeDirectory, revision: binding.revision, environment: environment(binding, base) })
}
export async function inspectManagedRuntime(dataDir: string, entry: string, root: string | undefined, required: boolean, base: Record<string, string>, run: Runner): Promise<ManagedRuntimeInspection | undefined> {
  const binding = await readBinding(dataDir, entry)
  if (!binding) { if (required) throw new Error('Selected managed runtime binding is missing; explicit owner rebind is required'); return undefined }
  if (!root || binding.entry !== resolve(entry)) throw new Error('Managed runtime installation root or entry changed')
  await verifyContext(binding, resolve(root))
  const bindingDigest = contextDigest(binding, base)
  const key = JSON.stringify([dataDir, bindingDigest, launchEnvironmentDigest(base)])
  let pending = nativeInspections.get(key)
  if (!pending) {
    pending = nativeInfo(binding, base, run, false).finally(() => { if (nativeInspections.get(key) === pending) nativeInspections.delete(key) })
    nativeInspections.set(key, pending)
  }
  await pending
  await verifyContext(binding, resolve(root))
  const current = await readBinding(dataDir, entry)
  if (!current || contextDigest(current, base) !== bindingDigest || current.owner !== binding.owner) throw new Error('Managed runtime binding changed during inspection')
  await verifyContext(current, resolve(root))
  return { entry: binding.entry, target: binding.launcher.target, version: binding.version, configRoot: binding.configRoot, sessionRoot: binding.sessionRoot, interpreter: binding.interpreter, prefix: binding.runtimeDirectory, bindingDigest, revision: binding.revision, environment: environment(binding, base) }
}
export async function bindManagedRuntime(dataDir: string, expectedRoot: string | undefined, input: ChrysRuntimeBindingInput, base: Record<string, string>, run: Runner) {
  const keys = ['operationId', 'expectedRevision', 'root', 'entry', 'interpreter', 'runtimeDirectory', 'configRoot', 'sessionRoot', 'version', 'launcherArtifact', 'runtimeArtifact']
  if (!input || Object.keys(input).sort().join(',') !== keys.sort().join(',') || [input.launcherArtifact, input.runtimeArtifact].some(value => !value || Object.keys(value).sort().join(',') !== 'path,sha256' || typeof value.path !== 'string')) throw new Error('Invalid managed runtime binding fields')
  if (!expectedRoot || input.root !== resolve(expectedRoot) || !version(input.version) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
    || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(input.operationId) || !sha(input.launcherArtifact?.sha256) || !sha(input.runtimeArtifact?.sha256)) throw new Error('Invalid explicit managed runtime binding')
  const root = await realpath(input.root)
  if (root !== input.root || !(await owned(root)).isDirectory()) throw new Error('Managed runtime root must be canonical and owned')
  const entry = join(root, 'bin', process.platform === 'win32' ? 'icode.exe' : 'icode')
  if (input.entry !== entry || input.runtimeDirectory !== join(root, 'runtime', 'python') || !inside(root, input.runtimeDirectory) || !inside(input.runtimeDirectory, input.interpreter)
    || ![input.configRoot, input.sessionRoot].every(path => isAbsolute(path) && inside(root, path))) throw new Error('Managed runtime paths escape the explicit isolated root')
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const unlock = await acquireFileLock(join(dataDir, 'managed-runtime.lock'))
  try {
    const previous = await readBinding(dataDir, entry)
    const requestDigest = digest(JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)))))
    if (previous?.operationId === input.operationId) {
      if (previous.requestDigest !== requestDigest) throw new Error('Managed runtime operation identity has different input')
      await verify(previous, root); await nativeInfo(previous, base, run, true)
      return { revision: previous.revision, bindingDigest: contextDigest(previous, base) }
    }
    if ((previous?.revision ?? 0) !== input.expectedRevision) throw new Error('Managed runtime binding revision changed')
    const launcher = await pin(root, entry), launcherArtifact = await pin(root, input.launcherArtifact.path), runtimeArtifact = await pin(root, input.runtimeArtifact.path)
    if (process.platform !== 'win32' && (!(launcher.mode & 0o111) || !((await stat(input.interpreter)).mode & 0o111))) throw new Error('Managed runtime launcher and interpreter must be executable')
    if (launcherArtifact.path === entry || launcher.sha256 !== launcherArtifact.sha256 || launcherArtifact.sha256 !== input.launcherArtifact.sha256 || runtimeArtifact.sha256 !== input.runtimeArtifact.sha256) throw new Error('Managed runtime artifact source does not match its declared bytes')
    const binding: Binding = { schemaVersion: 1, revision: input.expectedRevision + 1, operationId: input.operationId, requestDigest, owner: await currentOwner(),
      root, entry, interpreter: input.interpreter, runtimeDirectory: input.runtimeDirectory, configRoot: input.configRoot, sessionRoot: input.sessionRoot, version: input.version,
      launcher, launcherArtifact, runtimeArtifact, tree: await snapshot(input.runtimeDirectory) }
    await verify(binding, root)
    await nativeInfo(binding, base, run, true)
    await materializeChrysRoot(binding.root)
    const launched = await run(binding.entry, ['--version'], { cwd: root, env: environment(binding, base), timeoutMs: 10000, maxOutputBytes: 4096, rejectTruncated: true })
    if (launched.code !== 0 || launched.output.trim() !== binding.version) throw new Error('Bound launcher and interpreter versions differ')
    await verify(binding, root)
    const file = filename(dataDir, entry), temporary = `${file}.${randomUUID()}.tmp`
    await mkdir(join(dataDir, 'managed-runtimes'), { recursive: true, mode: 0o700 })
    try { await writeFile(temporary, JSON.stringify(binding), { flag: 'wx', mode: 0o600, flush: true }); await rename(temporary, file) }
    finally { await rm(temporary, { force: true }) }
    return { revision: binding.revision, bindingDigest: contextDigest(binding, base) }
  } finally { await unlock() }
}
