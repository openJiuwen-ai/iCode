// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import type { ExecuteResult } from '../../../domain/workflow-designer/src/client/process.js'
import {
  LOADER_DIGEST, LOADER_SOURCE, PreviewUnavailableError, ensureLoaderFile, locateInterpreter, locateSdk, previewScript, pyappRuntimeRoots,
} from '../../../domain/workflow-designer/src/client/preview.js'


const scratch = async (label: string): Promise<string> => await mkdtemp(join(tmpdir(), `wd-preview-${label}-`))

const reply = (stdout: string, code: number | null = 0, stderr = '', timedOut = false): ExecuteResult =>
  ({ code, stdout, stderr, truncated: false, timedOut })

const line = (payload: unknown): string => `${JSON.stringify(payload)}\n`

const MANIFEST = {
  schema_version: 1, title: 'T', description: null, start: 'a', outputs: ['a'],
  nodes: [{ id: 'a', kind: 'python', parent_loop: null, timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'a', arity: 1, async: false }, loop: null }],
  edges: [], warnings: [],
}

async function fixture(label: string, script: string) {
  const root = await scratch(label)
  const scriptPath = join(root, 'sample.py')
  await writeFile(scriptPath, script, 'utf8')
  await writeFile(join(root, 'python3'), '', 'utf8')
  const configDir = join(root, 'config')
  await mkdir(join(configDir, 'workflows', 'sdk', 'digest-a', 'chrys', 'workflows'), { recursive: true })
  await writeFile(join(configDir, 'workflows', 'sdk', 'digest-a', 'chrys', 'workflows', '__init__.py'), '__all__: list[str] = []\n', 'utf8')
  return { root, scriptPath, configDir }
}

const scriptOf = (extra = ''): string => `from chrys.workflows import WorkflowBuilder\n\n\ndef a(value):\n    return value\n\n\nwf = WorkflowBuilder("T")\n${extra}wf.start(wf.python("a", a))\nwf.output(wf.python("a", a))\nworkflow = wf.build()\n`

caseTest('the preview loader gives the script the engine module identity instead of __main__', { category: 'unit', reason: 'The engine runs a workflow file as the module __chrys_workflow__, registered in sys.modules before the code runs (worker_host._entry_module/_exec_entry); a loader that execs it as __main__ without registering it would execute a different set of top-level statements than a run does. CI has no engine interpreter, so the two load rules are pinned structurally here and the semantics are recorded as real-machine evidence.' }, () => {
  assert.match(LOADER_SOURCE, /MODULE_NAME = "__chrys_workflow__"/, '模块名取自引擎的 MODULE_NAME')
  assert.match(LOADER_SOURCE, /types\.ModuleType\(MODULE_NAME\)/)
  assert.match(LOADER_SOURCE, /sys\.modules\[MODULE_NAME\] = module/, 'exec 之前就登记，与引擎同一顺序')
  assert.doesNotMatch(LOADER_SOURCE, /ModuleType\("__main__"\)/, '不能再用 __main__ 跑脚本')
})

