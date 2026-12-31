// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { currentInstallationOwner } from '../../support/client/installation-owner.js'
import { openBrowser } from '../../../client/cli/src/management/browser.js'
import { sshShareCommand } from '../../../client/cli/src/management/ssh-share.js'
import { accountOAuthCallbackPort } from '../../../shared/plugin-contracts/account-oauth.js'
import { flowTest, caseTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'

import { CliRegistry, CliUsageError } from '../../../client/cli/src/registry.js'
import type { CliCommandDefinition } from '../../../shared/cli/cli.js'

caseTest('Core delivers the remote browser hint to a real plugin worker while preserving bound-call identity rules', {
  category: 'unit', reason: 'Real Core HTTP transport and Worker invocation verify the presentation context independently from credential and retry-identity authority.',
}, async () => {
  const { startCore } = await import('../../../client/core/src/runtime.js')
  const { clientBrowserLocationHeader, clientRequestIdentityHeader } = await import('../../../shared/plugin-contracts/calls.js')
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'teams-browser-context-')), artifactPath = join(root, 'bundle')
  await mkdir(artifactPath)
  const manifest = { id: 'browser-hint-owner', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs' }
  await writeFile(join(artifactPath, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(artifactPath, 'contract.mjs'), 'export const version=1')
  await writeFile(join(artifactPath, 'business.mjs'), `export const version='1.0.0'; export default ctx=>ctx.provide('browser-hint-owner',{version,health:()=>true,call:async(input,callPlugin,caller,context)=>({input,context:context??null})})`)
  const core = await startCore({ port: 0, credential: 'hint-test', dataDir: root, initialBundles: [{ manifest, artifactPath }] })
  const input = { action: 'inspect' }
  const call = (route: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${core.port}/api/bundles/browser-hint-owner/${route}`, {
    method: 'POST', headers: { authorization: 'Bearer hint-test', 'content-type': 'application/json', ...headers }, body: JSON.stringify(input),
  })
  try {
    const local = await call('call'); checkpoint.equal(local.status, 200)
    checkpoint.deepEqual(await local.json(), { result: { input, context: null } })
    const remote = await call('call', { [clientBrowserLocationHeader]: 'remote' }); checkpoint.equal(remote.status, 200)
    checkpoint.deepEqual(await remote.json(), { result: { input, context: { browserLocation: 'remote' } } })
    const identity = { contractVersion: 1, subject: 'user', serviceBindingId: 'sha256:' + 'b'.repeat(64) }
    const bound = await call('call-bound', { [clientBrowserLocationHeader]: 'remote', [clientRequestIdentityHeader]: JSON.stringify(identity) })
    checkpoint.equal(bound.status, 200)
    checkpoint.deepEqual(await bound.json(), { result: { input, context: { expectedIdentity: identity, browserLocation: 'remote' } } })
    checkpoint.equal((await call('call-bound', { [clientBrowserLocationHeader]: 'remote' })).status, 400)
    checkpoint.equal((await call('call', { authorization: 'Bearer wrong', [clientBrowserLocationHeader]: 'remote' })).status, 401)
  } finally { await core.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('installed management entry preserves profile help and rejects unsupported commands before touching installation', { category: 'unit', reason: 'Protects the public installer CLI entry and parser boundary without opening a browser or running platform operations.' }, async () => {
  const { runInstalledManagementCommand } = await import('../../../client/cli/src/installed-management.js')
  const result = await runInstalledManagementCommand('/installation-must-not-be-read', 'test', ['open', '--help'])
  checkpoint.equal(result.exitCode, 0)
  checkpoint.match(String(result.value), /icode-teams-test open/)
  const production = await runInstalledManagementCommand('/installation-must-not-be-read', 'production', ['open', '--help'])
  checkpoint.match(String(production.value), /icode-teams open/)
  checkpoint.doesNotMatch(String(production.value), /icode-teams-test/)
  await checkpoint.rejects(runInstalledManagementCommand('/installation-must-not-be-read', 'test', ['unknown']), CliUsageError)
})

caseTest('SSH share command holds both forwards and requests the share link over SSH', {
  category: 'unit', reason: 'Pins the generated command, local port validation and safe input boundaries without opening an SSH connection.',
}, async () => {
  const options = { target: 'user@linux.example', commandPath: '/opt/client with space/icode-teams-test', webPort: 36085, callbackPort: 38443 }
  const script = sshShareCommand(options)
  checkpoint.match(script, /-L 127\.0\.0\.1:36085:127\.0\.0\.1:36085 -L 127\.0\.0\.1:38443:127\.0\.0\.1:38443/)
  checkpoint.match(script, /''\/opt\/client with space\/icode-teams-test'' share ssh-url && while sleep/)
  checkpoint.match(script, /-n -T -o ExitOnForwardFailure=yes/)
  checkpoint.match(script, /\$tunnel\.StandardOutput\.ReadLineAsync\(\)/)
  const checkHealth = script.indexOf("$http.GetStringAsync('http://127.0.0.1:36085/health')")
  checkpoint.ok(checkHealth >= 0 && script.indexOf('Start-Process -FilePath $url') > checkHealth)
  const docker = sshShareCommand({ ...options, container: 'teams-lab', sshPort: 52422 })
  checkpoint.match(docker, /-p 52422 user@linux\.example/)
  checkpoint.match(docker, /docker exec ''teams-lab'' ''\/opt\/client with space\/icode-teams-test'' share ssh-url/)
  checkpoint.throws(() => sshShareCommand({ ...options, target: '-oProxyCommand=foo' }), CliUsageError)
  checkpoint.throws(() => sshShareCommand({ ...options, container: 'lab;other' }), CliUsageError)
  checkpoint.throws(() => sshShareCommand({ ...options, sshPort: 65536 }), CliUsageError)
  checkpoint.equal(accountOAuthCallbackPort(undefined), undefined)
  checkpoint.equal(accountOAuthCallbackPort('38443'), 38443)
  for (const name of ['core', 'daemon', 'gateway', 'share']) checkpoint.throws(() => accountOAuthCallbackPort('38443', { [name]: 38443 }), new RegExp(`conflicts with ${name}`))
  for (const invalid of ['0', '1023', '65536', '', ' 38443']) checkpoint.throws(() => accountOAuthCallbackPort(invalid), /CALLBACK_PORT/)
})

caseTest('CLI registers an unfamiliar owner command without changing the parser', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const registry = new CliRegistry()
  const definition: CliCommandDefinition = {
    path: ['quartz', 'inspect'], description: 'Inspect a quartz item',
    arguments: [{ name: 'id', description: 'Item', type: 'string', required: true }],
    options: [{ name: 'limit', description: 'Count', type: 'integer', required: true }, { name: 'verbose', description: 'Details', type: 'boolean' }],
  }
  let calls = 0
  registry.register({ definition, async execute(values) { calls++; return { exitCode: 7, value: { ...values } } } })
  definition.path[0] = 'changed'
  const result = await registry.run(['quartz', 'inspect', 'a b', '--limit=3', '--verbose', '--json'], 'icode-teams-test')
  checkpoint.deepEqual(result, { exitCode: 7, value: { id: 'a b', limit: 3, verbose: true }, json: true })
  const help = await registry.run(['quartz', 'inspect', '--help'], 'icode-teams-test')
  checkpoint.match(String(help.value), /icode-teams-test quartz inspect <id>/)
  checkpoint.match(String(help.value), /--limit <integer> \(required\)/)
  checkpoint.equal(calls, 1, 'help must not execute the command')
  for (const argv of [
    ['quartz', 'inspect'], ['quartz', 'inspect', 'id', '--limit'],
    ['quartz', 'inspect', 'id', '--limit=no'], ['quartz', 'inspect', 'id', '--limit=9007199254740992'],
    ['quartz', 'inspect', 'id', '--limit=1', '--limit=2'], ['quartz', 'inspect', 'id', '--unknown'],
    ['quartz', 'inspect', 'id', 'extra', '--limit=1'], ['absent'],
  ]) await checkpoint.rejects(registry.run(argv, 'app'), CliUsageError)
  checkpoint.equal(calls, 1, 'invalid input must not reach owner code')
})

caseTest('CLI rejects route collisions and invalid schemas before registration', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const registry = new CliRegistry()
  const execute = async () => ({ exitCode: 0, value: 'ok' })
  registry.register({ definition: { path: ['start'], description: 'Start' }, execute })
  for (const path of [['start'], ['start', 'child']]) checkpoint.throws(() => registry.register({ definition: { path, description: 'Conflict' }, execute }), /conflicting/)
  checkpoint.throws(() => registry.register({ definition: { path: ['help'], description: 'Reserved' }, execute }), /invalid/)
  checkpoint.throws(() => registry.register({ definition: {
    path: ['other'], description: 'Other', options: [{ name: 'json', description: 'Reserved', type: 'string' }],
  }, execute }), /invalid/)
})

caseTest('plugin action documentation is discoverable without executing the action', { category: 'unit', reason: 'Protects CLI metadata transport and action-specific help at the public parser boundary.' }, async () => {
  const { registerPluginCommands } = await import('../../../client/cli/src/plugin-commands.js')
  const action = { summary: 'Read one item', inputSchema: { type: 'object', required: ['id'] }, outputSchema: { type: 'object' }, examples: [{ description: 'Read item', values: { input: { id: 'item' } } }], errors: { 'not-found': 'No such item' } }
  const docs = { ...action, summary: 'Item operations', actions: { 'item.get': action } }
  const command = { componentId: 'example', componentVersion: '2.3.4', id: 'item-read', action: 'item.read', effect: 'read', inputContract: 'item.input', outputContract: 'item.output', documentation: docs,
    definition: { path: ['item', 'read'], description: 'Read items', options: [{ name: 'kind', type: 'string', description: 'Action', required: true }, { name: 'input', type: 'string', description: 'Input', required: true }] } }
  const { checkedCliContributions } = await import('../../../shared/plugin-validation/cli-contribution.js')
  const { componentId: _owner, componentVersion: _version, ...contribution } = command
  checkpoint.throws(() => checkedCliContributions([{ ...contribution, documentation: { ...docs, inputSchema: { invalid: undefined } } }]), /Invalid plugin CLI documentation/)
  checkpoint.throws(() => checkedCliContributions([{ ...contribution, documentation: { ...docs, actions: { 'item.get': { ...action, examples: 'invalid' } } } }]), /Invalid plugin CLI documentation/)
  await checkpoint.rejects(registerPluginCommands(new CliRegistry(), async () => ({
    commands: [{ ...command, documentation: { ...docs, summary: 'x'.repeat(128_001) } }],
  })), /Invalid plugin CLI documentation/)
  let executions = 0
  const registry = new CliRegistry()
  await registerPluginCommands(registry, async path => { if (path === '/api/cli/commands') return { commands: [command] }; executions++; throw new Error('unexpected execution') })
  const result = await registry.run(['business', 'item', 'read', '--kind', 'item.get', '--help', '--json'], 'teams')
  checkpoint.deepEqual((result.value as { documentation: unknown }).documentation, action)
  const inventory = await registry.run(['business', 'item', '--help', '--json'], 'teams')
  checkpoint.deepEqual(inventory.value, { commands: [{ path: ['business', 'item', 'read'], description: 'Read items', componentId: 'example', version: '2.3.4', effect: 'read' }] })
  const actions = await registry.run(['business', 'item', 'read', '--help', '--json'], 'teams')
  checkpoint.deepEqual((actions.value as { documentation: unknown }).documentation, { summary: 'Item operations', actions: { 'item.get': { summary: 'Read one item' } } })
  checkpoint.equal(JSON.parse(JSON.stringify(inventory.value)).commands[0].version, '2.3.4')
  await checkpoint.rejects(registerPluginCommands(new CliRegistry(), async () => ({ commands: [{ ...command, componentVersion: undefined }] })), /installed plugin CLI version/)
  checkpoint.match(String((await registry.run(['business', 'item', 'read', '--kind', 'item.get', '--help'], 'teams')).value), /Read one item/)
  await checkpoint.rejects(registry.run(['business', 'item', 'read', '--kind', 'item.missing', '--help'], 'teams'), CliUsageError)
  await checkpoint.rejects(registry.run(['business', 'item', 'read', '--kind', 'constructor', '--help'], 'teams'), CliUsageError)
  checkpoint.equal(executions, 0)
})

caseTest('CLI preserves literal arguments, boolean false and owner failures', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const registry = new CliRegistry()
  registry.register({ definition: {
    path: ['inspect'], description: 'Inspect', arguments: [{ name: 'value', description: 'Value', type: 'string' }],
    options: [{ name: 'enabled', description: 'Enabled', type: 'boolean' }],
  }, async execute(values) { return { exitCode: 0, value: { ...values } } } })
  checkpoint.deepEqual((await registry.run(['inspect', '--enabled=false', '--', '--json'], 'app')).value, { enabled: false, value: '--json' })
  const failure = new Error('owner failed')
  registry.register({ definition: { path: ['fail'], description: 'Failure' }, async execute() { throw failure } })
  await checkpoint.rejects(registry.run(['fail'], 'app'), error => error === failure)
  checkpoint.equal((await registry.run([], 'app')).exitCode, 0)
})

caseTest('CLI resolves only owner-declared local paths from its working directory before transport', { category: 'unit', reason: 'An unfamiliar plugin owns its file parameters; normalization must not inspect files, rewrite ordinary strings, or select a different source after errors.' }, async () => {
  const { resolve } = await import('node:path')
  const { registerPluginCommands } = await import('../../../client/cli/src/plugin-commands.js')
  const registry = new CliRegistry(), sent: unknown[] = []
  const command = { componentId: 'quartz', componentVersion: '1.2.3', id: 'inspect-file', action: 'file.inspect', effect: 'read', inputContract: 'file.in', outputContract: 'file.out', definition: {
    path: ['quartz', 'inspect-file'], description: 'Inspect a selected local file', arguments: [{ name: 'file', type: 'string', required: true, description: 'Selected file', resolvePath: 'cwd' }], options: [{ name: 'label', type: 'string', required: true, description: 'Literal label' }, { name: 'baseline', type: 'string', description: 'Selected baseline', resolvePath: 'cwd' }],
  } }
  await registerPluginCommands(registry, async (path, input) => {
    if (path === '/api/cli/commands') return { commands: [command] }
    sent.push(input); return { result: { status: 'rejected', error: { code: 'not-found', message: 'Selected file does not exist' } } }
  })
  const result = await registry.run(['business', 'quartz', 'inspect-file', './missing file.txt', '--baseline', '../baseline.json', '--label', '../literal', '--json'], 'teams')
  checkpoint.equal(result.exitCode, 1)
  checkpoint.deepEqual(sent, [{ componentId: 'quartz', commandId: 'inspect-file', values: { file: resolve('missing file.txt'), baseline: resolve('../baseline.json'), label: '../literal' } }])
  for (const file of ['', ' ', '\0']) await checkpoint.rejects(registry.run(['business', 'quartz', 'inspect-file', file, '--label', 'literal'], 'teams'), CliUsageError)
  checkpoint.equal(sent.length, 1, 'invalid paths must fail before transport; missing files must not trigger a retry')
  const help = await registry.run(['business', 'quartz', 'inspect-file', '--help', '--json'], 'teams')
  checkpoint.equal((help.value as { definition: { arguments: Array<{ resolvePath: string }> } }).definition.arguments[0].resolvePath, 'cwd')
  const { checkedCliContributions } = await import('../../../shared/plugin-validation/cli-contribution.js')
  const { componentId: _id, componentVersion: _version, ...contribution } = command
  checkpoint.throws(() => checkedCliContributions([{ ...contribution, definition: { ...command.definition, arguments: [{ ...command.definition.arguments[0], type: 'integer' }] } }]), /invalid or duplicate CLI parameter/)
})

flowTest('public CLI entrypoint returns usage and unhealthy exit codes without contacting other profiles', { category: 'business' }, async (flow, t) => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { mkdtemp, mkdir, realpath, rm, readdir, readFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-cli-entry-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'state'))
  const execute = promisify(execFile)
  const run = (...argv: string[]) => execute(process.execPath, ['--import', 'tsx', 'framework/client/cli/src/index.ts', '--installation', root, 'test', ...argv])
  const directory = join(root, 'logs/operations')
  await mkdir(directory, { recursive: true })
  const invoke = async (argv: string[], action: string, exitCode: number, checks: (assert: Assertions, work: () => Promise<Awaited<ReturnType<typeof run>>>) => Promise<void>) => {
    const before = new Set(await readdir(directory))
    let records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
    const operation = flow.operation({ name: 'client.cli.command', componentId: 'cli', terminal: exitCode === 0 ? 'ok' : 'error',
      read: () => records, operationId: () => records.find(record => record.kind === 'span' && record.name === 'client.cli.command')?.operationId,
      checkpoints: { result: { event: exitCode === 0 ? 'client.cli.result' : 'client.cli.rejected', attributes: { action, profile: 'test', exitCode } } } })
    await operation.checkpoint('result', async (assert: Assertions) => {
      await checks(assert, async () => {
        try { return await run(...argv) }
        finally {
          records = (await Promise.all((await readdir(directory)).filter(file => !before.has(file)).map(async file =>
            (await readFile(join(directory, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line))))).flat()
        }
      })
    })
  }
  await invoke(['--help'], 'help', 0, async (assert: Assertions, work) => { const output = (await work()).stdout; assert.match(output, /icode-teams-test restart/); assert.match(output, /icode-teams-test open/); assert.match(output, /icode-teams-test update-retry/) })
  await invoke(['update-retry', '--target-id', 'not-hex'], 'update-retry', 2, async (assert: Assertions, work) => { await assert.rejects(work(), error => (error as { code: number }).code === 2) })
  await invoke([], 'open', 1, async (assert: Assertions, work) => { await assert.rejects(work(), error => (error as { code: number }).code === 1) })
  await invoke(['not-a-command'], 'unknown', 2, async (assert: Assertions, work) => { await assert.rejects(work(), error => (error as { code: number }).code === 2) })
  await invoke(['status'], 'status', 1, async (assert: Assertions, work) => {
    await assert.rejects(work(), error => {
      const value = error as { code: number; stderr: string }
      assert.equal(value.code, 1)
      assert.match(value.stderr, /client-management.json/)
      return true
    })
  })
})

caseTest('browser launcher uses the configured UI address and reports launch failures', { category: 'unit', reason: 'Isolated OS command boundary; does not launch a real browser.' }, async () => {
  const calls: Array<{ file: string; args: string[] }> = []
  const run = async (file: string, args: string[]) => { calls.push({ file, args }); return { code: 0, stdout: '', stderr: '' } }
  for (const platform of ['darwin', 'linux', 'win32'] as const) await openBrowser('http://127.0.0.1:46833', { platform, run, systemRoot: 'C:/Windows' })
  checkpoint.deepEqual(calls[0], { file: '/usr/bin/open', args: ['http://127.0.0.1:46833/'] })
  checkpoint.deepEqual(calls[1], { file: 'xdg-open', args: ['http://127.0.0.1:46833/'] })
  checkpoint.equal(calls[2].args.at(-1), "Start-Process 'http://127.0.0.1:46833/'")
  await checkpoint.rejects(openBrowser('http://127.0.0.1:46833', { platform: 'linux', run: async () => ({ code: 1, stdout: '', stderr: 'no browser' }) }), /no browser/)
  await checkpoint.rejects(openBrowser('https://example.com', { platform: 'linux', run }), /invalid client UI address/)
  checkpoint.equal(calls.length, 3, 'invalid address cannot reach OS commands')
})

caseTest('restricted bound CLI filters directories and action schemas and refuses known commands outside the original grant', { category: 'unit', reason: 'Exercises actual inventory resolution, parser/help and server dispatch validation with an explicit restricted scope Owner; no business permissions are simulated as successful.' }, async () => {
  const { scopedPluginCliInventory } = await import('../../../shared/plugin-validation/cli-scope.js')
  const { resolvePluginCliCommand, resolvePluginCliScope, pluginCliInventory } = await import('../../../client/plugins/src/cli-commands.js')
  const detail = (summary: string) => ({ summary, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, examples: [], errors: {} })
  const manifest = { id: 'scope-owner', version: '1.0.0', business: 'business.js', hostApi: '5', cliScopeResolver: { action: 'scope.resolve', contractVersion: 1 as const, commands: [{ componentId: 'scope-owner', commandId: 'read' }] }, cliCommands: [
    { id: 'read', action: 'object.read', effect: 'read' as const, inputContract: 'in.v1', outputContract: 'out.v1', definition: { path: ['objects', 'read'], description: 'Read objects', options: [{ name: 'kind', type: 'string' as const, required: true, description: 'current, unrelated' }, { name: 'context', type: 'string' as const, required: true, description: 'Original scope' }] }, documentation: { ...detail('Read'), actions: { current: detail('Current object'), unrelated: detail('Unrelated private schema') } } },
    { id: 'delete', action: 'object.delete', effect: 'write' as const, inputContract: 'in.v1', outputContract: 'out.v1', definition: { path: ['objects', 'delete'], description: 'Delete', options: [{ name: 'operation-id', type: 'string' as const, required: true, description: 'Operation' }] } },
  ] }
  const binding = { componentId: manifest.id, reference: { request: 'original' } }
  const original = { contractVersion: 1 as const, revision: 'receipt-digest', mode: 'restricted' as const, commands: [{ componentId: manifest.id, commandId: 'read', actions: ['current'], fixedValues: { context: 'original-context' } }] }
  let scopeReads = 0
  const scope = await resolvePluginCliScope([manifest], binding, async (id, input) => { scopeReads++; checkpoint.equal(id, manifest.id); checkpoint.deepEqual(input, { action: 'scope.resolve', reference: binding.reference }); return original })
  checkpoint.equal(scopeReads, 1)
  const inventory = scopedPluginCliInventory(pluginCliInventory([manifest]), scope!)
  checkpoint.equal(inventory.length, 1); checkpoint.doesNotMatch(JSON.stringify(inventory), /unrelated|Unrelated|objects.delete/)
  checkpoint.equal(inventory[0].definition.options!.find(option=>option.name==='context')!.required,false)
  const runnable = new CliRegistry()
  runnable.register({ definition: inventory[0].definition, documentation: inventory[0].documentation, execute: async values => ({ exitCode: 0, value: resolvePluginCliCommand([manifest], { componentId: manifest.id, commandId: 'read', values }, scope) }) })
  checkpoint.deepEqual((await runnable.run(['objects','read','--kind','current','--json'],'teams')).value, { componentId: manifest.id, input: { action: 'object.read', values: { kind: 'current', context: 'original-context' } } })
  const registry = new CliRegistry()
  registry.register({ definition: inventory[0].definition, documentation: inventory[0].documentation, execute: async () => { throw new Error('Help cannot execute') } })
  const help = await registry.run(['objects', 'read', '--kind', 'current', '--help', '--json'], 'teams')
  checkpoint.match(JSON.stringify(help.value), /Current object/)
  await checkpoint.rejects(registry.run(['objects', 'read', '--kind', 'unrelated', '--help', '--json'], 'teams'), /unavailable/)
  checkpoint.deepEqual(resolvePluginCliCommand([manifest], { componentId: manifest.id, commandId: 'read', values: { kind: 'current' } }, scope), { componentId: manifest.id, input: { action: 'object.read', values: { kind: 'current', context: 'original-context' } } })
  for (const values of [{ kind: 'unrelated' }, { kind: 'current', context: 'forged' }]) checkpoint.throws(() => resolvePluginCliCommand([manifest], { componentId: manifest.id, commandId: 'read', values }, scope), /bound|capability/)
  checkpoint.throws(() => resolvePluginCliCommand([manifest], { componentId: manifest.id, commandId: 'delete', values: { 'operation-id': 'op' } }, scope), /unavailable/)
  await checkpoint.rejects(resolvePluginCliScope([], binding, async () => original), /missing|incompatible/)
  await checkpoint.rejects(resolvePluginCliScope([manifest], binding, async () => ({ ...original, commands: [{ componentId: manifest.id, commandId: 'delete' }] })), /exceeds/)
  await checkpoint.rejects(resolvePluginCliScope([manifest], binding, async () => ({ ...original, commands: [{ ...original.commands[0], inputContract: 'in.v2' }] })), /incompatible/)
  const dependency = { ...manifest, id: 'another-owner', pluginScope: { layer: 'business' as const, id: 'another-owner' }, cliScopeResolver: undefined, cliCommands: [{ ...manifest.cliCommands[0], definition: { ...manifest.cliCommands[0].definition, path: ['dependency', 'read'] } }], peerActions: ['object.read'] }
  const source = { ...manifest, pluginScope: { layer: 'business' as const, id: manifest.id }, cliScopeResolver: { ...manifest.cliScopeResolver, commands: [{ componentId: dependency.id, commandId: 'read' }] } }
  const dependentScope = { ...original, commands: [{ componentId: dependency.id, commandId: 'read', actions: ['current'] }] }
  await checkpoint.rejects(resolvePluginCliScope([source, dependency], binding, async () => dependentScope), /did not declare dependency/)
  const declared = { ...source, dependencies: [{ componentId: dependency.id, range: '>=1.0.0 <2.0.0-0', actions: ['object.read'] }] }
  checkpoint.equal((await resolvePluginCliScope([declared, dependency], binding, async () => dependentScope))!.commands.length, 1)
  await checkpoint.rejects(resolvePluginCliScope([declared, { ...dependency, version: '2.0.0' }], binding, async () => dependentScope), /requires/)
  await checkpoint.rejects(resolvePluginCliScope([declared, { ...dependency, peerActions: ['object.other'] }], binding, async () => dependentScope), /across/)
})

caseTest('default-context bound CLI exposes full business inventory with overridable session defaults', { category: 'unit', reason: 'Verifies unified default-context mode exposes all installed business commands, applies defaults only to declared options, and allows explicit overrides without 403.' }, async () => {
  const { scopedPluginCliInventory } = await import('../../../shared/plugin-validation/cli-scope.js')
  const { resolvePluginCliCommand, resolvePluginCliScope, pluginCliInventory } = await import('../../../client/plugins/src/cli-commands.js')
  const detail = (summary: string, required: string[] = []) => ({
    summary,
    inputSchema: { type: 'object', required, properties: { project: { type: 'string' }, context: { type: 'string' } } },
    outputSchema: { type: 'object' },
    examples: [],
    errors: {},
  })
  const ownerManifest = {
    id: 'scope-owner', version: '1.0.0', business: 'business.js', hostApi: '5',
    pluginScope: { layer: 'business' as const, id: 'scope-owner' },
    cliScopeResolver: { action: 'scope.resolve', contractVersion: 1 as const, commands: [{ componentId: 'scope-owner', commandId: 'read' }] },
    cliCommands: [
      {
        id: 'read', action: 'object.read', effect: 'read' as const, inputContract: 'in.v1', outputContract: 'out.v1',
        definition: { path: ['objects', 'read'], description: 'Read objects', options: [
          { name: 'kind', type: 'string' as const, required: true, description: 'current, unrelated' },
          { name: 'project', type: 'string' as const, required: true, description: 'Project ID' },
          { name: 'context', type: 'string' as const, required: true, description: 'Session context' },
        ] },
        documentation: { ...detail('Read', ['project', 'context']), actions: { current: detail('Current object', ['project', 'context']), unrelated: detail('Other action', ['project']) } },
      },
      {
        id: 'delete', action: 'object.delete', effect: 'write' as const, inputContract: 'in.v1', outputContract: 'out.v1',
        definition: { path: ['objects', 'delete'], description: 'Delete', options: [
          { name: 'project', type: 'string' as const, required: true, description: 'Project ID' },
          { name: 'operation-id', type: 'string' as const, required: true, description: 'Operation' },
        ] },
      },
    ],
  }
  const otherPlugin = {
    id: 'other-business', version: '1.0.0', business: 'business.js', hostApi: '5',
    pluginScope: { layer: 'business' as const, id: 'other-business' },
    cliCommands: [
      {
        id: 'list', action: 'other.list', effect: 'read' as const, inputContract: 'other.in.v1', outputContract: 'other.out.v1',
        definition: { path: ['other', 'list'], description: 'List other items', options: [
          { name: 'project', type: 'string' as const, required: true, description: 'Project ID' },
        ] },
      },
    ],
  }
  const manifests = [ownerManifest, otherPlugin]
  const binding = { componentId: ownerManifest.id, reference: { request: 'default-focus' } }

  const emptyCommandsScope = await resolvePluginCliScope(manifests, binding, async () => ({
    contractVersion: 1 as const,
    revision: 'focus-r1',
    defaultValues: { project: 'proj-default', 'unused-option': 'ignored' },
    commands: [],
  }))
  const fullInventory = scopedPluginCliInventory(pluginCliInventory(manifests), emptyCommandsScope!)
  checkpoint.equal(fullInventory.length, 3)
  checkpoint.deepEqual(fullInventory.map(c => `${c.componentId}/${c.id}`).sort(), ['other-business/list', 'scope-owner/delete', 'scope-owner/read'])

  const partialScope = await resolvePluginCliScope(manifests, binding, async () => ({
    contractVersion: 1 as const,
    revision: 'focus-r2',
    mode: 'default-context' as const,
    defaultValues: { project: 'proj-default', context: 'session-ctx', 'unused-option': 'ignored' },
    commands: [{ componentId: ownerManifest.id, commandId: 'read', actions: ['current'], fixedValues: { context: 'grant-ctx' } }],
  }))
  const scopedInv = scopedPluginCliInventory(pluginCliInventory(manifests), partialScope!)
  checkpoint.equal(scopedInv.length, 3)
  const readCmd = scopedInv.find(c => c.id === 'read')!
  checkpoint.equal(readCmd.definition.options!.find(o => o.name === 'project')!.required, false)
  checkpoint.equal(readCmd.definition.options!.find(o => o.name === 'context')!.required, false)
  checkpoint.equal(Object.hasOwn(readCmd.documentation!.actions!, 'unrelated'), true, 'default-context mode must not hide actions')
  const readInputProps = readCmd.documentation!.inputSchema.properties as Record<string, Record<string, unknown>>
  checkpoint.equal(readInputProps.project.const, undefined)
  checkpoint.equal(readInputProps.project.default, 'proj-default')
  checkpoint.equal(readInputProps.context.const, undefined)
  checkpoint.equal(readInputProps.context.default, 'grant-ctx')
  checkpoint.deepEqual(readCmd.documentation!.inputSchema.required, [])

  checkpoint.deepEqual(
    resolvePluginCliCommand(manifests, { componentId: 'scope-owner', commandId: 'read', values: { kind: 'current' } }, partialScope),
    { componentId: 'scope-owner', input: { action: 'object.read', values: { kind: 'current', project: 'proj-default', context: 'grant-ctx' } } },
  )
  checkpoint.deepEqual(
    resolvePluginCliCommand(manifests, { componentId: 'scope-owner', commandId: 'read', values: { kind: 'unrelated', project: 'proj-override', context: 'explicit-ctx' } }, partialScope),
    { componentId: 'scope-owner', input: { action: 'object.read', values: { kind: 'unrelated', project: 'proj-override', context: 'explicit-ctx' } } },
  )
  checkpoint.deepEqual(
    resolvePluginCliCommand(manifests, { componentId: 'scope-owner', commandId: 'delete', values: { 'operation-id': 'op-1' } }, partialScope),
    { componentId: 'scope-owner', input: { action: 'object.delete', values: { project: 'proj-default', 'operation-id': 'op-1' } } },
  )
  checkpoint.deepEqual(
    resolvePluginCliCommand(manifests, { componentId: 'other-business', commandId: 'list', values: {} }, partialScope),
    { componentId: 'other-business', input: { action: 'other.list', values: { project: 'proj-default' } } },
  )
  checkpoint.deepEqual(
    resolvePluginCliCommand(manifests, { componentId: 'other-business', commandId: 'list', values: { project: 'proj-other' } }, partialScope),
    { componentId: 'other-business', input: { action: 'other.list', values: { project: 'proj-other' } } },
  )
})

caseTest('plugin CLI metadata fixes owner/action and validates write identity and revision', { category: 'unit', reason: 'Validates the plugin-to-host metadata and value boundary without business fixtures.' }, async () => {
  const { checkedCliContributions } = await import('../../../shared/plugin-validation/cli-contribution.js')
  const { resolvePluginCliCommand } = await import('../../../client/plugins/src/cli-commands.js')
  const contribution = { id: 'context', action: 'context.get', effect: 'read' as const, inputContract: 'context.in.v1', outputContract: 'context.out.v1',
    definition: { path: ['collaboration', 'context', 'get'], description: 'Read a context', options: [{ name: 'project', type: 'string' as const, required: true, description: 'Project identity' }] } }
  const manifest = { id: 'sample-owner', version: '1.0.0', business: 'business.js', hostApi: '5', cliCommands: [contribution] }
  checkpoint.deepEqual(resolvePluginCliCommand([manifest], { componentId: 'sample-owner', commandId: 'context', values: { project: 'p1' } }),
    { componentId: 'sample-owner', input: { action: 'context.get', values: { project: 'p1' } } })
  checkpoint.throws(() => resolvePluginCliCommand([manifest], { componentId: 'other-owner', commandId: 'context', values: { project: 'p1' } }), /unavailable/)
  checkpoint.throws(() => resolvePluginCliCommand([manifest], { componentId: 'sample-owner', commandId: 'context', values: { project: 'p1', action: 'delete' } }), /undeclared/)
  checkpoint.throws(() => resolvePluginCliCommand([manifest], { componentId: 'sample-owner', commandId: 'context', action: 'delete', values: { project: 'p1' } }), /fields/)
  checkpoint.throws(() => resolvePluginCliCommand([manifest], { componentId: 'sample-owner', commandId: 'context', values: {} }), /Missing/)
  checkpoint.throws(() => checkedCliContributions([{ ...contribution, effect: 'write', requiresRevision: true }]), /operation-id/)
  checkpoint.doesNotThrow(() => checkedCliContributions([{ ...contribution, effect: 'write' }]))
  checkpoint.throws(() => checkedCliContributions([{ ...contribution, definition: { ...contribution.definition, path: ['start'] } }]), /Reserved/)

  const { pluginCliInventory } = await import('../../../client/plugins/src/cli-commands.js')
  const secondManifest = {
    id: 'other-owner',
    version: '2.0.0',
    business: 'business.js',
    hostApi: '5',
    cliCommands: [contribution],
  }
  checkpoint.throws(
    () => pluginCliInventory([manifest, secondManifest]),
    /conflicting CLI command: collaboration context get \(sample-owner@1\.0\.0 vs other-owner@2\.0\.0\)/,
  )
  const prefixManifest = {
    id: 'prefix-owner',
    version: '3.0.0',
    business: 'business.js',
    hostApi: '5',
    cliCommands: [{
      ...contribution,
      id: 'context-parent',
      definition: { ...contribution.definition, path: ['collaboration', 'context'] },
    }],
  }
  checkpoint.throws(
    () => pluginCliInventory([manifest, prefixManifest]),
    /conflicting CLI command: collaboration context \(conflicts with collaboration context get: sample-owner@1\.0\.0 vs prefix-owner@3\.0\.0\)/,
  )
})

caseTest('real Core routes only declared plugin CLI commands behind the local credential', { category: 'unit', reason: 'Exercises native plugin loading and the actual bound CLI subprocess/public HTTP transport with production-scale scoped action documentation; business authorization remains in its owner.', timeout: 60_000 }, async () => {
  const { startCore } = await import('../../../client/core/src/runtime.js')
  const { mkdtemp, mkdir, writeFile, rm, realpath, readdir, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-plugin-cli-')))
  const artifactPath = join(root, 'bundle')
  await mkdir(artifactPath)
  const manifest = { id: 'cli-owner', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs',
    cliCommands: [{ id: 'read', action: 'context.get', effect: 'read' as const, inputContract: 'read.in.v1', outputContract: 'read.out.v1',
      definition: { path: ['collaboration', 'context'], description: 'Read business context', arguments: [{ name: 'id', type: 'string' as const, required: true, description: 'Object ID' }] } }] }
  const createOutput = { type: 'object', properties: { value: { description: 'Write receipt fields. '.repeat(61) } } }
  const alternateOutput = { type: 'object', properties: { other: { type: 'string' } } }
  const createDocs = {
    summary: 'Create a task', inputSchema: { type: 'object', required: ['context'], properties: { context: { type: 'string' }, input: { description: 'Task payload fields. '.repeat(150) } } },
    outputSchema: createOutput, examples: [{ description: 'Create a task with a title', values: { kind: 'task.create', input: '{"title":"Example"}', 'operation-id': 'example' } }],
    errors: { 'permission-denied': 'You cannot create a task in this project' },
  }
  const allowed = ['task.create', ...Array.from({ length: 20 }, (_, index) => 'task.update-' + index), 'task.archive']
  const actions = Object.fromEntries([...allowed, 'task.forbidden'].map(kind => [kind, {
    ...createDocs, summary: kind === 'task.create' ? createDocs.summary : kind,
    outputSchema: structuredClone(kind === 'task.archive' ? alternateOutput : createOutput),
    examples: createDocs.examples.map(example => ({ ...example, values: { ...example.values, kind } })),
  }]))
  const taskCommand = {
    id: 'task-write', action: 'task.write', effect: 'write' as const, inputContract: 'task.in.v1', outputContract: 'task.out.v1',
    definition: { path: ['collaboration', 'task', 'write'], description: 'Write tasks', options: [
      { name: 'kind', type: 'string' as const, required: true, description: 'Action' },
      { name: 'context', type: 'string' as const, required: true, description: 'Original context' },
      { name: 'operation-id', type: 'string' as const, required: true, description: 'Operation identity' },
    ] },
    documentation: { ...createDocs, summary: 'Task writes', examples: [], actions },
  }
  const grant = { contractVersion: 1, revision: 'fixture', mode: 'restricted', commands: [
    { componentId: manifest.id, commandId: taskCommand.id, actions: allowed, fixedValues: { context: 'original-context' } },
  ] }
  const defaultContextGrant = { contractVersion: 1, revision: 'default-fixture', mode: 'default-context', defaultValues: { context: 'default-session-context' }, commands: [] }
  const scopedManifest = { ...manifest, cliCommands: [...manifest.cliCommands, taskCommand],
    cliScopeResolver: { contractVersion: 1 as const, action: 'scope.resolve', commands: [{ componentId: manifest.id, commandId: taskCommand.id }] } }
  await writeFile(join(artifactPath, 'manifest.json'), JSON.stringify(scopedManifest))
  await writeFile(join(artifactPath, 'contract.mjs'), 'export const version = 1')
  await writeFile(join(artifactPath, 'business.mjs'), `export const version='1.0.0'; export default ctx=>ctx.provide('cli-owner',{version,health:()=>true,call:async input=>{if(input.action==='scope.resolve'&&input.reference.request==='original')return ${JSON.stringify(grant)};if(input.action==='scope.resolve'&&input.reference.request==='default-context')return ${JSON.stringify(defaultContextGrant)};if(input.action==='task.write')return {status:'ok',value:input.values};if(input.action!=='context.get')throw new Error('undeclared action');if(input.values.id==='private')return {status:'rejected',error:{code:'permission-denied',message:'business permission denied'}};return {status:'ok',value:{id:input.values.id}}}})`)
  const { randomBytes } = await import('node:crypto')
  const { waitForTraceOperation, assertTraceOperation } = await import('../../../../engineering/testing/trace.js')
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const core = await startCore({ port: 0, credential: 'test-cli-credential', dataDir: root, initialBundles: [{ manifest: scopedManifest, artifactPath }], recordTelemetry: record => records.push(record) })
  let lastTrace = '', lastParent = ''
  const request = (path: string, input?: unknown, credential = 'test-cli-credential') => {
    lastTrace = randomBytes(16).toString('hex'); lastParent = randomBytes(8).toString('hex')
    return fetch(`http://127.0.0.1:${core.port}${path}`, {
      method: input === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', traceparent: `00-${lastTrace}-${lastParent}-01` }, body: input === undefined ? undefined : JSON.stringify(input),
    })
  }
  try {
    checkpoint.equal((await request('/api/cli/commands', undefined, 'wrong')).status, 401)
    const registry = new CliRegistry()
    const { registerPluginCommands } = await import('../../../client/cli/src/plugin-commands.js')
    await registerPluginCommands(registry, async (path, input) => {
      const response = await request(path, input)
      const value = await response.json() as { error?: string }
      if (!response.ok) throw new Error(value.error)
      return value
    })
    checkpoint.deepEqual((await registry.run(['business', 'collaboration', 'context', 'object-1', '--json'], 'teams')).value, { status: 'ok', value: { id: 'object-1' } })
    const http = await waitForTraceOperation(() => records, { name: 'core.local_api', componentId: 'client-core', traceId: lastTrace, status: 'ok' })
    checkpoint.equal(http.parentSpanId, lastParent)
    const owner = assertTraceOperation(records, { name: 'plugin.call', componentId: 'cli-owner', traceId: lastTrace, status: 'ok' })
    checkpoint.equal(owner.parentSpanId, http.spanId)
    checkpoint.equal((await registry.run(['business', 'collaboration', 'context', 'private'], 'teams')).exitCode, 1)
    checkpoint.equal((await request('/api/cli/execute', { componentId: 'cli-owner', commandId: 'missing', values: {} })).status, 400)
    checkpoint.equal((await request('/api/cli/execute', { componentId: 'cli-owner', commandId: 'read', values: { id: 'object-1', actor: 'admin' } })).status, 400)
    await mkdir(join(root, 'state'))
    await writeFile(join(root, 'state/client-management.json'), JSON.stringify({ schemaVersion: 1, profile: 'test', root, platform: process.platform, scope: 'user',
      owner: await currentInstallationOwner(), serviceDirectory: join(root, 'services'), commandPath: join(root, 'icode-teams-test') }))
    await writeFile(join(root, 'state/client.env'), `ICODE_PROFILE=test\nICODE_INSTALL_ROOT=${root}\nICODE_DAEMON_PORT=${core.port === 31001 ? 31003 : 31001}\nICODE_UI_PORT=${core.port === 31002 ? 31004 : 31002}\nICODE_CORE_PORT=${core.port}\nICODE_LOCAL_CREDENTIAL=test-cli-credential\n`)
    const { execFile } = await import('node:child_process'), { promisify } = await import('node:util')
    const childTrace = randomBytes(16).toString('hex')
    const executeCli = promisify(execFile)
    const child = await executeCli(process.execPath, ['--import', 'tsx', 'framework/client/cli/src/index.ts', '--installation', root, 'test', 'business', 'collaboration', 'context', 'object-from-child', '--json'],
      { env: { ...process.env, ICODE_DATA_DIR: root, ICODE_PROFILE: 'test', ICODE_INSTALL_ROOT: root, ICODE_INSTALL_TRACEPARENT: `00-${childTrace}-${randomBytes(8).toString('hex')}-01` } })
    checkpoint.deepEqual(JSON.parse(child.stdout), { status: 'ok', value: { id: 'object-from-child' } })
    const journal = join(root, 'logs/operations')
    const childRecords = (await Promise.all((await readdir(journal)).filter(file => file.endsWith('.ndjson')).map(async file =>
      (await readFile(join(journal, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line))))).flat()
    const cli = assertTraceOperation(childRecords, { name: 'client.cli.command', componentId: 'cli', traceId: childTrace, status: 'ok' })
    const childHttp = await waitForTraceOperation(() => records.filter(record => record.attributes?.['url.path'] === '/api/cli/execute'), { name: 'core.local_api', componentId: 'client-core', traceId: childTrace, status: 'ok' })
    checkpoint.equal(childHttp.parentSpanId, cli.spanId)
    checkpoint.equal(assertTraceOperation(records, { name: 'plugin.call', componentId: 'cli-owner', traceId: childTrace, status: 'ok' }).parentSpanId, childHttp.spanId)

    const binding = JSON.stringify({ componentId: manifest.id, reference: { request: 'original' } })
    const boundCli = async (...args: string[]) => JSON.parse((await executeCli(process.execPath,
      ['--import', 'tsx', 'framework/client/cli/src/index.ts', '--installation', root, 'test', ...args],
      { env: { ...process.env, ICODE_DATA_DIR: root, ICODE_PROFILE: 'test', ICODE_INSTALL_ROOT: root, ICODE_PLUGIN_CLI_BINDING: binding } },
    )).stdout)
    const path = ['business', ...taskCommand.definition.path]
    const catalog = await boundCli('--help', '--json')
    checkpoint.deepEqual(catalog.commands.map((command: { path: string[] }) => command.path), [path])
    const help = await boundCli(...path, '--kind', 'task.create', '--help', '--json')
    checkpoint.deepEqual(help.documentation, { ...createDocs, inputSchema: { ...createDocs.inputSchema, required: [],
      properties: { ...createDocs.inputSchema.properties, context: { type: 'string', const: 'original-context', description: 'Fixed by the original business session; may be omitted.' } },
    } })
    const inventoryResponse = await fetch(`http://127.0.0.1:${core.port}/api/cli/commands`, { headers: {
      authorization: 'Bearer test-cli-credential', 'x-icode-cli-binding': Buffer.from(binding).toString('base64url'),
    } })
    checkpoint.equal(inventoryResponse.status, 200)
    const { commands } = await inventoryResponse.json() as { commands: typeof taskCommand[] }
    checkpoint.deepEqual(commands[0].documentation.outputSchema, { anyOf: [createOutput, alternateOutput] })
    await checkpoint.rejects(boundCli(...path, '--kind', 'task.forbidden', '--help', '--json'), /action documentation unavailable/)
    checkpoint.deepEqual(await boundCli(...path, '--kind', 'task.create', '--operation-id', 'op', '--json'),
      { status: 'ok', value: { kind: 'task.create', 'operation-id': 'op', context: 'original-context' } })
    const denied = (message: string) => (error: { code?: number; stdout: string }) => {
      const payload = JSON.parse(error.stdout)
      return error.code === 1 && payload.status === 'rejected' && payload.error?.code === 'permission-denied' && payload.error?.message === message
    }
    await checkpoint.rejects(boundCli(...path, '--kind', 'task.forbidden', '--operation-id', 'op', '--json'), denied('Command or action is outside the bound business capability'))
    await checkpoint.rejects(boundCli(...path, '--kind', 'task.create', '--operation-id', 'op', '--context', 'forged', '--json'), denied('Command parameter differs from the bound capability: context'))

    const defaultBinding = JSON.stringify({ componentId: manifest.id, reference: { request: 'default-context' } })
    const defaultBoundCli = async (...args: string[]) => JSON.parse((await executeCli(process.execPath,
      ['--import', 'tsx', 'framework/client/cli/src/index.ts', '--installation', root, 'test', ...args],
      { env: { ...process.env, ICODE_DATA_DIR: root, ICODE_PROFILE: 'test', ICODE_INSTALL_ROOT: root, ICODE_PLUGIN_CLI_BINDING: defaultBinding } },
    )).stdout)
    const fullCatalog = await defaultBoundCli('--help', '--json')
    checkpoint.deepEqual(
      fullCatalog.commands.map((command: { path: string[] }) => command.path),
      [['business', 'collaboration', 'context'], path],
    )
    checkpoint.deepEqual(await defaultBoundCli(...path, '--kind', 'task.forbidden', '--operation-id', 'op', '--json'),
      { status: 'ok', value: { kind: 'task.forbidden', 'operation-id': 'op', context: 'default-session-context' } })
    checkpoint.deepEqual(await defaultBoundCli(...path, '--kind', 'task.create', '--operation-id', 'op', '--context', 'overridden', '--json'),
      { status: 'ok', value: { kind: 'task.create', 'operation-id': 'op', context: 'overridden' } })
    checkpoint.deepEqual(await defaultBoundCli('business', 'collaboration', 'context', 'other-obj', '--json'),
      { status: 'ok', value: { id: 'other-obj' } })
  } finally { await core.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('source CLI launcher binds its runner address and private credential files across working directories', {
  category: 'harness', reason: 'Executes the generated source launcher with real Node/tsx and argument forwarding; moved Core origins must fail rather than silently address another local environment.',
}, async () => {
  const { writeSourceClientLauncher } = await import('../../../../engineering/development/local-credential.js')
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { promisify } = await import('node:util')
  const { execFile } = await import('node:child_process')
  const root = await mkdtemp(join(tmpdir(), 'source cli binding ')), run = promisify(execFile)
  try {
    const secret = 'test-private-source-credential'
    await writeFile(join(root, 'local-credential'), secret, { mode: 0o600 })
    await writeFile(join(root, 'local-core-url'), 'http://127.0.0.1:51234')
    const launcher = await writeSourceClientLauncher(root, 'http://127.0.0.1:51234')
    checkpoint.equal(launcher.profile, 'source')
    const { isCurrentSourceCli } = await import('../../../client/application/src/source-cli-launcher.js')
    checkpoint.equal(await isCurrentSourceCli(launcher), true)
    checkpoint.equal(await isCurrentSourceCli({ ...launcher, sourceBinding: undefined }), false)
    checkpoint.equal(await isCurrentSourceCli({ ...launcher, invocation: { ...launcher.invocation, args: ['--import', launcher.invocation.args[1], join(root, 'client-cli-1.0.17.mjs')] } }), false)
    const entry = join(root, 'source-client-cli.mjs'), original = await readFile(entry, 'utf8')
    await writeFile(entry, original + '// altered source binding\n')
    await checkpoint.rejects(isCurrentSourceCli(launcher), /differs from its declared source binding/)
    await writeFile(entry, original)
    checkpoint.equal((await readFile(join(root, 'source-client-cli.mjs'), 'utf8')).includes(secret), false)
    const env: NodeJS.ProcessEnv = { ...process.env, ICODE_DATA_DIR: root }; delete env.ICODE_INSTALL_ROOT
    const help = await run(launcher.invocation.command, [...launcher.invocation.args, 'local-state', '--help'], { cwd: tmpdir(), env })
    checkpoint.match(help.stdout, /Read Core local state/)
    if (process.platform !== 'win32') checkpoint.match((await run(launcher.commandPath, ['local-state', '--help'], { cwd: tmpdir(), env })).stdout, /Read Core local state/)
    await writeFile(join(root, 'local-core-url'), 'http://127.0.0.1:51235')
    await checkpoint.rejects(run(launcher.invocation.command, [...launcher.invocation.args, 'local-state', '--help'], { cwd: tmpdir(), env }), /Source Core binding changed/)
    await checkpoint.rejects(writeSourceClientLauncher(root, 'https://example.com'), /local Core origin/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('source Core admits API 9 only with its verified actual source CLI while API 8 accepts legacy and missing bindings', { category: 'unit', reason: 'Starts real Core/Workers against source launcher bindings; even an explicit CLI9 host override cannot grant a legacy or unknown executable capability. No user client or database is touched.', timeout: 30000 }, async () => {
  const { startCore } = await import('../../../client/core/src/runtime.js'), { writeSourceClientLauncher } = await import('../../../../engineering/development/local-credential.js')
  const { uiApiCapabilityComponentIds } = await import('../../../../engineering/release/contracts/ui-api.js')
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'source-cli-admission-')), directory = join(root, 'artifact')
  await mkdir(directory)
  const manifest = { id: 'source-cli-admission', version: '1.0.0', hostApi: '5', uiApi: '9', ui: 'ui.js', business: 'business.js', contract: 'contract.js', uiExtensions: { provides: [], consumes: [] }, contributions: [] }
  await writeFile(join(directory, 'business.js'), `export const version='1.0.0'; export default ctx => { ctx.provide('source-cli-admission', { version, health: () => true, call: input => input }); }`)
  await writeFile(join(directory, 'ui.js'), 'export default () => {}'); await writeFile(join(directory, 'contract.js'), 'export {}')
  const current = await writeSourceClientLauncher(join(root, 'launcher'), 'http://127.0.0.1:51234')
  const legacy: import('../../../shared/plugin-contracts/client-service.js').ClientPluginLauncher = { root: current.root, profile: 'source', commandPath: current.commandPath, invocation: { command: process.execPath, args: [join(root, 'client-cli-1.0.17.mjs')] } }
  try {
    for (const [kind, launcher] of [['missing', undefined], ['legacy', legacy], ['current', current]] as const) {
      const core = await startCore({ credential: 'source-test', dataDir: join(root, kind), sourceLauncher: launcher, sourceUiHostCapabilities: () => uiApiCapabilityComponentIds.map(componentId => ({ componentId, version: '1.0.18', hostApi: 'component-v1', supportedUiApis: ['8', '9'] })) })
      try {
        const apply = async (uiApi: string) => { const candidate = { ...manifest, uiApi }; await writeFile(join(directory, 'manifest.json'), JSON.stringify(candidate)); await writeFile(join(directory, 'ui.js'), `export const version=${JSON.stringify(candidate.version)},uiApi=${JSON.stringify(uiApi)},uiExtensions=${JSON.stringify(candidate.uiExtensions)},contributions=[];export default () => {}`); const response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, { method: 'POST', headers: { authorization: 'Bearer source-test', 'content-type': 'application/json' }, body: JSON.stringify({ manifest: candidate, artifactPath: directory }) }); return { status: response.status, value: await response.json() } }
        const result = await apply('9')
        if (kind === 'current') checkpoint.equal(result.status, 200, JSON.stringify(result.value))
        else { checkpoint.equal(result.status, 400); checkpoint.match(result.value.error, /client-cli.*does not declare support/); const legacyResult = await apply('8'); checkpoint.equal(legacyResult.status, 200, JSON.stringify(legacyResult.value)) }
      } finally { await core.close() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})


caseTest('CLI version reports product identity and rejects unknown versions and invalid arguments', { category: 'unit', reason: 'Exercises the real CLI process against a controlled HTTP state boundary, without installing or starting client services.' }, async () => {
  const { createServer } = await import('node:http')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  let productVersion: unknown = { version: '3.2.1', status: 'verified', differences: [] }
  const server = createServer((request, response) => {
    if (request.url === '/api/local-state') {
      checkpoint.equal(request.headers.authorization, 'Bearer version-test')
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ connected: true, components: [{ id: 'client-core', version: '9.9.9' }], productVersion }))
    } else { response.end('{}') }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const coreUrl = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`
  const run = (...args: string[]) => promisify(execFile)(process.execPath, ['--import', 'tsx', 'framework/client/cli/src/index.ts', ...args], {
    env: { ...process.env, ICODE_PLUGIN_CLI_BINDING: '', ICODE_CORE_URL: coreUrl, ICODE_LOCAL_CREDENTIAL: 'version-test' },
  })
  try {
    checkpoint.equal((await run('--version')).stdout.trim(), '3.2.1')
    checkpoint.equal((await run('version')).stdout.trim(), '3.2.1')
    productVersion = { version: '3.2.1', status: 'modified', differences: ['client-core'] }
    checkpoint.equal((await run('--version')).stdout.trim(), '3.2.1 · 组件有差异')
    productVersion = { status: 'unconfirmed', differences: [] }
    await checkpoint.rejects(run('--version'), error => {
      const failure = error as { code: number; stderr: string }
      checkpoint.equal(failure.code, 1)
      checkpoint.match(failure.stderr, /Client product version is not confirmed/)
      return true
    })
    await checkpoint.rejects(run('--version', 'extra'), error => (error as { code: number }).code === 2)
    checkpoint.match((await run('--help')).stdout, /--version/)
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  await checkpoint.rejects(run('--version'), error => (error as { code: number }).code === 1)
})

flowTest('packaged client-cli bridges bound business commands and synchronous or asynchronous hooks without tsx', { category: 'business', timeout: 60_000 }, async flow => {
  const { build } = await import('esbuild')
  const { buildNodeArtifact } = await import('../../../../engineering/release/build/node-artifact.js')
  const { startCore } = await import('../../../client/core/src/runtime.js')
  const { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, access } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-packaged-cli-bridge-')))
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  let cliJournalRecords: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const targetSpan = () => cliJournalRecords.find(record => record.kind === 'span' && record.name === 'client.cli.command' && record.componentId === 'cli' && record.attributes?.action === 'business')
  const operation = flow.operation({
    name: 'client.cli.command', componentId: 'cli', terminal: 'ok',
    read: () => {
      const span = targetSpan()
      return span ? cliJournalRecords.filter(record => record.operationId === span.operationId) : cliJournalRecords
    },
    operationId: () => targetSpan()?.operationId,
    checkpoints: { bridged: { event: 'client.cli.result', attributes: { action: 'business', profile: 'test', exitCode: 0 } } },
  })
  await operation.checkpoint('bridged', async (assert: Assertions) => {
    let core: Awaited<ReturnType<typeof startCore>> | undefined
    try {
      const packagedDir = join(root, 'packaged')
      await mkdir(packagedDir, { recursive: true })
      const worker = await build({
        entryPoints: ['framework/shared/plugin-isolation/plugin-worker.ts'],
        bundle: true, platform: 'node', format: 'cjs', target: 'node22', write: false, minify: true, keepNames: true,
      })
      const workerSource = worker.outputFiles[0]?.text
      assert.ok(workerSource, 'inline plugin worker bundle must emit source')
      await buildNodeArtifact(
        { 'cli/index': 'framework/client/cli/src/index.ts' },
        packagedDir,
        '2.0.0',
        { __ICODE_PLUGIN_WORKER_SOURCE__: JSON.stringify(workerSource) },
      )
      const cliEntry = join(packagedDir, 'cli/index.js')

      const ownerDir = join(root, 'owner-bundle'), hookDir = join(root, 'hook-bundle')
      await mkdir(ownerDir); await mkdir(hookDir)
      const command = {
        id: 'task-run', action: 'task.run', effect: 'write' as const, inputContract: 'task.in.v1', outputContract: 'task.out.v1',
        definition: { path: ['workspace', 'task'], description: 'Run bound task command', options: [
          { name: 'kind', type: 'string' as const, required: true, description: 'Action' },
          { name: 'project', type: 'string' as const, required: true, description: 'Bound project' },
          { name: 'operation-id', type: 'string' as const, required: true, description: 'Operation id' },
        ] },
        documentation: {
          summary: 'Bound task operations',
          inputSchema: { type: 'object', required: ['project'], properties: { project: { type: 'string' } } },
          outputSchema: { type: 'object' }, examples: [], errors: {},
          actions: { 'task.sync': { summary: 'Sync bound task', inputSchema: { type: 'object', required: ['project'], properties: { project: { type: 'string' } } }, outputSchema: { type: 'object' }, examples: [], errors: {} } },
        },
      }
      const ownerManifest = {
        id: 'cli-bound-owner', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs',
        cliCommands: [command],
        cliScopeResolver: { contractVersion: 1 as const, action: 'scope.resolve', commands: [{ componentId: 'cli-bound-owner', commandId: command.id }] },
      }
      await writeFile(join(ownerDir, 'manifest.json'), JSON.stringify(ownerManifest))
      await writeFile(join(ownerDir, 'contract.mjs'), 'export const version = 1')
      await writeFile(join(ownerDir, 'business.mjs'), `export const version='1.0.0'; export default ctx => ctx.provide('cli-bound-owner', {
        version, health: () => true,
        call: async input => {
          if (input.action === 'scope.resolve' && input.reference?.session === 'bound-1') {
            return { contractVersion: 1, revision: 'r1', commands: [{ componentId: 'cli-bound-owner', commandId: 'task-run', actions: ['task.sync'], fixedValues: { project: 'proj-alpha' } }] }
          }
          if (input.action === 'task.run') return { status: 'ok', value: input.values }
          throw new Error('unexpected action ' + String(input.action))
        }
      })`)

      const hookManifest = { id: 'hook-management', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs' }
      await writeFile(join(hookDir, 'manifest.json'), JSON.stringify(hookManifest))
      await writeFile(join(hookDir, 'contract.mjs'), 'export const api = "1"')
      await writeFile(join(hookDir, 'business.mjs'), `export const version='1.0.0'; export default ctx => ctx.provide('hook-management', {
        version, health: () => true,
        call: async input => {
          if (input.action !== 'hooks.deliver') throw new Error('unexpected hook action ' + String(input.action))
          if (input.event === 'pre-commit-decision') return { status: 'delivered', exitCode: 0, decision: { action: 'allow', system_reminder: 'checked:' + input.registrationId }, stdout: 'guard-ok\\n', stderr: '' }
          if (input.event === 'pre-commit-block') return { status: 'delivered', exitCode: 3, stdout: '', stderr: 'blocked-by-owner\\n' }
          return { status: 'delivered' }
        }
      })`)

      await mkdir(join(root, 'state'))
      core = await startCore({
        port: 0, credential: 'packaged-cli-secret', dataDir: root,
        initialBundles: [{ manifest: ownerManifest, artifactPath: ownerDir }, { manifest: hookManifest, artifactPath: hookDir }],
        recordTelemetry: record => records.push(record),
      })
      const corePort = core.port
      await writeFile(join(root, 'state/client-management.json'), JSON.stringify({
        schemaVersion: 1, profile: 'test', root, platform: process.platform, scope: 'user',
        owner: await currentInstallationOwner(), serviceDirectory: join(root, 'services'), commandPath: join(root, 'icode-teams-test'),
      }))
      await writeFile(join(root, 'state/client.env'), `ICODE_PROFILE=test\nICODE_INSTALL_ROOT=${root}\nICODE_DAEMON_PORT=${corePort === 31001 ? 31003 : 31001}\nICODE_UI_PORT=${corePort === 31002 ? 31004 : 31002}\nICODE_CORE_PORT=${corePort}\nICODE_LOCAL_CREDENTIAL=packaged-cli-secret\n`)

      const binding = JSON.stringify({ componentId: 'cli-bound-owner', reference: { session: 'bound-1' } })
      const runPackaged = async (argv: string[], extraEnv: Record<string, string> = {}) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          ICODE_DATA_DIR: root, ICODE_PROFILE: 'test', ICODE_INSTALL_ROOT: root,
          ICODE_CORE_URL: `http://127.0.0.1:${corePort}`,
          ICODE_PLUGIN_CLI_BINDING: binding,
          ...extraEnv,
        }
        delete env.NODE_OPTIONS
        delete env.NODE_PATH
        try {
          const out = await promisify(execFile)(process.execPath, [cliEntry, '--installation', root, 'test', ...argv], { cwd: root, env, timeout: 15_000 })
          return { code: 0, stdout: out.stdout, stderr: out.stderr }
        } catch (error) {
          const failure = error as { code?: number; stdout?: string; stderr?: string }
          return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
        }
      }

      const businessOut = await runPackaged(['business', 'workspace', 'task', '--kind', 'task.sync', '--operation-id', 'op-1', '--json'])
      assert.equal(businessOut.code, 0, businessOut.stderr)
      assert.deepEqual(JSON.parse(businessOut.stdout), { status: 'ok', value: { kind: 'task.sync', project: 'proj-alpha', 'operation-id': 'op-1' } })
      const journalDir = join(root, 'logs/operations')
      cliJournalRecords = (await Promise.all((await readdir(journalDir)).filter(file => file.endsWith('.ndjson')).map(async file =>
        (await readFile(join(journalDir, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))).flat()

      const forbiddenMgmt = await runPackaged(['local-state'])
      assert.equal(forbiddenMgmt.code, 2)
      assert.match(forbiddenMgmt.stderr, /This session exposes only its bound business commands/)

      const payloadFile = join(root, 'hook-payload.json'), resultFile = join(root, 'hook-result.json')
      await writeFile(payloadFile, JSON.stringify({ stagedFiles: 2 }))
      await writeFile(resultFile, '')
      const syncDecision = await runPackaged([
        'hooks', 'handler', '--registration', 'teams.owner.guard', '--event', 'pre-commit-decision',
        '--deadline-ms', '30000', '--payload-file', payloadFile, '--result-file', resultFile,
      ])
      assert.equal(syncDecision.code, 0, syncDecision.stderr)
      assert.equal(syncDecision.stdout, 'guard-ok\n')
      assert.deepEqual(JSON.parse(await readFile(resultFile, 'utf8')), { action: 'allow', system_reminder: 'checked:teams.owner.guard' })

      const syncBlocked = await runPackaged([
        'hooks', 'handler', '--registration', 'teams.owner.guard', '--event', 'pre-commit-block', '--deadline-ms', '30000',
      ])
      assert.equal(syncBlocked.code, 3)
      assert.equal(syncBlocked.stderr, 'blocked-by-owner\n')

      const syncBudgetExpired = await runPackaged([
        'hooks', 'handler', '--registration', 'teams.owner.guard', '--event', 'pre-commit-decision', '--deadline-ms', '1',
      ])
      assert.equal(syncBudgetExpired.code, 124)

      const asyncDeliver = await runPackaged([
        'hooks', 'deliver', '--registration', 'teams.owner.audit', '--event', 'post-commit', '--payload-file', payloadFile,
      ])
      assert.equal(asyncDeliver.code, 0, asyncDeliver.stderr)
      assert.equal(JSON.parse(asyncDeliver.stdout).status, 'delivered')

      const offlineMarker = join(root, 'offline-never-touched')
      await writeFile(join(root, 'local-handler.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(offlineMarker)}, 'ran-offline');`)
      await core.close()
      core = undefined

      const syncOffline = await runPackaged([
        'hooks', 'handler', '--registration', 'teams.owner.guard', '--event', 'pre-commit-decision', '--deadline-ms', '30000',
      ])
      assert.equal(syncOffline.code, 125)
      await assert.rejects(access(offlineMarker), { code: 'ENOENT' })
    } finally {
      await core?.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

caseTest('GET /api/cli/commands serves consistent cached inventory across repeated reads and invalidates on disable/enable', {
  category: 'unit',
  reason: 'Verifies Core CLI command inventory cache consistency and immediate invalidation when bundle catalog changes without timing assumptions.',
  timeout: 30_000,
}, async () => {
  const { startCore } = await import('../../../client/core/src/runtime.js')
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'icode-cli-cache-'))
  const bundleDir = join(root, 'bundle')
  await (await import('node:fs/promises')).mkdir(bundleDir, { recursive: true })
  const manifest = {
    id: 'cli-cache-probe',
    version: '1.0.0',
    hostApi: '5' as const,
    business: 'business.mjs',
    contract: 'contract.mjs',
    cliCommands: [{
      id: 'ping',
      action: 'cli.ping',
      effect: 'read' as const,
      inputContract: 'probe.in.v1',
      outputContract: 'probe.out.v1',
      definition: { path: ['cache-probe', 'ping'], description: 'Ping probe' },
    }],
  }
  await writeFile(join(bundleDir, 'business.mjs'), `export const version='1.0.0'; export default ctx => { ctx.provide('cli-cache-probe', { version, health: () => true, call: async () => ({ status: 'ok', value: { pong: true } }) }) }`)
  await writeFile(join(bundleDir, 'contract.mjs'), 'export {}')
  await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(manifest))
  const core = await startCore({ port: 0, credential: 'cli-cache-cred', dataDir: join(root, 'core'), initialBundles: [{ manifest, artifactPath: bundleDir }] })
  const base = `http://127.0.0.1:${core.port}`
  const headers = { authorization: 'Bearer cli-cache-cred' }
  try {
    const first = await (await fetch(`${base}/api/cli/commands`, { headers })).text()
    const second = await (await fetch(`${base}/api/cli/commands`, { headers })).text()
    checkpoint.equal(second, first, 'repeated unscoped /api/cli/commands reads return byte-identical cached payload')
    checkpoint.equal(JSON.parse(first).commands.some((c: { componentId: string }) => c.componentId === 'cli-cache-probe'), true)

    const disableRes = await fetch(`${base}/api/extensions/cli-cache-probe/disable`, { method: 'POST', headers })
    checkpoint.equal(disableRes.status, 200)
    const afterDisable = await (await fetch(`${base}/api/cli/commands`, { headers })).json() as { commands: Array<{ componentId: string }> }
    checkpoint.equal(afterDisable.commands.some(c => c.componentId === 'cli-cache-probe'), false, 'disabling bundle immediately invalidates CLI inventory cache')

    const enableRes = await fetch(`${base}/api/extensions/cli-cache-probe/enable`, { method: 'POST', headers })
    checkpoint.equal(enableRes.status, 200)
    const afterEnable = await (await fetch(`${base}/api/cli/commands`, { headers })).json() as { commands: Array<{ componentId: string }> }
    checkpoint.equal(afterEnable.commands.some(c => c.componentId === 'cli-cache-probe'), true, 're-enabling bundle immediately restores CLI inventory cache')
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('source CLI launcher uses file URLs for --import and CLI usage errors guide misplaced options', {
  category: 'unit',
  reason: 'Protects Windows ESM --import URL encoding and actionable usage hints for misplaced CLI options without starting a runtime.',
}, async () => {
  const { sourceClientLauncherPlan } = await import('../../../client/application/src/source-cli-launcher.js')
  const { pathToFileURL } = await import('node:url')
  const { join } = await import('node:path')
  const plan = sourceClientLauncherPlan('/tmp/source cli dir with space', 'http://127.0.0.1:45831')
  const importArgs = plan.launcher.invocation.args.filter((_value, idx, arr) => idx > 0 && arr[idx - 1] === '--import')
  checkpoint.equal(importArgs.length, 2)
  checkpoint.equal(importArgs[1], pathToFileURL(join('/tmp/source cli dir with space', 'source-client-cli.mjs')).href)
  checkpoint.match(importArgs[1], /^file:\/\/.*%20/)

  const registry = new CliRegistry()
  registry.registerDirectory({ path: ['business'], description: 'Business commands' })
  registry.register({
    definition: {
      path: ['business', 'workflow', 'shared', 'authoring', 'read'],
      description: 'Read shared authoring',
      options: [{ name: 'context', type: 'string', description: 'Context' }],
    },
    async execute() { return { exitCode: 0, value: 'ok' } },
  })
  await checkpoint.rejects(
    registry.run(['business', '--context', 'abc', 'workflow', 'shared', 'authoring', 'read'], 'icode-teams'),
    error => error instanceof CliUsageError && /unknown command: business/.test(error.message) && /must follow the full command path/.test(error.message),
  )
})

caseTest('client CLI unified mode allows business commands and binding match regardless of session env vars', {
  category: 'unit',
  reason: 'Verifies unified CLI mode no longer blocks business projects binding match or partial session focus env vars while keeping non-business commands isolated.',
}, async () => {
  const { assertBusinessSessionBinding } = await import('../../../client/cli/src/index.js')

  assertBusinessSessionBinding(['business', 'projects', 'binding', 'match', '--cwd', '.', '--json'], {})
  assertBusinessSessionBinding(['business', 'collaboration', 'task', 'read', '--kind', 'task.list'], {})

  const fullBoundEnv = {
    ICODE_TEAMS_CLI: '/usr/local/bin/icode-teams',
    ICODE_TEAMS_INVOCATION_CONTEXT: '{"scope":{"projectId":"p1"}}',
    ICODE_TEAMS_WORK_CONTEXT: '{"kind":"task"}',
    ICODE_PLUGIN_CLI_BINDING: '{"componentId":"team-collaboration"}',
  }
  assertBusinessSessionBinding(['business', 'collaboration', 'task', 'read', '--context', fullBoundEnv.ICODE_TEAMS_INVOCATION_CONTEXT], fullBoundEnv)
  assertBusinessSessionBinding(['business', 'projects', 'binding', 'match', '--cwd', '.', '--json'], fullBoundEnv)

  for (const key of ['ICODE_TEAMS_CLI', 'ICODE_TEAMS_INVOCATION_CONTEXT', 'ICODE_TEAMS_WORK_CONTEXT', 'ICODE_TEAMS_CONTEXT_PACKAGE', 'ICODE_PLUGIN_CLI_BINDING']) {
    assertBusinessSessionBinding(['business', 'projects', 'binding', 'match', '--cwd', '.', '--json'], { [key]: 'present' })
    assertBusinessSessionBinding(['business', 'projects', 'list', '--json'], { [key]: 'present' })
    assertBusinessSessionBinding(['local-state', '--json'], { [key]: 'present' })
  }
})
