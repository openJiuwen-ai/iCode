// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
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
import { scriptKeyOf } from '../../../domain/workflow-designer/src/client/scripts-store.js'
import type { ScriptEntry, ScriptView } from '../../../domain/workflow-designer/src/contract.js'


function handwrittenScript(title: string): string {
  return `from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("${title}")\nfirst = wf.python("start", start)\nwf.start(first)\nwf.output(first)\nworkflow = wf.build()\n`
}

async function mounted(label: string): Promise<{ host: BundleHost; close: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), `wd-scripts-enter-${label}-`))
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: `workflow-designer-scripts-enter-${label}`, emit: () => {} })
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
  return {
    host,
    close: async () => {
      await host.close()
      await telemetry.shutdown()
      await rm(root, { recursive: true, force: true })
    },
  }
}

caseTest('scripts.enter registers the script on first entry and reuses the working copy on every re-entry', {
  category: 'unit',
  timeout: 120_000,
  reason: '§5: entering an existing script is how it becomes an orchestration object — the first entry copies it into the key directory and records the save baseline, and every later entry must be an idempotent reuse keyed by the script path (the working copy holds unsaved session edits, so re-copying would destroy them).',
}, async () => {
  const { host, close } = await mounted('enter')
  const sourceRoot = await mkdtemp(join(tmpdir(), 'wd-enter-source-'))
  const sources = join(sourceRoot, '.chrys', 'workflows')
  await mkdir(sources, { recursive: true })
  try {
    const scriptPath = join(sources, 'alpha.py')
    const source = handwrittenScript('Alpha')
    await writeFile(scriptPath, source)

    const entered = await host.call('workflow-designer', { action: 'scripts.enter', scriptPath, workflowId: 'alpha', title: 'Alpha', source: 'global' }) as ScriptEntry
    assert.equal(entered.key, scriptKeyOf(scriptPath))
    assert.equal(entered.entered, true)
    assert.equal(entered.source, 'global')
    assert.equal(entered.workflowId, 'alpha')
    assert.equal(entered.title, 'Alpha')
    assert.equal(entered.path, scriptPath)
    assert.equal(entered.unsavedChanges, undefined, '进入时工作副本与目标逐字节相同：没有未保存改动')

    const view = await host.call('workflow-designer', { action: 'script.read', key: entered.key }) as ScriptView
    assert.equal(basename(view.sessionScriptPath), 'alpha.py')
    assert.equal(dirname(view.sessionScriptPath).endsWith(join('scripts', entered.key)), true, `会话工作目录必须是 <dataDir>/scripts/<key>：${view.sessionScriptPath}`)
    assert.equal(await readFile(view.sessionScriptPath, 'utf8'), source, '首次进入复制的是源脚本的当前内容')

    const edited = `${source}# 会话补的一句注释\n`
    await writeFile(view.sessionScriptPath, edited, 'utf8')

    const again = await host.call('workflow-designer', { action: 'scripts.enter', scriptPath, workflowId: 'renamed', title: '换个名字', source: 'global' }) as ScriptEntry
    assert.deepEqual(again, { ...entered, unsavedChanges: true }, '命中即复用：键、标题与 workflowId 都来自注册表条目，且未保存改动如实可见')
    assert.equal(await readFile(view.sessionScriptPath, 'utf8'), edited, '再次进入不许重抄副本：未保存的编排改动必须还在')
    assert.equal(await readFile(scriptPath, 'utf8'), source, 'enter 只读源脚本，从不写回它')
    const reread = await host.call('workflow-designer', { action: 'script.read', key: entered.key }) as ScriptView
    assert.equal(reread.unsavedChanges, true, '读侧同样看得到这份未保存改动')
    assert.equal(reread.title, 'Alpha', '标题以注册表条目为准，不采纳请求里改名')
  } finally {
    await close()
    await rm(sourceRoot, { recursive: true, force: true })
  }
})

caseTest('scripts.enter refuses builtin scripts and leaves no registry entry behind', {
  category: 'unit',
  timeout: 120_000,
  reason: 'Builtin examples are the engine’s own read-only material (§5): entering one as an orchestration object would put plugin edits into engine-owned paths. The refusal must name the save-as way out and leave the registry untouched.',
}, async () => {
  const { host, close } = await mounted('builtin')
  const sourceRoot = await mkdtemp(join(tmpdir(), 'wd-enter-builtin-'))
  try {
    const scriptPath = join(sourceRoot, 'demo.py')
    await writeFile(scriptPath, handwrittenScript('Demo'))

    await assert.rejects(
      host.call('workflow-designer', { action: 'scripts.enter', scriptPath, workflowId: 'demo', title: 'Demo', source: 'builtin' }),
      /内置脚本不可编排/,
    )
    await assert.rejects(
      host.call('workflow-designer', { action: 'script.read', key: scriptKeyOf(scriptPath) }),
      /找不到这个编排对象/,
    )
  } finally {
    await close()
    await rm(sourceRoot, { recursive: true, force: true })
  }
})

