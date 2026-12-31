// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { checkedManifest, type EngineManifest } from '../contract.js'
import { execute, type ExecuteOptions, type ExecuteResult } from './process.js'
import { removeTemporaryOrReport } from './script-save.js'
import { resolvePlatformConfigDir } from './sessions.js'

export const PREVIEW_TIMEOUT_MS = 3_000
const PREVIEW_DIR = 'preview'
const LOADER_FILE = 'load-manifest.py'
const RECORD_SESSION_SCAN = 256
const RECORD_RUN_SCAN = 8

export const LOADER_SOURCE = `# icode-teams workflow-designer preview loader v2
"""Load one workflow file the way a run would and print its manifest as one JSON line.

Mirrors the engine's own load step (worker_host._entry_module + _exec_entry): the file's
top-level code runs as the module MODULE_NAME, registered in sys.modules before it runs,
and the manifest is read off the module-level workflow binding the SDK built.
No node runs, nothing is confirmed.
"""
import json
import os
import sys
import types

# The module name the engine gives a workflow script (worker_host.py's MODULE_NAME): this is the
# __name__ the script sees while it runs, so a script's "if __name__ == '__main__':" block does NOT
# execute, while "if __name__ == '__chrys_workflow__':" does. Get it wrong and the preview runs a
# different set of top-level statements than a real run would (in both directions).
MODULE_NAME = "__chrys_workflow__"

_REAL_STDOUT = os.dup(1)


def emit(payload):
    data = json.dumps(payload, ensure_ascii=True) + "\\n"
    os.write(_REAL_STDOUT, data.encode("ascii", "backslashreplace"))


def give_up(code, message, line=None, column=None):
    emit({"ok": False, "code": code, "message": message, "line": line, "column": column})
    sys.exit(0)


def site_of(error, script_path):
    line = None
    traceback = error.__traceback__
    while traceback is not None:
        if traceback.tb_frame.f_code.co_filename == script_path:
            line = traceback.tb_lineno
        traceback = traceback.tb_next
    return line


def main():
    sdk_dir, script_path = sys.argv[1], sys.argv[2]
    sys.path.insert(0, sdk_dir)
    sys.path.insert(0, os.path.dirname(os.path.abspath(script_path)))
    try:
        with open(script_path, "rb") as handle:
            raw = handle.read()
    except OSError as error:
        give_up("unreadable", "cannot read the script: %s" % (error,))
        return
    try:
        source = raw.decode("utf-8")
    except UnicodeDecodeError:
        give_up("not-utf8", "the script is not UTF-8 text")
        return
    try:
        program = compile(source.removeprefix("\\ufeff"), script_path, "exec", dont_inherit=True)
    except SyntaxError as error:
        give_up("syntax-error", str(error.msg or error), error.lineno, error.offset)
        return
    # Same load rule as the engine (worker_host.py:120, 1706-1716): the module is built under
    # MODULE_NAME and registered in sys.modules *before* the code runs -- the engine never removes it
    # either (its functions pickle by reference across the host's child processes, and a script may
    # look itself up through sys.modules). Diverging here would make the preview a different program
    # than the run.
    module = types.ModuleType(MODULE_NAME)
    module.__file__ = script_path
    sys.modules[MODULE_NAME] = module
    sys.stdout.flush()
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.close(devnull)
    try:
        exec(program, module.__dict__)
    except BaseException as error:
        give_up("load-error", "%s: %s" % (type(error).__name__, error), site_of(error, script_path))
        return
    workflow = getattr(module, "workflow", None)
    if workflow is None:
        give_up("missing-workflow", "the file binds no module-level workflow")
        return
    manifest = getattr(workflow, "manifest", None)
    if not callable(manifest):
        give_up("missing-workflow", "the module-level workflow is not an SDK workflow")
        return
    try:
        result = manifest()
    except BaseException as error:
        give_up("manifest-error", "%s: %s" % (type(error).__name__, error))
        return
    emit({"ok": True, "manifest": result})


if __name__ == "__main__":
    main()
`

export type PreviewUnavailableReason = 'no-interpreter' | 'no-sdk' | 'interpreter-override'

export const LOADER_DIGEST = createHash('sha256').update(LOADER_SOURCE).digest('hex')

