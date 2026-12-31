// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import ts from 'typescript'

function isFrame(node: ts.Node): boolean {
  return ts.isIdentifier(node) ? node.text === 'requestAnimationFrame'
    : ts.isPropertyAccessExpression(node) && node.name.text === 'requestAnimationFrame'
}

function scheduledFrames(node: ts.Node): number {
  if (ts.isFunctionLike(node)) return 0
  if (ts.isCallExpression(node) && isFrame(node.expression)) {
    const callback = node.arguments[0]
    return callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
      ? 1 + scheduledFrames(callback.body) : 1
  }
  let depth = 0
  ts.forEachChild(node, child => { depth = Math.max(depth, scheduledFrames(child)) })
  return depth
}

function numericBound(condition: ts.Expression): boolean {
  if (!ts.isBinaryExpression(condition)) return false
  const counter = ts.isNumericLiteral(condition.right) ? condition.left
    : ts.isNumericLiteral(condition.left) ? condition.right : undefined
  if (!counter || !(ts.isIdentifier(counter) || ts.isPrefixUnaryExpression(counter) || ts.isPostfixUnaryExpression(counter))) return false
  return [ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken,
    ts.SyntaxKind.GreaterThanEqualsToken].includes(condition.operatorToken.kind)
}

function inCountedLoop(wait: ts.NewExpression): boolean {
  for (let parent = wait.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) {
      const call = parent.parent
      if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)
          || call.expression.name.text !== 'evaluate' || call.arguments[0] !== parent) return false
    }
    const condition = ts.isForStatement(parent) ? parent.condition
      : ts.isWhileStatement(parent) || ts.isDoStatement(parent) ? parent.expression : undefined
    if (condition && numericBound(condition)) return true
  }
  return false
}

type FrameWait = 'counted' | 'nested' | 'frame'

export function frameWait(node: ts.Node): FrameWait | undefined {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ['evaluate', 'evaluateHandle', 'waitForFunction'].includes(node.expression.name.text)) {
    const script = node.arguments[0]
    if (script && ts.isStringLiteralLike(script) && script.text.includes('requestAnimationFrame')) {
      const source = ts.createSourceFile('browser.js', script.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      const visit = (child: ts.Node): FrameWait | undefined => directFrameWait(child) ?? ts.forEachChild(child, visit)
      return visit(source)
    }
  }
  return directFrameWait(node)
}

function directFrameWait(node: ts.Node): FrameWait | undefined {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'Promise') return
  const executor = node.arguments?.[0]
  if (!executor) return
  const depth = isFrame(executor) ? 1 : ts.isArrowFunction(executor) || ts.isFunctionExpression(executor)
    ? scheduledFrames(executor.body) : 0
  if (depth) return inCountedLoop(node) ? 'counted' : depth > 1 ? 'nested' : 'frame'
}

export function isFrameRetry(node: ts.Node): boolean {
  return ts.isIfStatement(node) && numericBound(node.expression) && scheduledFrames(node.thenStatement) > 0
}
