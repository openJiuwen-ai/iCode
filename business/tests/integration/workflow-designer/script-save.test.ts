// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import {
  MAX_SOURCE_BYTES, REGION_CLOSE_PREFIX, REGION_HELPERS, REGION_NODE, REGION_OPEN_PREFIX, REGION_WIRING,
  type RegionName, type ScriptPart,
} from '../../../domain/workflow-designer/src/client/script-model.js'
import {
  checkAdmission, ensureWindowsCurrentUserOwner, parseWindowsOwnerSid, parseWindowsUserSid, resolveGlobalWorkflowsDir, spliceRegions, writeScriptFile,
  type WindowsCommandRunner,
} from '../../../domain/workflow-designer/src/client/script-save.js'
import { resolveSessionsRoot } from '../../../domain/workflow-designer/src/client/sessions.js'

async function capture(work: () => Promise<unknown>): Promise<Error> {
  try {
    await work()
  } catch (error) {
    return error as Error
  }
  throw new Error('expected the call to reject')
}

async function temporary(label: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `wd-save-${label}-`)))
}


caseTest('resolveGlobalWorkflowsDir derives <platform config dir>/workflows and ignores the session root override', { category: 'unit', reason: 'Chrys reads global scripts from the platform config dir (foundation/platform config_dir), while CHRYS_SESSION_ROOT_DIR only moves sessions: writing to <session root>/workflows would put saved scripts where the engine never looks, so the two rules must not be conflated.' }, () => {
  assert.equal(resolveGlobalWorkflowsDir({ env: {}, platform: 'darwin', home: '/home/tester' }), join('/home/tester', '.chrys', 'workflows'))
  assert.equal(resolveGlobalWorkflowsDir({ env: {}, platform: 'linux', home: '/home/tester' }), join('/home/tester', '.chrys', 'workflows'))
  assert.equal(resolveGlobalWorkflowsDir({ env: {}, platform: 'win32', home: '/home/tester' }), join('/home/tester', 'AppData', 'Roaming', 'chrys', 'workflows'))
  assert.equal(resolveGlobalWorkflowsDir({ env: { CHRYS_SESSION_ROOT_DIR: '/srv' }, platform: 'darwin', home: '/home/tester' }), join('/home/tester', '.chrys', 'workflows'))
  assert.equal(resolveSessionsRoot({ env: { CHRYS_SESSION_ROOT_DIR: '/srv' }, platform: 'darwin', home: '/home/tester' }), join('/srv', 'sessions'))
})


