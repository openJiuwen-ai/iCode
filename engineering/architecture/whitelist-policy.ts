// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import ts from 'typescript'

export type PatternKind =
  | 'literal-set-membership'
  | 'literal-branch-chain'
  | 'literal-enum-option'
  | 'consumer-literal-compare'

export interface WhitelistFinding {
  file: string
  line: number
  kind: PatternKind
  subject: string
  code: string
}

const EXTENSIBLE_IDENTITY_PROPS = new Set(['adapterId', 'toolType', 'connectorId', 'connectorType'])
const EXTENSIBLE_OPTION_NAMES = new Set(['adapter', 'adapterId', 'toolType', 'connector', 'connectorId'])
const CONNECTOR_PROVIDER_FILES_EXCLUDED = (file: string): boolean =>
  file.startsWith('business/domain/connector-')
  || file.startsWith('framework/')
  || file.startsWith('console/')
  || file.startsWith('operations/')
  || file.startsWith('observability/')
  || file.startsWith('engineering/')

function isConnectorIdentityProp(file: string, name: string): boolean {
  if (EXTENSIBLE_IDENTITY_PROPS.has(name)) return true
  if (name === 'provider' && !CONNECTOR_PROVIDER_FILES_EXCLUDED(file)) {
    return file.includes('connection') || file.includes('scm') || file.includes('task-sync') || file.includes('task-sources') || file.includes('project-management')
  }
  return false
}

function isExtensibleValueProperty(file: string, node: ts.PropertyAccessExpression): boolean {
  if (isConnectorIdentityProp(file, node.name.text)) return true
  if (node.name.text === 'adapter' && ts.isIdentifier(node.expression) && node.expression.text === 'values') return true
  if (node.name.text === 'connector' && ts.isIdentifier(node.expression) && node.expression.text === 'values') return true
  return false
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

function stringLiteralText(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined
  const unwrapped = ts.isExpression(node) ? unwrapExpression(node) : node
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return undefined
}

function extractStringLiteralCollection(node: ts.Expression): string[] | undefined {
  const unwrapped = unwrapExpression(node)
  if (ts.isArrayLiteralExpression(unwrapped)) {
    if (unwrapped.elements.length < 2) return undefined
    const items: string[] = []
    for (const element of unwrapped.elements) {
      const value = stringLiteralText(element)
      if (value === undefined) return undefined
      items.push(value)
    }
    return items
  }
  if (
    ts.isNewExpression(unwrapped)
    && ts.isIdentifier(unwrapped.expression)
    && unwrapped.expression.text === 'Set'
    && unwrapped.arguments?.length === 1
  ) {
    return extractStringLiteralCollection(unwrapped.arguments[0]!)
  }
  return undefined
}

interface ScopeFrame {
  derivedVars: Map<string, boolean>
  collections: Map<string, string[] | undefined>
}

function isDerivedIdentityVar(name: string, scopes: readonly ScopeFrame[]): boolean {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const frame = scopes[i]!
    if (frame.derivedVars.has(name)) {
      return frame.derivedVars.get(name)!
    }
  }
  return false
}

function lookupLiteralCollection(name: string, scopes: readonly ScopeFrame[]): string[] | undefined {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const frame = scopes[i]!
    if (frame.collections.has(name)) {
      return frame.collections.get(name)
    }
  }
  return undefined
}

function isExtensibleIdentityExpression(
  file: string,
  node: ts.Expression,
  scopes: readonly ScopeFrame[],
): string | undefined {
  const unwrapped = unwrapExpression(node)
  if (ts.isPropertyAccessExpression(unwrapped) && isExtensibleValueProperty(file, unwrapped)) {
    return unwrapped.name.text
  }
  if (ts.isIdentifier(unwrapped)) {
    if (isConnectorIdentityProp(file, unwrapped.text) || isDerivedIdentityVar(unwrapped.text, scopes)) {
      return unwrapped.text
    }
  }
  if (
    ts.isCallExpression(unwrapped)
    && ts.isIdentifier(unwrapped.expression)
    && unwrapped.expression.text === 'String'
    && unwrapped.arguments.length === 1
  ) {
    return isExtensibleIdentityExpression(file, unwrapped.arguments[0]!, scopes)
  }
  return undefined
}

