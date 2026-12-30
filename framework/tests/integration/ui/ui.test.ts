// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'
import { assertLocatorCount, assertLocatorValue, assertLocatorVisible, launchTestBrowser, openAntdSelectDropdown } from '../../../../engineering/testing/browser.js'
import { context, propagation } from '@opentelemetry/api'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { caseTest, flowTest, type Flow, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { confirmedUpdateResult, resumableUpdatePlan, savedUpdateErrors } from '../../../client/ui/src/client-management/update-status.js'
import { requestUpdateRestart, waitForRestartResult } from '../../../client/ui/src/client-management/apply-updates.js'
import type { BrowserObservation } from '../../../client/ui/src/contracts/browser-observation.js'
import type { PlatformUpdateState } from '../../../shared/installation-contracts/platform-update-state.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { normalizeLocalState } from '../../../client/shared/local-state/local-state.js'
import { readLocalState } from '../../../client/cli/src/index.js'
import { startCore, type CoreRuntime } from '../../../client/core/src/runtime.js'
import { startUiServer, uiCss } from '../../../client/gateway/src/server.js'
import { ui } from '../../../client/ui/src/contracts/ui.js'
import { teamsTheme } from '../../../client/ui/src/theme.js'
import { defaultUiPalette, uiPaletteIds, uiPalettes } from '../../../client/ui/src/contracts/theme-palettes.js'

import { bindObservedOperation, observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'

caseTest('restart update UI binds one local restart request to the prepared target without polling installation', {
  category: 'unit', reason: 'The restart acknowledgement is separate from actual installed-version acceptance; stale and unknown acknowledgements must remain errors.',
}, async () => {
  const targetId = 'a'.repeat(64)
  const calls: Array<{ input: string; init?: RequestInit }> = []
  let status = 202
  let reply: unknown = { accepted: true, targetId }
  const observation: Pick<BrowserObservation, 'tracedJson'> = { async tracedJson<T>(_name: string, input: RequestInfo | URL, init?: RequestInit) {
    calls.push({ input: String(input), init })
    return { response: new Response(JSON.stringify(reply), { status }), value: reply as T }
  } }
  await requestUpdateRestart(targetId, observation)
  checkpoint.equal(calls.length, 1)
  checkpoint.equal(calls[0]!.input, '/api/updates/restart')
  checkpoint.deepEqual(JSON.parse(String(calls[0]!.init!.body)), { targetId })
  reply = { accepted: true, targetId: 'b'.repeat(64) }
  await checkpoint.rejects(requestUpdateRestart(targetId, observation), /尚未确认/)
  reply = { accepted: true, targetId }; status = 200
  await checkpoint.rejects(requestUpdateRestart(targetId, observation), /尚未确认/)
  reply = { error: 'target has been superseded' }; status = 409
  await checkpoint.rejects(requestUpdateRestart(targetId, observation), /superseded/)
})

caseTest('an acknowledged browser restart waits for its own durable result through Gateway downtime', {
  category: 'unit', reason: 'The event connection can stop retrying during a full Gateway replacement. Only the exact target result authorizes reloading the page.',
}, async () => {
  const targetId = 'a'.repeat(64)
  const state = (phase: 'activating' | 'applied' | 'failed', id = targetId): PlatformUpdateState => ({
    planId: id, items: [], requiresConfirmation: false, restartTarget: { id, phase },
  })
  const replies: Array<{ status: number; updates?: PlatformUpdateState; businessReady?: boolean }> = [
    { status: 502 },
    { status: 200, updates: state('activating'), businessReady: false },
    { status: 200, updates: state('applied'), businessReady: false },
    { status: 200, updates: state('applied'), businessReady: true },
  ]
  const observed: PlatformUpdateState[] = []
  const stages: string[] = []
  const observation: Pick<BrowserObservation, 'tracedJson'> = { async tracedJson<T>(_name: string, input: RequestInfo | URL) {
    checkpoint.equal(String(input), '/api/local-state')
    const reply = replies.shift()
    if (!reply) throw new Error('unexpected result query')
    const value = { updates: reply.updates, ...(reply.businessReady === undefined ? {} : { businessReady: reply.businessReady }) }
    return { response: new Response(JSON.stringify(value), { status: reply.status }), value: value as T }
  } }
  await waitForRestartResult(targetId, updates => observed.push(updates), observation, stage => stages.push(stage))
  checkpoint.deepEqual(observed.map(updates => updates.restartTarget?.phase), ['activating', 'applied', 'applied'])
  checkpoint.deepEqual(stages, ['verifying', 'reloading'], 'waits for Core businessReady before advancing to reload')
  replies.push({ status: 200, updates: state('applied', 'b'.repeat(64)) })
  await checkpoint.rejects(waitForRestartResult(targetId, updates => observed.push(updates), observation), /目标已变化/)
  replies.push({ status: 200, updates: state('failed') })
  await checkpoint.rejects(waitForRestartResult(targetId, updates => observed.push(updates), observation), /更新失败/)
})

function requestTraceHeaders(headers: Record<string, string> = {}) { traceHeaders(headers); return headers }
async function gatewayRequest(flow: Flow, records: TelemetryRecord[], path: string, status: number, body: (assert: Assertions) => Promise<void>) {
  const name = 'gateway.http.request'
  const operation = bindObservedOperation(flow, () => records, { name, componentId: 'ui-proxy', terminal: status >= 400 ? 'error' : 'ok', checkpoints: {
    response: { event: 'http.request.result', attributes: { 'http.request.method': 'POST', 'url.path': path, 'http.response.status_code': status, outcome: status >= 400 ? 'rejected' : 'ok' } },
  } })
  await operation.checkpoint('response', async (assert: Assertions) => {
    await operation.run(() => body(assert))
    await waitForTraceOperation(() => operation.records(), { name, componentId: 'ui-proxy', status: status >= 400 ? 'error' : 'ok' })
  })
}

caseTest('host exposes the stable plugin UI contract', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  checkpoint.match(uiCss, /--ui-color-primary/)
  checkpoint.match(uiCss, /\.ui-form/)
  checkpoint.match(uiCss, /\.ui-section/)
  checkpoint.match(uiCss, /\.native-main [^{]*page-scroll\{[^}]*display:flex[^}]*overflow:auto/)
  checkpoint.match(uiCss, /\.native-main [^{]*page-scroll>div\{[^}]*flex:1/)
  checkpoint.match(uiCss, /\.native-workspace,\.native-page-mount\{[^}]*height:100%/)
})

caseTest('the hidden attribute actually hides contract-classed elements', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  checkpoint.match(uiCss, /\[hidden\]\{display:none!important\}/, '[hidden] 必须有 !important 的契约级规则')
  const displayClasses = ['.ui-dialog{', '.ui-split{', '.ui-actions{'].filter(selector => uiCss.includes(`${selector}display`))
  checkpoint.ok(displayClasses.length > 0, '必须存在自带 display 的契约类，否则该规则无用武之地')
})

caseTest('dark theme overrides every color and shadow token', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const light = uiCss.match(/:root\{([^}]*)\}/)?.[1] ?? ''
  const dark = uiCss.match(/:root\[data-theme='dark'\]\{([^}]*)\}/)?.[1] ?? ''
  const tokens = [...light.matchAll(/--ui-(?:color|shadow)-[a-z0-9-]+(?=\s*:)/g)].map(match => match[0])
  checkpoint.ok(tokens.length > 0)
  for (const token of tokens) checkpoint(dark.includes(`${token}:`), `暗色主题缺少 ${token} 覆写`)
})

caseTest('dark and light theme tokens satisfy WCAG AA contrast and suppress theme-switching transition lag', { category: 'unit', reason: 'Static stylesheet and antd ThemeConfig contract verifying dual-theme contrast ratios and atomic theme switching.' }, () => {
  checkpoint.match(uiCss, /:root\.theme-switching,:root\.theme-switching \*,:root\.theme-switching \*::before,:root\.theme-switching \*::after\{transition:none!important\}/)
  const parseVars = (block: string) => Object.fromEntries([...block.matchAll(/(--ui-color-[a-z0-9-]+)\s*:\s*([^;]+)/g)].map(match => [match[1], match[2].trim()]))
  const light = parseVars(uiCss.match(/:root\{([^}]*)\}/)?.[1] ?? '')
  const dark = parseVars(uiCss.match(/:root\[data-theme='dark'\]\{([^}]*)\}/)?.[1] ?? '')
  const luminance = (hex: string) => {
    const clean = hex.replace('#', '')
    const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean
    const [r, g, b] = [0, 2, 4].map(index => {
      const value = parseInt(full.slice(index, index + 2), 16) / 255
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (fg: string, bg: string) => {
    const l1 = luminance(fg), l2 = luminance(bg)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }
  for (const [modeName, vars] of [['light', light], ['dark', dark]] as const) {
    for (const [label, fgKey, bgKey, minimum] of [
      ['table header', '--ui-color-text', '--ui-color-table-header', 7],
      ['input text', '--ui-color-text', '--ui-color-control', 7],
      ['placeholder on control', '--ui-color-placeholder', '--ui-color-control', 4.5],
      ['placeholder on surface', '--ui-color-placeholder', '--ui-color-surface', 4.5],
      ['disabled control text', '--ui-color-text-disabled', '--ui-color-control-disabled', 4.5],
      ['primary CTA text', '--ui-color-surface', '--ui-color-primary', 4.5],
      ['owner/debug badge', '--ui-color-primary-deep', '--ui-color-primary-soft', 4.5],
      ['inactive tab on toolbar', '--ui-color-text-secondary', '--ui-color-primary-faint', 4.5],
    ] as const) {
      checkpoint.ok(vars[fgKey] && vars[bgKey], `${modeName} missing ${fgKey} or ${bgKey}`)
      const ratio = contrast(vars[fgKey], vars[bgKey])
      checkpoint.ok(ratio >= minimum, `${modeName} ${label} (${vars[fgKey]} on ${vars[bgKey]}) contrast ${ratio.toFixed(2)} < ${minimum}`)
    }
    const antd = teamsTheme(modeName)
    const expectedSurface = vars['--ui-color-surface'] === '#fff' ? '#ffffff' : vars['--ui-color-surface']
    checkpoint.equal(antd.token?.colorBgContainer, expectedSurface)
    checkpoint.equal(antd.token?.colorTextLightSolid, expectedSurface)
    checkpoint.equal(antd.token?.colorTextDisabled, vars['--ui-color-text-disabled'])
    checkpoint.equal(antd.token?.colorTextPlaceholder, vars['--ui-color-placeholder'])
    checkpoint.equal(antd.components?.Table?.headerBg, vars['--ui-color-table-header'])
    checkpoint.equal(antd.components?.Segmented?.trackBg, vars['--ui-color-surface-sunken'])
    checkpoint.equal(antd.components?.Button?.defaultBg, vars['--ui-color-control'] === '#fff' ? '#ffffff' : vars['--ui-color-control'])
    checkpoint.equal(antd.components?.Button?.primaryColor, expectedSurface)
    checkpoint.equal(antd.components?.Select?.colorTextDisabled, vars['--ui-color-text-disabled'])
  }
  checkpoint.match(uiCss, /\.ant-btn-primary:disabled,\.ant-btn-primary\.ant-btn-disabled,\.ant-btn-default:disabled,\.ant-btn-default\.ant-btn-disabled\{[^}]*background:var\(--ui-color-control-disabled\)[^}]*color:var\(--ui-color-text-disabled\)[^}]*opacity:1/)
  checkpoint.match(uiCss, /button:not\(\.ant-btn\):disabled\{[^}]*opacity:1/)
})

