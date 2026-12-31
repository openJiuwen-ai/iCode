// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import ts from 'typescript'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { frameWait } from '../architecture/frame-waits.js'

const testRoots = ['business', 'framework', 'operations', 'observability', 'engineering', 'console']
  .map(owner => `${owner}/tests`)
const trustedHelpers = ['engineering/testing/flow-test.ts', 'engineering/testing/trace.ts', 'engineering/testing/fixture-module.ts', 'engineering/testing/browser.ts']

const LEGACY_WAIT_FOR_TIMEOUT_MAX: Record<string, number> = {
  'business/tests/integration/team-collaboration/task-experience-live.test.ts': 5,
  'framework/tests/system/client/client-event-recovery.test.ts': 4,
  'framework/tests/integration/ui/ui-shell-contracts.test.ts': 3,
}

const LEGACY_WAIT_FOR_FUNCTION_REREAD_MAX: Record<string, number> = {
  'business/tests/integration/account-access/account-startup-gate.test.ts': 2,
  'business/tests/integration/agent-resources/resource-publication-ui.test.ts': 1,
  'business/tests/integration/workflow-designer/orchestrator-ui.test.ts': 4,
  'console/tests/system/management/client-update-console.test.ts': 5,
}

const LEGACY_BLIND_SLEEP_MAX: Record<string, number> = {
  'business/tests/integration/account-access/account-access-oauth-login.test.ts': 1,
  'business/tests/integration/account-access/account-access.test.ts': 1,
  'business/tests/integration/agent-management/agent-tool-providers.test.ts': 1,
  'business/tests/integration/agent-management/claude-code-adapter.test.ts': 1,
  'business/tests/integration/agent-management/codex-integration.test.ts': 1,
  'business/tests/integration/agent-management/icode-bundles.test.ts': 2,
  'business/tests/integration/agent-management/icode-runtime.test.ts': 3,
  'business/tests/integration/agent-management/native-adapters.test.ts': 2,
  'business/tests/integration/agent-management/opencode-adapter.test.ts': 2,
  'business/tests/integration/agent-management/work-instance-selection.test.ts': 1,
  'business/tests/integration/agent-resources/builtin-skill-sync.test.ts': 10,
  'business/tests/integration/agent-resources/resource-version-governance.test.ts': 2,
  'business/tests/integration/auth-management/auth-management-api-token.test.ts': 1,
  'business/tests/integration/data-access/data-access-events-worker.test.ts': 4,
  'business/tests/integration/data-access/data-access-storage.test.ts': 1,
  'business/tests/integration/data-access/data-access-sync.test.ts': 2,
  'business/tests/integration/code-attribution/data-platform-attribution.test.ts': 3,
  'business/tests/integration/data-platform/data-platform-hook-install.test.ts': 1,
  'business/tests/integration/data-platform/data-platform-hook-trigger.test.ts': 11,
  'business/tests/integration/session-management/data-platform-personal-ui.test.ts': 2,
  'business/tests/integration/data-platform/data-platform-sync-trigger.test.ts': 2,
  'business/tests/integration/data-platform/data-platform-upload.test.ts': 2,
  'business/tests/integration/enterprise-connections/external-records.test.ts': 1,
  'business/tests/integration/icode-bench/icode-bench-client-ui.test.ts': 3,
  'business/tests/integration/project-management/project-lifecycle.test.ts': 4,
  'business/tests/integration/scheduled-tasks/scheduled-tasks-scheduler.test.ts': 1,
  'business/tests/integration/scm-platform/scm-platform-engine-guards.test.ts': 1,
  'business/tests/integration/team-collaboration/task-experience-live.test.ts': 3,
  'business/tests/integration/team-collaboration/task-materials.test.ts': 2,
  'business/tests/integration/team-collaboration/task-session-client.test.ts': 2,
  'business/tests/integration/team-groups/service-groups.test.ts': 1,
  'business/tests/integration/team-groups/team-groups.test.ts': 5,
  'business/tests/integration/tool-management/feature-bundle-handoff.test.ts': 1,
  'business/tests/integration/tool-management/feature-bundle.test.ts': 1,
  'business/tests/integration/workflow-designer/orchestrator-ui.test.ts': 2,
  'business/tests/integration/workflow-designer/ownership.test.ts': 1,
  'business/tests/integration/workflow-designer/scripts-store.test.ts': 1,
  'console/tests/integration/management/control-console.test.ts': 2,
  'console/tests/integration/management/control-persistence.test.ts': 3,
  'engineering/tests/integration/release/archive-publication-lock.test.ts': 1,
  'engineering/tests/integration/release/manual-release-acceptance.test.ts': 1,
  'engineering/tests/integration/release/verdaccio.test.ts': 1,
  'engineering/tests/unit/release/catalog-records.test.ts': 1,
  'engineering/tests/unit/release/catalog-tree.test.ts': 1,
  'engineering/tests/unit/release/main-integration-workflow.test.ts': 2,
  'framework/tests/system/client/client-event-recovery.test.ts': 1,
  'framework/tests/system/client/client-idle-budget.test.ts': 2,
  'framework/tests/system/client/windows-supervisor-receipt-recovery.test.ts': 2,
  'framework/tests/integration/business-host/background-job-lifecycle.test.ts': 11,
  'framework/tests/integration/business-host/content-stream.test.ts': 2,
  'framework/tests/integration/business-host/plugin-isolation.test.ts': 5,
  'framework/tests/integration/business-host/plugin-resource-evidence.test.ts': 1,
  'framework/tests/integration/business-host/service-pg.test.ts': 1,
  'framework/tests/integration/business-host/service-plugin-object-storage.test.ts': 1,
  'framework/tests/integration/client/client-process.test.ts': 1,
  'framework/tests/integration/client/core-signal-shutdown.test.ts': 1,
  'framework/tests/integration/client/core-supervision-trace.test.ts': 1,
  'framework/tests/integration/client/daemon-core-startup-budget.test.ts': 2,
  'framework/tests/integration/client/daemon-recovery-state.test.ts': 1,
  'framework/tests/integration/client/installation/file-lock.test.ts': 1,
  'framework/tests/integration/client/installation/install-management-boundary.test.ts': 2,
  'framework/tests/integration/client/liveness-deadlines.test.ts': 2,
  'framework/tests/integration/client/native-plugin-transport.test.ts': 1,
  'framework/tests/integration/client/plugins/lazy-eviction-schedules.test.ts': 8,
  'framework/tests/integration/client/process-evidence-history.test.ts': 1,
  'framework/tests/integration/client/remote/headless-core-delegation.test.ts': 1,
  'framework/tests/integration/client/updates/core-recovery.test.ts': 2,
  'framework/tests/integration/gateway/transfer.test.ts': 2,
  'framework/tests/integration/ui/startup-slot.test.ts': 3,
  'framework/tests/integration/ui/ui-shell-contracts.test.ts': 4,
  'framework/tests/integration/ui/ui.test.ts': 7,
  'framework/tests/unit/client/installation/client-installer.test.ts': 1,
  'framework/tests/unit/client/plugins/lazy-activation-contracts.test.ts': 2,
  'framework/tests/unit/client/remote/remote-tunnel.test.ts': 1,
  'framework/tests/unit/sdk/plugin-sdk.test.ts': 2,
  'framework/tests/unit/shared/atomic-file.test.ts': 1,
  'observability/tests/integration/telemetry/browser-telemetry-isolation.test.ts': 1,
  'observability/tests/integration/telemetry/client-otlp-relay.test.ts': 1,
  'observability/tests/integration/telemetry/telemetry-isolation.test.ts': 7,
  'operations/tests/integration/applications/deployment/independent-batch-preparation-wait.test.ts': 1,
  'operations/tests/integration/applications/deployment/server.test.ts': 1,
  'operations/tests/integration/applications/deployment/service-persistence.test.ts': 1,
  'operations/tests/integration/devices/core-management.test.ts': 14,
}

