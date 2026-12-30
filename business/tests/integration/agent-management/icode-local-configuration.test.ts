// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { holdTimeout } from '../../../../engineering/testing/async.js'
import { load } from 'js-yaml'
import { Context } from '@deepseek-ai/cordis'
import { pathToFileURL } from 'node:url'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { configureSelectedChrys, withSelectedChrys } from '../../../domain/agent-adapter-icode/src/client/configuration.js'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import { lstat } from 'node:fs/promises'
import type { ChrysConfigurationCommand, ChrysConfigurationRuntimeStatus } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { chmod, copyFile, createHash, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from './icode-test-helpers.js'
import { execute } from './icode-test-helpers.js'
import { inspectChrys } from '../../../domain/agent-adapter-icode/src/client/discovery.js'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkedChrysConfiguration as checkedCommand } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { chrysConfiguration } from '../../../domain/agent-adapter-icode/src/client/configuration/configuration.js'
import { workLaunch } from '../../../domain/agent-adapter-icode/src/client/work-launch.js'
import { listFileResources, readFileDocument, saveFileDocument } from '../../../domain/agent-adapter-icode/src/client/configuration/files.js'
import { chrysConfigurationPort } from '../../../domain/agent-adapter-icode/src/client/ui/configuration-port.js'
import { installationConfigurationParser } from '../../../domain/agent-adapter-icode/src/client/configuration/native-parser.js'
import { saveNativeAgent } from '../../../domain/agent-adapter-icode/src/client/configuration/native-agent.js'
import { nativeConfigurationPython } from './icode-native-configuration-runtime.js'
import { assertIcodeMayStart, maintainIcode, requireIcodeReview, withIcodeConfigurationLock, type IcodeConfigurationLease } from '../../../domain/agent-adapter-icode/src/client/process-ownership.js'
import { ChrysConfigurationAcp } from '../../../domain/agent-adapter-icode/src/client/configuration/acp.js'

caseTest.before(async () => {
  const version = process.env.ICODE_TEST_NATIVE_AGENT_VERSION ?? '0.37.0'
  if (version !== '0.37.0' && version !== '0.38.0') throw new Error('Native Agent fixture requires iCode 0.37.0 or 0.38.0')
  await nativeConfigurationPython(version, process.env.ICODE_TEST_NATIVE_AGENT_PYTHON)
}, { timeout: 200_000 })

caseTest('Agent script timeout is rejected before existing-file or new-profile writes and the original draft remains repairable', {
  category: 'unit', reason: 'Exercises production form validation and both save branches against temporary native files; rejected edits retain original bytes and legal edits remain writable.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-save-validation-'))
  try {
    await mkdir(join(root, 'agents')); await mkdir(join(root, 'builtins'))
    const file = join(root, 'agents/Review.yaml'), content = '# Preserve comment\nname: Review\nid: review\nskills:\n  script_timeout: 300\n'
    await writeFile(file, content)
    const target = { entry: process.execPath, target: process.execPath, version: '0.37.0', configRoot: root }
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }
    const port = chrysConfigurationPort(target, async <T>(command: Record<string, unknown>) => await chrysConfiguration(command as ChrysConfigurationCommand, {}, undefined, undefined, source) as T)
    const resources = await port.list('agent'), document = await port.read('agent', resources[0])
    for (const value of [0, -1, 1.5, '300', false]) {
      const draft = JSON.stringify({ name: 'Review', id: 'review', skills: { script_timeout: value } })
      assert.throws(() => port.validate('agent', document, draft), /skills.script_timeout.*正整数/)
      await assert.rejects(port.save('agent', document, draft), /skills.script_timeout.*正整数/)
      await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'New', content: draft.replace('Review', 'New'), expectedRevision: null }, {}, undefined, undefined, source), /skills.script_timeout.*正整数/)
      assert.equal(await readFile(file, 'utf8'), content)
      await assert.rejects(readFile(join(root, 'agents/New.yaml')), { code: 'ENOENT' })
    }
    const legal = port.patch('agent', document, document.content, JSON.stringify(['skills', 'script_timeout']), '30')
    port.validate('agent', document, legal)
    const saved = await port.save('agent', document, legal)
    assert.equal(await readFile(file, 'utf8'), legal)
    assert.ok(legal.includes('# Preserve comment'))
    assert.notEqual(saved.revision, document.revision)
    const rejectedParser = { parse: async () => [{ field: 'approval.default' }], resolve: async () => undefined }
    await assert.rejects(saveNativeAgent(root, { kind: 'agent', key: 'Review', name: 'Review' }, legal, saved.revision!, rejectedParser), /approval.default.*原文件未修改/)
    assert.equal(await readFile(file, 'utf8'), legal)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Selected native iCode validates existing and new Agent drafts before persistence and reloads legal saves', {
  category: 'harness', reason: 'A pinned native 0.37 or 0.38 runtime verifies the selected-installation save entry and native parser without touching personal configuration.', timeout: 120_000,
}, async () => {
  const version = process.env.ICODE_TEST_NATIVE_AGENT_VERSION ?? '0.37.0'
  if (version !== '0.37.0' && version !== '0.38.0') throw new Error('Native Agent fixture requires iCode 0.37.0 or 0.38.0')
  const python = await nativeConfigurationPython(version, process.env.ICODE_TEST_NATIVE_AGENT_PYTHON), prefix = dirname(dirname(python))
  const root = await mkdtemp(join(tmpdir(), 'agent-native-save-'))
  try {
    const home = join(root, 'home'), config = process.platform === 'win32' ? join(root, 'appdata/chrys') : join(home, '.chrys')
    await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(home, { recursive: true })
    const environment = { ...Object.fromEntries(Object.entries(process.env).filter((item): item is [string,string] => item[1] !== undefined)), HOME: home, USERPROFILE: home, APPDATA: join(root, 'appdata') }
    const entry = join(prefix, process.platform === 'win32' ? 'Scripts/icode.exe' : 'bin/icode'), target = { entry, target: await realpath(entry), configRoot: config, version }
    const installation = { entry, target: target.target, version, environment, paths: { config: { path: config, confidence: 'verified' as const }, python: { path: python, confidence: 'verified' as const }, pyappRuntime: { path: prefix, confidence: 'verified' as const } } }
    const status = async () => ({ status: { installed: true, discovery: { state: 'single' as const, selected: entry, installations: [installation] } } })
    type WithoutTarget<T> = T extends { target: unknown } ? Omit<T, 'target'> : never
    const call = (command: WithoutTarget<ChrysConfigurationCommand>) => configureSelectedChrys({ ...command, target }, root, status)
    const file = join(config, 'agents/Review.yaml'), original = 'name: Review\nid: 0123456789ab\ninstructions: Review only\nskills:\n  script_timeout: 300\n'
    await writeFile(file, original)
    const read = await call({ action: 'chrys.configuration.read', kind: 'agent', key: 'Review' })
    if (!('document' in read) || !read.document) throw new Error('Missing original Agent')
    for (const [fields, expected] of [[{ skills: { script_timeout: 0 } }, /skills.script_timeout/], [{ approval: { default: 'invalid-private-value' } }, /approval.default/], [{ tools: { mcp: 'invalid' } }, /tools.mcp/]] as const) {
      const content = JSON.stringify({ name: 'Review', id: '0123456789ab', ...fields })
      await assert.rejects(call({ action: 'chrys.configuration.save', kind: 'agent', key: 'Review', content, expectedRevision: read.document.revision }), error => error instanceof Error && expected.test(error.message) && !error.message.includes('invalid-private-value'))
      await assert.rejects(call({ action: 'chrys.configuration.save', kind: 'agent', key: 'New', content: content.replace('Review', 'New'), expectedRevision: null }), expected)
      assert.equal(await readFile(file, 'utf8'), original)
      await assert.rejects(readFile(join(config, 'agents/New.yaml')), { code: 'ENOENT' })
    }
    const legal = original.replace('300', '30')
    const saved = await call({ action: 'chrys.configuration.save', kind: 'agent', key: 'Review', content: legal, expectedRevision: read.document.revision })
    assert.ok('saved' in saved && saved.saved)
    assert.equal(await readFile(file, 'utf8'), legal)
    const parser = await installationConfigurationParser(installation)
    assert.ok(parser)
    assert.ok((await parser!.parse([{ path: file, content: await readFile(file, 'utf8'), kind: 'agent' }]))[0].value)
    const created = await call({ action: 'chrys.configuration.save', kind: 'agent', key: 'New', content: legal.replace('Review', 'New').replace('0123456789ab', 'abcdef012345'), expectedRevision: null })
    assert.ok('saved' in created && created.saved)
    assert.ok((await parser!.parse([{ path: join(config, 'agents/New.yaml'), content: await readFile(join(config, 'agents/New.yaml'), 'utf8'), kind: 'agent' }]))[0].value)
  } finally { await rm(root, { recursive: true, force: true }) }
})