caseTest('every palette overrides every token in both modes and keeps antd in lockstep', { category: 'unit', reason: 'Static stylesheet and antd ThemeConfig contract for palette x mode completeness.' }, () => {
  const parseVars = (block: string) => Object.fromEntries([...block.matchAll(/(--ui-(?:color|shadow)-[a-z0-9-]+)\s*:\s*([^;]+)/g)].map(match => [match[1], match[2].trim()]))
  const tokens = Object.keys(parseVars(uiCss.match(/:root\{([^}]*)\}/)?.[1] ?? ''))
  checkpoint.ok(tokens.length > 60, 'default palette must declare the full token set')
  checkpoint.deepEqual([...uiPaletteIds], ['wisteria', 'sumi', 'celadon', 'nightfall', 'cobalt', 'contrast'])
  for (const palette of uiPaletteIds) {
    for (const mode of ['light', 'dark'] as const) {
      const selector = palette === defaultUiPalette
        ? (mode === 'light' ? ':root{' : ":root[data-theme='dark']{")
        : (mode === 'light' ? `:root[data-palette='${palette}']{` : `:root[data-palette='${palette}'][data-theme='dark']{`)
      const start = uiCss.indexOf(selector)
      checkpoint(start >= 0, `${palette} ${mode} 缺少覆写块 ${selector}`)
      const vars = parseVars(uiCss.slice(start + selector.length, uiCss.indexOf('}', start)))
      for (const token of tokens) checkpoint(token in vars, `${palette} ${mode} 缺少 ${token}`)
      const colors = uiPalettes[palette][mode].colors
      checkpoint.equal(vars['--ui-color-primary'], colors.primary)
      const antd = teamsTheme(mode, palette)
      checkpoint.equal(antd.token?.colorPrimary, colors.primary)
      checkpoint.equal(antd.token?.colorBgContainer, colors.surface)
      checkpoint.equal(antd.token?.colorError, colors.danger)
      checkpoint.equal(antd.components?.Table?.headerBg, colors['table-header'])
    }
  }
})

caseTest('every palette meets contrast floors, dark elevation order and balanced semantic tones', { category: 'unit', reason: 'Static palette data contract: WCAG contrast, elevation ladder and semantic lightness balance for each palette x mode.' }, () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(index => {
      const value = parseInt(hex.slice(index, index + 2), 16) / 255
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (fg: string, bg: string) => {
    const l1 = luminance(fg), l2 = luminance(bg)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }
  for (const palette of uiPaletteIds) {
    for (const mode of ['light', 'dark'] as const) {
      const c = uiPalettes[palette][mode].colors
      const label = `${palette} ${mode}`
      for (const [name, fg, bg, minimum] of [
        ['body text', c.text, c.surface, 7],
        ['table header', c.text, c['table-header'], 7],
        ['input text', c.text, c.control, 7],
        ['muted text', c.muted, c.surface, 4.5],
        ['secondary text on hover', c['text-secondary'], c['primary-faint'], 4.5],
        ['faint text', c.faint, c.surface, 3],
        ['placeholder', c.placeholder, c.control, 4.5],
        ['disabled control text', c['text-disabled'], c['control-disabled'], 4.5],
        ['primary CTA text', c.surface, c.primary, 4.5],
        ['primary badge', c['primary-deep'], c['primary-soft'], 4.5],
        ['success badge', c.success, c['success-soft'], 4.5],
        ['warning badge', c.warning, c['warning-soft'], 4.5],
        ['danger badge', c.danger, c['danger-soft'], 4.5],
        ['info badge', c.info, c['info-soft'], 4.5],
        ...[1, 2, 3, 4, 5].map(index => [`avatar ${index}`, c['avatar-text'], c[`avatar-${index}` as 'avatar-1'], 4.5] as const),
      ] as const) {
        const ratio = contrast(fg, bg)
        checkpoint.ok(ratio >= minimum, `${label} ${name} (${fg} on ${bg}) contrast ${ratio.toFixed(2)} < ${minimum}`)
      }
      if (mode !== 'dark') continue
      checkpoint.ok(luminance(c['surface-sunken']) < luminance(c.bg) && luminance(c.bg) < luminance(c.surface) && luminance(c.surface) < luminance(c.elevated), `${label} elevation ladder must rise sunken < bg < surface < elevated`)
      checkpoint.ok(contrast(c.surface, c.workspace) >= 1.08, `${label} cards must lift off the workspace canvas`)
      checkpoint.ok(contrast(c.ring, c.surface) >= 3, `${label} focus ring contrast ${contrast(c.ring, c.surface).toFixed(2)} < 3`)
      const tones = (['success', 'warning', 'danger', 'info'] as const).map(name => contrast(c[name], c.surface))
      checkpoint.ok(Math.max(...tones) / Math.min(...tones) <= 1.4, `${label} semantic tones spread ×${(Math.max(...tones) / Math.min(...tones)).toFixed(2)} > 1.4`)
      checkpoint.ok(contrast(c.success, c.surface) < contrast(c.text, c.surface), `${label} status color must not outshine body text`)
    }
  }
})

function uiRule(selector: string): string {
  const start = uiCss.indexOf(`${selector}{`)
  checkpoint(start >= 0, `design-system.ts 缺少 ${selector} 规则`)
  return uiCss.slice(start + selector.length + 1, uiCss.indexOf('}', start))
}

caseTest('plugin ui contract keys all resolve to a design-system rule', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  for (const [key, className] of Object.entries(ui)) {
    checkpoint(uiCss.includes(`.${className}{`) || uiCss.includes(`.${className},`) || uiCss.includes(`,.${className}`), `契约键 ui.${key} → .${className} 缺少样式规则`)
  }
})

caseTest('attribution contract classes stay on existing semantic variables (03 §13.6.5)', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const mapping: Array<[string, string[]]> = [
    ['.ui-verdict-caused', ['--ui-color-success-soft', '--ui-color-success']],
    ['.ui-verdict-partial', ['--ui-color-primary-soft', '--ui-color-primary-deep']],
    ['.ui-verdict-none', ['--ui-color-fill', '--ui-color-text-secondary']],
    ['.ui-verdict-undetermined', ['--ui-color-danger-soft', '--ui-color-danger']],
    ['.ui-tag-evidence', ['--ui-color-success-soft', '--ui-color-success']],
    ['.ui-tag-local', ['--ui-color-primary-soft', '--ui-color-primary-deep']],
    ['.ui-tag-muted', ['--ui-color-fill', '--ui-color-faint']],
  ]
  for (const [selector, tokens] of mapping) {
    const rule = uiRule(selector)
    for (const token of tokens) checkpoint(rule.includes(token), `${selector} 必须使用语义变量 ${token}`)
  }
  checkpoint(!uiRule('.ui-verdict').includes('ui-status'), '判决徽标不得复用同步状态类')
  checkpoint(!uiRule('.ui-verdict-none').includes('danger'), 'not_caused 是中性结论，不得使用错误色')
  checkpoint(uiRule('.ui-line-list').includes('--ui-font-family-mono'), '逐行视图必须使用等宽字体')
  checkpoint(uiRule('.ui-line-gutter').includes('width:'), '行号列必须固定宽')
  checkpoint(uiRule('.ui-line-body').includes('white-space:pre'), '正文不得折行')
  const light = uiCss.match(/:root\{([^}]*)\}/)?.[1] ?? ''
  const dark = uiCss.match(/:root\[data-theme='dark'\]\{([^}]*)\}/)?.[1] ?? ''
  checkpoint(light.includes('--ui-font-family-mono:'), '亮色块必须声明 --ui-font-family-mono')
  checkpoint(dark.includes('--ui-font-family-mono:'), '暗色块必须同名声明 --ui-font-family-mono')
})

caseTest('page-level block containers carry the shared block spacing rhythm', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  checkpoint.match(uiCss, /\.framework-card\{[^}]*margin:var\(--ui-space-block\) 0/)
  checkpoint.match(uiCss, /\.page-state\{[^}]*margin:var\(--ui-space-block\) 0/)
})

