// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { SCRIPT_KEY_PATTERN, checkedRequest, type ScriptCreateResult, type ScriptEntry, type ScriptsEnterRequest } from '../../../domain/workflow-designer/src/contract.js'
import { createScriptsStore, scriptKeyOf } from '../../../domain/workflow-designer/src/client/scripts-store.js'
import { parseScript } from '../../../domain/workflow-designer/src/client/script-parse.js'
import type { PythonNodeSpec } from '../../../domain/workflow-designer/src/client/script-model.js'
import type { SessionsRootOptions } from '../../../domain/workflow-designer/src/client/sessions.js'
import { pluginStateErrorCode } from '../../../../framework/shared/plugin-contracts/plugins.js'


async function temporary(label: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `wd-scripts-${label}-`)))
}

const registryPath = (dataDir: string): string => join(dataDir, 'scripts.json')

const copyPath = (dataDir: string, key: string, workflowId: string): string =>
  join(dataDir, 'scripts', key, `${workflowId}.py`)

const missingCode = async (work: () => Promise<unknown>): Promise<string | null> =>
  await work().then(() => null, (error: unknown) => (error as NodeJS.ErrnoException).code ?? null)

const failureOf = async (work: () => Promise<unknown>): Promise<Error & { code?: unknown }> => {
  const error = await work().then(() => null, (reason: unknown) => reason)
  assert.ok(error instanceof Error, 'expected the call to reject with an Error')
  return error as Error & { code?: unknown }
}

const digestOf = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

const roots = (configRoot: string): SessionsRootOptions => ({ env: {}, platform: 'darwin', home: configRoot })

function createdOf(result: ScriptCreateResult): ScriptEntry {
  if (!result.created) throw new Error(`expected creation to succeed: ${result.needsConfirmation.message}`)
  return result.entry
}

async function seedRegistry(dataDir: string, record: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(registryPath(dataDir)), { recursive: true })
  await writeFile(registryPath(dataDir), `${JSON.stringify({ version: 1, entries: { [String(record.key)]: record } }, null, 2)}\n`)
}

const handwritten = `# /// script
# requires-python = ">=3.9"
# ///
from chrys.workflows import WorkflowBuilder


def start(value):
    return value


wf = WorkflowBuilder("手写脚本")
n_start = wf.python("start", start)
wf.start(n_start)
wf.output(n_start)
workflow = wf.build()
`

async function seedScript(configRoot: string, workflowId: string, text: string): Promise<string> {
  const path = join(configRoot, '.chrys', 'workflows', `${workflowId}.py`)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  return path
}