const fakeChrys = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
if (process.argv[2] !== 'acp' && path.basename(process.argv[1]) !== 'acp') process.exit(2);
fs.appendFileSync(path.join(process.env.TEAMS_CHRYS_FIXTURE_ROOT, 'starts'), 'started\\n');
const store = path.join(process.env.TEAMS_CHRYS_FIXTURE_ROOT, 'models', 'test-model.yaml');
let model = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : null;
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
 buffer += chunk; let index;
 while ((index = buffer.indexOf('\\n')) >= 0) {
  const request = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
  let result;
  if (request.method === 'initialize') result = { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.28.0' } };
  else if (request.method === '_profiles/agents/list') result = { agents: process.env.TEAMS_CHRYS_FIXTURE_LIST_BROKEN ? 'not-a-list' : process.env.TEAMS_CHRYS_FIXTURE_ROLES ? JSON.parse(process.env.TEAMS_CHRYS_FIXTURE_ROLES) : [{ name: 'Code', id: 'builtin-code', builtin: true }] };
  else if (request.method === '_profiles/agents/read') result = { profile: process.env.TEAMS_CHRYS_FIXTURE_PROFILE_MISMATCH ? { name: 'Other', tools: { mcp: [] } } : { name: request.params.name, id: request.params.name === 'Code' ? 'builtin-code' : request.params.name, tools: { mcp: [] } } };
  else if (request.method === '_profiles/models/list') result = { models: model ? [{ id: model.id, name: model.name }] : [] };
  else if (request.method === '_profiles/models/read') result = { profile: { ...model, api_key: model.api_key ? '***' : '' } };
  else if (request.method === '_profiles/models/write') {
   const profile = request.params.profile;
   if (profile.api_key === '***') profile.api_key = model.api_key;
   model = profile; fs.mkdirSync(path.dirname(store), { recursive: true }); fs.writeFileSync(store, JSON.stringify(model));
   result = { profile: { id: model.id, name: model.name }, path: store };
  } else if (request.method === '_profiles/models/delete') { fs.unlinkSync(store); model = null; result = { deleted: true }; }
  else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'secret-must-not-leak' } }) + '\\n'); continue; }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
 }
});
`

async function createFixtureChrys(root: string) {
  if (process.platform === 'win32') {
    const entry = join(root, 'node.exe')
    await copyFile(process.execPath, entry)
    await writeFile(join(root, 'acp'), fakeChrys)
    return entry
  }
  const entry = join(root, 'chrys')
  await writeFile(entry, fakeChrys); await chmod(entry, 0o755)
  return entry
}

caseTest('Configuration lock leases only admit their owning transaction and expire on release', {
  category: 'unit', reason: 'Real kernel locks prove unrelated sessions remain blocked and internal leases cannot bypass another installation, active maintenance, review or transaction expiry.', timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-configuration-lease-'))
  let expired: IcodeConfigurationLease | undefined
  let connection: ChrysConfigurationAcp | undefined
  try {
    const entry = await createFixtureChrys(root)
    await withIcodeConfigurationLock(entry, async lease => {
      expired = lease
      await assertIcodeMayStart(entry, lease)
      await assert.rejects(assertIcodeMayStart(entry), { code: 'maintenance-lock-busy' })
      await assert.rejects(assertIcodeMayStart(join(root, 'other'), lease), /invalid or expired/)
      const review = requireIcodeReview(entry)
      try { await assert.rejects(assertIcodeMayStart(entry, lease), /待核对/) } finally { review() }
      const maintenance = maintainIcode(entry)
      try { await assert.rejects(assertIcodeMayStart(entry, lease), /正在升级/) } finally { maintenance() }
      connection = new ChrysConfigurationAcp(entry, root, { TEAMS_CHRYS_FIXTURE_ROOT: root }, lease)
      await connection.start('0.28.0')
    })
    await assert.rejects(connection!.request('_profiles/agents/write', {}), /invalid or expired/)
    await assert.rejects(assertIcodeMayStart(entry, expired), /invalid or expired/)
    await assert.rejects(assertIcodeMayStart(entry, {} as IcodeConfigurationLease), /invalid or expired/)
    await assertIcodeMayStart(entry)
  } finally { await connection?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('New Agent startup failures are not committed while a lost write reply remains unknown', {
  category: 'unit', reason: 'A real configuration subprocess fails initialization before writing, then loses its reply after persisting a new Agent; the transaction must distinguish the two boundaries.', timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-configuration-commit-'))
  try {
    const entry = await createFixtureChrys(root), builtins = join(root, 'builtins')
    await mkdir(builtins)
    const target = { entry, target: await realpath(entry), configRoot: root, version: '0.38.0' }
    const command = { action: 'chrys.configuration.save' as const, target, kind: 'agent' as const, key: 'New', content: 'name: New\nid: new-agent\ninstructions: Review\n', expectedRevision: null }
    const environment = { TEAMS_CHRYS_FIXTURE_ROOT: root }
    const save = () => withIcodeConfigurationLock(entry, lease => chrysConfiguration(command, environment, undefined, undefined, { builtinDirectory: builtins, protectedPrompts: false }, undefined, undefined, lease))
    await assert.rejects(save(), error => (error as { code?: string }).code === 'CONFIGURATION_NOT_COMMITTED' && /version changed/.test(String(error)))
    await assert.rejects(readFile(join(root, 'agents/New.yaml')), { code: 'ENOENT' })
    const script = process.platform === 'win32' ? join(root, 'acp') : entry
    await writeFile(script, fakeChrys.replace("version: '0.28.0'", "version: '0.38.0'").replace("else if (request.method === '_profiles/agents/list')", `else if (request.method === '_profiles/agents/write') { fs.mkdirSync(path.join(process.env.TEAMS_CHRYS_FIXTURE_ROOT,'agents'),{recursive:true}); fs.writeFileSync(path.join(process.env.TEAMS_CHRYS_FIXTURE_ROOT,'agents/New.yaml'),JSON.stringify(request.params.profile)); process.exit(9); }\n  else if (request.method === '_profiles/agents/list')`))
    await assert.rejects(save(), error => (error as { code?: string }).code !== 'CONFIGURATION_NOT_COMMITTED' && /exited \(9\)/.test(String(error)))
    assert.equal(JSON.parse(await readFile(join(root, 'agents/New.yaml'), 'utf8')).name, 'New')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode category reads isolate file sources from unrelated native model and Agent enumeration', {category:'unit',reason:'Real malformed model and Agent files cannot block Skill and Hook declarations; file-only category reads must not even start the ACP fixture.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-icode-category-'))
  try{
    const entry=await createFixtureChrys(root)
    await mkdir(join(root,'models'));await writeFile(join(root,'models','broken.yaml'),'malformed: [')
    await mkdir(join(root,'agents'));await writeFile(join(root,'agents','broken.yaml'),'malformed: [')
    await mkdir(join(root,'skills','review'),{recursive:true});await writeFile(join(root,'skills','review','SKILL.md'),'---\nname: review\ndescription: Review\n---\n# Review\n')
    await mkdir(join(root,'hooks'));await writeFile(join(root,'hooks','hooks.yaml'),'version: 1\nhooks: []\n')
    const target={entry,target:entry,configRoot:root,version:'0.28.0'},environment={TEAMS_CHRYS_FIXTURE_ROOT:root,HOME:root,USERPROFILE:root}
    for(const category of ['skill','hook'] as const){const request=checkedCommand({action:'chrys.configuration.list',target,category}) as ChrysConfigurationCommand;const result=await chrysConfiguration(request,environment);assert.ok('inventory' in result);if(!result.inventory)throw Error('Missing category inventory');assert.equal(result.inventory.resources.some(resource=>resource.kind===category),true);assert.equal(result.inventory.resources.some(resource=>resource.kind==='model'||resource.kind==='agent'),false)}
    await assert.rejects(readFile(join(root,'starts')),/ENOENT/)
    const partial=await chrysConfiguration({action:'chrys.configuration.list',target,category:'model'},environment);if(!('inventory' in partial)||!partial.inventory)throw Error('Missing partial inventory');assert.equal(partial.inventory.resources.length,0);assert.ok(partial.inventory.issues?.some(issue=>issue.path.endsWith('broken.yaml')&&issue.field==='YAML'))
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('removed iCode install selectors are rejected before catalog access or installation', {
  category: 'unit', reason: 'The actual lifecycle rejects obsolete request fields at its protocol boundary without inspecting or modifying a host installation; the remaining offline catalog request still works.',
}, async () => {
  Object.assign(globalThis, { BUNDLE_VERSION: 'test' })
  const { createChrysLifecycle } = await import('../../../domain/agent-adapter-icode/src/client/lifecycle.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const root = await mkdtemp(join(tmpdir(), 'teams-chrys-offline-contract-'))
  const observed = observedTestContext('chrys-offline-contract')
  const keys = ['ICODE_PROFILE', 'ICODE_CHRYS_HOME'] as const
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let lifecycle: Awaited<ReturnType<typeof createChrysLifecycle>> | undefined
  let catalogCalls = 0
  const catalog = async () => { catalogCalls++; return { releases: [] } }
  try {
    process.env.ICODE_PROFILE = 'test'
    process.env.ICODE_CHRYS_HOME = join(root, 'managed')
    lifecycle = await createChrysLifecycle(observed.context, {
      dataDir: join(root, 'state'),
    })
    for (const method of ['uv', 'offline', undefined]) {
      await assert.rejects(lifecycle.call({ action: 'catalog', ...{ method } }, catalog), /only support offline packages/)
      await assert.rejects(lifecycle.call({ action: 'upgrade', version: '2.0.0', ...{ method } }, catalog), /only support offline packages/)
    }
    await assert.rejects(lifecycle.call({ action: 'upgrade', version: '2.0.0', ...{ installDirectory: root } }, catalog), /directory selection/)
    assert.equal(catalogCalls, 0, 'removed selectors must fail before any catalog or installation work')
    assert.deepEqual(await lifecycle.call({ action: 'catalog' }, catalog), { releases: [] })
    assert.equal(catalogCalls, 1)
  } finally {
    await lifecycle?.stop()
    await observed.context.fiber.dispose()
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('iCode profile CRUD preserves masked credentials and refuses stale snapshots and built-in deletion', { category: 'unit', reason: 'Isolated stdio process and real files exercise ACP extension routing, fresh reads, secret preservation and source revisions without using a personal Agent.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-local-chrys-'))
  try {
    const entry = await createFixtureChrys(root)
    const target = { entry, target: await realpath(entry), configRoot: root, version: '0.28.0' }
    const env = { TEAMS_CHRYS_FIXTURE_ROOT: root }
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'model', key: 'test-model', expectedRevision: null,
      content: JSON.stringify({ id: 'test-model', name: 'Invalid', provider: '   ', model_id: 'example' }) }, env), /服务商（可打印 ASCII）/)
    await assert.rejects(readFile(join(root, 'models/test-model.yaml')), { code: 'ENOENT' })
    const created = await chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'model', key: 'test-model', expectedRevision: null,
      content: JSON.stringify({ id: 'test-model', name: 'Example', provider: 'openai', model_id: 'example', api_key: 'kept-secret' }) }, env)
    if (!('document' in created) || !created.document) throw new Error('missing document')
    assert.equal(created.document.content.includes('kept-secret'), false)
    assert.equal(created.document.content.includes('***'), true)
    const installation = { ...target, method: 'external' as const, owner: 'fixture', environment: env, paths: { config: { path: root, confidence: 'verified' as const } } }
    const plan = { contractVersion: 1, cwd: root, mode: 'new', configuration: { role: 'Code', model: 'test-model' }, invocationContext: '{}' }
    const fixed = await workLaunch(root, installation, { action: 'work.preflight', plan })
    assert.equal('status' in fixed && fixed.status, 'ready')
    if (!('configurationProof' in fixed) || !fixed.configurationProof) throw new Error('external installation did not pin selected configuration')
    const content = JSON.stringify({ ...JSON.parse(created.document.content), name: 'Updated' })
    const updated = await chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'model', key: 'test-model', content, expectedRevision: created.document.revision }, env)
    const changed = await workLaunch(root, installation, { action: 'work.preflight', plan: { ...plan, configurationProof: fixed.configurationProof } })
    assert.equal('status' in changed && changed.status, 'configuration-unavailable')
    assert.equal(JSON.parse(await readFile(join(root, 'models/test-model.yaml'), 'utf8')).api_key, 'kept-secret')
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'model', key: 'test-model', content, expectedRevision: created.document.revision }, env), /changed/)
    if (!('document' in updated) || !updated.document) throw new Error('missing updated document')
    const outside = JSON.parse(await readFile(join(root, 'models/test-model.yaml'), 'utf8'))
    await writeFile(join(root, 'models/test-model.yaml'), JSON.stringify({ ...outside, api_key: 'external-secret' }))
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'model', key: 'test-model', content, expectedRevision: updated.document.revision }, env), /changed/)
    const builtin = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, env)
    if (!('document' in builtin) || !builtin.document) throw new Error('missing builtin')
    assert.equal(builtin.document.format,'yaml');assert.equal(builtin.document.source,'runtime-profile');assert.equal(builtin.document.content.startsWith('name: Code'),true)
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'Code', expectedRevision: builtin.document.revision,
      content: JSON.stringify({ ...load(builtin.document.content) as Record<string,unknown>, model: { profile_id: 'missing-model' } }) }, env), /missing model/)
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'Code', expectedRevision: builtin.document.revision,
      content: JSON.stringify({ ...load(builtin.document.content) as Record<string,unknown>, tools: { mcp: [{ name: 'bad', transport: '' }] } }) }, env), /transport/)
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.delete', target, kind: 'agent', key: 'Code', expectedRevision: builtin.document.revision }, env), /Built-in/)
    const current = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'test-model' }, env)
    if (!('document' in current) || !current.document) throw new Error('missing current document')
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.delete', target, kind: 'model', key: 'test-model', expectedRevision: current.document.revision }, env), /至少保留/)
    assert.equal(JSON.parse(await readFile(join(root, 'models/test-model.yaml'), 'utf8')).api_key, 'external-secret')
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.list', target: { ...target, version: '0.29.0' } }, env), /version changed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('First Hook creation checks only the Hook precedence chain when the Skill root is invalid', {
  category:'unit', reason:'A real invalid Skill root must neither block a new Hook nor disable the existing-file and unreadable-Hook guards.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-icode-hook-only-'))
  try {
    await writeFile(join(root, 'skills'), 'not a directory')
    const content = 'version: 1\nhooks: []\n'
    await saveFileDocument(root, 'hook', 'hooks-yaml', content, null)
    assert.equal(await readFile(join(root, 'hooks', 'hooks.yaml'), 'utf8'), content)
    const other = () => saveFileDocument(root, 'hook', 'hooks-json', '{"version":1,"hooks":[]}', null)
    await assert.rejects(other(), /existing active Hook/)
    await writeFile(join(root, 'hooks', 'hooks.yaml'), 'x'.repeat(256 * 1024 + 1))
    await assert.rejects(other(), /hook source could not be read/i)
    await assert.rejects(readFile(join(root, 'hooks', 'hooks.json')), {code:'ENOENT'})
    assert.equal(await readFile(join(root, 'skills'), 'utf8'), 'not a directory')
  } finally { await rm(root, {recursive:true, force:true}) }
})

caseTest('iCode Skill and Hook edits reject malformed, stale and linked targets while preserving Skill assets', { category: 'unit', reason: 'Real temporary files verify exclusive creation, bounded reads, native formats, source precedence and ownership guards.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-local-files-'))
  try {
    const initial = '---\nname: example\ndescription: Example skill\n---\n\nInitial instructions\n'
    const created = await saveFileDocument(root, 'skill', 'example', initial, null)
    await mkdir(join(root, 'skills/example/scripts'))
    await writeFile(join(root, 'skills/example/scripts/helper.py'), 'asset must stay')
    await assert.rejects(saveFileDocument(root, 'skill', 'example', initial, null), /changed/)
    const changed = initial.replace('Initial', 'Updated')
    const updated = await saveFileDocument(root, 'skill', 'example', changed, created.revision)
    assert.equal(await readFile(join(root, 'skills/example/scripts/helper.py'), 'utf8'), 'asset must stay')
    await assert.rejects(saveFileDocument(root, 'skill', 'example', initial, created.revision), /changed/)
    await assert.rejects(saveFileDocument(root, 'skill', 'example', '---\nname: other\ndescription: no\n---\n', updated.revision), /match/)
    assert.equal((await readFileDocument(root, 'skill', 'example'))?.content, changed)
    await assert.rejects(saveFileDocument(root, 'skill', '../outside', initial, null), /Invalid Skill relative path/)
    await symlink(join(root, 'skills/example'), join(root, 'skills/linked'), process.platform === 'win32' ? 'junction' : 'dir')
    const preview = await readFileDocument(root, 'skill', 'linked')
    assert.equal(preview?.content, changed, 'reading a linked entry follows the link for preview')
    const listed = await listFileResources(root)
    const linkedEntry = listed.find(item => item.key === 'linked')
    assert.ok(linkedEntry, 'the linked entry is listed instead of failing the whole inventory')
    assert.equal(linkedEntry!.linked, true)
    assert.equal(linkedEntry!.description, 'Example skill')
    assert.ok(listed.some(item => item.key === 'example' && !item.linked), 'regular entries stay listed alongside the linked one')
    await assert.rejects(saveFileDocument(root, 'skill', 'linked', initial, null), /Linked Skill/)
    await rm(join(root, 'skills/linked'))
    await saveFileDocument(root, 'hook', 'hooks-yaml', 'version: 1\nsettings: {}\n', null)
    await assert.rejects(saveFileDocument(root, 'hook', 'hooks-json', '{"version":1,"hooks":[]}', null), /competing/)
    const hook = await readFileDocument(root, 'hook', 'hooks-yaml')
    await assert.rejects(saveFileDocument(root, 'hook', 'hooks-yaml', 'version: 1\nhooks: [invalid]\n', hook!.revision), /Each Hook/)
    await assert.rejects(saveFileDocument(root, 'hook', 'hooks-yaml', 'hooks: [{ id: test, event: invalid_event, run: { type: command, argv: [echo] } }]\n', hook!.revision), /Each Hook/)
    await writeFile(join(root, 'hooks/hooks.yml'), 'shadowed-content')
    assert.deepEqual((await listFileResources(root)).filter(item => item.kind === 'hook').map(item => item.key), ['hooks-yaml'])
    await writeFile(join(root, 'hooks/hooks.yaml'), 'x'.repeat(256 * 1024 + 1))
    await assert.rejects(readFileDocument(root, 'hook', 'hooks-yaml'), /size limit/)
    await rm(join(root, 'hooks/hooks.yaml')); await mkdir(join(root, 'hooks/hooks.yaml'))
    await assert.rejects(readFileDocument(root, 'hook', 'hooks-yaml'), /regular file/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode configuration request validation rejects path injection, unknown fields and missing revisions before execution', { category: 'unit', reason: 'Public command parser blocks malformed management requests before filesystem or process operations.' }, () => {
  const target = { entry: '/test/chrys', target: '/test/chrys', configRoot: '/test/config', version: '0.28.0' }
  assert.deepEqual(checkedCommand({ action: 'chrys.configuration.list', target }), { action: 'chrys.configuration.list', target })
  assert.deepEqual(checkedCommand({ action: 'chrys.configuration.list', target, fresh: true }), { action: 'chrys.configuration.list', target, fresh: true })
  assert.deepEqual(checkedCommand({ action: 'chrys.configuration.mcp', target }), { action: 'chrys.configuration.mcp', target })
  assert.deepEqual(checkedCommand({ action: 'chrys.configuration.mcp', target, fresh: true }), { action: 'chrys.configuration.mcp', target, fresh: true })
  for (const value of [
    { action: 'chrys.configuration.mcp', target, cwd: '/outside' },
    { action: 'chrys.configuration.mcp', target, kind: 'agent' },
    { action: 'chrys.configuration.mcp', target, fresh: false },
    { action: 'chrys.configuration.read', target, kind: 'skill', key: '../outside' },
    { action: 'chrys.configuration.save', target, kind: 'model', key: 'example', content: '{}' },
    { action: 'chrys.configuration.list', target, workspace: '/outside' },
    { action: 'chrys.configuration.list', target, cwd: 42 },
    { action: 'chrys.configuration.list', target, cwd: '' },
    { action: 'chrys.configuration.list', target, fresh: false },
    { action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code', fresh: true },
    { action: 'chrys.configuration.list', target: { ...target, environment: { HOME: '/outside' } } },
  ]) assert.throws(() => checkedCommand(value))
})

caseTest('iCode MCP inventory reads every Agent in one native session and never retries a broken role listing', { category: 'unit', reason: 'Isolated stdio fixture proves the batch MCP command starts exactly one ACP process for all roles and surfaces malformed inventory or mismatched profiles instead of returning partial data.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-local-mcp-inventory-'))
  try {
    const entry = await createFixtureChrys(root)
    const target = { entry, target: await realpath(entry), configRoot: root, version: '0.28.0' }
    const env = { TEAMS_CHRYS_FIXTURE_ROOT: root, TEAMS_CHRYS_FIXTURE_ROLES: JSON.stringify([{ name: 'Code', id: 'builtin-code', builtin: true }, { name: 'Explore', id: 'builtin-explore' }, { name: 'QA', id: 'builtin-qa' }]) }
    const starts = async () => (await readFile(join(root, 'starts'), 'utf8')).trim().split('\n').length
    const inventory = await chrysConfiguration({ action: 'chrys.configuration.mcp', target }, env)
    const roles = 'agents' in inventory ? inventory.agents : undefined
    if (!roles) throw new Error('missing MCP inventory')
    assert.deepEqual(roles.map(agent => agent.resource.key), ['Code', 'Explore', 'QA'])
    assert.equal(roles[0].resource.builtin, true)
    assert.equal(roles[0].content.includes('tools:\n  mcp: []'), true, 'each role keeps its own tools.mcp bytes')
    assert.equal(await starts(), 1, 'every role is read inside the single ACP session')
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.mcp', target }, { ...env, TEAMS_CHRYS_FIXTURE_LIST_BROKEN: '1' }), /invalid or oversized profile inventory/)
    assert.equal(await starts(), 2, 'a failed inventory is not retried')
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.mcp', target }, { ...env, TEAMS_CHRYS_FIXTURE_PROFILE_MISMATCH: '1' }), /mismatched profile/)
    assert.equal(await starts(), 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('The configuration inventory window serves one native read per target and drops it on refresh, writes and failures', { category: 'unit', reason: 'The adapter read window is pure state: TTL reuse, explicit refresh, write invalidation, concurrent collapse, failure handling and the stale-generation guard are verified without starting a native process.' }, async () => {
  const { cacheKey, createCache } = await import('../../../domain/agent-adapter-icode/src/client/inventory-cache.js')
  let loads = 0
  const cache = createCache<string>(60_000), load = async () => `value-${++loads}`
  assert.equal(await cache.read('list|a', false, load), 'value-1')
  assert.equal(await cache.read('list|a', false, load), 'value-1')
  assert.equal(loads, 1, 'a second reader inside the window reuses the settled inventory')
  assert.equal(await cache.read('mcp|a', false, load), 'value-2')
  assert.equal(loads, 2, 'the MCP inventory never reuses the list inventory shaped for another action')
  assert.equal(await cache.read('list|a', true, load), 'value-3')
  assert.equal(loads, 3, 'an explicit refresh reads the native side again')
  assert.equal(await cache.read('list|a', false, load), 'value-3', 'the refreshed inventory replaces the window')

  let collapses = 0
  const shared = createCache<string>(60_000), slow = async () => { await Promise.resolve(); return `value-${++collapses}` }
  assert.deepEqual(await Promise.all([shared.read('list|a', false, slow), shared.read('list|a', false, slow)]), ['value-1', 'value-1'])
  assert.equal(collapses, 1, 'concurrent readers share one native read')

  let failures = 0
  const failing = createCache<string>(60_000), flaky = async () => { if (++failures === 1) throw new Error('native read failed'); return 'value-after-failure' }
  await assert.rejects(failing.read('list|a', false, flaky), /native read failed/)
  assert.equal(await failing.read('list|a', false, flaky), 'value-after-failure', 'a failure is never cached, so the next reader sees its own native error or its own value')

  let work = 0
  const window = createCache<string>(60_000), render = async () => `value-${++work}`
  assert.equal(await window.read('list|a', false, render), 'value-1')
  window.invalidate()
  assert.equal(await window.read('list|a', false, render), 'value-2', 'a write drops the window for every working directory of the target')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const stale = window.read('list|a', true, async () => { await gate; return 'stale-value' })
  window.invalidate(); release()
  assert.equal(await stale, 'stale-value')
  assert.equal(await window.read('list|a', false, render), 'value-3', 'a read that started before the write never repopulates the window')

  const target = { entry: '/test/icode', target: '/test/icode', configRoot: '/test/config', version: '0.28.0' }
  const modes = createCache<string>(60_000)
  assert.equal(await modes.read(cacheKey(target, undefined, 'file'), false, async () => 'local-first'), 'local-first')
  assert.equal(await modes.read(cacheKey(target, undefined), false, async () => 'native-enriched'), 'native-enriched', 'native enrichment cannot reuse the local-only inventory')
  assert.equal(cacheKey(target, undefined), cacheKey({ ...target }, undefined))
  assert.notEqual(cacheKey(target, '/test/a'), cacheKey(target, '/test/b'))
  assert.notEqual(cacheKey(target, undefined), cacheKey({ ...target, version: '0.29.0' }, undefined))
  assert.notEqual(cacheKey(target, undefined), cacheKey({ ...target, runtimeBindingDigest: 'a'.repeat(64) }, undefined))
})

caseTest('iCode adapter configuration checks the selected-instance binding before starting ACP', {
  category: 'unit', reason: 'Native adapter handler and real lock helpers exercise current public status, instance fencing and maintenance rejection before a controlled ACP process starts. Windows cold lock-helper startup is covered by its existing platform timeout.', timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-local-binding-'))
  const ctx = new Context()
  try {
    const entry = await createFixtureChrys(root)
    const target = { entry, target: await realpath(entry), configRoot: root, version: '0.28.0' }
    const installation = { ...target, environment: { TEAMS_CHRYS_FIXTURE_ROOT: root }, paths: { config: { path: root, confidence: 'verified' as const } } }
    let status: ChrysConfigurationRuntimeStatus = { installed: true, discovery: { state: 'single', selected: entry, installations: [installation] } }
    const call = () => configureSelectedChrys({ action: 'chrys.configuration.list', target }, join(root, 'state'), async () => ({ status }))
    for (const changed of [
      { ...installation, version: '0.29.0' },
      { ...installation, target: join(root, 'other') },
      { ...installation, paths: { config: { path: root, confidence: 'convention' as const } } },
      { ...installation, environment: undefined },
    ]) {
      status = { installed: true, discovery: { state: 'single', selected: entry, installations: [changed] } }
      await assert.rejects(call(), /instance or configuration changed/)
    }
    status = { installed: true, discovery: { state: 'single', selected: entry, installations: [installation] }, operation: { state: 'installing', step: 'install' } }
    await assert.rejects(call(), /正在维护或需要检查，请在实例管理中查看任务/)
    await assert.rejects(readFile(join(root, 'starts')), { code: 'ENOENT' })
    status = { installed: true, discovery: { state: 'single', selected: entry, installations: [installation] } }
    const result = await call()
    if (!('inventory' in result) || !result.inventory) throw new Error('missing inventory')
    assert.equal(result.inventory.resources[0].key, 'Code')
    assert.equal(await readFile(join(root, 'starts'), 'utf8'), 'started\n')
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('A launcher replaced at the same path is re-inspected before configuration work starts', {
  category: 'unit', reason: 'A real launcher swapped in place with identical size and timestamps must not let a stale configuration target pass the selected-instance binding.',
  skip: process.platform === 'win32' && 'Native executable discovery fixture uses a POSIX script; Windows locking remains in its platform fixtures.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-chrys-replaced-'))
  try {
    const entry = join(root, 'chrys')
    const launcher = (version: string, config: string) => `#!/bin/sh\nif [ "$1" = "self" ]; then printf '{"version":"${version}","python":"${root}/python","prefix":"${root}/pyapp","config":"${config}","sessionRoot":"${root}/sessions"}\\n'; exit 0; fi\nexit 2\n`
    const stamp = new Date(Math.floor(Date.now() / 1000) * 1000)
    await writeFile(entry, launcher('1.0.0', join(root, 'config-a'))); await chmod(entry, 0o755); await utimes(entry, stamp, stamp)
    const dataDir = join(root, 'state')
    const readStatus = async () => ({ status: { installed: true, discovery: { state: 'single' as const, selected: entry, installations: [await inspectChrys(entry)] } } })
    const reviewed = { entry, target: await realpath(entry), configRoot: join(root, 'config-a'), version: '1.0.0' }
    let started = 0
    assert.equal(await withSelectedChrys(reviewed, dataDir, readStatus, async () => ++started), 1)
    const staged = join(root, 'staged')
    await writeFile(staged, launcher('2.0.0', join(root, 'config-b'))); await utimes(staged, stamp, stamp)
    await rename(staged, entry)
    await assert.rejects(withSelectedChrys(reviewed, dataDir, readStatus, async () => ++started), /instance or configuration changed/)
    assert.equal(started, 1, 'the replaced launcher must not run work for the previously reviewed configuration target')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode configuration targets must carry the runtime binding digest of managed runtimes', { category: 'unit', reason: 'Managed runtimes always report runtimeBindingDigest and the configuration fence compares it exactly; an application target that drops the digest fences every managed runtime and fails the whole target enumeration.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-chrys-digest-target-'))
  try {
    await mkdir(join(root, 'config'), { recursive: true })
    await writeFile(join(root, 'chrys'), '', { mode: 0o600 })
    const entry = await realpath(join(root, 'chrys')), configRoot = await realpath(join(root, 'config'))
    const digest = 'a'.repeat(64)
    const readStatus = async () => ({ status: { installed: true, discovery: { state: 'single' as const, selected: entry, installations: [{ entry, target: entry, method: 'managed-runtime' as const, runtimeBindingDigest: digest, version: '0.28.0', owner: 'local-test', environment: {}, paths: { config: { path: configRoot, confidence: 'verified' as const } } }] } } as unknown as ChrysConfigurationRuntimeStatus })
    const dataDir = join(root, 'state')
    let worked = 0
    assert.equal(await withSelectedChrys({ entry, target: entry, configRoot, version: '0.28.0', runtimeBindingDigest: digest }, dataDir, readStatus, async () => ++worked), 1)
    await assert.rejects(withSelectedChrys({ entry, target: entry, configRoot, version: '0.28.0' }, dataDir, readStatus, async () => ++worked), /instance or configuration changed/)
    assert.equal(worked, 1, 'a target without the digest must not run configuration work against the bound runtime')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Native Agent YAML preserves comments and unknown fields and rejects competing sources and stale saves', { category: 'unit', reason: 'Temporary native files verify byte-preserving saves, identity resolution and outside modification protection without touching user configuration.' }, async () => {
  const { readNativeAgent, saveNativeAgent } = await import('../../../domain/agent-adapter-icode/src/client/configuration/native-agent.js')
  const { updateAgentDraft, parseAgentDraft } = await import('../../../domain/agent-adapter-icode/src/shared/chrys-agent.js')
  const root = await mkdtemp(join(tmpdir(), 'teams-native-agent-'))
  try {
    await mkdir(join(root, 'agents'))
    const file = join(root, 'agents', 'role-source.yml')
    const source = '# user comment\nname: Review\ndescription: Check changes\nsub_agent_only: true\nmodel:\n  profile_id: old\n  future_setting: keep\ninstructions: |\n  Preserve this instruction.\nunknown_field:\n  nested: kept\n'
    await writeFile(file, source)
    const resource = { kind: 'agent' as const, key: 'Review', name: 'Review' }
    const original = await readNativeAgent(root, resource)
    if (!original) throw new Error('Missing native document')
    assert.equal(original.path, file)
    assert.equal(original.content, source)
    const updated = updateAgentDraft(source, 'yaml', 'model.profile_id', 'new-model')
    assert.equal(updated.includes('# user comment'), true)
    assert.deepEqual(parseAgentDraft(updated, 'yaml').unknown_field, { nested: 'kept' })
    assert.deepEqual(parseAgentDraft(updated, 'yaml').model, { profile_id: 'new-model', future_setting: 'keep' })
    const saved = await saveNativeAgent(root, resource, updated, original.revision)
    assert.equal(await readFile(file, 'utf8'), updated)
    await writeFile(file, updated + '# concurrent edit\n')
    await assert.rejects(saveNativeAgent(root, resource, source, saved.revision), /changed/)
    assert.equal((await readFile(file, 'utf8')).includes('# concurrent edit'), true)
    await writeFile(join(root, 'agents', 'duplicate.yaml'), source)
    await assert.rejects(readNativeAgent(root, resource), /多个文件/)
    assert.throws(() => updateAgentDraft('name: [invalid\n', 'yaml', 'sub_agent_only', false))
    assert.throws(() => updateAgentDraft('name: Review\nmodel: { profile_id: old }\n', 'yaml', 'model.profile_id', 'new'), /行内映射/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Public iCode Agent read and save retain native bytes and unknown extensions', { category: 'unit', reason: 'Controlled ACP discovery and real temporary YAML exercise the production adapter rather than only its file helper.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-agent-source-'))
  try {
    const entry = await createFixtureChrys(root)
    await mkdir(join(root, 'agents'))
    const file = join(root, 'agents', 'Code.yaml')
    const source = '# preserved comment\nname: Code\nid: builtin-code\nmodel:\n  profile_id: ""\nsub_agent_only: false\nfuture_extension:\n  flag: keep\n'
    await writeFile(file, source)
    const target = { entry, target: await realpath(entry), configRoot: root, version: '0.28.0' }
    const environment = { TEAMS_CHRYS_FIXTURE_ROOT: root }
    const loaded = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Code' }, environment)
    if (!('document' in loaded) || !loaded.document) throw new Error('Native source not returned')
    assert.equal(loaded.document.content, source)
    assert.equal(loaded.document.format, 'yaml')
    assert.equal(loaded.document.path, file)
    const modified = source.replace('sub_agent_only: false', 'sub_agent_only: true')
    const saved = await chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'Code', content: modified, expectedRevision: loaded.document.revision }, environment)
    assert.equal('saved' in saved && saved.saved, true)
    assert.equal(await readFile(file, 'utf8'), modified)
    if (!('document' in saved) || !saved.document) throw new Error('Saved source not returned')
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'Code', content: modified.replace('sub_agent_only: true', 'sub_agent_only: bad'), expectedRevision: saved.document.revision }, environment), /sub_agent_only/)
    assert.equal(await readFile(file, 'utf8'), modified)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Packaged iCode worker queues simultaneous native configuration list and read without retrying either request', {
  category:'unit', reason:'The real packed business entry, native discovery, ACP process and native file locks exercise simultaneous UI reads; no mirror of the production queue is installed in the fixture.',timeout:30000,skip:process.platform==='win32' && 'Native executable discovery fixture uses a POSIX script; Windows locking remains in its platform fixtures.',
},async()=>{
  const {packAgentAdapterIcode}=await import('../../../domain/agent-adapter-icode/pack.js')
  const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js')
  const root=await mkdtemp(join(tmpdir(),'teams-chrys-concurrent-read-')),observed=observedTestContext('chrys-concurrent-configuration')
  const keys=['ICODE_PROFILE','ICODE_INSTALL_ROOT','ICODE_CHRYS_HOME','ICODE_CHRYS_BINARY','TEAMS_CHRYS_FIXTURE_ROOT'] as const
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
  try{
    const native=join(root,'native');await mkdir(native)
    const entry=await createFixtureChrys(native)
    const source=fakeChrys.replace("if (process.argv[2] !== 'acp'",`if(process.argv[2]==='self'){console.log(JSON.stringify({version:'0.28.0',python:process.execPath,prefix:${JSON.stringify(join(native,'runtime'))},config:${JSON.stringify(native)},sessionRoot:${JSON.stringify(join(native,'sessions'))}}));process.exit(0)}
if(process.argv[2]==='--version'){console.log('0.28.0');process.exit(0)}
if(process.argv[2]==='--help'){console.log('iCode fixture help');process.exit(0)}
if (process.argv[2] !== 'acp'`)
    await writeFile(entry,source);await chmod(entry,0o700)
    await mkdir(join(native,'skills/example'),{recursive:true});const skill='---\nname: example\ndescription: Native fixture Skill\n---\n\nOriginal instructions\n';await writeFile(join(native,'skills/example/SKILL.md'),skill)
    process.env.ICODE_PROFILE='test';process.env.ICODE_INSTALL_ROOT=join(root,'installation');delete process.env.ICODE_CHRYS_HOME;process.env.ICODE_CHRYS_BINARY=entry;process.env.TEAMS_CHRYS_FIXTURE_ROOT=native
    const artifact=await packAgentAdapterIcode('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir:join(root,'state/plugins/agent-adapter-icode/data'),dependencies:{call:async()=>{throw Error('Configuration reads must not call cloud dependencies')}}})
    const service=observed.context.get('agent-adapter-icode') as {call(input:unknown):Promise<any>}
    const state=await service.call({action:'status'}),selected=state.status.discovery.installations.find((item:{entry:string})=>item.entry===state.status.discovery.selected)
    assert.equal(selected.entry,entry);assert.equal(selected.paths.config.path,native)
    const target={entry,target:await realpath(entry),configRoot:native,version:'0.28.0'}
    const [listed,read]=await Promise.all([
      service.call({command:{action:'chrys.configuration.list',target}}),
      service.call({command:{action:'chrys.configuration.read',target,kind:'skill',key:'example'}}),
    ])
    assert.ok(listed.inventory.resources.some((item:{kind:string;key:string})=>item.kind==='skill'&&item.key==='example'))
    assert.equal(read.document?.content,skill);assert.equal(read.document?.path,await realpath(join(native,'skills/example/SKILL.md')))
    assert.equal((await readFile(join(native,'starts'),'utf8')).trim().split('\n').length,2,'Each UI request owns exactly one native ACP session; no failed attempt is retried')
    const changed=skill.replace('Original instructions','Updated instructions')
    await service.call({command:{action:'chrys.configuration.save',target,kind:'skill',key:'example',content:changed,expectedRevision:read.document.revision}})
    assert.equal((await readFile(join(native,'starts'),'utf8')).trim().split('\n').length,3,'The successful save owns one ACP discovery')
    await assert.rejects(service.call({command:{action:'chrys.configuration.save',target,kind:'skill',key:'example',content:skill,expectedRevision:read.document.revision}}),/changed/)
    assert.equal((await readFile(join(native,'starts'),'utf8')).trim().split('\n').length,3,'A stale file revision is rejected before starting unnecessary ACP discovery')
    assert.equal(await readFile(join(native,'skills/example/SKILL.md'),'utf8'),changed)
    const afterFailure=await service.call({command:{action:'chrys.configuration.read',target,kind:'skill',key:'example'}})
    assert.equal(afterFailure.document.content,changed,'A rejected stale save does not poison the next queued request')
    assert.equal((await readFile(join(native,'starts'),'utf8')).trim().split('\n').length,4,'Successful reads and writes each own one ACP session; the stale write starts none')
  }finally{await observed.context.fiber.dispose();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key]}await rm(root,{recursive:true,force:true})}
})

