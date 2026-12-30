// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { globSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import ts from 'typescript'
import { valid } from 'semver'
import { dependencySatisfied } from '../../../../framework/shared/dependencies/dependencies.js'
import { checkedDependencyDeclarations } from '../../../../framework/shared/plugin-validation/declarations.js'
import { authoredRuntimeManifests } from '../../../release/source-declarations.js'

export interface TestVersionViolation {
  rule: 'planner-incompat' | 'pack-incompat'
  file: string
  line: number
  componentId: string
  version: string
  declared: string
  detail: string
}

export interface IntentionalVersionException {
  rule: TestVersionViolation['rule']
  file: string
  componentId: string
  reason: string
}

export const INTENTIONAL_TEST_VERSION_EXCEPTIONS: readonly IntentionalVersionException[] = [
  {
    rule: 'planner-incompat',
    file: 'engineering/tests/integration/release/plugin-release-isolation.test.ts',
    componentId: 'account-access',
    reason: 'Deliberately publishes incompatible major 2.0.0-test.1 to verify existing consumers and unrelated components stay isolated.',
  },
  {
    rule: 'pack-incompat',
    file: 'engineering/tests/integration/architecture/source-dependencies.test.ts',
    componentId: 'team-groups-server',
    reason: 'Deliberately passes arbitrary test version 1.8.0-test.1 to verify packers preserve authored manifest dependency ranges.',
  },
  {
    rule: 'pack-incompat',
    file: 'engineering/tests/integration/architecture/source-dependencies.test.ts',
    componentId: 'team-collaboration-server',
    reason: 'Deliberately passes arbitrary test version 1.6.0-test.1 to verify packers preserve authored manifest dependency ranges.',
  },
  {
    rule: 'pack-incompat',
    file: 'framework/tests/integration/client/dependency-hosts.test.ts',
    componentId: 'account-access',
    reason: 'Deliberately applies incompatible major 2.0.0 to verify auth-management reports out-of-range provider upgrades.',
  },
]

export interface CompatibilityContext {
  declaredComponents: Record<string, string>
  realComponentIds: ReadonlySet<string>
  manifestDeps: ReadonlyMap<string, Array<{ componentId: string; range: string }>>
  requiredBy: ReadonlyMap<string, Array<{ consumer: string; range: string }>>
  packFnToComponent: ReadonlyMap<string, string>
  preFilterRe: RegExp
}