const LEGACY_BARE_LOCATOR_STATE_ASSERTION_MAX: Record<string, number> = {
  'business/tests/integration/account-access/account-avatar-ui.test.ts': 3,
  'business/tests/integration/account-access/account-navigation-ui.test.ts': 6,
  'business/tests/integration/account-access/account-startup-gate.test.ts': 97,
  'business/tests/integration/agent-execution/native-host.test.ts': 4,
  'business/tests/integration/agent-management/agent-adapter-ui.test.ts': 49,
  'business/tests/integration/agent-management/agent-lifecycle-ui.test.ts': 153,
  'business/tests/integration/agent-management/agent-native-files-ui.test.ts': 8,
  'business/tests/integration/agent-management/agent-tool-capabilities.test.ts': 1,
  'business/tests/integration/agent-management/codex-native-tabs-ui.test.ts': 12,
  'business/tests/integration/agent-management/dsh-configuration-ui.test.ts': 3,
  'business/tests/integration/agent-management/icode-install-guide-ui.test.ts': 7,
  'business/tests/integration/agent-management/icode-local-configuration-ui.test.ts': 46,
  'business/tests/integration/agent-management/icode-model-editor-ui.test.ts': 8,
  'business/tests/integration/agent-management/icode-skill-editor.test.ts': 6,
  'business/tests/integration/agent-management/icode-ui.test.ts': 18,
  'business/tests/integration/agent-management/icode-update-ui.test.ts': 14,
  'business/tests/integration/agent-management/opencode-configuration-ui.test.ts': 18,
  'business/tests/integration/agent-management/pi-enabled-ui.test.ts': 25,
  'business/tests/integration/agent-management/unified-configuration.test.ts': 196,
  'business/tests/integration/agent-management/workflow-entry-card.test.ts': 14,
  'business/tests/integration/agent-resources/resource-acquisition.test.ts': 13,
  'business/tests/integration/agent-resources/resource-application-dialog-ui.test.ts': 88,
  'business/tests/integration/agent-resources/resource-application-status.test.ts': 126,
  'business/tests/integration/agent-resources/resource-entry-ui.test.ts': 65,
  'business/tests/integration/agent-resources/resource-layout-ui.test.ts': 33,
  'business/tests/integration/agent-resources/resource-obtain-flow.test.ts': 8,
  'business/tests/integration/agent-resources/resource-pages.test.ts': 98,
  'business/tests/integration/agent-resources/resource-publication-ui.test.ts': 29,
  'business/tests/integration/client-configuration/client-configuration.test.ts': 26,
  'business/tests/integration/collaboration-workflow/authoring.test.ts': 38,
  'business/tests/integration/collaboration-workflow/draft-trial-ui.test.ts': 54,
  'business/tests/integration/data-access/data-access-ui.test.ts': 149,
  'business/tests/integration/session-management/data-platform-personal-ui.test.ts': 15,
  'business/tests/integration/enterprise-connections/enterprise-ui.test.ts': 55,
  'business/tests/integration/enterprise-connections/external-records.test.ts': 10,
  'business/tests/integration/environment-management/project-ui.test.ts': 4,
  'business/tests/integration/environment-management/ui-interaction.test.ts': 12,
  'business/tests/integration/hook-management/hook-configuration.test.ts': 7,
  'business/tests/integration/project-management/project-live.test.ts': 171,
  'business/tests/integration/project-management/project-roles.test.ts': 8,
  'business/tests/integration/project-management/project-ui.test.ts': 29,
  'business/tests/integration/project-testing/project-testing-ui.test.ts': 19,
  'business/tests/integration/scheduled-tasks/scheduled-tasks-ui.test.ts': 20,
  'business/tests/integration/team-collaboration/task-experience-live.test.ts': 190,
  'business/tests/integration/team-groups/team-groups.test.ts': 48,
  'business/tests/integration/teams-assistant/assistant-ui.test.ts': 66,
  'business/tests/integration/workflow-designer/entry-ui.test.ts': 69,
  'business/tests/integration/workflow-designer/orchestrator-ui.test.ts': 60,
  'business/tests/integration/workflow-designer/ui-shell.test.ts': 7,
  'console/tests/system/management/client-update-console.test.ts': 36,
  'console/tests/system/management/coordinated-console.test.ts': 95,
  'engineering/tests/integration/development/local-test-users.test.ts': 1,
  'engineering/tests/unit/testing/browser.test.ts': 3,
  'framework/tests/system/client/client-event-recovery.test.ts': 23,
  'framework/tests/system/client/client-event-startup.test.ts': 1,
  'framework/tests/system/client/local-plugin-closure.test.ts': 15,
  'framework/tests/system/client/plugin-market-closure.test.ts': 9,
  'framework/tests/integration/ui/startup-slot.test.ts': 27,
  'framework/tests/integration/ui/teams-extensions-view.test.ts': 35,
  'framework/tests/integration/ui/ui-shell-contracts.test.ts': 171,
  'framework/tests/integration/ui/ui.test.ts': 2,
  'framework/tests/integration/ui/update-notifications.test.ts': 1,
}

