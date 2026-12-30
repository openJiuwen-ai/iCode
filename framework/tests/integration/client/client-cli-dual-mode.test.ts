// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { CliRegistry, CliUsageError } from '../../../client/cli/src/registry.js'
import { formatPluginCliOutput, registerPluginCommands } from '../../../client/cli/src/plugin-commands.js'
import { checkedCliContributions, checkedCliValues } from '../../../shared/plugin-validation/cli-contribution.js'
import { scopedPluginCliInventory } from '../../../shared/plugin-validation/cli-scope.js'
import type { PluginCliCommand, PluginCliOutput, PluginCliResult } from '../../../shared/plugin-contracts/cli-contribution.js'
import { dataAccessCliContributions, executeDataAccessCli } from '../../../../business/domain/data-access/src/client/cli.js'
import { createHostIdentityAccess } from '../../../client/core/src/host-identity.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'

caseTest('action-specific CLI presentation preserves pagination and scoped actions without changing JSON results', {
  category: 'unit',
  reason: 'Checks presentation selection, field projection and scoped inventory against the real CLI registry.',
}, async () => {
  const documentation = { summary: 'Read records', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, examples: [], errors: {} }
  const command: PluginCliCommand = {
    id: 'read', componentId: 'sample', componentVersion: '1.0.0', action: 'cli.read', effect: 'read',
    inputContract: 'sample.read.v1', outputContract: 'sample.result.v1',
    definition: { path: ['sample', 'read'], description: 'Read sample records', options: [{ name: 'kind', type: 'string', required: true, description: 'Read action' }] },
    documentation: { ...documentation, actions: { list: documentation, get: documentation } },
    output: { kind: 'raw', actions: {
      list: { kind: 'table', path: 'items', columns: ['id'], metadata: ['hasMore', 'nextCursor', 'state'] },
      get: { kind: 'record', columns: ['id'] },
    } },
  }
  const [scoped] = scopedPluginCliInventory([command], { contractVersion: 1, revision: 'r1', mode: 'restricted', commands: [{ componentId: 'sample', commandId: 'read', actions: ['list'] }] })
  checkpoint.deepEqual(Object.keys(scoped!.output!.actions!), ['list'])
  const registry = new CliRegistry()
  const result: PluginCliResult = { status: 'ok', value: { items: [{ id: 'one', detail: 'kept in JSON' }], hasMore: true, nextCursor: 'page-2', state: 'pending' } }
  let hint: PluginCliOutput | undefined
  await registerPluginCommands(registry, async path => path === '/api/cli/commands' ? { commands: [scoped] } : { result }, output => { hint = output })
  const json = await registry.run(['business', 'sample', 'read', '--kind', 'list', '--json'], 'app')
  checkpoint.deepEqual(json.value, result)
  const human = formatPluginCliOutput(json.value as PluginCliResult, hint)
  checkpoint.match(human, /one/)
  checkpoint.match(human, /hasMore: true\nnextCursor: page-2\nstate: pending/)
  const projected = await registry.run(['business', 'sample', 'read', '--kind', 'list', '--fields', 'id', '--json'], 'app')
  checkpoint.deepEqual(projected.value, { status: 'ok', value: { items: [{ id: 'one' }], hasMore: true, nextCursor: 'page-2', state: 'pending' } })
  checkpoint.match(formatPluginCliOutput({ status: 'ok', value: { items: [], hasMore: false } }, hint), /No results\.\n\nhasMore: false/)
  const rejected: PluginCliResult = { status: 'unknown', error: { code: 'result-unknown', message: 'Check original operation' } }
  checkpoint.equal(formatPluginCliOutput(rejected, hint), JSON.stringify(rejected, null, 2))
  const { componentId: _owner, componentVersion: _version, ...contribution } = command
  checkpoint.throws(() => checkedCliContributions([{ ...contribution, output: { kind: 'raw', actions: { missing: { kind: 'text' } } } }]), /undocumented action/)
  checkpoint.throws(() => checkedCliContributions([{ ...contribution, output: { kind: 'raw', actions: { list: { kind: 'raw', actions: { list: { kind: 'text' } } } } } }]), /output declaration/)
  checkpoint.throws(() => checkedCliContributions([{ ...contribution, output: { kind: 'table', metadata: ['__proto__.value'] } }]), /output declaration/)
})