caseTest('shell and design-system UX rules keep single-focus navigation, inline banners, and file picker contracts', { category: 'unit', reason: 'Static stylesheet contract verifying scoped sidebar button rules, settings active-hover separation, inline banners, file picker, and definition-list alignment.' }, () => {
  checkpoint.match(uiCss, /\.sidebar:not\(\.framework-sidebar\) nav>p\{/)
  checkpoint.match(uiCss, /\.sidebar nav a,\.sidebar nav button:not\(\.ant-btn\)\{/)
  checkpoint.match(uiCss, /\.settings-layout nav a:hover:not\(\[aria-current="page"\]\)\{/)
  checkpoint.match(uiCss, /\.shell-inline-banner\{[^}]*background:var\(--ui-color-warning-soft\)/)
  checkpoint.match(uiCss, /\.ui-file-picker\{[^}]*border:1px dashed var\(--ui-color-border\)/)
  checkpoint.match(uiCss, /\.settings-content dl:not\(\.team-facts\)\{[^}]*display:grid/)
  checkpoint.match(uiCss, /\.ui-field input\[readonly\],\.ui-field textarea\[readonly\],\.ui-field input:disabled,\.ui-field select:disabled,\.ui-field textarea:disabled\{[^}]*color:var\(--ui-color-text-disabled\)[^}]*background:var\(--ui-color-control-disabled\)[^}]*cursor:not-allowed/)
  checkpoint.match(uiCss, /\.ui-field input:not\(\[readonly\]\):not\(:disabled\):hover/)
})

caseTest('normalizes Core local state for Web and CLI', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const component = { id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }
  const state = normalizeLocalState({ connected: true, components: [component] })
  checkpoint.equal(state.connected, true)
  checkpoint.deepEqual(state.components, [component])
  checkpoint.throws(() => normalizeLocalState(null), /invalid state/)
  for (const value of [{}, { components: [] }, { connected: true, node: { components: [component] } }, { connected: 'true', components: [] }]) checkpoint.throws(() => normalizeLocalState(value), /invalid state/)
})

flowTest('CLI requires the local credential before calling Core', { category: 'business' }, async flow => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const directory = await mkdtemp(join(tmpdir(), 'icode-cli-credential-trace-'))
  const records: TelemetryRecord[] = []
  try {
    await observedOperation(flow, () => records, { name: 'cli.local_state', componentId: 'cli', terminal: 'error', event: 'cli.local_state.rejected', attributes: { reason: 'missing-credential' } }, async (assert: Assertions) => {
      await assert.rejects(readLocalState('http://127.0.0.1:1', '', { journalDirectory: directory }), /ICODE_LOCAL_CREDENTIAL/)
      for (const file of await readdir(directory)) records.push(...(await readFile(join(directory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
    })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

flowTest('UI proxy injects Bearer without exposing the credential', { category: 'business' }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-proxy-trace-'))
  const records: TelemetryRecord[] = []
  const daemonAuthorizations: Array<string | undefined> = []
  const secret = 'local-test-secret'
  let authorization = ''
  const coreTelemetry: Array<{ path?: string; authorization?: string; component?: string; version?: string; body: string }> = []
  const core = createServer(async (request, response) => {
    authorization = request.headers.authorization ?? ''
    if (request.url?.startsWith('/api/otlp/v1/')) {
      let body = ''; for await (const chunk of request) body += chunk
      coreTelemetry.push({ path: request.url, authorization: request.headers.authorization, component: request.headers['x-icode-telemetry-component'] as string | undefined, version: request.headers['x-icode-telemetry-version'] as string | undefined, body })
      return response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    }
    if (request.url === '/api/bundles/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      return response.end('event: bundles\ndata: {"revision":1}\n\n')
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ connected: true, components: [] }))
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const coreAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = core.address(); assert(address && typeof address === 'object'); return address })
  let uninstallCalls = 0
  let daemonTelemetryCalls = 0
  const daemon = createServer((request, response) => {
    if (request.url === '/api/operations/uninstall') uninstallCalls++
    if (request.url === '/api/telemetry') daemonTelemetryCalls++
    daemonAuthorizations.push(request.headers.authorization)
    if (request.url === '/api/events') return response.writeHead(200, { 'content-type': 'text/event-stream' }).end('event: platform\ndata: {"readyToRestart":true}\n\n')
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const daemonAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = daemon.address(); assert(address && typeof address === 'object'); return address })
  process.env.ICODE_LOCAL_CREDENTIAL = secret
  const ui = startUiServer(0, `http://127.0.0.1:${coreAddress.port}`, { dataDir, daemonUrl: `http://127.0.0.1:${daemonAddress.port}`, recordTelemetry: record => records.push(record) })
  await once(ui, 'listening')
  const uiAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = ui.address(); assert(address && typeof address === 'object'); return address })

  const base = `http://127.0.0.1:${uiAddress.port}`
  const get = async (path: string, check: (assert: Assertions, text: string) => void) => {
    const stream = path.endsWith('/events')
    const name = stream ? 'gateway.event_stream' : 'gateway.http.request'
    const operation = bindObservedOperation(flow, () => records, { name, componentId: 'ui-proxy', terminal: 'ok', checkpoints: {
      result: { event: stream ? 'gateway.event_stream.upstream' : 'http.request.result', attributes: stream
        ? { 'http.response.status_code': 200, accepted: true }
        : { 'http.request.method': 'GET', 'url.path': path, 'http.response.status_code': 200, outcome: 'ok' } },
    } })
    await operation.checkpoint('result', async (assert: Assertions) => {
      await operation.run(async () => { const response = await fetch(`${base}${path}`, { headers: requestTraceHeaders() }); check(assert, await response.text()) })
    })
  }
  try {
    await Promise.all([
      get('/', (assert: Assertions, html) => { assert(!html.includes(secret)); assert.match(html, /data-profile="prod"/) }),
      get('/app.js', (assert: Assertions, javascript) => {
        assert(!javascript.includes(secret))
        assert.match(javascript, /WebSocket/)
        assert.match(javascript, /api\/uninstall/)
        assert.doesNotMatch(javascript, /api\/recovery\/base-update\/(?:prepare|confirm)/)
        assert.match(javascript, /api\/updates\/apply-ready/)
        assert.doesNotMatch(javascript, /api\/platform\/restart/)
      }),
      get('/api/local-state', (assert: Assertions, state) => { assert(!state.includes(secret)); assert.equal(authorization, `Bearer ${secret}`) }),
      get('/api/bundles/events', (assert: Assertions, events) => { assert.match(events, /event: bundles/) }),
      get('/api/daemon/events', (assert: Assertions, events) => { assert.match(events, /event: platform/); assert.deepEqual(daemonAuthorizations, [`Bearer ${secret}`]) }),
    ])
    await gatewayRequest(flow, records, '/api/platform/restart', 404, async (assert: Assertions) => {
      assert.equal((await fetch(`${base}/api/platform/restart`, { method: 'POST', headers: requestTraceHeaders() })).status, 404)
    })
    await gatewayRequest(flow, records, '/api/uninstall', 403, async (assert: Assertions) => {
      assert.equal((await fetch(`${base}/api/uninstall`, { method: 'POST', headers: requestTraceHeaders({ origin: 'https://evil.example' }) })).status, 403)
    })
    await gatewayRequest(flow, records, '/api/uninstall', 200, async (assert: Assertions) => {
      assert.equal((await fetch(`${base}/api/uninstall`, { method: 'POST', headers: requestTraceHeaders() })).status, 200)
      assert.equal(uninstallCalls, 1)
      assert.deepEqual(daemonAuthorizations, [`Bearer ${secret}`, `Bearer ${secret}`])
    })
    const otlp = { resourceSpans: [{ scopeSpans: [] }] }
    await flow.precondition('browser OTLP relay contract is available', async (assert: Assertions) => {
      const response = await fetch(`${base}/api/otlp/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(otlp) })
      assert.equal(response.status, 200)
      const forwarded = coreTelemetry.find(call => call.path === '/api/otlp/v1/traces' && call.body === JSON.stringify(otlp))
      assert.equal(forwarded?.authorization, `Bearer ${secret}`)
      assert.equal(forwarded?.component, 'web-ui')
      assert.equal(forwarded?.version, '2.0.0')
      assert.equal(daemonTelemetryCalls, 0)
    })
  } finally {
    await Promise.all([ui, core, daemon].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    await ui.closeTrace()
    delete process.env.ICODE_LOCAL_CREDENTIAL
    await rm(dataDir, { recursive: true, force: true })
  }
})

flowTest('Gateway forwards target-bound update restart only from its own origin', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = [], calls: Array<{ path: string; body: unknown; authorization?: string }> = []
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'restart-gateway-fixture'
  const targetId = 'a'.repeat(64)
  const core = createServer((request, response) => {
    if (request.url !== '/api/updates/restart' && request.url !== '/api/updates/retry') return response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      calls.push({ path: request.url!, body: JSON.parse(body), authorization: request.headers.authorization })
      if (request.url === '/api/updates/retry') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ retried: true, targetId: 'b'.repeat(64), revision: 2 }))
        return
      }
      response.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: true, targetId }))
    })
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const ui = startUiServer(0, `http://127.0.0.1:${(core.address() as { port: number }).port}`, { recordTelemetry: record => records.push(record) })
  await once(ui, 'listening')
  const base = `http://127.0.0.1:${(ui.address() as { port: number }).port}`
  try {
    for (const origin of ['https://evil.example', 'null', 'http://localhost:1']) await gatewayRequest(flow, records, '/api/updates/restart', 403, async (check: Assertions) => {
      const response = await fetch(`${base}/api/updates/restart`, { method: 'POST', headers: requestTraceHeaders({ origin, 'content-type': 'application/json' }), body: JSON.stringify({ targetId }) })
      check.equal(response.status, 403); check.deepEqual(calls, [])
    })
    await gatewayRequest(flow, records, '/api/updates/restart', 202, async (check: Assertions) => {
      const response = await fetch(`${base}/api/updates/restart`, { method: 'POST', headers: requestTraceHeaders({ origin: base, 'content-type': 'application/json' }), body: JSON.stringify({ targetId }) })
      check.equal(response.status, 202)
      check.deepEqual(await response.json(), { accepted: true, targetId })
      check.deepEqual(calls, [{ path: '/api/updates/restart', body: { targetId }, authorization: 'Bearer restart-gateway-fixture' }])
    })
    for (const origin of ['https://evil.example', 'null', 'http://localhost:1']) await gatewayRequest(flow, records, '/api/updates/retry', 403, async (check: Assertions) => {
      const response = await fetch(`${base}/api/updates/retry`, { method: 'POST', headers: requestTraceHeaders({ origin, 'content-type': 'application/json' }), body: JSON.stringify({ targetId }) })
      check.equal(response.status, 403); check.equal(calls.length, 1)
    })
    await gatewayRequest(flow, records, '/api/updates/retry', 200, async (check: Assertions) => {
      const response = await fetch(`${base}/api/updates/retry`, { method: 'POST', headers: requestTraceHeaders({ origin: base, 'content-type': 'application/json' }), body: JSON.stringify({ targetId }) })
      check.equal(response.status, 200)
      check.deepEqual(await response.json(), { retried: true, targetId: 'b'.repeat(64), revision: 2 })
      check.deepEqual(calls[1], { path: '/api/updates/retry', body: { targetId }, authorization: 'Bearer restart-gateway-fixture' })
    })
  } finally {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await Promise.all([core, ui].map(server => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })))
    await ui.closeTrace()
  }
})

flowTest('Gateway restricts Core rescue to its own origin and fixed Daemon route', { category: 'business' }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-rescue-trace-'))
  const records: TelemetryRecord[] = []
  const credentialBefore = process.env.ICODE_LOCAL_CREDENTIAL
  const calls: { url?: string; authorization?: string }[] = []
  const daemon = createServer((request, response) => {
    calls.push({ url: request.url, authorization: request.headers.authorization })
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"oldPid":1,"newPid":2}')
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const address = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = daemon.address(); assert(address && typeof address === 'object'); return address })
  process.env.ICODE_LOCAL_CREDENTIAL = 'rescue-test-secret'
  const ui = startUiServer(0, 'http://127.0.0.1:1', { dataDir, daemonUrl: `http://127.0.0.1:${address.port}`, recordTelemetry: record => records.push(record) })
  await once(ui, 'listening')
  const uiAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = ui.address(); assert(address && typeof address === 'object'); return address })
  const base = `http://127.0.0.1:${uiAddress.port}`
  try {
    for (const path of ['/api/recovery/restart-core']) for (const origin of ['https://evil.example', 'null', 'http://localhost:1', 'http://127.0.0.1:1']) {
      await gatewayRequest(flow, records, path, 403, async (assert: Assertions) => {
        assert.equal((await fetch(`${base}${path}`, { method: 'POST', headers: requestTraceHeaders({ origin }) })).status, 403)
        assert.equal(calls.length, 0)
      })
    }
    await gatewayRequest(flow, records, '/api/recovery/restart-core', 200, async (assert: Assertions) => {
      const response = await fetch(`${base}/api/recovery/restart-core`, { method: 'POST', headers: requestTraceHeaders({ origin: base }) })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { oldPid: 1, newPid: 2 })
    })
    for (const path of ['/api/recovery/repair-core', '/api/recovery/base-update/prepare', '/api/recovery/base-update/confirm']) for (const origin of [base, 'https://evil.example']) {
      await gatewayRequest(flow, records, path, 404, async (assert: Assertions) => {
        assert.equal((await fetch(`${base}${path}`, { method: 'POST', headers: requestTraceHeaders({ origin, 'content-type': 'application/json' }), body: '{}' })).status, 404)
        assert.deepEqual(calls, [{ url: '/api/recovery/restart-core', authorization: 'Bearer rescue-test-secret' }], 'retired operations must never reach Daemon or fall through to Core')
      })
    }
    delete process.env.ICODE_LOCAL_CREDENTIAL
    await gatewayRequest(flow, records, '/api/recovery/restart-core', 503, async (assert: Assertions) => {
      assert.equal((await fetch(`${base}/api/recovery/restart-core`, { method: 'POST', headers: requestTraceHeaders({ origin: base }) })).status, 503)
      assert.equal(calls.length, 1)
    })
  } finally {
    if (credentialBefore === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = credentialBefore
    await Promise.all([ui, daemon].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    await ui.closeTrace()
    await rm(dataDir, { recursive: true, force: true })
  }
})

