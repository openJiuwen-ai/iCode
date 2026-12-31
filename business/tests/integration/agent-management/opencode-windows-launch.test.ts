// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { channel } from 'node:diagnostics_channel'
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import releaseVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { AgentEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { createExtensionRegistry } from '@icode-teams/plugin-sdk/host'
import { packAgentAdapterOpenCode } from '../../../domain/agent-adapter-opencode/pack.js'
import { packAgentManagement } from '../../../foundation/agent-management/src/client/pack.js'
import { OpenCodeInstanceProbe, probeOpenCode } from '../../../domain/agent-adapter-opencode/src/client/runtime.js'
import { executeOpenCode } from '../../../domain/agent-adapter-opencode/src/client/launch.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'

async function windowsOpenCodeFixture(root: string, packageName = 'opencode-ai') {
  const packageRoot = join(root, 'node_modules', packageName), script = join(packageRoot, 'bin/opencode')
  await mkdir(dirname(script), { recursive: true })
  await mkdir(join(root, 'config'))
  const config = await realpath(join(root, 'config')), log = join(root, 'calls.jsonl')
  await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, bin: { opencode: './bin/opencode' } }))
  await writeFile(join(config, 'opencode.jsonc'), '{"model":"fixture/model","agents":{}}')
  const native = resolve(import.meta.dirname, '../agent-execution/fixtures/opencode-server.mjs')
  await writeFile(script, `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2),root=${JSON.stringify(root)},config=${JSON.stringify(config)};
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');
if(process.env.TMP!==process.env.TEMP||process.env.TMP!==process.env.TMPDIR)throw Error('inconsistent temporary directory');
fs.appendFileSync(require('node:path').join(root,'temp-dirs'),process.env.TMP+'\\n');
fs.writeFileSync(require('node:path').join(process.env.TMP,'fixture.dll'),'temporary');
if(args[0]==='--version')console.log('2.0.9');
else if(args[0]==='debug'&&args[1]==='paths')console.log('config '+config);
else if(args[0]==='debug'&&args[1]==='config')console.log(JSON.stringify([{path:require('node:path').join(config,'opencode.jsonc')},{path:config}]));
else if(args[0]==='debug'&&args[1]==='agents')console.log(JSON.stringify(Array.from({length:7},(_,i)=>({id:i===0?'build':'agent-'+i,mode:'primary'}))));
else if(args[0]==='serve'){
fs.writeFileSync(require('node:path').join(root,'wrapper-pid'),String(process.pid));
const child=require('node:child_process').spawn(process.execPath,[${JSON.stringify(native)},root,...args],{stdio:'inherit'});
child.on('exit',code=>process.exit(code??1));
}else process.exit(9);
`)
  const entry = join(root, 'opencode.cmd')
  const shim = await readFile(new URL('./fixtures/opencode-npm-node.cmd', import.meta.url), 'utf8')
  await writeFile(entry, shim.replace('opencode-ai', packageName))
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['PATH', 'PATHEXT', 'ICODE_OPENCODE_COMMAND', 'NODE_OPTIONS', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_BIN_PATH', 'TEMP', 'TMP', 'TMPDIR'].includes(name.toUpperCase())))
  env.Path = root + delimiter + dirname(process.execPath)
  env.TMP = env.TEMP = env.TMPDIR = root
  env.USERPROFILE=root;env.HOME=root
  return { entry, script, config, log, packageRoot, env }
}

async function installWindowsOpenCode(ctx: Context, root: string, env: AgentEnvironment) {
  const artifact = await packAgentAdapterOpenCode(releaseVersions.components['agent-adapter-opencode'], join(root, 'adapter.json')), module = join(root, 'adapter.mjs')
  await writeFile(module, artifact.files['business.js'])
  const factory = (await importFixtureModule(pathToFileURL(module).href)).default
  const install = (context: Context) => factory(context, { dataDir: join(root, 'state') }, env); install.inject = ['observe']
  await ctx.plugin(install)
  const service = ctx.get('agent-adapter-opencode') as { call(input: unknown, peer?: CallClientPlugin, caller?: { componentId: string }): Promise<any> }
  const { id: componentId, version } = artifact.manifest
  const entries = artifact.manifest.extensions!.implements!.map(({ version: pointVersion, ...entry }) =>
    ({ ...entry, componentId, version, pointVersion, active: true }))
  const extensions = createExtensionRegistry(() => ({ contractVersion: 1, revision: 1, entries }))
  return { service, extensions }
}