caseTest('iCode project Skill discovery follows an explicit working directory without changing project files or trust', { category: 'unit', reason: 'Exercises ACP inventory, scoped native file reads and rejected project writes across two working directories.', timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-project-skills-'))
  try {
    const native = join(root, 'native'), project = join(root, 'project'), empty = join(root, 'empty')
    await mkdir(native); await mkdir(empty); await mkdir(join(project, '.agents', 'skills', 'example'), { recursive: true })
    const entry = await createFixtureChrys(native), target = { entry, target: await realpath(entry), configRoot: native, version: '0.28.0' }
    const environment = { TEAMS_CHRYS_FIXTURE_ROOT: native }
    const file = join(project, '.agents', 'skills', 'example', 'SKILL.md'), content = '---\nname: example\ndescription: Project fixture\n---\nProject instructions\n'
    await writeFile(file, content)
    const list = await chrysConfiguration(checkedCommand({ action: 'chrys.configuration.list', target, cwd: project }) as ChrysConfigurationCommand, environment)
    assert.ok('inventory' in list && list.inventory?.resources.some(item => item.key === 'project_example' && item.scope === 'project'))
    const read = await chrysConfiguration({ action: 'chrys.configuration.read', target, cwd: project, kind: 'skill', key: 'project_example' }, environment)
    assert.ok('document' in read && read.document?.readOnly && read.document?.skill?.scope === 'project' && read.document?.skill.projectEnabled === true)
    assert.ok('document' in read && read.document?.path === await realpath(file) && read.document?.content === content)
    const changed = await chrysConfiguration({ action: 'chrys.configuration.list', target, cwd: empty }, environment)
    assert.ok('inventory' in changed && !changed.inventory?.resources.some(item => item.scope === 'project'))
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'skill', key: 'project_example', content, expectedRevision: null }, environment), /Project Skill/)
    assert.equal(await readFile(file, 'utf8'), content)
    await symlink(project, join(root, 'linked-project'), process.platform === 'win32' ? 'junction' : 'dir')
    const partial=await chrysConfiguration({ action: 'chrys.configuration.list', target, cwd: join(root, 'linked-project') }, environment)
    assert.ok(partial.inventory?.issues?.some(issue=>issue.path===join(root,'linked-project')))
    assert.ok(!partial.inventory?.resources.some(item=>item.scope==='project'))
    await assert.rejects(chrysConfiguration({action:'chrys.configuration.read',target,cwd:join(root,'linked-project'),kind:'skill',key:'project_example'},environment),/real directory/)
    const missing = join(root, 'deleted-workspace')
    await mkdir(join(native, 'skills', 'user-example'), { recursive: true })
    await writeFile(join(native, 'skills', 'user-example', 'SKILL.md'), '---\nname: user-example\ndescription: User skill\n---\nUser instructions\n')
    const listWithMissingCwd = await chrysConfiguration({ action: 'chrys.configuration.list', target, cwd: missing }, environment)
    assert.ok('inventory' in listWithMissingCwd && listWithMissingCwd.inventory?.resources.some(item => item.key === 'user-example' && item.scope !== 'project'))
    assert.ok(listWithMissingCwd.inventory?.issues?.some(issue => issue.path === missing && issue.message.includes('工作目录不存在')))
    const readUserWithMissingCwd = await chrysConfiguration({ action: 'chrys.configuration.read', target, cwd: missing, kind: 'skill', key: 'user-example' }, environment)
    assert.ok('document' in readUserWithMissingCwd && readUserWithMissingCwd.document?.resource.key === 'user-example')
    assert.ok(readUserWithMissingCwd.document?.issues?.some(issue => issue.path === missing && issue.message.includes('工作目录不存在')))
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.read', target, cwd: missing, kind: 'skill', key: 'project_example' }, environment), /Configuration working directory does not exist/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('A linked Skill in the instance directory is listed read-only while every other resource stays editable', { category: 'unit', reason: 'Real files and a controlled ACP fixture verify the fail-open inventory contract: one unknown linked entry must not hide the instance configuration, and no write path may follow the link into its external source.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-linked-skill-'))
  try {
    const native = join(root, 'native'), source = join(root, 'external-source')
    await mkdir(native); await mkdir(join(source, 'scripts'), { recursive: true })
    const content = '---\nname: linked-example\ndescription: External linked skill\n---\nLinked instructions\n'
    await writeFile(join(source, 'SKILL.md'), content)
    await writeFile(join(source, 'scripts', 'helper.py'), 'external asset')
    await mkdir(join(native, 'skills', 'native-example'), { recursive: true })
    await writeFile(join(native, 'skills', 'native-example', 'SKILL.md'), '---\nname: native-example\ndescription: Instance skill\n---\nInstance instructions\n')
    await symlink(source, join(native, 'skills', 'linked-example'), process.platform === 'win32' ? 'junction' : 'dir')
    const entry = await createFixtureChrys(native), target = { entry, target: await realpath(entry), configRoot: native, version: '0.28.0' }
    const environment = { TEAMS_CHRYS_FIXTURE_ROOT: native }
    const list = await chrysConfiguration({ action: 'chrys.configuration.list', target }, environment)
    const resources = list.inventory?.resources.filter(item => item.kind === 'skill') ?? []
    const linked = resources.find(item => item.key === 'linked-example')
    assert.ok(linked?.linked === true && linked.description === 'External linked skill', 'the linked skill is listed with its metadata and the linked flag')
    assert.ok(resources.some(item => item.key === 'native-example' && !item.linked), 'regular skills stay listed')
    const read = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'skill', key: 'linked-example' }, environment)
    assert.equal(read.document?.readOnly, true, 'the linked skill document is read-only')
    assert.equal(read.document?.resource.linked, true)
    assert.equal(read.document?.content, content)
    assert.equal(read.document?.skill?.scope, 'user')
    const regular = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'skill', key: 'native-example' }, environment)
    assert.equal(regular.document?.readOnly, false, 'regular skills remain editable')
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'skill', key: 'linked-example', content, expectedRevision: null }, environment), /Linked Skill/)
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.delete', target, kind: 'skill', key: 'linked-example', expectedRevision: read.document!.revision }, environment), /Linked Skill/)
    assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), content, 'the external source is untouched')
    assert.equal(await readFile(join(source, 'scripts', 'helper.py'), 'utf8'), 'external asset')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode shared Skills use the installation HOME and resolve registered linked directories without enabling writes', { category: 'unit', reason: 'Verifies shared scope, isolated HOME, linked Skill source resolution and read-only write protection through ACP.', timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-shared-skills-'))
  try {
    const native = join(root, 'native'), home = join(root, 'home'), source = join(root, 'shared-source')
    await mkdir(native); await mkdir(join(home, '.agents', 'skills'), { recursive: true }); await mkdir(source)
    const content = '---\nname: example\ndescription: Shared fixture\n---\nShared instructions\n'
    await writeFile(join(source, 'SKILL.md'), content)
    await symlink(source, join(home, '.agents', 'skills', 'example'), process.platform === 'win32' ? 'junction' : 'dir')
    const entry = await createFixtureChrys(native), target = { entry, target: await realpath(entry), configRoot: native, version: '0.28.0' }
    const environment = { TEAMS_CHRYS_FIXTURE_ROOT: native, HOME: home, USERPROFILE: home }
    const list = await chrysConfiguration({ action: 'chrys.configuration.list', target }, environment)
    assert.deepEqual(list.inventory?.resources.filter(item => item.kind === 'skill').map(item => [item.key, item.scope]), [['shared_example', 'shared']])
    const read = await chrysConfiguration(checkedCommand({ action: 'chrys.configuration.read', target, kind: 'skill', key: 'shared_example' }) as ChrysConfigurationCommand, environment)
    assert.equal(read.document?.content, content); assert.equal(read.document?.readOnly, true); assert.equal(read.document?.skill?.scope, 'shared')
    assert.equal(read.document?.skill?.installationPath, await realpath(source))
    assert.equal(read.document?.skill?.inventorySource, join(home, '.agents', 'skills'))
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'skill', key: 'shared_example', content, expectedRevision: null }, environment), /Shared Skills/)
    assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), content)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('One iCode status and select action probe each launcher as few times as it reads state', {
  category:'unit', reason:'The real packed business entry, a native fixture launcher and its invocation log measure the discovery probes one status/select action performs, so the per-action call budget cannot silently regress into a plugin-call timeout.', timeout:60000,
  skip:process.platform==='win32' && 'Native executable discovery fixture uses a POSIX script; Windows locking remains in its platform fixtures.',
},async()=>{
  const {packAgentAdapterIcode}=await import('../../../domain/agent-adapter-icode/pack.js')
  const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js')
  const root=await mkdtemp(join(tmpdir(),'teams-chrys-probe-budget-')),observed=observedTestContext('chrys-probe-budget')
  const keys=['ICODE_PROFILE','ICODE_INSTALL_ROOT','ICODE_CHRYS_HOME','ICODE_CHRYS_BINARY'] as const
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
  try{
    const fixture=join(root,'fixture');await mkdir(fixture)
    const entry=join(fixture,'icode'),calls=join(fixture,'calls')
    await writeFile(entry,`#!/bin/sh\nprintf '%s\\n' "$1" >> "${calls}"\nif [ "$1" = "self" ]; then printf '{"version":"0.28.0","python":"/usr/bin/env","prefix":"${fixture}/runtime","config":"${fixture}/config","sessionRoot":"${fixture}/sessions"}\\n'; exit 0; fi\nif [ "$1" = "--version" ]; then echo '0.28.0'; exit 0; fi\nexit 2\n`)
    await chmod(entry,0o755)
    process.env.ICODE_PROFILE='test';process.env.ICODE_INSTALL_ROOT=join(root,'installation');delete process.env.ICODE_CHRYS_HOME;process.env.ICODE_CHRYS_BINARY=entry
    const artifact=await packAgentAdapterIcode('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir:join(root,'state/plugins/agent-adapter-icode/data'),dependencies:{call:async()=>{throw Error('Discovery must not call cloud dependencies')}}})
    const service=observed.context.get('agent-adapter-icode') as {call(input:unknown):Promise<any>}
    const probes=async(tag:string)=>(await readFile(calls,'utf8')).split('\n').filter(line=>line===tag).length
    const state=await service.call({action:'status'})
    assert.equal(state.status.discovery.selected,entry)
    assert.equal(await probes('self'),1,'status inspects the selected launcher exactly once')
    assert.equal(await probes('--version'),0,'status reuses the inspected version without a second launcher probe')
    await service.call({action:'select',entry,expectedEntry:entry})
    assert.ok(await probes('self')<=2,`select must reuse the reviewed inspection instead of re-inspecting per pass (${await probes('self')} inspections)`)
    assert.equal(await probes('--version'),0,'select reuses the inspected version instead of probing --version')
  }finally{await observed.context.fiber.dispose();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key]}await rm(root,{recursive:true,force:true})}
})