flowTest('Gateway cancels forwarded requests when the browser disconnects before headers or during a body', { category: 'business',  timeout: 15_000 }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-disconnect-trace-'))
  const records: TelemetryRecord[] = []
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'cancellation-test'
  let received!: () => void
  let disconnected!: () => void
  let expectedUpstreamPath = ''
  const unexpectedUpstreamPaths: string[] = []
  let partialBody = false
  const upstream = createServer((request, response) => {
    if (request.method === 'POST' && /^\/api\/otlp\/v1\/(traces|logs)$/.test(request.url ?? ''))
      return response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    if (request.url !== expectedUpstreamPath) { unexpectedUpstreamPaths.push(request.url ?? ''); response.destroy(); return }
    const onDisconnected = disconnected
    response.once('close', onDisconnected)
    if (partialBody) {
      const stream = request.url === '/api/bundles/events' || request.url === '/api/events'
      response.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' })
      response.write(stream ? ': partial\n\n' : '{')
    }
    received()
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = upstream.address(); assert(address && typeof address === 'object'); return address })
  const target = `http://127.0.0.1:${address.port}`
  const gateway = startUiServer(0, target, { dataDir, daemonUrl: target, recordTelemetry: record => records.push(record) })
  await once(gateway, 'listening')
  const gatewayAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = gateway.address(); assert(address && typeof address === 'object'); return address })
  try {
    for (const partial of [false, true]) {
      partialBody = partial
      for (const path of ['/api/local-state', '/api/daemon-state', '/api/recovery/restart-core', '/api/bundles/events', '/api/daemon/events']) {
        expectedUpstreamPath = path === '/api/daemon-state' ? '/api/state' : path === '/api/daemon/events' ? '/api/events' : path
        const stream = path.endsWith('/events')
        const acceptedStream = stream && partial
        const name = stream ? 'gateway.event_stream' : 'gateway.http.request'
        const method = path.includes('restart') ? 'POST' : 'GET'
        const operation = bindObservedOperation(flow, () => records, { name, componentId: 'ui-proxy', terminal: acceptedStream ? 'ok' : 'error', checkpoints: {
          disconnected: { event: acceptedStream ? 'gateway.event_stream.interrupted' : stream ? 'operation.failed' : 'http.request.cancelled', attributes: {
            ...(!acceptedStream ? { 'http.request.method': method } : {}), 'url.path': path,
            ...(stream && !acceptedStream ? { name } : !stream ? { outcome: 'cancelled' } : {}),
          } },
        } })
        await operation.checkpoint('disconnected', async (assert: Assertions) => {
          await operation.run(async () => {
            const arrived = new Promise<void>(resolve => { received = resolve })
            const closed = new Promise<void>(resolve => { disconnected = resolve })
            const abort = new AbortController()
            const pending = fetch(`http://127.0.0.1:${gatewayAddress.port}${path}`, { method, headers: requestTraceHeaders(), signal: abort.signal }).then(response => response.text())
            const rejected = assert.rejects(pending, /abort/i)
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`upstream did not disconnect: ${path}, partial=${partial}`)), 2_000) })
              await Promise.race([arrived, deadline])
              abort.abort()
              await rejected
              await Promise.race([closed, deadline])
            } finally {
              clearTimeout(timer)
              abort.abort()
            }
          })
          await waitForTraceOperation(() => operation.records(), { name, componentId: 'ui-proxy', status: acceptedStream ? 'ok' : 'error' })
        })
      }
    }
    await flow.precondition('every accepted upstream connection belongs to its own request', (assert: Assertions) => {
      assert.deepEqual(unexpectedUpstreamPaths, [])
    })
  } finally {
    gateway.closeAllConnections()
    upstream.closeAllConnections()
    await Promise.all([gateway, upstream].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    await gateway.closeTrace()
    await rm(dataDir, { recursive: true, force: true })
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})

flowTest('Gateway records an accepted event-stream interruption without leaving an open problem', { category: 'business',  timeout: 10_000 }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-stream-broken-'))
  const records: TelemetryRecord[] = []
  const operation = bindObservedOperation(flow, () => records, { name: 'gateway.event_stream', componentId: 'ui-proxy', terminal: 'ok', checkpoints: {
    interrupted: { event: 'gateway.event_stream.interrupted', attributes: { 'url.path': '/api/bundles/events', 'error.type': 'TypeError' } },
  } })
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'stream-failure-test'
  let breakStream!: () => void
  const upstream = createServer((request, response) => {
    if (request.url === '/api/otlp/v1/traces' || request.url === '/api/otlp/v1/logs') return response.writeHead(202).end('{}')
    if (request.url !== '/api/bundles/events') return response.writeHead(404).end()
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('event: bundles\ndata: {"revision":1}\n\n')
    breakStream = () => response.destroy()
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = upstream.address(); assert(address && typeof address === 'object'); return address })
  const target = `http://127.0.0.1:${address.port}`
  const gateway = startUiServer(0, target, { dataDir, daemonUrl: target, recordTelemetry: record => records.push(record) })
  await once(gateway, 'listening')
  const gatewayAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = gateway.address(); assert(address && typeof address === 'object'); return address })
  try {
    await operation.checkpoint('interrupted', async (assert: Assertions) => {
      await operation.run(async () => {
        const response = await fetch(`http://127.0.0.1:${gatewayAddress.port}/api/bundles/events`, { headers: requestTraceHeaders(), signal: AbortSignal.timeout(3_000) })
        assert.equal(response.status, 200)
        const reader = response.body!.getReader()
        assert.match(new TextDecoder().decode((await reader.read()).value), /revision/)
        breakStream()
        await assert.rejects(reader.read(), error => error instanceof Error && error.name !== 'TimeoutError' && /terminated|socket|network/i.test(error.message))
      })
      await waitForTraceOperation(() => operation.records(), { name: 'gateway.event_stream', componentId: 'ui-proxy', status: 'ok' })
    })
  } finally {
    gateway.closeAllConnections()
    upstream.closeAllConnections()
    await Promise.all([gateway, upstream].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    await gateway.closeTrace()
    await rm(dataDir, { recursive: true, force: true })
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})