caseTest('Windows OpenCode npm entry drives discovery, attachment, configuration and native sessions consistently', {
  category: 'harness', reason: 'Actual packed adapters and a real npm-style cmd fixture exercise Windows process creation, configuration binding, attachment persistence and interpreter/native child cleanup without touching a user installation.',
  skip: process.platform !== 'win32', timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-OpenCode 中文 & % ()-'))), observed = observedTestContext('opencode-windows-launch'), ctx = observed.context
  try {
    const f = await windowsOpenCodeFixture(root), env = new AgentEnvironment({ platform: 'win32', inherited: () => f.env })
    const { service, extensions } = await installWindowsOpenCode(ctx, root, env)
    const managementArtifact = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'management.json')), managementModule = join(root, 'management.mjs')
    await writeFile(managementModule, managementArtifact.files['business.js'])
    await ctx.plugin((await importFixtureModule(pathToFileURL(managementModule).href)).default, { dataDir: join(root, 'management'), lifecycle: 'installation-validation', extensions })
    const management = ctx.get('agent-management') as { call(input: unknown, peers: CallClientPlugin, caller?: { componentId: string }): Promise<any> }
    let managedInstallation:any
    const peers: CallClientPlugin = async (id, input) => {
      if(id==='agent-adapter-opencode')return service.call(input,undefined,{componentId:'agent-management'})
      if(id==='agent-execution'){const envelope=input as any;managedInstallation=envelope.installation;return service.call({command:envelope.command,installation:envelope.installation})}
      return {id:id.replace('agent-adapter-',''),name:id,uiBundleId:id,actions:['adapter.probe']}
    }
    const attachment = (action: string) => management.call({ action: 'adapter.call', adapterId: 'opencode', command: { action, ...(action === 'attachment.list' ? {} : { id: 'opencode' }) } }, peers)
    const recordedCalls = async (): Promise<string[][]> => (await readFile(f.log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const discover = () => management.call({ action: 'session.capture.sources' }, peers, { componentId: 'data-platform' })
    const discovered = await Promise.all(Array.from({ length: 10 }, discover))
    assert.ok(discovered.every(result => result.sources.length === 1))
    const owner = discovered[0].sources[0].owner
    const list = () => management.call({ action: 'session.capture.list', owner }, peers, { componentId: 'data-platform' })
    assert.deepEqual((await list()).items, [])
    assert.deepEqual((await list()).items, [])
    const captureCalls = await recordedCalls()
    assert.deepEqual(captureCalls.map(args => args[0]), ['--version', 'serve'])
    const [probeTemp, serveTemp] = (await readFile(join(root, 'temp-dirs'), 'utf8')).trim().split('\n')
    assert.notEqual(probeTemp, serveTemp)
    await assert.rejects(stat(probeTemp), { code: 'ENOENT' })
    assert.equal(await readFile(join(serveTemp, 'fixture.dll'), 'utf8'), 'temporary')
    const probe = await service.call({ action: 'adapter.probe' })
    assert.equal(probe.entry, f.entry); assert.equal(probe.provider.health, 'healthy'); assert.equal(probe.provider.version, '2.0.9')
    assert.deepEqual(probe.launch.args, [f.script])
    const launch = (await service.call({ action: 'adapter.launch' })).invocation
    assert.equal(launch.command, probe.launch.command); assert.deepEqual(launch.args, probe.launch.args)
    assert.deepEqual((await recordedCalls()).slice(-2), [['--version'], ['--version']])
    await attachment('attachment.remove'); await attachment('attachment.add')
    await writeFile(f.log, '')
    const configuration = (await service.call({ action: 'configuration.list', category: 'model' })).configuration
    assert.equal(configuration.root, f.config); assert.equal(configuration.model, 'fixture/model')
    assert.deepEqual(await recordedCalls(), [['--version'], ['debug', 'paths'], ['--version']], 'Model reads retain before/after probes without an extra outer version probe')
    await writeFile(f.log, '')
    await service.call({ action: 'configuration.list', category: 'mcp' })
    assert.deepEqual(await recordedCalls(), [['--version'], ['debug', 'paths'], ['--version']], 'MCP reads do not repeat the same inspection')
    await writeFile(f.log, '')
    const roles = (await service.call({ action: 'agent.files.list', target: { tool: 'opencode' } })).inventory
    assert.ok(roles.roles.some((role: any) => role.name === 'build'))
    assert.equal(roles.roles.length, 7, 'every native Agent survives mixed file/directory source validation')
    assert.deepEqual(await recordedCalls(), [['--version'], ['debug', 'paths'], ['--version'], ['debug', 'config'], ['debug', 'agents'], ['--version']], 'Agent native supplementation reuses this operation\'s declaration inspection')
    const nativeCall=(command:Record<string,unknown>)=>management.call({action:'native.call',owner:{adapterId:'opencode',instanceId:'opencode',environment:'local'},command},peers)
    const result=await nativeCall({action:'native.create',cwd:root})
    assert.equal(managedInstallation.entry,f.entry);assert.equal(managedInstallation.target,probe.target)
    assert.equal(managedInstallation.runtimeBindingDigest,probe.launch.binding)
    assert.notEqual(managedInstallation.entry,launch.command)
    assert.equal(result.session.cwd,root)
    await nativeCall({action:'native.send',sessionId:result.session.id,message:'check native reply'})
    let sent:any
    for(let attempt=0;attempt<100;attempt++){sent=await nativeCall({action:'native.read',sessionId:result.session.id});if(sent.session.status==='idle')break;await new Promise(resolve=>setTimeout(resolve,30))}
    assert.ok(JSON.stringify(sent).includes('Native OpenCode reply'))
    assert.equal((await nativeCall({action:'native.resume',sessionId:result.session.id,cwd:root})).session.id,result.session.id)
    await writeFile(f.script,(await readFile(f.script,'utf8'))+'\n// replaced\n')
    assert.ok(await service.call({command:{action:'native.capabilities'},installation:managedInstallation}),'same-context replacement does not discard the running session')
    await assert.rejects(service.call({command:{action:'native.capabilities'},installation:{...managedInstallation,runtimeBindingDigest:'0'.repeat(64)}}),/binding changed/)

    const calls = [...captureCalls, ...await recordedCalls()]
    for (const command of [['--version'], ['debug', 'paths'], ['debug', 'config'], ['debug', 'agents']]) assert.ok(calls.some(args => JSON.stringify(args) === JSON.stringify(command)))
    assert.equal(calls.filter(args => args[0] === 'serve').length, 1)
    const wrapperPid = Number(await readFile(join(root, 'wrapper-pid'), 'utf8')), nativePid = Number(await readFile(join(root, 'server-pid'), 'utf8'))
    await ctx.fiber.dispose()
    const directories = (await readFile(join(root, 'temp-dirs'), 'utf8')).trim().split('\n')
    assert.equal(new Set(directories).size, directories.length)
    for (const directory of directories) {
      await assert.rejects(stat(directory), { code: 'ENOENT' })
    }
    assert.throws(() => process.kill(wrapperPid, 0), /ESRCH|no such process/); assert.throws(() => process.kill(nativePid, 0), /ESRCH|no such process/)
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('OpenCode rechecks a replaced npm binary, manual refresh and transient version failures', {
  category: 'harness', reason: 'A fixed Windows npm shim reads the version from a replaceable platform binary and records every process start.',
  skip: process.platform !== 'win32', timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-probe-')))
  const ctx = observedTestContext('opencode-version-probe').context
  try {
    const f = await windowsOpenCodeFixture(root)
    const binary = join(root, 'node_modules', 'opencode-windows-' + process.arch, 'bin', 'opencode.exe')
    await mkdir(dirname(binary), { recursive: true })
    await writeFile(binary, '1.14.18')
    await writeFile(f.script, (await readFile(f.script, 'utf8')).replace("console.log('2.0.9')",
      `console.log(fs.readFileSync(${JSON.stringify(binary)}, 'utf8'))`))
    const environment = new AgentEnvironment({ inherited: () => f.env, readWindows: async () => ({ PATH: f.env.Path }) })
    const { service } = await installWindowsOpenCode(ctx, root, environment)
    const probe = (refreshEnvironment = false) => service.call({ action: 'adapter.probe', projection: 'instances', refreshEnvironment })
    const count = async () => (await readFile(f.log, 'utf8')).trim().split('\n').length
    const old = await probe()
    assert.equal(old.provider.version, '1.14.18')
    old.provider.version = '9.9.9'
    assert.equal((await probe()).provider.version, '1.14.18')
    assert.equal(await count(), 1)
    await writeFile(binary, '2.0.9')
    const current = await probe()
    assert.equal(current.launch.binding, old.launch.binding)
    assert.equal(current.provider.version, '2.0.9')
    assert.equal((await probe()).provider.version, '2.0.9')
    assert.equal(await count(), 2)
    assert.equal((await probe(true)).provider.version, '2.0.9')
    assert.equal(await count(), 3)
    await writeFile(binary, 'invalid')
    assert.equal((await probe()).provider.health, 'critical')
    assert.equal((await probe()).provider.health, 'critical')
    assert.equal(await count(), 5)
    await writeFile(binary, '2.0.10')
    assert.equal((await probe()).provider.version, '2.0.10')
    await assert.rejects(service.call({ action: 'adapter.probe', projection: 'unknown' }), /Invalid OpenCode adapter action/)
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('OpenCode limits npm version reuse until the underlying executable can be tracked', {
  category: 'harness', reason: 'A standard npm launcher delegates to a file outside the expected layout until the platform package appears.',
  skip: process.platform !== 'win32', timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-untracked-')))
  try {
    const f = await windowsOpenCodeFixture(root)
    const binary = join(root, 'node_modules', 'opencode-windows-' + process.arch, 'bin', 'opencode.exe')
    const other = join(root, 'other.exe')
    await writeFile(f.script, (await readFile(f.script, 'utf8')).replace("console.log('2.0.9')",
      `console.log(fs.readFileSync(fs.existsSync(${JSON.stringify(binary)}) ? ${JSON.stringify(binary)} : ${JSON.stringify(other)}, 'utf8'))`))
    let now = 0
    const cache = new OpenCodeInstanceProbe(() => now)
    const probe = async () => (await probeOpenCode(f.env, cache)).provider.version
    await writeFile(other, '1.14.18')
    assert.equal(await probe(), '1.14.18')
    await writeFile(other, '2.0.9')
    now = 599_999
    assert.equal(await probe(), '1.14.18')
    now++
    assert.equal(await probe(), '2.0.9')
    await mkdir(dirname(binary), { recursive: true })
    await writeFile(binary, '2.0.10')
    assert.equal(await probe(), '2.0.10')
    now += 600_000
    assert.equal(await probe(), '2.0.10')
    assert.equal((await readFile(f.log, 'utf8')).trim().split('\n').length, 3)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('OpenCode tracks absolute OPENCODE_BIN_PATH replacements behind a custom npm shim and rechecks relative overrides', {
  category: 'harness', reason: 'A custom npm launcher records version probes while its overridden binary changes independently of the shim.',
  skip: process.platform !== 'win32', timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-override-')))
  const ctx = observedTestContext('opencode-override-probe').context
  try {
    const f = await windowsOpenCodeFixture(root, 'opencode-bridge')
    const binary = join(root, 'custom.exe')
    f.env.OPENCODE_BIN_PATH = binary
    await writeFile(f.script, (await readFile(f.script, 'utf8')).replace("console.log('2.0.9')",
      "console.log(fs.readFileSync(require('node:path').resolve(root, process.env.OPENCODE_BIN_PATH), 'utf8'))"))
    const { service } = await installWindowsOpenCode(ctx, root, new AgentEnvironment({ inherited: () => f.env }))
    const version = async () => (await service.call({ action: 'adapter.probe', projection: 'instances' })).provider.version
    await writeFile(binary, '1.14.18')
    assert.equal(await version(), '1.14.18')
    assert.equal(await version(), '1.14.18')
    await writeFile(binary, '2.0.9')
    assert.deepEqual(await Promise.all([version(), version()]), ['2.0.9', '2.0.9'])
    assert.equal(await version(), '2.0.9')
    assert.equal((await readFile(f.log, 'utf8')).trim().split('\n').length, 2)
    f.env.OPENCODE_BIN_PATH = 'custom.exe'
    assert.equal(await version(), '2.0.9')
    await writeFile(binary, '2.0.10')
    assert.equal(await version(), '2.0.10')
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

for (const packageName of ['opencode-ai', 'opencode-bridge']) {
  const scenario = packageName === 'opencode-ai' ? 'an extensionless OPENCODE_BIN_PATH' : 'a custom npm launcher without an override'
  caseTest(`OpenCode rechecks a replaced or removed binary behind ${scenario}`, {
    category: 'harness', reason: 'The npm entry stays unchanged while its delegated executable is replaced or removed.',
    skip: process.platform !== 'win32', timeout: 30_000,
  }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-delegated-')))
    try {
      const f = await windowsOpenCodeFixture(root, packageName)
      const binary = join(root, 'delegated.exe')
      if (packageName === 'opencode-ai') f.env.OPENCODE_BIN_PATH = join(root, 'delegated')
      await writeFile(f.script, (await readFile(f.script, 'utf8')).replace("console.log('2.0.9')",
        `console.log(fs.readFileSync(process.env.OPENCODE_BIN_PATH ? process.env.OPENCODE_BIN_PATH + '.exe' : ${JSON.stringify(binary)}, 'utf8'))`))
      const cache = new OpenCodeInstanceProbe()
      const probe = async () => (await probeOpenCode(f.env, cache)).provider
      await writeFile(binary, '1.14.18')
      assert.equal((await probe()).version, '1.14.18')
      await writeFile(binary, '2.0.9')
      assert.equal((await probe()).version, '2.0.9')
      await rm(binary)
      assert.equal((await probe()).health, 'critical')
    } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
  })
}

caseTest('Windows OpenCode rejects broken npm entries before attachment and retains installation binding on same-version changes', {
  category: 'harness', reason: 'Real Windows shim, package and executable fixtures verify strict metadata validation, no batch execution or alternate installation search, stale-write fencing and the healthy admission requirement.',
  skip: process.platform !== 'win32', timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-windows-invalid-'))), observed = observedTestContext('opencode-windows-invalid'), ctx = observed.context
  try {
    const f = await windowsOpenCodeFixture(root), environment = new AgentEnvironment({ platform: 'win32', inherited: () => f.env })
    const { service, extensions } = await installWindowsOpenCode(ctx, root, environment)
    const managementArtifact = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'management.json')), managementModule = join(root, 'management.mjs')
    await writeFile(managementModule, managementArtifact.files['business.js'])
    await ctx.plugin((await importFixtureModule(pathToFileURL(managementModule).href)).default, { dataDir: join(root, 'management'), lifecycle: 'installation-validation', extensions })
    const management = ctx.get('agent-management') as { call(input: unknown, peers: CallClientPlugin): Promise<any> }
    const peers: CallClientPlugin = async (id, input) => id === 'agent-adapter-opencode' ? service.call(input) : { id: id.replace('agent-adapter-', ''), name: id, uiBundleId: id, actions: ['adapter.probe'] }
    const attachment = (action: string) => management.call({ action: 'adapter.call', adapterId: 'opencode', command: { action, ...(action === 'attachment.list' ? {} : { id: 'opencode' }) } }, peers)
    await attachment('attachment.remove')
    const notFound = await probeOpenCode({ ...f.env, Path: '' })
    assert.equal(notFound.provider.detected, false)
    assert.match(notFound.provider.lastError!, /未找到 OpenCode.*已安装.*PATH.*ICODE_OPENCODE_COMMAND.*重新查找/)
    const wrongEntry = join(root, 'missing', 'opencode.cmd')
    const explicitMissing = await probeOpenCode({ ...f.env, ICODE_OPENCODE_COMMAND: wrongEntry })
    assert.equal(explicitMissing.provider.detected, false)
    assert.ok(explicitMissing.provider.lastError!.includes(wrongEntry))
    assert.match(explicitMissing.provider.lastError!, /ICODE_OPENCODE_COMMAND 指定.*更正入口完整路径/)
    const missingNode = await probeOpenCode({ ...f.env, Path: root })
    assert.equal(missingNode.provider.detected, true); assert.equal(missingNode.provider.health, 'critical')
    assert.match(missingNode.provider.lastError!, /需要 Node.js.*未找到 node.exe.*Node 安装目录加入 PATH/)
    assert.equal(missingNode.provider.lastError!.includes('ICODE_OPENCODE_COMMAND'), false, 'an interpreter lookup failure must not recommend changing the OpenCode entry')
    assert.equal((await probeOpenCode({ ...f.env, Path: dirname(process.execPath), ICODE_OPENCODE_COMMAND: f.entry })).provider.health, 'healthy')
    const configuration = (await service.call({ action: 'configuration.list', category: 'model' })).configuration
    const file = configuration.files[0], document = (await service.call({ action: 'configuration.read', category: 'model', binding: configuration.binding, key: file.key })).document
    const script = await readFile(f.script, 'utf8')
    await writeFile(f.script, script + '\n// replacement with the same native version\n')
    assert.equal((await service.call({ action: 'configuration.save', category: 'model', binding: configuration.binding, key: file.key, content: document.content, expectedRevision: document.revision })).saved, true)
    assert.equal(await readFile(join(f.config, 'opencode.jsonc'), 'utf8'), '{"model":"fixture/model","agents":{}}')
    await writeFile(f.script, script.replace("console.log('2.0.9')", "console.log('2.0.10')"))
    await assert.rejects(service.call({ action: 'configuration.read', category: 'model', binding: configuration.binding, key: file.key }), /installation or configuration root changed/)
    await writeFile(f.script, script.replace("console.log('2.0.9')", "console.log('1.19.0')"))
    const legacy = ctx.get('agent-adapter-opencode') as { call(input: unknown, peer: undefined, caller: { componentId: string }): Promise<unknown> }
    const owner = { adapterId: 'opencode', instanceId: 'opencode', environment: 'local' }
    for (const command of [{ action: 'session.capture.list', owner, limit: 1 }, { action: 'session.export.capabilities' }]) {
      await assert.rejects(legacy.call({ command }, undefined, { componentId: 'agent-management' }), /unsupported-capability: OpenCode CLI 1\.19\.0.*2\.0\.9/)
    }
    assert.ok(!(await readFile(f.log, 'utf8')).includes('"serve"'))
    await writeFile(f.script, script.replace("console.log('2.0.9')", 'process.exit(7)'))
    await assert.rejects(attachment('attachment.add'), /version probe failed/)
    assert.match((await probeOpenCode(f.env)).provider.lastError!, /启动或版本检测失败.*若选错了安装/)
    assert.deepEqual((await attachment('attachment.list')).removed, ['opencode'])
    await writeFile(f.script, script.replace("console.log('2.0.9')", 'process.exit(0)'))
    await assert.rejects(attachment('attachment.add'), /did not report a native version/)
    await writeFile(f.script, script)
    const shim = await readFile(f.entry, 'utf8')
    await writeFile(f.entry, shim + '\necho should-not-run\n')
    assert.match((await service.call({ action: 'adapter.probe' })).provider.lastError, /launcher resolution.*not a supported npm/)
    assert.match((await probeOpenCode(f.env)).provider.lastError!, /启动脚本格式不受支持/)
    await assert.rejects(attachment('attachment.add'), /launcher resolution/)
    await attachment('attachment.remove')
    await writeFile(f.entry, shim)
    await writeFile(join(f.packageRoot, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: 'bin/other' } }))
    const mismatch = await probeOpenCode(f.env)
    assert.equal(mismatch.provider.health, 'critical'); assert.match(mismatch.provider.lastError!, /bin declaration/)
    assert.match(mismatch.provider.lastError!, /安装包信息不一致.*修复安装/)
    assert.equal(mismatch.provider.lastError!.includes('ICODE_OPENCODE_COMMAND'), false)
    await writeFile(join(f.packageRoot, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: './bin/opencode' } }))
    await rm(f.script)
    const alternate = join(root, 'alternate'); await mkdir(alternate); await copyFile(process.execPath, join(alternate, 'opencode.exe'))
    f.env.Path = root + delimiter + alternate + delimiter + dirname(process.execPath)
    const missing = await probeOpenCode(f.env)
    assert.equal(missing.provider.detected, true); assert.equal(missing.provider.health, 'critical'); assert.match(missing.provider.lastError!, /launcher resolution.*ENOENT/)
    assert.match(missing.provider.lastError!, /安装文件缺失.*修复安装/)
    assert.equal(missing.provider.lastError!.includes('Node 安装目录加入 PATH'), false, 'a missing package file must not be mistaken for a missing interpreter')
    await assert.rejects(attachment('attachment.add'), /launcher resolution/)
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})

caseTest('Windows OpenCode executes native npm bins directly and terminates interpreter children on timeout', {
  category: 'harness', reason: 'Native executable and real spawned child fixtures cover the second npm cmd-shim format, local Node selection, shell metacharacter arguments and timeout process-tree ownership.',
  skip: process.platform !== 'win32', timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-windows-exe-')))
  try {
    const f = await windowsOpenCodeFixture(root), binary = join(f.packageRoot, 'bin/opencode.exe')
    await copyFile(process.execPath, binary)
    await copyFile(new URL('./fixtures/opencode-npm-exe.cmd', import.meta.url), f.entry)
    await writeFile(join(f.packageRoot, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: './bin/opencode.exe' } }))
    let now = 0
    const cache = new OpenCodeInstanceProbe(() => now)
    const nativeEnv = { ...f.env, OPENCODE_BIN_PATH: 'unused.exe' }
    const native = await probeOpenCode(nativeEnv, cache)
    assert.equal(native.provider.health, 'healthy'); assert.equal(native.launch!.command, binary); assert.deepEqual(native.launch!.args, [])
    const children = channel('child_process')
    let starts = 0
    const count = () => { starts++ }
    children.subscribe(count)
    try {
      assert.equal((await probeOpenCode(nativeEnv, cache)).provider.version, native.provider.version)
      assert.equal(starts, 0, 'A direct executable ignores the npm launcher override')
      now = 600_000
      assert.equal((await probeOpenCode(nativeEnv, cache)).provider.version, native.provider.version)
      assert.equal(starts, 1, 'An executable can also be a static launcher')
    } finally { children.unsubscribe(count) }
    const localBin = join(root, 'node_modules/.bin'); await mkdir(localBin)
    const localEntry = join(localBin, 'OPENCODE.CMD')
    await writeFile(localEntry, (await readFile(f.entry, 'utf8')).replace('node_modules\\opencode-ai', '..\\opencode-ai'))
    assert.equal((await probeOpenCode({ ...f.env, ICODE_OPENCODE_COMMAND: localEntry })).launch!.command, binary)
    await copyFile(new URL('./fixtures/opencode-npm-node.cmd', import.meta.url), f.entry)
    await writeFile(join(f.packageRoot, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: './bin/opencode' } }))
    const localNode = join(root, 'node.exe'); await copyFile(process.execPath, localNode)
    const node = await probeOpenCode(f.env)
    assert.equal(node.launch!.command, localNode)
    const echo = join(root, 'echo.cjs'), args = ['中文 space', '& echo unexpected', '%PATH%', 'a"b', '(value)', 'end\\']
    await writeFile(echo, 'console.log(JSON.stringify(process.argv.slice(2)))')
    assert.deepEqual(JSON.parse((await executeOpenCode(localNode, [echo, ...args], { timeout: 5000, env: f.env, windowsHide: true })).stdout), args)
    const held = join(root, 'held.cjs'), pidFile = join(root, 'child-pid')
    await writeFile(held, `const fs=require('node:fs'),child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));setInterval(()=>{},1000)`)
    await assert.rejects(executeOpenCode(localNode, [held], { timeout: 1500, env: f.env, windowsHide: true }), /timed out/)
    const childPid = Number(await readFile(pidFile, 'utf8'))
    assert.throws(() => process.kill(childPid, 0), /ESRCH|no such process/)
    await writeFile(held, `const fs=require('node:fs'),child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));process.stdout.write('x'.repeat(2048));setInterval(()=>{},1000)`)
    await assert.rejects(executeOpenCode(localNode, [held], { timeout: 5000, maxBuffer: 1024, env: f.env, windowsHide: true }), /output limit/)
    const overflowPid = Number(await readFile(pidFile, 'utf8'))
    assert.throws(() => process.kill(overflowPid, 0), /ESRCH|no such process/)
    await assert.rejects(executeOpenCode(join(root, 'missing.exe'), [], { timeout: 5000, env: f.env, windowsHide: true }), { code: 'ENOENT' })
    assert.deepEqual((await readdir(root)).filter(name => name.startsWith('icode-opencode-')), [])
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})