function bindPatternIntoScope(
  file: string,
  pattern: ts.BindingName,
  frame: ScopeFrame,
  scopes: readonly ScopeFrame[],
  initializer?: ts.Expression,
): void {
  if (ts.isIdentifier(pattern)) {
    const derived = Boolean(initializer && isExtensibleIdentityExpression(file, initializer, scopes))
    frame.derivedVars.set(pattern.text, derived)
    frame.collections.set(pattern.text, initializer ? extractStringLiteralCollection(initializer) : undefined)
    return
  }
  if (ts.isObjectBindingPattern(pattern)) {
    for (const element of pattern.elements) {
      if (ts.isIdentifier(element.name)) {
        const propName = element.propertyName && ts.isIdentifier(element.propertyName)
          ? element.propertyName.text
          : element.name.text
        frame.derivedVars.set(element.name.text, isConnectorIdentityProp(file, propName))
        frame.collections.set(element.name.text, undefined)
      } else {
        bindPatternIntoScope(file, element.name, frame, scopes)
      }
    }
    return
  }
  if (ts.isArrayBindingPattern(pattern)) {
    for (const element of pattern.elements) {
      if (ts.isBindingElement(element)) {
        bindPatternIntoScope(file, element.name, frame, scopes)
      }
    }
  }
}

function isScopeBoundary(node: ts.Node): boolean {
  return ts.isSourceFile(node)
    || ts.isBlock(node)
    || ts.isModuleBlock(node)
    || ts.isCaseBlock(node)
    || ts.isFunctionLike(node)
    || ts.isForStatement(node)
    || ts.isForInStatement(node)
    || ts.isForOfStatement(node)
    || ts.isCatchClause(node)
}

function populateScopeFrame(file: string, node: ts.Node, frame: ScopeFrame, scopes: readonly ScopeFrame[]): void {
  const bindVariableList = (list: ts.VariableDeclarationList): void => {
    for (const decl of list.declarations) {
      bindPatternIntoScope(file, decl.name, frame, scopes, decl.initializer)
    }
  }
  const bindStatements = (statements: ts.NodeArray<ts.Statement>): void => {
    for (let pass = 0; pass < 2; pass++) {
      for (const stmt of statements) {
        if (ts.isVariableStatement(stmt)) {
          bindVariableList(stmt.declarationList)
        }
      }
    }
  }

  if (ts.isFunctionLike(node)) {
    for (const param of node.parameters) {
      bindPatternIntoScope(file, param.name, frame, scopes)
    }
    return
  }
  if (ts.isCatchClause(node)) {
    if (node.variableDeclaration) {
      bindPatternIntoScope(file, node.variableDeclaration.name, frame, scopes)
    }
    return
  }
  if (ts.isForStatement(node)) {
    if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
      bindVariableList(node.initializer)
    }
    return
  }
  if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
    if (ts.isVariableDeclarationList(node.initializer)) {
      bindVariableList(node.initializer)
    }
    return
  }
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) {
    bindStatements(node.statements)
    return
  }
  if (ts.isCaseBlock(node)) {
    for (const clause of node.clauses) {
      bindStatements(clause.statements)
    }
  }
}

function isEqualityOperator(kind: ts.SyntaxKind): boolean {
  return kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    || kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
    || kind === ts.SyntaxKind.EqualsEqualsToken
    || kind === ts.SyntaxKind.ExclamationEqualsToken
}