const LEGACY_EPHEMERAL_PORT_PROBE_MAX: Record<string, number> = {
  'framework/tests/system/client/client-event-recovery.test.ts': 1,
  'framework/tests/system/client/client-event-startup.test.ts': 1,
  'framework/tests/system/client/skeleton.test.ts': 1,
  'framework/tests/system/ui/extensions-closure.test.ts': 1,
  'framework/tests/integration/client/client-process.test.ts': 1,
  'framework/tests/integration/client/core-handover.test.ts': 1,
  'framework/tests/integration/client/daemon-core-startup-budget.test.ts': 1,
  'framework/tests/integration/client/daemon-recovery-state.test.ts': 1,
  'framework/tests/integration/client/http-request-targets.test.ts': 1,
  'framework/tests/integration/client/installation/install-management-boundary.test.ts': 1,
  'framework/tests/integration/client/liveness-deadlines.test.ts': 1,
  'framework/tests/integration/client/process-evidence-history.test.ts': 1,
  'framework/tests/integration/client/updates/core-recovery.test.ts': 1,
}

const BARE_LOCATOR_STATE_METHODS = new Set([
  'isVisible',
  'isHidden',
  'count',
  'getAttribute',
  'inputValue',
  'isChecked',
  'isDisabled',
  'isEnabled',
])

function findEphemeralPortProbeNodes(source: ts.SourceFile): ts.Node[] {
  const hits: ts.Node[] = []
  const inspectHelper = (fn: ts.FunctionLikeDeclaration, name: string | undefined) => {
    if (!fn.body || !name || !/port/i.test(name) || /(?:refused|closed|unused)/i.test(name)) return
    const isTestBody = ts.isCallExpression(fn.parent) && ts.isIdentifier(fn.parent.expression)
      && ['caseTest', 'flowTest', 'businessTest'].includes(fn.parent.expression.text)
    if (isTestBody) return
    let hasListenZero = false
    let hasClose = false
    let returnsReservation = false
    const scan = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text
          if (method === 'listen') {
            const arg0 = node.arguments[0] ? unwrapExpression(node.arguments[0]) : undefined
            if (arg0 && ts.isNumericLiteral(arg0) && Number(arg0.text) === 0) hasListenZero = true
            if (arg0 && ts.isObjectLiteralExpression(arg0) && arg0.properties.some(prop => {
              if (!ts.isPropertyAssignment(prop) || prop.name.getText(source) !== 'port') return false
              const portValue = unwrapExpression(prop.initializer)
              return ts.isNumericLiteral(portValue) && Number(portValue.text) === 0
            })) {
              hasListenZero = true
            }
          }
          if (method === 'close') hasClose = true
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'closeTestServer') {
          hasClose = true
        }
      }
      if (ts.isReturnStatement(node) && node.expression) {
        const ret = unwrapExpression(node.expression)
        if (ts.isObjectLiteralExpression(ret) && ret.properties.some(prop => prop.name && prop.name.getText(source) === 'release')) {
          returnsReservation = true
        }
      }
      ts.forEachChild(node, scan)
    }
    scan(fn.body)
    if (hasListenZero && hasClose && !returnsReservation) hits.push(fn)
  }
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) inspectHelper(node, node.name.text)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpression(node.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) inspectHelper(init, node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return hits
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function isZeroDelayLiteral(expr: ts.Expression | undefined): boolean {
  if (!expr) return false
  const unwrapped = unwrapExpression(expr)
  return ts.isNumericLiteral(unwrapped) && Number(unwrapped.text) === 0
}

function isInsideEnclosingLoop(node: ts.Node): boolean {
  let current = node.parent
  while (current) {
    if (
      ts.isWhileStatement(current)
      || ts.isDoStatement(current)
      || ts.isForStatement(current)
      || ts.isForInStatement(current)
      || ts.isForOfStatement(current)
    ) {
      return true
    }
    if (ts.isFunctionLike(current)) return false
    current = current.parent
  }
  return false
}

function isInsideSleepHelperDefinition(node: ts.Node): boolean {
  let current = node.parent
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name && /^(?:delay|sleep|pause|waitMs)$/.test(current.name.text)) {
      return true
    }
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current))
      && ts.isVariableDeclaration(current.parent)
      && ts.isIdentifier(current.parent.name)
      && /^(?:delay|sleep|pause|waitMs)$/.test(current.parent.name.text)
    ) {
      return true
    }
    if (ts.isFunctionLike(current)) return false
    current = current.parent
  }
  return false
}

