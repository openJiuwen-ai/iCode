// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../testing/flow-test.js'
import { collectResponsibilitySources } from '../../../architecture/source-boundaries.js'
import { scanHardcodedWhitelists, type PatternKind, type WhitelistFinding } from '../../../architecture/whitelist-policy.js'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

export { scanHardcodedWhitelists, type WhitelistFinding }

const root = resolve(import.meta.dirname, '../../../..')

caseTest('whitelist AST detector catches hardcoded extensible-ID whitelists without knowing any real adapter names', {
  category: 'harness',
  reason: 'Verifies structural AST rules using purely synthetic names (alpha/beta/gamma) so the guard itself never relies on an adapter whitelist.',
}, () => {
  const positiveSamples: Array<[string, string, PatternKind]> = [
    [
      'business/domain/some-feature/src/client/index.ts',
      "const ok = ['alpha', 'beta'].includes(item.owner.adapterId)",
      'literal-set-membership',
    ],
    [
      'business/domain/agent-management/src/client/index.ts',
      "const ALLOWED = new Set(['alpha', 'beta']); const ok = ALLOWED.has(owner.adapterId)",
      'literal-set-membership',
    ],
    [
      'business/domain/agent-management/src/client/index.ts',
      "const adapter = String(owner.adapterId); if (!['alpha', 'beta'].includes(adapter)) throw new Error('no')",
      'literal-set-membership',
    ],
    [
      'business/shared/agent-contracts/sample.ts',
      "if (v.adapterId !== 'alpha' && v.adapterId !== 'beta') fail()",
      'literal-branch-chain',
    ],
    [
      'business/domain/agent-management/src/client/sample.ts',
      "const label = port.toolType === 'alpha' ? 'A' : port.toolType === 'beta' ? 'B' : 'Other'",
      'literal-branch-chain',
    ],
    [
      'business/domain/agent-management/src/client/sample.ts',
      "function gate(item: any) { if (item.owner.adapterId === 'alpha') return 'a'; if (item.owner.adapterId === 'beta') return 'b'; }",
      'literal-branch-chain',
    ],
    [
      'business/domain/agent-management/src/client/cli.ts',
      "const opt = { name: 'adapter', type: 'string', enum: ['alpha', 'beta'] }",
      'literal-enum-option',
    ],
    [
      'business/domain/agent-management/src/client/cli.ts',
      "const adapter = String(values.adapter); if (adapter === 'alpha') runA(); if (adapter === 'beta') runB();",
      'literal-branch-chain',
    ],
    [
      'business/domain/some-feature/src/client/index.ts',
      "if (owner.adapterId === 'alpha') doSomething()",
      'consumer-literal-compare',
    ],
    [
      'business/domain/enterprise-connections/src/service/index.ts',
      "const ok = ['forge-alpha', 'forge-beta'].includes(connection.provider)",
      'literal-set-membership',
    ],
    [
      'business/domain/enterprise-connections/src/service/index.ts',
      "if (record.connectorId === 'forge-alpha' || record.connectorId === 'forge-beta') run()",
      'literal-branch-chain',
    ],
    [
      'business/domain/team-collaboration/src/service/task-sync.ts',
      "if (conn.provider === 'forge-alpha') sync()",
      'consumer-literal-compare',
    ],
  ]

  for (const [file, code, expectedKind] of positiveSamples) {
    const found = scanHardcodedWhitelists(file, code)
    assert.ok(
      found.some(item => item.kind === expectedKind),
      `expected ${expectedKind} for ${file}: ${code}, got ${JSON.stringify(found)}`,
    )
  }

  const negativeSamples: Array<[string, string]> = [
    [
      'business/domain/some-feature/src/client/index.ts',
      "const ready = instances.filter(v => v.owner.environment === 'local' && v.capability.analysis === true)",
    ],
    [
      'business/domain/agent-management/src/client/index.ts',
      "if (!['work.analysis.models', 'work.analysis.run'].includes(request.action)) return",
    ],
    [
      'business/domain/agent-management/src/client/index.ts',
      "if (caller?.componentId !== 'project-architecture') throw new Error('forbidden')",
    ],
    [
      'business/domain/agent-management/src/client/index.ts',
      'const hit = instances.find(item => item.owner.adapterId === owner.adapterId && item.owner.instanceId === owner.instanceId)',
    ],
    [
      'business/domain/some-feature/src/client/index.ts',
      "if (owner.adapterId === '' || resource.toolType !== '') return",
    ],
    [
      'business/domain/some-feature/src/client/index.ts',
      "function a(o: { adapterId: string }) { const { adapterId: id } = o; return id } function b(id: string) { if (id === 'alpha') return 1; return 0 }",
    ],
    [
      'business/domain/agent-management/src/client/index.ts',
      "function a() { const allowed = ['alpha', 'beta']; return allowed } function b(owner: { adapterId: string }, allowed: string[]) { return allowed.includes(owner.adapterId) }",
    ],
    [
      'business/domain/some-feature/src/client/index.ts',
      "function outer(owner: { adapterId: string }) { const kind = owner.adapterId; function inner(kind: string) { return kind === 'alpha' } return [kind, inner] }",
    ],
  ]

  for (const [file, code] of negativeSamples) {
    const found = scanHardcodedWhitelists(file, code)
    assert.deepEqual(found, [], `unexpected finding for ${file}: ${code}`)
  }
})

caseTest('production sources must not gate extensible capabilities with hardcoded adapterId/toolType whitelists', {
  category: 'harness',
  reason: 'Scans all responsibility sources structurally for hardcoded extensible-ID whitelists so new capability gates must be capability-driven.',
}, async () => {
  const sources = await collectResponsibilitySources(root)
  const findings: WhitelistFinding[] = []
  for (const [file, content] of sources) {
    findings.push(...scanHardcodedWhitelists(file, content))
  }
  assert.deepEqual(
    findings.map(item => `${item.file}:${item.line} [${item.kind}] (${item.subject}): ${item.code}`),
    [],
    `Found ${findings.length} hardcoded extensible-ID whitelist/branch site(s)`,
  )
})