export class PreviewUnavailableError extends Error {
  constructor(message: string, readonly reason: PreviewUnavailableReason) {
    super(message)
    this.name = 'PreviewUnavailableError'
  }
}

export interface PreviewLocateOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
  engineEnv?: NodeJS.ProcessEnv
  configDir?: string
  sessionRoot?: string
  enginePython?: string
  inspect?: (path: string) => Promise<{ file: boolean } | undefined>
}

export type InterpreterSource = 'override' | 'engine' | 'run-record' | 'pyapp' | 'path'

export interface InterpreterLocation {
  path: string
  source: InterpreterSource
}

export interface SdkLocation {
  directory: string
  digest: string
}

export interface PreviewFailure {
  code: string
  message: string
  line?: number
  column?: number
}

export interface PreviewResult {
  digest: string
  manifest?: EngineManifest
  interpreter?: InterpreterLocation
  sdkDigest?: string
  failure?: PreviewFailure
  durationMs?: number
  cached: boolean
}

export type PreviewRunner = (binary: string, options?: ExecuteOptions) => Promise<ExecuteResult>

export function pinsEnvironment(text: string): boolean {
  const toml = inlineMetadata(text)
  if (toml === null) return false
  let section = ''
  for (const raw of toml.split('\n')) {
    const line = raw.trim()
    const header = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line)
    if (header) { section = header[1].trim(); continue }
    if (section === 'tool.chrys' && /^python\s*=\s*\S/.test(line)) return true
  }
  return false
}

function inlineMetadata(text: string): string | null {
  const lines = text.split(/\r\n|\n/)
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (trimmed === '# /// script' || trimmed.startsWith('# /// script')) { start = index; break }
  }
  if (start < 0) return null
  const body: string[] = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (trimmed === '# ///') return body.join('\n')
    body.push(trimmed.startsWith('# ') ? trimmed.slice(2) : trimmed.startsWith('#') ? trimmed.slice(1) : trimmed)
  }
  return null
}

export interface PreviewRequest extends PreviewLocateOptions {
  scriptPath: string
  loaderPath: string
  bytecodeCache: string
  cacheFile?: string
  timeoutMs?: number
  run?: PreviewRunner
  signal?: AbortSignal
  termination?: { graceMs: number }
  onProblem?: (message: string, error: unknown) => void
}

function problemOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function defaultInspect(path: string): Promise<{ file: boolean } | undefined> {
  try {
    const info = await stat(path)
    return { file: info.isFile() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function statOrMissing(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`无法检查 ${path}：${problemOf(error)}`)
  }
}

async function readTextIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`无法读取 ${path}：${problemOf(error)}`)
  }
}