caseTest('a fresh data directory lists no orchestration targets and writes no registry yet', { category: 'unit', reason: 'A missing scripts.json is the first-run case and must read as an empty registry: conflating missing with damaged would make a first run look like data loss, and a read that eagerly created the file would blur the line between "nothing stored" and "something stored".' }, async () => {
  const dir = await temporary('fresh')
  try {
    const store = createScriptsStore({ dataDir: dir })
    assert.deepEqual(await store.list(), [])
    assert.equal(await missingCode(() => stat(registryPath(dir))), 'ENOENT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('a damaged scripts.json fails loudly with the host state code and is never cleared', { category: 'unit', reason: 'The registry is the only map of orchestration targets and their unsaved working copies; silently replacing a damaged file with an empty registry would destroy the pointers to those copies with no way back. The PLUGIN_STATE code keeps an optional declaration from hiding the failure behind a degraded start.' }, async () => {
  const dir = await temporary('corrupt')
  try {
    const file = registryPath(dir)
    await writeFile(file, '{ this is not json')
    const jsonError = await failureOf(() => createScriptsStore({ dataDir: dir }).list())
    assert.match(jsonError.message, /不是合法 JSON/)
    assert.equal(jsonError.code, pluginStateErrorCode)
    assert.equal(await readFile(file, 'utf8'), '{ this is not json', 'a corrupt registry must be left untouched')

    await writeFile(file, JSON.stringify({ version: 2, entries: {} }))
    const versionError = await failureOf(() => createScriptsStore({ dataDir: dir }).list())
    assert.match(versionError.message, /损坏/)
    assert.equal(versionError.code, pluginStateErrorCode)

    await writeFile(file, JSON.stringify({ version: 1, entries: { 'not-a-key': { key: 'not-a-key', title: '甲', workflowId: 'a' } } }))
    const keyError = await failureOf(() => createScriptsStore({ dataDir: dir }).list())
    assert.match(keyError.message, /注册表键不合法/)
    assert.equal(keyError.code, pluginStateErrorCode)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


caseTest('script.create writes the skeleton to the target and the working copy under the path-derived key, as a global entry', { category: 'unit', reason: 'D79: the save path is fixed once and for all at creation — the key is its digest and the initial content (default skeleton) must land on the target file immediately, with the working copy byte-identical and the baseline recorded, or the entry would claim a script the engine cannot load and "unsaved" would be indistinguishable from "never created".' }, async () => {
  const dataDir = await temporary('create-data')
  const configRoot = await temporary('create-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    assert.ok(SCRIPT_KEY_PATTERN.test(entry.key), `键必须符合合同 pattern：${entry.key}`)
    assert.equal(entry.key, scriptKeyOf(scriptPath), '键=保存路径的摘要（没有草稿键）')
    assert.equal(entry.source, 'global', '路径在引擎全局工作流目录之下：作用域 global')
    assert.equal(entry.path, scriptPath)
    assert.equal(entry.entered, true)
    assert.equal(entry.workflowId, 'requirement_review')
    assert.equal(entry.title, '需求评审')
    assert.equal('unsavedChanges' in entry, false, '初始内容已写出且基线就是它：没有未保存改动')
    assert.equal('targetMissing' in entry, false, '目标当场写出，不存在目标缺失')

    const targetText = await readFile(scriptPath, 'utf8')
    const copyText = await readFile(copyPath(dataDir, entry.key, 'requirement_review'), 'utf8')
    assert.equal(copyText, targetText, '工作副本与目标逐字节相同（创建同时写出两边）')
    const parsed = parseScript(targetText, 'requirement_review')
    assert.equal(parsed.state, 'parsed')
    assert.deepEqual(parsed.model?.statements.map(statement => statement.kind), ['node', 'start', 'output'], '初始内容是单起点节点骨架（§8.3）')

    const created = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, { scriptPath?: string; scope?: string; projectDirectory?: string; sessionDirectory?: string; savedDigest?: string }> }
    const record = created.entries[entry.key]
    assert.equal(record?.scriptPath, scriptPath)
    assert.equal(record?.scope, 'global')
    assert.equal(record?.sessionDirectory, join(dataDir, 'scripts', entry.key), '建档条目含 sessionDirectory 字段')
    assert.equal(record?.savedDigest, digestOf(targetText), '初始保存基线=写出去的那份内容')
    assert.equal('projectDirectory' in (record ?? {}), false, 'global 条目不记项目目录')

    assert.deepEqual((await store.list()).map(item => item.key), [entry.key])
    assert.equal((await store.list())[0]?.source, 'global')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('script.create classifies a path outside the global workflows directory as project scope and records its directory', { category: 'unit', reason: 'The scope must match the engine\'s discovery rules (under the global workflows dir = global, anything else = project) or the entry view would argue with the engine list about where a script comes from; a path that merely shares the global directory\'s string prefix must not be misclassified, and the project entry must record the directory the target actually lives in. With the discoverable location now a hard constraint the project corpus lives under .chrys/workflows (still outside the global dir, so the classification it proves is unchanged), and the separator discipline surfaces as that gate: the workflows_extra sibling shares the global dir\'s string prefix, is neither under it nor inside a .chrys/workflows segment, and must be refused rather than silently created as global.' }, async () => {
  const dataDir = await temporary('create-project-data')
  const configRoot = await temporary('create-project-root')
  const repo = await temporary('create-project-repo')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(repo, '.chrys', 'workflows', 'code_patrol.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '巡检', workflowId: 'code_patrol', scriptPath }))
    assert.equal(entry.source, 'project', '全局目录之外的路径按 project 归类')
    assert.equal(entry.path, scriptPath)

    const created = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, { scope?: string; projectDirectory?: string }> }
    assert.equal(created.entries[entry.key]?.scope, 'project')
    assert.equal(created.entries[entry.key]?.projectDirectory, join(repo, '.chrys', 'workflows'), 'projectDirectory=目标所在目录（dirname）')
    assert.ok((await readFile(scriptPath, 'utf8')).includes('WorkflowBuilder'), 'project 目标同样当场写出')
    assert.deepEqual((await readdir(dirname(scriptPath))).filter(name => name.startsWith('.') && name.endsWith('.tmp')), [], '成功创建的目标目录不得残留 .tmp 临时文件')

    const siblingPath = join(configRoot, '.chrys', 'workflows_extra', 'code_patrol.py')
    const siblingRefusal = await failureOf(() => store.create({ action: 'script.create', title: '同名兄弟', workflowId: 'code_patrol', scriptPath: siblingPath }))
    assert.match(siblingRefusal.message, /引擎发现不了/, '前缀兄弟目录两处合法位置都不在：位置硬门拒绝，不是静默建成 global')
    const afterSibling = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, { projectDirectory?: string }> }
    assert.deepEqual(Object.keys(afterSibling.entries), [entry.key], '被拒的兄弟路径不留下任何条目')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

caseTest('script.create refuses a save location outside both discovery roots and names the two legal locations', {
  category: 'unit',
  reason: 'Hard constraint (product decision): the engine discovers workflows only under the global workflows directory and <project root>/.chrys/workflows, so a save location outside both roots yields a script that icode workflow list and the TUI will never show — it cannot be run. The store must refuse outright, ahead of the occupancy gate, with a message naming the consequence (引擎发现不了 → 无法被运行), both legal locations (the actual global dir path and <项目目录>/.chrys/workflows) and the closing 请另选位置; confirmOverwrite must not rescue it (there is no confirmation flow for the location), nothing may touch the disk (registry, target, key directory), and a project path inside the segment plus any path in the global dir still create silently.',
}, async () => {
  const dataDir = await temporary('create-discover-data')
  const configRoot = await temporary('create-discover-root')
  const repo = await temporary('create-discover-repo')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const globalDir = join(configRoot, '.chrys', 'workflows')
    const hidden = join(repo, 'flows', 'hidden_probe.py')
    const refusal = `引擎发现不了 ${join(repo, 'flows')} 下的工作流：保存位置必须在 ${globalDir} 或 <项目目录>${sep}.chrys${sep}workflows 之下（workflow list 与 TUI 只认这两处），否则无法被运行。请另选位置。`
    const blocked = await failureOf(() => store.create({ action: 'script.create', title: '隐蔽位置', workflowId: 'hidden_probe', scriptPath: hidden }))
    assert.equal(blocked.message, refusal, '消息原文：引擎发现不了 + 两个合法位置（globalDir 实际路径）+ 请另选位置')
    assert.ok(blocked.message.includes('引擎发现不了'), '后果讲清「引擎发现不了」')
    assert.ok(blocked.message.includes(globalDir), '第一处合法位置＝globalDir 的实际路径')
    assert.ok(blocked.message.includes(`<项目目录>${sep}.chrys${sep}workflows`), '第二处合法位置＝<项目目录>/.chrys/workflows')
    assert.ok(blocked.message.endsWith('请另选位置。'), '以「请另选位置」收尾')
    const forced = await failureOf(() => store.create({ action: 'script.create', title: '隐蔽位置', workflowId: 'hidden_probe', scriptPath: hidden, confirmOverwrite: true }))
    assert.equal(forced.message, refusal, 'confirmOverwrite 救不了位置硬门（先于占用门抛出）')
    assert.deepEqual(await store.list(), [])
    assert.equal(await missingCode(() => stat(registryPath(dataDir))), 'ENOENT')
    assert.equal(await missingCode(() => stat(hidden)), 'ENOENT', '目标不写出')
    assert.equal(await missingCode(() => stat(join(dataDir, 'scripts', scriptKeyOf(hidden)))), 'ENOENT', '键目录不建')

    if (sep === '/') {
      const backslash = join(repo, '.chrys\\workflows', 'weird_probe.py')
      const weird = await failureOf(() => store.create({ action: 'script.create', title: '怪目录', workflowId: 'weird_probe', scriptPath: backslash }))
      assert.ok(weird.message.includes('引擎发现不了'), '字面含反斜杠的目录名不算 .chrys/workflows 段')
      assert.equal(await missingCode(() => stat(backslash)), 'ENOENT', '怪目录不 bootstrap')
    }

    const compliant = createdOf(await store.create({ action: 'script.create', title: '合规位置', workflowId: 'compliant_probe', scriptPath: join(repo, '.chrys', 'workflows', 'compliant_probe.py') }))
    assert.equal(compliant.source, 'project', '段下路径在全局目录之外：仍是 project，但引擎发现得到')
    const global = createdOf(await store.create({ action: 'script.create', title: '全局', workflowId: 'global_probe', scriptPath: join(globalDir, 'global_probe.py') }))
    assert.equal(global.source, 'global', '全局目录之下照常 global')
    assert.deepEqual((await store.list()).map(item => item.key).sort(), [compliant.key, global.key].sort())
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

caseTest('script.create with a sourcePath starts the working copy and the target from the seed script verbatim', { category: 'unit', reason: 'Save-as (typical seed: a builtin example) must keep the engine-authored text the user picked; silently substituting the default skeleton would turn "save as" into "new blank script" while reporting success — and both the working copy and the target start from that text, since creation writes both sides at once.' }, async () => {
  const dataDir = await temporary('create-seed-data')
  const configRoot = await temporary('create-seed-root')
  try {
    const seed = await seedScript(configRoot, 'builtin_demo', handwritten)
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'saved_as.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '另存为', workflowId: 'saved_as', scriptPath, sourcePath: seed }))
    assert.equal(await readFile(copyPath(dataDir, entry.key, 'saved_as'), 'utf8'), handwritten, '工作副本以种子脚本的当前内容起稿')
    assert.equal(await readFile(scriptPath, 'utf8'), handwritten, '目标同样以种子内容写出')
    const created = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, { savedDigest?: string }> }
    assert.equal(created.entries[entry.key]?.savedDigest, digestOf(handwritten), '基线=种子内容')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('an unreadable seed fails the save-as instead of falling back to the default skeleton', { category: 'unit', reason: 'A missing seed file is a real state (the engine listed a path that is gone by the time the user clicks); a silent fallback to the skeleton would present a successful save-as that quietly discarded the content the user asked to keep — and a half-created entry would then sit in the registry pointing at it.' }, async () => {
  const dataDir = await temporary('create-gone-data')
  const configRoot = await temporary('create-gone-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'gone.py')
    const error = await failureOf(() =>
      store.create({ action: 'script.create', title: '另存为', workflowId: 'gone', scriptPath, sourcePath: join(configRoot, 'nope.py') }))
    assert.match(error.message, /读取种子脚本失败/)
    assert.deepEqual(await store.list(), [], '失败的另存为不留下半成品条目')
    assert.equal(await missingCode(() => stat(registryPath(dataDir))), 'ENOENT')
    assert.equal(await missingCode(() => stat(scriptPath)), 'ENOENT', '目标没有被创建')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('creating onto a path already owned by another entry needs confirmation, and a confirmed create replaces the entry without inheriting its session', { category: 'unit', reason: 'Taking over another entry\'s save path destroys that entry\'s unsaved working-copy edits and severs the pointer to its orchestration conversation history — both irreversible, so the first call must name the consequences (including the current owner\'s title) and only an explicit confirmOverwrite may proceed. The replacement must start clean: inheriting the old chatSessionId would point the new workflow at a conversation whose context is the discarded script.' }, async () => {
  const dataDir = await temporary('create-confirm-data')
  const configRoot = await temporary('create-confirm-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'shared.py')
    const first = createdOf(await store.create({ action: 'script.create', title: '甲', workflowId: 'shared', scriptPath }))
    const key = first.key
    const otherSessionId = '5f3e2d1c-9b4a-4c6d-8e7f-2a3b4c5d6e7f'
    await store.recordChatSession(key, otherSessionId)
    const copy = copyPath(dataDir, key, 'shared')
    const unsavedEdit = '# 会话留下的未保存编排改动\n'
    await writeFile(copy, `${await readFile(copy, 'utf8')}${unsavedEdit}`)

    const blocked = await store.create({ action: 'script.create', title: '乙', workflowId: 'shared', scriptPath })
    if (blocked.created) throw new Error('占用必须先要确认，而不是直接取代')
    assert.match(blocked.needsConfirmation.message, /已是工作流「甲」的保存位置/, '消息要点名当前占用者的标题')
    assert.match(blocked.needsConfirmation.message, /未保存编排改动清零/)
    assert.match(blocked.needsConfirmation.message, /编排对话历史的指针一并重置/)
    assert.ok((await readFile(copy, 'utf8')).endsWith(unsavedEdit), '副本没被重写')
    const untouched = await readFile(scriptPath, 'utf8')
    assert.ok(!untouched.includes(unsavedEdit), '目标没动：未保存改动只存在于副本')
    assert.match(untouched, /WorkflowBuilder\("甲"\)/, '目标还是原条目的初始内容')

    const forced = await store.create({ action: 'script.create', title: '乙', workflowId: 'shared', scriptPath, confirmOverwrite: true })
    const entry = createdOf(forced)
    assert.equal(entry.key, key, '同一路径同一个键：取代的是条目，不是新增')
    assert.equal(entry.title, '乙')
    assert.equal(await store.chatSessionId(key), undefined, '取代不继承旧条目的编排会话标识')
    const replacement = await readFile(copy, 'utf8')
    assert.ok(!replacement.includes(unsavedEdit), '未保存编排改动按承诺清零')
    assert.match(replacement, /WorkflowBuilder\("乙"\)/, '副本重写为新标题的骨架')
    assert.equal(await readFile(scriptPath, 'utf8'), replacement, '目标与工作副本同为新初始内容')
    assert.deepEqual((await store.list()).map(item => item.key), [key], '注册表里只剩取代后的那一条')
    assert.equal((await store.read(key)).unsavedChanges, false, '基线=新初始内容：取代后没有未保存改动')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('creating onto an unregistered file needs confirmation, and a confirmed create overwrites it', { category: 'unit', reason: 'A file sitting on the wanted path but absent from the registry is either a hand-written script or a leftover — both are content the plugin did not author, so the first call must say so and only an explicit confirmOverwrite may replace the bytes on disk.' }, async () => {
  const dataDir = await temporary('create-bare-data')
  const configRoot = await temporary('create-bare-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'unregistered.py')
    await mkdir(dirname(scriptPath), { recursive: true })
    await writeFile(scriptPath, '# 一份注册表没有登记的手写脚本\n')

    const blocked = await store.create({ action: 'script.create', title: '需求评审', workflowId: 'unregistered', scriptPath })
    if (blocked.created) throw new Error('裸文件占用必须先要确认')
    assert.match(blocked.needsConfirmation.message, /不在插件的注册表里/)
    assert.match(blocked.needsConfirmation.message, /覆盖其内容/)
    assert.equal(await readFile(scriptPath, 'utf8'), '# 一份注册表没有登记的手写脚本\n', '未确认之前目标保持原样')
    assert.deepEqual(await store.list(), [], '确认之前不登记条目')

    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'unregistered', scriptPath, confirmOverwrite: true }))
    const replacement = await readFile(copyPath(dataDir, entry.key, 'unregistered'), 'utf8')
    assert.equal(await readFile(scriptPath, 'utf8'), replacement, '确认后由新初始内容覆盖')
    assert.ok(!replacement.includes('# 一份注册表没有登记的手写脚本'))
    assert.deepEqual((await store.list()).map(item => item.key), [entry.key])
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('script.create refuses to silently overwrite a file that appears between the occupancy check and the write', {
  category: 'unit',
  timeout: 30_000,
  skip: process.platform === 'win32',
  reason: 'The occupancy check and the target write are separated by awaits (seed read, working-copy write, registry persist), so an external process can drop a file on the wanted path inside that window; a non-overwrite create must never turn "was absent at check time" into an overwrite — the exclusive link-based create hits EEXIST, rolls back the just-registered entry and the key directory (registry back to empty, key directory gone), degrades the answer to the bare-file confirmation instead of the write-failure wrapper, and leaves the foreign bytes byte-identical. The window is injected deterministically by parking create on a FIFO seed read (it sits after the check and before the write) and dropping the file while it is parked; registry surgery cannot reach this branch because the leftover file is answered by the occupancy check before anything is written. mkfifo keeps this case POSIX-only.',
}, async () => {
  const dataDir = await temporary('create-window-data')
  const configRoot = await temporary('create-window-root')
  const seedRoot = await temporary('create-window-seed')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'shared.py')
    const fifo = join(seedRoot, 'seed.fifo')
    spawnSync('mkfifo', [fifo])
    const external = `${handwritten}# 外部进程在窗口内落下的内容\n`

    const pending = store.create({ action: 'script.create', title: '需求评审', workflowId: 'shared', scriptPath, sourcePath: fifo })
    const writer = await open(fifo, 'w')
    await mkdir(dirname(scriptPath), { recursive: true })
    await writeFile(scriptPath, external)
    await writer.write(handwritten)
    await writer.close()

    const blocked = await pending
    if (blocked.created) throw new Error('窗口内落下的文件必须挡住非覆盖写出，而不是被静默覆盖')
    assert.equal(
      blocked.needsConfirmation.message,
      `目标文件已存在（${scriptPath}）：它不在插件的注册表里（可能是手写脚本或残留文件），继续创建将覆盖其内容。`,
      '排他撞 EEXIST 回滚后，如实降级为裸文件占用确认（不落「创建已登记，但目标脚本写入失败」的包装）',
    )
    const registry = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, unknown> }
    assert.deepEqual(Object.keys(registry.entries), [], '撞 TargetExistsError 时回滚刚登记的条目')
    assert.equal(await missingCode(() => stat(join(dataDir, 'scripts', scriptKeyOf(scriptPath)))), 'ENOENT', '键目录随回滚一并清掉')
    assert.equal(await readFile(scriptPath, 'utf8'), external, '窗口内出现的外部文件一个字节都没动')
    const leftovers = await readdir(dirname(scriptPath))
    assert.deepEqual(leftovers.filter(name => name.endsWith('.tmp') && name.startsWith('.')), [], 'EEXIST 路径的临时文件必须清掉，不得残留')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
    await rm(seedRoot, { recursive: true, force: true })
  }
})

caseTest('a save location outside both discovery roots is refused even when the path is occupied, before any overwrite confirmation', {
  category: 'unit',
  reason: 'The location gate runs ahead of loadRegistry and occupancy detection: an outside path that is already an entry\'s save location (only reachable as a pre-gate legacy registry — create itself can no longer produce one) or that holds a bare unregistered file must still be refused with the location error, never answered with a takeover or overwrite confirmation (the refusal names neither 占用 nor 覆盖), and confirmOverwrite must not bypass it — the flag belongs to the occupancy gate the refusal never reaches. Nothing may be written or taken over: the seeded entry keeps its working copy and the stray file keeps its bytes.',
}, async () => {
  const dataDir = await temporary('create-takeover-data')
  const configRoot = await temporary('create-takeover-root')
  const repo = await temporary('create-takeover-repo')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const globalDir = join(configRoot, '.chrys', 'workflows')
    const refusal = `引擎发现不了 ${join(repo, 'flows')} 下的工作流：保存位置必须在 ${globalDir} 或 <项目目录>${sep}.chrys${sep}workflows 之下（workflow list 与 TUI 只认这两处），否则无法被运行。请另选位置。`
    const occupied = join(repo, 'flows', 'shared.py')
    const key = scriptKeyOf(occupied)
    const directory = join(dataDir, 'scripts', key)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'shared.py'), handwritten)
    await seedRegistry(dataDir, { key, title: '甲', workflowId: 'shared', scriptPath: occupied, scope: 'project', sessionDirectory: directory })
    const bare = join(repo, 'flows', 'stray.py')
    await mkdir(join(repo, 'flows'), { recursive: true })
    await writeFile(bare, '# 一份注册表没有登记的手写脚本\n')

    const blockedEntry = await failureOf(() => store.create({ action: 'script.create', title: '乙', workflowId: 'shared', scriptPath: occupied }))
    assert.equal(blockedEntry.message, refusal, '占用撞上位置硬门：照样抛位置错误（不是取代确认）')
    assert.equal(blockedEntry.message.includes('取代'), false, '不提覆盖后果')
    assert.equal(blockedEntry.message.includes('已是工作流'), false, '不提占用者')
    const forcedEntry = await failureOf(() => store.create({ action: 'script.create', title: '乙', workflowId: 'shared', scriptPath: occupied, confirmOverwrite: true }))
    assert.equal(forcedEntry.message, refusal, 'confirmOverwrite 不适用于位置硬门（先于占用检测抛出）')
    const blockedBare = await failureOf(() => store.create({ action: 'script.create', title: '乙', workflowId: 'stray', scriptPath: bare }))
    assert.equal(blockedBare.message, refusal, '裸文件占用同样被位置硬门拦下')
    assert.equal(blockedBare.message.includes('覆盖其内容'), false, '不提裸文件覆盖后果')

    const listed = await store.list()
    assert.deepEqual(listed.map(item => item.key), [key], '段外的占用条目原样保留，没有被取代')
    assert.equal(listed[0]?.title, '甲')
    assert.equal(await readFile(join(directory, 'shared.py'), 'utf8'), handwritten, '占用条目的工作副本没被重写')
    assert.equal(await readFile(bare, 'utf8'), '# 一份注册表没有登记的手写脚本\n', '裸文件原样保留')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

caseTest('script.create refuses an unsafe id and a save path that is not an absolute .py file, each at the gate that owns it', { category: 'unit', reason: 'D79 fixes the save path at creation, so an unsafe spelling must never become a registry key. The absolute-path requirement is enforced at the contract boundary (`checkedRequest`) — the store normalises through `resolve()` before its own check — while the store re-validates the script id and the `.py` suffix because it is also called directly, not only through the contract. Every refusal happens before anything is written to disk.' }, async () => {
  const dataDir = await temporary('create-refuse-data')
  const configRoot = await temporary('create-refuse-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    assert.throws(
      () => checkedRequest({ action: 'script.create', title: '甲', workflowId: 'ok_id', scriptPath: 'flows/ok_id.py' }),
      /must be an absolute path/,
    )

    const badId = await failureOf(() => store.create({ action: 'script.create', title: '非法', workflowId: 'Bad-Id', scriptPath: join(configRoot, 'flows', 'ok_id.py') }))
    assert.match(badId.message, /invalid script id/)
    const badSuffix = await failureOf(() => store.create({ action: 'script.create', title: '甲', workflowId: 'ok_id', scriptPath: join(configRoot, 'flows', 'ok_id.txt') }))
    assert.match(badSuffix.message, /保存路径必须是绝对路径且以 .py 结尾/)

    assert.equal(await missingCode(() => stat(registryPath(dataDir))), 'ENOENT')
    assert.equal(await missingCode(() => stat(join(configRoot, 'flows'))), 'ENOENT')
    assert.deepEqual(await store.list(), [])
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})


caseTest('scripts.enter copies the source verbatim, records the saved baseline and takes the scope from the engine source', { category: 'unit', reason: 'Entering is a copy, not a move, and the recorded digest is the alignment baseline for both "unsaved changes" and "changed outside the plugin" — without it those two facts become indistinguishable or invisible, and the entry would owe its scope to a guess instead of the engine\'s own list.' }, async () => {
  const dataDir = await temporary('enter-data')
  const configRoot = await temporary('enter-root')
  const repo = await temporary('enter-repo')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const sourcePath = await seedScript(configRoot, 'shared', handwritten)
    const entry = await store.enter({ action: 'scripts.enter', scriptPath: sourcePath, workflowId: 'shared', title: '共享脚本', source: 'global' })
    assert.equal(entry.key, scriptKeyOf(sourcePath), '已存在脚本的键是其路径摘要的前 16 位（§5）')
    assert.equal(entry.source, 'global')
    assert.equal(entry.path, sourcePath)
    assert.equal(entry.entered, true)
    assert.equal('unsavedChanges' in entry, false, '刚进入的副本与目标逐字节相同，没有未保存改动')
    assert.equal(await readFile(copyPath(dataDir, entry.key, 'shared'), 'utf8'), handwritten, '工作副本必须是源脚本的逐字节拷贝')
    const entered = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, { sessionDirectory?: string }> }
    assert.equal(entered.entries[entry.key]?.sessionDirectory, join(dataDir, 'scripts', entry.key), '进入建档同样把 sessionDirectory 定名写进注册表')

    const projectPath = await seedScript(repo, 'scoped', handwritten)
    const projectEntry = await store.enter({ action: 'scripts.enter', scriptPath: projectPath, workflowId: 'scoped', title: '项目脚本', source: 'project' })
    assert.equal(projectEntry.source, 'project', '引擎给的来源成为注册表条目的作用域')
    assert.equal(projectEntry.key, scriptKeyOf(projectPath))
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

caseTest('entering an engine-unconfirmed script derives the registry title from the file, falling back to the workflow id', {
  category: 'unit',
  reason: 'The engine list reports only previously confirmed metadata, so an unconfirmed .py legitimately carries an empty title even though its WorkflowBuilder title is right there in the file; requiring a non-empty one at the enter gate turned every fresh hand-written or copied workflow into an unopenable "title is required" that misled the user about the file. Entering must depend only on the file and the registry: the display name is derived from the file\'s WorkflowBuilder title (the same static parse the orchestrator uses, never executing code), a script outside the parseable subset falls back to the engine\'s stable identity for it (the workflow id), and a non-empty engine-observed title stays verbatim under the observed origin so a later confirmation can upgrade it. The contract pair is asserted in the same breath: enter accepts an empty or missing title while create still rejects one (the form rule is untouched).',
}, async () => {
  const dataDir = await temporary('enter-title-data')
  const configRoot = await temporary('enter-title-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const derivedPath = await seedScript(configRoot, 'derived_flow', handwritten)
    const derived = await store.enter({ action: 'scripts.enter', scriptPath: derivedPath, workflowId: 'derived_flow', title: '', source: 'global' })
    assert.equal(derived.title, '手写脚本', '空引擎观察值：登记名从文件的 WorkflowBuilder 静态派生')
    assert.equal(derived.entered, true)

    const plainPath = await seedScript(configRoot, 'plain_flow', 'print("not a workflow")\n')
    const plain = await store.enter({ action: 'scripts.enter', scriptPath: plainPath, workflowId: 'plain_flow', title: '', source: 'project' })
    assert.equal(plain.title, 'plain_flow', '解析不出 WorkflowBuilder 标题：登记名回退 workflowId')
    assert.equal(plain.source, 'project')

    const observedPath = await seedScript(configRoot, 'observed_flow', handwritten)
    const observed = await store.enter({ action: 'scripts.enter', scriptPath: observedPath, workflowId: 'observed_flow', title: '引擎台账名', source: 'global' })
    assert.equal(observed.title, '引擎台账名')

    const missingPath = await seedScript(configRoot, 'no_title_field', handwritten)
    const parsed = checkedRequest({ action: 'scripts.enter', scriptPath: missingPath, workflowId: 'no_title_field', source: 'global' }) as ScriptsEnterRequest
    assert.equal(parsed.title, '', '缺省 title 按空观察值放行（引擎台账合法缺记录）')
    assert.equal((await store.enter(parsed)).title, '手写脚本')
    assert.throws(
      () => checkedRequest({ action: 'script.create', title: '', workflowId: 'never_flow', scriptPath: join(configRoot, '.chrys', 'workflows', 'never_flow.py') }),
      /title is required/,
      'create 的 title 是表单输入：空值照旧拒绝',
    )

    const user = createdOf(await store.create({ action: 'script.create', title: '用户起的名', workflowId: 'user_flow', scriptPath: join(configRoot, '.chrys', 'workflows', 'user_flow.py') }))

    const registry = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, { title?: string; titleOrigin?: string }> }
    assert.equal(registry.entries[derived.key]?.title, '手写脚本')
    assert.equal(registry.entries[derived.key]?.titleOrigin, 'derived')
    assert.equal(registry.entries[plain.key]?.titleOrigin, 'fallback')
    assert.equal(registry.entries[observed.key]?.titleOrigin, 'observed')
    assert.equal(registry.entries[user.key]?.titleOrigin, 'user')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('observed engine titles upgrade derived and fallback names, never the user-chosen one, idempotently', {
  category: 'unit',
  reason: 'After the user previews and confirms a workflow in the TUI, the engine ledger holds the authoritative title read by executing the real top-level code — it resolves shapes a static parse cannot (e.g. a constant title). The overview join must adopt it: a fallback or derived name upgrades, a matching observation writes nothing (idempotent), an empty observation (still unconfirmed) changes nothing, an unmatched path is ignored, and the name the user typed in this product\'s new-workflow dialog stays — this product\'s display naming wins over engine metadata. Legacy records without the origin field count as adoptable: the project is unreleased and pre-existing enter records were engine-sourced anyway. Adoption persists (a fresh store reads the upgraded names) and records the observed origin.',
}, async () => {
  const dataDir = await temporary('adopt-data')
  const configRoot = await temporary('adopt-root')
  try {
    const legacyPath = await seedScript(configRoot, 'legacy_flow', 'print("legacy")\n')
    await seedRegistry(dataDir, { key: scriptKeyOf(legacyPath), title: '旧记录名', workflowId: 'legacy_flow', scriptPath: legacyPath, scope: 'global' })
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const fallbackPath = await seedScript(configRoot, 'fallback_flow', 'print("not a workflow")\n')
    const fallback = await store.enter({ action: 'scripts.enter', scriptPath: fallbackPath, workflowId: 'fallback_flow', title: '', source: 'global' })
    const derivedPath = await seedScript(configRoot, 'derived_flow', handwritten)
    const derived = await store.enter({ action: 'scripts.enter', scriptPath: derivedPath, workflowId: 'derived_flow', title: '', source: 'global' })
    const user = createdOf(await store.create({ action: 'script.create', title: '用户起的名', workflowId: 'user_flow', scriptPath: join(configRoot, '.chrys', 'workflows', 'user_flow.py') }))

    const observed = new Map([
      [fallbackPath, '确认后的权威名'],
      [derivedPath, '手写脚本'],
      [(user.path ?? ''), '引擎想改的名'],
      [legacyPath, '旧记录新名'],
      [join(configRoot, '.chrys', 'workflows', 'unregistered.py'), '无关路径'],
    ])
    const adopted = await store.listAdoptingObservedTitles(observed)
    const titleOf = (key: string): string => String(adopted.find(entry => entry.key === key)?.title)
    assert.equal(titleOf(fallback.key), '确认后的权威名', 'fallback 登记名升级为引擎确认后的权威标题')
    assert.equal(titleOf(derived.key), '手写脚本', 'derived 与观察值一致：标题不变')
    assert.equal(titleOf(user.key), '用户起的名', 'user 登记名（新建弹窗里用户起的名字）不随引擎观察值回流')
    assert.equal(titleOf(scriptKeyOf(legacyPath)), '旧记录新名', '缺 titleOrigin 的旧记录按可回流处理')
    const registryAfter = await readFile(registryPath(dataDir), 'utf8')
    const entriesAfter = (JSON.parse(registryAfter) as { entries: Record<string, { titleOrigin?: string }> }).entries
    assert.equal(entriesAfter[fallback.key]?.titleOrigin, 'observed', '回流后的来源记为引擎观察值')

    const before = await stat(registryPath(dataDir))
    const again = await store.listAdoptingObservedTitles(observed)
    const after = await stat(registryPath(dataDir))
    assert.equal(await readFile(registryPath(dataDir), 'utf8'), registryAfter, '重复采纳零写入：注册表字节不变')
    assert.equal(after.mtimeMs, before.mtimeMs, '重复采纳零写入：注册表未被重写')
    assert.deepEqual(again.map(entry => entry.title).sort(), adopted.map(entry => entry.title).sort())

    const empty = await store.listAdoptingObservedTitles(new Map())
    assert.equal(empty.find(entry => entry.key === fallback.key)?.title, '确认后的权威名', '无观察值时登记名原样保留')

    const reopened = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    assert.equal((await reopened.list()).find(entry => entry.key === fallback.key)?.title, '确认后的权威名', '回流结果落在注册表，跨实例可见')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('re-entering the same scriptPath is idempotent and keeps unsaved session edits in the working copy', { category: 'unit', reason: 'The entry view derives "unsaved" from the live copy; a re-enter that re-copied the source would wipe the orchestration edits the session just made — exactly the work the user would lose without ever seeing a warning.' }, async () => {
  const dataDir = await temporary('enter-again-data')
  const configRoot = await temporary('enter-again-root')
  try {
    const sourcePath = await seedScript(configRoot, 'shared', handwritten)
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const request = { action: 'scripts.enter' as const, scriptPath: sourcePath, workflowId: 'shared', title: '共享脚本', source: 'global' }
    const first = await store.enter(request)

    const copy = copyPath(dataDir, first.key, 'shared')
    const edited = `${handwritten}# 会话补的编排改动\n`
    await writeFile(copy, edited)

    const again = await store.enter(request)
    assert.equal(again.key, first.key, '再次进入幂等复用同一条目')
    assert.equal(await readFile(copy, 'utf8'), edited, '未保存的编排改动不许被重抄覆盖')
    assert.equal(again.unsavedChanges, true)
    assert.equal(await readFile(sourcePath, 'utf8'), handwritten, 'enter 是复制不是搬移：目标脚本保持原样')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('scripts.enter refuses a builtin script and points at save-as', { category: 'unit', reason: 'A builtin example belongs to the engine; entering it would bind a registry entry to a file the user must never write back to. The refusal must happen before any state is created, or a failed enter would leave a half-registered target behind.' }, async () => {
  const dataDir = await temporary('enter-builtin-data')
  const configRoot = await temporary('enter-builtin-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const error = await failureOf(() => store.enter({
      action: 'scripts.enter', scriptPath: join(configRoot, 'demo.py'), workflowId: 'demo_workflow', title: '内置', source: 'builtin',
    }))
    assert.match(error.message, /内置脚本不可编排/)
    assert.match(error.message, /以它为起点新建/)
    assert.deepEqual(await store.list(), [], '被拒绝的进入不得留下条目')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('scripts.enter refuses to overwrite a working copy the registry has no entry for', { category: 'unit', reason: 'A copy without a registry entry means real bytes were left behind (a crash between mkdir and persist, or an externally edited scripts.json); that copy may be the user\'s only unsaved orchestration work, so re-copying over it must be refused as damaged state, not "repaired" in place.' }, async () => {
  const dataDir = await temporary('enter-orphan-data')
  const configRoot = await temporary('enter-orphan-root')
  try {
    const sourcePath = await seedScript(configRoot, 'orphaned', handwritten)
    const key = scriptKeyOf(sourcePath)
    await mkdir(dirname(copyPath(dataDir, key, 'orphaned')), { recursive: true })
    const orphaned = '# 一份注册表没有条目的副本\n'
    await writeFile(copyPath(dataDir, key, 'orphaned'), orphaned)

    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const error = await failureOf(() => store.enter({ action: 'scripts.enter', scriptPath: sourcePath, workflowId: 'orphaned', title: '孤儿', source: 'global' }))
    assert.match(error.message, /已有一份工作副本/)
    assert.equal(error.code, pluginStateErrorCode)
    assert.equal(await readFile(copyPath(dataDir, key, 'orphaned'), 'utf8'), orphaned, '那份副本原样保留')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('scripts.enter refuses a path outside both discovery roots and a non-.py path', {
  category: 'unit',
  reason: 'The enter scriptPath is caller-provided "engine discovery fact", but the business side is the only one holding the filesystem: registering any absolute path would hand the registry-branch delete exactly that scriptPath to rm — enter plus delete composes into arbitrary file removal, so the entry point of that composition must be gated. The hard gate admits only the two engine discovery roots (the global workflows directory, or a .chrys/workflows segment) with a .py suffix, refusing everything else with the verbatim message naming both roots, the suffix and the closing 不是引擎发现的工作流不予编排; the refusal happens before the source file is read and before anything is registered (no entry, no registry file, no key directory, source bytes untouched), and a .txt path inside the segment is refused identically — the suffix is part of the gate, not a location detail.',
}, async () => {
  const dataDir = await temporary('enter-gate-data')
  const configRoot = await temporary('enter-gate-root')
  const repo = await temporary('enter-gate-repo')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const globalDir = join(configRoot, '.chrys', 'workflows')
    const outside = join(repo, 'flows', 'hidden_probe.py')
    const textual = join(repo, '.chrys', 'workflows', 'notes.txt')
    await mkdir(join(repo, 'flows'), { recursive: true })
    await mkdir(join(repo, '.chrys', 'workflows'), { recursive: true })
    await writeFile(outside, handwritten)
    await writeFile(textual, handwritten)

    const refusal = (path: string): string =>
      `编排入口必须在引擎发现范围之内（${globalDir} 或 <项目目录>${sep}.chrys${sep}workflows 之下，且以 .py 结尾）：${path}；不是引擎发现的工作流不予编排。`
    const blockedOutside = await failureOf(() =>
      store.enter({ action: 'scripts.enter', scriptPath: outside, workflowId: 'hidden_probe', title: '段外', source: 'project' }))
    assert.equal(blockedOutside.message, refusal(outside), '段外路径按原文拒绝：两个发现根 + .py 后缀 + 收尾句')
    const blockedTextual = await failureOf(() =>
      store.enter({ action: 'scripts.enter', scriptPath: textual, workflowId: 'notes', title: '文本', source: 'project' }))
    assert.equal(blockedTextual.message, refusal(textual), '段内但非 .py 的路径同样拒绝（后缀是门的一部分）')

    const escaped = `${join(repo, '.chrys', 'workflows')}/../../app.py`
    const escapedAbsolute = join(repo, 'app.py')
    await mkdir(dirname(escapedAbsolute), { recursive: true })
    await writeFile(escapedAbsolute, handwritten)
    const blockedEscape = await failureOf(() =>
      store.enter({ action: 'scripts.enter', scriptPath: escaped, workflowId: 'app', title: '穿越', source: 'project' }))
    assert.equal(blockedEscape.message, refusal(escapedAbsolute), '穿越路径按归一化后的真实位置拒绝（消息里是 resolve 后的路径）')
    assert.equal(await readFile(escapedAbsolute, 'utf8'), handwritten, '范围外的真实文件原样（未被读走登记）')
    assert.deepEqual((await store.list()).filter(entry => entry.path === escapedAbsolute), [], '穿越不产生条目')

    assert.deepEqual(await store.list(), [], '被拒绝的进入不留下条目')
    assert.equal(await missingCode(() => stat(registryPath(dataDir))), 'ENOENT', '注册表文件没有写出')
    assert.equal(await missingCode(() => stat(join(dataDir, 'scripts', scriptKeyOf(outside)))), 'ENOENT', '键目录不建')
    assert.equal(await readFile(outside, 'utf8'), handwritten, '源文件一个字节没动（enter 只读不写）')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})


caseTest('script.read projects the working copy into a ScriptView with the derived unsaved flag', { category: 'unit', reason: 'The view is the editing surface\'s single truth: meta state decides whether the dialogs may write at all, regions decide where, and the unsaved flag must be derived from the live copy against the baseline recorded at creation (D79 writes the target immediately) so a session edit shows up without any bookkeeping field that could drift.' }, async () => {
  const dataDir = await temporary('read-data')
  const configRoot = await temporary('read-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    const view = await store.read(entry.key)
    assert.equal(view.key, entry.key)
    assert.equal(view.title, '需求评审')
    assert.equal(view.workflowId, 'requirement_review')
    assert.equal(view.scriptScope, 'global', '作用域在创建时按路径定下')
    assert.equal(view.scriptPath, scriptPath, '视图带出创建时定下的保存路径')
    assert.equal(view.sessionScriptPath, copyPath(dataDir, entry.key, 'requirement_review'))
    assert.equal(view.unsavedChanges, false, '创建即落盘：基线就是初始内容')
    assert.equal(view.metaState, 'valid')
    assert.equal(view.state, 'parsed')
    assert.ok(view.manifest, '可解析的脚本必须带图')
    assert.equal(view.manifest.start, 'start')
    assert.deepEqual(view.regions, ['node:start', 'wiring'], '标记区是弹窗编辑的前提')
    assert.deepEqual(view.predicates, {}, '注解表只在 valid 时可信，默认脚本没有谓词')
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])

    const copy = copyPath(dataDir, entry.key, 'requirement_review')
    await writeFile(copy, `${await readFile(copy, 'utf8')}# 会话补的一行\n`)
    assert.equal((await store.read(entry.key)).unsavedChanges, true, '改了工作副本就未保存')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('a working copy the reader cannot parse is reported as unparsed, never as a fabricated graph', { category: 'unit', reason: 'The session can leave the copy mid-edit or beyond the syntax subset; the store must say "unparsed" with diagnostics and an absent meta state instead of guessing a graph the engine would never load — the entry list must not claim a valid summary either.' }, async () => {
  const dataDir = await temporary('read-broken-data')
  const configRoot = await temporary('read-broken-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    await writeFile(copyPath(dataDir, entry.key, 'requirement_review'), 'def broken(\n')

    const view = await store.read(entry.key)
    assert.equal(view.state, 'unparsed')
    assert.equal(view.metaState, 'absent')
    assert.equal(view.manifest, null, '读不出图不许装作有图')
    assert.ok(view.diagnostics.length > 0, '诊断要给出人话原因')

    const listed = await store.list()
    assert.equal(listed[0]?.metaState, 'absent', '入口列表同样不给 valid 摘要')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})


caseTest('applyEdit lands a dialog edit in the working copy and is transactional on failure', { category: 'unit', reason: 'The working copy is the single truth (§8.5): a dialog edit must be written there immediately — and only inside the named region — while an edit the model cannot place must leave the copy byte-identical instead of a half-applied version that neither the reader nor the engine can explain.' }, async () => {
  const dataDir = await temporary('edit-data')
  const configRoot = await temporary('edit-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    const copy = copyPath(dataDir, entry.key, 'requirement_review')

    const view = await store.applyEdit(entry.key, { kind: 'python', nodeId: 'start', timeoutSeconds: 45, retry: { maxAttempts: 3, backoff: 0.5 } })
    assert.equal(view.manifest?.nodes.find(node => node.id === 'start')?.timeout, 45)
    assert.deepEqual(view.manifest?.nodes.find(node => node.id === 'start')?.retry, { max_attempts: 3, backoff: 0.5 })
    assert.equal(view.regions.includes('node:start'), true, '改完之后标记区还在')
    assert.equal(view.unsavedChanges, true, '改的是工作副本，未保存徽标立刻亮起')
    const text = await readFile(copy, 'utf8')
    assert.match(text, /n_start = wf\.python\("start", start, timeout=45, retry=Retry\(max_attempts=3, backoff=0\.5\)\)/)
    assert.equal((parseScript(text, 'requirement_review').model?.statements[0] as { node: PythonNodeSpec }).node.body, 'def start(value):\n    return value', '函数体没被碰过')

    const before = text
    const refused = await failureOf(() => store.applyEdit(entry.key, { kind: 'python', nodeId: 'no_such_node', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } }))
    assert.ok(refused.message.length > 0)
    assert.equal(await readFile(copy, 'utf8'), before, '失败的编辑不落任何半成品')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('refreshScript re-annotates a session-edited copy without touching the edited code', { category: 'unit', reason: 'D22: after a chat turn the annotation must follow the new text, or the expressible surface (python node details, predicates) turns permanently read-only while the user is mid-iteration; the refresh must rewrite only the annotation line so the agent\'s changes survive byte-for-byte.' }, async () => {
  const dataDir = await temporary('refresh-data')
  const configRoot = await temporary('refresh-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    const path = copyPath(dataDir, entry.key, 'requirement_review')
    const edited = (await readFile(path, 'utf8')).replace('def start(value):', '# 会话加的注释\ndef start(value):')
    await writeFile(path, edited)

    assert.equal((await store.read(entry.key)).metaState, 'stale', '手改之后摘要对不上')

    const refreshed = await store.refreshScript(entry.key)
    assert.equal(refreshed.metaState, 'valid')
    assert.equal(refreshed.state, 'parsed')
    const text = await readFile(path, 'utf8')
    assert.match(text, /# 会话加的注释/)
    assert.equal(parseScript(text, 'requirement_review').state, 'parsed')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})


caseTest('a save writes the refreshed copy to the path fixed at creation, follows the script title and updates the baseline', { category: 'unit', reason: 'D79 leaves the save nothing to decide but content: it must write the working copy (with a refreshed annotation) to the very path fixed at creation, keep the copy identical to what went out, let the display title follow the WorkflowBuilder the session may have renamed, and re-baseline the digest — otherwise the next read would claim unsaved changes that were already saved, or the entry would drift away from its file.' }, async () => {
  const dataDir = await temporary('save-content-data')
  const configRoot = await temporary('save-content-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'rename_me.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'rename_me', scriptPath }))
    const key = entry.key
    const copy = copyPath(dataDir, key, 'rename_me')
    await writeFile(copy, (await readFile(copy, 'utf8')).replace('wf = WorkflowBuilder("需求评审")', 'wf = WorkflowBuilder("改名")'))
    const mid = await store.read(key)
    assert.equal(mid.metaState, 'stale', '会话改了 wiring 区，注解对不上')
    assert.equal(mid.unsavedChanges, true)
    assert.equal(mid.title, '需求评审', '注册表标题要等保存才跟着脚本走')

    const saved = await store.saveScript(key, {})
    assert.equal(saved.saved, true)
    assert.equal(saved.path, scriptPath, '写回创建时定下的路径')
    assert.equal(saved.replaced, true, '目标在创建时已写出：这次保存是覆盖')
    assert.equal(saved.view.key, key, '键终身：保存不换键')
    assert.equal(saved.view.title, '改名', '标题以脚本里的 WorkflowBuilder 为准')
    assert.equal(saved.view.metaState, 'valid', '保存顺手把注解刷到位')
    assert.equal(saved.view.unsavedChanges, false, '基线更新为写出去的那份')

    const targetText = await readFile(scriptPath, 'utf8')
    assert.equal(targetText, await readFile(copy, 'utf8'), '目标与工作副本一致化（保存是复制不是搬移）')
    assert.match(targetText, /WorkflowBuilder\("改名"\)/)
    assert.ok(targetText.includes('@icode-teams:meta'), '刷新后的注解也写进了目标')
    const registry = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, { title?: string; savedDigest?: string }> }
    assert.equal(registry.entries[key]?.title, '改名', '注册表标题跟着脚本更新')
    assert.equal(registry.entries[key]?.savedDigest, digestOf(targetText), '保存基线=写出去的那份内容')

    const again = await store.saveScript(key, {})
    assert.equal(again.saved, true)
    assert.equal(again.path, scriptPath, '路径终身：第二次保存还是同一个文件')
    assert.equal(again.replaced, true)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('a save with validation errors is refused and leaves the target untouched', { category: 'unit', reason: '§8.5: writing a definition the engine\'s builder would reject turns the target into a script that fails to load — the save must refuse before any byte leaves the working copy\'s side of the door, so the user can fix the copy and retry instead of shipping a broken workflow to discovery.' }, async () => {
  const dataDir = await temporary('save-invalid-data')
  const configRoot = await temporary('save-invalid-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'no_start.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '无起点', workflowId: 'no_start', scriptPath }))
    const skeleton = await readFile(scriptPath, 'utf8')
    const copy = copyPath(dataDir, entry.key, 'no_start')
    const invalid = 'from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("无起点")\nn_start = wf.python("start", start)\nwf.output(n_start)\nworkflow = wf.build()\n'
    await writeFile(copy, invalid)

    const refused = await failureOf(() => store.saveScript(entry.key, {}))
    assert.match(refused.message, /定义有校验错误，不能保存/)
    assert.match(refused.message, /start/)
    assert.equal(await readFile(scriptPath, 'utf8'), skeleton, '目标保持创建时写出的那份')
    assert.equal(await readFile(copy, 'utf8'), invalid, '工作副本原样保留，改完还能再存')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('an entered target changed outside the plugin is not overwritten without confirmation', { category: 'unit', reason: 'The enter baseline is what makes "the file changed under us" detectable at all; silently overwriting a target the user (or another tool) edited would destroy work between the copy and the save. The first save must report the conflict against the recorded baseline and only the confirmed retry may write.' }, async () => {
  const dataDir = await temporary('save-external-data')
  const configRoot = await temporary('save-external-root')
  try {
    const sourcePath = await seedScript(configRoot, 'shared', handwritten)
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const entered = await store.enter({ action: 'scripts.enter', scriptPath: sourcePath, workflowId: 'shared', title: '共享脚本', source: 'global' })

    await writeFile(sourcePath, `# 别人手改过\n${handwritten}`)
    const conflicted = await store.saveScript(entered.key, {})
    assert.equal(conflicted.saved, false)
    assert.match(conflicted.needsConfirmation?.message ?? '', /被改过/)
    assert.ok((await readFile(sourcePath, 'utf8')).startsWith('# 别人手改过'), '没确认之前目标文件保持原样')

    const forced = await store.saveScript(entered.key, { confirmOverwrite: true })
    assert.equal(forced.saved, true)
    assert.equal(await readFile(sourcePath, 'utf8'), handwritten, '确认后由工作副本覆盖')
    assert.equal(forced.view.unsavedChanges, false)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})


caseTest('deleteScript removes the registry entry, the target script and the session directory', { category: 'unit', reason: 'D80 makes deletion the explicit, irreversible end of a workflow: all three artefacts (the registry entry, the file the engine discovers, and the session directory holding the working copy plus orchestration material) must go together, or a deleted workflow would keep shadowing a recreated one or leave stray bytes that look like content.' }, async () => {
  const dataDir = await temporary('delete-data')
  const configRoot = await temporary('delete-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))

    await store.deleteScript(entry.key)
    assert.deepEqual(await store.list(), [], '条目消失')
    const registry = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, unknown> }
    assert.deepEqual(registry.entries, {}, '注册表条目已删')
    assert.equal(await missingCode(() => stat(scriptPath)), 'ENOENT', '目标脚本已删')
    assert.equal(await missingCode(() => stat(join(dataDir, 'scripts', entry.key))), 'ENOENT', '会话目录（含工作副本）已删')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('deleteScript succeeds when the target was already removed outside the plugin', { category: 'unit', reason: 'A target the engine listed can vanish at any moment (the entry view says targetMissing); deletion must still complete — the entry and the session directory are the plugin\'s own state, and refusing to clean them because a foreign file is gone would strand an undeletable row.' }, async () => {
  const dataDir = await temporary('delete-gone-data')
  const configRoot = await temporary('delete-gone-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    await rm(scriptPath)

    await store.deleteScript(entry.key)
    assert.deepEqual(await store.list(), [], '目标已被外部删除不算错误：条目照删')
    assert.equal(await missingCode(() => stat(join(dataDir, 'scripts', entry.key))), 'ENOENT', '会话目录同样清掉')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('deleteScript reports an incomplete cleanup when the target cannot be removed, after the registry entry is already gone', { category: 'unit', reason: 'The registry is the source of truth, so the entry is deleted and persisted first; whatever cleanup fails afterwards must be reported honestly instead of pretending the deletion finished — the user needs to know exactly which bytes remain (a target that is not a plain file, e.g. a directory parked on the save path, can only come from externally damaged state).' }, async () => {
  const dataDir = await temporary('delete-stuck-data')
  const configRoot = await temporary('delete-stuck-root')
  try {
    const scriptPath = join(dataDir, 'stuck.py')
    const key = scriptKeyOf(scriptPath)
    const sessionDirectory = join(dataDir, 'scripts', key)
    await mkdir(join(scriptPath, 'inner'), { recursive: true })
    await writeFile(join(scriptPath, 'inner', 'payload.py'), 'x = 1\n')
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'stuck.py'), 'def stuck(value):\n    return value\n')
    await seedRegistry(dataDir, { key, title: '卡住', workflowId: 'stuck', scriptPath, sessionDirectory })

    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const error = await failureOf(() => store.deleteScript(key))
    assert.match(error.message, /注册表条目已删，但清理未完成/)
    assert.match(error.message, /目标脚本删除失败/)
    assert.deepEqual(await store.list(), [], '条目已删：注册表是事实源')
    assert.ok((await stat(scriptPath)).isDirectory(), '删不掉的目标如实留在原处')
    assert.equal(await missingCode(() => stat(sessionDirectory)), 'ENOENT', '能删的部分（会话目录）已经删掉')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})


caseTest('a legacy draft entry without a save path cannot be saved but can still be deleted', { category: 'unit', reason: 'Pre-D79 drafts carry no save path, and with the path now fixed at creation they can never gain one — saving must say so instead of guessing. Deletion must still work (registry entry plus key directory; there is no target file to remove), or an upgraded installation would be stuck with rows the new UI can no longer even create.' }, async () => {
  const dataDir = await temporary('legacy-draft-data')
  const configRoot = await temporary('legacy-draft-root')
  try {
    const key = 'draft-0f9a1b2c-3d4e-4f5a-9b6c-1d2e3f4a5b6c'
    const keyDirectory = join(dataDir, 'scripts', key)
    await mkdir(keyDirectory, { recursive: true })
    await writeFile(join(keyDirectory, 'legacy_draft.py'), handwritten)
    await seedRegistry(dataDir, { key, title: '旧版草稿', workflowId: 'legacy_draft' })

    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const listed = await store.list()
    assert.equal(listed[0]?.source, 'draft', '无路径条目按草稿来源读出（能读能删）')
    assert.equal(listed[0]?.unsavedChanges, true, '旧草稿没有保存基线，天然未保存')

    const refused = await failureOf(() => store.saveScript(key, {}))
    assert.match(refused.message, /没有保存路径（旧版草稿条目）/)
    assert.match(refused.message, /新建一个工作流/)

    await store.deleteScript(key)
    const registry = JSON.parse(await readFile(registryPath(dataDir), 'utf8')) as { entries: Record<string, unknown> }
    assert.deepEqual(registry.entries, {}, '旧草稿条目可删')
    assert.equal(await missingCode(() => stat(keyDirectory)), 'ENOENT', '键目录一并清掉')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('a record without the sessionDirectory field (pre-decoupling layout) resolves its working copy from the key directory', { category: 'unit', reason: 'The decoupling shipped after records already existed on disk: those entries have no sessionDirectory field, and their copies live under scripts/<键> precisely because the old layout named directories after the key. Reading them must derive that directory by the old rule — a version that lost the derivation would strand every orchestration target created before the change, and the working copies (possibly the only copy of unsaved edits) would become unreachable.' }, async () => {
  const dataDir = await temporary('legacy-data')
  const configRoot = await temporary('legacy-root')
  try {
    const scriptPath = await seedScript(configRoot, 'legacy_script', handwritten)
    const key = scriptKeyOf(scriptPath)
    await mkdir(join(dataDir, 'scripts', key), { recursive: true })
    await writeFile(copyPath(dataDir, key, 'legacy_script'), handwritten)
    await seedRegistry(dataDir, { key, title: '旧布局脚本', workflowId: 'legacy_script', scriptPath, scope: 'global' })

    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const view = await store.read(key)
    assert.equal(view.sessionScriptPath, copyPath(dataDir, key, 'legacy_script'), '工作副本按旧规则从键派生的目录读出')
    assert.equal(view.unsavedChanges, true, '旧记录没带保存基线：按草稿同口径如实算作未保存')
    assert.equal(await store.sessionDirectory(key), join(dataDir, 'scripts', key), '会话目录同样按旧规则派生')
    assert.deepEqual((await store.list()).map(item => item.key), [key], '入口列表照常联出旧记录')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})


caseTest('recording a chat session is idempotent per value and forgetting one is safe to repeat', { category: 'unit', reason: 'The recorded id is the only handle for restoring an orchestration conversation (§3.3): a rewrite that dropped it would lose the history silently, while rewriting on every message would churn the registry for no reason — an unchanged value must not write at all, and forgetting must tolerate being called when nothing is recorded.' }, async () => {
  const dataDir = await temporary('chat-data')
  const configRoot = await temporary('chat-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    const file = registryPath(dataDir)
    await store.recordChatSession(entry.key, 'aaaaaaaaaaaa')
    const written = await stat(file)

    await delay(30)
    await store.recordChatSession(entry.key, 'aaaaaaaaaaaa')
    assert.equal((await stat(file)).mtimeMs, written.mtimeMs, '同值幂等：不重写注册表')

    await store.recordChatSession(entry.key, 'bbbbbbbbbbbb')
    assert.equal(await store.chatSessionId(entry.key), 'bbbbbbbbbbbb')

    await store.forgetChatSession(entry.key)
    assert.equal(await store.chatSessionId(entry.key), undefined, '引擎说这条会话已经不存在时，记下的 id 要被清掉')
    await store.forgetChatSession(entry.key)
    assert.equal(await store.chatSessionId(entry.key), undefined, '没记过就是空操作，不报错')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('session accounting by directory hits the current entry for both recording and forgetting', { category: 'unit', reason: 'The persistence callbacks (onFirstPrompt/onMissingSession) address the entry by its session directory rather than by the registry key: the directory is named at filing time and the two are one-to-one, so accounting through it must hit the current entry — recording a session id or clearing a dead one both land on the entry that owns the working copy and the conversation material.' }, async () => {
  const dataDir = await temporary('account-data')
  const configRoot = await temporary('account-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    const directory = await store.sessionDirectory(entry.key)

    await store.recordChatSessionAtDirectory(directory, 'aaaaaaaaaaaa')
    assert.equal(await store.chatSessionId(entry.key), 'aaaaaaaaaaaa', '按目录记账命中当前条目')

    await store.forgetChatSessionAtDirectory(directory)
    assert.equal(await store.chatSessionId(entry.key), undefined, '按目录清账同样落在当前条目上')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('an unknown directory fails loudly and duplicate directories are reported as data corruption', { category: 'unit', reason: 'Directory-addressed accounting must fail loudly at both extremes: zero hits means the callback arrived for an entry that no longer exists (a real inconsistency, e.g. it was deleted), and two entries sharing one session directory can only be externally damaged state (filing gives each entry its own directory) — silently picking either one would write the session id into the wrong entry, so both are explicit errors.' }, async () => {
  const dataDir = await temporary('account-corrupt-data')
  try {
    const sharedDirectory = join(dataDir, 'scripts', 'shared-session-dir')
    await mkdir(sharedDirectory, { recursive: true })
    await mkdir(dirname(registryPath(dataDir)), { recursive: true })
    await writeFile(registryPath(dataDir), `${JSON.stringify({
      version: 1,
      entries: {
        'aaaaaaaaaaaaaaaa': { key: 'aaaaaaaaaaaaaaaa', title: '甲', workflowId: 'first', sessionDirectory: sharedDirectory },
        'bbbbbbbbbbbbbbbb': { key: 'bbbbbbbbbbbbbbbb', title: '乙', workflowId: 'second', sessionDirectory: sharedDirectory },
      },
    }, null, 2)}\n`)
    const store = createScriptsStore({ dataDir })

    const duplicated = await failureOf(() => store.recordChatSessionAtDirectory(sharedDirectory, 'cccccccccccc'))
    assert.match(duplicated.message, /会话目录对应多个编排对象（数据异常）/)
    const duplicatedForget = await failureOf(() => store.forgetChatSessionAtDirectory(sharedDirectory))
    assert.match(duplicatedForget.message, /会话目录对应多个编排对象（数据异常）/)

    const unknown = await failureOf(() => store.recordChatSessionAtDirectory(join(dataDir, 'scripts', 'nowhere'), 'cccccccccccc'))
    assert.match(unknown.message, /找不到会话目录对应的编排对象/)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('an externally deleted target is reported as targetMissing while the working copy stays editable', { category: 'unit', reason: 'A file the engine listed can disappear at any moment; the entry must say so honestly (targetMissing) instead of pretending the script exists, while the working copy — possibly the user\'s only unsaved edits — must remain readable so it can still be saved somewhere else.' }, async () => {
  const dataDir = await temporary('missing-data')
  const configRoot = await temporary('missing-root')
  try {
    const sourcePath = await seedScript(configRoot, 'vanishing', handwritten)
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const entered = await store.enter({ action: 'scripts.enter', scriptPath: sourcePath, workflowId: 'vanishing', title: '会消失的脚本', source: 'global' })
    assert.equal('targetMissing' in (await store.list())[0]!, false)

    await rm(sourcePath)
    const listed = await store.list()
    assert.equal(listed[0]?.targetMissing, true, '目标没了要如实标注')
    assert.equal(listed[0]?.path, sourcePath, '目标路径仍然带出来（副本还在）')
    const view = await store.read(entered.key)
    assert.equal(view.state, 'parsed', '副本仍然可编辑')
    assert.equal(view.unsavedChanges, false, '副本与基线一致：目标被删不等于有未保存改动')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('sessionDirectory answers the ACP working directory from the registry and rejects unknown keys', { category: 'unit', reason: 'The session cwd comes from the registry record (§3.1 — named at creation, never renamed; a legacy record without the field falls back to the key-derived path) — the UI never assembles it, so an ACP process spawned in a wrong directory would read the wrong AGENTS.md and never be discovered here; a key that is not in the registry must fail loudly instead of handing out a directory that will silently diverge from the working copy.' }, async () => {
  const dataDir = await temporary('session-dir-data')
  const configRoot = await temporary('session-dir-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const entry = createdOf(await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath }))
    assert.equal(await store.sessionDirectory(entry.key), join(dataDir, 'scripts', entry.key))
    await assert.rejects(store.sessionDirectory('0123456789abcdef'), /找不到这个编排对象/)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})


caseTest('concurrent create and save calls are serialized so no registry update is lost', { category: 'unit', reason: 'The registry is one JSON document read-modified-written across awaits: without the store-level lock, a save persisting its updated baseline while other entries are being created would write back a snapshot loaded before those creates (or the other way round) and silently drop entries or updates — user-visible data loss, not a torn file.' }, async () => {
  const dataDir = await temporary('serialized-data')
  const configRoot = await temporary('serialized-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const globalDir = join(configRoot, '.chrys', 'workflows')
    const seed = createdOf(await store.create({ action: 'script.create', title: '并发', workflowId: 'serialized_seed', scriptPath: join(globalDir, 'serialized_seed.py') }))
    const creates = Array.from({ length: 6 }, (_, index) =>
      store.create({ action: 'script.create', title: `并发${index}`, workflowId: `serialized_${index}`, scriptPath: join(globalDir, `serialized_${index}.py`) }))
    await Promise.all([store.saveScript(seed.key, {}), ...creates])

    const entries = await store.list()
    assert.equal(entries.length, 7, '一次保存和六个并发新建一个都不丢')
    const expected = new Set([seed.key, ...Array.from({ length: 6 }, (_, index) => scriptKeyOf(join(globalDir, `serialized_${index}.py`)))])
    assert.deepEqual(new Set(entries.map(item => item.key)), expected)
    assert.ok(entries.some(item => item.key === seed.key && item.path === join(globalDir, 'serialized_seed.py')), '保存过的条目也还在')
    for (const item of entries) assert.equal(await missingCode(() => stat(item.path ?? '')), null, `目标都真实写出：${item.path ?? ''}`)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})
