// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { frameWait, isFrameRetry } from './frame-waits.js'

const rules = [
  ['large-io', /\b(readFile|arrayBuffer|download|extract|unzip|untar)\b/i, '是否流式处理、限制大小并支持超时或取消？'],
  ['concurrency', /Promise\.all|\bretry\b|\bretries\b|\bwhile\s*\(/i, '并发、重试次数和退出条件是否有界？'],
  ['background', /\b(setInterval|setTimeout)\s*\(|\bvoid\s+\w+[.(]/, '后台工作是否被 stop/effect 管理，卸载能否等待退出？'],
  ['process', /\b(spawn|exec|execFile|fork|kill)\s*\(/, '是否只管理自己创建的进程，包含退出和超时处理？'],
  ['ownership', /\b(rm|unlink|rmdir|writeFile|createWriteStream|rename|copyFile)\s*\(/, '资源归谁所有？创建失败会不会删除原文件？'],
  ['blocking', /\b\w+Sync\s*\(|\b(scrypt|pbkdf2)\s*\(/, '是否阻塞宿主线程，需要大小限制或异步 API？'],
  ['contract', /\bas\s+(unknown|any|[A-Z]\w*)|\b(import|require)\b|\bfetch\s*\(/, '公开合同、运行时校验、错误码和依赖声明是否匹配？'],
  ['evidence', /\bcatch\b|\bhealth\s*\(|\.observe\.|\.result\(/, '接受请求是否误报完成？失败、健康和敏感信息是否真实可查？'],
] as const

export interface Risk { file: string; line: number; side: 'before' | 'after'; category: string; code: string; question: string; advisory?: true; context?: string }
interface Range { start: number; count: number }

export function inspectSource(file: string, source: string, ranges: Range[], side: Risk['side']): { risks: Risk[]; errors: string[] } {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const diagnostics = (parsed as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics
  const errors = diagnostics.map(item => `${file}: ${ts.flattenDiagnosticMessageText(item.messageText, ' ')}`)
  const intersects = (start: number, end: number) => ranges.some(range => range.count > 0 && start <= range.start + range.count - 1 && end >= range.start)
  const functions: Array<[number, number]> = []
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const start = parsed.getLineAndCharacterOfPosition(node.getStart()).line + 1
      const end = parsed.getLineAndCharacterOfPosition(node.end).line + 1
      if (intersects(start, end)) functions.push([start, end])
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  const contexts: Array<[number, number]> = []
  const lines = source.split('\n')
  const wholeFile = ranges.some(range => range.start === 1 && range.count >= lines.length)
  if (wholeFile) contexts.push([1, lines.length])
  for (let line = 1; !wholeFile && line <= lines.length; line++) {
    if (!intersects(line, line)) continue
    const nearest = functions.filter(([start, end]) => start <= line && end >= line).sort((a, b) => (a[1] - a[0]) - (b[1] - b[0]))[0]
    contexts.push(nearest ?? [line, line])
  }
  const risks: Risk[] = []
  lines.forEach((code, index) => {
    const line = index + 1
    if (!contexts.some(([start, end]) => line >= start && line <= end)) return
    for (const [category, pattern, question] of rules) if (pattern.test(code)) risks.push({ file, line, side, category, code: code.trim().slice(0, 240), question })
  })
  const inContext = (node: ts.Node) => {
    const line = parsed.getLineAndCharacterOfPosition(node.getStart()).line + 1
    return contexts.some(([start, end]) => line >= start && line <= end)
  }
  const hint = (node: ts.Node, category: string, context: string, question: string) => {
    if (inContext(node)) risks.push({ file, line: parsed.getLineAndCharacterOfPosition(node.getStart()).line + 1, side,
      category, context, advisory: true, code: node.getText(parsed).replace(/\s+/g, ' ').slice(0, 240), question })
  }
  const startupNames = new Set(['startCore', 'installedManagedCore', 'startCoreManagement', 'coordinatedFixture', 'installClientBaseline'])
  const aliases = new Map<string, string>()
  const delays = new Set<string>()
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const bindings = statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const item of bindings.elements) {
      const original = (item.propertyName ?? item.name).text
      if (startupNames.has(original)) aliases.set(item.name.text, original)
      if (statement.moduleSpecifier.text === 'node:timers/promises' && original === 'setTimeout') delays.add(item.name.text)
    }
  }
  const delayContext = (node: ts.AwaitExpression, milliseconds: number) => {
    for (let owner = node.parent; owner && !ts.isFunctionLike(owner); owner = owner.parent) {
      if (ts.isWhileStatement(owner) || ts.isDoStatement(owner) || ts.isForStatement(owner) || ts.isForOfStatement(owner)) return 'polling'
    }
    return milliseconds === 0 ? 'event-loop-turn' : 'delay'
  }
  const contains = (node: ts.Node, predicate: (node: ts.Node) => boolean): boolean => {
    if (predicate(node)) return true
    return !ts.isFunctionLike(node) && !!ts.forEachChild(node, child => contains(child, predicate) || undefined)
  }
  const cleanupFunctions = new Map<ts.Node, boolean>()
  const activeCondition = (node: ts.Node): boolean => {
    if (ts.isParenthesizedExpression(node)) return activeCondition(node.expression)
    if (ts.isIdentifier(node)) return /^(running|pending|inFlight)$/i.test(node.text)
    if (ts.isPropertyAccessExpression(node)) return /^(running|pending|inFlight)$/i.test(node.name.text)
      || node.name.text === 'current' && activeCondition(node.expression)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && /^(has|get)$/.test(node.expression.name.text)) return activeCondition(node.expression.expression)
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
      return activeCondition(node.left) || activeCondition(node.right)
    }
    return false
  }
  const hasCleanup = (node: ts.Node) => {
    let owner = node.parent
    while (owner && !ts.isFunctionLike(owner)) owner = owner.parent
    if (!owner) return false
    if (!cleanupFunctions.has(owner)) {
      const cleanup = (item: ts.Node) => ts.isCallExpression(item)
        && (/^(release|unlock|dispose|close|cleanup)\w*$/i.test(ts.isIdentifier(item.expression) ? item.expression.text
          : ts.isPropertyAccessExpression(item.expression) ? item.expression.name.text : '')
          || ts.isPropertyAccessExpression(item.expression) && item.expression.name.text === 'delete'
            && /\b(running|pending|inFlight)\b/i.test(item.expression.expression.getText(parsed)))
      cleanupFunctions.set(owner, !!ts.forEachChild(owner, child => contains(child, item =>
        ts.isTryStatement(item) && !!item.finallyBlock && contains(item.finallyBlock, cleanup)) || undefined))
    }
    return cleanupFunctions.get(owner)!
  }
  const inStartupFunction = (node: ts.Node): boolean => {
    for (let owner = node.parent; owner; owner = owner.parent) {
      if (!ts.isFunctionLike(owner)) continue
      const modifiers = ts.canHaveModifiers(owner) ? ts.getModifiers(owner) : undefined
      if (modifiers?.some(mod => mod.kind === ts.SyntaxKind.DefaultKeyword)) return true
      let fnName = ''
      if ((ts.isFunctionDeclaration(owner) || ts.isMethodDeclaration(owner) || ts.isFunctionExpression(owner)) && owner.name && ts.isIdentifier(owner.name)) {
        fnName = owner.name.text
      } else if (ts.isVariableDeclaration(owner.parent) && ts.isIdentifier(owner.parent.name)) {
        fnName = owner.parent.name.text
      } else if (ts.isPropertyAssignment(owner.parent) && ts.isIdentifier(owner.parent.name)) {
        fnName = owner.parent.name.text
      }
      if (/^(?:initialize|init|activate|start|boot|setup)\w*$/i.test(fnName)) return true
    }
    return false
  }
  const hasRecursiveTrueOption = (call: ts.CallExpression): boolean => {
    const options = call.arguments[1]
    if (!options || !ts.isObjectLiteralExpression(options)) return false
    return options.properties.some(prop =>
      ts.isPropertyAssignment(prop)
      && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
      && prop.name.text === 'recursive'
      && prop.initializer.kind === ts.SyntaxKind.TrueKeyword,
    )
  }
  const isHandRolledLockCall = (call: ts.CallExpression, name: string): boolean => {
    const targetArg = call.arguments[0]
    if (!targetArg || !/lock/i.test(targetArg.getText(parsed))) return false
    if (name === 'mkdir' || name === 'mkdirSync') return true
    if (/^(?:open|openSync|writeFile|writeFileSync)$/.test(name)) {
      return call.arguments.slice(1).some(arg => /\b(?:O_EXCL|wx\+?)\b|['"]wx\+?['"]/.test(arg.getText(parsed)))
    }
    return false
  }
  const staticTemplateOrStringText = (node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression): string => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    return [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join(' ')
  }
  const isSchemaUpgradeConstraintSql = (text: string): boolean => {
    if (/\bCREATE\s+UNIQUE\s+INDEX\b/i.test(text)) return true
    if (/\bADD\s+CONSTRAINT\b[\s\S]{0,80}\bUNIQUE\b/i.test(text)) return true
    if (/\bALTER\s+TABLE\b[\s\S]{0,120}\bADD\s+(?:COLUMN\s+)?[\w"]+\s+[\w()]+/i.test(text) && /\bNOT\s+NULL\b/i.test(text) && !/\bDEFAULT\b/i.test(text)) {
      return true
    }
    return false
  }
  const inspectRace = (node: ts.Node) => {
    const frame = frameWait(node)
    if (frame || isFrameRetry(node)) {
      hint(node, 'race-frame', frame ?? 'retry', '等待渲染帧是否被当成异步完成？核对滚动终点、动画结束或数据提交证据，区分逐帧采样。')
    }
    if (ts.isCallExpression(node)) {
      const called = node.expression
      const name = ts.isIdentifier(called) ? aliases.get(called.text) ?? called.text
        : ts.isPropertyAccessExpression(called) ? called.name.text : ''
      if (startupNames.has(name)) hint(node, 'race-readiness', 'startup', '启动／本地安装返回是否满足消费者所需的远端清单、持久化或业务就绪条件？核对实际等待合同，不能仅凭 await 判断。')
      if (['waitForRequest', 'waitForResponse', 'waitForEvent'].includes(name)) {
        hint(node, 'race-observer', 'future-event', '监听只覆盖之后的事件；请求是否可能已由轮询／重试发起，触发是否会被合并？核对准确请求身份及可保留的到达证据。')
      }
      if (ts.isPropertyAccessExpression(called) && ts.isIdentifier(called.expression) && called.expression.text === 'Promise' && called.name.text === 'race') {
        hint(node, 'race-lifetime', 'settlement', 'Promise.race 只结束等待；迟到任务是否仍能写入、占用资源或越过关闭／取消边界？核对实际终止和所有权合同。')
      }
      if (/^(?:assert|verify|probe|check)\w*(?:Capabilit|Access|Compat|Precondition|Dependency|Schema|Storage|Runtime)\w*$/i.test(name) && inStartupFunction(node)) {
        hint(node, 'upgrade-startup-gate', 'startup-precondition', '启动期硬前置门禁在旧环境/旧配置尚未就绪时会阻断宿主或插件启动；确认这是必需的 fail-closed 契约还是应按实际使用延迟检查。')
      }
      if (/^(?:rm|rmSync|rmdir|rmdirSync)$/.test(name) && hasRecursiveTrueOption(node)) {
        hint(node, 'destructive-rm-ownership', 'recursive-remove', '递归删除前是否验证目标路径归属当前根边界、解析符号链接且非本次创建失败不扩大删除范围？')
      }
      if (!file.replaceAll('\\', '/').includes('framework/shared/file-lock') && isHandRolledLockCall(node, name)) {
        hint(node, 'hand-rolled-lock', 'ad-hoc-lock-file', '手写文件/目录锁容易遗漏过期锁回收、持锁者身份校验与跨平台释放语义；确认是否应复用 framework/shared/file-lock。')
      }
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const sqlText = staticTemplateOrStringText(node)
      if (isSchemaUpgradeConstraintSql(sqlText)) {
        hint(node, 'upgrade-schema-constraint', 'schema-migration', '历史库升级迁移新增 UNIQUE 索引或无默认值 NOT NULL 约束前，是否已对存量重复/空值数据做去重回填，防止升级期启动失败？')
      }
    }
    if (ts.isIfStatement(node) && activeCondition(node.expression)
        && contains(node.thenStatement, ts.isReturnStatement)) {
      hint(node, 'race-admission', 'active-task-return', '已有任务时直接返回是否会丢掉合法的下一阶段请求？核对完成回执可见到任务退出之间的窗口、并发重复请求、关闭及失败。')
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left) && /^(stage|status|state)$/.test(node.left.name.text)
        && ts.isStringLiteral(node.right) && /^(prepared|loaded|ready|completed|opened)$/.test(node.right.text)
        && hasCleanup(node)) {
      hint(node, 'race-transition', 'state-before-cleanup', '阶段结果与 finally 清理是否属于同一完成合同？状态可见后下一操作能否进入，或是否必须等待旧任务释放所有权？语法命中不证明发布顺序错误。')
    }
    if (ts.isVoidExpression(node) && ts.isCallExpression(node.expression)) {
      hint(node, 'race-background', 'detached', '后台任务由谁跟踪？关闭时是否停止接收、等待或隔离迟到结果？void 本身不证明遗漏管理。')
    }
    if (ts.isAwaitExpression(node)) {
      const value = node.expression
      if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) && delays.has(value.expression.text)
          && value.arguments[0] && ts.isNumericLiteral(value.arguments[0])) {
        hint(node, 'race-delay', delayContext(node, Number(value.arguments[0].text)), '延时是在轮询实际状态、验证时间行为，还是把经过时间当作完成？核对条件、截止和错误传播。')
      }
      if (ts.isNewExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === 'Promise') {
        const callback = value.arguments?.[0]
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
          const reject = callback.parameters[1]?.name.getText(parsed)
          const findTimer = (child: ts.Node) => {
            if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && child.expression.text === 'setTimeout'
                && child.arguments[1] && ts.isNumericLiteral(child.arguments[1])) {
              const target = child.arguments[0]
              const rejects = reject && target && (target.getText(parsed) === reject
                || (ts.isArrowFunction(target) && ts.isCallExpression(target.body) && target.body.expression.getText(parsed) === reject))
              hint(node, 'race-delay', rejects ? 'deadline' : delayContext(node, Number(child.arguments[1].text)), '延时是在轮询实际状态、验证时间行为，还是把经过时间当作完成？核对条件、截止和错误传播。')
            }
            if (child !== callback && ts.isFunctionLike(child)) return
            ts.forEachChild(child, findTimer)
          }
          findTimer(callback)
        }
      }
    }
    ts.forEachChild(node, inspectRace)
  }
  inspectRace(parsed)
  return { risks, errors }
}

export function reviewDiff(cwd: string, base: string, head = 'WORKTREE') {
  const report = { base, head, resolvedBase: '', resolvedHead: '', status: 'complete' as 'complete' | 'partial' | 'failed', files: [] as string[], risks: [] as Risk[], errors: [] as string[], suggestedTests: ['framework/tests/integration/business-host/plugin-guards.test.ts', 'framework/tests/integration/business-host/plugin-shapes.test.ts', 'framework/tests/integration/business-host/plugin-resource-evidence.test.ts', 'engineering/tests/unit/architecture/architecture-boundaries.test.ts'], coverage: 'Suggested tests are review starting points, NOT proven coverage of the changed code. No hits does not mean safe.' }
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    report.resolvedBase = git('rev-parse', '--verify', `${base}^{commit}`).trim()
    report.resolvedHead = git('rev-parse', '--verify', `${head === 'WORKTREE' ? 'HEAD' : head}^{commit}`).trim()
    const range = [report.resolvedBase, ...(head === 'WORKTREE' ? [] : [report.resolvedHead])]
    const untracked = head === 'WORKTREE' ? git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean) : []
    report.files = [...new Set([...git('diff', '--no-ext-diff', '--name-only', '--no-renames', '-z', ...range).split('\0').filter(Boolean), ...untracked])]
    for (const file of report.files) {
      if (/\.(md|txt|css|svg|png|jpg)$/.test(file) || /(?:^|\/)(LICENSE|\.gitignore)$/.test(file)) continue
      if (!/\.[cm]?[jt]sx?$/.test(file)) {
        if (file.endsWith('.json')) report.risks.push({ file, line: 1, side: 'after', category: 'contract', code: 'JSON/configuration changed', question: '检查依赖版本、兼容声明及对应运行时校验。' })
        else { report.status = 'partial'; report.errors.push(`${file}: unsupported file type; manual review required`) }
        continue
      }
      try {
        const isNew = untracked.includes(file)
        const diff = isNew ? '' : git('diff', '--no-ext-diff', '--no-renames', '--unified=0', ...range, '--', file)
        const before: Range[] = [], after: Range[] = []
        for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
          before.push({ start: Number(match[1]), count: Number(match[2] ?? 1) })
          after.push({ start: Number(match[3]), count: Number(match[4] ?? 1) })
        }
        if (isNew) after.push({ start: 1, count: Number.MAX_SAFE_INTEGER })
        for (const [side, ranges] of [['before', before], ['after', after]] as const) {
          if (!ranges.some(item => item.count > 0)) continue
          if (side === 'after' && head === 'WORKTREE') {
            const info = lstatSync(resolve(cwd, file))
            if (!info.isFile() || info.size > 2_097_152) throw new Error('not a regular file or exceeds 2 MiB review limit')
          }
          const source = side === 'before' ? git('show', `${report.resolvedBase}:${file}`) : head === 'WORKTREE' ? readFileSync(resolve(cwd, file), 'utf8') : git('show', `${report.resolvedHead}:${file}`)
          if (source.length > 2_097_152) throw new Error('exceeds 2 MiB review limit')
          const result = inspectSource(file, source, ranges, side)
          report.risks.push(...result.risks); report.errors.push(...result.errors)
          if (result.errors.length) report.status = 'partial'
        }
      } catch (error) { report.status = 'partial'; report.errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`) }
    }
  } catch (error) { report.status = 'failed'; report.errors.push(error instanceof Error ? error.message : String(error)) }
  return report
}

export function reviewWorkspace(cwd: string) {
  const started = performance.now()
  const report = { scope: 'worktree', resolvedHead: '', status: 'complete' as 'complete' | 'partial' | 'failed',
    files: [] as string[], risks: [] as Risk[], errors: [] as string[], elapsedMs: 0,
    coverage: 'TS/JS syntax candidates only, including uncommitted files. No cross-function readiness, cancellation or ownership proof. Hints do not fail the scan.' }
  try {
    report.resolvedHead = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: 'pipe' })
    report.files = [...new Set(files.split('\0').filter(file => /\.[cm]?[jt]sx?$/.test(file)))].sort()
    for (const file of report.files) {
      try {
        const path = resolve(cwd, file), info = lstatSync(path)
        if (!info.isFile() || info.size > 2_097_152) throw new Error('not a regular file or exceeds 2 MiB review limit')
        const result = inspectSource(file, readFileSync(path, 'utf8'), [{ start: 1, count: Number.MAX_SAFE_INTEGER }], 'after')
        report.risks.push(...result.risks); report.errors.push(...result.errors)
        if (result.errors.length) report.status = 'partial'
      } catch (error) { report.status = 'partial'; report.errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`) }
    }
  } catch (error) { report.status = 'failed'; report.errors.push(error instanceof Error ? error.message : String(error)) }
  report.elapsedMs = Math.round(performance.now() - started)
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = process.argv[2] === '--all' ? reviewWorkspace(process.cwd()) : reviewDiff(process.cwd(), process.argv[2] ?? 'origin/main', process.argv[3])
  console.log(JSON.stringify(report, null, 2))
  if (report.status !== 'complete') process.exitCode = 2
}