function matchIdentityLiteralComparison(
  file: string,
  node: ts.Expression,
  source: ts.SourceFile,
  scopes: readonly ScopeFrame[],
): { subjectKey: string; subject: string; literal: string } | undefined {
  const unwrapped = unwrapExpression(node)
  if (!ts.isBinaryExpression(unwrapped) || !isEqualityOperator(unwrapped.operatorToken.kind)) {
    return undefined
  }
  const leftId = isExtensibleIdentityExpression(file, unwrapped.left, scopes)
  const rightLit = stringLiteralText(unwrapped.right)
  if (leftId && rightLit !== undefined && rightLit !== '') {
    return { subjectKey: unwrapped.left.getText(source).replace(/\s+/g, ''), subject: leftId, literal: rightLit }
  }
  const rightId = isExtensibleIdentityExpression(file, unwrapped.right, scopes)
  const leftLit = stringLiteralText(unwrapped.left)
  if (rightId && leftLit !== undefined && leftLit !== '') {
    return { subjectKey: unwrapped.right.getText(source).replace(/\s+/g, ''), subject: rightId, literal: leftLit }
  }
  return undefined
}

function isAdapterPlatformFile(file: string): boolean {
  return file.startsWith('business/domain/agent-adapter-')
    || file.startsWith('business/domain/connector-')
    || file.startsWith('business/domain/agent-management/')
    || file.startsWith('business/domain/agent-execution/')
    || file.startsWith('business/foundation/agent-management/')
    || file.startsWith('business/foundation/agent-execution/')
    || file.startsWith('business/foundation/agent-runtime/')
    || file.startsWith('business/foundation/connection-vault/')
    || file.startsWith('business/shared/agent-')
}

