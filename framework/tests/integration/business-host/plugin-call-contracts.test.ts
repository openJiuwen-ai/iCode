// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { caseTest as test } from '../../../../engineering/testing/flow-test.js'
import type {} from '../../../../business/foundation/auth-management/src/client/index.js'
import type {} from '../../../../business/foundation/auth-management/src/service/index.js'
import type {} from '../../../../business/foundation/account-access/src/client/index.js'
import type {} from '../../../../business/foundation/account-access/src/service/index.js'
import type {} from '../../../../business/foundation/team-groups/src/client/index.js'
import type {} from '../../../../business/domain/agent-adapter-icode/src/client/lifecycle.js'
import type {} from '../../../../business/foundation/auth-management/src/contract.js'
import type {} from '../../../../observability/telemetry/src/telemetry.js'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const fixture = resolve(root, '__plugin_contract_check__.ts')
const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true, noEmit: true, skipLibCheck: true, noUncheckedSideEffectImports: true, types: ['node'],
}
const valid = `
import type { CallClientPlugin } from './framework/shared/plugin-contracts/calls.js'
import { accountServiceCall } from './business/foundation/account-access/src/contract.js'
import type { AuthServerCommand } from './business/foundation/auth-management/src/contract.js'
import './business/foundation/auth-management/src/client/index.js'
import './business/foundation/auth-management/src/service/index.js'
import './business/foundation/account-access/src/client/index.js'
import './business/foundation/account-access/src/service/index.js'
import './business/foundation/team-groups/src/client/index.js'
import './business/domain/agent-adapter-icode/src/client/lifecycle.js'
import './observability/telemetry/src/telemetry.js'
declare const call: CallClientPlugin
const auth = accountServiceCall<AuthServerCommand>(call, 'auth-management-server')
auth({ action: 'oauth-exchange', key: 'company', code: 'proof', redirectUri: 'http://localhost:1234/callback', codeVerifier: 'proof' })
`

function compile(source = valid, changes: Record<string, (source: string) => string> = {}): ts.Diagnostic[] {
  const host = ts.createCompilerHost(options)
  const read = host.readFile.bind(host)
  host.readFile = path => {
    if (resolve(path) === fixture) return source
    const relative = path.startsWith(root) ? path.slice(root.length) : ''
    const value = read(path)
    return value !== undefined && changes[relative] ? changes[relative](value) : value
  }
  const exists = host.fileExists.bind(host)
  host.fileExists = path => resolve(path) === fixture || exists(path)
  const program = ts.createProgram([fixture], options, host)
  return ts.getPreEmitDiagnostics(program).filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)
}
const messages = (diagnostics: ts.Diagnostic[]) => diagnostics.map(item => `${item.file?.fileName}: ${ts.flattenDiagnosticMessageText(item.messageText, '\n')}`).join('\n')

function replaceExact(source: string, before: string, after: string): string {
  assert.equal(source.split(before).length, 2, `contract mutation must match exactly once: ${before}`)
  return source.replace(before, after)
}

test('real plugin consumers and providers compile against their shared public contracts', { category: 'unit', reason: 'Compiles actual public contracts and consumer/provider modules without executing a business operation.' }, () => {
  assert.deepEqual(compile(), [])
})

test('account forwarding rejects invalid inner actions and missing required OAuth fields at compile time', { category: 'unit', reason: 'Compiles actual public contracts and consumer/provider modules without executing a business operation.' }, () => {
  const errors = compile(`${valid}\nauth({ action: 'not-a-real-action' })\nauth({ action: 'oauth-exchange', key: 'company', code: 'proof', redirectUri: 'http://localhost:1234/callback' })`)
  assert.equal(errors.length, 2, messages(errors))
  assert.match(messages(errors), /not-a-real-action/)
  assert.match(messages(errors), /codeVerifier/)
})

test('removing a server command rejects the actual auth client before publication', { category: 'unit', reason: 'Compiles actual public contracts and consumer/provider modules without executing a business operation.' }, () => {
  const errors = compile(valid, {
    'business/foundation/auth-management/src/contract.ts': source => replaceExact(source, "  | { action: 'oauth-config'; key: string }\n", ''),
  })
  assert.ok(errors.some(item => item.file?.fileName.endsWith('/auth-management/src/client/index.ts') && messages([item]).includes('oauth-config')), messages(errors))
})

test('changing a required request field rejects the actual consumer and provider implementation', { category: 'unit', reason: 'Compiles actual public contracts and consumer/provider modules without executing a business operation.' }, () => {
  const errors = compile(valid, {
    'business/foundation/auth-management/src/contract.ts': source => replaceExact(source, "  | { action: 'oauth-exchange'; key: string; code: string; redirectUri: string; codeVerifier: string }", "  | { action: 'oauth-exchange'; key: string; code: string; redirectUri: string; verifier: string }"),
  })
  assert.ok(errors.some(item => item.file?.fileName.endsWith('/auth-management/src/client/index.ts') && messages([item]).includes('verifier')), messages(errors))
  assert.ok(errors.some(item => item.file?.fileName.endsWith('/auth-management/src/service/index.ts') && messages([item]).includes('codeVerifier')), messages(errors))
})

test('changing the public OAuth response rejects the provider return and checked client decoder', { category: 'unit', reason: 'Compiles actual public contracts and consumer/provider modules without executing a business operation.' }, () => {
  const errors = compile(valid, {
    'business/foundation/auth-management/src/contract.ts': source => replaceExact(source, 'export interface OAuthClientPublicConfig { authorizeUrl: string; clientId: string; scope?: string }', 'export interface OAuthClientPublicConfig { authorizeUrl: string; clientId: string; audience: string; scope?: string }'),
  })
  assert.ok(errors.some(item => item.file?.fileName.endsWith('/auth-management/src/service/index.ts') && messages([item]).includes('audience')), messages(errors))
  assert.ok(errors.some(item => item.file?.fileName.endsWith('/auth-management/src/contract.ts') && messages([item]).includes('audience')), messages(errors))
})

test('removing account invoke invalidates the real authenticated forwarding adapter', { category: 'unit', reason: 'Compiles actual public contracts and consumer/provider modules without executing a business operation.' }, () => {
  const errors = compile(valid, {
    'business/foundation/account-access/src/contract/service-call.ts': source => replaceExact(source,
      "export type AccountInvokeCommand = { action: 'invoke'; componentId: string; input: unknown; timeoutMs?: number }",
      "export type AccountInvokeCommand = { action: 'invoke-withdrawn'; componentId: string; input: unknown; timeoutMs?: number }"),
  })
  assert.ok(errors.some(item => item.file?.fileName.endsWith('/account-access/src/contract/service-call.ts') && messages([item]).includes('invoke')), messages(errors))
})