function isGlobalSetTimeoutCall(call: ts.CallExpression): boolean {
  if (ts.isIdentifier(call.expression) && call.expression.text === 'setTimeout') return true
  if (ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'setTimeout') {
    const target = call.expression.expression
    if (ts.isIdentifier(target) && ['globalThis', 'window', 'global'].includes(target.text)) return true
  }
  return false
}

function isBlindNewPromiseSleep(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr)
  if (!ts.isNewExpression(unwrapped)) return false
  if (!ts.isIdentifier(unwrapped.expression) || unwrapped.expression.text !== 'Promise') return false
  const executor = unwrapped.arguments?.[0]
  if (!executor || (!ts.isArrowFunction(executor) && !ts.isFunctionExpression(executor))) return false
  const resolveParam = executor.parameters[0]
  if (!resolveParam || !ts.isIdentifier(resolveParam.name)) return false
  const resolveName = resolveParam.name.text

  let call: ts.CallExpression | undefined
  if (ts.isBlock(executor.body)) {
    if (executor.body.statements.length !== 1) return false
    const stmt = executor.body.statements[0]
    if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) call = stmt.expression
    else if (ts.isReturnStatement(stmt) && stmt.expression && ts.isCallExpression(stmt.expression)) call = stmt.expression
  } else if (ts.isCallExpression(executor.body)) {
    call = executor.body
  }
  if (!call) return false
  if (
    ts.isPropertyAccessExpression(call.expression)
    && call.expression.name.text === 'unref'
    && ts.isCallExpression(call.expression.expression)
  ) {
    call = call.expression.expression
  }
  if (!isGlobalSetTimeoutCall(call)) return false
  const callback = call.arguments[0]
  const delayArg = call.arguments[1]
  if (!callback || isZeroDelayLiteral(delayArg)) return false
  if (ts.isIdentifier(callback) && callback.text === resolveName) return true
  if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
    if (ts.isCallExpression(callback.body) && ts.isIdentifier(callback.body.expression) && callback.body.expression.text === resolveName) return true
    if (ts.isBlock(callback.body) && callback.body.statements.length === 1) {
      const stmt = callback.body.statements[0]
      if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression) && ts.isIdentifier(stmt.expression.expression) && stmt.expression.expression.text === resolveName) {
        return true
      }
    }
  }
  return false
}

function findBlindSleepNodes(source: ts.SourceFile): ts.AwaitExpression[] {
  const timerPromiseFnAliases = new Set<string>()
  const timerPromiseNsAliases = new Set<string>()
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (stmt.moduleSpecifier.text !== 'node:timers/promises' && stmt.moduleSpecifier.text !== 'timers/promises') continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings) continue
    if (ts.isNamespaceImport(bindings)) {
      timerPromiseNsAliases.add(bindings.name.text)
    } else if (ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if ((element.propertyName ?? element.name).text === 'setTimeout') {
          timerPromiseFnAliases.add(element.name.text)
        }
      }
    }
  }

  const found: ts.AwaitExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isAwaitExpression(node) && !isInsideEnclosingLoop(node) && !isInsideSleepHelperDefinition(node)) {
      if (isBlindNewPromiseSleep(node.expression)) {
        found.push(node)
      } else {
        const unwrapped = unwrapExpression(node.expression)
        if (ts.isCallExpression(unwrapped)) {
          const callee = unwrapped.expression
          const isSleepCall = (ts.isIdentifier(callee) && (/^(?:delay|sleep|pause)$/.test(callee.text) || timerPromiseFnAliases.has(callee.text)))
            || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'setTimeout' && ts.isIdentifier(callee.expression) && timerPromiseNsAliases.has(callee.expression.text))
          if (isSleepCall && unwrapped.arguments[0] && !isZeroDelayLiteral(unwrapped.arguments[0])) {
            found.push(node)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function findWaitForFunctionRereadNodes(source: ts.SourceFile): ts.CallExpression[] {
  const found: ts.CallExpression[] = []
  const extractSelectors = (node: ts.Node): Set<string> => {
    const selectors = new Set<string>()
    const visit = (current: ts.Node) => {
      if (ts.isStringLiteralLike(current) && (current.text.includes('[') || current.text.includes('.') || current.text.includes('#'))) {
        selectors.add(current.text)
      }
      ts.forEachChild(current, visit)
    }
    visit(node)
    return selectors
  }
  const firstWaitForFunction = (stmt: ts.Statement): ts.CallExpression | undefined => {
    let match: ts.CallExpression | undefined
    const visit = (current: ts.Node) => {
      if (match) return
      if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression) && current.expression.name.text === 'waitForFunction') {
        match = current
        return
      }
      ts.forEachChild(current, visit)
    }
    visit(stmt)
    return match
  }
  const firstDomTextRead = (stmt: ts.Statement): { call: ts.CallExpression; receiver: string } | undefined => {
    let match: { call: ts.CallExpression; receiver: string } | undefined
    const visit = (current: ts.Node) => {
      if (match) return
      if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)
        && ['innerText', 'textContent'].includes(current.expression.name.text)) {
        match = { call: current, receiver: current.expression.expression.getText(source) }
        return
      }
      ts.forEachChild(current, visit)
    }
    visit(stmt)
    return match
  }
  const inspectBlock = (statements: readonly ts.Statement[], inheritedLocators: Map<string, string>) => {
    const locators = new Map(inheritedLocators)
    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i]
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const matched = decl.initializer.getText(source).match(/locator\(\s*(['"`])([^'"`]+)\1\s*\)/)
            if (matched) locators.set(decl.name.text, matched[2])
          }
        }
      }
      const waitCall = firstWaitForFunction(stmt)
      if (!waitCall || i + 1 >= statements.length) continue
      const waitText = waitCall.getText(source)
      if (/aria-busy|disabled|loading|refreshPending/.test(waitText)) continue
      const nextStmt = statements[i + 1]
      const nextText = nextStmt.getText(source)
      if (/\.(click|fill|selectOption|press|check|uncheck)\(/.test(nextText)) continue
      const textRead = firstDomTextRead(nextStmt)
      if (!textRead) continue
      const waitSelectors = extractSelectors(waitCall)
      const readSelectors = extractSelectors(textRead.call)
      const mapped = locators.get(textRead.receiver)
      if (mapped) readSelectors.add(mapped)
      const sameTarget = [...waitSelectors].some(sel => readSelectors.has(sel) || [...readSelectors].some(rs => sel.includes(rs) || rs.includes(sel)))
        || (waitText.includes('document.body') && textRead.receiver.includes('body'))
      if (sameTarget) found.push(textRead.call)
    }
  }
  const walk = (node: ts.Node, locators = new Map<string, string>()) => {
    if (ts.isBlock(node)) inspectBlock(node.statements, locators)
    ts.forEachChild(node, child => walk(child, locators))
  }
  walk(source)
  return found
}