caseTest('A selected iCode uninstalled outside Teams reports not-installed and keeps the reinstall entry; other failures stay failed', {
  category:'unit', reason:'The real packed business entry and a native fixture launcher verify the recorded-selection loss classification: an absent launcher means uninstalled while an existing-but-broken one still fails discovery explicitly.', timeout:60000,
  skip:process.platform==='win32' && 'Native executable discovery fixture uses a POSIX script; Windows locking remains in its platform fixtures.',
},async ()=>{
  const {packAgentAdapterIcode}=await import('../../../domain/agent-adapter-icode/pack.js')
  const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js')
  const root=await mkdtemp(join(tmpdir(),'teams-chrys-missing-selected-')),observed=observedTestContext('chrys-missing-selected')
  const keys=['ICODE_PROFILE','ICODE_INSTALL_ROOT','ICODE_CHRYS_HOME','ICODE_CHRYS_BINARY'] as const
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
  try{
    const fixture=join(root,'fixture');await mkdir(fixture)
    const entry=join(fixture,'icode'),dataDir=join(root,'state/plugins/agent-adapter-icode/data')
    const launcher=`#!/bin/sh\nif [ "$1" = "--version" ]; then printf 'iCode 0.28.0\\n'; exit 0; fi\nif [ "$1" = "self" ] && [ "$2" = "python" ]; then printf '{"version":"0.28.0","python":"/usr/bin/env","prefix":"${fixture}/runtime","config":"${fixture}/config","sessionRoot":"${fixture}/sessions"}\\n'; exit 0; fi\nexit 2\n`
    await writeFile(entry,launcher)
    await chmod(entry,0o755)
    process.env.ICODE_PROFILE='test';process.env.ICODE_INSTALL_ROOT=join(root,'installation');delete process.env.ICODE_CHRYS_HOME;process.env.ICODE_CHRYS_BINARY=entry
    const artifact=await packAgentAdapterIcode('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir,dependencies:{call:async()=>{throw Error('Discovery must not call cloud dependencies')}}})
    const service=observed.context.get('agent-adapter-icode') as {call(input:unknown):Promise<any>}
    const recorded=await service.call({action:'status'})
    assert.equal(recorded.status.discovery.selected,entry)
    const select=await service.call({action:'select',entry,expectedEntry:entry})
    assert.equal(select.status.discovery.selected,entry)
    await service.call({action:'check-update'})
    assert.equal((await service.call({action:'status'})).status.maintenance.state,'idle')
    await rm(entry)
    const missing=await service.call({action:'status'})
    assert.equal(missing.status.discovery.state,'none','an uninstalled recorded launcher is not a discovery failure')
    assert.equal(missing.status.installed,false)
    assert.equal(missing.status.discovery.missingSelected,true,'the loss is reported explicitly instead of an error')
    assert.equal(missing.status.discovery.selected,entry,'the record is kept for an explicit reinstall or re-selection')
    assert.equal(missing.status.discovery.error,undefined)
    const notDir=join(root,'notdir-file');await writeFile(notDir,'plain file')
    const notDirEntry=join(notDir,'bin','icode')
    const {saveSelectedChrys}=await import('../../../domain/agent-adapter-icode/src/client/discovery.js')
    await saveSelectedChrys(dataDir,notDirEntry)
    const notDirStatus=await service.call({action:'status'})
    assert.equal(notDirStatus.status.discovery.state,'none','a recorded entry under a plain-file parent is not a discovery failure')
    assert.equal(notDirStatus.status.discovery.missingSelected,true)
    assert.equal(notDirStatus.status.discovery.error,undefined)
    const linked=join(root,'linked-icode'),realTarget=join(root,'gone-target')
    await writeFile(realTarget,'launcher');await import('node:fs/promises').then(fs=>fs.symlink(realTarget,linked))
    await rm(realTarget)
    await saveSelectedChrys(dataDir,linked)
    const dangling=await service.call({action:'status'})
    assert.equal(dangling.status.discovery.state,'none','a dangling recorded symlink is the uninstalled shape, not a probe failure')
    assert.equal(dangling.status.discovery.missingSelected,true)
    assert.equal(dangling.status.discovery.error,undefined)
    const missingLocation=await service.call({action:'chrys.engine.locate'})
    assert.equal(missingLocation.engine.state,'failed','management can offer reinstall while workflow consumers must not switch engines')
    assert.match(missingLocation.engine.reason,/Previously selected iCode is unavailable/)
    assert.equal(JSON.parse(await readFile(join(dataDir,'selected-chrys.json'),'utf8')).entry,linked)
    await saveSelectedChrys(dataDir,entry)
    await writeFile(entry,'not an executable launcher')
    const broken=await service.call({action:'status'})
    assert.equal(broken.status.discovery.state,'failed','an existing launcher that cannot be inspected stays a discovery failure')
    assert.match(broken.status.discovery.error!,/could not be inspected|Previously selected iCode is unavailable/)
    assert.equal(broken.status.discovery.missingSelected,undefined)
  }finally{await observed.context.fiber.dispose();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key]}await rm(root,{recursive:true,force:true})}
})

