// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { readPlatformUiHostCapabilities } from '../../../../framework/client/installation/src/platform-component-store.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { packWorkflowDesigner } from '../../../domain/workflow-designer/pack.js'
import {
  SCRIPT_KEY_PATTERN,
  type DirectoryListing, type ScriptCreateResult, type ScriptEntry, type ScriptSaveResult, type ScriptView, type WorkflowDesignerStatus,
} from '../../../domain/workflow-designer/src/contract.js'
import { scriptKeyOf } from '../../../domain/workflow-designer/src/client/scripts-store.js'
import { resolveGlobalWorkflowsDir } from '../../../domain/workflow-designer/src/client/script-save.js'


const enterableScript = `# /// script
# requires-python = ">=3.9"
# ///
from chrys.workflows import WorkflowBuilder, WorkflowValue


def start(value: WorkflowValue) -> WorkflowValue:
    return value


wf = WorkflowBuilder("Opened probe")
node = wf.python("start", start)
wf.start(node)
wf.output(node)
workflow = wf.build()
`

async function loadPlugin(root: string) {
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'workflow-designer-channel-test', emit: () => {} })
  telemetry.provide(context)
  await installClientPlatformFixture(root, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined, () => readPlatformUiHostCapabilities(root))
  const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
  const directory = join(root, 'bundle')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
  for (const [name, contents] of Object.entries(artifact.files)) await writeFile(join(directory, name), contents)
  await host.restore()
  await host.apply(artifact.manifest, directory)
  const dispose = async () => { await host.close(); await telemetry.shutdown() }
  return { host, dispose }
}

const call = <T>(host: BundleHost, input: unknown) => host.call('workflow-designer', input) as Promise<T>

interface HostContext { host: BundleHost; root: string; configRoot: string }

async function withHost(label: string, body: (context: HostContext) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `icode-workflow-designer-channel-${label}-`)))
  const configRoot = join(root, 'config-root')
  const previousRoot = process.env.CHRYS_SESSION_ROOT_DIR
  const previousBinary = process.env.ICODE_CHRYS_BINARY
  const previousHome = process.env.HOME
  const previousAppData = process.env.APPDATA
  process.env.CHRYS_SESSION_ROOT_DIR = configRoot
  process.env.ICODE_CHRYS_BINARY = join(root, 'no-engine', 'chrys')
  process.env.HOME = root
  process.env.APPDATA = join(root, 'appdata')
  let dispose: () => Promise<void> = async () => {}
  try {
    const loaded = await loadPlugin(root)
    dispose = loaded.dispose
    await body({ host: loaded.host, root, configRoot })
  } finally {
    await dispose()
    if (previousRoot === undefined) delete process.env.CHRYS_SESSION_ROOT_DIR
    else process.env.CHRYS_SESSION_ROOT_DIR = previousRoot
    if (previousBinary === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = previousBinary
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previousAppData
    await rm(root, { recursive: true, force: true })
  }
}

const rejection = async (work: Promise<unknown>): Promise<Error> => {
  const error = await work.then(() => null, (reason: unknown) => reason)
  assert.ok(error instanceof Error, 'expected the call to reject with an Error')
  return error
}

caseTest('status over the host channel reports the component and a ready scripts root', { category: 'unit', reason: 'The entry page asks status first: a plugin that cannot report its own storage state leaves the UI guessing whether a draft can even be created. The scripts root is created at startup, so a fresh installation must answer storageReady: true — anything else would block entry on a broken premise.' }, async () => {
  await withHost('fresh', async ({ host }) => {
    const status = await call<WorkflowDesignerStatus>(host, { action: 'status' })
    assert.equal(status.componentId, 'workflow-designer')
    assert.equal(status.version, '1.0.0')
    assert.equal(status.storageReady, true)
  })
})