function isBareLocatorTextRead(expr: ts.Expression): boolean {
  let cur = unwrapExpression(expr)
  if (
    ts.isCallExpression(cur)
    && cur.arguments.length === 0
    && ts.isPropertyAccessExpression(cur.expression)
    && cur.expression.name.text === 'trim'
  ) {
    return isBareLocatorTextRead(cur.expression.expression)
  }
  if (
    ts.isCallExpression(cur)
    && cur.arguments.length === 1
    && ts.isIdentifier(cur.expression)
    && cur.expression.text === 'String'
  ) {
    return isBareLocatorTextRead(cur.arguments[0])
  }
  if (
    ts.isBinaryExpression(cur)
    && cur.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    && ts.isStringLiteral(unwrapExpression(cur.right))
    && (unwrapExpression(cur.right) as ts.StringLiteral).text === ''
  ) {
    return isBareLocatorTextRead(cur.left)
  }
  if (ts.isAwaitExpression(cur)) {
    const call = unwrapExpression(cur.expression)
    if (
      ts.isCallExpression(call)
      && call.arguments.length === 0
      && ts.isPropertyAccessExpression(call.expression)
      && (call.expression.name.text === 'textContent' || call.expression.name.text === 'innerText')
    ) {
      return true
    }
  }
  return false
}

function isBareLocatorIncludesRead(expr: ts.Expression): boolean {
  const cur = unwrapExpression(expr)
  return ts.isCallExpression(cur)
    && cur.arguments.length === 1
    && ts.isPropertyAccessExpression(cur.expression)
    && cur.expression.name.text === 'includes'
    && isBareLocatorTextRead(cur.expression.expression)
}