caseTest('A reinstalled iCode after its external adoption was uninstalled outside Teams is accepted in the same session', {
  category:'unit', reason:'The real packed business entry, an externally adopted fixture launcher and a local artifact catalog verify the full reinstall path: the missing-selection reset must let the offered install request through the upgrade gate in the same session instead of the external-rights rejection.', timeout:120000,
  skip:process.platform==='win32' && 'Native executable discovery fixture uses a POSIX script; Windows locking remains in its platform fixtures.',
},async()=>{
  const {packAgentAdapterIcode}=await import('../../../domain/agent-adapter-icode/pack.js')
  const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js')
  const {importFixtureModule}=await import('../../../../engineering/testing/fixture-module.js')
  const {pathToFileURL}=await import('node:url')
  const {chrysPlatform}=await import('../../../domain/agent-adapter-icode/src/client/runtime.js')
  const root=await mkdtemp(join(tmpdir(),'teams-chrys-external-reinstall-')),observed=observedTestContext('chrys-external-reinstall')
  const keys=['ICODE_PROFILE','ICODE_INSTALL_ROOT','ICODE_CHRYS_HOME','ICODE_CHRYS_BINARY'] as const
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
  const artifactEntry=join(root,'artifact','chrys')
  try{
    const fixture=join(root,'fixture'),external=join(fixture,'external-icode'),dataDir=join(root,'state/plugins/agent-adapter-icode/data')
    await mkdir(join(root,'artifact'));await mkdir(fixture)
    const selfJson=JSON.stringify({version:'0.28.0',python:'/usr/bin/env',prefix:`${fixture}/runtime`,config:`${fixture}/config`,sessionRoot:`${fixture}/sessions`})
    await writeFile(external,`#!/bin/sh\nif [ "$1" = "self" ] && [ "$2" = "python" ]; then printf '%s\\n' '${selfJson}'; exit 0; fi\nexit 2\n`)
    await chmod(external,0o755)
    process.env.ICODE_PROFILE='test';process.env.ICODE_INSTALL_ROOT=join(root,'installation');delete process.env.ICODE_CHRYS_HOME;process.env.ICODE_CHRYS_BINARY=external
    await writeFile(artifactEntry,`#!/bin/sh\nif [ "$1" = "--version" ]; then echo '0.29.0'; exit 0; fi\nexit 0\n`)
    await chmod(artifactEntry,0o755)
    const archive=join(root,'artifact.tar.gz');await execute('tar',['-czf',archive,'-C',join(root,'artifact'),'chrys'])
    const bytes=await readFile(archive)
    const releases=[{version:'0.29.0',publishedAt:new Date().toISOString(),artifacts:[{id:`0.29.0:${chrysPlatform()}`,platform:chrysPlatform(),fileName:'chrys.tar.gz',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),url:'https://127.0.0.1/releases/chrys.tar.gz'}]}]
    const artifact=await packAgentAdapterIcode('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir,dependencies:{call:async(_plugin:string,input:Record<string,unknown>)=>{
      if(input.action==='catalog')return{releases}
      throw Error(`unexpected dependency call: ${JSON.stringify(input)}`)
    }}})
    const service=observed.context.get('agent-adapter-icode') as {call(input:unknown,callPlugin?:unknown):Promise<any>}
    const callPlugin=async(_plugin:string,input:Record<string,unknown>)=>{
      if(input.action==='invoke'&&input.componentId==='chrys-release-catalog-server'&&(input.input as {action?:string}|undefined)?.action==='catalog')return{releases}
      throw Error(`unexpected plugin call: ${JSON.stringify(input)}`)
    }
    await service.call({action:'select',entry:external})
    const selected=await service.call({action:'status'})
    assert.equal(selected.status.discovery.selected,external,'the external adoption is recorded')
    assert.equal(selected.status.discovery.installations.find((item:{entry:string})=>item.entry===external)?.method,'external')
    await rm(external)
    const missing=await service.call({action:'status'})
    assert.equal(missing.status.discovery.missingSelected,true)
    assert.equal(missing.status.discovery.state,'none','no candidate remains after the recorded launcher is uninstalled')
    const install=await service.call({action:'upgrade',version:'0.29.0'},callPlugin)
    assert.equal(typeof install.operation?.id,'string','the reinstall request is accepted instead of the external-rights rejection')
    const inFlight=await service.call({action:'status'})
    assert.equal(typeof inFlight.status.discovery,'object','a status pass during the reinstall stays readable')
  }finally{await observed.context.fiber.dispose();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key]}await rm(root,{recursive:true,force:true})}
})

