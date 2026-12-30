// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { createScriptsStore } from '../../../domain/workflow-designer/src/client/scripts-store.js'
import type { ScriptsStore } from '../../../domain/workflow-designer/src/client/scripts-store.js'
import type { SessionsRootOptions } from '../../../domain/workflow-designer/src/client/sessions.js'


async function temporary(label: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `wd-script-${label}-`)))
}

const copyPath = (dataDir: string, key: string, workflowId: string): string => join(dataDir, 'scripts', key, `${workflowId}.py`)

const roots = (configRoot: string): SessionsRootOptions => ({ env: {}, platform: 'darwin', home: configRoot })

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

const conditionalScript = () => `# /// script
# requires-python = ">=3.9"
# ///
from chrys.workflows import WorkflowBuilder

# >>> helpers
def approved(value):
    return True
# <<< helpers

# >>> node:collect
def collect(value):
    return value
# <<< node:collect

# >>> node:report
def report(value):
    return value
# <<< node:report

# >>> wiring
wf = WorkflowBuilder("条件")

n_collect = wf.python("collect", collect, timeout=300)
n_report = wf.python("report", report, timeout=300)
wf.edge(n_collect, n_report, when=approved)
wf.start(n_collect)
wf.output(n_report)

workflow = wf.build()
# <<< wiring
`

async function withStore(
  label: string,
  run: (context: { dataDir: string; configRoot: string; store: ScriptsStore; key: string; scriptPath: string }) => Promise<void>,
): Promise<void> {
  const dataDir = await temporary(`${label}-data`)
  const configRoot = await temporary(`${label}-root`)
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const scriptPath = join(configRoot, '.chrys', 'workflows', 'requirement_review.py')
    const created = await store.create({ action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath })
    if (!created.created) throw new Error(created.needsConfirmation.message)
    await run({ dataDir, configRoot, store, key: created.entry.key, scriptPath })
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
}

caseTest('a dialog edit flips the derived unsaved flag and survives a fresh store instance', { category: 'unit', reason: 'The session working copy is the single truth (§8.5): the "unsaved" state is derived from the live copy against the baseline recorded at creation (D79 writes the target immediately), so it has to hold for a fresh store instance too — an in-memory flag would reset on restart and the page would silently drop its "unsaved changes" warning.' }, async () => {
  await withStore('edit-python', async ({ dataDir, configRoot, store, key }) => {
    assert.equal((await store.read(key)).unsavedChanges, false, '创建即落盘：初始内容就是保存基线')

    const view = await store.applyEdit(key, { kind: 'python', nodeId: 'start', timeoutSeconds: 45, retry: { maxAttempts: 3, backoff: 0.5 } })
    assert.equal(view.manifest?.nodes.find(node => node.id === 'start')?.timeout, 45)
    assert.equal(view.unsavedChanges, true, '编辑之后立刻亮起')

    const reopened = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const reopenedView = await reopened.read(key)
    assert.equal(reopenedView.manifest?.nodes.find(node => node.id === 'start')?.timeout, 45)
    assert.equal(reopenedView.unsavedChanges, true, '重启后未保存状态仍然成立')
    assert.match(await readFile(copyPath(dataDir, key, 'requirement_review'), 'utf8'), /timeout=45/)
  })
})

caseTest('a predicate edit rewrites the helpers region and refreshScript re-annotates a session-written copy', { category: 'unit', reason: 'The expressible predicate subset is the only part of a predicate the dialogs may generate; the session-written script starts without any annotation (meta absent), so the refresh must add it, and the subsequent edit must be validated, spliced into the helpers region and re-annotated as one transaction.' }, async () => {
  const dataDir = await temporary('edit-predicate-data')
  const configRoot = await temporary('edit-predicate-root')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const created = await store.create({
      action: 'script.create', title: '条件', workflowId: 'conditional',
      scriptPath: join(configRoot, '.chrys', 'workflows', 'conditional.py'),
    })
    if (!created.created) throw new Error(created.needsConfirmation.message)
    const key = created.entry.key
    const copy = copyPath(dataDir, key, 'conditional')
    await writeFile(copy, conditionalScript())
    assert.equal((await store.read(key)).metaState, 'absent', '会话写的脚本还没有注解')
    await store.refreshScript(key)
    const ready = await store.read(key)
    assert.equal(ready.metaState, 'valid')
    assert.deepEqual(ready.predicates.approved, { kind: 'always', value: true })

    const view = await store.applyEdit(key, {
      kind: 'predicate', name: 'approved',
      form: { kind: 'compare', source: 'data', path: ['status'], operator: '==', literal: { kind: 'string', value: 'approved' } },
    })
    assert.deepEqual(view.predicates.approved, {
      kind: 'compare', source: 'data', path: ['status'], operator: '==', literal: { kind: 'string', value: 'approved' },
    })
    assert.match(await readFile(copy, 'utf8'), /return value\.data\["status"\] == "approved"/)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
  }
})

