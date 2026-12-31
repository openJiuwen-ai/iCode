// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, writeFile, rm, readFile, readdir, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import {
  prepareWorkSkill,
  syncWorkSkillToShared,
  verifySharedWorkSkill,
  WorkSkillConfirmationRequired,
} from '../../../domain/agent-resources/src/client/work-skill.js'
import { packageObjectKey, type PublishedResource, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { canonicalSharedSkillRoot, sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { installManagedSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { readSkillFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { workLaunch } from '../../../domain/agent-adapter-icode/src/client/work-launch.js'
import { codexWorkLaunch } from '../../../domain/agent-adapter-codex/src/client/work-launch.js'
import type { CodexInstallation } from '../../../domain/agent-adapter-codex/src/shared/protocol-contract.js'
import { disposeReadonlyConfigAcps } from '../../../domain/agent-adapter-icode/src/client/configuration/acp.js'
import type { ChrysInstallation } from '../../../domain/agent-adapter-icode/src/client/discovery.js'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

caseTest('Codex shared Skill preparation binds the current root and rejects a moved launch target', { category: 'unit', reason: 'Calls the real Codex adapter contract with isolated HOME, accepts a card-independent proof and rejects stale roots before any native process is created.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-shared-work-'))
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  try {
    const home = join(root, 'home'), configRoot = join(root, 'codex')
    await mkdir(home); await mkdir(configRoot)
    process.env.HOME = home; process.env.USERPROFILE = home
    const sharedRoot = await canonicalSharedSkillRoot(join(home, '.agents'))
    const installation: CodexInstallation = { id: 'codex-fixture', kind: 'cli', entry: process.execPath, target: process.execPath, configRoot, version: '0.172.0', status: 'ready', checkedAt: new Date().toISOString() }
    const capability = await codexWorkLaunch(root, installation, { action: 'work.capabilities', sharedSkills: true }) as { status: string; sharedSkills: { status: string; root: string } }
    assert.equal(capability.status, 'supported')
    assert.deepEqual(capability.sharedSkills, { status: 'available', root: sharedRoot })
    const application = { instanceId: installation.id, configRoot, sharedRoot, directory: join(sharedRoot, 'skills', 'codex-work'), installationDigest: 'a'.repeat(64) }
    const skill = { contractVersion: 2, name: 'codex-work', application }
    const planned = await codexWorkLaunch(root, installation, { action: 'work.skill-plan', skill }) as { status: string; plan: { target: string } }
    assert.equal(planned.status, 'planned'); assert.equal(planned.plan.target, application.directory)
    for (const invalid of [{ ...skill, contractVersion: 1 }, { ...skill, name: '../escape' }, { ...skill, application: { ...application, sharedRoot: join(root, 'foreign') } }, { ...skill, application: { ...application, directory: join(root, 'foreign-skill') } }, { ...skill, application: { ...application, instanceId: 'other-instance' } }]) {
      await assert.rejects(codexWorkLaunch(root, installation, { action: 'work.skill-plan', skill: invalid }), /contract|proof/)
    }
    process.env.HOME = join(root, 'other-home'); process.env.USERPROFILE = process.env.HOME
    const plan = { contractVersion: 1, cwd: root, mode: 'new', configuration: {}, invocationContext: '{}', sharedSkillRoot: sharedRoot }
    for (const action of ['work.preflight', 'work.start']) {
      const rejected = await codexWorkLaunch(root, installation, { action, plan }) as { status: string; reason: string }
      assert.equal(rejected.status, action === 'work.start' ? 'blocked' : 'configuration-unavailable')
      assert.match(rejected.reason, /root changed/)
    }
    await mkdir(process.env.HOME); await writeFile(join(process.env.HOME, '.agents'), 'not a directory')
    assert.deepEqual(await codexWorkLaunch(root, installation, { action: 'work.capabilities' }), { status: 'supported', nativePreparation: true })
    const unavailable = await codexWorkLaunch(root, installation, { action: 'work.capabilities', sharedSkills: true }) as { sharedSkills: { status: string } }
    assert.equal(unavailable.sharedSkills.status, 'unavailable')
  } finally {
    for (const key of ['HOME', 'USERPROFILE'] as const) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key] }
    await rm(root, { recursive: true, force: true })
  }
})