caseTest('an unreadable uv tool inventory degrades one installation instead of failing discovery and blocking management', {
  category:'unit', reason:'The real packed business entry, a fixture launcher inside the isolated uv space and a uv that cannot list its tools verify that the failure stays a fact on the candidate: discovery stays single, the status marks uvError, no discovery error appears and upgrade, launch instructions and launch stay reachable.', timeout:120000,
  skip:process.platform==='win32' && 'Native executable discovery fixture uses a POSIX script; Windows locking remains in its platform fixtures.',
},async()=>{
  const {packAgentAdapterIcode}=await import('../../../domain/agent-adapter-icode/pack.js')
  const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js')
  const root=await mkdtemp(join(tmpdir(),'teams-chrys-uv-unreadable-')),observed=observedTestContext('chrys-uv-unreadable')
  const keys=['ICODE_PROFILE','ICODE_INSTALL_ROOT','ICODE_CHRYS_HOME','ICODE_CHRYS_BINARY','ICODE_UV_BINARY','DISPLAY','PATH'] as const
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
  try{
    const installRoot=join(root,'installation'),testRoot=join(installRoot,'icode'),uvRoot=join(testRoot,'uv')
    const fixture=join(root,'fixture'),dataDir=join(root,'state/plugins/agent-adapter-icode/data')
    const entry=join(uvRoot,'bin','icode'),uvBinary=join(root,'uv')
    await mkdir(fixture);await mkdir(join(uvRoot,'bin'),{recursive:true});await mkdir(join(uvRoot,'tools','icode-tui'),{recursive:true})
    const report=JSON.stringify({version:'0.28.0',python:'/usr/bin/env',prefix:join(testRoot,'runtime'),config:join(fixture,'config'),sessionRoot:join(fixture,'sessions')})
    await writeFile(entry,`#!/bin/sh\nif [ "$1" = "--version" ]; then echo '0.28.0'; exit 0; fi\nif [ "$1" = "self" ] && [ "$2" = "python" ]; then printf '%s\\n' '${report}'; exit 0; fi\nexit 2\n`)
    await chmod(entry,0o755)
    await writeFile(uvBinary,`#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'uv 0.12.0'; exit 0; fi\nif [ "$1" = "tool" ] && [ "$2" = "list" ]; then printf 'error: fake uv cannot list tools\\n' >&2; exit 4; fi\nexit 64\n`)
    await chmod(uvBinary,0o755)
    const terminals=join(root,'terminals')
    await mkdir(terminals)
    await writeFile(join(terminals,'x-terminal-emulator'),'#!/bin/sh\nexit 0\n');await chmod(join(terminals,'x-terminal-emulator'),0o755)
    process.env.ICODE_PROFILE='test';process.env.ICODE_INSTALL_ROOT=installRoot;process.env.ICODE_CHRYS_HOME=testRoot
    process.env.ICODE_CHRYS_BINARY=entry;process.env.ICODE_UV_BINARY=uvBinary
    process.env.DISPLAY=':0';process.env.PATH=`${terminals}:${previous.PATH ?? ''}`
    const artifact=await packAgentAdapterIcode('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir,dependencies:{call:async()=>{throw Error('Discovery must not call cloud dependencies')}}})
    const service=observed.context.get('agent-adapter-icode') as {call(input:unknown):Promise<any>}
    const state=await service.call({action:'status'})
    assert.equal(state.status.installed,true,'the launcher itself stays installed')
    assert.equal(state.status.discovery.state,'single','an unreadable uv inventory must not fail device discovery')
    assert.equal(state.status.discovery.error,undefined)
    assert.equal(state.status.discovery.selected,entry)
    assert.match(state.status.discovery.installations[0].uvError,/uv tool list failed \(4\)/)
    const upgradeError=await service.call({action:'upgrade',version:'0.29.0'}).then(()=>undefined,(error:Error)=>error.message)
    assert.equal(/Resolve iCode discovery before installing or updating/.test(upgradeError??''),false)
    assert.match(upgradeError??'',/client plugin call contract is required/)
    const instructions=await service.call({action:'launch-instructions'})
    assert.equal(typeof instructions.instructions?.command,'string')
    const launched=await service.call({action:'launch'})
    assert.equal(launched.terminalRequested,true)
    const again=await service.call({action:'status'})
    assert.equal(again.status.discovery.state,'single')
    assert.match(again.status.discovery.installations[0].uvError,/uv tool list failed \(4\)/)
  }finally{await observed.context.fiber.dispose();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key]}await rm(root,{recursive:true,force:true})}
})

