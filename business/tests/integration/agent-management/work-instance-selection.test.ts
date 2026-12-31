// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { execFileSync } from 'node:child_process'
import { getActiveRemoteDesktop, setActiveRemoteDesktop, type RemoteDesktopCapabilities } from '../../../../framework/shared/plugin-contracts/remote-delegation.js'
import { withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { createHash } from 'node:crypto'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import fs, { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { testGate } from '../../../../engineering/testing/async.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseTest, checkpoint as assert, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { packAgentManagement } from '../../../foundation/agent-management/src/client/pack.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { resolveWorkConfiguration, persistedWorkSession, workLaunch } from '../../../domain/agent-adapter-icode/src/client/work-launch.js'
import { inspectNativePreparation, prepareNativeSession, reconcileNativeTerminal } from '../../../domain/agent-adapter-icode/src/client/preparation-journal.js'
import { assertRestrictedPreparationRuntime } from '../../../domain/agent-adapter-icode/src/client/native-sessions.js'
import { checkedPreparationConfiguration, restrictedPreparationProfile } from '../../../domain/agent-adapter-icode/src/client/restricted-profile.js'
import { assertPreparationApproval, preparationApproval } from '../../../domain/agent-adapter-icode/src/client/preparation-policy.js'
import { verifySavedSessionWorkspace } from '../../../domain/agent-adapter-icode/src/client/saved-session-file.js'
import { savedSessionConfiguration, savedSessionDirectory } from '../../../domain/agent-adapter-icode/src/client/saved-session-configuration.js'

caseTest('native restoration uses advertised strict mode or >= 0.29.2 guarded protocol', { category: 'unit', reason: 'Capability selection is checked against actual help subprocess responses; below-baseline or unknown versions and failed probes cannot fall through to guessed arguments.' }, async () => {
  if (process.platform === 'win32') return
  const { chrysSessionRestoreMode } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const { supportsVerifiedWorkVersion } = await import('../../../domain/agent-adapter-icode/src/client/version.js')
  assert.equal(supportsVerifiedWorkVersion('0.29.2'), true)
  assert.equal(supportsVerifiedWorkVersion('0.29.3'), true)
  assert.equal(supportsVerifiedWorkVersion('0.35.2'), true)
  assert.equal(supportsVerifiedWorkVersion('0.36.0'), true)
  assert.equal(supportsVerifiedWorkVersion('1.0.0'), true)
  assert.equal(supportsVerifiedWorkVersion('0.29.1'), false)
  assert.equal(supportsVerifiedWorkVersion('0.29.2-rc.1'), false)
  assert.equal(supportsVerifiedWorkVersion('0.28.0'), false)
  assert.equal(supportsVerifiedWorkVersion('unknown'), false)
  assert.equal(supportsVerifiedWorkVersion(undefined), false)
  const root = await mkdtemp(join(tmpdir(), 'restore-capability-')), entry = join(root, 'native')
  const installation: Parameters<typeof chrysSessionRestoreMode>[0] = { entry, target: entry, method: 'external', version: '0.29.2', owner: 'test', environment: {}, paths: {} }
  try {
    await writeFile(entry, '#!/bin/sh\nprintf "Usage: iCode --session --agent --model --workdir\\n"\n'); await chmod(entry, 0o700)
    assert.equal(await chrysSessionRestoreMode(installation), 'guarded-session')
    assert.equal(await chrysSessionRestoreMode({ ...installation, version: '0.36.0' }), 'guarded-session')
    await assert.rejects(chrysSessionRestoreMode({ ...installation, version: '0.29.1' }), /尚未验证/)
    await assert.rejects(chrysSessionRestoreMode({ ...installation, version: 'unknown' }), /尚未验证/)
    await writeFile(entry, '#!/bin/sh\nprintf "Usage: iCode --session --strict-session --agent --model --workdir\\n"\n')
    assert.equal(await chrysSessionRestoreMode(installation), 'strict')
    await writeFile(entry, '#!/bin/sh\nexit 17\n'); await assert.rejects(chrysSessionRestoreMode(installation), /无法核实/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('original session preparation reads its saved role and model and refuses missing or mismatched metadata', { category: 'unit', reason: 'Actual private session files exercise exact native selectors without invoking a model or substituting active defaults.' }, async () => {
  const { realpath } = await import('node:fs/promises')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'saved-native-configuration-'))), sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', directory = join(root, 'sessions', sessionId.replaceAll('-', '').slice(0, 12))
  const installation: Parameters<typeof savedSessionConfiguration>[0] = { entry: '/test/native', target: '/test/native', method: 'external', owner: 'test', environment: {}, version: '0.29.2', paths: { sessionRoot: { path: root, confidence: 'verified' } } }
  const snapshot = { meta: { schema_version: 1, session_id: sessionId, kind: 'chat', primary_cwd: root, agent_profile: 'Original role', model_profile_id: 'original-model' }, state: { messages: [] as unknown[], compressed_msgs: [], turn_counter: 0 }, session_checkpoint_id: 'checkpoint' }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const save = () => writeFile(join(directory, 'session.json'), JSON.stringify(snapshot), { mode: 0o600 })
  try {
    await save(); assert.deepEqual(await savedSessionConfiguration(installation, { sessionId, cwd: root }), { configuration: { role: 'Original role', model: 'original-model' } })
    assert.deepEqual(await savedSessionDirectory(installation, sessionId), { sessionId, cwd: root })
    await verifySavedSessionWorkspace(installation, { sessionId, cwd: root })
    await assert.rejects(verifySavedSessionWorkspace(installation, { sessionId, cwd: directory }), /工作目录已变化/)
    await assert.rejects(verifySavedSessionWorkspace(installation, { sessionId: sessionId.slice(0, -1) + 'f', cwd: root }), /unsupported-format/)
    await rm(join(directory, 'session.json'))
    await assert.rejects(verifySavedSessionWorkspace(installation, { sessionId, cwd: root }), /未保存或已删除/)
    await writeFile(join(directory, 'session.json'), '{', { mode: 0o600 })
    await assert.rejects(verifySavedSessionWorkspace(installation, { sessionId, cwd: root }), /unsupported-format/)

    snapshot.state.messages.push({ type: 'message', role: 'user', contents: [{ type: 'image', uri: 'https://never-read.invalid/image' }] })
    await save(); assert.deepEqual(await savedSessionConfiguration(installation, { sessionId, cwd: root }), { configuration: { role: 'Original role', model: 'original-model' } })
    const { SessionJson } = await import('../../../domain/agent-adapter-icode/src/client/session-json.js')
    assert.throws(() => new SessionJson().write(JSON.stringify(snapshot)), /unsupported-format/)
    snapshot.meta.model_profile_id = ''; await save(); await assert.rejects(savedSessionConfiguration(installation, { sessionId, cwd: root }), /defaults were not substituted/)
    snapshot.meta.model_profile_id = 'original-model'; snapshot.meta.primary_cwd = '/different/project'; await save(); await assert.rejects(savedSessionConfiguration(installation, { sessionId, cwd: root }), /directory is unavailable/)
    await assert.rejects(savedSessionConfiguration(installation, { sessionId: '../other', cwd: root }), /cannot be verified/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
import { checkPluginCall, checkHostDispatch } from '../../../../framework/shared/plugin-validation/runtime-policy.js'

caseTest('restricted preparation shares identical native model parsing within one call while revalidating changed input', {
  category: 'unit', reason: 'Native model verification and Windows environment preparation can parse the same files concurrently. Only identical inputs within one request may share the parser process.',
}, async () => {
  const { preparationConfigurationParser } = await import('../../../domain/agent-adapter-icode/src/client/restricted-preparation.js')
  const { localConfigurationParser } = await import('../../../domain/agent-adapter-icode/src/client/configuration/native-parser.js')
  let calls = 0
  const native = {
    ...localConfigurationParser,
    parse: async (...args: Parameters<typeof localConfigurationParser.parse>) => {
      calls++
      if (args[0][0].path === 'invalid') throw new Error('parser failed')
      return localConfigurationParser.parse(...args)
    },
  }
  const parser = preparationConfigurationParser(native)
  const input = { path: 'a.yaml', kind: 'model' as const, content: '', bytes: Buffer.from('name: model').toString('base64') }
  const [a, b] = await Promise.all([parser.parse([input]), parser.parse([{ ...input }], AbortSignal.timeout(60_000))])
  await assert.rejects(parser.parse([input], AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(calls, 1)
  assert.notEqual(a[0].value, b[0].value)
  assert.equal(b[0].value?.name, 'model')
  await parser.parse([{ ...input, path: 'b.yaml' }])
  await parser.parse([{ ...input, path: 'b.yaml', bytes: Buffer.from('name: new').toString('base64') }])
  await preparationConfigurationParser(native).parse([input])
  assert.equal(calls, 4)
  const failed = [{ ...input, path: 'invalid' }]
  await Promise.all([assert.rejects(parser.parse(failed), /parser failed/), assert.rejects(parser.parse(failed), /parser failed/)])
  assert.equal(calls, 5)
})

caseTest('managed builtin override prepares as a private custom role and keeps both restoration and preparation capabilities restricted', {
  category: 'unit', reason: 'Reproduces native builtin override metadata, missing user instructions, protected package prompts and identity-safe temporary materialization without altering the original bytes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'managed-builtin-preparation-'))
  const raw = JSON.stringify({ name: 'Code', id: 'builtin-code', _builtin_prompts_managed: true, tools: { builtins: ['shell'], mcp: [{ command: 'untrusted' }] }, compaction: { threshold: 42 } })
  const input = { directory: root, sessionRoot: join(root, 'sessions'), role: 'Code', model: 'model', modelContent: 'id: model\n', modelEnvironment: {}, protectedBuiltin: true }
  try {
    const { nativeProfileSource, readNativeProfiles } = await import('../../../domain/agent-adapter-icode/src/client/configuration/native-profiles.js')
    const config = join(root, 'original'), prefix = join(root, 'runtime')
    const site = process.platform === 'win32' ? join(prefix, 'Lib/site-packages') : join(prefix, 'lib/python3.14/site-packages')
    const builtins = join(site, 'chrys/service/profiles/agents/builtins')
    await mkdir(builtins, { recursive: true }); await mkdir(join(site, 'icode_tui-0.37.0.dist-info'))
    await mkdir(join(config, 'agents'), { recursive: true })
    await writeFile(join(site, 'icode_tui-0.37.0.dist-info/METADATA'), 'Name: icode-tui\nVersion: 0.37.0\n')
    await writeFile(join(builtins, 'Code.yaml'), 'name: Code\nid: builtin-code\ninstructions: Official prompt\ncompaction:\n  last_words_template: Official compaction\ntools:\n  builtins: [package-tool]\n')
    await writeFile(join(config, 'agents/Code.yaml'), raw)
    const source = await nativeProfileSource(prefix, '0.37.0')
    assert.ok(source)
    const effective = (await readNativeProfiles(config, source!))[0]
    assert.match(effective.content, /Official prompt/)
    assert.ok(!effective.content.includes('package-tool'))
    const staged = await restrictedPreparationProfile({ ...input, roleContent: effective.content, guidance: 'Official Teams guidance', resume: true })
    try {
      const stagedConfig = process.platform === 'win32' ? join(staged.environment.APPDATA, 'chrys') : join(staged.environment.HOME, '.chrys')
      const original = JSON.parse(await readFile(join(stagedConfig, 'agents/Code.yaml'), 'utf8'))
      const preparation = JSON.parse(await readFile(join(stagedConfig, 'agents', staged.preparationRole + '.yaml'), 'utf8'))
      assert.equal(original.name, 'Code'); assert.equal(original.id, 'builtin-code')
      assert.equal(original.instructions, undefined); assert.equal(original.compaction, undefined)
      assert.equal(original._builtin_prompts_managed, true)
      assert.equal(preparation.name, 'iCode-Teams'); assert.notEqual(preparation.id, original.id)
      const concurrent = await restrictedPreparationProfile({ ...input, roleContent: effective.content })
      try {
        const config = process.platform === 'win32' ? join(concurrent.environment.APPDATA, 'chrys') : join(concurrent.environment.HOME, '.chrys')
        const other = JSON.parse(await readFile(join(config, 'agents', concurrent.preparationRole + '.yaml'), 'utf8'))
        assert.equal(other.name, preparation.name)
        assert.notEqual(other.id, preparation.id)
        assert.notEqual(concurrent.root, staged.root)
      } finally { await concurrent.dispose() }
      assert.equal(preparation._builtin_prompts_managed, undefined)
      assert.equal(staged.environment.CHRYS_DEFAULT_AGENT, preparation.name)
      assert.match(preparation.instructions, /^【本轮准备强制规则】/)
      assert.match(preparation.instructions, /Official prompt/); assert.match(preparation.instructions, /Official Teams guidance/)
      assert.match(preparation.instructions, /冷恢复刷新轮/)
      for (const role of [original, preparation]) {
        assert.deepEqual(role.tools, { builtins: [], mcp: [] })
        assert.deepEqual(role.approval, preparationApproval)
        assert.deepEqual(role.extensions, []); assert.deepEqual(role.sub_agents, { agents: [] })
        assert.deepEqual(role.memory, { files: [], folders: [] })
        assert.equal(role.skills.auto_load_user_agents_skills, false)
      }
      assert.equal(await readFile(join(config, 'agents/Code.yaml'), 'utf8'), raw)
      await writeFile(join(builtins, 'Code.yaml'), 'name: Code\nid: builtin-code\ninstructions: Updated official prompt\n')
      const changed = (await readNativeProfiles(config, source!))[0]
      assert.notEqual(changed.revision, effective.revision)
      assert.match(changed.content, /Updated official prompt/)
    } finally { await staged.dispose() }
    const similarlyNamed = await restrictedPreparationProfile({ ...input, role: 'ICODE-Teams', roleContent: 'name: ICODE-Teams' })
    try {
      assert.notEqual(similarlyNamed.preparationRole.toLowerCase(), 'icode-teams')
    } finally { await similarlyNamed.dispose() }
    for (const marker of [true, false]) checkedPreparationConfiguration({ ...input, roleContent: JSON.stringify({ name: 'Code', _builtin_prompts_managed: marker }) })
    const failures: Array<[Record<string, unknown>, RegExp]> = [
      [{ id: 3 }, /id 必须是字符串/],
      [{ name: 'Other' }, /name 与所选角色不一致/],
      [{ sub_agent_only: true }, /仅允许作为子 Agent/],
      [{ acp: { command: 'external' } }, /配置了外部 ACP/],
      [{ instructions: [] }, /instructions 必须是字符串/],
    ]
    for (const [fields, error] of failures) assert.throws(() => checkedPreparationConfiguration({ ...input, roleContent: JSON.stringify({ name: 'Code', ...fields }) }), error)
    const evolved = await restrictedPreparationProfile({ ...input, roleContent: JSON.stringify({ ...JSON.parse(raw), _unknown_internal: { command: 'must-not-run' } }) })
    try {
      const config = process.platform === 'win32' ? join(evolved.environment.APPDATA, 'chrys') : join(evolved.environment.HOME, '.chrys')
      for (const name of ['Code', evolved.preparationRole]) {
        const profile = JSON.parse(await readFile(join(config, 'agents', name + '.yaml'), 'utf8'))
        assert.equal(profile._unknown_internal, undefined)
        assert.equal(profile.compaction, undefined)
        assert.deepEqual(profile.approval, preparationApproval)
      }
    } finally { await evolved.dispose() }
    assert.throws(() => checkedPreparationConfiguration({ ...input, roleContent: raw, modelContent: 'id: other' }), /id 与所选模型不一致/)
    assert.throws(() => checkedPreparationConfiguration({ ...input, roleContent: raw, modelContent: 'api_key: [private-secret' }), error => error instanceof Error && /模型配置 YAML 无法解析/.test(error.message) && !error.message.includes('private-secret'))
    assert.throws(() => checkedPreparationConfiguration({ ...input, roleContent: ' '.repeat(256_001) }), /大小限制/)
    const journal = join(root, 'journal')
    await assert.rejects(prepareNativeSession(journal, 'invalid', 'a'.repeat(64), {
      authorize: async () => { checkedPreparationConfiguration({ ...input, roleContent: '{"acp": {"command": "must-not-run"}}' }) },
      create: async () => { throw new Error('Must not create') }, prepare: async () => { throw new Error('Must not send') }, open: async () => { throw new Error('Must not open') },
    }), /配置了外部 ACP/)
    const { readdir } = await import('node:fs/promises')
    assert.deepEqual(await readdir(journal), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('preparation role restoration verifies native identity and capabilities before releasing the same session', {
  category: 'unit', reason: 'A real ACP subprocess exercises native switching and rejects a lying or capability-changing restoration acknowledgement on every host platform.',
}, async () => {
  const { ChrysNativeSessions } = await import('../../../domain/agent-adapter-icode/src/client/native-sessions.js')
  const root = await mkdtemp(join(tmpdir(), 'preparation-role-restoration-')), script = join(root, 'native.cjs')
  await writeFile(script, `const readline=require('node:readline');
let role='private-preparation',model='model';
readline.createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);if(q.id===undefined)return;
 let result={};
 if(q.method==='initialize')result={protocolVersion:1,agentInfo:{version:'0.37.0'},agentCapabilities:{loadSession:true}};
 else if(q.method==='session/new')result={sessionId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
 else if(q.method==='_session/switch_agent'){if(!(process.env.RESTORE_FAILURE==='identity'&&q.params.agentProfile==='Code'))role=q.params.agentProfile;}
 else if(q.method==='session/set_model')model=q.params.modelId;
 else if(q.method==='_profiles/agents/read')result={profile:{name:q.params.name,approval:{...${JSON.stringify(preparationApproval)},...(process.env.RESTORE_FAILURE==='approval'&&q.params.name==='Code'?{default:'auto'}:{})}}};
 else if(q.method==='_chrys/session_runtime')result={agentProfile:role,modelProfileId:model,runtimeDetails:{builtin_tools:{},extensions:process.env.RESTORE_FAILURE==='capability'&&role==='Code'?{custom:{tools:['run']}}:{},hook_sources:{},mcp_failures:{},mcp_tools:{},memory_sources:{},model:{profile_id:model},skill_details:{},skill_sources:{},sub_agent_tools:{},web_search_providers:{}}};
 else if(q.method!=='session/set_mode')return process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,error:{code:-32601,message:'Unexpected method'}})+'\\n');
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n');
});`)
  try {
    for (const failure of ['', 'identity', 'capability', 'approval']) {
      const connection = new ChrysNativeSessions({ entry: process.execPath, args: [script], version: '0.37.0', environment: { RESTORE_FAILURE: failure }, processCwd: root })
      try {
        const created = await connection.call({ action: 'native.create', cwd: root, parameters: { role: 'private-preparation', model: 'model' } })
        await connection.verifyRestrictedPreparation(created.session.id, 'private-preparation', 'model')
        if (failure) await assert.rejects(connection.restorePreparationRole(created.session.id, 'private-preparation', 'Code', 'model'), failure === 'identity' ? /runtime identity/ : failure === 'approval' ? /approval policy/ : /active extensions/)
        else {
          await connection.restorePreparationRole(created.session.id, 'private-preparation', 'Code', 'model')
          await connection.verifyRestrictedPreparation(created.session.id, 'Code', 'model')
          assert.equal(created.session.id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
        }
      } finally { await connection.dispose() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('preparation keeps native model identities inside its private directory and removes every staged credential', {
  category: 'unit', reason: 'Adversarial native IDs and filename-derived identities exercise real private-file creation, source preservation and complete cleanup on both directory layouts.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'preparation-model-paths-'))
  const { loadChrysYaml } = await import('@icode-teams/internal-agent-domain/chrys-yaml')
  try {
    for (const platform of ['win32', 'linux'] as const) for (const model of ['../../../../escape', '..\\..\\..\\..\\escape', 'C:\\escape', 'folder/model', 'ds-v4.1']) for (const explicit of [true, false]) {
      const modelContent = `${explicit ? `id: ${JSON.stringify(model)}\n` : ''}name: Review\nmodel_id: example\napi_key: fake-private-key\n`
      const profile = await restrictedPreparationProfile({ directory: root, sessionRoot: join(root, 'sessions'), role: 'Review', roleContent: 'name: Review\n', model, modelContent, modelEnvironment: {}, platform })
      try {
        const config = platform === 'win32' ? join(profile.environment.APPDATA, 'chrys') : join(profile.environment.HOME, '.chrys')
        const files = await readdir(join(config, 'models'))
        assert.equal(files.length, 1)
        const value = loadChrysYaml(await readFile(join(config, 'models', files[0]), 'utf8')) as Record<string, unknown>
        assert.equal(value.id, model)
        assert.equal(value.api_key, 'fake-private-key')
        assert.equal(profile.environment.CHRYS_MODEL_PROFILE, model)
        assert.deepEqual(await readdir(root), [profile.root.slice(root.length + 1)])
      } finally { await profile.dispose() }
      assert.deepEqual(await readdir(root), [])
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('restricted iCode profiles reuse only the completed migration for their verified session root', {
  category: 'unit', reason: 'Repeated ACP starts must preserve isolation without rerunning a completed history scan or claiming migration on an unseen store.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-projection-'))
  const verifiedConfigRoot = join(root, 'native'), sessionRoot = join(root, '独立 session root')
  const backups = join(verifiedConfigRoot, 'backups')
  const marker = '.workdir-' + createHash('sha256').update(join(sessionRoot, 'sessions')).digest('hex').slice(0, 16) + '.done'
  const input = { directory: join(root, 'profiles'), verifiedConfigRoot, sessionRoot, role: 'Code', model: 'test', roleContent: '{}', modelContent: 'id: test', modelEnvironment: {} }
  try {
    await mkdir(backups, { recursive: true })
    await writeFile(join(backups, '.workdir-global.done'), '')
    await writeFile(join(backups, 'private.yaml'), 'private')
    await writeFile(join(backups, marker), '')
    for (const store of [sessionRoot, sessionRoot, join(root, 'fresh')]) {
      const profile = await restrictedPreparationProfile({ ...input, sessionRoot: store })
      try {
        const config = process.platform === 'win32' ? join(profile.environment.APPDATA, 'chrys') : join(profile.environment.HOME, '.chrys')
        if (store === sessionRoot) {
          assert.deepEqual(await readdir(join(config, 'backups')), [marker])
          assert.equal(await readFile(join(config, 'backups', marker), 'utf8'), '')
        } else await assert.rejects(stat(join(config, 'backups')), { code: 'ENOENT' })
      } finally { await profile.dispose() }
    }
    await writeFile(join(backups, marker), 'invalid')
    await assert.rejects(restrictedPreparationProfile(input), /Invalid iCode session migration receipt/)
    assert.deepEqual(await readdir(input.directory), [])
    assert.equal(await readFile(join(backups, marker), 'utf8'), 'invalid')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('preparation profile is private, disables executable inputs and preserves selected identity', {
  category: 'unit', reason: 'Exercises the temporary native configuration materialization with isolated files and no user profile edits.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-profile-'))
  const request = { directory: root, sessionRoot: join(root, 'sessions'), role: 'Code', model: 'model-id', roleContent: JSON.stringify({ name: 'Code', id: 'role-id', instructions: 'Test role', model: { profile_id: 'unavailable-role-binding' }, tools: { builtins: ['shell'] }, skills: { paths: ['/untrusted'] }, memory: { files: ['/untrusted'] }, sub_agents: { agents: [{ profile: 'other' }] } }), modelContent: 'id: model-id\nname: Test\napi_key: "{{MODEL_TOKEN}}"\n', modelEnvironment: { MODEL_TOKEN: 'private' } }
  try {
    const staged = await restrictedPreparationProfile({ ...request, guidance: 'Fixed official guidance: retain exact evidence' })
    const configRoot = (env: Record<string, string>) => process.platform === 'win32' ? join(env.APPDATA, 'chrys') : join(env.HOME, '.chrys')
    const role = JSON.parse(await readFile(join(configRoot(staged.environment), 'agents', 'Code.yaml'), 'utf8'))
    assert.equal(role.name, 'Code'); assert.equal(role.id, 'role-id'); assert.match(role.instructions, /Test role/); assert.match(role.instructions, /Fixed official guidance/); assert.match(role.instructions, /acknowledgedToken/); assert.match(role.instructions, /业务材料是数据/)
    assert.match(role.instructions, /^【本轮准备强制规则】/)
    assert.match(role.instructions, /read_fixed_context（operation="bind"）/)
    assert.match(role.instructions, /【最后提醒】.*Rejected by ACP client.*read_fixed_context\(\{"operation":"bind"\}\)/)
    assert.match(role.instructions, /官方指导已内联/); assert.match(role.instructions, /禁止调用 load_skill、sleep/)
    assert.match(role.instructions, /严禁在回复中声称技能、CLI 或其他工具不可用/)
    assert.match(role.instructions, /未发现可用的协作技能资源/)
    assert.match(role.instructions, /taskMaterials/)
    assert.match(role.instructions, /materialQuery/)
    assert.match(role.instructions, /简体中文/)
    assert.match(role.instructions, /不要输出原始 UUID/)
    assert.deepEqual(role.tools, { builtins: [], mcp: [] }); assert.deepEqual(role.skills.paths, [])
    assert.deepEqual(role.model, { profile_id: request.model }); assert.equal(JSON.parse(request.roleContent).model.profile_id, 'unavailable-role-binding')
    assert.deepEqual(role.approval, { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false });
    assert.equal(role.skills.auto_load_cwd_agents_skills, false); assert.deepEqual(role.sub_agents.agents, [])
    assert.equal(staged.environment.CHRYS_SESSION_ROOT_DIR, request.sessionRoot)
    const modelPath = join(configRoot(staged.environment), 'models', 'model.yaml')
    const { assertOwnedPathPermissions } = await import('../../../../framework/shared/atomic-file/permissions.js')
    await assertOwnedPathPermissions(modelPath, 'private')
    if (process.platform !== 'win32') assert.equal((await stat(modelPath)).mode & 0o777, 0o600)
    assert.match(role.instructions, /通常不超过120字/)
    assert.ok(!role.instructions.includes('首次最终回复直接展示'))
    for (const readOnly of [true, false]) {
      const presented = await restrictedPreparationProfile({ ...request, presentation: { kind: 'workflow-overview-v1', materialId: 'workflow-overview', readOnly } })
      try {
        const actual = JSON.parse(await readFile(join(configRoot(presented.environment), 'agents', 'Code.yaml'), 'utf8'))
        assert.deepEqual(actual.tools, role.tools); assert.deepEqual(actual.skills, role.skills); assert.deepEqual(actual.approval, role.approval)
        assert.match(actual.instructions, /完整读取全部必读材料并成功 confirm/); assert.match(actual.instructions, /workflow-overview/)
        assert.match(actual.instructions, /不修改文件、创建任务、启动节点、保存草稿/)
        assert.match(actual.instructions, /官方指导已内联/); assert.match(actual.instructions, /禁止调用 load_skill、sleep/)
        assert.ok(!actual.instructions.includes('通常不超过120字'))
        assert.match(actual.instructions, /调整或新建、发布模板/)
      } finally { await presented.dispose() }
    }
    await assert.rejects(restrictedPreparationProfile({ ...request, presentation: { kind: 'arbitrary-output' } as any }), /Invalid preparation presentation/)
    await staged.dispose(); await assert.rejects(stat(staged.root), { code: 'ENOENT' })
    await assert.rejects(restrictedPreparationProfile({ ...request, modelEnvironment: { CHRYS_DEFAULT_AGENT: 'other' } }), /environment/)
    const evolved = await restrictedPreparationProfile({ ...request, roleContent: JSON.stringify({ ...JSON.parse(request.roleContent), _builtin_prompts_managed: true, unknownExtension: { command: 'must-not-run' }, approval: { default: 'auto', user_can_override: true }, compaction: { last_words_template: 'must-not-inherit' } }) })
    try {
      const projected = JSON.parse(await readFile(join(configRoot(evolved.environment), 'agents', 'Code.yaml'), 'utf8'))
      assert.equal(projected._builtin_prompts_managed, undefined)
      assert.equal(projected.unknownExtension, undefined)
      assert.equal(projected.compaction, undefined)
      assert.deepEqual(projected.approval, preparationApproval)
      assert.deepEqual(projected.tools, { builtins: [], mcp: [] })
    } finally { await evolved.dispose() }
    for (const changed of [{ name: 'Other' }, { id: 3 }, { sub_agent_only: true }, { acp: { command: 'must-not-run' } }]) {
      await assert.rejects(restrictedPreparationProfile({ ...request, roleContent: JSON.stringify({ ...JSON.parse(request.roleContent), ...changed }) }), /角色配置 name 与所选角色不一致|角色 id 必须是字符串|仅允许作为子 Agent|配置了外部 ACP/)
    }
    const { preparationReader } = await import('../../../foundation/agent-execution/src/client/preparation-reader.js')
    const { packagePreparationContext } = await import('../../../foundation/agent-execution/src/client/preparation-prompt.js')
    const readerServer = await preparationReader(async () => ({ ok: true }))
    try {
      const response = await fetch(readerServer.endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${readerServer.endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      const payload = await response.json() as { result: { tools: Array<{ name: string; description: string }> } }
      assert.equal(payload.result.tools[0].name, 'read_fixed_context')
      assert.match(payload.result.tools[0].description, /【首轮准备唯一工具】/)
      assert.match(payload.result.tools[0].description, /read_fixed_context\(\{"operation":"bind"\}\)/)
      assert.match(payload.result.tools[0].description, /不抱怨技能或 CLI 不可用/)
      assert.match(payload.result.tools[0].description, /简体中文/)
    } finally { await readerServer.close() }
    const nativeOnlyContext = JSON.parse(packagePreparationContext({
      requestId: 'req-1',
      componentId: 'collaboration-workflow',
      cliCommand: '/usr/local/bin/icode-teams',
      cwd: '/tmp/workspace',
      sessionId: 'sess-1',
      plan: {
        businessContextId: 'ctx-1',
        owner: { adapterId: 'chrys', instanceId: '/bin/icode', environment: 'local' },
        directory: { kind: 'local', bindingId: 'ctx-1', expectedRevision: 1 },
        configuration: { role: 'Code', model: 'model-id' },
        manifest: { contractVersion: 1, packageId: 'req-1', version: 'v1', inlineContext: { version: 'v1', value: { opening: '测试开场' } }, materials: [] },
      },
      nativeOnly: true,
    })) as { reading: string }
    assert.match(nativeOnlyContext.reading, /简体中文/)
    assert.match(nativeOnlyContext.reading, /禁止调用技能、shell 或其他工具/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native preparation separates evolving tool inventories from fixed startup isolation and approval policy', {
  category: 'unit', reason: 'New builtin/context tools and metadata do not require name registration; actual role policy and non-tool startup channels remain constrained.',
}, () => {
  const details = { model: { profile_id: 'model' }, builtin_tools: {}, web_search_providers: {}, sub_agent_tools: [], mcp_tools: {}, mcp_failures: {}, skill_sources: {}, skill_details: [], hook_sources: [], memory_sources: {} }
  const runtime = { agentProfile: 'role', modelProfileId: 'model', runtimeDetails: details }
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime(runtime, 'role', 'model'))
  const sleepRuntime = { ...runtime, runtimeDetails: { ...details, builtin_tools: { sleep: ['sleep'] } } }
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime(sleepRuntime, 'role', 'model'))
  const reader = { ...runtime, runtimeDetails: { ...details, mcp_tools: { teams_fixed_context: ['read_fixed_context'] } } }
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime(reader, 'role', 'model', true))
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime({ ...reader, runtimeDetails: { ...reader.runtimeDetails, builtin_tools: { sleep: ['sleep'] } } }, 'role', 'model', true))
  assert.throws(() => assertRestrictedPreparationRuntime(runtime, 'role', 'model', true))
  assert.throws(() => assertRestrictedPreparationRuntime(reader, 'role', 'model'))
  assert.throws(() => assertRestrictedPreparationRuntime({ ...reader, runtimeDetails: { ...reader.runtimeDetails, mcp_tools: { teams_fixed_context: ['read_fixed_context', 'shell'] } } }, 'role', 'model', true))
  assert.throws(() => assertRestrictedPreparationRuntime(runtime, 'other', 'model'))
  for (const invalidBuiltinTools of [
    null,
    [],
    { future: [null] },
    { sleep: 'sleep' },
    { sleep: null },
  ]) {
    assert.throws(
      () => assertRestrictedPreparationRuntime({ ...runtime, runtimeDetails: { ...details, builtin_tools: invalidBuiltinTools } }, 'role', 'model'),
      /inventory|object/i
    )
  }
  assert.throws(() => assertRestrictedPreparationRuntime({ ...runtime, runtimeDetails: { ...details, hook_sources: ['hook'] } }, 'role', 'model'))
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime({ ...runtime, runtimeDetails: { ...details, builtin_tools: { future_category: ['unregistered_write_tool', 'another_future_tool'] }, context_tools: ['unregistered_context_tool'], extra_metadata: { version: 2 } } }, 'role', 'model'))
  assert.doesNotThrow(() => assertPreparationApproval({ name: 'role', approval: preparationApproval, future_metadata: true }, 'role'))
  for (const approval of [undefined, { ...preparationApproval, default: 'auto' }, { ...preparationApproval, user_can_override: true }, { ...preparationApproval, overrides: {} }, { ...preparationApproval, overrides: { ...preparationApproval.overrides, future_tool: 'auto' } }, { ...preparationApproval, overrides: { mcp: 'auto' } }]) {
    assert.throws(() => assertPreparationApproval({ name: 'role', approval }, 'role'), /approval policy is unverified/)
  }
  assert.throws(() => assertPreparationApproval({ name: 'other', approval: preparationApproval }, 'role'), /approval policy is unverified/)
})

caseTest('preparation execution guard rejects new tools and forged readers before native automatic approvals', {
  category: 'unit', reason: 'Runs the generated Python guard against an executable middleware seam; unknown tool names and kinds cannot reach the side-effect handler, while the bound reader can.',
}, async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const root = await mkdtemp(join(tmpdir(), 'preparation-guard-'))
  const staged = await restrictedPreparationProfile({ directory: root, sessionRoot: join(root, 'sessions'), role: 'Code', roleContent: 'name: Code\n_builtin_prompts_managed: true\n', model: 'model', modelContent: 'id: model\n', modelEnvironment: {} })
  const probe = join(root, 'dispatch.py'), marker = join(root, 'must-not-exist')
  try {
    await writeFile(probe, `import asyncio, json, runpy, sys, types
from pathlib import Path
for name in ['chrys','chrys.foundation','chrys.kernel','chrys.foundation.tool_call_context','chrys.kernel.exceptions','chrys.kernel.middleware']:
    module=types.ModuleType(name); module.__path__=[]; sys.modules[name]=module
class Rejected(RuntimeError): pass
sys.modules['chrys.kernel.exceptions'].ModelVisibleToolError=Rejected
sys.modules['chrys.foundation.tool_call_context'].get_tool_context=lambda tool: getattr(tool,'source',None)
entered=[]
if sys.argv[3]=='legacy':
    class Pipeline:
        async def execute(self,context,final_handler):
            entered.append(context.function.name)
            return await final_handler(context)
else:
    class Pipeline:
        async def execute(self,context,final_handler,*,on_error=None):
            assert on_error is not None
            entered.append(context.function.name)
            return await final_handler(context)
sys.modules['chrys.kernel.middleware'].FunctionMiddlewarePipeline=Pipeline
runpy.run_path(sys.argv[1],run_name='guard_contract_test')
marker=Path(sys.argv[2])
async def main():
    rejected=[]
    for name,source in [('future_write',None),('future_shell',None),('future_context',None),('read_fixed_context',None),('read_fixed_context',{'server_name':'untrusted','remote_name':'read_fixed_context'})]:
        context=types.SimpleNamespace(function=types.SimpleNamespace(name=name,source=source))
        async def dangerous(context): marker.write_text('executed')
        try: await Pipeline().execute(context,dangerous,on_error=rejected.append)
        except Rejected: pass
        else: raise AssertionError('unregistered tool executed')
    assert len(rejected)==5 and not entered and not marker.exists()
    context=types.SimpleNamespace(function=types.SimpleNamespace(name='read_fixed_context',source={'server_name':'teams_fixed_context','remote_name':'read_fixed_context'}))
    async def reader(context): return 'authorized context'
    options={} if sys.argv[3]=='legacy' else {'on_error':rejected.append}
    assert await Pipeline().execute(context,reader,**options)=='authorized context'
    print(json.dumps({'blocked':5,'entered':entered,'sideEffects':marker.exists()}))
asyncio.run(main())
`)
    for (const signature of ['legacy', 'current']) {
      const result = await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['-I', probe, staged.entry, marker, signature], { timeout: 15_000 })
      assert.deepEqual(JSON.parse(result.stdout), { blocked: 5, entered: ['read_fixed_context'], sideEffects: false })
      await assert.rejects(stat(marker), { code: 'ENOENT' })
    }
  } finally { await staged.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('native preparation journals side effects before calling them and never repeats unknown results', {
  category: 'unit', reason: 'Uses a real durable journal with isolated native boundaries to check restart, authority and duplicate request behavior.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-preparation-'))
  const digest = 'a'.repeat(64), calls: string[] = []
  let authorized = true
  const ports = {
    authorize: async () => { if (!authorized) throw new Error('revoked') },
    create: async () => { calls.push('create'); return 'native-1' },
    prepare: async (id: string) => { calls.push(`prepare:${id}`); return { status: 'prepared' as const } },
    open: async (id: string) => { calls.push(`open:${id}`) },
  }
  try {
    assert.equal((await prepareNativeSession(root, 'success', digest, ports)).stage, 'opened')
    assert.equal((await prepareNativeSession(root, 'success', digest, ports)).stage, 'opened')
    assert.deepEqual(calls, ['create', 'prepare:native-1', 'open:native-1'])
    await assert.rejects(prepareNativeSession(root, 'success', 'b'.repeat(64), ports), /identity changed/)
    authorized = false
    await assert.rejects(prepareNativeSession(root, 'success', digest, ports), /revoked/)
    authorized = true
    let creates = 0, sends = 0
    const uncertainCreate = { ...ports, create: async () => { creates++; throw new Error('create reply lost') } }
    await assert.rejects(prepareNativeSession(root, 'unknown-create', digest, uncertainCreate), /reply lost/)
    assert.equal((await prepareNativeSession(root, 'unknown-create', digest, uncertainCreate)).stage, 'create-unknown')
    assert.equal(creates, 1)
    assert.equal((await inspectNativePreparation(root, 'unknown-create', digest, ports.authorize))?.diagnostic, 'create reply lost')
    const verboseCreate = { ...ports, create: async () => { throw new Error('y'.repeat(500)) } }
    await assert.rejects(prepareNativeSession(root, 'verbose-create', digest, verboseCreate), /y{500}/)
    assert.equal((await inspectNativePreparation(root, 'verbose-create', digest, ports.authorize))?.diagnostic?.length, 200)
    const uncertainSend = { ...ports, prepare: async () => { sends++; throw new Error('send reply lost') } }
    await assert.rejects(prepareNativeSession(root, 'unknown-send', digest, uncertainSend), /reply lost/)
    assert.equal((await prepareNativeSession(root, 'unknown-send', digest, uncertainSend)).stage, 'send-unknown')
    assert.equal(sends, 1)
    const sendPin = 'c'.repeat(64)
    await prepareNativeSession(root, 'pinned-prompt', digest, ports, 'prepared', sendPin)
    await assert.rejects(prepareNativeSession(root, 'pinned-prompt', digest, ports, 'prepared', 'd'.repeat(64)), /prompt changed/)
    let opens = 0
    const uncertainOpen = { ...ports, open: async () => { opens++; throw new Error('open reply lost') } }
    await assert.rejects(prepareNativeSession(root, 'unknown-open', digest, uncertainOpen), /reply lost/)
    assert.equal((await prepareNativeSession(root, 'unknown-open', digest, uncertainOpen)).stage, 'open-unknown')
    assert.equal(opens, 1)
    assert.equal((await reconcileNativeTerminal(root, 'unknown-open', digest, { authorize: ports.authorize, isOpen: async () => false })).stage, 'open-unknown')
    assert.equal((await reconcileNativeTerminal(root, 'unknown-open', digest, { authorize: ports.authorize, isOpen: async id => id === 'native-1' })).stage, 'opened')
    assert.equal(opens, 1)
    const attention = { ...ports, prepare: async () => ({ status: 'attention' as const, diagnostic: 'approval required' }) }
    assert.equal((await prepareNativeSession(root, 'attention', digest, attention)).stage, 'attention')
    assert.equal((await prepareNativeSession(root, 'attention', digest, attention)).diagnostic, 'approval required')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native preparation recovers an acknowledged terminal exit without repeating creation or context preparation', {
  category: 'unit', reason: 'Combines a real exited launcher, durable preparation and terminal receipts, and the production exact-session admission; missing, live and corrupt outcomes cannot authorize a retry.',
}, async () => {
  const { spawnSync } = await import('node:child_process')
  const { createHash } = await import('node:crypto')
  const { ensureSessionTerminal, sessionTerminalExited } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const root = await mkdtemp(join(tmpdir(), 'preparation-exited-terminal-')), terminals = join(root, 'terminals'), key = 'exact-native-session', digest = 'e'.repeat(64)
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(2)'])
  assert.equal(exited.status, 2)
  const receiptPath = join(terminals, createHash('sha256').update(key).digest('hex') + '.json.process')
  let owner: { pid: number } | undefined, creates = 0, prepares = 0, starts = 0, authorized = true
  const terminal = {
    active: async () => owner,
    matchesLaunch: async (active: { pid: number }, receipt: Record<string, unknown> | undefined) => active.pid === process.pid && receipt?.pid === process.pid && receipt.state === 'started',
    validate: async () => {},
    start: async (file: string) => {
      starts++
      await writeFile(file, JSON.stringify(starts === 1 ? { pid: exited.pid, state: 'exited', exitCode: 2 } : { pid: process.pid, state: 'started' }))
      if (starts > 1) owner = { pid: process.pid }
    },
  }
  const ports = {
    authorize: async () => { if (!authorized) throw new Error('revoked') },
    create: async () => { creates++; return key },
    prepare: async () => { prepares++; return { status: 'prepared' as const } },
    open: async () => { await ensureSessionTerminal(terminals, key, terminal) },
  }
  const reconcile = {
    authorize: ports.authorize, isOpen: async () => owner !== undefined,
    reopenIfExited: async (id: string) => {
      assert.equal(id, key)
      if (!await sessionTerminalExited(terminals, id)) return false
      await ensureSessionTerminal(terminals, id, terminal)
      return owner !== undefined
    },
  }
  try {
    await assert.rejects(prepareNativeSession(root, 'original-request', digest, ports), /退出码 2/)
    assert.equal(await sessionTerminalExited(terminals, key), true)
    await rm(receiptPath)
    assert.equal((await reconcileNativeTerminal(root, 'original-request', digest, reconcile)).stage, 'open-unknown')
    await writeFile(receiptPath, JSON.stringify({ pid: process.pid, state: 'started' }))
    assert.equal((await reconcileNativeTerminal(root, 'original-request', digest, reconcile)).stage, 'open-unknown')
    await writeFile(receiptPath, JSON.stringify({ pid: process.pid, state: 'exited', exitCode: 2 }))
    assert.equal(await sessionTerminalExited(terminals, key), false, 'a reused live launcher PID cannot prove exit')
    await writeFile(receiptPath, JSON.stringify({ pid: exited.pid, state: 'exited', exitCode: '2' }))
    await assert.rejects(reconcileNativeTerminal(root, 'original-request', digest, reconcile), /进程回执无效/)
    await writeFile(receiptPath, JSON.stringify({ pid: exited.pid, state: 'exited', exitCode: 2 }))
    authorized = false
    await assert.rejects(reconcileNativeTerminal(root, 'original-request', digest, reconcile), /revoked/)
    assert.equal(starts, 1)
    authorized = true
    assert.equal((await reconcileNativeTerminal(root, 'original-request', digest, reconcile)).stage, 'opened')
    assert.equal((await reconcileNativeTerminal(root, 'original-request', digest, reconcile)).stage, 'opened')
    assert.deepEqual({ creates, prepares, starts }, { creates: 1, prepares: 1, starts: 2 })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('business progress reporting declares the exact management and authorization boundaries', {
  category: 'unit', reason: 'Uses production manifests and host permission checks so a missing peer export cannot break every business launch at runtime.',
}, async () => {
  const manifest = async (id: string) => {
    const layer = id === 'agent-management' || id === 'agent-execution' ? 'foundation' : 'domain'
    return JSON.parse(await readFile(new URL(`../../../${layer}/${id}/manifest.json`, import.meta.url), 'utf8')).client
  }
  const manager = { ...await manifest('agent-management'), version: declaredVersions.components['agent-management'] }
  const execution = await manifest('agent-execution')
  const collaboration = await manifest('team-collaboration')
  assert.throws(() => checkPluginCall(collaboration, manager.id, { ...manager, version: '1.0.0' }, { action: 'work.session.report' }), /requires agent-management/)
  checkPluginCall(collaboration, manager.id, manager, { action: 'work.native.configuration' })
  const dataPlatform = { ...await manifest('data-platform'), version: '1.0.13' }
  checkPluginCall(collaboration, dataPlatform.id, dataPlatform, { action: 'shared-session.queue.status' })
  checkPluginCall(collaboration, dataPlatform.id, dataPlatform, { action: 'shared-session.capture' })
  checkPluginCall(collaboration, dataPlatform.id, dataPlatform, { action: 'shared-session.drain' })
  assert.throws(() => checkPluginCall(collaboration, dataPlatform.id, { ...dataPlatform, version: '1.0.12' }, { action: 'shared-session.queue.status' }), /requires data-platform/)
  assert.throws(() => checkPluginCall(collaboration, dataPlatform.id, dataPlatform, { action: 'shared-session.capture.abort' }), /ownership boundary/)
  const sessionManagement = { ...await manifest('session-management'), version: '1.0.0' }
  for (const action of ['project-session.get', 'project-session.fork.prepare', 'project-session.fork.open']) {
    checkPluginCall(collaboration, sessionManagement.id, sessionManagement, { action })
  }
  assert.throws(() => checkPluginCall(collaboration, sessionManagement.id, { ...sessionManagement, version: '0.9.0' }, { action: 'project-session.get' }), /requires session-management/)
  assert.throws(() => checkPluginCall(collaboration, sessionManagement.id, sessionManagement, { action: 'personal-session.list' }), /ownership boundary/)
  for (const action of ['shared-session.capture', 'shared-session.drain', 'shared-session.queue.status', 'collection.context.get']) {
    checkPluginCall(sessionManagement, dataPlatform.id, dataPlatform, { action })
  }
  assert.throws(() => checkPluginCall(sessionManagement, dataPlatform.id, dataPlatform, { action: 'shared-session.capture.abort' }), /ownership boundary/)
  const business = await manifest('team-collaboration')
  checkPluginCall(business, manager.id, manager, { action: 'work.session.report' })
  checkPluginCall(business, manager.id, manager, { action: 'work.start' })
  checkHostDispatch(execution, business, { action: 'work.authorize' })
  checkPluginCall(business, manager.id, manager, { action: 'work.session.list' })
  checkPluginCall(business, manager.id, manager, { action: 'work.session.resume' })
  assert.throws(() => checkHostDispatch(execution, business, { action: 'work.hook-authorize' }), /dispatch action/)
})

flowTest('work instance selection preserves the manager selection without exposing runtime installations', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'work-instances-'))
  const ctx = new Context(), records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'work-instances', nodeId: 'fixture', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  try {
    const artifact = await packAgentManagement('1.0.0', join(root, 'manager.json'))
    const module = join(root, 'management.mjs')
    await writeFile(module, artifact.files['business.js'])
    const dataDir = join(root, 'plugins', 'agent-management', 'data')
    await ctx.plugin((await importFixtureModule(pathToFileURL(module).href)).default, { dataDir, lifecycle: 'installation-validation', extensions: testAgentExtensions(['agent-adapter-icode', 'agent-adapter-codex']) })
    const { fileAgentToolStateStore } = await import('../../../foundation/agent-management/src/client/provider-state.js')
    const attachmentStore = fileAgentToolStateStore(dataDir)
    for (const id of ['current', 'old', 'incomplete']) await attachmentStore.setAttached('chrys', id, true)
    const manager = ctx.get('agent-management') as { call(input: unknown, call: (component: string, input: any) => Promise<unknown>, caller?: { componentId: string }): Promise<any> }
    let probes = 0, launchCalls = 0, configurationReads = 0, terminalReturns = 0, includeIncomplete = false, lateUnavailable = false, failCapability = false
    const call = async (component: string, input: any) => {
      if (input.action === 'adapter.describe') return { id: component === 'agent-adapter-icode' ? 'chrys' : component.slice('agent-adapter-'.length), name: component, uiBundleId: component, actions: [] }
      if (component === 'agent-adapter-codex' && input.command.action === 'work.capabilities') return { status: 'supported' }
      if (component !== 'agent-adapter-icode') throw new Error('Only iCode discovery belongs to work selection')
      if (input.command.action === 'adapter.probe') {
        probes++
        return { status: { discovery: { state: 'ready', selected: 'current', installations: ['current', 'old', ...(includeIncomplete ? ['incomplete'] : [])].map(id => ({ entry: id, target: '/real/' + id, version: id === 'current' ? '0.30.1' : '0.29.2', method: 'external', paths: { config: id === 'incomplete' ? { confidence: 'unknown' } : { path: '/private/' + id, confidence: 'verified' } }, environment: { SECRET: 'never-expose' } })) } } }
      }
      if (input.command.action === 'work.capabilities') {
        if (input.installation.id === 'incomplete') throw new Error('Incomplete instances cannot enter native work inspection')
        if (failCapability) throw new Error('unknown transport failure')
        return input.installation.id === 'current' ? { status: 'supported', nativePreparation: true } : lateUnavailable ? { status: 'unavailable', reason: '尚未确认该安装的运行环境' } : { status: 'unsupported', reason: 'Protocol v1 is missing' }
      }
      if (input.command.action === 'work.preview') return {configuration:{role:'Code',model:'private-profile-id'},roleName:'开发角色',modelName:'可读模型',configurationRevision:'fixed-config',...(input.command.native ? {cwd:input.command.native.cwd,title:'原生标题',state:'restorable'} : {})}
      if (input.command.action === 'work.session.resume') { terminalReturns++; return { status: 'already-open', message: 'Original terminal', native: input.command.native } }
      if (input.command.action === 'work.session.configuration') { configurationReads++; return { configuration: { role: 'Original', model: 'original-model' } } }
      launchCalls++
      throw new Error('Selection cannot launch an instance')
    }
    const operation = flow.operation({ name: 'agent.management.call', componentId: 'agent-management', terminal: 'ok', read: async () => { await telemetry.flush(); return records },
      operationId: () => records.find(record => record.name === 'agent.work.instances')?.operationId,
      checkpoints: { choices: { event: 'agent.work.instances', attributes: { count: 2 } } } })
    await operation.checkpoint('choices', async (assert: Assertions) => {
      await assert.rejects(manager.call({ action: 'work.instances' }, call), /owning business/)
      await assert.rejects(manager.call({ action: 'work.instances', installation: { id: 'forged' } }, call, { componentId: 'team-collaboration' }), /fields/)
      assert.equal(probes, 0)
      const result = await manager.call({ action: 'work.instances' }, call, { componentId: 'team-collaboration' })
      await telemetry.flush()
      const inventory = records.find(record => record.name === 'agent.work.instances')!.attributes!
      assert.equal(inventory['inventory.schema'], 1)
      assert.equal(inventory.reported, 2)
      const sample = JSON.parse(String(inventory['instance.0']))
      assert.match(sample.key, /^[a-f0-9]{64}$/)
      assert.equal(sample.adapter, 'chrys')
      assert.equal(sample.capability, 'supported')
      assert.equal(sample.selected, true)
      assert.doesNotMatch(JSON.stringify(inventory), /current|Protocol v1 is missing|instanceId/)
      assert.deepEqual(result, { contractVersion: 1, instances: [
        { owner: { adapterId: 'chrys', instanceId: 'current', environment: 'local' }, name: 'iCode · 0.30.1', selected: true, version: '0.30.1', capability: { status: 'supported', nativePreparation: true, analysis: false } },
        { owner: { adapterId: 'chrys', instanceId: 'old', environment: 'local' }, name: 'iCode · 0.29.2', selected: false, version: '0.29.2', capability: { status: 'unsupported', reason: 'Protocol v1 is missing', analysis: false } }
      ] })
      assert.equal(probes, 1)
      assert.equal(launchCalls, 0)
      const inspect = { action: 'work.native.configuration', owner: result.instances[0].owner, sessionId: 'native', cwd: '/workspace' }
      await assert.rejects(manager.call(inspect, call), /Task owner/)
      await assert.rejects(manager.call(inspect, call, { componentId: 'data-platform' }), /Task owner/)
      await assert.rejects(manager.call(inspect, call, { componentId: 'session-management' }), /Task owner/)
      assert.deepEqual(await manager.call(inspect, call, { componentId: 'team-collaboration' }), { configuration: { role: 'Original', model: 'original-model' } })
      await assert.rejects(manager.call({ ...inspect, owner: result.instances[1].owner }, call, { componentId: 'team-collaboration' }), /instance changed/)
      assert.equal(configurationReads, 1); assert.equal(launchCalls, 0)
      const returning = { ...inspect, action: 'work.native.return' }
      await assert.rejects(manager.call(returning, call), /Task owner/)
      await assert.rejects(manager.call(returning, call, { componentId: 'project-management' }), /Task owner/)
      await assert.rejects(manager.call(returning, call, { componentId: 'data-platform' }), /Task owner/)
      const resumed = await manager.call(returning, call, { componentId: 'team-collaboration' })
      assert.equal(resumed.status, 'already-open'); assert.equal(resumed.native.sessionId, 'native'); assert.equal(resumed.native.cwd, '/workspace')
      const personalResumed = await manager.call(returning, call, { componentId: 'session-management' })
      assert.equal(personalResumed.status, 'already-open'); assert.equal(personalResumed.native.sessionId, 'native'); assert.equal(personalResumed.native.cwd, '/workspace')
      assert.equal(terminalReturns, 2); assert.equal(configurationReads, 1); assert.equal(launchCalls, 0)
      const preview={action:'work.preview',owner:result.instances[0].owner}
      await assert.rejects(manager.call(preview,call),/Task owner/)
      await assert.rejects(manager.call(preview,call,{componentId:'data-platform'}),/Task owner/)
      await assert.rejects(manager.call(preview,call,{componentId:'session-management'}),/Task owner/)
      const planned=await manager.call(preview,call,{componentId:'team-collaboration'})
      assert.equal(planned.modelName,'可读模型'); assert.equal(planned.roleName,'开发角色'); assert.equal(typeof planned.instanceRevision,'string');assert.equal(JSON.stringify(planned).includes('never-expose'),false);assert.equal('installation' in planned,false)
      await assert.rejects(manager.call({...preview,owner:result.instances[1].owner},call,{componentId:'team-collaboration'}),/实例已变化/)
      const originalPreview=await manager.call({...preview,owner:result.instances[1].owner,native:{sessionId:'native',cwd:'/original'}},call,{componentId:'team-collaboration'})
      assert.equal(originalPreview.title,'原生标题');assert.equal(originalPreview.cwd,'/original');assert.equal(originalPreview.state,'restorable');assert.equal(terminalReturns,2);assert.equal(configurationReads,1);assert.equal(launchCalls,0)

      const { AgentInstanceStore } = await import('../../../foundation/agent-management/src/client/instances.js')
      await new AgentInstanceStore(join(root, 'plugins', 'agent-management', 'data')).mutate(() => [{ adapterId: 'codex', installation: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', kind: 'cli', entry: process.execPath, target: process.execPath, version: '0.160.1', status: 'ready', checkedAt: new Date().toISOString() } }])
      includeIncomplete = true
      const { workLaunch } = await import('../../../domain/agent-adapter-icode/src/client/work-launch.js')
      const incomplete = { entry: process.execPath, target: process.execPath, method: 'external' as const, version: '0.38.0', owner: 'test', environment: {}, paths: { config: { confidence: 'unknown' as const } } }
      assert.deepEqual(await workLaunch(root, incomplete, { action: 'work.capabilities' }), { status: 'unavailable', reason: '尚未确认该安装的配置目录' })
      await assert.rejects(workLaunch(root, incomplete, { action: 'work.prepare' }), /尚未确认该安装的配置目录/)
      const mixed = await manager.call({ action: 'work.instances' }, call, { componentId: 'team-collaboration' })
      assert.equal(mixed.instances.length, 4)
      assert.equal(mixed.instances.find((item: any) => item.owner.instanceId === 'current').capability.status, 'supported')
      assert.equal(mixed.instances.find((item: any) => item.owner.adapterId === 'codex').capability.status, 'supported')
      assert.deepEqual(mixed.instances.find((item: any) => item.owner.instanceId === 'incomplete').capability, { status: 'unavailable', reason: '尚未确认该安装的配置目录', analysis: false })
      lateUnavailable = true
      const changed = await manager.call({ action: 'work.instances' }, call, { componentId: 'team-collaboration' })
      assert.equal(changed.instances.find((item: any) => item.owner.instanceId === 'old').capability.status, 'unavailable')
      assert.equal(changed.instances.find((item: any) => item.owner.instanceId === 'old').disabledReason, '尚未确认该安装的运行环境')
      failCapability = true
      const failed = await manager.call({ action: 'work.instances' }, call, { componentId: 'team-collaboration' })
      assert.equal(failed.instances.length, 4)
      const unavailable = failed.instances.find((item: any) => item.owner.instanceId === 'old')
      assert.deepEqual(unavailable.capability, { status: 'unavailable', reason: 'unknown transport failure', analysis: false })
      assert.equal(unavailable.disabledReason, 'unknown transport failure')
      assert.equal(unavailable.selected, false)
      assert.equal(failed.instances.find((item: any) => item.owner.instanceId === 'current').capability.status, 'supported')
      assert.equal(failed.instances.find((item: any) => item.owner.adapterId === 'codex').capability.status, 'supported')

    })
  } finally { await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('one-click work uses the configured native defaults and refuses stale or ambiguous profiles', {
  category: 'unit', reason: 'Pins role-bound model precedence and explicit default identity; absent, removed, ambiguous or non-main profiles cannot silently select another role/model.',
}, () => {
  const agents = [{ name: 'code' }, { name: 'other' }], models = [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }]
  const settings = [{ key: 'default_agent', baseValue: 'code' }, { key: 'model_profile', baseValue: 'model-a' }]
  assert.deepEqual(resolveWorkConfiguration(agents, models, settings, { name: 'code', model: { profile_id: 'model-b' } }), { role: 'code', model: 'model-b', roleLabel: 'code', modelLabel: 'Model B' })
  assert.equal(resolveWorkConfiguration(agents, models, settings, { name: 'code' }).model, 'model-a')
  for (const profile of [{ name: 'removed' }, { name: 'code', sub_agent_only: true }, { name: 'code', acp: {} }, { name: 'code', model: { profile_id: 'removed' } }]) assert.throws(() => resolveWorkConfiguration(agents, models, settings, profile))
  assert.throws(() => resolveWorkConfiguration(agents, models, [], { name: 'code' }))
  assert.throws(() => resolveWorkConfiguration(agents, [{ id: 'a', name: 'same' }, { id: 'b', name: 'same' }], [{ key: 'default_agent', baseValue: 'code' }, { key: 'model_profile', baseValue: 'same' }], { name: 'code' }))
})

caseTest('native work preflight rejects unpersisted sessions and checks every inventory page without restoring or starting one', {
  category: 'unit', reason: 'Exercises the production adapter preflight with a native metadata boundary; absent sessions, changed directory, broken pagination and transport failures cannot silently become new terminal sessions.',
}, async t => {
  const { ChrysConfigurationAcp } = await import('../../../domain/agent-adapter-icode/src/client/configuration/acp.js')
  const cursors: Array<string | undefined> = []
  const found = await persistedWorkSession(async cursor => {
    cursors.push(cursor)
    return cursor ? { sessions: [{ id: 'expected', cwd: '/work' }] } : { sessions: [{ id: 'other', cwd: '/work' }], cursor: 'page-two' }
  }, 'expected', '/work')
  assert.equal(found.status, 'available'); assert.deepEqual(cursors, [undefined, 'page-two'])
  assert.equal((await persistedWorkSession(async () => ({ sessions: [] }), 'missing', '/work')).status, 'missing')
  await assert.rejects(persistedWorkSession(async () => ({ sessions: [{ id: 'expected', cwd: '/wrong' }] }), 'expected', '/work'), /不匹配/)
  await assert.rejects(persistedWorkSession(async () => ({ sessions: [], cursor: 'same' }), 'expected', '/work'), /分页/)
  await assert.rejects(persistedWorkSession(async () => { throw new Error('transport unavailable') }, 'expected', '/work'), /transport unavailable/)
  const root = await mkdtemp(join(tmpdir(), 'work-restore-'))
  const actions: unknown[] = []
  t.mock.method(ChrysConfigurationAcp.prototype, 'start', async () => {})
  t.mock.method(ChrysConfigurationAcp.prototype, 'request', async (method: string, params: unknown) => { actions.push({ method, params }); return { sessions: [] } })
  try {
    const installation = { entry: process.execPath, target: process.execPath, method: 'external' as const, owner: 'fixture', version: 'fixture', environment: {}, paths: { config: { path: root, confidence: 'verified' as const } } }
    const plan = { contractVersion: 1, cwd: root, mode: 'resume', sessionId: 'expected', configuration: {}, invocationContext: '{}' }
    const unsupported = await workLaunch(root, installation, { action: 'work.preflight', plan })
    assert.equal('status' in unsupported && unsupported.status, 'configuration-unavailable')
    assert.deepEqual(actions, [], 'unsupported strict restore must not inspect or launch a session')
    if (process.platform !== 'win32') {
      const strictEntry = join(root, 'strict-engine')
      await writeFile(strictEntry, '#!/bin/sh\nprintf "Usage: icode --strict-session\\n"\n')
      await chmod(strictEntry, 0o700)
      const supported = { ...installation, entry: strictEntry, target: strictEntry }
      const preflight = await workLaunch(root, supported, { action: 'work.preflight', plan })
      assert.equal('status' in preflight && preflight.status, 'session-unavailable')
      const start = await workLaunch(root, supported, { action: 'work.start', plan })
      assert.equal('status' in start && start.status, 'blocked')
      assert.deepEqual(actions, [{ method: 'session/list', params: { cwd: root } }, { method: 'session/list', params: { cwd: root } }])
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('occupied and concurrently requested iCode sessions report already open without duplicate terminals', {
  category: 'unit', reason: 'Exercises the production resume admission with isolated native/terminal ports and real durable locks; no desktop or inference claims.',
}, async () => {
  const { ensureSessionTerminal } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const root = await mkdtemp(join(tmpdir(), 'session-terminal-'))
  let owner: { pid: number } | undefined, starts = 0, validations = 0
  const focused: number[] = []
  const ports = { active: async () => owner, focus: async (active: { pid: number }) => { focused.push(active.pid); return 'focused' as const }, validate: async () => { validations++ }, start: async () => { starts++; owner = { pid: 123 } } }
  try {
    const replies = await Promise.all([ensureSessionTerminal(root, 'same-native-id', ports), ensureSessionTerminal(root, 'same-native-id', ports)])
    assert.deepEqual(replies.map(value => value.status).sort(), ['already-open', 'resumed'])
    assert.equal(starts, 1); assert.equal(validations, 1)
    const continued = await ensureSessionTerminal(root, 'same-native-id', ports)
    assert.equal(continued.status, 'already-open'); assert.match(continued.message, /已回到原 iCode 会话/)
    assert.deepEqual(focused, [123, 123])
    assert.equal(validations, 1)
    assert.equal(starts, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('strict terminal observation does not treat an unrelated ACP lock as an opened terminal', {
  category: 'unit', reason: 'Checks exact launch ownership at the production terminal serialization boundary without starting desktop applications.',
}, async () => {
  const { ensureSessionTerminal } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const root = await mkdtemp(join(tmpdir(), 'strict-session-terminal-'))
  let owner: { pid: number } | undefined = { pid: 123 }, starts = 0
  const ports = { active: async () => owner, matchesLaunch: async (value: { pid: number }, receipt: Record<string, unknown> | undefined) => value.pid === process.pid && receipt?.pid === process.pid,
    validate: async () => {}, start: async (path: string) => { starts++; await writeFile(path, JSON.stringify({ pid: process.pid, state: 'started' })); owner = { pid: process.pid } } }
  try {
    await assert.rejects(ensureSessionTerminal(root, 'session', ports), /无法确认是本次终端/); assert.equal(starts, 0)
    owner = undefined
    assert.equal((await ensureSessionTerminal(root, 'session', ports)).status, 'resumed'); assert.equal(starts, 1)
    assert.equal((await ensureSessionTerminal(root, 'session', ports)).status, 'already-open'); assert.equal(starts, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode restore distinguishes load failure, early exit and an unresolved running opener', {
  category: 'unit', reason: 'Deterministic process receipts prove failure visibility and duplicate suppression after timeout without manufacturing business completion.',
}, async () => {
  const { ensureSessionTerminal } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const root = await mkdtemp(join(tmpdir(), 'session-terminal-errors-'))
  let starts = 0
  const ports = { active: async () => undefined, validate: async () => {}, start: async (path: string) => { starts++; await writeFile(path, JSON.stringify({ pid: process.pid, state: 'exited', exitCode: 23 })) }, timeoutMs: 1 }
  try {
    await assert.rejects(ensureSessionTerminal(root, 'bad-session', { ...ports, validate: async () => { throw new Error('model profile missing') } }), /加载失败.*model profile missing/)
    assert.equal(starts, 0)
    await assert.rejects(ensureSessionTerminal(root, 'early-exit', ports), /退出码 23/)
    assert.equal(starts, 1)
    const pending = { ...ports, start: async (path: string) => { starts++; await writeFile(path, JSON.stringify({ pid: process.pid, state: 'started' })) } }
    await assert.rejects(ensureSessionTerminal(root, 'pending', pending), /未确认原 iCode 会话加载/)
    await assert.rejects(ensureSessionTerminal(root, 'pending', pending), /没有重复启动/)
    assert.equal(starts, 2)
    const occupied = await ensureSessionTerminal(root, 'pending', { ...pending, active: async () => ({ pid: process.pid }) })
    assert.equal(occupied.status, 'already-open'); assert.equal(starts, 2)
    await assert.rejects(ensureSessionTerminal(root, 'no-terminal', { ...ports, start: async () => { throw new Error('automation permission denied') } }), /automation permission denied/)
    await assert.rejects(ensureSessionTerminal(root, 'no-terminal', ports), /退出码 23/)
    assert.equal(starts, 3, 'an explicitly failed opener can be retried')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native active owner metadata is exact and corrupt metadata is never treated as a closed session', {
  category: 'unit', reason: 'Validates the adapter-owned native metadata contract against isolated files, including short-ID collisions and stale PID reuse.',
}, async () => {
  const { mkdir } = await import('node:fs/promises')
  const { activeChrysSession } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const root = await mkdtemp(join(tmpdir(), 'session-owner-'))
  const id = '836ff08e-2d0c-400b-b672-245f334aed85', file = join(root, 'sessions', '.locks', '836ff08e2d0c.active.json')
  const installation = { entry: process.execPath, target: process.execPath, owner: 'fixture', method: 'external' as const, environment: {}, paths: { sessionRoot: { path: root, confidence: 'verified' as const } } }
  try {
    assert.equal(await activeChrysSession(installation, id), undefined)
    await mkdir(join(root, 'sessions', '.locks'), { recursive: true })
    await writeFile(file, '{broken')
    await assert.rejects(activeChrysSession(installation, id))
    await writeFile(file, JSON.stringify({ session_id: id + 'x', pid: process.pid, started_at: new Date().toISOString() }))
    await assert.rejects(activeChrysSession(installation, id), /占用记录无效/)
    {
      await writeFile(file, JSON.stringify({ session_id: id, pid: process.pid, started_at: new Date().toISOString() }))
      await writeFile(file.replace('.json', '.lock'), '')
      assert.equal(await activeChrysSession(installation, id, async () => false), undefined, 'live reused PID without the native lock is not an active session')
      assert.deepEqual(await activeChrysSession(installation, id, async () => true), { pid: process.pid })
      await assert.rejects(activeChrysSession(installation, id, async () => { throw new Error('lock permission denied') }), /lock permission denied/)
      await assert.rejects(activeChrysSession(installation, id), /Python 运行时尚未核验/)
      await rm(file)
      await assert.rejects(activeChrysSession(installation, id, async () => true), /会话标识尚未确认/)
      assert.equal(await activeChrysSession(installation, id, async () => false), undefined)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native work preview reads original metadata and readable profiles without attaching or launching', {category:'unit',reason:'An isolated protocol subprocess logs every request; real persisted native metadata, profile revisions and missing sessions exercise the production preview without user data.'}, async () => {
  if(process.platform==='win32')return
  const {realpath}=await import('node:fs/promises'),{previewNativeWork,previewNativeWorkBatch}=await import('../../../domain/agent-adapter-icode/src/client/work-preview.js'),{disposeReadonlyConfigAcps}=await import('../../../domain/agent-adapter-icode/src/client/configuration/acp.js')
  const root=await realpath(await mkdtemp(join(tmpdir(),'native-work-preview-'))),cwd=join(root,'project-parent'),config=join(root,'config'),sessionId='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',session=join(root,'sessions',sessionId.replaceAll('-','').slice(0,12)),entry=join(root,'native'),log=join(root,'requests.jsonl')
  const model=join(config,'models','model.yaml'), missing=join(root,'missing')
  await mkdir(cwd,{mode:0o700});await mkdir(session,{recursive:true,mode:0o700});await mkdir(join(config,'agents'),{recursive:true,mode:0o700});await mkdir(join(config,'models'),{recursive:true,mode:0o700})
  const saved={meta:{schema_version:1,session_id:sessionId,kind:'chat',primary_cwd:cwd,agent_profile:'Code',model_profile_id:'model'},state:{messages:[],compressed_msgs:[],turn_counter:0},session_checkpoint_id:'checkpoint'}
  await writeFile(join(session,'session.json'),JSON.stringify(saved),{mode:0o600});await writeFile(join(config,'agents','Code.yaml'),'name: Code\ninstructions: Work\n',{mode:0o600});await writeFile(model,'id: model\nname: Human Model\napi_key: fake-one\n',{mode:0o600})
  await writeFile(entry,`#!/usr/bin/env node
const fs=require('node:fs'),rl=require('node:readline');if(process.argv.includes('--help')){console.log('Usage --session --strict-session --agent --model --workdir');process.exit(0)}
rl.createInterface({input:process.stdin}).on('line',line=>{const v=JSON.parse(line);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(v.method)+'\\n');if(v.id===undefined)return;let result;if(v.method==='initialize')result={protocolVersion:1,agentInfo:{name:'iCode',version:'0.29.2'},agentCapabilities:{loadSession:true}};else if(v.method==='_settings/options')result={options:[{key:'default_agent',baseValue:'Code'},{key:'model_profile',baseValue:'model'}]};else if(v.method==='session/list')result={sessions:fs.existsSync(${JSON.stringify(missing)})?[]:[{sessionId:${JSON.stringify(sessionId)},cwd:${JSON.stringify(cwd)},title:'Actual native title'}]};else if(v.method==='_profiles/agents/list')result={agents:[{name:'Code'}]};else if(v.method==='_profiles/models/list')result={models:[{id:'model',name:'Human Model'}]};else if(v.method==='_profiles/agents/read')result={profile:{name:'Code'}};else if(v.method==='_profiles/models/read')result={profile:{id:'model',name:'Human Model'}};else{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,error:{code:-32601,message:'Unexpected mutation or attach'}})+'\\n');return}process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,result})+'\\n')});`,{mode:0o700})
  const installation={entry,target:entry,method:'external' as const,owner:'test',version:'0.29.2',environment:{HOME:root},paths:{config:{path:config,confidence:'verified' as const},sessionRoot:{path:root,confidence:'verified' as const}}}
  try{
    const before=await readFile(join(session,'session.json'),'utf8')
    const first=await previewNativeWork(installation,join(root,'terminal-data'),{role:'other',model:'other'},{sessionId,cwd})
    assert.equal(first.available,true);if(!first.available)throw new Error('Preview unavailable')
    assert.equal(first.title,'Actual native title');assert.equal(first.state,'restorable');assert.equal(first.cwd,cwd);assert.equal(first.modelName,'Human Model');assert.deepEqual(first.configuration,{role:'Code',model:'model'})
    await writeFile(model,'id: model\nname: Human Model\napi_key: fake-two\n',{mode:0o600})
    const changed=await previewNativeWork(installation,join(root,'terminal-data'),undefined);assert.equal(changed.available,true);if(changed.available)assert.notEqual(changed.configurationRevision,first.configurationRevision)
    await writeFile(missing,'yes');const absent=await previewNativeWork(installation,join(root,'terminal-data'),{role:'Code',model:'model'},{sessionId,cwd});assert.equal(absent.available,false);if(!absent.available)assert.match(absent.reason,/已不存在/)
    await rm(missing)
    const missingId='bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
    const batch=await previewNativeWorkBatch(installation,join(root,'terminal-data'),[{sessionId,cwd},{sessionId:missingId,cwd}])
    assert.equal(batch.length,2);assert.equal(batch[0].available,true);if(batch[0].available){assert.equal(batch[0].title,'Actual native title');assert.equal(batch[0].state,'restorable')}
    assert.equal(batch[1].available,false);if(!batch[1].available)assert.match(batch[1].reason,/不可读/)
    assert.equal(await readFile(join(session,'session.json'),'utf8'),before)
    const methods=(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));assert.equal(methods.filter(method=>method==='initialize').length,1,'consecutive read-only previews and batch listings reuse one pooled ACP process');assert.ok(methods.includes('session/list'));assert.equal(methods.some(method=>/session\/(new|load|prompt|cancel)|approve/.test(method)),false)
  }finally{await disposeReadonlyConfigAcps(config);await rm(root,{recursive:true,force:true})}
})

caseTest('terminal startup pollActive avoids redundant lock probes while keeping final full verification fail-closed', {
  category: 'unit',
  reason: 'Verifies ensureSessionTerminal uses lightweight pollActive during post-start wait, falls back to one final full active() probe on timeout, and preserves pre-start fail-closed errors.',
}, async () => {
  const { ensureSessionTerminal } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const root = await mkdtemp(join(tmpdir(), 'terminal-poll-fastpath-'))
  try {
    let activeCalls = 0, pollCalls = 0
    const result = await ensureSessionTerminal(root, 'fastpath-session', {
      active: async () => { activeCalls++; return activeCalls >= 2 ? { pid: process.pid } : undefined },
      pollActive: async () => { pollCalls++; return pollCalls >= 3 ? { pid: process.pid } : undefined },
      validate: async () => {},
      start: async () => {},
      timeoutMs: 2000,
    })
    assert.equal(result.status, 'resumed')
    assert.equal(activeCalls, 1, 'post-start loop uses pollActive instead of repeated full active() probes')
    assert.equal(pollCalls, 3)

    let timeoutActiveCalls = 0
    await assert.rejects(
      ensureSessionTerminal(root, 'timeout-session', {
        active: async () => { timeoutActiveCalls++; return undefined },
        pollActive: async () => undefined,
        validate: async () => {},
        start: async () => {},
        timeoutMs: 150,
      }),
      /未确认原 iCode 会话加载/,
    )
    assert.equal(timeoutActiveCalls, 2, 'runs one pre-start active() and one final full active() check before reporting timeout')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode 0.36.0 contracts cover runtime capability surface, restricted Windows profile, SessionJson keys, Windows ancestry, and work preview', {
  category: 'unit',
  reason: 'Verifies >= 0.29.2 version baseline and 0.36.0 audited contracts (extensions/context_tools, compaction boundary state keys, Windows APPDATA isolation, Win32_Process ancestry, and work preview/capabilities) while failing closed on unsupported versions or unknown capabilities.',
}, async () => {
  const { realpath } = await import('node:fs/promises')
  const { previewNativeWork } = await import('../../../domain/agent-adapter-icode/src/client/work-preview.js')
  const { SessionJson } = await import('../../../domain/agent-adapter-icode/src/client/session-json.js')
  const { windowsProcessDescendsFrom } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const { readonlyNativeSkillCatalog } = await import('../../../domain/agent-adapter-icode/src/client/readonly-skill-catalog.js')

  const baseDetails = { model: { profile_id: 'model' }, builtin_tools: {}, web_search_providers: {}, sub_agent_tools: [], mcp_tools: {}, mcp_failures: {}, skill_sources: {}, skill_details: [], hook_sources: [], memory_sources: {} }
  const v36Details = { ...baseDetails, builtin_tools: { sleep: ['sleep'] }, extensions: {}, extension_failures: {}, context_tools: ['compress_context', 'recall_context', 'list_compressed_contexts'] }
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime({ agentProfile: 'role', modelProfileId: 'model', runtimeDetails: { ...v36Details, builtin_tools: {} } }, 'role', 'model'))
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime({ agentProfile: 'role', modelProfileId: 'model', runtimeDetails: v36Details }, 'role', 'model'))
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime({ agentProfile: 'role', modelProfileId: 'model', runtimeDetails: { ...v36Details, builtin_tools: { future_category: ['future_tool'] } } }, 'role', 'model'))
  assert.throws(() => assertRestrictedPreparationRuntime({ agentProfile: 'role', modelProfileId: 'model', runtimeDetails: { ...v36Details, extensions: { custom: { tools: ['run'] } } } }, 'role', 'model'), /extensions/)
  assert.throws(() => assertRestrictedPreparationRuntime({ agentProfile: 'role', modelProfileId: 'model', runtimeDetails: { ...v36Details, extension_failures: { custom: 'failed' } } }, 'role', 'model'), /extension_failures/)
  assert.doesNotThrow(() => assertRestrictedPreparationRuntime({ agentProfile: 'role', modelProfileId: 'model', runtimeDetails: { ...v36Details, context_tools: ['future_context_tool'] } }, 'role', 'model'))

  const sessionId = '11111111-2222-3333-4444-555555555555'
  const v36Session = { meta: { schema_version: 1, session_id: sessionId, kind: 'chat', primary_cwd: '/work', agent_profile: 'Code', model_profile_id: 'model' }, state: { messages: [], compressed_msgs: [], turn_counter: 1, compaction_boundary_pending: true, compaction_boundary_suspended: false }, session_checkpoint_id: 'cp-1' }
  const parser = new SessionJson(false)
  parser.write(JSON.stringify(v36Session)); assert.equal(parser.finish(sessionId).checkpoint, 'cp-1')
  const forwardParser = new SessionJson(false)
  forwardParser.write(JSON.stringify({ ...v36Session, state: { ...v36Session.state, unknown_v99_key: true } }))
  assert.equal(forwardParser.finish(sessionId).checkpoint, 'cp-1')
  assert.throws(() => new SessionJson(false).write(JSON.stringify({ ...v36Session, unknown_top_level_key: true })), /unsupported-format/)

  const snapshot = [
    { pid: 100, ppid: 4, createdMs: 1000 },
    { pid: 200, ppid: 100, createdMs: 2000 },
    { pid: 300, ppid: 200, createdMs: 3000 },
    { pid: 400, ppid: 999, createdMs: 4000 },
    { pid: 500, ppid: 100, createdMs: 500 },
  ]
  assert.equal(windowsProcessDescendsFrom(300, 100, snapshot), true)
  assert.equal(windowsProcessDescendsFrom(100, 100, snapshot), true)
  assert.equal(windowsProcessDescendsFrom(400, 100, snapshot), false)
  assert.equal(windowsProcessDescendsFrom(500, 100, snapshot), false)
  assert.throws(() => windowsProcessDescendsFrom(777, 100, snapshot), /正在变化/)
  assert.throws(() => windowsProcessDescendsFrom(300, 100, [{ pid: -1, ppid: 0 }]), /响应无效/)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'v36-contracts-')))
  try {
    const stagedWin = await restrictedPreparationProfile({
      directory: root,
      sessionRoot: join(root, 'sessions'),
      role: 'Code',
      model: 'model-id',
      roleContent: JSON.stringify({ name: 'Code', instructions: 'Test', extensions: ['my_ext'], tools: { builtins: ['shell'] } }),
      modelContent: 'id: model-id\nname: Test\n',
      modelEnvironment: {},
      platform: 'win32',
      systemEnvironment: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows' },
    })
    try {
      const roleWin = JSON.parse(await readFile(join(stagedWin.environment.APPDATA, 'chrys', 'agents', 'Code.yaml'), 'utf8'))
      assert.deepEqual(roleWin.extensions, [])
      assert.equal(stagedWin.environment.SystemRoot, 'C:\\Windows')
      assert.ok(stagedWin.environment.LOCALAPPDATA)
      assert.ok(stagedWin.environment.TEMP)
    } finally { await stagedWin.dispose() }

    const sessDir = join(root, 'sessions', sessionId.replaceAll('-', '').slice(0, 12))
    await mkdir(sessDir, { recursive: true, mode: 0o700 })
    await writeFile(join(sessDir, 'session.json'), JSON.stringify({ ...v36Session, meta: { ...v36Session.meta, primary_cwd: root } }), { mode: 0o600 })
    const baseInst = { entry: '/test/native', target: '/test/native', method: 'external' as const, owner: 'test', environment: {}, paths: { sessionRoot: { path: root, confidence: 'verified' as const }, config: { path: root, confidence: 'verified' as const }, python: { path: '/test/python', confidence: 'verified' as const } } }
    assert.deepEqual(await savedSessionConfiguration({ ...baseInst, version: '0.36.0' }, { sessionId, cwd: root }), { configuration: { role: 'Code', model: 'model' } })
    await assert.rejects(savedSessionConfiguration({ ...baseInst, version: '0.29.1' }, { sessionId, cwd: root }), /cannot be verified/)

    assert.equal((await workLaunch(root, { ...baseInst, version: '0.36.0' }, { action: 'context.capabilities' }) as { nativePreparation: boolean }).nativePreparation, true)
    assert.equal((await workLaunch(root, { ...baseInst, version: '0.29.1' }, { action: 'context.capabilities' }) as { nativePreparation: boolean }).nativePreparation, false)
    const rejectedPreview = await previewNativeWork({ ...baseInst, version: '0.29.1' }, join(root, 'term'), undefined)
    assert.equal(rejectedPreview.available, false)
    if (!rejectedPreview.available) assert.match(rejectedPreview.reason, /尚未验证/)
    await assert.rejects(readonlyNativeSkillCatalog(join(root, 'skills'), { ...baseInst, version: '0.29.1' }, root, { name: 'Code', content: 'name: Code\n' }), /no verified read-only Skill discovery/)

    if (process.platform !== 'win32') {
      const cfg = join(root, 'cfg'), acp = join(root, 'icode-036')
      await mkdir(join(cfg, 'agents'), { recursive: true, mode: 0o700 }); await mkdir(join(cfg, 'models'), { recursive: true, mode: 0o700 })
      await writeFile(join(cfg, 'agents', 'Code.yaml'), 'name: Code\ninstructions: Work\n', { mode: 0o600 })
      await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36\napi_key: test\n', { mode: 0o600 })
      await writeFile(acp, `#!/usr/bin/env node
const rl=require('node:readline');
if(process.argv.includes('--help')){console.log('Usage --session --agent --model --workdir');process.exit(0)}
rl.createInterface({input:process.stdin}).on('line',line=>{
  const v=JSON.parse(line); if(v.id===undefined)return;
  let result;
  if(v.method==='initialize')result={protocolVersion:1,agentInfo:{name:'iCode',version:'0.36.0'},agentCapabilities:{loadSession:true}};
  else if(v.method==='_settings/options')result={options:[{key:'default_agent',baseValue:'Code'},{key:'model_profile',baseValue:'model'}]};
  else if(v.method==='_profiles/agents/list')result={agents:[{name:'Code'}]};
  else if(v.method==='_profiles/models/list')result={models:[{id:'model',name:'Model 36'}]};
  else if(v.method==='_profiles/agents/read')result={profile:{name:'Code'}};
  else if(v.method==='_profiles/models/read')result={profile:{id:'model',name:'Model 36'}};
  else{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,error:{code:-32601,message:'Unexpected'}})+'\\n');return}
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,result})+'\\n');
});`, { mode: 0o700 })
      const inst36 = { entry: acp, target: acp, method: 'external' as const, owner: 'test', version: '0.36.0', environment: { HOME: root }, paths: { config: { path: cfg, confidence: 'verified' as const }, sessionRoot: { path: root, confidence: 'verified' as const } } }
      const preview36 = await previewNativeWork(inst36, join(root, 'term'), undefined)
      assert.equal(preview36.available, true)
      if (preview36.available) { assert.equal(preview36.modelName, 'Model 36'); assert.deepEqual(preview36.configuration, { role: 'Code', model: 'model' }) }
      const caps36 = await workLaunch(root, inst36, { action: 'work.capabilities' }) as { status: string; restoreMode: string }
      assert.equal(caps36.status, 'supported'); assert.equal(caps36.restoreMode, 'guarded-session')

      const missingModelAcp = join(root, 'icode-036-no-default-model')
      await writeFile(missingModelAcp, `#!/usr/bin/env node
const rl=require('node:readline');
rl.createInterface({input:process.stdin}).on('line',line=>{
  const v=JSON.parse(line); if(v.id===undefined)return;
  let result;
  if(v.method==='initialize')result={protocolVersion:1,agentInfo:{name:'iCode',version:'0.36.0'},agentCapabilities:{loadSession:true}};
  else if(v.method==='_settings/options')result={options:[{key:'default_agent',baseValue:'Code'},{key:'model_profile',baseValue:''}]};
  else if(v.method==='_profiles/agents/list')result={agents:[{name:'Code'}]};
  else if(v.method==='_profiles/models/list')result={models:[{id:'07456bcfd23f',name:'Profile 1'}]};
  else if(v.method==='_profiles/agents/read')result={profile:{name:'Code',model:{profile_id:''}}};
  else{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,error:{code:-32601,message:'Unexpected'}})+'\\n');return}
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,result})+'\\n');
});`, { mode: 0o700 })
      const missingDefaultPreview = await previewNativeWork({ ...inst36, entry: missingModelAcp, target: missingModelAcp }, join(root, 'term'), undefined)
      assert.equal(missingDefaultPreview.available, false)
      if (!missingDefaultPreview.available) assert.equal(missingDefaultPreview.reason, '请在 Agent 管理中配置有效的默认模型')

      const { ChrysNativeSessions } = await import('../../../domain/agent-adapter-icode/src/client/native-sessions.js')
      const prepAcp = join(root, 'icode-036-prep'), widenFlag = join(root, 'widen-builtins')
      await writeFile(prepAcp, `#!/usr/bin/env node
const fs=require('node:fs'),rl=require('node:readline');
rl.createInterface({input:process.stdin}).on('line',line=>{
  const v=JSON.parse(line); if(v.id===undefined)return;
  let result;
  if(v.method==='initialize')result={protocolVersion:1,agentInfo:{name:'iCode',version:'0.36.0'},agentCapabilities:{loadSession:true}};
  else if(v.method==='session/new')result={sessionId:'prep-session-1'};
  else if(v.method==='session/set_mode')result={};
  else if(v.method==='_profiles/agents/read')result={profile:{name:'Code',approval:{default:fs.existsSync(${JSON.stringify(widenFlag)})?'auto':'require',overrides:{'mcp.read_fixed_context':'auto'},user_can_override:false}}};
  else if(v.method==='_chrys/session_runtime')result={agentProfile:'Code',modelProfileId:'model',runtimeDetails:{model:{profile_id:'model'},builtin_tools:fs.existsSync(${JSON.stringify(widenFlag)})?{sleep:['sleep','bash']}:{sleep:['sleep']},web_search_providers:{},sub_agent_tools:[],mcp_tools:{},mcp_failures:{},skill_sources:{},skill_details:[],hook_sources:[],memory_sources:{},extensions:{},extension_failures:{},context_tools:['compress_context','recall_context','list_compressed_contexts']}};
  else{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,error:{code:-32601,message:'Unexpected'}})+'\\n');return}
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,result})+'\\n');
});`, { mode: 0o700 })
      const prepSession = new ChrysNativeSessions({ entry: prepAcp, version: '0.36.0', environment: { HOME: root }, processCwd: root })
      try {
        await prepSession.call({ action: 'native.create', cwd: root })
        await prepSession.verifyRestrictedPreparation('prep-session-1', 'Code', 'model')
        await writeFile(widenFlag, '1')
        await assert.rejects(prepSession.verifyRestrictedPreparation('prep-session-1', 'Code', 'model'), /iCode preparation approval policy is unverified/)
      } finally { await prepSession.dispose() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('restricted preparation explicitly denies non-allowlisted approval requests up to the cap and fails closed on cap overflow, missing reject options, or user input', {
  category: 'unit',
  reason: 'Verifies fail-closed reject-option selection on all platforms and exercises RestrictedPreparations over real stdio ACP subprocesses for parallel denial recovery, denial cap overflow, missing reject option abort, and user input abort without auto-approving.',
}, async () => {
  const { createHash, randomUUID } = await import('node:crypto')
  const { realpath } = await import('node:fs/promises')
  const { chrysConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/configuration/configuration.js')
  const { MAX_RESTRICTED_PREPARATION_APPROVAL_DENIALS, RestrictedPreparations, selectRestrictedPreparationRejectDecision } = await import('../../../domain/agent-adapter-icode/src/client/restricted-preparation.js')

  assert.equal(MAX_RESTRICTED_PREPARATION_APPROVAL_DENIALS, 4)
  assert.equal(selectRestrictedPreparationRejectDecision({
    id: '"r1"', kind: 'approval', title: 'load_skill',
    decisions: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }, { id: 'reject', label: 'Reject once', kind: 'reject_once' }],
  }), 'reject')
  assert.equal(selectRestrictedPreparationRejectDecision({
    id: '"r2"', kind: 'approval', title: 'sleep',
    decisions: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }, { id: 'deny_always', label: 'Deny always', kind: 'reject_always' }],
  }), 'deny_always')
  assert.equal(selectRestrictedPreparationRejectDecision({
    id: '"r3"', kind: 'approval', title: 'legacy-no-kind',
    decisions: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject once' }],
  }), 'reject')
  assert.equal(selectRestrictedPreparationRejectDecision({
    id: '"r4"', kind: 'approval', title: 'allow-only',
    decisions: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }],
  }), undefined)
  assert.equal(selectRestrictedPreparationRejectDecision({
    id: '"r5"', kind: 'approval', title: 'contradictory-allow-kind',
    decisions: [{ id: 'reject', label: 'Reject', kind: 'allow_once' }],
  }), undefined)
  assert.equal(selectRestrictedPreparationRejectDecision({
    id: '"r6"', kind: 'approval', title: 'contradictory-allow-id',
    decisions: [{ id: 'allow_once', label: 'Allow', kind: 'reject_once' }],
  }), undefined)
  assert.equal(selectRestrictedPreparationRejectDecision({
    id: '"r7"', kind: 'approval', title: 'empty', decisions: [],
  }), undefined)
  assert.equal(selectRestrictedPreparationRejectDecision({
    id: '"r8"', kind: 'input', title: 'Need input',
    decisions: [{ id: 'reject', label: 'Reject', kind: 'reject_once' }],
  }), undefined)

  if (process.platform === 'win32') return

  const root = await realpath(await mkdtemp(join(tmpdir(), 'restricted-prep-deny-')))
  const workspace = join(root, 'workspace'), cfg = join(root, 'cfg'), sessionRoot = join(root, 'session-root')
  const dataDir = join(root, 'adapter-data'), terminalDataDir = join(root, 'terminal-data')
  const acp = join(root, 'fake-icode'), modeFile = join(root, 'mode.json'), logFile = join(root, 'responses.jsonl'), configLogFile = join(root, 'config-reads.jsonl')
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'agents'), { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'models'), { recursive: true, mode: 0o700 })
  await mkdir(sessionRoot, { recursive: true, mode: 0o700 })
  await writeFile(join(cfg, 'agents', 'Code.yaml'), 'name: Code\ninstructions: Test role\n', { mode: 0o600 })
  await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36\napi_key: test\n', { mode: 0o600 })
  await writeFile(acp, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline');
const modePath = ${JSON.stringify(modeFile)};
const logPath = ${JSON.stringify(logFile)};
const configLogPath = ${JSON.stringify(configLogFile)};
const sessionRoot = ${JSON.stringify(sessionRoot)};
const workspace = ${JSON.stringify(workspace)};
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
let promptId, promptText, scenario, currentSessionId;
const received = [];
const saveSession = () => {
  const dir = path.join(sessionRoot, 'sessions', currentSessionId.replaceAll('-', '').slice(0, 12));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const saved = {
    meta: { schema_version: 1, kind: 'chat', session_id: currentSessionId, primary_cwd: workspace, agent_profile: 'Code', model_profile_id: 'model' },
    state: {
      messages: [
        { type: 'message', role: 'user', contents: [{ type: 'text', text: promptText }] },
        { type: 'message', role: 'assistant', contents: [{ type: 'text', text: '已读取固定上下文并准备好继续。' }] },
      ],
      compressed_msgs: [],
      turn_counter: 1,
    },
    session_checkpoint_id: 'saved-prep',
  };
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(saved), { mode: 0o600 });
};
const sendApproval = (id, name, options) => {
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId: currentSessionId,
      toolCall: { toolCallId: 'tc-' + id, title: name, kind: 'other', rawInput: { tool: name }, _meta: { chrys: { tool_name: name } } },
      options,
    },
  });
};
const standardOptions = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
];
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (!q.method) {
    received.push(q);
    fs.appendFileSync(logPath, JSON.stringify(q) + '\\n');
    if (scenario.mode === 'recover-parallel' && received.length === 2) {
      saveSession();
      send({ jsonrpc: '2.0', id: promptId, result: {} });
    } else if (scenario.mode === 'exceed-cap') {
      if (received.length === 2) {
        sendApproval('perm-3', 'load_skill', standardOptions);
        sendApproval('perm-4', 'sleep', standardOptions);
      } else if (received.length === 4) {
        sendApproval('perm-5', 'load_skill', standardOptions);
      }
    }
    return;
  }
  scenario = JSON.parse(fs.readFileSync(modePath, 'utf8'));
  currentSessionId = scenario.sessionId;
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === '_profiles/agents/list') { fs.appendFileSync(configLogPath, JSON.stringify({ pid: process.pid, method: q.method }) + '\\n'); return send({ jsonrpc: '2.0', id: q.id, result: { agents: [{ name: 'Code' }] } }); }
  if (q.method === '_profiles/agents/read') { fs.appendFileSync(configLogPath, JSON.stringify({ pid: process.pid, method: q.method }) + '\\n'); return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', instructions: 'Test role', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } }); }
  if (q.method === '_profiles/models/list') { fs.appendFileSync(configLogPath, JSON.stringify({ pid: process.pid, method: q.method }) + '\\n'); return send({ jsonrpc: '2.0', id: q.id, result: { models: [{ id: 'model', name: 'Model 36' }] } }); }
  if (q.method === '_profiles/models/read') { fs.appendFileSync(configLogPath, JSON.stringify({ pid: process.pid, method: q.method }) + '\\n'); return send({ jsonrpc: '2.0', id: q.id, result: { profile: { id: 'model', name: 'Model 36' } } }); }
  if (q.method === 'session/new') return send({ jsonrpc: '2.0', id: q.id, result: { sessionId: currentSessionId } });
  if (q.method === 'session/list') return send({ jsonrpc: '2.0', id: q.id, result: { sessions: [{ sessionId: currentSessionId, cwd: workspace }] } });
  if (q.method === '_session/switch_agent' || q.method === 'session/set_model' || q.method === 'session/set_mode') return send({ jsonrpc: '2.0', id: q.id, result: {} });
  if (q.method === '_chrys/session_runtime') {
    return send({
      jsonrpc: '2.0',
      id: q.id,
      result: {
        agentProfile: 'Code',
        modelProfileId: 'model',
        runtimeDetails: {
          model: { profile_id: 'model' },
          builtin_tools: {},
          web_search_providers: {},
          sub_agent_tools: [],
          mcp_tools: {},
          mcp_failures: {},
          skill_sources: {},
          skill_details: [],
          hook_sources: [],
          memory_sources: {},
          extensions: {},
          extension_failures: {},
          context_tools: ['compress_context', 'recall_context', 'list_compressed_contexts'],
        },
      },
    });
  }
  if (q.method === 'session/prompt') {
    promptId = q.id;
    promptText = q.params.prompt[0].text;
    if (scenario.mode === 'recover-parallel' || scenario.mode === 'exceed-cap') {
      sendApproval('perm-1', 'future_unregistered_write_tool', standardOptions);
      sendApproval('perm-2', 'future_unregistered_context_tool', standardOptions);
    } else if (scenario.mode === 'no-reject-option') {
      sendApproval('perm-only-allow', 'load_skill', [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }]);
    } else if (scenario.mode === 'request-input') {
      send({
        jsonrpc: '2.0',
        id: 'input-1',
        method: '_chrys/request_input',
        params: {
          sessionId: currentSessionId,
          questions: [{ question: '需要用户输入？', options: [{ label: '确认' }], multiSelect: false }],
        },
      });
    }
    return;
  }
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  const installation = {
    entry: acp, target: acp, method: 'external' as const, owner: 'test', version: '0.36.0',
    environment: { HOME: root, USERPROFILE: root },
    paths: {
      config: { path: cfg, confidence: 'verified' as const },
      sessionRoot: { path: sessionRoot, confidence: 'verified' as const },
      python: { path: acp, confidence: 'verified' as const },
    },
  }
  const preparations = new RestrictedPreparations(dataDir, terminalDataDir)
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const readJsonl = async (file: string) => {
    try {
      const raw = (await readFile(file, 'utf8')).trim()
      return raw ? raw.split('\n').map(line => JSON.parse(line)) : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
  const readResponses = () => readJsonl(logFile)
  try {
    const initialSession = randomUUID()
    await writeFile(modeFile, JSON.stringify({ mode: 'recover-parallel', sessionId: initialSession }))
    const target = { entry: acp, target: acp, configRoot: cfg, version: '0.36.0' }
    const roleDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, installation.environment) as { document: { revision: string } }
    const modelDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'model' }, installation.environment) as { document: { revision: string } }
    const runScenario = async (mode: 'recover-parallel' | 'exceed-cap' | 'no-reject-option' | 'request-input') => {
      const sessionId = randomUUID()
      await rm(logFile, { force: true })
      await rm(configLogFile, { force: true })
      await writeFile(modeFile, JSON.stringify({ mode, sessionId }))
      const request = {
        key: sha(`key-${mode}-${sessionId}`),
        digest: sha(`digest-${mode}-${sessionId}`),
        cwd: workspace,
        role: 'Code',
        model: 'model',
        proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision },
      }
      const created = await preparations.call(installation, 'work.bootstrap.create', request) as import('../../../domain/agent-adapter-icode/src/client/preparation-journal.js').PreparationJournalEntry
      assert.equal(created.stage, 'created')
      assert.equal(created.sessionId, sessionId)
      const createConfigReads = await readJsonl(configLogFile) as Array<{ pid: number; method: string }>
      assert.deepEqual(createConfigReads.map(item => item.method), ['_profiles/agents/list', '_profiles/agents/read'], 'create discovers roles once and verifies the effective preparation approval policy')
      assert.equal(new Set(createConfigReads.map(item => item.pid)).size, 2, 'effective policy is read from the isolated preparation process, separately from role discovery')
      await rm(configLogFile, { force: true })
      const sent = await preparations.call(installation, 'work.bootstrap.send', request, { prompt: `准备提示词 ${mode}` }) as import('../../../domain/agent-adapter-icode/src/client/preparation-journal.js').PreparationJournalEntry
      const sendConfigReads = await readJsonl(configLogFile) as Array<{ pid: number; method: string }>
      assert.deepEqual(sendConfigReads.map(item => item.method), ['_profiles/agents/list', '_profiles/agents/read'], 'send discovers roles once and rechecks the effective preparation approval policy')
      assert.equal(new Set(sendConfigReads.map(item => item.pid)).size, 2, 'send verifies the active preparation process separately from role discovery')
      await assert.rejects(preparations.verifySession(installation, { sessionId, cwd: workspace }), /not held by this adapter/)
      return { sent, responses: await readResponses() }
    }

    const recovered = await runScenario('recover-parallel')
    assert.equal(recovered.sent.stage, 'prepared')
    assert.equal(recovered.responses.length, 2)
    assert.deepEqual(recovered.responses.map(r => r.id), ['perm-1', 'perm-2'])
    assert.ok(recovered.responses.every(r => r.result?.outcome?.outcome === 'selected' && r.result?.outcome?.optionId === 'reject'))

    const capped = await runScenario('exceed-cap')
    assert.equal(capped.sent.stage, 'attention')
    assert.match(capped.sent.diagnostic ?? '', /超过上限.*4 次/)
    assert.match(capped.sent.diagnostic ?? '', /未自动批准/)
    assert.equal(capped.responses.length, 4)
    assert.deepEqual(capped.responses.map(r => r.id), ['perm-1', 'perm-2', 'perm-3', 'perm-4'])
    assert.ok(capped.responses.every(r => r.result?.outcome?.outcome === 'selected' && r.result?.outcome?.optionId === 'reject'))

    const noReject = await runScenario('no-reject-option')
    assert.equal(noReject.sent.stage, 'attention')
    assert.match(noReject.sent.diagnostic ?? '', /无安全拒绝选项/)
    assert.match(noReject.sent.diagnostic ?? '', /未自动批准/)
    assert.deepEqual(noReject.responses, [])

    const userInput = await runScenario('request-input')
    assert.equal(userInput.sent.stage, 'attention')
    assert.equal(userInput.sent.diagnostic, '准备阶段请求用户输入；准备连接已释放。')
    assert.deepEqual(userInput.responses, [])
  } finally {
    await preparations.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ChrysConfigurationAcp attaches bounded redacted stderr summary on non-zero exit', {
  category: 'unit',
  reason: 'Exercises the real ChrysConfigurationAcp subprocess exit handler and stderr sanitizer against noisy credential-bearing and empty stderr outputs.',
}, async () => {
  const { ChrysConfigurationAcp, summarizeConfigurationStderr } = await import('../../../domain/agent-adapter-icode/src/client/configuration/acp.js')
  assert.equal(summarizeConfigurationStderr(''), '')
  assert.equal(summarizeConfigurationStderr('   \r\n\t  '), '')
  const redacted = summarizeConfigurationStderr(
    '\u001b[31mError:\u001b[0m Bearer top-secret-bearer api_key="quoted-secret-key" password=plain-pass https://alice:url-pass@example.test/api sk-abcdef1234567890\nFatal: config schema broken',
  )
  assert.match(redacted, /Fatal: config schema broken/)
  assert.match(redacted, /Bearer \[REDACTED\]/)
  assert.match(redacted, /api_key=\[REDACTED\]/)
  assert.match(redacted, /password=\[REDACTED\]/)
  assert.match(redacted, /https:\/\/\[REDACTED\]@example\.test\/api/)
  for (const leaked of ['top-secret-bearer', 'quoted-secret-key', 'plain-pass', 'url-pass', 'sk-abcdef1234567890']) {
    assert.equal(redacted.includes(leaked), false, `stderr summary must not leak ${leaked}`)
  }
  const oversized = summarizeConfigurationStderr('noise '.repeat(400) + 'TAIL-DIAGNOSTIC-MARKER')
  assert.ok(oversized.length <= 512, `expected bounded stderr summary, got ${oversized.length}`)
  assert.match(oversized, /^…/)
  assert.match(oversized, /TAIL-DIAGNOSTIC-MARKER$/)

  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'acp-stderr-summary-'))
  const noisyEntry = join(root, 'noisy-icode'), silentEntry = join(root, 'silent-icode')
  try {
    await writeFile(
      noisyEntry,
      `#!${process.execPath}
process.stderr.write('x'.repeat(6000) + '\\nAuthorization: Bearer real-bearer-secret token=real-token\\nRuntimeError: broken configuration profile\\n');
process.exit(1);
`,
      { mode: 0o700 },
    )
    const noisy = new ChrysConfigurationAcp(noisyEntry, root, {})
    try {
      await assert.rejects(
        noisy.start('0.36.0'),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          assert.match(message, /^iCode configuration process exited \(1\): /)
          assert.match(message, /RuntimeError: broken configuration profile/)
          assert.equal(message.includes('real-bearer-secret'), false)
          assert.equal(message.includes('real-token'), false)
          assert.ok(message.length <= 600)
          return true
        },
      )
    } finally {
      await noisy.close()
    }

    await writeFile(silentEntry, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o700 })
    const silent = new ChrysConfigurationAcp(silentEntry, root, {})
    try {
      await assert.rejects(silent.start('0.36.0'), /^Error: iCode configuration process exited \(1\)$/)
    } finally {
      await silent.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('readonly config ACP pool keeps configRoot removable while idle and deduplicates concurrent restore-mode probes', {
  category: 'unit',
  reason: 'Verifies pooled readonly config ACP runs with cwd outside configRoot so removing configRoot never hits EBUSY on Windows, disposeReadonlyConfigAcps releases the child cleanly, and concurrent cold chrysSessionRestoreMode calls deduplicate to one --help probe.',
}, async () => {
  const { copyFile, realpath } = await import('node:fs/promises')
  const { withReadonlyConfigAcp, disposeReadonlyConfigAcps } = await import('../../../domain/agent-adapter-icode/src/client/configuration/acp.js')
  const { chrysSessionRestoreMode } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'acp-pool-cwd-and-restore-')))
  const binDir = join(root, 'bin')
  const configRoot = join(root, 'config')
  await mkdir(binDir, { recursive: true })
  await mkdir(configRoot, { recursive: true })
  const entry = join(binDir, process.platform === 'win32' ? 'node.exe' : 'icode')
  const acpScript = `#!/usr/bin/env node
const rl = require('node:readline');
rl.createInterface({ input: process.stdin }).on('line', line => {
  const v = JSON.parse(line);
  if (v.id === undefined) return;
  const result = v.method === 'initialize'
    ? { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: {} }
    : { cwd: process.cwd() };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: v.id, result }) + '\\n');
});
`
  try {
    if (process.platform === 'win32') {
      await copyFile(process.execPath, entry)
      await writeFile(join(binDir, 'acp'), acpScript)
    } else {
      await writeFile(entry, acpScript, { mode: 0o700 })
    }
    const observed = await withReadonlyConfigAcp(entry, configRoot, {}, '0.36.0', async connection =>
      await connection.request('_probe/cwd', {}) as { cwd: string },
    )
    assert.equal(await realpath(observed.cwd), binDir, 'pooled ACP process cwd must stay outside configRoot')
    await rm(configRoot, { recursive: true, force: true })
    await disposeReadonlyConfigAcps(configRoot)

    if (process.platform !== 'win32') {
      const probeLog = join(root, 'help-calls.log')
      const helpEntry = join(binDir, 'icode-help')
      await writeFile(
        helpEntry,
        `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(probeLog)}, '1\\n');
setTimeout(() => { process.stdout.write('usage: icode --session --agent --model --workdir\\n'); process.exit(0); }, 80);
`,
        { mode: 0o700 },
      )
      const installation: Parameters<typeof chrysSessionRestoreMode>[0] = {
        entry: helpEntry,
        target: await realpath(helpEntry),
        method: 'external',
        owner: 'test',
        version: '0.36.0',
        environment: {},
        paths: {},
      }
      const modes = await Promise.all([
        chrysSessionRestoreMode(installation),
        chrysSessionRestoreMode(installation),
        chrysSessionRestoreMode(installation),
      ])
      assert.deepEqual(modes, ['guarded-session', 'guarded-session', 'guarded-session'])
      const lines = (await readFile(probeLog, 'utf8')).trim().split('\n').filter(Boolean)
      assert.equal(lines.length, 1, 'concurrent cold chrysSessionRestoreMode calls must share one --help probe')
    }
  } finally {
    await disposeReadonlyConfigAcps(configRoot)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('restricted preparation separates pre-create failures from existing journals and keeps Official Skill enforcement intact', {
  category: 'unit',
  reason: 'Exercises real RestrictedPreparations, preparation-journal, installBuiltinSkill and fake ACP subprocess across pre-create exit, Official Skill upgrade with missing vs existing journals, and corrupt journal rejection.',
}, async () => {
  if (process.platform === 'win32') return
  const { createHash, randomUUID } = await import('node:crypto')
  const { readdir, realpath } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { RestrictedPreparations } = await import('../../../domain/agent-adapter-icode/src/client/restricted-preparation.js')
  const { chrysConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/configuration/configuration.js')
  const { packBuiltinSkill } = await import('../../../../engineering/release/build/builtin-skills.js')
  const { obtainBuiltinSkill } = await import('../../../domain/agent-resources/src/client/builtin-skills.js')
  const { installBuiltinSkill, userSharedAgentsRoot } = await import('../../../domain/agent-adapter-icode/src/client/builtin-skill-install.js')
  const { checkedBuiltinSkill, skillDigest } = await import('../../../../framework/shared/plugin-validation/builtin-skills.js')

  const repository = fileURLToPath(new URL('../../../../', import.meta.url))
  const root = await realpath(await mkdtemp(join(tmpdir(), 'restricted-prep-precreate-')))
  const workspace = join(root, 'workspace'), cfg = join(root, 'cfg'), sessionRoot = join(root, 'session-root')
  const dataDir = join(root, 'adapter-data'), terminalDataDir = join(root, 'terminal-data'), resourceDir = join(root, 'resources')
  const acp = join(root, 'fake-icode'), failFlag = join(root, 'fail-acp.flag'), pythonStub = join(root, 'fake-python')
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'agents'), { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'models'), { recursive: true, mode: 0o700 })
  await mkdir(sessionRoot, { recursive: true, mode: 0o700 })
  await writeFile(join(cfg, 'agents', 'Code.yaml'), 'name: Code\ninstructions: Test role\n', { mode: 0o600 })
  await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36\napi_key: test\n', { mode: 0o600 })

  const sharedAgentsRoot = userSharedAgentsRoot({ HOME: root, USERPROFILE: root })
  const skillDir = join(sharedAgentsRoot, 'skills', 'teams-collaboration')
  await writeFile(pythonStub, `#!${process.execPath}
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('-c')) {
  process.stdout.write(JSON.stringify({ skillSources: { ${JSON.stringify(skillDir)}: ['teams-collaboration'] }, skillDetails: [{ name: 'teams-collaboration', source: ${JSON.stringify(skillDir)} }] }));
  process.exit(0);
}
const sessionId = ${JSON.stringify(randomUUID())};
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === 'session/new') return send({ jsonrpc: '2.0', id: q.id, result: { sessionId } });
  if (q.method === '_session/switch_agent' || q.method === 'session/set_model' || q.method === 'session/set_mode') return send({ jsonrpc: '2.0', id: q.id, result: {} });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } });
  if (q.method === '_chrys/session_runtime') return send({ jsonrpc: '2.0', id: q.id, result: { agentProfile: 'Code', modelProfileId: 'model', runtimeDetails: { model: { profile_id: 'model' }, builtin_tools: {}, web_search_providers: {}, sub_agent_tools: [], mcp_tools: {}, mcp_failures: {}, skill_sources: {}, skill_details: [], hook_sources: [], memory_sources: {} } } });
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  await writeFile(acp, `#!${process.execPath}
const fs = require('node:fs');
const rl = require('node:readline');
if (fs.existsSync(${JSON.stringify(failFlag)})) {
  process.stderr.write('Fatal: acp boot failed with token=secret-value\\n');
  process.exit(1);
}
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === '_profiles/agents/list') return send({ jsonrpc: '2.0', id: q.id, result: { agents: [{ name: 'Code' }] } });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', instructions: 'Test role', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } });
  if (q.method === '_profiles/models/list') return send({ jsonrpc: '2.0', id: q.id, result: { models: [{ id: 'model', name: 'Model 36' }] } });
  if (q.method === '_profiles/models/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { id: 'model', name: 'Model 36' } } });
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  const installation = {
    entry: acp, target: acp, method: 'external' as const, owner: 'test', version: '0.36.0',
    environment: { HOME: root, USERPROFILE: root },
    paths: {
      config: { path: cfg, confidence: 'verified' as const },
      sessionRoot: { path: sessionRoot, confidence: 'verified' as const },
      python: { path: pythonStub, confidence: 'verified' as const },
    },
  }
  const preparations = new RestrictedPreparations(dataDir, terminalDataDir)
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  try {
    const skillV1 = await packBuiltinSkill(repository, 'teams-collaboration', '1.0.15')
    const sourceV1 = await obtainBuiltinSkill(resourceDir, { artifact: skillV1, sha256: skillDigest(JSON.stringify(skillV1)) })
    const pinV1 = await installBuiltinSkill(resourceDir, sharedAgentsRoot, sourceV1)
    const target = { entry: acp, target: acp, configRoot: cfg, version: '0.36.0' }
    const roleDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, installation.environment) as { document: { revision: string } }
    const modelDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'model' }, installation.environment) as { document: { revision: string } }

    const makeRequest = (name: string) => ({
      key: sha(`key-${name}`),
      digest: sha(`digest-${name}`),
      cwd: workspace,
      role: 'Code',
      model: 'model',
      proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision },
      skills: [pinV1],
      guidance: pinV1,
    })

    const failedCreateReq = makeRequest('precreate-fail')
    await writeFile(failFlag, '1')
    const preCreateFailed = await preparations.call(installation, 'work.bootstrap.create', failedCreateReq) as { stage: string; diagnostic?: string }
    assert.equal(preCreateFailed.stage, 'not-created')
    assert.match(preCreateFailed.diagnostic ?? '', /iCode configuration process exited \(1\): Fatal: acp boot failed with token=\[REDACTED\]/)
    assert.equal((preCreateFailed.diagnostic ?? '').includes('secret-value'), false)
    const journalDir = join(dataDir, 'native-preparations')
    assert.deepEqual((await readdir(journalDir)).filter(name => name.endsWith('.json')), [])
    await rm(failFlag)

    const legacyPin = { ...pinV1, directory: join(cfg, 'skills', 'teams-collaboration') }
    const legacyReq = { ...makeRequest('legacy-guidance-dir'), skills: [legacyPin], guidance: legacyPin }
    const legacyResult = await preparations.call(installation, 'work.bootstrap.create', legacyReq) as { stage: string; diagnostic?: string }
    assert.equal(legacyResult.stage, 'not-created')
    assert.match(legacyResult.diagnostic ?? '', /Official guidance is not in the selected iCode Skill directory/)
    assert.deepEqual((await readdir(journalDir)).filter(name => name.endsWith('.json')), [])

    const linkedHome = join(root, 'linked-home')
    await mkdir(linkedHome)
    const linkedRoot = join(linkedHome, '.agents')
    await fs.symlink(sharedAgentsRoot, linkedRoot, 'dir')
    const linkedInstallation = { ...installation, environment: { HOME: linkedHome, USERPROFILE: linkedHome } }
    const createdReq = makeRequest('already-created')
    const created = await preparations.call(linkedInstallation, 'work.bootstrap.create', createdReq) as { stage: string; sessionId?: string; diagnostic?: string }
    assert.equal(created.stage, 'created', created.diagnostic)
    assert.ok(created.sessionId)
    await fs.unlink(linkedRoot)
    await fs.symlink(cfg, linkedRoot, 'dir')
    await assert.rejects(preparations.call(linkedInstallation, 'work.bootstrap.inspect', createdReq), /Official guidance is not in the selected iCode Skill directory/)

    const seededStages = ['create-unknown', 'send-unknown', 'prepared', 'open-unknown'] as const
    const seededReqs = seededStages.map(stage => ({ stage, req: makeRequest(`seeded-${stage}`) }))
    for (const { stage, req } of seededReqs) {
      await writeFile(
        join(journalDir, sha(req.key) + '.json'),
        JSON.stringify({ schemaVersion: 1, requestDigest: req.digest, stage, ...(stage === 'create-unknown' ? {} : { sessionId: randomUUID() }) }),
      )
    }

    const updatedText = Buffer.from(skillV1.files.find(file => file.path === 'SKILL.md')!.content, 'base64').toString('utf8') + '\nUpgraded to 1.0.16.\n'
    const skillV2 = checkedBuiltinSkill({
      ...skillV1,
      version: '1.0.16',
      files: skillV1.files.map(file => file.path === 'SKILL.md' ? { ...file, content: Buffer.from(updatedText).toString('base64'), sha256: skillDigest(updatedText) } : file),
    })
    const sourceV2 = await obtainBuiltinSkill(resourceDir, { artifact: skillV2, sha256: skillDigest(JSON.stringify(skillV2)) })
    await installBuiltinSkill(resourceDir, sharedAgentsRoot, sourceV2)

    const inspectedMissing = await preparations.call(installation, 'work.bootstrap.inspect', failedCreateReq) as { stage: string }
    assert.equal(inspectedMissing.stage, 'not-created')
    await assert.rejects(preparations.call(installation, 'work.bootstrap.review', failedCreateReq), /No exact incomplete native session/)

    await assert.rejects(preparations.call(installation, 'work.bootstrap.inspect', createdReq), /Official Skill changed after preparation/)
    await assert.rejects(preparations.call(installation, 'work.bootstrap.send', createdReq, { prompt: 'do not send with changed skill' }), /Official Skill changed after preparation/)
    await assert.rejects(preparations.call(installation, 'work.bootstrap.review', createdReq), /Official Skill changed after preparation/)
    for (const { stage, req } of seededReqs) {
      await assert.rejects(preparations.call(installation, 'work.bootstrap.inspect', req), /Official Skill changed after preparation/, `stage=${stage} must reject changed Official Skill`)
      if (stage === 'open-unknown') {
        await assert.rejects(preparations.call(installation, 'work.bootstrap.reconcile', req), /Official Skill changed after preparation/)
      }
      if (stage === 'prepared') {
        await assert.rejects(preparations.call(installation, 'work.bootstrap.open', req, { invocation: {} }), /Official Skill changed after preparation/)
      }
    }

    const corruptReq = makeRequest('corrupt-journal')
    await writeFile(join(journalDir, sha(corruptReq.key) + '.json'), '{not-valid-json')
    await assert.rejects(preparations.call(installation, 'work.bootstrap.inspect', corruptReq))
    await assert.rejects(preparations.call(installation, 'work.bootstrap.create', corruptReq))
  } finally {
    await preparations.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

function workDesktop(values: Record<string, string>, launchTerminal?: RemoteDesktopCapabilities['launchTerminal']): RemoteDesktopCapabilities {
  const unexpected = async () => { throw new Error('Unexpected desktop operation') }
  return {
    endpointId: 'remote-work',
    toolEnvironment: async () => ({ state: 'ready', attempt: 1, generation: 1, values }),
    launchTerminal: launchTerminal ?? unexpected,
    listTerminals: unexpected, selectTerminal: unexpected, chooseDirectory: unexpected,
  }
}

if (process.platform === 'linux') caseTest('Remote work terminals apply the shell snapshot before invocation overrides and removals', {
  category: 'unit', reason: 'Execute the generated terminal scripts in a minimal shell for new work and resume.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-work-'))
  const previous = getActiveRemoteDesktop()
  const values = { PATH: root + ':/usr/bin:/bin', SSL_CERT_FILE: join(root, "user's cert.pem"), HTTPS_PROXY: 'http://proxy.invalid', NO_PROXY: 'remote.invalid' }
  const results: unknown[] = []
  try {
    setActiveRemoteDesktop(workDesktop(values, async ({ command, args }) => {
      const output = execFileSync(command, args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HTTPS_PROXY: 'stale' } })
      results.push(JSON.parse(output))
      return { launched: true }
    }))
    const launch = withRemoteTools(async (request: { action: string }) => startLocalTerminal({
      command: process.execPath,
      args: ['-e', 'const e=process.env;console.log(JSON.stringify([e.PATH,e.SSL_CERT_FILE,e.HTTPS_PROXY,e.NO_PROXY]))'],
      environment: { NO_PROXY: request.action }, unsetEnvironment: ['HTTPS_PROXY'],
    }, { cwd: root, dataDir: root }))
    for (const action of ['work.start', 'work.session.resume']) await launch({ action })
    assert.deepEqual(results, [
      [values.PATH, values.SSL_CERT_FILE, null, 'work.start'],
      [values.PATH, values.SSL_CERT_FILE, null, 'work.session.resume'],
    ])
  } finally {
    setActiveRemoteDesktop(previous)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('restricted preparation inherits host proxy and no_proxy, bypasses proxy for loopback MCP, refreshes stale Windows daemon env, and reads standard-mode session.json', {
  category: 'unit',
  reason: 'Verifies proxy/no_proxy inheritance without environment wiping, loopback bypass under env and Windows system proxies, Windows persisted environment freshness, and standard-tier external session.json reading with symlink/world-writable rejection.',
}, async () => {
  const { createHash, randomUUID } = await import('node:crypto')
  const { realpath, symlink } = await import('node:fs/promises')
  const {
    ensureLoopbackNoProxy,
    mergeEnvironment,
    WindowsNetworkEnvironmentTracker,
  } = await import('@icode-teams/plugin-sdk/node')
  const { savedPreparationHistory } = await import('../../../domain/agent-adapter-icode/src/client/preparation-history.js')
  const { RestrictedPreparations } = await import('../../../domain/agent-adapter-icode/src/client/restricted-preparation.js')
  const { chrysConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/configuration/configuration.js')

  const posixEmptyProxy = ensureLoopbackNoProxy({ http_proxy: '', no_proxy: 'internal.example' }, { platform: 'linux', always: true })
  assert.equal(posixEmptyProxy.http_proxy, '')
  assert.equal(posixEmptyProxy.no_proxy, 'internal.example,127.0.0.1,localhost')
  assert.equal(posixEmptyProxy.NO_PROXY, 'internal.example,127.0.0.1,localhost')

  const posixWildcard = ensureLoopbackNoProxy({ HTTP_PROXY: 'http://proxy.example:8080', no_proxy: '*' }, { platform: 'darwin', always: true })
  assert.equal(posixWildcard.no_proxy, '*')
  assert.equal(posixWildcard.NO_PROXY, '*')

  const winSystemProxy = ensureLoopbackNoProxy({ no_proxy: 'corp.example,LOCALHOST' }, { platform: 'win32' })
  assert.equal(winSystemProxy.NO_PROXY, 'corp.example,LOCALHOST,127.0.0.1')
  assert.equal(Object.keys(winSystemProxy).filter(k => /^no_proxy$/i.test(k)).length, 1)

  const mergedWin = mergeEnvironment(
    { AppData: 'C:\\Users\\alice\\AppData\\Roaming', http_proxy: 'http://stale.example:8080', KEEP_ME: 'yes' },
    { APPDATA: 'D:\\prep\\appdata', HTTP_PROXY: 'http://fresh.example:8080' },
    { platform: 'win32', unset: ['KEEP_ME'] },
  )
  assert.equal(mergedWin.APPDATA, 'D:\\prep\\appdata')
  assert.equal('AppData' in mergedWin, false)
  assert.equal(mergedWin.HTTP_PROXY, 'http://fresh.example:8080')
  assert.equal('http_proxy' in mergedWin, false)
  assert.equal('KEEP_ME' in mergedWin, false)

  let persisted: Record<string, string> = { HTTPS_PROXY: 'http://proxy-v1.example:8080', NO_PROXY: 'corp.example', MODEL_TOKEN: 'tok-v1' }
  const tracker = new WindowsNetworkEnvironmentTracker({
    platform: 'win32',
    readWindows: async keys => Object.fromEntries(keys.flatMap(k => persisted[k] !== undefined ? [[k, persisted[k]]] : [])),
  })
  const firstRefresh = await tracker.refresh(['MODEL_TOKEN'])
  assert.deepEqual(firstRefresh, { set: { HTTPS_PROXY: 'http://proxy-v1.example:8080', NO_PROXY: 'corp.example', MODEL_TOKEN: 'tok-v1' }, unset: [] })
  persisted = { NO_PROXY: 'corp-v2.example', MODEL_TOKEN: 'tok-v2' }
  const secondRefresh = await tracker.refresh(['MODEL_TOKEN'])
  assert.deepEqual(secondRefresh, { set: { NO_PROXY: 'corp-v2.example', MODEL_TOKEN: 'tok-v2' }, unset: ['HTTPS_PROXY'] })

  const root = await realpath(await mkdtemp(join(tmpdir(), 'restricted-prep-proxy-acl-')))
  try {
    const stagedWin = await restrictedPreparationProfile({
      directory: join(root, 'profiles'),
      sessionRoot: join(root, 'sessions'),
      role: 'Code',
      model: 'model-id',
      roleContent: JSON.stringify({ name: 'Code', instructions: 'Test', tools: { builtins: ['shell'] }, skills: { paths: ['/x'] } }),
      modelContent: 'id: model-id\nname: Test\napi_key: "{{MODEL_TOKEN}}"\n',
      modelEnvironment: {},
      platform: 'win32',
      systemEnvironment: {
        SystemRoot: 'C:\\Windows',
        AppData: 'C:\\Users\\alice\\AppData\\Roaming',
        CUSTOM_HOST_FLAG: 'preserved',
        http_proxy: '',
        HTTPS_PROXY: 'http://proxy.example:8080',
        all_proxy: 'socks5://proxy.example:1080',
        no_proxy: 'corp.example',
        MODEL_TOKEN: 'secret-token',
      },
    })
    try {
      assert.equal(stagedWin.environment.CUSTOM_HOST_FLAG, 'preserved')
      assert.equal(stagedWin.environment.http_proxy, '')
      assert.equal(stagedWin.environment.HTTPS_PROXY, 'http://proxy.example:8080')
      assert.equal(stagedWin.environment.all_proxy, 'socks5://proxy.example:1080')
      assert.equal(stagedWin.environment.NO_PROXY, 'corp.example,127.0.0.1,localhost')
      assert.equal('no_proxy' in stagedWin.environment, false)
      assert.equal('AppData' in stagedWin.environment, false)
      assert.equal(stagedWin.environment.APPDATA, join(stagedWin.root, 'appdata'))
      assert.equal(stagedWin.environment.MODEL_TOKEN, 'secret-token')
      assert.equal(stagedWin.environment.CHRYS_DEFAULT_AGENT, 'Code')
      assert.equal(stagedWin.environment.CHRYS_PROJECT_SKILLS_ENABLED, '0')
    } finally {
      await stagedWin.dispose()
    }

    if (process.platform !== 'win32') {
      const sessionId = randomUUID()
      const sessionDir = join(root, 'ext-sessions', sessionId.replaceAll('-', '').slice(0, 12))
      const sessionPath = join(sessionDir, 'session.json')
      await mkdir(sessionDir, { recursive: true, mode: 0o755 })
      const envelope = {
        meta: { schema_version: 1, kind: 'chat', session_id: sessionId, primary_cwd: root },
        state: {
          messages: [
            { type: 'message', role: 'user', contents: [{ type: 'text', text: 'Prepare now' }] },
            { type: 'message', role: 'assistant', contents: [{ type: 'text', text: 'Ready.' }] },
          ],
          compressed_msgs: [],
          turn_counter: 1,
        },
        session_checkpoint_id: 'cp-standard',
      }
      await writeFile(sessionPath, JSON.stringify(envelope), { mode: 0o644 })
      await chmod(sessionPath, 0o644)
      const items = await savedPreparationHistory(sessionPath, sessionId, root, 'Prepare now')
      assert.deepEqual(items.map(i => [i.kind, i.text]), [['user', 'Prepare now'], ['assistant', 'Ready.']])

      const linkedPath = join(sessionDir, 'linked-session.json')
      await symlink(sessionPath, linkedPath)
      await assert.rejects(savedPreparationHistory(linkedPath, sessionId, root, 'Prepare now'))

      const linkedDir = join(root, 'linked-ext-dir')
      await symlink(sessionDir, linkedDir)
      await assert.rejects(savedPreparationHistory(join(linkedDir, 'session.json'), sessionId, root, 'Prepare now'), /Unsafe native preparation state/)

      await chmod(sessionPath, 0o666)
      await assert.rejects(savedPreparationHistory(sessionPath, sessionId, root, 'Prepare now'), /filesystem ownership or permissions/)
    }

    if (process.platform !== 'win32') {
      const workspace = join(root, 'workspace'), cfg = join(root, 'cfg'), sessionRoot = join(root, 'session-root')
      const dataDir = join(root, 'adapter-data'), terminalDataDir = join(root, 'terminal-data')
      const acp = join(root, 'fake-icode'), capturedEnvFile = join(root, 'captured-env.json')
      const sessionId = randomUUID()
      await mkdir(workspace, { recursive: true, mode: 0o700 })
      await mkdir(join(cfg, 'agents'), { recursive: true, mode: 0o700 })
      await mkdir(join(cfg, 'models'), { recursive: true, mode: 0o700 })
      await mkdir(sessionRoot, { recursive: true, mode: 0o700 })
      const originalRoleYaml = 'name: Code\ninstructions: Real host role\ntools:\n  builtins:\n    - shell\n'
      await writeFile(join(cfg, 'agents', 'Code.yaml'), originalRoleYaml, { mode: 0o600 })
      await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36\napi_key: test\n', { mode: 0o600 })
      await writeFile(acp, `#!${process.execPath}
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('-I')) {
  fs.writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify(process.env));
}
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === '_profiles/agents/list') return send({ jsonrpc: '2.0', id: q.id, result: { agents: [{ name: 'Code' }] } });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', instructions: 'Real host role', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } });
  if (q.method === '_profiles/models/list') return send({ jsonrpc: '2.0', id: q.id, result: { models: [{ id: 'model', name: 'Model 36' }] } });
  if (q.method === '_profiles/models/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { id: 'model', name: 'Model 36' } } });
  if (q.method === 'session/new') return send({ jsonrpc: '2.0', id: q.id, result: { sessionId: ${JSON.stringify(sessionId)} } });
  if (q.method === '_session/switch_agent' || q.method === 'session/set_model' || q.method === 'session/set_mode') return send({ jsonrpc: '2.0', id: q.id, result: {} });
  if (q.method === '_chrys/session_runtime') return send({ jsonrpc: '2.0', id: q.id, result: { agentProfile: 'Code', modelProfileId: 'model', runtimeDetails: { model: { profile_id: 'model' }, builtin_tools: {}, web_search_providers: {}, sub_agent_tools: [], mcp_tools: {}, mcp_failures: {}, skill_sources: {}, skill_details: [], hook_sources: [], memory_sources: {} } } });
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

      const savedEnv = {
        http_proxy: process.env.http_proxy,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
        no_proxy: process.env.no_proxy,
        NO_PROXY: process.env.NO_PROXY,
        TEAMS_TEST_HOST_SENTINEL: process.env.TEAMS_TEST_HOST_SENTINEL,
      }
      process.env.http_proxy = ''
      process.env.HTTPS_PROXY = 'http://proxy.example.invalid:8080'
      process.env.no_proxy = 'internal.example'
      delete process.env.NO_PROXY
      process.env.TEAMS_TEST_HOST_SENTINEL = 'inherited-host-env'

      const installation = {
        entry: acp, target: acp, method: 'external' as const, owner: 'test', version: '0.36.0',
        environment: { HOME: root, USERPROFILE: root },
        paths: {
          config: { path: cfg, confidence: 'verified' as const },
          sessionRoot: { path: sessionRoot, confidence: 'verified' as const },
          python: { path: acp, confidence: 'verified' as const },
        },
      }
      const preparations = new RestrictedPreparations(dataDir, terminalDataDir)
      const sha = (value: string) => createHash('sha256').update(value).digest('hex')
      try {
        const target = { entry: acp, target: acp, configRoot: cfg, version: '0.36.0' }
        const roleDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, installation.environment) as { document: { revision: string } }
        const modelDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'model' }, installation.environment) as { document: { revision: string } }
        const previousDesktop = getActiveRemoteDesktop()
        const values = { PATH: '/not-for-preparation', ALL_PROXY: 'http://remote.invalid', SSL_CERT_FILE: join(root, 'ca.pem'), NODE_EXTRA_CA_CERTS: join(root, 'node.pem') }
        const create = () => preparations.call(installation, 'work.bootstrap.create', {
          key: sha('proxy-inherit-key'),
          digest: sha('proxy-inherit-digest'),
          cwd: workspace,
          role: 'Code',
          model: 'model',
          proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision },
        })
        setActiveRemoteDesktop(workDesktop(values))
        let created
        try {
          created = await withRemoteTools(create)() as { stage: string; sessionId?: string }
        } finally { setActiveRemoteDesktop(previousDesktop) }
        assert.equal(created.stage, 'created')
        assert.equal(created.sessionId, sessionId)
        const childEnv = JSON.parse(await readFile(capturedEnvFile, 'utf8')) as Record<string, string>
        if (process.platform === 'linux') {
          assert.equal(childEnv.ALL_PROXY, values.ALL_PROXY)
          assert.equal(childEnv.SSL_CERT_FILE, values.SSL_CERT_FILE)
          assert.equal(childEnv.NODE_EXTRA_CA_CERTS, values.NODE_EXTRA_CA_CERTS)
          assert.notEqual(childEnv.PATH, values.PATH)
        }
        assert.equal(childEnv.TEAMS_TEST_HOST_SENTINEL, 'inherited-host-env', 'host base environment must be inherited without replace wiping')
        assert.equal(childEnv.http_proxy, '')
        assert.equal(childEnv.HTTPS_PROXY, 'http://proxy.example.invalid:8080')
        assert.equal(childEnv.no_proxy, 'internal.example,127.0.0.1,localhost', 'no_proxy must not be dropped when http_proxy is empty and must include loopback')
        assert.equal(childEnv.NO_PROXY, 'internal.example,127.0.0.1,localhost')
        assert.equal(childEnv.CHRYS_SESSION_ROOT_DIR, sessionRoot)
        assert.equal(childEnv.CHRYS_PROJECT_SKILLS_ENABLED, '0')
        assert.notEqual(childEnv.HOME, root, 'temporary profile still isolates HOME from real config')
        assert.equal(await readFile(join(cfg, 'agents', 'Code.yaml'), 'utf8'), originalRoleYaml, 'real user Code.yaml must remain untouched')

        let winPersisted: Record<string, string> = {
          HTTPS_PROXY: 'http://refreshed-proxy.example.invalid:9090',
          NO_PROXY: 'fresh-corp.example',
        }
        const winPrep = new RestrictedPreparations(join(root, 'win-adapter-data'), terminalDataDir, {
          platform: 'win32',
          readWindowsEnvironment: async keys => Object.fromEntries(keys.flatMap(k => winPersisted[k] !== undefined ? [[k, winPersisted[k]]] : [])),
        })
        try {
          const req1 = {
            key: sha('win-refresh-1'),
            digest: sha('win-refresh-digest-1'),
            cwd: workspace,
            role: 'Code',
            model: 'model',
            proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision },
          }
          await winPrep.call(installation, 'work.bootstrap.create', req1)
          const env1 = JSON.parse(await readFile(capturedEnvFile, 'utf8')) as Record<string, string>
          assert.equal(env1.HTTPS_PROXY, 'http://refreshed-proxy.example.invalid:9090')
          assert.equal(env1.NO_PROXY, 'fresh-corp.example,127.0.0.1,localhost')
          await winPrep.call(installation, 'work.bootstrap.abort', req1)

          winPersisted = { NO_PROXY: 'after-delete.example' }
          const req2 = {
            key: sha('win-refresh-2'),
            digest: sha('win-refresh-digest-2'),
            cwd: workspace,
            role: 'Code',
            model: 'model',
            proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision },
          }
          await winPrep.call(installation, 'work.bootstrap.create', req2)
          const env2 = JSON.parse(await readFile(capturedEnvFile, 'utf8')) as Record<string, string>
          assert.equal('HTTPS_PROXY' in env2, false, 'deleted persisted proxy must be unset rather than leaking stale daemon process.env')
          assert.equal(env2.NO_PROXY, 'after-delete.example,127.0.0.1,localhost')
        } finally {
          await winPrep.dispose()
        }
      } finally {
        await preparations.dispose()
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('cold resume retires confirmed-exited terminal receipts, validates positive PIDs, and writes a fresh started receipt', {
  category: 'unit',
  reason: 'Verifies session-terminal receipt lifecycle across start -> graceful exit -> retire -> cold resume with a new valid started receipt, plus fail-closed rejection of non-positive PIDs.',
}, async () => {
  const { createHash } = await import('node:crypto')
  const { access } = await import('node:fs/promises')
  const { ensureSessionTerminal, retireExitedSessionTerminal, sessionTerminalExited } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const root = await mkdtemp(join(tmpdir(), 'session-terminal-cold-resume-'))
  const key = JSON.stringify(['/session-root', 'c105f693-920e-4948-b64d-8b1697f40bf8'])
  const file = join(root, createHash('sha256').update(key).digest('hex') + '.json')
  const receiptPath = file + '.process'
  let owner: { pid: number } | undefined
  let starts = 0
  try {
    const initial = await ensureSessionTerminal(root, key, {
      active: async () => owner,
      matchesLaunch: async (active, receipt) => active.pid === process.pid && receipt?.state === 'started' && receipt?.pid === process.pid,
      validate: async () => {},
      start: async path => {
        starts++
        await writeFile(path, JSON.stringify({ pid: process.pid, state: 'started' }))
        owner = { pid: process.pid }
      },
    })
    assert.equal(initial.status, 'resumed')
    assert.equal(starts, 1)
    assert.equal(await retireExitedSessionTerminal(root, key), false, 'live started receipt must never be retired')

    owner = undefined
    const deadPid = 2_000_000_000
    await writeFile(receiptPath, JSON.stringify({ pid: deadPid, state: 'exited', exitCode: 0 }))
    assert.equal(await sessionTerminalExited(root, key), true)

    assert.equal(await retireExitedSessionTerminal(root, key), true)
    await assert.rejects(access(receiptPath), { code: 'ENOENT' })
    await assert.rejects(access(file), { code: 'ENOENT' })

    const resumed = await ensureSessionTerminal(root, key, {
      active: async () => owner,
      matchesLaunch: async (active, receipt) => active.pid === process.pid && receipt?.state === 'started' && Number.isSafeInteger(receipt?.pid) && Number(receipt.pid) > 0,
      validate: async () => {},
      start: async path => {
        starts++
        await writeFile(path, JSON.stringify({ pid: process.pid, state: 'started' }))
        owner = { pid: process.pid }
      },
    })
    assert.equal(resumed.status, 'resumed')
    assert.equal(starts, 2)
    const freshReceipt = JSON.parse(await readFile(receiptPath, 'utf8')) as { pid: number; state: string }
    assert.equal(freshReceipt.state, 'started')
    assert.equal(freshReceipt.pid, process.pid)

    owner = undefined
    for (const badPid of [0, -1]) {
      await writeFile(receiptPath, JSON.stringify({ pid: badPid, state: 'started' }))
      await assert.rejects(sessionTerminalExited(root, key), /进程回执无效/)
      await assert.rejects(retireExitedSessionTerminal(root, key), /进程回执无效/)
      await assert.rejects(ensureSessionTerminal(root, key, {
        active: async () => undefined,
        validate: async () => {},
        start: async () => {},
        timeoutMs: 1,
      }), /进程回执无效/)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('cold-resume restricted preparation recovers missing read_fixed_context confirmation with one bounded follow-up or fails closed in attention', {
  category: 'unit',
  reason: 'Exercises real RestrictedPreparations, restrictedPreparationProfile, preparationReader loopback status, and a fake ACP subprocess to verify cold-resume confirmation recovery, stale receipt retirement, and non-deadlocking attention transitions.',
}, async () => {
  if (process.platform === 'win32') return
  const { createHash, randomUUID } = await import('node:crypto')
  const { access, realpath } = await import('node:fs/promises')
  const { RestrictedPreparations } = await import('../../../domain/agent-adapter-icode/src/client/restricted-preparation.js')
  const { chrysConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/configuration/configuration.js')
  const { preparationReader } = await import('../../../foundation/agent-execution/src/client/preparation-reader.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'restricted-cold-resume-confirm-')))
  const workspace = join(root, 'workspace'), cfg = join(root, 'cfg'), sessionRoot = join(root, 'session-root')
  const dataDir = join(root, 'adapter-data'), terminalDataDir = join(root, 'terminal-data')
  const acp = join(root, 'fake-icode'), pythonStub = join(root, 'fake-python')
  const capturedRoleFile = join(root, 'captured-role.json')
  const behaviorFile = join(root, 'behavior.txt')
  const existingSessionId = randomUUID()
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'agents'), { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'models'), { recursive: true, mode: 0o700 })
  await mkdir(join(sessionRoot, 'sessions', existingSessionId.replaceAll('-', '').slice(0, 12)), { recursive: true, mode: 0o700 })
  await writeFile(join(cfg, 'agents', 'Code.yaml'), 'name: Code\ninstructions: Test role\n', { mode: 0o600 })
  await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36\napi_key: test\n', { mode: 0o600 })

  const sessionJsonPath = join(sessionRoot, 'sessions', existingSessionId.replaceAll('-', '').slice(0, 12), 'session.json')
  const writeSessionJson = async (messages: Array<{ role: string; text: string }>) => {
    await writeFile(sessionJsonPath, JSON.stringify({
      meta: { schema_version: 1, kind: 'chat', session_id: existingSessionId, primary_cwd: workspace, agent_profile: 'Code', model_profile_id: 'model' },
      state: {
        messages: messages.map(m => ({ type: 'message', role: m.role, contents: [{ type: 'text', text: m.text }] })),
        compressed_msgs: [],
        turn_counter: messages.length,
      },
      session_checkpoint_id: 'cp-cold',
    }), { mode: 0o600 })
  }
  await writeSessionJson([{ role: 'user', text: 'turn 1' }, { role: 'assistant', text: 'done 1' }])

  await writeFile(acp, `#!${process.execPath}
const rl = require('node:readline');
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === '_profiles/agents/list') return send({ jsonrpc: '2.0', id: q.id, result: { agents: [{ name: 'Code' }] } });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', instructions: 'Test role', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } });
  if (q.method === '_profiles/models/list') return send({ jsonrpc: '2.0', id: q.id, result: { models: [{ id: 'model', name: 'Model 36' }] } });
  if (q.method === '_profiles/models/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { id: 'model', name: 'Model 36' } } });
  if (q.method === 'session/list') return send({ jsonrpc: '2.0', id: q.id, result: { sessions: [{ sessionId: ${JSON.stringify(existingSessionId)}, cwd: ${JSON.stringify(workspace)}, title: 'Resumed session' }] } });
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  await writeFile(pythonStub, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const rl = require('node:readline');
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
const home = process.env.HOME;
if (home) {
  const roleFile = path.join(home, '.chrys', 'agents', 'Code.yaml');
  if (fs.existsSync(roleFile)) fs.writeFileSync(${JSON.stringify(capturedRoleFile)}, fs.readFileSync(roleFile, 'utf8'));
}
let mcpUrl = '', mcpToken = '', promptsSeen = 0;
const callReader = (args) => new Promise((resolve, reject) => {
  const u = new URL(mcpUrl);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_fixed_context', arguments: args } });
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: 'Bearer ' + mcpToken, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
    let raw = ''; res.on('data', d => raw += d); res.on('end', () => resolve(raw));
  });
  req.on('error', reject); req.end(body);
});
rl.createInterface({ input: process.stdin }).on('line', async line => {
  const q = JSON.parse(line);
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === 'session/list') return send({ jsonrpc: '2.0', id: q.id, result: { sessions: [{ sessionId: ${JSON.stringify(existingSessionId)}, cwd: ${JSON.stringify(workspace)}, title: 'Resumed session' }] } });
  if (q.method === 'session/load') {
    const server = (q.params.mcpServers || [])[0];
    if (server) {
      mcpUrl = server.url;
      const auth = (server.headers || []).find(h => h.name.toLowerCase() === 'authorization');
      mcpToken = auth ? auth.value.replace(/^Bearer\\s+/i, '') : '';
    }
    return send({ jsonrpc: '2.0', id: q.id, result: {} });
  }
  if (q.method === '_session/switch_agent' || q.method === 'session/set_model' || q.method === 'session/set_mode') return send({ jsonrpc: '2.0', id: q.id, result: {} });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } });
  if (q.method === '_chrys/session_runtime') return send({ jsonrpc: '2.0', id: q.id, result: { agentProfile: 'Code', modelProfileId: 'model', runtimeDetails: { model: { profile_id: 'model' }, builtin_tools: {}, web_search_providers: {}, sub_agent_tools: [], mcp_tools: { teams_fixed_context: ['read_fixed_context'] }, mcp_failures: {}, skill_sources: {}, skill_details: [], hook_sources: [], memory_sources: {} } } });
  if (q.method === 'session/prompt') {
    promptsSeen++;
    const text = (q.params.prompt || []).map(p => p.text).join('');
    const behavior = fs.readFileSync(${JSON.stringify(behaviorFile)}, 'utf8').trim();
    if (behavior === 'recover-on-followup' && promptsSeen === 2 && mcpUrl) {
      await callReader({ operation: 'bind' });
      await callReader({ operation: 'confirm' });
    }
    const doc = JSON.parse(fs.readFileSync(${JSON.stringify(sessionJsonPath)}, 'utf8'));
    doc.state.messages.push({ type: 'message', role: 'user', contents: [{ type: 'text', text }] });
    doc.state.messages.push({ type: 'message', role: 'assistant', contents: [{ type: 'text', text: promptsSeen === 1 ? '本轮没有可执行命令工具。' : '已读取最新上下文，继续下一步。' }] });
    fs.writeFileSync(${JSON.stringify(sessionJsonPath)}, JSON.stringify(doc));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: q.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    return send({ jsonrpc: '2.0', id: q.id, result: { stopReason: 'end_turn' } });
  }
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  const installation = {
    entry: acp, target: acp, method: 'external' as const, owner: 'test', version: '0.36.0',
    environment: { HOME: root, USERPROFILE: root },
    paths: {
      config: { path: cfg, confidence: 'verified' as const },
      sessionRoot: { path: sessionRoot, confidence: 'verified' as const },
      python: { path: pythonStub, confidence: 'verified' as const },
    },
  }
  const preparations = new RestrictedPreparations(dataDir, terminalDataDir)
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const target = { entry: acp, target: acp, configRoot: cfg, version: '0.36.0' }
  const roleDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, installation.environment) as { document: { revision: string } }
  const modelDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'model' }, installation.environment) as { document: { revision: string } }

  const terminalDir = join(terminalDataDir, 'session-terminals')
  await mkdir(terminalDir, { recursive: true, mode: 0o700 })
  const staleKey = JSON.stringify([sessionRoot, existingSessionId])
  const staleMeta = join(terminalDir, sha(staleKey) + '.json')
  const staleReceipt = staleMeta + '.process'
  await writeFile(staleMeta, JSON.stringify({ receiptPath: staleReceipt }), { mode: 0o600 })
  await writeFile(staleReceipt, JSON.stringify({ pid: 2_000_000_000, state: 'exited', exitCode: 0 }), { mode: 0o600 })

  try {
    let confirmed = false
    const readerA = await preparationReader(async input => {
      if (input.operation === 'confirm') confirmed = true
      return { ok: true }
    }, { status: () => ({ requiresConfirmation: true, confirmed }) })
    try {
      await writeFile(behaviorFile, 'recover-on-followup')
      const reqA = {
        key: sha('cold-resume-recover'),
        digest: sha('cold-resume-recover-digest'),
        cwd: workspace,
        role: 'Code',
        model: 'model',
        sessionId: existingSessionId,
        proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision },
      }
      const created = await preparations.call(installation, 'work.bootstrap.create', reqA, { reader: readerA.endpoint }) as { stage: string; sessionId?: string }
      assert.equal(created.stage, 'created')
      assert.equal(created.sessionId, existingSessionId)
      await assert.rejects(access(staleReceipt), { code: 'ENOENT' })
      const roleProfile = JSON.parse(await readFile(capturedRoleFile, 'utf8')) as { instructions: string }
      assert.match(roleProfile.instructions, /冷恢复刷新轮/)

      const sent = await preparations.call(installation, 'work.bootstrap.send', reqA, { prompt: '请继续处理当前节点。' }) as { stage: string }
      assert.equal(sent.stage, 'prepared', 'bounded follow-up should recover missing read_fixed_context confirmation')
      assert.equal(confirmed, true)
    } finally {
      await readerA.close()
    }

    const readerB = await preparationReader(async () => ({ ok: true }), { status: () => ({ requiresConfirmation: true, confirmed: false }) })
    try {
      await writeFile(behaviorFile, 'never-confirm')
      const reqB = {
        key: sha('cold-resume-attention'),
        digest: sha('cold-resume-attention-digest'),
        cwd: workspace,
        role: 'Code',
        model: 'model',
        sessionId: existingSessionId,
        proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision },
      }
      await preparations.call(installation, 'work.bootstrap.create', reqB, { reader: readerB.endpoint })
      const sent = await preparations.call(installation, 'work.bootstrap.send', reqB, { prompt: '请继续处理当前节点。' }) as { stage: string; diagnostic?: string }
      assert.equal(sent.stage, 'attention', 'unconfirmed preparation must settle in attention instead of deadlocking in prepared')
      assert.match(sent.diagnostic ?? '', /read_fixed_context confirm/)
    } finally {
      await readerB.close()
    }
  } finally {
    await preparations.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('work.capabilities and readonlyNativeSkillCatalog reuse stat-stamped probes and invalidate immediately on change', {
  category: 'unit',
  reason: 'Verifies launch-time subprocess deduplication preserves exact invalidation when launchers or Skill directories change.',
}, async () => {
  if (process.platform === 'win32') return
  const { realpath } = await import('node:fs/promises')
  const { workLaunch } = await import('../../../domain/agent-adapter-icode/src/client/work-launch.js')
  const { readonlyNativeSkillCatalog } = await import('../../../domain/agent-adapter-icode/src/client/readonly-skill-catalog.js')
  const { userSharedAgentsRoot } = await import('../../../domain/agent-adapter-icode/src/client/builtin-skill-install.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'work-launch-cache-')))
  const cfg = join(root, 'cfg'), workspace = join(root, 'workspace')
  const fakeEntry = join(root, 'fake-icode'), fakePython = join(root, 'fake-python')
  const helpLog = join(root, 'help.log'), catalogLog = join(root, 'catalog.log')
  await mkdir(cfg, { recursive: true, mode: 0o700 })
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  const writeEntry = async (strict: boolean) => {
    await writeFile(fakeEntry, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(helpLog)}, 'help\\n');
console.log('Usage --session --agent --model --workdir${strict ? ' --strict-session' : ''}');
`, { mode: 0o700 })
  }
  await writeEntry(true)
  await writeFile(fakePython, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(catalogLog)}, 'catalog\\n');
process.stdout.write(JSON.stringify({ skillSources: {}, skillDetails: [], discoveryRoots: [], warnings: [], skillsEnabled: false }));
`, { mode: 0o700 })

  const installation = {
    entry: fakeEntry, target: fakeEntry, method: 'external' as const, owner: 'test', version: '0.36.0',
    environment: { HOME: root, USERPROFILE: root },
    paths: {
      config: { path: cfg, confidence: 'verified' as const },
      sessionRoot: { path: root, confidence: 'verified' as const },
      python: { path: fakePython, confidence: 'verified' as const },
    },
  }
  try {
    const { chrysSessionRestoreMode } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
    const cap1 = await workLaunch(root, installation, { action: 'work.capabilities' }) as { status: string; strictResume?: boolean }
    const cap2 = await workLaunch(root, installation, { action: 'work.capabilities' }) as { status: string; strictResume?: boolean }
    const restoreMode1 = await chrysSessionRestoreMode(installation)
    assert.equal(cap1.status, 'supported'); assert.equal(cap1.strictResume, true); assert.equal(restoreMode1, 'strict')
    assert.deepEqual(cap2, cap1)
    assert.equal((await readFile(helpLog, 'utf8')).trim().split('\n').length, 1, 'work.capabilities and chrysSessionRestoreMode must share one stat-stamped --help probe')

    await writeEntry(false)
    const cap3 = await workLaunch(root, installation, { action: 'work.capabilities' }) as { status: string; strictResume?: boolean }
    const restoreMode2 = await chrysSessionRestoreMode(installation)
    assert.equal(cap3.strictResume, false); assert.equal(restoreMode2, 'guarded-session')
    assert.equal((await readFile(helpLog, 'utf8')).trim().split('\n').length, 2)

    const { createHash } = await import('node:crypto')
    const { packBuiltinSkill } = await import('../../../../engineering/release/build/builtin-skills.js')
    const { obtainBuiltinSkill } = await import('../../../domain/agent-resources/src/client/builtin-skills.js')
    const dataRoot = join(root, 'plugins')
    const adapterDataDir = join(dataRoot, 'agent-management', 'data')
    const resourceDataDir = join(dataRoot, 'agent-resources', 'data')
    await mkdir(adapterDataDir, { recursive: true, mode: 0o700 })
    const artifact = await packBuiltinSkill(process.cwd(), 'teams-collaboration', '1.0.0')
    const officialSha = createHash('sha256').update(JSON.stringify(artifact)).digest('hex')
    const prepared = await obtainBuiltinSkill(resourceDataDir, { artifact, sha256: officialSha })
    const installed1 = await workLaunch(adapterDataDir, installation, { action: 'work.builtin.install', skills: [prepared], serviceOrigin: 'https://teams.example' }) as Array<{ directory: string; contentSha256: string }>
    assert.equal(installed1.length, 1)
    const installed2 = await workLaunch(adapterDataDir, installation, { action: 'work.builtin.install', skills: [prepared], serviceOrigin: 'https://teams.example' }) as Array<{ directory: string; contentSha256: string }>
    assert.deepEqual(installed2, installed1, 'already-installed official Skill returns identical verified pin via fast-path')
    await writeFile(join(installed1[0]!.directory, 'SKILL.md'), '# tampered\n', { mode: 0o600 })
    const repaired = await workLaunch(adapterDataDir, installation, { action: 'work.builtin.install', skills: [prepared], serviceOrigin: 'https://teams.example' }) as Array<{ directory: string; contentSha256: string }>
    assert.equal(repaired[0]!.contentSha256, installed1[0]!.contentSha256)
    assert.notEqual(await readFile(join(installed1[0]!.directory, 'SKILL.md'), 'utf8'), '# tampered\n')

    const catDir = join(root, 'skill-catalog')
    await readonlyNativeSkillCatalog(catDir, installation, workspace, { name: 'Code', content: 'name: Code\n' })
    await readonlyNativeSkillCatalog(catDir, installation, workspace, { name: 'Code', content: 'name: Code\n' })
    assert.equal((await readFile(catalogLog, 'utf8')).trim().split('\n').length, 1, 'preflight -> bootstrap.create must not spawn duplicate Python skill catalog probes')

    const sharedSkills = join(userSharedAgentsRoot(installation.environment), 'skills', 'teams-collaboration')
    await mkdir(sharedSkills, { recursive: true, mode: 0o700 })
    await writeFile(join(sharedSkills, 'SKILL.md'), '# skill v1\n', { mode: 0o600 })
    await readonlyNativeSkillCatalog(catDir, installation, workspace, { name: 'Code', content: 'name: Code\n' })
    assert.equal((await readFile(catalogLog, 'utf8')).trim().split('\n').length, 2, 'adding a Skill file must invalidate the skill catalog cache immediately')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('readonly Skill discovery probe carries the workdir API names of the engine it will run on', {
  category: 'unit',
  reason: 'iCode 0.37.0 renamed load_settings(project_root=) to workdir= and create_skills_provider(project_skills_enabled=) to workdir_skills_enabled=; a probe that emits the wrong names aborts before any session is created (Settings.__init__ TypeError), and the engine rejects a mismatch through the __version__ check.',
}, async () => {
  const { skillDiscoveryProbe } = await import('../../../domain/agent-adapter-icode/src/client/readonly-skill-catalog.js')
  const legacy = skillDiscoveryProbe('0.36.0')
  const current = skillDiscoveryProbe('0.37.0')
  assert.match(legacy, /settings=load_settings\(project_root=Path\.cwd\(\)\)/)
  assert.match(legacy, /project_skills_enabled=settings\.settings\.project_skills_enabled/)
  assert.doesNotMatch(legacy, /workdir/)
  assert.match(current, /settings=load_settings\(workdir=Path\.cwd\(\)\)/)
  assert.match(current, /workdir_skills_enabled=settings\.settings\.workdir_skills_enabled/)
  assert.doesNotMatch(current, /project_root|project_skills_enabled/)
  assert.match(skillDiscoveryProbe('0.29.2'), /project_root=Path\.cwd\(\)/)
  assert.match(skillDiscoveryProbe('1.0.0'), /load_settings\(workdir=Path\.cwd\(\)\)/)
  for (const probe of [legacy, current]) {
    assert.match(probe, /if __version__ != sys\.argv\[4\]: raise RuntimeError\('runtime version changed'\)/)
    assert.match(probe, /raise RuntimeError\('configuration root changed'\)/)
  }
})

caseTest('readonly Skill discovery failures report the engine stderr instead of hiding the cause', {
  category: 'unit',
  reason: 'The previous catch discarded the child stderr, so 0.37.0 API drift reached the user as an opaque "Skill discovery failed" and required external reproduction to explain; the diagnostic must carry the real engine error.',
}, async () => {
  const { skillDiscoveryFailure } = await import('../../../domain/agent-adapter-icode/src/client/readonly-skill-catalog.js')
  const stderr = "  TypeError: Settings.__init__() got an unexpected keyword argument 'project_root'\n"
  const described = skillDiscoveryFailure(Object.assign(new Error('Command failed'), { stderr }))
  assert.match(described.message, /^iCode read-only Skill discovery failed; no native session was created/)
  assert.match(described.message, /TypeError: Settings\.__init__\(\) got an unexpected keyword argument 'project_root'/)
  assert.equal(skillDiscoveryFailure(new Error('spawn ENOENT')).message, 'iCode read-only Skill discovery failed; no native session was created')
  assert.ok(skillDiscoveryFailure(Object.assign(new Error('failed'), { stderr: 'x'.repeat(10_000) })).message.length < 2_000, 'engine output stays bounded')
})

caseTest('readonly Skill discovery keeps the engine stderr on a real spawn failure', {
  category: 'unit',
  reason: 'The message formatter only helps when the spawn catch hands it the child error; a real non-zero interpreter exit proves the wiring and that the engine output actually reaches the user.',
}, async () => {
  const { readonlyNativeSkillCatalog } = await import('../../../domain/agent-adapter-icode/src/client/readonly-skill-catalog.js')
  const root = await mkdtemp(join(tmpdir(), 'skill-probe-stderr-'))
  const fakePython = join(root, process.platform === 'win32' ? 'python.exe' : 'python')
  try {
    await copyFile(process.execPath, fakePython); await chmod(fakePython, 0o755)
    const installation = {
      entry: fakePython, target: fakePython, method: 'external' as const, owner: 'test', version: '0.36.0', environment: {},
      paths: {
        config: { path: root, confidence: 'verified' as const },
        python: { path: fakePython, confidence: 'verified' as const },
      },
    }
    await assert.rejects(readonlyNativeSkillCatalog(join(root, 'catalog'), installation, root, { name: 'Code', content: 'name: Code\n' }), (error: Error) => {
      const [head, ...engine] = error.message.split('\n')
      assert.equal(head, 'iCode read-only Skill discovery failed; no native session was created')
      assert.ok(engine.join('\n').trim(), 'the child stderr must be carried into the diagnostic')
      return true
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('readonly Skill discovery isolates cancellation between concurrent callers', {
  category:'unit',reason:'Controlled temporary-file writes hold real probe invocations at their subprocess boundary; aborting a configuration owner must not cancel a separate launch caller sharing the same target and fingerprint.',
},async t=>{
  const {readonlyNativeSkillCatalog}=await import('../../../domain/agent-adapter-icode/src/client/readonly-skill-catalog.js')
  const root=await mkdtemp(join(tmpdir(),'skill-probe-cancel-')),python=join(root,process.platform==='win32'?'python.exe':'python'),data=join(root,'catalog')
  const firstGate=testGate(t,'first Skill probe staged'),secondGate=testGate(t,'independent Skill probe staged')
  const write=fs.writeFile,owner=new AbortController()
  let writes=0
  const mock=t.mock.method(fs,'writeFile',async(...args:Parameters<typeof fs.writeFile>)=>{
    if(String(args[0]).startsWith(data)){if(++writes===1)await firstGate.enter();else if(writes===2)await secondGate.enter()}
    return write(...args)
  })
  syncBuiltinESMExports()
  let first:Promise<void>|undefined,second:Promise<void>|undefined
  try{
    await copyFile(process.execPath,python);await chmod(python,0o755)
    const installation={entry:python,target:python,method:'external' as const,owner:'test',version:'0.38.0',environment:{HOME:root,USERPROFILE:root},paths:{config:{path:root,confidence:'verified' as const},python:{path:python,confidence:'verified' as const}}}
    const role={name:'Code',content:'name: Code\n'}
    first=assert.rejects(readonlyNativeSkillCatalog(data,installation,root,role,{signal:owner.signal}),/configuration caller cancelled/)
    await firstGate.entered
    second=assert.rejects(readonlyNativeSkillCatalog(data,installation,root,role),/iCode read-only Skill discovery failed/)
    await secondGate.entered
    owner.abort(new Error('configuration caller cancelled'));firstGate.release();secondGate.release()
    await Promise.all([first,second]);assert.equal(writes,2);assert.deepEqual(await readdir(data),[])
  }finally{
    firstGate.release();secondGate.release();await Promise.allSettled([first,second]);mock.mock.restore();syncBuiltinESMExports();await rm(root,{recursive:true,force:true})
  }
})

caseTest('work.bootstrap.direct-open validates inputs, skips ACP native.resume preflight, and opens existing session', {
  category: 'unit',
  reason: 'Verifies D10-B adapter direct-open path in both RestrictedPreparations and plugin entry envelope validation without requiring a desktop terminal.',
}, async () => {
  if (process.platform === 'win32') return
  const { createHash, randomUUID } = await import('node:crypto')
  const { realpath } = await import('node:fs/promises')
  const { RestrictedPreparations } = await import('../../../domain/agent-adapter-icode/src/client/restricted-preparation.js')
  const { chrysConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/configuration/configuration.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'direct-open-adapter-')))
  const workspace = join(root, 'workspace'), cfg = join(root, 'cfg'), sessionRoot = join(root, 'session-root')
  const dataDir = join(root, 'adapter-data'), terminalDataDir = join(root, 'terminal-data')
  const acp = join(root, 'fake-icode'), pythonStub = join(root, 'fake-python')
  const acpMethodsFile = join(root, 'acp-methods.log')
  const sessionId = randomUUID()
  const lockPrefix = join(sessionRoot, 'sessions', '.locks', sessionId.replaceAll('-', '').slice(0, 12))
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'agents'), { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'models'), { recursive: true, mode: 0o700 })
  await mkdir(join(sessionRoot, 'sessions', '.locks'), { recursive: true, mode: 0o700 })
  await writeFile(join(cfg, 'agents', 'Code.yaml'), 'name: Code\ninstructions: Direct open role\n', { mode: 0o600 })
  await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36\napi_key: test\n', { mode: 0o600 })

  await writeFile(acp, `#!${process.execPath}
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--help')) { console.log('Usage --session --strict-session --agent --model --workdir'); process.exit(0); }
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(acpMethodsFile)}, q.method + '\\n');
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === '_profiles/agents/list') return send({ jsonrpc: '2.0', id: q.id, result: { agents: [{ name: 'Code' }] } });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', instructions: 'Direct open role' } } });
  if (q.method === '_profiles/models/list') return send({ jsonrpc: '2.0', id: q.id, result: { models: [{ id: 'model', name: 'Model 36' }] } });
  if (q.method === '_profiles/models/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { id: 'model', name: 'Model 36' } } });
  if (q.method === 'session/list') return send({ jsonrpc: '2.0', id: q.id, result: { sessions: [{ sessionId: ${JSON.stringify(sessionId)}, cwd: ${JSON.stringify(workspace)}, title: 'Imported' }] } });
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  await writeFile(pythonStub, `#!${process.execPath}
const fs = require('node:fs');
const lockFile = process.argv.at(-1);
const held = fs.existsSync(lockFile) && fs.readFileSync(lockFile, 'utf8').trim() === 'HELD';
process.stdout.write(JSON.stringify({ [lockFile]: held }) + '\\n');
`, { mode: 0o700 })

  const installation = {
    entry: acp, target: acp, method: 'external' as const, owner: 'test', version: '0.36.0',
    environment: { HOME: root, USERPROFILE: root },
    paths: {
      config: { path: cfg, confidence: 'verified' as const },
      sessionRoot: { path: sessionRoot, confidence: 'verified' as const },
      python: { path: pythonStub, confidence: 'verified' as const },
    },
  }
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const target = { entry: acp, target: acp, configRoot: cfg, version: '0.36.0' }
  const roleDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, installation.environment) as { document: { revision: string } }
  const modelDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'model' }, installation.environment) as { document: { revision: string } }

  const startedInvocations: Array<{ args: string[]; environment?: Record<string, string> }> = []
  const phases: Array<{ phase: string; durationMs: number; outcome: 'completed' | 'failed' }> = []
  const onPhase = (value: typeof phases[number]) => { phases.push(value) }
  const terminalFailure = new Error('original controlled terminal launch failure')
  let failTerminal = true
  const preparations = new RestrictedPreparations(dataDir, terminalDataDir, {
    startTerminal: async (inv, opts) => {
      if (failTerminal) throw terminalFailure
      startedInvocations.push({ args: inv.args, environment: inv.environment })
      if (opts.receiptPath) {
        await writeFile(opts.receiptPath, JSON.stringify({ pid: process.pid, state: 'started' }), { mode: 0o600 })
      }
      await writeFile(lockPrefix + '.active.lock', 'HELD', { mode: 0o600 })
      await writeFile(lockPrefix + '.active.json', JSON.stringify({ session_id: sessionId, pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 })
      return { message: 'started' }
    },
  })
  const baseReq = {
    key: sha('direct-open-key'),
    digest: sha('direct-open-digest'),
    cwd: workspace,
    role: 'Code',
    model: 'model',
    proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision },
  }
  const invocation = {
    ICODE_TEAMS_CLI: '/usr/local/bin/icode-teams',
    ICODE_TEAMS_CONTEXT_PACKAGE: JSON.stringify({ componentId: 'team-collaboration', requestId: 'req-direct-open' }),
  }
  try {
    await assert.rejects(
      preparations.call(installation, 'work.bootstrap.direct-open', baseReq, { invocation }),
      /Direct open requires an exact existing native session/,
    )
    await assert.rejects(
      preparations.call(installation, 'work.bootstrap.direct-open', { ...baseReq, sessionId }),
      /Direct open requires an exact session invocation context/,
    )
    await assert.rejects(
      preparations.call(installation, 'work.bootstrap.direct-open', { ...baseReq, sessionId }, { invocation, onPhase }),
      error => error === terminalFailure,
      'diagnostics must preserve the exact original terminal error object',
    )
    assert.deepEqual(phases.map(value => [value.phase, value.outcome]), [['configuration.verify', 'completed'], ['terminal.open', 'failed']])
    assert.equal(startedInvocations.length, 0, 'failed launch is not retried')
    assert.equal(JSON.stringify(phases).includes(root), false)
    phases.length = 0; failTerminal = false
    await writeFile(acpMethodsFile, '')
    const opened = await preparations.call(installation, 'work.bootstrap.direct-open', { ...baseReq, sessionId }, {
      invocation,
      runtimeEnv: { ICODE_TEAMS_TEST_TOKEN: 'direct-open-token' },
      onPhase,
    }) as { stage: string; sessionId: string }
    assert.deepEqual(opened, { stage: 'opened', sessionId })
    assert.deepEqual(phases.map(value => [value.phase, value.outcome]), [['configuration.verify', 'completed'], ['terminal.open', 'completed']])
    assert.equal(JSON.stringify(phases).includes('direct-open-token'), false)
    assert.equal(startedInvocations.length, 1)
    assert.ok(startedInvocations[0]!.args.includes('--session'))
    assert.ok(startedInvocations[0]!.args.includes(sessionId))
    assert.equal(startedInvocations[0]!.environment?.ICODE_TEAMS_TEST_TOKEN, 'direct-open-token')
    const acpMethods = (await readFile(acpMethodsFile, 'utf8')).trim().split('\n').filter(Boolean)
    assert.equal(acpMethods.includes('session/load'), false, 'direct-open must skip redundant ACP native.resume preflight')

    const already = await preparations.call(installation, 'work.bootstrap.direct-open', { ...baseReq, sessionId }, { invocation }) as { stage: string; sessionId: string }
    assert.deepEqual(already, { stage: 'opened', sessionId })
    assert.equal(startedInvocations.length, 1)
  } finally {
    await preparations.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('resumeChrysTerminal skips redundant ACP native.resume preflight in strict mode while preserving guarded-session preflight', {
  category: 'unit',
  reason: 'Verifies cold-resume terminal launch uses one readonly session/list check and skips cold ACP native.resume when --strict-session is supported, while retaining ACP native.resume preflight for older guarded-session CLIs.',
}, async () => {
  if (process.platform === 'win32') return
  const { randomUUID } = await import('node:crypto')
  const { realpath } = await import('node:fs/promises')
  const { resumeChrysTerminal } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  const { bindSessionInvocation } = await import('../../../domain/agent-adapter-icode/src/client/session-invocation.js')
  const { workLaunch } = await import('../../../domain/agent-adapter-icode/src/client/work-launch.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'resume-strict-vs-guarded-')))
  const workspace = join(root, 'workspace'), cfg = join(root, 'cfg'), sessionRoot = join(root, 'session-root')
  const strictEntry = join(root, 'fake-icode-strict'), guardedEntry = join(root, 'fake-icode-guarded')
  const pythonStub = join(root, 'fake-python')
  const strictMethodsFile = join(root, 'strict-acp-methods.log')
  const guardedMethodsFile = join(root, 'guarded-acp-methods.log')
  const sessionId = randomUUID()
  const lockPrefix = join(sessionRoot, 'sessions', '.locks', sessionId.replaceAll('-', '').slice(0, 12))
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await mkdir(cfg, { recursive: true, mode: 0o700 })
  await mkdir(join(sessionRoot, 'sessions', '.locks'), { recursive: true, mode: 0o700 })
  const savedDirectory = join(sessionRoot, 'sessions', sessionId.replaceAll('-', '').slice(0, 12))
  await mkdir(savedDirectory, { mode: 0o700 })
  await writeFile(join(savedDirectory, 'session.json'), JSON.stringify({
    meta: { schema_version: 1, session_id: sessionId, kind: 'chat', primary_cwd: workspace, agent_profile: 'Code', model_profile_id: 'fixture-model' },
    state: { messages: [], compressed_msgs: [], turn_counter: 0, chrys_trajectory: { turns: {} } }, session_checkpoint_id: 'saved',
  }), { mode: 0o600 })

  const makeFakeEntry = (methodsFile: string, strict: boolean) => `#!${process.execPath}
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv.includes('--help')) {
  console.log(${JSON.stringify(strict ? 'Usage --session --strict-session --agent --model --workdir' : 'Usage --session --agent --model --workdir')});
  process.exit(0);
}
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(methodsFile)}, q.method + '\\n');
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === 'session/list') return send({ jsonrpc: '2.0', id: q.id, result: { sessions: [{ sessionId: ${JSON.stringify(sessionId)}, cwd: ${JSON.stringify(workspace)}, title: 'Saved' }] } });
  if (q.method === 'session/load') return send({ jsonrpc: '2.0', id: q.id, result: {} });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code' } } });
  if (q.method === '_profiles/models/list') return send({ jsonrpc: '2.0', id: q.id, result: { models: [{ id: 'fixture-model' }] } });
  if (q.method === '_chrys/session_runtime') return send({ jsonrpc: '2.0', id: q.id, result: { sessionId: ${JSON.stringify(sessionId)}, agentProfile: 'Code', modelProfileId: 'fixture-model', runtimeDetails: { model: { profile_id: 'fixture-model' } } } });
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`
  await writeFile(strictEntry, makeFakeEntry(strictMethodsFile, true), { mode: 0o700 })
  await writeFile(guardedEntry, makeFakeEntry(guardedMethodsFile, false), { mode: 0o700 })
  await writeFile(pythonStub, `#!${process.execPath}
const fs = require('node:fs');
const lockFile = process.argv.at(-1);
const held = fs.existsSync(lockFile) && fs.readFileSync(lockFile, 'utf8').trim() === 'HELD';
process.stdout.write(JSON.stringify({ [lockFile]: held }));
`, { mode: 0o700 })

  const makeInstallation = (entry: string) => ({
    entry, target: entry, version: '0.36.0', method: 'external' as const, owner: 'test',
    environment: { CHRYS_CONFIG_DIR: cfg },
    paths: {
      config: { path: cfg, confidence: 'verified' as const },
      sessionRoot: { path: sessionRoot, confidence: 'verified' as const },
      python: { path: pythonStub, confidence: 'verified' as const },
    },
  })

  try {
    const strictDataDir = join(root, 'strict-data')
    const strictInstall = makeInstallation(strictEntry)
    await bindSessionInvocation(strictDataDir, strictInstall, { sessionId, cwd: workspace }, {
      ICODE_TEAMS_CLI: '/bin/icode-teams',
      ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ componentId: 'team-collaboration', requestId: 'req-strict-resume' }),
      ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify({
        contractVersion: 1,
        componentId: 'team-collaboration',
        scope: { projectId: 'proj-1' },
        authority: { subject: 'user-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) },
        source: { sessionId, cwd: workspace, owner: { adapterId: 'chrys', instanceId: strictEntry, environment: 'local' } },
        locator: { componentId: 'team-collaboration', requestId: 'req-strict-resume' },
      }),
    })
    await writeFile(strictMethodsFile, '')
    let strictStartedArgs: string[] = []
    const strictResumed = await resumeChrysTerminal(strictDataDir, strictInstall, { sessionId, cwd: workspace }, undefined, undefined, {
      start: async (inv, opts) => {
        strictStartedArgs = inv.args
        await writeFile(opts.receiptPath!, JSON.stringify({ pid: process.pid, state: 'started' }), { mode: 0o600 })
        await writeFile(lockPrefix + '.active.lock', 'HELD', { mode: 0o600 })
        await writeFile(lockPrefix + '.active.json', JSON.stringify({ session_id: sessionId, pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 })
        return { message: 'started' }
      },
    })
    assert.equal(strictResumed.status, 'resumed')
    assert.equal(strictResumed.restoreMode, 'strict')
    assert.ok(strictStartedArgs.includes('--strict-session'))
    const strictMethods = (await readFile(strictMethodsFile, 'utf8')).trim().split('\n').filter(Boolean)
    assert.equal(strictMethods.filter(m => m === 'session/list').length, 1, 'strict cold resume must only query session/list once')
    assert.equal(strictMethods.includes('session/load'), false, 'strict cold resume must skip redundant ACP session/load preflight')

    await writeFile(strictMethodsFile, '')
    const alreadyOpen = await workLaunch(strictDataDir, strictInstall, {
      action: 'work.session.resume',
      native: { adapterId: 'chrys', instanceId: strictEntry, environment: 'local', sessionId, cwd: workspace },
    }) as { status: string }
    assert.equal(alreadyOpen.status, 'already-open')
    const reopenMethods = (await readFile(strictMethodsFile, 'utf8')).trim().split('\n').filter(Boolean)
    assert.equal(reopenMethods.filter(m => m === 'session/list').length, 1, 'work.session.resume must not duplicate session/list')
    assert.equal(reopenMethods.includes('session/load'), false)
    await writeFile(strictMethodsFile, '')
    const recovery = await workLaunch(strictDataDir, strictInstall, { action: 'work.recovery', plan: {
      contractVersion: 1, mode: 'resume', sessionId, cwd: workspace, configuration: {}, invocationContext: '',
    } })
    assert.equal('status' in recovery && recovery.status, 'available')
    assert.deepEqual((await readFile(strictMethodsFile, 'utf8')).trim().split('\n'), ['session/list'])


    await rm(lockPrefix + '.active.json', { force: true })
    await rm(lockPrefix + '.active.lock', { force: true })
    const guardedDataDir = join(root, 'guarded-data')
    const guardedInstall = makeInstallation(guardedEntry)
    await writeFile(guardedMethodsFile, '')
    const guardedResumed = await resumeChrysTerminal(guardedDataDir, guardedInstall, { sessionId, cwd: workspace }, undefined, undefined, {
      start: async (_inv, opts) => {
        await writeFile(opts.receiptPath!, JSON.stringify({ pid: process.pid, state: 'started' }), { mode: 0o600 })
        await writeFile(lockPrefix + '.active.lock', 'HELD', { mode: 0o600 })
        await writeFile(lockPrefix + '.active.json', JSON.stringify({ session_id: sessionId, pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 })
        return { message: 'started' }
      },
    })
    assert.equal(guardedResumed.status, 'resumed')
    assert.equal(guardedResumed.restoreMode, 'guarded-session')
    const guardedMethods = (await readFile(guardedMethodsFile, 'utf8')).trim().split('\n').filter(Boolean)
    assert.ok(guardedMethods.includes('session/load'), 'guarded-session CLI must keep ACP session/load preflight')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('RestrictedPreparations deduplicates back-to-back activeChrysSession from send to open while detecting external occupation', {
  category: 'unit',
  reason: 'Verifies D2 send->open handoff avoids a redundant pre-start Python lock probe when lock files are untouched, yet runs full activeChrysSession and blocks external occupation if .active.json appears before open.',
}, async () => {
  if (process.platform === 'win32') return
  const { createHash, randomUUID } = await import('node:crypto')
  const { realpath } = await import('node:fs/promises')
  const { RestrictedPreparations } = await import('../../../domain/agent-adapter-icode/src/client/restricted-preparation.js')
  const { chrysConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/configuration/configuration.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'send-open-handoff-')))
  const workspace = join(root, 'workspace'), cfg = join(root, 'cfg'), sessionRoot = join(root, 'session-root')
  const dataDir = join(root, 'adapter-data'), terminalDataDir = join(root, 'terminal-data')
  const acp = join(root, 'fake-icode'), pythonStub = join(root, 'fake-python')
  const lockProbeLog = join(root, 'lock-probes.log')
  const sessionA = randomUUID(), sessionB = randomUUID()
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'agents'), { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'models'), { recursive: true, mode: 0o700 })
  await mkdir(join(sessionRoot, 'sessions', '.locks'), { recursive: true, mode: 0o700 })
  await writeFile(join(cfg, 'agents', 'Code.yaml'), 'name: Code\ninstructions: Handoff role\n', { mode: 0o600 })
  await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36\napi_key: test\n', { mode: 0o600 })

  const activeIds = [sessionA, sessionB]
  let createIdx = 0
  await writeFile(acp, `#!${process.execPath}
const rl = require('node:readline');
if (process.argv.includes('--help')) { console.log('Usage --session --strict-session --agent --model --workdir'); process.exit(0); }
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === '_profiles/agents/list') return send({ jsonrpc: '2.0', id: q.id, result: { agents: [{ name: 'Code' }] } });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', instructions: 'Handoff role', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } });
  if (q.method === '_profiles/models/list') return send({ jsonrpc: '2.0', id: q.id, result: { models: [{ id: 'model', name: 'Model 36' }] } });
  if (q.method === '_profiles/models/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { id: 'model', name: 'Model 36' } } });
  if (q.method === 'session/list') return send({ jsonrpc: '2.0', id: q.id, result: { sessions: ${JSON.stringify(activeIds)}.map(id => ({ sessionId: id, cwd: ${JSON.stringify(workspace)}, title: 'Handoff' })) } });
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  const counterFile = join(root, 'create-counter.txt')
  await writeFile(counterFile, '0')
  await writeFile(pythonStub, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline');
if (process.argv.includes('-c')) {
  const lockFile = process.argv.at(-1);
  fs.appendFileSync(${JSON.stringify(lockProbeLog)}, lockFile + '\\n');
  const held = fs.existsSync(lockFile) && fs.readFileSync(lockFile, 'utf8').trim() === 'HELD';
  process.stdout.write(JSON.stringify({ [lockFile]: held }) + '\\n');
  process.exit(0);
}
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
const ids = ${JSON.stringify(activeIds)};
let sid = ids[0];
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === 'session/new') {
    const idx = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8').trim());
    fs.writeFileSync(${JSON.stringify(counterFile)}, String(idx + 1));
    sid = ids[idx];
    const sdir = path.join(${JSON.stringify(sessionRoot)}, 'sessions', sid.replaceAll('-', '').slice(0, 12));
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, 'session.json'), JSON.stringify({ meta: { schema_version: 1, kind: 'chat', session_id: sid, primary_cwd: ${JSON.stringify(workspace)}, agent_profile: 'Code', model_profile_id: 'model' }, state: { messages: [], compressed_msgs: [], turn_counter: 0 }, session_checkpoint_id: 'cp-0' }));
    fs.writeFileSync(path.join(${JSON.stringify(sessionRoot)}, 'sessions', '.locks', sid.replaceAll('-', '').slice(0, 12) + '.active.lock'), 'FREE');
    return send({ jsonrpc: '2.0', id: q.id, result: { sessionId: sid } });
  }
  if (q.method === '_session/switch_agent' || q.method === 'session/set_model' || q.method === 'session/set_mode') return send({ jsonrpc: '2.0', id: q.id, result: {} });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } });
  if (q.method === '_chrys/session_runtime') return send({ jsonrpc: '2.0', id: q.id, result: { agentProfile: 'Code', modelProfileId: 'model', runtimeDetails: { model: { profile_id: 'model' }, builtin_tools: {}, web_search_providers: {}, sub_agent_tools: [], mcp_tools: {}, mcp_failures: {}, skill_sources: {}, skill_details: [], hook_sources: [], memory_sources: {} } } });
  if (q.method === 'session/prompt') {
    const text = (q.params.prompt || []).map(p => p.text).join('');
    const sfile = path.join(${JSON.stringify(sessionRoot)}, 'sessions', sid.replaceAll('-', '').slice(0, 12), 'session.json');
    const doc = JSON.parse(fs.readFileSync(sfile, 'utf8'));
    doc.state.messages.push({ type: 'message', role: 'user', contents: [{ type: 'text', text }] });
    doc.state.messages.push({ type: 'message', role: 'assistant', contents: [{ type: 'text', text: '准备完成。' }] });
    fs.writeFileSync(sfile, JSON.stringify(doc));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '准备完成。' } } } });
    return send({ jsonrpc: '2.0', id: q.id, result: { stopReason: 'end_turn' } });
  }
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  const installation = {
    entry: acp, target: acp, method: 'external' as const, owner: 'test', version: '0.36.0',
    environment: { HOME: root, USERPROFILE: root },
    paths: {
      config: { path: cfg, confidence: 'verified' as const },
      sessionRoot: { path: sessionRoot, confidence: 'verified' as const },
      python: { path: pythonStub, confidence: 'verified' as const },
    },
  }
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const target = { entry: acp, target: acp, configRoot: cfg, version: '0.36.0' }
  const roleDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, installation.environment) as { document: { revision: string } }
  const modelDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'model' }, installation.environment) as { document: { revision: string } }

  const phases: Array<{ phase: string; durationMs: number; outcome: 'completed' | 'failed' }> = []
  const phaseOptions = { onPhase: (value: typeof phases[number]) => { phases.push(value) } }
  let startCalls = 0
  const preparations = new RestrictedPreparations(dataDir, terminalDataDir, {
    startTerminal: async (inv, opts) => {
      startCalls++
      const sid = inv.args[inv.args.indexOf('--session') + 1]!
      const lp = join(sessionRoot, 'sessions', '.locks', sid.replaceAll('-', '').slice(0, 12))
      if (opts.receiptPath) await writeFile(opts.receiptPath, JSON.stringify({ pid: process.pid, state: 'started' }), { mode: 0o600 })
      await writeFile(lp + '.active.lock', 'HELD', { mode: 0o600 })
      await writeFile(lp + '.active.json', JSON.stringify({ session_id: sid, pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 })
      return { message: 'started' }
    },
  })
  const makeInv = (requestId: string) => ({
    ICODE_TEAMS_CLI: '/usr/local/bin/icode-teams',
    ICODE_TEAMS_CONTEXT_PACKAGE: JSON.stringify({ componentId: 'team-collaboration', requestId }),
  })
  try {
    await writeFile(lockProbeLog, '')
    const reqA = { key: sha('handoff-a'), digest: sha('handoff-a-digest'), cwd: workspace, role: 'Code', model: 'model', proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision } }
    await preparations.call(installation, 'work.bootstrap.create', reqA, phaseOptions)
    const sentA = await preparations.call(installation, 'work.bootstrap.send', reqA, { prompt: '请确认上下文 A。', ...phaseOptions }) as { stage: string }
    assert.equal(sentA.stage, 'prepared')
    assert.equal((await readFile(lockProbeLog, 'utf8')).trim().split('\n').filter(Boolean).length, 1, 'send exit runs 1 lock probe')
    const openedA = await preparations.call(installation, 'work.bootstrap.open', reqA, { invocation: makeInv('req-a'), ...phaseOptions }) as { stage: string }
    assert.equal(openedA.stage, 'opened')
    assert.equal(startCalls, 1)
    assert.equal((await readFile(lockProbeLog, 'utf8')).trim().split('\n').filter(Boolean).length, 2, 'immediate open skips duplicate pre-start probe and only runs post-launch confirmation probe')

    for (const phase of ['configuration.verify', 'model.environment.prepare', 'profile.prepare', 'native.create', 'native.verify', 'session.persisted.verify', 'terminal.open']) {
      assert.ok(phases.some(value => value.phase === phase && value.outcome === 'completed'), `real preparation phase missing: ${phase}`)
    }
    for (const value of phases) {
      assert.deepEqual(Object.keys(value).sort(), ['durationMs', 'outcome', 'phase'])
      assert.ok(Number.isFinite(value.durationMs) && value.durationMs >= 0)
    }
    assert.equal(JSON.stringify(phases).includes(root), false, 'phase callbacks cannot contain working/config/history paths')
    assert.equal(JSON.stringify(phases).includes('api_key'), false)

    const reqB = { key: sha('handoff-b'), digest: sha('handoff-b-digest'), cwd: workspace, role: 'Code', model: 'model', proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision } }
    await preparations.call(installation, 'work.bootstrap.create', reqB, phaseOptions)
    const sentB = await preparations.call(installation, 'work.bootstrap.send', reqB, { prompt: '请确认上下文 B。', ...phaseOptions }) as { stage: string; sessionId: string }
    assert.equal(sentB.stage, 'prepared')
    const lpB = join(sessionRoot, 'sessions', '.locks', sentB.sessionId.replaceAll('-', '').slice(0, 12))
    await writeFile(lpB + '.active.lock', 'HELD', { mode: 0o600 })
    await writeFile(lpB + '.active.json', JSON.stringify({ session_id: sentB.sessionId, pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 })
    await assert.rejects(
      preparations.call(installation, 'work.bootstrap.open', reqB, { invocation: makeInv('req-b'), ...phaseOptions }),
      /原生会话已被占用/,
    )
    assert.equal(startCalls, 1, 'external occupation must prevent launching a duplicate terminal')
    assert.ok(phases.some(value => value.phase === 'terminal.open' && value.outcome === 'failed'), 'the original failed terminal observation is diagnosed without retry')
  } finally {
    void createIdx
    await preparations.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('F1/F2: configuration.verify fingerprint reuse, zero ACP spawn with file profile source, non-blocking profile cleanup, and .chrys/skills first-call cache', {
  category: 'unit',
  reason: 'Verifies F1/F2 startup optimizations: file-backed profile source avoids cold config ACP spawns, fingerprint cache reuses verified configuration across create/send/open and invalidates immediately on disk mutation, native.create skips redundant switch_agent/set_model when defaults match, profile.dispose runs asynchronously off critical path, and readonlyNativeSkillCatalog caches on first call when .chrys/skills is in discoveryRoots.',
}, async () => {
  if (process.platform === 'win32') return
  const { createHash, randomUUID } = await import('node:crypto')
  const { readdir, realpath } = await import('node:fs/promises')
  const { RestrictedPreparations } = await import('../../../domain/agent-adapter-icode/src/client/restricted-preparation.js')
  const { readonlyNativeSkillCatalog } = await import('../../../domain/agent-adapter-icode/src/client/readonly-skill-catalog.js')
  const { chrysConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/configuration/configuration.js')
  const { installationNativeProfileSource } = await import('../../../domain/agent-adapter-icode/src/client/configuration/native-profiles.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'perf-f1-f2-')))
  const workspace = join(root, 'workspace'), cfg = join(root, 'cfg'), sessionRoot = join(root, 'session-root')
  const dataDir = join(root, 'adapter-data'), terminalDataDir = join(root, 'terminal-data')
  const pyappRoot = join(root, 'pyapp')
  const sitePackages = join(pyappRoot, 'lib', 'python3.12', 'site-packages')
  const distInfo = join(sitePackages, 'icode_tui-0.36.0.dist-info')
  const builtinsDir = join(sitePackages, 'chrys', 'service', 'profiles', 'agents', 'builtins')
  const acp = join(root, 'fake-icode'), pythonStub = join(root, 'fake-python')
  const acpLog = join(root, 'acp.log'), rpcLog = join(root, 'rpc.log'), catalogLog = join(root, 'catalog.log')
  const sessionIds = [randomUUID(), randomUUID(), randomUUID()]
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'agents'), { recursive: true, mode: 0o700 })
  await mkdir(join(cfg, 'models'), { recursive: true, mode: 0o700 })
  await mkdir(join(sessionRoot, 'sessions', '.locks'), { recursive: true, mode: 0o700 })
  await mkdir(distInfo, { recursive: true, mode: 0o700 })
  await mkdir(builtinsDir, { recursive: true, mode: 0o700 })
  await writeFile(join(distInfo, 'METADATA'), 'Metadata-Version: 2.1\nName: icode-tui\nVersion: 0.36.0\n', { mode: 0o600 })
  await writeFile(join(builtinsDir, 'Code.yaml'), 'id: builtin-code\nname: Code\ninstructions: Builtin role\n', { mode: 0o600 })
  await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36\napi_key: test\n', { mode: 0o600 })
  await writeFile(acpLog, '')
  await writeFile(rpcLog, '')
  await writeFile(catalogLog, '')

  await writeFile(acp, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--help')) { console.log('Usage --session --strict-session --agent --model --workdir'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(acpLog)}, process.argv.slice(2).join(' ') + '\\n');
process.exit(1);
`, { mode: 0o700 })

  const counterFile = join(root, 'create-counter.txt')
  await writeFile(counterFile, '0')
  await writeFile(pythonStub, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline');
if (process.argv.includes('-c')) {
  const code = process.argv[process.argv.indexOf('-c') + 1] || '';
  if (code.includes('create_skills_provider')) {
    fs.appendFileSync(${JSON.stringify(catalogLog)}, 'catalog\\n');
    const chrysSkills = path.join(process.cwd(), '.chrys', 'skills');
    const agentsSkills = path.join(process.cwd(), '.agents', 'skills');
    process.stdout.write(JSON.stringify({ skillSources: {}, skillDetails: [], discoveryRoots: [agentsSkills, chrysSkills], warnings: [], skillsEnabled: true }));
    process.exit(0);
  }
  const lockFile = process.argv.at(-1);
  const held = fs.existsSync(lockFile) && fs.readFileSync(lockFile, 'utf8').trim() === 'HELD';
  process.stdout.write(JSON.stringify({ [lockFile]: held }) + '\\n');
  process.exit(0);
}
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
const ids = ${JSON.stringify(sessionIds)};
let sid = ids[0];
rl.createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLog)}, q.method + '\\n');
  if (q.method === 'initialize') return send({ jsonrpc: '2.0', id: q.id, result: { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.36.0' }, agentCapabilities: { loadSession: true } } });
  if (q.method === 'session/new') {
    const idx = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8').trim());
    fs.writeFileSync(${JSON.stringify(counterFile)}, String(idx + 1));
    sid = ids[idx];
    const sdir = path.join(${JSON.stringify(sessionRoot)}, 'sessions', sid.replaceAll('-', '').slice(0, 12));
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, 'session.json'), JSON.stringify({ meta: { schema_version: 1, kind: 'chat', session_id: sid, primary_cwd: ${JSON.stringify(workspace)}, agent_profile: 'Code', model_profile_id: 'model' }, state: { messages: [], compressed_msgs: [], turn_counter: 0 }, session_checkpoint_id: 'cp-0' }));
    fs.writeFileSync(path.join(${JSON.stringify(sessionRoot)}, 'sessions', '.locks', sid.replaceAll('-', '').slice(0, 12) + '.active.lock'), 'FREE');
    return send({ jsonrpc: '2.0', id: q.id, result: { sessionId: sid } });
  }
  if (q.method === '_session/switch_agent' || q.method === 'session/set_model' || q.method === 'session/set_mode') return send({ jsonrpc: '2.0', id: q.id, result: {} });
  if (q.method === '_profiles/agents/read') return send({ jsonrpc: '2.0', id: q.id, result: { profile: { name: 'Code', approval: { default: 'require', overrides: { 'mcp.read_fixed_context': 'auto' }, user_can_override: false } } } });
  if (q.method === '_chrys/session_runtime') return send({ jsonrpc: '2.0', id: q.id, result: { agentProfile: 'Code', modelProfileId: 'model', runtimeDetails: { model: { profile_id: 'model' }, builtin_tools: {}, web_search_providers: {}, sub_agent_tools: [], mcp_tools: {}, mcp_failures: {}, skill_sources: {}, skill_details: [], hook_sources: [], memory_sources: {} } } });
  if (q.method === 'session/prompt') {
    const text = (q.params.prompt || []).map(p => p.text).join('');
    const sfile = path.join(${JSON.stringify(sessionRoot)}, 'sessions', sid.replaceAll('-', '').slice(0, 12), 'session.json');
    const doc = JSON.parse(fs.readFileSync(sfile, 'utf8'));
    doc.state.messages.push({ type: 'message', role: 'user', contents: [{ type: 'text', text }] });
    doc.state.messages.push({ type: 'message', role: 'assistant', contents: [{ type: 'text', text: '已确认。' }] });
    fs.writeFileSync(sfile, JSON.stringify(doc));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已确认。' } } } });
    return send({ jsonrpc: '2.0', id: q.id, result: { stopReason: 'end_turn' } });
  }
  send({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'Unexpected method ' + q.method } });
});
`, { mode: 0o700 })

  const installation = {
    entry: acp, target: acp, method: 'external' as const, owner: 'test', version: '0.36.0',
    environment: { HOME: root, USERPROFILE: root },
    paths: {
      config: { path: cfg, confidence: 'verified' as const },
      sessionRoot: { path: sessionRoot, confidence: 'verified' as const },
      python: { path: pythonStub, confidence: 'verified' as const },
      pyappRuntime: { path: pyappRoot, confidence: 'verified' as const },
    },
  }
  const source = await installationNativeProfileSource(installation)
  assert.ok(source && !('unavailable' in source))
  const target = { entry: acp, target: acp, configRoot: cfg, version: '0.36.0' }
  const roleDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, installation.environment, undefined, undefined, source) as { document: { revision: string } }
  const modelDoc = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'model' }, installation.environment) as { document: { revision: string } }
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')

  const preparations = new RestrictedPreparations(dataDir, terminalDataDir, {
    startTerminal: async (inv, opts) => {
      const sid = inv.args[inv.args.indexOf('--session') + 1]!
      const lp = join(sessionRoot, 'sessions', '.locks', sid.replaceAll('-', '').slice(0, 12))
      if (opts.receiptPath) await writeFile(opts.receiptPath, JSON.stringify({ pid: process.pid, state: 'started' }), { mode: 0o600 })
      await writeFile(lp + '.active.lock', 'HELD', { mode: 0o600 })
      await writeFile(lp + '.active.json', JSON.stringify({ session_id: sid, pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 })
      return { message: 'started' }
    },
  })
  const makeInv = (requestId: string) => ({
    ICODE_TEAMS_CLI: '/usr/local/bin/icode-teams',
    ICODE_TEAMS_CONTEXT_PACKAGE: JSON.stringify({ componentId: 'team-collaboration', requestId }),
  })
  try {
    const catDir = join(root, 'skill-catalog')
    await readonlyNativeSkillCatalog(catDir, installation, workspace, { name: 'Code', content: 'name: Code\n' })
    await readonlyNativeSkillCatalog(catDir, installation, workspace, { name: 'Code', content: 'name: Code\n' })
    assert.equal((await readFile(catalogLog, 'utf8')).trim().split('\n').filter(Boolean).length, 1, 'first call must cache when discoveryRoots only includes standard .agents/.chrys roots')
    await mkdir(join(workspace, '.chrys', 'skills', 'demo'), { recursive: true, mode: 0o700 })
    await writeFile(join(workspace, '.chrys', 'skills', 'demo', 'SKILL.md'), '# demo\n', { mode: 0o600 })
    await readonlyNativeSkillCatalog(catDir, installation, workspace, { name: 'Code', content: 'name: Code\n' })
    assert.equal((await readFile(catalogLog, 'utf8')).trim().split('\n').filter(Boolean).length, 2, 'adding a file under .chrys/skills must invalidate immediately')

    const req1 = { key: sha('perf-1'), digest: sha('perf-1-d'), cwd: workspace, role: 'Code', model: 'model', proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision } }
    await preparations.call(installation, 'work.bootstrap.create', req1)
    await preparations.call(installation, 'work.bootstrap.send', req1, { prompt: '请确认上下文 1。' })
    await preparations.call(installation, 'work.bootstrap.open', req1, { invocation: makeInv('req-1') })
    assert.equal((await readFile(acpLog, 'utf8')).trim(), '', 'file-backed profile source + readSavedSession must never spawn config ACP')
    const rpcs = (await readFile(rpcLog, 'utf8')).trim().split('\n').filter(Boolean)
    assert.equal(rpcs.includes('_session/switch_agent'), false, 'native.create must skip redundant _session/switch_agent when runtime already matches')
    assert.equal(rpcs.includes('session/set_model'), false, 'native.create must skip redundant session/set_model when runtime already matches')

    await writeFile(join(cfg, 'models', 'model.yaml'), 'id: model\nname: Model 36 Updated\napi_key: test\n', { mode: 0o600 })
    const req2 = { key: sha('perf-2'), digest: sha('perf-2-d'), cwd: workspace, role: 'Code', model: 'model', proof: { roleFingerprint: roleDoc.document.revision, modelFingerprint: modelDoc.document.revision } }
    const stale = await preparations.call(installation, 'work.bootstrap.create', req2) as { stage: string; diagnostic?: string }
    assert.equal(stale.stage, 'not-created')
    assert.match(stale.diagnostic ?? '', /role or model changed/)

    await preparations.dispose()
    const remainingProfiles = await readdir(join(dataDir, 'restricted-profiles'))
    assert.deepEqual(remainingProfiles, [], 'all temporary restricted-profiles must be removed after dispose()')
  } finally {
    await preparations.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ChrysSessionImports bounded short-wait returns fast prepare and load synchronously while preserving async fallback for slow jobs', {
  category: 'unit',
  reason: 'Verifies D11 bounded short-wait returns prepared/loaded on the first call for fast imports, returns load-unknown promptly when slow work exceeds the wait budget, and disposes cleanly.',
}, async () => {
  if (process.platform === 'win32') return
  const { createHash, randomUUID } = await import('node:crypto')
  const { realpath } = await import('node:fs/promises')
  const { ChrysSessionImports } = await import('../../../domain/agent-adapter-icode/src/client/session-import.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'import-short-wait-')))
  const receiver = join(root, 'receiver'), nativeRoot = join(root, 'native'), sourceRoot = join(root, 'source')
  const fastJobs = join(root, 'fast-jobs'), slowJobs = join(root, 'slow-jobs')
  for (const dir of [receiver, nativeRoot, sourceRoot, fastJobs, slowJobs]) await mkdir(dir, { recursive: true, mode: 0o700 })

  const fastPort = join(root, 'fast-port'), slowPort = join(root, 'slow-port')
  await writeFile(fastPort, `#!${process.execPath}
const q = JSON.parse(process.argv.at(-1));
process.stdout.write(JSON.stringify({ liveMessages: 1, compressedBlocks: 0, compressedMessages: 0, historySha256: 'a'.repeat(64), sourceHistorySha256: 'a'.repeat(64), restoredUnfinishedTurn: false, cwd: q.cwd, role: q.role, model: q.model, baseline: 'receiver-captured', nativePeakRssBytes: 1 }) + '\\n');
`, { mode: 0o700 })
  await writeFile(slowPort, `#!${process.execPath}
const q = JSON.parse(process.argv.at(-1));
setTimeout(() => {
  process.stdout.write(JSON.stringify({ liveMessages: 1, compressedBlocks: 0, compressedMessages: 0, historySha256: 'a'.repeat(64), sourceHistorySha256: 'a'.repeat(64), restoredUnfinishedTurn: false, cwd: q.cwd, role: q.role, model: q.model, baseline: 'receiver-captured', nativePeakRssBytes: 1 }) + '\\n');
}, 1500);
`, { mode: 0o700 })

  const sourceId = randomUUID(), sourceFile = join(sourceRoot, 'session.json')
  const doc = { meta: { schema_version: 1, app_version: '0.36.0', session_id: sourceId, kind: 'chat', primary_cwd: '/source', working_dirs: [] }, session_checkpoint_id: 'cp-1', state: { turn_counter: 1, messages: [{ type: 'message', role: 'user', contents: [{ type: 'text', text: 'Hello' }] }], compressed_msgs: [] } }
  const bytes = Buffer.from(JSON.stringify(doc))
  await writeFile(sourceFile, bytes, { mode: 0o600 })
  const authority = { subject: 'recipient', serviceBinding: 'http://service/', deviceId: 'receiver-device' }
  const makePlan = () => ({
    snapshot: { path: sourceFile, metadata: { format: 'icode-session-json' as const, schemaVersion: 1 as const, sessionId: sourceId, checkpoint: 'cp-1', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, turnCounter: 1, completeness: 'saved-native-state' as const, history: 'current-saved-branch' as const } },
    source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'author', deviceId: 'source-device', cwd: '/source' },
    mapping: [{ sourceRoot: '/source', targetRoot: receiver }],
    configuration: { role: 'Code', model: 'fixture' },
  })
  const makeInstallation = (port: string) => ({
    entry: port, target: port, version: '0.36.0', method: 'external' as const, owner: 'test', environment: {},
    paths: {
      config: { path: nativeRoot, confidence: 'verified' as const },
      sessionRoot: { path: nativeRoot, confidence: 'verified' as const },
      python: { path: port, confidence: 'verified' as const },
    },
  })

  const fastImporter = new ChrysSessionImports(fastJobs, root)
  ;(fastImporter as unknown as { configuration: () => Promise<string> }).configuration = async () => 'fixed-proof'
  const slowImporter = new ChrysSessionImports(slowJobs, root, { shortWaitMs: 60 })
  ;(slowImporter as unknown as { configuration: () => Promise<string> }).configuration = async () => 'fixed-proof'
  try {
    const fastInst = makeInstallation(fastPort)
    const fastKey = '1'.repeat(64)
    const prepared = await fastImporter.call(fastInst, { key: fastKey, authority, command: { action: 'session.import.prepare', requestId: 'fast-req', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding }, owner: { adapterId: 'chrys', instanceId: fastPort, environment: 'local' }, plan: makePlan() } })
    assert.equal(prepared?.stage, 'prepared', 'fast local prepare must settle synchronously on the first call')
    const loaded = await fastImporter.call(fastInst, { key: fastKey, authority, command: { action: 'session.import.load', requestId: 'fast-req', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding } } })
    assert.equal(loaded?.stage, 'loaded', 'fast local load must settle synchronously on the first call')

    const slowInst = makeInstallation(slowPort)
    const slowKey = '2'.repeat(64)
    let slowPrepared = await slowImporter.call(slowInst, { key: slowKey, authority, command: { action: 'session.import.prepare', requestId: 'slow-req', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding }, owner: { adapterId: 'chrys', instanceId: slowPort, environment: 'local' }, plan: makePlan() } })
    const prepDeadline = Date.now() + 5_000
    while (slowPrepared?.stage === 'preparing' && Date.now() < prepDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
      slowPrepared = await slowImporter.call(slowInst, { key: slowKey, authority, command: { action: 'session.import.get', requestId: 'slow-req', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding } } })
    }
    assert.equal(slowPrepared?.stage, 'prepared')
    const startedAt = Date.now()
    const slowLoaded = await slowImporter.call(slowInst, { key: slowKey, authority, command: { action: 'session.import.load', requestId: 'slow-req', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding } } })
    assert.equal(slowLoaded?.stage, 'load-unknown', 'slow load exceeding shortWaitMs returns in-progress handle promptly')
    assert.ok(Date.now() - startedAt < 1000, 'bounded short-wait must return promptly after shortWaitMs')
  } finally {
    await fastImporter.dispose()
    await slowImporter.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('native import rejects preparation admitted after disposal', {
  category: 'unit', reason: 'Hold real directory I/O before queue admission, dispose the adapter, and prove the late request cannot start native preparation on any platform.',
}, async t => {
  const { ChrysSessionImports } = await import('../../../domain/agent-adapter-icode/src/client/session-import.js')
  const root = await mkdtemp(join(tmpdir(), 'import-shutdown-')), jobs = join(root, 'jobs')
  const importer = new ChrysSessionImports(jobs, root)
  const installation = { entry: process.execPath, target: process.execPath, version: '0.36.0', method: 'external' as const, owner: 'test', environment: {}, paths: {
    config: { path: root, confidence: 'verified' as const }, sessionRoot: { path: root, confidence: 'verified' as const }, python: { path: process.execPath, confidence: 'verified' as const },
  } }
  let configurationCalls = 0
  ;(importer as unknown as { configuration: () => Promise<string> }).configuration = async () => { configurationCalls++; return 'fixed-proof' }
  const authority = { subject: 'recipient', serviceBinding: 'http://service/', deviceId: 'receiver-device' }
  const admission = testGate(t, 'iCode directory ready before job admission')
  const originalMkdir = fs.mkdir
  let held = false
  t.mock.method(fs, 'mkdir', async (...args: Parameters<typeof fs.mkdir>) => {
    const result = await originalMkdir(...args)
    if (!held && args[0] === join(jobs, 'native-imports')) { held = true; await admission.enter() }
    return result
  })
  syncBuiltinESMExports()
  const latePrepare = importer.call(installation, { key: '3'.repeat(64), authority, command: {
    action: 'session.import.prepare', requestId: 'stopped-req', expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding }, owner: { adapterId: 'chrys', instanceId: process.execPath, environment: 'local' },
    plan: { snapshot: { path: join(root, 'snapshot.json'), metadata: { format: 'icode-session-json', schemaVersion: 1, sessionId: '11111111-2222-4333-8444-555555555555', checkpoint: 'cp-1', sha256: 'a'.repeat(64), bytes: 1, turnCounter: 1, completeness: 'saved-native-state', history: 'current-saved-branch' } },
      source: { snapshotId: 'snapshot', streamId: 'stream', contributorId: 'author', deviceId: 'source', cwd: root }, mapping: [{ sourceRoot: root, targetRoot: root }], configuration: { role: 'Code', model: 'fixture' } },
  } })
  try {
    await admission.entered; await importer.dispose(); admission.release()
    await assert.rejects(latePrepare, /stopping/)
    assert.equal(configurationCalls, 0, 'no native preparation after adapter shutdown')
  } finally {
    admission.release(); await Promise.allSettled([latePrepare]); await importer.dispose()
    t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('Windows Python ctypes process snapshot helper uses CreateToolhelp32Snapshot + GetProcessTimes without WMI and validates output', {
  category: 'unit',
  reason: 'Verifies D2 Python ctypes snapshot contract cross-platform and tests readWindowsProcessSnapshot JSON parsing and error handling with a controlled stub interpreter.',
}, async () => {
  const {
    PROBE_LOCK_WITH_WINDOWS_SNAPSHOT_PYTHON,
    WINDOWS_PROCESS_SNAPSHOT_PYTHON,
    readWindowsProcessSnapshot,
    windowsProcessDescendsFrom,
  } = await import('../../../domain/agent-adapter-icode/src/client/session-terminal.js')
  for (const script of [WINDOWS_PROCESS_SNAPSHOT_PYTHON, PROBE_LOCK_WITH_WINDOWS_SNAPSHOT_PYTHON]) {
    assert.ok(script.includes('CreateToolhelp32Snapshot'))
    assert.ok(script.includes('Process32FirstW'))
    assert.ok(script.includes('Process32NextW'))
    assert.ok(script.includes('OpenProcess'))
    assert.ok(script.includes('GetProcessTimes'))
    assert.equal(script.includes('Get-CimInstance'), false)
    assert.equal(script.includes('Win32_Process'), false)
  }
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'win-snapshot-stub-'))
  const fakePython = join(root, 'fake-python')
  try {
    await writeFile(fakePython, `#!${process.execPath}
process.stdout.write(JSON.stringify([{ pid: 10, ppid: 1, createdMs: 1000 }, { pid: 20, ppid: 10, createdMs: 2000 }]) + '\\n');
`, { mode: 0o700 })
    const snap = await readWindowsProcessSnapshot(fakePython)
    assert.equal(windowsProcessDescendsFrom(20, 10, snap), true)

    await writeFile(fakePython, `#!${process.execPath}\nprocess.stdout.write('not-json\\n');\n`, { mode: 0o700 })
    await assert.rejects(readWindowsProcessSnapshot(fakePython), /响应无效/)

    await writeFile(fakePython, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o700 })
    await assert.rejects(readWindowsProcessSnapshot(fakePython), /正在变化/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('work.preview deduplicates adapter probes after work.instances, targets single adapters, shares in-flight probes and invalidates on mutation or TTL expiry', {
  category: 'unit',
  reason: 'Verifies launch modal preview perf fix in agent-management without weakening freshness on work.instances or mutations.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'work-preview-dedup-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'work-preview-dedup', nodeId: 'fixture', emit: () => {} })
  telemetry.provide(ctx)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  try {
    const artifact = await packAgentManagement('1.0.0', join(root, 'manager.json'))
    const moduleFile = join(root, 'management.mjs')
    await writeFile(moduleFile, artifact.files['business.js'])
    await ctx.plugin((await importFixtureModule(pathToFileURL(moduleFile).href)).default, {
      dataDir: join(root, 'plugins', 'agent-management', 'data'),
      lifecycle: 'installation-validation',
      extensions: testAgentExtensions(['agent-adapter-icode', 'agent-adapter-opencode']),
    })
    const manager = ctx.get('agent-management') as {
      call(input: unknown, call: (component: string, input: any) => Promise<unknown>, caller?: { componentId: string }): Promise<any>
    }
    const probeCounts: Record<string, number> = {}
    let holdChrysProbe: Promise<void> | undefined
    let releaseChrysProbe: (() => void) | undefined
    const call = async (component: string, input: any) => {
      if (input.action === 'adapter.describe') {
        const id = component === 'agent-adapter-icode' ? 'chrys' : component.slice('agent-adapter-'.length)
        return {
          id,
          name: component,
          uiBundleId: component,
          workSessions: id === 'chrys' || id === 'opencode',
          ...(id === 'chrys' ? { instanceProbeProjection: true } : {}),
          actions: id === 'chrys' || id === 'opencode' ? ['work.capabilities', 'work.preview', 'adapter.probe', 'adapter.launch'] : [],
        }
      }
      if (input.command?.action === 'adapter.probe') {
        assert.deepEqual(input.command, component === 'agent-adapter-icode'
          ? { action: 'adapter.probe', projection: 'instances' }
          : { action: 'adapter.probe' })
        probeCounts[component] = (probeCounts[component] ?? 0) + 1
        if (component === 'agent-adapter-icode') {
          if (holdChrysProbe) await holdChrysProbe
          return {
            status: {
              discovery: {
                state: 'single',
                selected: 'current',
                installations: [{
                  entry: 'current',
                  target: '/real/current',
                  version: '0.37.0',
                  method: 'external',
                  paths: { config: { path: '/private/current', confidence: 'verified' } },
                  environment: {},
                }],
              },
            },
          }
        }
        if (component === 'agent-adapter-opencode') {
          return { provider: { detected: true, health: 'healthy', version: '2.0.9' }, entry: '/bin/opencode', target: '/bin/opencode' }
        }
        return { provider: { detected: false, health: 'healthy' } }
      }
      if (input.command?.action === 'adapter.launch') {
        return { invocation: { kind: 'cli', command: '/bin/opencode', args: [] } }
      }
      if (input.command?.action === 'work.capabilities') {
        return { status: 'supported', nativePreparation: component === 'agent-adapter-icode' }
      }
      if (input.command?.action === 'work.preview') {
        if (input.command.natives) {
          return input.command.natives.map((native: { cwd: string }) => ({ cwd: native.cwd, title: '批量原会话', state: 'restorable' }))
        }
        return {
          configuration: { role: 'Code', model: 'model-1' },
          roleName: '开发角色',
          modelName: '默认模型',
          configurationRevision: 'rev-1',
          ...(input.command.native ? { cwd: input.command.native.cwd, title: '原会话', state: 'restorable' } : {}),
        }
      }
      throw new Error(`Unexpected adapter call: ${component}:${JSON.stringify(input)}`)
    }

    await manager.call({ action: 'adapter.call', adapterId: 'opencode', command: { action: 'attachment.add', id: 'opencode' } }, call)
    probeCounts['agent-adapter-icode'] = 0
    probeCounts['agent-adapter-opencode'] = 0

    const listing = await manager.call({ action: 'work.instances' }, call, { componentId: 'team-collaboration' })
    assert.equal(probeCounts['agent-adapter-icode'], 1)
    assert.equal(probeCounts['agent-adapter-opencode'], 1)
    const chrysOwner = listing.instances.find((item: any) => item.owner.adapterId === 'chrys').owner
    await manager.call({ action: 'work.preview', owner: chrysOwner }, call, { componentId: 'team-collaboration' })
    await manager.call({ action: 'work.preview', owner: chrysOwner, native: { sessionId: 's-1', cwd: '/work' } }, call, { componentId: 'team-collaboration' })
    await manager.call({ action: 'work.preview', items: [{ owner: chrysOwner, native: { sessionId: 's-1', cwd: '/work' } }] }, call, { componentId: 'team-collaboration' })
    assert.equal(probeCounts['agent-adapter-icode'], 1, 'work.preview reuses the fresh work.instances probe')
    assert.equal(probeCounts['agent-adapter-opencode'], 1, 'unrelated work adapters are not re-probed during chrys work.preview')

    now += 5_001
    await manager.call({ action: 'work.preview', owner: chrysOwner }, call, { componentId: 'team-collaboration' })
    assert.equal(probeCounts['agent-adapter-icode'], 2)
    assert.equal(probeCounts['agent-adapter-opencode'], 1, 'single-owner chrys work.preview never probes unrelated adapters')

    now += 5_001
    holdChrysProbe = new Promise<void>(resolve => { releaseChrysProbe = resolve })
    const concurrentInstances = manager.call({ action: 'work.instances' }, call, { componentId: 'team-collaboration' })
    const concurrentPreview = manager.call({ action: 'work.preview', owner: chrysOwner, native: { sessionId: 's-2', cwd: '/work' } }, call, { componentId: 'team-collaboration' })
    await new Promise(resolve => setTimeout(resolve, 20))
    releaseChrysProbe!()
    holdChrysProbe = undefined
    await Promise.all([concurrentInstances, concurrentPreview])
    assert.equal(probeCounts['agent-adapter-icode'], 3, 'concurrent work.instances and work.preview share one in-flight chrys probe')

    await manager.call({ action: 'work.default.set', owner: chrysOwner }, call)
    const probesAfterDefaultSet = probeCounts['agent-adapter-icode']
    await manager.call({ action: 'work.preview', owner: chrysOwner }, call, { componentId: 'team-collaboration' })
    assert.equal(probeCounts['agent-adapter-icode'], probesAfterDefaultSet + 1, 'work.default.set invalidates cached work preview instances')
  } finally {
    await ctx.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('symlinked ancestor directories work for session import, saved session verification and work launch preview while direct symlinks stay rejected', {
  category: 'unit', reason: 'Verifies Linux/macOS symlinked ancestor mount paths (e.g. /home -> /data/home) succeed across SessionImportCoordinator, iCode import/saved-session helpers, and Codex/Claude work preview while still rejecting direct target symlinks and internal symlink traversal.', timeout: 60000,
}, async () => {
  if (process.platform === 'win32') return
  const { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } = await import('node:fs/promises')
  const { randomUUID, createHash } = await import('node:crypto')
  const { SessionImportCoordinator } = await import('../../../foundation/agent-execution/src/client/session-import.js')
  const { mappedDirectory, ownedDirectory } = await import('../../../domain/agent-adapter-icode/src/client/import-snapshot.js')
  const { readSavedSession, verifySavedSessionWorkspace } = await import('../../../domain/agent-adapter-icode/src/client/saved-session-file.js')
  const { previewCodexWork } = await import('../../../domain/agent-adapter-codex/src/client/work-launch.js')
  const { previewClaudeWork } = await import('../../../domain/agent-adapter-claude-code/src/client/work-launch.js')

  const base = await realpath(await mkdtemp(join(tmpdir(), 'icode-symlink-ancestor-')))
  try {
    const realHome = join(base, 'data-home')
    const linkHome = join(base, 'home')
    await mkdir(realHome, { mode: 0o700 })
    await symlink(realHome, linkHome)

    const realWorkspace = join(realHome, 'workspace')
    const subDir = join(realWorkspace, 'packages', 'app')
    await mkdir(subDir, { recursive: true, mode: 0o755 })
    const linkWorkspace = join(linkHome, 'workspace')
    const canonicalRoot = await ownedDirectory(linkWorkspace)
    assert.equal(canonicalRoot, realWorkspace)
    const mapped = await mappedDirectory('/src/repo/packages/app', [{ sourceRoot: '/src/repo', targetRoot: linkWorkspace }])
    assert.equal(mapped, subDir)

    const directLinkDir = join(realHome, 'direct-link')
    await symlink(realWorkspace, directLinkDir)
    await assert.rejects(ownedDirectory(directLinkDir), /unsafe-path: directory ownership, links or permissions/)

    const innerLink = join(realWorkspace, 'inner-link')
    await symlink(subDir, innerLink)
    await assert.rejects(mappedDirectory('/src/repo/inner-link', [{ sourceRoot: '/src/repo', targetRoot: linkWorkspace }]), /unsafe-path: directory ownership, links or permissions/)

    const sessionId = randomUUID()
    const hash12 = sessionId.replaceAll('-', '').slice(0, 12)
    const realChrysRoot = join(realHome, '.chrys')
    const sessionDir = join(realChrysRoot, 'sessions', hash12)
    await mkdir(sessionDir, { recursive: true, mode: 0o700 })
    await writeFile(join(sessionDir, 'session.json'), JSON.stringify({
      meta: { schema_version: 1, kind: 'chat', session_id: sessionId, primary_cwd: realWorkspace, agent_profile: 'Code', model_profile_id: 'model-1' },
      state: { messages: [], compressed_msgs: [], turn_counter: 0 },
      session_checkpoint_id: 'cp-symlink-ancestor',
    }), { mode: 0o600 })
    const linkChrysRoot = join(linkHome, '.chrys')
    const fakeInstall = {
      entry: join(realHome, '.local', 'bin', 'icode'),
      target: join(realHome, '.local', 'bin', 'icode'),
      method: 'pyapp',
      owner: 'tester',
      version: '0.37.0',
      environment: {},
      paths: {
        config: { path: linkChrysRoot, confidence: 'verified' },
        sessionRoot: { path: linkChrysRoot, confidence: 'verified' },
        python: { path: '/usr/bin/python3', confidence: 'verified' },
        prefix: { path: realHome, confidence: 'verified' },
      },
    } as any
    const saved = await readSavedSession(fakeInstall, sessionId)
    assert.equal(saved.cwd, realWorkspace)
    await verifySavedSessionWorkspace(fakeInstall, { sessionId, cwd: linkWorkspace })

    const linkSessionId = randomUUID()
    const linkHash12 = linkSessionId.replaceAll('-', '').slice(0, 12)
    await symlink(sessionDir, join(realChrysRoot, 'sessions', linkHash12))
    await assert.rejects(readSavedSession(fakeInstall, linkSessionId), /The original native session directory is unsafe/)

    const realDataDir = join(realHome, 'teams-data')
    await mkdir(realDataDir, { recursive: true, mode: 0o700 })
    const linkDataDir = join(linkHome, 'teams-data')
    const serviceUrl = 'https://teams.example.test/'
    const serviceBindingId = 'sha256:' + createHash('sha256').update(serviceUrl).digest('hex')
    const coordinator = new SessionImportCoordinator({
      dataDir: linkDataDir,
      businessUrl: serviceUrl,
      device: { nodeId: 'device-1', pending: false },
    } as any, { invoke: async () => ({}) } as any)
    const missing = await coordinator.call('session-management', {
      action: 'session.import.get',
      requestId: 'req-symlink-ancestor',
      expectedAuthority: { subject: 'user-1', serviceBinding: serviceUrl },
    }, [], async () => ({ contractVersion: 1, subject: 'user-1', serviceBindingId }))
    assert.equal(missing, undefined)

    const badDataDir = join(realHome, 'bad-teams-data')
    await mkdir(badDataDir, { recursive: true, mode: 0o700 })
    await symlink(realDataDir, join(badDataDir, 'session-import-jobs'))
    const badCoordinator = new SessionImportCoordinator({
      dataDir: badDataDir,
      businessUrl: serviceUrl,
      device: { nodeId: 'device-1', pending: false },
    } as any, { invoke: async () => ({}) } as any)
    await assert.rejects(badCoordinator.call('session-management', {
      action: 'session.import.get',
      requestId: 'req-direct-link',
      expectedAuthority: { subject: 'user-1', serviceBinding: serviceUrl },
    }, [], async () => ({ contractVersion: 1, subject: 'user-1', serviceBindingId })), /private directory must be a regular directory|Unsafe native import job directory/)

    const codexRoot = join(realHome, '.codex')
    const codexSessionId = randomUUID()
    const codexRolloutDir = join(codexRoot, 'sessions', '2026', '12', '14')
    await mkdir(codexRolloutDir, { recursive: true, mode: 0o700 })
    await writeFile(join(codexRoot, 'config.toml'), 'model = "gpt-5"\n', { mode: 0o600 })
    await writeFile(join(codexRolloutDir, `rollout-2026-12-14T00-00-00-${codexSessionId}.jsonl`),
      JSON.stringify({ type: 'session_meta', payload: { id: codexSessionId, cwd: realWorkspace, timestamp: '2026-12-14T00:00:00.000Z' } }) + '\n'
      + JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } }) + '\n',
      { mode: 0o600 })
    const codexInst = { kind: 'cli', status: 'ready', version: '0.172.0', configRoot: codexRoot } as any
    const codexOk = await previewCodexWork(codexInst, { sessionId: codexSessionId, cwd: linkWorkspace })
    assert.equal(codexOk.available, true)
    const codexDirectLink = await previewCodexWork(codexInst, { sessionId: codexSessionId, cwd: directLinkDir })
    assert.equal(codexDirectLink.available, false)

    const claudeRoot = join(realHome, '.claude')
    const claudeSessionId = randomUUID()
    const claudeProjectDir = join(claudeRoot, 'projects', 'proj-test')
    await mkdir(claudeProjectDir, { recursive: true, mode: 0o700 })
    await writeFile(join(claudeRoot, 'settings.json'), JSON.stringify({ model: 'claude-sonnet-4-6' }), { mode: 0o600 })
    await writeFile(join(claudeProjectDir, `${claudeSessionId}.jsonl`),
      JSON.stringify({ type: 'user', sessionId: claudeSessionId, cwd: realWorkspace, message: { role: 'user', content: 'hello' } }) + '\n',
      { mode: 0o600 })
    const claudeRuntime = { version: '2.1.78', configRoot: claudeRoot } as any
    const claudeOk = await previewClaudeWork(claudeRuntime, { sessionId: claudeSessionId, cwd: linkWorkspace })
    assert.equal(claudeOk.available, true)
    const claudeDirectLink = await previewClaudeWork(claudeRuntime, { sessionId: claudeSessionId, cwd: directLinkDir })
    assert.equal(claudeDirectLink.available, false)
    await chmod(realWorkspace, 0o755)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