caseTest('a python edit is still refused for a hand-written script without marker regions', { category: 'unit', reason: 'D21 decides that the dialog only rewrites marked regions: an edit on a script it cannot splice must be refused instead of rewriting it wholesale. Saving is a different question — it writes the working copy out (see the next cases).' }, async () => {
  await withStore('handwritten-edit', async ({ dataDir, store, key }) => {
    await writeFile(copyPath(dataDir, key, 'requirement_review'), handwritten)
    const view = await store.read(key)
    assert.equal(view.state, 'parsed', '手写脚本本身是可解析的')
    assert.deepEqual(view.regions, [])
    await assert.rejects(
      store.applyEdit(key, { kind: 'python', nodeId: 'start', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } }),
      /标记区/,
    )
    assert.equal(await readFile(copyPath(dataDir, key, 'requirement_review'), 'utf8'), handwritten)
  })
})

caseTest('a hand-written script without marker regions saves as-is and grows no annotation', { category: 'unit', reason: '§8.5: saving is not "rewriting someone else\'s script", it writes the working copy out to the path fixed at creation (that is how session edits land on disk). A script without marker regions must therefore save, must not gain a plugin annotation, and must stay non-plugin-generated so the dialogs remain read-only.' }, async () => {
  await withStore('handwritten-save', async ({ dataDir, store, key, scriptPath }) => {
    const edited = `${handwritten}# 会话补的一句注释\n`
    await writeFile(copyPath(dataDir, key, 'requirement_review'), edited)

    const saved = await store.saveScript(key, {})
    assert.equal(saved.saved, true)
    assert.equal(saved.path, scriptPath, '写回创建时定下的保存路径')
    assert.equal(await readFile(scriptPath, 'utf8'), edited, '写出去的就是工作副本本身')
    assert.equal((await readFile(scriptPath, 'utf8')).includes('@icode-teams:meta'), false, '没有标记区的脚本不会被补注解')

    assert.equal(saved.view.metaState, 'absent', '保存不改变脚本的来源：弹窗仍然只读')
    assert.equal(saved.view.unsavedChanges, false, '写出去之后没有未保存改动')
    assert.deepEqual(saved.view.regions, [])
  })
})