export function scanHardcodedWhitelists(file: string, text: string): WhitelistFinding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const diagnostics = (source as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics
  if (diagnostics && diagnostics.length > 0) {
    throw new Error(`${file}: TypeScript/JavaScript parse failed`)
  }

  const scopes: ScopeFrame[] = []
  const findings: WhitelistFinding[] = []
  const seen = new Set<string>()
  const reportedBinaryRoots = new Set<ts.Node>()
  const reportedTernaryRoots = new Set<ts.Node>()
  const reportedIfNodes = new Set<ts.Node>()

  const push = (node: ts.Node, kind: PatternKind, subject: string): void => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
    const key = `${line}:${subject}`
    if (seen.has(key)) return
    seen.add(key)
    findings.push({
      file,
      line,
      kind,
      subject,
      code: node.getText(source).replace(/\s+/g, ' ').slice(0, 180),
    })
  }

  const visit = (node: ts.Node): void => {
    const entersScope = isScopeBoundary(node)
    if (entersScope) {
      const frame: ScopeFrame = { derivedVars: new Map(), collections: new Map() }
      scopes.push(frame)
      populateScopeFrame(file, node, frame, scopes)
    }

    try {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length === 1) {
        const method = node.expression.name.text
        const target = unwrapExpression(node.expression.expression)
        const subject = isExtensibleIdentityExpression(file, node.arguments[0]!, scopes)
        if (subject && (method === 'includes' || method === 'has')) {
          const inlineLiterals = extractStringLiteralCollection(target)
          const refLiterals = ts.isIdentifier(target) ? lookupLiteralCollection(target.text, scopes) : undefined
          if (inlineLiterals || refLiterals) {
            push(node, 'literal-set-membership', subject)
          }
        }
      }

      if (ts.isSwitchStatement(node)) {
        const subject = isExtensibleIdentityExpression(file, node.expression, scopes)
        if (subject) {
          const literalCases = node.caseBlock.clauses.filter(clause => {
            if (!ts.isCaseClause(clause)) return false
            const value = stringLiteralText(clause.expression)
            return value !== undefined && value !== ''
          })
          if (literalCases.length >= 2) {
            push(node, 'literal-branch-chain', subject)
          }
        }
      }

      if (
        ts.isBinaryExpression(node)
        && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
        && !reportedBinaryRoots.has(node)
      ) {
        const op = node.operatorToken.kind
        const parts: ts.Expression[] = []
        const flatten = (expr: ts.Expression): void => {
          const unwrapped = unwrapExpression(expr)
          if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === op) {
            reportedBinaryRoots.add(unwrapped)
            flatten(unwrapped.left)
            flatten(unwrapped.right)
            return
          }
          parts.push(unwrapped)
        }
        flatten(node)
        const bySubject = new Map<string, { subject: string; literals: Set<string> }>()
        for (const part of parts) {
          const match = matchIdentityLiteralComparison(file, part, source, scopes)
          if (!match) continue
          const bucket = bySubject.get(match.subjectKey) ?? { subject: match.subject, literals: new Set<string>() }
          bucket.literals.add(match.literal)
          bySubject.set(match.subjectKey, bucket)
        }
        for (const { subject, literals } of bySubject.values()) {
          if (literals.size >= 2) {
            push(node, 'literal-branch-chain', subject)
          }
        }
      }

      if (ts.isConditionalExpression(node) && !reportedTernaryRoots.has(node)) {
        const bySubject = new Map<string, { subject: string; literals: Set<string> }>()
        let current: ts.Expression = node
        while (ts.isConditionalExpression(current)) {
          reportedTernaryRoots.add(current)
          const match = matchIdentityLiteralComparison(file, current.condition, source, scopes)
          if (match) {
            const bucket = bySubject.get(match.subjectKey) ?? { subject: match.subject, literals: new Set<string>() }
            bucket.literals.add(match.literal)
            bySubject.set(match.subjectKey, bucket)
          }
          current = unwrapExpression(current.whenFalse)
        }
        for (const { subject, literals } of bySubject.values()) {
          if (literals.size >= 2) {
            push(node, 'literal-branch-chain', subject)
          }
        }
      }

      if (ts.isBlock(node) || ts.isSourceFile(node)) {
        const counts = new Map<string, { subject: string; firstNode: ts.IfStatement; literals: Set<string> }>()
        for (const statement of node.statements) {
          if (!ts.isIfStatement(statement) || reportedIfNodes.has(statement)) continue
          let branch: ts.Statement | undefined = statement
          while (branch && ts.isIfStatement(branch)) {
            reportedIfNodes.add(branch)
            const match = matchIdentityLiteralComparison(file, branch.expression, source, scopes)
            if (match) {
              const bucket = counts.get(match.subjectKey) ?? {
                subject: match.subject,
                firstNode: statement,
                literals: new Set<string>(),
              }
              bucket.literals.add(match.literal)
              counts.set(match.subjectKey, bucket)
            }
            branch = branch.elseStatement
          }
        }
        for (const { subject, firstNode, literals } of counts.values()) {
          if (literals.size >= 2) {
            push(firstNode, 'literal-branch-chain', subject)
          }
        }
      }

      if (ts.isObjectLiteralExpression(node)) {
        let optionName: string | undefined
        let enumLiterals: string[] | undefined
        for (const prop of node.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : undefined
          if (key === 'name') optionName = stringLiteralText(prop.initializer)
          if (key === 'enum') enumLiterals = extractStringLiteralCollection(prop.initializer)
        }
        if (optionName && EXTENSIBLE_OPTION_NAMES.has(optionName) && enumLiterals) {
          push(node, 'literal-enum-option', optionName)
        }
      }

      if (!isAdapterPlatformFile(file) && ts.isBinaryExpression(node) && isEqualityOperator(node.operatorToken.kind)) {
        const match = matchIdentityLiteralComparison(file, node, source, scopes)
        if (match) {
          push(node, 'consumer-literal-compare', match.subject)
        }
      }

      ts.forEachChild(node, visit)
    } finally {
      if (entersScope) {
        scopes.pop()
      }
    }
  }

  visit(source)
  return findings
}