for (const condition of ['corrupt-marker', 'missing-attachment', 'extra-file'] as const) caseTest('work Skill verification and confirmed sync preserve a protected installation: ' + condition, { category: 'unit', reason: 'Real installed files prove that damaged metadata, removed attachments and extra user files cannot pass exact-package verification or be overwritten by confirmed work sync. Both installed bytes and local relationships remain intact.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'work-skill-protected-'))
  try {
    const data = join(root, 'resources'), agentsRoot = await canonicalSharedSkillRoot(join(root, 'home', '.agents'))
    const bundle = makeBundle('protected-work', '---\nname: protected-work\n---\n# Work', 'original script')
    const raw = JSON.stringify(bundle), version = '1.0.0', now = new Date().toISOString()
    const resource: PublishedResource = { id: randomUUID(), name: bundle.definition.name, category: 'skill', toolType: null, owner: { kind: 'personal', subject: 'alice' }, visibility: { kind: 'public' }, status: 'published', createdAt: now,
      versions: [{ version, sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: now }] }
    const library = localResourceLibrary(data), obtained = await library.obtain(resource, bundle, version)
    const card = obtained.catalog.resources.find(item => item.id === obtained.localId)!
    if (card.payload.kind !== 'skill') throw new Error('Skill expected')
    const installed = await installManagedSkill(data, card.payload.directory, agentsRoot, resource.name, { resourceId: card.id, name: resource.name, version })
    assert.equal((await verifySharedWorkSkill(agentsRoot, resource.name, bundle, { version })).status, 'matched', 'establish a valid complete installation before injecting damage')
    if (condition === 'corrupt-marker') await writeFile(join(installed.target, '.teams-resource.json'), '{invalid marker')
    if (condition === 'missing-attachment') await rm(join(installed.target, 'check.py'))
    if (condition === 'extra-file') await writeFile(join(installed.target, 'notes.md'), 'unpublished user notes')
    const names = (await readdir(installed.target)).sort(), before = await Promise.all(names.map(name => readFile(join(installed.target, name))))
    const inventory = await library.readInventory()
    const verification = await verifySharedWorkSkill(agentsRoot, resource.name, bundle, { version })
    assert.equal(verification.status, condition === 'corrupt-marker' ? 'corrupt' : 'local-modified')
    assert.equal(verification.syncable, false)
    await assert.rejects(syncWorkSkillToShared(data, agentsRoot, resource, bundle, version, hash(raw), { confirmed: true }), /目录异常|本地未保存修改/)
    assert.deepEqual((await readdir(installed.target)).sort(), names)
    assert.deepEqual(await Promise.all(names.map(name => readFile(join(installed.target, name)))), before)
    assert.deepEqual(await library.readInventory(), inventory, 'a rejected sync must not create or transfer an application binding')
  } finally { await rm(root, { recursive: true, force: true }) }
})

function makeBundle(name: string, text: string, script: string): ResourcePackage {
  return {
    definition: { category: 'skill', name, toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: text } },
    files: [['SKILL.md', text], ['check.py', script]].map(([path, content]) => ({
      path,
      content: Buffer.from(content).toString('base64'),
      sha256: hash(content),
    })),
    dependencies: [],
  }
}

