// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../testing/flow-test.js'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'


const root = fileURLToPath(new URL('../../../..', import.meta.url))
const scanner = join(root, 'engineering/architecture/check-style-tokens.mjs')
mkdirSync(join(root, 'coverage'), { recursive: true })
const fixtures = mkdtempSync(join(root, 'coverage/.lint-gates-'))
caseTest.after(() => rmSync(fixtures, { recursive: true, force: true }))

const scan = (dir: string, source: string) => {
  const target = join(fixtures, dir)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'sample.ts'), source)
  const relative = `coverage/${fixtures.split(/[\\/]/).pop()}/${dir}`
  return spawnSync(process.execPath, [scanner, relative], { cwd: root, encoding: 'utf8' })
}

caseTest('style token gate accepts token-based sources and rejects bare hex with location', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const clean = scan('clean', 'const color = "var(--ui-color-primary)"\n')
  assert.equal(clean.status, 0, clean.stderr)
  assert.match(clean.stdout, /样式门禁通过/)
  const dirty = scan('dirty', 'const color = "#9470c4"\n')
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /裸色值 #9470c4/)
  assert.match(dirty.stderr, /dirty[/\\]sample\.ts:1/)
  const transientRoot = join(fixtures, 'transient-guard')
  mkdirSync(join(transientRoot, 'coverage/owner-delivery-tmp'), { recursive: true })
  mkdirSync(join(transientRoot, 'dist'), { recursive: true })
  writeFileSync(join(transientRoot, 'coverage/owner-delivery-tmp/sample.ts'), 'const color = "#9470c4"\n')
  writeFileSync(join(transientRoot, 'dist/bundle.ts'), 'const color = "#9470c4"\n')
  writeFileSync(join(transientRoot, 'real.ts'), 'const color = "var(--ui-color-primary)"\n')
  const transientRel = `coverage/${fixtures.split(/[\\/]/).pop()}/transient-guard`
  const transientClean = spawnSync(process.execPath, [scanner, transientRel], { cwd: root, encoding: 'utf8' })
  assert.equal(transientClean.status, 0, transientClean.stderr)
  writeFileSync(join(transientRoot, 'real.ts'), 'const color = "#9470c4"\n')
  const transientDirty = spawnSync(process.execPath, [scanner, transientRel], { cwd: root, encoding: 'utf8' })
  assert.equal(transientDirty.status, 1)
  assert.match(transientDirty.stderr, /transient-guard[/\\]real\.ts:1/)
})

const scanCss = (dir: string, source: string) => {
  const target = join(fixtures, dir)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'app.css'), source)
  const relative = `coverage/${fixtures.split(/[\\/]/).pop()}/${dir}`
  return spawnSync(process.execPath, [scanner, relative], { cwd: root, encoding: 'utf8' })
}

caseTest('style token gate scans migrated CSS instead of only TypeScript sources', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const dirty = scanCss('css-dirty', 'body{color:#9470c4}\n')
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /app\.css:1/)
  assert.match(dirty.stderr, /裸色值 #9470c4/)
  const clean = scanCss('css-clean', 'body{color:var(--ui-color-text)}\n')
  assert.equal(clean.status, 0, clean.stderr)
})

const scanDesignSystem = (dir: string, source: string) => {
  const target = join(fixtures, dir)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'design-system.ts'), source)
  const relative = `coverage/${fixtures.split(/[\\/]/).pop()}/${dir}`
  return spawnSync(process.execPath, [scanner, relative], { cwd: root, encoding: 'utf8' })
}

caseTest('style token gate requires dark overrides for every color token in design-system', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const missing = scanDesignSystem('dark-missing', 'export const css = `:root{--ui-color-primary:purple;--ui-color-text:black}`\n')
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /--ui-color-primary 缺少暗色覆写/)
  const full = scanDesignSystem('dark-full', "export const css = `:root{--ui-color-primary:purple;--ui-color-text:black}\n:root[data-theme='dark']{--ui-color-primary:violet;--ui-color-text:white}`\n")
  assert.equal(full.status, 0, full.stderr)
})

