// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import sdkNode from './engineering/architecture/sdk-node-policy.json' with { type: 'json' }

const frontendRoots = [
  'business/domain', 'business/foundation', 'packages/plugin-sdk/src/ui',
  'packages/internal-data-tools/src', 'packages/internal-session-ui/src', 'packages/internal-collab-ui/src', 'packages/internal-agent-adapter-ui/src',
  'framework/client',
  'operations/applications/deployment/src',
  'observability/diagnostics/ui', 'observability/telemetry/src',
  'console/src/ui/shell', 'console/src/ui/data', 'console/src/ui/pages',
]
const controlBrowserFiles = ['console/src/ui/app.tsx', 'console/src/ui/production-clients-page.tsx', 'console/src/ui/production-server-page.tsx', 'console/src/ui/production-business-page.tsx', 'console/src/ui/production-dependencies-page.tsx', 'console/src/ui/production-versions-page.tsx', 'console/src/ui-assets.ts', 'console/src/ui-dev-assets.ts']
const pluginDiagnostics = {
  meta: { type: 'problem', schema: [], messages: {
    transport: '业务 UI 请求须使用 observation.tracedFetch / tracedJson，保留跨端 Trace。',
    response: '将失败响应转成异常时使用 withDiagnosticId(error, response) 保留诊断 ID。',
    display: '展示异常时使用 failureMessage(error, localizedText?) 保留诊断 ID。',
  } },
  create(context) {
    const display = node => {
      if (!node) return
      if (node.type === 'ConditionalExpression') { display(node.consequent); display(node.alternate) }
      if (node.type === 'ArrayExpression') node.elements.forEach(display)
      if (node.type === 'TemplateLiteral') node.expressions.forEach(display)
      if (node.type === 'LogicalExpression' || node.type === 'BinaryExpression' && node.operator === '+') { display(node.left); display(node.right) }
      if (node.type === 'ChainExpression') display(node.expression)
      const source = node.type === 'MemberExpression' && node.property.name === 'message'
        ? node.object : node.type === 'CallExpression' && node.callee.name === 'String' ? node.arguments[0] : undefined
      const value = source?.type === 'TSAsExpression' ? source.expression : source
      if (value?.type === 'Identifier' && /^(error|err|cause|reason|e)$/i.test(value.name)) {
        context.report({ node, messageId: 'display' })
      }
    }
    return {
      CallExpression(node) {
        const method = node.callee.type === 'MemberExpression' ? node.callee.property.name : node.callee.name
        if (method === 'fetch') {
          context.report({ node, messageId: 'transport' })
        }
        if (/^(set[A-Za-z]*(Errors?|Failure|Message|Notice)|error|showFeedback|showError|notifyError|reportFailure|toast)$/.test(method)) node.arguments.forEach(display)
      },
      AssignmentExpression(node) {
        if (node.left.type === 'MemberExpression' && ['textContent', 'innerText', 'title'].includes(node.left.property.name)) display(node.right)
      },
      JSXExpressionContainer(node) { display(node.expression) },
      ThrowStatement(node) {
        if (node.argument.type !== 'NewExpression') return
        const branch = node.parent.type === 'BlockStatement' ? node.parent.parent : node.parent
        if (branch?.type !== 'IfStatement' || branch.alternate === node || branch.alternate === node.parent) return
        const failed = test => test.type === 'LogicalExpression' ? failed(test.left) || failed(test.right)
          : test.type === 'UnaryExpression' && test.operator === '!' && test.argument.type === 'MemberExpression'
            && test.argument.property.name === 'ok' && /^(response|res|reply|result|[a-z]+Response)$/.test(test.argument.object.name)
        if (failed(branch.test)) context.report({ node, messageId: 'response' })
      },
    }
  },
}

const nativePathDialogNames = /^(showOpenDialog|showSaveDialog|showDirectoryPicker|showOpenFilePicker|showSaveFilePicker)$/
const nativePathDialogLiteral = /\b(FolderBrowserDialog|OpenFileDialog|choose folder|choose file)\b/
const pluginNativePathPicker = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      nativePathPicker: '本地与远端路径选择须统一使用宿主 context.pathPicker 或 @icode-teams/plugin-sdk/ui/path-input，禁止插件调用系统原生路径弹窗。',
    },
  },
  create(context) {
    const checkText = (node, text) => {
      if (typeof text === 'string' && nativePathDialogLiteral.test(text)) {
        context.report({ node, messageId: 'nativePathPicker' })
      }
    }
    return {
      CallExpression(node) {
        const callee = node.callee.type === 'ChainExpression' ? node.callee.expression : node.callee
        const method = callee.type === 'MemberExpression' ? callee.property.name : callee.name
        if (typeof method === 'string' && nativePathDialogNames.test(method)) {
          context.report({ node, messageId: 'nativePathPicker' })
        }
      },
      Literal(node) { checkText(node, node.value) },
      TemplateElement(node) { checkText(node, node.value.raw) },
    }
  },
}

