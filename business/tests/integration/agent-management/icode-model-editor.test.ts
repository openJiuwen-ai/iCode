// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installationConfigurationParser, NativeConfigurationParserError, type NativeConfigurationParser } from '../../../domain/agent-adapter-icode/src/client/configuration/native-parser.js'
import { configureSelectedChrys } from '../../../domain/agent-adapter-icode/src/client/configuration.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { parseModel, patchModel, maskModel, modelDiff, validateModel } from '@icode-teams/internal-agent-domain/chrys-model'
import { nativeModels, deleteNativeModel, readNativeModel, saveNativeModel } from '../../../domain/agent-adapter-icode/src/client/configuration/native-model.js'
import { readModelDefault, setModelDefault } from '../../../domain/agent-adapter-icode/src/client/configuration/model-default.js'
import { checkedChrysConfiguration as checkedCommand } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { chrysConfiguration } from '../../../domain/agent-adapter-icode/src/client/configuration/configuration.js'
import { parseAgentDraft, updateAgentDraft } from '../../../domain/agent-adapter-icode/src/shared/chrys-agent.js'
import { loadChrysYaml } from '@icode-teams/internal-agent-domain/chrys-yaml'
import { parseChrysConfiguration, patchChrysConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration-fields'
import { readNativeProfiles } from '../../../domain/agent-adapter-icode/src/client/configuration/native-profiles.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { holdTimeout } from '../../../../engineering/testing/async.js'
import { verifyCommittedDocument } from '../../../domain/agent-adapter-icode/src/client/configuration/commit.js'
import { installationNativeProfileSource } from '../../../domain/agent-adapter-icode/src/client/configuration/native-profiles.js'
import { readFileDocument } from '../../../domain/agent-adapter-icode/src/client/configuration/files.js'
import { nativeConfigurationPython } from './icode-native-configuration-runtime.js'
import { chrysConfigurationPort } from '../../../domain/agent-adapter-icode/src/client/ui/configuration-port.js'
import { saveNativeAgent } from '../../../domain/agent-adapter-icode/src/client/configuration/native-agent.js'
import { availableConfigurationParser } from '../../../domain/agent-adapter-icode/src/client/configuration/native-parser.js'
import { configurationNotCommittedCode } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { preparePackage } from '../../../domain/agent-resources/src/client/package.js'
import type { PublishedResource, ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { resourceApplication } from '../../../foundation/agent-management/src/client/resource-apply.js'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'

caseTest.before(async () => {
  await Promise.all([
    nativeConfigurationPython('0.38.0', process.env.ICODE_TEST_NATIVE_CONFIG_PYTHON),
    nativeConfigurationPython('0.29.0', process.env.ICODE_TEST_LEGACY_CONFIG_PYTHON),
  ])
}, { timeout: 200_000 })

caseTest('Unavailable native Agent parsing keeps local field validation and never overwrites a valid file', {
  category: 'harness', reason: 'Real native, unavailable and absent parser paths reject malformed Agent drafts; a late parser failure inside the shared writer cannot bypass validation.', timeout: 120_000,
}, async () => {
  const python = await nativeConfigurationPython('0.38.0', process.env.ICODE_TEST_NATIVE_CONFIG_PYTHON)
  const parser = (await installationConfigurationParser({ version: '0.38.0', environment: process.env as Record<string, string>, paths: { python: { path: python, confidence: 'verified' }, pyappRuntime: { path: dirname(dirname(python)), confidence: 'verified' } } }))!
  const unavailable: NativeConfigurationParser = { parse: async () => { throw new NativeConfigurationParserError('Unavailable fixture') }, resolve: async () => { throw new NativeConfigurationParserError('Unavailable fixture') } }
  const root = await mkdtemp(join(tmpdir(), 'agent-fallback-validation-'))
  try {
    await mkdir(join(root, 'agents')); await mkdir(join(root, 'builtins'))
    const path = join(root, 'agents/Review.yaml'), original = '# Preserve\nname: Review\ninstructions: Review\ntools: {builtins: [], mcp: []}\nfuture_extension: {kept: true}\n'
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }
    for (const selected of [parser, unavailable, undefined]) {
      await writeFile(path, original)
      const current = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Review' }, {}, undefined, undefined, source, selected)
      if (!('document' in current) || !current.document) throw new Error('Missing Agent')
      for (const [field, value] of [[['tools'], 'wrong'], [['tools', 'mcp'], 'wrong'], [['instructions'], [42]], [['skills', 'paths'], 'wrong']] as const) {
        const content = patchChrysConfiguration(current.document.content, 'yaml', [...field], value)
        await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'Review', content, expectedRevision: current.document.revision }, {}, undefined, undefined, source, selected), `${field.join('.')} must be rejected with ${selected === parser ? 'native' : selected ? 'unavailable' : 'absent'} parser`)
        assert.equal(await readFile(path, 'utf8'), original)
      }
      const draft = patchChrysConfiguration(patchChrysConfiguration(current.document.content, 'yaml', ['description'], 'Allowed edit'), 'yaml', ['instructions'], ['Review', 'Keep the original intent'])
      const saved = await chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'Review', content: draft, expectedRevision: current.document.revision }, {}, undefined, undefined, source, selected)
      assert.ok('saved' in saved && saved.saved)
      assert.deepEqual(parseAgentDraft(await readFile(path, 'utf8'), 'yaml').future_extension, { kept: true })
      assert.ok((await parser.parse([{ path, content: await readFile(path, 'utf8'), kind: 'agent' }]))[0].value)
      if (selected === unavailable) assert.ok('document' in saved && saved.document?.saveNotice)
    }
    await writeFile(path, original)
    const current = (await readNativeProfiles(root, source)).find(row => row.resource.key === 'Review')!
    const fallback = availableConfigurationParser(unavailable, () => {})
    await assert.rejects(saveNativeAgent(root, current.resource, patchChrysConfiguration(original, 'yaml', ['tools'], 'wrong'), current.revision, fallback), /tools/)
    await assert.rejects(saveNativeAgent(root, { kind: 'agent', key: 'New', name: 'New' }, 'name: New\ntools: wrong\n', null, fallback), /tools/)
    assert.equal(await readFile(path, 'utf8'), original)
    assert.deepEqual(await readdir(join(root, 'agents')), ['Review.yaml'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Builtin Agent revisions ignore unrelated invalid files but still reject changed templates and overrides', {
  category: 'harness', reason: 'File-first reads and real native saves share target-bound revisions; unrelated broken sources stay isolated while real template/override changes and prompt edits remain protected.', timeout: 120_000,
}, async () => {
  const python = await nativeConfigurationPython('0.38.0', process.env.ICODE_TEST_NATIVE_CONFIG_PYTHON)
  const parser = (await installationConfigurationParser({ version: '0.38.0', environment: process.env as Record<string, string>, paths: { python: { path: python, confidence: 'verified' }, pyappRuntime: { path: dirname(dirname(python)), confidence: 'verified' } } }))!
  const root = await mkdtemp(join(tmpdir(), 'builtin-revision-isolation-'))
  try {
    await mkdir(join(root, 'agents')); await mkdir(join(root, 'builtins'))
    const template = join(root, 'builtins/Code.yaml'), original = 'name: Code\nid: builtin-code\ninstructions: Protected prompt\n'
    await writeFile(template, original)
    await writeFile(join(root, 'agents/Broken.yaml'), 'name: Broken\ntools: wrong\n')
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: true }
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    const local = (await readNativeProfiles(root, source)).find(row => row.resource.key === 'Code')!
    const native = (await readNativeProfiles(root, source, parser)).find(row => row.resource.key === 'Code')!
    assert.equal(local.revision, native.revision)
    await writeFile(join(root, 'agents/Other.yaml'), 'name: Other\ninstructions: Other\n')
    const save = (content: string, expectedRevision: string) => chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'Code', content, expectedRevision }, {}, undefined, undefined, source, parser)
    const saved = await save(patchChrysConfiguration(local.content, 'yaml', ['description'], 'Updated'), local.revision)
    assert.ok('saved' in saved && saved.saved)
    const current = (await readNativeProfiles(root, source, parser)).find(row => row.resource.key === 'Code')!
    await assert.rejects(save(patchChrysConfiguration(current.content, 'yaml', ['instructions'], 'Overwrite'), current.revision), /内置模板/)
    assert.equal(await readFile(template, 'utf8'), original)
    await writeFile(template, original.replace('Protected prompt', 'New protected prompt'))
    await assert.rejects(save(patchChrysConfiguration(current.content, 'yaml', ['description'], 'Stale'), current.revision), /changed|变化/)
    const fresh = (await readNativeProfiles(root, source, parser)).find(row => row.resource.key === 'Code')!
    const override = (await readdir(join(root, 'agents'))).find(name => name.startsWith('teams-'))!
    const overridePath = join(root, 'agents', override)
    await writeFile(overridePath, (await readFile(overridePath, 'utf8')) + '\n# External edit\n')
    await assert.rejects(save(patchChrysConfiguration(fresh.content, 'yaml', ['description'], 'Stale override'), fresh.revision), /changed|变化/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('BOM model files keep one revision across file-first reading, native enrichment and saving', {
  category: 'harness', reason: 'The real iCode UI port and native parser edit UTF-8 files with and without BOM, preserving bytes/secrets while rejecting an external write.', timeout: 120_000,
}, async () => {
  const python = await nativeConfigurationPython('0.38.0', process.env.ICODE_TEST_NATIVE_CONFIG_PYTHON)
  const parser = (await installationConfigurationParser({ version: '0.38.0', environment: process.env as Record<string, string>, paths: { python: { path: python, confidence: 'verified' }, pyappRuntime: { path: dirname(dirname(python)), confidence: 'verified' } } }))!
  const root = await mkdtemp(join(tmpdir(), 'model-bom-revision-'))
  try {
    await mkdir(join(root, 'models'))
    const path = join(root, 'models/sample.yaml')
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    const port = chrysConfigurationPort(target, async <T>(command: Record<string, unknown>) => await chrysConfiguration(command as Parameters<typeof chrysConfiguration>[0], {}, undefined, undefined, undefined, parser) as T)
    for (const bom of ['', '\uFEFF']) {
      await writeFile(path, bom + '# Preserve comment\r\nid: sample\r\nname: Sample\r\nmodel_id: example\r\napi_key: stored-secret\r\n')
      const resources = await port.list('model'), document = await port.read('model', resources[0])
      const enriched = await port.enrich!('model', document, undefined, new AbortController().signal)
      assert.notEqual(enriched, document, 'Native enrichment must be applied, not discarded as a stale revision')
      assert.equal(document.revision, enriched.revision)
      assert.equal(enriched.content.startsWith('\uFEFF'), Boolean(bom))
      const saved = await port.save('model', enriched, patchModel(enriched.content, 'name', 'Updated'))
      assert.equal(saved.saveNotice, undefined)
      const bytes = await readFile(path, 'utf8')
      assert.equal(bytes.startsWith('\uFEFF'), Boolean(bom))
      assert.match(bytes, /# Preserve comment\r\n/)
      assert.equal(parseModel(bytes).api_key, 'stored-secret')
      assert.equal((await parser.parse([{ path, content: bytes, kind: 'model' }]))[0].value?.name, 'Updated')
      await writeFile(path, bytes + '# External edit\r\n')
      await assert.rejects(port.save('model', saved, patchModel(saved.content, 'name', 'Stale')), /changed|变化/)
      assert.equal(await readFile(path, 'utf8'), bytes + '# External edit\r\n')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Committed model saves keep their result without invoking optional native parsing again', {
  category: 'unit', reason: 'A parser fails if invoked after actual bytes change; the production writer must return its committed snapshot and unavailable filesystem verification is reported separately.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'committed-model-'))
  try {
    await mkdir(join(root, 'models'))
    const path = join(root, 'models/sample.yaml'), original = 'id: sample\nname: Before\nmodel_id: example\napi_key: private-value\n'
    await writeFile(path, original)
    const current = await readNativeModel(root, { kind: 'model', key: 'sample', name: 'Before' })
    let calls = 0
    const parser: NativeConfigurationParser = {
      async parse(inputs) {
        calls++
        if ((await readFile(path, 'utf8')).includes('After')) throw new NativeConfigurationParserError('Native check after commit unavailable')
        return inputs.map(input => { const content = input.bytes ? Buffer.from(input.bytes,'base64').toString('utf8') : input.content; return { value: parseModel(content), content } })
      }, async resolve() { return 'sample' },
    }
    const saved = await saveNativeModel(root, current.resource, patchModel(current.content, 'name', 'After'), current.revision, parser)
    assert.equal(calls, 3)
    assert.equal(parseModel(saved.content).name, 'After')
    assert.equal(saved.content.includes('private-value'), false)
    assert.ok((await readFile(path, 'utf8')).includes('private-value'))
    const receipt = await verifyCommittedDocument({ ...saved }, join(root, 'not-readable'), saved.content)
    assert.equal(receipt.revision, saved.revision)
    assert.match(receipt.saveNotice!, /已保存/)
    assert.equal(receipt.issues?.[0].code, 'verification')
    await assert.rejects(saveNativeModel(root, current.resource, current.content, current.revision), /changed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Hook deletion and Skill writes survive unavailable unrelated Agent sources', {
  category: 'unit', reason: 'Real selected-instance commands with a missing native package must still commit independent files, while target binding and managed Hook protection remain in force.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'independent-config-files-'))
  try {
    await mkdir(join(root, 'hooks')); await mkdir(join(root, 'skills/demo'), { recursive: true })
    await writeFile(join(root, 'entry'), 'not executed')
    await writeFile(join(root, 'hooks/hooks.yaml'), 'version: 1\nhooks: []\n')
    const content = '---\nname: demo\ndescription: Before\n---\nBody\n'
    await writeFile(join(root, 'skills/demo/SKILL.md'), content)
    const target = { entry: join(root,'entry'), target: join(root,'entry'), version: '0.38.0', configRoot: root }
    const status = async () => ({ status: { installed: true, discovery: { state: 'single' as const, selected: target.entry, installations: [{ ...target, environment: {}, paths: { config: { confidence: 'verified' as const, path: root } } }] } } })
    const hook = await readFileDocument(root, 'hook', 'hooks-yaml')
    const removed = await configureSelectedChrys({ action:'chrys.configuration.delete', target, kind:'hook', key:'hooks-yaml', expectedRevision:hook!.revision }, root, status)
    assert.ok('removed' in removed && removed.removed)
    await assert.rejects(readFile(join(root, 'hooks/hooks.yaml')), { code:'ENOENT' })
    const skill = await readFileDocument(root, 'skill', 'demo')
    const saved = await configureSelectedChrys({ action:'chrys.configuration.save', target, kind:'skill', key:'demo', content:content.replace('Before','After'), expectedRevision:skill!.revision }, root, status)
    assert.ok('saved' in saved && saved.saved)
    assert.match(await readFile(join(root, 'skills/demo/SKILL.md'),'utf8'), /After/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Native iCode reloads builtin user overrides while managed prompts and package bytes stay protected', {
  category:'harness', reason:'An installed iCode registry independently reloads Teams edits to Code model and MCP settings; user comments, unknown fields, protected prompts, stale revisions and package immutability are checked.', timeout:120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'builtin-edit-native-'))
  try {
    const python = await nativeConfigurationPython('0.38.0', process.env.ICODE_TEST_NATIVE_CONFIG_PYTHON), prefix = dirname(dirname(python))
    const installation = { version:'0.38.0', environment:Object.fromEntries(Object.entries(process.env).filter((e):e is [string,string]=>e[1]!==undefined)), paths:{ python:{confidence:'verified' as const,path:python}, pyappRuntime:{confidence:'verified' as const,path:prefix} } }
    const parser = await installationConfigurationParser(installation), source = await installationNativeProfileSource(installation)
    const packagePath=join(source!.builtinDirectory,'Code.yaml'), packageBytes=await readFile(packagePath)
    await mkdir(join(root,'models')); await mkdir(join(root,'agents'))
    await writeFile(join(root,'models/sample.yaml'),'id: sample\nname: Sample\nmodel_id: example\n')
    const target={entry:join(root,'unused'),target:join(root,'unused'),configRoot:root,version:'0.38.0'}
    const run=(command:Parameters<typeof chrysConfiguration>[0])=>chrysConfiguration(command,installation.environment,undefined,undefined,source,parser)
    const initial=await run({action:'chrys.configuration.read',target,kind:'agent',key:'Code'})
    if(!('document' in initial)||!initial.document)throw new Error('Missing Code')
    assert.notEqual(initial.document.readOnly,true)
    const draft=patchChrysConfiguration(patchChrysConfiguration(initial.document.content,'yaml',['model','profile_id'],'sample'),'yaml',['tools','mcp'],[{name:'example',transport:'http',url:'https://example.invalid/mcp'}])
    const first=await run({action:'chrys.configuration.save',target,kind:'agent',key:'Code',content:draft,expectedRevision:initial.document.revision})
    if(!('document' in first)||!first.document?.path)throw new Error('Missing user override')
    const userPath=first.document.path
    await writeFile(userPath,(await readFile(userPath,'utf8'))+'\n# Keep this comment\nmetadata:\n  custom_value: preserved\n')
    const current=await run({action:'chrys.configuration.read',target,kind:'agent',key:'Code'})
    if(!('document' in current)||!current.document)throw new Error('Missing Code')
    await assert.rejects(run({action:'chrys.configuration.save',target,kind:'agent',key:'Code',content:patchChrysConfiguration(current.document.content,'yaml',['instructions'],'Override'),expectedRevision:current.document.revision}),/内置模板/)
    const edited=await run({action:'chrys.configuration.save',target,kind:'agent',key:'Code',content:patchChrysConfiguration(current.document.content,'yaml',['description'],'Updated description'),expectedRevision:current.document.revision})
    assert.ok('saved' in edited&&edited.saved)
    assert.match(await readFile(userPath,'utf8'),/# Keep this comment/)
    assert.match(await readFile(userPath,'utf8'),/custom_value: preserved/)
    await assert.rejects(run({action:'chrys.configuration.save',target,kind:'agent',key:'Code',content:current.document.content,expectedRevision:current.document.revision}),/changed/)
    const program='import sys,json\nfrom pathlib import Path\nfrom dataclasses import asdict\nfrom chrys.service.profiles.agents.registry import AgentProfileRegistry\nr=AgentProfileRegistry();r.load_builtins();r.load_user_profiles(Path(sys.argv[1]));p=r.get("Code");r.enforce_builtin_prompts(p)\nd=asdict(p);print(json.dumps({"model":p.model.profile_id,"mcp":d["tools"]["mcp"],"prompt":p.instructions==r.get_builtin_template("Code").instructions}))'
    const loaded=JSON.parse((await promisify(execFile)(python,['-I','-B','-c',program,join(root,'agents')],{windowsHide:true})).stdout)
    assert.equal(loaded.model,'sample');assert.equal(loaded.mcp[0].name,'example');assert.equal(loaded.prompt,true)
    assert.deepEqual(await readFile(packagePath),packageBytes)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Unavailable native parsing preserves reads and safe writes without bypassing invalid files or cancellation', {
  category: 'unit', reason: 'User-authorized local validation keeps reads and safe writes usable when Python fails; native validation results, stale revisions, deletion references and cancellation remain enforced.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'configuration-read-fallback-'))
  try {
    await Promise.all(['models', 'agents', 'builtins'].map(name => mkdir(join(root, name))))
    const originals = {
      'models/model.yaml': '# Keep\nid: ds-v4.1\nname: Working\nmodel_id: example\napi_key: test-secret\n',
      'models/broken.yaml': 'name: [\n',
      'agents/Review.yaml': 'name: Review\nmodel:\n  profile_id: ds-v4.1\ntools:\n  mcp: []\n',
      'settings.yaml': 'model:\n  profile:\n    active: ds-v4.1\n',
    }
    for (const [path, content] of Object.entries(originals)) await writeFile(join(root, path), content)
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }
    let fail: 'parse' | 'resolve' | undefined = 'parse', attempts = 0, rejectValidModel = false
    const parser: NativeConfigurationParser = {
      async parse(inputs) {
        if (fail === 'parse') { attempts++; throw new NativeConfigurationParserError('Controlled unavailable parser') }
        return inputs.map(input => {
          if (input.path.endsWith('broken.yaml')) return { field: 'YAML' }
          if (rejectValidModel && input.kind === 'model') return { field: 'model_id' }
          const content = input.bytes ? Buffer.from(input.bytes, 'base64').toString('utf8') : input.content
          return { value: loadChrysYaml(content) as Record<string, unknown>, content }
        })
      },
      async resolve() { if (fail === 'resolve') { attempts++; throw new NativeConfigurationParserError('Controlled unavailable selector') }; return 'ds-v4.1' },
    }
    for (const phase of ['parse', 'resolve'] as const) {
      fail = phase
      const before = attempts
      const result = await chrysConfiguration({ action: 'chrys.configuration.list', target, category: 'agent' }, {}, undefined, undefined, source, parser)
      assert.equal(attempts, before + 1)
      if (!('inventory' in result) || !result.inventory) throw new Error('Missing inventory')
      assert.deepEqual(result.inventory.resources.map(row => row.key).sort(), ['Review', 'ds-v4.1'])
      assert.equal(result.inventory.modelDefault?.key, 'ds-v4.1')
      assert.equal(result.inventory.issues?.filter(issue => issue.code === 'parser-unavailable').length, 1)
      assert.ok(result.inventory.issues?.some(issue => issue.path.endsWith('broken.yaml') && issue.code === 'invalid'))
    }
    fail = 'parse'
    await writeFile(join(root, 'agents/Review.yaml'), originals['agents/Review.yaml'])
    for (const [kind, key] of [['model', 'ds-v4.1'], ['agent', 'Review']] as const) {
      const result = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind, key }, {}, undefined, undefined, source, parser)
      if (!('document' in result) || !result.document) throw new Error('Missing document')
      assert.equal(result.document.resource.key, key)
      assert.ok(result.document.issues?.some(issue => issue.code === 'parser-unavailable'))
      assert.equal(result.document.content.includes('test-secret'), false)
      const saved = await chrysConfiguration({ action: 'chrys.configuration.save', target, kind, key, content: result.document.content, expectedRevision: result.document.revision }, {}, undefined, undefined, source, parser)
      assert.ok('saved' in saved && saved.saved)
      assert.ok('document' in saved && saved.document?.saveNotice?.includes('原生复核'))
      if (!('document' in saved) || !saved.document) throw new Error('Missing saved document')
      if (kind === 'model') await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.delete', target, kind, key, expectedRevision: saved.document.revision }, {}, undefined, undefined, source, parser), /至少保留|默认|referenced/)
    }
    const mcp = await chrysConfiguration({ action: 'chrys.configuration.mcp', target }, {}, undefined, undefined, source, parser)
    assert.ok('agents' in mcp && mcp.agents?.some(agent => agent.resource.key === 'Review'))
    assert.ok('issues' in mcp && mcp.issues?.some(issue => issue.code === 'parser-unavailable'))
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.model-default', target, key: 'ds-v4.1', expectedRevision: null }, {}, undefined, undefined, source, parser), /settings changed/)
    const controller = new AbortController(), cancelled = new Error('Read cancelled')
    const cancelling: NativeConfigurationParser = { ...parser, async parse() { controller.abort(cancelled); throw new NativeConfigurationParserError('Process stopped') } }
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.list', target, category: 'model' }, {}, controller.signal, undefined, source, cancelling), error => error === cancelled)
    fail = undefined
    const recovered = await chrysConfiguration({ action: 'chrys.configuration.list', target, category: 'model' }, {}, undefined, undefined, source, parser)
    assert.ok('inventory' in recovered && recovered.inventory?.issues?.every(issue => issue.code !== 'parser-unavailable'))
    assert.ok('inventory' in recovered && recovered.inventory?.issues?.some(issue => issue.path.endsWith('broken.yaml')))
    rejectValidModel = true
    const invalid = await chrysConfiguration({ action: 'chrys.configuration.list', target, category: 'model' }, {}, undefined, undefined, source, parser)
    assert.ok('inventory' in invalid && invalid.inventory?.resources.length === 0)
    assert.ok('inventory' in invalid && invalid.inventory?.issues?.some(issue => issue.field === 'model_id'))
    assert.ok('inventory' in invalid && invalid.inventory?.issues?.every(issue => issue.code !== 'parser-unavailable'))
    for (const [path, content] of Object.entries(originals)) {
      const actual = await readFile(join(root, path), 'utf8')
      if (path.endsWith('broken.yaml')) assert.equal(actual, content)
      else assert.deepEqual(loadChrysYaml(actual), loadChrysYaml(content))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Missing Python and runtime sources still expose selected user files without bypassing instance binding', {
  category: 'unit', reason: 'A real nonexistent executable exercises spawn failure; selected-runtime metadata failure exposes only user sources and the target identity fence still rejects a changed selection.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'configuration-missing-python-'))
  try {
    await Promise.all(['models', 'agents'].map(name => mkdir(join(root, name))))
    await writeFile(join(root, 'entry'), 'fixture entry, never executed')
    await writeFile(join(root, 'models/sample.yaml'), 'id: sample\nname: Sample\nmodel_id: example\n')
    await writeFile(join(root, 'agents/Review.yaml'), 'name: Review\n')
    const target = { entry: join(root, 'entry'), target: join(root, 'entry'), configRoot: root, version: '0.38.0' }
    const paths = { config: { confidence: 'verified' as const, path: root }, python: { confidence: 'verified' as const, path: join(root, 'missing-python.exe') }, pyappRuntime: { confidence: 'verified' as const, path: root } }
    const parser = await installationConfigurationParser({ version: target.version, paths, environment: {} })
    assert.ok(parser)
    const direct = await chrysConfiguration({ action: 'chrys.configuration.list', target, category: 'model' }, {}, undefined, undefined, undefined, parser)
    assert.ok('inventory' in direct && direct.inventory?.resources.some(row => row.key === 'sample'))
    assert.ok('inventory' in direct && direct.inventory?.issues?.some(issue => issue.code === 'parser-unavailable'))
    const readStatus = async () => ({ status: { installed: true, discovery: { state: 'single' as const, selected: target.entry, installations: [{ ...target, environment: {}, paths }] } } })
    const selected = await configureSelectedChrys({ action: 'chrys.configuration.list', target, category: 'agent' }, root, readStatus)
    assert.ok('inventory' in selected && selected.inventory?.resources.some(row => row.key === 'Review'))
    assert.ok('inventory' in selected && selected.inventory?.issues?.some(issue => issue.kind === 'agent' && issue.code === 'read'))
    await assert.rejects(configureSelectedChrys({ action: 'chrys.configuration.list', target: { ...target, version: '0.37.0' }, category: 'agent' }, root, readStatus), /instance or configuration changed/)
    const unknown = await installationConfigurationParser({ version: target.version, paths: {}, environment: {} })
    const unknownRead = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: 'sample' }, {}, undefined, undefined, undefined, unknown)
    assert.ok('document' in unknownRead && unknownRead.document?.issues?.some(issue => issue.code === 'parser-unavailable'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function verifyAgentModelBinding(parser?: NativeConfigurationParser) {
  const root = await mkdtemp(join(tmpdir(), 'agent-model-binding-'))
  try {
    await Promise.all(['models', 'agents', 'builtins'].map(name => mkdir(join(root, name))))
    await writeFile(join(root, 'models/target.yaml'), 'id: target\nname: Target\nmodel_id: example\n')
    await writeFile(join(root, 'models/other.yaml'), 'id: other\nname: Other\nmodel_id: example\n')
    const content = 'name: Review\nmodel:\n  profile_id: " target "\n'
    await writeFile(join(root, 'agents/Review.yaml'), content)
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }
    const read = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: 'Review' }, {}, undefined, undefined, source, parser)
    if (!('document' in read) || !read.document) throw new Error('Missing Agent')
    await chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'agent', key: 'Review', content, expectedRevision: read.document.revision }, {}, undefined, undefined, source, parser)
    assert.equal(await readFile(join(root, 'agents/Review.yaml'), 'utf8'), content)
    const model = await readNativeModel(root, { kind: 'model', key: 'target', name: 'Target' }, await nativeModels(root, parser, true))
    const removal = { action: 'chrys.configuration.delete' as const, target, kind: 'model' as const, key: 'target', expectedRevision: model.revision }
    await assert.rejects(chrysConfiguration(removal, {}, undefined, undefined, source, parser), /referenced by an Agent/)
    assert.ok((await readFile(join(root, 'models/target.yaml'), 'utf8')).includes('id: target'))
    await writeFile(join(root, 'agents/Review.yaml'), 'name: Review\nmodel:\n  profile_id: " "\n')
    await chrysConfiguration(removal, {}, undefined, undefined, source, parser)
    await assert.rejects(readFile(join(root, 'models/target.yaml')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
}

caseTest('Agent model bindings preserve original YAML while using native whitespace semantics for save and deletion', {
  category: 'unit', reason: 'Real temporary profiles exercise the shared save and reference-deletion entry; a referenced model survives until its effective binding is removed.',
}, () => verifyAgentModelBinding())

caseTest('Cancelled configuration parsing and final model publication retain original bytes and clean staged files', {
  category: 'unit', reason: 'Controlled parser barriers cancel before the entry resumes and immediately before the real writer commits; both new and existing destinations remain unchanged.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-cancellation-'))
  try {
    await mkdir(join(root, 'models'))
    const original = 'id: model\nname: Before\nmodel_id: example\n'
    await writeFile(join(root, 'models/model.yaml'), original)
    const resource = { kind: 'model' as const, key: 'model', name: 'Before' }, current = await readNativeModel(root, resource)
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    for (const mode of ['entry', 'list', 'existing-commit', 'new-commit'] as const) {
      const controller = new AbortController(), reason = new Error('Explicit test cancellation')
      let calls = 0
      const parser: NativeConfigurationParser = {
        resolve: async () => undefined,
        async parse(inputs, signal) {
          calls++
          if (calls === (mode === 'entry' || mode === 'list' ? 1 : 3)) {
            if (mode !== 'entry' && mode !== 'list') assert.ok((await readdir(join(root, 'models'))).some(name => name.startsWith('.teams-')))
            controller.abort(reason)
          }
          if (mode === 'entry') assert.equal(signal?.aborted, true)
          return inputs.map(input => { const content = input.bytes ? Buffer.from(input.bytes, 'base64').toString('utf8') : input.content, value = parseModel(content); return { value, content, nameFold: String(value.name).toLowerCase() } })
        },
      }
      const content = patchModel(current.content, 'name', 'After')
      if (mode === 'entry') await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'model', key: 'model', content, expectedRevision: current.revision }, {}, controller.signal, undefined, undefined, parser), error => error instanceof Error && error.cause === reason && (error as NodeJS.ErrnoException).code === configurationNotCommittedCode)
      else if (mode === 'list') await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.list', target, category: 'model' }, {}, controller.signal, undefined, undefined, parser), error => error === reason)
      else if (mode === 'existing-commit') await assert.rejects(saveNativeModel(root, resource, content, current.revision, parser, controller.signal), error => error instanceof Error && error.cause === reason && (error as NodeJS.ErrnoException).code === configurationNotCommittedCode)
      else await assert.rejects(saveNativeModel(root, { kind: 'model', key: 'new', name: 'New' }, 'id: new\nname: New\nmodel_id: example\n', null, parser, controller.signal), error => error instanceof Error && error.cause === reason && (error as NodeJS.ErrnoException).code === configurationNotCommittedCode)
      assert.equal(await readFile(join(root, 'models/model.yaml'), 'utf8'), original)
      assert.deepEqual(await readdir(join(root, 'models')), ['model.yaml'])
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Cancelling one native Agent snapshot does not cancel a concurrent reader of the same sources', {
  category: 'unit', reason: 'A controlled in-flight parser establishes two independent request lifetimes against real shared source files; only completed snapshots may be shared.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-snapshot-cancel-'))
  let markStarted!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve }), released = new Promise<void>(resolve => { release = resolve })
  try {
    await mkdir(join(root, 'agents')); await mkdir(join(root, 'builtins'))
    await writeFile(join(root, 'agents/Review.yaml'), 'name: Review\n')
    let calls = 0
    const parser: NativeConfigurationParser = {
      resolve: async () => undefined,
      async parse(inputs) {
        if (inputs.length && ++calls === 1) { markStarted(); await released }
        return inputs.map(input => ({ content: input.content, value: parseAgentDraft(input.content, 'yaml') }))
      },
    }
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }, controller = new AbortController(), reason = new Error('Cancelled first reader')
    const first = readNativeProfiles(root, source, parser, controller.signal)
    await started
    const second = readNativeProfiles(root, source, parser)
    const checked = Promise.allSettled([first, second])
    controller.abort(reason); release()
    const [cancelled, completed] = await checked
    assert.equal(cancelled.status, 'rejected')
    if (cancelled.status === 'rejected') assert.equal(cancelled.reason, reason)
    assert.equal(completed.status, 'fulfilled')
    if (completed.status === 'fulfilled') assert.equal(completed.value[0].resource.key, 'Review')
  } finally { release(); await rm(root, { recursive: true, force: true }) }
})