function findBareLocatorTextAssertionNodes(source: ts.SourceFile): ts.CallExpression[] {
  const found: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const obj = node.expression.expression.getText(source)
      const method = node.expression.name.text
      if ((obj === 'assert' || obj === 'check') && node.arguments.length >= 1) {
        const arg0 = node.arguments[0]
        const arg1 = node.arguments[1]
        if ((method === 'equal' || method === 'strictEqual') && arg1) {
          const rhs = unwrapExpression(arg1)
          const isNullOrBool = rhs.kind === ts.SyntaxKind.NullKeyword
            || rhs.kind === ts.SyntaxKind.TrueKeyword
            || rhs.kind === ts.SyntaxKind.FalseKeyword
          if (isBareLocatorTextRead(arg0) && !isNullOrBool) {
            found.push(node)
          } else if (isBareLocatorIncludesRead(arg0) && rhs.kind === ts.SyntaxKind.TrueKeyword) {
            found.push(node)
          }
        } else if (method === 'match' && arg1 && isBareLocatorTextRead(arg0)) {
          found.push(node)
        } else if (method === 'ok' && (isBareLocatorTextRead(arg0) || isBareLocatorIncludesRead(arg0))) {
          found.push(node)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function isBareLocatorStateRead(expr: ts.Expression): boolean {
  let cur = unwrapExpression(expr)
  if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken) {
    cur = unwrapExpression(cur.operand)
  }
  if (
    ts.isCallExpression(cur)
    && cur.arguments.length === 0
    && ts.isPropertyAccessExpression(cur.expression)
    && cur.expression.name.text === 'trim'
  ) {
    return isBareLocatorStateRead(cur.expression.expression)
  }
  if (ts.isAwaitExpression(cur)) {
    const call = unwrapExpression(cur.expression)
    if (
      ts.isCallExpression(call)
      && ts.isPropertyAccessExpression(call.expression)
      && BARE_LOCATOR_STATE_METHODS.has(call.expression.name.text)
    ) {
      const method = call.expression.name.text
      return method === 'getAttribute'
        ? call.arguments.length >= 1 && call.arguments.length <= 2
        : call.arguments.length <= 1
    }
  }
  return false
}

function findBareLocatorStateAssertionNodes(source: ts.SourceFile): ts.CallExpression[] {
  const found: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const obj = node.expression.expression.getText(source)
      const method = node.expression.name.text
      if (
        (obj === 'assert' || obj === 'check' || obj === 'checkpoint')
        && ['equal', 'strictEqual', 'match', 'ok'].includes(method)
        && node.arguments.length >= 1
        && isBareLocatorStateRead(node.arguments[0])
      ) {
        found.push(node)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function isPageReceiver(expression: ts.Expression): boolean {
  return (ts.isIdentifier(expression) && expression.text === 'page')
    || (ts.isPropertyAccessExpression(expression) && expression.name.text === 'page')
}

function ownedTestPath(root: string, file: string) {
  return ['tests', ...testRoots].some(folder => {
    const inside = relative(resolve(root, folder), file)
    return inside !== '..' && !inside.startsWith(`..${sep}`) && inside !== ''
  })
}

function trustedHelperPath(root: string, file: string) {
  return trustedHelpers.some(trusted => resolve(file) === resolve(root, trusted))
}

export function inspectFlowSource(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const errors: string[] = []
  const registrations = new Map<string, string>()
  let business = false
  const imports: string[] = []
  const fail = (node: ts.Node, message: string) => errors.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${message}`)
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue
    const module = node.moduleSpecifier.text
    imports.push(module)
    if ((module === 'node:test' || module === 'test') && !node.importClause?.isTypeOnly) {
      const clause = node.importClause
      if (clause?.name || !clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)
        || clause.namedBindings.elements.some(item => !item.isTypeOnly && ['test', 'it', 'describe', 'suite', 'default'].includes((item.propertyName ?? item.name).text))) fail(node, 'use categorized flowTest/caseTest instead of node:test')
    }
    if (module === 'playwright' && !node.importClause?.isTypeOnly) {
      const bindings = node.importClause?.namedBindings
      if (!bindings || !ts.isNamedImports(bindings)
        || bindings.elements.some(item => !item.isTypeOnly && ['chromium', 'firefox', 'webkit'].includes((item.propertyName ?? item.name).text))) {
        fail(node, 'use engineering/testing/browser.ts (launchTestBrowser / openTestPage) instead of launching a browser directly')
      }
    }
    if (module.endsWith('/support/flow-test.js') || module.endsWith('/testing/flow-test.js')) {
      const bindings = node.importClause?.namedBindings
      if (bindings && ts.isNamedImports(bindings)) for (const entry of bindings.elements) {
        const name = (entry.propertyName ?? entry.name).text
        if (['flowTest', 'businessTest', 'caseTest'].includes(name)) registrations.set(entry.name.text, name)
      }
    }
  }
  const ownershipErrors: string[] = []
  const waitForTimeoutNodes: ts.CallExpression[] = []
  let cases = 0
  const walk = (node: ts.Node) => {
    const frame = frameWait(node)
    if (frame) {
      const description = frame === 'frame' ? 'direct' : frame
      fail(node, `avoid ${description} frame waits in tests; wait for a committed result, animation completion or the expected DOM state`)
    }
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? registrations.get(node.expression.text) : undefined
      if (name) {
        cases++
        const options = node.arguments[1]
        const property = (key: string) => options && ts.isObjectLiteralExpression(options)
          ? options.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText(source) === key) as ts.PropertyAssignment | undefined : undefined
        const category = property('category')?.initializer
        const reason = property('reason')?.initializer
        const feature = property('feature')?.initializer
        if (!category || !ts.isStringLiteral(category)
          || !(name !== 'caseTest' ? ['business'] : ['unit', 'trace-contract', 'harness']).includes(category.text)) fail(node, 'explicit supported case category is required')
        if (name === 'caseTest' && (!reason || !ts.isStringLiteral(reason) || !reason.text.trim())) fail(node, 'non-business category requires a literal reason')
        if (feature) {
          const literal = (key: string) => ts.isObjectLiteralExpression(feature)
            ? feature.properties.find(item => ts.isPropertyAssignment(item) && item.name.getText(source) === key) as ts.PropertyAssignment | undefined : undefined
          const id = literal('id')?.initializer, actor = literal('actor')?.initializer, trigger = literal('trigger')?.initializer
          const pathScope = literal('pathScope')?.initializer
          if (pathScope && (!ts.isStringLiteral(pathScope) || !['instance', 'attempt'].includes(pathScope.text))) fail(node, 'feature pathScope must be a literal instance or attempt')
          if (name !== 'flowTest' || !ts.isObjectLiteralExpression(feature) || !id || !ts.isStringLiteral(id) || !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(id.text)
            || !actor || !ts.isStringLiteral(actor) || !['user', 'admin', 'system'].includes(actor.text)
            || !trigger || !ts.isStringLiteral(trigger) || !['interactive', 'automatic', 'recovery'].includes(trigger.text)) fail(node, 'feature metadata requires literal id, actor and trigger on flowTest')
        }
        business ||= name !== 'caseTest'
      }
      if (ts.isPropertyAccessExpression(node.expression) && ['checkpoint', 'precondition'].includes(node.expression.name.text)
        && !ts.isAwaitExpression(node.parent)) ownershipErrors.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: checkpoint/precondition must be directly awaited`)
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'addScriptTag') {
        const options = node.arguments[0]
        if (options && ts.isObjectLiteralExpression(options)) {
          const property = (key: string) => options.properties.find(
            item => ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) && item.name.text === key,
          ) as ts.PropertyAssignment | undefined
          const typeValue = property('type')?.initializer
          if (typeValue && ts.isStringLiteral(typeValue) && typeValue.text === 'module' && !property('url') && !property('path')) {
            fail(node, 'use addModuleScript from engineering/testing/browser.ts instead of inline addScriptTag({ type: "module" })')
          }
        }
      }
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'waitForTimeout') {
        waitForTimeoutNodes.push(node)
      }
      if (ts.isPropertyAccessExpression(node.expression) && ['check', 'uncheck', 'click'].includes(node.expression.name.text)) {
        const positionCall = node.expression.expression
        if (ts.isCallExpression(positionCall) && ts.isPropertyAccessExpression(positionCall.expression)
          && ['first', 'last', 'nth'].includes(positionCall.expression.name.text)) {
          const roleCall = positionCall.expression.expression
          if (ts.isCallExpression(roleCall) && ts.isPropertyAccessExpression(roleCall.expression)
            && roleCall.expression.name.text === 'getByRole' && isPageReceiver(roleCall.expression.expression)) {
            const roleArg = roleCall.arguments[0]
            if (roleArg && ts.isStringLiteralLike(roleArg) && roleArg.text === 'checkbox') {
              fail(node, 'scope checkbox interaction to a specific row, dialog, or region instead of page.getByRole("checkbox").first()/last()/nth()')
            }
          }
        }
      }
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'locator') {
        const selectorArg = node.arguments[0]
        if (selectorArg && ts.isStringLiteralLike(selectorArg)) {
          if (selectorArg.text.includes('.ant-select-dropdown')) {
            fail(node, 'use openAntdSelectDropdown / selectAntdOption / closeAntdSelectDropdown from engineering/testing/browser.ts instead of querying .ant-select-dropdown directly')
          } else if (isPageReceiver(node.expression.expression) && selectorArg.text.includes('.ant-select-item-option')) {
            fail(node, 'use selectAntdOption / openAntdSelectDropdown from engineering/testing/browser.ts instead of querying .ant-select-item-option on page directly')
          }
        }
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) {
        const arg = node.arguments[0]
        if (!arg || !ts.isStringLiteral(arg) || /^(?:node:)?(?:test|assert)(?:\/|$)/.test(arg.text)) fail(node, 'dynamic test/assert loading is not supported')
        else if (arg.text === 'playwright') fail(node, 'use engineering/testing/browser.ts (launchTestBrowser / openTestPage) instead of launching a browser directly')
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(source)
  const normalizedFile = file.replaceAll('\\', '/')
  const maxWaitForTimeout = LEGACY_WAIT_FOR_TIMEOUT_MAX[normalizedFile] ?? 0
  if (waitForTimeoutNodes.length > maxWaitForTimeout) {
    for (const callNode of waitForTimeoutNodes.slice(maxWaitForTimeout)) {
      fail(callNode, 'avoid waitForTimeout() in tests; wait for a concrete DOM state, response, or use page.clock instead')
    }
  }
  const rereadNodes = findWaitForFunctionRereadNodes(source)
  const maxReread = LEGACY_WAIT_FOR_FUNCTION_REREAD_MAX[normalizedFile] ?? 0
  if (rereadNodes.length > maxReread) {
    for (const callNode of rereadNodes.slice(maxReread)) {
      fail(callNode, 'avoid waitForFunction() followed by a separate innerText()/textContent() read on the same target without a stability guard; return the text from waitForFunction().jsonValue() or check aria-busy/disabled in the wait predicate')
    }
  }
  const blindSleepNodes = findBlindSleepNodes(source)
  const maxBlindSleep = LEGACY_BLIND_SLEEP_MAX[normalizedFile] ?? 0
  if (blindSleepNodes.length > maxBlindSleep) {
    for (const awaitNode of blindSleepNodes.slice(maxBlindSleep)) {
      fail(awaitNode, 'avoid blind fixed-delay sleep in tests; wait on an explicit handshake, testGate, holdTimeout, or waitFor() from engineering/testing/async.ts instead')
    }
  }
  for (const callNode of findBareLocatorTextAssertionNodes(source)) {
    fail(callNode, 'use Web-first assertLocatorText / assertLocatorInnerText / assertLocatorTextContains / assertLocatorInnerTextContains from engineering/testing/browser.ts instead of one-shot assert(await locator.textContent()/innerText())')
  }
  const bareStateNodes = findBareLocatorStateAssertionNodes(source)
  const maxBareState = LEGACY_BARE_LOCATOR_STATE_ASSERTION_MAX[normalizedFile] ?? 0
  if (bareStateNodes.length > maxBareState) {
    for (const callNode of bareStateNodes.slice(maxBareState)) {
      fail(callNode, 'use Web-first assertLocatorVisible / assertLocatorHidden / assertLocatorCount / assertLocatorAttribute / assertLocatorValue / assertLocatorChecked / assertLocatorDisabled / assertLocatorEnabled from engineering/testing/browser.ts instead of one-shot locator state assertions')
    }
  }
  const portProbeNodes = findEphemeralPortProbeNodes(source)
  const maxPortProbes = LEGACY_EPHEMERAL_PORT_PROBE_MAX[normalizedFile] ?? 0
  if (portProbeNodes.length > maxPortProbes) {
    for (const fnNode of portProbeNodes.slice(maxPortProbes)) {
      fail(fnNode, 'avoid probe-and-close ephemeral port helpers (TOCTOU EADDRINUSE risk); pass port: 0 directly or use reserveLoopbackPort / reserveLoopbackPorts from engineering/testing/http-server.ts')
    }
  }
  if (business) {
    errors.push(...ownershipErrors)
    const inspect = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'assert') fail(node, 'use supplied checkpoint assertions, not another assertion owner')
      ts.forEachChild(node, inspect)
    }
    inspect(source)
  }
  if (!cases) errors.push(`${file}: no categorized cases registered`)
  if (business && imports.some(name => /^(?:node:)?assert(?:\/|$)/.test(name))) errors.push(`${file}: business cases must use checkpoint/precondition assertion capabilities; split mixed assertion files`)
  return errors
}

