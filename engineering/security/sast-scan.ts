// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import ts from 'typescript'
import { writeJsonAtomic } from './atomic-io.js'

const execFileAsync = promisify(execFile)

export type SastRuleId =
  | 'no-eval'
  | 'no-new-function'
  | 'no-child-process-exec'
  | 'no-child-process-shell-true'
  | 'no-dangerously-set-inner-html'
  | 'no-insecure-tls'
  | 'no-document-write'
  | 'no-vm-code-execution'

export interface SastBaselineEntry {
  readonly file: string
  readonly ruleId: SastRuleId
  readonly fingerprint: string
  readonly reason: string
}

export interface SastBaseline {
  readonly schemaVersion: 1
  readonly entries: readonly SastBaselineEntry[]
}

export interface SastFinding {
  readonly file: string
  readonly line: number
  readonly column: number
  readonly ruleId: SastRuleId
  readonly severity: 'high'
  readonly message: string
  readonly snippet: string
  readonly fingerprint: string
  readonly baselined: boolean
  readonly baselineReason?: string
}

export interface SastScanReport {
  readonly schemaVersion: 1
  readonly scannedAt: string
  readonly scannedFiles: number
  readonly totalFindings: number
  readonly baselinedCount: number
  readonly highFindingsCount: number
  readonly passed: boolean
  readonly findings: readonly SastFinding[]
  readonly baselinedFindings: readonly SastFinding[]
}

export interface SastScanOptions {
  readonly root: string
  readonly baselinePath?: string
  readonly baseline?: SastBaseline
  readonly includeTests?: boolean
}

const VALID_RULE_IDS: ReadonlySet<SastRuleId> = new Set([
  'no-eval',
  'no-new-function',
  'no-child-process-exec',
  'no-child-process-shell-true',
  'no-dangerously-set-inner-html',
  'no-insecure-tls',
  'no-document-write',
  'no-vm-code-execution',
])

const EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.demo-data'])
const EXCLUDED_PREFIXES = ['business/third-party/']
const CHILD_PROCESS_SPECIFIERS = new Set(['child_process', 'node:child_process'])
const VM_SPECIFIERS = new Set(['vm', 'node:vm'])
const SPAWN_LIKE_METHODS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync'])
const EXEC_METHODS = new Set(['exec', 'execSync'])
const VM_RUN_METHODS = new Set(['runInNewContext', 'runInThisContext', 'runInContext', 'compileFunction'])