caseTest('checkAdmission passes a plain owner-only file and reports why', { category: 'unit', reason: 'The happy path is the engine readable case; the notes are the evidence that the same gates were actually evaluated.' }, async () => {
  const dir = await temporary('admit-ok')
  try {
    const path = join(dir, 'brief.py')
    await writeFile(path, 'x = 1\n', { mode: 0o600 })
    const result = await checkAdmission(path)
    assert.equal(result.ok, true)
    assert.equal(result.ok && result.notes.length > 0, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('checkAdmission rejects a symlink, a directory and an oversize file with distinct codes', { category: 'unit', reason: 'These are exactly the shapes Chrys skips; each needs its own code so the UI can explain the specific fault instead of a generic failure.' }, async () => {
  const dir = await temporary('admit-bad')
  try {
    const real = join(dir, 'real.py')
    await writeFile(real, 'x = 1\n', { mode: 0o600 })
    const link = join(dir, 'link.py')
    await symlink(real, link)
    const linked = await checkAdmission(link)
    assert.equal(linked.ok, false)
    assert.equal(linked.ok === false && linked.issues[0].code, 'symlink')

    const sub = join(dir, 'a-directory')
    await mkdir(sub)
    const directory = await checkAdmission(sub)
    assert.equal(directory.ok, false)
    assert.equal(directory.ok === false && directory.issues[0].code, 'not-regular-file')

    const big = join(dir, 'big.py')
    await writeFile(big, '')
    await truncate(big, MAX_SOURCE_BYTES + 1)
    const oversized = await checkAdmission(big)
    assert.equal(oversized.ok, false)
    assert.equal(oversized.ok === false && oversized.issues[0].code, 'too-large')
    assert.equal((await lstat(big)).size, MAX_SOURCE_BYTES + 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('admission tolerates symlinked ancestors but still refuses the target itself being a symlink', { category: 'unit', reason: 'Chrys resolves the parent chain before opening a source (discovery.py read_source does path.parent.resolve()), so _validate_link_free_parent never sees a symlinked ancestor; only the file itself is bound by O_NOFOLLOW. Refusing ancestors would be stricter than the engine and would block saving under $TMPDIR-style paths (macOS /var) — the save-scope real-engine case lists such a script successfully.' }, async () => {
  const base = await temporary('admit-parent')
  try {
    const real = join(base, 'real-dir')
    await mkdir(real)
    const link = join(base, 'link-dir')
    await symlink(real, link)

    const fresh = join(link, 'brief.py')
    const result = await checkAdmission(fresh)
    assert.equal(result.ok, true)
    assert.deepEqual(await writeScriptFile(fresh, 'x = 1\n'), { replaced: false, bytes: 6 })
    assert.equal(await readFile(join(real, 'brief.py'), 'utf8'), 'x = 1\n')

    const linked = join(real, 'linked.py')
    await symlink(join(real, 'brief.py'), linked)
    const linkedResult = await checkAdmission(linked)
    assert.equal(linkedResult.ok, false)
    assert.equal(linkedResult.ok === false && linkedResult.issues.some(issue => issue.code === 'symlink'), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('admission looks at the target only: an ancestor two levels up being a symlink changes nothing', { category: 'unit', reason: 'The rule that would apply the engine parent-chain check to the unresolved path is wrong for both existing and new targets, so both must be admitted (the engine canonicalizes before validating).' }, async () => {
  const base = await temporary('admit-chain')
  try {
    await mkdir(join(base, 'real', 'sub'), { recursive: true })
    const link = join(base, 'link')
    await symlink(join(base, 'real'), link)

    const existing = join(link, 'sub', 'brief.py')
    await writeFile(join(base, 'real', 'sub', 'brief.py'), 'x = 1\n', { mode: 0o600 })
    assert.equal((await checkAdmission(existing)).ok, true, '已存在的目标照常准入')

    const fresh = join(link, 'sub', 'new.py')
    assert.equal((await checkAdmission(fresh)).ok, true, '不存在的目标照常准入')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('writeScriptFile refuses to create a target larger than the engine byte ceiling', { category: 'unit', reason: 'The engine reads at most MAX_SOURCE_BYTES and skips a larger script (it simply does not exist to discovery). An existing target is size-checked in checkAdmission, but a brand-new one is not, so the write path must reject the payload.' }, async () => {
  const dir = await temporary('write-new-big')
  try {
    const path = join(dir, 'brief.py')
    const oversized = 'x'.repeat(MAX_SOURCE_BYTES + 1)
    const error = await capture(() => writeScriptFile(path, oversized))
    assert.match(error.message, /超过引擎上限/)
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


caseTest('writeScriptFile creates an owner-only file whose bytes match exactly', { category: 'unit', reason: 'The mode must survive umask and the bytes must round-trip including non-ASCII, or the engine would read a different script than the one the plugin showed.' }, async () => {
  const dir = await temporary('write-new')
  try {
    const path = join(dir, 'brief.py')
    const text = '# 需求评审\n\ndef collect(value):\n    return value.text.strip()  # héllo\n'
    const result = await writeScriptFile(path, text)
    assert.deepEqual(result, { replaced: false, bytes: Buffer.byteLength(text, 'utf8') })
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await readFile(path)).equals(Buffer.from(text, 'utf8')), true)
    assert.deepEqual(await readdir(dir), ['brief.py'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('writeScriptFile replaces an existing file, reports it and re-applies 0600 over a loosened mode', { category: 'unit', reason: 'An overwrite is a distinct outcome from a create; the previous file may carry default permissions, so chmod must tighten it back to owner-only.' }, async () => {
  const dir = await temporary('write-replace')
  try {
    const path = join(dir, 'brief.py')
    await writeFile(path, 'old', { mode: 0o644 })
    await chmod(path, 0o644)
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o644)

    const text = 'new = 1\n'
    const result = await writeScriptFile(path, text)
    assert.deepEqual(result, { replaced: true, bytes: Buffer.byteLength(text, 'utf8') })
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal(await readFile(path, 'utf8'), text)
    assert.deepEqual(await readdir(dir), ['brief.py'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('writeScriptFile leaves no file at all when admission fails', { category: 'unit', reason: 'A rejected write must not leave a partial or temporary artefact behind, or a later scan could pick up a broken script.' }, async () => {
  const dir = await temporary('write-refuse')
  try {
    const real = join(dir, 'real.py')
    await writeFile(real, 'keep\n')
    const link = join(dir, 'link.py')
    await symlink(real, link)

    const symlinkError = await capture(() => writeScriptFile(link, 'nope\n'))
    assert.match(symlinkError.message, /准入失败/)
    assert.match(symlinkError.message, /symlink/)
    assert.equal(await readFile(real, 'utf8'), 'keep\n')

    const big = join(dir, 'big.py')
    await writeFile(big, '')
    await truncate(big, MAX_SOURCE_BYTES + 1)
    const sizeError = await capture(() => writeScriptFile(big, 'tiny\n'))
    assert.match(sizeError.message, /too-large/)

    assert.deepEqual((await readdir(dir)).sort(), ['big.py', 'link.py', 'real.py'])
    assert.equal((await lstat(big)).size, MAX_SOURCE_BYTES + 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


const HEAD = '# /// script\n# 需求评审\n\n# ///\n\nfrom chrys.workflows import WorkflowBuilder\n\n'
const BETWEEN = '\n# 说明：节点区间外的内容一个字都不能动\n\n'
const TAIL = '\n# 文件末尾\n'
const NODE_TEXT = 'def collect(value):\n    return value'
const WIRING_TEXT = 'wf = WorkflowBuilder("Brief")\nworkflow = wf.build()'

function sampleDocument(): ScriptPart[] {
  return [
    { kind: 'raw', text: HEAD },
    { kind: 'region', region: REGION_NODE, name: 'collect', text: NODE_TEXT },
    { kind: 'raw', text: BETWEEN },
    { kind: 'region', region: REGION_WIRING, name: null, text: WIRING_TEXT },
    { kind: 'raw', text: TAIL },
  ]
}

function segment(text: string): ScriptPart[] {
  const parts: ScriptPart[] = []
  let cursor = 0
  for (;;) {
    const openAt = text.indexOf(REGION_OPEN_PREFIX, cursor)
    if (openAt < 0) {
      parts.push({ kind: 'raw', text: text.slice(cursor) })
      return parts
    }
    parts.push({ kind: 'raw', text: text.slice(cursor, openAt) })
    const lineEnd = text.indexOf('\n', openAt)
    const label = text.slice(openAt + REGION_OPEN_PREFIX.length, lineEnd)
    const closeAt = text.indexOf(`\n${REGION_CLOSE_PREFIX}${label}`, lineEnd)
    parts.push({
      kind: 'region',
      region: (label.includes(':') ? label.slice(0, label.indexOf(':')) : label) as RegionName,
      name: label.includes(':') ? label.slice(label.indexOf(':') + 1) : null,
      text: text.slice(lineEnd + 1, closeAt),
    })
    cursor = closeAt + 1 + REGION_CLOSE_PREFIX.length + label.length
  }
}

caseTest('spliceRegions rewrites only the named region and keeps every raw byte verbatim', { category: 'unit', reason: 'Only marked interiors may change; comments, blank lines and non-ASCII outside them must survive byte-for-byte or the plugin would silently rewrite hand-written code.' }, () => {
  const replacement = 'def collect(value):\n    return value.data'
  const out = spliceRegions(sampleDocument(), [{ region: REGION_NODE, name: 'collect', text: replacement }])
  assert.equal(out, [
    HEAD,
    `${REGION_OPEN_PREFIX}node:collect\n${replacement}\n${REGION_CLOSE_PREFIX}node:collect`,
    BETWEEN,
    `${REGION_OPEN_PREFIX}wiring\n${WIRING_TEXT}\n${REGION_CLOSE_PREFIX}wiring`,
    TAIL,
  ].join(''))
})

caseTest('spliceRegions is stable: re-segmenting the result and splicing again returns the same text', { category: 'unit', reason: 'The save path must be idempotent — writing an unchanged model must not drift, so the produced markers have to re-split to the same regions with the same interiors.' }, () => {
  const changes: { region: RegionName; name: string | null; text: string }[] = [
    { region: REGION_NODE, name: 'collect', text: 'def collect(value):\n    return value.data' },
    { region: REGION_WIRING, name: null, text: 'wf = WorkflowBuilder("Brief")\nworkflow = wf.build()  # touched' },
  ]
  const first = spliceRegions(sampleDocument(), changes)
  const resegmented = segment(first)
  assert.deepEqual(resegmented.filter(part => part.kind === 'region').map(part => part.kind === 'region' ? `${part.region}:${part.name ?? ''}` : ''), ['node:collect', 'wiring:'])
  assert.equal(spliceRegions(resegmented, changes), first)
})

caseTest('spliceRegions refuses a document without any marked region (hand-written script)', { category: 'unit', reason: 'A script with no markers is outside the plugin contract; rewriting it wholesale would destroy work, so it must fail loudly instead.' }, () => {
  const handwritten: ScriptPart[] = [{ kind: 'raw', text: 'from chrys.workflows import WorkflowBuilder\n\nwf = WorkflowBuilder("x")\n' }]
  assert.throws(() => spliceRegions(handwritten, [{ region: REGION_WIRING, name: null, text: 'x' }]), /标记区/)
})

caseTest('spliceRegions refuses a duplicated region and a change for an unknown region', { category: 'unit', reason: 'Ambiguous or drifting region identity makes a targeted rewrite undefined; both cases must be explicit errors rather than a silent pick.' }, () => {
  const duplicated: ScriptPart[] = [
    { kind: 'region', region: REGION_WIRING, name: null, text: 'a' },
    { kind: 'raw', text: '\n' },
    { kind: 'region', region: REGION_WIRING, name: null, text: 'b' },
  ]
  assert.throws(() => spliceRegions(duplicated, [{ region: REGION_WIRING, name: null, text: 'c' }]), /重复/)

  assert.throws(() => spliceRegions(sampleDocument(), [{ region: REGION_HELPERS, name: null, text: 'c' }]), /不存在/)
  assert.throws(() => spliceRegions(sampleDocument(), [{ region: REGION_NODE, name: 'missing', text: 'c' }]), /不存在/)
  assert.throws(() => spliceRegions(sampleDocument(), [
    { region: REGION_NODE, name: 'collect', text: 'one' },
    { region: REGION_NODE, name: 'collect', text: 'two' },
  ]), /多次/)
})


caseTest('parseWindowsUserSid and parseWindowsOwnerSid extract SIDs and reject malformed output', { category: 'unit', reason: 'Elevated Windows accounts create files owned by BUILTIN\\Administrators while Chrys requires TokenUser SID ownership; SID parsing must stay locale-independent and fail loudly on unexpected output.' }, () => {
  assert.equal(parseWindowsUserSid('"ecs-a984\\administrator","S-1-5-21-3879402450-1421330806-1236426811-500"\r\n'), 'S-1-5-21-3879402450-1421330806-1236426811-500')
  assert.equal(parseWindowsUserSid('"CORP\\测试 ""用户""","S-1-5-21-100-200-300-1005"\n'), 'S-1-5-21-100-200-300-1005')
  assert.throws(() => parseWindowsUserSid(''), /无法从 whoami 输出解析/)
  assert.throws(() => parseWindowsUserSid('ERROR: invalid output'), /无法从 whoami 输出解析/)
  assert.equal(parseWindowsOwnerSid('S-1-5-21-3879402450-1421330806-1236426811-1005\r\n'), 'S-1-5-21-3879402450-1421330806-1236426811-1005')
  assert.equal(parseWindowsOwnerSid('S-1-5-32-544\n'), 'S-1-5-32-544')
  assert.throws(() => parseWindowsOwnerSid(''), /无法解析 Windows 文件属主 SID/)
  assert.throws(() => parseWindowsOwnerSid('BUILTIN\\Administrators'), /无法解析 Windows 文件属主 SID/)
})

caseTest('ensureWindowsCurrentUserOwner skips icacls when already owned by TokenUser SID and aligns via icacls when mismatched', { category: 'unit', reason: 'Standard non-elevated Windows users own newly created files and lack SeRestorePrivilege for icacls /setowner, while elevated administrators create files owned by BUILTIN\\Administrators and must align ownership without swallowing failures.' }, async () => {
  const sameOwnerCalls: Array<{ binary: string; args?: string[]; pathEnv?: string }> = []
  const sameOwnerRunner: WindowsCommandRunner = async (binary, options) => {
    sameOwnerCalls.push({ binary, args: options?.args, pathEnv: options?.env?.ICODE_WORKFLOW_OWNER_PATH })
    if (binary.endsWith('whoami.exe')) {
      return { code: 0, stdout: '"ecs-a984\\icode-e2e","S-1-5-21-1-2-3-1005"\r\n', stderr: '', truncated: false, timedOut: false }
    }
    if (binary.endsWith('powershell.exe')) {
      return { code: 0, stdout: 'S-1-5-21-1-2-3-1005\r\n', stderr: '', truncated: false, timedOut: false }
    }
    throw new Error(`unexpected binary: ${binary}`)
  }
  await ensureWindowsCurrentUserOwner('C:\\repo\\协作验收\\.chrys\\workflows\\demo.py', { runner: sameOwnerRunner, systemRoot: 'C:\\Windows' })
  assert.equal(sameOwnerCalls.length, 2)
  assert.equal(sameOwnerCalls.some(c => c.binary.endsWith('icacls.exe')), false)
  assert.equal(sameOwnerCalls.find(c => c.binary.endsWith('powershell.exe'))?.pathEnv, 'C:\\repo\\协作验收\\.chrys\\workflows\\demo.py')

  const calls: Array<{ binary: string; args?: string[] }> = []
  const okRunner: WindowsCommandRunner = async (binary, options) => {
    calls.push({ binary, args: options?.args })
    if (binary.endsWith('whoami.exe')) {
      return { code: 0, stdout: '"ecs-a984\\administrator","S-1-5-21-1-2-3-500"\r\n', stderr: '', truncated: false, timedOut: false }
    }
    if (binary.endsWith('powershell.exe')) {
      return { code: 0, stdout: 'S-1-5-32-544\r\n', stderr: '', truncated: false, timedOut: false }
    }
    return { code: 0, stdout: 'processed 1 files', stderr: '', truncated: false, timedOut: false }
  }
  await ensureWindowsCurrentUserOwner('C:\\repo\\.chrys\\workflows\\demo.py', { runner: okRunner, systemRoot: 'C:\\Windows' })
  assert.deepEqual(calls.map(c => c.binary), [
    join('C:\\Windows', 'System32', 'whoami.exe'),
    join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    join('C:\\Windows', 'System32', 'icacls.exe'),
  ])
  assert.deepEqual(calls[2], { binary: join('C:\\Windows', 'System32', 'icacls.exe'), args: ['C:\\repo\\.chrys\\workflows\\demo.py', '/setowner', '*S-1-5-21-1-2-3-500', '/Q'] })

  const failRunner: WindowsCommandRunner = async binary => {
    if (binary.endsWith('whoami.exe')) {
      return { code: 0, stdout: '"ecs-a984\\administrator","S-1-5-21-1-2-3-500"\r\n', stderr: '', truncated: false, timedOut: false }
    }
    if (binary.endsWith('powershell.exe')) {
      return { code: 0, stdout: 'S-1-5-32-544\r\n', stderr: '', truncated: false, timedOut: false }
    }
    return { code: 5, stdout: '', stderr: 'Access is denied', truncated: false, timedOut: false }
  }
  const err = await capture(() => ensureWindowsCurrentUserOwner('C:\\repo\\.chrys\\workflows\\demo.py', { runner: failRunner, systemRoot: 'C:\\Windows' }))
  assert.match(err.message, /设置 Windows 脚本属主失败（退出码 5/)

  const ownerQueryFailRunner: WindowsCommandRunner = async binary => (
    binary.endsWith('whoami.exe')
      ? { code: 0, stdout: '"ecs-a984\\icode-e2e","S-1-5-21-1-2-3-1005"\r\n', stderr: '', truncated: false, timedOut: false }
      : { code: 1, stdout: '', stderr: 'Get-Acl failed', truncated: false, timedOut: false }
  )
  const ownerErr = await capture(() => ensureWindowsCurrentUserOwner('C:\\repo\\.chrys\\workflows\\demo.py', { runner: ownerQueryFailRunner, systemRoot: 'C:\\Windows' }))
  assert.match(ownerErr.message, /查询 Windows 脚本属主失败（退出码 1/)
})

caseTest('writeScriptFile applies owner alignment to the temporary file before publishing and cleans up on failure', { category: 'unit', reason: 'Setting owner before link/rename guarantees target files never appear with BUILTIN\\Administrators ownership and prevents partial artifacts when ownership assignment fails.' }, async () => {
  const dir = await temporary('write-owner')
  try {
    const target = join(dir, 'demo.py')
    const seen: string[] = []
    await writeScriptFile(target, 'x = 1\n', {
      ensureOwner: async tmp => {
        seen.push(tmp)
        assert.notEqual(tmp, target)
        await assert.rejects(() => lstat(target), { code: 'ENOENT' })
      },
    })
    assert.equal(seen.length, 1)
    assert.equal(await readFile(target, 'utf8'), 'x = 1\n')

    const exclusiveTarget = join(dir, 'exclusive.py')
    const exclusiveSeen: string[] = []
    await writeScriptFile(exclusiveTarget, 'y = 2\n', {
      exclusive: true,
      ensureOwner: async tmp => {
        exclusiveSeen.push(tmp)
        assert.notEqual(tmp, exclusiveTarget)
        await assert.rejects(() => lstat(exclusiveTarget), { code: 'ENOENT' })
      },
    })
    assert.equal(exclusiveSeen.length, 1)
    assert.equal(await readFile(exclusiveTarget, 'utf8'), 'y = 2\n')

    const failErr = await capture(() => writeScriptFile(target, 'x = 999\n', {
      ensureOwner: async () => { throw new Error('simulated icacls failure') },
    }))
    assert.match(failErr.message, /simulated icacls failure/)
    assert.equal(await readFile(target, 'utf8'), 'x = 1\n')
    assert.deepEqual((await readdir(dir)).sort(), ['demo.py', 'exclusive.py'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