export function loadTestVersionCompatibilityContext(projectRoot: string): CompatibilityContext {
  const versionsJson = JSON.parse(readFileSync(resolve(projectRoot, 'engineering/release/versions.json'), 'utf8')) as {
    components: Record<string, string>
  }
  const declaredComponents = versionsJson.components
  const realComponentIds = new Set(Object.keys(declaredComponents))
  const manifestDeps = new Map<string, Array<{ componentId: string; range: string }>>()
  const requiredBy = new Map<string, Array<{ consumer: string; range: string }>>()

  for (const file of globSync('business/{domain,foundation,third-party}/**/{manifest,server-manifest}.json', { cwd: projectRoot })) {
    const normalized = file.replaceAll('\\', '/')
    const raw = JSON.parse(readFileSync(resolve(projectRoot, normalized), 'utf8'))
    for (const manifest of authoredRuntimeManifests(normalized, raw)) {
      const id = manifest.componentId ?? manifest.id
      if (!id || !realComponentIds.has(id)) continue
      const deps = checkedDependencyDeclarations(manifest.dependencies, id).map(dep => ({ componentId: dep.componentId, range: dep.range }))
      manifestDeps.set(id, deps)
      for (const dep of deps) {
        const list = requiredBy.get(dep.componentId) ?? []
        list.push({ consumer: id, range: dep.range })
        requiredBy.set(dep.componentId, list)
      }
    }
  }

  const packFnToComponent = new Map<string, string>()
  for (const file of globSync('business/{domain,foundation,third-party}/**/pack.ts', { cwd: projectRoot })) {
    const normalized = file.replaceAll('\\', '/')
    const full = resolve(projectRoot, normalized)
    const src = readFileSync(full, 'utf8')
    let dir = dirname(full)
    let manifestData: Record<string, unknown> | undefined
    while (dir.startsWith(projectRoot)) {
      try {
        manifestData = JSON.parse(readFileSync(resolve(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>
        break
      } catch {
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
    if (!manifestData) continue
    const isService = normalized.includes('/service/')
    const section = (manifestData.client || manifestData.service
      ? (isService ? manifestData.service : manifestData.client)
      : manifestData) as { componentId?: string; id?: string } | undefined
    const cid = section?.componentId ?? section?.id
    if (!cid || !realComponentIds.has(cid)) continue
    const sf = ts.createSourceFile(full, src, ts.ScriptTarget.Latest, true)
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
        if (stmt.name.text.startsWith('pack')) packFnToComponent.set(stmt.name.text, cid)
      }
    }
  }

  const preFilterRe = new RegExp(
    ['createIncrementalPlan', 'publish-release\\.ts', ...packFnToComponent.keys()].join('|'),
  )
  return { declaredComponents, realComponentIds, manifestDeps, requiredBy, packFnToComponent, preFilterRe }
}

function stringLiteral(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return undefined
}

function resolveLiteral(node: ts.Node | undefined, constants: ReadonlyMap<string, string>): string | undefined {
  const direct = stringLiteral(node)
  if (direct !== undefined) return direct
  if (node && ts.isIdentifier(node)) return constants.get(node.text)
  return undefined
}

function isSemverLiteral(value: string | undefined): value is string {
  return typeof value === 'string' && valid(value) === value
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function isInNegativeAssertion(node: ts.Node, sf: ts.SourceFile): boolean {
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isCallExpression(cur)) {
      const exprText = cur.expression.getText(sf)
      if (/\b(throws|rejects)\b/.test(exprText)) return true
      if (cur.arguments.some(arg => ts.isObjectLiteralExpression(arg) && arg.properties.some(prop =>
        ts.isPropertyAssignment(prop) && prop.name.getText(sf) === 'error'))) return true
    }
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && /^(bad|invalid|old|incompatible|stale)/i.test(cur.name.text)) {
      return true
    }
    cur = cur.parent
  }
  return false
}

function collectScopeConstants(root: ts.Node): Map<string, string> {
  const constants = new Map<string, string>()
  const counts = new Map<string, number>()
  const walk = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text
      counts.set(name, (counts.get(name) ?? 0) + 1)
      const value = stringLiteral(node.initializer)
      if (value !== undefined && isSemverLiteral(value)) constants.set(name, value)
      else constants.delete(name)
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  for (const [name, count] of counts) if (count > 1) constants.delete(name)
  return constants
}

export function scanTestSourceVersionCompatibility(
  relFile: string,
  sourceText: string,
  context: CompatibilityContext,
): TestVersionViolation[] {
  if (!context.preFilterRe.test(sourceText)) return []
  const sf = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, true)
  const importedPackFns = new Map<string, string>()
  const testRegistrars = new Set<string>(['flowTest', 'caseTest', 'businessTest'])
  let importsRealPlanner = false

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue
    const spec = stringLiteral(stmt.moduleSpecifier) ?? ''
    if (spec.includes('incremental-plan') || spec.includes('incremental-source')) importsRealPlanner = true
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const orig = (el.propertyName ?? el.name).text
        const local = el.name.text
        if (context.packFnToComponent.has(orig)) importedPackFns.set(local, context.packFnToComponent.get(orig)!)
        if (spec.includes('flow-test') && (orig === 'flowTest' || orig === 'caseTest' || orig === 'businessTest')) {
          testRegistrars.add(local)
        }
      }
    }
  }
  if (sourceText.includes('publish-release.ts')) importsRealPlanner = true

  const fileConstants = collectScopeConstants(sf)
  const testBlocks: ts.Node[] = []
  const findBlocks = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && testRegistrars.has(node.expression.text)) {
      testBlocks.push(node)
      return
    }
    ts.forEachChild(node, findBlocks)
  }
  findBlocks(sf)
  const scopes = testBlocks.length > 0 ? testBlocks : [sf]

  const blockUsesRealPlanner = (block: ts.Node): boolean => {
    if (!importsRealPlanner) return false
    let hit = false
    const walk = (node: ts.Node) => {
      if (hit) return
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf)
        if (callee === 'createIncrementalPlan' || callee === 'productIncrementalPlan' || callee.endsWith('.plan')) hit = true
        if (node.arguments.some(arg => stringLiteral(arg)?.includes('publish-release.ts'))) hit = true
      }
      ts.forEachChild(node, walk)
    }
    walk(block)
    return hit
  }

  const rawViolations: TestVersionViolation[] = []
  const checkPlannerBinding = (cid: string | undefined, ver: string | undefined, node: ts.Node, prefix: string) => {
    if (!cid || !context.realComponentIds.has(cid) || !isSemverLiteral(ver)) return
    const broken = (context.requiredBy.get(cid) ?? []).filter(req => !dependencySatisfied(ver, req.range))
    if (!broken.length) return
    rawViolations.push({
      rule: 'planner-incompat',
      file: relFile,
      line: lineOf(sf, node),
      componentId: cid,
      version: ver,
      declared: context.declaredComponents[cid]!,
      detail: `${prefix}violates ${broken.map(b => `${b.consumer}(${b.range})`).join(', ')}`,
    })
  }

  for (const scope of scopes) {
    const scopeConstants = new Map([...fileConstants, ...collectScopeConstants(scope)])

    if (blockUsesRealPlanner(scope) && !relFile.endsWith('main-integration-workflow.test.ts')) {
      const visitPlanner = (node: ts.Node) => {
        if (isInNegativeAssertion(node, sf)) return
        if (ts.isObjectLiteralExpression(node)) {
          let cid: string | undefined
          let ver: string | undefined
          let verNode: ts.Node | undefined
          for (const prop of node.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const key = ts.isIdentifier(prop.name) ? prop.name.text : stringLiteral(prop.name)
            if (key === 'componentId' || key === 'id') cid = resolveLiteral(prop.initializer, scopeConstants)
            if (key === 'version') {
              ver = resolveLiteral(prop.initializer, scopeConstants)
              verNode = prop.initializer
            }
          }
          if (verNode) checkPlannerBinding(cid, ver, verNode, '')
        }
        if (ts.isCallExpression(node) && node.arguments.length >= 2) {
          const callee = node.expression.getText(sf)
          if (!/^(assert|checkpoint)\./.test(callee)) {
            const a0 = resolveLiteral(node.arguments[0], scopeConstants)
            const a1 = resolveLiteral(node.arguments[1], scopeConstants)
            checkPlannerBinding(a0, a1, node.arguments[1]!, `${callee}(${a0}, ${a1}) `)
          }
          if (callee === 'publishNpmRelease' && node.arguments[1] && ts.isArrayLiteralExpression(node.arguments[1]) && node.arguments[1].elements.length >= 3) {
            const ver = resolveLiteral(node.arguments[1].elements[0], scopeConstants)
            const cid = resolveLiteral(node.arguments[1].elements[2], scopeConstants)
            checkPlannerBinding(cid, ver, node.arguments[1].elements[0]!, 'publishNpmRelease ')
          }
        }
        ts.forEachChild(node, visitPlanner)
      }
      visitPlanner(scope)
    }

    if (importedPackFns.size > 0) {
      const calls: Array<{ cid: string; ver?: string; line: number; fn: string; negative: boolean }> = []
      const walkPack = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          if (ts.isIdentifier(node.expression)) {
            const cid = importedPackFns.get(node.expression.text)
            if (cid) {
              const ver = resolveLiteral(node.arguments[0], scopeConstants)
              calls.push({
                cid,
                ver: isSemverLiteral(ver) ? ver : undefined,
                line: lineOf(sf, node),
                fn: node.expression.text,
                negative: isInNegativeAssertion(node, sf),
              })
            }
          }
          for (const arg of node.arguments) {
            if (!ts.isIdentifier(arg)) continue
            const cid = importedPackFns.get(arg.text)
            if (!cid) continue
            const siblingVersion = node.arguments
              .map(other => other === arg ? undefined : resolveLiteral(other, scopeConstants))
              .find(isSemverLiteral)
            calls.push({
              cid,
              ver: siblingVersion,
              line: lineOf(sf, node),
              fn: arg.text,
              negative: isInNegativeAssertion(node, sf),
            })
          }
        }
        ts.forEachChild(node, walkPack)
      }
      walkPack(scope)

      const consumersPresent = new Set(calls.filter(call => !call.negative).map(call => call.cid))
      for (const call of calls) {
        if (call.negative || !call.ver) continue
        for (const consumerId of consumersPresent) {
          for (const dep of context.manifestDeps.get(consumerId) ?? []) {
            if (dep.componentId !== call.cid) continue
            if (!dependencySatisfied(call.ver, dep.range)) {
              rawViolations.push({
                rule: 'pack-incompat',
                file: relFile,
                line: call.line,
                componentId: call.cid,
                version: call.ver,
                declared: context.declaredComponents[call.cid]!,
                detail: `${call.fn}('${call.ver}') beside ${consumerId} (requires ${call.cid}@${dep.range})`,
              })
            }
          }
        }
      }
    }
  }

  const seen = new Set<string>()
  return rawViolations.filter(item => {
    const key = `${item.rule}|${item.file}|${item.line}|${item.componentId}|${item.version}|${item.detail}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function testVersionCompatibilityReport(
  projectRoot: string,
  exceptions: readonly IntentionalVersionException[] = INTENTIONAL_TEST_VERSION_EXCEPTIONS,
): { violations: TestVersionViolation[]; staleExceptions: IntentionalVersionException[] } {
  const context = loadTestVersionCompatibilityContext(projectRoot)
  const testFiles = globSync('{engineering,business,framework,operations,console,observability}/tests/**/*.ts', { cwd: projectRoot })
    .map(file => file.replaceAll('\\', '/'))
    .filter(file => !file.includes('/fixtures/plugin-host/official-inventory-'))
    .sort()

  const allFindings: TestVersionViolation[] = []
  for (const relFile of testFiles) {
    const sourceText = readFileSync(resolve(projectRoot, relFile), 'utf8')
    allFindings.push(...scanTestSourceVersionCompatibility(relFile, sourceText, context))
  }

  const matchedExceptions = new Set<IntentionalVersionException>()
  const violations: TestVersionViolation[] = []
  for (const finding of allFindings) {
    const matched = exceptions.find(ex => ex.rule === finding.rule && ex.file === finding.file && ex.componentId === finding.componentId)
    if (matched) matchedExceptions.add(matched)
    else violations.push(finding)
  }

  const staleExceptions = exceptions.filter(ex => !matchedExceptions.has(ex))
  return { violations, staleExceptions }
}

export function formatTestVersionViolations(violations: readonly TestVersionViolation[]): string {
  return violations
    .map(v => `[${v.rule}] ${relative(process.cwd(), v.file)}:${v.line} ${v.componentId}=${v.version} (declared ${v.declared}): ${v.detail}`)
    .join('\n')
}