function normalizeRelativePath(input: string): string {
  const normalized = input.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!normalized || isAbsolute(normalized) || normalized.includes('*') || normalized.includes('?')) {
    throw new Error(`Invalid SAST baseline file path (exact repo-relative file required, no globs): "${input}"`)
  }
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Invalid SAST baseline file path traversal: "${input}"`)
  }
  return posix.normalize(normalized)
}

export function parseSastBaseline(raw: unknown): SastBaseline {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid SAST baseline: expected JSON object')
  }
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.entries)) {
    throw new Error('Invalid SAST baseline: schemaVersion 1 and entries array required')
  }
  const seen = new Set<string>()
  const entries: SastBaselineEntry[] = []
  for (const item of obj.entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid SAST baseline entry: expected object')
    }
    const row = item as Record<string, unknown>
    if (typeof row.file !== 'string' || typeof row.ruleId !== 'string' || typeof row.fingerprint !== 'string' || typeof row.reason !== 'string') {
      throw new Error('Invalid SAST baseline entry: file, ruleId, fingerprint, and reason are required strings')
    }
    const file = normalizeRelativePath(row.file)
    if (!VALID_RULE_IDS.has(row.ruleId as SastRuleId)) {
      throw new Error(`Unknown ruleId in SAST baseline: "${row.ruleId}"`)
    }
    if (!/^[a-f0-9]{64}$/.test(row.fingerprint)) {
      throw new Error(`Invalid fingerprint in SAST baseline for ${file}`)
    }
    if (!row.reason.trim()) {
      throw new Error(`Empty reason in SAST baseline for ${file}`)
    }
    const key = `${file}|${row.ruleId}|${row.fingerprint}`
    if (seen.has(key)) {
      throw new Error(`Duplicate SAST baseline entry: ${key}`)
    }
    seen.add(key)
    entries.push({
      file,
      ruleId: row.ruleId as SastRuleId,
      fingerprint: row.fingerprint,
      reason: row.reason.trim(),
    })
  }
  return { schemaVersion: 1, entries }
}

export async function loadSastBaseline(filePath: string): Promise<SastBaseline> {
  const text = await readFile(filePath, 'utf8')
  return parseSastBaseline(JSON.parse(text))
}

function buildBaselineIndex(baseline?: SastBaseline): Map<string, string> {
  const index = new Map<string, string>()
  if (!baseline) return index
  for (const entry of baseline.entries) {
    index.set(`${entry.file}|${entry.ruleId}|${entry.fingerprint}`, entry.reason)
  }
  return index
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isSatisfiesExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function isStaticStringExpression(node: ts.Expression | undefined): boolean {
  if (!node) return false
  const unwrapped = unwrapExpression(node)
  return ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return undefined
}

function isZeroLiteral(node: ts.Expression): boolean {
  const unwrapped = unwrapExpression(node)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text === '0'
  }
  if (ts.isNumericLiteral(unwrapped)) {
    return unwrapped.text === '0'
  }
  return false
}

function hasShellTrueOption(args: readonly ts.Expression[]): boolean {
  for (const arg of args) {
    const unwrapped = unwrapExpression(arg)
    if (!ts.isObjectLiteralExpression(unwrapped)) continue
    for (const prop of unwrapped.properties) {
      if (!ts.isPropertyAssignment(prop)) continue
      if (propertyNameText(prop.name) === 'shell' && unwrapExpression(prop.initializer).kind === ts.SyntaxKind.TrueKeyword) {
        return true
      }
    }
  }
  return false
}

function scriptKindForPath(filePath: string): ts.ScriptKind {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(filePath)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

export function scanSourceForSast(
  filePath: string,
  sourceText: string,
  baseline?: SastBaseline,
): SastFinding[] {
  const normalizedFile = filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  const sourceFile = ts.createSourceFile(
    normalizedFile,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForPath(normalizedFile),
  )
  const baselineIndex = buildBaselineIndex(baseline)
  const findings: SastFinding[] = []

  const cpExecAliases = new Set<string>()
  const cpSpawnAliases = new Set<string>()
  const cpNamespaceAliases = new Set<string>()
  const vmRunAliases = new Set<string>()
  const vmScriptAliases = new Set<string>()
  const vmNamespaceAliases = new Set<string>()

  const recordFinding = (node: ts.Node, ruleId: SastRuleId, message: string): void => {
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    const rawSnippet = node.getText(sourceFile).replace(/\s+/g, ' ').trim()
    const snippet = rawSnippet.slice(0, 160)
    const fingerprint = createHash('sha256').update(`${ruleId}|${rawSnippet}`).digest('hex')
    const baselineReason = baselineIndex.get(`${normalizedFile}|${ruleId}|${fingerprint}`)
    findings.push({
      file: normalizedFile,
      line: pos.line + 1,
      column: pos.character + 1,
      ruleId,
      severity: 'high',
      message,
      snippet,
      fingerprint,
      baselined: baselineReason !== undefined,
      ...(baselineReason !== undefined ? { baselineReason } : {}),
    })
  }

  const collectImports = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text
      const clause = node.importClause
      if (CHILD_PROCESS_SPECIFIERS.has(spec)) {
        if (clause?.name) cpNamespaceAliases.add(clause.name.text)
        const bindings = clause?.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) {
          cpNamespaceAliases.add(bindings.name.text)
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = (el.propertyName ?? el.name).text
            if (EXEC_METHODS.has(imported)) cpExecAliases.add(el.name.text)
            if (SPAWN_LIKE_METHODS.has(imported)) cpSpawnAliases.add(el.name.text)
          }
        }
      }
      if (VM_SPECIFIERS.has(spec)) {
        if (clause?.name) vmNamespaceAliases.add(clause.name.text)
        const bindings = clause?.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) {
          vmNamespaceAliases.add(bindings.name.text)
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = (el.propertyName ?? el.name).text
            if (VM_RUN_METHODS.has(imported)) vmRunAliases.add(el.name.text)
            if (imported === 'Script') vmScriptAliases.add(el.name.text)
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpression(node.initializer)
      if (
        ts.isCallExpression(init)
        && ts.isIdentifier(init.expression)
        && init.expression.text === 'require'
        && init.arguments.length === 1
        && ts.isStringLiteralLike(init.arguments[0]!)
      ) {
        const spec = init.arguments[0]!.text
        if (CHILD_PROCESS_SPECIFIERS.has(spec)) {
          if (ts.isIdentifier(node.name)) {
            cpNamespaceAliases.add(node.name.text)
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const el of node.name.elements) {
              if (!ts.isIdentifier(el.name)) continue
              const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
              if (EXEC_METHODS.has(orig)) cpExecAliases.add(el.name.text)
              if (SPAWN_LIKE_METHODS.has(orig)) cpSpawnAliases.add(el.name.text)
            }
          }
        }
        if (VM_SPECIFIERS.has(spec)) {
          if (ts.isIdentifier(node.name)) {
            vmNamespaceAliases.add(node.name.text)
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const el of node.name.elements) {
              if (!ts.isIdentifier(el.name)) continue
              const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
              if (VM_RUN_METHODS.has(orig)) vmRunAliases.add(el.name.text)
              if (orig === 'Script') vmScriptAliases.add(el.name.text)
            }
          }
        }
      }
      if (
        ts.isCallExpression(init)
        && ts.isIdentifier(node.name)
        && (
          (ts.isIdentifier(init.expression) && init.expression.text === 'promisify')
          || (ts.isPropertyAccessExpression(init.expression) && init.expression.name.text === 'promisify')
        )
        && init.arguments.length === 1
      ) {
        const arg0 = unwrapExpression(init.arguments[0]!)
        if (ts.isIdentifier(arg0) && cpExecAliases.has(arg0.text)) {
          cpExecAliases.add(node.name.text)
        } else if (
          ts.isPropertyAccessExpression(arg0)
          && ts.isIdentifier(arg0.expression)
          && cpNamespaceAliases.has(arg0.expression.text)
          && EXEC_METHODS.has(arg0.name.text)
        ) {
          cpExecAliases.add(node.name.text)
        }
      }
    }
    ts.forEachChild(node, collectImports)
  }

  collectImports(sourceFile)

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = unwrapExpression(node.expression)
      if (ts.isIdentifier(expr) && expr.text === 'eval') {
        recordFinding(node, 'no-eval', '禁止在源码中调用 eval() 执行动态代码')
      } else if (
        ts.isPropertyAccessExpression(expr)
        && ts.isIdentifier(expr.expression)
        && (expr.expression.text === 'globalThis' || expr.expression.text === 'window' || expr.expression.text === 'global')
        && expr.name.text === 'eval'
      ) {
        recordFinding(node, 'no-eval', '禁止通过全局对象调用 eval() 执行动态代码')
      } else if (ts.isIdentifier(expr) && expr.text === 'Function') {
        recordFinding(node, 'no-new-function', '禁止调用 Function() 动态构造可执行代码')
      } else if (ts.isIdentifier(expr) && cpExecAliases.has(expr.text)) {
        if (!isStaticStringExpression(node.arguments[0])) {
          recordFinding(node, 'no-child-process-exec', '禁止向 child_process.exec/execSync 传入动态拼接命令，请改用 execFile/spawn 参数数组')
        }
      } else if (
        ts.isPropertyAccessExpression(expr)
        && ts.isIdentifier(expr.expression)
        && cpNamespaceAliases.has(expr.expression.text)
        && EXEC_METHODS.has(expr.name.text)
      ) {
        if (!isStaticStringExpression(node.arguments[0])) {
          recordFinding(node, 'no-child-process-exec', '禁止向 child_process.exec/execSync 传入动态拼接命令，请改用 execFile/spawn 参数数组')
        }
      } else if (
        ts.isIdentifier(expr)
        && cpSpawnAliases.has(expr.text)
        && hasShellTrueOption(node.arguments)
      ) {
        recordFinding(node, 'no-child-process-shell-true', '禁止在 spawn/execFile 中启用 shell: true')
      } else if (
        ts.isPropertyAccessExpression(expr)
        && ts.isIdentifier(expr.expression)
        && cpNamespaceAliases.has(expr.expression.text)
        && SPAWN_LIKE_METHODS.has(expr.name.text)
        && hasShellTrueOption(node.arguments)
      ) {
        recordFinding(node, 'no-child-process-shell-true', '禁止在 child_process.spawn/execFile 中启用 shell: true')
      } else if (
        ts.isPropertyAccessExpression(expr)
        && ts.isIdentifier(expr.expression)
        && expr.expression.text === 'document'
        && (expr.name.text === 'write' || expr.name.text === 'writeln')
      ) {
        recordFinding(node, 'no-document-write', '禁止调用 document.write/writeln 注入原生 HTML')
      } else if (ts.isIdentifier(expr) && vmRunAliases.has(expr.text)) {
        recordFinding(node, 'no-vm-code-execution', '禁止在源码中使用 node:vm 动态执行代码')
      } else if (
        ts.isPropertyAccessExpression(expr)
        && ts.isIdentifier(expr.expression)
        && vmNamespaceAliases.has(expr.expression.text)
        && VM_RUN_METHODS.has(expr.name.text)
      ) {
        recordFinding(node, 'no-vm-code-execution', '禁止在源码中使用 node:vm 动态执行代码')
      }
    }

    if (ts.isNewExpression(node)) {
      const expr = unwrapExpression(node.expression)
      if (ts.isIdentifier(expr) && expr.text === 'Function') {
        recordFinding(node, 'no-new-function', '禁止使用 new Function() 动态构造可执行代码')
      } else if (
        (ts.isIdentifier(expr) && vmScriptAliases.has(expr.text))
        || (
          ts.isPropertyAccessExpression(expr)
          && ts.isIdentifier(expr.expression)
          && vmNamespaceAliases.has(expr.expression.text)
          && expr.name.text === 'Script'
        )
      ) {
        recordFinding(node, 'no-vm-code-execution', '禁止使用 new vm.Script() 动态编译执行代码')
      }
    }

    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === 'dangerouslySetInnerHTML') {
      recordFinding(node, 'no-dangerously-set-inner-html', '禁止使用 dangerouslySetInnerHTML 渲染未受控 HTML')
    }

    if (ts.isPropertyAssignment(node)) {
      const key = propertyNameText(node.name)
      if (key === 'dangerouslySetInnerHTML') {
        recordFinding(node, 'no-dangerously-set-inner-html', '禁止使用 dangerouslySetInnerHTML 渲染未受控 HTML')
      } else if (key === 'rejectUnauthorized' && unwrapExpression(node.initializer).kind === ts.SyntaxKind.FalseKeyword) {
        recordFinding(node, 'no-insecure-tls', '禁止设置 rejectUnauthorized: false 关闭 TLS 证书校验')
      } else if (key === 'NODE_TLS_REJECT_UNAUTHORIZED' && isZeroLiteral(node.initializer)) {
        recordFinding(node, 'no-insecure-tls', '禁止设置 NODE_TLS_REJECT_UNAUTHORIZED=0 关闭 TLS 证书校验')
      }
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left
      const isTlsEnvProp = ts.isPropertyAccessExpression(left) && left.name.text === 'NODE_TLS_REJECT_UNAUTHORIZED'
      const isTlsEnvIndex = ts.isElementAccessExpression(left)
        && ts.isStringLiteralLike(left.argumentExpression)
        && left.argumentExpression.text === 'NODE_TLS_REJECT_UNAUTHORIZED'
      if ((isTlsEnvProp || isTlsEnvIndex) && isZeroLiteral(node.right)) {
        recordFinding(node, 'no-insecure-tls', '禁止将 NODE_TLS_REJECT_UNAUTHORIZED 赋值为 0')
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return findings
}

function isSourceFileCandidate(relPath: string, includeTests: boolean): boolean {
  if (!/\.[cm]?[jt]sx?$/.test(relPath) || relPath.endsWith('.d.ts') || relPath.endsWith('.d.mts') || relPath.endsWith('.d.cts')) {
    return false
  }
  if (EXCLUDED_PREFIXES.some(prefix => relPath.startsWith(prefix))) return false
  if (!includeTests && (relPath.includes('/tests/') || relPath.startsWith('tests/') || /\.test\.[cm]?[jt]sx?$/.test(relPath))) {
    return false
  }
  return true
}

async function isGitRepository(root: string): Promise<boolean> {
  try {
    const info = await stat(resolve(root, '.git'))
    return info.isDirectory() || info.isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function listSourceFiles(root: string, includeTests: boolean): Promise<string[]> {
  if (await isGitRepository(root)) {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, maxBuffer: 32 * 1024 * 1024 },
    )
    return stdout
      .split('\0')
      .filter(Boolean)
      .filter(rel => isSourceFileCandidate(rel, includeTests))
      .sort()
  }
  const results: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      const fullPath = resolve(dir, entry.name)
      const rel = relative(root, fullPath).split(sep).join('/')
      if (EXCLUDED_PREFIXES.some(prefix => rel === prefix || rel.startsWith(prefix))) continue
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile() && isSourceFileCandidate(rel, includeTests)) {
        results.push(rel)
      }
    }
  }
  await walk(root)
  return results.sort()
}

export async function scanWorkspaceSast(options: SastScanOptions): Promise<SastScanReport> {
  const root = resolve(options.root)
  const includeTests = options.includeTests === true
  const baseline = options.baseline
    ?? (options.baselinePath ? await loadSastBaseline(resolve(root, options.baselinePath)) : undefined)
  const files = await listSourceFiles(root, includeTests)

  const findings: SastFinding[] = []
  const baselinedFindings: SastFinding[] = []
  let scannedFiles = 0

  for (const relPath of files) {
    const absPath = resolve(root, relPath)
    let text: string
    try {
      text = await readFile(absPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    scannedFiles += 1
    const fileFindings = scanSourceForSast(relPath, text, baseline)
    for (const item of fileFindings) {
      if (item.baselined) {
        baselinedFindings.push(item)
      } else {
        findings.push(item)
      }
    }
  }

  return {
    schemaVersion: 1,
    scannedAt: new Date().toISOString(),
    scannedFiles,
    totalFindings: findings.length + baselinedFindings.length,
    baselinedCount: baselinedFindings.length,
    highFindingsCount: findings.length,
    passed: findings.length === 0,
    findings,
    baselinedFindings,
  }
}

export async function runSastScanCli(argv: string[]): Promise<SastScanReport> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      baseline: { type: 'string' },
      'no-baseline': { type: 'boolean' },
      'include-tests': { type: 'boolean' },
      output: { type: 'string' },
      json: { type: 'boolean' },
    },
  })
  const root = resolve(values.root ?? process.cwd())
  const defaultBaselinePath = resolve(root, 'engineering/security/sast-baseline.json')
  let baselinePath: string | undefined
  if (!values['no-baseline']) {
    if (values.baseline) {
      baselinePath = resolve(values.baseline)
    } else {
      try {
        await stat(defaultBaselinePath)
        baselinePath = defaultBaselinePath
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  const report = await scanWorkspaceSast({
    root,
    baselinePath,
    includeTests: values['include-tests'] === true,
  })
  if (values.output) {
    await writeJsonAtomic(resolve(values.output), report)
  }
  if (values.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `[sast-scan] files=${report.scannedFiles} highFindings=${report.highFindingsCount} baselined=${report.baselinedCount} status=${report.passed ? 'PASS' : 'FAIL'}`,
    )
    for (const hit of report.findings) {
      console.error(`  ${hit.file}:${hit.line}:${hit.column} [${hit.ruleId}] ${hit.message}: ${hit.snippet}`)
    }
  }
  if (!report.passed) {
    process.exitCode = 1
  }
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSastScanCli(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  })
}