caseTest('style token gate requires every palette to override every token in both modes', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const base = ":root{--ui-color-primary:purple;--ui-color-text:black}\n:root[data-theme='dark']{--ui-color-primary:violet;--ui-color-text:white}"
  const lightGap = scanDesignSystem('palette-light-gap', `export const css = \`${base}\n:root[data-palette='sumi']{--ui-color-primary:black}\n:root[data-palette='sumi'][data-theme='dark']{--ui-color-primary:white;--ui-color-text:white}\`\n`)
  assert.equal(lightGap.status, 1)
  assert.match(lightGap.stderr, /--ui-color-text 缺少调色板 sumi 亮色覆写/)
  const darkMissing = scanDesignSystem('palette-dark-missing', `export const css = \`${base}\n:root[data-palette='sumi']{--ui-color-primary:black;--ui-color-text:black}\`\n`)
  assert.equal(darkMissing.status, 1)
  assert.match(darkMissing.stderr, /--ui-color-primary 缺少调色板 sumi 暗色覆写/)
  const complete = scanDesignSystem('palette-complete', `export const css = \`${base}\n:root[data-palette='sumi']{--ui-color-primary:black;--ui-color-text:black}\n:root[data-palette='sumi'][data-theme='dark']{--ui-color-primary:white;--ui-color-text:white}\`\n`)
  assert.equal(complete.status, 0, complete.stderr)
})

caseTest('style token gate evaluates interpolated design-system styles instead of trusting source text', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, () => {
  const generatedGap = scanDesignSystem('generated-gap', "const light = '--ui-color-primary:purple;--ui-color-text:black;'\nconst dark = '--ui-color-primary:violet;'\nexport const designSystemCss = `:root{${light}}\\n:root[data-theme='dark']{${dark}}`\n")
  assert.equal(generatedGap.status, 1)
  assert.match(generatedGap.stderr, /--ui-color-text 缺少暗色/)
  const generatedFull = scanDesignSystem('generated-full', "const light = '--ui-color-primary:purple;'\nconst dark = '--ui-color-primary:violet;'\nexport const designSystemCss = `:root{${light}}\\n:root[data-theme='dark']{${dark}}`\n")
  assert.equal(generatedFull.status, 0, generatedFull.stderr)
})

caseTest('eslint gate rejects native dialogs in shell and plugin sources', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const { ESLint } = await import('eslint')
  const eslint = new ESLint({ cwd: root })
  for (const filePath of ['framework/client/ui/src/sample.ts', 'business/domain/example/src/client/ui/index.ts']) {
    const [result] = await eslint.lintText('export const ask = () => confirm("really?")', { filePath })
    assert.ok(result!.messages.some(message => message.ruleId === 'no-alert' && message.severity === 2))
  }
})

caseTest('SDK import diagnostics point to usable Node subpaths in editors', {
  category: 'harness', reason: 'Check ESLint configuration on plugin, publication service and non-frontend sources.',
}, async () => {
  const { ESLint } = await import('eslint')
  const eslint = new ESLint({ cwd: root })
  for (const filePath of ['business/domain/example/src/client/index.ts', 'engineering/release/sample.ts', 'business/domain/agent-resources/src/service/store.ts']) {
    const [result] = await eslint.lintText(`
      import { acquireFileLock } from '@icode-teams/plugin-sdk/node'
      export * from '@icode-teams/plugin-sdk/node/index'
      import { scanTextForSecrets } from '@icode-teams/plugin-sdk/node/secret-scanner'
      import type { SkillCredentialRisk } from '@icode-teams/plugin-sdk/node/skill-source'
      import { acquireFileLock as lock } from '@icode-teams/plugin-sdk/node/file-lock'
    `, { filePath })
    const messages = result.messages.filter(message => message.ruleId === 'no-restricted-imports')
    assert.deepEqual(messages.map(m => m.line), filePath.endsWith('/store.ts') ? [2, 3] : [2, 3, 4])
    assert.match(messages[0]!.message, /node\/file-lock/)
    if (messages.length === 3) assert.match(messages[2]!.message, /node\/skill-source/)
  }
})

