// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { captureDataIdentity, captureInstallationProof, verifyInstallationProof, verifyLauncherBackup, assertSafeDirectoryMutation, installationIssue } from '../../../domain/agent-adapter-icode/src/client/installation-verification.js'
import { operationDiagnostics } from '../../../domain/agent-adapter-icode/src/client/operation-diagnostics.js'
import { launchCliTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { macTerminals, terminalPreference, macTerminalLaunch, desktopTerminalEnvironment, chooseMacDirectory } from '@icode-teams/plugin-sdk/node/local-terminal'
import { buildWindowsTerminalLauncher, discoverDesktopTerminals, desktopTerminalLaunch } from '@icode-teams/plugin-sdk/node/local-terminal'
import { processAlive } from '../../../domain/agent-adapter-icode/src/client/session-terminal.js'
import { readTerminalPreference } from '@icode-teams/plugin-sdk/node/local-terminal'
import { localTerminalContext, selectLocalTerminal, startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { isHeadlessLinuxEnvironment } from '@icode-teams/plugin-sdk/foundation/agent-runtime/linux-guidance'
import { HEADLESS_LINUX_ICODE_GUIDANCE, headlessLinuxLaunchMessage } from '@icode-teams/internal-agent-domain/linux-guidance'
import { businessTest, caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { WriteStream, constants, existsSync } from 'node:fs'
import { utimes, chmod, copyFile, link, mkdir, rename, mkdtemp, readFile, rm, stat, symlink, writeFile, readdir, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { mock, type TestContext } from 'node:test'
import { context, ROOT_CONTEXT } from '@opentelemetry/api'
import { getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from 'undici'
import { holdTimeout, testGate, waitFor } from '../../../../engineering/testing/async.js'
import { chrysPlatform, extractInstaller, findActiveChrysProcesses, probeChrysVersion, ChrysRuntime, defaultActiveProcesses, defaultProcessBlockers, hasActiveChrysProcess, removeWithTransientLockRetry, safeArchiveMember, invalidateUvToolEntries, officialChrysBinaryPath, uvToolEntries, uvToolEnvironment, restoreUvToolInstallation, uvToolUninstall, type UvRunner } from '../../../domain/agent-adapter-icode/src/client/runtime.js'
import { saveUserDataCheckpoint, snapshotUserData, verifyUserData, clearOrphanedRuntimePaths, boundIdleWaitBlockers, MAX_BLOCKER_EXECUTABLE_LENGTH, MAX_IDLE_WAIT_BLOCKERS, saveOperationHistory, restoreOperationHistory, interruptedOperation } from '../../../domain/agent-adapter-icode/src/client/runtime-storage.js'
import type { FeatureGateway } from '../../../../framework/shared/plugin-contracts/plugins.js'
import { needsInstallationCheck, checkedChrysCatalog, type ChrysRelease, type ChrysUpgradeOperation, type ChrysRuntimeRequest } from '../../../domain/agent-adapter-icode/src/shared/chrys.js'
import { chrysHttpArchiveFixtureOrigin } from '../../support/chrys-archive-transport.js'
import { uvToolInventory } from '../../../domain/agent-adapter-icode/src/client/uv-legacy-tool.js'
import { writeNativeExecutable } from '../../../../engineering/testing/native-executable-fixture.js'
import { ChrysNativeConnections } from '../../../domain/agent-adapter-icode/src/client/native-connections.js'
import { ChrysNativeSessions } from '../../../domain/agent-adapter-icode/src/client/native-sessions.js'
import { UpgradeControls } from '../../../domain/agent-adapter-icode/src/client/operation-control.js'
import { withSelectedChrys } from '../../../domain/agent-adapter-icode/src/client/configuration.js'
import type { ChrysConfigurationRuntimeStatus } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { realpath } from 'node:fs/promises'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { maintainIcode, assertIcodeMayStart, registerIcodeProcess } from '../../../domain/agent-adapter-icode/src/client/process-ownership.js'
import { identifySessionProcesses, parseDarwinProcess } from '../../../domain/agent-adapter-icode/src/client/process-control.js'
import { scanUpgradeSessions } from '../../../domain/agent-adapter-icode/src/client/upgrade-sessions.js'
import { upgradeErrorMessage } from '../../../domain/agent-adapter-icode/src/client/upgrade-error.js'
import { upgradePresentation } from '../../../domain/agent-adapter-icode/src/client/ui/upgrade-presentation.js'

const execute = promisify(execFile)
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

caseTest('Upgrade and rollback failures retain separate causes and actionable guidance on the task card', {
  category: 'unit', reason: 'The same persisted operation must explain both failures without exposing installer output or claiming an unverified installation works.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-rollback-message-'))
  try {
    const error = 'iCode startup check failed (9)'
    const op: ChrysUpgradeOperation = {
      id: randomUUID(), startedAt: new Date().toISOString(), fromVersion: '1.0.0', toVersion: '2.0.0',
      state: 'finished', result: 'rolled-back', installationEffect: 'previous-restored', actualVersion: '1.0.0',
      failedStep: 'verify', issue: installationIssue(new Error(error), 'verify'), error,
    }
    const inspect = async () => (await operationDiagnostics(root, op, new Map())).summary!
    const rollingBack = upgradePresentation({ ...op, state: 'installing', step: 'restore', result: undefined, installationEffect: 'unverified' }, true)
    assert.match(rollingBack.title, /启动检查.*正在恢复原版本/)
    assert.doesNotMatch(rollingBack.detail, /可继续使用|修复安装/)
    const restored = upgradePresentation(op)
    assert.equal(restored.title, '新版本未通过启动检查，已恢复 1.0.0')
    const typed = { ...op, verificationScope: 'installation' as const, issue: { ...op.issue!, code: 'startup-failed' } }
    assert.equal(upgradePresentation({ ...typed, error: 'iCode install failed (1)' }).title, restored.title)
    assert.doesNotMatch(upgradePresentation({ ...typed, result: 'failed', error: 'diagnostic; recovery failed: injected' }).title, /未能恢复/)
    assert.match(restored.detail, /可继续使用.*重新升级/)
    assert.equal(restored.steps[3].state, 'failed')
    assert.equal((await inspect()).title, restored.title)
    op.error = 'iCode version mismatch: expected 2.0.0, got 1.0.0'
    assert.match(upgradePresentation(op).title, /与所选版本不符/)
    op.error = 'iCode version mismatch: expected 2.0.0, got unknown'
    assert.match(upgradePresentation(op).title, /无法确认安装的版本号/)
    op.state = 'installing'
    op.result = undefined
    op.installationEffect = 'unverified'
    op.actualVersion = undefined
    op.error = error + '; recovery failed: copyfile failed (EPERM)'
    op.recoveryIssue = installationIssue(Object.assign(new Error('EPERM'), {
      code: 'EPERM', syscall: 'copyfile', path: '/private/backup', dest: '/private/bin',
    }), 'restore')
    const failed = upgradePresentation(op)
    assert.match(failed.title, /启动检查.*原版本也未能恢复/)
    assert.match(failed.detail, /权限.*修复安装后再启动/)
    assert.doesNotMatch(failed.title + failed.detail, /可继续使用|private|copyfile|诊断|EPERM/)
    const report = await inspect()
    assert.equal(report.title, failed.title)
    assert.match(report.cause, /权限/)
    assert.equal(report.destinationPath, '/private/bin')
    assert.match(report.nextAction, /修复安装/)
    for (const [code, action] of [['ENOSPC', /清理磁盘空间/], ['EBUSY', /关闭占用文件的程序/]] as const) {
      op.recoveryIssue = installationIssue(Object.assign(new Error(code), { code }), 'restore')
      assert.match(upgradePresentation(op).detail, action)
    }
    op.recoveryIssue = installationIssue(new Error('unknown'), 'restore')
    op.error = 'iCode install failed (1); uv recovery failed: iCode recovery startup check failed (3)'
    assert.match(upgradePresentation(op).title, /新版本安装程序执行失败/)
    assert.match(upgradePresentation(op).detail, /原版本未通过启动检查.*修复安装/)
    op.error = 'staged iCode runtime does not report 2.0.0 (got 1.9.0); recovery failed: spawn /tmp/previous-chrys failed (ENOENT)'
    assert.match(upgradePresentation(op).title, /安装包版本与所选版本不符/)
    assert.match(upgradePresentation(op).detail, /无法使用原版本备份/)
    op.error = 'unknown; recovery failed: private reason'
    op.abandonedAt = op.startedAt
    assert.match(upgradePresentation(op).detail, /无法确定.*修复安装/)
    assert.doesNotMatch(upgradePresentation(op).detail, /private|权限|可继续使用/)
    op.recoveryIssue = undefined
    op.error = error
    assert.equal(upgradePresentation(op).title, '安装仍需检查')
    assert.match(upgradePresentation(op).detail, /检查当前安装/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Preparation progress distinguishes empty legacy checks, file contention, and configuration failures', {
  category: 'unit', reason: 'Persisted pre-installation records must keep their actual stage in both the task card and diagnostics without requesting session exit or treating the launcher as modified.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-preparation-'))
  try {
    const op: ChrysUpgradeOperation = { id: randomUUID(), state: 'preparing', step: 'wait', startedAt: new Date().toISOString(), toVersion: '2.0.0' }
    const inspect = () => operationDiagnostics(root, op, new Map([[op.id, op]]))
    assert.equal(upgradePresentation(op).steps[1].label, '等待退出')
    assert.doesNotMatch((await inspect()).summary!.nextAction, /退出/)
    assert.equal(needsInstallationCheck(interruptedOperation(op)), false)
    op.failedStep = op.step
    op.step = undefined
    op.state = 'finished'
    op.result = 'failed'
    op.completedAt = op.startedAt
    for (const code of ['file-busy', 'configuration-access'] as const) {
      op.issue = { code, step: 'wait', message: '不可用', guidance: '请重试' }
      const view = upgradePresentation(op), summary = (await inspect()).summary!
      assert.deepEqual(view.steps[1], { label: '等待退出', state: 'failed' })
      assert.equal(summary.stage, '检查会话')
      assert.match(view.title, code === 'file-busy' ? /程序正在使用/ : /上次升级无法读取配置/)
      assert.doesNotMatch(view.title + summary.nextAction, /退出会话/)
      assert.equal(needsInstallationCheck(op), false)
    }
    const history = join(root, 'upgrade.json')
    await writeFile(history, JSON.stringify({schemaVersion:2, records:[{ ...op, preparationStage: 'waiting-sessions' }]}))
    const [restored] = await restoreOperationHistory(history, undefined)
    assert.equal('preparationStage' in restored, false)
    assert.equal(restored.failedStep, 'wait')
    const session = { id: randomUUID(), title: 'x'.repeat(4095) + '🌱' }
    op.idleWait = { owner: root, startedAt: op.startedAt, deadline: op.startedAt, checkedAt: op.startedAt,
      blockers: [{pid: 91, executable: 'icode', reason: 'injected', sessions: [session]}] }
    await writeFile(history, JSON.stringify({schemaVersion:2, records:[op]}))
    const [old] = await restoreOperationHistory(history, undefined)
    assert.equal(old.idleWait!.blockers[0].sessions![0].title, 'x'.repeat(4095))
    await writeFile(history, JSON.stringify({schemaVersion:2, records:[{ ...op, preparationStage: 'invalid' }]}))
    await assert.rejects(restoreOperationHistory(history, undefined), /invalid iCode operation history/)
    session.title = 'x'.repeat(4097)
    await saveOperationHistory(history, new Map(), op)
    const saved = JSON.parse(await readFile(history, 'utf8'))
    assert.equal(saved.records[0].idleWait.blockers[0].sessions[0].title, session.title.slice(0, 4096))
    assert.equal(session.title.length, 4097)
    assert.deepEqual(await restoreOperationHistory(history, undefined), saved.records)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Normal waiting and installation diagnostics explain progress without inventing a failure',{category:'unit',reason:'The read-only diagnostic reader distinguishes an active step from a missing failure reason and never writes files or offers unsafe continuation while installation is running.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'icode-running-diagnostic-')),at=new Date().toISOString()
  try{
    for(const step of ['wait','install'] as const){
      const op:ChrysUpgradeOperation={id:randomUUID(),state:step==='wait'?'preparing':'installing',step,toVersion:'2.0.0',startedAt:at,installationEffect:step==='install'?'unverified':'unchanged',idleWait:{owner:root,startedAt:at,checkedAt:at,deadline:at,blockers:[{pid:123,executable:'iCode',reason:'injected'}]}}
      const report=await operationDiagnostics(root,op,new Map([[op.id,op]]));assert.equal(report.summary!.title,'升级进行中');assert.doesNotMatch(report.summary!.cause,/未记录|升级未完成/);assert.doesNotMatch(report.summary!.nextAction,/放弃/)
      if(step==='install')assert.equal(report.summary!.installation,'正在更新并检查安装')
    }
    assert.deepEqual(await readdir(root),[],'viewing diagnostics never creates files or changes a task')
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Detailed download causes remain in redacted local diagnostics rather than upgrade telemetry',{category:'unit',reason:'Real runtime failures and the production observer verify that local causes survive for diagnosis while event/span errors do not export private paths or credentials.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'icode-private-diagnostics-')),entry=join(root,process.platform==='win32'?'icode.exe':'icode'),dataDir=join(root,'data'),observed=observedTestContext('icode-local-diagnostic-boundary')
  const runtime=new ChrysRuntime({dataDir,binaryPath:entry,trace:observed.context.observe,activeProcesses:async()=>false,gateway:{async download(){throw new Error('fetch failed',{cause:Object.assign(new Error(`proxy failure api_key=diagnostic-secret path=${join(root,'private-settings.yaml')}`),{code:'ECONNRESET'})})}}})
  try{
    await writeNativeExecutable(entry,`#!${process.execPath}\nconsole.log('1.0.0')`)
    const catalog={releases:[{version:'2.0.0',publishedAt:new Date().toISOString(),artifacts:[{id:`2.0.0:${chrysPlatform()}`,platform:chrysPlatform(),fileName:'fixture.zip',size:1,sha256:'a'.repeat(64),url:'https://archive.example/fixture.zip'}]}]}
    await runtime.start('2.0.0',catalog);const result=await waitFor(()=>runtime.operationSnapshot(),value=>!value.active,'private failure recorded')
    assert.match(result.operation!.error!,/diagnostic-secret/)
    const records=await waitFor(()=>observed.records.filter(record=>record.kind==='span'&&record.name==='chrys.runtime.upgrade'),records=>records.length>0,'upgrade span recorded')
    assert.doesNotMatch(JSON.stringify(records),/diagnostic-secret|private-settings/)
    const report=await runtime.diagnostics(result.operation!.id);assert.doesNotMatch(JSON.stringify(report),/diagnostic-secret/);assert.match(report.error!,/redacted/)
  }finally{await runtime.stop();await observed.context.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

caseTest('Rejected archive structure is distinct from a network download failure', {
  category:'unit', reason:'A corrupt local archive exercises the extractor and both user-facing descriptions.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-package-reason-')), archive = join(root, 'broken.tar')
  try {
    await writeFile(archive, 'broken')
    const error = await extractInstaller(archive, join(root, 'output'), process.platform, join(root, 'log')).catch((failure: Error) => failure)
    assert.ok(error instanceof Error)
    const op: ChrysUpgradeOperation = {id:randomUUID(), toVersion:'2.0.0', startedAt:new Date().toISOString(), verificationScope:'installation',
      state:'finished', result:'failed', failedStep:'download', issue:installationIssue(error, 'download'), error:String(error)}
    const view = upgradePresentation(op)
    assert.equal(view.title,'安装包解压或结构校验未通过')
    assert.equal((await operationDiagnostics(root,op,new Map())).summary!.cause,view.title)
    assert.doesNotMatch(view.detail,/网络/)
  } finally { await rm(root,{recursive:true,force:true}) }
})

for (const expected of ['data-changed','evidence-missing','evidence-unreadable']) caseTest('Legacy inspection preserves evidence until an explicit reinstall: ' + expected, {
  category:'unit', reason:'Exercise the original checkpoint, a confirmed reinstall and interrupted download using an isolated release service.', timeout:30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-recovery-owner-')), id=randomUUID(), entry=join(root,process.platform==='win32'?'icode.exe':'icode')
  const dataPaths={config:join(root,'config'),sessionRoot:join(root,'sessions')}, cfg=join(dataPaths.config,'settings.yaml')
  const file=join(root,'operations',id+'.data.json')
  let downloads=0
  const open = () => new ChrysRuntime({ dataDir: root, binaryPath: entry, gateway: {
    async download(_feature, _url, destination) {
      downloads++
      await writeFile(destination, 'x')
      return { size: 1 }
    },
  } })
  let runtime=open()
  const settle=()=>waitFor(()=>runtime.operationSnapshot(),value=>!value.active,'recovery settled')
  try {
    for (const path of [dataPaths.config,dataPaths.sessionRoot,dirname(file)]) await mkdir(path)
    await writeFile(cfg,'original')
    await saveUserDataCheckpoint(root,id,await snapshotUserData(dataPaths))
    const proof=await captureInstallationProof({entry,dataOperationId:id,dataPaths,effect:'unchanged'})
    await saveOperationHistory(join(root,'operations','upgrade.json'),new Map(),{
      id,state:'installing',previousMethod:'pyapp',toVersion:'2.0.0',startedAt:new Date().toISOString(),installationEntry:entry,
      installationEffect:'unverified',cleanupComplete:false,recoveryTarget:{entry,dataOperationId:id,dataPaths,dataIdentity:await captureDataIdentity(dataPaths),
        identity:{directory:proof.directory, launcher:proof.launcher}},
    })
    await runtime.initialize()
    assert.equal((await settle()).actions.recover,true)
    if (expected==='data-changed') await writeFile(cfg,'changed')
    else if (expected==='evidence-missing') await rm(file)
    else await writeFile(file,'{}')
    const check=()=>runtime.controlOperation({action:'operation-reconcile',operationId:id,requestId:randomUUID()})
    for (const phase of ['recheck','restart']) {
      if (phase==='recheck') await check()
      if (phase==='restart') { await runtime.stop(); runtime=open(); await runtime.initialize() }
      const snapshot=await settle()
      assert.equal(snapshot.operation!.issue?.code,expected,phase)
      assert.equal(snapshot.actions.recover,true,phase)
      assert.equal(snapshot.actions.abandon,true,phase)
      assert.equal(snapshot.operation!.id,id)
      await assert.rejects(runtime.start('2.0.0',undefined,{recoveryOf:id}),/恢复目标/)
    }
    assert.equal(downloads,0)
    const platform = chrysPlatform()
    const artifact = { id: '2.0.0:' + platform, platform, fileName: 'bad.tar.gz', size: 1, sha256: 'a'.repeat(64), url: 'https://archive.example/bad.tar.gz' }
    const catalog = { releases: [{ version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [artifact] }] }
    const recovery = await runtime.start('2.0.0', catalog, { recoveryOf: id, acknowledged: true })
    const { operation, actions } = await settle()
    assert.equal(downloads, 1, operation?.error)
    assert.equal(operation!.recoveryTarget!.dataOperationId, recovery.id)
    assert.equal(operation!.verificationScope, 'installation')
    assert.equal(runtime.getOperation(id).issue!.code, expected)
    assert.equal(await readFile(cfg,'utf8'),expected === 'data-changed' ? 'changed' : 'original')
    assert.deepEqual([actions.retry, actions.recover, actions.reconcile], [false, true, true])
    const view = upgradePresentation(operation!)
    const summary = (await runtime.diagnostics(recovery.id)).summary!
    assert.equal(view.title, '安装包校验失败')
    assert.equal(summary.cause, view.title)
    assert.doesNotMatch(view.detail + summary.nextAction, /重试升级|放弃任务/)
    await runtime.stop(); runtime=open(); await runtime.initialize()
    const restarted = await settle()
    assert.equal(restarted.operation!.recoveryOf,id)
    assert.equal(restarted.actions.recover,true)
    assert.equal(downloads,1)
    await rename(dataPaths.config, dataPaths.config + '-old')
    await mkdir(dataPaths.config)
    await runtime.controlOperation({action:'operation-reconcile',operationId:recovery.id,requestId:randomUUID()})
    const moved = await settle()
    assert.equal(moved.operation!.issue!.code,'target-changed')
    assert.equal(moved.actions.recover,false)
  } finally { await runtime.stop(); await rm(root,{recursive:true,force:true}) }
})

caseTest('Installation records retain task lineage without reading a configuration checkpoint', {
  category:'unit', reason:'A v2 reader still requires a valid task identifier; neither a missing nor a corrupt sidecar means the application was modified.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-proof-')), id = randomUUID(), path = join(root, 'upgrade.json')
  try {
    const proof = await captureInstallationProof({entry:join(root,'chrys'), dataOperationId:id, effect:'unchanged'})
    const op: ChrysUpgradeOperation = {id, state:'finished',result:'failed', failedStep:'download', toVersion:'2.0.0', startedAt:new Date().toISOString(), completedAt:new Date().toISOString(), proof, verificationScope:'installation', }
    await saveOperationHistory(path, new Map(), op)
    assert.equal((await restoreOperationHistory(path,undefined))[0].proof?.dataOperationId,id)
    assert.deepEqual(await readdir(root),['history.json','upgrade.json'])
    await writeFile(path,JSON.stringify({schemaVersion:2,records:[{...op,proof:{...proof,dataOperationId:randomUUID()}}]}))
    await assert.rejects(restoreOperationHistory(path,undefined), /invalid iCode operation history/)
    await writeFile(path,JSON.stringify({schemaVersion:2,records:[{...op,verificationScope:'unknown'}]}))
    await assert.rejects(restoreOperationHistory(path,undefined), /invalid iCode operation history/)
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('Upgrade diagnosis preserves file endpoints, permission provenance and all four progress steps', {
  category: 'unit', reason: 'Serialize and reload operation evidence from controlled native errors including Downloads in a path, and distinguish legacy permission records, active locks and genuine installation damage.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-issue-'))
  try {
    const path = join(root,'Downloads','extract','icode.exe'), dest = join(root,'bin','icode.exe.next')
    const at = new Date().toISOString()
    const base: ChrysUpgradeOperation = { id:randomUUID(), state:'finished',result:'failed', failedStep:'install', toVersion:'2.0.0', startedAt:at, completedAt:at }
    for (const syscall of ['copyfile','rename']) {
      const err = Object.assign(new Error('EPERM '+syscall+' '+path+' -> '+dest), {code:'EPERM', path, dest, syscall})
      const issue = installationIssue(new Error('stage failed',{cause:err}),'install')
      const file = join(root,'upgrade.json')
      await saveOperationHistory(file,new Map(),{...base,issue,error:err.message,verificationScope:'installation'})
      const [op] = await restoreOperationHistory(file,undefined)
      const summary = (await operationDiagnostics(root,op,new Map())).summary!
      assert.equal(summary.path,undefined)
      assert.equal(summary.sourcePath,path)
      assert.equal(summary.destinationPath,dest)
      assert.equal(op.issue?.systemCode,'EPERM')
      assert.equal(op.issue?.syscall,syscall)
      const view = upgradePresentation(op)
      assert.equal(view.steps.length,4)
      assert.equal(view.title,'没有权限读写安装文件')
      assert.match(view.detail,/检查文件权限/)
      assert.match(summary.cause,syscall === 'copyfile' ? /复制/ : /移动/)
    }
    const legacy = { ...base, failedStep:'wait' as const }
    const locked = { ...legacy, error: "EBUSY: resource busy or locked, open 'C:\\chrys\\settings.yaml'" }
    assert.match(upgradePresentation(locked).title,/配置文件被占用/)
    assert.equal(upgradePresentation({...base,failedStep:'prepare'}).steps.every(step=>step.state==='pending'),true)
    for (const folder of ['trajectory','tool_results','background']) {
      const op = {...legacy,error:"EPERM: scandir 'C:\\chrys\\sessions\\3320093d497a\\"+folder+"'"}
      assert.match(upgradePresentation(op).title,/历史会话/)
      assert.doesNotMatch(upgradePresentation({...op,verificationScope:'installation'}).title,/历史会话/)
      assert.doesNotMatch(upgradePresentation({...op,failedStep:'verify'}).title,/历史会话/)
    }
    for (const error of ["EPERM: scandir '/chrys/sessions/.locks'",'background failure: EPERM',"EPERM: scandir '/chrys/agents'"]) {
      const op = {...legacy,error}
      const view = upgradePresentation(op)
      assert.doesNotMatch(view.title+view.detail,/历史会话|查看受阻路径/)
      assert.match((await operationDiagnostics(root,op,new Map())).summary!.nextAction,/未保存具体位置/)
    }
    const warning = {...base, result:'completed' as const, installationEffect:'target-verified' as const, cleanupComplete:true, cleanupWarning:{code:'cache-cleanup',step:'verify' as const,message:'升级缓存未清理',guidance:'可稍后清理'}}
    assert.equal(upgradePresentation(warning).tone,'warning')
    assert.match(upgradePresentation(warning).detail,/临时文件未清理.*后续维护/)
    assert.equal((await operationDiagnostics(root,warning,new Map())).summary!.cause,'升级缓存未清理')
  } finally { await rm(root,{recursive:true,force:true}) }
})

for(const mode of ['normal','external','failed'] as const) caseTest(`A single consent stops sessions before forcing verified survivors: ${mode}`,{category:'unit',reason:'Injected session owners verify graceful RPC coordination and unsupported external sessions without sending any OS signal.'},async()=>{
  const entry=resolve('graceful-fixture/chrys.exe'),at=new Date().toISOString(),pid=71823
  let present=true,stops=0,forced=0
  const row={pid,executable:'chrys-runtime.exe',reason:'injected' as const,installationEntry:entry,canTerminate:true,sessions:[{id:'3320093d-497a-4000-8000-123456789abc'}]}
  const op:ChrysUpgradeOperation={id:randomUUID(),state:'preparing',step:'wait',installationEntry:entry,toVersion:'2.0.0',startedAt:at,idleWait:{owner:entry,startedAt:at,checkedAt:at,deadline:at,blockers:[row]}}
  const unregister = mode === 'external' ? () => {} : registerIcodeProcess(pid, { entry, kind: 'session', sessions: () => row.sessions, stop: async () => {
    stops++
    if (mode === 'failed') throw new Error('still active')
    present = false
  } })
  const controls=new UpgradeControls({ async reconcile() { throw new Error("unexpected inspection") },current:()=>op,active:()=>true,canCancel:()=>true,reserveCancellation:()=>()=>{},abort(){},async patch(value,changes){Object.assign(value,structuredClone(changes))},async scan(){return present?[row]:[]},async terminate(){forced++;present=false;return'terminated'}})
  try{
    await assert.rejects(controls.plan(op.id,'user'),/只允许/)
    const plan = await controls.plan(op.id, 'installation')
    await assert.rejects(controls.run(op.id, 'terminate', randomUUID(), plan.id, false), /清单已过期/)
    assert.equal(stops + forced, 0)
    await controls.run(op.id, 'terminate', randomUUID(), plan.id, true)
    await controls.stop()
    assert.equal(stops, mode === 'external' ? 0 : 1)
    assert.equal(forced, mode === 'normal' ? 0 : 1)
    assert.equal(op.control!.state, 'completed')
    assert.deepEqual(op.controls?.map(item => item.kind), ['terminate'])
    assert.equal(present, false)
  }finally{unregister()}
})

caseTest('Linux upgrade excludes the host and parent even across privileged ancestors', {
  category:'unit', skip: process.platform !== 'linux', reason:'Read-only ancestry checks must exclude the entire Teams chain without opening privileged ancestor executables.',
}, async () => {
  const rows = await identifySessionProcesses([process.pid, process.ppid])
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row.canTerminate, false)
    assert.match(row.protectedReason!, /Teams/)
  }
})

caseTest('Upgrade closes an owned stdio session without a verified Python lock probe', {
  category: 'unit', reason: 'An isolated ACP subprocess writes a real active record, receives cancellation and saves on EOF. Any forced termination fails the assertion.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-graceful-')))
  const id = randomUUID(), entry = process.execPath, engine = join(root, 'engine.cjs')
  const locks = join(root, 'sessions', '.locks'), proof = join(root, 'saved')
  const file = join(locks, id.replaceAll('-', '').slice(0, 12) + '.active.json')
  const native = new ChrysNativeSessions({ entry, args:[engine], version:'0.38.0', environment:{SESSION:id, OWNER_FILE:file, SAVE_FILE:proof}, processCwd:root })
  try {
    await mkdir(locks, {recursive:true})
    await writeFile(engine, `const fs = require('node:fs'), sessionId = process.env.SESSION
      const input = require('node:readline').createInterface({input:process.stdin})
      let cancelled = ''
      input.on('line', line => {
        const q = JSON.parse(line)
        if (q.method === 'session/cancel') { cancelled = q.params.sessionId; return }
        if (q.method === 'session/new') fs.writeFileSync(process.env.OWNER_FILE, JSON.stringify({session_id:sessionId,pid:process.pid,started_at:new Date().toISOString()}))
        const result = q.method === 'initialize' ? {protocolVersion:1,agentInfo:{version:'0.38.0'}} : {sessionId}
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n')
      })
      input.on('close', () => fs.writeFileSync(process.env.SAVE_FILE, cancelled))`)
    await native.call({action:'native.create', cwd:root})
    const scan = () => scanUpgradeSessions({entry, target:entry, method:'pyapp', owner:'fixture', environment:{}, paths:{sessionRoot:{path:root,confidence:'verified'}}}, {authorize:true})
    const at = new Date().toISOString()
    const op: ChrysUpgradeOperation = { id:randomUUID(), state:'preparing', step:'wait', installationEntry:entry, startedAt:at, toVersion:'2.0.0',
      idleWait:{owner:entry, startedAt:at, checkedAt:at, deadline:at, blockers:await scan()} }
    let forced = false
    const controls = new UpgradeControls({
      current:()=>op, active:()=>true, canCancel:()=>true, reserveCancellation:()=>()=>{}, abort(){}, scan,
      async patch(value, changes) { Object.assign(value, structuredClone(changes)) },
      async reconcile() { throw new Error('unexpected inspection') },
      async terminate() { forced = true; throw new Error('unexpected force') },
    })
    const plan = await controls.plan(op.id, 'installation')
    assert.equal(plan.processes[0].canTerminate, false)
    await controls.run(op.id, 'terminate', randomUUID(), plan.id, true)
    await controls.stop()
    assert.equal(forced, false)
    assert.equal(op.control!.results![0].state, 'exited')
    assert.equal(await readFile(proof, 'utf8'), id)
    assert.deepEqual(await scan(), [])
  } finally { await native.dispose(); await rm(root, {recursive:true, force:true}) }
})

for (const mode of ['no-lock', 'no-identity', 'still-running', 'replaced', 'extra-session', 'other-installation', 'maintenance', 'unregistered', 'lost-lock', 'force-failed', 'disconnected', 'new-during-stop'] as const) {
  caseTest('Upgrade graceful exit is bound to a registered connection: ' + mode, {
    category: 'unit', reason: 'Temporary active records and controlled process identities separate the RPC connection from permission to terminate a process.',
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'icode-exit-'))
    const entry = join(root, 'chrys.exe'), at = new Date().toISOString(), pid = 71825, id = randomUUID()
    const locks = join(root, 'sessions', '.locks'), file = join(locks, id.replaceAll('-', '').slice(0, 12) + '.active')
    const installation = { entry, target: entry, method:'pyapp', owner:'fixture', environment:{}, paths:{sessionRoot:{path:root,confidence:'verified'}} } as Parameters<typeof scanUpgradeSessions>[0]
    let present = true, stops = 0, forced = 0
    let lockVerified = ['lost-lock', 'force-failed', 'disconnected', 'new-during-stop'].includes(mode)
    const connected = mode === 'extra-session' ? [{id}, {id:'not-approved'}] : [{id}]
    const scan = () => scanUpgradeSessions(installation, {
      authorize: true, alive: () => present,
      locks: lockVerified ? async (_installation, files) => new Map(files.map(path => [path, present])) : undefined,
      identify: async () => mode === 'no-identity' ? [] : [{ pid, executable:'chrys.exe', executablePath:entry, userId:'fixture', createdAt:'1', reason:'injected', canTerminate:true }],
    })
    const owner = {
      entry: mode === 'other-installation' ? join(root, 'other.exe') : entry,
      kind: mode === 'maintenance' ? 'maintenance' as const : 'session' as const,
      sessions: () => connected,
      stop: async () => {
        stops++
        if (mode === 'lost-lock') lockVerified = false
        if (mode === 'disconnected') connected.length = 0
        if (mode === 'new-during-stop') connected.push({id:'not-approved'})
        if (mode !== 'no-lock' && mode !== 'no-identity') throw new Error('still active')
        present = false
      },
    }
    let unregister = mode === 'unregistered' ? () => {} : registerIcodeProcess(pid, owner)
    try {
      await mkdir(locks, {recursive:true})
      await writeFile(file + '.lock', '')
      await writeFile(file + '.json', JSON.stringify({session_id:id, pid, started_at:at}))
      const op: ChrysUpgradeOperation = { id:randomUUID(), state:'preparing', step:'wait', installationEntry:entry, startedAt:at, toVersion:'2.0.0',
        idleWait:{owner:entry, startedAt:at, checkedAt:at, deadline:at, blockers:await scan()} }
      const controls = new UpgradeControls({
        current:()=>op, active:()=>true, canCancel:()=>true, reserveCancellation:()=>()=>{}, abort(){}, scan,
        async patch(value, changes) { Object.assign(value, structuredClone(changes)) },
        async reconcile() { throw new Error('unexpected inspection') },
        async terminate() {
          forced++
          if (mode !== 'disconnected') throw new Error('终止被拒绝')
          present = false
          return 'terminated'
        },
      })
      const plan = await controls.plan(op.id, 'installation')
      assert.equal(plan.processes[0].canTerminate, lockVerified)
      assert.equal(plan.processes[0].manualExitReason, undefined)
      if (mode === 'replaced') { unregister(); unregister = registerIcodeProcess(pid, owner) }
      await controls.run(op.id, 'terminate', randomUUID(), plan.id, true)
      await controls.stop()
      assert.equal(stops, ['no-lock', 'no-identity', 'still-running', 'lost-lock', 'force-failed', 'disconnected', 'new-during-stop'].includes(mode) ? 1 : 0)
      assert.equal(forced, mode === 'force-failed' || mode === 'disconnected' ? 1 : 0)
      assert.equal(op.control!.state, present ? 'failed' : 'completed')
      assert.equal(op.control!.results![0].state, present ? 'failed' : forced ? 'terminated' : 'exited')
      if (mode === 'replaced') assert.equal((await controls.plan(op.id, 'installation')).processes[0].manualExitReason, undefined)
      if (['still-running', 'unregistered', 'force-failed', 'lost-lock'].includes(mode)) {
        const residual = await controls.plan(op.id, 'installation')
        assert.match(residual.processes[0].manualExitReason!, mode === 'force-failed' ? /终止被拒绝/ : /无法确认会话锁/)
        await assert.rejects(controls.run(op.id, 'terminate', randomUUID(), residual.id, true), /清单已过期/)
        if (mode === 'still-running') {
          const newcomer = join(locks, '7420093d497a.active')
          await writeFile(newcomer + '.json', JSON.stringify({session_id:'7420093d-497a-4000-8000-123456789abc', pid:pid+1, started_at:at}))
          const mixed = await controls.plan(op.id, 'installation')
          assert.equal(mixed.processes.length, 2)
          await controls.run(op.id, 'terminate', randomUUID(), mixed.id, true)
          await controls.stop()
          assert.deepEqual(op.control!.results!.map(row => row.pid), [pid+1])
          assert.equal(stops, 1)
          assert.equal((await controls.plan(op.id, 'installation')).processes.filter(row => row.manualExitReason).length, 2)
          await rm(newcomer + '.json')
        }
        const nextId = randomUUID(), nextFile = join(locks, nextId.replaceAll('-', '').slice(0, 12) + '.active')
        await writeFile(nextFile + '.lock', '')
        await writeFile(nextFile + '.json', JSON.stringify({session_id:nextId, pid, started_at:at}))
        assert.equal((await controls.plan(op.id, 'installation')).processes[0].manualExitReason, undefined)
      }
    } finally { unregister(); await rm(root, {recursive:true, force:true}) }
  })
}

caseTest('A new session inside a confirmed process requires fresh force consent', {category:'unit',reason:'Session identity changes are independent from stable process PID and creation time; recording ports prove the new session is not killed.'},async()=>{
  const at=new Date().toISOString(),entry=resolve('session-consent/chrys.exe'),id=randomUUID();let forced=0
  const row={pid:71824,executable:'chrys.exe',executablePath:entry,createdAt:'original',userId:'fixture',installationEntry:entry,canTerminate:true,reason:'injected' as const,sessions:[{id:'old-session'}]}
  const op:ChrysUpgradeOperation={id,state:'preparing',step:'wait',installationEntry:entry,toVersion:'2.0.0',startedAt:at,idleWait:{owner:entry,startedAt:at,checkedAt:at,deadline:at,blockers:[row]}}
  const controls=new UpgradeControls({ async reconcile() { throw new Error("unexpected inspection") },current:()=>op,active:()=>true,canCancel:()=>true,reserveCancellation:()=>()=>{},abort(){},async patch(value,changes){Object.assign(value,structuredClone(changes))},async scan(){return structuredClone([row])},async terminate(){forced++;return'terminated'}})
  let stops = 0
  const unregister = registerIcodeProcess(row.pid, { entry, kind: 'session', sessions: () => row.sessions, stop: async () => { stops++ } })
  try {
    const plan = await controls.plan(id, 'installation')
    row.sessions = [{ id: 'new-session' }]
    await controls.run(id, 'terminate', randomUUID(), plan.id, true)
    await controls.stop()
    assert.equal(stops, 0)
  } finally { unregister() }
  assert.equal(forced,0);assert.equal(op.control!.state,'failed');assert.match(op.control!.results![0].error!,/会话清单已变化/)
})

for (const scenario of ['active', 'stale', 'dead-owner', 'missing-owner', 'malformed-owner', 'missing-meta', 'same-pid', 'foreign', 'identity-error'] as const) caseTest(`Native upgrade session discovery: ${scenario}`, { category:'unit', reason:'Temporary lease and metadata files plus injected OS identity/lock ports verify native ownership without signalling any user process.' }, async () => {
  const root=await mkdtemp(join(tmpdir(),'icode-native-upgrade-')),entry=join(root,'bin','chrys.exe'),sessions=join(root,'sessions'),locks=join(sessions,'.locks'),pid=70123
  const ids=['3320093d-497a-4000-8000-123456789abc','4420093d-497a-4000-8000-123456789abc']
  const installation={entry,target:entry,method:'pyapp',owner:'fixture',environment:{},paths:{sessionRoot:{path:root,confidence:'verified'}}} as Parameters<typeof scanUpgradeSessions>[0]
  try {
    await mkdir(locks,{recursive:true})
    for (const id of ids.slice(0,scenario==='same-pid'?2:1)) {
      const short=id.replaceAll('-','').slice(0,12);await writeFile(join(locks,short+'.active.lock'),'')
      if(scenario!=='missing-owner') await writeFile(join(locks,short+'.active.json'),JSON.stringify(scenario==='malformed-owner'?{pid}:{session_id:id,pid,started_at:new Date().toISOString()}))
      if(scenario!=='missing-meta') { await mkdir(join(sessions,short));await writeFile(join(sessions,short,'session.json'),JSON.stringify({meta:{session_id:id,title:'原会话名',custom_title:'修复登录问题',primary_cwd:root},messages:[]})) }
    }
    await mkdir(join(sessions,'old-history'));await writeFile(join(sessions,'old-history','session.json'),'{broken')
    const scan=()=>scanUpgradeSessions(installation,{authorize:true,locks:async (_installation,files)=>new Map(files.map(path=>[path,!['stale','dead-owner','missing-owner'].includes(scenario)])),alive:()=>!['stale','dead-owner'].includes(scenario),identify:async()=>{if(scenario==='identity-error')throw new Error('identity denied');return [{pid,executable:'chrys-runtime.exe',executablePath:scenario==='foreign'?join(root,'other','chrys.exe'):entry,userId:'fixture',createdAt:'fixture',reason:'injected',canTerminate:true}]}})
    if (scenario === 'identity-error') {
      let queries = 0
      const visible = await scanUpgradeSessions(installation, { alive: () => true, identify: async () => { queries++; throw new Error('must not run') } })
      assert.equal(queries, 0)
      assert.equal(visible[0].canTerminate, false)
      assert.equal(visible[0].sessions?.[0].title, '修复登录问题')
    }
    if(['malformed-owner','identity-error'].includes(scenario)) { await assert.rejects(scan(),(error:any)=>error.code==='session-access'&&Boolean(error.path));return }
    if (scenario === 'foreign') {
      const other = join(root,'other','chrys.exe')
      for (const path of [entry, other]) { await mkdir(dirname(path)); await writeFile(path, 'launcher') }
      installation.paths.pyappRuntime = {path:dirname(entry),confidence:'verified'}
      for (const [verifiedRuntime, expected] of [[dirname(entry),1],[dirname(other),0]] as const) {
        const unregister = registerIcodeProcess(pid, {entry:other, verifiedRuntime, kind:'session', sessions:()=>[{id:ids[0]}]})
        try {
          assert.equal((await scan()).length, expected)
          assert.equal((await scanUpgradeSessions(installation,{alive:()=>true})).length, expected)
          if (!expected) {
            await rm(other)
            await link(entry, other)
            assert.equal((await scan()).length, 1)
          }
        } finally { unregister() }
      }
    }
    const rows=await scan()
    if (scenario === 'stale') {
      await writeFile(join(locks,'3320093d497a.active.json'), '{')
      assert.deepEqual(await scan(), [])
      await assert.rejects(scanUpgradeSessions(installation), {code:'session-access'})
    }
    if(['stale','dead-owner','missing-owner'].includes(scenario)) { assert.deepEqual(rows,[]);return }
    assert.equal(rows.length,1);assert.equal(rows[0].pid,pid);assert.equal(rows[0].canTerminate,scenario!=='foreign')
    assert.equal(rows[0].sessions![0].id,ids[0]);assert.equal(rows[0].sessions!.length,scenario==='same-pid'?2:1)
    if (scenario === 'same-pid') {
      await rm(join(locks, '4420093d497a.active.lock'))
      const [mixed] = await scan()
      assert.equal(mixed.sessions!.length, 2)
      assert.equal(mixed.canTerminate, false)
      assert.match(mixed.protectedReason!, /会话锁/)
    }
    if(scenario==='missing-meta') assert.ok(rows[0].sessions![0].metadataError)
    else { assert.equal(rows[0].sessions![0].title,'修复登录问题');assert.equal(rows[0].sessions![0].cwd,root) }
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Darwin consent requires an absolute image, not a fixed width date or a command name', {
  category:'unit', reason:'Captured ps column shapes exercise whitespace, localized values and spaces in a full executable path.',
}, () => {
  const result = parseDarwinProcess('  123   501   Mon  Jul   7 12:13:14 2025   /Applications/iCode Teams/bin/chrys')
  assert.equal(result.executablePath, '/Applications/iCode Teams/bin/chrys')
  assert.equal(result.createdAt, 'Mon Jul 7 12:13:14 2025')
  assert.throws(() => parseDarwinProcess('123 501 Mon Jul 7 12:13:14 2025 chrys'), /路径/)
})

caseTest('Upgrade scans batch lock probes, skip stale records and only authorize on demand', {
  category:'unit', reason:'Synthetic sidecars model 48 PIDs without querying or signalling any real user process.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-batch-')), entry = join(root,'chrys.exe')
  const locks = join(root, 'sessions', '.locks')
  const installation = {entry,target:entry,method:'pyapp',owner:'fixture',environment:{},paths:{sessionRoot:{path:root,confidence:'verified'}}} as Parameters<typeof scanUpgradeSessions>[0]
  let queries = 0, batches = 0
  try {
    await mkdir(locks, {recursive:true})
    const files: string[] = []
    for (let i = 0; i < 48; i++) {
      const id = randomUUID(), prefix = join(locks, id.replaceAll('-','').slice(0,12))
      files.push(prefix)
      await writeFile(prefix + '.active.lock','')
      await writeFile(prefix + '.active.json',JSON.stringify({session_id:id,pid:90100+i,started_at:new Date().toISOString()}))
    }
    const ports = {
      cache: new Map(),
      alive: () => true,
      locks: async (_: unknown, paths: string[]) => {
        batches++
        return new Map(paths.map(path => [path, path !== files[0] + '.active.lock']))
      },
      identify: async (pids:number[]) => {
        queries++
        return pids.map(pid => ({ pid, executable:'chrys.exe', reason:'injected' as const, executablePath:entry, canTerminate:pid !== 90101 }))
      },
    }
    const owner = JSON.parse(await readFile(files[1] + '.active.json', 'utf8'))
    const sessionFile = join(root, 'sessions', owner.session_id.replaceAll('-', '').slice(0, 12), 'session.json')
    await mkdir(dirname(sessionFile))
    await writeFile(sessionFile, JSON.stringify({meta:{session_id:owner.session_id,title:'原会话'}}))
    const preview = await scanUpgradeSessions(installation, ports)
    assert.equal(preview.length, 47)
    assert.equal(queries,0)
    assert.equal(batches,1)
    assert.ok(preview.every(row => !row.canTerminate))
    await writeFile(sessionFile, JSON.stringify({meta:{session_id:owner.session_id,title:'新标题'}}))
    const polled = await scanUpgradeSessions(installation, ports)
    assert.equal(polled.length, 47)
    assert.equal(polled.find(row => row.pid === owner.pid)?.sessions?.[0].title, '原会话')
    assert.equal(batches,1,'unchanged stale JSON must not restart the lock helper on every poll')
    const plan = await scanUpgradeSessions(installation,{...ports,authorize:true})
    assert.equal(plan.find(row => row.pid === owner.pid)?.sessions?.[0].title, '新标题')
    assert.equal(batches,2,'force consent must always check fresh locks')
    assert.equal(queries,1)
    assert.equal(plan.filter(row=>row.canTerminate).length,46)
    await rm(files[1] + '.active.json')
    const before = batches
    await assert.rejects(scanUpgradeSessions(installation,ports), /暂时无法确认会话状态/)
    assert.equal(batches, before + 2, 'retry an orphaned lock once before reporting it')
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('Download diagnostics preserve nested proxy, TLS and timeout causes with host and bounded cycles', {category:'unit',reason:'Native Error causes are serialized before crossing history/JSON and cyclic AggregateErrors cannot recurse indefinitely.'},()=>{
  const cause=Object.assign(new Error('proxy returned 504'),{code:'ETIMEDOUT',hostname:'archive.example'}),error=new Error('fetch failed',{cause})
  assert.match(upgradeErrorMessage(error,'archive.example'),/host=archive.example.*fetch failed.*proxy returned 504.*ETIMEDOUT/s)
  const cyclic=new AggregateError([],'TLS failed');cyclic.errors.push(cyclic);assert.ok(upgradeErrorMessage(cyclic).length<2049)
})

caseTest('A fresh request for the current or an older version never downloads, interrupts sessions or replaces the working program', {
  category:'unit', reason:'An isolated working launcher answers version and startup probes before the normal upgrade begins.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(),'icode-version-recheck-'))
  const entry = join(root, 'icode.exe')
  let downloads = 0, checks = 0, closes = 0
  const runtime = new ChrysRuntime({
    retireConnections: async () => { closes++ },
    dataDir: join(root,'data'), binaryPath: entry,
    activeProcesses: async () => { checks++; return false },
    gateway: { async download() { downloads++; throw new Error('unexpected download') } },
  })
  t.mock.method(runtime as any,'managesUserCommand',()=>false)
  try {
    await writeNativeExecutable(entry,'#!'+process.execPath+'\nconsole.log("iCode 2.10.0")')
    const before = await readFile(entry)
    const current = await maintenanceFinished(runtime,(await runtime.start('2.10.0')).id)
    assert.equal(current.result,'completed',current.error)
    assert.equal(current.installationEffect,'target-verified')
    assert.equal(current.actualVersion,'2.10.0')
    const older = await maintenanceFinished(runtime,(await runtime.start('2.9.0')).id)
    assert.equal(older.issue?.code,'newer-installed',older.error)
    assert.equal(older.installationEffect,'unchanged')
    assert.equal(downloads,0)
    assert.equal(checks,0)
    assert.equal(closes,0)
    assert.deepEqual(await readFile(entry),before)
  } finally { await runtime.stop(); await rm(root,{recursive:true,force:true}) }
})

caseTest('Verified upgrades retry only failed connections and keep actionable diagnostics across restarts', {
  category:'unit', reason:'A local working launcher exercises the real maintenance gate, persisted audit and diagnostics under transient and persistent ACP failures.', timeout:30000,
},async t=>{
  const root=await mkdtemp(join(tmpdir(),'icode-close-retry-')), name=process.platform==='win32'?'icode.exe':'icode'
  const entry=join(root,name), dataDir=join(root,'data'), archive=join(root,'package.tar.gz')
  const pool = new ChrysNativeConnections()
  let attempts=0
  const runtime: ChrysRuntime = new ChrysRuntime({dataDir,binaryPath:entry,runtimeRoot:join(root,'engine'),idlePollMs:20,
    gateway:{async download(_feature,_url,destination){await copyFile(archive,destination);return {size:(await readFile(archive)).length}}},
    retireConnections: async entries => {
      assert.equal((await runtime.operationSnapshot()).operation?.step, 'wait')
      await pool.retireInstallations(entries)
    },
  })
  t.mock.method(runtime as any,'managesUserCommand',()=>false)
  try {
    const dataPaths = {config:join(root,'config'),sessionRoot:join(root,'original')}
    const locks = join(dataPaths.sessionRoot,'sessions','.locks'), id = randomUUID()
    const owner = join(locks,id.replaceAll('-','').slice(0,12)+'.active.json')
    await mkdir(locks,{recursive:true})
    await writeFile(owner,JSON.stringify({session_id:id,pid:process.pid,started_at:new Date().toISOString()}))
    await writeNativeExecutable(entry,`#!${process.execPath}
      if (!process.argv.includes('acp')) console.log("iCode 1.0.0")
      else require('node:readline').createInterface({input:process.stdin}).on('line', line=>{
        const {id,method}=JSON.parse(line)
        const result=method==='initialize'?{protocolVersion:1,agentInfo:{version:'1.0.0'}}:{sessions:[]}
        console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
      })`)
    const select = (sessionRoot: string) => {
      runtime.adoptInstallation(entry, 'pyapp', undefined, {...dataPaths,sessionRoot}, '1.0.0')
      runtime.setSessionInstallation({entry,target:entry,method:'pyapp',owner:'fixture',environment:{},paths:{sessionRoot:{path:sessionRoot,confidence:'verified'}}})
    }
    select(dataPaths.sessionRoot)
    await pool.call(entry,'old',{action:'native.list',cwd:root},async()=>new ChrysNativeSessions({entry,version:'1.0.0',environment:{},processCwd:root}))
    for (const persistent of [false,true]) {
      await pool.call(entry, 'old', {action:'native.resume',sessionId:id}, async () => ({
        hasConnectedSession:()=>false, call:async()=>({}),
        dispose:async()=>{ if (++attempts === 1 || persistent && attempts === 2) throw Error('injected close failed') },
      }))
      const version=persistent?'3.0.0':'2.0.0',platform=chrysPlatform(),source=join(root,version)
      await mkdir(source)
      await writeNativeExecutable(join(source,name),'#!'+process.execPath+'\nif(process.argv.includes("--version"))console.log("iCode '+version+'");else require("node:fs").mkdirSync(process.env.PYAPP_INSTALL_DIR_CHRYS,{recursive:true})')
      await execute(process.platform==='win32'?join(process.env.SystemRoot!,'System32','tar.exe'):'tar',['-czf',archive,'-C',source,name])
      const bytes=await readFile(archive)
      const catalog={releases:[{version,publishedAt:new Date().toISOString(),artifacts:[{id:version+':'+platform,platform,fileName:'package.tar.gz',size:bytes.length,sha256:digest(bytes),url:'https://archive.example/package.tar.gz'}]}]}
      attempts=0
      const started=await runtime.start(version,catalog)
      if (!persistent) {
        await waitFor(()=>runtime.operationSnapshot(), s=>s.operation?.idleWait?.totalSessions===1,'original session detected')
        select(join(root,'refreshed'))
        assert.equal((await runtime.processPlan(started.id,'installation')).processes[0].sessions![0].id,id)
        assert.equal(attempts,0)
        await rm(owner)
      }
      const result=await maintenanceFinished(runtime,started.id)
      assert.equal(attempts,2,result.error)
      assert.equal(result.actualVersion,version)
      assert.equal(result.result,'completed')
      assert.equal(result.cleanupComplete,true)
      assert.equal(result.installationEffect,'target-verified')
      assert.equal('cleanup' in (await runtime.operationSnapshot()).actions, false)
      await assertIcodeMayStart(entry)
      const report=await runtime.diagnostics(result.id)
      if (!persistent) { assert.equal(report.connectionWarning,undefined);assert.equal(report.summary?.cause,'无');continue }
      assert.match(report.connectionWarning!,/injected close failed/)
      assert.match(report.summary!.cause,/旧版会话服务/)
      assert.doesNotMatch(report.summary!.nextAction,/临时文件|权限/)
      assert.equal(upgradePresentation(result,false).title,'已升级至 '+version)
      const both=await operationDiagnostics(dataDir,{...result,cleanupWarning:{code:'cache-cleanup',step:'verify',message:'缓存未清理',guidance:'无需处理'}},new Map())
      assert.match(both.summary!.cause,/旧版会话服务.*缓存未清理/)
      const lock=await operationDiagnostics(dataDir,{...result,cleanupComplete:false,cleanupIssue:{code:'lock-release',step:'verify',message:'安装目录仍被占用',guidance:'请重新检查'}},new Map())
      assert.match(lock.summary!.cause,/安装目录仍被占用.*旧版会话服务/)
      assert.equal(lock.summary!.nextAction,'请重新检查')
      await runtime.stop()
      const restarted = new ChrysRuntime({
        dataDir, binaryPath: entry,
        gateway: { async download() { throw Error('unexpected download') } },
        async retireConnections() { throw Error('should not dispose newly created connections') },
      })
      try {
        const report = await restarted.diagnostics(result.id)
        assert.match(report.summary!.cause, /旧版会话服务/)
        assert.doesNotMatch(report.summary!.nextAction, /重试清理/)
        assert.equal((await restarted.operationSnapshot()).operation?.result, 'completed')
        assert.equal(attempts, 2)
      } finally { await restarted.stop() }
    }
  } finally { await pool.dispose(); await runtime.stop();await rm(root,{recursive:true,force:true}) }
})

caseTest('Same-version repair survives a failed download and a restart without becoming a version check', {
  category: 'unit', reason: 'Two isolated runtimes share only the saved operation and the working launcher. The resumed task must request the package again.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-repair-resume-'))
  const entry = join(root, 'icode.exe'), dataDir = join(root, 'data')
  let downloads = 0
  const create = () => new ChrysRuntime({
    dataDir, binaryPath: entry, activeProcesses: async () => false,
    gateway: {
      async call() { return { releases: [{ version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{
        id: '2.0.0:' + chrysPlatform(), platform: chrysPlatform(), fileName: 'fixture.tar.gz',
        size: 123, sha256: 'a'.repeat(64), url: 'https://archive.example/fixture.tar.gz',
      }] }] } },
      async download() { downloads++; throw new Error('fixture offline') },
    },
  })
  let runtime = create()
  try {
    await writeNativeExecutable(entry, '#!' + process.execPath + '\nconsole.log("2.0.0")')
    const first = await maintenanceFinished(runtime, (await runtime.start('2.0.0', undefined, { repair: true })).id)
    assert.equal(first.failedStep, 'download', first.error)
    assert.equal(downloads, 1)
    await runtime.stop()
    runtime = create()
    await runtime.initialize()
    assert.equal(runtime.canRetryRepair(first.id, first.toVersion), true)
    assert.equal(runtime.canRetryRepair(first.id, '1.0.0'), false)
    assert.equal(runtime.canRetryRepair(randomUUID(), first.toVersion), false)
    const next = await maintenanceFinished(runtime, (await runtime.start(first.toVersion, undefined, { retryOf: first.id, requestId: randomUUID() })).id)
    assert.equal(next.repair, true)
    assert.equal(next.failedStep, 'download', next.error)
    assert.equal(downloads, 2)
    await runtime.abandonOperation(next.id)
    await waitFor(() => runtime.operationSnapshot(), value => !value.active, 'repair abandoned')
    const ordinary = await maintenanceFinished(runtime, (await runtime.start('2.0.0')).id)
    assert.equal(ordinary.result, 'completed', ordinary.error)
    assert.equal(ordinary.repair, undefined)
    assert.equal(downloads, 2)
  } finally { await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Runtime cleanup requires a completed task from this installation and preserves recovery and user data', {
  category: 'unit', reason: 'A matching directory name alone cannot establish ownership or make a backup disposable.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cleanup-scope-'))
  const [owned, other, pending, unknown, recovery, protectedId] = Array.from({length:6}, () => randomUUID())
  const path = (id: string) => join(root, 'runtime.previous-' + id)
  const record = (id: string, owner = root) => ({
    id, state: 'finished' as const, result: 'completed' as const, startedAt: new Date().toISOString(), toVersion: '2.0.0',
    cleanupComplete: true, installationEffect: 'target-verified' as const,
    recoveryTarget: { entry: join(owner, 'chrys'), root: owner, dataOperationId: id },
  })
  const records = [record(owned), record(other,join(root,'other')), {...record(pending),cleanupComplete:false},
    {...record(recovery),recoveryPath:join(root,'previous-chrys')}, record(protectedId)]
  const history = new Map(records.map(op => [op.id, op]))
  try {
    for (const id of [owned,other,pending,unknown,recovery]) await mkdir(path(id))
    await clearOrphanedRuntimePaths(root, history)
    assert.equal(existsSync(path(owned)),false)
    for (const id of [other,pending,unknown,recovery]) assert.equal(existsSync(path(id)),true)
    await mkdir(path(protectedId))
    const config = join(path(protectedId),'user')
    await mkdir(config)
    await assert.rejects(clearOrphanedRuntimePaths(root, history, {config,sessionRoot:config}),{code:'data-overlap'})
    assert.equal(existsSync(config),true)
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('Program verification checks content even at equal size and timestamp and fences destructive directory mutations', {
  category:'unit', reason:'Exercise live directories, junctions, external writes and replacement of the original root without walking any user files.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-boundary-')), config = join(root,'config'), entry = join(root,'bin','chrys')
  const paths = {config,sessionRoot:config}
  try {
    await mkdir(config)
    await mkdir(dirname(entry))
    await writeFile(entry,'launcher')
    await utimes(entry, 1000000000, 1000000000)
    const proof = await captureInstallationProof({entry,dataPaths:paths,dataOperationId:randomUUID(),effect:'unchanged'})
    await writeFile(join(config,'settings.yaml'),'user changes')
    await verifyInstallationProof(proof)
    await writeFile(entry,'replaced')
    await utimes(entry, 1000000000, 1000000000)
    await assert.rejects(verifyInstallationProof(proof), {code:'target-changed'})
    await writeFile(entry,'launcher')
    await verifyInstallationProof(proof)
    await assertSafeDirectoryMutation(paths,[entry])
    for (const target of [root,config,join(config,'nested','launcher')]) {
      await assert.rejects(assertSafeDirectoryMutation(paths,[target]),{code:'data-overlap'})
    }
    await symlink(config,join(root,'alias'),'junction')
    await assert.rejects(assertSafeDirectoryMutation(paths,[join(root,'alias','work')]),{code:'data-overlap'})
    await rename(config,config+'-old')
    await mkdir(config)
    assert.equal(proof.dataIdentity, undefined)
    await verifyInstallationProof(proof)
    await rename(entry,entry+'.old')
    await copyFile(entry+'.old',entry)
    await verifyInstallationProof(proof)
    const backup = join(root,'previous-chrys')
    const hash = digest(await readFile(entry))
    await assert.rejects(verifyLauncherBackup(backup,hash), {code:'backup-missing'})
    await copyFile(entry,backup)
    await verifyLauncherBackup(backup,hash)
    await writeFile(backup,'altered')
    await assert.rejects(verifyLauncherBackup(backup,hash), {code:'backup-invalid'})
    await utimes(entry, 1000000000, 1000000000)
    await verifyInstallationProof(proof)
    await writeFile(entry,'replaced')
    await assert.rejects(verifyInstallationProof(proof), {code:'target-changed'})
    await writeFile(entry,'new launcher')
    await assert.rejects(verifyInstallationProof(proof), {code:'target-changed'})
    await writeFile(entry,'other update')
    await assert.rejects(verifyInstallationProof(proof), {code:'target-changed'})
    assert.equal(await readFile(entry,'utf8'),'other update')
  } finally { await rm(root,{recursive:true,force:true}) }
})

for (const phase of ['pending', 'downloading', 'verified', 'waiting-for-idle', 'installing', 'uninstalling-previous', 'verifying', 'restoring-previous', 'pending-confirmation', 'failed', 'completed', 'cancelled', 'rolled-back']) {
  caseTest(`iCode cross-version migration preserves install safety after ${phase}`, {
    category: 'unit', reason: 'Exercise persisted pre-upgrade data through the current runtime without executing user programs.',
  }, async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'icode-cross-version-'))
    const operations = join(dataDir, 'operations'), file = join(operations, 'history.json')
    const entry = join(dataDir, 'icode.exe'), at = new Date().toISOString(), id = randomUUID()
    const options = { dataDir, binaryPath: entry, gateway: { async download() { throw new Error('migration must not reinstall') } } }
    const preparation = ['pending', 'downloading', 'verified', 'waiting-for-idle'].includes(phase)
    const terminal = ['failed', 'completed', 'cancelled', 'rolled-back'].includes(phase)
    const old = { id, phase, requestId: randomUUID(), installationEntry: entry, startedAt: at, fromVersion: '0.37.0', toVersion: '0.41.0',
      ...(terminal ? { completedAt: at, actualVersion: phase === 'completed' ? '0.41.0' : '0.37.0' } : {}) }
    try {
      await mkdir(operations)
      await writeFile(file, JSON.stringify([old]))
      for (let boot = 0; boot < 2; boot++) {
        const runtime = new ChrysRuntime(options)
        try {
          let view = await runtime.operationSnapshot()
          for (let i = 0; view.active && i < 100; i++) {
            await new Promise(resolve => setTimeout(resolve, 10))
            view = await runtime.operationSnapshot()
          }
          assert.equal(view.active, false)
          const saved = JSON.parse(await readFile(join(operations, 'upgrade.json'), 'utf8'))
          assert.equal(saved.schemaVersion, 2)
          assert.equal(saved.records.length, 1)
          assert.equal(saved.records[0].requestId, old.requestId)
          assert.equal(saved.records[0].id, id)
          assert.equal(saved.records[0].state, terminal || preparation ? 'finished' : 'installing')
          assert.equal(saved.records[0].result, preparation ? 'failed' : terminal ? phase : undefined)
          for (const field of ['phase', 'lastRecordedPhase', 'failedPhase', 'step', 'idleWait']) assert.equal(Object.hasOwn(saved.records[0], field), false)
          assert.equal(view.actions.reconcile, !terminal && !preparation)
          if (terminal) assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [old])
          if (!terminal && !preparation) await assert.rejects(assertIcodeMayStart(entry), /上次维护结果待核对/)
        } finally { await runtime.stop() }
      }
    } finally { await rm(dataDir, { recursive: true, force: true }) }
  })
}

caseTest('iCode downgrade and re-upgrade import only the new committed work from the old client', {
  category: 'unit', reason: 'A supported older client appends a receipt to the previous format after rollback.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-downgrade-'))
  const operations = join(dataDir, 'operations'), file = join(operations, 'history.json'), next = join(operations, 'upgrade.json')
  const entry = join(dataDir, 'icode.exe'), at = new Date().toISOString()
  const options = { dataDir, binaryPath: entry, gateway: { async download() { throw new Error('unexpected install') } } }
  const old = { id: randomUUID(), requestId: randomUUID(), phase: 'completed', installationEntry: entry, startedAt: at, completedAt: at, actualVersion: '0.37.0', toVersion: '0.37.0' }
  try {
    await mkdir(operations)
    await writeFile(file, JSON.stringify([old]))
    const first = new ChrysRuntime(options)
    try { await first.initialize() } finally { await first.stop() }
    const before = await readFile(next, 'utf8')
    const second = new ChrysRuntime(options)
    try { await second.initialize() } finally { await second.stop() }
    assert.equal(await readFile(next, 'utf8'), before)
    const newer = { ...old, id: randomUUID(), requestId: randomUUID(), actualVersion: '0.41.0', toVersion: '0.41.0' }
    for (const change of [{ installationEntry: join(dataDir, 'unrelated.exe') }, { phase: 'failed' }]) {
      await writeFile(file, JSON.stringify([{ ...old, ...change }, newer]))
      const invalid = new ChrysRuntime(options)
      await assert.rejects(invalid.initialize(), /conflicting iCode operation history/)
      assert.equal(await readFile(next, 'utf8'), before)
    }
    await writeFile(file, JSON.stringify([old, newer]))
    const upgraded = new ChrysRuntime(options)
    try {
      await upgraded.initialize()
      assert.equal(upgraded.getOperation(old.id).requestId, old.requestId)
      assert.equal((await upgraded.operationSnapshot()).operation?.id, newer.id)
      assert.equal(JSON.parse(await readFile(next, 'utf8')).records.at(-1).actualVersion, '0.41.0')
    } finally { await upgraded.stop() }
    const interrupted = { id: randomUUID(), startedAt: at, phase: 'downloading', toVersion: '0.42.0' }
    await writeFile(file, JSON.stringify([old, newer, interrupted]))
    await mkdir(next + '.tmp')
    await assert.rejects(new ChrysRuntime(options).initialize(), /EISDIR|EPERM|EACCES/)
    await rm(next + '.tmp', { recursive: true })
    const resumed = new ChrysRuntime(options)
    try {
      const op = (await resumed.operationSnapshot()).operation
      assert.equal(op?.id, interrupted.id)
      assert.equal(op?.result, 'failed')
    } finally { await resumed.stop() }
    const receipt = await readFile(file, 'utf8')
    for (const bad of ['{', JSON.stringify({schemaVersion: 3, records: []})]) {
      await writeFile(next, bad)
      const runtime = new ChrysRuntime(options)
      await assert.rejects(runtime.initialize(), /history|schema/)
      assert.equal(await readFile(next, 'utf8'), bad)
      assert.equal(await readFile(file, 'utf8'), receipt)
    }
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('iCode reuses the original installation evidence when a downgraded client appends a task', {
  category: 'unit', reason: 'The rollback format cannot represent a missing failure step on an interrupted parent.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-rollback-parent-'))
  const operations = join(dataDir, 'operations'), file = join(operations, 'history.json'), current = join(operations, 'upgrade.json')
  const startedAt = new Date().toISOString(), toVersion = '0.41.0'
  const parent: ChrysUpgradeOperation = { id: randomUUID(), startedAt, toVersion, state: 'installing', installationEffect: 'unverified', cleanupComplete: false }
  const child: ChrysUpgradeOperation = { id: randomUUID(), startedAt, toVersion, actualVersion: toVersion, recoveryOf: parent.id,
    state: 'finished', result: 'completed', cleanupComplete: true, completedAt: startedAt }
  const runtime = new ChrysRuntime({ dataDir, gateway: { async download() { throw new Error('unexpected install') } } })
  try {
    await mkdir(operations)
    await saveOperationHistory(current, new Map([[parent.id, parent]]), child)
    const legacy = JSON.parse(await readFile(file, 'utf8'))
    const next = { id: randomUUID(), startedAt, toVersion, phase: 'cancelled', completedAt: startedAt }
    await writeFile(file, JSON.stringify([...legacy, next]))
    assert.equal((await runtime.operationSnapshot()).operation?.id, next.id)
    assert.deepEqual(JSON.parse(await readFile(current, 'utf8')).records.slice(0, 2), [parent, child])
  } finally { await runtime.stop(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('An interrupted iCode migration preserves its source and refuses stale or missing state after rollback', {
  category: 'unit', reason: 'Inject a failed atomic write before handing the same data directory to an older client.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-migration-recovery-'))
  const operations = join(dataDir, 'operations')
  const oldFile = join(operations, 'history.json'), current = join(operations, 'upgrade.json')
  const at = new Date().toISOString()
  const source = JSON.stringify([{ id: randomUUID(), requestId: randomUUID(), phase: 'cancelled', startedAt: at,
    completedAt: at, installationEntry: join(dataDir, 'icode.exe'), installationEffect: 'unchanged', cleanupComplete: true, toVersion: '0.41.0' }])
  const load = async () => {
    const runtime = new ChrysRuntime({ dataDir, gateway: { async download() { throw new Error('unexpected installation') } } })
    try { return await runtime.operationSnapshot() } finally { await runtime.stop() }
  }
  try {
    await mkdir(current + '.tmp', { recursive: true })
    await writeFile(oldFile, source)
    await assert.rejects(load(), /EISDIR|EPERM|EACCES/)
    assert.equal(await readFile(oldFile, 'utf8'), source)
    assert.equal(existsSync(current), false)
    assert.equal(await readFile(join(operations, 'history.v1.json'), 'utf8'), source)
    await rm(current + '.tmp', { recursive: true })
    const restored = await load()
    assert.equal(restored.operation?.result, 'cancelled')
    assert.equal(restored.actions.retry, true)
    assert.equal(await readFile(join(operations, 'history.v1.json'), 'utf8'), source)
    const committed = await readFile(current, 'utf8')
    await writeFile(oldFile, '[]')
    await assert.rejects(load(), /conflicting iCode operation history/)
    assert.equal(await readFile(current, 'utf8'), committed)
    await writeFile(oldFile, source)
    await rm(current)
    await assert.rejects(load(), /history is missing/)
    assert.equal(await readFile(oldFile, 'utf8'), source)
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('iCode resumes an interrupted rollback receipt without changing a preparation failure into an installation', {
  category: 'unit', reason: 'Block the legacy receipt after the new history is committed, then restart the client.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-rollback-publish-'))
  const operations = join(dataDir, 'operations'), file = join(operations, 'history.json'), current = join(operations, 'upgrade.json')
  const id = randomUUID(), entry = join(dataDir, 'icode.exe'), startedAt = new Date().toISOString()
  const source = JSON.stringify([{ id, startedAt, toVersion: '0.41.0', installationEntry: entry, phase: 'pending-confirmation',
    lastRecordedPhase: 'failed', installationEffect: 'unverified', cleanupComplete: false,
    proof: { preparationOnly: true, effect: 'unchanged', entry, directory: 'tmp', launcher: null, dataOperationId: id } }])
  const load = async () => {
    const runtime = new ChrysRuntime({ dataDir, binaryPath: entry, gateway: { async download() { throw new Error('unexpected installation') } } })
    try { return await runtime.operationSnapshot() } finally { await runtime.stop() }
  }
  try {
    await mkdir(file + '.tmp', { recursive: true })
    await writeFile(file, source)
    await assert.rejects(load(), /EISDIR|EPERM|EACCES/)
    const committed = await readFile(current, 'utf8')
    assert.equal(await readFile(file, 'utf8'), source)
    await rm(file + '.tmp', { recursive: true })
    await writeFile(file, '[]')
    await assert.rejects(load(), /conflicting iCode/)
    await writeFile(file, source)
    assert.equal((await load()).operation?.failedStep, 'prepare')
    assert.equal(await readFile(current, 'utf8'), committed)
    const [receipt] = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(receipt.id, id)
    assert.equal(receipt.phase, 'failed')
    assert.equal(receipt.failedPhase, 'pending')
    assert.equal(receipt.proof.preparationOnly, true)
    assert.equal(await readFile(join(operations, 'history.v1.json'), 'utf8'), source)
    assert.equal((await load()).operation?.id, id)
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('iCode recovers a committed intent when legacy receipt removal was interrupted', {
  category: 'unit', reason: 'Stop after the new intent is committed while the old client can still see the previous receipt.',
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-rollback-clear-'))
  const operations = join(dataDir, 'operations'), file = join(operations, 'history.json'), current = join(operations, 'upgrade.json')
  const id = randomUUID(), startedAt = new Date().toISOString()
  const runtime = new ChrysRuntime({ dataDir, gateway: { async download() { throw new Error('unexpected install') } } })
  const original = fs.promises.rm
  try {
    await mkdir(operations)
    await writeFile(file, '[]')
    const blocked = t.mock.method(fs.promises, 'rm', async (...args: Parameters<typeof original>) => {
      if (args[0] === file) throw new Error('receipt removal interrupted')
      return original(...args)
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(saveOperationHistory(current, new Map(), { id, startedAt, installationEntry: join(dataDir, 'icode.exe'), state: 'preparing', toVersion: '0.41.0' }), /persistence failed/)
    } finally { blocked.mock.restore(); syncBuiltinESMExports() }
    assert.equal(JSON.parse(await readFile(current, 'utf8')).records[0].id, id)
    assert.equal(await readFile(file, 'utf8'), '[]')
    const snapshot = await runtime.operationSnapshot()
    assert.equal(snapshot.operation?.id, id)
    assert.equal(snapshot.operation?.result, 'failed')
    assert.equal(snapshot.actions.retry, true)
    assert.equal(JSON.parse(await readFile(file, 'utf8'))[0].id, id)
  } finally { await runtime.stop(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('iCode persists an interrupted installation check before returning to an older client', {
  category: 'unit', reason: 'Restart between the installation result and control acknowledgement.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-check-receipt-'))
  const operations = join(dataDir, 'operations'), file = join(operations, 'history.json'), current = join(operations, 'upgrade.json')
  const startedAt = new Date().toISOString()
  const control = { id: randomUUID(), kind: 'reconcile', state: 'running', startedAt }
  const record = { id: randomUUID(), startedAt, toVersion: '0.41.0', actualVersion: '0.41.0', completedAt: startedAt,
    state: 'finished', result: 'completed', cleanupComplete: true, installationEffect: 'target-verified', control, controls: [control] }
  try {
    await mkdir(operations)
    await writeFile(current, JSON.stringify({ schemaVersion: 2, records: [record] }))
    let first: string | undefined
    for (let i = 0; i < 2; i++) {
      const runtime = new ChrysRuntime({ dataDir, gateway: { async download() { throw new Error('unexpected install') } } })
      try { assert.equal((await runtime.operationSnapshot()).operation?.control?.state, 'unknown') } finally { await runtime.stop() }
      const bytes = await readFile(current, 'utf8')
      assert.equal(JSON.parse(bytes).records[0].control.state, 'unknown')
      assert.equal(JSON.parse(bytes).records[0].controls[0].state, 'unknown')
      const [legacy] = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(legacy.control.state, 'unknown')
      assert.equal(legacy.phase, 'completed')
      first ??= bytes
      assert.equal(bytes, first)
    }
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('iCode commits an upgrade phase after a transient Windows history lock and keeps the last committed phase on failure', { category: 'unit', reason: 'Reproduce an EPERM while replacing history.json after package verification.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-history-lock-'))
  const path = join(root, 'upgrade.json')
  const history = new Map<string, ChrysUpgradeOperation>()
  const now = new Date().toISOString()
  const op: ChrysUpgradeOperation = { id: '11111111-1111-4111-8111-111111111111', toVersion: '0.41.0', state: 'preparing', startedAt: now, updatedAt: now }
  const original = fs.promises.rename
  let attempts = 0, failure = 'EPERM'
  const mocked = t.mock.method(fs.promises, 'rename', async (from: string, to: string) => {
    if (to === path && ++attempts !== 2) throw Object.assign(new Error('locked'), { code: failure })
    return original(from, to)
  })
  syncBuiltinESMExports()
  try {
    await saveOperationHistory(path, history, op)
    assert.equal(attempts, 2)
    for (const code of ['EBUSY', 'EACCES']) {
      failure = code
      const before: number = attempts
      await assert.rejects(saveOperationHistory(path, history, { ...op, state: 'installing' }), new RegExp(code))
      assert.equal(attempts - before, code === 'EBUSY' ? 6 : 1)
      assert.equal(history.get(op.id)?.state, 'preparing')
      assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).records, [op])
    }
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode checkpoints skip all session history and still reject inaccessible or changed configuration', { category: 'unit', reason: 'Verify core config failures without opening session files, including checkpoints from before the scope change.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-contract-')), config = join(root, 'config'), sessions = join(config, 'sessions')
  const history = [join(sessions, '.locks', 'session.active.json'), join(sessions, 'session', 'trajectory', 'writer.lock'), join(sessions, 'session', 'session.json'), join(sessions, 'session', 'tool_results', 'old.txt')]
  const persistent = [join(config, 'settings.yaml'), join(config, 'agents', 'custom.lock'), join(config, 'skills', 'sessions', 'SKILL.md')]
  let failedPath: string | undefined, failureCode = 'EBUSY'
  const original = fs.createReadStream
  const mocked = t.mock.method(fs, 'createReadStream', (...[path, options]: Parameters<typeof original>) => { if (path === failedPath) throw Object.assign(new Error(`${failureCode}: persistent read denied`), { code: failureCode }); return original(path, options) })
  syncBuiltinESMExports()
  try {
    for (const file of [...history, ...persistent]) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, 'original') }
    const baseline = await snapshotUserData({ config, sessionRoot: config })
    assert.deepEqual([...baseline.keys()].sort(), persistent.sort())
    for (const code of ['EBUSY', 'EACCES', 'EPERM']) {
      failureCode = code
      for (const file of persistent) { failedPath = file; await assert.rejects(snapshotUserData({ config, sessionRoot: config }), { code }) }
      for (const file of history) {
        failedPath = file
        assert.deepEqual(await snapshotUserData({ config, sessionRoot: config }), baseline)
      }
    }
    failedPath = undefined
    const original = new Map([...baseline, ...history.map(path => [path, 'file:' + digest(Buffer.from('original'))] as const)])
    await writeFile(history[2], 'new conversation')
    await rm(history[3])
    await verifyUserData({config,sessionRoot:config}, original)
    assert.equal(original.size, persistent.length + history.length, 'verification never rewrites the original checkpoint')
    await writeFile(persistent[0], 'changed persistent data')
    await assert.rejects(verifyUserData({config,sessionRoot:config}, original), /配置文件发生了变化/)
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Cancelling an iCode download releases the task and preserves its durable request identity', { category: 'business', timeout: 45_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cancel-download-')), entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode')
  const observed = observedTestContext('icode-download-cancellation')
  await writeNativeExecutable(entry, `#!${process.execPath}\nconsole.log('1.0.0')`)
  const before = await readFile(entry)
  let downloads = 0
  const runtime = new ChrysRuntime({ dataDir: join(root, 'data'), binaryPath: entry, runtimeRoot: join(root, 'engine'), trace: observed.context.observe, gateway: {
    async download(_feature, _url, _destination, signal) {
      downloads++
      await new Promise<void>((_resolve, reject) => { if (signal!.aborted) reject(signal!.reason); else signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }) })
      throw new Error('download should have been cancelled')
    },
  } })
  const catalog = { releases: [{ version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), fileName: 'fixture.zip', size: 1, sha256: 'a'.repeat(64), url: 'https://archive.example/fixture.zip' }] }] }
  try {
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const requestId = randomUUID(), started = await runtime.start('2.0.0', catalog, { requestId })
      await waitFor(() => downloads, value => value === 1, 'download started')
      const cancel = await runtime.controlOperation({ action: 'operation-cancel', operationId: started.id, requestId: randomUUID() })
      assert.notEqual(cancel.operation?.result, 'cancelled', 'acceptance precedes resource cleanup')
      const cancelled = await waitFor(() => runtime.operationSnapshot(), value => value.operation?.result === 'cancelled' && !value.active, 'cancellation and lock release completed')
      assert.equal(cancelled.actions.retry, true)
      assert.equal(cancelled.operation?.issue, undefined)
      assert.equal(cancelled.operation?.failedStep, undefined)
      assert.equal(cancelled.operation?.cleanupComplete, true)
      assert.equal(cancelled.operation?.control?.state, 'completed')
      assert.deepEqual(await readFile(entry), before)
      assert.deepEqual((await readdir(join(root, 'data'))).filter(name => name.startsWith('chrys-upgrade-')), [])
      assert.equal((await context.with(ROOT_CONTEXT, () => runtime.start('2.0.0', catalog, { requestId }))).id, started.id)
      assert.equal(downloads, 1, 'replaying the request does not start another download')
      assert.equal((await runtime.lookupRequest(requestId))?.result, 'cancelled')
      const saved = JSON.parse(await readFile(join(root, 'data', 'operations', 'upgrade.json'), 'utf8')).records as ChrysUpgradeOperation[]
      assert.equal(saved[0].requestId, requestId)
      assert.equal(saved[0].cleanupComplete, true)
      await assertIcodeMayStart(entry)
    })
  } finally { await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

for (const outcome of ['cancel', 'cancel-preparing', 'complete'] as const) flowTest(`An isolated iCode upgrade ${outcome === 'cancel' ? 'cancels while waiting without replacing the launcher' : outcome === 'cancel-preparing' ? 'cancels after session checks before touching the launcher' : 'disables cancellation at installation and verifies the published version'}`, { category: 'business', timeout: 45_000 }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-upgrade-phases-')), name = process.platform === 'win32' ? 'icode.exe' : 'icode'
  const entry = join(root, name), source = join(root, 'package'), archive = join(root, 'package.tar.gz'), hold = join(root, 'hold'), installing = join(root, 'installing')
  await mkdir(source)
  await writeNativeExecutable(entry, `#!${process.execPath}\nconsole.log('1.0.0')`)
  const before = await readFile(entry)
  await writeFile(hold, '')
  await writeNativeExecutable(join(source, name), `#!${process.execPath}\nconst fs=require('node:fs'); if(process.argv.includes('--help')){fs.mkdirSync(process.env.PYAPP_INSTALL_DIR_CHRYS,{recursive:true});fs.writeFileSync(${JSON.stringify(installing)},'started');const timer=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(hold)}))clearInterval(timer)},20)}else console.log('2.0.0')`)
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar'
  await execute(tar, ['-czf', archive, '-C', source, name])
  const bytes = await readFile(archive), platform = chrysPlatform()
  const catalog = { releases: [{ version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${platform}`, platform, fileName: 'package.tar.gz', size: bytes.length, sha256: digest(bytes), url: 'https://archive.example/package.tar.gz' }] }] }
  let occupied = outcome !== 'cancel-preparing', downloads = 0, checked = false
  const preparing = outcome === 'cancel' ? undefined : testGate(t, 'final check before the installation write', 20_000)
  const observed = observedTestContext(`icode-phases-${outcome}`)
  const runtime: ChrysRuntime = new ChrysRuntime({ dataDir: join(root, 'data'), binaryPath: entry, runtimeRoot: join(root, 'engine'), idlePollMs: 20, installTimeoutMs: 5000, trace: observed.context.observe,
    async processBlockers() {
      const current = (await runtime.operationSnapshot()).operation
      if (preparing && !checked && current?.step === 'wait' && !current.idleWait) {
        checked = true
        await preparing.enter()
      }
      return occupied ? [{ pid: 123, executable: name, reason: 'injected', sessions: [{ id: '3320093d-497a-4000-8000-000000000001' }] }] : []
    },
    gateway: { async download(_feature, _url, destination) { downloads++; await copyFile(archive, destination); return { size: bytes.length } } },
  })
  try {
    const config = join(root, 'engine', 'home', '.chrys')
    await mkdir(config, { recursive: true }); await writeFile(join(config, 'settings.yaml'), 'before waiting')
    runtime.adoptInstallation(entry, 'pyapp', undefined, { config, sessionRoot: config }, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const op = await runtime.start('2.0.0', catalog, { requestId: randomUUID() })
      if (occupied) {
        const waiting = await waitFor(() => runtime.operationSnapshot(), value => value.operation?.step === 'wait' && value.operation.idleWait?.blockers.length === 1, 'waiting for isolated blocker')
        assert.equal(waiting.actions.cancel, true)
        assert.equal(waiting.actions.terminate, true)
        assert.equal(existsSync(join(root, 'data', 'operations', `${op.id}.data.json`)), false, 'upgrade must not write configuration snapshots')
        assert.deepEqual(await readFile(entry), before)
        assert.equal(waiting.operation?.idleWait?.totalSessions, 1)
        assert.equal(Object.hasOwn(waiting.operation!.idleWait!, 'totalProcesses'), false)
        assert.equal((await runtime.diagnostics(op.id)).summary?.stage, '退出会话')
      }
      if (preparing) {
        await writeFile(join(config, 'settings.yaml'), 'last write before session exit')
        occupied = false
        await preparing.entered
        const ready = await runtime.operationSnapshot()
        assert.equal(ready.operation?.step, 'wait')
        assert.equal('preparationStage' in ready.operation!, false)
        assert.equal(ready.operation?.idleWait, undefined)
        assert.equal(ready.operation?.installationEffect, 'unchanged')
        const saved = await restoreOperationHistory(join(root, 'data', 'operations', 'upgrade.json'), undefined)
        const interrupted = interruptedOperation(saved.at(-1)!)
        assert.equal(interrupted.result, 'failed')
        assert.equal(interrupted.failedStep, undefined, 'a live progress step is not persisted')
        assert.equal(needsInstallationCheck(interrupted), false)
        assert.equal(upgradePresentation(ready.operation!).step, 1)
        assert.equal(interrupted.installationEffect, 'unchanged')
        assert.deepEqual([ready.actions.cancel, ready.actions.terminate], [true, false])
        const summary = (await runtime.diagnostics(op.id)).summary!
        assert.equal(summary.stage, '准备安装')
        assert.doesNotMatch(summary.cause + summary.nextAction, /退出|会话/)
        assert.deepEqual(await readFile(entry), before)
      }
      if (outcome !== 'complete') {
        await runtime.controlOperation({ action: 'operation-cancel', operationId: op.id, requestId: randomUUID() })
        preparing?.release()
        const result = await waitFor(() => runtime.operationSnapshot(), value => value.operation?.result === 'cancelled' && !value.active, 'waiting cancellation completed')
        assert.equal(result.actions.retry, true)
        const summary = (await runtime.diagnostics(op.id)).summary!
        assert.equal(summary.title, '升级已取消')
        assert.equal(summary.cause, '已按要求取消升级')
        assert.match(summary.installation, /未更改程序安装/)
        assert.equal(summary.nextAction, '无需处理。需要时可重新发起升级。')
        assert.deepEqual(await readFile(entry), before)
        assert.equal(existsSync(installing), false)
      } else {
        occupied = true
        preparing!.release()
        const reopened = await waitFor(() => runtime.operationSnapshot(), value => value.operation?.idleWait?.totalSessions === 1, 'a newly opened session blocks installation')
        assert.equal(reopened.actions.terminate, true)
        assert.equal(existsSync(installing), false)
        occupied = false
        await waitFor(() => existsSync(installing), value => value, 'isolated installer started')
        const active = await runtime.operationSnapshot()
        assert.equal(active.operation?.step, 'install')
        assert.equal('preparationStage' in active.operation!, false)
        assert.equal(active.actions.cancel, false)
        await assert.rejects(runtime.controlOperation({ action: 'operation-cancel', operationId: op.id, requestId: randomUUID() }), /不能执行/)
        await assert.rejects(assertIcodeMayStart(entry), /维护结果待核对|正在升级/)
        await writeFile(join(config, 'settings.yaml'), 'external edit during installation')
        await rm(hold)
        const result = await waitFor(() => runtime.operationSnapshot(), value => value.operation?.result === 'completed' && !value.active, 'published installation verified')
        assert.equal(result.operation?.actualVersion, '2.0.0')
        assert.equal(result.operation?.installationEffect, 'target-verified')
        assert.equal(result.operation?.cleanupComplete, true)
        assert.equal(await readFile(join(config, 'settings.yaml'), 'utf8'), 'external edit during installation')
        assert.equal(existsSync(join(root,'data','operations',op.id+'.data.json')),false)
        assert.equal((await probeChrysVersion(entry, join(root, 'engine'), { timeoutMs: 2_000 })).output.trim(), '2.0.0')
        assert.notDeepEqual(await readFile(entry), before)
      }
      assert.equal(downloads, 1)
      await assertIcodeMayStart(entry)
    })
  } finally { preparing?.release(); await rm(hold, { force: true }); await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Upgrade consent preserves process identity, protects unknown owners and never kills newly discovered processes', { category: 'unit', reason: 'The control coordinator is exercised with injected process snapshots and a recording terminator; no system process is signalled.' }, async () => {
  const at = new Date().toISOString(), entry = resolve('consent-fixture/icode.exe')
  const row = (pid: number) => ({ pid, parentPid: 1, executable: 'icode.exe', executablePath: entry, userId: 'fixture', createdAt: String(pid), installationEntry: entry, canTerminate: true, reason: 'launcher' as const, sessions: [{ id: String(pid) }] })
  let processes = [row(10), { ...row(11), canTerminate: false, protectedReason: '权限不足' }, row(12), row(14)]
  const op: ChrysUpgradeOperation = { id: randomUUID(), state: 'preparing', step: 'wait', installationEntry: entry, installationEffect: 'unchanged', startedAt: at, toVersion: '2.0.0', idleWait: { owner: 'fixture', startedAt: at, checkedAt: at, deadline: at, blockers: processes } }
  const ended: number[] = []
  const controls = new UpgradeControls({ async reconcile() { throw new Error("unexpected inspection") }, current: () => op, active: () => true, canCancel: () => true, reserveCancellation: () => () => {}, abort() {},
    async patch(value, changes) { Object.assign(value, structuredClone(changes)) }, async scan() { return structuredClone(processes) },
    async terminate(value) {
      ended.push(value.pid)
      processes.find(item => item.pid === 14)!.sessions.push({id:'new-during-force'})
      processes = processes.filter(row => row.pid !== value.pid)
      return 'terminated'
    },
  })
  await assert.rejects(controls.run(op.id, 'terminate', randomUUID(), randomUUID(), true), /清单已过期/)
  assert.deepEqual(ended, [])
  const plan = await controls.plan(op.id, 'installation')
  plan.processes[1].canTerminate = true
  processes = [row(10), { ...row(11), canTerminate: false, protectedReason: '权限不足' }, { ...row(12), createdAt: 'reused' }, row(13), row(14)]
  const requestId = randomUUID()
  await controls.run(op.id, 'terminate', requestId, plan.id, true)
  await controls.stop()
  assert.deepEqual(ended, [10])
  assert.deepEqual(processes.map(row => row.pid), [11, 12, 13, 14])
  assert.match(op.control?.results?.find(row => row.pid === 14)?.error ?? '', /会话清单已变化/)
  assert.equal(op.control?.state, 'failed')
  assert.match(op.control?.results?.find(row => row.pid === 12)?.error ?? '', /身份已变化/)
  assert.equal(op.step, 'wait')
  await controls.run(op.id, 'terminate', requestId, plan.id, true)
  assert.deepEqual(ended, [10], 'a lost control reply cannot replay termination')
  await assert.rejects(controls.run(op.id, 'terminate', randomUUID(), plan.id, true), /清单已过期/)
})

caseTest('Upgrade cancellation reserves the installation fence before persistence and retry requires released resources', { category: 'unit', reason: 'Deterministic concurrency test of accepted cancellation and task affordances, without installation or process execution.' }, async () => {
  const op: ChrysUpgradeOperation = { id: randomUUID(), installationEntry: join(tmpdir(), 'icode'), state: 'preparing', step: 'download', installationEffect: 'unchanged', toVersion: '2.0.0', startedAt: new Date().toISOString(), cleanupComplete: false }
  let reserved = false, aborted = false, active = true, release!: () => void
  const persisted = new Promise<void>(resolve => { release = resolve })
  const controls = new UpgradeControls({ async reconcile() { throw new Error("unexpected inspection") }, current: () => op, active: () => active, canCancel: () => !reserved, reserveCancellation: () => { reserved = true; return () => { reserved = false } }, abort() { aborted = true },
    async patch(value, changes) { await persisted; Object.assign(value, changes) }, async scan() { return [] },
  })
  const pending = controls.run(op.id, 'cancel', randomUUID())
  assert.equal(reserved, true)
  assert.equal(aborted, false, 'cancellation is not claimed before its receipt is durable')
  assert.equal(controls.snapshot().actions.cancel, false)
  release(); await pending
  assert.equal(aborted, true)
  op.state = 'finished'; op.result = 'cancelled'; op.step = undefined; active = false
  assert.equal(controls.snapshot().actions.retry, false)
  op.cleanupComplete = true
  assert.equal(controls.snapshot().actions.retry, true)
  for (const code of ['package-unavailable', 'newer-installed']) {
    op.issue = { code, message: code, guidance: '请选择其他版本', step: 'prepare' }
    assert.equal(controls.snapshot().actions.retry, false)
  }
  op.issue = undefined
  op.state = 'installing'; op.result = undefined; op.installationEffect = 'unverified'
  assert.equal(controls.snapshot().actions.retry, false)
  assert.equal(controls.snapshot().actions.reconcile, true)
  op.installationEffect = 'target-verified'
  assert.equal(controls.snapshot().actions.abandon, false)
  assert.equal(controls.snapshot().actions.retry, false)
})

caseTest('Upgrade gate blocks new work for the installation and releases other installations', { category: 'unit', reason: 'Exercises the installation identity gate in a temporary directory, without launching user engines.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-gate-'))
  const entry = join(root, 'icode.exe'), release = maintainIcode(entry)
  try {
    await assert.rejects(assertIcodeMayStart(entry), /正在升级/)
    await assertIcodeMayStart(join(root, 'other', 'icode.exe'))
    release(); await assertIcodeMayStart(entry)
  } finally { release(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Cancelled iCode maintenance reopens configuration only after cleanup and confirmed installation state', { category: 'unit', reason: 'An isolated selected installation exercises the configuration fence for cancellation, incomplete cleanup and unknown installation effects without launching an engine.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-chrys-cancelled-config-'))
  try {
    await writeFile(join(root, 'icode'), '')
    const entry = await realpath(join(root, 'icode')), configRoot = join(root, 'config')
    const status: ChrysConfigurationRuntimeStatus = { installed: true, operation: { state: 'finished', result: 'cancelled', cleanupComplete: true, installationEffect: 'unchanged' }, discovery: { state: 'single', selected: entry, installations: [{ entry, target: entry, method: 'pyapp', version: '1.0.0', environment: {}, paths: { config: { path: configRoot, confidence: 'verified' } } }] } }
    const target = { entry, target: entry, configRoot, version: '1.0.0' }
    let worked = 0
    const configure = () => withSelectedChrys(target, root, async () => ({ status }), async () => ++worked, { readonly: true })
    assert.equal(await configure(), 1)
    status.operation = {state: 'installing', cleanupComplete: false}
    await assert.rejects(configure(), /正在维护或需要检查/)
    status.operation = { state: 'installing', cleanupComplete: true, installationEffect: 'unverified' }
    await assert.rejects(configure(), /正在维护或需要检查/)
    const other = join(root, 'other', 'icode')
    const interrupted = { state: 'installing', step: undefined as string | undefined, installationEntry: other, proof: { dataPaths: { config: configRoot } } }
    status.operation = interrupted
    assert.equal(await configure(), 2)
    const save = () => withSelectedChrys(target, root, async () => ({ status }), async () => ++worked)
    await assert.rejects(save(), /正在维护或需要检查/)
    interrupted.proof.dataPaths.config = join(root, 'separate')
    assert.equal(await save(), 3)
    const legacy = { state: interrupted.state, installationEntry: other }
    status.operation = legacy
    status.discovery!.installations.push({ entry: other, target: other, paths: { config: { path: configRoot, confidence: 'verified' } } })
    await assert.rejects(save(), /正在维护或需要检查/)
    status.operation = interrupted
    interrupted.step = 'install'
    await assert.rejects(configure(), /正在维护或需要检查/)
    assert.equal(worked, 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('A recovered iCode task fences native starts until its persisted result is reviewed', { category: 'unit', reason: 'An isolated history file exercises recovery and the native session gate without running or modifying an installed engine.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-review-gate-')), entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode')
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: entry, gateway: { async download() { throw new Error('unexpected download') } } })
  try {
    await mkdir(join(root, 'operations'))
    await writeFile(join(root, 'operations', 'history.json'), JSON.stringify([{ id: randomUUID(), phase: 'installing', installationEntry: entry, installationEffect: 'unverified', cleanupComplete: false, toVersion: '2.0.0', startedAt: new Date().toISOString() }]))
    await runtime.initialize()
    assert.equal((await runtime.operationSnapshot()).operation?.state, 'installing')
    await assert.rejects(assertIcodeMayStart(entry), /上次维护结果待核对/)
    await assert.rejects(runtime.start('2.0.0'), /awaiting confirmation/)
    await assertIcodeMayStart(join(root, 'other', 'icode.exe'))
    await runtime.stop()
    await assertIcodeMayStart(entry)
  } finally { await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

caseTest('uv inventory shares pending reads, uses a bounded TTL cache and observes external upgrades after expiry or invalidation', { category: 'unit', reason: 'Exercises inventory concurrency, bounded positive/negative TTL caching, clone isolation, fresh/destructive bypass and invalidation with injected commands; no native installation is changed.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-inventory-'))
  const binary = join(root, 'uv'), entry = join(root, 'bin', 'icode')
  let version = '0.37.0', calls = 0, release!: () => void, now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const gate = new Promise<void>(resolve => { release = resolve })
  const run: UvRunner = async (_command, _args, options) => {
    calls++
    const result = { code: 0, output: `icode-tui v${version} (${options.env!.UV_TOOL_DIR})\n- icode (${entry})` }
    await gate
    return result
  }
  const options = { run, binary, toolRoot: root }
  try {
    await writeFile(binary, 'uv executable identity stays unchanged')
    const first = uvToolInventory(options)
    await waitFor(() => calls, count => count === 1, 'first uv read started')
    const joined = uvToolInventory(options)
    await new Promise(resolve => setTimeout(resolve, 15))
    version = '0.38.0'
    const destructive = uvToolEntries(options)
    await waitFor(() => calls, count => count === 2, 'fresh ownership read started')
    release()
    const [old, shared, current] = await Promise.all([first, joined, destructive])
    assert.equal(old.ok && old.entries.get(entry)?.version, '0.37.0')
    assert.equal(shared.ok && shared.entries.get(entry)?.version, '0.37.0')
    assert.equal(current.get(entry)?.version, '0.38.0')
    const next = await uvToolInventory(options)
    assert.equal(next.ok && next.entries.get(entry)?.version, '0.38.0')
    assert.equal(calls, 2, 'completed successful inventory is reused within its bounded TTL')
    if (next.ok) next.entries.clear()
    const again = await uvToolInventory(options)
    assert.equal(again.ok && again.entries.size, 1, 'callers cannot poison the cached inventory')
    assert.equal(calls, 2)
    version = '0.39.0'
    now += 30_001
    const afterExpiry = await uvToolInventory(options)
    assert.equal(afterExpiry.ok && afterExpiry.entries.get(entry)?.version, '0.39.0')
    assert.equal(calls, 3, 'external uv upgrades are observed after TTL expiry')
    version = '0.40.0'
    await uvToolUninstall({ run: async () => ({ code: 0, output: '' }), binary, toolRoot: root })
    const afterUninstall = await uvToolInventory(options)
    assert.equal(afterUninstall.ok && afterUninstall.entries.get(entry)?.version, '0.40.0')
    assert.equal(calls, 4, 'uvToolUninstall invalidates the cached inventory immediately')
    let fail!: () => void, started!: () => void
    const failureGate = new Promise<void>(resolve => { fail = resolve })
    const failureStarted = new Promise<void>(resolve => { started = resolve })
    invalidateUvToolEntries()
    const stale = uvToolInventory({ ...options, run: async () => { started(); await failureGate; return { code: 1, output: 'old failure' } } })
    await failureStarted
    await uvToolInventory({ ...options, fresh: true })
    fail(); assert.equal((await stale).ok, false)
    assert.equal((await uvToolInventory(options)).ok, true)
  } finally { release?.(); invalidateUvToolEntries(); await rm(root, { recursive: true, force: true }) }
})

for (const scenario of ['success', 'download-change', 'staging-change', 'occupied-target'] as const) {
  flowTest(`uv to offline migration preserves data and refuses external changes: ${scenario}`, { category: 'business', timeout: 60_000 }, async flow => {
    const root = await mkdtemp(join(tmpdir(), 'icode-uv-migration-'))
    const observed = observedTestContext('icode-uv-migration-' + scenario)
    const isolated = join(root, 'isolated'), toolRoot = join(isolated, 'uv'), venv = join(toolRoot, 'tools', 'icode-tui')
    const name = process.platform === 'win32' ? 'icode.exe' : 'icode'
    const entry = join(toolRoot, 'bin', name), target = join(isolated, 'bin', name)
    const uv = join(root, process.platform === 'win32' ? 'uv.exe' : 'uv'), state = join(root, 'version'), log = join(root, 'uv-events')
    const config = join(isolated, 'config'), sessions = join(isolated, 'sessions'), packageRoot = join(root, 'package')
    let runtime: ChrysRuntime | undefined
    try {
      for (const path of [dirname(entry), venv, config, sessions, packageRoot]) await mkdir(path, { recursive: true })
      await writeFile(state, '1.0.0'); await writeFile(log, '')
      await writeFile(join(config, 'settings.yaml'), 'original model'); await writeFile(join(sessions, 'session.json'), 'original history')
      await writeNativeExecutable(entry, `#!${process.execPath}\nconsole.log(require('node:fs').readFileSync(${JSON.stringify(state)},'utf8'))`)
      await writeNativeExecutable(uv, `#!${process.execPath}
const fs=require('node:fs');const args=process.argv.slice(2);
if(args.join(' ')==='tool list --show-paths')console.log('icode-tui v'+fs.readFileSync(${JSON.stringify(state)},'utf8')+' ('+${JSON.stringify(venv)}+')\\n- icode ('+${JSON.stringify(entry)}+')');
else if(args.join(' ')==='tool uninstall iCode-TUI'){fs.appendFileSync(${JSON.stringify(log)},'uninstall\\n');fs.unlinkSync(${JSON.stringify(entry)});}
else process.exit(64);
`)
      await writeNativeExecutable(join(packageRoot, name), `#!${process.execPath}
const fs=require('node:fs');
if(process.argv.includes('--help')){
 if(process.env.PYAPP_INSTALL_DIR_CHRYS)fs.mkdirSync(process.env.PYAPP_INSTALL_DIR_CHRYS,{recursive:true});
 ${scenario === 'staging-change' ? `fs.writeFileSync(${JSON.stringify(state)},'1.1.0');` : ''}
}else console.log('2.0.0');
`)
      const archive = join(root, 'offline.tar.gz')
      const tar = process.platform === 'win32' ? join(process.env.WINDIR!, 'System32', 'tar.exe') : 'tar'
      await execute(tar, ['-czf', archive, '-C', packageRoot, name], { windowsHide: true })
      const bytes = await readFile(archive)
      const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), fileName: 'offline.tar.gz', size: bytes.length, sha256: digest(bytes), url: 'https://archive.example/offline.tar.gz' }] }
      runtime = new ChrysRuntime({ dataDir: join(root, 'data'), binaryPath: entry, runtimeRoot: isolated, uvBinary: uv, uvToolRoot: toolRoot,
        idlePollMs: 1, activeProcesses: async () => false, trace: observed.context.observe, gateway: {
          async download(_feature, _url, destination) {
            await copyFile(archive, destination)
            if (scenario === 'download-change') await writeFile(state, '1.1.0')
            if (scenario === 'occupied-target') { await mkdir(dirname(target), { recursive: true }); await writeFile(target, 'another installation') }
            return { size: bytes.length }
          },
        } })
      await runtime.adoptInstallation(entry, 'uv', undefined, { config, sessionRoot: sessions }, '1.0.0')
      await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: scenario === 'success' ? 'ok' : 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
        const result = await terminal(runtime!, (await runtime!.start('2.0.0', { releases: [release] })).id)
        if (scenario === 'staging-change') assert.equal(result.state, 'installing')
        else assert.equal(result.result, scenario === 'success' ? 'completed' : 'failed')
        assert.equal(await readFile(join(config, 'settings.yaml'), 'utf8'), 'original model')
        assert.equal(await readFile(join(sessions, 'session.json'), 'utf8'), 'original history')
        if (scenario === 'success') {
          assert.equal(result.actualVersion, '2.0.0')
          assert.equal(await readFile(log, 'utf8'), 'uninstall\n')
          assert.equal(existsSync(entry), false)
          assert.equal(existsSync(target), true)
          assert.equal(runtime!.entry(), target)
          assert.deepEqual(JSON.parse(await readFile(join(root, 'data', 'install-target.json'), 'utf8')), { entry: target, root: isolated })
        } else {
          assert.match(result.error!, scenario === 'occupied-target' ? /occupied/ : /changed during preparation/)
          assert.equal(await readFile(log, 'utf8'), '', 'the current uv installation was never removed or restored')
          assert.equal(existsSync(entry), true)
          assert.equal(await readFile(state, 'utf8'), scenario === 'occupied-target' ? '1.0.0' : '1.1.0')
          if (scenario === 'occupied-target') assert.equal(await readFile(target, 'utf8'), 'another installation')
        }
      })
    } finally { await runtime?.stop(); await observed.context.fiber.dispose(); invalidateUvToolEntries(); await rm(root, { recursive: true, force: true }) }
  })
}

caseTest('uv failed inventory retries explicitly and never becomes a successful destructive check', { category: 'unit', reason: 'Failure throttling must not hide a repaired uv or permit maintenance from a previous success; tool environments must remain separate.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-inventory-failure-')), binary = join(root, 'uv')
  let failure = false, calls = 0
  const run: UvRunner = async (_command, _args, options) => {
    calls++
    return failure ? { code: 4, output: 'permission denied' } : { code: 0, output: `icode-tui v0.38.0 (${options.env!.UV_TOOL_DIR})\n- icode (${join(root, 'icode')})` }
  }
  try {
    await writeFile(binary, 'uv')
    const options = { run, binary, toolRoot: root }
    assert.equal((await uvToolInventory(options)).ok, true)
    failure = true
    await assert.rejects(uvToolEntries(options), /permission denied/)
    failure = false
    assert.equal((await uvToolInventory(options)).ok, false, 'ordinary failed reads are briefly throttled')
    assert.equal(calls, 2)
    assert.equal((await uvToolInventory({ ...options, fresh: true })).ok, true)
    const other = await uvToolInventory({ ...options, toolRoot: join(root, 'other') })
    assert.equal(other.ok && other.entries.get(join(root, 'icode'))?.environment, join(root, 'other', 'tools'))
  } finally { invalidateUvToolEntries(); await rm(root, { recursive: true, force: true }) }
})

caseTest('uv uninstall rejects a version changed since installation adoption', { category: 'unit', reason: 'The runtime admission check must reject stale ownership before process detection, uninstall or data deletion; a sandbox executable supplies the current uv inventory.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-uninstall-version-'))
  const entry = join(root, 'icode'), uv = join(root, process.platform === 'win32' ? 'uv.exe' : 'uv')
  let runtime: ChrysRuntime | undefined
  try {
    await writeFile(entry, 'unchanged launcher')
    await writeNativeExecutable(uv, `#!${process.execPath}
if(process.argv.slice(2).join(' ')!=='tool list --show-paths')throw Error('uninstall must not run');
console.log(${JSON.stringify(`icode-tui v0.38.0 (${root})\n- icode (${entry})`)});
`)
    runtime = new ChrysRuntime({ dataDir: join(root, 'state'), binaryPath: entry, uvBinary: uv, nativeEnvironment: true, gateway: { async download() { throw Error('unexpected download') } } })
    await runtime.adoptInstallation(entry, 'uv', undefined, undefined, '0.37.0')
    await assert.rejects(runtime.uninstall(), /changed before uninstall/)
    assert.equal(await readFile(entry, 'utf8'), 'unchanged launcher')
  } finally { await runtime?.stop(); invalidateUvToolEntries(); await rm(root, { recursive: true, force: true }) }
})

flowTest('iCode downloads keep the original catalog authority and artifact snapshot across concurrent catalog changes', {category:'business'}, async flow => {
  const root=await mkdtemp(join(tmpdir(),'icode-http-snapshot-')), observed=observedTestContext('icode-http-snapshot')
  const bytes=Buffer.from('fixture'), origin=chrysHttpArchiveFixtureOrigin, url=origin+'/package?expires=1&md5=fixture'
  const artifact={id:`2.0.0:${chrysPlatform()}`,platform:chrysPlatform(),fileName:'icode.tar.gz',size:bytes.length,sha256:'a'.repeat(64),url}
  const catalog={archiveOrigin:origin,releases:[{version:'2.0.0',publishedAt:'2026-09-03T00:00:00Z',artifacts:[artifact]}]}
  let releaseDownload!:()=>void
  const held=new Promise<void>(resolve=>{releaseDownload=resolve})
  const requests:Array<{url:string;origin?:string}>=[]
  const runtime=new ChrysRuntime({dataDir:root,binaryPath:join(root,'missing'),trace:observed.context.observe,gateway:{
    async download(_feature,url,destination,_signal,archiveOrigin){requests.push({url,origin:archiveOrigin});await held;await writeFile(destination,bytes);return {size:bytes.length}},
  }})
  try {
    await observedOperation(flow,()=>observed.records,{name:'chrys.runtime.upgrade',componentId:'agent-adapter-icode',terminal:'error',parentOperations:[{name:'chrys.runtime.start',componentId:'agent-adapter-icode'}]},async(assert:Assertions)=>{
      const started=await runtime.start('2.0.0',catalog)
      catalog.archiveOrigin='https://archive-b.example'
      artifact.url=catalog.archiveOrigin+'/package'
      artifact.sha256='b'.repeat(64)
      checkedChrysCatalog(catalog)
      await waitFor(()=>requests.length,count=>count===1,'original download started')
      assert.deepEqual(requests,[{url,origin}])
      assert.equal(runtime.getOperation(started.id).artifact?.sha256,'a'.repeat(64))
      releaseDownload()
      const result=await terminal(runtime,started.id)
      assert.equal(result.result,'failed')
      assert.match(result.error!,/checksum mismatch/,'the original digest remains authoritative')
      assert.equal(JSON.stringify(result).includes('md5=fixture'),false,'signed download URLs are not persisted in operation records')
    })
  } finally {releaseDownload();await runtime.stop();await observed.context.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

flowTest('iCode Node downloader bypasses the default proxy for Service-authorized packages and rejects redirects and damaged packages without credentials', {category:'business'}, async(flow,t)=>{
  Object.assign(globalThis,{BUNDLE_VERSION:'test'})
  const {createChrysLifecycle}=await import('../../../domain/agent-adapter-icode/src/client/lifecycle.js')
  const root=await mkdtemp(join(tmpdir(),'icode-http-download-')),observed=observedTestContext('icode-http-download')
  const keys=['ICODE_CHRYS_HOME','ICODE_CHRYS_BINARY'] as const,before=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
  const bytes=Buffer.from('damaged installer'), requests:Array<{url:string;authorization:string|null}>=[]
  let redirect=false,followed=0
  const server=(await import('node:http')).createServer((request,response)=>{
    if(request.url==='/redirect-target'){followed++;response.end(bytes);return}
    if(redirect){response.writeHead(302,{location:'/redirect-target'}).end();return}
    response.end(bytes)
  })
  let tunnels = 0
  server.on('connect', (_request, socket) => {
    tunnels++
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
  })
  const originalDispatcher = getGlobalDispatcher()
  let proxy: ProxyAgent | undefined
  let lifecycle:Awaited<ReturnType<typeof createChrysLifecycle>>|undefined
  try {
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    const port=(server.address() as {port:number}).port,origin=chrysHttpArchiveFixtureOrigin
    const catalog={archiveOrigin:origin,releases:[{version:'2.0.0',publishedAt:'2026-09-03T00:00:00Z',artifacts:[{id:`2.0.0:${chrysPlatform()}`,platform:chrysPlatform(),fileName:'icode.tar.gz',size:bytes.length,sha256:'a'.repeat(64),url:origin+'/package?expires=1&md5=fixture'}]}]}
    const nativeFetch=globalThis.fetch
    const localOrigin = `http://127.0.0.1:${port}`
    proxy = new ProxyAgent(localOrigin)
    setGlobalDispatcher(proxy)
    t.mock.method(globalThis,'fetch',async(input:Parameters<typeof fetch>[0],options?:RequestInit)=>{
      const url=new URL(String(input))
      requests.push({url:url.href,authorization:new Headers(options?.headers).get('authorization')})
      if(url.origin!==origin)throw Error('Unexpected test download origin')
      url.host=`127.0.0.1:${port}`
      return nativeFetch(url,options)
    })
    process.env.ICODE_CHRYS_HOME=join(root,'isolated')
    process.env.ICODE_CHRYS_BINARY=join(root,'isolated','bin',process.platform==='win32'?'icode.exe':'icode')
    lifecycle=await createChrysLifecycle(observed.context,{dataDir:join(root,'state')})
    const accountCalls:Array<{plugin:string;input:unknown}>=[]
    const call=async(plugin:string,input:unknown)=>{accountCalls.push({plugin,input});return catalog}
    await observedOperation(flow,()=>observed.records,{name:'chrys.runtime.call',componentId:'agent-adapter-icode',terminal:'ok'},async(assert:Assertions)=>{
      const listed=await lifecycle!.call({action:'catalog'},call)
      assert.equal((listed as {archiveOrigin:string}).archiveOrigin,origin)
      await assert.rejects(nativeFetch(localOrigin), /fetch failed/)
      assert.equal(tunnels, 1)
    })
    for(const mode of ['corrupt','redirect'] as const){
      redirect=mode==='redirect'
      if (redirect) catalog.releases[0].artifacts[0].url = origin + '/static/package'
      await observedOperation(flow,()=>observed.records,{name:'chrys.runtime.upgrade',componentId:'agent-adapter-icode',terminal:'error',parentOperations:[{name:'chrys.runtime.call',componentId:'agent-adapter-icode'},{name:'chrys.runtime.start',componentId:'agent-adapter-icode'}]},async(assert:Assertions)=>{
        const {operation}=await lifecycle!.call({action:'upgrade',version:'2.0.0'},call) as {operation:ChrysUpgradeOperation}
        const result=await waitFor(async()=>((await context.with(ROOT_CONTEXT,()=>lifecycle!.call({action:'operation',operationId:operation.id}))) as {operation:ChrysUpgradeOperation}).operation,value=>value.result==='failed','HTTP download safely failed')
        assert.match(result.error!,mode==='corrupt'?/checksum mismatch/:/fetch failed/)
        assert.equal(tunnels, 1, 'neither signed nor static downloads may use the proxy, even on failure')
        if (redirect) {
          await assert.rejects(nativeFetch(localOrigin), /fetch failed/)
          assert.equal(tunnels, 2, 'unrelated requests still use the proxy')
        }
        assert.equal(followed,0)
        assert.equal(requests.length,mode==='corrupt'?1:2)
        assert.ok(requests.every(request=>request.authorization===null&&new URL(request.url).origin===origin))
        assert.ok(accountCalls.every(request=>request.plugin==='account-access'&&(request.input as {componentId:string}).componentId==='chrys-release-catalog-server'))
        assert.equal(existsSync(process.env.ICODE_CHRYS_BINARY!),false,'download failures do not install a launcher')
      })
    }
  } finally {
    setGlobalDispatcher(originalDispatcher)
    await proxy?.destroy()
    await lifecycle?.stop();t.mock.restoreAll();await observed.context.fiber.dispose()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    for(const key of keys){if(before[key]===undefined)delete process.env[key];else process.env[key]=before[key]}
    await rm(root,{recursive:true,force:true})
  }
})

caseTest('uv restore and maintenance commands pin an exact iCode version, inventory the owned entry and uninstall only iCode', { category: 'unit', reason: 'Injected uv commands verify the rollback-only restore command (exact version, forced replacement), strict tool entry discovery and an uninstall that names only iCode, without using the host uv installation.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uv-tool-'))
  const binary = join(root, 'uv')
  const toolRoot = join(root, 'uv-home')
  const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = []
  await writeFile(binary, 'fake uv')
  const run: UvRunner = async (command, args, options) => {
    calls.push({ command, args, env: options.env })
    if (args[0] === 'tool' && args[1] === 'list') return { code: 0, output: `icode-tui v2.3.4 (${join(toolRoot, 'tools', 'icode-tui')})\n- icode (${join(toolRoot, 'bin', 'icode')})\n` }
    return { code: 0, output: 'uv 0.12.0' }
  }
  try {
    await restoreUvToolInstallation('2.3.4', { run, binary, toolRoot })
    const entries = await uvToolEntries({ run, binary, toolRoot })
    checkpoint.equal(entries.get(resolve(join(toolRoot, 'bin', 'icode')))?.version, '2.3.4')
    await uvToolUninstall({ run, binary, toolRoot })
    checkpoint.deepEqual(calls.filter(call => call.args[0] === 'tool' && call.args[1] === 'install').map(call => call.args), [
      ['tool', 'install', '--force', 'iCode-TUI==2.3.4'],
    ])
    checkpoint.deepEqual(calls.at(-1)?.args, ['tool', 'uninstall', 'iCode-TUI'])
    checkpoint.equal(calls[0]?.env?.UV_TOOL_DIR, join(toolRoot, 'tools'))
    invalidateUvToolEntries()
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('background upgrade failures remain visible and allow retry and shutdown', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-background-'))
  let traceFails = true
  const observed = observedTestContext('chrys-background-test')
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: join(root, 'missing'), gateway: {
    async call() { throw new Error('catalog offline') },
    async download() { throw new Error('unexpected download') },
  }, trace: {
    run(name, attributes, callback) {
      if (traceFails && name === 'chrys.runtime.upgrade') throw new Error('trace wrapper failed')
      return observed.context.observe.run(name, attributes as Record<string, string | number | boolean | undefined>, callback)
    },
  } })
  try {
    const first = await terminal(runtime, (await runtime.start('1.0.0')).id)
    let second!: ChrysUpgradeOperation
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      assert.equal(first.result, 'failed')
      assert.match(first.error!, /catalog offline/)
      assert.ok((await runtime.status()).observation!.failed >= 1)
      traceFails = false
      await new Promise(resolve => setImmediate(resolve))
      second = await terminal(runtime, (await runtime.start('1.0.0')).id)
      assert.equal(second.result, 'failed')
      assert.match(second.error!, /catalog offline/)
      await runtime.stop()
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.start', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(runtime.start('1.0.0'), /stopping/)
      assert.match(runtime.getOperation(second.id).error!, /catalog offline/)
      const restored = new ChrysRuntime({ dataDir: root, binaryPath: join(root, 'missing'), gateway: { async download() { throw new Error('not called') } } })
      await restored.initialize()
      assert.match(restored.getOperation(first.id).error!, /catalog offline/)
      assert.match(restored.getOperation(second.id).error!, /catalog offline/)
      await restored.stop()
    })
  } finally { await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('iCode status distinguishes missing, unknown version and inaccessible installations', { category: 'business',  skip: process.platform === 'win32' || process.getuid?.() === 0 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-status-'))
  const directory = join(root, 'private')
  const binary = join(directory, 'chrys')
  const observed = observedTestContext('chrys-status-test')
  const runtime = new ChrysRuntime({ binaryPath: binary, dataDir: root, gateway: {} as FeatureGateway, trace: observed.context.observe })
  const status = (terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) => observedOperation(flow, () => observed.records, {
    name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal,
    ...(terminal === 'ok' ? { event: 'chrys.status.read' } : {}),
  }, body)
  try {
    await status('ok', async (assert: Assertions) => { assert.equal((await runtime.status()).installed, false) })
    await mkdir(directory)
    await fakeChrys(binary, '1.0.0')
    await status('ok', async (assert: Assertions) => { assert.equal((await runtime.status()).version, '1.0.0') })
    await writeFile(binary, '#!/bin/sh\nexit 1\n')
    await status('ok', async (assert: Assertions) => {
      const unknown = await runtime.status()
      assert.equal(unknown.installed, true)
      assert.equal(unknown.versionKnown, false)
      assert.match(unknown.versionError!, /version probe failed: exit 1/)
    })
    await chmod(binary, 0o600)
    await status('ok', async (assert: Assertions) => {
      const denied = await runtime.status()
      assert.equal(denied.versionKnown, false)
      assert.match(denied.versionError!, /EACCES/)
    })
    await fakeChrys(binary, '1.0.0')
    await status('ok', async (assert: Assertions) => { assert.equal((await runtime.status()).versionError, undefined) })
    await chmod(directory, 0)
    await status('error', async (assert: Assertions) => { await assert.rejects(runtime.status(), { code: 'EACCES' }) })
  } finally {
    await chmod(directory, 0o700)
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('process detection rejects truncated ps output and an unreadable session owner prevents installation', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-large-ps-'))
  const oldPath = process.env.PATH
  const observed = observedTestContext('chrys-large-process-test')
  let runtime: ChrysRuntime | undefined
  try {
    const fakePs = join(root, 'ps')
    const binary = join(root, 'chrys')
    const processList = (rows: string) => `#!${process.execPath}\nif(process.argv[2]==='-p')console.log(${JSON.stringify(`${process.getuid!()} Sat Dec 26 16:40:21 2026 ${binary}`)});else process.stdout.write(${JSON.stringify(rows)})\n`
    const rows = '99 1 ? other other-process\n'.repeat(4000) + `88 1 ? chrys ${binary}\n`
    await writeFile(fakePs, processList(rows), { mode: 0o755 })
    process.env.PATH = `${root}:${oldPath ?? ''}`
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: process.platform, active: true } }, async (assert: Assertions) => {
      assert.ok(Buffer.byteLength(rows) > 64 * 1024)
      assert.equal(hasActiveChrysProcess(rows, process.pid, binary, root), true)
      assert.equal(await defaultActiveProcesses(binary, process.platform, undefined, observed.context.observe), true, 'active tail beyond 64 KiB must be parsed')
      assert.ok(Buffer.byteLength(rows) * 50 > 4 * 1024 * 1024)
    })
    await writeFile(fakePs, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(rows)}.repeat(50))\n`)
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(defaultActiveProcesses(binary, process.platform, undefined, observed.context.observe), /output truncated/)
    })
    await fakeChrys(binary, '1.0.0')
    const before = await readFile(binary)
    const artifact = await packageFor(root, '2.0.0')
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
    const requests: ChrysRuntimeRequest[] = []
    const downloads: string[] = []
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input as ChrysRuntimeRequest); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: artifact.size } },
    }, dataDir: root, binaryPath: binary, trace: observed.context.observe })
    const config = join(root, 'config'), locks = join(config, 'sessions', '.locks')
    await mkdir(locks, { recursive: true })
    await writeFile(join(locks, '3320093d497a.active.json'), '{"pid":')
    runtime.adoptInstallation(binary, 'pyapp', undefined, { config, sessionRoot: config }, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await terminal(runtime!, (await runtime!.start('2.0.0')).id)
      assert.equal(operation.result, 'failed')
      assert.equal(operation.failedStep, 'wait')
      assert.equal(operation.issue?.code, 'session-access')
      assert.equal(operation.issue?.path, locks)
      assert.deepEqual(await readFile(binary), before)
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
    })
    await writeFile(fakePs, processList(`88 1 ? chrys ${binary}\n`))
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: process.platform, active: true } }, async (assert: Assertions) => {
      assert.equal(await defaultActiveProcesses(binary, process.platform, undefined, observed.context.observe), true)
    })
    await writeFile(fakePs, `#!${process.execPath}\nprocess.stdout.write('99 1 ? other other-process\\n')\n`)
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: process.platform, active: false } }, async (assert: Assertions) => {
      assert.equal(await defaultActiveProcesses(binary, process.platform, undefined, observed.context.observe), false)
    })
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    await runtime?.stop()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

async function fakeChrys(path: string, version: string, installCode = 0) {
  await writeFile(path, `#!/bin/sh
if [ "$1" = "--version" ]; then
  if [ -n "$PYAPP_INSTALL_DIR_CHRYS" ] && [ -f "$PYAPP_INSTALL_DIR_CHRYS/.version" ]; then cat "$PYAPP_INSTALL_DIR_CHRYS/.version"; exit 0; fi
  echo ${version}; exit 0
fi
if [ "$1" = "--help" ]; then
  if [ ${installCode} -ne 0 ]; then exit ${installCode}; fi
  if [ -n "$PYAPP_INSTALL_DIR_CHRYS" ]; then
    if [ -e "$PYAPP_INSTALL_DIR_CHRYS" ]; then exit 0; fi
    mkdir -p "$PYAPP_INSTALL_DIR_CHRYS"
    echo ${version} > "$PYAPP_INSTALL_DIR_CHRYS/.version"
  fi
  exit 0
fi
exit 2
`)
  await chmod(path, 0o755)
}

async function packageFor(root: string, version: string, installCode = 0) {
  const packageRoot = join(root, `package-${version}`)
  await mkdir(packageRoot)
  await fakeChrys(join(packageRoot, 'chrys'), version, installCode)
  const archive = join(root, `chrys-${chrysPlatform()}-v${version}-offline.tar.gz`)
  await execute('tar', ['-czf', archive, '-C', packageRoot, 'chrys'])
  const bytes = await readFile(archive)
  return { archive, fileName: archive.split('/').at(-1)!, sha256: digest(bytes), size: bytes.length }
}

function gateway(release: ChrysRelease, archive: string, corrupt = false): FeatureGateway {
  const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
  const catalog = { ...release, artifacts: release.artifacts.map(artifact => ({ ...artifact, url })) }
  return {
    async call(_featureId, input) {
      checkpoint.deepEqual(input, { action: 'catalog' })
      return { releases: [catalog] }
    },
    async download(_featureId, artifactUrl, destination) {
      checkpoint.equal(artifactUrl, url)
      if (corrupt) await writeFile(destination, 'corrupt')
      else await copyFile(archive, destination)
      return { size: (await readFile(destination)).length }
    },
  }
}

async function fakeUv(path: string, eventLog = '') {
  await writeFile(path, `#!/bin/sh
# Fake uv: all state lives under the sandbox UV_TOOL_DIR/UV_TOOL_BIN_DIR.
LOG='${eventLog}'
tool_name=icode-tui
log() { if [ -n "$LOG" ]; then printf '%s\\n' "$1" >> "$LOG"; fi; }
tool_dir=\${UV_TOOL_DIR:?fake uv requires a sandbox UV_TOOL_DIR}/icode-tui
bin_dir="$UV_TOOL_BIN_DIR"
if [ -z "$bin_dir" ]; then bin_dir="$UV_TOOL_DIR/bin"; fi

if [ "$#" -ge 1 ] && [ "$1" = "--version" ]; then
  if [ -f "$bin_dir/fail-uv-version" ]; then printf 'fake uv unusable\\n' >&2; exit 3; fi
  printf 'uv 0.12.0\\n'
  exit 0
fi
if [ "$#" -lt 2 ] || [ "$1" != "tool" ]; then
  printf 'fake uv: unsupported invocation\\n' >&2
  exit 64
fi
action="$2"
shift 2
spec=
force=0
for argument in "$@"; do
  case $argument in
    --force) force=1 ;;
    iCode-TUI==*) spec=\${argument#iCode-TUI==} ;;
  esac
done
case $action in
  install)
    if [ -z "$spec" ]; then printf 'fake uv: iCode-TUI==<version> is required\\n' >&2; exit 64; fi
    if [ -f "$bin_dir/fail-install-$spec" ]; then
      printf 'error: fake uv refused to install %s==%s\\n' "$tool_name" "$spec" >&2
      exit 7
    fi
    while [ -f "$bin_dir/hold-tool-install" ]; do sleep 0.05; done
    if [ -f "$tool_dir/VERSION" ] && [ "$force" != 1 ]; then
      printf 'error: %s is already installed\\n' "$tool_name" >&2
      exit 2
    fi
    rm -rf "$tool_dir"
    rm -f "$bin_dir/icode"
    mkdir -p "$tool_dir/bin" "$tool_dir/lib/python3/site-packages" "$bin_dir"
    printf 'fake uv managed venv for %s\\n' "$tool_name" > "$tool_dir/pyvenv.cfg"
    printf '%s\\n' "$spec" > "$tool_dir/VERSION"
    printf 'venv skeleton for %s\\n' "$spec" > "$tool_dir/bin/icode"
    if [ -f "$bin_dir/broken-icode" ]; then
      printf '#!/bin/sh\\necho 9.9.9\\n' > "$bin_dir/icode"
    else
      printf '#!/bin/sh\\necho %s\\n' "$spec" > "$bin_dir/icode"
    fi
    chmod 755 "$bin_dir/icode" "$tool_dir/bin/icode"
    log "uv-install:$spec"
    printf 'Installed 1 package: %s==%s\\n' "$tool_name" "$spec"
    ;;
  list)
    if [ "$1" != "--show-paths" ]; then printf 'fake uv: list requires --show-paths\\n' >&2; exit 64; fi
    if [ -f "$bin_dir/fail-uv-list" ]; then printf 'error: fake uv cannot list tools\\n' >&2; exit 4; fi
    if [ -f "$bin_dir/garbage-uv-list" ]; then printf 'not a tool line\\n'; exit 0; fi
    if [ -f "$tool_dir/VERSION" ]; then
      version=$(cat "$tool_dir/VERSION")
      printf '%s v%s (%s)\\n' "$tool_name" "$version" "$tool_dir"
      printf '%s\\n' "- icode ($bin_dir/icode)"
    else
      printf 'No tools installed\\n'
    fi
    ;;
  uninstall)
    case "$1" in iCode-TUI|icode-tui) ;; *) printf 'error: no such tool: %s\\n' "$1" >&2; exit 2 ;; esac
    if [ -f "$bin_dir/fail-uv-uninstall" ]; then
      printf 'error: fake uv refused to uninstall %s\\n' "$tool_name" >&2
      exit 5
    fi
    if [ ! -f "$tool_dir/VERSION" ]; then
      printf 'error: %s is not installed\\n' "$tool_name" >&2
      exit 2
    fi
    rm -rf "$tool_dir"
    rm -f "$bin_dir/icode"
    log 'uv-uninstall'
    printf 'Uninstalled 1 package: %s\\n' "$tool_name"
    ;;
  *)
    printf 'fake uv: unsupported tool action\\n' >&2
    exit 64
    ;;
esac
`)
  await chmod(path, 0o755)
}

const runFakeUv = (binary: string, toolRoot: string, args: string[]) => execute(binary, args, { env: { ...uvToolEnvironment(toolRoot), PATH: process.env.PATH } })

function isolateHostLocations(root: string, overrides: Record<string, string | undefined> = {}) {
  const saved = new Map(Object.entries({
    HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, ZDOTDIR: process.env.ZDOTDIR, PATH: process.env.PATH,
    ...Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]])),
  }))
  process.env.HOME = root
  process.env.XDG_DATA_HOME = join(root, 'xdg-data')
  process.env.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
  delete process.env.ZDOTDIR
  for (const [key, value] of Object.entries(overrides)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  return () => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
}

flowTest('iCode switches a uv tool installation to the official offline launcher', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-switch-uv-offline-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const official = officialChrysBinaryPath(process.platform)
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-switch-uv-offline-test')
  const selected: Array<[string, string]> = []
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir: join(root, 'data'), binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true,
    selectInstalledEntry: async (entry, version) => { selected.push([entry, version]) }, trace: observed.context.observe })
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const completed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
      await waitFor(() => observed.records.some(record => record.kind === 'event' && record.name === 'chrys.upgrade.uninstalling_previous'), Boolean, 'uninstalling-previous trace evidence')
      const events = observed.records.filter(record => record.kind === 'event').map(record => record.name)
      assert.ok(events.includes('chrys.upgrade.uninstalling_previous'), 'the method switch must pass through the uninstalling-previous phase')
      assert.ok(events.indexOf('chrys.upgrade.installing') < events.indexOf('chrys.upgrade.uninstalling_previous'), 'the replacement runtime must be installed before the previous method is removed')
      assert.equal(completed.result, 'completed')
      assert.equal(completed.actualVersion, '2.0.0')
      assert.equal(completed.previousMethod, 'uv')
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\nuv-uninstall\n')
      assert.equal(existsSync(uvEntry), false, 'the uv tool entry must be gone after the switch')
      assert.equal(existsSync(join(toolRoot, 'tools', 'icode-tui')), false)
      assert.equal((await probeChrysVersion(official, undefined, { timeoutMs: 2_000 })).output.trim(), '2.0.0')
      assert.deepEqual(JSON.parse(await readFile(join(root, 'data', 'install-target.json'), 'utf8')), { entry: official })
      assert.deepEqual(selected, [[official, '2.0.0']])
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a failed offline verification after switching from uv restores the uv entry and the selection', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-switch-uv-rollback-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const official = officialChrysBinaryPath(process.platform)
  const wrong = await packageFor(root, '9.9.9')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), fileName: wrong.fileName, sha256: wrong.sha256, size: wrong.size, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-switch-uv-rollback-test')
  const selected: Array<[string, string]> = []
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(wrong.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir: join(root, 'data'), binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true,
    selectInstalledEntry: async (entry, version) => { selected.push([entry, version]) }, trace: observed.context.observe })
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const rolledBack = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
      assert.equal(rolledBack.result, 'rolled-back')
      assert.equal(rolledBack.failedStep, 'verify')
      assert.match(rolledBack.error!, /version mismatch: expected 2\.0\.0, got 9\.9\.9/)
      assert.equal(rolledBack.actualVersion, '1.0.0')
      assert.equal((await runFakeUv(uvBinary, toolRoot, ['tool', 'list', '--show-paths'])).stdout.includes('icode-tui v1.0.0'), true, 'the uv inventory must report 1.0.0 again')
      assert.equal(existsSync(uvEntry), true)
      assert.equal(existsSync(official), false, 'the partially installed official launcher must be cleaned up')
      assert.deepEqual(selected, [[uvEntry, '1.0.0']])
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\nuv-uninstall\nuv-install:1.0.0\n')
      assert.ok(resolve(uvEntry) !== official, 'the restored uv entry and the official path must be distinct locations')
      assert.equal(existsSync(join(root, 'data', 'install-target.json')), false,
        'the rollback restores the record the switch found instead of registering the offline launcher it removed')
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a rollback that cannot reach the package index keeps the offline installation the switch completed', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-switch-uv-offline-rollback-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const official = officialChrysBinaryPath(process.platform)
  await writeFile(join(toolRoot, 'bin', 'fail-install-1.0.0'), '')
  const wrong = await packageFor(root, '9.9.9')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), fileName: wrong.fileName, sha256: wrong.sha256, size: wrong.size, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-switch-uv-offline-rollback-test')
  const selected: Array<[string, string]> = []
  let recoveryArchive = wrong.archive
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(recoveryArchive, destination); return { size: (await readFile(destination)).length } } },
    dataDir: join(root, 'data'), binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true,
    selectInstalledEntry: async (entry, version) => { selected.push([entry, version]) }, trace: observed.context.observe })
  try {
    const config=join(root,'config'),sessionRoot=join(root,'sessions');await mkdir(config);await writeFile(join(config,'settings.yaml'),'original')
    runtime.adoptInstallation(uvEntry, 'uv', undefined, {config,sessionRoot}, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const failed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
      assert.equal(failed.state, 'installing')
      assert.equal(failed.failedStep, 'verify')
      assert.match(failed.error!, /version mismatch: expected 2\.0\.0, got 9\.9\.9/)
      assert.match(failed.error!, /uv recovery failed/)
      assert.equal(failed.resultEntry, official)
      assert.ok(failed.error!.includes(`is still in place at ${official}`), 'the failure must name the entry the device kept')
      assert.equal(existsSync(uvEntry), false, 'the uv entry the switch removed cannot be restored offline')
      assert.equal((await probeChrysVersion(official, undefined, { timeoutMs: 2_000 })).output.trim(), '9.9.9', 'the offline launcher must stay launchable after the failed rollback')
      assert.deepEqual(JSON.parse(await readFile(join(root, 'data', 'install-target.json'), 'utf8')), { entry: official })
      assert.deepEqual(selected, [])
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\nuv-uninstall\n')
    })
    const fixed = await packageFor(root, '2.0.0')
    recoveryArchive = fixed.archive
    const recoveryCatalog = { releases: [{ ...release, artifacts: [{ ...release.artifacts[0], fileName: fixed.fileName, sha256: fixed.sha256, size: fixed.size }] }] }
    const failedId = (await runtime.operationSnapshot()).operation!.id
    await writeFile(join(config,'settings.yaml'),'externally changed')
    await observedOperation(flow,()=>observed.records,{name:'chrys.runtime.upgrade',componentId:'agent-adapter-icode',terminal:'error',parentOperations:[{name:'chrys.runtime.start',componentId:'agent-adapter-icode'}]},async(assert:Assertions)=>{
      await runtime.start('2.0.0',recoveryCatalog,{recoveryOf:failedId,acknowledged:true})
      const blocked=await waitFor(()=>runtime.operationSnapshot(),s=>!s.active,'verified downgrade refused')
      assert.equal(blocked.operation!.state,'installing');assert.equal(blocked.operation!.issue?.code,'newer-installed')
      assert.equal(await readFile(join(config,'settings.yaml'),'utf8'),'externally changed')
      assert.equal((await probeChrysVersion(official,undefined,{timeoutMs:2000})).output.trim(),'9.9.9','continuation never downgrades a newer installation')
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a failed offline install leaves the uv installation in place and never reinstalls it', { category: 'business', skip: process.platform === 'win32' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-switch-uv-install-failure-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const official = officialChrysBinaryPath(process.platform)
  const broken = await packageFor(root, '2.0.0', 7)
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...broken, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-switch-uv-install-failure-test')
  const selected: Array<[string, string]> = []
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(broken.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir: join(root, 'data'), binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true,
    selectInstalledEntry: async (entry, version) => { selected.push([entry, version]) }, trace: observed.context.observe })
  const cleanup = delayMaintenanceCleanup(runtime, t)
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await runtime.start('2.0.0', { releases: [release] })
      await cleanup.started
      assert.equal((await runtime.operationSnapshot()).active, true)
      assert.notEqual(runtime.getOperation(operation.id).cleanupComplete, true)
      await assert.rejects(assertIcodeMayStart(uvEntry), /正在升级/)
      cleanup.release()
      const failed = await maintenanceFinished(runtime, operation.id)
      assert.equal(failed.result, 'failed')
      assert.equal(failed.failedStep, 'install')
      assert.equal(failed.installationEffect, 'unchanged')
      await assertIcodeMayStart(uvEntry)
      await runtime.launchDescriptor()
      assert.match(failed.error!, /iCode install failed \(7\)/)
      assert.equal(existsSync(uvEntry), true, 'a failed install must leave the previous uv installation usable')
      assert.equal((await runFakeUv(uvBinary, toolRoot, ['tool', 'list', '--show-paths'])).stdout.includes('icode-tui v1.0.0'), true)
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\n')
      assert.equal(existsSync(official), false, 'the failed switch must not leave a launcher behind')
      assert.deepEqual(selected, [])
    })
    await runtime.stop()
  } finally { cleanup.release(); await runtime.stop(); restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a launcher directory that refuses the copy fails the switch before the uv entry is removed', { category: 'business', skip: process.platform === 'win32' || process.getuid?.() === 0 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-switch-staging-failure-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const official = officialChrysBinaryPath(process.platform)
  await mkdir(dirname(official), { recursive: true })
  await chmod(dirname(official), 0o500)
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-switch-staging-failure-test')
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir: join(root, 'data'), binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true,
    trace: observed.context.observe })
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const failed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
      assert.equal(failed.result, 'failed')
      assert.equal(failed.failedStep, 'prepare')
      assert.equal(failed.installationEffect, 'unchanged')
      assert.match(failed.error!, /EACCES|EPERM|Permission denied/)
      assert.equal(existsSync(uvEntry), true, 'a launcher that cannot be staged must leave the uv entry installed')
      assert.equal((await runFakeUv(uvBinary, toolRoot, ['tool', 'list', '--show-paths'])).stdout.includes('icode-tui v1.0.0'), true)
      assert.equal((await probeChrysVersion(uvEntry, undefined, { timeoutMs: 2_000 })).output.trim(), '1.0.0', 'the previous installation stays launchable')
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\n', 'the switch must not reach the uv uninstall')
      assert.equal(existsSync(join(root, 'data', 'install-target.json')), false, 'nothing was switched, so no record is written')
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a uv uninstall that fails keeps the recorded root paired with the uv entry it left in place', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-switch-uninstall-failure-'))
  const restoreHost = isolateHostLocations(root)
  const testRoot = join(root, 'chrys')
  const dataDir = join(root, 'data')
  const uvBinary = join(root, 'uv'), toolRoot = join(testRoot, 'uv'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  await writeFile(join(toolRoot, 'bin', 'fail-uv-uninstall'), 'fail\n')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-switch-uninstall-failure-test')
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir, binaryPath: join(testRoot, 'bin', 'icode'), runtimeRoot: testRoot, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true,
    trace: observed.context.observe })
  try {
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry: uvEntry, root: testRoot }))
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const failed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
      assert.equal(failed.result, 'failed')
      assert.equal(failed.failedStep, 'remove')
      assert.match(failed.error!, /uv tool uninstall failed \(5\)/)
      assert.equal(existsSync(uvEntry), true, 'a refused uninstall leaves the uv entry in place')
      assert.equal(await runtime.recordedInstallationRoot(uvEntry), testRoot, 'the installation left on disk keeps the data root the record pairs it with')
      assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'install-target.json'), 'utf8')), { entry: uvEntry, root: testRoot })
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\n', 'the switch must not retry the uv install it did not remove')
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a stop during uninstalling-previous keeps the uv installation pending confirmation and recoverable', { category: 'business', skip: process.platform === 'win32' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-switch-stop-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-switch-stop-test')
  const dataDir = join(root, 'data')
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir, binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, trace: observed.context.observe })
  const phase = (runtime as any).installing.bind(runtime)
  let stopping: Promise<void> | undefined
  t.mock.method(runtime as any, 'installing', async (...args: unknown[]) => {
    await phase(...args)
    if (args[1] === 'remove' && !stopping) stopping = runtime.stop()
  })
  let startedId = ''
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.stop', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.runtime.stopped',
      parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      startedId = (await runtime.start('2.0.0', { releases: [release] })).id
      await waitFor(() => Boolean(stopping), Boolean, 'stop during uninstalling-previous')
      await stopping
      const result = runtime.getOperation(startedId)
      assert.equal(result.state, 'installing')
      assert.equal(result.failedStep, 'remove')
      assert.equal(result.recoveryPath, undefined, 'a uv-side interruption must not hold a launcher backup')
      assert.match(result.error!, /shutdown interrupted installation/)
      assert.equal(existsSync(uvEntry), true, 'the interrupted uninstall must leave the uv entry in place')
      assert.equal((await runFakeUv(uvBinary, toolRoot, ['tool', 'list', '--show-paths'])).stdout.includes('icode-tui v1.0.0'), true)
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\n')
    })
    const restored = new ChrysRuntime({ dataDir, binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, gateway: { async download() { throw new Error('must not replay') } } })
    await flow.precondition('the interrupted operation survives a restart as pending confirmation', async (assert: Assertions) => {
      await restored.initialize()
      const recovered = restored.getOperation(startedId)
      assert.equal(recovered.state, 'installing')
      assert.equal(recovered.failedStep, 'remove')
      assert.equal(recovered.recoveryPath, undefined)
      assert.equal(recovered.installationEntry, uvEntry)
      assert.match(recovered.error!, /shutdown interrupted installation/)
    })
    await restored.stop()
  } finally { await runtime.stop(); restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('switching a teams-legacy installation to the offline package keeps its data root and environment', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-legacy-offline-'))
  const restoreHost = isolateHostLocations(root)
  const legacyRoot = join(root, 'chrys')
  const launcher = join(legacyRoot, 'bin', 'icode')
  await mkdir(dirname(launcher), { recursive: true })
  await fakeChrys(launcher, '1.0.0')
  const config = join(legacyRoot, 'home', '.chrys')
  await mkdir(config, { recursive: true })
  await writeFile(join(config, 'settings.yaml'), 'model: original\n')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-legacy-offline-test')
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir: join(root, 'data'), binaryPath: launcher, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000,
    nativeEnvironment: true, trace: observed.context.observe })
  const switched: { root?: string; home?: string; configDirectory?: string; isolated?: boolean } = {}
  try {
    runtime.adoptInstallation(launcher, 'teams-legacy', legacyRoot, { config, sessionRoot: config }, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const completed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
      assert.equal(completed.result, 'completed', completed.error)
      assert.equal(completed.previousMethod, 'teams-legacy')
      assert.equal((runtime as any).runtimeRoot, resolve(legacyRoot), 'the offline package keeps the legacy root the data lives in')
      const descriptor = await runtime.launchDescriptor()
      assert.equal(descriptor.environment.HOME, join(legacyRoot, 'home'), 'the launch environment keeps the legacy home')
      const status = await runtime.status()
      assert.equal(status.installation!.entry, launcher, 'the package replaced the legacy launcher in place')
      assert.equal(status.installation!.configDirectory, config, 'the config directory stays under the legacy root')
      assert.equal((await probeChrysVersion(launcher, legacyRoot, { timeoutMs: 2_000 })).output.trim(), '2.0.0')
      Object.assign(switched, { root: (runtime as any).runtimeRoot, home: descriptor.environment.HOME, configDirectory: status.installation!.configDirectory, isolated: status.installation!.isolated })
    })
    await flow.precondition('a later discovery re-adopts the launcher with the recorded data root', async (assert: Assertions) => {
      const record = JSON.parse(await readFile(join(root, 'data', 'install-target.json'), 'utf8')) as { entry?: string; root?: string }
      assert.deepEqual(record, { entry: resolve(launcher), root: resolve(legacyRoot) }, 'the switch records the data root beside the launcher')
      const restarted = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
        dataDir: join(root, 'data'), binaryPath: launcher, nativeEnvironment: true })
      try {
        await restarted.initialize()
        assert.equal(restarted.entry(), resolve(launcher), 'the recorded target survives the restart')
        const adoptedRoot = await restarted.recordedInstallationRoot(launcher)
        assert.equal(adoptedRoot, resolve(legacyRoot), 'the record pairs the launcher with the root it replaced')
        restarted.adoptInstallation(launcher, 'pyapp', undefined, { config, sessionRoot: config }, '2.0.0', undefined, undefined, undefined, adoptedRoot)
        assert.equal((restarted as any).runtimeRoot, switched.root, 'a later discovery keeps the data root the switch kept')
        const descriptor = await restarted.launchDescriptor()
        assert.equal(descriptor.environment.HOME, switched.home, 'the launch environment still points at the legacy home')
        assert.equal(descriptor.environment.XDG_CONFIG_HOME, join(legacyRoot, 'config'), 'the engine still reads its config tree inside the legacy root')
        const status = await restarted.status()
        assert.equal(status.installation!.configDirectory, switched.configDirectory, 'the config directory is still the one under the legacy root')
        assert.equal(status.installation!.isolated, switched.isolated, 'the switched installation still reports its root as isolated')
        assert.equal((await restarted.launchInstructions()).config, config, 'launch instructions still point at the config under the legacy root')
        assert.equal(await readFile(join(config, 'settings.yaml'), 'utf8'), 'model: original\n', 'the config recorded under the legacy root is still the one that is read')
      } finally { await restarted.stop() }
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('an interrupted uv to offline switch keeps the record on the offline launcher and its data root', { category: 'business', skip: process.platform === 'win32' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-uv-offline-interrupted-'))
  const restoreHost = isolateHostLocations(root)
  const dataRoot = join(root, 'chrys')
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const offlineEntry = join(dataRoot, 'bin', 'icode')
  const artifact = await packageFor(root, '2.0.0', 0)
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const dataDir = join(root, 'data')
  const observed = observedTestContext('chrys-uv-offline-interrupted-test')
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir, binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000,
    nativeEnvironment: true, trace: observed.context.observe })
  const phase = (runtime as any).installing.bind(runtime)
  let stopping: Promise<void> | undefined
  t.mock.method(runtime as any, 'installing', async (...args: unknown[]) => {
    await phase(...args)
    if (args[1] === 'verify' && !stopping) stopping = runtime.stop()
  })
  const record = () => readFile(join(dataDir, 'install-target.json'), 'utf8').then(value => JSON.parse(value) as { entry?: string; root?: string })
  let startedId = ''
  try {
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry: uvEntry, root: dataRoot }))
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0', undefined, undefined, undefined, dataRoot)
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.stop', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.runtime.stopped',
      parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      startedId = (await runtime.start('2.0.0', { releases: [release] })).id
      await waitFor(() => Boolean(stopping), Boolean, 'stop during verifying')
      await stopping
      const interrupted = runtime.getOperation(startedId)
      assert.equal(interrupted.state, 'installing')
      assert.equal(interrupted.failedStep, 'verify')
      assert.match(interrupted.error!, /shutdown interrupted installation/)
      assert.equal(existsSync(uvEntry), false, 'the uv entry is uninstalled by the method switch')
      assert.equal(existsSync(offlineEntry), true, 'the offline launcher is installed inside the recorded root')
      assert.deepEqual(await record(), { entry: resolve(offlineEntry), root: resolve(dataRoot) }, 'the record pairs the offline launcher with the root the installation runs in, not the uv entry this switch deleted')
    })
    await flow.precondition('a restart starts the interrupted offline launcher on the recorded data root', async (assert: Assertions) => {
      const restarted = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
        dataDir, binaryPath: offlineEntry, nativeEnvironment: true })
      try {
        await restarted.initialize()
        assert.equal(restarted.entry(), resolve(offlineEntry), 'the record names the offline launcher that replaced the uv entry')
        assert.equal((restarted as any).runtimeRoot, resolve(dataRoot), 'a native restart runs in the root the record pairs with the entry')
        await assert.rejects(restarted.launchDescriptor(), /maintenance is active or awaiting verification/)
        const checked = await waitFor(() => restarted.operationSnapshot(), value => !value.active, 'interrupted installation checked')
        assert.equal(checked.operation!.result, 'completed')
        const descriptor = await restarted.launchDescriptor()
        assert.equal(descriptor.command, resolve(offlineEntry))
        assert.equal(descriptor.environment.HOME, join(dataRoot, 'home'), 'the offline launcher starts with the recorded HOME')
        assert.equal((await restarted.status()).installation!.configDirectory, join(dataRoot, 'home', '.chrys'), 'the configuration directory stays under the recorded root')
        assert.deepEqual(await record(), { entry: resolve(offlineEntry), root: resolve(dataRoot) }, 'reading the installation does not rewrite the record')
      } finally { await restarted.stop() }
    })
  } finally { await runtime.stop(); restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a restart inside the interrupted uv to offline window keeps the recorded data root and reinstalls into it', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-uv-offline-window-'))
  const restoreHost = isolateHostLocations(root)
  const dataRoot = join(root, 'chrys')
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home')
  await fakeUv(uvBinary)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const config = join(dataRoot, 'home', '.chrys')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const dataDir = join(root, 'data')
  const observed = observedTestContext('chrys-uv-offline-window-test')
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir, binaryPath: officialChrysBinaryPath(process.platform), uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000,
    nativeEnvironment: true, trace: observed.context.observe })
  const record = () => readFile(join(dataDir, 'install-target.json'), 'utf8').then(value => JSON.parse(value) as { entry?: string; root?: string })
  try {
    await flow.precondition('a shutdown between the uv uninstall and the launcher leaves the record on the uv entry and its root', async (assert: Assertions) => {
      await mkdir(dataDir, { recursive: true })
      await mkdir(config, { recursive: true })
      await writeFile(join(config, 'settings.yaml'), 'model: original\n')
      await writeFile(join(dataDir, 'install-target.json'), JSON.stringify({ entry: uvEntry, root: dataRoot }))
      await rm(uvEntry, { force: true })
      await runtime.initialize()
      assert.equal(runtime.entry(), resolve(uvEntry), 'the restart runs from the recorded entry')
      await runtime.forgetInstallation()
      assert.equal((runtime as any).runtimeRoot, resolve(dataRoot), 'a missing entry is not evidence that the recorded root is void: the reset keeps the only pointer to the config, credentials and sessions')
      assert.equal((runtime as any).installMethod, 'none', 'the runtime holds no adopted installation after the reset')
      assert.equal((runtime as any).manageable, true, 'the reset makes the offered reinstall acceptable')
      assert.deepEqual(await record(), { entry: resolve(uvEntry), root: resolve(dataRoot) }, 'the reset never rewrites the record: only an uninstall clears it')
      const status = await runtime.status(false)
      assert.equal(status.installed, false)
      assert.equal(status.installation!.configDirectory, config, 'the status reports the data root the record keeps')
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const completed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
      assert.equal(completed.result, 'completed', completed.error)
      assert.equal(completed.previousMethod, 'none', 'the retried installation is a fresh one, not a method switch')
      assert.equal((runtime as any).runtimeRoot, resolve(dataRoot), 'the retried installation keeps the root the record recovered')
      assert.deepEqual(await record(), { entry: resolve(uvEntry), root: resolve(dataRoot) }, 'the reinstalled launcher is paired with that same root')
      assert.equal(await readFile(join(config, 'settings.yaml'), 'utf8'), 'model: original\n', 'the data under the recorded root is still the data this installation runs on')
      const descriptor = await runtime.launchDescriptor()
      assert.equal(descriptor.environment.HOME, join(dataRoot, 'home'), 'the launch environment is the recorded root, not the host home')
      const status = await runtime.status()
      assert.equal(status.installation!.configDirectory, config, 'the probe answers from the configuration directory under the recorded root')
      assert.equal(status.installation!.isolated, true, 'the installation reports the recorded root as its root')
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a uv installation adopted inside an isolated root keeps that root, its environment and its config directory', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-isolated-uv-'))
  const restoreHost = isolateHostLocations(root)
  const testRoot = join(root, 'chrys')
  const uvBinary = join(root, 'uv'), toolRoot = join(testRoot, 'uv'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==2.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const observed = observedTestContext('chrys-isolated-uv-test')
  const runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir: join(root, 'data'), binaryPath: join(testRoot, 'bin', 'icode'), runtimeRoot: testRoot, uvBinary, uvToolRoot: toolRoot, trace: observed.context.observe })
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '2.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      const status = await runtime.status()
      assert.equal(status.installation!.isolated, true, 'a uv adoption keeps the isolated runtime root')
      assert.equal(status.installation!.configDirectory, join(testRoot, 'home', '.chrys'), 'the config directory stays inside the isolated root')
      const descriptor = await runtime.launchDescriptor()
      assert.equal(descriptor.environment.HOME, join(testRoot, 'home'), 'the launch environment keeps the isolated home')
      assert.equal(descriptor.command, uvEntry)
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('an isolated uv installation skips host config and session directories that discovery bound to it', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-isolated-uninstall-host-'))
  const restoreHost = isolateHostLocations(root)
  const testRoot = join(root, 'chrys')
  const uvBinary = join(root, 'uv'), toolRoot = join(testRoot, 'uv'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const hostConfig = join(root, '.chrys'), hostSessions = join(root, 'sessions')
  await mkdir(hostConfig, { recursive: true }); await mkdir(hostSessions, { recursive: true })
  await writeFile(join(hostConfig, 'iCode.json'), '{}'); await writeFile(join(hostSessions, 'session.json'), '{}')
  const observed = observedTestContext('chrys-isolated-uninstall-host-test')
  const runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir: join(root, 'data'), binaryPath: uvEntry, runtimeRoot: testRoot, uvBinary, uvToolRoot: toolRoot, trace: observed.context.observe })
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, { config: hostConfig, sessionRoot: hostSessions }, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      assert.equal((await runtime.status()).installed, true)
    })
    await flow.precondition('an isolated uninstall keeps host data directories and reports them as skipped', async (assert: Assertions) => {
      const result = await runtime.uninstall(true)
      assert.equal(result.removed, true)
      assert.equal(result.dataRemoved, false, 'host data is never reported as removed')
      assert.deepEqual(result.skipped, [resolve(hostConfig), resolve(hostSessions)], 'every host path is reported as skipped')
      assert.equal(existsSync(join(hostConfig, 'iCode.json')), true, 'the host config directory survives')
      assert.equal(existsSync(join(hostSessions, 'session.json')), true, 'the host session directory survives')
      assert.equal(existsSync(uvEntry), false, 'the managed uv entry is still uninstalled')
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\nuv-uninstall\n')
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('an isolated uninstall still removes the config and session directories inside its own root', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-isolated-uninstall-own-'))
  const restoreHost = isolateHostLocations(root)
  const testRoot = join(root, 'chrys')
  const uvBinary = join(root, 'uv'), toolRoot = join(testRoot, 'uv'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const config = join(testRoot, 'home', '.chrys'), sessions = join(testRoot, 'home', 'sessions')
  await mkdir(config, { recursive: true }); await mkdir(sessions, { recursive: true })
  await writeFile(join(config, 'iCode.json'), '{}'); await writeFile(join(sessions, 'session.json'), '{}')
  const observed = observedTestContext('chrys-isolated-uninstall-own-test')
  const runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir: join(root, 'data'), binaryPath: uvEntry, runtimeRoot: testRoot, uvBinary, uvToolRoot: toolRoot, trace: observed.context.observe })
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, { config, sessionRoot: sessions }, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      assert.equal((await runtime.status()).installed, true)
    })
    await flow.precondition('the isolated purge removes data inside the isolated root', async (assert: Assertions) => {
      const result = await runtime.uninstall(true)
      assert.equal(result.removed, true)
      assert.equal(result.dataRemoved, true)
      assert.equal(result.skipped, undefined)
      assert.equal(existsSync(config), false, 'the isolated config directory is removed')
      assert.equal(existsSync(sessions), false, 'the isolated session directory is removed')
      assert.equal(existsSync(uvEntry), false)
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a uv to offline switch inside an isolated root installs and records the launcher inside that root', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-isolated-switch-'))
  const restoreHost = isolateHostLocations(root)
  const testRoot = join(root, 'chrys')
  const uvBinary = join(root, 'uv'), toolRoot = join(testRoot, 'uv'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const official = officialChrysBinaryPath(process.platform)
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-isolated-switch-test')
  const selected: Array<[string, string]> = []
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir: join(root, 'data'), binaryPath: join(testRoot, 'bin', 'icode'), runtimeRoot: testRoot, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000,
    selectInstalledEntry: async (entry, version) => { selected.push([entry, version]) }, trace: observed.context.observe })
  try {
    const isolatedEntry = join(testRoot, 'bin', 'icode')
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const completed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
      assert.equal(completed.result, 'completed', completed.error)
      assert.equal(completed.previousMethod, 'uv')
      assert.equal(existsSync(uvEntry), false, 'the uv entry is uninstalled by the switch')
      assert.equal(existsSync(isolatedEntry), true, 'the offline launcher lands inside the isolated root')
      assert.deepEqual(JSON.parse(await readFile(join(root, 'data', 'install-target.json'), 'utf8')), { entry: isolatedEntry, root: testRoot }, 'the recorded target pairs the isolated launcher with the root it runs in')
      assert.equal(existsSync(official), false, 'the host launcher path is never written')
      assert.deepEqual(selected, [[isolatedEntry, '2.0.0']])
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a failed uv tool uninstall fails the uninstall instead of reporting success', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-uninstall-fail-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  await writeFile(join(toolRoot, 'bin', 'fail-uv-uninstall'), 'fail\n')
  const observed = observedTestContext('chrys-uninstall-fail-test')
  const runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir: join(root, 'data'), binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, nativeEnvironment: true, trace: observed.context.observe })
  try {
    runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      assert.equal((await runtime.status()).installed, true)
    })
    await flow.precondition('a uv tool uninstall failure fails the uninstall and keeps the adoption record intact', async (assert: Assertions) => {
      await assert.rejects(runtime.uninstall(), /uv tool uninstall failed \(5\)/)
      assert.equal(existsSync(uvEntry), true, 'the uv entry stays when its uninstall fails')
      assert.equal((await runFakeUv(uvBinary, toolRoot, ['tool', 'list', '--show-paths'])).stdout.includes('icode-tui v1.0.0'), true)
      assert.equal(await readFile(eventLog, 'utf8'), 'uv-install:1.0.0\n', 'a refused uninstall is not logged as a successful uninstall')
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest("a rollback of another instance's upgrade keeps the device record of the migrated uv installation", { category: 'business', skip: process.platform === 'win32' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-rollback-foreign-record-'))
  const restoreHost = isolateHostLocations(root)
  const migratedRoot = join(root, 'chrys')
  const migratedEntry = join(migratedRoot, 'bin', 'icode')
  await mkdir(dirname(migratedEntry), { recursive: true })
  await fakeChrys(migratedEntry, '2.0.0')
  const launcher = join(root, 'launcher', 'chrys')
  await mkdir(dirname(launcher), { recursive: true })
  await fakeChrys(launcher, '1.0.0')
  const config = join(root, '.chrys')
  await mkdir(config, { recursive: true })
  await writeFile(join(config, 'settings.yaml'), 'model: b\n')
  const dataDir = join(root, 'data')
  await mkdir(dataDir, { recursive: true })
  const recorded = { entry: resolve(migratedEntry), root: resolve(migratedRoot) }
  await writeFile(join(dataDir, 'install-target.json'), JSON.stringify(recorded))
  const wrong = await packageFor(root, '9.9.9')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), fileName: wrong.fileName, sha256: wrong.sha256, size: wrong.size, url: 'https://archive.example/chrys.tar.gz' }] }
  const observed = observedTestContext('chrys-rollback-foreign-record-test')
  const selected: Array<[string, string]> = []
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(wrong.archive, destination); return { size: (await readFile(destination)).length } } },
    dataDir, binaryPath: launcher, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 1_500, nativeEnvironment: true,
    selectInstalledEntry: async (entry, version) => { selected.push([entry, version]) }, trace: observed.context.observe })
  const cleanup = delayMaintenanceCleanup(runtime, t)
  try {
    await runtime.initialize()
    runtime.adoptInstallation(launcher, 'pyapp', undefined, { config, sessionRoot: config }, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await runtime.start('2.0.0', { releases: [release] })
      await cleanup.started
      assert.equal((await runtime.operationSnapshot()).active, true)
      assert.notEqual(runtime.getOperation(operation.id).cleanupComplete, true)
      await assert.rejects(assertIcodeMayStart(launcher), /正在升级/)
      cleanup.release()
      const rolledBack = await maintenanceFinished(runtime, operation.id)
      assert.equal(rolledBack.result, 'rolled-back', rolledBack.error)
      assert.equal(rolledBack.failedStep, 'verify')
      assert.match(rolledBack.error!, /version mismatch: expected 2\.0\.0, got 9\.9\.9/)
      assert.equal(rolledBack.actualVersion, '1.0.0')
      assert.equal((await probeChrysVersion(launcher, undefined, { timeoutMs: 2_000 })).output.trim(), '1.0.0', 'B itself is restored')
      assert.deepEqual(selected, [[launcher, '1.0.0']])
      assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'install-target.json'), 'utf8')), recorded,
        "another instance's rollback must not rewrite the device record")
    })
    await flow.precondition("the migrated uv installation still restarts under its recorded root", async (assert: Assertions) => {
      await maintenanceFinished(runtime, (await runtime.operationSnapshot()).operation!.id)
      await runtime.stop()
      const restarted = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
        dataDir, binaryPath: join(root, 'elsewhere', 'icode'), nativeEnvironment: true })
      try {
        await restarted.initialize()
        assert.equal(restarted.entry(), resolve(migratedEntry), "the record still names the migrated installation's entry")
        assert.equal((restarted as any).runtimeRoot, resolve(migratedRoot), "the record still pairs that entry with its data root")
        const descriptor = await restarted.launchDescriptor()
        assert.equal(descriptor.environment.HOME, join(migratedRoot, 'home'), "the migrated installation still launches inside its recorded root")
      } finally { await restarted.stop() }
    })
    await runtime.stop()
  } finally { cleanup.release(); await runtime.stop(); restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a switch away from a uv installation is refused while the offline target path is occupied', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-switch-precheck-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home')
  await fakeUv(uvBinary)
  await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const offlineRelease: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [] }
  const observed = observedTestContext('chrys-switch-precheck-test')
  const dataDir = join(root, 'data')
  const isolatedLauncher = join(dataDir, 'engine', 'bin', 'icode')
  const runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir, binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, activeProcesses: async () => false, trace: observed.context.observe })
  const startSpan = (version: string) => flow.operation({ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode', terminal: 'error', read: () => observed.records,
    operationId: () => observed.records.find(record => record.kind === 'span' && record.name === 'chrys.runtime.start' && record.attributes?.toVersion === version)?.operationId,
    checkpoints: { rejected: { event: 'operation.failed', attributes: { name: 'chrys.runtime.start' } } } })
  try {
    await startSpan('2.0.0').checkpoint('rejected', async (assert: Assertions) => {
      runtime.adoptInstallation(uvEntry, 'uv', undefined, undefined, '1.0.0')
      await mkdir(dirname(isolatedLauncher), { recursive: true })
      await writeFile(isolatedLauncher, 'occupied')
      await assert.rejects(runtime.start('2.0.0', { releases: [offlineRelease] }), /iCode default installation path is occupied; inspect it before switching installation method/)
    })
    await flow.precondition('a rejected precheck must not persist any operation or install target', async (assert: Assertions) => {
      assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'operations', 'history.json'), 'utf8')), [])
      assert.equal(existsSync(join(dataDir, 'install-target.json')), false)
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a reinstall in the same session after an uninstall is a fresh installation instead of a method switch', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-reinstall-after-uninstall-'))
  const restoreHost = isolateHostLocations(root)
  const testRoot = join(root, 'chrys')
  const entry = join(testRoot, 'bin', 'icode')
  const dataDir = join(root, 'data')
  const first = await packageFor(root, '1.0.0')
  const second = await packageFor(root, '2.0.0')
  const url = (version: string) => `https://archive.example/${version}/chrys.tar.gz`
  const release = (version: string, artifact: { fileName: string; sha256: string; size: number }): ChrysRelease =>
    ({ version, publishedAt: new Date().toISOString(), artifacts: [{ id: `${version}:${chrysPlatform()}`, platform: chrysPlatform(), fileName: artifact.fileName, sha256: artifact.sha256, size: artifact.size, url: url(version) }] })
  const archives = new Map([[url('1.0.0'), first.archive], [url('2.0.0'), second.archive]])
  const observed = observedTestContext('chrys-reinstall-after-uninstall-test')
  const runtime = new ChrysRuntime({ gateway: { async download(_featureId, artifactUrl, destination) { await copyFile(archives.get(artifactUrl)!, destination); return { size: (await readFile(destination)).length } } },
    dataDir, binaryPath: entry, runtimeRoot: testRoot, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, trace: observed.context.observe })
  const record = () => readFile(join(dataDir, 'install-target.json'), 'utf8').then(value => JSON.parse(value) as { entry?: string; root?: string })
  try {
    await flow.precondition('the installation is uninstalled and the runtime holds no installation', async (assert: Assertions) => {
      const installed = await terminal(runtime, (await runtime.start('1.0.0', { releases: [release('1.0.0', first)] })).id)
      assert.equal(installed.result, 'completed', installed.error)
      assert.deepEqual(await record(), { entry: resolve(entry), root: resolve(testRoot) }, 'the install pairs its entry with the root the installation runs in')
      runtime.adoptInstallation(entry, 'pyapp', undefined, undefined, '1.0.0')
      const removed = await runtime.uninstall(false)
      assert.equal(removed.removed, true)
      assert.equal(existsSync(entry), false, 'the launcher is removed')
      assert.equal(existsSync(join(dataDir, 'install-target.json')), false, 'the record that named the removed installation is gone')
      assert.equal((runtime as any).installMethod, 'none', 'a runtime with nothing installed has no method to switch from')
      assert.equal((runtime as any).runtimeRoot, resolve(testRoot), 'the isolated instance keeps the root it owns')
      assert.equal((runtime as any).dataPaths, undefined, 'the data paths of the removed installation are not carried into the reinstall')
      assert.equal((runtime as any).adoptedVersion, undefined, 'the version of the removed installation is not carried into the reinstall')
      assert.equal((runtime as any).commandEnvironmentCache, undefined, 'the command environment of the removed installation is not reused')
      const status = await runtime.status(false)
      assert.equal(status.installed, false)
      assert.equal(status.installation!.entry, join(testRoot, 'bin', 'icode'), 'the launcher path is the default installation location again')
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const completed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release('2.0.0', second)] })).id)
      assert.equal(completed.result, 'completed', completed.error)
      assert.equal(completed.previousMethod, 'none', 'a reinstall after an uninstall has nothing to switch from')
      assert.equal(completed.actualVersion, '2.0.0')
      const events = observed.records.filter(item => item.kind === 'event').map(item => item.name)
      assert.equal(events.includes('chrys.upgrade.uninstalling_previous'), false, 'a fresh installation has no previous method to uninstall')
      assert.deepEqual(await record(), { entry: resolve(entry), root: resolve(testRoot) }, 'the reinstall records the launcher it installed with the root it runs in')
      assert.equal(existsSync(entry), true)
      const descriptor = await runtime.launchDescriptor()
      assert.equal(descriptor.command, resolve(entry))
      assert.equal(descriptor.environment.HOME, join(testRoot, 'home'), 'the fresh installation starts in the root this instance owns')
      const status = await runtime.status()
      assert.equal(status.installation!.isolated, true)
      assert.equal(status.installation!.configDirectory, join(testRoot, 'home', '.chrys'), 'the configuration directory is the root the installation runs in')
    })
    await runtime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('maintenance entries wait for the cleanup of a committed terminal operation instead of refusing it', { category: 'business', skip: process.platform === 'win32' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-committed-cleanup-'))
  const restoreHost = isolateHostLocations(root)
  const dataDir = join(root, 'data'), testRoot = join(root, 'chrys')
  const binary = join(testRoot, 'bin', 'icode')
  await mkdir(dirname(binary), { recursive: true })
  await fakeChrys(binary, '1.0.0')
  const observed = observedTestContext('chrys-committed-cleanup-test')
  const unavailable: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [] }
  const runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir, binaryPath: binary, runtimeRoot: testRoot, idlePollMs: 10, activeProcesses: async () => false, trace: observed.context.observe })
  runtime.adoptInstallation(binary, 'pyapp', undefined, undefined, '1.0.0')
  const gate = () => {
    let open!: () => void
    const promise = new Promise<void>(resolve => { open = resolve })
    return { promise, open }
  }
  let cleanup = gate()
  let cleanups = 0
  t.mock.method(runtime as any, 'cleanupDerivedRuntimePaths', async () => { cleanups++; await cleanup.promise; return undefined })
  const heldFor = (ms: number) => new Promise<'held'>(resolve => { setTimeout(() => resolve('held'), ms) })
  try {
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.start', componentId: 'agent-adapter-icode', terminal: 'ok' }, async (assert: Assertions) => {
      const operation = await runtime.start('2.0.0', { releases: [unavailable] })
      await waitFor(() => cleanups, count => count === 1, 'terminal cleanup started')
      assert.equal(runtime.getOperation(operation.id).state, 'preparing')
      assert.equal(runtime.getOperation(operation.id).result, undefined)
      let failure: unknown
      const entry = runtime.launchDescriptor().then(value => value, error => { failure = error; return undefined })
      const raced = await Promise.race([entry.then(() => 'settled' as const), heldFor(50)])
      assert.equal(raced, 'held', failure === undefined ? 'the launch entry waits instead of refusing' : `the launch entry was refused: ${(failure as Error).message}`)
      cleanup.open()
      const invocation = await entry
      assert.ok(invocation, 'the launch entry resolves once the owned cleanup is released')
      assert.equal(invocation!.command, binary)
      assert.equal(invocation!.environment.HOME, join(testRoot, 'home'), 'the committed installation is the one launched')
    })
    await flow.precondition('an uninstall for the same window removes nothing before the cleanup is released', async (assert: Assertions) => {
      cleanup = gate()
      const operation = await runtime.start('2.0.0', { releases: [unavailable] })
      await waitFor(() => cleanups, count => count === 2, 'second terminal cleanup started')
      assert.equal(runtime.getOperation(operation.id).state, 'preparing')
      assert.equal(runtime.getOperation(operation.id).result, undefined)
      let failure: unknown, removed = false
      const removal = runtime.uninstall(false).then(value => { removed = true; return value }, error => { failure = error; return undefined })
      const raced = await Promise.race([removal.then(() => 'settled' as const), heldFor(50)])
      assert.equal(raced, 'held', failure === undefined ? 'the uninstall waits instead of refusing' : `the uninstall was refused: ${(failure as Error).message}`)
      assert.equal(removed, false)
      assert.equal(existsSync(binary), true, 'nothing of the installation is removed while its committed cleanup runs')
      cleanup.open()
      const result = await removal
      assert.ok(result, 'the uninstall resolves once the owned cleanup is released')
      assert.equal(result!.removed, true)
      assert.equal(existsSync(binary), false, 'the installation is removed after the committed cleanup finishes')
    })
    await flow.precondition('an operation that has not committed its result still refuses the same entries', async (assert: Assertions) => {
      let releaseDownload!: () => void
      const downloadHeld = new Promise<void>(resolve => { releaseDownload = resolve })
      const blockedRoot = join(root, 'blocked')
      const blockedBinary = join(blockedRoot, 'bin', 'icode')
      await mkdir(dirname(blockedBinary), { recursive: true })
      await fakeChrys(blockedBinary, '1.0.0')
      const artifact = { id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), fileName: 'chrys.tar.gz', sha256: 'a'.repeat(64), size: 1, url: 'https://archive.example/chrys.tar.gz' }
      const download: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [artifact] }
      const blocked = new ChrysRuntime({ gateway: { async download() { await downloadHeld; return { size: artifact.size } } },
        dataDir: join(blockedRoot, 'data'), binaryPath: blockedBinary, runtimeRoot: join(blockedRoot, 'engine'), idlePollMs: 10, activeProcesses: async () => false })
      try {
        const running = await blocked.start('2.0.0', { releases: [download] })
        await waitFor(() => blocked.getOperation(running.id).step, step => step === 'download', 'the download is still running')
        await assert.rejects(blocked.launchDescriptor(), /iCode maintenance is active/, 'a non-terminal operation still refuses the launch entry')
        releaseDownload()
        const settled = await terminal(blocked, running.id)
        assert.equal(settled.result, 'failed')
      } finally { releaseDownload(); await blocked.stop() }
    })
    await runtime.stop()
  } finally { cleanup.open(); await observed.context.fiber.dispose(); restoreHost(); await rm(root, { recursive: true, force: true }) }
})

flowTest('uninstalling one instance keeps the device record that pairs another instance with its data root', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-uninstall-foreign-record-'))
  const restoreHost = isolateHostLocations(root)
  const dataDir = join(root, 'data')
  const recordedEntry = join(root, 'recorded', 'bin', 'icode')
  const recordedRoot = join(root, 'recorded-root')
  const recordedConfig = join(recordedRoot, 'home', '.chrys')
  const selectedEntry = join(root, 'selected', 'bin', 'icode')
  await mkdir(dirname(recordedEntry), { recursive: true })
  await fakeChrys(recordedEntry, '3.0.0')
  await mkdir(recordedConfig, { recursive: true })
  await writeFile(join(recordedConfig, 'settings.yaml'), 'model: original\n')
  await mkdir(dirname(selectedEntry), { recursive: true })
  await fakeChrys(selectedEntry, '1.0.0')
  await mkdir(dataDir, { recursive: true })
  const record = () => readFile(join(dataDir, 'install-target.json'), 'utf8').then(value => JSON.parse(value) as { entry?: string; root?: string })
  const recorded = { entry: recordedEntry, root: recordedRoot }
  await writeFile(join(dataDir, 'install-target.json'), JSON.stringify(recorded))
  const observed = observedTestContext('chrys-uninstall-foreign-record-test')
  const runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir, binaryPath: officialChrysBinaryPath(process.platform), nativeEnvironment: true, activeProcesses: async () => false, trace: observed.context.observe })
  try {
    await runtime.initialize()
    runtime.adoptInstallation(selectedEntry, 'pyapp', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      const status = await runtime.status(true, '1.0.0')
      assert.equal(status.installed, true)
      assert.deepEqual(await record(), recorded, 'the device record names the other instance before the uninstall')
    })
    await flow.precondition('uninstalling the selected instance keeps the record that names another instance', async (assert: Assertions) => {
      const removed = await runtime.uninstall(false)
      assert.equal(removed.removed, true)
      assert.equal(existsSync(selectedEntry), false, 'the selected launcher is removed')
      assert.deepEqual(await record(), recorded, 'the record pairs the untouched instance with its data root and stays exactly as written')
      assert.equal((runtime as any).installMethod, 'none', 'the runtime holds no adopted installation after the uninstall')
    })
    await runtime.stop()
    const restarted = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
      dataDir, binaryPath: officialChrysBinaryPath(process.platform), nativeEnvironment: true, activeProcesses: async () => false, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read', attributes: { installed: true, versionKnown: false } }, async (assert: Assertions) => {
      const status = await restarted.status(false)
      assert.equal((restarted as any).runtimeRoot, resolve(recordedRoot), 'the restart recovers the recorded root of the instance the uninstall did not touch')
      assert.equal(status.installation!.entry, recordedEntry, 'the restart runs the instance the record names')
      assert.equal(status.installation!.configDirectory, recordedConfig, 'the status reports the recorded data root')
      assert.notEqual(status.installation!.configDirectory, join(root, '.chrys'), 'the host data directory is not reported as this instance configuration')
    })
    await restarted.stop()
    const damagedDataDir = join(root, 'damaged-data')
    const damagedEntry = join(root, 'damaged', 'bin', 'icode')
    await mkdir(dirname(damagedEntry), { recursive: true })
    await fakeChrys(damagedEntry, '1.0.0')
    const damagedRuntime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
      dataDir: damagedDataDir, binaryPath: damagedEntry, nativeEnvironment: true, activeProcesses: async () => false })
    await damagedRuntime.initialize()
    await writeFile(join(damagedDataDir, 'install-target.json'), JSON.stringify({ root: join(root, 'damaged-root') }))
    damagedRuntime.adoptInstallation(damagedEntry, 'pyapp', undefined, undefined, '1.0.0')
    await flow.precondition('a damaged record that names no entry is dropped by the uninstall', async (assert: Assertions) => {
      const removed = await damagedRuntime.uninstall(false)
      assert.equal(removed.removed, true)
      assert.equal(existsSync(join(damagedDataDir, 'install-target.json')), false, 'a record without an entry points at nothing a restart could recover')
    })
    await damagedRuntime.stop()
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('uninstalling the installation the record names promotes the pair it replaced', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-uninstall-promote-'))
  const restoreHost = isolateHostLocations(root)
  const dataDir = join(root, 'data')
  const target = join(dataDir, 'install-target.json')
  type Pair = { entry: string; root: string }
  const record = () => readFile(target, 'utf8').then(value => JSON.parse(value) as { entry?: string; root?: string; previous?: Pair })
  const aEntry = join(root, 'a', 'bin', 'icode'), aRoot = join(root, 'a-root')
  await mkdir(dirname(aEntry), { recursive: true })
  await fakeChrys(aEntry, '3.0.0')
  await mkdir(join(aRoot, 'home', '.chrys'), { recursive: true })
  await writeFile(join(aRoot, 'home', '.chrys', 'settings.yaml'), 'model: a\n')
  const bEntry = join(root, 'b', 'bin', 'icode'), bRoot = join(root, 'b-root')
  await mkdir(dirname(bEntry), { recursive: true })
  await fakeChrys(bEntry, '2.0.0')
  const cEntry = join(root, 'c', 'bin', 'icode'), cRoot = join(root, 'c-root')
  await mkdir(dirname(cEntry), { recursive: true })
  await fakeChrys(cEntry, '2.0.0')
  await mkdir(dataDir, { recursive: true })
  const runtime = (entry: string) => new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir, binaryPath: entry, nativeEnvironment: true, activeProcesses: async () => false })
  const observed = observedTestContext('chrys-uninstall-promote-test')
  try {
    await flow.precondition('uninstalling the installation the record names promotes the pair it replaced as previous', async (assert: Assertions) => {
      await writeFile(target, JSON.stringify({ entry: resolve(bEntry), root: resolve(bRoot), previous: { entry: resolve(aEntry), root: resolve(aRoot) } }))
      const uninstalling = runtime(bEntry)
      try {
        await uninstalling.initialize()
        uninstalling.adoptInstallation(bEntry, 'pyapp', undefined, undefined, '2.0.0')
        const removed = await uninstalling.uninstall(false)
        assert.equal(removed.removed, true)
        assert.equal(removed.dataRemoved, false)
        assert.equal(existsSync(bEntry), false, 'the launcher of the uninstalled installation is removed')
        assert.equal(existsSync(target), true, 'the record still pairs a surviving installation, so it is not deleted')
        assert.deepEqual(await record(), { entry: resolve(aEntry), root: resolve(aRoot) },
          'the pair the uninstalled installation replaced is promoted to the main slot instead of going down with the record')
        assert.equal(await uninstalling.recordedInstallationRoot(aEntry), resolve(aRoot), 'the promoted pair answers with the data root it runs on')
      } finally { await uninstalling.stop() }
    })
    const restarted = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
      dataDir, binaryPath: join(root, 'reader', 'icode'), nativeEnvironment: true, activeProcesses: async () => false, trace: observed.context.observe })
    try {
      await restarted.initialize()
      await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
        const adoptedRoot = await restarted.recordedInstallationRoot(aEntry)
        assert.equal(adoptedRoot, resolve(aRoot), 'a restart reads the promoted pair as the record it holds')
        restarted.adoptInstallation(aEntry, 'pyapp', undefined, { config: join(aRoot, 'home', '.chrys'), sessionRoot: join(aRoot, 'home', '.chrys') }, '3.0.0', undefined, undefined, undefined, adoptedRoot)
        const descriptor = await restarted.launchDescriptor()
        assert.equal(descriptor.environment.HOME, join(aRoot, 'home'), 'the surviving installation still launches under its own data root')
        assert.equal((await restarted.status(false)).installation!.configDirectory, join(aRoot, 'home', '.chrys'), 'the status reports the configuration directory under the promoted root')
      })
    } finally { await restarted.stop() }
    await flow.precondition('a record that names another installation stays exactly as written', async (assert: Assertions) => {
      const recorded = { entry: resolve(aEntry), root: resolve(aRoot), previous: { entry: resolve(cEntry), root: resolve(cRoot) } }
      await writeFile(target, JSON.stringify(recorded))
      const other = join(root, 'other', 'bin', 'icode')
      await mkdir(dirname(other), { recursive: true })
      await fakeChrys(other, '2.0.0')
      const uninstalling = runtime(other)
      try {
        await uninstalling.initialize()
        uninstalling.adoptInstallation(other, 'pyapp', undefined, undefined, '2.0.0')
        const removed = await uninstalling.uninstall(false)
        assert.equal(removed.removed, true)
        assert.equal(existsSync(other), false, 'the selected launcher is removed')
        assert.deepEqual(await record(), recorded, 'a record that names another installation is neither promoted nor deleted')
      } finally { await uninstalling.stop() }
    })
    await flow.precondition('a malformed previous pair is treated as absent and the record goes with the uninstall', async (assert: Assertions) => {
      const damagedEntry = join(root, 'damaged', 'bin', 'icode'), damagedRoot = join(root, 'damaged-root')
      await mkdir(dirname(damagedEntry), { recursive: true })
      await fakeChrys(damagedEntry, '2.0.0')
      await writeFile(target, JSON.stringify({ entry: resolve(damagedEntry), root: resolve(damagedRoot), previous: { entry: 'relative/path', root: 42 } }))
      const uninstalling = runtime(damagedEntry)
      try {
        await uninstalling.initialize()
        uninstalling.adoptInstallation(damagedEntry, 'pyapp', undefined, undefined, '2.0.0')
        const removed = await uninstalling.uninstall(false)
        assert.equal(removed.removed, true)
        assert.equal(existsSync(target), false, 'a malformed previous pair names nothing a restart could recover, so the record is deleted')
      } finally { await uninstalling.stop() }
    })
  } finally { await observed.context.fiber.dispose(); restoreHost(); await rm(root, { recursive: true, force: true }) }
})

flowTest('the device record keeps the pair it replaces as previous', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-record-follows-'))
  const restoreHost = isolateHostLocations(root)
  const dataDir = join(root, 'data')
  const recordedEntry = join(root, 'recorded', 'bin', 'icode')
  const recordedRoot = join(root, 'recorded-root')
  const recordedConfig = join(recordedRoot, 'home', '.chrys')
  await mkdir(dirname(recordedEntry), { recursive: true })
  await fakeChrys(recordedEntry, '3.0.0')
  await mkdir(recordedConfig, { recursive: true })
  await writeFile(join(recordedConfig, 'settings.yaml'), 'model: recorded\n')
  await mkdir(dataDir, { recursive: true })
  const recorded = { entry: resolve(recordedEntry), root: resolve(recordedRoot) }
  const record = () => readFile(join(dataDir, 'install-target.json'), 'utf8').then(value => JSON.parse(value) as { entry?: string; root?: string })
  await writeFile(join(dataDir, 'install-target.json'), JSON.stringify(recorded))
  const rootless = join(root, 'rootless', 'bin', 'chrys')
  await mkdir(dirname(rootless), { recursive: true })
  await fakeChrys(rootless, '1.0.0')
  const rooted = join(root, 'rooted', 'bin', 'chrys')
  const rootedRoot = join(root, 'rooted-root')
  const rootedConfig = join(rootedRoot, 'home', '.chrys')
  await mkdir(dirname(rooted), { recursive: true })
  await fakeChrys(rooted, '1.0.0')
  await mkdir(rootedConfig, { recursive: true })
  await writeFile(join(rootedConfig, 'settings.yaml'), 'model: rooted\n')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const download = async (_featureId: string, _url: string, destination: string) => { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } }
  const observed = observedTestContext('chrys-record-follows-test')
  try {
    await flow.precondition('a rootless installation upgrading in the same method leaves the pair of another installation alone', async (assert: Assertions) => {
      const control = new ChrysRuntime({ gateway: { download },
        dataDir, binaryPath: rootless, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true })
      try {
        await control.initialize()
        control.adoptInstallation(rootless, 'pyapp', undefined, undefined, '1.0.0')
        const completed = await terminal(control, (await control.start('2.0.0', { releases: [release] })).id)
        assert.equal(completed.result, 'completed', completed.error)
        assert.equal(completed.previousMethod, 'pyapp', 'the upgrade stays inside the offline method')
        assert.equal((control as any).runtimeRoot, undefined, 'the installation owns no data root of its own')
        assert.deepEqual(await record(), recorded, 'a same-method installation that keeps no root never writes the device record')
        assert.equal(await control.recordedInstallationRoot(recordedEntry), resolve(recordedRoot), 'the recorded pair still answers for the installation it names')
      } finally { await control.stop() }
    })
    const runtime = new ChrysRuntime({ gateway: { download },
      dataDir, binaryPath: rooted, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true, trace: observed.context.observe })
    try {
      await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
        await runtime.initialize()
        runtime.adoptInstallation(rooted, 'pyapp', undefined, { config: rootedConfig, sessionRoot: rootedConfig }, '1.0.0', undefined, undefined, undefined, rootedRoot)
        const completed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
        assert.equal(completed.result, 'completed', completed.error)
        assert.equal(completed.previousMethod, 'pyapp', 'the upgrade stays inside the offline method, so no method switch writes the record')
        assert.equal((runtime as any).runtimeRoot, resolve(rootedRoot), 'the installation keeps the root it already ran in')
        assert.deepEqual(await record(), { entry: resolve(rooted), root: resolve(rootedRoot), previous: recorded },
          'a same-method installation that keeps a root takes the main slot and keeps the pair it replaced')
        assert.equal(await runtime.recordedInstallationRoot(recordedEntry), resolve(recordedRoot), 'the replaced installation still answers with the data root it runs on')
      })
      await runtime.stop()
      await flow.precondition('a restart still hands the replaced installation the data root kept as previous', async (assert: Assertions) => {
        const restarted = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
          dataDir, binaryPath: join(root, 'elsewhere', 'icode'), nativeEnvironment: true })
        try {
          await restarted.initialize()
          assert.equal(restarted.entry(), resolve(rooted), 'a restart runs the installation the record names')
          assert.equal((restarted as any).runtimeRoot, resolve(rootedRoot), 'the restart pairs it with its own data root')
          const previousRoot = await restarted.recordedInstallationRoot(recordedEntry)
          assert.equal(previousRoot, resolve(recordedRoot), 'the installation the record replaced keeps the data root kept as previous')
          restarted.adoptInstallation(recordedEntry, 'pyapp', undefined, { config: recordedConfig, sessionRoot: recordedConfig }, '3.0.0', undefined, undefined, undefined, previousRoot)
          assert.equal((restarted as any).runtimeRoot, resolve(recordedRoot), 'selecting the replaced installation runs it under its recorded root')
          const descriptor = await restarted.launchDescriptor()
          assert.equal(descriptor.environment.HOME, join(recordedRoot, 'home'), 'its launch environment reads the configuration and sessions under that root')
          assert.equal((await restarted.status()).installation!.configDirectory, recordedConfig, 'the status reports the configuration directory under that root')
        } finally { await restarted.stop() }
      })
    } finally { await runtime.stop() }
  } finally { await observed.context.fiber.dispose(); restoreHost(); await rm(root, { recursive: true, force: true }) }
})

flowTest('the device record replaces its previous pair instead of accumulating one', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-record-previous-'))
  const restoreHost = isolateHostLocations(root)
  const dataDir = join(root, 'data')
  const target = join(dataDir, 'install-target.json')
  type Pair = { entry: string; root: string }
  const record = () => readFile(target, 'utf8').then(value => JSON.parse(value) as { entry?: string; root?: string; previous?: Pair })
  const aEntry = join(root, 'a', 'bin', 'icode'), aRoot = join(root, 'a-root')
  await mkdir(dirname(aEntry), { recursive: true })
  await fakeChrys(aEntry, '3.0.0')
  await mkdir(join(aRoot, 'home', '.chrys'), { recursive: true })
  await writeFile(join(aRoot, 'home', '.chrys', 'settings.yaml'), 'model: a\n')
  const bEntry = join(root, 'b', 'bin', 'chrys'), bRoot = join(root, 'b-root')
  await mkdir(dirname(bEntry), { recursive: true })
  await fakeChrys(bEntry, '1.0.0')
  await mkdir(join(bRoot, 'home', '.chrys'), { recursive: true })
  const cEntry = join(root, 'c', 'bin', 'chrys'), cRoot = join(root, 'c-root')
  await mkdir(dirname(cEntry), { recursive: true })
  await fakeChrys(cEntry, '1.0.0')
  await mkdir(join(cRoot, 'home', '.chrys'), { recursive: true })
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
  const upgrade = async (entry: string, entryRoot: string, version: string) => {
    const runtime = new ChrysRuntime({ gateway: { async download(_featureId: string, _url: string, destination: string) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
      dataDir, binaryPath: entry, idlePollMs: 10, activeProcesses: async () => false, verifyTimeoutMs: 5_000, nativeEnvironment: true })
    try {
      await runtime.initialize()
      runtime.adoptInstallation(entry, 'pyapp', undefined, { config: join(entryRoot, 'home', '.chrys'), sessionRoot: join(entryRoot, 'home', '.chrys') }, version, undefined, undefined, undefined, entryRoot)
      return await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
    } finally { await runtime.stop() }
  }
  const observed = observedTestContext('chrys-record-previous-test')
  const reader = () => new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir, binaryPath: join(root, 'reader', 'icode'), nativeEnvironment: true, activeProcesses: async () => false })
  try {
    await flow.precondition('maintaining a second installation keeps the first pair as previous', async (assert: Assertions) => {
      await mkdir(dataDir, { recursive: true })
      await writeFile(target, JSON.stringify({ entry: resolve(aEntry), root: resolve(aRoot) }))
      const upgraded = await upgrade(bEntry, bRoot, '1.0.0')
      assert.equal(upgraded.result, 'completed', upgraded.error)
      assert.deepEqual(await record(), { entry: resolve(bEntry), root: resolve(bRoot), previous: { entry: resolve(aEntry), root: resolve(aRoot) } },
        'the pair this installation replaced is kept as previous instead of being dropped')
      const current = reader()
      assert.equal(await current.recordedInstallationRoot(aEntry), resolve(aRoot), 'the installation the record replaced still answers with the data root it runs on')
      assert.equal(await current.recordedInstallationRoot(bEntry), resolve(bRoot), 'the installation the record names answers as before')
    })
    await flow.precondition('a restart still hands the replaced installation its data root', async (assert: Assertions) => {
      const restarted = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
        dataDir, binaryPath: join(root, 'reader', 'icode'), nativeEnvironment: true, activeProcesses: async () => false, trace: observed.context.observe })
      try {
        await restarted.initialize()
        assert.equal(restarted.entry(), resolve(bEntry), 'a restart runs the installation the record names')
        assert.equal((restarted as any).runtimeRoot, resolve(bRoot), 'the restart pairs it with its own data root')
        const adoptedRoot = await restarted.recordedInstallationRoot(aEntry)
        assert.equal(adoptedRoot, resolve(aRoot), 'the installation the record replaced keeps its data root across the restart')
        restarted.adoptInstallation(aEntry, 'pyapp', undefined, { config: join(aRoot, 'home', '.chrys'), sessionRoot: join(aRoot, 'home', '.chrys') }, '3.0.0', undefined, undefined, undefined, adoptedRoot)
        assert.equal((restarted as any).runtimeRoot, resolve(aRoot), 'selecting the replaced installation runs it under that root')
        await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
          const descriptor = await restarted.launchDescriptor()
          assert.equal(descriptor.environment.HOME, join(aRoot, 'home'), 'its launch environment reads the configuration and sessions under that root')
          assert.equal((await restarted.status()).installation!.configDirectory, join(aRoot, 'home', '.chrys'), 'the status reports the configuration directory under that root')
        })
      } finally { await restarted.stop() }
    })
    await flow.precondition('a third installation replaces the previous pair instead of accumulating one', async (assert: Assertions) => {
      const upgraded = await upgrade(cEntry, cRoot, '1.0.0')
      assert.equal(upgraded.result, 'completed', upgraded.error)
      assert.deepEqual(await record(), { entry: resolve(cEntry), root: resolve(cRoot), previous: { entry: resolve(bEntry), root: resolve(bRoot) } },
        'the record holds the current pair and one previous pair, so the third installation replaces the older one')
      const current = reader()
      assert.equal(await current.recordedInstallationRoot(bEntry), resolve(bRoot), 'the pair replaced last is the one kept as previous')
      assert.equal(await current.recordedInstallationRoot(aEntry), undefined, 'the pair replaced before it is gone: a third installation replaces the older previous pair')
    })
  } finally { await observed.context.fiber.dispose(); restoreHost(); await rm(root, { recursive: true, force: true }) }
})

caseTest('a same-root re-pairing keeps the previous pair of another installation', { category: 'unit', reason: 'A cross-method switch writes the record twice under the same data root: first under the entry it is about to remove, then under the one that landed. The second write must not wipe the previous pair of another installation — that pair is the only pointer to its data root.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-record-repair-'))
  const dataDir = join(root, 'data')
  const target = join(dataDir, 'install-target.json')
  const aEntry = join(root, 'a', 'bin', 'icode'), aSwitchedEntry = join(root, 'a', 'bin', 'chrys'), aRoot = join(root, 'a-root')
  const bEntry = join(root, 'b', 'bin', 'chrys'), bRoot = join(root, 'b-root')
  const runtime = new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir, binaryPath: join(root, 'reader', 'icode'), nativeEnvironment: true, activeProcesses: async () => false })
  const save = (entry: string, value: string) => (runtime as any).saveInstallTarget(entry, value) as Promise<void>
  const record = () => readFile(target, 'utf8').then(value => JSON.parse(value) as unknown)
  try {
    await mkdir(dataDir, { recursive: true })
    await save(bEntry, bRoot)
    await save(aEntry, aRoot)
    checkpoint.deepEqual(await record(), { entry: resolve(aEntry), root: resolve(aRoot), previous: { entry: resolve(bEntry), root: resolve(bRoot) } },
      'A takes the main slot while B keeps its pair as previous')
    await save(aEntry, aRoot)
    await save(aSwitchedEntry, aRoot)
    checkpoint.deepEqual(await record(), { entry: resolve(aSwitchedEntry), root: resolve(aRoot), previous: { entry: resolve(bEntry), root: resolve(bRoot) } },
      'the switch re-pairs A under its new entry without moving B out of previous')
    checkpoint.equal(await runtime.recordedInstallationRoot(bEntry), resolve(bRoot), 'B still answers with the data root kept as previous after A switched method')
    checkpoint.equal(await runtime.recordedInstallationRoot(aSwitchedEntry), resolve(aRoot), 'the switched installation answers from the main slot')
  } finally { await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

caseTest('the device record tolerates the legacy shape and an unusable previous pair', { category: 'unit', reason: 'Discovery reads install-target.json on every pass: the `{ entry, root }` shape written before `previous` existed has to keep answering, and a previous slot that is not a pair of absolute paths must be treated as absent instead of damaging the whole record — which would reject the saved entry and drop the data root of the installation the record still names.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-record-shapes-'))
  const dataDir = join(root, 'data')
  const target = join(dataDir, 'install-target.json')
  const executable = process.platform === 'win32' ? 'icode.exe' : 'icode'
  const aEntry = join(root, 'a', 'bin', executable), aRoot = join(root, 'a-root')
  const bEntry = join(root, 'b', 'bin', executable), bRoot = join(root, 'b-root')
  const reader = () => new ChrysRuntime({ gateway: { async download() { throw new Error('unexpected download') } },
    dataDir, binaryPath: join(root, 'reader', executable), nativeEnvironment: true, activeProcesses: async () => false })
  try {
    await mkdir(dataDir, { recursive: true })
    await writeFile(target, JSON.stringify({ entry: aEntry, root: aRoot }))
    const legacy = reader()
    checkpoint.equal(await legacy.recordedInstallationRoot(aEntry), resolve(aRoot), 'the legacy `{ entry, root }` shape still answers for its pair')
    checkpoint.equal(await legacy.recordedInstallationRoot(bEntry), undefined, 'the legacy shape answers for no other installation')
    for (const previous of [{ entry: 123, root: aRoot }, { entry: 'relative/icode', root: aRoot }, { entry: aEntry, root: 'relative-root' }, 'not-a-pair', null]) {
      await writeFile(target, JSON.stringify({ entry: bEntry, root: bRoot, previous }))
      const current = reader()
      checkpoint.equal(await current.recordedInstallationRoot(bEntry), resolve(bRoot), `the main pair answers with the unusable previous ${JSON.stringify(previous)}`)
      checkpoint.equal(await current.recordedInstallationRoot(aEntry), undefined, `an unusable previous ${JSON.stringify(previous)} answers for no installation`)
      await current.initialize()
      checkpoint.equal(current.entry(), resolve(bEntry), `an unusable previous ${JSON.stringify(previous)} is not a damaged record`)
      await current.stop()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function terminal(runtime: ChrysRuntime, id: string) {
  return waitFor(() => runtime.getOperation(id), operation => operation.state === 'finished' || operation.state === 'installing' && !operation.step, 'iCode operation completed')
}

async function maintenanceFinished(runtime: ChrysRuntime, id: string) {
  await terminal(runtime, id)
  await waitFor(() => runtime.operationSnapshot(), snapshot => !snapshot.active && runtime.getOperation(id).cleanupComplete === true, 'iCode maintenance released')
  return runtime.getOperation(id)
}

function delayMaintenanceCleanup(runtime: ChrysRuntime, t: Pick<TestContext, 'mock' | 'after' | 'signal'>) {
  const gate = testGate(t, 'terminal maintenance cleanup')
  const original = (runtime as any).cleanupDerivedRuntimePaths.bind(runtime)
  t.mock.method(runtime as any, 'cleanupDerivedRuntimePaths', async (...args: unknown[]) => {
    await gate.enter()
    return original(...args)
  })
  return { release: gate.release, started: gate.entered }
}

async function releasedDerivedRuntimeDirs(engine: string): Promise<string[]> {
  return waitFor(async () => (await readdir(engine)).filter(name => name.startsWith('runtime.')), list => list.length === 0, 'derived runtime directories released')
}

flowTest('unknown iCode versions allow repair but never satisfy successful verification', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-unknown-repair-'))
  const observed = observedTestContext('chrys-repair-test')
  try {
    for (const target of ['2.0.0', '3.0.0']) {
      const binary = join(root, 'chrys')
      await writeFile(binary, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const artifact = await packageFor(root, target)
      if (target === '3.0.0') {
        await writeFile(join(root, 'package-3.0.0/chrys'), '#!/bin/sh\nif [ "$1" = "--help" ]; then exit 0; fi\nexit 1\n')
        await execute('tar', ['-czf', artifact.archive, '-C', join(root, 'package-3.0.0'), 'chrys'])
      }
      const bytes = await readFile(artifact.archive)
      const release: ChrysRelease = { version: target, publishedAt: new Date().toISOString(), artifacts: [{ id: `${target}:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, sha256: digest(bytes), size: bytes.length }] }
      const requests: unknown[] = []
      const downloads: string[] = []
      const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
      const runtime = new ChrysRuntime({ gateway: {
        async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
        async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
      }, binaryPath: binary, dataDir: root, activeProcesses: async () => false, idlePollMs: 1, verifyTimeoutMs: 50, trace: observed.context.observe })
      await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read', attributes: { installed: true, versionKnown: false } }, async (assert: Assertions) => {
        const status = await runtime.status()
        assert.equal(status.installed, true)
        assert.equal(status.versionKnown, false)
      })
      await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: target === '2.0.0' ? 'ok' : 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const result = await terminal(runtime, (await runtime.start(target)).id)
      await runtime.stop()
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
      if (target === '2.0.0') {
        assert.equal(result.result, 'completed')
        assert.equal(result.actualVersion, target)
      } else {
        assert.equal(result.state, 'installing')
        assert.match(result.error!, /staged iCode runtime does not report 3\.0\.0/)
        assert.ok(result.recoveryPath)
        assert.equal(result.actualVersion, undefined)
      }
      })
    }
  } finally { await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('diagnostics open failure is a controlled operation failure, without changing the launcher', { category: 'business',  skip: process.platform === 'win32' || process.getuid?.() === 0 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-log-open-'))
  const diagnostics = join(root, 'diagnostics')
  const observed = observedTestContext('chrys-diagnostics-test')
  try {
    await mkdir(diagnostics, { mode: 0o500 })
    const binary = join(root, 'chrys')
    await fakeChrys(binary, '1.0.0')
    const before = await readFile(binary)
    const artifact = await packageFor(root, '2.0.0')
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
    const requests: unknown[] = [], downloads: string[] = []
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    const runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
    }, dataDir: root, binaryPath: binary, activeProcesses: async () => false, idlePollMs: 1, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const result = await terminal(runtime, (await runtime.start('2.0.0')).id)
      assert.equal(result.result, 'failed')
      assert.match(result.error!, /EACCES/)
      assert.deepEqual(await readFile(binary), before)
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read', attributes: { installed: true, versionKnown: true } }, async (assert: Assertions) => {
      assert.equal((await runtime.status()).version, '1.0.0')
    })
    await runtime.stop()
  } finally { await chmod(diagnostics, 0o700); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

for (const failure of ['log', 'timeout'] as const) flowTest(`${failure} failure kills redirected installer descendants before releasing the unchanged installation`, { category: 'business',  skip: process.platform === 'win32', timeout: 60000 }, async (flow, t) => {
  const expire = holdTimeout(t, 60_001)
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-log-write-'))
  const binary = join(root, 'chrys'), pidFile = join(root, 'installer.pid')
  const descendantFile = join(root, 'descendant.pid')
  const oldBinary = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_CHRYS_BINARY = binary
  const originalWrite = WriteStream.prototype._write
  const writeMock = mock.method(WriteStream.prototype, '_write', function (this: WriteStream, chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    if (failure === 'log' && chunk.toString().includes('installer-log-marker')) callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
    else originalWrite.call(this, chunk, encoding, callback)
  })
  let pid: number | undefined
  let runtime: ChrysRuntime | undefined
  const observed = observedTestContext(`chrys-installer-${failure}-test`)
  try {
    await fakeChrys(binary, '1.0.0')
    const artifact = await packageFor(root, '2.0.0')
    const descendant = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(descendantFile)},String(process.pid));process.send('ready');setInterval(()=>{},1000)`
    const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
      const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','ignore','ignore','ipc']});
      child.on('message',()=>console.log('installer-log-marker'));setInterval(()=>{},1000)`
    await writeFile(join(root, 'package-2.0.0', 'chrys'), `#!/bin/sh\nexec '${process.execPath}' -e '${script.replaceAll("'", "'\\''")}'\n`)
    await execute('tar', ['-czf', artifact.archive, '-C', join(root, 'package-2.0.0'), 'chrys'])
    const bytes = await readFile(artifact.archive)
    artifact.sha256 = digest(bytes); artifact.size = bytes.length
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test', requests: ChrysRuntimeRequest[] = [], downloads: string[] = []
    runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input as ChrysRuntimeRequest); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: artifact.size } },
    }, dataDir: root, binaryPath: binary, activeProcesses: async () => false, idlePollMs: 1, installTimeoutMs: 60_001, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await runtime!.start('2.0.0')
      if (failure === 'timeout') { await waitFor(() => existsSync(descendantFile), Boolean, 'installer descendant ready'); await expire() }
      const result = await terminal(runtime!, operation.id)
      assert.equal(result.result, 'failed', JSON.stringify(result))
      assert.equal(result.installationEffect, 'unchanged')
      pid = Number(await readFile(pidFile, 'utf8'))
      assert.equal(result.failedStep, 'install')
      assert.match(result.error!, failure === 'log' ? /diagnostic log failed \(ENOSPC\)/ : /command timed out/)
      assert.throws(() => process.kill(pid!, 0), /ESRCH/)
      const descendantPid = Number(await readFile(descendantFile, 'utf8'))
      const state = await execute('ps', ['-o', 'stat=', '-p', String(descendantPid)]).then(value => value.stdout.trim()).catch(error => { if (error.code === 1) return ''; throw error })
      assert.ok(!state || state.startsWith('Z'), `descendant must be terminated, got ${state}`)
      assert.deepEqual(requests, [{ action: 'catalog' }]); assert.deepEqual(downloads, [url])
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => { assert.equal((await runtime!.status()).version, '1.0.0') })
    await runtime.stop()
  } finally {
    writeMock.mock.restore()
    expire.releaseAll()
    await runtime?.stop()
    await observed.context.fiber.dispose()
    pid ??= Number(await readFile(pidFile, 'utf8').catch(() => '0'))
    if (pid) { try { process.kill(-pid, 'SIGKILL') } catch {} }
    if (oldBinary === undefined) delete process.env.ICODE_CHRYS_BINARY; else process.env.ICODE_CHRYS_BINARY = oldBinary
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode runtime waits for idle, upgrades, verifies the actual version and rejects unsafe archive paths', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-runtime-'))
  const binary = join(root, 'bin', 'chrys')
  await mkdir(join(root, 'bin'))
  await fakeChrys(binary, '1.0.0')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
  let active = true
  const previousBinary = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_CHRYS_BINARY = binary
  const observed = observedTestContext('chrys-upgrade-test')
  try {
    let probes = 0
    const requests: unknown[] = [], downloads: string[] = []
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    const runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
    }, dataDir: root, binaryPath: binary, activeProcesses: async () => ++probes === 1 ? false : active, idlePollMs: 10, idleTimeoutMs: 10_000, verifyTimeoutMs: 2_000, trace: observed.context.observe })
    let startedId = ''
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const started = await runtime.start('2.0.0'); startedId = started.id
      await waitFor(() => {
        const current = runtime.getOperation(started.id)
        if (current.state === 'finished') {
          throw new Error(`operation ended before waiting-for-idle: ${current.result} (${current.error ?? 'no error'})`)
        }
        return current
      }, current => current.step === 'wait' && Boolean(current.idleWait?.blockers.length), 'iCode operation enters waiting-for-idle with blocker')
      const waiting = runtime.getOperation(started.id)
      assert.equal(waiting.idleWait?.owner, join(root, 'engine', 'home'))
      assert.ok(Date.parse(waiting.idleWait!.deadline) > Date.parse(waiting.idleWait!.startedAt))
      assert.deepEqual(waiting.idleWait?.blockers, [{ pid: 0, executable: 'injected', reason: 'injected' }])
      assert.equal((await probeChrysVersion(binary, root, { timeoutMs: 2000 })).output.trim(), '1.0.0')
      active = false
      const completed = await terminal(runtime, started.id)
      assert.ok(probes >= 3, 'idle must be stable across two probes')
      assert.equal(completed.result, 'completed')
      assert.equal(completed.actualVersion, '2.0.0')
      assert.equal(completed.idleWait, undefined)
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read', attributes: { installed: true, versionKnown: true } }, async (assert: Assertions) => {
      assert.equal((await runtime.status()).version, '2.0.0')
    })
    await runtime.stop()
    const restored = new ChrysRuntime({ dataDir: root, binaryPath: binary, gateway: {} as FeatureGateway, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      assert.equal((await restored.status()).version, '2.0.0')
      assert.equal(restored.getOperation(startedId).result, 'completed')
      assert.equal(restored.getOperation(startedId).actualVersion, '2.0.0')
      assert.equal(restored.getOperation(startedId).artifact?.sha256, artifact.sha256)
      assert.equal(safeArchiveMember('../escape'), false)
      assert.equal(safeArchiveMember('/absolute/chrys'), false)
      assert.equal(safeArchiveMember('safe/chrys'), true)
    })
    await restored.stop()
  } finally {
    if (previousBinary === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = previousBinary
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode idle timeout persists the exact blocker owner and deadline', { category: 'harness', reason: 'Verifies actionable persisted diagnostics for a bounded idle wait without requiring a live external process.', skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-idle-timeout-'))
  const binary = join(root, 'bin', 'chrys')
  await mkdir(join(root, 'bin'))
  await fakeChrys(binary, '1.0.0')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
  const blocker = { pid: 4242, executable: join(root, 'engine', 'home', '.local', 'share', 'pyapp', 'chrys', 'venv', 'bin', 'python'), reason: 'runtime' as const }
  const runtime = new ChrysRuntime({ gateway: {
    async call() { return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url: 'https://archive.example/releases/chrys.tar.gz' })) }] } },
    async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: artifact.size } },
  }, dataDir: root, binaryPath: binary, runtimeRoot: join(root, 'engine'), processBlockers: async () => [blocker], idlePollMs: 2, idleTimeoutMs: 15 })
  let operationId = ''
  try {
    const operation = await terminal(runtime, (await runtime.start('2.0.0')).id)
    operationId = operation.id
    checkpoint.equal(operation.result, 'failed')
    checkpoint.equal(operation.failedStep, 'wait')
    checkpoint.equal(operation.issue?.code, 'session-timeout')
    checkpoint.match(operation.issue!.message, /等待会话退出已超时/)
    checkpoint.doesNotMatch(operation.error!, /4242|python:runtime/)
    checkpoint.equal(operation.idleWait?.owner, join(root, 'engine', 'home'))
    checkpoint.deepEqual(operation.idleWait?.blockers, [blocker])
    checkpoint.ok(Date.parse(operation.idleWait!.checkedAt) <= Date.parse(operation.idleWait!.deadline) + 100)
    await runtime.stop()
    const restored = new ChrysRuntime({ dataDir: root, binaryPath: binary, runtimeRoot: join(root, 'engine'), gateway: {} as FeatureGateway })
    await restored.status()
    const persisted = restored.getOperation(operationId)
    checkpoint.equal(persisted.result, 'failed')
    checkpoint.deepEqual(persisted.idleWait?.blockers, [blocker])
    await restored.stop()
  } finally {
    await runtime.stop()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode runtime leaves the native launcher untouched after installer failure', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-rollback-'))
  const binary = join(root, 'bin', 'chrys')
  await mkdir(join(root, 'bin'))
  await fakeChrys(binary, '1.0.0')
  const original = await stat(binary)
  const artifact = await packageFor(root, '2.0.0', 9)
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
  const previousBinary = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_CHRYS_BINARY = binary
  const observed = observedTestContext('chrys-rollback-test')
  try {
    const requests: unknown[] = [], downloads: string[] = []
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    const runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
    }, dataDir: root, binaryPath: binary, nativeEnvironment: true, activeProcesses: async () => false, verifyTimeoutMs: 2_000, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await terminal(runtime, (await runtime.start('2.0.0')).id)
      const installedVersion = (await probeChrysVersion(binary, root, { timeoutMs: 2000 })).output.trim()
      assert.equal(operation.result, 'failed', JSON.stringify({ operation, installedVersion }))
      assert.equal(operation.installationEffect, 'unchanged')
      assert.equal((await stat(binary)).ino, original.ino)
      assert.equal((await runtime.operationSnapshot()).actions.retry, true)
      assert.equal((await probeChrysVersion(binary, root, { timeoutMs: 2000 })).output.trim(), '1.0.0')
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
    })
    await runtime.stop()
  } finally {
    if (previousBinary === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = previousBinary
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode runtime rejects a corrupt download without changing the installed version', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-checksum-'))
  const binary = join(root, 'bin', 'chrys')
  await mkdir(join(root, 'bin'))
  await fakeChrys(binary, '1.0.0')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
  const observed = observedTestContext('chrys-checksum-test')
  const requests: unknown[] = [], downloads: string[] = []
  const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
  const runtime = new ChrysRuntime({ gateway: {
    async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
    async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await writeFile(destination, 'corrupt'); return { size: (await readFile(destination)).length } },
  }, dataDir: root, binaryPath: binary, activeProcesses: async () => false, trace: observed.context.observe })
  try {
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await terminal(runtime, (await runtime.start('2.0.0')).id)
      assert.equal(operation.result, 'failed')
      assert.match(operation.error ?? '', /checksum mismatch/)
      assert.equal((await probeChrysVersion(binary, root, { timeoutMs: 2000 })).output.trim(), '1.0.0')
      assert.equal((await stat(binary)).isFile(), true)
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
    })
  } finally {
    await runtime.stop()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode runtime ignores its ancestor chain and atomically installs a standalone launcher', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const rows = '10 1 ? node node business/tests/e2e/domains/area-agent-runtime/icode-jenkins-scenario.ts\n20 10 ? sh chrys\n25 1 ? postgres postgres: chrys chrys_hub_e2e idle\n30 1 ? chrys /opt/chrys\n'
  await flow.precondition('the process snapshot distinguishes ancestors from an independent iCode process', (assert: Assertions) => {
    assert.equal(hasActiveChrysProcess(rows, 20, '/home/test/.local/bin/chrys', '/home/test'), true, 'non-ancestor iCode must remain active')
    assert.equal(hasActiveChrysProcess(rows.replace('30 1 ? chrys /opt/chrys\n', ''), 20, '/home/test/.local/bin/chrys', '/home/test'), false)
  })

  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-standalone-'))
  const binary = join(root, 'bin', 'chrys')
  await mkdir(join(root, 'bin'))
  await fakeChrys(binary, '1.0.0')
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
  const observed = observedTestContext('chrys-standalone-test')
  try {
    const requests: unknown[] = [], downloads: string[] = []
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    const runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
    }, dataDir: root, binaryPath: binary, activeProcesses: async () => false, verifyTimeoutMs: 2_000, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await terminal(runtime, (await runtime.start('2.0.0')).id)
      assert.equal(operation.result, 'completed')
      assert.equal((await probeChrysVersion(binary, root, { timeoutMs: 2000 })).output.trim(), '2.0.0')
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
    })
    await runtime.stop()
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

async function rootedUpgradeFixture(root: string, fromVersion: string, toVersion: string, options: { installCode?: number; reportVersion?: string; rewriteLauncher?: (text: string) => string } = {}) {
  const engine = join(root, 'engine')
  const binary = join(root, 'bin', 'chrys')
  await mkdir(join(root, 'bin'))
  await fakeChrys(binary, fromVersion)
  await mkdir(join(engine, 'runtime'), { recursive: true })
  await writeFile(join(engine, 'runtime', '.version'), fromVersion)
  const artifact = await packageFor(root, toVersion, options.installCode ?? 0)
  const rewrite = options.rewriteLauncher ?? (options.reportVersion
    ? (text: string) => text.replace(`echo ${toVersion} > "$PYAPP_INSTALL_DIR_CHRYS/.version"`, `echo ${options.reportVersion} > "$PYAPP_INSTALL_DIR_CHRYS/.version"`)
    : undefined)
  if (rewrite) {
    const launcher = join(root, `package-${toVersion}`, 'chrys')
    await writeFile(launcher, rewrite(await readFile(launcher, 'utf8')))
    await execute('tar', ['-czf', artifact.archive, '-C', join(root, `package-${toVersion}`), 'chrys'])
    const bytes = await readFile(artifact.archive)
    artifact.sha256 = digest(bytes); artifact.size = bytes.length
  }
  const release: ChrysRelease = { version: toVersion, publishedAt: new Date().toISOString(), artifacts: [{ id: `${toVersion}:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
  return { engine, binary, release, artifact }
}

caseTest('An external launcher change during initialization stops before publishing either file or runtime', {
  category: 'unit', reason: 'An isolated installer changes the entry during staging. The protected target and old runtime must survive the rejected upgrade.',
  skip: process.platform === 'win32',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-concurrent-install-'))
  let runtime: ChrysRuntime | undefined
  try {
    const { engine, binary, artifact, release } = await rootedUpgradeFixture(root, '1.0.0', '2.0.0', {
      rewriteLauncher: text => text.replace('mkdir -p "$PYAPP_INSTALL_DIR_CHRYS"', 'printf external > "' + join(root, 'bin', 'chrys') + '"\n    mkdir -p "$PYAPP_INSTALL_DIR_CHRYS"'),
    })
    runtime = new ChrysRuntime({
      dataDir: root, binaryPath: binary, runtimeRoot: engine, activeProcesses: async () => false,
      gateway: {
        async call() { return { releases: [{ ...release, artifacts: release.artifacts.map(a => ({ ...a, url: 'https://archive.example/fixture.tar.gz' })) }] } },
        async download(_id, _url, path) { await copyFile(artifact.archive, path); return { size: artifact.size } },
      },
    })
    const task = await maintenanceFinished(runtime, (await runtime.start('2.0.0')).id)
    assert.equal(task.state, 'installing')
    assert.equal(task.issue?.code, 'target-changed', task.error)
    assert.equal(await readFile(binary, 'utf8'), 'external')
    assert.equal((await readFile(join(engine, 'runtime', '.version'), 'utf8')).trim(), '1.0.0')
  } finally { await runtime?.stop(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a rooted upgrade swaps the staged runtime over the existing one and leaves no derived directories', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-rooted-upgrade-'))
  const observed = observedTestContext('chrys-rooted-upgrade-test')
  let runtime: ChrysRuntime | undefined
  try {
    const { engine, binary, release, artifact } = await rootedUpgradeFixture(root, '1.0.0', '2.0.0')
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    const requests: unknown[] = [], downloads: string[] = []
    runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: artifact.size } },
    }, dataDir: root, binaryPath: binary, runtimeRoot: engine, activeProcesses: async () => false, idlePollMs: 1, verifyTimeoutMs: 2_000, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const result = await terminal(runtime!, (await runtime!.start('2.0.0')).id)
      assert.equal(result.result, 'completed', JSON.stringify(result))
      assert.equal(result.actualVersion, '2.0.0')
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
      assert.equal((await readFile(join(engine, 'runtime', '.version'), 'utf8')).trim(), '2.0.0')
      assert.equal((await probeChrysVersion(binary, engine, { timeoutMs: 2_000 })).output.trim(), '2.0.0')
      await releasedDerivedRuntimeDirs(engine)
      assert.deepEqual((await readdir(engine)).sort(), ['cache', 'config', 'data', 'home', 'runtime'])
    })
    await runtime.stop()
  } finally {
    await runtime?.stop()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const failure of ['installer-exit', 'wrong-version', 'external-change'] as const) flowTest('a rooted staging failure never reinstalls over the original entry: ' + failure, { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-rooted-failure-'))
  const observed = observedTestContext('chrys-rooted-failure-test')
  let runtime: ChrysRuntime | undefined
  try {
    const cold = join(root, 'cold-probe')
    const { engine, binary, release, artifact } = await rootedUpgradeFixture(root, '1.0.0', '2.0.0',
      failure === 'wrong-version' ? { reportVersion: '9.9.9' } : {
        rewriteLauncher: text => text.replace('if [ "$1" = "--help" ]; then', 'if [ "$1" = "--help" ]; then\n  echo external > "' + (failure === 'external-change' ? join(root, 'bin', 'chrys') : cold) + '"\n  exit 9'),
      })
    if (failure === 'installer-exit') {
      const launcher = await readFile(binary, 'utf8')
      await writeFile(binary, launcher.replace('#!/bin/sh', '#!/bin/sh\nif [ -f "' + cold + '" ]; then exit 1; fi'))
    }
    const original = await readFile(binary, 'utf8')
    const marker = join(engine, 'runtime', 'keep')
    await writeFile(marker, 'original')
    const before = await stat(binary)
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    const requests: unknown[] = [], downloads: string[] = []
    runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await stat(destination)).size } },
    }, dataDir: root, binaryPath: binary, runtimeRoot: engine, activeProcesses: async () => false, idlePollMs: 1, verifyTimeoutMs: 2_000, trace: observed.context.observe })
    let retryOf: string | undefined
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const result = await terminal(runtime!, (await runtime!.start('2.0.0')).id)
      retryOf = result.id
      assert.equal(result.failedStep, 'install', result.error)
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
      assert.match(result.error!, failure === 'wrong-version' ? /staged iCode runtime does not report 2\.0\.0 \(got 9\.9\.9\)/ : /iCode install failed \(9\)/)
      assert.equal(observed.records.some(record => record.name === 'chrys.upgrade.restoring'), false)
      assert.equal(await readFile(marker, 'utf8'), 'original')
      assert.equal((await stat(binary)).ino, before.ino)
      if (failure === 'external-change') {
        assert.equal(await readFile(binary, 'utf8'), 'external\n')
        assert.equal(result.state, 'installing')
        assert.equal(result.installationEffect, 'unverified')
        assert.equal((await runtime!.operationSnapshot()).actions.retry, false)
        assert.equal(result.issue?.code, 'target-changed')
        assert.equal((await runtime!.operationSnapshot()).actions.recover, false)
        assert.ok(result.recoveryPath)
        return
      }
      assert.equal(result.result, 'failed')
      assert.equal(result.installationEffect, 'unchanged')
      assert.equal(result.proof?.effect, 'unchanged')
      assert.equal(result.cleanupComplete, true)
      assert.equal(result.recoveryTarget, undefined)
      assert.equal(result.recoveryPath, undefined)
      assert.equal((await runtime!.operationSnapshot()).actions.retry, true)
      if (failure === 'installer-exit') await rm(cold)
      assert.equal((await probeChrysVersion(binary, engine, { timeoutMs: 2_000 })).output.trim(), '1.0.0')
      assert.equal(await readFile(binary, 'utf8'), original)
      assert.deepEqual(await releasedDerivedRuntimeDirs(engine), [])
    })
    if (failure === 'wrong-version') {
      await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
        await fakeChrys(join(root, 'package-2.0.0', 'chrys'), '2.0.0', 0)
        await execute('tar', ['-czf', artifact.archive, '-C', join(root, 'package-2.0.0'), 'chrys'])
        const bytes = await readFile(artifact.archive)
        const catalog = { releases: [{ ...release, artifacts: [{ ...release.artifacts[0], size: bytes.length, sha256: digest(bytes), url }] }] }
        const retry = await runtime!.start('2.0.0', catalog, { retryOf, expectedEntry: binary, requestId: randomUUID() })
        const result = await maintenanceFinished(runtime!, retry.id)
        assert.equal(result.retryOf, retryOf)
        assert.equal(result.result, 'completed', result.error)
        assert.equal(result.actualVersion, '2.0.0')
      })
    }
  } finally {
    await runtime?.stop()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const check of ['version', 'startup'] as const) flowTest('a rooted rollback reinstalls the previous runtime after a published ' + check + ' check fails', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-rooted-rollback-'))
  const observed = observedTestContext('chrys-rooted-rollback-test')
  let runtime: ChrysRuntime | undefined
  try {
    const { engine, binary, release, artifact } = await rootedUpgradeFixture(root, '1.0.0', '2.0.0', {
      rewriteLauncher: text => check === 'startup'
        ? text.replace('if [ "$1" = "--help" ]; then', 'if [ "$1" = "--help" ]; then\n  case "$PYAPP_INSTALL_DIR_CHRYS" in *staged-*) ;; *) cat "$PYAPP_INSTALL_DIR_CHRYS/.version" > "' + join(root, 'published') + '"; exit 17 ;; esac')
        : text.replace(
          'if [ -n "$PYAPP_INSTALL_DIR_CHRYS" ] && [ -f "$PYAPP_INSTALL_DIR_CHRYS/.version" ]; then cat "$PYAPP_INSTALL_DIR_CHRYS/.version"; exit 0; fi',
          'if [ -n "$PYAPP_INSTALL_DIR_CHRYS" ] && [ -f "$PYAPP_INSTALL_DIR_CHRYS/.version" ]; then case "$PYAPP_INSTALL_DIR_CHRYS" in *staged-*) cat "$PYAPP_INSTALL_DIR_CHRYS/.version" ;; *) cat "$PYAPP_INSTALL_DIR_CHRYS/.version" > "' + join(root, 'published') + '"; echo 1.0.0 ;; esac; exit 0; fi') })
    const original = await readFile(binary)
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    const requests: unknown[] = [], downloads: string[] = []
    runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: artifact.size } },
    }, dataDir: root, binaryPath: binary, runtimeRoot: engine, activeProcesses: async () => false, idlePollMs: 1, verifyTimeoutMs: 100, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const result = await terminal(runtime!, (await runtime!.start('2.0.0')).id)
      assert.equal((await readFile(join(root, 'published'), 'utf8')).trim(), '2.0.0')
      assert.equal(observed.records.filter(record => record.name === 'chrys.upgrade.restoring').length, 1)
      assert.equal(result.result, 'rolled-back', JSON.stringify(result))
      assert.equal(result.failedStep, 'verify')
      if (check === 'startup') assert.match(result.error!, /startup check failed \(17\)/)
      assert.deepEqual(await readFile(binary), original)
      assert.equal(result.installationEffect, 'previous-restored')
      assert.equal(result.recoveryPath, undefined)
      assert.equal(result.actualVersion, '1.0.0')
      assert.deepEqual(requests, [{ action: 'catalog' }])
      assert.deepEqual(downloads, [url])
      assert.equal((await readFile(join(engine, 'runtime', '.version'), 'utf8')).trim(), '1.0.0')
      assert.equal((await probeChrysVersion(binary, engine, { timeoutMs: 2_000 })).output.trim(), '1.0.0')
      const derived = await releasedDerivedRuntimeDirs(engine)
      assert.deepEqual(derived, [], 'a rolled-back operation leaves no derived runtime directories')
    })
    await runtime.stop()
  } finally {
    await runtime?.stop()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('isolated iCode process detection only blocks the owning installation', { category: 'unit', reason: 'Locks process ownership to one isolated runtime instead of the shared macOS user process namespace.', skip: process.platform === 'win32' }, () => {
  const firstHome = '/tmp/release-e2e-first/engine/home'
  const secondHome = '/tmp/release-e2e-second/engine/home'
  const firstBinary = '/tmp/release-e2e-first/bin/chrys'
  const rows = [
    `101 1 ? chrys ${firstBinary} serve`,
    `102 1 ? python ${join(firstHome, '.local/share/pyapp/chrys/venv/bin/python')} -m chrys.cli`,
    `201 1 ? chrys /tmp/release-e2e-second/bin/chrys serve`,
    `202 1 ? python ${join(secondHome, '.local/share/pyapp/chrys/venv/bin/python')} -m chrys.cli`,
    '301 1 ? chrys /Users/runner/.local/bin/chrys serve',
  ].join('\n')
  checkpoint.deepEqual(findActiveChrysProcesses(rows, 999, firstBinary, firstHome).map(item => item.pid), [101, 102])
  checkpoint.deepEqual(findActiveChrysProcesses(rows, 999, '/tmp/release-e2e-second/bin/chrys', secondHome).map(item => item.pid), [201, 202])
  const uvRoot = '/tmp/uv-managed/tools/icode-tui'
  const uvRows = `${rows}\n303 1 ? python ${join(uvRoot, 'bin', 'icode')} --version`
  checkpoint.deepEqual(findActiveChrysProcesses(uvRows, 999, '/tmp/uv-managed/bin/icode', '/tmp/uv-managed', uvRoot).map(item => item.pid), [303])
})

flowTest('a process whose arguments merely mention the uv tool directory is not an active iCode session', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-decoy-process-'))
  const restoreHost = isolateHostLocations(root)
  const uvBinary = join(root, 'uv'), toolRoot = join(root, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await fakeUv(uvBinary, eventLog)
  const uvEntry = join(toolRoot, 'bin', 'icode')
  const managedRoot = join(toolRoot, 'tools', 'icode-tui')
  const rows = [
    `501 1 ? grep grep -R iCode-TUI ${join(managedRoot, 'pyvenv.cfg')}`,
    `502 1 ? tail tail -f ${uvEntry}`,
    `503 1 ? less less ${join(managedRoot, 'lib', 'python3')}`,
    `504 1 ? sh sh -c "grep -R icode ${managedRoot}"`,
  ].join('\n')
  await writeFile(join(root, 'ps'), `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(rows)})\n`, { mode: 0o755 })
  process.env.PATH = `${root}:${process.env.PATH ?? ''}`
  const observed = observedTestContext('chrys-decoy-process-test')
  try {
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: process.platform, active: false } }, async (assert: Assertions) => {
      assert.deepEqual(findActiveChrysProcesses(rows, 999, uvEntry, root, managedRoot), [], 'an argument that mentions an installation path executes nothing inside it')
      assert.equal(await defaultActiveProcesses(uvEntry, process.platform, undefined, observed.context.observe, managedRoot), false, 'the real ps fixture reports no active session')
    })
    await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
    const artifact = await packageFor(root, '2.0.0')
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
    const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
      dataDir: join(root, 'data'), binaryPath: uvEntry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, idleTimeoutMs: 400, verifyTimeoutMs: 5_000,
      nativeEnvironment: true, trace: observed.context.observe })
    try {
      const config = join(root, 'config')
      await mkdir(join(config, 'sessions', '.locks'), { recursive: true })
      runtime.adoptInstallation(uvEntry, 'uv', undefined, { config, sessionRoot: config }, '1.0.0')
      await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
        const completed = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
        assert.equal(completed.result, 'completed', completed.error)
      })
      await runtime.stop()
    } finally { await runtime.stop() }
  } finally { restoreHost(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('a python process running the uv entry is an active iCode session', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-python-entry-'))
  const uvEntry = join(root, 'uv-home', 'bin', 'icode')
  const managedRoot = join(root, 'uv-home', 'tools', 'icode-tui')
  const rows = [
    `601 1 ? python python ${uvEntry} --version`,
    `602 1 ? python3.12 python3.12 ${join(managedRoot, 'bin', 'icode')} --mcp`,
  ].join('\n')
  const observed = observedTestContext('chrys-python-entry-test')
  try {
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: process.platform, active: true } }, async (assert: Assertions) => {
      assert.deepEqual(findActiveChrysProcesses(rows, 999, uvEntry, root, managedRoot).map(item => item.pid), [601, 602], 'the interpreter runs the entry named in its argv[1]')
      assert.equal(await defaultActiveProcesses(uvEntry, process.platform, async () => ({ code: 0, output: rows }), observed.context.observe, managedRoot), true)
    })
  } finally { await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('an iCode process from another installation is not counted as this installation', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-foreign-entry-'))
  const binary = join(root, 'bin', 'icode')
  const managedRoot = join(root, 'uv-home', 'tools', 'icode-tui')
  const other = join(root, 'other-icode')
  const rows = [
    `701 1 ? icode ${join(other, 'bin', 'icode')} serve`,
    `702 1 ? python python ${join(other, 'bin', 'icode')} --version`,
    `703 1 ? icode ${binary}.bak serve`,
    `704 1 ? grep grep -R pyvenv ${managedRoot}-old/pyvenv.cfg`,
  ].join('\n')
  const observed = observedTestContext('chrys-foreign-entry-test')
  try {
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: process.platform, active: false } }, async (assert: Assertions) => {
      assert.deepEqual(findActiveChrysProcesses(rows, 999, binary, root, managedRoot), [], 'another installation and a path that merely extends this one are not this installation')
      assert.equal(await defaultActiveProcesses(binary, process.platform, async () => ({ code: 0, output: rows }), observed.context.observe, managedRoot), false)
    })
  } finally { await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('an active session in an installation path containing spaces still blocks maintenance', { category: 'business', skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-spaced-install-'))
  const restoreHost = isolateHostLocations(root)
  const installRoot = join(root, 'Teams Test', 'icode')
  const uvBinary = join(installRoot, 'uv'), toolRoot = join(installRoot, 'uv-home'), eventLog = join(root, 'uv-events.log')
  await mkdir(installRoot, { recursive: true })
  await fakeUv(uvBinary, eventLog)
  const entry = join(toolRoot, 'bin', 'icode')
  const managedRoot = join(toolRoot, 'tools', 'icode-tui')
  const rows = [
    `801 1 ? python python ${entry} --version`,
    `802 1 ? icode /bin/sh ${join(managedRoot, 'bin', 'icode')} --mcp`,
    `803 1 ? grep grep -R iCode-TUI ${join(managedRoot, 'pyvenv.cfg')}`,
    `804 1 ? sh sh -c "grep -R icode ${entry}"`,
  ].join('\n')
  const argvByPid = new Map<number, string[]>([
    [801, ['python', entry, '--version']],
    [802, ['/bin/sh', join(managedRoot, 'bin', 'icode'), '--mcp']],
    [803, ['grep', '-R', 'iCode-TUI', join(managedRoot, 'pyvenv.cfg')]],
    [804, ['sh', '-c', `grep -R icode ${entry}`]],
  ])
  const launcher = join(installRoot, 'bin', 'icode')
  await mkdir(join(installRoot, 'bin'), { recursive: true })
  await writeFile(launcher, '#!/bin/sh\nsleep 30\n')
  await chmod(launcher, 0o755)
  const session = spawn(launcher, ['--mcp'], { stdio: 'ignore', detached: true })
  const observed = observedTestContext('chrys-spaced-install-test')
  try {
    await flow.precondition('a spaced launcher path is matched whole, from the real argv and from the flattened ps line', (assert: Assertions) => {
      assert.deepEqual(findActiveChrysProcesses(rows, 999, entry, root, managedRoot, pid => argvByPid.get(pid)).map(item => item.pid), [801, 802], 'the NUL separated argv keeps a spaced entry whole')
      assert.deepEqual(findActiveChrysProcesses(rows, 999, entry, root, managedRoot, () => undefined).map(item => item.pid), [801, 802], 'without /proc the flattened ps line is matched as one anchored string')
      assert.deepEqual(findActiveChrysProcesses(`${rows}\n805 1 ? grep grep -R icode ${launcher}\n`, 999, entry, root, managedRoot, () => undefined).map(item => item.pid), [801, 802], 'grep naming the spaced launcher inspects it, it does not execute it')
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: process.platform, active: true } }, async (assert: Assertions) => {
      assert.equal(await defaultActiveProcesses(launcher, process.platform, undefined, observed.context.observe), true, 'the live session inside the spaced installation blocks maintenance')
    })
    await writeFile(join(root, 'ps'), `#!${process.execPath}
const [flag, pid] = process.argv.slice(2)
if (flag === '-p') {
  if (pid !== '801' && pid !== '802') process.exit(1)
  process.stdout.write(process.getuid() + ' Sun Dec 27 10:12:34 2026 ' + (pid === '801' ? '/usr/bin/python' : '/bin/sh'))
} else process.stdout.write(${JSON.stringify(rows)})
`, { mode: 0o755 })
    process.env.PATH = `${root}:${process.env.PATH ?? ''}`
    await runFakeUv(uvBinary, toolRoot, ['tool', 'install', 'iCode-TUI==1.0.0'])
    await flow.precondition('the flattened ps fixture also reports the spaced installation and ignores the decoys', async (assert: Assertions) => {
      assert.equal(await defaultActiveProcesses(entry, process.platform, undefined, undefined, managedRoot), true, 'an active session in the spaced installation blocks maintenance')
      assert.equal(await defaultActiveProcesses(join(root, 'Teams Test', 'absent', 'bin', 'icode'), process.platform), false, 'an unrelated spaced path is not this installation')
    })
    const artifact = await packageFor(root, '2.0.0')
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, url: 'https://archive.example/chrys.tar.gz' }] }
    const runtime = new ChrysRuntime({ gateway: { async download(_featureId, _url, destination) { await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } } },
      dataDir: join(root, 'data'), binaryPath: entry, uvBinary, uvToolRoot: toolRoot, idlePollMs: 10, idleTimeoutMs: 300, verifyTimeoutMs: 5_000,
      nativeEnvironment: true, trace: observed.context.observe })
    try {
      const config = join(installRoot, 'config'), locks = join(config, 'sessions', '.locks')
      const sessionId = '3320093d-497a-4000-8000-000000000001'
      await mkdir(locks, { recursive: true })
      await writeFile(join(locks, '3320093d497a.active.json'), JSON.stringify({ session_id: sessionId, pid: session.pid, started_at: new Date().toISOString() }))
      runtime.adoptInstallation(entry, 'uv', undefined, { config, sessionRoot: config }, '1.0.0')
      await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
        const operation = await terminal(runtime, (await runtime.start('2.0.0', { releases: [release] })).id)
        assert.equal(operation.failedStep, 'wait', operation.error)
        assert.deepEqual(operation.idleWait?.blockers.map(blocker => blocker.pid), [session.pid])
        assert.equal(operation.idleWait?.blockers[0].sessions?.[0].id, sessionId)
        assert.equal(operation.issue?.code, 'session-timeout')
      })
    } finally { await runtime.stop() }
  } finally {
    try { process.kill(-session.pid!, 'SIGKILL') } catch { session.kill('SIGKILL') }
    restoreHost()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

async function failingPublishedPackage(root: string, failure: 'broken' | 'timeout' | 'launcher') {
  const artifact = await packageFor(root, '2.0.0', 0)
  const file = join(root, 'package-2.0.0', 'chrys')
  const damage = failure === 'launcher' ? 'rm "$0" && mkdir "$0"' : ':'
  await writeFile(file, (await readFile(file, 'utf8')).replace('if [ "$1" = "--help" ]; then',
    'if [ "$1" = "--help" ]; then\n  if [ "$0" = "$ICODE_CHRYS_BINARY" ]; then ' + damage + '; exit 9; fi'))
  await execute('tar', ['-czf', artifact.archive, '-C', dirname(file), 'chrys'])
  const bytes = await readFile(artifact.archive)
  return { ...artifact, sha256: digest(bytes), size: bytes.length }
}

flowTest('iCode runtime preserves the old launcher when installation and recovery both fail', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-failed-recovery-'))
  const binary = join(root, 'chrys')
  const oldEnvironment = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_CHRYS_BINARY = binary
  const observed = observedTestContext('chrys-failed-recovery-test')
  try {
    await fakeChrys(binary, '1.0.0', 9)
    const previousBytes = await readFile(binary)
    const artifact = await failingPublishedPackage(root, 'broken')
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
    const requests: unknown[] = [], downloads: string[] = []
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    const runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
    }, dataDir: root, binaryPath: binary, idlePollMs: 1, activeProcesses: async () => false, trace: observed.context.observe })
    let recoveryPath: string | undefined
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await terminal(runtime, (await runtime.start('2.0.0')).id); recoveryPath = operation.recoveryPath
      assert.equal(operation.state, 'installing')
      assert.equal(operation.failedStep, 'verify')
      assert.deepEqual(await readFile(binary), await readFile(join(root, 'package-2.0.0', 'chrys')), 'failed recovery must not overwrite the published launcher')
      assert.match(operation.error!, /iCode startup check failed \(9\); recovery failed: iCode recovery install failed \(9\)/)
      assert.ok(operation.recoveryPath)
      assert.deepEqual(await readFile(operation.recoveryPath), previousBytes)
      assert.equal((await probeChrysVersion(operation.recoveryPath, root, { timeoutMs: 2000 })).output.trim(), '1.0.0')
      assert.equal(JSON.stringify(observed.records).includes(root), false, 'local recovery path must not enter Trace')
      assert.deepEqual(requests, [{ action: 'catalog' }]); assert.deepEqual(downloads, [url])
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      assert.equal((await runtime.status()).operation?.recoveryPath, recoveryPath)
    })
    await runtime.stop()
  } finally {
    if (oldEnvironment === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = oldEnvironment
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const failure of ['timeout', 'launcher'] as const) flowTest(`iCode recovery ${failure} failure preserves both causes and the backup`, { category: 'business',  skip: process.platform === 'win32' }, async (flow, t) => {
  const expire = holdTimeout(t, 60_001)
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-recovery-cause-'))
  const binary = join(root, 'chrys')
  const before = process.env.ICODE_CHRYS_BINARY
  let runtime: ChrysRuntime | undefined
  const observed = observedTestContext('chrys-recovery-cause-test')
  process.env.ICODE_CHRYS_BINARY = binary
  try {
    await fakeChrys(binary, '1.0.0')
    const recoveryReady = join(root, 'recovery-ready')
    if (failure === 'timeout') await writeFile(binary, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\necho $$ > '${recoveryReady}'\nwhile :; do sleep 1; done\n`)
    const oldBytes = await readFile(binary)
    const artifact = await failingPublishedPackage(root, failure)
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
    const requests: unknown[] = [], downloads: string[] = []
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
    }, dataDir: root, binaryPath: binary, activeProcesses: async () => false, idlePollMs: 1, installTimeoutMs: 60_001, trace: observed.context.observe })
    const activeRuntime = runtime
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await activeRuntime.start('2.0.0')
      if (failure === 'timeout') {
        await waitFor(() => existsSync(recoveryReady), Boolean, 'recovery installer ready')
        await expire()
      }
      const result = await terminal(activeRuntime, operation.id)
      await activeRuntime.stop()
      assert.equal(result.state, 'installing')
      assert.equal(result.failedStep, 'verify')
      assert.match(result.error!, /iCode startup check failed \(9\); recovery failed:/)
      assert.match(result.error!, failure === 'timeout' ? /command timed out: previous-chrys/ : /安装文件已变为目录/)
      if (failure === 'launcher') {
        assert.equal(result.recoveryIssue?.code, 'target-changed')
        assert.ok((await stat(binary)).isDirectory())
      }
      assert.ok(result.recoveryPath)
      assert.deepEqual(await readFile(result.recoveryPath), oldBytes)
      assert.deepEqual(requests, [{ action: 'catalog' }]); assert.deepEqual(downloads, [url])
    })
  } finally {
    expire.releaseAll()
    await runtime?.stop()
    await observed.context.fiber.dispose()
    if (before === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = before
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode reports process termination permission failures instead of silently treating them as exited', { category: 'business',  skip: process.platform === 'win32' }, async (flow, t) => {
  const expire = holdTimeout(t, 60_001)
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-termination-'))
  let killMock: ReturnType<typeof mock.method> | undefined
  let runtime: ChrysRuntime | undefined
  const observed = observedTestContext('chrys-termination-test')
  const releaseInstaller = join(root, 'release-installer')
  try {
    const binary = join(root, 'chrys')
    await fakeChrys(binary, '1.0.0')
    const artifact = await packageFor(root, '2.0.0')
    const ready = join(root, 'installer-ready')
    await writeFile(join(root, 'package-2.0.0/chrys'), `#!/bin/sh\ntouch '${ready}'\nwhile [ ! -f '${releaseInstaller}' ]; do sleep 0.02; done\n`)
    await execute('tar', ['-czf', artifact.archive, '-C', join(root, 'package-2.0.0'), 'chrys'])
    const bytes = await readFile(artifact.archive)
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact, sha256: digest(bytes), size: bytes.length }] }
    const originalKill = process.kill.bind(process)
    killMock = mock.method(process, 'kill', (pid: number, signal?: string | number) => {
      if (pid < 0 && signal === 'SIGKILL') throw Object.assign(new Error('denied'), { code: 'EPERM' })
      return originalKill(pid, signal)
    })
    const requests: unknown[] = [], downloads: string[] = []
    const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
    runtime = new ChrysRuntime({ gateway: {
      async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
      async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
    }, dataDir: root, binaryPath: binary, activeProcesses: async () => false, idlePollMs: 1, installTimeoutMs: 60_001, trace: observed.context.observe })
    const activeRuntime = runtime
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const operation = await activeRuntime.start('2.0.0')
      await waitFor(() => existsSync(ready), Boolean, 'installer ready for termination')
      await expire()
      await writeFile(releaseInstaller, '')
      const result = await terminal(activeRuntime, operation.id)
      await activeRuntime.stop()
      assert.equal(result.result, 'failed')
      assert.equal(result.installationEffect, 'unchanged')
      assert.match(result.error!, /process termination failed \(EPERM\)/)
      assert.deepEqual(requests, [{ action: 'catalog' }]); assert.deepEqual(downloads, [url])
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      assert.equal((await activeRuntime.status()).version, '1.0.0')
    })
  } finally {
    killMock?.mock.restore()
    expire.releaseAll()
    await writeFile(releaseInstaller, '')
    await runtime?.stop()
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Windows process detection fails closed', { category: 'business' }, async flow => {
  const observed = observedTestContext('chrys-process-detect-test')
  const detect = (code: number, output: string, calls: Array<[string, string[]]>) => defaultActiveProcesses('C:\\chrys.exe', 'win32', async (command, args) => {
    calls.push([command, args]); return { code, output }
  }, observed.context.observe)
  try {
    const process = { pid: 1234, parentPid: 1, executable: 'chrys.exe', executablePath: 'C:\\chrys.exe', userId: 'fixture-user', createdAt: 'fixture-created', installationEntry: resolve('C:\\chrys.exe'), reason: 'launcher', canTerminate: false, protectedReason: 'fixture does not grant termination' }
    for (const [output, active] of [['[]', false], [JSON.stringify([process]), true]] as const) {
      const calls: Array<[string, string[]]> = []
      await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: 'win32', active } }, async (assert: Assertions) => {
        assert.equal(await detect(0, output, calls), active)
        assert.equal(calls[0][0], 'powershell.exe')
        assert.match(calls[0][1].at(-1)!, /\$ErrorActionPreference='Stop'/)
      })
    }
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.process.detected', attributes: { platform: 'win32', active: true } }, async (assert: Assertions) => {
      const expected = [process, { ...process, pid: 5678, executable: 'python.exe', reason: 'descendant' }]
      const blockers = await defaultProcessBlockers('C:\\chrys.exe', 'win32', async () => ({ code: 0, output: JSON.stringify(expected) }), observed.context.observe)
      assert.deepEqual(blockers, expected)
    })
    for (const output of ['malformed-line', JSON.stringify([{ ...process, canTerminate: undefined }])]) {
      await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => { await assert.rejects(detect(0, output, [])) })
    }
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => { await assert.rejects(detect(1, '', []), /进程检测失败/) })
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => { await assert.rejects(defaultActiveProcesses('C:\\chrys.exe', 'win32', async () => { throw new Error('probe timeout') }, observed.context.observe), /probe timeout/) })
    await observedOperation(flow, () => observed.records, { name: 'chrys.process.detect', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => { await assert.rejects(defaultActiveProcesses('/test/chrys', 'linux', async () => ({ code: 1, output: '' }), observed.context.observe), /process detection failed/) })
  } finally { await observed.context.fiber.dispose() }
})

caseTest('idle wait displays at most 64 bounded blockers and restart discards stale processes', {
  category: 'unit',
  reason: 'Verifies >64 blockers and oversized executable names are bounded before persisting idleWait so ChrysRuntime.initialize() never rejects saved history on restart.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-idle-blockers-limit-'))
  try {
    const rawBlockers = Array.from({ length: MAX_IDLE_WAIT_BLOCKERS + 5 }, (_, index) => ({
      pid: 1000 + index,
      executable: index === 0 ? `${'a'.repeat(MAX_BLOCKER_EXECUTABLE_LENGTH + 40)}.exe` : `icode-${index}.exe`,
      reason: 'launcher' as const,
    }))
    const bounded = boundIdleWaitBlockers(rawBlockers)
    checkpoint.equal(bounded.length, MAX_IDLE_WAIT_BLOCKERS)
    checkpoint.equal(bounded[0].executable.length, MAX_BLOCKER_EXECUTABLE_LENGTH)
    const historyDir = join(root, 'operations')
    await mkdir(historyDir, { recursive: true })
    const operationId = '11111111-1111-4111-8111-111111111111'
    const now = new Date().toISOString()
    const history = new Map()
    await saveOperationHistory(join(historyDir, 'upgrade.json'), history, {
      id: operationId,
      toVersion: '2.0.0',
      state: 'preparing', step: 'wait',
      startedAt: now,
      updatedAt: now,
      idleWait: { owner: root, startedAt: now, checkedAt: now, deadline: now, blockers: bounded },
    })
    const runtime = new ChrysRuntime({
      gateway: { async download() { throw new Error('unused') } },
      dataDir: root,
    })
    await runtime.initialize()
    const restored = runtime.getOperation(operationId)
    checkpoint.equal(restored.result, 'failed')
    checkpoint.equal(restored.step, undefined)
    checkpoint.equal(restored.installationEffect, 'unchanged')
    checkpoint.equal(restored.idleWait, undefined)
    await runtime.stop()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('process detection failure prevents installation on unknown state', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const detect = (code: number, output: string) => defaultActiveProcesses('C:\\chrys.exe', 'win32', async () => ({ code, output }))
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-unknown-process-'))
  const observed = observedTestContext('chrys-process-test')
  try {
    const binary = join(root, 'chrys')
    await fakeChrys(binary, '1.0.0')
    const before = await readFile(binary)
    const artifact = await packageFor(root, '2.0.0')
    const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
      const runtime = new ChrysRuntime({ gateway: {
        async call(_featureId, input) { assert.deepEqual(input, { action: 'catalog' }); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
        async download(_featureId, artifactUrl, destination) { assert.equal(artifactUrl, url); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
      }, dataDir: root, binaryPath: binary, activeProcesses: () => detect(1, ''), trace: observed.context.observe })
      const started = await runtime.start('2.0.0')
      const operation = await terminal(runtime, started.id)
      assert.equal(operation.result, 'failed')
      assert.equal(operation.failedStep, 'wait')
      assert.match(operation.error!, /iCode 进程检测失败 \(1\)/)
      assert.deepEqual(await readFile(binary), before)
      await runtime.stop()
    })
  } finally { await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})


flowTest('iCode intent writes precede work and committed history survives restart without being discarded', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-history-'))
  let calls = 0
  const observed = observedTestContext('chrys-history-test')
  const options = { dataDir: root, binaryPath: join(root, 'missing'), gateway: { async call() { calls++; throw new Error('catalog offline') }, async download() { throw new Error('unexpected download') } }, trace: observed.context.observe }
  const runtime = new ChrysRuntime(options)
  const file = join(root, 'operations', 'upgrade.json')
  try {
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.initialize', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.history.restored', attributes: { operations: 0 } }, async (assert: Assertions) => { await runtime.initialize(); assert.equal(calls, 0) })
    await mkdir(`${file}.tmp`)
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.start', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(runtime.start('1.0.0'), /persistence failed/)
      assert.equal(calls, 0)
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).records, [])
    })
    await rm(`${file}.tmp`, { recursive: true })
    let started!: ChrysUpgradeOperation
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.start', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.intent.saved', attributes: { toVersion: '1.0.0', state: 'preparing' } }, async (assert: Assertions) => {
      started = await runtime.start('1.0.0')
      assert.equal(JSON.parse(await readFile(file, 'utf8')).records[0].id, started.id)
    })
    await terminal(runtime, started.id)
    await runtime.stop()
    const result = runtime.getOperation(started.id)!
    const restored = new ChrysRuntime(options)
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.initialize', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.history.restored', attributes: { operations: 1 } }, async (assert: Assertions) => {
      await restored.initialize()
      assert.deepEqual(restored.getOperation(result.id), JSON.parse(JSON.stringify(result)))
      assert.equal(calls, 1, 'restoring history does not execute work')
    })
    await restored.stop()
    const valid = await readFile(file, 'utf8')
    await writeFile(file, '{broken')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.initialize', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(new ChrysRuntime(options).initialize(), /JSON|Expected/)
      assert.equal(await readFile(file, 'utf8'), '{broken')
    })
    await rm(file)
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.initialize', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => { await assert.rejects(new ChrysRuntime(options).initialize(), /history is missing/) })
    await writeFile(file, valid)
  } finally { await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('successful installation followed by result write failure stays unknown and never triggers another installer', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-result-write-'))
  const binary = join(root, 'chrys'), file = join(root, 'operations', 'upgrade.json'), counter = join(root, 'installs')
  await fakeChrys(binary, '1.0.0')
  const artifact = await packageFor(root, '2.0.0')
  const installer = join(root, 'package-2.0.0', 'chrys')
  await writeFile(installer, (await readFile(installer, 'utf8')).replace('  exit 0\nfi', `  echo installed >> "${counter}"\n  mkdir "${file}.tmp"\n  exit 0\nfi`))
  await execute('tar', ['-czf', artifact.archive, '-C', join(root, 'package-2.0.0'), 'chrys'])
  const bytes = await readFile(artifact.archive)
  artifact.sha256 = digest(bytes); artifact.size = bytes.length
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
  const prior = process.env.ICODE_CHRYS_BINARY
  process.env.ICODE_CHRYS_BINARY = binary
  const observed = observedTestContext('chrys-result-write-test')
  const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
  const requests: unknown[] = [], downloads: string[] = []
  const gatewayForTest: FeatureGateway = {
    async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
    async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(artifact.archive, destination); return { size: (await readFile(destination)).length } },
  }
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: binary, gateway: gatewayForTest, activeProcesses: async () => false, idlePollMs: 1, trace: observed.context.observe })
  try {
    let started!: ChrysUpgradeOperation
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.start', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.intent.saved' }, async (assert: Assertions) => { started = await runtime.start('2.0.0'); assert.equal(started.step, 'prepare') })
    const unknown = await waitFor(() => runtime.getOperation(started.id), result => result.state === 'installing' && !result.step, 'result write becomes unknown')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      assert.equal((await runtime.status()).version, '2.0.0')
      assert.equal(unknown.failedStep, 'install')
      assert.ok(unknown.recoveryPath && existsSync(unknown.recoveryPath), 'unknown completion retains the backup')
      assert.equal((await readFile(counter, 'utf8')).trim(), 'installed')
      assert.equal(JSON.parse(await readFile(file, 'utf8')).records[0].artifact.sha256, artifact.sha256)
      assert.deepEqual(requests, [{ action: 'catalog' }]); assert.deepEqual(downloads, [url])
    })
    await runtime.stop()
    await rm(`${file}.tmp`, { recursive: true })
    const restored = new ChrysRuntime({ dataDir: root, binaryPath: binary, gateway: gatewayForTest, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      const status = await restored.status()
      assert.equal(status.version, '2.0.0')
      assert.equal(status.operation?.state, 'installing', 'matching version alone cannot prove the interrupted operation')
    })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.start', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(restored.start('2.0.0'), /awaiting confirmation/)
      assert.equal((await readFile(counter, 'utf8')).trim(), 'installed')
    })
    await restored.stop()
    const interruptedRecovery = JSON.parse(await readFile(file, 'utf8'))
    interruptedRecovery.records[0].failedStep = 'restore'
    interruptedRecovery.records[0].error = 'install command exited 7'
    await writeFile(file, JSON.stringify(interruptedRecovery))
    const recovery = new ChrysRuntime({ dataDir: root, binaryPath: binary, gateway: gatewayForTest, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.initialize', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.history.restored' }, async (assert: Assertions) => {
      await recovery.initialize()
      assert.match(recovery.getOperation(started.id).error!, /install command exited 7/)
      assert.equal(recovery.getOperation(started.id).failedStep, 'restore')
    })
    await recovery.stop()
  } finally {
    await runtime.stop()
    if (prior === undefined) delete process.env.ICODE_CHRYS_BINARY; else process.env.ICODE_CHRYS_BINARY = prior
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('a killed iCode executor restores an unfinished intent without inferring success from the installed version', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-killed-'))
  const binary = join(root, 'chrys'), marker = join(root, 'catalog-wait'), script = join(root, 'executor.mjs')
  await fakeChrys(binary, '2.0.0')
  const runtimeUrl = new URL('../../../domain/agent-adapter-icode/src/client/runtime.ts', import.meta.url).href
  await writeFile(script, `import {ChrysRuntime} from ${JSON.stringify(runtimeUrl)};
import {writeFile} from 'node:fs/promises';
setInterval(()=>{},1000);
const runtime=new ChrysRuntime({dataDir:${JSON.stringify(root)},binaryPath:${JSON.stringify(binary)},gateway:{async call(){await writeFile(${JSON.stringify(marker)},'waiting');await new Promise(()=>{});},async download(){throw new Error('unexpected download')}}});
await runtime.start('2.0.0', undefined, { repair: true });`)
  const child = spawn(process.execPath, ['--import', 'tsx', script], { stdio: ['ignore', 'ignore', 'pipe'] })
  const observed = observedTestContext('chrys-killed-recovery-test')
  let errors = ''
  child.stderr.on('data', chunk => { errors += chunk })
  const exited = new Promise<void>((resolve, reject) => { child.once('exit', () => resolve()); child.once('error', reject) })
  try {
    await waitFor(() => existsSync(marker) || child.exitCode !== null, Boolean, 'executor reaches catalog wait')
    await flow.precondition('the executor persisted its intent and reached catalog work before being killed', (assert: Assertions) => { assert.ok(existsSync(marker), errors) })
    const file = join(root, 'operations', 'upgrade.json')
    const before = await readFile(file, 'utf8')
    child.kill('SIGKILL')
    await exited
    let calls = 0
    const restored = new ChrysRuntime({ dataDir: root, binaryPath: binary, gateway: { async call() { calls++; throw new Error('must not replay') }, async download() { throw new Error('must not download') } }, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      const status = await restored.status()
      assert.equal(status.version, '2.0.0')
      assert.equal(status.operation?.result, 'failed')
      assert.equal(status.operation?.step, undefined)
      assert.equal(status.operation?.installationEffect, 'unchanged')
      assert.equal(status.operation?.id, JSON.parse(before).records[0].id)
      const snapshot = await restored.operationSnapshot()
      assert.equal(snapshot.active, false)
      assert.equal(snapshot.actions.retry, true)
      assert.equal(snapshot.actions.abandon, true)
      assert.equal(snapshot.actions.reconcile, false)
      assert.equal(JSON.parse(await readFile(file, 'utf8')).records[0].result, 'failed')
      assert.equal(JSON.parse(before).records[0].state, 'preparing')
    })
    await restored.stop()
  } finally { child.kill('SIGKILL'); await exited; await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})


caseTest('optional iCode observers cannot change installation results, repeat work or hold shutdown', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.',  skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-observe-'))
  const prior = process.env.ICODE_CHRYS_BINARY
  const artifact = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...artifact }] }
  let live: ChrysRuntime | undefined
  try {
    for (const mode of ['off', 'normal', 'before', 'after', 'late', 'repeated', 'hanging', 'events-throw', 'events-hang']) {
      const directory = join(root, mode), binary = join(directory, 'chrys')
      await mkdir(directory)
      await fakeChrys(binary, '1.0.0')
      process.env.ICODE_CHRYS_BINARY = binary
      let traceCalls = 0, downloads = 0, committedResults = 0
      const trace: ConstructorParameters<typeof ChrysRuntime>[0]['trace'] = mode === 'off' ? undefined : {
        async run(_name, _attributes, callback) {
          traceCalls++
          if (mode === 'before') throw new Error('observer refused')
          if (mode === 'hanging') return new Promise<never>(() => {})
          if (mode === 'late') await new Promise(resolve => setTimeout(resolve, 20))
          const scope = {
            event() { if (mode === 'events-throw') throw new Error('event rejected'); if (mode === 'events-hang') return new Promise<void>(() => {}) },
            result(fields: Record<string, unknown>) {
              if (mode === 'events-throw') return Promise.reject(new Error('result rejected'))
              if (mode === 'events-hang') return new Promise<void>(() => {})
              if (mode === 'normal' && fields.outcome === 'completed') {
                const history = JSON.parse(fs.readFileSync(join(directory, 'operations', 'upgrade.json'), 'utf8'))
                if (history.records.at(-1)?.result === 'completed') committedResults++
              }
            },
          }
          const first = callback(scope)
          if (mode === 'repeated') checkpoint.equal(callback(scope), first, 'duplicate callback receives the same work promise')
          const result = await first
          if (mode === 'after') throw new Error('observer failed after business')
          return result
        },
      }
      const source = gateway(release, artifact.archive)
      live = new ChrysRuntime({ dataDir: directory, binaryPath: binary, trace, idlePollMs: 1, activeProcesses: async () => false,
        gateway: { call: source.call.bind(source), download: async (feature,url,destination,signal) => { downloads++; return source.download(feature,url,destination,signal) } } })
      const result = await terminal(live, (await live.start('2.0.0')).id)
      checkpoint.equal(result.result, 'completed', mode)
      checkpoint.equal(result.actualVersion, '2.0.0', mode)
      checkpoint.equal(result.error, undefined, mode)
      checkpoint.equal(downloads, 1, `${mode}: installation executes once`)
      await new Promise(resolve => setImmediate(resolve))
      if (['hanging', 'events-hang'].includes(mode)) {
        checkpoint.equal((await terminal(live, (await live.start('2.0.0', undefined, { repair: true })).id)).result, 'completed')
        checkpoint.equal(downloads, 2)
        checkpoint.equal(traceCalls, mode === 'hanging' ? 10 : 11, 'each production boundary is attempted once without repeating business work')
        const ordinary = await terminal(live, (await live.start('2.0.0')).id)
        checkpoint.equal(ordinary.result, 'completed')
        checkpoint.equal(ordinary.artifact, undefined)
        checkpoint.equal(downloads, 2, 'a normal same-version request does not rebuild, even with blocked observers')
      }
      await live.stop()
      await new Promise(resolve => setImmediate(resolve))
      const health = (await live.status()).observation!
      checkpoint.ok(health.inFlight <= 1 && health.pending <= 4)
      if (['before', 'after', 'events-throw'].includes(mode)) checkpoint.ok(health.failed > 0, mode)
      if (['hanging', 'late', 'repeated', 'events-hang'].includes(mode)) checkpoint.ok(health.dropped > 0, mode)
      if (['off', 'normal'].includes(mode)) checkpoint.equal(health.failed + health.dropped, 0, mode)
      if (mode === 'hanging') checkpoint.equal(health.inFlight, 1)
      if (mode === 'events-hang') checkpoint.equal(health.pending, 4)
      const saved = JSON.parse(await readFile(join(directory, 'operations', 'upgrade.json'), 'utf8')).records
      if (mode === 'normal') checkpoint.equal(committedResults, saved.length)
      checkpoint.ok(saved.every((operation: any) => operation.result === 'completed' && operation.actualVersion === '2.0.0' && operation.error === undefined))
      live = undefined
    }
  } finally {
    await live?.stop()
    if (prior === undefined) delete process.env.ICODE_CHRYS_BINARY; else process.env.ICODE_CHRYS_BINARY = prior
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('a new iCode request waits for terminal cleanup and rechecks shutdown before persisting intent', { category: 'business' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-cleanup-'))
  let release!: () => void
  const cleanup = new Promise<void>(resolve => { release = resolve })
  const observed = observedTestContext('chrys-cleanup-test')
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: join(root, 'missing'), gateway: { async call() { throw new Error('catalog offline') }, async download() { throw new Error('not called') } }, trace: observed.context.observe })
  const execute = (runtime as any).execute.bind(runtime)
  let cleaning = false
  t.mock.method(runtime as any, 'execute', async (...args: unknown[]) => { await execute(...args); cleaning = true; await cleanup })
  try {
    await runtime.start('2.0.0')
    await waitFor(() => cleaning, Boolean, 'cleanup started')
    let settled = false
    const next = runtime.start('2.0.0').then(() => { settled = true; return undefined }, error => { settled = true; return error })
    await new Promise(resolve => setImmediate(resolve))
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.stop', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.runtime.stopped' }, async (assert: Assertions) => {
      const snapshot = await runtime.operationSnapshot()
      assert.equal(snapshot.actions.cancel, false)
      await assert.rejects(runtime.controlOperation({ action: 'operation-cancel', operationId: snapshot.operation!.id, requestId: randomUUID() }), /不能执行/)
      assert.equal(settled, false, 'terminal result does not mean owned cleanup is finished')
      assert.equal(JSON.parse(await readFile(join(root, 'operations', 'upgrade.json'), 'utf8')).records.length, 1)
      const stopping = runtime.stop()
      release()
      assert.match((await next).message, /stopping/)
      await stopping
      assert.equal(runtime.getOperation(snapshot.operation!.id).result, 'failed')
      assert.match(runtime.getOperation(snapshot.operation!.id).error!, /catalog offline/)
      assert.equal(JSON.parse(await readFile(join(root, 'operations', 'upgrade.json'), 'utf8')).records.length, 1, 'waiting request rechecks stop without persisting another intent')
    })
  } finally { release(); await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})


for (const cooperative of [true, false]) flowTest(`iCode stop cancels preparation with a ${cooperative ? 'cooperative' : 'late'} download and never advances to installation`, { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-stop-download-'))
  let downloadStarted = false
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let signal: AbortSignal | undefined
  const observed = observedTestContext('chrys-stop-download-test')
  const metadata = { fileName: 'probe.tar.gz', sha256: 'a'.repeat(64), size: 1 }
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: join(root, 'missing'), gateway: {
    async download(_feature, _artifact, _destination, abort) {
      signal = abort
      downloadStarted = true
      if (cooperative) await new Promise<void>((_resolve, reject) => {
        if (abort?.aborted) reject(abort.reason)
        else abort?.addEventListener('abort', () => reject(abort.reason), { once: true })
      })
      else await held
      return metadata
    },
  }, trace: observed.context.observe })
  try {
    const operation = await runtime.start('1.0.0', { releases: [{ version: '1.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `1.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...metadata, url: 'https://archive.example/artifact' }] }] })
    await waitFor(() => downloadStarted, Boolean, 'download started')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.stop', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.runtime.stopped' }, async (assert: Assertions) => {
      let stopped = false
      const stopping = runtime.stop().then(() => { stopped = true })
      assert.ok(signal, 'download must receive the runtime cancellation signal')
      assert.equal(signal?.aborted, true)
      if (!cooperative) {
        await new Promise(resolve => setTimeout(resolve, 50))
        assert.equal(stopped, false, 'stop must retain ownership until the actual download ends')
        assert.equal(runtime.getOperation(operation.id).step, 'download')
        release()
      }
      await stopping
      const result = runtime.getOperation(operation.id)
      assert.equal(result.result, 'failed')
      assert.equal(result.failedStep, 'download')
      assert.match(result.error!, /iCode runtime stopped/)
    })
    const restored = new ChrysRuntime({ dataDir: root, binaryPath: join(root, 'missing'), gateway: { async download() { throw new Error('must not replay') } }, trace: observed.context.observe })
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read' }, async (assert: Assertions) => {
      await restored.status()
      assert.equal(restored.getOperation(operation.id).result, 'failed')
    })
    await restored.stop()
  } finally { release(); await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('iCode stop interrupts idle polling before backup or installer execution', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-stop-idle-'))
  const binary = join(root, 'chrys')
  await fakeChrys(binary, '1.0.0')
  const before = await readFile(binary)
  const archive = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...archive }] }
  let polling = false
  let catalogCalls = 0, downloads = 0
  const observed = observedTestContext('chrys-stop-idle-test')
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: binary, gateway: {
    async call() { catalogCalls++; return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url: 'https://archive.example/artifact' })) }] } },
    async download(_featureId, _artifactUrl, destination) { downloads++; await copyFile(archive.archive, destination); return { size: (await readFile(destination)).length } },
  }, idlePollMs: 5_000,
    activeProcesses: async () => { polling = true; return true },
    trace: observed.context.observe,
  })
  try {
    const operation = await runtime.start('2.0.0')
    await waitFor(() => polling, Boolean, 'idle polling started')
    await new Promise(resolve => setImmediate(resolve))
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.stop', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.runtime.stopped' }, async (assert: Assertions) => {
      const start = performance.now()
      await runtime.stop()
      assert.ok(performance.now() - start < 2_000, 'stop must cancel the pending poll timer')
      const result = runtime.getOperation(operation.id)
      assert.equal(result.result, 'failed')
      assert.equal(result.failedStep, 'wait')
      assert.equal(result.recoveryPath, undefined)
      assert.deepEqual(await readFile(binary), before)
      assert.equal(catalogCalls, 1)
      assert.equal(downloads, 1)
    })
  } finally { await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('iCode cancellation before installer start preserves the saved backup when cancellation result persistence fails', { category: 'business',  skip: process.platform === 'win32' }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-stop-save-'))
  const binary = join(root, 'chrys')
  await fakeChrys(binary, '1.0.0')
  const before = await readFile(binary)
  const archive = await packageFor(root, '2.0.0')
  const release: ChrysRelease = { version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...archive }] }
  const observed = observedTestContext('chrys-stop-save-test')
  const url = 'https://archive.example/releases/chrys.tar.gz?expires=1&md5=test'
  const requests: unknown[] = [], downloads: string[] = []
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: binary, gateway: {
    async call(_featureId, input) { requests.push(input); return { releases: [{ ...release, artifacts: release.artifacts.map(item => ({ ...item, url })) }] } },
    async download(_featureId, artifactUrl, destination) { downloads.push(artifactUrl); await copyFile(archive.archive, destination); return { size: (await readFile(destination)).length } },
  }, idlePollMs: 1, activeProcesses: async () => false, trace: observed.context.observe })
  const phase = (runtime as any).installing.bind(runtime)
  let stopping: Promise<void> | undefined
  t.mock.method(runtime as any, 'installing', async (...args: unknown[]) => {
    await phase(...args)
    if (args[1] === 'install') {
      await mkdir(join(root, 'operations/upgrade.json.tmp'))
      stopping = runtime.stop()
    }
  })
  try {
    const stopTrace = flow.operation({ name: 'chrys.runtime.stop', componentId: 'agent-adapter-icode', terminal: 'ok', read: () => observed.records,
      operationId: () => observed.records.find(record => record.kind === 'span' && record.name === 'chrys.runtime.stop')?.operationId,
      checkpoints: { stopped: { event: 'chrys.runtime.stopped' } } })
    await stopTrace.checkpoint('stopped', async (assert: Assertions) => {
      const operation = await runtime.start('2.0.0')
      await waitFor(() => Boolean(stopping), Boolean, 'stop before installer execution')
      await stopping
      const result = runtime.getOperation(operation.id)
      assert.equal(result.state, 'installing')
      assert.equal(result.failedStep, 'install')
      assert.ok(result.recoveryPath)
      assert.deepEqual(await readFile(result.recoveryPath!), before)
      assert.deepEqual(await readFile(binary), before)
      assert.equal(JSON.parse(await readFile(join(root, 'operations/upgrade.json'), 'utf8')).records[0].recoveryPath, result.recoveryPath)
      assert.deepEqual(requests, [{ action: 'catalog' }]); assert.deepEqual(downloads, [url])
    })
  } finally { await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})


for (const outcome of ['completed', 'rolled-back', 'failed'] as const) caseTest(`Retired iCode manual ${outcome} request cannot mutate history or execute installation`, { category: 'unit', reason: 'The retired protocol is rejected before any installer or persistence effect; system inspection replaces operator-declared outcomes.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-retired-confirm-'))
  const runtime = new ChrysRuntime({ dataDir: root, gateway: { async download() { throw new Error('unexpected download') } } })
  try {
    await assert.rejects(runtime.confirmOperation({ action: 'confirm-operation', operationId: randomUUID(), expectedUpdatedAt: new Date().toISOString(), outcome, evidence: 'reviewed', acknowledged: true }), /人工确认安装结果已停用/)
    assert.equal(existsSync(join(root, 'operations')), false)
  } finally { await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

flowTest('managed iCode initialization keeps Python runtime and user paths under its explicit root', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const { initializeChrysEngine, chrysEnvironment } = await import('../../../domain/agent-adapter-icode/src/client/runtime.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-root-'))
  const observed = observedTestContext('chrys-engine-initialize-test')
  try {
    const installer = join(root, 'launcher')
    const managed = join(root, 'custom root', 'chrys')
    await writeFile(installer, `#!/bin/sh
[ "$1" = --help ] || exit 81
for directory in "$HOME" "$LOCALAPPDATA" "$APPDATA" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"; do
  [ -d "$directory" ] || exit 82
done
printf '%s\\n' "$PYAPP_INSTALL_DIR_CHRYS" "$HOME" "$LOCALAPPDATA" "$XDG_CONFIG_HOME" > "$HOME/received-env"
`)
    await chmod(installer, 0o755)
    await observedOperation(flow, () => observed.records, { name: 'chrys.engine.initialize', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.engine.initialized', attributes: { code: 0 } }, async (assert: Assertions) => {
      const result = await initializeChrysEngine(installer, managed, { cwd: root, timeoutMs: 2000, logFile: join(root, 'install.log'), trace: observed.context.observe })
      assert.equal(result.code, 0)
      const paths = (await readFile(join(managed, 'home', 'received-env'), 'utf8')).trim().split('\n')
      assert.deepEqual(paths, [join(managed, 'runtime'), join(managed, 'home'), join(managed, 'home', 'AppData', 'Local'), join(managed, 'config')])
      assert.equal(chrysEnvironment(managed).PYAPP_INSTALL_DIR_CHRYS, join(managed, 'runtime'))
      assert.throws(() => chrysEnvironment('relative'), /must be absolute/)
    })
    const damaged = join(root, 'damaged')
    await mkdir(join(damaged, 'home', 'AppData'), { recursive: true })
    await writeFile(join(damaged, 'home', 'AppData', 'Local'), 'not a directory')
    await observedOperation(flow, () => observed.records, { name: 'chrys.engine.initialize', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(initializeChrysEngine(installer, damaged, { cwd: root, timeoutMs: 2000, logFile: join(root, 'damaged.log'), trace: observed.context.observe }), { code: 'EEXIST' })
      await assert.rejects(readFile(join(damaged, 'home', 'received-env')), { code: 'ENOENT' })
    })
  } finally { await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})


flowTest('iCode archive rejects symbolic and hard links before creating any extraction output', { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-archive-types-'))
  const observed = observedTestContext('chrys-archive-types-test')
  try {
    const source = join(root, 'source'), outside = join(root, 'outside'), output = join(root, 'extract'), archive = join(root, 'engine.tar')
    await mkdir(source)
    await writeFile(outside, 'original outside data')
    await writeFile(join(source, 'chrys'), '#!/bin/sh\nexit 0\n')
    for (const kind of ['symbolic', 'hard']) {
      if (kind === 'symbolic') await symlink(outside, join(source, 'linked'))
      else await link(join(source, 'chrys'), join(source, 'linked'))
      await execute('tar', ['-cf', archive, '-C', source, 'chrys', 'linked'])
      await observedOperation(flow, () => observed.records, { name: 'chrys.archive.extract', componentId: 'agent-adapter-icode', terminal: 'error' }, async (assert: Assertions) => {
        await assert.rejects(extractInstaller(archive, output, process.platform, join(root, 'extract.log'), undefined, observed.context.observe), /link or special file/)
        await assert.rejects(stat(output), { code: 'ENOENT' })
        assert.equal(await readFile(outside, 'utf8'), 'original outside data')
      })
      await rm(join(source, 'linked'))
    }
    await execute('tar', ['-cf', archive, '-C', source, 'chrys'])
    await observedOperation(flow, () => observed.records, { name: 'chrys.archive.extract', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.archive.extracted', attributes: { platform: process.platform } }, async (assert: Assertions) => {
      assert.equal(await extractInstaller(archive, output, process.platform, join(root, 'extract.log'), undefined, observed.context.observe), join(output, 'chrys'))
    })
  } finally { await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

if (process.platform !== 'win32') flowTest('iCode extracts compressed digest-named archives under Unicode paths', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-compression-'))
  const observed = observedTestContext('chrys-unicode-archive-test')
  try {
    const source = join(root, '归档 source')
    await mkdir(source)
    await writeFile(join(source, 'chrys'), '#!/bin/sh\nexit 0\n')
    for (const compression of ['z', 'j', '']) {
      const archive = join(source, `${compression || 'plain'}-${'a'.repeat(64)}`)
      await execute('tar', [`-c${compression}f`, archive, '-C', source, 'chrys'])
      const output = join(root, `解压 ${compression || 'plain'}`)
      await observedOperation(flow, () => observed.records, { name: 'chrys.archive.extract', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.archive.extracted', attributes: { platform: process.platform } }, async (assert: Assertions) => {
        const launcher = await extractInstaller(archive, output, process.platform, join(root, 'extract.log'), undefined, observed.context.observe)
        assert.equal(await readFile(launcher, 'utf8'), '#!/bin/sh\nexit 0\n')
      })
    }
  } finally { await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Terminal discovery and preference reject unavailable or malformed choices', { category: 'unit', reason: 'Isolated filesystem verifies terminal discovery, strict preferences and launch arguments without launching applications.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-terminal-'))
  try {
    await mkdir(join(root, 'Ghostty.app'))
    assert.deepEqual(await macTerminals([root]), [{ id: 'ghostty', name: 'Ghostty', path: join(root, 'Ghostty.app') }])
    assert.equal(await terminalPreference(root), 'terminal')
    await writeFile(join(root, 'terminal-preference.json'), JSON.stringify({ terminal: 'ghostty' }))
    assert.equal(await terminalPreference(root), 'ghostty')
    const script = "/tmp/quoted ' path.command"
    const launch = macTerminalLaunch({ id: 'ghostty', path: join(root, 'Ghostty.app') }, script, root)
    assert.equal(launch[0], '-e')
    assert.match(launch[1], /new tab in front window with configuration cfg/)
    assert.match(launch[1], /else\n  set agentWindow to new window with configuration cfg/)
    assert.match(launch[1], /select tab agentTab/)
    assert.ok(launch[1].includes(`set initial working directory of cfg to ${JSON.stringify(root)}`))
    assert.ok(launch[1].includes("quoted '\\\\'' path.command"))
    await writeFile(join(root, 'terminal-preference.json'), '{broken')
    await assert.rejects(terminalPreference(root))
    assert.throws(() => macTerminalLaunch({ id: 'unknown', path: root }, script), /Unsupported/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('terminal opener failure is reported without launching another terminal', { category: 'unit', reason: 'The shared launcher runs a controlled failing opener process and verifies its real exit without opening desktop applications.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-terminal-launch-'))
  let calls = 0
  try {
    const binary = join(root, "agent ' executable")
    await writeFile(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    const available = [{ id: 'terminal', name: 'Terminal', path: '/Applications/Utilities/Terminal.app' }, { id: 'ghostty', name: 'Ghostty', path: '/Applications/Ghostty.app' }]
    for (const terminal of available.map(item => item.id)) {
      await assert.rejects(launchCliTerminal({ entry: binary, cwd: root, dataDir: root, platform: 'darwin', terminal,environment:{ICODE_PI_SCRIPT:'new script'},unsetEnvironment:['ICODE_PI_COMMAND'],
        macTerminals: async () => available,
        spawn: ((command: string, args: string[], options: any) => {
          calls++
          assert.equal(command, '/usr/bin/osascript')
          assert.equal(args[0], '-e')
          if (terminal === 'ghostty') assert.match(args[1], /new tab in front window/)
          return spawn(process.execPath, ['-e', 'process.exit(17)'], options)
        }) as typeof spawn,
      }), /Terminal launch failed \(exit 17\)/)
    }
    assert.equal(calls, available.length)
    const scripts = await readdir(join(root, 'launch'))
    assert.match(await readFile(join(root, 'launch', scripts[0]), 'utf8'), /unset NO_COLOR FORCE_COLOR CLICOLOR CLICOLOR_FORCE/)
    assert.match(await readFile(join(root, 'launch', scripts[0]), 'utf8'), /unset ICODE_PI_COMMAND\nexport ICODE_PI_SCRIPT='new script'/)
    await assert.rejects(launchCliTerminal({entry:binary,cwd:root,dataDir:root,unsetEnvironment:['BAD;exit']}),/Invalid Agent environment/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Desktop terminal plans preserve quoted commands and isolate Terminal targets', { category: 'unit', reason: 'Validates one-command fresh Terminal allocation without a shell-startup idle race, actual quoted script execution, and Windows encoded commands without controlling desktop applications.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-terminal-plans-'))
  try {
    const script = join(root, "agent ' \" ; file.command")
    const iterm = macTerminalLaunch({ id: 'iterm2', path: '/Applications/iTerm.app' }, script, root)[1]
    assert.match(iterm, /create tab with default profile command/)
    assert.match(iterm, /create window with default profile command/)
    assert.ok(!iterm.includes('write text'))
    const terminal = macTerminalLaunch({ id: 'terminal', path: '/System/Applications/Utilities/Terminal.app' }, script, root)[1]
    assert.equal((terminal.match(/do script/g) ?? []).length, 1, 'fresh allocation and dispatch must be one command, with no idle window in between')
    const dispatch = /^do script ("(?:\\.|[^"\\])*")$/m.exec(terminal)
    assert.ok(dispatch, 'the command has no pre-existing Terminal target')
    assert.equal(typeof JSON.parse(dispatch[1]), 'string', 'AppleScript preserves the quoted shell command on every host')
    if (process.platform !== 'win32') {
      await writeFile(script, "#!/bin/sh\nprintf '%s' 'terminal-command-executed'\n", { mode: 0o700 })
      assert.equal((await execute('/bin/sh', ['-c', JSON.parse(dispatch[1])])).stdout, 'terminal-command-executed')
    }
    assert.ok(terminal.indexOf('do script') < terminal.indexOf('activate'), 'foreground activation is presentation after dispatch, not a target-selection mechanism')
    for (const forbidden of ['front window', 'selected tab', 'System Events', 'keystroke', 'on error', ' in agentTab', 'busy of', 'delay ']) assert.ok(!terminal.includes(forbidden), forbidden)

    if (process.platform === 'darwin') {
      for (const [id, path] of (await macTerminals()).map(item => [item.id, item.path])) {
        await execute('/usr/bin/osacompile', ['-o', join(root, `${id}.scpt`), '-e', macTerminalLaunch({ id, path }, script, root)[1]])
      }
    }
    const contents = "Set-Location -LiteralPath 'C:\\Work ''quoted; dir'\n& 'C:\\Agent Files\\icode.exe' 'a;b'\n"
    const launcher = join(root, 'agent.cmd')
    const wt = desktopTerminalLaunch({ id: 'windows-terminal-pwsh', name: 'WT', path: 'wt.exe', shell: 'pwsh.exe' }, script, root, contents, launcher)
    assert.equal(wt.command, 'wt.exe')
    assert.deepEqual(wt.args, ['-w', '0', 'new-tab', launcher])
    assert.ok(!wt.args.some(arg => arg.includes(';')))
    assert.equal(wt.waitForExit, 'shell-execute')
    const launcherText = buildWindowsTerminalLauncher('pwsh.exe', script)
    assert.equal(launcherText.startsWith('\uFEFF'), false, '.cmd launcher must not start with a UTF-8 BOM')
    const launcherEncoded = / -NoExit -ExecutionPolicy Bypass -EncodedCommand ([A-Za-z0-9+/=]+)\r\n$/.exec(launcherText)
    assert.ok(launcherEncoded, `expected encoded PowerShell invocation in .cmd launcher, got: ${launcherText}`)
    assert.equal(Buffer.from(launcherEncoded[1], 'base64').toString('utf16le'), `& '${script.replaceAll("'", "''")}'`)
    assert.equal(desktopTerminalLaunch({ id: 'windows-terminal-powershell', name: 'WT', path: 'wt.exe', shell: 'powershell.exe' }, script, root, contents, launcher).command, 'wt.exe')
    assert.equal(desktopTerminalLaunch({ id: 'pwsh', name: 'pwsh', path: 'pwsh.exe' }, script, root, contents).command, 'pwsh.exe')
    assert.equal(desktopTerminalLaunch({ id: 'powershell', name: 'PS', path: 'powershell.exe' }, script, root, contents).command, 'powershell.exe')
    for (const standalone of [['pwsh', 'pwsh.exe'], ['powershell', 'powershell.exe']] as const) {
      const plan = desktopTerminalLaunch({ id: standalone[0], name: standalone[1], path: standalone[1] }, script, root, contents)
      assert.equal(plan.waitForExit, 'shell-execute')
    }
    const absolute = desktopTerminalLaunch({ id: 'windows-terminal-pwsh', name: 'WT', path: 'C:\\Tools\\wt.exe', shell: 'C:\\Tools\\pwsh.exe' }, script, root, contents, 'C:\\Launch Files\\agent.cmd')
    assert.equal(absolute.command, 'C:\\Tools\\wt.exe')
    assert.equal(absolute.args[3], 'C:\\Launch Files\\agent.cmd')
    assert.deepEqual(desktopTerminalLaunch({ id: 'gnome-terminal', name: 'GNOME', path: '/bin/gnome-terminal' }, script, root, '').args, ['--tab', '--working-directory', root, '--', script])
    assert.deepEqual(desktopTerminalLaunch({ id: 'konsole', name: 'Konsole', path: '/bin/konsole' }, script, root, '').args, ['--new-tab', '--workdir', root, '-e', script])
    assert.throws(() => desktopTerminalLaunch({ id: 'unknown', name: 'unknown', path: '' }, script, root, ''), /Unsupported/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Windows Terminal tabs and windows use single-argument .cmd launchers for both PowerShell versions', { category: 'unit', reason: 'Pins the zero-argument .cmd wrapper contract that avoids Windows Terminal cross-elevation quoting failures while preserving explicit tab/window allocation, encoded script paths, percent/non-ASCII shell paths, and semicolon escaping.' }, () => {
  const contents = "Set-Location -LiteralPath 'C:\\Work ''quoted; dir'\n& 'C:\\Agent Files\\agent.exe' 'a;b'\n"
  const scriptPath = "C:\\Launch Files\\agent ' ; 1.ps1"
  const launcherPath = "C:\\Launch Files\\agent ' ; 1.cmd"
  for (const [id, shell] of [['pwsh', 'pwsh.exe'], ['powershell', 'powershell.exe']]) {
    for (const [terminalId, window] of [[`windows-terminal-${id}`, '0'], [`windows-terminal-${id}-window`, 'new']]) {
      const shellPath = `C:\\Shell Files\\100%\\${shell}`
      const plan = desktopTerminalLaunch({ id: terminalId, name: terminalId, path: 'C:\\Terminal Files\\wt.exe', shell: shellPath }, scriptPath, 'C:\\Work', contents, launcherPath)
      assert.equal(plan.command, 'C:\\Terminal Files\\wt.exe')
      assert.deepEqual(plan.args, ['-w', window, 'new-tab', "C:\\Launch Files\\agent ' \\; 1.cmd"])
      assert.equal(plan.waitForExit, 'shell-execute')
      const batch = buildWindowsTerminalLauncher(shellPath, scriptPath)
      assert.equal(batch.startsWith('@echo off\r\n"C:\\Shell Files\\100%%\\' + shell + '" -NoExit -ExecutionPolicy Bypass -EncodedCommand '), true)
      const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)\r\n$/.exec(batch)
      assert.ok(encoded)
      assert.equal(Buffer.from(encoded[1], 'base64').toString('utf16le'), `& 'C:\\Launch Files\\agent '' ; 1.ps1'`)
      assert.equal(desktopTerminalLaunch({ id: terminalId, name: terminalId, path: 'wt.exe', shell }, scriptPath, '', contents, 'C:\\agent.cmd').command, 'wt.exe')
    }
  }
  const nonAsciiBatch = buildWindowsTerminalLauncher('C:\\Users\\测试用户\\pwsh.exe', scriptPath)
  assert.ok(nonAsciiBatch.startsWith('@echo off\r\nchcp 65001 >nul\r\n"C:\\Users\\测试用户\\pwsh.exe" '))
  assert.throws(() => buildWindowsTerminalLauncher('C:\\bad"shell\\pwsh.exe', scriptPath), /shell is invalid/)
  assert.throws(() => desktopTerminalLaunch({ id: 'windows-terminal-powershell', name: 'WT', path: 'wt.exe' }, scriptPath, '', contents, launcherPath), /Windows Terminal shell is unavailable/)
  assert.throws(() => desktopTerminalLaunch({ id: 'windows-terminal-powershell', name: 'WT', path: 'wt.exe', shell: 'powershell.exe' }, scriptPath, '', contents), /Windows Terminal launcher script is unavailable/)
})

caseTest('processAlive treats EPERM as a live process, ESRCH as exited, and rethrows other kill errors', { category: 'unit', reason: 'A non-elevated client-core probing an elevated Windows Terminal shell/iCode process receives EPERM from process.kill(pid, 0); ESRCH proves exit while unexpected errors must remain explicit.' }, () => {
  assert.equal(processAlive(0), false)
  assert.equal(processAlive(-5), false)
  assert.equal(processAlive(1234, () => {}), true)
  assert.equal(processAlive(1234, () => { throw Object.assign(new Error('not found'), { code: 'ESRCH' }) }), false)
  assert.equal(processAlive(1234, () => { throw Object.assign(new Error('permission denied'), { code: 'EPERM' }) }), true)
  assert.throws(() => processAlive(1234, () => { throw Object.assign(new Error('invalid'), { code: 'EINVAL' }) }), /invalid/)
})

caseTest('Windows and Linux terminal discovery and selection are capability based and persistent', { category: 'unit', reason: 'Filesystem fixtures verify host and shell pairing, saved choices, unavailable choices, headless Linux and discovery under a service-inherited PATH without requiring those desktop platforms.' }, async () => {
  const fixtureParent = join(process.cwd(), 'coverage')
  await mkdir(fixtureParent, { recursive: true })
  const root = await mkdtemp(join(fixtureParent, 'teams-terminal-platforms-'))
  const before = { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY, LOCALAPPDATA: process.env.LOCALAPPDATA, SystemRoot: process.env.SystemRoot, windir: process.env.windir }
  try {
    for (const name of ['wt.exe', 'pwsh.exe', 'powershell.exe', 'gnome-terminal', 'konsole', 'x-terminal-emulator']) await writeFile(join(root, name), 'fixture', { mode: 0o700 })
    process.env.PATH = root
    process.env.DISPLAY = ':fixture'
    process.env.LOCALAPPDATA = join(root, 'isolated-local'); process.env.SystemRoot = join(root, 'isolated-windows'); process.env.windir = join(root, 'isolated-windows')
    const windows = await discoverDesktopTerminals('win32')
    assert.deepEqual(windows.map(item => item.id), ['windows-terminal-pwsh', 'windows-terminal-pwsh-window', 'windows-terminal-powershell', 'windows-terminal-powershell-window'])
    assert.deepEqual(windows.map(item => item.name), ['Windows Terminal · PowerShell 7（新标签页）', 'Windows Terminal · PowerShell 7（新窗口）', 'Windows Terminal · Windows PowerShell（新标签页）', 'Windows Terminal · Windows PowerShell（新窗口）'])
    assert.ok(windows.every(item => item.path === join(root, 'wt.exe') && !!item.shell), 'both allocation modes use Windows Terminal explicitly')
    const envFromProcess = async () => Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => item[1] !== undefined))
    assert.equal((await localTerminalContext(root, 'win32', undefined, envFromProcess)).selectedTerminal, 'windows-terminal-pwsh')
    await writeFile(join(root, 'terminal-preference.json'), JSON.stringify({ terminal: 'powershell' }))
    assert.match((await localTerminalContext(root, 'win32', undefined, envFromProcess)).terminalError!, /不可用/, 'a saved system-default choice is not silently converted to a new-window choice')
    await assert.rejects(selectLocalTerminal(root, 'powershell', 'win32', undefined, envFromProcess), /unavailable/)
    await selectLocalTerminal(root, 'windows-terminal-pwsh', 'win32', undefined, envFromProcess)
    const windowsApps = join(root, 'local', 'Microsoft', 'WindowsApps')
    const powerShell = join(root, 'windows', 'System32', 'WindowsPowerShell', 'v1.0')
    await mkdir(windowsApps, { recursive: true }); await mkdir(powerShell, { recursive: true })
    for (const name of ['wt.exe', 'pwsh.exe']) await writeFile(join(windowsApps, name), 'fixture', { mode: 0o700 })
    await writeFile(join(powerShell, 'powershell.exe'), 'fixture', { mode: 0o700 })
    const serviceEnvironment = { PATH: join(root, 'empty-service-path'), LOCALAPPDATA: join(root, 'local'), SystemRoot: join(root, 'windows') }
    const stripped = await discoverDesktopTerminals('win32', serviceEnvironment)
    assert.deepEqual(stripped.map(item => item.id), ['windows-terminal-pwsh', 'windows-terminal-pwsh-window', 'windows-terminal-powershell', 'windows-terminal-powershell-window'], 'terminals in the standard Windows locations are found without a user PATH')
    assert.equal(stripped.find(item => item.id === 'windows-terminal-pwsh-window')!.shell, join(windowsApps, 'pwsh.exe'))
    assert.equal(stripped.find(item => item.id === 'windows-terminal-powershell-window')!.shell, join(powerShell, 'powershell.exe'))
    assert.equal(stripped.find(item => item.id === 'windows-terminal-pwsh')!.path, join(windowsApps, 'wt.exe'))
    const workerEnvironment = { PATH: serviceEnvironment.PATH, LOCALAPPDATA: join(root, 'local'), SYSTEMROOT: join(root, 'windows'), WINDIR: join(root, 'windows') }
    const workerCase = await discoverDesktopTerminals('win32', workerEnvironment)
    assert.equal(workerCase.find(item => item.id === 'windows-terminal-powershell-window')!.shell, join(powerShell, 'powershell.exe'), 'SYSTEMROOT resolves to the standard PowerShell directory like SystemRoot')
    assert.equal(workerCase.find(item => item.id === 'windows-terminal-pwsh-window')!.shell, join(windowsApps, 'pwsh.exe'))
    const pathCased = join(root, 'path-cased'); await mkdir(pathCased, { recursive: true })
    await writeFile(join(pathCased, 'pwsh.exe'), 'fixture', { mode: 0o700 })
    const pathCase = await discoverDesktopTerminals('win32', { Path: pathCased, LOCALAPPDATA: join(root, 'local'), SYSTEMROOT: join(root, 'windows') })
    assert.deepEqual(pathCase.map(item => item.id), ['windows-terminal-pwsh', 'windows-terminal-pwsh-window', 'windows-terminal-powershell', 'windows-terminal-powershell-window'], 'the machine-spelled Path key is scanned like PATH')
    assert.equal(pathCase.find(item => item.id === 'windows-terminal-pwsh-window')!.shell, join(pathCased, 'pwsh.exe'), 'pwsh is discovered from the Path directory rather than the standard locations')
    assert.equal(pathCase.find(item => item.id === 'windows-terminal-powershell-window')!.shell, join(powerShell, 'powershell.exe'))
    const noRoot = { PATH: pathCased, LOCALAPPDATA: join(root, 'local') } as NodeJS.ProcessEnv
    await assert.rejects(discoverDesktopTerminals('win32', noRoot), /SystemRoot is required/)
    delete process.env.SystemRoot; delete process.env.windir
    const degraded = await localTerminalContext(root, 'win32', undefined, envFromProcess)
    assert.equal(degraded.mode, 'instructions')
    assert.deepEqual(degraded.terminals, [])
    assert.match(degraded.terminalError!, /终端发现失败.*SystemRoot is required/)
    process.env.SystemRoot = join(root, 'isolated-windows'); process.env.windir = join(root, 'isolated-windows')
    const savedDiscoveryTerminals = process.env.PATH
    const agentEntry = join(root, 'agent')
    await writeFile(agentEntry, 'fixture', { mode: 0o700 })
    const guideDataDir = join(root, 'guide-data'); await mkdir(guideDataDir, { recursive: true })
    const guides: Array<{ message: string; instructions?: string }> = []
    for (const platform of (['win32', 'linux'] as const)) {
      process.env.PATH = join(root, 'guide-empty-path')
      const guide = await startLocalTerminal({ command: agentEntry, args: ['-w', 'work'], environment: { AGENT_HOME: `C:\\user ' ; config` } }, { dataDir: guideDataDir, cwd: root, resolveEnvironment: envFromProcess }, platform).catch(() => undefined)
      if (guide) guides.push(guide)
    }
    process.env.PATH = savedDiscoveryTerminals
    if (process.platform === 'win32') {
      assert.equal(guides.length, 2, 'both platform guides are produced from the empty discovery shape')
      assert.match(guides[0].instructions ?? '', /^Set-Location -LiteralPath '.*'\n\$env:AGENT_HOME='C:\\user '' ; config'\n& '.*agent' '-w' 'work'$/)
      assert.doesNotMatch(guides[0].instructions ?? '', /(^|\n| )env /)
      assert.match(guides[0].message, /PowerShell/)
      assert.match(guides[1].instructions ?? '', /^cd '.*' && env AGENT_HOME='C:\\user '\\'' ; config' '.*agent' '-w' 'work'$/)
    }
    const calls: Array<{ command: string; args: string[] }> = []
    const largePayload = JSON.stringify({ title: '协作验收 Golden Repo', prompt: '上下文'.repeat(1400) })
    let environmentReads = 0
    const resolveEnvironment = async () => { environmentReads++; return Object.fromEntries(Object.entries(process.env).filter((item): item is [string,string] => item[1] !== undefined)) }
    await launchCliTerminal({ entry: join(root, 'pwsh.exe'), args: ["quoted ' ; value"], environment: { AGENT_HOME: "C:\\user ' ; config", ICODE_TEAM_CONTEXT: largePayload }, cwd: root, dataDir: root, platform: 'win32', terminal: 'windows-terminal-pwsh',
      resolveEnvironment,
      dispatch: async (command, args) => { calls.push({ command, args }) } })
    assert.equal(environmentReads, process.platform === 'win32' ? 1 : 0)
    assert.equal(calls[0].command, join(root, 'wt.exe'))
    assert.deepEqual(calls[0].args.slice(0, 3), ['-w', '0', 'new-tab'])
    assert.equal(calls[0].args.length, 4, 'wt.exe receives only the single zero-argument .cmd launcher path')
    const launcherCmd = calls[0].args[3]
    assert.match(launcherCmd, /\.cmd$/)
    const launcherCmdText = await readFile(launcherCmd, 'utf8')
    assert.equal(launcherCmdText.startsWith('\uFEFF'), false, '.cmd launcher must omit UTF-8 BOM')
    const encodedMatch = new RegExp(`"${join(root, 'pwsh.exe').replaceAll('\\', '\\\\').replaceAll('%', '%%')}" -NoExit -ExecutionPolicy Bypass -EncodedCommand ([A-Za-z0-9+/=]+)\\r\\n$`).exec(launcherCmdText)
    assert.ok(encodedMatch, `expected quoted pwsh invocation in .cmd launcher, got: ${launcherCmdText}`)
    assert.ok(encodedMatch[1].length < 1024, 'encoded launcher invocation stays well under Windows cmd.exe 8191-char limit')
    const decoded = Buffer.from(encodedMatch[1], 'base64').toString('utf16le')
    const invoked = /^& '(.+\.ps1)'$/.exec(decoded)
    assert.ok(invoked, `expected script invocation, got: ${decoded}`)
    const scriptText = await readFile(invoked[1].replaceAll("''", "'"), 'utf8')
    assert.ok(scriptText.startsWith('\uFEFF'), 'Windows .ps1 script starts with UTF-8 BOM for PowerShell 5.1 non-ASCII paths')
    assert.match(scriptText, /-ErrorAction Stop/)
    assert.ok(scriptText.includes("$env:AGENT_HOME = 'C:\\user '' ; config'"))
    assert.ok(scriptText.includes(`$env:ICODE_TEAM_CONTEXT = '${largePayload}'`))
    assert.ok(scriptText.includes("'quoted '' ; value'"))
    await selectLocalTerminal(root, 'windows-terminal-powershell', 'win32', undefined, envFromProcess)
    assert.equal((await localTerminalContext(root, 'win32', undefined, envFromProcess)).selectedTerminal, 'windows-terminal-powershell')
    const spawned: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = []
    const fakeChild = (pid: number | undefined) => {
      const child = new EventEmitter() as unknown as import('node:child_process').ChildProcess
      Object.assign(child, { pid, unref: () => {} })
      return child
    }
    const fakeSpawn = ((command: string, args: string[], options: Record<string, unknown>) => {
      spawned.push({ command, args, options })
      return fakeChild(process.pid)
    }) as unknown as typeof import('node:child_process').spawn
    for (const [terminal, window] of [['windows-terminal-pwsh', '0'], ['windows-terminal-pwsh-window', 'new'], ['windows-terminal-powershell', '0'], ['windows-terminal-powershell-window', 'new']]) {
      await selectLocalTerminal(root, terminal, 'win32', undefined, envFromProcess)
      assert.equal((await localTerminalContext(root, 'win32', undefined, envFromProcess)).selectedTerminal, terminal)
      await launchCliTerminal({ entry: join(root, 'powershell.exe'), cwd: root, dataDir: root, platform: 'win32', terminal, spawn: fakeSpawn, resolveEnvironment })
      assert.ok(spawned.at(-1)!.command.includes(join(root, 'wt.exe')), 'the discovered Windows Terminal hosts both modes')
      assert.ok(spawned.at(-1)!.command.includes(` -w ${window} new-tab `), 'the dispatch retains the requested allocation mode')
    }
    assert.match(spawned[0]!.command, / -w 0 new-tab .*agent-[0-9a-f-]+\.cmd"?$/, 'the Windows Terminal command line carries only the single .cmd launcher token')
    assert.deepEqual(spawned[0]!.args, [], 'the whole plan rides the shell-execute command line')
    assert.equal((spawned[0]!.options as { shell?: boolean }).shell, true, 'a console-less client needs ShellExecute to open the window')
    assert.ok(!('detached' in (spawned[0]!.options as object)) || (spawned[0]!.options as { detached?: boolean }).detached === true)
    const dyingChild = fakeChild(999999999)
    await assert.rejects(launchCliTerminal({
      entry: join(root, 'powershell.exe'), cwd: root, dataDir: root, platform: 'win32', terminal: 'windows-terminal-powershell-window',
      resolveEnvironment,
      spawn: (() => { setTimeout(() => { dyingChild.emit('close', 1) }, 10); return dyingChild }) as unknown as typeof import('node:child_process').spawn,
    }), /exit 1/)
    const errorChild = fakeChild(undefined)
    await assert.rejects(launchCliTerminal({
      entry: join(root, 'powershell.exe'), cwd: root, dataDir: root, platform: 'win32', terminal: 'windows-terminal-powershell-window',
      resolveEnvironment,
      spawn: (() => { setTimeout(() => { errorChild.emit('error', new Error('spawn ENOENT from fixture')) }, 10); return errorChild }) as unknown as typeof import('node:child_process').spawn,
    }), /spawn ENOENT from fixture/)
    await rm(join(root, 'wt.exe'))
    assert.match((await localTerminalContext(root, 'win32', undefined, envFromProcess)).terminalError!, /不可用/)
    await assert.rejects(selectLocalTerminal(root, 'windows-terminal-pwsh', 'win32', undefined, envFromProcess), /unavailable/)
    await assert.rejects(selectLocalTerminal(root, 'windows-terminal-powershell-window', 'win32', undefined, envFromProcess), /unavailable/)
    await assert.rejects(launchCliTerminal({ entry: join(root, 'powershell.exe'), cwd: root, dataDir: root, platform: 'win32', terminal: 'windows-terminal-powershell-window', spawn: fakeSpawn, resolveEnvironment }), /Selected terminal is unavailable/)
    assert.equal(spawned.length, 4, 'an unavailable new-window choice never launches the system default terminal')
    const systemTerminals = await discoverDesktopTerminals('win32')
    assert.deepEqual(systemTerminals.map(item => item.name), ['PowerShell 7（系统默认终端）', 'Windows PowerShell（系统默认终端）'])
    assert.ok(systemTerminals.every(item => !item.shell), 'without Windows Terminal no explicit tab or window choice is offered')
    await selectLocalTerminal(root, 'powershell', 'win32', undefined, envFromProcess)
    assert.equal((await localTerminalContext(root, 'win32', undefined, envFromProcess)).selectedTerminal, 'powershell')
    await launchCliTerminal({ entry: join(root, 'powershell.exe'), cwd: root, dataDir: root, platform: 'win32', terminal: 'powershell', spawn: fakeSpawn, resolveEnvironment })
    assert.ok(spawned.at(-1)!.command.includes(join(root, 'powershell.exe')))
    assert.ok(!spawned.at(-1)!.command.includes(' new-tab '))
    if (process.platform === 'win32') {
      const wtDir = join(root, 'fresh-wt')
      await mkdir(wtDir, { recursive: true })
      await writeFile(join(wtDir, 'wt.exe'), 'fixture', { mode: 0o700 })
      const freshDataDir = join(root, 'fresh-wt-data')
      await mkdir(freshDataDir, { recursive: true })
      const freshEnv = async () => ({ ...(await envFromProcess()), PATH: `${root};${wtDir}` })
      const ctx = await localTerminalContext(freshDataDir, 'win32', undefined, freshEnv)
      assert.equal(ctx.selectedTerminal, 'windows-terminal-pwsh')
      await selectLocalTerminal(freshDataDir, 'windows-terminal-pwsh', 'win32', undefined, freshEnv)
    }
    process.env.PATH = relative(process.cwd(), root)
    const linux = await discoverDesktopTerminals('linux')
    assert.deepEqual(linux.map(item => item.id), ['system', 'gnome-terminal', 'konsole'])
    await selectLocalTerminal(root, 'konsole', 'linux')
    assert.equal((await localTerminalContext(root, 'linux')).selectedTerminal, 'konsole')
    delete process.env.DISPLAY; delete process.env.WAYLAND_DISPLAY
    assert.deepEqual(await discoverDesktopTerminals('linux'), [])
    await writeFile(join(root, 'terminal-preference.json'), '{invalid')
    await assert.rejects(readTerminalPreference(root, 'pwsh', ['pwsh']))
  } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Terminal discovery decides by launchability instead of failing on unreadable PATH candidates', { category: 'unit', reason: 'Injected filesystem faults pin the Windows app-execution alias EACCES that aborted iCode status, keep unlaunchable candidates out of the capability list and keep unexpected filesystem failures visible.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-terminal-faults-'))
  const before = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA, SystemRoot: process.env.SystemRoot, windir: process.env.windir }
  try {
    for (const name of ['wt.exe', 'pwsh.exe', 'powershell.exe']) await writeFile(join(root, name), 'fixture', { mode: 0o700 })
    process.env.PATH = root
    process.env.LOCALAPPDATA = join(root, 'isolated-local'); process.env.SystemRoot = join(root, 'isolated-windows'); process.env.windir = join(root, 'isolated-windows')
    const alias = join(root, 'wt.exe')
    const denied = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    const unreadableAlias = { stat: async (path: string) => { if (path === alias) throw denied(); return await stat(path) }, access: async (path: string, mode: number) => await access(path, mode) }
    assert.deepEqual((await discoverDesktopTerminals('win32', process.env, unreadableAlias)).map(item => item.id), ['windows-terminal-pwsh', 'windows-terminal-pwsh-window', 'windows-terminal-powershell', 'windows-terminal-powershell-window'], 'An executable alias that stat cannot read stays available')
    const unlaunchableAlias = { stat: unreadableAlias.stat, access: async (path: string, mode: number) => { if (path === alias) throw denied(); return await access(path, mode) } }
    assert.deepEqual((await discoverDesktopTerminals('win32', process.env, unlaunchableAlias)).map(item => item.id), ['pwsh', 'powershell'], 'A candidate that cannot be launched is not a terminal rather than a failure')
    const unlaunchableShell = { stat: unreadableAlias.stat, access: async (path: string, mode: number) => { if (path === join(root, 'pwsh.exe')) throw denied(); return await access(path, mode) } }
    assert.deepEqual((await discoverDesktopTerminals('win32', process.env, unlaunchableShell)).map(item => item.id), ['windows-terminal-powershell', 'windows-terminal-powershell-window'])
    const broken = { stat: async (path: string) => { if (path === alias) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return await stat(path) }, access: async (path: string, mode: number) => await access(path, mode) }
    await assert.rejects(discoverDesktopTerminals('win32', process.env, broken), /EIO/, 'An unexpected filesystem failure is reported, not hidden')
  } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Desktop terminal launch removes noninteractive color controls without mutating client environment', { category: 'unit', reason: 'Checks the environment boundary that prevented colors in real Ghostty startup.' }, () => {
  const input = { NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb', COLORTERM: '', TERM_PROGRAM: 'client', PATH: '/usr/bin', HOME: '/test', CUSTOM: 'retained' }
  assert.deepEqual(desktopTerminalEnvironment(input), { PATH: '/usr/bin', HOME: '/test', CUSTOM: 'retained' })
  assert.equal(input.NO_COLOR, '1')
  assert.equal(input.TERM, 'dumb')
})

caseTest('System directory picker validates selection, cancellation and errors', { category: 'unit', reason: 'Controlled native command results cover directory selection without displaying an OS dialog.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-picker-'))
  try {
    const chosen = join(root, process.platform === 'win32' ? "folder 'quoted'" : 'folder "quoted"')
    await mkdir(chosen)
    assert.deepEqual(await chooseMacDirectory(root, async () => chosen + '\n'), { cancelled: false, cwd: chosen })
    assert.deepEqual(await chooseMacDirectory(root, async () => { throw { stderr: 'execution error: User canceled. (-128)\n' } }), { cancelled: true })
    await assert.rejects(chooseMacDirectory(root, async () => { throw new Error('permission denied') }), /permission denied/)
    await assert.rejects(chooseMacDirectory(root, async () => '/missing-picker-directory'), /ENOENT/)
    await chooseMacDirectory(chosen, async script => { assert.ok(script.includes(JSON.stringify(chosen))); return chosen + '\n' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode uninstall retries a transient launcher lock and still fails explicitly when it persists or another error occurs', { category: 'unit', reason: 'Controlled remove results exercise the real uninstall path including the Windows transient EBUSY/EPERM retry without touching user installations.', timeout: 60_000 }, async () => {
  const busy = () => Object.assign(new Error("EBUSY: resource busy or locked, unlink 'icode.exe'"), { code: 'EBUSY' })
  let lockedAttempts = 0
  const transient: Array<string> = []
  await removeWithTransientLockRetry('/isolated/icode.exe', async path => { transient.push(path); if (lockedAttempts++ < 2) throw busy() }, 4, 1)
  assert.equal(transient.length, 3, 'the lock clears within the bounded retries')
  let persistentAttempts = 0
  await assert.rejects(removeWithTransientLockRetry('/isolated/icode.exe', async () => { persistentAttempts++; throw busy() }, 4, 1), /EBUSY/)
  assert.equal(persistentAttempts, 4, 'a persistent lock still fails after the bounded retries')
  let otherAttempts = 0
  await assert.rejects(removeWithTransientLockRetry('/isolated/icode.exe', async () => { otherAttempts++; throw Object.assign(new Error("EACCES: permission denied, unlink 'icode.exe'"), { code: 'EACCES' }) }, 4, 1), /EACCES/)
  assert.equal(otherAttempts, 1, 'a permission failure is not retried')
  const purgeRoot = await mkdtemp(join(tmpdir(), 'teams-chrys-uninstall-retry-'))
  try {
    const dataDir = join(purgeRoot, 'data')
    await mkdir(join(dataDir, 'nested'), { recursive: true })
    await removeWithTransientLockRetry(dataDir)
    assert.equal(await stat(purgeRoot).then(() => true).catch(() => false), true)
    await assert.rejects(stat(dataDir), /ENOENT/, 'the default remover deletes directories recursively')
  } finally { await rm(purgeRoot, { recursive: true, force: true }) }
})

caseTest('Headless Linux guidance directs users to start iCode and use natural language without affecting desktop platforms', { category: 'unit', reason: 'Pins headless Linux detection and launch guidance copy across platform/display environments and verifies startLocalTerminal preserves manual instructions.' }, async () => {
  assert.equal(isHeadlessLinuxEnvironment('linux', {}), true)
  assert.equal(isHeadlessLinuxEnvironment('linux', { DISPLAY: ':0' }), false)
  assert.equal(isHeadlessLinuxEnvironment('linux', { WAYLAND_DISPLAY: 'wayland-0' }), false)
  assert.equal(isHeadlessLinuxEnvironment('darwin', {}), false)
  assert.equal(isHeadlessLinuxEnvironment('win32', {}), false)

  for (const text of [HEADLESS_LINUX_ICODE_GUIDANCE, headlessLinuxLaunchMessage('dev-host', 'alice')]) {
    assert.match(text, /Linux/)
    assert.match(text, /启动 iCode/)
    assert.match(text, /自然语言/)
    assert.match(text, /任务查询/)
    assert.match(text, /创建/)
    assert.match(text, /状态同步/)
    assert.match(text, /Teams 配置管理/)
  }

  if (process.platform === 'linux') {
    const root = await mkdtemp(join(tmpdir(), 'teams-headless-linux-guide-'))
    const before = { DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY }
    try {
      delete process.env.DISPLAY
      delete process.env.WAYLAND_DISPLAY
      const result = await startLocalTerminal({ command: '/usr/local/bin/icode', args: ['--agent', 'Code'], environment: { ICODE_HOME: root } }, { dataDir: root, cwd: root }, 'linux')
      assert.equal('instructions' in result, true)
      assert.match(result.message, /主动启动 iCode/)
      assert.match(result.message, /自然语言/)
      assert.match(result.message, /Teams 配置管理/)
      if ('instructions' in result) assert.match(result.instructions ?? '', /^cd '.*' && env ICODE_HOME='.*' '\/usr\/local\/bin\/icode' '--agent' 'Code'$/)
    } finally {
      if (before.DISPLAY === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = before.DISPLAY
      if (before.WAYLAND_DISPLAY === undefined) delete process.env.WAYLAND_DISPLAY; else process.env.WAYLAND_DISPLAY = before.WAYLAND_DISPLAY
      await rm(root, { recursive: true, force: true })
    }
  }
})

caseTest('Windows generated .ps1 receipt writer avoids node.exe spawns and retired PowerShell env script is removed', { category: 'unit', reason: 'Cross-platform unit test verifying inline FileStream atomic receipt replacement without node.exe and confirming buildReadEnvironmentScript is no longer exported.' }, async () => {
  const winEnv = await import('@icode-teams/plugin-sdk/node') as Record<string, unknown>
  assert.equal(Object.hasOwn(winEnv, 'buildReadEnvironmentScript'), false)
  assert.equal(Object.hasOwn(winEnv, 'parseWindowsRegExport'), false)

  const root = await mkdtemp(join(tmpdir(), 'teams-win-ps1-receipt-unit-'))
  const fakeEntry = join(root, 'icode.exe')
  const receiptPath = join(root, 'terminal.json.process')
  await writeFile(fakeEntry, 'fixture', { mode: 0o700 })
  const calls: Array<{ command: string; args: string[] }> = []
  try {
    await launchCliTerminal({
      entry: fakeEntry,
      args: ['--session', '11111111-2222-3333-4444-555555555555'],
      cwd: root,
      dataDir: root,
      platform: 'win32',
      terminal: 'powershell',
      receiptPath,
      desktopTerminals: async () => [{ id: 'powershell', name: 'PowerShell', path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }],
      dispatch: async (command, args) => { calls.push({ command, args }) },
    })
    assert.equal(calls.length, 1)
    const encodedIdx = calls[0]!.args.findIndex(arg => arg.toLowerCase() === '-encodedcommand')
    assert.ok(encodedIdx >= 0)
    const decoded = Buffer.from(calls[0]!.args[encodedIdx + 1]!, 'base64').toString('utf16le')
    const match = /^& '(.+\.ps1)'$/.exec(decoded)
    assert.ok(match)
    const ps1 = await readFile(match[1]!.replaceAll("''", "'"), 'utf8')
    assert.ok(ps1.startsWith('\uFEFF'))
    assert.ok(ps1.includes('function Write-TeamsReceipt'))
    assert.ok(ps1.includes('[System.IO.FileStream]::new('))
    assert.ok(ps1.includes('[System.IO.FileMode]::CreateNew'))
    assert.ok(ps1.includes('$stream.Flush($true)'))
    assert.ok(ps1.includes('[System.IO.File]::Replace($tmp, $dest, [NullString]::Value)'))
    assert.ok(ps1.includes('[System.IO.File]::Move($tmp, $dest)'))
    assert.ok(ps1.includes("Write-TeamsReceipt") && ps1.includes("'started'") && ps1.includes("'exited'"))
    assert.equal(ps1.includes('fs.fsyncSync'), false, 'D3 must not shell out to node.exe for receipt writes')
    assert.equal(ps1.includes(process.execPath), false, 'D3 must not embed node executable path into Windows .ps1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Windows native Go Win32 env payload parser and expander preserve UTF-8, REG_EXPAND_SZ, merge PATH, and isolate stale env', {
  category: 'unit',
  reason: 'Verifies native control-pipe read-env JSON validation and layer merger handle REG_SZ, REG_EXPAND_SZ with Chinese paths, PATH concatenation, cycle protection, stale process.env isolation, and malformed payloads.',
}, async () => {
  const { expandWindowsEnvironmentValues, parseWindowsNativeEnvironmentOutput } = await import('@icode-teams/plugin-sdk/node')
  const payload = JSON.stringify({
    machine: [
      { name: 'Path', value: '%SystemRoot%\\system32;%SystemRoot%', kind: 'REG_EXPAND_SZ' },
      { name: 'HTTPS_PROXY', value: 'http://proxy.corp.local:8080', kind: 'REG_SZ' },
    ],
    user: [
      { name: 'BASE_DIR', value: 'C:\\测试环境\\根目录', kind: 'REG_SZ' },
      { name: 'EXPANDED_DIR', value: '%BASE_DIR%\\子目录', kind: 'REG_EXPAND_SZ' },
      { name: 'PATH', value: '%USERPROFILE%\\.local\\bin;%STALE_ONLY%\\bin', kind: 'REG_EXPAND_SZ' },
      { name: 'CYCLE_A', value: '%CYCLE_B%', kind: 'REG_SZ' },
      { name: 'CYCLE_B', value: '%CYCLE_A%', kind: 'REG_SZ' },
    ],
    volatile: [
      { name: 'USERPROFILE', value: 'C:\\Users\\开发者', kind: 'REG_SZ' },
      { name: 'Path', value: 'C:\\Volatile\\bin', kind: 'REG_SZ' },
    ],
  })

  const parsed = parseWindowsNativeEnvironmentOutput(payload)
  assert.equal(parsed.machine[0]?.kind, 'REG_EXPAND_SZ')
  assert.equal(parsed.user[0]?.value, 'C:\\测试环境\\根目录')

  assert.throws(() => parseWindowsNativeEnvironmentOutput('{'), /invalid JSON/)
  assert.throws(() => parseWindowsNativeEnvironmentOutput(JSON.stringify({ machine: [{ name: 'A', value: 'x', kind: 'REG_DWORD' }], user: [], volatile: [] })), /invalid machine entry/)

  const expanded = expandWindowsEnvironmentValues({
    intrinsics: { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', USERPROFILE: 'C:\\Users\\fallback' },
    machine: parsed.machine,
    user: parsed.user,
    volatile: parsed.volatile,
  }, ['PATH', 'HTTPS_PROXY', 'BASE_DIR', 'EXPANDED_DIR', 'CYCLE_A'])

  assert.equal(expanded.HTTPS_PROXY, 'http://proxy.corp.local:8080')
  assert.equal(expanded.BASE_DIR, 'C:\\测试环境\\根目录')
  assert.equal(expanded.EXPANDED_DIR, 'C:\\测试环境\\根目录\\子目录')
  assert.equal(expanded.PATH, 'C:\\Windows\\system32;C:\\Windows;C:\\Users\\开发者\\.local\\bin;%STALE_ONLY%\\bin;C:\\Volatile\\bin')
  assert.equal(expanded.CYCLE_A, '%CYCLE_A%', 'recursive cycle expansion must terminate without throwing')
})

caseTest('macOS return to an existing Ghostty session selects its exact TTY and pane', {
  category: 'unit', reason: 'Controlled process ancestry exercises the real focus dispatcher, including Ghostty recognition, exact TTY selection and explicit automation failure, without requiring a macOS desktop.',
}, async () => {
  const { focusMacTerminalProcess } = await import('@icode-teams/plugin-sdk/node')
  const calls: Array<{ command: string; args: string[] }> = []
  const executeFocus = async (command: string, args: string[]) => {
    calls.push({ command, args })
    if (command === '/bin/ps') {
      const row = new Map([['321', '222 ttys007 /opt/icode/bin/python'], ['222', '111 ttys007 /bin/zsh'], ['111', '1 ?? /Applications/Ghostty.app/Contents/MacOS/ghostty']]).get(args.at(-1)!)
      if (!row) throw new Error('Unexpected process')
      return { stdout: row }
    }
    assert.equal(command, '/usr/bin/osascript')
    assert.match(args[1], /application id "com\.mitchellh\.ghostty"/)
    assert.match(args[1], /set targetTTY to "\/dev\/ttys007"/)
    assert.match(args[1], /repeat with s in terminals of t\nif tty of s is targetTTY then\nselect tab t\nfocus s\nactivate window w/)
    assert.match(args[1], /id of focused terminal of t is id of s/)
    assert.doesNotMatch(args[1], /input text|send key|do script|new tab|working directory/)
    return { stdout: 'focused\n' }
  }
  assert.equal(await focusMacTerminalProcess(321, executeFocus), 'focused')
  assert.deepEqual(calls.filter(call => call.command === '/bin/ps').map(call => call.args.at(-1)), ['321', '222', '111'])
  assert.equal(calls.filter(call => call.command === '/usr/bin/osascript').length, 1)
  const missingPane = async (command: string, args: string[]) => command === '/usr/bin/osascript' ? { stdout: 'manual' } : executeFocus(command, args)
  assert.equal(await focusMacTerminalProcess(321, missingPane), 'manual')
  await assert.rejects(focusMacTerminalProcess(321, async (command, args) => {
    if (command === '/usr/bin/osascript') throw new Error('Apple Events permission denied')
    return executeFocus(command, args)
  }), /Apple Events permission denied/)
  await assert.rejects(focusMacTerminalProcess(0, executeFocus), /Invalid terminal process/)
  assert.equal(await focusMacTerminalProcess(321, async () => ({ stdout: '222 ?? /opt/icode/bin/python' })), 'manual')
})
caseTest('iCode automatic inspection is exclusive and shutdown rejects a late verification result', { category: 'unit', reason: 'Real native startup and persistence verify the system-check mutex and shutdown fence without installing software.', timeout: 45_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auto-check-')), entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode'), dataDir = join(root, 'data'), started = join(root, 'started'), released = join(root, 'released')
  const options = { dataDir, binaryPath: entry, runtimeRoot: join(root, 'engine'), processBlockers: async () => [], gateway: { async download() { throw new Error('unexpected download') } } }
  const runtime = new ChrysRuntime(options)
  try {
    await writeNativeExecutable(entry, `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv.includes('--version'))console.log('2.0.0');else{fs.writeFileSync(${JSON.stringify(started)},'ready');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(released)})){clearInterval(timer);process.exit(0)}},10)}`)
    await mkdir(join(dataDir, 'operations'), { recursive: true }); const at = new Date().toISOString(), id = randomUUID()
    await saveUserDataCheckpoint(dataDir, id, new Map())
    const proof = await captureInstallationProof({ entry, root: options.runtimeRoot, dataOperationId: id, version: '2.0.0', effect: 'target-verified' })
    const op = { id, phase: 'verifying', toVersion: '2.0.0', startedAt: at, updatedAt: at, installationEntry: entry, installationEffect: 'unverified', cleanupComplete: false, proof }
    await writeFile(join(dataDir, 'operations', 'history.json'), JSON.stringify([op])); await runtime.initialize()
    await waitFor(() => existsSync(started), Boolean, 'automatic startup check started')
    const requestId = (await runtime.operationSnapshot()).operation!.control!.id
    for (let i = 0; i < 4; i++) assert.equal((await runtime.operationSnapshot()).operation!.control!.id, requestId, 'polling cannot launch another check')
    await assert.rejects(runtime.controlOperation({ action: 'operation-reconcile', operationId: id, requestId: randomUUID() }), /不能执行/)
    await assert.rejects(runtime.start('2.0.0'), /already running/)
    await assert.rejects(runtime.confirmOperation({ action: 'confirm-operation', operationId: id, expectedUpdatedAt: at, outcome: 'completed', evidence: 'reviewed', acknowledged: true }), /已停用/)
    const stopping = runtime.stop(); await writeFile(released, 'release'); await stopping
    await assert.rejects(runtime.controlOperation({ action: 'operation-reconcile', operationId: id, requestId: randomUUID() }), /stopping/)
    assert.equal(runtime.getOperation(id).installationEffect, 'unverified'); assert.equal(runtime.getOperation(id).state, 'installing')
  } finally { await writeFile(released, 'release'); await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Failed first iCode installation can recover explicitly and remains usable after restart', { category:'business',timeout:90_000 },async flow=>{
 const root=await mkdtemp(join(tmpdir(),'icode-explicit-recovery-')),dataDir=join(root,'data'),engine=join(root,'engine'),entry=join(engine,'bin',process.platform==='win32'?'icode.exe':'icode'),pack=join(root,'package'),failure=join(root,'fail')
 const observed=observedTestContext('icode-explicit-recovery');let runtime:ChrysRuntime|undefined
 try {
  await mkdir(pack);await writeFile(failure,'fail')
  const launcher=process.platform==='win32'?'chrys.exe':'chrys'
  await writeNativeExecutable(join(pack,launcher),`#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');if(process.argv.includes('--version'))console.log('2.0.0');else if(fs.existsSync(${JSON.stringify(failure)}))process.exit(19);else{const runtime=process.env.PYAPP_INSTALL_DIR_CHRYS;if(runtime)fs.mkdirSync(runtime,{recursive:true});console.log('help')}`)
  const archive=join(root,'fixture.tar.gz'),tar=process.platform==='win32'?join(process.env.SystemRoot!,'System32','tar.exe'):'tar'
  await execute(tar,['-czf',archive,'-C',pack,launcher]);const bytes=await readFile(archive)
  const catalog={releases:[{version:'2.0.0',publishedAt:new Date().toISOString(),artifacts:[{id:`2.0.0:${chrysPlatform()}`,platform:chrysPlatform(),fileName:'fixture.tar.gz',size:bytes.length,sha256:digest(bytes),url:'https://archive.example/fixture.tar.gz'}]}]}
  let downloads=0
  const retired: Array<{ entries: string[]; guarded: boolean }> = []
  const options={dataDir,binaryPath:entry,runtimeRoot:engine,activeProcesses:async()=>false,idlePollMs:1,verifyTimeoutMs:1000,trace:observed.context.observe,
   retireConnections:async(entries:string[])=>{let guarded=false;try{await assertIcodeMayStart(entry)}catch{guarded=true}retired.push({entries,guarded})},
   gateway:{async download(_feature:string,_url:string,destination:string){downloads++;await copyFile(archive,destination);return{size:bytes.length}}}}
  runtime=new ChrysRuntime(options)
  let failed!:ChrysUpgradeOperation
  await observedOperation(flow,()=>observed.records,{name:'chrys.runtime.upgrade',componentId:'agent-adapter-icode',terminal:'error',parentOperations:[{name:'chrys.runtime.start',componentId:'agent-adapter-icode'}]},async(assert:Assertions)=>{
   const started=await runtime!.start('2.0.0',catalog);const result=await waitFor(()=>runtime!.operationSnapshot(),s=>!s.active,'failed installation settled');failed=result.operation!
   assert.equal(failed.id,started.id);assert.equal(failed.installationEffect,'unverified');assert.equal(result.actions.recover,true)
   await assert.rejects(runtime!.launchDescriptor(),/核对|confirmation|verification/)
   await runtime!.controlOperation({action:'operation-reconcile',operationId:failed.id,requestId:randomUUID()});const pending=await waitFor(()=>runtime!.operationSnapshot(),s=>!s.active,'failed result reviewed')
   failed=pending.operation!
   assert.equal(failed.state,'installing');assert.equal(pending.actions.reconcile,true)
   const abandoned=await runtime!.abandonOperation(failed.id)
   assert.equal(abandoned.actions.recover,true)
   assert.ok(abandoned.operation?.abandonedAt)

  })
  await runtime.stop()
  if (process.platform === 'win32') {
    const history = join(dataDir, 'operations', 'upgrade.json')
    const records: ChrysUpgradeOperation[] = JSON.parse(await readFile(history, 'utf8')).records
    const last = records.at(-1)!
    const alias = entry.replaceAll('\\', '/')
    last.installationEntry = alias
    last.resultEntry = alias
    last.recoveryTarget!.entry = alias
    await writeFile(history, JSON.stringify({schemaVersion: 2, records}))
  }
  runtime=new ChrysRuntime(options);await runtime.initialize();await waitFor(()=>runtime!.operationSnapshot(),s=>!s.active,'restart inspection finished')
  await observedOperation(flow,()=>observed.records,{name:'chrys.runtime.upgrade',componentId:'agent-adapter-icode',terminal:'ok',parentOperations:[{name:'chrys.runtime.start',componentId:'agent-adapter-icode'}]},async(assert:Assertions)=>{
   runtime!.adoptInstallation(join(root, 'other', launcher), 'pyapp')
   assert.equal((await runtime!.operationSnapshot()).actions.recover, false)
   await assert.rejects(context.with(ROOT_CONTEXT,()=>runtime!.start('2.0.0',catalog,{recoveryOf:failed.id,acknowledged:true})),/恢复目标/)
   assert.equal(downloads, 1)
   runtime!.adoptInstallation(entry, 'pyapp')
   assert.equal((await runtime!.operationSnapshot()).actions.recover, true)
   await assert.rejects(context.with(ROOT_CONTEXT,()=>runtime!.start('2.0.0',catalog,{recoveryOf:failed.id})),/确认/)
   await rm(failure);const request={requestId:randomUUID(),recoveryOf:failed.id,acknowledged:true}
   const recovery=await runtime!.start('2.0.0',catalog,request);assert.equal(recovery.recoveryOf,failed.id)
   assert.equal((await context.with(ROOT_CONTEXT,()=>runtime!.start('2.0.0',catalog,request))).id,recovery.id)
   const result=await waitFor(()=>runtime!.operationSnapshot(),s=>!s.active,'recovery completed');assert.equal(result.operation!.result,'completed');assert.equal(result.operation!.installationEffect,'target-verified');assert.equal(result.operation!.cleanupComplete,true)
   await assertIcodeMayStart(entry);await runtime!.launchDescriptor();assert.equal(downloads,2)
   assert.deepEqual(retired,[{entries:[entry],guarded:true},{entries:[entry],guarded:true}], 'failed installation and recovery both retire connections before admission reopens')
   assert.equal(runtime!.getOperation(failed.id).state,'installing');assert.equal(runtime!.getOperation(failed.id).installationEffect,'unverified')
   await runtime!.stop();runtime=new ChrysRuntime(options);await runtime.initialize();await assertIcodeMayStart(entry);await runtime.launchDescriptor();assert.equal((await runtime.operationSnapshot()).operation!.result,'completed')
  })
  await observedOperation(flow,()=>observed.records,{name:'chrys.runtime.upgrade',componentId:'agent-adapter-icode',terminal:'ok',parentOperations:[{name:'chrys.runtime.start',componentId:'agent-adapter-icode'}]},async(assert:Assertions)=>{
   const next=await runtime!.start('2.0.0',catalog);const result=await waitFor(()=>runtime!.operationSnapshot(),s=>!s.active,'next installation completed');assert.equal(result.operation!.id,next.id);assert.equal(result.operation!.result,'completed')
  })
 }finally{await runtime?.stop();await observed.context.fiber.dispose();await rm(root,{recursive:true,force:true})}
})


for (const scenario of ['verified', 'data-changed', 'checkpoint-missing', 'checkpoint-corrupt', 'entry-changed', 'directory-changed', 'legacy-confirmation', 'preparation', 'preparation-first-install', 'preparation-entry-changed', 'preparation-invalid-stage'] as const) caseTest(`iCode restart inspection ${scenario} preserves evidence and admission`, { category: 'unit', reason: 'An isolated executable and real persisted checkpoints exercise automatic installation checks, immutable legacy audit and refusal of changed or missing evidence.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-inspection-evidence-')), entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode'), dataDir = join(root, 'data'), engine = join(root, 'engine'), config = join(root, 'config')
  let runtime: ChrysRuntime | undefined
  try {
    await mkdir(config); await mkdir(join(dataDir, 'operations'), { recursive: true }); await writeFile(join(config, 'settings.yaml'), 'original')
    await writeNativeExecutable(entry, `#!${process.execPath}\nconsole.log('2.0.0')`)
    const id = randomUUID(), at = new Date().toISOString(), dataPaths = { config, sessionRoot: join(root, 'sessions') }
    const preparation = scenario.startsWith('preparation')
    if (scenario === 'preparation-first-install') await rm(entry)
    if (!preparation) await saveUserDataCheckpoint(dataDir, id, await snapshotUserData(dataPaths))
    const proof = await captureInstallationProof({ entry, root: engine, dataPaths, dataOperationId: id, version: '2.0.0', effect: preparation ? 'unchanged' : 'target-verified', ...(preparation ? { preparationOnly: true as const } : {}) })
    if (!preparation) proof.dataIdentity = await captureDataIdentity(dataPaths)
    const op: Omit<ChrysUpgradeOperation, 'state'> & { phase: string } = { id, toVersion: '2.0.0', phase: preparation ? 'waiting-for-idle' : 'verifying', startedAt: at, previousMethod: scenario === 'preparation-first-install' ? 'none' : 'pyapp', installationEntry: entry, installationEffect: 'unverified', cleanupComplete: false, proof }
    if (scenario === 'verified' && process.platform === 'win32') proof.entry = join(root, 'ICODE.EXE')
    if (preparation) await writeFile(join(config, 'settings.yaml'), 'last write before session exit')
    if (scenario === 'preparation-invalid-stage') op.phase = 'installing'
    if (scenario === 'directory-changed') { await rename(config, config + '-original'); await mkdir(config); await writeFile(join(config, 'settings.yaml'), 'original') }
    if (scenario === 'data-changed') await writeFile(join(config, 'settings.yaml'), 'external change')
    if (scenario === 'checkpoint-missing') await rm(join(dataDir, 'operations', `${id}.data.json`))
    if (scenario === 'checkpoint-corrupt') await writeFile(join(dataDir, 'operations', `${id}.data.json`), '{broken')
    if (scenario === 'entry-changed' || scenario === 'preparation-entry-changed') await writeNativeExecutable(entry, `#!${process.execPath}\nconsole.log('2.0.0'); // replaced executable`)
    if (scenario === 'legacy-confirmation') { op.phase = 'completed'; op.actualVersion = '2.0.0'; op.completedAt = at; op.cleanupComplete = true; op.installationEffect = 'target-verified'; delete op.proof; op.confirmation = { source: 'local-operator', outcome: 'completed', confirmedAt: at, expectedUpdatedAt: at, evidence: 'old declaration' } }
    await writeFile(join(dataDir, 'operations', 'history.json'), JSON.stringify([op]))
    runtime = new ChrysRuntime({ dataDir, binaryPath: entry, runtimeRoot: engine, processBlockers: async () => [], gateway: { async download() { throw new Error('inspection cannot install') } } })
    if (scenario === 'preparation-invalid-stage') { await assert.rejects(runtime.initialize(), /invalid iCode operation history/); await assert.rejects(runtime.stop(), /invalid iCode operation history/); runtime = undefined; return }
    await runtime.initialize(); const result = await waitFor(() => runtime!.operationSnapshot(), value => !value.active, 'automatic inspection settled')
    if (scenario === 'verified') { assert.equal(result.operation!.result, 'completed'); assert.equal(result.operation!.installationEffect, 'target-verified'); await assertIcodeMayStart(entry) }
    else if (scenario === 'preparation' || scenario === 'preparation-first-install' || scenario === 'preparation-entry-changed') {
      assert.equal(result.operation!.result, 'failed'); assert.equal(result.operation!.installationEffect, 'unchanged'); assert.equal(result.operation!.cleanupComplete, true); assert.equal(result.actions.retry, true)
      assert.equal(result.actions.abandon, true)
      assert.equal(result.operation?.control, undefined)
      assert.equal(await readFile(join(dataDir, 'operations', 'history.v1.json'), 'utf8'), JSON.stringify([op]))
      await assertIcodeMayStart(entry)
      assert.equal(await readFile(join(config, 'settings.yaml'), 'utf8'), 'last write before session exit')
      assert.equal(existsSync(join(dataDir, 'operations', `${id}.data.json`)), false, 'preparation does not invent a baseline from current data')
    } else {
      assert.equal(result.operation!.state, 'installing'); assert.equal(result.operation!.installationEffect, 'unverified'); assert.equal(result.actions.retry, false)
      await assert.rejects(assertIcodeMayStart(entry), /核对|review|verification/)
      if (scenario === 'data-changed') assert.deepEqual(result.operation!.issue!.changedFiles, [join(config, 'settings.yaml')])
      if (scenario === 'legacy-confirmation') {
        assert.equal(result.operation!.checkOf, id); assert.deepEqual(runtime.getOperation(id).confirmation, op.confirmation)
        const saved = JSON.parse(await readFile(join(dataDir, 'operations', 'upgrade.json'), 'utf8')).records; assert.deepEqual(saved[0].confirmation, op.confirmation); assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'operations', 'history.v1.json'), 'utf8')), [op]); assert.equal(saved.length, 2)
      }
    }
    const controls = result.operation!.controls ?? []
    assert.equal(controls.length, 0, 'automatic inspection preserves the manual receipts')
    const inspection = result.operation!.control
    assert.equal(inspection?.kind, preparation ? undefined : 'reconcile')
    for (let count = 0; count < 5; count++) {
      const current: ChrysUpgradeOperation = (await runtime.operationSnapshot()).operation!
      assert.deepEqual(current.controls ?? [], controls)
      assert.deepEqual(current.control, inspection)
    }
  } finally { await runtime?.stop(); await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode coalesces concurrent discovery reads without crossing fresh requests or queued operations', {
  category: 'trace-contract', reason: 'Real lifecycle traces in an isolated empty installation count native discovery calls and verify ordering.',
}, async () => {
  Object.assign(globalThis, { BUNDLE_VERSION: 'test' })
  const { createChrysLifecycle } = await import('../../../domain/agent-adapter-icode/src/client/lifecycle.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-concurrent-discovery-'))
  const observed = observedTestContext('icode-concurrent-discovery')
  const keys = ['ICODE_CHRYS_HOME', 'ICODE_CHRYS_BINARY'] as const
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    process.env.ICODE_CHRYS_HOME = join(root, 'isolated')
    process.env.ICODE_CHRYS_BINARY = join(root, 'isolated', 'bin', process.platform === 'win32' ? 'icode.exe' : 'icode')
    const lifecycle = await createChrysLifecycle(observed.context, { dataDir: join(root, 'state') })
    const probe = () => lifecycle.probeStatus()
    const status = () => lifecycle.call({ action: 'status' })
    const results = await Promise.all([probe(), probe(), status(), status(), lifecycle.call({ action: 'status', fresh: true }), status(),
      probe(), lifecycle.call({ action: 'operation-current' }), probe()])
    assert.deepEqual(results[0], results[1])
    assert.deepEqual(results[2], results[3])
    const calls = observed.records.filter(record => record.name === 'chrys.runtime.call')
    assert.equal(calls.length, 7)
    assert.equal(calls.filter(record => record.attributes?.action === 'adapter.probe').length, 3)
    assert.ok(calls.every(record => Number(record.attributes?.queueMs) >= 0))
    const [full, first, second] = await Promise.all([probe(), lifecycle.probeStatus(true), lifecycle.probeStatus(true)])
    assert.ok('installed' in full.status)
    assert.deepEqual(Object.keys(first.status), ['discovery'])
    assert.deepEqual(first, second)
    assert.equal(observed.records.filter(record => record.name === 'chrys.runtime.call').length, 9)
  } finally {
    for (const key of keys) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const count of [127, 128]) caseTest(`iCode startup inspection preserves ${count} control receipts across activations`, {
  category: 'unit', reason: 'Persisted missing evidence must block execution while allowing inspection and explicit recovery without exhausting the manual ledger.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-history-')), entry = join(root, 'icode')
  const file = join(root, 'operations', 'history.json'), at = new Date().toISOString()
  const original: Omit<ChrysUpgradeOperation, 'state'> & { phase: string } = {
    id: randomUUID(), startedAt: at, toVersion: '2.0.0', phase: 'pending-confirmation', installationEntry: entry, installationEffect: 'unverified',
    controls: Array.from({ length: count }, () => ({ id: randomUUID(), kind: 'reconcile', state: 'failed', startedAt: at, completedAt: at })),
  }
  try {
    await mkdir(dirname(file))
    await writeFile(file, JSON.stringify([original]))
    let firstCheck: string | undefined
    for (let i = 0; i < 3; i++) {
      const runtime = new ChrysRuntime({ dataDir: root, binaryPath: entry, gateway: { async download() { throw new Error('unexpected download') } } })
      try {
        await runtime.initialize()
        const snapshot = await waitFor(() => runtime.operationSnapshot(), s => !s.active, 'startup check')
        const op = snapshot.operation!
        assert.equal(op.state, 'installing')
        assert.equal(op.issue?.code, 'evidence-missing')
        assert.equal(op.controls?.length, count === 128 ? 0 : 127)
        if (count === 128) {
          assert.equal(op.checkOf, original.id)
          assert.deepEqual(runtime.getOperation(original.id).controls, original.controls)
          assert.deepEqual(JSON.parse(await readFile(join(dirname(file), 'history.v1.json'), 'utf8'))[0], original)
        } else assert.deepEqual(op.controls, original.controls)
        assert.equal(snapshot.actions.reconcile, true)
        await assert.rejects(assertIcodeMayStart(entry), /核对|review|verification/)
        if (i === 0) firstCheck = op.control?.id
        assert.ok(firstCheck)
        assert.equal(op.control?.id, firstCheck)
        if (i === 2) {
          const request = { action: 'operation-reconcile' as const, operationId: op.id, requestId: randomUUID() }
          await runtime.controlOperation(request)
          await waitFor(() => runtime.operationSnapshot(), s => !s.active, 'manual check')
          await runtime.controlOperation(request)
          assert.equal((await runtime.operationSnapshot()).operation?.controls?.length, count === 128 ? 1 : 128)
          if (count === 127) {
            await runtime.abandonOperation(op.id)
            const inspect = { ...request, requestId: randomUUID() }
            await runtime.controlOperation(inspect)
            const released = await waitFor(() => runtime.operationSnapshot(), s => !s.active, 'current installation checked')
            assert.equal(released.actions.reconcile, false)
            assert.equal(released.operation?.control?.id, inspect.requestId)
            assert.equal(released.operation?.control?.state, 'completed')
            assert.equal(released.operation?.controls?.length, 128)
            assert.equal((await runtime.controlOperation(inspect)).operation?.revision, released.operation?.revision)
          }
        }
      } finally { await runtime.stop() }
    }
    assert.equal(JSON.parse(await readFile(join(dirname(file), 'upgrade.json'), 'utf8')).records.length, count === 128 ? 2 : 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode diagnostics page real logs with credential redaction and related immutable tasks', { category: 'unit', reason: 'Real local files verify bounded diagnostic reads, truncation boundaries, immutable history and secret redaction without uploading logs.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-diagnostic-page-')), id = randomUUID(), parent = randomUUID(), at = new Date().toISOString()
  const op: ChrysUpgradeOperation = { id, recoveryOf: parent, state: 'finished', result: 'failed', startedAt: at, completedAt: at, toVersion: '2.0.0', error: 'api_key=secret-one' }
  const history = new Map<string, ChrysUpgradeOperation>([[parent, { ...op, id: parent, recoveryOf: undefined }], [id, op]])
  try {
    await mkdir(join(root, 'diagnostics')); await writeFile(join(root, 'diagnostics', `${id}.log`), 'Authorization: Bearer secret-two\nhttps://user:secret-three@example.test/log?token=secret-four\n' + 'password=' + 's'.repeat(70_000) + '\ninstaller exit 19\n')
    let offset: number | undefined = 0, text = '', pages = 0
    do { const page = await operationDiagnostics(root, op, history, offset); assert.ok(page.text.length <= 33_000); text += page.text; offset = page.nextOffset; pages++; assert.match(page.error!, /redacted/); assert.equal(page.related[0].id, parent) } while (offset !== undefined && pages < 10)
    assert.ok(pages > 1); assert.equal(offset, undefined); assert.match(text, /installer exit 19/); assert.doesNotMatch(text, /secret-(?:one|two|three|four)|s{20}/)
    assert.equal(op.error, 'api_key=secret-one'); await assert.rejects(operationDiagnostics(root, op, history, -1), /偏移无效/)
    const absent = await operationDiagnostics(root, { ...op, id: randomUUID() }, history); assert.match(absent.text, /尚未生成进程日志/)
  } finally { await rm(root, { recursive: true, force: true }) }
})


caseTest('iCode command environment maintenance excludes upgrades, uninstall and target rebinding', { category: 'unit', reason: 'A delayed command-environment writer isolates admission and shutdown ordering; native PATH behavior is covered by the platform command-environment tests.' }, async (_t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-environment-gate-')), entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode')
  const runtime = new ChrysRuntime({ dataDir: root, binaryPath: entry, runtimeRoot: join(root, 'engine'), gateway: { async download() { throw new Error('unexpected download') } } })
  let release!: () => void, entered = false
  const held = new Promise<void>(resolve => { release = resolve })
  _t.mock.method(runtime as any, 'configureCommandEnvironment', async () => { entered = true; await held; return { state: 'ready', directory: root } })
  try {
    runtime.adoptInstallation(entry, 'pyapp', undefined, undefined, '1.0.0')
    const configuring = runtime.configureEnvironment(); await waitFor(() => entered, Boolean, 'command environment writer started')
    assert.equal((await runtime.operationSnapshot()).active, true)
    await assert.rejects(runtime.start('2.0.0'), /already running/)
    await assert.rejects(runtime.uninstall(), /operation is active/)
    await assert.rejects(runtime.configureEnvironment(), /maintenance is active/)
    assert.throws(() => runtime.adoptInstallation(join(root, 'other'), 'pyapp'), /check is active/)
    const stopping = runtime.stop(); release(); await configuring; await stopping
    assert.equal(runtime.entry(), entry); assert.equal((await runtime.operationSnapshot()).active, false)
  } finally { release(); await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

caseTest('ChrysRuntime chooseDirectory and launch delegate through active remoteDesktop on headless Linux', { category: 'unit', reason: 'P1 regression guard: when remoteDesktop is attached via ambient handle on remote-headless Linux, ChrysRuntime.chooseDirectory and ChrysRuntime.launch must route through chooseLocalDirectory and startLocalTerminal rather than failing with macOS-only or local terminal discovery errors.' }, async () => {
  const { setActiveRemoteDesktop } = await import('../../../../framework/shared/plugin-contracts/remote-delegation.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-remote-desktop-runtime-'))
  const workspace = join(root, 'workspace')
  const entry = join(root, 'icode')
  await mkdir(workspace, { recursive: true })
  await writeFile(entry, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const launched: Array<{ cwd: string; command: string; args: string[]; terminal?: string; toolName?: string }> = []
  let chosenInput: string | undefined
  const runtime = new ChrysRuntime({
    dataDir: root,
    binaryPath: entry,
    runtimeRoot: join(root, 'engine'),
    platform: 'linux',
    gateway: { async download() { throw new Error('unexpected download') } },
  })
  setActiveRemoteDesktop({
    endpointId: 'ep-icode-test',
    async listTerminals() {
      return { platform: 'win32', terminals: [{ id: 'windows-terminal-pwsh', name: 'Windows Terminal' }], selectedTerminal: 'windows-terminal-pwsh' }
    },
    async selectTerminal() {},
    async launchTerminal(request) {
      launched.push(request)
      return { launched: true, message: 'launched via desktop' }
    },
    async chooseDirectory(initialPath) {
      chosenInput = initialPath
      return workspace
    },
  })
  try {
    const picked = await runtime.chooseDirectory(root)
    assert.equal(chosenInput, root)
    assert.deepEqual(picked, { cancelled: false, cwd: workspace })

    await runtime.launch(workspace)
    assert.equal(launched.length, 1)
    assert.equal(launched[0]!.cwd, workspace)
    assert.equal(launched[0]!.command, '/bin/sh')
    assert.equal(launched[0]!.terminal, 'windows-terminal-pwsh')
    assert.equal(launched[0]!.toolName, 'iCode')
    assert.equal(launched[0]!.args.length, 1)
    const scriptBody = await readFile(launched[0]!.args[0]!, 'utf8')
    assert.ok(scriptBody.includes(entry))
  } finally {
    setActiveRemoteDesktop(undefined)
    await runtime.stop()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Legacy and interrupted preparation receipts release configuration without running a second installation', {
  category: 'unit', reason: 'Exercises history restoration, native admission and the selected configuration guard with isolated launchers and user data.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-history-config-'))
  const entry = join(await realpath(root), process.platform === 'win32' ? 'icode.exe' : 'icode')
  const configRoot = join(root, 'config'), target = { entry, target: entry, version: '3.0.0', configRoot }
  const at = new Date().toISOString()
  try {
    await writeFile(entry, 'manually upgraded')
    await mkdir(configRoot)
    await writeFile(join(configRoot, 'settings.yaml'), 'preserve')
    for (const record of [
      { phase: 'failed', failedPhase: 'downloading', completedAt: at, error: 'fetch failed' },
      { phase: 'failed', failedPhase: 'downloading', completedAt: at, installationEffect: 'unchanged', cleanupComplete: false },
      { phase: 'pending-confirmation', lastRecordedPhase: 'failed', failedPhase: 'downloading', installationEffect: 'unverified', cleanupComplete: false },
      { phase: 'downloading', installationEffect: 'unchanged', cleanupComplete: false },
      { phase: 'verified' }, { phase: 'waiting-for-idle' },
    ]) {
      const dataDir = join(root, randomUUID()), history = join(dataDir, 'operations', 'history.json')
      const id = randomUUID()
      const saved = JSON.stringify([{ ...record, id, installationEntry: entry, startedAt: at, fromVersion: '1.0.0', toVersion: '2.0.0' }])
      await mkdir(dirname(history), { recursive: true })
      await writeFile(history, saved)
      let downloads = 0
      const options = { dataDir, binaryPath: entry, gateway: { async download() { downloads++; throw new Error('unexpected') } } }
      const runtime = new ChrysRuntime(options)
      try {
        const snapshot = await runtime.operationSnapshot()
        assert.equal(snapshot.active, false)
        assert.equal(snapshot.actions.retry, true)
        assert.equal(snapshot.actions.abandon, true)
        assert.equal(snapshot.actions.reconcile, false)
        assert.equal(await readFile(join(dirname(history), 'history.v1.json'), 'utf8'), saved)
        await assertIcodeMayStart(entry)
        const status: ChrysConfigurationRuntimeStatus = { installed: true, operation: snapshot.operation,
          discovery: { state: 'single', selected: entry, installations: [{ ...target, method: 'pyapp', environment: {}, paths: { config: { path: configRoot, confidence: 'verified' } } }] } }
        assert.equal(await withSelectedChrys(target, dataDir, async () => ({ status }), () => readFile(join(configRoot, 'settings.yaml'), 'utf8'), { readonly: true }), 'preserve')
        await assert.rejects(runtime.abandonOperation(randomUUID()), /任务已变化/)
        const abandoned = await runtime.abandonOperation(id)
        assert.ok(abandoned.operation?.abandonedAt)
        assert.equal((await runtime.abandonOperation(id)).operation?.revision, abandoned.operation?.revision)
        assert.equal(abandoned.actions.retry, false)
        assert.equal(await readFile(entry, 'utf8'), 'manually upgraded')
      } finally { await runtime.stop() }
      const reopened = new ChrysRuntime(options)
      try {
        assert.equal((await reopened.operationSnapshot()).actions.abandon, false)
        assert.equal(downloads, 0)
      } finally { await reopened.stop() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Abandoning a partially installed iCode keeps the review gate and backup across restart', {
  category: 'unit', reason: 'An installation interruption cannot become safe solely through a task decision.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-abandon-repair-'))
  const entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode')
  const id = randomUUID(), backup = join(root, 'old')
  const options = { dataDir: root, binaryPath: entry, gateway: { async download() { throw new Error('unexpected') } } }
  try {
    await mkdir(join(root, 'operations'))
    await writeFile(backup, 'previous')
    await writeFile(join(root, 'operations', 'history.json'), JSON.stringify([{ id, installationEntry: entry, startedAt: new Date().toISOString(),
      phase: 'installing', toVersion: '2.0.0', installationEffect: 'unverified', cleanupComplete: false, recoveryPath: backup }]))
    for (const first of [true, false]) {
      const runtime = new ChrysRuntime(options)
      try {
        await runtime.initialize()
        if (first) {
          await waitFor(() => runtime.operationSnapshot(), state => !state.active, 'startup inspection finished')
          await runtime.abandonOperation(id)
        }
        const snapshot = await runtime.operationSnapshot()
        assert.equal(snapshot.actions.abandon, false)
        assert.equal(snapshot.actions.retry, false)
        assert.equal(snapshot.actions.reconcile, true)
        await assert.rejects(assertIcodeMayStart(entry), /核对|review/)
        await assert.rejects(runtime.start('2.0.0'), /awaiting confirmation/)
        assert.equal(await readFile(backup, 'utf8'), 'previous')
      } finally { await runtime.stop() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('A retired upgrade request cannot install on delayed delivery and an accepted retry remains idempotent', {
  category: 'unit', reason: 'Checks durable admission, original version and installation binding against real history serialization and an isolated download failure.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-retire-'))
  const entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode')
  const requestId = randomUUID(), retryOf = randomUUID(), retired = randomUUID(), at = new Date().toISOString()
  const catalog = { releases: [{ version: '2.0.0', publishedAt: at, artifacts: [{ id: '2.0.0:' + chrysPlatform(), platform: chrysPlatform(), fileName: 'fixture.zip', size: 1, sha256: 'a'.repeat(64), url: 'https://archive.example/fixture.zip' }] }] }
  let downloads = 0
  const options = { dataDir: join(root, 'data'), binaryPath: entry, runtimeRoot: join(root, 'engine'),
    gateway: { async download() { downloads++; throw new Error('fetch failed') } } }
  let runtime = new ChrysRuntime(options)
  try {
    await writeNativeExecutable(entry, `#!${process.execPath}\nconsole.log('1.0.0')`)
    await mkdir(join(options.dataDir, 'operations'), { recursive: true })
    await writeFile(join(options.dataDir, 'operations', 'history.json'), JSON.stringify([{ id: retryOf, phase: 'downloading', installationEntry: entry, startedAt: at, toVersion: '2.0.0' }]))
    await assert.rejects(runtime.retireRequest('../invalid'), /编号无效/)
    assert.deepEqual(await runtime.retireRequest(retired), { retired: true })
    await runtime.stop()
    runtime = new ChrysRuntime(options)
    await assert.rejects(runtime.start('2.0.0', catalog, { requestId: retired }), /请求已结束/)
    await assert.rejects(runtime.start('3.0.0', catalog, { requestId, retryOf }), /版本已变化/)
    runtime.adoptInstallation(join(root, 'other'), 'pyapp')
    await assert.rejects(runtime.start('2.0.0', catalog, { requestId, retryOf }), /安装位置/)
    runtime.adoptInstallation(entry, 'pyapp', undefined, undefined, '1.0.0')
    assert.equal(downloads, 0)
    await assert.rejects(runtime.start('2.0.0', catalog, { requestId, retryOf, expectedEntry: join(root, 'other') }), /安装位置/)
    const start = () => runtime.start('2.0.0', catalog, { requestId, retryOf, expectedEntry: entry })
    const [first, duplicate] = await Promise.all([start(), start()])
    assert.equal(first.id, duplicate.id)
    assert.equal(first.retryOf, retryOf)
    const result = await waitFor(() => runtime.operationSnapshot(), value => !value.active, 'failed retry finished')
    assert.equal(result.operation?.result, 'failed')
    assert.equal(downloads, 1)
    assert.equal((await runtime.retireRequest(requestId)).operation?.id, first.id)
    await assert.rejects(runtime.start('3.0.0', catalog, { requestId, retryOf }), /请求编号/)
    await assert.rejects(runtime.start('2.0.0', catalog, { requestId, retryOf, expectedEntry: join(root, 'other') }), /请求编号/)
    await runtime.stop()
    runtime = new ChrysRuntime(options)
    assert.equal((await start()).id, first.id)
    assert.equal(downloads, 1)
    assert.equal(runtime.getOperation(retryOf).result, 'failed')
  } finally { await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Legacy iCode results without a cleanup flag cannot be converted into an installation lock by a check', {
  category: 'unit', reason: 'A failed or successful terminal receipt may have no evidence on older clients. A stale check request must not rewrite it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-terminal-'))
  try {
    for (const phase of ['failed', 'completed']) {
      const dataDir = join(root, phase), id = randomUUID(), at = new Date().toISOString()
      const entry = join(dataDir, process.platform === 'win32' ? 'icode.exe' : 'icode')
      const history = join(dataDir, 'operations', 'history.json')
      await mkdir(dirname(history), { recursive: true })
      const saved = JSON.stringify([{ id, phase, installationEntry: entry, toVersion: '2.0.0', actualVersion: phase === 'completed' ? '2.0.0' : undefined, startedAt: at, completedAt: at }])
      await writeFile(history, saved)
      const runtime = new ChrysRuntime({ dataDir, binaryPath: entry, gateway: { async download() { throw new Error('unexpected') } } })
      try {
        const state = await runtime.operationSnapshot()
        assert.equal(state.actions.reconcile, false)
        await assert.rejects(runtime.controlOperation({ action: 'operation-reconcile', operationId: id, requestId: randomUUID() }), /不能执行/)
        assert.equal(await readFile(history, 'utf8'), saved)
        if (phase === 'failed') assert.ok((await runtime.abandonOperation(id)).operation?.abandonedAt)
        await assertIcodeMayStart(entry)
      } finally { await runtime.stop() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Abandoning an interrupted iCode update verifies the current installation without overwriting an external upgrade', {
  category: 'unit', reason: 'Real isolated launchers and persisted evidence distinguish a manual upgrade from missing, broken and unrelated installations. Repeated checks keep a bounded history.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-review-current-'))
  const dataDir = join(root, 'data'), engine = join(root, 'engine')
  const entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode'), other = join(root, 'other', 'icode')
  const paths = { config: join(root, 'config'), sessionRoot: join(root, 'sessions') }
  const history = join(dataDir, 'operations', 'history.json'), backup = join(root, 'previous')
  const options = { dataDir, binaryPath: entry, runtimeRoot: engine, gateway: { async download() { throw new Error('unexpected') } } }
  const original = randomUUID(), at = new Date().toISOString()
  let runtime = new ChrysRuntime(options)
  const settled = () => waitFor(() => runtime.operationSnapshot(), value => !value.active, 'installation check finished')
  try {
    await mkdir(dirname(history), { recursive: true })
    await mkdir(paths.config); await mkdir(paths.sessionRoot)
    await writeFile(backup, 'original program')
    await writeFile(entry, 'old launcher')
    const proof = await captureInstallationProof({ entry, root: engine, dataOperationId: original, version: '2.0.0', effect: 'target-verified', dataPaths: paths })
    const controls = Array.from({ length: 128 }, () => ({ id: randomUUID(), kind: 'reconcile', state: 'failed', startedAt: at, completedAt: at }))
    await writeFile(history, JSON.stringify([{ id: original, phase: 'verifying', installationEntry: entry, toVersion: '2.0.0', startedAt: at, recoveryPath: backup, proof, controls }]))
    await writeNativeExecutable(entry, '#!' + process.execPath + '\nif(process.argv.includes("--version"))console.log("3.0.0");else process.exit(9)')
    const first = await settled()
    assert.equal(first.operation?.issue?.code, 'target-changed')
    assert.equal(first.operation?.checkOf, original)
    assert.deepEqual(runtime.getOperation(original).controls, controls)
    const id = first.operation!.id
    const check = async () => {
      await runtime.controlOperation({ action: 'operation-reconcile', operationId: id, requestId: randomUUID() })
      return settled()
    }
    await runtime.abandonOperation(id)
    runtime.adoptInstallation(other, 'pyapp', undefined, paths, '3.0.0')
    assert.equal((await check()).operation?.issue?.code, 'target-changed')
    await assertIcodeMayStart(other)
    runtime.adoptInstallation(entry, 'pyapp', undefined, paths, '3.0.0')
    assert.equal((await check()).operation?.issue?.code, 'startup-failed')
    await assert.rejects(assertIcodeMayStart(entry), /待核对/)
    await writeNativeExecutable(entry, '#!' + process.execPath + '\nconsole.log("3.0.0")')
    const current = await readFile(entry)
    const result = await check()
    assert.equal(result.actions.reconcile, false)
    assert.equal(result.operation?.actualVersion, '3.0.0')
    assert.equal(result.operation?.toVersion, '2.0.0')
    assert.equal(result.operation?.result, 'failed')
    assert.deepEqual(result.operation?.proof, proof)
    assert.ok(result.operation?.abandonedAt)
    assert.equal(await readFile(backup, 'utf8'), 'original program')
    assert.deepEqual(await readFile(entry), current)
    await runtime.stop(); runtime = new ChrysRuntime(options)
    assert.equal((await settled()).actions.reconcile, false)
    await assertIcodeMayStart(entry)
    const missing = randomUUID()
    await runtime.stop()
    await rm(entry)
    await writeFile(history, JSON.stringify([...JSON.parse(await readFile(history, 'utf8')), { id: missing, installationEntry: entry, phase: 'installing', startedAt: at, toVersion: '2.0.0' }]))
    runtime = new ChrysRuntime(options)
    await settled()
    await runtime.abandonOperation(missing)
    await runtime.controlOperation({ action: 'operation-reconcile', operationId: missing, requestId: randomUUID() })
    assert.equal((await settled()).actions.reconcile, false)
    assert.equal(existsSync(entry), false)
    await assertIcodeMayStart(entry)
  } finally { await runtime.stop(); await rm(root, { recursive: true, force: true }) }
})

flowTest('iCode requires a check when either the upgrade result or the check receipt cannot be saved', {
  category: 'business', timeout: 45_000,
}, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-result-write-'))
  const entry = join(root, process.platform === 'win32' ? 'icode.exe' : 'icode')
  const file = join(root, 'operations', 'upgrade.json')
  const observed = observedTestContext('icode-result-write')
  const runtime = new ChrysRuntime({
    dataDir: root, binaryPath: entry, runtimeRoot: join(root, 'engine'), trace: observed.context.observe,
    processBlockers: async () => [],
    gateway: {
      async call() { await mkdir(file + '.tmp'); throw new Error('catalog unavailable') },
      async download() { throw new Error('unexpected download') },
    },
  })
  try {
    await writeNativeExecutable(entry, '#!' + process.execPath + '\nconsole.log("1.0.0")')
    runtime.adoptInstallation(entry, 'pyapp', undefined, undefined, '1.0.0')
    await observedOperation(flow, () => observed.records, { name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', parentOperations: [{ name: 'chrys.runtime.start', componentId: 'agent-adapter-icode' }] }, async (assert: Assertions) => {
      const { id } = await runtime.start('2.0.0')
      const check = () => runtime.controlOperation({ action: 'operation-reconcile', operationId: id, requestId: randomUUID() })
      const saved = async () => JSON.parse(await readFile(file, 'utf8')).records[0] as ChrysUpgradeOperation
      const expectReview = async (failure: string) => {
        const snapshot = await waitFor(() => runtime.operationSnapshot(), value => !value.active && value.actions.reconcile, failure + ' awaiting review')
        assert.equal(snapshot.operation?.state, 'installing')
        assert.equal(snapshot.operation?.step, undefined)
        assert.equal(snapshot.operation?.result, undefined)
        assert.equal(snapshot.operation?.installationEffect, 'unverified')
        assert.match(snapshot.operation?.error ?? '', /persistence failed/)
        assert.equal(snapshot.actions.retry, false)
        await assert.rejects(assertIcodeMayStart(entry), /待核对/)
        await rm(file + '.tmp', { recursive: true })
      }
      await expectReview('upgrade result')
      assert.equal((await saved()).state, 'preparing')
      const reconcile = (runtime as any).reconcileOperation.bind(runtime)
      t.mock.method(runtime as any, 'reconcileOperation', async (op: ChrysUpgradeOperation) => {
        await reconcile(op)
        await mkdir(file + '.tmp')
      }, { times: 1 })
      await check()
      await expectReview('control result')
      const interrupted = runtime.getOperation(id)
      assert.equal(interrupted.control?.state, 'unknown')
      assert.equal(interrupted.controls?.at(-1)?.state, 'unknown')
      assert.equal((await saved()).control?.state, 'running')
      await check()
      const released = await waitFor(() => runtime.operationSnapshot(), value => !value.active && value.actions.retry, 'verified previous installation')
      assert.equal(released.operation?.result, 'failed')
      assert.equal(released.operation?.installationEffect, 'unchanged')
      assert.equal((await saved()).control?.state, 'completed')
      await assertIcodeMayStart(entry)
    })
  } finally { await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})