caseTest('Gateway bounds browser telemetry when Core is unresponsive', { category: 'trace-contract', reason: 'Verifies same-origin telemetry ingress and transport timeout without recursive uploads.', timeout: 6_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-ingest-trace-'))
  const records: TelemetryRecord[] = []
  let upstreamRequests = 0
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'telemetry-timeout-test'
  const core = createServer(() => { upstreamRequests++ }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const address = core.address(); checkpoint.ok(address && typeof address === 'object')
  const gateway = startUiServer(0, `http://127.0.0.1:${address.port}`, { dataDir, recordTelemetry: record => records.push(record) })
  await once(gateway, 'listening')
  const gatewayAddress = gateway.address(); checkpoint.ok(gatewayAddress && typeof gatewayAddress === 'object')
  try {
    const base = `http://127.0.0.1:${gatewayAddress.port}`
    checkpoint.equal((await fetch(`${base}/api/otlp/v1/logs`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' })).status, 403)
    checkpoint.equal((await fetch(`${base}/api/otlp/v1/logs`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415)
    checkpoint.equal((await fetch(`${base}/api/otlp/v1/logs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status, 400)
    checkpoint.equal((await fetch(`${base}/api/otlp/v1/logs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: 'x'.repeat(524_288) }) })).status, 413)
    const started = Date.now()
    const response = await fetch(`${base}/api/otlp/v1/traces`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"resourceSpans":[]}', signal: AbortSignal.timeout(5_000),
    })
    checkpoint.equal(response.status, 502)
    checkpoint.ok(Date.now() - started < 4_500)
    checkpoint.equal(upstreamRequests, 1, 'transport observation must not produce recursive uploads')
  } finally {
    gateway.closeAllConnections()
    core.closeAllConnections()
    await Promise.all([gateway, core].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    await gateway.closeTrace()
    await rm(dataDir, { recursive: true, force: true })
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})

flowTest('Gateway rejects foreign origins and rebound hosts before forwarding bundle calls', { category: 'business' }, async flow => {
  const credentialBefore = process.env.ICODE_LOCAL_CREDENTIAL
  const records: TelemetryRecord[] = []
  const authorizations: Array<string | undefined> = []
  let calls = 0
  const core = createServer(async (request, response) => {
    if (request.url === '/api/telemetry') { let body = ''; for await (const chunk of request) body += chunk; records.push(...JSON.parse(body)); response.writeHead(202).end(); return }
    if (request.url === '/api/bundles/chrys-runtime/call') {
      calls++
      authorizations.push(request.headers.authorization)
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"result":{}}')
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const address = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = core.address(); assert(address && typeof address === 'object'); return address })
  process.env.ICODE_LOCAL_CREDENTIAL = 'bundle-origin-test'
  const ui = startUiServer(0, `http://127.0.0.1:${address.port}`, { recordTelemetry: record => records.push(record) })
  await once(ui, 'listening')
  const uiAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = ui.address(); assert(address && typeof address === 'object'); return address })
  const base = `http://127.0.0.1:${uiAddress.port}`
  const call = (headers: Record<string, string>) => fetch(`${base}/api/bundles/chrys-runtime/call`, {
    method: 'POST', headers: requestTraceHeaders({ 'content-type': 'text/plain', ...headers }),
    body: JSON.stringify({ action: 'confirm-operation', acknowledged: true }),
  })
  try {
    for (const origin of ['https://evil.example', 'null', 'http://localhost:1', 'http://127.0.0.1:1']) {
      await gatewayRequest(flow, records, '/api/bundles/chrys-runtime/call', 403, async (assert: Assertions) => { assert.equal((await call({ origin })).status, 403); assert.equal(calls, 0) })
    }
    await gatewayRequest(flow, records, '/api/bundles/chrys-runtime/call', 403, async (assert: Assertions) => {
      assert.equal((await call({ host: 'evil.example', origin: 'http://evil.example' })).status, 403)
      assert.equal(calls, 0)
    })
    await gatewayRequest(flow, records, '/api/bundles/chrys-runtime/call', 200, async (assert: Assertions) => {
      assert.equal((await call({ origin: base })).status, 200)
      assert.equal(authorizations[0], 'Bearer bundle-origin-test')
    })
    await gatewayRequest(flow, records, '/api/bundles/chrys-runtime/call', 200, async (assert: Assertions) => {
      assert.equal((await call({})).status, 200)
      assert.equal(calls, 2)
      assert.deepEqual(authorizations, ['Bearer bundle-origin-test', 'Bearer bundle-origin-test'])
    })
  } finally {
    if (credentialBefore === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = credentialBefore
    await Promise.all([ui, core].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
  }
})


caseTest('update refresh follows its immutable execution receipt and requires current healthy components', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const targets = [{ componentId: 'client-core', version: '2.0.0' }, { componentId: 'client-ui', version: '2.0.0' }]
  const execution: import('../../../shared/installation-contracts/platform-update-state.js').PlatformUpdateExecution = { planId: 'confirmed', status: 'applying',
    items: targets.map(item => ({ ...item, sha256: 'a'.repeat(64), hostApi: 'component-v1', attemptId: '00000000-0000-4000-8000-000000000001', dependencies: [], phase: 'completed' })) }
  const components = targets.map(item => ({ id: item.componentId, version: item.version, health: 'healthy' as const }))
  checkpoint.deepEqual(confirmedUpdateResult('confirmed', execution, components), { complete: false })
  execution.status = 'completed'
  checkpoint.deepEqual(confirmedUpdateResult('confirmed', execution, components), { complete: true })
  checkpoint.deepEqual(confirmedUpdateResult('confirmed', execution, [{ ...components[0], health: 'critical' }, components[1]]), { complete: false })
  checkpoint.deepEqual(confirmedUpdateResult('confirmed', undefined, components), { complete: false })
  checkpoint.deepEqual(confirmedUpdateResult('confirmed', execution, components.map(item => ({ ...item, version: '3.0.0' }))), { complete: true }, 'subsequent healthy updates do not invalidate an earlier success')
  execution.status = 'failed'
  execution.items[0].phase = 'failed'
  execution.items[0].error = 'Core startup failed'
  checkpoint.deepEqual(confirmedUpdateResult('confirmed', execution, components), { complete: false, error: 'Core startup failed' })
  checkpoint.match(confirmedUpdateResult('other', execution, components).error!, /计划不符/)
  const updates: PlatformUpdateState = { planId: 'new-plan', requiresConfirmation: false, items: [
    { ...targets[0], phase: 'failed', error: 'Core startup failed' },
    { componentId: 'client-installer', version: '3.0.0', phase: 'failed', error: 'earlier installer failure' },
  ] }
  checkpoint.match(savedUpdateErrors(updates), /Core startup failed/)
  checkpoint.match(savedUpdateErrors(updates), /earlier installer failure/)
})

caseTest('an uncertain handoff resumes its fixed confirmation instead of the remaining ready plan', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const execution: import('../../../shared/installation-contracts/platform-update-state.js').PlatformUpdateExecution = { planId: 'original-confirmation', status: 'applying',
    items: ['client-core', 'client-daemon'].map(componentId => ({ componentId, version: '2.0.0', sha256: 'a'.repeat(64), hostApi: 'component-v1',
      attemptId: '00000000-0000-4000-8000-000000000002', dependencies: [], phase: 'applying', error: 'handoff result is not yet confirmed' })) }
  const updates: PlatformUpdateState = { planId: 'remaining-ready-items', requiresConfirmation: false, execution, items: execution.items }
  checkpoint.equal(resumableUpdatePlan(updates), 'original-confirmation')
  checkpoint.match(savedUpdateErrors(updates), /result is not yet confirmed/)
  checkpoint.deepEqual(confirmedUpdateResult(execution.planId, execution, []), { complete: false })
  execution.items[1].error = undefined
  checkpoint.equal(resumableUpdatePlan(updates), undefined, 'only an unresolved paired handoff is resubmitted')
  execution.items.pop()
  checkpoint.equal(resumableUpdatePlan(updates), 'original-confirmation', 'ordinary Core uncertainty uses the same button and fixed plan')
  execution.items[0].error = undefined
  checkpoint.equal(resumableUpdatePlan(updates), undefined, 'accepted Core execution waits for verification')
  for (const item of execution.items) item.phase = 'completed'
  execution.status = 'completed'
  checkpoint.equal(resumableUpdatePlan(updates), undefined)
  checkpoint.equal(savedUpdateErrors(updates), '')
})


flowTest('Gateway drain completes an accepted write once, closes event streams and refuses new work', { category: 'business',  timeout: 10_000 }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-drain-trace-'))
  const records: TelemetryRecord[] = []
  const bindWrite = (status: number) => bindObservedOperation(flow, () => records, { name: 'gateway.http.request', componentId: 'ui-proxy', terminal: status === 200 ? 'ok' : 'error', checkpoints: {
    result: { event: 'http.request.result', attributes: { 'http.request.method': 'POST', 'url.path': '/api/bundles/example/call', 'http.response.status_code': status, outcome: status === 200 ? 'ok' : 'rejected' } },
  } })
  const acceptedWrite = bindWrite(200)
  const refusedWrite = bindWrite(503)
  const stream = bindObservedOperation(flow, () => records, { name: 'gateway.event_stream', componentId: 'ui-proxy', terminal: 'ok', checkpoints: {
    closed: { event: 'gateway.event_stream.upstream', attributes: { 'http.response.status_code': 200, accepted: true } },
  } })
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'drain-test'
  let acceptWrite!: () => void, completeWrite!: () => void
  const accepted = new Promise<void>(resolve => { acceptWrite = resolve })
  const completion = new Promise<void>(resolve => { completeWrite = resolve })
  let writes = 0
  const upstream = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    if (request.url === '/api/bundles/example/call') {
      writes++
      acceptWrite()
      if (writes === 1) await completion
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ committed: true, writes }))
    } else if (request.url === '/api/bundles/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('event: bundles\ndata: {}\n\n')
    } else response.writeHead(202).end()
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = upstream.address(); assert(address && typeof address === 'object'); return address })
  const gateway = startUiServer(0, `http://127.0.0.1:${upstreamAddress.port}`, { dataDir, recordTelemetry: record => records.push(record) })
  await once(gateway, 'listening')
  const address = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = gateway.address(); assert(address && typeof address === 'object'); return address })
  const origin = `http://127.0.0.1:${address.port}`
  let closed = false
  let closing: Promise<void> | undefined
  let write: Promise<Response> | undefined
  try {
    write = acceptedWrite.run(() => fetch(`${origin}/api/bundles/example/call`, { method: 'POST', headers: requestTraceHeaders({ 'content-type': 'application/json' }), body: '{}' }))
    await accepted
    const events = await stream.run(() => fetch(`${origin}/api/bundles/events`, { headers: requestTraceHeaders() }))
    const reader = events.body!.getReader()
    await stream.checkpoint('closed', async (assert: Assertions) => {
      assert.equal((await reader.read()).done, false)
      gateway.emit('icode-drain')
      await refusedWrite.checkpoint('result', async (assert: Assertions) => {
        const refused = await refusedWrite.run(() => fetch(`${origin}/api/bundles/example/call`, { method: 'POST', headers: requestTraceHeaders({ 'content-type': 'application/json' }), body: '{}' }))
        assert.equal(refused.status, 503)
        assert.equal(refused.headers.get('connection'), 'close')
        assert.equal(writes, 1)
      })
      assert.equal((await reader.read()).done, true)
    })
    await acceptedWrite.checkpoint('result', async (assert: Assertions) => {
      closing = new Promise<void>((resolve, reject) => gateway.close(error => { closed = true; error ? reject(error) : resolve() }))
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(closed, false, 'shutdown waits for the accepted write response')
      completeWrite()
      assert.deepEqual(await (await write!).json(), { committed: true, writes: 1 })
      await closing
      assert.equal(writes, 1, 'drain does not retry a business write')
    })
  } finally {
    completeWrite()
    if (write) await write.then(response => { if (!response.bodyUsed) return response.body?.cancel() }, () => undefined)
    gateway.closeAllConnections()
    upstream.closeAllConnections()
    if (closing) await closing
    else await new Promise<void>((resolve, reject) => gateway.close(error => error ? reject(error) : resolve()))
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
    await gateway.closeTrace()
    await rm(dataDir, { recursive: true, force: true })
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})