caseTest('ensureLoaderFile writes the loader once and restores it when its content changed', { category: 'unit', reason: 'The loader is shipped as plugin source and materialised into the data directory; it must be written when missing or stale, and left alone when the bytes already match so a running preview is not disturbed.' }, async () => {
  const root = await scratch('loader')
  try {
    const path = await ensureLoaderFile(root)
    assert.equal(path, join(root, 'preview', 'load-manifest.py'))
    assert.equal(await readFile(path, 'utf8'), LOADER_SOURCE)
    const first = await stat(path)
    await ensureLoaderFile(root)
    assert.equal((await stat(path)).mtimeMs, first.mtimeMs)
    await writeFile(path, '# tampered\n', 'utf8')
    await ensureLoaderFile(root)
    assert.equal(await readFile(path, 'utf8'), LOADER_SOURCE)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('previewScript reports the located interpreter and SDK, then serves the cached manifest for the same digest', { category: 'unit', reason: 'A preview must be usable repeatedly while the Agent edits: the first call runs the loader, the second with unchanged script bytes must come from the digest cache without spawning anything again.' }, async () => {
  const fixtureRoot = await fixture('cache', scriptOf())
  try {
    const calls: string[] = []
    const request = {
      scriptPath: fixtureRoot.scriptPath,
      loaderPath: join(fixtureRoot.root, 'preview', 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'),
      cacheFile: join(fixtureRoot.root, 'previews', 'WI-0001.json'),
      configDir: fixtureRoot.configDir,
      env: { ICODE_CHRYS_PYTHON: join(fixtureRoot.root, 'python3') },
      run: async (binary: string, options?: { args?: string[] }) => {
        calls.push(`${binary} ${(options?.args ?? []).join(' ')}`)
        return reply(line({ ok: true, manifest: MANIFEST }))
      },
    }
    const first = await previewScript(request)
    assert.equal(first.cached, false)
    assert.deepEqual(first.manifest, MANIFEST)
    assert.deepEqual(first.interpreter, { path: join(fixtureRoot.root, 'python3'), source: 'override' })
    assert.equal(first.sdkDigest, 'digest-a')
    assert.equal(calls.length, 1)
    const second = await previewScript(request)
    assert.equal(second.cached, true)
    assert.deepEqual(second.manifest, MANIFEST)
    assert.equal(calls.length, 1)
    await writeFile(fixtureRoot.scriptPath, `${scriptOf()}# touched\n`, 'utf8')
    const third = await previewScript(request)
    assert.equal(third.cached, false)
    assert.equal(calls.length, 2)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('previewScript takes the last loader line even when the script wrote to stdout before it', { category: 'unit', reason: 'The loader discards the script stdout, but a stray print must never be mistaken for the verdict: the JSON line carrying ok is the only thing parsed, and it is taken from the end.' }, async () => {
  const fixtureRoot = await fixture('noise', scriptOf())
  try {
    const result = await previewScript({
      scriptPath: fixtureRoot.scriptPath, loaderPath: join(fixtureRoot.root, 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'), configDir: fixtureRoot.configDir,
      env: { ICODE_CHRYS_PYTHON: `${fixtureRoot.root}/python3` },
      run: async () => reply(`building graph\n{"unrelated": 1}\n${line({ ok: true, manifest: MANIFEST })}`),
    })
    assert.deepEqual(result.manifest, MANIFEST)
    assert.equal(result.failure, undefined)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('previewScript maps the loader failure codes and line to a failure without throwing', { category: 'unit', reason: 'Load failures (syntax error, missing workflow binding, import error) are normal outcomes of editing a script: they must come back as a classified failure with the line the loader reported, never as an exception that would break the canvas request.' }, async () => {
  const fixtureRoot = await fixture('failure', scriptOf())
  try {
    const result = await previewScript({
      scriptPath: fixtureRoot.scriptPath, loaderPath: join(fixtureRoot.root, 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'), configDir: fixtureRoot.configDir,
      env: { ICODE_CHRYS_PYTHON: `${fixtureRoot.root}/python3` },
      run: async () => reply(line({ ok: false, code: 'syntax-error', message: "invalid syntax", line: 7, column: 3 })),
    })
    assert.equal(result.manifest, undefined)
    assert.deepEqual(result.failure, { code: 'syntax-error', message: 'invalid syntax', line: 7, column: 3 })
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('previewScript refuses a manifest whose shape is wrong instead of treating it as no graph', { category: 'unit', reason: 'The loader output crosses a process boundary; a manifest missing nodes or a start node means the contract broke, and silently degrading to "no graph" would hide that defect behind a static projection.' }, async () => {
  const fixtureRoot = await fixture('shape', scriptOf())
  try {
    const result = await previewScript({
      scriptPath: fixtureRoot.scriptPath, loaderPath: join(fixtureRoot.root, 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'), configDir: fixtureRoot.configDir,
      env: { ICODE_CHRYS_PYTHON: `${fixtureRoot.root}/python3` },
      run: async () => reply(line({ ok: true, manifest: { title: 'T', nodes: [] } })),
    })
    assert.equal(result.failure?.code, 'manifest-shape')
    assert.match(result.failure!.message, /edges/)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('previewScript reports unreadable scripts, pinned environments, timeouts and silent loaders with distinct codes', { category: 'unit', reason: 'Each refusal has a different user-facing meaning (file missing, the script pins its own interpreter, the top-level code never finished, the interpreter said nothing) so they must not collapse into one generic failure.' }, async () => {
  const fixtureRoot = await fixture('codes', scriptOf())
  try {
    await mkdir(join(fixtureRoot.configDir, 'workflows', 'sdk', 'digest-a', 'chrys', 'workflows'), { recursive: true })
    await writeFile(join(fixtureRoot.configDir, 'workflows', 'sdk', 'digest-a', 'chrys', 'workflows', '__init__.py'), '', 'utf8')
    const base = {
      loaderPath: join(fixtureRoot.root, 'load-manifest.py'), bytecodeCache: join(fixtureRoot.root, 'cache'),
      configDir: fixtureRoot.configDir, env: { ICODE_CHRYS_PYTHON: `${fixtureRoot.root}/python3` },
    }
    const missing = await previewScript({ ...base, scriptPath: join(fixtureRoot.root, 'nope.py') })
    assert.equal(missing.failure?.code, 'unreadable')

    const pinnedPath = join(fixtureRoot.root, 'pinned.py')
    await writeFile(pinnedPath, `# /// script\n# [tool.chrys]\n# python = "/opt/venv/bin/python"\n# ///\n${scriptOf()}`, 'utf8')
    const pinned = await previewScript({ ...base, scriptPath: pinnedPath, run: async () => reply(line({ ok: true, manifest: MANIFEST })) })
    assert.equal(pinned.failure?.code, 'environment-pin')

    const timeout = await previewScript({ ...base, scriptPath: fixtureRoot.scriptPath, run: async () => reply('', null, '', true) })
    assert.equal(timeout.failure?.code, 'timeout')
    assert.match(timeout.failure!.message, /超时/)

    const hanging = await previewScript({
      ...base, scriptPath: fixtureRoot.scriptPath,
      run: async () => ({ ...reply('', null, '', true), terminationProblem: '超时时无法结束引擎进程（pid 42）：EPERM' }),
    })
    assert.equal(hanging.failure?.code, 'timeout')
    assert.match(hanging.failure!.message, /EPERM/)

    const noSdk = await previewScript({ ...base, configDir: join(fixtureRoot.root, 'empty-config'), scriptPath: fixtureRoot.scriptPath })
    assert.equal(noSdk.failure?.code, 'no-sdk')

    const silent = await previewScript({ ...base, scriptPath: fixtureRoot.scriptPath, run: async () => reply('', 3, 'boom') })
    assert.equal(silent.failure?.code, 'no-output')
    assert.match(silent.failure!.message, /boom/)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('locateInterpreter treats a broken explicit override as its own failure, not as a reason to try the next channel', { category: 'unit', reason: 'ICODE_CHRYS_PYTHON is an operator instruction: if it points at nothing, silently running a different interpreter would make the operator believe the override took effect.' }, async () => {
  const error = await locateInterpreter({ env: { ICODE_CHRYS_PYTHON: '/nope/python3' }, inspect: async () => undefined }).catch((failure: unknown) => failure)
  assert.ok(error instanceof PreviewUnavailableError)
  assert.equal(error.reason, 'interpreter-override')
})

caseTest('locateInterpreter prefers the interpreter the engine recorded, then the pyapp runtime, then PATH', { category: 'unit', reason: 'The order is the documented one (D30): a recorded interpreter is the one the engine actually ran with, pyapp holds the bundled runtime, and PATH python3 is the last resort — each answer must report which channel produced it.' }, async () => {
  const root = await scratch('locate')
  try {
    const recorded = join(root, 'recorded-python')
    await writeFile(recorded, '', 'utf8')
    const sessions = join(root, 'config', 'sessions', 'aaaaaaaaaaaa', 'workflows', 'b'.repeat(32))
    await mkdir(sessions, { recursive: true })
    await writeFile(join(sessions, 'spec.json'), JSON.stringify({ environment: { executable: recorded } }), 'utf8')
    const fromRecord = await locateInterpreter({ env: {}, home: root, configDir: join(root, 'config'), sessionRoot: join(root, 'config') })
    assert.deepEqual(fromRecord, { path: recorded, source: 'run-record' })

    await rm(recorded)
    const pyapp = join(root, 'pyapp')
    for (const version of ['0.28.0', '0.29.0']) {
      await mkdir(join(pyapp, 'chrys', '14310522007065383400', version, 'python', 'bin'), { recursive: true })
      await writeFile(join(pyapp, 'chrys', '14310522007065383400', version, 'python', 'bin', 'python3'), '', 'utf8')
    }
    const fromPyapp = await locateInterpreter({
      env: { PYAPP_INSTALL_DIR_CHRYS: pyapp }, home: root, configDir: join(root, 'config'), sessionRoot: join(root, 'config'),
    })
    assert.deepEqual(fromPyapp, { path: join(pyapp, 'chrys', '14310522007065383400', '0.29.0', 'python', 'bin', 'python3'), source: 'pyapp' })

    const bin = join(root, 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'python3'), '', 'utf8')
    const fromPath = await locateInterpreter({ env: { PATH: bin }, home: join(root, 'nohome'), configDir: join(root, 'config'), sessionRoot: join(root, 'config') })
    assert.deepEqual(fromPath, { path: join(bin, 'python3'), source: 'path' })

    const none = await locateInterpreter({ env: { PATH: '' }, home: join(root, 'nohome'), configDir: join(root, 'config'), sessionRoot: join(root, 'config') }).catch((failure: unknown) => failure)
    assert.ok(none instanceof PreviewUnavailableError)
    assert.equal(none.reason, 'no-interpreter')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('pyappRuntimeRoots and locateInterpreter discover Windows pyapp data layout and pick the highest version', { category: 'unit', reason: 'On Windows pyapp (directories::ProjectDirs::data_local_dir) unpacks the bundled Python runtime under %LOCALAPPDATA%\\pyapp\\data\\chrys\\<installId>\\<version>\\python\\python.exe; missing the data segment caused locateInterpreter to fail with no-interpreter on Windows machines without system Python in PATH.' }, async () => {
  const root = await scratch('win32-pyapp')
  try {
    const localAppData = join(root, 'AppData', 'Local')
    const explicit = join(root, 'explicit-pyapp')
    const configDir = join(root, 'config')

    assert.deepEqual(
      pyappRuntimeRoots({ env: {}, platform: 'win32', home: root }),
      [join(localAppData, 'pyapp', 'data'), join(localAppData, 'pyapp')],
    )
    assert.deepEqual(
      pyappRuntimeRoots({ env: { PYAPP_INSTALL_DIR_CHRYS: explicit, LOCALAPPDATA: localAppData }, platform: 'win32', home: join(root, 'other-home') }),
      [explicit, join(localAppData, 'pyapp', 'data'), join(localAppData, 'pyapp')],
    )

    const installId = '15664937111078852833'
    for (const version of ['0.35.0', '0.36.0']) {
      const pythonDir = join(localAppData, 'pyapp', 'data', 'chrys', installId, version, 'python')
      await mkdir(pythonDir, { recursive: true })
      await writeFile(join(pythonDir, 'python.exe'), '', 'utf8')
    }
    const expectedHighest = join(localAppData, 'pyapp', 'data', 'chrys', installId, '0.36.0', 'python', 'python.exe')

    const fromHome = await locateInterpreter({
      env: { PATH: '' }, platform: 'win32', home: root, configDir, sessionRoot: configDir,
    })
    assert.deepEqual(fromHome, { path: expectedHighest, source: 'pyapp' })

    const fromLocalAppData = await locateInterpreter({
      env: { LOCALAPPDATA: localAppData, PATH: '' }, platform: 'win32', home: join(root, 'other-home'), configDir, sessionRoot: configDir,
    })
    assert.deepEqual(fromLocalAppData, { path: expectedHighest, source: 'pyapp' })

    const explicitPythonDir = join(explicit, 'chrys', installId, '0.34.0', 'python')
    await mkdir(explicitPythonDir, { recursive: true })
    await writeFile(join(explicitPythonDir, 'python.exe'), '', 'utf8')
    const fromExplicit = await locateInterpreter({
      env: { PYAPP_INSTALL_DIR_CHRYS: explicit, LOCALAPPDATA: localAppData, PATH: '' }, platform: 'win32', home: root, configDir, sessionRoot: configDir,
    })
    assert.deepEqual(fromExplicit, { path: join(explicitPythonDir, 'python.exe'), source: 'pyapp' })

    await rm(join(localAppData, 'pyapp', 'data'), { recursive: true, force: true })
    const legacyPythonDir = join(localAppData, 'pyapp', 'chrys', installId, '0.33.0', 'python')
    await mkdir(legacyPythonDir, { recursive: true })
    await writeFile(join(legacyPythonDir, 'python.exe'), '', 'utf8')
    const fromLegacy = await locateInterpreter({
      env: { LOCALAPPDATA: localAppData, PATH: '' }, platform: 'win32', home: root, configDir, sessionRoot: configDir,
    })
    assert.deepEqual(fromLegacy, { path: join(legacyPythonDir, 'python.exe'), source: 'pyapp' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('locateInterpreter prioritizes engine-reported python and discovers chrys-runtime binaries including PYAPP_INSTALL_DIR_CHRYS direct layout', {
  category: 'unit',
  reason: 'On Windows and Mode C installations PyApp unpacks chrys-runtime.exe (or POSIX python/bin/chrys-runtime) directly under PYAPP_INSTALL_DIR_CHRYS or under the versioned pyapp data root, and chrys.engine.locate reports the exact sys.executable via enginePython; preview must honor enginePython first and fall back to chrys-runtime layouts without requiring system Python in PATH.',
}, async () => {
  const root = await scratch('chrys-runtime-layout')
  try {
    const configDir = join(root, 'config')
    const localAppData = join(root, 'AppData', 'Local')
    const installId = '15664937111078852833'

    const engineReported = join(root, 'engine-reported', 'chrys-runtime.exe')
    await mkdir(join(root, 'engine-reported'), { recursive: true })
    await writeFile(engineReported, '', 'utf8')
    const winDirectRoot = join(root, 'mode-c-win-runtime')
    await mkdir(join(winDirectRoot, 'python'), { recursive: true })
    const winDirectRuntime = join(winDirectRoot, 'python', 'chrys-runtime.exe')
    await writeFile(winDirectRuntime, '', 'utf8')

    const fromEngine = await locateInterpreter({
      env: { PYAPP_INSTALL_DIR_CHRYS: winDirectRoot, PATH: '' },
      platform: 'win32',
      home: root,
      configDir,
      sessionRoot: configDir,
      enginePython: engineReported,
    })
    assert.deepEqual(fromEngine, { path: engineReported, source: 'engine' })

    const fromWinDirect = await locateInterpreter({
      env: { PYAPP_INSTALL_DIR_CHRYS: winDirectRoot, LOCALAPPDATA: localAppData, PATH: '' },
      platform: 'win32',
      home: root,
      configDir,
      sessionRoot: configDir,
      enginePython: join(root, 'missing-engine-python.exe'),
    })
    assert.deepEqual(fromWinDirect, { path: winDirectRuntime, source: 'pyapp' })

    const winVersionedDir = join(localAppData, 'pyapp', 'data', 'chrys', installId, '0.40.0', 'python')
    await mkdir(winVersionedDir, { recursive: true })
    const winVersionedRuntime = join(winVersionedDir, 'chrys-runtime.exe')
    await writeFile(winVersionedRuntime, '', 'utf8')
    const fromWinVersioned = await locateInterpreter({
      env: { LOCALAPPDATA: localAppData, PATH: '' },
      platform: 'win32',
      home: root,
      configDir,
      sessionRoot: configDir,
    })
    assert.deepEqual(fromWinVersioned, { path: winVersionedRuntime, source: 'pyapp' })

    const posixDirectRoot = join(root, 'mode-c-posix-runtime')
    await mkdir(join(posixDirectRoot, 'python', 'bin'), { recursive: true })
    const posixDirectRuntime = join(posixDirectRoot, 'python', 'bin', 'chrys-runtime')
    await writeFile(posixDirectRuntime, '', 'utf8')
    const fromPosixDirect = await locateInterpreter({
      env: { PYAPP_INSTALL_DIR_CHRYS: posixDirectRoot, PATH: '' },
      platform: 'linux',
      home: root,
      configDir,
      sessionRoot: configDir,
    })
    assert.deepEqual(fromPosixDirect, { path: posixDirectRuntime, source: 'pyapp' })

    const xdgData = join(root, 'xdg-data')
    const posixVersionedDir = join(xdgData, 'pyapp', 'chrys', installId, '0.41.0', 'python', 'bin')
    await mkdir(posixVersionedDir, { recursive: true })
    const posixVersionedRuntime = join(posixVersionedDir, 'chrys-runtime')
    await writeFile(posixVersionedRuntime, '', 'utf8')
    const fromPosixVersioned = await locateInterpreter({
      env: { XDG_DATA_HOME: xdgData, PATH: '' },
      platform: 'linux',
      home: root,
      configDir,
      sessionRoot: configDir,
    })
    assert.deepEqual(fromPosixVersioned, { path: posixVersionedRuntime, source: 'pyapp' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('locateSdk takes the newest materialised SDK and refuses directories without the payload', { category: 'unit', reason: 'Two engine versions leave two SDK digests on disk (real evidence on the dev machine); the newest by mtime is the documented choice, and a directory without chrys/workflows/__init__.py would only fail later inside the loader.' }, async () => {
  const root = await scratch('sdk')
  try {
    const sdkRoot = join(root, 'workflows', 'sdk')
    const older = join(sdkRoot, 'digest-old')
    const newer = join(sdkRoot, 'digest-new')
    const empty = join(sdkRoot, 'digest-empty')
    for (const directory of [older, newer, empty]) await mkdir(join(directory, 'chrys', 'workflows'), { recursive: true })
    await writeFile(join(older, 'chrys', 'workflows', '__init__.py'), '', 'utf8')
    await writeFile(join(newer, 'chrys', 'workflows', '__init__.py'), '', 'utf8')
    const past = new Date(Date.now() - 3_600_000)
    await utimes(older, past, past)

    const found = await locateSdk({ configDir: root })
    assert.deepEqual(found, { directory: newer, digest: 'digest-new' })

    await rm(newer, { recursive: true, force: true })
    await rm(older, { recursive: true, force: true })
    const none = await locateSdk({ configDir: root }).catch((failure: unknown) => failure)
    assert.ok(none instanceof PreviewUnavailableError)
    assert.equal(none.reason, 'no-sdk')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the preview cache is keyed on the script bytes and the SDK snapshot, not on the script alone', { category: 'unit', reason: 'The engine materialises one SDK directory per digest, so a graph produced from an older SDK must not be served after an engine upgrade: a script that did not change still needs a fresh load, otherwise the canvas drifts from what a run would do.' }, async () => {
  const fixtureRoot = await fixture('sdkkey', scriptOf())
  try {
    const calls: string[] = []
    const first = await previewScript({
      scriptPath: fixtureRoot.scriptPath, loaderPath: join(fixtureRoot.root, 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'), cacheFile: join(fixtureRoot.root, 'previews', 'WI-0001.json'),
      configDir: fixtureRoot.configDir, env: { ICODE_CHRYS_PYTHON: join(fixtureRoot.root, 'python3') },
      run: async () => { calls.push('run'); return reply(line({ ok: true, manifest: MANIFEST })) },
    })
    assert.equal(first.sdkDigest, 'digest-a')
    assert.equal(calls.length, 1)
    const same = await previewScript({
      scriptPath: fixtureRoot.scriptPath, loaderPath: join(fixtureRoot.root, 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'), cacheFile: join(fixtureRoot.root, 'previews', 'WI-0001.json'),
      configDir: fixtureRoot.configDir, env: { ICODE_CHRYS_PYTHON: join(fixtureRoot.root, 'python3') },
      run: async () => { calls.push('run'); return reply(line({ ok: true, manifest: MANIFEST })) },
    })
    assert.equal(same.cached, true)
    assert.equal(calls.length, 1)
    const sdkRoot = join(fixtureRoot.configDir, 'workflows', 'sdk')
    const older = new Date(Date.now() - 60_000)
    await utimes(join(sdkRoot, 'digest-a'), older, older)
    const newer = join(sdkRoot, 'digest-b', 'chrys', 'workflows')
    await mkdir(newer, { recursive: true })
    await writeFile(join(newer, '__init__.py'), '# newer sdk\n', 'utf8')
    const newerAt = new Date(Date.now() - 30_000)
    await utimes(join(sdkRoot, 'digest-b'), newerAt, newerAt)
    const afterUpgrade = await previewScript({
      scriptPath: fixtureRoot.scriptPath, loaderPath: join(fixtureRoot.root, 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'), cacheFile: join(fixtureRoot.root, 'previews', 'WI-0001.json'),
      configDir: fixtureRoot.configDir, env: { ICODE_CHRYS_PYTHON: join(fixtureRoot.root, 'python3') },
      run: async () => { calls.push('run'); return reply(line({ ok: true, manifest: MANIFEST })) },
    })
    assert.equal(afterUpgrade.cached, false)
    assert.equal(afterUpgrade.sdkDigest, 'digest-b')
    assert.equal(calls.length, 2)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('a cached graph produced by a different loader is not served', { category: 'unit', reason: 'The graph depends on how the loader gives the script its module identity (D58): after the loader moved from __main__ to the engine module name, a manifest cached for the same script bytes and SDK would silently keep the old loading semantics. The loader content therefore has to be part of the cache key, exactly like the SDK snapshot.' }, async () => {
  const fixtureRoot = await fixture('loadercache', scriptOf())
  try {
    const calls: string[] = []
    const request = {
      scriptPath: fixtureRoot.scriptPath, loaderPath: join(fixtureRoot.root, 'preview', 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'), cacheFile: join(fixtureRoot.root, 'previews', 'WI-0001.json'),
      configDir: fixtureRoot.configDir, env: { ICODE_CHRYS_PYTHON: join(fixtureRoot.root, 'python3') },
      run: async () => { calls.push('run'); return reply(line({ ok: true, manifest: MANIFEST })) },
    }
    const first = await previewScript(request)
    assert.equal(first.cached, false)
    assert.equal(calls.length, 1)
    assert.equal((await previewScript(request)).cached, true, '同一份 loader 写下的缓存照旧命中')
    assert.equal(calls.length, 1)

    const entry = JSON.parse(await readFile(request.cacheFile, 'utf8')) as Record<string, unknown>
    entry.loaderDigest = 'deadbeef'.repeat(8)
    await writeFile(request.cacheFile, `${JSON.stringify(entry, null, 2)}\n`, 'utf8')
    assert.equal((await previewScript(request)).cached, false, '加载规则变了就不许拿旧图')
    assert.equal(calls.length, 2)

    assert.equal((await previewScript(request)).cached, true)
    assert.equal(calls.length, 2)
    assert.equal((JSON.parse(await readFile(request.cacheFile, 'utf8')) as Record<string, unknown>).loaderDigest, LOADER_DIGEST)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('a cached graph with malformed elements is not served', { category: 'unit', reason: 'Caches written by older plugin versions passed only top-level shape checks, so an element-malformed manifest can sit under a fully matching key (same script bytes, SDK and loader); serving it would crash the unguarded rendering dereferences. The hit path must re-validate the graph, report the ignored entry like a corrupt cache and rebuild it, while valid caches keep hitting.' }, async () => {
  const fixtureRoot = await fixture('cacheshape', scriptOf())
  try {
    const calls: string[] = []
    const problems: string[] = []
    const request = {
      scriptPath: fixtureRoot.scriptPath, loaderPath: join(fixtureRoot.root, 'preview', 'load-manifest.py'),
      bytecodeCache: join(fixtureRoot.root, 'cache'), cacheFile: join(fixtureRoot.root, 'previews', 'WI-0001.json'),
      configDir: fixtureRoot.configDir, env: { ICODE_CHRYS_PYTHON: join(fixtureRoot.root, 'python3') },
      run: async () => { calls.push('run'); return reply(line({ ok: true, manifest: MANIFEST })) },
      onProblem: (message: string) => { problems.push(message) },
    }
    const first = await previewScript(request)
    assert.equal(first.cached, false)
    assert.equal(calls.length, 1)
    assert.equal((await previewScript(request)).cached, true, '合规缓存照旧命中，不受新校验影响')
    assert.equal(calls.length, 1)
    assert.deepEqual(problems, [])

    const entry = JSON.parse(await readFile(request.cacheFile, 'utf8')) as Record<string, unknown>
    ;((entry.manifest as Record<string, unknown>).nodes as unknown[]).push(null)
    await writeFile(request.cacheFile, `${JSON.stringify(entry, null, 2)}\n`, 'utf8')

    const third = await previewScript(request)
    assert.equal(third.cached, false, '元素畸形的缓存图不许进渲染')
    assert.equal(calls.length, 2, '按没有这份缓存处理：重新加载')
    assert.deepEqual(third.manifest, MANIFEST, '拿回的是重新加载的合规图')
    assert.equal(problems.length, 1, '忽略必须说出来，不许静默')
    assert.match(problems[0]!, /图形状不符/)
    assert.match(problems[0]!, /已忽略并重新加载/)

    assert.equal((await previewScript(request)).cached, true)
    assert.equal(calls.length, 2)
    assert.equal(problems.length, 1)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})