caseTest('workflow-designer CLI executes read and write commands through real Owner preserving 2-phase confirmations and error mapping', {
  category: 'unit',
  timeout: 120_000,
  reason: 'Verifies all designer CLI contributions against the real packaged plugin: create/enter/read/preview/edit/refresh/save/delete, 2-phase overwrite confirmations, accurate not-found/invalid-input mapping, and zero side effects on invalid CLI input.',
}, async () => {
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const { resolvePluginCliCommand } = await import('../../../../framework/client/plugins/src/cli-commands.js')
  const { formatPluginCliOutput } = await import('../../../../framework/client/cli/src/plugin-commands.js')
  const { executeOwnerCli, ownerCliContributions } = await import('../../../domain/workflow-designer/src/client/cli.js')
  const { createHash } = await import('node:crypto')
  const { host, close } = await mounted('cli-writes')
  const projectRoot = await mkdtemp(join(tmpdir(), 'wd-cli-project-'))
  const workflowsDir = join(projectRoot, '.chrys', 'workflows')
  await mkdir(workflowsDir, { recursive: true })
  try {
    const declarations = checkedCliContributions(ownerCliContributions)
    assert.equal(declarations.length, 12)
    assert.ok(declarations.length <= 64)
    assert.equal(declarations.filter(item => item.effect === 'read').length, 6)
    assert.equal(declarations.filter(item => item.effect === 'write').length, 6)
    for (const command of declarations) {
      assert.ok(command.documentation && JSON.stringify(command.documentation).length <= 128_000)
      if (command.effect === 'write') {
        assert.ok(command.definition.options?.some(option => option.name === 'operation-id' && option.type === 'string' && option.required))
      }
    }
    assert.equal(declarations.find(item => item.id === 'read-read')!.documentation!.examples[0]!.values.key, '0123456789abcdef')
    const workflowsDecl = declarations.find(item => item.id === 'read-workflows')!
    assert.deepEqual(workflowsDecl.definition.path, ['designer', 'workflows'])
    assert.equal(workflowsDecl.definition.options?.find(option => option.name === 'directory')?.resolvePath, 'cwd')
    assert.equal(workflowsDecl.definition.options?.find(option => option.name === 'directory')?.required, undefined)
    const editDecl = declarations.find(item => item.id === 'write-edit')!
    assert.ok(editDecl.definition.options?.some(option => option.name === 'expected-digest' && option.type === 'string'))

    const forwardedWorkflowList: unknown[] = []
    const wfNoDir = await executeOwnerCli({ action: 'workflow-designer-cli.workflows', values: {} }, async cmd => {
      forwardedWorkflowList.push(cmd)
      return { workflows: [{ id: 'demo', source: 'global', title: 'Demo', path: '/global/demo.py' }] }
    })
    assert.equal(wfNoDir.status, 'ok')
    assert.deepEqual(forwardedWorkflowList.at(-1), { action: 'workflow.list' })
    const wfWithDir = await executeOwnerCli({ action: 'workflow-designer-cli.workflows', values: { directory: projectRoot } }, async cmd => {
      forwardedWorkflowList.push(cmd)
      return { workflows: [] }
    })
    assert.equal(wfWithDir.status, 'ok')
    assert.deepEqual(forwardedWorkflowList.at(-1), { action: 'workflow.list', directory: projectRoot })

    const manifest = { id: 'workflow-designer', version: '1.0.0', hostApi: '4' as const, business: 'business.js', cliCommands: declarations }
    const invoke = async (commandId: string, values: Record<string, unknown>) => {
      const resolved = resolvePluginCliCommand([manifest], { componentId: 'workflow-designer', commandId, values })
      return await host.call('workflow-designer', resolved.input) as { status: string; value?: any; error?: { code: string; message: string } }
    }

    const missingKey = '0123456789abcdef'
    for (const [cmdId, values] of [
      ['read-read', { key: missingKey }],
      ['read-preview', { key: missingKey }],
      ['write-refresh', { key: missingKey, 'operation-id': 'op-missing-refresh' }],
      ['write-save', { key: missingKey, 'operation-id': 'op-missing-save' }],
      ['write-delete', { key: missingKey, 'operation-id': 'op-missing-delete' }],
    ] as const) {
      const res = await invoke(cmdId, { ...values })
      assert.equal(res.status, 'rejected', `${cmdId} must reject missing key`)
      assert.equal(res.error?.code, 'not-found', `${cmdId} must map missing key to not-found`)
    }

    const outsidePath = join(projectRoot, 'outside.py')
    const outsideCreate = await invoke('write-create', { title: 'Outside', 'workflow-id': 'outside_flow', 'script-path': outsidePath, 'operation-id': 'op-outside' })
    assert.equal(outsideCreate.status, 'rejected')
    assert.equal(outsideCreate.error?.code, 'invalid-input')
    await assert.rejects(() => readFile(outsidePath, 'utf8'), /ENOENT/)

    const badDeleteCombo = await invoke('write-delete', { key: missingKey, 'script-path': join(workflowsDir, 'x.py'), source: 'project', 'operation-id': 'op-bad-del' })
    assert.equal(badDeleteCombo.status, 'rejected')
    assert.equal(badDeleteCombo.error?.code, 'invalid-input')

    const createdPath = join(workflowsDir, 'cli_flow.py')
    const created = await invoke('write-create', { title: 'CLI Flow', 'workflow-id': 'cli_flow', 'script-path': createdPath, 'operation-id': 'op-create-1' })
    assert.equal(created.status, 'ok')
    assert.equal(created.value.created, true)
    const key = created.value.entry.key as string
    assert.equal(key, scriptKeyOf(createdPath))

    const createReplay = await invoke('write-create', { title: 'CLI Flow', 'workflow-id': 'cli_flow', 'script-path': createdPath, 'operation-id': 'op-create-1' })
    assert.deepEqual(createReplay, created, 'identical create replay must return cached committed receipt')
    const createConflict = await invoke('write-create', { title: 'Different Flow', 'workflow-id': 'cli_flow', 'script-path': createdPath, 'operation-id': 'op-create-1' })
    assert.equal(createConflict.status, 'rejected')
    assert.equal(createConflict.error?.code, 'revision-conflict')

    const occupied = await invoke('write-create', { title: 'CLI Flow Two', 'workflow-id': 'cli_flow', 'script-path': createdPath, 'operation-id': 'op-create-2' })
    assert.equal(occupied.status, 'ok')
    assert.equal(occupied.value.created, false)
    assert.ok(occupied.value.needsConfirmation?.message, '2-phase create confirmation must be preserved')

    const overwritten = await invoke('write-create', { title: 'CLI Flow Two', 'workflow-id': 'cli_flow', 'script-path': createdPath, 'confirm-overwrite': true, 'operation-id': 'op-create-2' })
    assert.equal(overwritten.status, 'ok')
    assert.equal(overwritten.value.created, true)
    assert.equal(overwritten.value.entry.title, 'CLI Flow Two')

    const initialRead = await invoke('read-read', { key })
    assert.equal(initialRead.status, 'ok')
    const workingCopyPath = initialRead.value.sessionScriptPath as string
    const initialCopyText = await readFile(workingCopyPath, 'utf8')
    const expectedInitialDigest = createHash('sha256').update(initialCopyText, 'utf8').digest('hex')
    assert.equal(initialRead.value.workingDigest, expectedInitialDigest)

    const preview = await invoke('read-preview', { key })
    assert.equal(preview.status, 'ok')
    assert.equal(preview.value.key, key)
    assert.ok(['engine-sdk', 'static'].includes(preview.value.origin))
    const previewHint = declarations.find(item => item.id === 'read-preview')!.output
    assert.match(formatPluginCliOutput(preview as any, previewHint), /origin:/)

    const badEdit = await invoke('write-edit', { key, input: '{not-json', 'operation-id': 'op-edit-bad' })
    assert.equal(badEdit.status, 'rejected')
    assert.equal(badEdit.error?.code, 'invalid-input')

    const badDigestFormat = await invoke('write-edit', {
      key,
      input: JSON.stringify({ kind: 'python', nodeId: 'start', timeoutSeconds: 45, retry: { maxAttempts: 2, backoff: 1 } }),
      'expected-digest': 'not-a-sha256',
      'operation-id': 'op-edit-bad-digest',
    })
    assert.equal(badDigestFormat.status, 'rejected')
    assert.equal(badDigestFormat.error?.code, 'invalid-input')

    const staleDigestEdit = await invoke('write-edit', {
      key,
      input: JSON.stringify({ kind: 'python', nodeId: 'start', timeoutSeconds: 45, retry: { maxAttempts: 2, backoff: 1 } }),
      'expected-digest': '0'.repeat(64),
      'operation-id': 'op-edit-1',
    })
    assert.equal(staleDigestEdit.status, 'rejected')
    assert.equal(staleDigestEdit.error?.code, 'revision-conflict')
    assert.equal(await readFile(workingCopyPath, 'utf8'), initialCopyText, 'mismatched expected-digest must not modify working copy')

    const editPayload = JSON.stringify({ kind: 'python', nodeId: 'start', timeoutSeconds: 45, retry: { maxAttempts: 2, backoff: 1 } })
    const edited = await invoke('write-edit', {
      key,
      input: editPayload,
      'expected-digest': expectedInitialDigest,
      'operation-id': 'op-edit-1',
    })
    assert.equal(edited.status, 'ok')
    assert.equal(edited.value.unsavedChanges, true)
    assert.notEqual(edited.value.workingDigest, expectedInitialDigest)
    const editedCopyText = await readFile(workingCopyPath, 'utf8')
    assert.equal(edited.value.workingDigest, createHash('sha256').update(editedCopyText, 'utf8').digest('hex'))

    const editReplay = await invoke('write-edit', {
      key,
      input: editPayload,
      'expected-digest': expectedInitialDigest,
      'operation-id': 'op-edit-1',
    })
    assert.deepEqual(editReplay, edited)
    const editOpConflict = await invoke('write-edit', {
      key,
      input: JSON.stringify({ kind: 'python', nodeId: 'start', timeoutSeconds: 99, retry: { maxAttempts: 2, backoff: 1 } }),
      'expected-digest': edited.value.workingDigest,
      'operation-id': 'op-edit-1',
    })
    assert.equal(editOpConflict.status, 'rejected')
    assert.equal(editOpConflict.error?.code, 'revision-conflict')
    assert.equal(await readFile(workingCopyPath, 'utf8'), editedCopyText, 'conflicting operation-id must not modify working copy')

    const refreshed = await invoke('write-refresh', { key, 'operation-id': 'op-refresh-1' })
    assert.equal(refreshed.status, 'ok')
    assert.equal(refreshed.value.key, key)
    assert.deepEqual(await invoke('write-refresh', { key, 'operation-id': 'op-refresh-1' }), refreshed)
    assert.equal((await invoke('write-delete', { key, 'operation-id': 'op-refresh-1' })).error?.code, 'revision-conflict')

    const beforeExternal = await readFile(createdPath, 'utf8')
    await writeFile(createdPath, `${beforeExternal}# external edit\n`, 'utf8')
    const saveConflict = await invoke('write-save', { key, 'operation-id': 'op-save-1' })
    assert.equal(saveConflict.status, 'ok')
    assert.equal(saveConflict.value.saved, false)
    assert.ok(saveConflict.value.needsConfirmation?.message, '2-phase save external-change confirmation must be preserved')

    const saved = await invoke('write-save', { key, 'confirm-overwrite': true, 'operation-id': 'op-save-1' })
    assert.equal(saved.status, 'ok')
    assert.equal(saved.value.saved, true)
    assert.equal(saved.value.view.unsavedChanges, false)
    assert.deepEqual(await invoke('write-save', { key, 'confirm-overwrite': true, 'operation-id': 'op-save-1' }), saved)
    assert.equal((await invoke('write-save', { key, 'operation-id': 'op-save-1' })).error?.code, 'revision-conflict')

    const deleted = await invoke('write-delete', { key, 'operation-id': 'op-delete-1' })
    assert.deepEqual(deleted, { status: 'ok', value: { deleted: true } })
    assert.deepEqual(await invoke('write-delete', { key, 'operation-id': 'op-delete-1' }), deleted, 'delete replay returns cached receipt instead of not-found')
    assert.equal((await invoke('write-delete', { key: missingKey, 'operation-id': 'op-delete-1' })).error?.code, 'revision-conflict')
    assert.equal((await invoke('read-read', { key })).error?.code, 'not-found')

    const enterPath = join(workflowsDir, 'entered_cli.py')
    await writeFile(enterPath, handwrittenScript('Entered CLI'), 'utf8')
    const entered = await invoke('write-enter', { 'script-path': enterPath, 'workflow-id': 'entered_cli', title: 'Entered CLI', source: 'project', 'operation-id': 'op-enter-1' })
    assert.equal(entered.status, 'ok')
    assert.equal(entered.value.entered, true)
    assert.deepEqual(await invoke('write-enter', { 'script-path': enterPath, 'workflow-id': 'entered_cli', title: 'Entered CLI', source: 'project', 'operation-id': 'op-enter-1' }), entered)
    assert.equal((await invoke('write-enter', { 'script-path': enterPath, 'workflow-id': 'other_id', title: 'Entered CLI', source: 'project', 'operation-id': 'op-enter-1' })).error?.code, 'revision-conflict')

    const unenteredPath = join(workflowsDir, 'unentered_cli.py')
    await writeFile(unenteredPath, handwrittenScript('Unentered CLI'), 'utf8')
    const deletedDiscovered = await invoke('write-delete', { 'script-path': unenteredPath, source: 'project', 'operation-id': 'op-delete-discovered' })
    assert.deepEqual(deletedDiscovered, { status: 'ok', value: { deleted: true } })
    await assert.rejects(() => readFile(unenteredPath, 'utf8'), /ENOENT/)
  } finally {
    await close()
    await rm(projectRoot, { recursive: true, force: true })
  }
})