export function inspectBusinessHelpers(root: string, file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return []
  seen.add(file)
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const errors: string[] = []
  const walk = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const module = node.moduleSpecifier
      if (module && ts.isStringLiteral(module)) {
        if (!(ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) && /^(?:node:)?(?:assert|test)(?:\/|$)/.test(module.text)) {
          const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : undefined
          if (!bindings || !ts.isNamedImports(bindings) || bindings.elements.some(item => !item.isTypeOnly && !['mock', 'before', 'after', 'beforeEach', 'afterEach'].includes((item.propertyName ?? item.name).text))) errors.push(`${file}: helper imports unguarded assertions/test registration`)
        }
        if (module.text.startsWith('.')) {
          const resolved = ts.resolveModuleName(module.text, file, { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }, ts.sys).resolvedModule
          if (!resolved) { errors.push(`${file}: cannot resolve helper ${module.text}`); return }
          const path = resolved.resolvedFileName
          if (ownedTestPath(root, path) && !trustedHelperPath(root, path)) errors.push(...inspectBusinessHelpers(root, path, seen))
        }
      }
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) {
      const module = node.arguments[0]
      if (!module || !ts.isStringLiteral(module) || /^(?:node:)?(?:assert|test)(?:\/|$)/.test(module.text)) errors.push(`${file}: dynamic test helper loading is not supported`)
      else if (module.text.startsWith('.')) {
        const resolved = ts.resolveModuleName(module.text, file, { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }, ts.sys).resolvedModule
        if (!resolved) errors.push(`${file}: unresolved dynamic module ${module.text}`)
        else if (ownedTestPath(root, resolved.resolvedFileName) && !trustedHelperPath(root, resolved.resolvedFileName)) errors.push(...inspectBusinessHelpers(root, resolved.resolvedFileName, seen))
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(source)
  return errors
}

export function inventoryFlowSource(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const aliases = new Set<string>()
  for (const node of source.statements) if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
    && (node.moduleSpecifier.text.endsWith('/support/flow-test.js') || node.moduleSpecifier.text.endsWith('/testing/flow-test.js')) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
    for (const item of node.importClause.namedBindings.elements) if (['caseTest', 'businessTest', 'flowTest'].includes((item.propertyName ?? item.name).text)) aliases.add(item.name.text)
  }
  const cases: Array<{file: string; line: number; name: string; category: string; reason?: string}> = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && aliases.has(node.expression.text)) {
      const options = node.arguments[1]
      const value = (key: string) => {
        const property = options && ts.isObjectLiteralExpression(options) ? options.properties.find(item => ts.isPropertyAssignment(item) && item.name.getText(source) === key) as ts.PropertyAssignment | undefined : undefined
        return property && ts.isStringLiteral(property.initializer) ? property.initializer.text : undefined
      }
      cases.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        name: ts.isStringLiteralLike(node.arguments[0]) ? node.arguments[0].text : node.arguments[0].getText(source), category: value('category') ?? 'unclassified', reason: value('reason') })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return cases
}