caseTest('frontend scroll calls respect reduced motion', {
  category: 'harness', reason: 'Reject unconditional smooth scrolling in the shell and plugin UI without restricting unrelated options.',
}, async () => {
  const { ESLint } = await import('eslint')
  const eslint = new ESLint({ cwd: root })
  for (const filePath of ['framework/client/ui/src/sample.ts', 'packages/plugin-sdk/src/ui/workspace/sample.tsx']) {
    const [result] = await eslint.lintText(`
      view.scrollTo({ behavior: 'smooth' })
      view?.scrollIntoView({ 'behavior': 'smooth', block: 'start' })
      view.scrollBy({ behavior: prefersReducedMotion() ? 'instant' : 'smooth' })
      view.scrollTo(0, 0)
      other({ behavior: 'smooth' })
    `, { filePath })
    assert.deepEqual(result.messages.filter(m => m.ruleId === 'no-restricted-syntax').map(m => m.line), [2, 3])
  }
})

caseTest('business UI diagnostics guard rejects dropped IDs and bare requests across plugin roots', {
  category: 'harness', reason: 'Exercise ESLint against virtual plugin files without changing the workspace.',
}, async () => {
  const { ESLint } = await import('eslint')
  const eslint = new ESLint({ cwd: root })
  const check = async (filePath: string, source: string) => (await eslint.lintText(source, { filePath }))[0]!.messages
    .filter(message => message.ruleId === 'teams/plugin-diagnostics').map(message => message.messageId)
  for (const file of ['business/domain/new-plugin/src/client/ui/index.ts', 'business/foundation/example/src/client/ui/panel.tsx', 'packages/plugin-sdk/src/ui/workspace/example.ts']) {
    assert.deepEqual(await check(file, `
      const response = await fetch('/api/foo')
      if (!response.ok) throw new Error('failed')
      setError(error instanceof Error ? error.message : String(error))
      setErrors([String(reason)])
      showFeedback(cause.message)
    `), ['transport', 'response', 'display', 'display', 'display', 'display'])
    assert.deepEqual(await check(file, `
      const response = await observation.tracedFetch('sample', '/api/foo')
      if (!response.ok) throw withDiagnosticId(new Error('failed'), response)
      if (error.message !== 'cancelled') setError(failureMessage(error))
    `), [])
  }
})

caseTest('business plugin UI capabilities gate enforces poller, clipboard and bans native path pickers', {
  category: 'harness', reason: 'Exercise ESLint capability rules against virtual plugin UI and client files without mutating production sources.',
}, async () => {
  const { ESLint } = await import('eslint')
  const eslint = new ESLint({ cwd: root })
  const check = async (filePath: string, source: string) => (await eslint.lintText(source, { filePath }))[0]!.messages
    .filter(message => message.ruleId === 'teams/plugin-ui-capabilities' || message.ruleId === 'teams/no-native-path-picker')
    .map(message => message.messageId)
  for (const file of ['business/domain/new-plugin/src/client/ui/index.ts', 'business/foundation/example/src/client/ui/panel.tsx', 'packages/plugin-sdk/src/ui/workspace/example.ts']) {
    assert.deepEqual(await check(file, `
      setInterval(() => {}, 1000)
      window.setInterval(() => {}, 1000)
      globalThis.setInterval(() => {}, 1000)
      await navigator.clipboard.writeText('abc')
      await window.showDirectoryPicker()
      await dialog.showOpenDialog()
    `), ['polling', 'polling', 'polling', 'clipboard', 'nativePathPicker', 'nativePathPicker'])
    assert.deepEqual(await check(file, `
      const poller = createVisibilityAwarePoller({ intervalMs: 1000, tick: () => {} })
      poller.stop()
      await writeClipboardText('abc')
      await context.pathPicker.pick({ mode: 'directory' })
    `), [])
  }
  assert.deepEqual(await check('business/domain/example/src/client/index.ts', `
    const ps = 'Add-Type -AssemblyName System.Windows.Forms; New-Object System.Windows.Forms.FolderBrowserDialog'
    const apple = \`osascript -e "choose folder"\`
    void ps; void apple
  `), ['nativePathPicker', 'nativePathPicker'])
  assert.deepEqual(await check('business/domain/example/src/client/index.ts', `
    const apple = 'tell application "Terminal" to do script "echo hi"'
    void apple
  `), [])
})