flowTest('Gateway never replays a business write through an upstream redirect', { category: 'business' }, async flow => {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'redirect-write-test'
  const records: TelemetryRecord[] = []
  let writes = 0
  const upstream = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk
    if (request.url === '/api/telemetry') records.push(...JSON.parse(body))
    if (request.url?.startsWith('/api/bundles/example/call')) {
      writes++
      response.writeHead(307, { location: '/api/bundles/example/call?redirected=true' }).end()
    } else response.writeHead(202).end()
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = upstream.address(); assert(address && typeof address === 'object'); return address })
  const gateway = startUiServer(0, `http://127.0.0.1:${address.port}`, { recordTelemetry: record => records.push(record) })
  await once(gateway, 'listening')
  const gatewayAddress = await flow.precondition('fixture listener is ready', (assert: Assertions) => { const address = gateway.address(); assert(address && typeof address === 'object'); return address })
  try {
    await gatewayRequest(flow, records, '/api/bundles/example/call', 502, async (assert: Assertions) => {
      const response = await fetch(`http://127.0.0.1:${gatewayAddress.port}/api/bundles/example/call`, {
        method: 'POST', headers: requestTraceHeaders({ 'content-type': 'application/json' }), body: '{"action":"write"}',
      })
      assert.equal(response.status, 502)
      assert.equal((await response.json()).outcome, 'unknown')
      assert.equal(writes, 1)
    })
  } finally {
    gateway.closeAllConnections()
    upstream.closeAllConnections()
    await Promise.all([gateway, upstream].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})

for (const status of [401, 403, 500]) flowTest(`Gateway event recovery does not retry upstream HTTP ${status}`, { category: 'business' }, async flow => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-stream-reject-'))
  const records: TelemetryRecord[] = []
  const operation = bindObservedOperation(flow, () => records, { name: 'gateway.event_stream', componentId: 'ui-proxy', terminal: 'error', checkpoints: {
    rejected: { event: 'gateway.event_stream.upstream', attributes: { 'http.response.status_code': status, accepted: false } },
  } })
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'event-error-test'
  const upstream = createServer((_, response) => response.writeHead(status).end('rejected')).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const gateway = startUiServer(0, `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, { dataDir, recordTelemetry: record => records.push(record) })
  await once(gateway, 'listening')
  try {
    await operation.checkpoint('rejected', async (assert: Assertions) => {
      await operation.run(async () => {
        const response = await fetch(`http://127.0.0.1:${(gateway.address() as { port: number }).port}/api/bundles/events`, { headers: requestTraceHeaders(), signal: AbortSignal.timeout(3_000) })
        assert.equal(response.status, 502)
        assert.match(response.headers.get('content-type')!, /application\/json/)
        assert.doesNotMatch(await response.text(), /retry:|event: unavailable/)
      })
      await waitForTraceOperation(() => operation.records(), { name: 'gateway.event_stream', componentId: 'ui-proxy', status: 'error' })
    })
  } finally {
    await Promise.all([gateway, upstream].map(server => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    })))
    await gateway.closeTrace()
    await rm(dataDir, { recursive: true, force: true })
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})

caseTest('unified shell keeps compact navigation and native document scrolling', { category: 'unit', reason: 'Production CSS protects compact rails and the scroll boundary while retaining min-size constraints and native workspace sizing.' }, () => {
  checkpoint.match(uiCss, /--ui-shell-sidebar:160px/)
  checkpoint.match(uiCss, /settings-layout\{[^}]*164px minmax\(0,1fr\)/)
  checkpoint.match(uiCss, /settings-layout>nav\{[^}]*position:sticky[^}]*overflow-y:auto/)
  checkpoint.match(uiCss, /navigation-empty\{[^}]*37px/)
  checkpoint.match(uiCss, /native-main \.page-scroll\{[^}]*overflow:auto/)
  checkpoint.match(uiCss, /extension-facts \.extension-version\{grid-column:1\/-1/)
  checkpoint.match(uiCss, /extension-facts dd\{[^}]*overflow-wrap:anywhere[^}]*white-space:normal/)
})