async function safeReaddir(directory: string): Promise<string[]> {
  try {
    return await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function compareVersions(left: string, right: string): number {
  const a = left.split('.')
  const b = right.split('.')
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = a[index] ?? '0'
    const y = b[index] ?? '0'
    const nx = Number(x)
    const ny = Number(y)
    if (Number.isNaN(nx) || Number.isNaN(ny)) {
      if (x !== y) return x < y ? -1 : 1
      continue
    }
    if (nx !== ny) return nx - ny
  }
  return 0
}

function mergedEnvironment(options: PreviewLocateOptions): NodeJS.ProcessEnv {
  return { ...(options.env ?? process.env), ...(options.engineEnv ?? {}) }
}

export function pyappRuntimeRoots(options: PreviewLocateOptions = {}): string[] {
  const env = mergedEnvironment(options)
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const explicit = env.PYAPP_INSTALL_DIR_CHRYS?.trim() || env.PYAPP_INSTALL_DIR?.trim()
  let roots: string[]
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    roots = [join(localAppData, 'pyapp', 'data'), join(localAppData, 'pyapp')]
  } else if (platform === 'darwin') {
    roots = [join(home, 'Library', 'Application Support', 'pyapp')]
  } else {
    roots = [join(env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share'), 'pyapp')]
  }
  return [...(explicit ? [resolve(explicit)] : []), ...roots]
}

async function findPyappInterpreter(root: string, options: PreviewLocateOptions): Promise<string | undefined> {
  const inspect = options.inspect ?? defaultInspect
  const platform = options.platform ?? process.platform
  const relatives = platform === 'win32'
    ? ['python/chrys-runtime.exe', 'python/python.exe', 'python/bin/chrys-runtime.exe', 'python/bin/python.exe']
    : ['python/bin/chrys-runtime', 'python/bin/python3', 'python/bin/python']
  for (const relative of relatives) {
    const direct = join(root, relative)
    if ((await inspect(direct))?.file) return direct
  }
  const appRoot = join(root, 'chrys')
  const versions: Array<{ directory: string; name: string }> = []
  for (const install of await safeReaddir(appRoot)) {
    for (const version of await safeReaddir(join(appRoot, install))) {
      versions.push({ directory: join(appRoot, install, version), name: version })
    }
  }
  versions.sort((left, right) => compareVersions(right.name, left.name))
  for (const candidate of versions) {
    for (const relative of relatives) {
      const path = join(candidate.directory, relative)
      if ((await inspect(path))?.file) return path
    }
  }
  return undefined
}

async function interpreterFromRunRecords(options: PreviewLocateOptions): Promise<string | undefined> {
  const inspect = options.inspect ?? defaultInspect
  const sessionsRoot = join(
    options.sessionRoot?.trim() ? resolve(options.sessionRoot) : resolvePlatformConfigDir(options),
    'sessions',
  )
  const names = (await safeReaddir(sessionsRoot)).slice(0, RECORD_SESSION_SCAN)
  const sessions: Array<{ directory: string; at: number }> = []
  for (const name of names) {
    const directory = join(sessionsRoot, name)
    const info = await statOrMissing(directory)
    if (info?.isDirectory()) sessions.push({ directory, at: info.mtimeMs })
  }
  sessions.sort((left, right) => right.at - left.at)
  for (const session of sessions.slice(0, RECORD_RUN_SCAN)) {
    for (const run of await safeReaddir(join(session.directory, 'workflows'))) {
      const file = join(session.directory, 'workflows', run, 'spec.json')
      if (!(await inspect(file))?.file) continue
      let environment: unknown
      try {
        environment = (JSON.parse(await readFile(file, 'utf8')) as { environment?: unknown }).environment
      } catch {
        continue
      }
      const executable = (environment as { executable?: unknown } | undefined)?.executable
      if (typeof executable === 'string' && executable.trim() && (await inspect(executable))?.file) return executable
    }
  }
  return undefined
}

export async function locateInterpreter(options: PreviewLocateOptions = {}): Promise<InterpreterLocation> {
  const inspect = options.inspect ?? defaultInspect
  const env = mergedEnvironment(options)
  const platform = options.platform ?? process.platform

  const override = env.ICODE_CHRYS_PYTHON?.trim()
  if (override) {
    const path = resolve(override)
    if (!(await inspect(path))?.file) {
      throw new PreviewUnavailableError(`ICODE_CHRYS_PYTHON 指定的解释器不存在或不是文件：${path}`, 'interpreter-override')
    }
    return { path, source: 'override' }
  }

  const engineReported = options.enginePython?.trim()
  if (engineReported) {
    const path = resolve(engineReported)
    if ((await inspect(path))?.file) return { path, source: 'engine' }
  }

  const recorded = await interpreterFromRunRecords(options)
  if (recorded) return { path: recorded, source: 'run-record' }

  for (const root of pyappRuntimeRoots(options)) {
    const found = await findPyappInterpreter(root, options)
    if (found) return { path: found, source: 'pyapp' }
  }

  const name = platform === 'win32' ? 'python.exe' : 'python3'
  for (const directory of (env.PATH ?? '').split(platform === 'win32' ? ';' : ':')) {
    if (!directory.trim()) continue
    const path = join(directory, name)
    if ((await inspect(path))?.file) return { path, source: 'path' }
  }
  throw new PreviewUnavailableError(
    '没有找到可用的 Python 解释器（ICODE_CHRYS_PYTHON、引擎自报解释器、引擎运行记录、pyapp 运行时、PATH 都没有）。',
    'no-interpreter',
  )
}

export async function locateSdk(options: PreviewLocateOptions = {}): Promise<SdkLocation> {
  const inspect = options.inspect ?? defaultInspect
  const configDir = options.configDir?.trim() ? resolve(options.configDir) : resolvePlatformConfigDir(options)
  const root = join(configDir, 'workflows', 'sdk')
  const candidates: Array<{ directory: string; digest: string; at: number }> = []
  for (const digest of await safeReaddir(root)) {
    const directory = join(root, digest)
    const info = await statOrMissing(directory)
    if (!info?.isDirectory()) continue
    if (!(await inspect(join(directory, 'chrys', 'workflows', '__init__.py')))?.file) continue
    candidates.push({ directory, digest, at: info.mtimeMs })
  }
  if (!candidates.length) {
    throw new PreviewUnavailableError(
      `没有找到引擎物化好的工作流 SDK：${root}。先在 iCode 里运行或校验一次工作流，让引擎把它落盘。`,
      'no-sdk',
    )
  }
  candidates.sort((left, right) => right.at - left.at)
  const newest = candidates[0]!
  return { directory: newest.directory, digest: newest.digest }
}

export async function ensureLoaderFile(dataDir: string): Promise<string> {
  const directory = join(dataDir, PREVIEW_DIR)
  const path = join(directory, LOADER_FILE)
  let existing: string | undefined
  try {
    existing = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`读取预览 loader 失败：${path}（${problemOf(error)}）`)
  }
  if (existing === LOADER_SOURCE) return path
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temporary, LOADER_SOURCE, { mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await removeTemporaryOrReport(temporary, `写入预览 loader 失败：${path}（${problemOf(error)}）`)
  }
  return path
}

export async function digestOfFile(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

function parseLoaderOutput(stdout: string): { ok: true; manifest: unknown } | ({ ok: false } & PreviewFailure) | undefined {
  const lines = stdout.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim()
    if (!line.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const body = parsed as Record<string, unknown>
    if (typeof body.ok !== 'boolean') continue
    if (body.ok === true) return { ok: true, manifest: body.manifest }
    return {
      ok: false,
      code: typeof body.code === 'string' ? body.code : 'unknown',
      message: typeof body.message === 'string' ? body.message : '加载脚本失败',
      ...(typeof body.line === 'number' ? { line: body.line } : {}),
      ...(typeof body.column === 'number' ? { column: body.column } : {}),
    }
  }
  return undefined
}

interface CacheEntry {
  digest: string
  manifest?: EngineManifest
  interpreter?: InterpreterLocation
  sdkDigest?: string
  loaderDigest?: string
}

async function readCache(file: string, onProblem?: PreviewRequest['onProblem']): Promise<CacheEntry | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const body = parsed as Record<string, unknown>
    if (typeof body.digest !== 'string') return undefined
    return body as unknown as CacheEntry
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    onProblem?.(`预览缓存不可用（${file}），已忽略并重建`, error)
    return undefined
  }
}