caseTest('CliRegistry and checkedCliValues enforce repeatable, enum, and secret-env options', {
  category: 'unit',
  reason: 'Verifies dual-mode CLI parameter extensions without runtime processes.',
}, async () => {
  const definition = {
    path: ['sample', 'query'],
    description: 'Query sample records',
    options: [
      { name: 'team-id', type: 'string' as const, repeatable: true, description: 'Team ID' },
      { name: 'role', type: 'string' as const, enum: ['member', 'admin'], description: 'Role' },
      { name: 'token', type: 'string' as const, secret: true, required: true, description: 'Secret token' },
    ],
  }
  const registry = new CliRegistry()
  registry.register({ definition, async execute(values) { return { exitCode: 0, value: { ...values } } } })

  await checkpoint.rejects(registry.run(['sample', 'query', '--token', 'plaintext'], 'app'), CliUsageError)
  await checkpoint.rejects(registry.run(['sample', 'query', '--role', 'owner', '--token-env', 'ICODE_TEST_SECRET'], 'app'), CliUsageError)

  process.env.ICODE_TEST_SECRET = 'secret-from-env'
  try {
    const result = await registry.run(['sample', 'query', '--team-id', 't1', '--team-id', 't2', '--role', 'admin', '--token-env', 'ICODE_TEST_SECRET'], 'app')
    checkpoint.deepEqual(result.value, { 'team-id': ['t1', 't2'], role: 'admin', token: 'secret-from-env' })
    checkpoint.deepEqual(checkedCliValues(definition, result.value), result.value)
  } finally {
    delete process.env.ICODE_TEST_SECRET
  }

  checkpoint.throws(() => checkedCliValues(definition, { 'team-id': 'not-array', token: 'ok' }), /Invalid or undeclared CLI parameter/)
  checkpoint.throws(() => checkedCliValues(definition, { role: 'owner', token: 'ok' }), /Invalid or undeclared CLI parameter/)
})

caseTest('registerPluginCommands supports --input-file, --fields projection, and human table/record formatting', {
  category: 'unit',
  reason: 'Verifies human table formatting and Agent --input-file / --fields support on plugin commands.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-cli-dual-mode-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const payloadFile = join(root, 'query.json')
  await writeFile(payloadFile, JSON.stringify({ product: 'sessions', filters: { team_id: ['t1'] }, limit: 5 }))

  const command: PluginCliCommand = {
    componentId: 'data-access',
    componentVersion: '1.0.0',
    ...dataAccessCliContributions.find(item => item.id === 'data-items-query')!,
  }
  const registry = new CliRegistry()
  let lastOutputHint: PluginCliOutput | undefined
  let executedValues: Record<string, unknown> | undefined
  await registerPluginCommands(registry, async (path, body) => {
    if (path === '/api/cli/commands') return { commands: [command] }
    if (path === '/api/cli/execute') {
      executedValues = (body as { values: Record<string, unknown> }).values
      return {
        result: {
          status: 'ok',
          value: {
            items: [
              { session_id: 's1', user_id: 'u1', team_id: 't1', started_at: '2026-11-21T00:00:00Z', checkpoint_reason: 'done', extra: 'drop-me' },
            ],
            stale: false,
          },
        },
      }
    }
    throw new Error(`unexpected path: ${path}`)
  }, hint => { lastOutputHint = hint })

  const jsonRun = await registry.run(['business', 'data-access', 'items-query', '--input-file', payloadFile, '--fields', 'session_id,team_id', '--json'], 'icode-teams')
  checkpoint.equal(jsonRun.exitCode, 0)
  checkpoint.equal(jsonRun.json, true)
  checkpoint.equal(typeof executedValues?.input, 'string')
  checkpoint.deepEqual((jsonRun.value as { value: { items: unknown[] } }).value.items, [{ session_id: 's1', team_id: 't1' }])

  const humanRun = await registry.run(['business', 'data-access', 'items-query', '--product', 'sessions', '--team-id', 't1', '--team-id', 't2'], 'icode-teams')
  checkpoint.equal(humanRun.exitCode, 0)
  checkpoint.deepEqual(executedValues?.['team-id'], ['t1', 't2'])
  const rendered = formatPluginCliOutput(humanRun.value as PluginCliResult, lastOutputHint)
  checkpoint.match(rendered, /session_id\s+user_id\s+team_id/)
  checkpoint.match(rendered, /s1\s+u1\s+t1/)

  await checkpoint.rejects(
    registry.run(['business', 'data-access', 'items-query', '--input', '{}', '--input-file', payloadFile], 'icode-teams'),
    CliUsageError,
  )
})

