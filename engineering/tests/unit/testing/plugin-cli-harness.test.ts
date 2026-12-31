// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../testing/flow-test.js'
import {
  ContractSchemaError,
  createContractCheckedCallHandler,
  createContractSchemaValidator,
  createCoreCliTransport,
  createPluginCliHarness,
  formatCliCommandLine,
  type PluginCliExecutionRequest,
} from '../../../testing/plugin-cli-harness.js'
import { dataAccessCliContributions, executeDataAccessCli } from '../../../../business/domain/data-access/src/client/cli.js'
import type { PluginCliContribution, PluginCliResult } from '../../../../framework/shared/plugin-contracts/cli-contribution.js'

const sampleFixtureContributions: PluginCliContribution[] = [
  {
    id: 'fixture-deploy',
    action: 'fixture.deploy',
    effect: 'write',
    requiresRevision: true,
    inputContract: 'fixture.deploy.input.v1',
    outputContract: 'fixture.deploy.result.v1',
    definition: {
      path: ['fixture', 'deploy'],
      description: 'Deploy a fixture target',
      options: [
        { name: 'env', type: 'string', required: true, enum: ['staging', 'prod'], description: 'Target environment' },
        { name: 'tag', type: 'string', repeatable: true, description: 'Repeatable deployment tags' },
        { name: 'api-token', type: 'string', required: true, secret: true, description: 'Secret API token' },
        { name: 'operation-id', type: 'string', required: true, description: 'Operation ID' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Expected revision' },
      ],
    },
    output: { kind: 'record', columns: ['deployment_id', 'env', 'revision'] },
    documentation: {
      summary: 'Deploy a fixture target with strict input and output schemas',
      inputSchema: {
        type: 'object',
        properties: {
          env: { enum: ['staging', 'prod'] },
          tag: { type: 'array', items: { type: 'string' } },
          'api-token': { type: 'string', minLength: 1 },
          'operation-id': { type: 'string', minLength: 1 },
          'expected-revision': { type: 'integer', minimum: 0 },
        },
        required: ['env', 'api-token', 'operation-id', 'expected-revision'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          status: { enum: ['ok', 'rejected', 'unknown'] },
          value: {
            type: 'object',
            properties: {
              deployment_id: { type: 'string' },
              env: { enum: ['staging', 'prod'] },
              revision: { type: 'integer', minimum: 1 },
            },
            required: ['deployment_id', 'env', 'revision'],
            additionalProperties: false,
          },
          error: {
            type: 'object',
            properties: { code: { type: 'string' }, message: { type: 'string' } },
            required: ['code', 'message'],
            additionalProperties: false,
          },
        },
        required: ['status'],
        additionalProperties: false,
      },
      examples: [
        {
          description: 'Deploy staging',
          values: { env: 'staging', 'api-token': 'redacted', 'operation-id': 'op-1', 'expected-revision': 1 },
        },
      ],
      errors: { 'invalid-input': 'Invalid input', 'revision-conflict': 'Revision conflict' },
    },
  },
]

caseTest('createPluginCliHarness executes real data-access CLI commands in --json, human table, --fields, and --input-file modes with timing and reproducible commandLine', {
  category: 'unit',
  reason: 'Verifies the shared CLI harness drives production plugin-commands and cli-contribution logic end-to-end.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-plugin-cli-harness-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const payloadFile = join(root, 'query.json')
  await writeFile(payloadFile, JSON.stringify({ product: 'agent-sessions', filters: { team_id: ['team-alpha'] }, limit: 5 }))

  const forwardedRequests: unknown[] = []
  const harness = createPluginCliHarness({
    componentId: 'data-access',
    componentVersion: '1.2.3',
    contributions: dataAccessCliContributions,
    validateSchemas: true,
    execute: ({ action, values }) => executeDataAccessCli({ action, values }, async forwarded => {
      forwardedRequests.push(forwarded)
      const req = forwarded as { action: string }
      if (req.action === 'products.list') {
        return {
          products: [
            { id: 'agent-sessions', display_name: 'Agent Sessions', version: 1, data_form: 'session-tree' },
          ],
        }
      }
      if (req.action === 'items.query') {
        return {
          items: [
            {
              session_id: 'sess-1',
              user_id: 'user-1',
              team_id: 'team-alpha',
              started_at: '2026-11-22T00:00:00Z',
              checkpoint_reason: 'session_end',
              extra_field: 'should-be-dropped-by-fields',
            },
          ],
          data_fresh_through: '2026-11-22T00:00:00Z',
          projection_lag_seconds: 0,
          stale: false,
        }
      }
      throw Object.assign(new Error(`Unsupported action: ${req.action}`), { status: 400 })
    }),
  })

  const jsonResult = await harness.run<{ status: string; value: { items: Array<Record<string, unknown>> } }>([
    'data-access', 'items-query', '--input-file', payloadFile, '--fields', 'session_id,team_id', '--json',
  ])
  assert.equal(jsonResult.exitCode, 0)
  assert.equal(jsonResult.stderr, '')
  assert.ok(jsonResult.durationMs >= 0 && Number.isFinite(jsonResult.durationMs))
  assert.equal(
    jsonResult.commandLine,
    formatCliCommandLine('icode-teams', ['business', 'data-access', 'items-query', '--input-file', payloadFile, '--fields', 'session_id,team_id', '--json']),
  )
  assert.equal(jsonResult.parsed?.status, 'ok')
  assert.deepEqual(jsonResult.parsed?.value.items, [{ session_id: 'sess-1', team_id: 'team-alpha' }])
  assert.deepEqual(JSON.parse(jsonResult.stdout), jsonResult.parsed)
  assert.deepEqual(forwardedRequests[0], {
    action: 'items.query',
    product: 'agent-sessions',
    filters: { team_id: ['team-alpha'] },
    limit: 5,
  })

  const humanResult = await harness.run([
    'business', 'data-access', 'items-query', '--product', 'agent-sessions', '--team-id', 'team-alpha', '--team-id', 'team-beta',
  ])
  assert.equal(humanResult.exitCode, 0)
  assert.equal(humanResult.stderr, '')
  assert.equal(humanResult.parsed, undefined, 'human table stdout is not JSON so parsed must be undefined')
  assert.match(humanResult.stdout, /session_id\s+user_id\s+team_id\s+started_at\s+checkpoint_reason/)
  assert.match(humanResult.stdout, /sess-1\s+user-1\s+team-alpha/)
  assert.equal(
    humanResult.commandLine,
    'icode-teams business data-access items-query --product agent-sessions --team-id team-alpha --team-id team-beta',
  )
  assert.deepEqual(forwardedRequests[1], {
    action: 'items.query',
    product: 'agent-sessions',
    filters: { team_id: ['team-alpha', 'team-beta'] },
  })

  const usageError = await harness.run([
    'data-access', 'items-query', '--input', '{}', '--input-file', payloadFile,
  ])
  assert.equal(usageError.exitCode, 2)
  assert.equal(usageError.stdout, '')
  assert.equal(usageError.parsed, undefined)
  assert.match(usageError.stderr, /specify at most one of --input or --input-file/)
})

caseTest('createPluginCliHarness enforces repeatable, enum, and secret-env primitives without leaking secrets into commandLine', {
  category: 'unit',
  reason: 'Verifies secret-env injection/restoration, enum rejection, and record rendering through the CLI harness.',
}, async () => {
  const received: PluginCliExecutionRequest[] = []
  const harness = createPluginCliHarness({
    componentId: 'fixture-plugin',
    contributions: sampleFixtureContributions,
    validateSchemas: true,
    execute(request): PluginCliResult {
      received.push(request)
      return {
        status: 'ok',
        value: {
          deployment_id: 'dep-42',
          env: request.values.env,
          revision: Number(request.values['expected-revision']) + 1,
        },
      }
    },
  })

  const plaintext = await harness.run([
    'fixture', 'deploy', '--env', 'staging', '--api-token', 'leaked-secret', '--operation-id', 'op-1', '--expected-revision', '1',
  ])
  assert.equal(plaintext.exitCode, 2)
  assert.match(plaintext.stderr, /--api-token-env/)

  const badEnum = await harness.run([
    'fixture', 'deploy', '--env', 'dev', '--api-token-env', 'ICODE_HARNESS_TEST_TOKEN', '--operation-id', 'op-1', '--expected-revision', '1',
  ], { env: { ICODE_HARNESS_TEST_TOKEN: 'top-secret-value' } })
  assert.equal(badEnum.exitCode, 2)
  assert.match(badEnum.stderr, /must be one of: staging, prod/)
  assert.equal(process.env.ICODE_HARNESS_TEST_TOKEN, undefined, 'temporary env var must be restored after failure')

  const okRun = await harness.run([
    'fixture', 'deploy', '--env', 'prod', '--tag', 'v1', '--tag', 'canary',
    '--api-token-env', 'ICODE_HARNESS_TEST_TOKEN', '--operation-id', 'op-2', '--expected-revision', '3',
  ], { env: { ICODE_HARNESS_TEST_TOKEN: 'top-secret-value' } })
  assert.equal(okRun.exitCode, 0)
  assert.equal(okRun.stderr, '')
  assert.equal(okRun.parsed, undefined)
  assert.match(okRun.stdout, /^deployment_id: dep-42\nenv: prod\nrevision: 4$/)
  assert.equal(okRun.commandLine.includes('top-secret-value'), false, 'secret value must never appear in commandLine')
  assert.equal(process.env.ICODE_HARNESS_TEST_TOKEN, undefined, 'temporary env var must be restored after success')
  assert.deepEqual(received[0]?.values, {
    env: 'prod',
    tag: ['v1', 'canary'],
    'api-token': 'top-secret-value',
    'operation-id': 'op-2',
    'expected-revision': 3,
  })
})

caseTest('createPluginCliHarness works with real HTTP transport via createCoreCliTransport', {
  category: 'unit',
  reason: 'Verifies the harness can drive a real Core HTTP endpoint and map 403 errors to permission-denied.',
}, async test => {
  let inventoryRequests = 0
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    if (req.headers.authorization !== 'Bearer valid-cred') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'forbidden' }))
      return
    }
    if (req.url === '/api/cli/commands') {
      inventoryRequests++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        commands: dataAccessCliContributions.map(item => ({ ...item, componentId: 'data-access', componentVersion: '1.0.0' })),
      }))
      return
    }
    if (req.url === '/api/cli/execute') {
      const body = JSON.parse(rawBody) as { commandId: string }
      if (body.commandId === 'data-products') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ result: { status: 'ok', value: { products: [] } } }))
        return
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  test.after(() => new Promise<void>(resolve => server.close(() => resolve())))

  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const coreUrl = `http://127.0.0.1:${address.port}`

  const harness = createPluginCliHarness({
    request: createCoreCliTransport({ coreUrl, credential: 'valid-cred' }),
  })
  const first = await harness.run<{ status: string; value: { products: unknown[] } }>(['data-access', 'products', '--json'])
  const second = await harness.run(['data-access', 'products'])
  assert.equal(first.exitCode, 0)
  assert.deepEqual(first.parsed, { status: 'ok', value: { products: [] } })
  assert.equal(second.exitCode, 0)
  assert.equal(second.stdout, 'No results.')
  assert.equal(inventoryRequests, 1, 'inventory should be cached across runs by default')

  const deniedHarness = createPluginCliHarness({
    request: createCoreCliTransport({ coreUrl, credential: 'wrong-cred' }),
  })
  const denied = await deniedHarness.run(['data-access', 'products', '--json'])
  assert.equal(denied.exitCode, 1)
  assert.match(denied.stderr, /forbidden/)
})

