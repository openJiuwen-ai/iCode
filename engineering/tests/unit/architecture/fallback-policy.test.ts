// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../testing/flow-test.js'
import { collectResponsibilitySources } from '../../../architecture/source-boundaries.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve, relative } from 'node:path'

import ts from 'typescript'

const root = resolve(import.meta.dirname, '../../../..')
interface ExceptionRule { file: string; scenario: string; reason: string; test: string; name: string; fingerprint: string }

function checkRule(rule: ExceptionRule, path: string, fingerprint: string): void {
  assert.equal(rule.file, path, 'exception belongs to a different file')
  assert.equal(rule.fingerprint, fingerprint, 'exception changed; re-review required')
  assert.ok(rule.scenario?.trim() && rule.reason?.trim(), 'missing scenario/reason')
  assert.ok(rule.test && /^(business|framework|operations|observability|engineering|console)\/tests\//.test(rule.test)
    && !relative(root, resolve(root, rule.test)).startsWith('..'), 'test must be in this repository')
  assert.ok(rule.name?.trim(), 'missing regression test name')
}

function hasTest(text: string, name: string): boolean {
  const source = ts.createSourceFile('evidence.ts', text, ts.ScriptTarget.Latest, true)
  return source.statements.some(statement => ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)
    && ['test', 'caseTest', 'businessTest', 'flowTest'].includes(statement.expression.expression.getText(source)) && statement.expression.arguments[0]
    && ts.isStringLiteralLike(statement.expression.arguments[0]) && statement.expression.arguments[0].text === name)
}

function candidates(path: string, text: string): Array<{ line: number; code: string; exception?: string; fingerprint: string }> {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const diagnostics = (source as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics
  assert.equal(diagnostics.length, 0, `${path}: parse failed`)
  const found: ReturnType<typeof candidates> = []
  const constant = (node: ts.Node): boolean => {
    if (ts.isParenthesizedExpression(node)) return constant(node.expression)
    return ts.isObjectLiteralExpression(node) && !node.properties.length
      || ts.isArrayLiteralExpression(node) && !node.elements.length
      || ts.isIdentifier(node) && node.text === 'undefined'
      || ts.isLiteralExpression(node) || [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(node.kind)
  }
  const logging = (node: ts.Node): boolean => ts.isExpressionStatement(node) ? logging(node.expression)
    : ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && (node.expression.expression.getText(source) === 'console'
      || node.expression.expression.getText(source) === 'this.options' && node.expression.name.text === 'reportInvalid')
  const silent = (body: ts.Node): boolean => {
    if (!ts.isBlock(body)) return constant(body) || logging(body)
    const statements = body.statements.filter(statement => !logging(statement))
    return !statements.length || statements.length === 1 && ts.isReturnStatement(statements[0]) && (!statements[0].expression || constant(statements[0].expression))
  }
  const visit = (node: ts.Node) => {
    const body = ts.isCatchClause(node) ? node.block
      : ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'catch'
        && node.arguments[0] && (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0])) ? node.arguments[0].body : undefined
    if (body && silent(body)) found.push({
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      code: node.getText(source),
      fingerprint: createHash('sha256').update((ts.isCatchClause(node) ? node.parent : node).getText(source).replace(/\s+/g, ' ')).digest('hex'),
      exception: body.getFullText(source).match(/fallback-reviewed:\s*([\w-]+)/)?.[1],
    })
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      for (const match of node.text.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
        const offset = source.getLineAndCharacterOfPosition(node.getStart(source)).line + node.text.slice(0, match.index).split('\n').length - 1
        found.push(...candidates(`${path}.embedded.js`, match[1]).map(item => ({ ...item, line: item.line + offset })))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

caseTest('fallback policy distinguishes silent recovery from ordinary defaults and explicit errors', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  for (const source of ['try { work() } catch {}', 'work().catch(() => [])', 'work().catch(() => ({}))', 'try { work() } catch { return }', 'work().catch(() => undefined)', 'work().catch(error => { console.error(error) })', 'try { work() } catch (error) { this.options.reportInvalid(error) }']) assert.equal(candidates('sample.ts', source).length, 1, source)
  for (const source of ['const port = configured ?? 80', 'try { work() } catch (error) { throw error }', 'try { work() } catch (error) { cleanup(); throw error }', 'try { work() } catch (error) { recorder.save(error) }']) assert.equal(candidates('sample.ts', source).length, 0, source)
  assert.throws(() => candidates('bad.ts', 'const ='), /parse failed/)
  assert.equal(candidates('page.ts', '`<script>work().catch(()=>{})</script>`').length, 1)
  assert.notEqual(candidates('sample.ts', 'try { primary() } catch {}')[0].fingerprint, candidates('sample.ts', 'try { another() } catch {}')[0].fingerprint)
})

caseTest('fallback exceptions need scoped evidence and an executable regression test reference', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const rule: ExceptionRule = { file: 'src/sample.ts', fingerprint: 'fingerprint', scenario: 'real incident', reason: 'required isolation', test: 'engineering/tests/sample.test.ts', name: 'regression' }
  checkRule(rule, rule.file, rule.fingerprint)
  for (const invalid of [{ scenario: '' }, { reason: '' }, { test: '' }, { test: 'engineering/tests/../../../outside.ts' }, { test: 'tests/sample.test.ts' }, { name: '' }, { file: 'src/other.ts' }, { fingerprint: 'changed' }]) assert.throws(() => checkRule({ ...rule, ...invalid }, rule.file, rule.fingerprint))
  assert.equal(hasTest("test('regression', () => {})", rule.name), true)
  assert.equal(hasTest("// test('regression', () => {})", rule.name), false)
  assert.equal(hasTest("businessTest('regression', { category: 'business' }, () => {})", rule.name), true)
  assert.equal(hasTest("// businessTest('regression', { category: 'business' }, () => {})", rule.name), false)
  assert.equal(hasTest("businessTest.skip('regression', () => {})", rule.name), false)
  assert.equal(hasTest("test.skip('regression', () => {})", rule.name), false)
  assert.equal(hasTest("test('other test', () => {})", rule.name), false)
})

caseTest('production silent fallbacks require a reviewed scenario and regression test', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const exceptions = JSON.parse(await readFile(resolve(root, 'engineering/architecture/fallback-exceptions.json'), 'utf8')) as Record<string, ExceptionRule>
  const paths = [...(await collectResponsibilitySources(root)).keys()]
  assert.ok(paths.includes('business/domain/data-platform/src/client/journal.ts'), 'automatic discovery must cover sources outside the migration map')
  assert.ok(!paths.some(path => path.startsWith('business/tests/')), 'test sources stay outside the policy scan')
  const violations: string[] = []
  const used = new Set<string>()
  for (const path of paths) for (const item of candidates(path, await readFile(resolve(root, path), 'utf8'))) {
    const rule = item.exception && exceptions[item.exception]
    if (!rule || rule.file !== path || used.has(item.exception!)) {
      violations.push(`${path}:${item.line}: unreviewed silent fallback: ${item.code.replace(/\s+/g, ' ').slice(-160)}`)
      continue
    }
    used.add(item.exception!)
    checkRule(rule, path, item.fingerprint)
    const evidence = await readFile(resolve(root, rule.test), 'utf8')
    assert.ok(hasTest(evidence, rule.name), `${item.exception}: missing regression test`)
  }
  assert.deepEqual(violations, [])
  assert.deepEqual(Object.keys(exceptions).filter(id => !used.has(id)), [], 'remove stale exception records')
})