caseTest('script.create over the host channel registers the path-keyed entry and script.read serves its parsed view', { category: 'unit', reason: 'The entry view and the editing view are two consumers of one registry: creation fixes the save path (D79), so the key handed back must be that path’s digest and the target file must already exist where the engine discovers it. The boundary must keep refusing unsafe ids (missing scriptPath, unknown keys) before they reach the store — otherwise a malformed request would be reported as "not found" instead of rejected at the contract.' }, async () => {
  await withHost('create', async ({ host, root }) => {
    const target = join(root, '.chrys', 'workflows', 'requirement_review.py')
    const creation = await call<ScriptCreateResult>(host, { action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath: target })
    assert.equal(creation.created, true)
    const created = creation.entry
    assert.equal(created.source, 'global', '目标在全局工作流目录之下：作用域按路径分类')
    assert.equal(created.entered, true)
    assert.ok(SCRIPT_KEY_PATTERN.test(created.key), `key must match the contract pattern: ${created.key}`)
    assert.equal(created.key, scriptKeyOf(target), '键就是保存路径的摘要（D79），此后不变')
    assert.equal(created.path, target)
    assert.ok((await stat(target)).isFile(), '创建即把目标文件写在引擎能发现的位置')

    const view = await call<ScriptView>(host, { action: 'script.read', key: created.key })
    assert.equal(view.key, created.key)
    assert.equal(view.state, 'parsed')
    assert.ok(view.manifest, 'a parsed script must carry a manifest')
    assert.equal(view.manifest.start, 'start')
    assert.equal(view.scriptPath, target)
    assert.equal(view.unsavedChanges, false, '创建即写出目标并记下基线：没有未保存改动')

    await assert.rejects(call(host, { action: 'script.read', key: '0123456789abcdef' }), /找不到这个编排对象/)
    await assert.rejects(call(host, { action: 'script.create', title: '非法', workflowId: 'Bad-Id' }), /invalid script id/)
    await assert.rejects(call(host, { action: 'script.create', title: '缺路径', workflowId: 'missing_path' }), /scriptPath is required/)
  })
})

caseTest('scripts.enter over the host channel takes the project scope, is idempotent over unsaved session edits and refuses builtin', { category: 'unit', reason: 'Entering is the only way an existing script becomes an orchestration target: the copy must land under the key directory with the scope the engine reported, a re-enter must never re-copy over the session\'s unsaved edits, and a builtin template must be refused with a save-as pointer before any state is created.' }, async () => {
  await withHost('enter', async ({ host, root }) => {
    const projectDirectory = join(root, 'project')
    const sourcePath = join(projectDirectory, '.chrys', 'workflows', 'entered_probe.py')
    await mkdir(join(projectDirectory, '.chrys', 'workflows'), { recursive: true })
    await writeFile(sourcePath, enterableScript)

    const entered = await call<ScriptEntry>(host, { action: 'scripts.enter', scriptPath: sourcePath, workflowId: 'entered_probe', title: '打开的脚本', source: 'project' })
    assert.equal(entered.key, scriptKeyOf(sourcePath))
    assert.equal(entered.source, 'project')
    assert.equal(entered.path, sourcePath)
    assert.equal(entered.entered, true)

    const view = await call<ScriptView>(host, { action: 'script.read', key: entered.key })
    const edited = `${enterableScript}# 会话补的编排改动\n`
    await writeFile(view.sessionScriptPath, edited)
    const again = await call<ScriptEntry>(host, { action: 'scripts.enter', scriptPath: sourcePath, workflowId: 'entered_probe', title: '打开的脚本', source: 'project' })
    assert.equal(again.key, entered.key, '再次进入幂等复用同一条目')
    assert.equal(await readFile(view.sessionScriptPath, 'utf8'), edited, '未保存的编排改动不丢')
    assert.equal((await call<ScriptView>(host, { action: 'script.read', key: entered.key })).unsavedChanges, true)

    const builtin = await rejection(call(host, { action: 'scripts.enter', scriptPath: sourcePath, workflowId: 'demo', title: '内置模板', source: 'builtin' }))
    assert.match(builtin.message, /内置脚本不可编排/)
    assert.match(builtin.message, /以它为起点新建/)
  })
})