caseTest('createContractCheckedCallHandler validates UI mock /call requests and responses against shared PluginCliContribution schemas', {
  category: 'unit',
  reason: 'Prevents UI Layer 1 mock stubs from drifting away from shared inputSchema and outputSchema contracts.',
}, async () => {
  const checkedCall = createContractCheckedCallHandler(dataAccessCliContributions, {
    'data-cli.items.get': input => ({
      status: 'ok',
      value: { session_id: input.key, product: input.product },
    }),
    'data-cli.items.query': () => ({
      status: 'ok',
      value: { items: [], stale: false },
    }),
  })

  const byArgs = await checkedCall('data-cli.items.get', { product: 'agent-sessions', key: 'sess-1' })
  assert.deepEqual(byArgs, { status: 'ok', value: { session_id: 'sess-1', product: 'agent-sessions' } })

  const byObject = await checkedCall({ action: 'data-cli.items.get', product: 'agent-sessions', key: 'sess-2' })
  assert.deepEqual(byObject, { status: 'ok', value: { session_id: 'sess-2', product: 'agent-sessions' } })

  await assert.rejects(
    checkedCall('data-cli.items.get', { product: 'agent-sessions' }),
    (error: unknown) => error instanceof ContractSchemaError && error.phase === 'input' && error.action === 'data-cli.items.get' && /key/.test(error.message),
  )

  await assert.rejects(
    checkedCall('data-cli.items.query', { product: 'agent-sessions', limit: 'ten' }),
    (error: unknown) => error instanceof ContractSchemaError && error.phase === 'input' && error.action === 'data-cli.items.query' && /integer/.test(error.message),
  )

  await assert.rejects(
    checkedCall('data-cli.items.get', { product: 'agent-sessions', key: 'sess-1', unexpected_flag: true }),
    (error: unknown) => error instanceof ContractSchemaError && error.phase === 'input' && /additional properties/i.test(error.message),
  )

  await assert.rejects(
    checkedCall('data-cli.nonexistent', {}),
    (error: unknown) => error instanceof ContractSchemaError && error.phase === 'schema',
  )

  const badEnvelopeCall = createContractCheckedCallHandler(dataAccessCliContributions, {
    'data-cli.items.get': () => ({ value: { session_id: 'sess-1' } }),
  })
  await assert.rejects(
    badEnvelopeCall('data-cli.items.get', { product: 'agent-sessions', key: 'sess-1' }),
    (error: unknown) => error instanceof ContractSchemaError && error.phase === 'output' && /status/.test(error.message),
  )

  const strictCall = createContractCheckedCallHandler(sampleFixtureContributions, {
    'fixture.deploy': input => ({
      status: 'ok',
      value: {
        deployment_id: 'dep-1',
        env: input.env,
        revision: 'not-an-integer',
      },
    }),
  })
  await assert.rejects(
    strictCall('fixture.deploy', {
      env: 'staging',
      'api-token': 'secret',
      'operation-id': 'op-1',
      'expected-revision': 1,
    }),
    (error: unknown) => error instanceof ContractSchemaError && error.phase === 'output' && /integer/.test(error.message),
  )

  const validator = createContractSchemaValidator(dataAccessCliContributions)
  assert.equal(validator.hasAction('data-cli.items.get'), true)
  assert.equal(validator.hasAction('data-items-get'), true)
  assert.ok(validator.actions().includes('data-cli.products.list'))
})