const pluginUiCapabilities = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      polling: '插件前端轮询须使用 @icode-teams/plugin-sdk/ui 的 createVisibilityAwarePoller(...)，切后台自动暂停并避免并发重叠。',
      clipboard: '写入剪贴板须使用 @icode-teams/plugin-sdk/ui 的 writeClipboardText(...)，禁止裸调 navigator.clipboard.writeText。',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee.type === 'ChainExpression' ? node.callee.expression : node.callee
        if (callee.type === 'Identifier' && callee.name === 'setInterval') {
          context.report({ node, messageId: 'polling' })
          return
        }
        if (callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'setInterval') {
          const owner = callee.object
          if (owner.type === 'Identifier' && (owner.name === 'window' || owner.name === 'globalThis' || owner.name === 'self')) {
            context.report({ node, messageId: 'polling' })
            return
          }
        }
        if (callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'writeText') {
          const clipboard = callee.object.type === 'ChainExpression' ? callee.object.expression : callee.object
          if (clipboard.type === 'MemberExpression' && !clipboard.computed && clipboard.property.name === 'clipboard') {
            context.report({ node, messageId: 'clipboard' })
          }
        }
      },
    }
  },
}

const teamsPlugin = {
  rules: {
    'plugin-diagnostics': pluginDiagnostics,
    'plugin-ui-capabilities': pluginUiCapabilities,
    'no-native-path-picker': pluginNativePathPicker,
  },
}

const nodeImports = sdkNode.aggregateImports.map(name => ({ name, message: sdkNode.aggregateMessage }))
const restrictedImports = paths => ['error', { paths }]

export default tseslint.config(
  {
    files: ['{business,framework,operations,observability,engineering,console}/**/*.{ts,tsx,mts,cts}', 'packages/internal-*/src/**/*.{ts,tsx,mts,cts}'],
    ignores: ['**/tests/**', 'business/third-party/**', '**/*.d.ts', '**/docs/**', '**/dist/**'],
    languageOptions: { parser: tseslint.parser },
    rules: {
      'no-restricted-imports': restrictedImports([...nodeImports, { name: sdkNode.scannerImport, message: sdkNode.scannerMessage }]),
    },
  },
  {
    files: sdkNode.scannerServices,
    rules: { 'no-restricted-imports': restrictedImports(nodeImports) },
  },
  {
    files: ['business/{domain,foundation}/*/src/**/*.{ts,tsx}', 'packages/internal-*/src/**/*.{ts,tsx}'],
    ignores: ['**/tests/**'],
    plugins: { teams: teamsPlugin },
    rules: { 'teams/no-native-path-picker': 'error' },
  },
  {
    files: [
      'business/{domain,foundation}/*/src/client/ui/**/*.{ts,tsx}',
      'packages/plugin-sdk/src/ui/**/*.{ts,tsx}',
      'packages/internal-data-tools/src/status-page.ts',
      'packages/internal-session-ui/src/session-records/**/*.{ts,tsx}',
      'packages/internal-collab-ui/src/workflow/**/*.{ts,tsx}',
      'packages/internal-collab-ui/src/assistant/**/*.{ts,tsx}',
      'packages/internal-agent-adapter-ui/src/**/*.{ts,tsx}',
    ],
    plugins: { teams: teamsPlugin },
    rules: {
      'teams/plugin-diagnostics': 'error',
      'teams/plugin-ui-capabilities': 'error',
      'teams/no-native-path-picker': 'error',
    },
  },
  { ignores: ['node_modules/**', 'dist/**', '**/coverage/**'] },
  {
    files: [...frontendRoots.map(root => `${root}/**/*.{ts,tsx}`), ...controlBrowserFiles],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'no-alert': 'error',
      'no-restricted-syntax': ['error', {
        selector: 'CallExpression[callee.property.name=/^(scroll|scrollTo|scrollBy|scrollIntoView)$/] > ObjectExpression > Property:matches([key.name="behavior"],[key.value="behavior"])[value.value="smooth"]',
        message: '滚动行为须尊重减少动画偏好，使用 prefersReducedMotion() 或由 CSS 媒体查询控制。',
      }],
      ...reactHooks.configs.recommended.rules,
      'react-hooks/set-state-in-effect': 'off',
      'preserve-caught-error': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
    },
  },
)