caseTest('Gateway forwards content-addressed bundle cache headers', { category: 'unit', reason: 'The browser reaches Core through the Gateway; dropping immutable cache-control would refetch every UI module.' }, async () => {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'gateway-bundle-cache-test'
  const upstream = createServer((request, response) => {
    if (request.url === '/api/bundles/example/ui.js?d=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' })
      response.end('export {}')
      return
    }
    response.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-bundle-cache-'))
  const gateway = startUiServer(0, `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, { dataDir, daemonUrl: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, recordTelemetry: () => {} })
  await once(gateway, 'listening')
  try {
    const response = await fetch(`http://127.0.0.1:${(gateway.address() as { port: number }).port}/api/bundles/example/ui.js?d=${'a'.repeat(64)}`)
    checkpoint.equal(response.status, 200)
    checkpoint.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  } finally {
    await new Promise<void>((resolve, reject) => { gateway.close(error => error ? reject(error) : resolve()); gateway.closeAllConnections() })
    await new Promise<void>((resolve, reject) => { upstream.close(error => error ? reject(error) : resolve()); upstream.closeAllConnections() })
    await gateway.closeTrace()
    await rm(dataDir, { recursive: true, force: true })
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})

caseTest('Shared confirmations remain clickable above nested configuration dialogs and restore focus without reopening disposed pages', { category:'unit',reason:'Real Chromium mouse hit testing covers top-layer confirmation, cancellation, Escape, repeated actions and abort above two native dialogs.',timeout:30_000 },async()=>{
  const bundle=await build({stdin:{contents:`import {confirmAction} from './framework/client/ui/src/contracts/ui.ts';
    const config=document.querySelector('#config'),maintenance=document.querySelector('#maintenance');config.showModal();maintenance.showModal();
    window.abort=new AbortController();window.results=[];
    for(const button of maintenance.querySelectorAll('button'))button.onclick=async()=>window.results.push(await confirmAction({title:button.textContent,message:'确认此操作',signal:window.abort.signal}));`,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm'})
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html; charset=utf-8');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<dialog id="config"><input aria-label="名称"></dialog><dialog id="maintenance"><button>升级</button><button>修复</button><button>卸载</button></dialog><script type="module" src="/app.js"></script>')})
  server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  try{
    await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port)
    for(const [index,action] of ['升级','修复','卸载'].entries()){
      const opener=page.getByRole('button',{name:action,exact:true});await opener.click()
      const confirm=page.locator('dialog.ui-dialog').getByRole('button',{name:'确认',exact:true}),box=await confirm.boundingBox();checkpoint.ok(box)
      checkpoint.equal(await confirm.evaluate(node=>{const r=node.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===node}),true)
      if(index===0)await page.mouse.click(box!.x+box!.width/2,box!.y+box!.height/2)
      else if(index===1)await page.getByRole('button',{name:'取消',exact:true}).click()
      else await page.keyboard.press('Escape')
      await page.waitForFunction(count=>(window as any).results.length===count,index+1)
      checkpoint.equal(await opener.evaluate(node=>document.activeElement===node),true)
      checkpoint.equal(await page.locator('dialog[open]').count(),2)
    }
    checkpoint.deepEqual(await page.evaluate(()=>(window as any).results),[true,false,false])
    await page.getByRole('button',{name:'升级',exact:true}).click();await page.locator('dialog.ui-dialog').waitFor()
    await page.evaluate(()=>{(window as any).abort.abort();document.querySelector('#maintenance')!.remove();document.querySelector('#config')!.remove()})
    await page.waitForFunction(()=>(window as any).results.length===4);checkpoint.equal(await page.locator('dialog').count(),0)
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('Gateway quietWhenUntracedOk silences untraced 200 attached-summaries and daemon-state probes while preserving errors and traced calls', {
  category: 'trace-contract',
  reason: 'Verifies Gateway suppresses steady-state OTLP noise for untraced 200 attached-summaries and daemon-state polls while retaining error events and traced spans.',
}, async () => {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'quiet-probe-secret'
  const records: TelemetryRecord[] = []
  let daemonStatus = 200
  const daemon = createServer((_request, response) => {
    response.writeHead(daemonStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: daemonStatus === 200 }))
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const daemonUrl = `http://127.0.0.1:${(daemon.address() as { port: number }).port}`
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-quiet-probe-'))
  const gateway = startUiServer(0, daemonUrl, { dataDir, daemonUrl, recordTelemetry: record => records.push(record) })
  await once(gateway, 'listening')
  const base = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`
  try {
    const okAttached = await fetch(`${base}/api/remote-endpoints/attached-summaries`, {
      headers: { authorization: 'Bearer quiet-probe-secret' },
    })
    checkpoint.equal(okAttached.status, 200)
    const okDaemon = await fetch(`${base}/api/daemon-state`)
    checkpoint.equal(okDaemon.status, 200)
    checkpoint.equal(records.length, 0, 'fast untraced 200 attached-summaries and daemon-state probes must emit zero telemetry records')

    const deniedAttached = await fetch(`${base}/api/remote-endpoints/attached-summaries`, {
      headers: { authorization: 'Bearer wrong-secret' },
    })
    checkpoint.equal(deniedAttached.status, 401)
    checkpoint.ok(
      records.some(r => r.name === 'http.request.result' && r.attributes?.['url.path'] === '/api/remote-endpoints/attached-summaries' && r.attributes?.['http.response.status_code'] === 401 && r.status === 'error'),
      'rejected attached-summaries probe must still emit an error event',
    )

    daemonStatus = 500
    const failedDaemon = await fetch(`${base}/api/daemon-state`)
    checkpoint.equal(failedDaemon.status, 500)
    checkpoint.ok(
      records.some(r => r.name === 'http.request.result' && r.attributes?.['url.path'] === '/api/daemon-state' && r.attributes?.['http.response.status_code'] === 500 && r.status === 'error'),
      'failed daemon-state probe must still emit an error event',
    )

    const traceId = 'c'.repeat(32)
    const tracedAttached = await fetch(`${base}/api/remote-endpoints/attached-summaries`, {
      headers: { authorization: 'Bearer quiet-probe-secret', traceparent: `00-${traceId}-${'1'.repeat(16)}-01` },
    })
    checkpoint.equal(tracedAttached.status, 200)
    checkpoint.ok(
      records.some(r => r.kind === 'span' && r.name === 'gateway.http.request' && r.traceId === traceId),
      'traced attached-summaries request must retain its full span',
    )
  } finally {
    await new Promise<void>((resolve, reject) => { gateway.close(error => error ? reject(error) : resolve()); gateway.closeAllConnections() })
    await new Promise<void>((resolve, reject) => { daemon.close(error => error ? reject(error) : resolve()); daemon.closeAllConnections() })
    await gateway.closeTrace()
    await rm(dataDir, { recursive: true, force: true })
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})

caseTest('createVisibilityAwarePoller pauses timers while hidden, skips hidden transitions, debounces resume, and cleans up on abort', {
  category: 'unit',
  reason: 'Verifies the shared visibility-aware UI poller contract used across plugin UIs to eliminate background polling when tabs are hidden.',
}, async () => {
  const { createVisibilityAwarePoller, isDocumentHidden } = await import('../../../client/ui/src/contracts/ui.js')
  const docListeners = new Map<string, Set<() => void>>()
  const winListeners = new Map<string, Set<() => void>>()
  const fakeDoc = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener(type: string, fn: () => void) {
      let set = docListeners.get(type); if (!set) { set = new Set(); docListeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type: string, fn: () => void) { docListeners.get(type)?.delete(fn) },
    defaultView: {
      addEventListener(type: string, fn: () => void) {
        let set = winListeners.get(type); if (!set) { set = new Set(); winListeners.set(type, set) }
        set.add(fn)
      },
      removeEventListener(type: string, fn: () => void) { winListeners.get(type)?.delete(fn) },
    },
  }
  const emitDoc = (type: string) => { for (const fn of [...(docListeners.get(type) ?? [])]) fn() }
  const emitWin = (type: string) => { for (const fn of [...(winListeners.get(type) ?? [])]) fn() }

  checkpoint.equal(isDocumentHidden(fakeDoc), false)
  let ticks = 0
  let interval = 30
  const abort = new AbortController()
  const poller = createVisibilityAwarePoller({
    intervalMs: () => interval,
    tick: () => { ticks++ },
    signal: abort.signal,
    document: fakeDoc,
    refreshOnFocus: true,
    resumeDebounceMs: 200,
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 95))
    checkpoint.ok(ticks >= 2, `expected visible ticks >= 2, got ${ticks}`)

    fakeDoc.hidden = true
    fakeDoc.visibilityState = 'hidden'
    checkpoint.equal(isDocumentHidden(fakeDoc), true)
    const beforeHide = ticks
    emitDoc('visibilitychange')
    await new Promise(resolve => setTimeout(resolve, 110))
    checkpoint.equal(ticks, beforeHide, 'hidden document must produce zero ticks')

    fakeDoc.hidden = false
    fakeDoc.visibilityState = 'visible'
    emitDoc('visibilitychange')
    emitWin('focus')
    await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.equal(ticks, beforeHide + 1, 'visibilitychange + immediate focus must coalesce into 1 refresh')

    abort.abort()
    const afterAbort = ticks
    interval = 10
    poller.reschedule()
    await new Promise(resolve => setTimeout(resolve, 60))
    checkpoint.equal(ticks, afterAbort, 'aborted poller must not run again')
    checkpoint.equal(docListeners.get('visibilitychange')?.size ?? 0, 0)
    checkpoint.equal(winListeners.get('focus')?.size ?? 0, 0)
  } finally {
    poller.stop()
  }
})

caseTest('steady-state recovery polls, remote-endpoint polls, and no-op notification updates trigger zero React fiber commits', {
  category: 'unit',
  reason: 'Guards against React 19 double-buffered bailout commits when useClientRecovery, useRemoteEndpoints, and NotificationSurface receive unchanged steady-state observations.',
  timeout: 30_000,
}, async () => {
  const { build } = await import('esbuild')
  const bundle = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { App as AntdApp } from 'antd'
        import { useClientRecovery } from './framework/client/ui/src/use-client-recovery.ts'
        import { useRemoteEndpoints } from './framework/client/ui/src/use-remote-endpoints.ts'
        import { NotificationSurface } from './framework/client/ui/src/components/notification-surface.tsx'
        import { clientNotifications } from './framework/client/ui/src/notifications.ts'

        const commits = []
        const state = { recording: false, daemonStatus: 'running', endpointState: 'connected' }
        window.__idleGuard = {
          state,
          commits,
          setRecording(next) { state.recording = next },
          resetCommits() { commits.length = 0 },
        }

        const daemonPayload = () => ({
          status: state.daemonStatus,
          liveness: { state: state.daemonStatus },
          platform: { currentVersion: '2.0.0', readyToRestart: false },
        })
        const endpointsPayload = () => ({
          endpoints: [{
            config: { id: 'ep-1', name: 'Win Box', host: '192.0.2.2', port: 22, user: 'dev', color: 'teal' },
            state: state.endpointState,
          }],
        })

        const observation = {
          observeBrowserOperation(_name, _attrs, fn) { return fn({ event() {} }) },
          async tracedJson(_name, url) {
            if (url === '/api/daemon-state') return { response: { ok: true, status: 200 }, value: daemonPayload() }
            return { response: { ok: true, status: 200 }, value: {} }
          },
          async tracedFetch(_name, url) {
            if (url === '/api/remote-endpoints') {
              return new Response(JSON.stringify(endpointsPayload()), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
          },
        }

        function Harness() {
          const recovery = useClientRecovery(observation, false)
          const remote = useRemoteEndpoints(observation)
          window.__idleGuard.refreshRecovery = recovery.refreshRecovery
          window.__idleGuard.refreshEndpoints = remote.refreshEndpoints
          window.__idleGuard.resolveNoopAttention = () => {
            clientNotifications().scope('framework-updates', () => true).resolveAttention('current-update')
          }
          window.__idleGuard.emitRealAttention = () => {
            clientNotifications().scope('framework-updates', () => true).attention({
              id: 'current-update',
              revision: 'r1',
              level: 'info',
              title: '有新版本',
            })
          }
          return React.createElement('div', {
            'data-availability': recovery.coreAvailability,
            'data-endpoint-state': remote.endpoints[0]?.state ?? '',
          }, React.createElement(NotificationSurface))
        }

        const root = createRoot(document.getElementById('root'))
        root.render(React.createElement(AntdApp, null, React.createElement(Harness)))
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/app.js' ? 'text/javascript' : 'text/html; charset=utf-8')
    res.end(req.url === '/app.js' ? bundle.outputFiles[0].text : '<div id="root"></div><script type="module" src="/app.js"></script>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  const page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  try {
    await page.addInitScript(() => {
      const renderers = new Map<number, unknown>()
      ;(globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true,
        renderers,
        checkDCE() {},
        inject(renderer: unknown) { renderers.set(1, renderer); return 1 },
        onCommitFiberRoot() {
          const guard = (globalThis as Record<string, unknown>).__idleGuard as { state?: { recording: boolean }; commits?: number[] } | undefined
          if (guard?.state?.recording) guard.commits?.push(Date.now())
        },
        onCommitFiberUnmount() {},
        onPostCommitFiberRoot() {},
      }
    })
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-availability="available"][data-endpoint-state="connected"]')
      return Boolean(el && (window as any).__idleGuard?.refreshRecovery)
    })

    await page.evaluate(async () => {
      const g = (window as any).__idleGuard
      g.resetCommits()
      g.setRecording(true)
      await g.refreshRecovery()
      await g.refreshRecovery()
      await g.refreshEndpoints({ background: true })
      await g.refreshEndpoints({ background: true })
      g.resolveNoopAttention()
      g.resolveNoopAttention()
      await new Promise(resolve => setTimeout(resolve, 100))
    })
    const idleCommits = await page.evaluate(() => ((window as any).__idleGuard.commits as number[]).length)
    checkpoint.equal(idleCommits, 0, 'identical steady-state polls and no-op notification clears must trigger 0 React commits')

    await page.evaluate(async () => {
      const g = (window as any).__idleGuard
      g.state.daemonStatus = 'stopped'
      await g.refreshRecovery()
      g.state.endpointState = 'error'
      await g.refreshEndpoints({ background: true })
      g.emitRealAttention()
      await new Promise(resolve => setTimeout(resolve, 100))
    })
    const afterChange = await page.evaluate(() => ({
      commits: ((window as any).__idleGuard.commits as number[]).length,
      availability: document.querySelector('[data-availability]')?.getAttribute('data-availability'),
      endpointState: document.querySelector('[data-endpoint-state]')?.getAttribute('data-endpoint-state'),
      alertCount: document.querySelectorAll('.ant-alert').length,
    }))
    checkpoint.ok(afterChange.commits >= 1, 'real state transitions must still commit to React')
    checkpoint.equal(afterChange.availability, 'unavailable')
    checkpoint.equal(afterChange.endpointState, 'error')
    checkpoint.equal(afterChange.alertCount, 1)
  } finally {
    await browser.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

caseTest('teamsTheme disables antd CSSMotion under prefers-reduced-motion: reduce and preserves motion under no-preference', {
  category: 'unit',
  reason: 'Verifies real antd 6 Select, Popover, and Tooltip overlays skip CSSMotion scale(0) transition frames under reducedMotion: reduce while keeping animations intact for normal users.',
  timeout: 45_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ui-reduced-motion-'))
  const bundlePath = join(dir, 'app.js')
  const browser = await launchTestBrowser()
  try {
    await build({
      stdin: {
        contents: `
          import React from 'react'
          import { createRoot } from 'react-dom/client'
          import { Button, ConfigProvider, Popover, Select, Tooltip } from 'antd'
          import { teamsTheme } from './framework/client/ui/src/theme.ts'
          function Probe() {
            const themeConfig = teamsTheme('light')
            window.__themeMotion = themeConfig.token?.motion
            return (
              <ConfigProvider theme={themeConfig}>
                <div style={{ padding: 40, display: 'flex', gap: 16 }}>
                  <Select
                    aria-label="运动测试选择"
                    style={{ width: 160 }}
                    options={[{ value: 'a', label: '选项甲' }, { value: 'b', label: '选项乙' }]}
                  />
                  <Popover trigger="click" content={<div>弹层内容</div>}>
                    <Button>打开弹层</Button>
                  </Popover>
                  <Tooltip title="提示正文" mouseEnterDelay={0} mouseLeaveDelay={0}>
                    <Button>悬停提示</Button>
                  </Tooltip>
                </div>
              </ConfigProvider>
            )
          }
          createRoot(document.getElementById('root')).render(<Probe />)
        `,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      jsx: 'automatic',
      platform: 'browser',
      format: 'iife',
      outfile: bundlePath,
      logLevel: 'silent',
    })
    const script = await readFile(bundlePath, 'utf8')
    const runProbe = async (reducedMotion: 'reduce' | 'no-preference') => {
      const page = await browser.newPage({ reducedMotion })
      await page.setContent('<div id="root"></div>')
      await page.evaluate(() => {
        const activeOrLeaveRe = /\bant-(?:slide|zoom|fade|move)-[a-z0-9-]+-(?:(?:appear|enter)-(?:start|active)|leave)\b/
        const seen: string[] = []
        const observer = new MutationObserver(mutations => {
          for (const m of mutations) {
            const targets: Element[] = []
            if (m.type === 'attributes' && m.target instanceof Element) targets.push(m.target)
            for (const added of m.addedNodes) {
              if (added instanceof Element) {
                targets.push(added)
                added.querySelectorAll('*').forEach(child => targets.push(child))
              }
            }
            for (const el of targets) {
              const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''
              if (activeOrLeaveRe.test(cls)) seen.push(cls)
            }
          }
        })
        observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })
        ;(window as any).__motionClasses = seen
      })
      await page.addScriptTag({ content: script })
      const dropdown = await openAntdSelectDropdown(page, page.getByRole('combobox', { name: '运动测试选择' }))
      await assertLocatorVisible(dropdown.getByText('选项甲', { exact: true }))
      await dropdown.getByText('选项甲', { exact: true }).click()
      await page.getByRole('button', { name: '打开弹层' }).click()
      await assertLocatorVisible(page.getByText('弹层内容', { exact: true }))
      await page.getByRole('button', { name: '悬停提示' }).hover()
      await assertLocatorVisible(page.getByRole('tooltip', { name: '提示正文' }))
      return page.evaluate(() => ({
        themeMotion: (window as any).__themeMotion as boolean | undefined,
        motionClasses: [...((window as any).__motionClasses as string[])],
      }))
    }

    const reduced = await runProbe('reduce')
    checkpoint.equal(reduced.themeMotion, false, 'teamsTheme must set token.motion=false under prefers-reduced-motion: reduce')
    checkpoint.deepEqual(reduced.motionClasses, [], 'real antd 6 Select/Popover/Tooltip must skip start/active/leave CSSMotion phases under reducedMotion: reduce')

    const normal = await runProbe('no-preference')
    checkpoint.equal(normal.themeMotion, undefined, 'teamsTheme must leave token.motion untouched under no-preference')
    checkpoint.ok(normal.motionClasses.length > 0, 'normal users under no-preference must retain antd CSSMotion start/active/leave transitions')
  } finally {
    await browser.close()
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('host pathPicker and SDK PathInput browse local Core directories and files in a real browser dialog', {
  category: 'unit',
  reason: 'Verifies end-to-end browser dialog path selection against live Gateway and Core /api/fs/list including hidden toggle, filtering, and directory/file modes.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-path-picker-ui-'))
  const dataDir = join(root, 'core-data')
  const gwDataDir = join(root, 'gw-data')
  const workspaceDir = join(root, 'workspace')
  await mkdir(join(workspaceDir, 'project-alpha'), { recursive: true })
  await mkdir(join(workspaceDir, 'project-beta'), { recursive: true })
  await mkdir(join(workspaceDir, '.hidden-skills'), { recursive: true })
  await mkdir(join(workspaceDir, 'bin'), { recursive: true })
  await writeFile(join(workspaceDir, 'bin', 'my-agent'), '#!/bin/sh\necho ok\n', 'utf8')
  const workspaceReal = await realpath(workspaceDir)
  const expectedAlpha = await realpath(join(workspaceDir, 'project-alpha'))
  const expectedBinary = await realpath(join(workspaceDir, 'bin', 'my-agent'))

  const credential = 'path-picker-ui-test-cred'
  const prevCred = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = credential

  let core: CoreRuntime | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined
  const bundlePath = join(root, 'probe.js')
  const browser = await launchTestBrowser()
  try {
    core = await startCore({ credential, dataDir, port: 0, initialBundles: [] })
    gateway = startUiServer(0, `http://127.0.0.1:${core.port}`, { dataDir: gwDataDir })
    await once(gateway, 'listening')
    const gwOrigin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`

    await build({
      stdin: {
        contents: `
          import { useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { ConfigProvider } from 'antd'
          import { createPathPicker } from './framework/client/ui/src/path-picker/service.tsx'
          import { PathInput } from './packages/plugin-sdk/src/ui/path-input.tsx'
          import { teamsTheme } from './framework/client/ui/src/theme.ts'
          const observation = {
            observeBrowserOperation: async (_n, _a, body) => body({ event() {} }),
            tracedFetch: (_n, input, init) => fetch(input, init),
            tracedJson: async (_n, input, init) => {
              const response = await fetch(input, init)
              return { response, value: await response.json() }
            },
          }
          const picker = createPathPicker({
            device: 'local',
            preview: false,
            contributionId: 'probe',
            signal: new AbortController().signal,
            observation,
            setDirty() {},
            reportError() {},
          })
          function App() {
            const [dirVal, setDirVal] = useState(${JSON.stringify(workspaceReal)})
            const [fileVal, setFileVal] = useState(${JSON.stringify(workspaceReal)})
            return (
              <ConfigProvider theme={teamsTheme('light')}>
                <div style={{ padding: 24, display: 'grid', gap: 16 }}>
                  <PathInput
                    pathPicker={picker}
                    mode="directory"
                    ariaLabel="工作目录输入"
                    browseAriaLabel="浏览工作目录"
                    value={dirVal}
                    onChange={setDirVal}
                  />
                  <PathInput
                    pathPicker={picker}
                    mode="file"
                    ariaLabel="程序路径输入"
                    browseAriaLabel="浏览程序文件"
                    value={fileVal}
                    onChange={setFileVal}
                  />
                </div>
              </ConfigProvider>
            )
          }
          createRoot(document.getElementById('root')).render(<App />)
        `,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      jsx: 'automatic',
      platform: 'browser',
      format: 'iife',
      outfile: bundlePath,
      logLevel: 'silent',
    })
    const script = await readFile(bundlePath, 'utf8')
    const page = await browser.newPage()
    await page.route(`${gwOrigin}/probe.html`, route => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><style>${uiCss}</style></head><body><div id="root"></div></body></html>`,
    }))
    await page.goto(`${gwOrigin}/probe.html`)
    await page.addScriptTag({ content: script })

    await page.getByRole('button', { name: '浏览工作目录' }).click()
    const dialog = page.locator('dialog.path-picker-dialog')
    await assertLocatorVisible(dialog)
    await assertLocatorVisible(dialog.getByRole('option', { name: 'project-alpha' }))
    await assertLocatorCount(dialog.getByRole('option', { name: '.hidden-skills' }), 0)

    await dialog.getByRole('button', { name: '切换隐藏项' }).click()
    await assertLocatorVisible(dialog.getByRole('option', { name: '.hidden-skills' }))

    await dialog.getByRole('textbox', { name: '按名称筛选' }).fill('alpha')
    await assertLocatorVisible(dialog.getByRole('option', { name: 'project-alpha' }))
    await assertLocatorCount(dialog.getByRole('option', { name: 'project-beta' }), 0)

    await dialog.getByRole('option', { name: 'project-alpha' }).click()
    await dialog.getByRole('button', { name: '选择当前目录' }).click()
    await assertLocatorValue(page.getByRole('textbox', { name: '工作目录输入' }), expectedAlpha)

    await page.getByRole('button', { name: '浏览程序文件' }).click()
    await assertLocatorVisible(dialog)
    await dialog.getByRole('option', { name: 'bin' }).click()
    await assertLocatorVisible(dialog.getByRole('option', { name: 'my-agent' }))
    await dialog.getByRole('option', { name: 'my-agent' }).click()
    await dialog.getByRole('button', { name: '选择文件' }).click()
    await assertLocatorValue(page.getByRole('textbox', { name: '程序路径输入' }), expectedBinary)
  } finally {
    if (prevCred === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = prevCred
    await browser.close()
    if (gateway) {
      await new Promise<void>(resolve => gateway!.close(() => resolve()))
      await gateway.closeTrace()
    }
    await core?.close()
    await rm(root, { recursive: true, force: true })
  }
})