caseTest('script.edit over the host channel writes the dialog edit into the working copy', { category: 'unit', reason: 'Dialog edits must reach the same working copy the session edits — two write paths for one script is how the canvas and the file drift apart, and the host channel is the only place the full chain (contract check → store → disk) runs together.' }, async () => {
  await withHost('edit', async ({ host, root }) => {
    const creation = await call<ScriptCreateResult>(host, { action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath: join(root, 'project', '.chrys', 'workflows', 'requirement_review.py') })
    assert.equal(creation.created, true)
    const created = creation.entry
    const view = await call<ScriptView>(host, {
      action: 'script.edit', key: created.key,
      edit: { kind: 'python', nodeId: 'start', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } },
    })
    assert.equal(view.manifest?.nodes.find(node => node.id === 'start')?.timeout, 45)
    assert.equal(view.unsavedChanges, true)
    assert.match(await readFile(view.sessionScriptPath, 'utf8'), /timeout=45/, '编辑落在会话工作副本上')
  })
})

caseTest('script.refresh over the host channel re-annotates a session-edited working copy', { category: 'unit', reason: 'D22: after a chat turn the annotation must follow the new text, or the expressible surface (python node details, predicates) turns permanently read-only while the user is mid-iteration; the refresh goes through the same dispatch as the UI and must keep the session\'s code byte-for-byte.' }, async () => {
  await withHost('refresh', async ({ host, root }) => {
    const creation = await call<ScriptCreateResult>(host, { action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath: join(root, 'project', '.chrys', 'workflows', 'requirement_review.py') })
    assert.equal(creation.created, true)
    const created = creation.entry
    const before = await call<ScriptView>(host, { action: 'script.read', key: created.key })
    await writeFile(before.sessionScriptPath, (await readFile(before.sessionScriptPath, 'utf8')).replace('def start(value):', '# 会话加的注释\ndef start(value):'))

    const stale = await call<ScriptView>(host, { action: 'script.read', key: created.key })
    assert.equal(stale.metaState, 'stale', '会话改过之后摘要对不上')

    const refreshed = await call<ScriptView>(host, { action: 'script.refresh', key: created.key })
    assert.equal(refreshed.metaState, 'valid')
    assert.match(await readFile(before.sessionScriptPath, 'utf8'), /# 会话加的注释/, '会话写的内容要保留')
  })
})

caseTest('script.save over the host channel writes the working copy back to the fixed path without moving the key', { category: 'unit', reason: 'Saving only writes content (D79): the path was fixed at creation, so the file must land exactly there (the platform config dir, not the session root) and the key must not move — the UI keeps the returned view.key, so any key change here would strand the page on a dead key that no longer exists in the registry.' }, async () => {
  await withHost('save', async ({ host, root }) => {
    const target = join(resolveGlobalWorkflowsDir({ env: process.env, platform: process.platform, home: root }), 'requirement_review.py')
    const creation = await call<ScriptCreateResult>(host, { action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath: target })
    assert.equal(creation.created, true)
    const created = creation.entry
    assert.equal(created.key, scriptKeyOf(target))

    const view = await call<ScriptView>(host, { action: 'script.read', key: created.key })
    const edited = `${await readFile(view.sessionScriptPath, 'utf8')}# 会话补的编排改动\n`
    await writeFile(view.sessionScriptPath, edited)
    assert.equal((await call<ScriptView>(host, { action: 'script.read', key: created.key })).unsavedChanges, true)

    const saved = await call<ScriptSaveResult>(host, { action: 'script.save', key: created.key })
    assert.equal(saved.saved, true)
    assert.equal(saved.path, target, '保存写回创建时定下的全局目录（不是会话根）')
    assert.equal(saved.view.key, created.key, '保存只写内容：键不变（D79），页面手里的键不失效')
    assert.equal(saved.view.scriptPath, target)
    assert.equal(await readFile(target, 'utf8'), await readFile(saved.view.sessionScriptPath, 'utf8'), '写出去的就是工作副本')
    assert.equal(saved.view.unsavedChanges, false, '保存后副本与基线重新对齐')

    const reread = await call<ScriptView>(host, { action: 'script.read', key: created.key })
    assert.equal(reread.unsavedChanges, false)
  })
})

caseTest('session actions are keyed per script and refuse to act without a prepared session', { category: 'unit', reason: 'D54: one script owns one ACP connection, so every session request must carry the script key — without it a stale read or send after switching scripts would land on another script\'s conversation; and without a live session the read side must fail loudly instead of answering an empty history that looks like a fresh conversation.' }, async () => {
  await withHost('session-key', async ({ host, root }) => {
    const creation = await call<ScriptCreateResult>(host, { action: 'script.create', title: '会话探针', workflowId: 'session_probe', scriptPath: join(root, 'project', '.chrys', 'workflows', 'session_probe.py') })
    assert.equal(creation.created, true)
    const created = creation.entry

    await assert.rejects(call(host, { action: 'session.send', text: 'hi' }), /key is required/)
    await assert.rejects(call(host, { action: 'session.read', key: 'not-a-key' }), /invalid script key/)

    const unprepared = await rejection(call(host, { action: 'session.read', key: created.key, cursor: 0 }))
    assert.match(unprepared.message, /还没准备好/)
    assert.ok(unprepared.message.includes(created.key), '报错要点名是哪个脚本的会话')

    assert.deepEqual(await call<{ released: boolean }>(host, { action: 'session.release', key: created.key }), { released: false })
  })
})

caseTest('directory.list over the host channel lists a known directory, defaults to the home directory and refuses a relative path', { category: 'unit', reason: 'The picker reads directories through business: a given absolute path lists its real sub-directories, an omitted path starts explicitly at the platform home, and a relative path stays rejected.' }, async () => {
  await withHost('directory', async ({ host, root }) => {
    const base = join(root, 'picker')
    await mkdir(join(base, 'beta'), { recursive: true })
    await mkdir(join(base, 'alpha'), { recursive: true })
    await writeFile(join(base, 'note.txt'), 'x')

    const listing = await call<DirectoryListing>(host, { action: 'directory.list', path: base })
    assert.equal(listing.path, resolve(base))
    assert.deepEqual(listing.directories.map(entry => entry.name), ['alpha', 'beta'])

    const home = await call<DirectoryListing>(host, { action: 'directory.list' })
    assert.equal(home.path, resolve(homedir()))

    await assert.rejects(call(host, { action: 'directory.list', path: 'relative/dir' }), /absolute path/)
  })
})

caseTest('an unregistered action over the host channel is rejected instead of being silently ignored', { category: 'unit', reason: 'The boundary validator owns the action namespace: an unknown action must fail loudly rather than fall through to a silent no-op — a dropped action looks like a successful call with a missing payload.' }, async () => {
  await withHost('unknown', async ({ host }) => {
    await assert.rejects(call(host, { action: 'nope' }), /unsupported workflow designer action: nope/)
  })
})

caseTest('a rename edit is not part of the script edit contract and cannot touch the script title', { category: 'unit', reason: 'D23: the name is fixed when a script is created or entered, so the boundary must refuse a rename edit instead of quietly keeping a second write path to the script title.' }, async () => {
  await withHost('rename', async ({ host, root }) => {
    const creation = await call<ScriptCreateResult>(host, { action: 'script.create', title: '需求评审', workflowId: 'requirement_review', scriptPath: join(root, 'project', '.chrys', 'workflows', 'requirement_review.py') })
    assert.equal(creation.created, true)
    const created = creation.entry
    const refused = await rejection(call(host, { action: 'script.edit', key: created.key, edit: { kind: 'title', title: '换个名字' } }))
    assert.match(refused.message, /unsupported script edit: title/)
    const view = await call<ScriptView>(host, { action: 'script.read', key: created.key })
    assert.equal(view.title, '需求评审', '被拒绝的改名不能落到脚本标题上')
  })
})