caseTest('V7: work-bound exact Skill verifies ~/.agents/skills/<name>/ without editing Code.yaml and supports confirmed one-click sync', { category: 'unit', reason: 'Verifies V7: work preparation checks ~/.agents/skills/<name>/ exact version & digest, blocks on missing/mismatch/unmanaged/local-modified, allows explicit user-confirmed sync to ~/.agents/skills/<name>/ without touching Code.yaml, and validates sharedRoot proof in work.skill-plan.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'work-skill-handoff-'))
  try {
    const fakeHome = join(root, 'home')
    const shared = join(root, 'ExternalSkills')
    await mkdir(fakeHome); await mkdir(shared)
    await symlink(shared, join(fakeHome, '.agents'), process.platform === 'win32' ? 'junction' : 'dir')
    const agentsRoot = await canonicalSharedSkillRoot(join(fakeHome, '.agents'))
    const data = join(root, 'resource-owner'), configRoot = join(root, 'native-config')
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    const codeYaml = join(configRoot, 'agents', 'Code.yaml')
    const originalCodeYaml = 'name: Code\nid: builtin-code\nskills:\n  paths: []\n'
    await writeFile(codeYaml, originalCodeYaml)

    const textV1 = '---\nname: e-review\ndescription: Review v1\n---\nRead the authorized context v1.\n'
    const textV2 = '---\nname: e-review\ndescription: Review v2\n---\nRead the authorized context v2.\n'
    const scriptV1 = 'print("review-v1")\n'
    const scriptV2 = 'print("review-v2")\n'
    const bundleV1 = makeBundle('e-review', textV1, scriptV1)
    const bundleV2 = makeBundle('e-review', textV2, scriptV2)
    const rawV1 = JSON.stringify(bundleV1), rawV2 = JSON.stringify(bundleV2), now = new Date().toISOString()
    const resource: PublishedResource = {
      id: randomUUID(),
      owner: { kind: 'personal', subject: 'alice' },
      visibility: { kind: 'public' },
      name: 'e-review',
      category: 'skill',
      toolType: null,
      status: 'published',
      createdAt: now,
      versions: [
        { version: '1.0.0', sha256: hash(rawV1), bytes: Buffer.byteLength(rawV1), credentialRefs: [], createdAt: now },
        { version: '2.0.0', sha256: hash(rawV2), bytes: Buffer.byteLength(rawV2), credentialRefs: [], createdAt: now },
      ],
    }

    const library = localResourceLibrary(data)
    await library.initialize()
    const acquired = await library.obtain(resource, bundleV1, '1.0.0')
    const catalog = configurationResourceStore(data), inventory = await catalog.read()
    const local = inventory.resources.find(item => item.id === acquired.localId)!
    assert.equal(local.payload.kind, 'skill')
    if (local.payload.kind !== 'skill') throw new Error('Fixture acquisition failed')

    const missingCheck = await verifySharedWorkSkill(agentsRoot, 'e-review', bundleV1, { version: '1.0.0', serviceOrigin: 'https://prod.example' })
    assert.equal(missingCheck.status, 'missing')
    assert.equal(missingCheck.syncable, true)

    const installed = await installManagedSkill(data, local.payload.directory, agentsRoot, 'e-review', {
      resourceId: acquired.localId,
      serviceOrigin: 'https://prod.example',
      environmentLabel: 'prod',
      name: 'e-review',
      version: '1.0.0',
    })
    assert.equal(installed.target, join(await realpath(agentsRoot), 'skills', 'e-review'))

    const matched = await verifySharedWorkSkill(agentsRoot, 'e-review', bundleV1, { version: '1.0.0' })
    assert.equal(matched.status, 'matched')
    if (matched.status !== 'matched') throw new Error('Fixture installation did not match')
    const proof = { instanceId: process.execPath, configRoot, sharedRoot: agentsRoot, directory: matched.directory, installationDigest: matched.digest }
    assert.equal(proof.directory, join(agentsRoot, 'skills', 'e-review'))
    assert.equal(await realpath(proof.directory), installed.target)
    assert.equal(proof?.sharedRoot, await canonicalSharedSkillRoot(agentsRoot))
    const prepared = { contractVersion: 2, ...await prepareWorkSkill(data, resource, bundleV1, '1.0.0', hash(rawV1)) }
    assert.ok(prepared.sourceDirectory.includes('work-skills'))

    const probeLog = join(root, 'probes.log')
    const bundled = await build({
      entryPoints: ['business/domain/agent-adapter-icode/src/client/work-launch.ts'], bundle: true, write: false, format: 'esm', platform: 'node', mainFields: ['module', 'main'],
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      plugins: [{ name: 'counted-capability-command', setup(plugin) {
        plugin.onResolve({ filter: /^\.\/runtime\.js$/ }, args => args.importer.replaceAll('\\', '/').endsWith('/client/session-terminal.ts') ? { path: 'probe', namespace: 'fixture' } : undefined)
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
          import { appendFile } from 'node:fs/promises';
          export async function runChrysCommand(command, args, options) {
            await appendFile(${JSON.stringify(probeLog)}, JSON.stringify({command,args,home:options.env.HOME})+'\\n');
            return {code:0,output:'--session --agent --model --workdir --strict-session'};
          }` }))
      } }],
    })
    const fixtureFile = join(root, 'capabilities.mjs')
    await writeFile(fixtureFile, bundled.outputFiles[0].text)
    const { workLaunch: countedWorkLaunch } = await importFixtureModule(pathToFileURL(fixtureFile).href) as { workLaunch: typeof workLaunch }
    const installation: ChrysInstallation = {
      entry: process.execPath,
      target: process.execPath,
      method: 'external',
      owner: 'fixture',
      version: '0.38.0',
      environment: { HOME: fakeHome, USERPROFILE: fakeHome },
      paths: { config: { path: configRoot, confidence: 'verified' } },
    }
    const capability = await countedWorkLaunch(root, installation, { action: 'work.capabilities', sharedSkills: true }) as { status: string; sharedSkills: { root: string } }
    assert.equal(capability.status, 'supported')
    assert.equal(capability.sharedSkills.root, agentsRoot)
    assert.deepEqual((await readFile(probeLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [{ command: process.execPath, args: ['--help'], home: fakeHome }], 'shared root reuses the existing single capability command')
    const plan = await workLaunch(join(root, 'unrelated-adapter'), installation, { action: 'work.skill-plan', skill: { ...prepared, application: proof } }) as { status: string; plan: { target: string; existing: boolean } }
    assert.equal(plan.status, 'planned')
    assert.equal(plan.plan.existing, true)
    assert.equal(plan.plan.target, proof.directory)
    assert.equal(await readFile(join(plan.plan.target, 'check.py'), 'utf8'), scriptV1)
    assert.equal(await readFile(codeYaml, 'utf8'), originalCodeYaml, 'Code.yaml is never modified')
    await assert.rejects(workLaunch(join(root, 'unrelated-adapter'), installation, { action: 'work.skill-plan', skill: { ...prepared, application: { ...proof!, configRoot: join(root, 'other-config') } } }), /proof/)
    const foreignRoot = await canonicalSharedSkillRoot(join(root, 'other-home', '.agents'))
    await assert.rejects(workLaunch(root, installation, { action: 'work.skill-plan', skill: { ...prepared, application: { ...proof, sharedRoot: foreignRoot, directory: join(foreignRoot, 'skills', resource.name) } } }), /proof/)
    for (const invalid of [{ ...prepared, contractVersion: 1 }, { ...prepared, name: '../invalid' }]) {
      await assert.rejects(workLaunch(root, installation, { action: 'work.skill-plan', skill: { ...invalid, application: proof } }), /contract|proof/)
    }
    await assert.rejects(workLaunch(root, installation, { action: 'work.skill-plan', skill: { ...prepared, application: { ...proof, sharedRoot: undefined } } }), /proof/)
    const launchPlan = { contractVersion: 1, cwd: root, mode: 'new', configuration: {}, invocationContext: '{}', sharedSkillRoot: agentsRoot }
    assert.equal((await workLaunch(root, installation, { action: 'work.preflight', plan: launchPlan }) as { status: string }).status, 'ready')
    const moved = { ...installation, environment: { ...installation.environment, HOME: join(root, 'other-home'), USERPROFILE: join(root, 'other-home') } }
    for (const action of ['work.preflight', 'work.start']) {
      const rejected = await workLaunch(root, moved, { action, plan: launchPlan }) as { status: string; reason: string }
      assert.equal(rejected.status, action === 'work.start' ? 'blocked' : 'configuration-unavailable')
      assert.match(rejected.reason, /root changed/)
    }
    const unavailableHome = join(root, 'unavailable-home')
    await mkdir(unavailableHome)
    await writeFile(join(unavailableHome, '.agents'), 'not a directory')
    const unavailable = { ...installation, environment: { ...installation.environment, HOME: unavailableHome, USERPROFILE: unavailableHome } }
    const unavailableCapability = await countedWorkLaunch(root, unavailable, { action: 'work.capabilities', sharedSkills: true }) as { status: string; sharedSkills: { status: string } }
    assert.equal(unavailableCapability.status, 'supported')
    assert.equal(unavailableCapability.sharedSkills.status, 'unavailable')
    assert.equal((await countedWorkLaunch(root, unavailable, { action: 'work.capabilities' }) as { sharedSkills?: unknown }).sharedSkills, undefined)
    assert.equal((await workLaunch(root, unavailable, { action: 'work.preflight', plan: { ...launchPlan, sharedSkillRoot: undefined } }) as { status: string }).status, 'ready')

    const mismatch = await verifySharedWorkSkill(agentsRoot, 'e-review', bundleV2, { version: '2.0.0', serviceOrigin: 'https://prod.example' })
    assert.equal(mismatch.status, 'version-mismatch')
    assert.equal(mismatch.syncable, true)

    await assert.rejects(
      syncWorkSkillToShared(data, agentsRoot, resource, bundleV2, '2.0.0', hash(rawV2), { confirmed: false as unknown as true }),
      /需要用户显式确认/,
    )
    const markerFile = join(installed.target, '.teams-resource.json')
    const previousMarker = JSON.parse(await readFile(markerFile, 'utf8'))
    await writeFile(markerFile, JSON.stringify({ ...previousMarker, serviceOrigin: 'https://changed.example', environmentLabel: 'changed' }))
    let currentConfirmation: string | undefined
    await assert.rejects(syncWorkSkillToShared(data, agentsRoot, resource, bundleV2, '2.0.0', hash(rawV2), {
      confirmed: true, expectedTargetKey: mismatch.targetKey, serviceOrigin: 'https://prod.example',
    }), error => {
      assert.ok(error instanceof WorkSkillConfirmationRequired)
      currentConfirmation = error.verification.targetKey
      assert.notEqual(currentConfirmation, mismatch.targetKey)
      assert.equal(error.verification.status, 'version-mismatch')
      return true
    })
    assert.equal(await readFile(join(installed.target, 'check.py'), 'utf8'), scriptV1)
    const synced = await syncWorkSkillToShared(data, agentsRoot, resource, bundleV2, '2.0.0', hash(rawV2), {
      confirmed: true,
      expectedTargetKey: currentConfirmation,
      serviceOrigin: 'https://prod.example',
      environmentLabel: 'prod',
    })
    assert.equal(synced.directory, installed.target)
    assert.equal(await readFile(join(installed.target, 'check.py'), 'utf8'), scriptV2)
    assert.equal(await readFile(codeYaml, 'utf8'), originalCodeYaml, 'one-click sync does not touch Code.yaml')
    const afterSyncCatalog = await catalog.read()
    const sharedNativeId = sharedSkillAddress(await canonicalSharedSkillRoot(agentsRoot), 'e-review')
    assert.ok(afterSyncCatalog.applications.some(app => app.target === USER_SHARED_SKILLS_TARGET && app.nativeId === sharedNativeId))
    const matchedV2 = await verifySharedWorkSkill(agentsRoot, 'e-review', bundleV2, { version: '2.0.0', serviceOrigin: 'https://prod.example' })
    assert.equal(matchedV2.status, 'matched')

    await writeFile(join(installed.target, 'check.py'), 'changed locally')
    const localMod = await verifySharedWorkSkill(agentsRoot, 'e-review', bundleV2, { version: '2.0.0' })
    assert.equal(localMod.status, 'local-modified')
    assert.equal(localMod.syncable, false)
    await assert.rejects(syncWorkSkillToShared(data, agentsRoot, resource, bundleV2, '2.0.0', hash(rawV2), { confirmed: true }), /本地未保存修改/)

    await rm(installed.target, { recursive: true })
    await mkdir(installed.target, { recursive: true })
    await writeFile(join(installed.target, 'SKILL.md'), '# user owned skill\n')
    const unmanaged = await verifySharedWorkSkill(agentsRoot, 'e-review', bundleV2, { version: '2.0.0' })
    assert.equal(unmanaged.status, 'unmanaged-conflict')
    assert.equal(unmanaged.syncable, false)
    await assert.rejects(syncWorkSkillToShared(data, agentsRoot, resource, bundleV2, '2.0.0', hash(rawV2), { confirmed: true }), /无 Teams 归属标记/)
    assert.equal(await readFile(join(installed.target, 'SKILL.md'), 'utf8'), '# user owned skill\n')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('V7: work preflight blocks without modifying Code.yaml when role sets auto_load_user_agents_skills: false', { category: 'unit', reason: 'Verifies V7 auto-discovery opt-out handling: when an iCode role explicitly disables auto_load_user_agents_skills and the work relies on ~/.agents/skills/, work.preflight rejects with an actionable message while leaving the role YAML untouched.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'work-preflight-autoload-'))
  try {
    const configRoot = join(root, 'chrys-config')
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    await mkdir(join(configRoot, 'models'), { recursive: true })
    const roleYaml = 'name: Code\nid: builtin-code\nskills:\n  auto_load_user_agents_skills: false\n'
    const rolePath = join(configRoot, 'agents', 'Code.yaml')
    await writeFile(rolePath, roleYaml)
    await writeFile(join(configRoot, 'models', 'm1.yaml'), 'id: m1\nname: M1\nprovider: openai\nmodel_id: gpt-4o\n')

    const scriptBody = `let buffer = '';
process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => { buffer += chunk; let end; while ((end = buffer.indexOf('\\n')) >= 0) {
 const req = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); let result;
 if (req.method === 'initialize') result = { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.29.2' } };
 else if (req.method === '_profiles/agents/list') result = { agents: [{ name: 'Code', id: 'builtin-code', builtin: true }] };
 else if (req.method === '_profiles/agents/read') result = { profile: { name: 'Code', id: 'builtin-code', skills: { auto_load_user_agents_skills: false } } };
 else if (req.method === '_profiles/models/list') result = { models: [{ id: 'm1', name: 'M1' }] };
 else if (req.method === '_profiles/models/read') result = { profile: { id: 'm1', name: 'M1', provider: 'openai', model_id: 'gpt-4o' } };
 else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unsupported' } }) + '\\n'); continue; }
 process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
}});
`
    const executable = process.platform === 'win32' ? join(root, 'node.exe') : join(root, 'chrys')
    if (process.platform === 'win32') {
      await copyFile(process.execPath, executable)
      await writeFile(join(root, 'acp'), scriptBody)
    } else {
      await writeFile(executable, `#!/usr/bin/env node\n${scriptBody}`)
      await chmod(executable, 0o755)
    }
    const installation: ChrysInstallation = {
      entry: executable,
      target: await realpath(executable),
      version: '0.29.2',
      method: 'external',
      owner: 'fixture',
      environment: {},
      paths: { config: { path: configRoot, confidence: 'verified' } },
    }
    const result = await workLaunch(root, installation, {
      action: 'work.preflight',
      plan: {
        contractVersion: 1,
        cwd: root,
        mode: 'new',
        configuration: { role: 'Code', model: 'm1' },
        invocationContext: '{}',
        requiresUserAgentsSkills: true,
      },
    }) as { status: string; reason?: string; error?: string }
    assert.equal(result.status, 'configuration-unavailable')
    assert.match(result.reason ?? result.error ?? '', /auto_load_user_agents_skills/)
    assert.equal(await readFile(rolePath, 'utf8'), roleYaml, 'role YAML is never mutated automatically')
  } finally { await disposeReadonlyConfigAcps(join(root, 'chrys-config')); await rm(root, { recursive: true, force: true }) }
})

caseTest('Skill descriptor reads enforce byte budgets and preserve executable metadata', { category: 'unit', reason: 'Checks the bounded regular-file read primitive used by repository and managed package verification.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bounded-skill-file-'))
  try {
    const file = join(root, 'script.py')
    await writeFile(file, '123456789', { mode: 0o600 })
    await assert.rejects(readSkillFile(file, 8), /大小限制/)
    const snapshot = await readSkillFile(file, 9)
    assert.equal(snapshot.bytes.toString(), '123456789')
    assert.equal(snapshot.executable, false)
    await writeFile(file, '')
    assert.equal((await readSkillFile(file, 0)).bytes.length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('work Skill preparation accepts packages above the former 2 MiB gate and retries from the committed cache', { category: 'unit', reason: 'Team publishing now allows packages beyond 2 MiB; the launch-side read-back budget is the published package byte count, so large shared Skills must prepare successfully and a retry over the committed cache must not fail on the same check.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'work-skill-oversize-'))
  try {
    const data = join(root, 'data')
    const text = '---\nname: big-skill\n---\n# Skill\n'
    const attachment = Buffer.alloc(2 * 1024 * 1024 + 1, 7)
    const bundle: ResourcePackage = {
      definition: { category: 'skill', name: 'big-skill', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: text } },
      files: [{ path: 'SKILL.md', content: Buffer.from(text).toString('base64'), sha256: hash(text) }, { path: 'assets/big.bin', content: attachment.toString('base64'), sha256: hash(attachment) }],
      dependencies: [],
    }
    const raw = JSON.stringify(bundle), now = new Date().toISOString(), packageSha = hash(raw)
    const resource: PublishedResource = {
      id: randomUUID(), owner: { kind: 'personal', subject: 'alice' }, visibility: { kind: 'public' }, name: 'big-skill', category: 'skill', toolType: null, status: 'published', createdAt: now,
      versions: [{ version: '1.0.0', sha256: packageSha, bytes: Buffer.byteLength(raw), objectKey: packageObjectKey(packageSha), credentialRefs: [], createdAt: now }],
    }
    const prepared = await prepareWorkSkill(data, resource, bundle, '1.0.0', packageSha)
    assert.equal(prepared.files.length, 2)
    assert.equal(prepared.files.find(file => file.path === 'assets/big.bin')!.sha256, hash(attachment))
    const retried = await prepareWorkSkill(data, resource, bundle, '1.0.0', packageSha)
    assert.equal(retried.contentSha256, prepared.contentSha256)
  } finally { await rm(root, { recursive: true, force: true }) }
})