caseTest('agent-adapter-icode is on-demand, wakes via static chrys-maintenance schedule, evicts when idle, and skips maintenance in installation-validation', {
  category: 'unit',
  reason: 'Verifies PR 2 migration of agent-adapter-icode to Core unified schedules: dormant at Core boot, woken by static schedule, idle-evicted after completion, and blocked during installation-validation.',
  timeout: 60_000,
}, async () => {
  const { packAgentAdapterIcode } = await import('../../../domain/agent-adapter-icode/pack.js')
  const { Context } = await import('@deepseek-ai/cordis')
  const { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js')
  const { BundleHost } = await import('../../../../framework/client/plugins/src/bundle-host.js')
  const { createClientInstallationServices } = await import('../../../../framework/client/plugins/src/installation-services.js')
  const { sha256 } = await import('../../../../engineering/release/src/releases.js')
  const { waitFor } = await import('../../../../engineering/testing/async.js')

  const root = await mkdtemp(join(tmpdir(), 'teams-chrys-schedule-'))
  const dataDir = join(root, 'state')
  const artifactRoot = join(dataDir, 'native-artifacts')
  const inventoryFile = join(dataDir, 'native-inventory.json')
  const records: Array<{ name: string; kind?: string; attributes?: Record<string, unknown> }> = []
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'chrys-schedule-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const host = new BundleHost(
    context,
    createClientInstallationServices(artifactRoot, inventoryFile),
    createPluginIsolationObservation,
    5_000,
    undefined,
    undefined,
    30_000,
    undefined,
    undefined,
    undefined,
    180,
  )
  const validationContext = new Context()
  const validationTelemetry = setupTelemetry({ serviceName: 'chrys-validation-test', emit: () => {} })
  validationTelemetry.provide(validationContext)
  const validationHost = new BundleHost(
    validationContext,
    createClientInstallationServices(join(root, 'val-artifacts'), join(root, 'val-inventory.json')),
    createPluginIsolationObservation,
    5_000,
    undefined,
    undefined,
    30_000,
    'installation-validation',
  )
  try {
    const artifact = await packAgentAdapterIcode('1.0.0-test', join(root, 'artifact.json'))
    assert.equal(artifact.manifest.activation, undefined, 'agent-adapter-icode must default to on-demand')
    assert.deepEqual(artifact.manifest.schedules, [{ id: 'chrys-maintenance', intervalMs: 1_800_000, action: 'chrys.maintenance' }])

    const fastManifest = { ...artifact.manifest, schedules: [{ id: 'chrys-maintenance', intervalMs: 60_000, initialDelayMs: 60, action: 'chrys.maintenance' }] }
    const accountStub = {
      manifest: {
        id: 'account-access', version: '1.0.0', hostApi: '5' as const, activation: 'eager' as const, startup: 'optional' as const,
        business: 'business.js', contract: 'contract.js', contributions: [],
        pluginScope: { layer: 'platform' as const, id: 'account-access' },
      },
      files: {
        'business.js': `export const version='1.0.0';export default ctx=>ctx.provide('account-access',{version,health:()=>true,call:async()=>({ok:true})})`,
        'contract.js': 'export {}',
      },
    }
    const bundles: Array<{ manifest: typeof fastManifest; files: Record<string, string> }> = [
      accountStub as unknown as { manifest: typeof fastManifest; files: Record<string, string> },
      { manifest: fastManifest, files: artifact.files },
    ]
    const rows = []
    for (const bundle of bundles) {
      const encoded = Object.fromEntries(Object.keys(bundle.files).sort().map(name => [name, Buffer.from(bundle.files[name]!).toString('base64')]))
      const digest = sha256(Buffer.from(JSON.stringify({ manifest: bundle.manifest, files: encoded })))
      const directory = join(artifactRoot, digest)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(bundle.manifest))
      for (const [name, content] of Object.entries(bundle.files)) await writeFile(join(directory, name), content)
      rows.push({ current: { manifest: bundle.manifest, digest }, enabled: true })
    }
    await writeFile(inventoryFile, JSON.stringify(rows))

    await host.restore(undefined, true)
    assert.equal(host.loaded.has('agent-adapter-icode'), false, 'agent-adapter-icode must stay dormant at Core startup')
    assert.equal(host.scheduler.list('agent-adapter-icode').length, 1, 'static chrys-maintenance schedule must be armed')

    await waitFor(
      () => records.some(r => r.name === 'plugin.schedule.trigger' && r.attributes?.componentId === 'agent-adapter-icode' && r.attributes?.['schedule.action'] === 'chrys.maintenance'),
      Boolean,
      'static chrys-maintenance schedule must wake agent-adapter-icode',
      5_000,
    )
    await waitFor(() => host.loaded.has('agent-adapter-icode'), loaded => !loaded, 'agent-adapter-icode must be idle-evicted after scheduled maintenance', 5_000)

    await validationHost.restore(undefined, true)
    const valAccDir = join(root, 'val-account')
    await mkdir(valAccDir, { recursive: true })
    await writeFile(join(valAccDir, 'manifest.json'), JSON.stringify(accountStub.manifest))
    for (const [name, content] of Object.entries(accountStub.files)) await writeFile(join(valAccDir, name), content)
    await validationHost.apply(accountStub.manifest, valAccDir)
    const valDir = join(root, 'val-bundle')
    await mkdir(valDir, { recursive: true })
    await writeFile(join(valDir, 'manifest.json'), JSON.stringify(fastManifest))
    for (const [name, content] of Object.entries(artifact.files)) await writeFile(join(valDir, name), content)
    await validationHost.apply(fastManifest, valDir)
    assert.deepEqual(validationHost.scheduler.list('agent-adapter-icode'), [], 'installation-validation must not arm schedules')
    await assert.rejects(
      validationHost.call('agent-adapter-icode', { action: 'chrys.maintenance', scheduleId: 'chrys-maintenance' }),
      /installation validation/,
    )
  } finally {
    await validationHost.close()
    await validationTelemetry.shutdown()
    await validationContext.fiber.dispose()
    await host.close()
    await telemetry.shutdown()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('chrys.maintenance safely skips without a selected iCode instance and deduplicates concurrent triggers via maintaining guard', {
  category: 'unit',
  reason: 'Verifies chrys.maintenance skips safely when no iCode instance is selected and coalesces concurrent triggers without duplicate catalog probes while rejecting overlapping mutating actions.',
  timeout: 60_000,
  skip: process.platform === 'win32' && 'Native executable discovery fixture uses a POSIX script; Windows locking remains in its platform fixtures.',
}, async () => {
  Object.assign(globalThis, { BUNDLE_VERSION: 'test' })
  const { createChrysLifecycle } = await import('../../../domain/agent-adapter-icode/src/client/lifecycle.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { chrysPlatform } = await import('../../../domain/agent-adapter-icode/src/client/runtime.js')
  const root = await mkdtemp(join(tmpdir(), 'teams-chrys-maint-guard-'))
  const observed = observedTestContext('chrys-maint-guard')
  const keys = ['ICODE_PROFILE', 'ICODE_INSTALL_ROOT', 'ICODE_CHRYS_HOME', 'ICODE_CHRYS_BINARY'] as const
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let lifecycle: Awaited<ReturnType<typeof createChrysLifecycle>> | undefined
  try {
    const installRoot = join(root, 'installation')
    const managedRoot = join(installRoot, 'icode')
    const binDir = join(managedRoot, 'bin')
    const dataDir = join(root, 'state', 'plugins', 'agent-adapter-icode', 'data')
    await mkdir(binDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    const entry = join(binDir, 'icode')
    const selfJson = JSON.stringify({
      version: '0.28.0',
      python: '/usr/bin/env',
      prefix: join(managedRoot, 'runtime'),
      config: join(managedRoot, 'config'),
      sessionRoot: join(managedRoot, 'sessions'),
    })
    await writeFile(entry, `#!/bin/sh\nif [ "$1" = "self" ] && [ "$2" = "python" ]; then printf '%s\\n' '${selfJson}'; exit 0; fi\nif [ "$1" = "--version" ]; then echo '0.28.0'; exit 0; fi\nexit 2\n`)
    await chmod(entry, 0o755)
    process.env.ICODE_PROFILE = 'test'
    process.env.ICODE_INSTALL_ROOT = installRoot
    delete process.env.ICODE_CHRYS_HOME
    process.env.ICODE_CHRYS_BINARY = entry

    let catalogCalls = 0
    let catalogEntered!: () => void
    let releaseCatalog!: () => void
    const catalogStarted = new Promise<void>(resolve => { catalogEntered = resolve })
    const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve })
    const releases = [{
      version: '0.29.0',
      publishedAt: new Date().toISOString(),
      artifacts: [{
        id: `0.29.0:${chrysPlatform()}`,
        platform: chrysPlatform(),
        fileName: 'chrys.tar.gz',
        size: 16,
        sha256: 'a'.repeat(64),
        url: 'https://127.0.0.1/releases/chrys.tar.gz',
      }],
    }]

    lifecycle = await createChrysLifecycle(observed.context, {
      dataDir,
      components: { ready: true },
      dependencies: {
        call: async (_plugin: string, input: unknown) => {
          const req = input as { action?: string; componentId?: string; input?: { action?: string } }
          if (req.action === 'invoke' && req.componentId === 'chrys-release-catalog-server' && req.input?.action === 'catalog') {
            catalogCalls++
            catalogEntered()
            await catalogGate
            return { releases }
          }
          throw new Error(`unexpected dependency call: ${JSON.stringify(input)}`)
        },
      },
    } as unknown as Parameters<typeof createChrysLifecycle>[1])

    const skipped = await lifecycle.call({ action: 'chrys.maintenance', scheduleId: 'chrys-maintenance' }) as { skipped?: boolean; maintenance: { state: string } }
    assert.equal(skipped.skipped, true, 'chrys.maintenance must skip when no iCode instance is selected')
    assert.equal(skipped.maintenance.state, 'idle')
    assert.equal(catalogCalls, 0, 'skipped maintenance must not query release catalog')

    const status = await lifecycle.call({ action: 'status' }) as { status: { discovery: { selected?: string } } }
    assert.equal(status.status.discovery.selected, entry, 'managed fixture installation is selected')

    const first = lifecycle.call({ action: 'chrys.maintenance', scheduleId: 'chrys-maintenance' }) as Promise<{ skipped?: boolean; maintenance: { state: string; availableVersion?: string } }>
    const second = lifecycle.call({ action: 'chrys.maintenance', scheduleId: 'chrys-maintenance' }) as Promise<{ skipped?: boolean; maintenance: { state: string; availableVersion?: string } }>
    await catalogStarted

    await assert.rejects(
      lifecycle.call({ action: 'select', entry }),
      /iCode background maintenance is active/,
    )

    releaseCatalog()
    const [res1, res2] = await Promise.all([first, second])
    assert.equal(catalogCalls, 1, 'concurrent chrys.maintenance calls must coalesce into a single maintenance pass')
    assert.equal(res1.skipped, undefined)
    assert.equal(res2.skipped, undefined)
    assert.equal(res1.maintenance.state, 'idle')
    assert.equal(res1.maintenance.availableVersion, '0.29.0')
    assert.equal(res2.maintenance.availableVersion, '0.29.0')
    const cached = await lifecycle.call({ action: 'status' }) as { status: { maintenance: { availableVersion?: string; checkedAt?: string } } }
    assert.equal(cached.status.maintenance.availableVersion, '0.29.0', 'the same installation can reuse its check')
    await writeFile(entry, (await readFile(entry, 'utf8')).replaceAll('0.28.0', '0.30.0'))
    const upgraded = await lifecycle.call({ action: 'status', fresh: true }) as { status: { version?: string; maintenance: { availableVersion?: string; checkedAt?: string } } }
    assert.equal(upgraded.status.version, '0.30.0')
    assert.equal(upgraded.status.maintenance.availableVersion, undefined, 'a changed installation must not inherit the previous update result')
    assert.equal(upgraded.status.maintenance.checkedAt, undefined, 'a changed version must be eligible for an immediate check')
  } finally {
    await lifecycle?.stop()
    await observed.context.fiber.dispose()
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Retired host-import configuration commands are rejected by the protocol contract', {
  category: 'unit',
  reason: 'Daily implicit isolation and host-import are retired; contract validation must explicitly reject removed host-import actions instead of accepting or ignoring them.',
}, async () => {
  const targetShape = { entry: '/test/chrys', target: '/test/chrys', configRoot: '/test/config', version: '0.36.0' }
  assert.throws(() => checkedCommand({ action: 'chrys.configuration.host-import-plan', target: targetShape }), /Invalid iCode/)
  assert.throws(() => checkedCommand({ action: 'chrys.configuration.host-import', target: targetShape }), /Invalid iCode/)
})

caseTest('V10: native config lock lives under target configRoot for cross-client mutual exclusion and list flags disabled auto_load_user_agents_skills', { category: 'unit', reason: 'Verifies V10: two independent Teams client state directories sharing one native iCode configRoot contend on <configRoot>/.teams-configuration.lock (not private stateDir), preserving expectedRevision optimistic locking; chrys.configuration.list surfaces sharedUserSkillsDisabled when a role explicitly disables auto_load_user_agents_skills without mutating YAML.', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-v10-root-lock-'))
  try {
    const entry = await createFixtureChrys(root)
    const configRoot = join(root, 'shared-chrys-config')
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    const disabledRoleYaml = 'name: Code\nid: builtin-code\nskills:\n  auto_load_user_agents_skills: false\n'
    await writeFile(join(configRoot, 'agents', 'Code.yaml'), disabledRoleYaml)

    const target = { entry, target: await realpath(entry), configRoot, version: '0.28.0' }
    const installation = { ...target, environment: { TEAMS_CHRYS_FIXTURE_ROOT: configRoot }, paths: { config: { path: configRoot, confidence: 'verified' as const } } }
    const status: ChrysConfigurationRuntimeStatus = { installed: true, discovery: { state: 'single', selected: entry, installations: [installation] } }

    const listed = await configureSelectedChrys({ action: 'chrys.configuration.list', target }, join(root, 'client-prod-state'), async () => ({ status }))
    if (!('inventory' in listed) || !listed.inventory) throw new Error('expected inventory')
    const codeAgent = listed.inventory.resources.find(item => item.kind === 'agent' && item.key === 'Code')
    assert.equal(codeAgent?.sharedUserSkillsDisabled, true, 'role with auto_load_user_agents_skills: false is flagged')
    assert.equal(await readFile(join(configRoot, 'agents', 'Code.yaml'), 'utf8'), disabledRoleYaml, 'Code.yaml is untouched')

    let releaseFirst!: () => void
    const firstEntered = new Promise<void>(resolve => { releaseFirst = resolve })
    let holdFirst!: () => void
    const firstGate = new Promise<void>(resolve => { holdFirst = resolve })
    const clientA = withSelectedChrys(target, join(root, 'client-prod-state'), async () => ({ status }), async () => {
      releaseFirst()
      await firstGate
      return 'A'
    })
    await firstEntered
    await assert.rejects(
      withSelectedChrys(target, join(root, 'client-test-state'), async () => ({ status }), async () => 'B-blocked'),
      /\.teams-configuration\.lock.*already locked|lock failed/,
      'second client using a different stateDir must contend on the shared configRoot lock',
    )
    holdFirst()
    assert.equal(await clientA, 'A')
    const afterRelease = await withSelectedChrys(target, join(root, 'client-test-state'), async () => ({ status }), async () => 'B-ok')
    assert.equal(afterRelease, 'B-ok')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('File-only iCode configuration reads do not start ACP or inspect unrelated damaged profiles', {category:'unit',reason:'A missing executable and malformed Agent files prove file categories use their actual source instead of requiring a native process.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-icode-file-reads-'))
  try{
    const target={entry:join(root,'missing-icode'),target:join(root,'missing-icode'),configRoot:root,version:'0.31.0'}
    await mkdir(join(root,'agents'));await writeFile(join(root,'agents/broken.yaml'),'[malformed')
    await mkdir(join(root,'skills/example'),{recursive:true});await writeFile(join(root,'skills/example/SKILL.md'),'---\nname: example\ndescription: Example\n---\nBody')
    await mkdir(join(root,'hooks'));await writeFile(join(root,'hooks/hooks.yaml'),'version: 1\nhooks: []\n')
    await mkdir(join(root,'models'));await writeFile(join(root,'models/local.yaml'),'id: local\nname: Local\nprovider: mock\nmodel_id: example\n')
    for(const category of ['skill','hook','model'] as const){const result=await chrysConfiguration({action:'chrys.configuration.list',category,target},{});assert.ok('inventory' in result&&result.inventory?.resources.some(item=>item.kind===category))}
    const hook=await chrysConfiguration({action:'chrys.configuration.read',kind:'hook',key:'hooks-yaml',target},{})
    assert.ok('document' in hook&&hook.document?.content.includes('hooks: []'))
    const model=await chrysConfiguration({action:'chrys.configuration.read',kind:'model',key:'local',target},{})
    assert.ok('document' in model&&model.document?.resource.name==='Local')
    const selected=await chrysConfiguration({action:'chrys.configuration.model-default',key:'local',expectedRevision:null,target},{})
    assert.equal('modelDefault' in selected&&selected.modelDefault?.key,'local')
    await writeFile(join(root,'settings.yaml'),'model.profile.active: local\n')
    const dotted=await chrysConfiguration({action:'chrys.configuration.list',category:'model',target},{})
    assert.equal('inventory' in dotted&&dotted.inventory?.modelDefault?.key,'local')
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('iCode package file discovery preserves overrides and protected prompts without starting ACP', {category:'unit',reason:'Verified distribution metadata, builtin files and user YAML exercise package identity, native override rules, project trust and read-only sources through the production configuration reader.',timeout:30000},async()=>{
  const {nativeProfileSource}=await import('../../../domain/agent-adapter-icode/src/client/configuration/native-profiles.js')
  const root=await mkdtemp(join(tmpdir(),'teams-icode-package-read-'))
  try{
    const prefix=join(root,'runtime'),site=process.platform==='win32'?join(prefix,'Lib/site-packages'):join(prefix,'lib/python3.14/site-packages'),builtins=join(site,'chrys/service/profiles/agents/builtins'),config=join(root,'config'),project=join(root,'project')
    await mkdir(builtins,{recursive:true});await mkdir(join(site,'icode_tui-0.37.0.dist-info'))
    await writeFile(join(site,'icode_tui-0.37.0.dist-info/METADATA'),'Name: iCode-TUI\nVersion: 0.37.0\n')
    await writeFile(join(builtins,'Code.yaml'),'name: Code\nid: builtin-code\ninstructions: Package prompt\ncompaction:\n  last_words_template: Package compaction\n')
    await mkdir(join(config,'agents'),{recursive:true});await writeFile(join(config,'agents/Code.yaml'),'name: Code\nid: builtin-code\ninstructions: Ignored user prompt\ntools:\n  mcp:\n    - name: local\n      transport: stdio\n      command: example\n')
    await mkdir(join(project,'.agents/skills/example'),{recursive:true});await writeFile(join(project,'.agents/skills/example/SKILL.md'),'---\nname: example\ndescription: Example\n---\nBody')
    await mkdir(join(project,'.chrys/hooks'),{recursive:true});await writeFile(join(project,'.chrys/hooks/hooks.yaml'),'version: 1\nhooks: []\n')
    await writeFile(join(config,'settings.yaml'),'workdir:\n  skills_enabled: true\nproject:\n  skills_enabled: false\n')
    const target={entry:join(root,'missing-icode'),target:join(root,'missing-icode'),configRoot:config,version:'0.37.0'},source=await nativeProfileSource(prefix,target.version)
    assert.ok(source)
    const read=(command:ChrysConfigurationCommand)=>chrysConfiguration(command,{},undefined,undefined,source)
    const agent=await read({action:'chrys.configuration.read',kind:'agent',key:'Code',target})
    if(!('document' in agent)||!agent.document)throw Error('Agent document missing')
    assert.equal(agent.document.readOnly,false);assert.deepEqual(agent.document.protectedFields,[['instructions'],['compaction','last_words_template']]);assert.match(agent.document.content,/Package prompt/);assert.equal(agent.document.content.includes('Ignored user prompt'),false)
    const mcp=await read({action:'chrys.configuration.mcp',target});assert.ok('agents' in mcp&&mcp.agents?.some(document=>document.content.includes('local')))
    await writeFile(join(config,'agents/Code.yaml'),'name: Code\nid: builtin-code\ntools:\n  mcp:\n    - name: local-updated\n      transport: stdio\n      command: example\n')
    const updated=await read({action:'chrys.configuration.mcp',target});assert.ok('agents' in updated&&updated.agents?.some(document=>document.content.includes('local-updated')))
    const beforeAcp = await readFile(join(config, 'agents/Code.yaml'), 'utf8')
    await writeFile(join(config, 'agents/Code.yaml'), beforeAcp + 'acp:\n  command: external-agent\n')
    const mixedAcp = await read({ action: 'chrys.configuration.mcp', target })
    assert.ok('agents' in mixedAcp && mixedAcp.issues?.some(issue => issue.message.includes('ACP')))
    await writeFile(join(config, 'agents/Code.yaml'), beforeAcp)
    const skill=await read({action:'chrys.configuration.read',kind:'skill',key:'project_example',cwd:project,target})
    assert.equal('document' in skill&&skill.document?.skill?.projectEnabled,true)
    const listed=await read({action:'chrys.configuration.list',category:'hook',cwd:project,target});assert.ok('inventory' in listed&&listed.inventory?.resources.some(item=>item.key==='project_hooks-yaml'&&item.scope==='project'))
    const hook=await read({action:'chrys.configuration.read',kind:'hook',key:'project_hooks-yaml',cwd:project,target});assert.equal('document' in hook&&hook.document?.readOnly,true)
    await assert.rejects(read({action:'chrys.configuration.save',kind:'agent',key:'Code',content:agent.document.content,expectedRevision:agent.document.revision,target}),/changed/)
    await writeFile(join(site,'icode_tui-0.37.0.dist-info/METADATA'),'Name: iCode-TUI\nVersion: 0.38.0\n')
    await assert.rejects(nativeProfileSource(prefix,'0.37.0'),/version differs/)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('A fresh configuration read cannot reuse or be overwritten by an older in-flight read', {category:'unit',reason:'Deferred real cache loads prove refresh and invalidation isolate concurrent generations without caching failures.'},async()=>{
  const {createCache}=await import('../../../domain/agent-adapter-icode/src/client/inventory-cache.js')
  const cache=createCache<string>();let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const old=cache.read('context',false,async()=>{await gate;return 'old'})
  assert.equal(await cache.read('context',true,async()=>'new'),'new')
  release();assert.equal(await old,'old');assert.equal(await cache.read('context',false,async()=>'unexpected'),'new')
  let finish!:()=>void;const waiting=new Promise<void>(resolve=>{finish=resolve})
  const stale=cache.read('context',true,async()=>{await waiting;return 'stale'})
  cache.invalidate();assert.equal(await cache.read('context',false,async()=>'after-write'),'after-write')
  finish();await stale;assert.equal(await cache.read('context',false,async()=>'unexpected'),'after-write')
})

caseTest('Ordinary inventory readers join an active refresh instead of seeing its stale settled value', {
  category:'unit',reason:'Cache scheduling with deferred promises verifies freshness across independent summary/detail readers and proves a failed explicit refresh cannot expose the discarded value.',
},async()=>{
  const {createCache}=await import('../../../domain/agent-adapter-icode/src/client/inventory-cache.js')
  const cache=createCache<string>();await cache.read('same',false,async()=>'before')
  let release!:(value:string)=>void
  const fresh=cache.read('same',true,()=>new Promise(resolve=>{release=resolve}))
  let completed=false
  const normal=cache.read('same',false,async()=>'unexpected').then(value=>{completed=true;return value})
  await Promise.resolve();assert.equal(completed,false)
  release('after');assert.equal(await fresh,'after');assert.equal(await normal,'after')
  await assert.rejects(cache.read('same',true,async()=>{throw Error('read failed')}),/read failed/)
  assert.equal(await cache.read('same',false,async()=>'retried'),'retried')
})

caseTest('External and managed-runtime installations skip installation management locks while read-only queries skip write locks', {
  category: 'unit',
  reason: 'External installations (such as ProgramData tools) and managed runtimes are outside Teams binary maintenance and must never write .chrys-management.lock in their installation directory; read-only configuration queries must not serialize on write locks while write commands still fence configRoot and managed binaries.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-chrys-lock-scope-'))
  try {
    const installDir = join(root, 'external-bin')
    const configRoot = join(root, 'user-config')
    await mkdir(installDir, { recursive: true })
    await mkdir(join(configRoot, 'skills', 'demo'), { recursive: true })
    const entry = await createFixtureChrys(installDir)
    const skillContent = '---\nname: demo\ndescription: Demo skill\n---\nBefore\n'
    await writeFile(join(configRoot, 'skills', 'demo', 'SKILL.md'), skillContent)
    const target = { entry, target: await realpath(entry), configRoot, version: '0.28.0' }
    const makeStatus = (method: 'external' | 'managed-runtime' | 'pyapp'): ChrysConfigurationRuntimeStatus => ({
      installed: true,
      discovery: {
        state: 'single',
        selected: entry,
        installations: [{
          ...target,
          method,
          environment: { TEAMS_CHRYS_FIXTURE_ROOT: configRoot },
          paths: { config: { path: configRoot, confidence: 'verified' as const } },
        }],
      },
    })
    const installLockPath = join(installDir, '.chrys-management.lock')
    const configLockPath = join(configRoot, '.teams-configuration.lock')

    for (const method of ['external', 'managed-runtime'] as const) {
      const readStatus = async () => ({ status: makeStatus(method) })
      assert.equal(await withSelectedChrys(target, join(root, 'state'), readStatus, async () => method), method)
      await assert.rejects(lstat(installLockPath), { code: 'ENOENT' }, `${method} must not create .chrys-management.lock`)
    }

    const releaseInstallLock = await acquireFileLock(installLockPath)
    const releaseConfigLock = await acquireFileLock(configLockPath)
    let skillRevision = ''
    try {
      const managedStatus = async () => ({ status: makeStatus('pyapp') })
      const listed = await configureSelectedChrys({ action: 'chrys.configuration.list', category: 'skill', target }, join(root, 'state'), managedStatus)
      assert.ok('inventory' in listed && listed.inventory?.resources.some(item => item.kind === 'skill' && item.key === 'demo'))
      const read = await configureSelectedChrys({ action: 'chrys.configuration.read', kind: 'skill', key: 'demo', target }, join(root, 'state'), managedStatus)
      assert.ok('document' in read && read.document?.content === skillContent)
      skillRevision = read.document.revision

      const externalStatus = async () => ({ status: makeStatus('external') })
      await assert.rejects(
        configureSelectedChrys({ action: 'chrys.configuration.save', kind: 'skill', key: 'demo', content: skillContent.replace('Before', 'After'), expectedRevision: skillRevision, target }, join(root, 'state'), externalStatus),
        /client operation lock failed/,
        'write commands must still contend on .teams-configuration.lock',
      )
    } finally {
      await releaseConfigLock()
    }

    try {
      const externalStatus = async () => ({ status: makeStatus('external') })
      const saved = await configureSelectedChrys({ action: 'chrys.configuration.save', kind: 'skill', key: 'demo', content: skillContent.replace('Before', 'After'), expectedRevision: skillRevision, target }, join(root, 'state'), externalStatus)
      assert.ok('saved' in saved && saved.saved === true)

      const managedStatus = async () => ({ status: makeStatus('pyapp') })
      await assert.rejects(
        configureSelectedChrys({ action: 'chrys.configuration.save', kind: 'skill', key: 'demo', content: skillContent, expectedRevision: saved.document!.revision, target }, join(root, 'state'), managedStatus),
        /client operation lock failed/,
        'managed installation write must remain fenced against .chrys-management.lock',
      )
    } finally {
      await releaseInstallLock()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


caseTest('Partial iCode reads preserve healthy roots, Skill details and roles while unsafe writes remain blocked', {category:'unit',reason:'Real independent files reproduce directory, encoding, optional metadata and builtin-layer failures without replacing unsafe sources or weakening revision guards.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'icode-partial-read-')),native=join(root,'native'),home=join(root,'home'),cwd=join(root,'project')
  const put=async(path:string,content:string|Buffer)=>{await mkdir(dirname(path),{recursive:true});await writeFile(path,content)}
  const target={entry:process.execPath,target:process.execPath,configRoot:native,version:'0.38.0'},environment={HOME:home,USERPROFILE:home}
  const skill='---\nname: good\ndescription: fixture\n---\nReadable body\n'
  try{
    await Promise.all([native,home,cwd].map(path=>mkdir(path)))
    await put(join(native,'skills'),'broken root');await put(join(home,'.agents/skills/good/SKILL.md'),skill)
    const inventory=(await chrysConfiguration({action:'chrys.configuration.list',readMode:'file',target,category:'skill'},environment)).inventory!
    assert.ok(inventory.resources.some(row=>row.key==='shared_good'));assert.ok(inventory.issues?.some(issue=>issue.path===join(native,'skills')))
    await assert.rejects(chrysConfiguration({action:'chrys.configuration.save',target,kind:'skill',key:'good',content:skill,expectedRevision:null},environment),/real directory|ENOTDIR/)
    assert.equal(await readFile(join(native,'skills'),'utf8'),'broken root')
    await rm(join(native,'skills'));await put(join(native,'skills/good/SKILL.md'),skill);await put(join(native,'skills/good/bad.txt'),Buffer.from([255]))
    await put(join(native,'skills/good/good.txt'),'Readable attachment')
    await put(join(native,'agents/a.yaml'),'name: A\nskills:\n  paths: false\n');await put(join(native,'agents/z.yaml'),'name: Z\n')
    const builtin=join(root,'builtins');await mkdir(builtin)
    const source={builtinDirectory:builtin,protectedPrompts:false}
    const detail=(await chrysConfiguration({action:'chrys.configuration.read',readMode:'file',target,kind:'skill',key:'good'},environment,undefined,undefined,source)).document!
    assert.match(detail.content,/Readable body/);assert.ok(detail.skill?.roles.some(role=>role.key==='Z'));assert.ok(detail.skill?.attachments.some(file=>file.path==='good.txt'&&file.content==='Readable attachment'));assert.ok(detail.issues?.some(issue=>issue.path.endsWith('bad.txt')))
    await put(join(cwd,'.agents/skills/good/SKILL.md'),skill);await put(join(native,'settings.yaml'),'project: [')
    const project=(await chrysConfiguration({action:'chrys.configuration.read',readMode:'file',target,cwd,kind:'skill',key:'project_good'},environment,undefined,undefined,source)).document!
    assert.match(project.content,/Readable body/);assert.equal(project.skill?.projectEnabled,undefined);assert.ok(project.issues?.some(issue=>issue.kind==='settings'))
    await put(join(native,'hooks/hooks.yaml'),Buffer.from([255]));await put(join(native,'hooks/hooks.yml'),'version: 1\nhooks: []\n');await put(join(cwd,'.chrys/hooks/hooks.yaml'),'version: 1\nhooks: []\n')
    const hooks=(await chrysConfiguration({action:'chrys.configuration.list',readMode:'file',target,cwd,category:'hook'},environment,undefined,undefined,source)).inventory!
    assert.ok(hooks.resources.some(row=>row.key==='project_hooks-yaml'));assert.ok(!hooks.resources.some(row=>row.key==='hooks-yml'));assert.ok(hooks.issues?.some(issue=>issue.kind==='hook'))
    await put(join(native,'agents/a.yaml'),'name: A\ntools:\n  mcp: invalid\n');await put(join(native,'agents/z.yaml'),'name: Z\ntools:\n  mcp:\n    - name: good\n      transport: http\n      url: https://example.invalid\n')
    const port=chrysConfigurationPort(target,async<T>(command:Record<string,unknown>)=>await chrysConfiguration(command as unknown as ChrysConfigurationCommand,environment,undefined,undefined,source) as T)
    assert.ok((await port.list('mcp')).some(row=>row.name==='good'));assert.ok(port.issues?.('mcp')?.some(message=>(typeof message==='string'?message:message.message).includes('A')))
    await put(join(builtin,'good.yaml'),'id: builtin\nname: Builtin\n');await rm(join(native,'agents'),{recursive:true});await put(join(native,'agents'),'invalid directory')
    const roles=(await chrysConfiguration({action:'chrys.configuration.list',readMode:'file',target,category:'agent'},environment,undefined,undefined,source)).inventory!
    assert.ok(roles.resources.some(role=>role.key==='Builtin'&&role.readOnly));assert.ok(roles.issues?.length)
    const aborted=new AbortController();aborted.abort(new Error('cancelled read'))
    await assert.rejects(chrysConfiguration({action:'chrys.configuration.list',target,category:'skill'},environment,aborted.signal),/cancelled read/)
  }finally{await rm(root,{recursive:true,force:true})}
})