caseTest('data-access CLI contributions validate cleanly and forward flat and JSON queries to shared business logic', {
  category: 'unit',
  reason: 'Verifies data-access plugin CLI contributions and handler mapping.',
}, async () => {
  const checked = checkedCliContributions(dataAccessCliContributions)
  checkpoint.deepEqual(checked.map(command => command.action).sort(), ['products.list', 'items.query', 'items.get', 'objects.get', 'access.list', 'options.list', 'session.tree', 'stats.query', 'sharing.set', 'sync.run'].map(action => 'data-cli.' + action).sort())

  const forwarded: unknown[] = []
  const forward = async (request: unknown) => {
    forwarded.push(request)
    return { products: [{ id: 'agent-sessions', display_name: 'Sessions', version: 1, data_form: 'tree' }] }
  }

  const listResult = await executeDataAccessCli({ action: 'data-cli.products.list', values: {} }, forward)
  checkpoint.equal(listResult.status, 'ok')
  checkpoint.deepEqual(forwarded[0], { action: 'products.list' })

  const queryResult = await executeDataAccessCli({
    action: 'data-cli.items.query',
    values: { product: 'agent-sessions', 'team-id': ['t1', 't2'], 'started-from': '2026-11-01', limit: 10 },
  }, forward)
  checkpoint.equal(queryResult.status, 'ok')
  checkpoint.deepEqual(forwarded[1], {
    action: 'items.query',
    product: 'agent-sessions',
    filters: { started_from: '2026-11-01', team_id: ['t1', 't2'] },
    limit: 10,
  })

  const jsonQueryResult = await executeDataAccessCli({
    action: 'data-cli.items.query',
    values: { input: JSON.stringify({ product: 'agent-sessions', filters: { user_id: ['u1'] }, limit: 2 }) },
  }, forward)
  checkpoint.equal(jsonQueryResult.status, 'ok')
  checkpoint.deepEqual(forwarded[2], { action: 'items.query', product: 'agent-sessions', filters: { user_id: ['u1'] }, limit: 2 })

  const conflict = await executeDataAccessCli({
    action: 'data-cli.items.query',
    values: { product: 'agent-sessions', input: '{}' },
  }, forward)
  checkpoint.equal(conflict.status, 'rejected')
  for (const action of ['access.list', 'options.list']) {
    checkpoint.equal((await executeDataAccessCli({ action: 'data-cli.' + action, values: {} }, forward)).status, 'ok')
    checkpoint.deepEqual(forwarded.at(-1), { action })
  }
  checkpoint.equal((await executeDataAccessCli({ action: 'data-cli.session.tree', values: { product: 'agent-sessions', key: 's1' } }, forward)).status, 'ok')
  checkpoint.deepEqual(forwarded.at(-1), { action: 'session.tree', product: 'agent-sessions', key: 's1' })
  checkpoint.equal((await executeDataAccessCli({ action: 'data-cli.stats.query', values: { product: 'agent-sessions', dimension: ['model'], messages: true } }, forward)).status, 'ok')
  checkpoint.deepEqual(forwarded.at(-1), { action: 'stats.query', product: 'agent-sessions', dimensions: ['model'], messages: true })
  const count = forwarded.length
  for (const values of [{ product: 'agent-sessions', input: '{}' }, { product: 'agent-sessions', dimension: ['invalid'] }, { product: 'agent-sessions', privileged: true }]) {
    checkpoint.equal((await executeDataAccessCli({ action: 'data-cli.stats.query', values }, forward)).status, 'rejected')
  }
  checkpoint.equal(forwarded.length, count, 'Invalid CLI input must not reach business execution')
})