caseTest('The configuration deadline cancels native parsing without returning a partial inventory', {
  category: 'unit', reason: 'The controlled operation timer fires while parsing is in flight; the parser receives cancellation and the caller receives the deadline error instead of a successful partial result.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'configuration-deadline-')), expire = holdTimeout(t, 60_000)
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  try {
    await mkdir(join(root, 'models'))
    await writeFile(join(root, 'models/model.yaml'), 'id: model\nname: Model\n')
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    let cancelled = false
    const parser: NativeConfigurationParser = {
      resolve: async () => undefined,
      async parse(_inputs, signal) {
        assert.ok(signal)
        return new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => { cancelled = true; reject(signal!.reason) }, { once: true })
          markStarted()
        })
      },
    }
    const pending = chrysConfiguration({ action: 'chrys.configuration.list', category: 'model', target }, {}, undefined, undefined, undefined, parser)
    const rejected = assert.rejects(pending, /配置操作超时/)
    await started
    await expire()
    await rejected
    assert.equal(cancelled, true)
  } finally { expire.releaseAll(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Installed iCode 0.29 Python file APIs load models created and edited by Teams with native Agent bindings and defaults', {
  category: 'harness', reason: 'A pinned legacy Python runtime loads only temporary files through its own versioned loaders; no personal configuration or live provider is used.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-native-029-'))
  try {
    const python = await nativeConfigurationPython('0.29.0', process.env.ICODE_TEST_LEGACY_CONFIG_PYTHON)
    await mkdir(join(root, 'agents'))
    const resource = { kind: 'model' as const, key: 'ds-v4.1', name: 'Legacy Review' }
    const saved = await saveNativeModel(root, resource, 'id: ds-v4.1\nname: Legacy Review\nmodel_id: example-v1\napi_key: fake-review-key\n', null)
    await writeFile(join(root, 'agents/Review.yaml'), 'name: Review\nmodel:\n  profile_id: " ds-v4.1 "\n')
    const readNative = async () => {
      const result = await promisify(execFile)(python, ['-I', '-B', '-c', `import sys,json,yaml
from pathlib import Path
from importlib.metadata import version
from chrys.service.profiles.models.loader import load_profile_from_yaml
from chrys.service.profiles.agents.loader import load_profile_from_yaml as load_agent
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.resolver import resolve_profile_selector
from chrys.service.profiles.models.schema import is_model_profile_selectable
assert version('chrys')=='0.29.0'
root=Path(sys.argv[1]); model=load_profile_from_yaml(root/'models/ds-v4.1.yaml')
registry=ModelProfileRegistry(); registry.load_all(root/'models')
settings=root/'settings.yaml'; selector=yaml.safe_load(settings.read_text(encoding='utf-8'))['model']['profile']['active'] if settings.exists() else ''
default=resolve_profile_selector(registry,selector)
print(json.dumps({'id':model.id,'modelId':model.model_id,'name':model.name,'selectable':is_model_profile_selectable(model),'credentialPreserved':model.api_key=='fake-review-key','binding':load_agent(root/'agents/Review.yaml').model.profile_id,'default':default.id if default else None}))`, root], { windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024 })
      return JSON.parse(result.stdout)
    }
    assert.deepEqual(await readNative(), { id: 'ds-v4.1', modelId: 'example-v1', name: 'Legacy Review', selectable: true, credentialPreserved: true, binding: 'ds-v4.1', default: null })
    await saveNativeModel(root, resource, patchModel(patchModel(saved.content, 'name', 'Updated'), 'model_id', 'example-v2'), saved.revision)
    await setModelDefault(root, resource.key, null)
    assert.deepEqual(await readNative(), { id: 'ds-v4.1', modelId: 'example-v2', name: 'Updated', selectable: true, credentialPreserved: true, binding: 'ds-v4.1', default: 'ds-v4.1' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Native configuration scalar types match PyYAML SafeLoader', { category: 'unit', reason: 'Golden scalar cases from the upstream PyYAML loader cover ambiguous IDs, names, booleans and numeric settings without coercing invalid identity types into strings.' }, () => {
  for (const value of ['123456789e12', '012345678909', '0o12', 'y', 'Y', 'n', 'N', '-.5', '0:12', '1.2e3']) assert.deepEqual(loadChrysYaml(`value: ${value}`), { value })
  for (const [source, value] of [['123', 123], ['012', 10], ['1:12', 72], ['1.2e+3', 1200], ['.5', 0.5], ['off', false], ['yes', true], ['null', null]] as const) assert.deepEqual(loadChrysYaml(`value: ${source}`), { value })
  assert.deepEqual(loadChrysYaml('id: &id 123456789e12\nname: *id'), { id: '123456789e12', name: '123456789e12' })
  assert.throws(() => parseModel('id: sample\nname: ['), /格式无效/)
  assert.equal(parseModel('id: sample\nid: other\nname: Sample').id, 'other')
  const draft = 'name: Review\nmodel:\n  profile_id: 123456789e12\nsub_agent_only: off\n'
  const updated = parseChrysConfiguration(patchChrysConfiguration(draft, 'yaml', ['description'], 'Changed'), 'yaml')
  assert.deepEqual(updated.model, { profile_id: '123456789e12' })
  assert.equal(updated.sub_agent_only, false)
})

caseTest('Native PyYAML model identities survive inventory, defaults, Agent bindings and edits', { category: 'unit', reason: 'Temporary files reproduce iCode 0.38 PyYAML output for generated IDs that YAML 1.2 interprets as numbers; the production configuration reader and writers must preserve their exact identity and secrets.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-model-yaml-'))
  try {
    await mkdir(join(root, 'models')); await mkdir(join(root, 'agents')); await mkdir(join(root, 'builtins'))
    const nativeSource = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    for (const id of ['123456789e12', '012345678909']) {
      const source = `# Keep\nid: ${id}\nname: 1e3\nmodel_id: example\napi_key: stored-secret\nstream: off\n`
      const modelPath = join(root, 'models', `${id}.yaml`)
      await writeFile(modelPath, source)
      await writeFile(join(root, 'agents', 'Code.yaml'), `name: Code\nmodel:\n  profile_id: ${id}\n`)
      await writeFile(join(root, 'settings.yaml'), `# Settings\nmodel:\n  profile:\n    active: ${id}\nunknown: keep\n`)
      for (const category of ['agent', 'model'] as const) {
        const result = await chrysConfiguration({ action: 'chrys.configuration.list', category, target }, {}, undefined, undefined, nativeSource)
        assert.ok('inventory' in result && result.inventory)
        if (!('inventory' in result) || !result.inventory) throw new Error('Missing inventory')
        assert.ok(result.inventory.resources.some(item => item.kind === 'model' && item.key === id && item.name === '1e3'))
        assert.equal(result.inventory.modelDefault?.key, id)
      }
      const resource = { kind: 'model' as const, key: id, name: '1e3' }
      const doc = await readNativeModel(root, resource)
      assert.equal(parseModel(doc.content).id, id)
      assert.equal(parseModel(doc.content).name, '1e3')
      assert.equal(parseModel(doc.content).stream, false)
      assert.equal(doc.content.includes('stored-secret'), false)
      await assert.rejects(saveNativeModel(root, resource, patchModel(doc.content, 'id', null), doc.revision), /identity/)
      const saved = await saveNativeModel(root, resource, patchModel(doc.content, 'name', 'Changed'), doc.revision)
      assert.equal(parseModel(saved.content).id, id)
      const bytes = await readFile(modelPath, 'utf8')
      assert.ok(bytes.includes(`id: ${id}\n`))
      assert.ok(bytes.includes('# Keep'))
      assert.equal(parseModel(bytes).api_key, 'stored-secret')
      const defaults = await readModelDefault(root)
      assert.equal((await setModelDefault(root, id, defaults.revision)).key, id)
      assert.ok((await readFile(join(root, 'settings.yaml'), 'utf8')).includes('unknown: keep'))
      const agent = await chrysConfiguration({ action: 'chrys.configuration.read', kind: 'agent', key: 'Code', target }, {}, undefined, undefined, nativeSource)
      if (!('document' in agent) || !agent.document) throw new Error('Missing Agent')
      assert.deepEqual(parseAgentDraft(agent.document.content, 'yaml').model, { profile_id: id })
      await chrysConfiguration({ action: 'chrys.configuration.save', kind: 'agent', key: 'Code', target, expectedRevision: agent.document.revision, content: updateAgentDraft(agent.document.content, 'yaml', 'sub_agent_only', true) }, {}, undefined, undefined, nativeSource)
      assert.deepEqual(parseAgentDraft(await readFile(join(root, 'agents', 'Code.yaml'), 'utf8'), 'yaml').model, { profile_id: id })
      await assert.rejects(saveNativeModel(root, resource, doc.content, doc.revision), /changed/)
      await rm(modelPath)
    }
    for (const value of ['123', 'true', 'null', '[sample]', '{id: sample}', '!!float 1.0']) {
      await writeFile(join(root, 'models', 'invalid.yaml'), `id: ${value}\nname: Sample\n`)
      await assert.rejects(readNativeModel(root, { kind: 'model', key: 'invalid', name: 'Sample' }), /invalid\.yaml 的 id 必须是非空字符串/)
    }
    for (const field of ['', 'name: 123', 'name: null', 'name: ""']) {
      await writeFile(join(root, 'models', 'invalid.yaml'), `id: invalid\n${field}\napi_key: private-value\n`)
      await assert.rejects(readNativeModel(root, { kind: 'model', key: 'invalid', name: 'Sample' }), { message: '模型配置 invalid.yaml 的 name 必须是非空字符串' })
    }
    await writeFile(join(root, 'models', 'invalid.yaml'), 'id: ../escape\nname: Sample\n')
    assert.equal((await readNativeModel(root, { kind: 'model', key: '../escape', name: 'Sample' })).resource.key, '../escape')
    await assert.rejects(saveNativeModel(root, { kind: 'model', key: '../new', name: 'New' }, 'id: ../new\nname: New\nmodel_id: example\n', null), /文件名不安全/)
    assert.deepEqual(parseModel('id: "123"\nname: "123"\n'), { id: '123', name: '123' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Native model edits preserve YAML, comments and masked secrets with conflict and identity guards', { category: 'unit', reason: 'Temporary native files exercise credential-safe read/edit/save and concurrent edits without touching personal profiles.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-model-editor-'))
  try {
    await mkdir(join(root, 'models'))
    const source = '# Keep header\nid: sample\nname: Sample # Keep inline\nmodel_id: example\napi_key: stored-secret\nhttp_headers: \'{"Authorization":"Bearer private","X-Client":"teams"}\'\nchat_options: \'{"temperature":0.2,"extra_body":{"private_key":"option-secret","keep":[1,true]}}\'\nunknown: keep\n'
    await writeFile(join(root, 'models/sample.yaml'), source)
    const resource = { kind: 'model' as const, key: 'sample', name: 'Sample' }
    const doc = await readNativeModel(root, resource)
    assert.equal(doc.format, 'yaml')
    assert.equal(doc.content.includes('stored-secret'), false)
    assert.equal(doc.content.includes('Bearer private'), false)
    assert.equal(doc.content.includes('option-secret'), false)
    assert.ok(doc.content.includes('# Keep header'))
    const draft = patchModel(doc.content, 'name', 'Changed')
    const saved = await saveNativeModel(root, resource, draft, doc.revision)
    const after = await readFile(join(root, 'models/sample.yaml'), 'utf8')
    assert.equal(parseModel(after).api_key, 'stored-secret')
    assert.equal(JSON.parse(parseModel(after).http_headers as string).Authorization, 'Bearer private')
    assert.equal(JSON.parse(parseModel(after).chat_options as string).extra_body.private_key, 'option-secret')
    assert.ok(after.includes('# Keep inline'))
    assert.equal(parseModel(after).unknown, 'keep')
    await assert.rejects(saveNativeModel(root, resource, draft, doc.revision), /changed/)
    await assert.rejects(saveNativeModel(root, resource, patchModel(saved.content, 'id', 'other'), saved.revision), /identity/)
    await assert.rejects(saveNativeModel(root, { ...resource, key: 'copy' }, patchModel(saved.content, 'id', 'copy'), null), /遮蔽/)
    await writeFile(join(root, 'models/sample.yaml'), after.replace('stored-secret', 'external-secret'))
    await assert.rejects(saveNativeModel(root, resource, saved.content, saved.revision), /changed/)
    assert.equal(modelDiff(source, draft).includes('stored-secret'), false)
    assert.equal(modelDiff(source, draft + '\nmalformed: [').includes('private'), false)
    await writeFile(join(root, 'models/different-filename.yaml'), 'id: second\nname: Second\nmodel_id: example\n')
    const second = { kind: 'model' as const, key: 'second', name: 'Second' }
    const secondDoc = await readNativeModel(root, second)
    await assert.rejects(deleteNativeModel(root, second, '0'.repeat(64)), /changed/)
    await deleteNativeModel(root, second, secondDoc.revision)
    await assert.rejects(readFile(join(root, 'models/different-filename.yaml')), { code: 'ENOENT' })
    assert.ok((await readFile(join(root, 'models/sample.yaml'), 'utf8')).includes('external-secret'))
    const only = await readNativeModel(root, resource)
    await assert.rejects(deleteNativeModel(root, resource, only.revision), /至少保留/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode model validation covers transport, token budgets, protected options and JSON types', { category: 'unit', reason: 'The native model contract rejects fields that iCode would ignore or fail at execution while retaining valid structured options.' }, () => {
  const profile = { id: 'sample', name: 'Sample', model_id: 'example', http_headers: '{"X-Client":"teams"}', chat_options: '{"temperature":0.2,"store":true,"extra_body":{"keep":[1,true]}}' }
  validateModel(profile)
  validateModel({ ...profile, stream: null })
  validateModel({ ...profile, thinking_block_binding: false, stream_requires_finish_reason: true, auto_interleaved_thinking: false })
  assert.throws(() => validateModel({ ...profile, thinking_block_binding: 'unknown' }), /思考块/)
  for (const patch of [{ max_context_tokens: 99 }, { max_output_tokens: 200000 }, { http_connect_timeout: -1 }, { http_max_retries: 1.2 }, { stream: 'true' }, { base_url: 'file:///tmp/private' }, { api_key: '汉字' }, { http_headers: '{"Chrys-Session-Id":"x"}' }, { chat_options: '{"messages":[]}' }, { chat_options: '{"extra_body":{"max_tokens":10}}' }, { chat_options: '{"temperature":3}' }, { chat_options: '{"extra_headers":{"X-Session-ID":"x"}}' }]) assert.throws(() => validateModel({ ...profile, ...patch }))
  assert.throws(() => validateModel(profile, [{ key: 'other', name: 'SAMPLE' }]), /重复/)
  assert.equal(parseModel(patchModel('name: Sample\nmodel_id: example\n# keep\n', 'stream', true)).stream, true)
  assert.throws(() => patchModel('{broken', 'stream', true), /格式/)
  const masked = patchModel('api_key: "secret # inside" # outside\nname: Sample\n', 'api_key', '***')
  assert.equal(masked.includes('inside'), false)
  assert.ok(masked.includes('# outside'))
  assert.equal(maskModel({ api_key: '{{SECRET_KEY}}' }).api_key, '{{SECRET_KEY}}')
  const bom = patchModel('\uFEFFapi_key: secret-value\nname: Sample\n', 'api_key', '***')
  assert.equal(bom.startsWith('\uFEFF'), true)
  assert.equal(bom.includes('secret-value'), false)
})

caseTest('User default model selection preserves unrelated settings and rejects stale settings', { category: 'unit', reason: 'A real user-settings YAML fixture checks only the durable model pointer is changed and unknown settings are preserved.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-model-default-'))
  try {
    await mkdir(join(root, 'models'))
    await writeFile(join(root, 'models/sample.yaml'), 'name: Sample\nmodel_id: example\n')
    await writeFile(join(root, 'settings.yaml'), '# Header\nschema_version: 1\nmodel:\n  profile:\n    active: Sample # Remember\n  role:\n    approval_judge: other\nunknown: true\n')
    const before = await readModelDefault(root)
    assert.equal(before.key, 'sample')
    const changed = await setModelDefault(root, 'sample', before.revision)
    assert.equal(changed.selector, 'sample')
    const content = await readFile(join(root, 'settings.yaml'), 'utf8')
    assert.ok(content.includes('# Header'))
    assert.ok(content.includes('# Remember'))
    assert.ok(content.includes('approval_judge: other'))
    assert.ok(content.includes('unknown: true'))
    await assert.rejects(setModelDefault(root, 'sample', before.revision), /changed/)
    assert.equal(checkedCommand({ action: 'chrys.configuration.model-default', target: { entry: '/chrys', target: '/chrys', configRoot: root, version: '1' }, key: 'sample', expectedRevision: changed.revision }).action, 'chrys.configuration.model-default')
    assert.equal(checkedCommand({ action: 'chrys.configuration.model-default', target: { entry: '/chrys', target: '/chrys', configRoot: root, version: '1' }, key: 'ds-v4.1', expectedRevision: null }).action, 'chrys.configuration.model-default')
    assert.throws(() => checkedCommand({ action: 'chrys.configuration.model-default', target: { entry: '/chrys', target: '/chrys', configRoot: root, version: '1' }, key: '\0', expectedRevision: null }))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('A malformed model file does not hide valid models or prevent their safe edits', { category: 'unit', reason: 'Real mixed files drive the production inventory, targeted issues, source-bound writes, duplicate precedence and path guards.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-model-partial-'))
  try {
    await mkdir(join(root, 'models')); await mkdir(join(root, 'agents')); await mkdir(join(root, 'builtins'))
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), version: '0.31.0', configRoot: root }
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }
    await writeFile(join(root, 'agents/Review.yaml'), 'name: Review\nmodel:\n  profile_id: ds-v4.1\n')
    await writeFile(join(root, 'models/arbitrary.yaml'), '# Keep\nid: ds-v4.1\nname: DeepSeek\nmodel_id: example\napi_key: private-value\n')
    await writeFile(join(root, 'models/broken.yaml'), 'id: broken\nname: [\napi_key: private-value\n')
    await writeFile(join(root, 'models/.hidden.yml'), 'id: hidden\nname: null\n')
    for (const category of ['model', 'agent'] as const) {
      const result = await chrysConfiguration({ action: 'chrys.configuration.list', category, target }, {}, undefined, undefined, source)
      if (!('inventory' in result) || !result.inventory) throw new Error('Missing inventory')
      assert.ok(result.inventory.resources.some(item => item.kind === 'model' && item.key === 'ds-v4.1'))
      assert.equal(result.inventory.issues?.length, 2)
      assert.equal(JSON.stringify(result.inventory).includes('private-value'), false)
      if (category === 'agent') assert.ok(result.inventory.resources.some(item => item.key === 'Review'))
    }
    const resource = { kind: 'model' as const, key: 'ds-v4.1', name: 'DeepSeek' }
    const doc = await readNativeModel(root, resource, await nativeModels(root, undefined, true))
    const saved = await saveNativeModel(root, resource, patchModel(doc.content, 'name', 'Renamed'), doc.revision)
    assert.equal(saved.path, join(root, 'models/arbitrary.yaml'))
    assert.equal(parseModel(await readFile(saved.path!, 'utf8')).api_key, 'private-value')
    await assert.rejects(readFile(join(root, 'models/ds-v4.1.yaml')), { code: 'ENOENT' })
    await writeFile(join(root, 'models/duplicate.yml'), 'id: ds-v4.1\nname: Last\nmodel_id: example\n')
    const conflicted = await nativeModels(root, undefined, true)
    assert.equal(conflicted.find(row => row.profile.id === 'ds-v4.1')?.profile.name, 'Last')
    assert.equal(conflicted.find(row => row.profile.id === 'ds-v4.1')?.readOnly, true)
    await assert.rejects(saveNativeModel(root, resource, saved.content, saved.revision), /冲突/)
    await assert.rejects(deleteNativeModel(root, resource, saved.revision), /冲突/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Selected iCode 0.38 native parsers agree on models, selectors and per-file issues', { category: 'harness', reason: 'The pinned native Python fixture runs the installed iCode 0.38 pure parsers against temporary user files, without touching personal configuration or starting ACP, providers or hooks.', timeout: 120_000 }, async () => {
  const python = await nativeConfigurationPython('0.38.0', process.env.ICODE_TEST_NATIVE_CONFIG_PYTHON)
  const prefix = dirname(dirname(python))
  const parser = await installationConfigurationParser({ version: '0.38.0', paths: { python: { path: python, confidence: 'verified' }, pyappRuntime: { path: prefix, confidence: 'verified' } }, environment: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string,string] => entry[1] !== undefined)) })
  assert.ok(parser)
  if (!parser) throw new Error('Missing native parser')
  await verifyAgentModelBinding(parser)
  const cancellation = new AbortController(), cancellationReason = new Error('Native parser cancelled')
  const parsing = parser.parse([{ path: 'cancel.yaml', kind: 'model', content: 'id: cancel\nname: Cancel\nmodel_id: example\n' }], cancellation.signal)
  cancellation.abort(cancellationReason)
  await assert.rejects(parsing, error => error === cancellationReason)
  await assert.rejects(parser.resolve('sample', [], cancellation.signal), error => error === cancellationReason)
  assert.equal(await parser.resolve('STRASSE', [{ id: 'ds-v4.1', name: 'Stra\u00dfe' }]), 'ds-v4.1')
  assert.equal(await parser.resolve('same', [{ id: 'a', name: 'same' }, { id: 'b', name: 'same' }]), undefined)
  const root = await mkdtemp(join(tmpdir(), 'teams-native-model-'))
  try {
    await mkdir(join(root, 'models')); await mkdir(join(root, 'agents')); await mkdir(join(root, 'builtins'))
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }
    const target = { entry: join(root, 'unused'), target: join(root, 'unused'), configRoot: root, version: '0.38.0' }
    await writeFile(join(root, 'models/custom.yaml'), '# Keep\nid: ds-v4.1\nname: Stra\u00dfe\nmodel_id: example\napi_key: private-value\n')
    await writeFile(join(root, 'models/exponent.yaml'), 'id: 123456789e12\nname: 1e3\nmodel_id: example\n')
    await writeFile(join(root, 'models/broken.yaml'), 'id: broken\nname: null\napi_key: private-value\n')
    await writeFile(join(root, 'agents/Review.yaml'), 'name: Review\nmodel:\n  profile_id: ds-v4.1\n')
    await writeFile(join(root, 'agents/broken.yaml'), 'name: Broken\nmodel:\n  profile_id: [invalid]\n')
    await writeFile(join(root, 'settings.yaml'), 'model:\n  profile:\n    active: STRASSE\n')
    const result = await chrysConfiguration({ action: 'chrys.configuration.list', category: 'agent', target }, {}, undefined, undefined, source, parser)
    if (!('inventory' in result) || !result.inventory) throw new Error('Missing inventory')
    assert.deepEqual(result.inventory.resources.map(row => row.key).sort(), ['123456789e12', 'Review', 'ds-v4.1'])
    assert.equal(result.inventory.modelDefault?.key, 'ds-v4.1')
    assert.equal(result.inventory.issues?.length, 2)
    assert.equal(JSON.stringify(result.inventory).includes('private-value'), false)
    const nativeEntry = join(prefix, process.platform === 'win32' ? 'Scripts/icode.exe' : 'bin/icode')
    const nativeTarget = { ...target, entry: nativeEntry, target: nativeEntry }
    const selected = await configureSelectedChrys({ action: 'chrys.configuration.list', category: 'agent', target: nativeTarget }, root, async () => ({ status: { installed: true, discovery: { state: 'single', selected: nativeEntry, installations: [{ entry: nativeEntry, target: nativeEntry, version: '0.38.0', environment: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string,string] => entry[1] !== undefined)), paths: { config: { confidence: 'verified', path: root }, python: { confidence: 'verified', path: python }, pyappRuntime: { confidence: 'verified', path: prefix } } }] } } }))
    assert.ok('inventory' in selected && selected.inventory?.resources.some(row => row.key === 'ds-v4.1'))
    assert.ok('inventory' in selected && selected.inventory?.issues?.some(issue => issue.path.endsWith('broken.yaml')))
    const resource = { kind: 'model' as const, key: 'ds-v4.1', name: 'Stra\u00dfe' }
    const doc = await readNativeModel(root, resource, await nativeModels(root, parser, true))
    const saved = await saveNativeModel(root, resource, patchModel(doc.content, 'name', 'Updated'), doc.revision, parser)
    assert.ok((await readFile(join(root, 'models/custom.yaml'), 'utf8')).includes('private-value'))
    assert.equal(saved.resource.key, 'ds-v4.1')
    await setModelDefault(root, 'ds-v4.1', result.inventory.modelDefault!.revision, parser)
    await assert.rejects(saveNativeModel(root, resource, doc.content, doc.revision, parser), /changed/)
    await writeFile(join(root, 'models/unicode.yaml'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('id: unicode\nname: Unicode\nmodel_id: example\n', 'utf16le')]))
    await writeFile(join(root, 'models/special.yaml'), 'id: special\nname: Special\nmodel_id: example\nextra: 2026-11-30\n')
    await writeFile(join(root, 'models/large.yaml'), 'id: large\nname: Large\nmodel_id: example\napi_key: private-value\nextra: 12345678901234567890\n')
    await writeFile(join(root, 'models/coerced.yaml'), 'id: coerced\nname: Coerced\nmodel_id: example\nstream: "false"\nhttp_max_retries: "2"\n')
    await writeFile(join(root, 'models/bom.yaml'), '\uFEFFapi_key: private-value\nid: bom\nname: BOM\nmodel_id: example\n')
    const scan = await nativeModels(root, parser, true)
    assert.equal(scan.find(row => row.profile.id === 'unicode')?.readOnly, true)
    assert.equal(scan.find(row => row.profile.id === 'special')?.readOnly, false)
    const special = await readNativeModel(root, { kind: 'model', key: 'special', name: 'Special' }, scan)
    await saveNativeModel(root, special.resource, patchModel(special.content, 'name', 'Special updated'), special.revision, parser)
    assert.match(await readFile(join(root, 'models/special.yaml'), 'utf8'), /extra: 2026-11-30/)
    const large = await readNativeModel(root, { kind: 'model', key: 'large', name: 'Large' }, scan)
    assert.equal(large.readOnly, true)
    assert.equal(large.content.includes('private-value'), false)
    assert.equal(large.resource.key, 'large')
    const coerced = await readNativeModel(root, { kind: 'model', key: 'coerced', name: 'Coerced' }, scan)
    assert.equal(coerced.model?.effective.stream, false)
    assert.equal(coerced.model?.effective.http_max_retries, 2)
    const bom = await readNativeModel(root, { kind: 'model', key: 'bom', name: 'BOM' }, scan)
    assert.equal(bom.content.startsWith('\uFEFF'), true)
    assert.equal(bom.content.includes('private-value'), false)
    const unicode = await readNativeModel(root, { kind: 'model', key: 'unicode', name: 'Unicode' }, scan)
    await assert.rejects(saveNativeModel(root, unicode.resource, unicode.content, unicode.revision, parser), /只读/)
    const invalidRuntime = await installationConfigurationParser({ version: '0.38.0', paths: { python: { path: process.execPath, confidence: 'verified' }, pyappRuntime: { path: prefix, confidence: 'verified' } }, environment: {} })
    await assert.rejects(invalidRuntime!.parse([{ path: 'test.yaml', content: 'id: sample\nname: Sample', kind: 'model' }]), /原生配置解析失败/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function modelSharingFixture(root: string) {
  const local = localResourceLibrary(join(root, 'consumer-library')), store = configurationResourceStore(join(root, 'consumer-library'))
  await local.initialize()
  const nativeRoot = join(root, 'native'), python = await nativeConfigurationPython('0.38.0', process.env.ICODE_TEST_NATIVE_CONFIG_PYTHON)
  for (const directory of ['models', 'agents', 'builtins']) await mkdir(join(nativeRoot, directory), { recursive: true })
  const parser = await installationConfigurationParser({ version: '0.38.0', paths: { python: { path: python, confidence: 'verified' }, pyappRuntime: { path: dirname(dirname(python)), confidence: 'verified' } }, environment: {} })
  assert.ok(parser)
  const target = { entry: join(root, 'icode'), target: join(root, 'icode'), configRoot: nativeRoot, version: '0.38.0' }
  const owner = { adapterId: 'chrys', instanceId: 'isolated-model-consumer', environment: 'local' as const }, targetKey = JSON.stringify([owner.adapterId, owner.instanceId])
  const item: SessionInstance = { owner, name: 'Isolated iCode', installation: { id: owner.instanceId, kind: 'cli', ...target, checkedAt: new Date().toISOString(), status: 'installed' } }
  const port = () => chrysConfigurationPort(target, async <T>(command: Record<string, unknown>) => await chrysConfiguration(command as Parameters<typeof chrysConfiguration>[0], {}, undefined, undefined, { builtinDirectory: join(nativeRoot, 'builtins'), protectedPrompts: false }, parser) as T)
  const call: CallClientPlugin = async () => { throw new Error('Unexpected external plugin call') }
  const application = resourceApplication({
    dataDir: join(root, 'consumer-library'), catalog: store, serialize: run => run(),
    skillIdentity: async () => { throw new Error('A model must not use Skill installation') },
    mcpReferences: {
      target: async () => { throw new Error('A model must not resolve MCP references') },
      invoke: async () => { throw new Error('A model must not inspect MCP connections') },
    },
    adapters: async () => [{ id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', actions: ['configuration.application'] }],
    instances: async () => [item], selected: async (_call, selected) => JSON.stringify(selected) === JSON.stringify(owner) ? item : undefined,
    gate: () => undefined, describe: async () => ({ toolType: 'icode', target: target.entry, categories: ['model'], hasDefinition: true }), port: async () => port(), invalidate() {},
  })
  const apply = async (resourceId: string, key: string, extra: Record<string, unknown> = {}) => application.apply({ action: 'resource.apply', resourceId, owner, category: 'model', credentials: { MODEL_API_KEY: key }, parameters: {}, expectedRevision: (await store.read()).revision, ...extra }, call)
  return { local, store, nativeRoot, python, application, apply, call, targetKey }
}

function modelPublication(bundle: ResourcePackage, id: string = randomUUID(), versions: PublishedResource['versions'] = []): PublishedResource {
  const raw = JSON.stringify(bundle)
  return { id, owner: { kind: 'personal', subject: 'isolated-publisher' }, visibility: { kind: 'public' }, name: bundle.definition.name, category: 'model', toolType: 'icode', status: 'published', createdAt: new Date().toISOString(), versions: [...versions, { version: `1.0.${versions.length}`, sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw), credentialRefs: ['MODEL_API_KEY'], createdAt: new Date().toISOString() }] }
}

for (const format of ['yaml', 'json'] as const) caseTest(`shared ${format} model acquisition and application sends only consumer credentials through the real iCode client`, {
  category: 'harness', reason: 'Independent file-backed libraries and production application code feed the pinned native loader and provider client. A loopback server proves actual HTTP routing, model ID, output budget and consumer authentication; it does not claim live provider availability.', timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-share-request-')), requests: Array<{ url: string; authorization?: string; body: Record<string, unknown> }> = [], answer = randomUUID()
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
    requests.push({ url: request.url!, authorization: request.headers.authorization, body })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ id: 'local-response', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }))
  })
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing loopback endpoint')
    const f = await modelSharingFixture(root), source = configurationResourceStore(join(root, 'source-library'))
    const profile = { id: 'shared-model', name: 'Shared model', provider: 'openai', model_id: 'consumer-request-model', base_url: `http://127.0.0.1:${address.port}/v1`, api_key: 'source-only-test-secret', max_context_tokens: 65536, max_output_tokens: 4096, stream: false, http_max_retries: 0, metadata: { note: 'private-source-note' }, verify_ssl: false, bypass_proxy: true, http_headers: '{"Authorization":"source-header-secret"}', chat_options: '{"reasoning_effort":"high"}' }
    const content = format === 'json' ? JSON.stringify(profile) : Object.entries(profile).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')
    const before = await source.save({ category: 'model', name: profile.name, toolType: 'icode', payload: { kind: 'native', format, content } }, null)
    const bundle = await preparePackage(before.resources[0]!), publication = modelPublication(bundle)
    assert.equal(JSON.stringify(bundle).includes('source-only-test-secret'), false)
    assert.equal(JSON.stringify(bundle).includes('private-source-note'), false)
    const obtained = await f.local.obtain(publication, bundle, '1.0.0'), receiverKey = 'receiver-only-test-secret'
    await assert.rejects(f.application.apply({ action: 'resource.apply', resourceId: obtained.localId, owner: { adapterId: 'chrys', instanceId: 'isolated-model-consumer', environment: 'local' }, category: 'model', credentials: {}, parameters: {}, expectedRevision: (await f.store.read()).revision }, f.call), /缺少凭据/)
    assert.deepEqual(await readdir(join(f.nativeRoot, 'models')), [], 'missing credentials must not create a native model')
    const result = await f.apply(obtained.localId, receiverKey)
    assert.equal(result.nativeId, profile.id)
    const receivedProfile = parseModel(await readFile(join(f.nativeRoot, 'models/shared-model.yaml'), 'utf8'))
    for (const field of ['verify_ssl', 'bypass_proxy', 'http_headers', 'chat_options']) assert.equal(Object.hasOwn(receivedProfile, field), false, 'new targets use native defaults for ' + field)
    const program = `import asyncio,json,sys
from pathlib import Path
from chrys.service.profiles.models.loader import load_profile_from_yaml
from chrys.service.profiles.models.schema import is_model_profile_selectable
from chrys.service.profiles.models.options import effective_chat_options
from chrys.service.llm.clients import create_client
from chrys.kernel import Message
async def main():
 p=load_profile_from_yaml(Path(sys.argv[1])); assert is_model_profile_selectable(p)
 client=await create_client(p,session_id='isolated-model-probe',session_dir=Path(sys.argv[2]))
 try:
  reply=await client.get_response([Message('user',['local transport contract probe'])],stream=p.stream,options=effective_chat_options(p))
  print(json.dumps({'text':reply.text,'id':p.id,'modelId':p.model_id,'maxContext':p.max_context_tokens}))
 finally: await client.aclose()
asyncio.run(main())`
    const native = JSON.parse((await promisify(execFile)(f.python, ['-I', '-B', '-c', program, join(f.nativeRoot, 'models/shared-model.yaml'), join(root, 'native-session')], { windowsHide: true, env: { ...process.env, NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1' }, timeout: 30_000, maxBuffer: 1024 * 1024 })).stdout)
    assert.deepEqual(native, { text: answer, id: profile.id, modelId: profile.model_id, maxContext: 65536 })
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.url, '/v1/chat/completions')
    assert.equal(requests[0]!.authorization, 'Bearer ' + receiverKey)
    assert.equal(requests[0]!.body.model, profile.model_id)
    assert.equal(requests[0]!.body.max_completion_tokens, 4096)
    assert.equal(Object.hasOwn(requests[0]!.body, 'max_tokens'), false, 'the pinned OpenAI client uses the current wire field')
    assert.equal(Object.hasOwn(requests[0]!.body, 'reasoning_effort'), false)
    const inventory = await f.local.readInventory()
    assert.equal(inventory.catalog.applications.length, 1)
    assert.equal(inventory.catalog.applications[0]!.created, true)
    assert.equal(JSON.stringify(inventory).includes(receiverKey), false)
    assert.deepEqual(await source.read(), before)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
})

for (const format of ['yaml', 'json'] as const) caseTest(`shared model version synchronization preserves existing ${format} target annotations and one application relationship`, {
  category: 'harness', reason: 'Real acquisition, overwrite confirmation, native writes, source-version freshness and re-binding are exercised together. Both versions preserve unrelated files, target extensions and comments; destination secrets never enter resource templates.', timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-share-sync-'))
  try {
    const f = await modelSharingFixture(root), source = configurationResourceStore(join(root, 'source-library')), path = join(f.nativeRoot, 'models/shared-model.yaml')
    const destinationSettings = { verify_ssl: false, bypass_proxy: true, http_headers: '{"Authorization":"Bearer target-header-secret","X-Target":"target-setting"}', chat_options: '{"reasoning_effort":"low"}' }
    const originalProfile = { id: 'shared-model', name: 'Existing model', provider: 'openai', model_id: 'old', api_key: 'old-target-secret', metadata: { owner: 'target-owned' }, target_extension: { keep: true }, ...destinationSettings }
    const original = format === 'json' ? JSON.stringify(originalProfile, null, 2) : '# target comment\n' + Object.entries(originalProfile).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')
    await writeFile(path, original)
    const unrelated = join(f.nativeRoot, 'models/unrelated.yaml'), unrelatedContent = 'id: unrelated\nname: Unrelated\nmodel_id: unrelated\napi_key: unrelated-secret\n'
    await writeFile(unrelated, unrelatedContent)
    const definition = (modelId: string, extra: Record<string, unknown> = {}) => ({ category: 'model' as const, name: 'Shared model', toolType: 'icode', payload: { kind: 'native' as const, format: 'json', content: JSON.stringify({ id: 'shared-model', name: 'Shared model', provider: 'openai', model_id: modelId, api_key: 'source-test-secret', max_context_tokens: 100000, max_output_tokens: 2048, vision: true, metadata: { owner: 'source-only' }, verify_ssl: true, bypass_proxy: false, http_headers: '{"X-Source":"source-only-header"}', chat_options: '{"reasoning_effort":"high"}', ...extra }) } })
    const first = await source.save(definition('version-one'), null), bundle = await preparePackage(first.resources[0]!), publication = modelPublication(bundle)
    assert.equal(JSON.stringify(bundle).includes('source-only-header'), false)
    assert.equal(JSON.stringify(bundle).includes('reasoning_effort'), false)
    const obtained = await f.local.obtain(publication, bundle, '1.0.0')
    const confirmation = await f.apply(obtained.localId, 'consumer-key-one')
    if (!('overwrite' in confirmation)) throw new Error('Existing target must require overwrite confirmation')
    assert.equal(confirmation.overwrite, true)
    assert.ok(confirmation.targetKey)
    assert.equal(await readFile(path, 'utf8'), original)
    assert.deepEqual((await f.store.read()).applications, [])
    await f.apply(obtained.localId, 'consumer-key-one', { confirmedOverwrite: true, expectedTargetKey: confirmation.targetKey })
    const firstApplied = await f.store.read()
    assert.equal(firstApplied.applications.length, 1)
    const appliedProfile = parseModel(await readFile(path, 'utf8'))
    assert.equal(appliedProfile.model_id, 'version-one')
    for (const [field, value] of Object.entries(destinationSettings)) assert.deepEqual(appliedProfile[field], value)
    const updatedSource = await source.save(definition('version-two'), first.revision, first.resources[0]!.id), nextBundle = await preparePackage(updatedSource.resources[0]!)
    const nextPublication = modelPublication(nextBundle, publication.id, publication.versions), next = await f.local.obtain(nextPublication, nextBundle, '1.0.1')
    assert.equal(next.localId, obtained.localId)
    const view = await f.application.targets(obtained.localId, f.call)
    assert.equal(view.relations.length, 1)
    assert.equal(view.relations[0]!.state, 'outdated')
    await f.apply(next.localId, 'consumer-key-two', { expectedNativeId: 'shared-model' })
    const written = await readFile(path, 'utf8'), profile = parseModel(written)
    assert.deepEqual(profile, { id: 'shared-model', name: 'Shared model', provider: 'openai', model_id: 'version-two', api_key: 'consumer-key-two', max_context_tokens: 100000, max_output_tokens: 2048, vision: true, metadata: { owner: 'target-owned' }, target_extension: { keep: true }, ...destinationSettings })
    if (format === 'yaml') assert.match(written, /# target comment/)
    else assert.equal(written.trimStart().startsWith('{'), true)
    assert.equal(written.includes('source-only'), false)
    assert.equal(written.includes('old-target-secret'), false)
    assert.deepEqual((await readdir(join(f.nativeRoot, 'models'))).sort(), ['shared-model.yaml', 'unrelated.yaml'])
    assert.equal(await readFile(unrelated, 'utf8'), unrelatedContent)
    const after = await f.store.read(), card = after.resources.find(row => row.id === obtained.localId)!
    assert.deepEqual(after.applications, [{ resourceId: card.id, target: f.targetKey, category: 'model', nativeId: 'shared-model', appliedRevision: card.revision }])
    assert.equal(JSON.stringify(after).includes('consumer-key'), false)
    assert.equal((await f.application.targets(card.id, f.call)).relations[0]!.state, 'current')
    const switchedSource = await source.save(definition('version-three', { base_url: 'https://switched.example.test/v1' }), updatedSource.revision, first.resources[0]!.id), switchedBundle = await preparePackage(switchedSource.resources[0]!)
    const switchedPublication = modelPublication(switchedBundle, publication.id, nextPublication.versions), switched = await f.local.obtain(switchedPublication, switchedBundle, '1.0.2')
    assert.equal(switched.localId, obtained.localId)
    assert.equal((await f.application.targets(card.id, f.call)).relations[0]!.state, 'outdated')
    await assert.rejects(f.apply(switched.localId, 'consumer-key-three', { expectedNativeId: 'shared-model' }), /必须先.*目标模型.*本机设置/)
    assert.equal(await readFile(path, 'utf8'), written)
    const blocked = await f.store.read()
    assert.deepEqual(blocked.applications, [{ resourceId: card.id, target: f.targetKey, category: 'model', nativeId: 'shared-model', appliedRevision: card.revision }])
    assert.equal(JSON.stringify(blocked).includes('consumer-key'), false)
    assert.equal((await f.application.targets(card.id, f.call)).relations[0]!.state, 'outdated')
    assert.deepEqual(await source.read(), switchedSource)
  } finally { await rm(root, { recursive: true, force: true }) }
})