caseTest('an entered hand-written script that the session edited saves back to the file the engine listed', { category: 'unit', reason: 'The real user path: enter an existing script the plugin did not generate, let the Agent change the working copy, then save. §8.5 must write that copy back to the discovered file instead of refusing for lack of marker regions.' }, async () => {
  const dataDir = await temporary('entered-handwritten-data')
  const configRoot = await temporary('entered-handwritten-root')
  const repo = await temporary('entered-handwritten-repo')
  try {
    const store = createScriptsStore({ dataDir, rootOptions: roots(configRoot) })
    const source = join(repo, '.chrys', 'workflows', 'hand_written.py')
    await mkdir(dirname(source), { recursive: true })
    await writeFile(source, handwritten)
    const entered = await store.enter({ action: 'scripts.enter', scriptPath: source, workflowId: 'hand_written', title: '手写脚本', source: 'project' })
    assert.deepEqual((await store.read(entered.key)).regions, [])

    const edited = handwritten.replace('return value', 'return value  # 会话改过')
    await writeFile(copyPath(dataDir, entered.key, 'hand_written'), edited)
    assert.equal(await readFile(source, 'utf8'), handwritten, '会话改的是工作副本，源脚本还没动')

    const saved = await store.saveScript(entered.key, {})
    assert.equal(saved.path, source, '写回引擎给的那一份')
    assert.equal(await readFile(source, 'utf8'), edited)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
    await rm(configRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

caseTest('a save writes the definition to the path fixed at creation and keeps writing the same file', { category: 'unit', reason: '§8.5 with the path fixed at creation (D79): the definition lives in the working copy and the target already exists from creation, so each save writes the same file again and the working copy stays the truth — a save that derived a different target would split one workflow across two files the engine would both discover.' }, async () => {
  await withStore('save-fixed', async ({ dataDir, store, key, scriptPath }) => {
    const saved = await store.saveScript(key, {})
    assert.equal(saved.saved, true)
    assert.equal(saved.replaced, true, '目标在创建时已写出：这次保存是覆盖')
    assert.equal(saved.path, scriptPath)
    assert.equal(await readFile(scriptPath, 'utf8'), await readFile(copyPath(dataDir, key, 'requirement_review'), 'utf8'), '写出去的就是工作副本（会话目录与键都在创建时定名，此后不动）')

    assert.equal(saved.view.key, key, '保存不换键（D79）')
    assert.equal(saved.view.scriptPath, scriptPath)
    assert.equal(saved.view.scriptScope, 'global')
    assert.equal(saved.view.unsavedChanges, false, '写出去之后没有未保存改动')

    const again = await store.saveScript(key, {})
    assert.equal(again.path, scriptPath, '第二次保存还是同一个文件')
    assert.equal(again.replaced, true)
  })
})

caseTest('a target that changed outside the plugin is not overwritten without confirmation', { category: 'unit', reason: '§8.5: silently overwriting a file the user (or another tool) edited would destroy work; the save must report the conflict against the baseline recorded at creation, and only the confirmed retry may write.' }, async () => {
  await withStore('save-conflict', async ({ store, key, scriptPath }) => {
    await writeFile(scriptPath, `# 别人手改过\n${await readFile(scriptPath, 'utf8')}`)

    const conflicted = await store.saveScript(key, {})
    assert.equal(conflicted.saved, false)
    assert.match(String(conflicted.needsConfirmation?.message), /被改过/)
    assert.match(await readFile(scriptPath, 'utf8'), /^# 别人手改过/, '没确认之前目标文件保持原样')

    const forced = await store.saveScript(key, { confirmOverwrite: true })
    assert.equal(forced.saved, true)
    assert.ok(!(await readFile(scriptPath, 'utf8')).startsWith('# 别人手改过'), '确认后由工作副本覆盖')
  })
})

caseTest('an entered script is edited in the working copy and written back to the file the engine listed', { category: 'unit', reason: '§8.5: entering keeps the scope and the id, and saving must return to that very file — deriving a new path from the id could create a second workflow the user never asked for.' }, async () => {
  await withStore('entered-edit', async ({ dataDir, configRoot, store, key }) => {
    const source = join(configRoot, 'repo', '.chrys', 'workflows', 'requirement_review.py')
    await mkdir(dirname(source), { recursive: true })
    await writeFile(source, await readFile(copyPath(dataDir, key, 'requirement_review'), 'utf8'))

    const entered = await store.enter({ action: 'scripts.enter', scriptPath: source, workflowId: 'requirement_review', title: '需求评审', source: 'project' })
    assert.equal(entered.path, source)
    assert.equal('unsavedChanges' in entered, false, '刚进入的副本与目标逐字节相同')

    const edited = await store.applyEdit(entered.key, { kind: 'python', nodeId: 'start', timeoutSeconds: 60, retry: { maxAttempts: 1, backoff: 0 } })
    assert.equal(edited.unsavedChanges, true)

    const saved = await store.saveScript(entered.key, {})
    assert.equal(saved.path, source, '写回引擎给的那一份')
    assert.match(await readFile(source, 'utf8'), /timeout=60/)
  })
})

caseTest('the chat session id is remembered per script and the session directory is derived from the key', { category: 'unit', reason: '§3.3 推论 2: the orchestration session is a chat session stored by iCode; the store only keeps its id, and the ACP working directory is derived from the script key rather than assembled by the UI — an edit must not wipe the recorded id, or the next visit would start a fresh conversation and lose the history.' }, async () => {
  await withStore('chat-session', async ({ dataDir, store, key }) => {
    assert.equal(await store.sessionDirectory(key), join(dataDir, 'scripts', key))

    await store.recordChatSession(key, '0f9a1b2c3d4e')
    assert.equal(await store.chatSessionId(key), '0f9a1b2c3d4e')
    await store.applyEdit(key, { kind: 'python', nodeId: 'start', timeoutSeconds: 45, retry: { maxAttempts: 3, backoff: 0.5 } })
    assert.equal(await store.chatSessionId(key), '0f9a1b2c3d4e', '改定义不会抹掉会话记录')

    await store.forgetChatSession(key)
    assert.equal(await store.chatSessionId(key), undefined, '引擎说这条会话已经不存在时，记下的 id 要被清掉')
    await store.forgetChatSession(key)
    assert.equal(await store.chatSessionId(key), undefined, '没记过就是空操作，不报错')
  })
})
