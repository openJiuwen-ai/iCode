// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'

caseTest('connections test verifies an instance and token read-only without creating connections or leaking the token', { category: 'unit', reason: 'Protects the new read-only CLI subcommand: provider enum, codehub instance requirement, checked result shape, failure-code mapping and token redaction before any dispatch.' }, async t => {
  const { enterpriseCliContributions, executeEnterpriseCli } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const directory = await mkdtemp(join(tmpdir(), 'enterprise-cli-test-'))
  try {
    const tokenPath = join(directory, 'codehub-token.txt')
    await writeFile(tokenPath, 'codehub-cli-token\n', { mode: 0o600 })
    let calls = 0
    const result = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-test',
      values: { team: 'team-a', provider: 'codehub', instance: 'https://codehub-dev.corp.example', 'token-file': tokenPath },
    }, async command => {
      calls++
      checkpoint.deepEqual(command, { contractVersion: 2, teamId: 'team-a', action: 'connection.test', provider: 'codehub', instance: 'https://codehub-dev.corp.example', token: 'codehub-cli-token' })
      return { contractVersion: 2, provider: 'codehub', instance: 'https://codehub-dev.corp.example/api/v4', accountId: '7788', login: 'dev-user', checkedAt: '2026-12-10T10:00:00Z' }
    })
    checkpoint.deepEqual(result, { status: 'ok', value: { contractVersion: 2, provider: 'codehub', instance: 'https://codehub-dev.corp.example/api/v4', accountId: '7788', login: 'dev-user', checkedAt: '2026-12-10T10:00:00Z' } })
    checkpoint.equal(calls, 1)

    const github = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-test',
      values: { team: 'team-a', provider: 'github', 'token-file': tokenPath },
    }, async command => {
      checkpoint.deepEqual(command, { contractVersion: 2, teamId: 'team-a', action: 'connection.test', provider: 'github', token: 'codehub-cli-token' })
      return { contractVersion: 2, provider: 'github', instance: 'https://api.github.com', accountId: '44', login: 'remote-user', checkedAt: '2026-12-10T10:00:00Z' }
    })
    checkpoint.equal(github.status, 'ok')

    const gitcode = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-test',
      values: { team: 'team-a', provider: 'gitcode', 'token-file': tokenPath },
    }, async command => {
      checkpoint.deepEqual(command, { contractVersion: 2, teamId: 'team-a', action: 'connection.test', provider: 'gitcode', token: 'codehub-cli-token' })
      return { contractVersion: 2, provider: 'gitcode', instance: 'https://api.gitcode.com/api/v5', accountId: '64e5ed8f7e20aa73efcbc302', login: 'gitcode-user', checkedAt: '2026-12-10T10:00:00Z' }
    })
    checkpoint.deepEqual(gitcode, { status: 'ok', value: { contractVersion: 2, provider: 'gitcode', instance: 'https://api.gitcode.com/api/v5', accountId: '64e5ed8f7e20aa73efcbc302', login: 'gitcode-user', checkedAt: '2026-12-10T10:00:00Z' } })

    let forwarded = 0
    const missingInstance = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-test',
      values: { team: 'team-a', provider: 'codehub', 'token-file': tokenPath },
    }, async () => { forwarded++; return {} }, [{ provider: 'codehub', userConfigurableInstance: true }])
    checkpoint.equal(missingInstance.status, 'rejected'); checkpoint.equal(missingInstance.status === 'rejected' && missingInstance.error.code, 'invalid-input')
    checkpoint.equal(forwarded, 0)

    const badProvider = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-test',
      values: { team: 'team-a', provider: 'gitlab', instance: 'https://codehub-dev.corp.example', 'token-file': tokenPath },
    }, async () => { forwarded++; return {} })
    checkpoint.equal(badProvider.status, 'rejected'); checkpoint.equal(forwarded, 0)

    for (const [status, reason, expectedCode] of [
      [400, 'connection-instance-invalid', 'invalid-input'],
      [403, 'connection-instance-not-allowed', 'permission-denied'],
      [403, 'codehub-access-denied: bad private token', 'permission-denied'],
      [503, 'codehub-rate-limited', 'unsupported'],
      [502, 'codehub-unavailable', 'result-unknown'],
    ] as const) {
      const failed = await executeEnterpriseCli({
        action: 'enterprise-cli.connection-test',
        values: { team: 'team-a', provider: 'codehub', instance: 'https://codehub-dev.corp.example', 'token-file': tokenPath },
      }, async () => { throw Object.assign(new Error(reason), { status }) })
      checkpoint.deepEqual(failed, { status: 'rejected', error: { code: expectedCode, message: reason } })
    }
    const leaked = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-test',
      values: { team: 'team-a', provider: 'codehub', instance: 'https://codehub-dev.corp.example', 'token-file': tokenPath },
    }, async () => { throw new Error('upstream rejected codehub-cli-token') })
    checkpoint.equal(leaked.status, 'rejected'); checkpoint.equal(leaked.status === 'rejected' && leaked.error.message.includes('codehub-cli-token'), false)
    checkpoint.equal(leaked.status === 'rejected' && leaked.error.message.includes('token'), false)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('connections connect forwards the codehub expected instance and rejects a new codehub configuration without one', { category: 'unit', reason: 'A new CodeHub configuration must carry the user-provided instance as expectedInstance, and cross-instance or missing-instance writes must fail before dispatch.' }, async t => {
  const { executeEnterpriseCli } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const directory = await mkdtemp(join(tmpdir(), 'enterprise-cli-connect-'))
  try {
    const tokenPath = join(directory, 'token.txt')
    await writeFile(tokenPath, 'connect-token\n', { mode: 0o600 })
    let calls = 0
    const created = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-connect',
      values: { team: 'team-a', provider: 'codehub', name: '示例代码库', project: ['proj-1'], 'expected-instance': 'https://codehub-dev.corp.example', 'token-file': tokenPath, 'operation-id': 'codehub-op-1', 'expected-revision': 0 },
    }, async command => {
      calls++
      checkpoint.equal(command.action, 'connection.connect-once')
      checkpoint.equal((command as { provider?: string }).provider, 'codehub')
      checkpoint.equal((command as { expectedInstance?: string }).expectedInstance, 'https://codehub-dev.corp.example')
      checkpoint.equal((command as { expectedRevision?: number }).expectedRevision, 0)
      return { contractVersion: 2, teamId: 'team-a', operationId: 'codehub-op-1', state: 'committed' }
    })
    checkpoint.equal(created.status, 'ok'); checkpoint.equal(calls, 1)

    const updated = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-connect',
      values: { team: 'team-a', provider: 'codehub', name: '示例代码库', project: ['proj-1'], connection: 'codehub-dev', 'expected-instance': 'https://codehub-dev.corp.example/api/v4', 'token-file': tokenPath, 'operation-id': 'codehub-op-2', 'expected-revision': 1 },
    }, async command => {
      checkpoint.equal((command as { connectionId?: string }).connectionId, 'codehub-dev')
      checkpoint.equal((command as { expectedInstance?: string }).expectedInstance, 'https://codehub-dev.corp.example/api/v4')
      return { contractVersion: 2, teamId: 'team-a', operationId: 'codehub-op-2', state: 'committed' }
    })
    checkpoint.equal(updated.status, 'ok')

    let forwarded = 0
    const missing = await executeEnterpriseCli({
      action: 'enterprise-cli.connection-connect',
      values: { team: 'team-a', provider: 'codehub', name: '新配置', project: ['proj-1'], 'token-file': tokenPath, 'operation-id': 'codehub-op-3', 'expected-revision': 0 },
    }, async () => { forwarded++; return {} }, [{ provider: 'codehub', userConfigurableInstance: true }])
    checkpoint.equal(missing.status, 'rejected'); checkpoint.equal(missing.status === 'rejected' && missing.error.code, 'invalid-input')
    checkpoint.equal(forwarded, 0)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('enterprise CLI contributions declare both providers and the read-only connections test route', { category: 'unit', reason: 'The published CLI contract must advertise the github|codehub enum on every provider option, the connection output enum, and the new connections test route before dispatch.' }, async t => {
  const { enterpriseCliContributions } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  checkpoint.equal(checkedCliContributions(structuredClone(enterpriseCliContributions)).length, enterpriseCliContributions.length)
  type JsonSchema = { properties?: Record<string, { enum?: string[]; maxLength?: number; properties?: Record<string, { enum?: string[] }> }> }
  const schemaOf = (id: string, kind: 'inputSchema' | 'outputSchema') => (enterpriseCliContributions.find(item => item.id === id)?.documentation?.[kind] ?? {}) as JsonSchema
  const test = enterpriseCliContributions.find(item => item.id === 'connection-test')!
  checkpoint.deepEqual(test.definition.path, ['connections', 'test'])
  checkpoint.equal(test.effect, 'read')
  const testSchema = schemaOf('connection-test', 'inputSchema')
  checkpoint.deepEqual(testSchema.properties?.provider?.enum, ['github', 'codehub', 'gitcode'])
  checkpoint.equal(testSchema.properties?.instance?.maxLength, 2048)
  for (const id of ['connection-connect', 'connection-list']) checkpoint.deepEqual(schemaOf(id, 'inputSchema').properties?.provider?.enum, ['github', 'codehub', 'gitcode'])
  checkpoint.deepEqual(schemaOf('connection-check', 'outputSchema').properties?.value?.properties?.provider?.enum, ['github', 'codehub', 'gitcode'])
  checkpoint.equal(enterpriseCliContributions.some(item => item.effect === 'write' && item.id === 'connection-test'), false)
})