async function writeCache(file: string, entry: CacheEntry, onProblem?: PreviewRequest['onProblem']): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(temporary, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, file)
  } catch (error) {
    try {
      await removeTemporaryOrReport(temporary, `预览缓存写入失败（${file}）：${problemOf(error)}`)
    } catch (combined) {
      onProblem?.(problemOf(combined), combined)
    }
  }
}

export async function previewScript(request: PreviewRequest): Promise<PreviewResult> {
  const run = request.run ?? execute
  let digest: string
  try {
    digest = await digestOfFile(request.scriptPath)
  } catch (error) {
    return { digest: '', cached: false, failure: { code: 'unreadable', message: `无法读取脚本：${request.scriptPath}（${problemOf(error)}）` } }
  }

  let text: string | undefined
  try {
    text = await readTextIfPresent(request.scriptPath)
  } catch (error) {
    return { digest, cached: false, failure: { code: 'unreadable', message: problemOf(error) } }
  }
  if (text !== undefined && pinsEnvironment(text)) {
    return {
      digest, cached: false,
      failure: {
        code: 'environment-pin',
        message: '这份脚本自己指定了运行环境（[tool.chrys] python），插件不猜它的解释器：请在 iCode 里运行它，或让 Agent 用 workflow validate 确认。',
      },
    }
  }

  let sdk: SdkLocation
  try {
    sdk = await locateSdk(request)
  } catch (error) {
    return {
      digest, cached: false,
      failure: { code: error instanceof PreviewUnavailableError ? error.reason : 'locate-error', message: problemOf(error) },
    }
  }

  const cached = request.cacheFile ? await readCache(request.cacheFile, request.onProblem) : undefined
  if (cached?.digest === digest && cached.sdkDigest === sdk.digest && cached.loaderDigest === LOADER_DIGEST && cached.manifest) {
    try {
      const manifest = checkedManifest(cached.manifest)
      return {
        digest,
        manifest,
        ...(cached.interpreter ? { interpreter: cached.interpreter } : {}),
        sdkDigest: sdk.digest,
        cached: true,
      }
    } catch (error) {
      request.onProblem?.(`预览缓存的图形状不符（${request.cacheFile}），已忽略并重新加载：${problemOf(error)}`, error)
    }
  }

  let interpreter: InterpreterLocation
  try {
    interpreter = await locateInterpreter(request)
  } catch (error) {
    return {
      digest, sdkDigest: sdk.digest, cached: false,
      failure: { code: error instanceof PreviewUnavailableError ? error.reason : 'locate-error', message: problemOf(error) },
    }
  }

  const startedAt = Date.now()
  let result: ExecuteResult
  try {
    result = await run(interpreter.path, {
      args: [request.loaderPath, sdk.directory, request.scriptPath],
      cwd: dirname(request.scriptPath),
      env: {
        ...mergedEnvironment(request),
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONPYCACHEPREFIX: request.bytecodeCache,
      },
      timeoutMs: request.timeoutMs ?? PREVIEW_TIMEOUT_MS,
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.termination ? { termination: request.termination } : {}),
    })
  } catch (error) {
    return {
      digest, interpreter, sdkDigest: sdk.digest, cached: false,
      failure: { code: 'spawn-error', message: `无法启动解释器读取拓扑：${problemOf(error)}` },
    }
  }
  const durationMs = Date.now() - startedAt

  const hanging = result.terminationProblem ? `；${result.terminationProblem}` : ''
  if (result.timedOut) {
    return {
      digest, interpreter, sdkDigest: sdk.digest, durationMs, cached: false,
      failure: {
        code: 'timeout',
        message: `读取引擎拓扑超时（超过 ${Math.round((request.timeoutMs ?? PREVIEW_TIMEOUT_MS) / 1000)} 秒）：脚本的顶层代码没有在时限内结束${hanging}`,
      },
    }
  }
  const parsed = parseLoaderOutput(result.stdout)
  if (!parsed) {
    const tail = `${result.stderr}\n${result.stdout}`.trim().split(/\r?\n/).slice(-4).join(' / ')
    return {
      digest, interpreter, sdkDigest: sdk.digest, durationMs, cached: false,
      failure: { code: 'no-output', message: `解释器没有给出可读的图（exit ${String(result.code)}）：${tail || '没有任何输出'}${hanging}` },
    }
  }
  if (!parsed.ok) {
    return {
      digest, interpreter, sdkDigest: sdk.digest, durationMs, cached: false,
      failure: {
        code: parsed.code, message: parsed.message,
        ...(parsed.line !== undefined ? { line: parsed.line } : {}),
        ...(parsed.column !== undefined ? { column: parsed.column } : {}),
      },
    }
  }

  let manifest: EngineManifest
  try {
    manifest = checkedManifest(parsed.manifest)
  } catch (error) {
    return { digest, interpreter, sdkDigest: sdk.digest, durationMs, cached: false, failure: { code: 'manifest-shape', message: problemOf(error) } }
  }

  if (request.cacheFile) {
    let settled: string | undefined
    try {
      settled = await digestOfFile(request.scriptPath)
    } catch (error) {
      request.onProblem?.(`预览完成后无法复核脚本摘要，这次的图不入缓存（${request.scriptPath}）`, error)
    }
    if (settled === digest) {
      await writeCache(request.cacheFile, { digest, manifest, interpreter, sdkDigest: sdk.digest, loaderDigest: LOADER_DIGEST }, request.onProblem)
    } else if (settled !== undefined) {
      request.onProblem?.('预览期间脚本被改动：这次的图不入缓存（下一次预览会重新读取）', new Error(`digest changed: ${settled}`))
    }
  }
  return { digest, manifest, interpreter, sdkDigest: sdk.digest, durationMs, cached: false }
}