caseTest('repeatable resolvePath options resolve every element and account CLI mutations notify identity changes', {
  category: 'unit',
  reason: 'Verifies shared CLI path resolution for repeatable local paths and Core account-access didCall integration for account-cli mutations.',
}, async () => {
  const registry = new CliRegistry()
  let executedValues: Record<string, unknown> | undefined
  const command: PluginCliCommand = {
    id: 'declare-repos', componentId: 'hook-management', componentVersion: '1.0.30', action: 'hook-management-cli.declare', effect: 'write',
    inputContract: 'hook-management.declare.input.v1', outputContract: 'hook-management.declare.result.v1',
    definition: {
      path: ['hook-management', 'declare'],
      description: 'Declare managed git repositories',
      options: [
        { name: 'repository', type: 'string', repeatable: true, resolvePath: 'cwd', description: 'Repository path' },
        { name: 'operation-id', type: 'string', required: true, description: 'Operation ID' },
      ],
    },
  }
  await registerPluginCommands(registry, async (path, body) => {
    if (path === '/api/cli/commands') return { commands: [command] }
    executedValues = (body as { values: Record<string, unknown> }).values
    return { result: { status: 'ok', value: { repositories: executedValues.repository } } }
  })
  const ok = await registry.run(['business', 'hook-management', 'declare', '--repository', './repo-a', '--repository', 'nested/repo-b', '--operation-id', 'op-1'], 'icode-teams')
  checkpoint.equal(ok.exitCode, 0)
  checkpoint.deepEqual(executedValues?.repository, [resolve('./repo-a'), resolve('nested/repo-b')])
  await checkpoint.rejects(
    registry.run(['business', 'hook-management', 'declare', '--repository', './repo-a', '--repository', '   ', '--operation-id', 'op-2'], 'icode-teams'),
    CliUsageError,
  )

  let notifications = 0
  const identityManifest: FeatureBundleManifest = {
    id: 'synthetic-identity',
    version: '1.0.0',
    hostApi: '5',
    sourceKind: 'teams',
    pluginScope: { layer: 'platform', id: 'synthetic-identity' },
    business: 'business.js',
    contract: 'contract.js',
    hostOnlyActions: ['market-credential', 'content-credential'],
    hostIdentity: {
      contractVersion: 1,
      statusAction: 'status',
      contentCredentialAction: 'content-credential',
      marketCredentialAction: 'market-credential',
      boundInvokeAction: { from: 'invoke', to: 'invoke-bound' },
      identityMutationActions: ['register', 'login', 'oauth-complete', 'refresh', 'logout', 'claim-device'],
      identityMutationCliPrefix: 'identity-cli.',
    },
  }
  const access = createHostIdentityAccess({
    manifests: () => [identityManifest],
    manifest: id => (id === identityManifest.id ? identityManifest : undefined),
    call: async () => ({}),
    identityChanged: () => { notifications += 1 },
  })
  for (const action of ['identity-cli.login', 'identity-cli.register', 'identity-cli.oauth-complete', 'identity-cli.refresh', 'identity-cli.logout', 'identity-cli.claim-device']) {
    access.didCall('synthetic-identity', { action })
  }
  checkpoint.equal(notifications, 6)
  for (const action of ['identity-cli.status', 'identity-cli.enterprise.save', 'status']) {
    access.didCall('synthetic-identity', { action })
  }
  access.didCall('other-plugin', { action: 'identity-cli.logout' })
  checkpoint.equal(notifications, 6)
})