const excludedTestDirectories = new Set(['node_modules', 'coverage', 'dist'])
function collectTestFiles(root: string, folder: string, current = '', topLevel = true): string[] {
  const directory = current ? resolve(root, folder, current) : resolve(root, folder)
  if (!existsSync(directory)) return []
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relativePath = current ? `${current}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (excludedTestDirectories.has(entry.name) || (topLevel && entry.name.startsWith('.'))) continue
      found.push(...collectTestFiles(root, folder, relativePath, false))
    } else if (entry.name.endsWith('.test.ts')) {
      found.push(`${folder}/${relativePath}`)
    }
  }
  return found
}

export function checkFlowTests(root: string) {
  const files = ['tests', ...testRoots].flatMap(folder => collectTestFiles(root, folder)).sort()
  const errors: string[] = []
  const cases: ReturnType<typeof inventoryFlowSource> = []
  for (const file of files) {
    const text = readFileSync(resolve(root, file), 'utf8')
    errors.push(...inspectFlowSource(file, text))
    const inventory = inventoryFlowSource(file, text)
    cases.push(...inventory)
    if (inventory.some(item => item.category === 'business')) errors.push(...inspectBusinessHelpers(root, resolve(root, file)))
  }
  return { errors, legacy: 0, categorized: files.length, cases }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkFlowTests(resolve('.'))
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2))
  else {
    for (const error of result.errors) console.error(error)
    const counts = result.cases.reduce((counts, item) => ({ ...counts, [item.category]: (counts[item.category] ?? 0) + 1 }), {} as Record<string, number>)
    console.log(`Flow cases: ${result.categorized} categorized files; ${JSON.stringify(counts)}. Declaration counts precede parameter expansion; classification is not Trace verification.`)
  }
  process.exitCode = result.errors.length ? 1 : 0
}
