// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { USERNAME_INPUT_PATTERN } from '../../../foundation/account-access/src/client/ui/startup-gate.js'
import { build } from 'esbuild'
import type { Request } from 'playwright'
import { launchTestBrowser, assertLocatorCount, assertLocatorInnerText, assertLocatorText, assertLocatorValue } from '../../../../engineering/testing/browser.js'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { currentClientPlatformApis, installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { packAccountAccess } from '../../../foundation/account-access/src/client/pack.js'
import { testGate, waitFor } from '../../../../engineering/testing/async.js'

interface AccountFixtureState {
  statusAccount: { username: string } | null
  loginMethods: Array<{ id: string; kind: string; name: string }>
  failActions: Set<string>
  coreStartingStatus?: boolean
  oauthCreated: boolean
  oauthStage?: 'authorizing' | 'awaiting-completion'
  rawResponses: Record<string, string>
  calls: string[]
  existingUsers: Set<string>
  profiles: Record<string, { displayName?: string; department?: string; employeeNumber?: string; updatedAt?: string; confirmedAt?: string }>
  bundleVersion: string
  holdStatus: boolean
  holdProfileGet?: boolean
  activateOnLogin?: boolean
  deviceBindingPending?: boolean
  deviceActivationPending?: boolean
  deviceBindError?: string
  failBindOn?: Set<string>
  directoryConfigured?: boolean
  syncFailures?: number
  directoryPerson?: { displayName?: string; department?: string; employeeNumber?: string }
  enterpriseAccounts: Set<string>
  legacyProfile?: boolean
  errors: Record<string, { status: number; error: string }>
  dropActions: Set<string>
}

let bundle: string | undefined
async function accountBundle(): Promise<string> {
  if (!bundle) {
    const source = await build({
      stdin: {
        contents: `export * from './business/foundation/account-access/src/client/ui/index.ts'; export { default } from './business/foundation/account-access/src/client/ui/index.ts'`,
        resolveDir: process.cwd(),
      },
      bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' },
    })
    bundle = source.outputFiles[0].text
  }
  return bundle
}

async function startupAccountFixture(overrides?: Partial<AccountFixtureState>) {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'account-startup-gate-fixture'
  const state: AccountFixtureState = {
    statusAccount: null,
    loginMethods: [{ id: 'local', kind: 'local', name: '账号密码' }, { id: 'oauth', kind: 'oauth2', name: 'W3' }],
    failActions: new Set(), errors: {}, dropActions: new Set(), oauthCreated: false, rawResponses: {}, calls: [], existingUsers: new Set(), profiles: {}, bundleVersion: 'fixture', holdStatus: false, enterpriseAccounts: new Set(overrides?.enterpriseAccounts ?? []), ...overrides,
  }
  const moduleText = await accountBundle()
  const manifest = JSON.parse(await readFile('business/foundation/account-access/manifest.json', 'utf8')).client
  const statusAccount = () => state.statusAccount ? { ...state.statusAccount, userId: `fixture:${state.statusAccount.username}` } : null
  const identity = () => ({ contractVersion: 1, subject: statusAccount()?.userId, serviceBindingId: 'sha256:' + 'a'.repeat(64) })
  const streams = new Set<ServerResponse>()
  const heldStatus: ServerResponse[] = []
  const heldProfileGet: ServerResponse[] = []
  const answer = (command: { action: string; username?: string; displayName?: string; department?: string }, response: ServerResponse) => {
    state.calls.push(command.action)
    if (command.action === 'status' && state.holdStatus) { heldStatus.push(response); return }
    if (command.action === 'profile-get' && state.holdProfileGet) { heldProfileGet.push(response); return }
    if (command.action === 'status' && state.coreStartingStatus) {
      response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'core-starting', error: 'Core is starting and initializing plugins' }))
      return
    }
    if (state.dropActions.has(command.action)) { response.socket?.destroy(); return }
    const custom = state.errors[command.action]
    if (custom) { response.writeHead(custom.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: custom.error })); return }
    if (state.failActions.has(command.action)) {
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `fixture rejects ${command.action}` }))
      return
    }
    if (state.rawResponses[command.action] !== undefined) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(state.rawResponses[command.action])
      return
    }
    const result = ((): unknown => {
      switch (command.action) {
        case 'status': return state.oauthStage && !state.statusAccount ? { account: null, oauth: state.oauthStage } : { account: statusAccount(), ...(state.deviceBindingPending ? { deviceBindingPending: true } : {}), ...(state.deviceActivationPending ? { deviceActivationPending: true } : {}), ...(state.statusAccount && state.deviceBindError ? { deviceBindError: state.deviceBindError } : {}) }
        case 'request-identity': return state.statusAccount ? identity() : { __status: 401, error: 'business login is required' }
        case 'login-methods': return state.loginMethods
        case 'login': {
          state.statusAccount = { username: command.username! }
          if (state.failBindOn?.has('login')) {
            state.deviceBindError = '账号已登录，但当前设备绑定失败：control-unavailable'
            return { __status: 400, error: state.deviceBindError }
          }
          state.deviceBindError = undefined
          if (state.activateOnLogin) state.deviceActivationPending = true
          return { account: state.statusAccount }
        }
        case 'register': {
          if (state.existingUsers.has(command.username!)) return { __status: 409, error: 'username already exists' }
          state.existingUsers.add(command.username!)
          state.statusAccount = { username: command.username! }
          if (state.failBindOn?.has('register')) {
            state.deviceBindError = '账号已登录，但当前设备绑定失败：register-bind-rejected'
            return { __status: 400, error: state.deviceBindError }
          }
          state.deviceBindError = undefined
          return { account: state.statusAccount }
        }
        case 'oauth-login': state.oauthStage = 'awaiting-completion'; return { oauth: state.oauthStage, authorizeUrl: 'https://idp.fixture.example/authorize?state=fixture' }
        case 'oauth-complete': {
          state.statusAccount = { username: 'w3-user' }
          state.oauthStage = undefined
          state.enterpriseAccounts.add('w3-user')
          if (state.failBindOn?.has('oauth-complete')) {
            state.deviceBindError = '账号已登录，但当前设备绑定失败：oauth-bind-rejected'
            return { __status: 400, error: state.deviceBindError }
          }
          state.deviceBindError = undefined
          return { account: state.statusAccount, registration: state.oauthCreated ? 'created' : 'existing' }
        }
        case 'claim-device': state.deviceBindError = undefined; return { account: statusAccount(), device: { bound: true } }
        case 'oauth-cancel': state.oauthStage = undefined; return { account: null }
        case 'avatar-image': return null
        case 'profile-get':
        case 'profile-confirm':
        case 'profile-update':
        case 'profile-sync': {
          const current = statusAccount()
          if (!current) return { __status: 401, error: 'business login is required' }
          const responseProfile = (saved?: AccountFixtureState['profiles'][string], extra?: Record<string, unknown>) => ({
            userId: current.userId,
            username: current.username,
            ...(saved?.displayName !== undefined ? { displayName: saved.displayName } : {}),
            ...(saved?.department ? { department: saved.department } : {}),
            ...(saved?.employeeNumber ? { employeeNumber: saved.employeeNumber } : {}),
            ...(saved?.updatedAt ? { updatedAt: saved.updatedAt } : {}),
            ...(state.legacyProfile ? {} : {
              confirmationRequired: !saved?.confirmedAt,
              directoryConfigured: Boolean(state.directoryConfigured),
              enterpriseIdentity: state.enterpriseAccounts.has(current.username),
            }),
            ...extra,
          })
          if (command.action === 'profile-get') return responseProfile(state.profiles[current.username])
          if (command.action === 'profile-sync') {
            if (!state.directoryConfigured) return { __status: 409, error: '企业人员目录尚未配置，无法同步企业人员信息' }
            if ((state.syncFailures ?? 0) > 0) { state.syncFailures! -= 1; return { __status: 503, error: '企业人员目录暂时不可用，请重试' } }
            const existing = state.profiles[current.username] ?? {}, person = state.directoryPerson ?? {}
            const saved = { ...existing, ...(person.displayName !== undefined ? { displayName: person.displayName } : {}), ...(person.department !== undefined ? { department: person.department } : {}), ...(person.employeeNumber !== undefined ? { employeeNumber: person.employeeNumber } : {}), updatedAt: new Date().toISOString() }
            state.profiles[current.username] = saved
            return responseProfile(saved, { department: saved.department ?? '', employeeNumber: saved.employeeNumber ?? '', directoryConfigured: true, enterpriseIdentity: true, changes: ['displayName', 'department'] })
          }
          const displayName = String(command.displayName ?? '').trim()
          if (!displayName) return { __status: 400, error: '姓名不能为空' }
          const department = typeof command.department === 'string' ? command.department.trim() : undefined
          const existing = state.profiles[current.username]
          const confirmedAt = command.action === 'profile-confirm' ? (existing?.confirmedAt ?? new Date().toISOString()) : existing?.confirmedAt
          const saved = {
            displayName,
            ...(department !== undefined ? { department } : {}),
            ...(existing?.employeeNumber ? { employeeNumber: existing.employeeNumber } : {}),
            ...(confirmedAt ? { confirmedAt } : {}),
            updatedAt: new Date().toISOString(),
          }
          state.profiles[current.username] = saved
          return responseProfile(saved)
        }
        case 'logout': state.statusAccount = null; state.deviceBindError = undefined; state.deviceBindingPending = false; state.deviceActivationPending = false; return {}
        default: return {}
      }
    })()
    if (result && typeof result === 'object' && '__status' in result) {
      const failure = result as { __status: number; error: string }
      response.writeHead(failure.__status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: failure.error }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }))
  }
  const core = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    if (url.pathname === '/api/bundles/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('event: ready\ndata: {}\n\n')
      streams.add(response); response.once('close', () => streams.delete(response)); return
    }
    if (url.pathname === '/api/bundles/account-access/ui.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(moduleText); return
    }
    if (url.pathname === '/api/bundles/account-access/call' || url.pathname === '/api/bundles/account-access/call-bound') {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        const input = JSON.parse(body)
        const bound = url.pathname.endsWith('/call-bound')
        if (bound !== /^(profile-|avatar-)/.test(input.action)) {
          response.writeHead(400).end('{"error":"unexpected account route"}')
          return
        }
        if (bound && request.headers['x-icode-expected-identity'] !== JSON.stringify(identity())) {
          response.writeHead(409).end('{"error":"account-request-identity-changed"}')
          return
        }
        answer(input, response)
      })
      return
    }
    const value = url.pathname === '/api/local-state' ? { connected: true, components: [], updates: { items: [], requiresConfirmation: false } }
      : url.pathname === '/api/bundles/contributions' ? { bundles: [{ id: 'account-access', version: 'fixture', uiApi: manifest.uiApi, uiExtensions: manifest.uiExtensions, contributions: manifest.contributions, module: `/api/bundles/account-access/ui.js?v=${state.bundleVersion}` }] }
      : url.pathname === '/api/extensions' ? { extensions: [] } : {}
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  })
  await new Promise<void>((resolve, reject) => { core.once('error', reject); core.listen(0, '127.0.0.1', () => resolve()) })
  const daemon = createServer((request, response) => {
    if (request.url === '/api/events') { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': ready\n\n'); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ platform: { currentVersion: '1.0.0' } }))
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const gateway = startUiServer(0, `http://127.0.0.1:${(core.address() as { port: number }).port}`, { daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}` })
  await once(gateway, 'listening')
  const browser = await launchTestBrowser()
  const page = await browser.newPage(); page.setDefaultTimeout(15_000)
  const pendingCalls = new Set<Request>()
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/bundles/account-access/call')) pendingCalls.add(request) })
  page.on('requestfinished', request => { pendingCalls.delete(request) })
  page.on('requestfailed', request => { pendingCalls.delete(request) })
  const origin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`
  const profile = () => page.evaluate(() => JSON.parse(localStorage.getItem('teams.account.profile') ?? 'null') as Record<string, string> | null)
  const respondStatus = (response: ServerResponse) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { account: statusAccount() } }))
  return { page, state, profile,
    open: () => page.goto(origin),
    async settleCalls() {
      await waitFor(() => pendingCalls.size, size => size === 0, 'account requests complete')
      await page.evaluate(() => new Promise<void>(resolve => queueMicrotask(resolve)))
    },
    notify() { for (const stream of streams) stream.write('event: platform\ndata: {}\n\n') },
    releaseStatus() { state.holdStatus = false; for (const held of heldStatus.splice(0)) respondStatus(held) },
    heldProfileGetCount: () => heldProfileGet.length,
    dropHeldProfileGet() { state.holdProfileGet = false; for (const held of heldProfileGet.splice(0)) held.socket?.destroy() },
    async close() {
      if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
      await browser.close()
      for (const stream of streams) stream.end()
      await Promise.all([core, daemon, gateway].map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })))
    } }
}

caseTest('the startup gate logs in with password, collects the local profile, and releases the workbench', { category: 'unit', reason: 'Real Chromium drives the plugin startup gate through password login, onboarding and continue() against a programmable account fixture served by the real Gateway.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture()
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    await f.page.getByRole('button', { name: '账号密码' }).click()
    await f.page.locator('[name=username]').fill('gate-user')
    await f.page.locator('[name=password]').fill('gate-pass-123')
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    assert.equal(await f.page.locator('[name=employee]').isVisible(), false, 'password login must not show employee id during onboarding')
    await f.page.locator('[name=nickname]').fill('门房')
    await f.page.locator('button[aria-label="var(--ui-color-avatar-2)"]').click()
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(await f.page.locator('#account-startup').count(), 0)
    const sidebarUser = f.page.getByRole('link', { name: '个人信息与设置', exact: true })
    await sidebarUser.waitFor()
    await assertLocatorText(sidebarUser.locator('.nav-label'), '门房')
    const profile = await f.profile()
    assert.equal(profile?.username, 'gate-user')
    assert.equal(profile?.nickname, '门房')
    assert.equal(profile?.color, 'var(--ui-color-avatar-2)')
    assert.equal(profile?.employeeId, '')
    assert.equal(profile?.department, '')
    await sidebarUser.click()
    await f.page.locator('[data-account-card]').waitFor()
    assert.equal(await f.page.locator('[data-account-card] [name=employee]').isVisible(), false, 'password account must not show employee id on profile page')
    assert.equal(await f.page.locator('[data-account-card] [name=nickname]').inputValue(), '门房')
    assert.equal(await f.page.locator('[data-account-card] [name=department]').inputValue(), '')
    assert.ok(f.state.calls.includes('status') && f.state.calls.includes('login-methods'), f.state.calls.join(','))
    assert.ok(f.state.calls.indexOf('login') > f.state.calls.indexOf('login-methods'), f.state.calls.join(','))
    f.state.statusAccount = null; f.state.calls.length = 0
    await f.page.evaluate(() => localStorage.clear()); await f.page.reload()
    await f.page.getByRole('button', { name: '账号密码' }).click()
    await f.page.locator('[name=username]').fill('gate-user')
    await f.page.locator('[name=password]').fill('gate-pass-123')
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(await f.page.getByRole('heading', { name: '确认成员信息' }).count(), 0)
    assert.ok(f.state.calls.includes('profile-get') && !f.state.calls.includes('profile-confirm'), f.state.calls.join(','))
  } finally { await f.close() }
})

caseTest('first login waits for device activation before onboarding or mounting the workbench', {
  category: 'unit', reason: 'Real Chromium and Gateway exercise the login-to-identity barrier while the pending Core awaits replacement; only a refreshed, activated identity releases the login result.', timeout: 30_000,
}, async () => {
  const f = await startupAccountFixture({ activateOnLogin: true })
  try {
    await f.open()
    await f.page.getByRole('button', { name: '账号密码' }).click()
    await f.page.locator('[name=username]').fill('activation-user')
    await f.page.locator('[name=password]').fill('activation-password')
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await waitFor(() => f.state.deviceActivationPending && f.state.calls.filter(action => action === 'status').length, count => Number(count) >= 2, 'pending identity observed')
    await f.settleCalls()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.equal(await f.page.getByRole('heading', { name: '确认成员信息' }).count(), 0)
    assert.equal(await f.page.getByRole('heading', { name: '服务不可用' }).count(), 0)
    const beforeRefresh = f.state.calls.filter(action => action === 'status').length
    f.notify()
    await waitFor(() => f.state.calls.filter(action => action === 'status').length, count => count > beforeRefresh, 'retiring identity refreshed')
    await f.settleCalls()
    assert.equal(await f.page.locator('.application-bar').count(), 0, 'refreshing the retiring Core cannot publish a ready identity')
    f.state.deviceActivationPending = false
    f.state.coreStartingStatus = true
    const beforeDiscovery = f.state.calls.filter(action => action === 'status').length
    f.notify()
    await waitFor(() => f.state.calls.filter(action => action === 'status').length, count => count > beforeDiscovery, 'replacement service discovery observed')
    await f.settleCalls()
    assert.equal(await f.page.locator('.application-bar').count(), 0, 'a replacement still discovering services does not release identity')
    f.state.coreStartingStatus = false
    f.notify()
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    await f.page.locator('[name=nickname]').fill('activation-user')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(f.state.calls.filter(action => action === 'login').length, 1, 'activation refresh never replays the committed login')
  } finally { await f.close() }
})

for (const outcome of ['ready', 'timeout'] as const) {
caseTest(`an existing session waits for pending device activation: ${outcome}`, {
  category: 'unit', reason: 'A browser opened during first-device activation must retain the startup gate until the replacement is ready, or fail explicitly after the bounded activation wait.', timeout: 30_000,
}, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'activation-user' }, deviceActivationPending: true, profiles: { 'activation-user': { displayName: 'activation-user', confirmedAt: '2026-01-01T00:00:00.000Z' } } })
  try {
    if (outcome === 'timeout') await f.page.clock.install()
    await f.open()
    await f.page.getByRole('heading', { name: '正在启动服务…' }).waitFor()
    await f.settleCalls()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.equal(f.state.calls.includes('request-identity'), false, 'a retiring Core must not publish usable browser identity')
    if (outcome === 'ready') {
      f.state.deviceActivationPending = false
      f.notify()
      await f.page.locator('.application-bar').waitFor()
    } else {
      await f.page.clock.fastForward(60_001)
      await f.page.getByRole('heading', { name: '服务不可用' }).waitFor()
      assert.equal(await f.page.locator('.application-bar').count(), 0, 'failed activation must never release the workbench')
    }
  } finally { await f.close() }
})
}

caseTest('the startup gate releases immediately for an existing session', { category: 'unit', reason: 'A live session must pass the gate without rendering the login card; the default display profile is written locally.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'w3user' }, profiles: { w3user: { displayName: 'w3user', confirmedAt: '2026-01-01T00:00:00.000Z' } } })
  try {
    await f.open()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(await f.page.getByRole('heading', { name: '登录 iCode Teams' }).count(), 0)
    await assertLocatorText(f.page.locator('.sidebar-user .nav-label'), 'w3user')
    const profile = await f.profile()
    assert.equal(profile?.nickname, 'w3user')
    assert.equal(profile?.color, 'var(--ui-color-avatar-1)')
    assert.deepEqual(f.state.calls.filter(action => action === 'login'), [])
    assert.equal(f.state.calls.includes('login-methods'), false, 'an existing session must not wait for remote login methods')
  } finally { await f.close() }
})

caseTest('the startup gate routes new and returning enterprise identities at the exchange', { category: 'unit', reason: 'The oauth-complete registration flag decides between onboarding (created) and direct release (existing); both rounds run against the same fixture with a reset page.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ oauthCreated: true, profiles: { 'w3-user': { employeeNumber: 'w3-user' } } })
  try {
    await f.page.clock.install()
    await f.open()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).click()
    await f.page.getByText(/等待浏览器完成授权/).waitFor()
    await f.page.clock.runFor(2_000)
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    await f.page.getByText(/当前环境未接入企业人员目录，无法自动获取姓名，请手动填写/).waitFor()
    assert.equal(f.state.calls.includes('profile-sync'), false, 'no directory call without a configured directory')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.getByText('请填写姓名', { exact: true }).waitFor()
    assert.equal(f.state.calls.includes('profile-confirm'), false)
    const employeeInput = f.page.locator('[name=employee]')
    const departmentInput = f.page.locator('[name=department]')
    const nicknameInput = f.page.locator('[name=nickname]')
    assert.equal(await employeeInput.isDisabled(), true, 'employee id must be disabled during onboarding')
    assert.equal(await departmentInput.isDisabled(), false, 'department must be editable during onboarding')
    assert.equal(await departmentInput.inputValue(), '')
    const styles = await f.page.evaluate(() => {
      const emp = getComputedStyle(document.querySelector('[name=employee]')!)
      const nick = getComputedStyle(document.querySelector('[name=nickname]')!)
      return { empColor: emp.color, nickColor: nick.color, empBg: emp.backgroundColor, nickBg: nick.backgroundColor, empCursor: emp.cursor }
    })
    assert.notEqual(styles.empColor, styles.nickColor, 'disabled employee field must use a muted text color')
    assert.notEqual(styles.empBg, styles.nickBg, 'disabled employee field must use a distinct fill background')
    assert.equal(styles.empCursor, 'not-allowed')
    await nicknameInput.fill('张三')
    await departmentInput.fill('基础设施部')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.ok(f.state.calls.indexOf('oauth-complete') > f.state.calls.indexOf('oauth-login'), f.state.calls.join(','))
    assert.ok(f.state.calls.includes('profile-confirm'), 'onboarding confirms the name and department on the server')
    const onboarded = await f.profile()
    assert.equal(onboarded?.nickname, '张三')
    assert.equal(onboarded?.employeeId, 'w3-user')
    assert.equal(onboarded?.department, '基础设施部')
    await f.page.evaluate(() => localStorage.clear())
    f.state.statusAccount = null
    f.state.oauthCreated = false
    f.state.calls.length = 0
    await f.page.reload()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).click()
    await f.page.getByText(/等待浏览器完成授权/).waitFor()
    await f.page.clock.runFor(2_000)
    await f.page.locator('.application-bar').waitFor()
    assert.equal(await f.page.getByRole('heading', { name: '确认成员信息' }).count(), 0)
    assert.ok(f.state.calls.indexOf('oauth-complete') > f.state.calls.indexOf('oauth-login'), f.state.calls.join(','))
    assert.ok(f.state.calls.includes('profile-get'), 'returning enterprise login syncs server profile')
    const profile = await f.profile()
    assert.equal(profile?.username, 'w3-user')
    assert.equal(profile?.nickname, '张三')
    assert.equal(profile?.department, '基础设施部')
    assert.equal(profile?.employeeId, 'w3-user')
  } finally { await f.close() }
})

caseTest('the startup gate surfaces an explicit unavailable state and keeps retrying', { category: 'unit', reason: 'Real Chromium and Gateway retain manual and automatic retry behavior while the browser clock advances the five-second retry interval.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ failActions: new Set(['status']) })
  try {
    await f.page.clock.install()
    await f.open()
    await f.page.getByRole('heading', { name: '服务不可用' }).waitFor()
    await f.page.getByText('客户端服务未就绪，正在自动重试；也可手动重试。', { exact: true }).waitFor()
    await f.page.getByText(/^诊断 ID：[0-9a-f]{32}$/).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    await f.settleCalls()
    const baseline = f.state.calls.filter(action => action === 'status').length
    const unavailable = await f.page.getByRole('heading', { name: '服务不可用' }).elementHandle()
    assert.ok(unavailable)
    await f.page.getByRole('button', { name: '重试', exact: true }).click()
    await f.page.waitForFunction(previous => !previous.isConnected, unavailable)
    await f.settleCalls()
    const manual = f.state.calls.filter(action => action === 'status').length
    assert.equal(manual, baseline + 1, 'manual retry issues one new status probe')
    await f.page.clock.runFor(6_500)
    await waitFor(() => f.state.calls.filter(action => action === 'status').length, count => count > manual, 'automatic retry status probe')
    await f.settleCalls()
    assert.equal(f.state.calls.filter(action => action === 'status').length, manual + 1, 'one automatic retry fires across one interval')
    assert.equal(await f.page.locator('.application-bar').count(), 0)
  } finally { await f.close() }
})

caseTest('an unmounted gate never restarts its retry timer after an aborted in-flight probe', { category: 'unit', reason: 'Real bundle replacement aborts the old gate; advancing the browser clock beyond its retry period must leave no retry timer or extra status probe from the disposed instance.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ holdStatus: true })
  try {
    await f.page.clock.install()
    await f.open()
    await waitFor(() => f.state.calls.includes('status'), Boolean, 'v1 status probe in flight')
    await f.page.evaluate(() => {
      const alive: Array<{ id: number; timeout: number }> = []
      ;(window as unknown as { __aliveIntervals: typeof alive }).__aliveIntervals = alive
      const originalSet = window.setInterval.bind(window)
      const originalClear = window.clearInterval.bind(window)
      window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        const id = originalSet(handler, timeout, ...args) as number
        alive.push({ id, timeout: timeout ?? 0 })
        return id
      }) as typeof window.setInterval
      window.clearInterval = ((id?: number) => {
        const index = alive.findIndex(item => item.id === id)
        if (index >= 0) alive.splice(index, 1)
        originalClear(id)
      }) as typeof window.clearInterval
    })
    const previousGate = await f.page.locator('#account-startup').elementHandle()
    assert.ok(previousGate)
    const beforeReplacement = f.state.calls.filter(action => action === 'status').length
    f.state.bundleVersion = 'v2'
    f.notify()
    await f.page.waitForFunction(previous => !previous.isConnected, previousGate)
    await f.page.locator('#account-startup').waitFor({ state: 'attached' })
    await waitFor(() => f.state.calls.filter(action => action === 'status').length, count => count > beforeReplacement, 'replacement status probe in flight')
    f.releaseStatus()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    await f.settleCalls()
    const baseline = f.state.calls.filter(action => action === 'status').length
    await f.page.clock.runFor(6_000)
    await f.settleCalls()
    const aliveRetries = await f.page.evaluate(() => (window as unknown as { __aliveIntervals: Array<{ timeout: number }> }).__aliveIntervals.filter(item => item.timeout === 5_000).length)
    assert.equal(aliveRetries, 0, 'unmounted instance must leave no retry interval alive')
    assert.equal(f.state.calls.filter(action => action === 'status').length, baseline, 'no further status probes after the retry period')
  } finally { await f.close() }
})

caseTest('the startup gate treats a non-JSON status response as unavailable without crashing', { category: 'unit', reason: 'A 200 plain-text status body fails response.json() inside call; the gate must surface the unavailable card instead of crashing the page.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ rawResponses: { status: 'gateway returned plain text' } })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '服务不可用' }).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.equal(await f.page.getByRole('button', { name: '重试', exact: true }).count(), 1)
  } finally { await f.close() }
})

caseTest('a corrupted local profile falls back to the account name without blocking the session', { category: 'unit', reason: 'localStorage is user-writable browser state; a truncated profile JSON must fall back to the display profile while the real session drives admission.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'w3user' }, profiles: { w3user: { displayName: 'w3user', confirmedAt: '2026-01-01T00:00:00.000Z' } } })
  try {
    await f.page.addInitScript(() => { localStorage.setItem('teams.account.profile', '{corrupted') })
    await f.open()
    await f.page.locator('.application-bar').waitFor()
    const profile = await f.profile()
    assert.equal(profile?.username, 'w3user')
    assert.equal(profile?.nickname, 'w3user')
  } finally { await f.close() }
})

caseTest('the startup gate keeps the password path intact when login-methods fails', { category: 'unit', reason: 'The login-methods probe only decorates the card: on failure the enterprise jump stays disabled and the password tab must remain fully functional.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ failActions: new Set(['login-methods']) })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    const jump = f.page.getByRole('button', { name: '企业跳转验证', exact: true })
    await jump.waitFor()
    assert.equal(await jump.isDisabled(), true)
    await f.page.getByRole('button', { name: '账号密码' }).click()
    await f.page.locator('[name=username]').fill('gate-user')
    await f.page.locator('[name=password]').fill('gate-pass-123')
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    await f.page.locator('[name=nickname]').fill('账密用户')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
  } finally { await f.close() }
})

caseTest('a failed oauth-cancel keeps the authorizing state with an explicit error and a working retry', { category: 'unit', reason: 'With the plugin rejecting oauth-cancel the real flow may still be occupied: the gate must keep the authorizing view, surface the failure explicitly, and let the user retry the cancel instead of silently resetting.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture()
  try {
    await f.open()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).click()
    await f.page.getByRole('button', { name: '取消本次登录' }).waitFor()
    f.state.failActions.add('oauth-cancel')
    await f.page.getByRole('button', { name: '取消本次登录' }).click()
    await f.page.getByText(/取消登录未完成/).waitFor()
    assert.equal(await f.page.getByRole('button', { name: 'W3 跳转验证' }).count(), 0)
    await f.page.getByRole('button', { name: '取消本次登录' }).waitFor()
    f.state.failActions.delete('oauth-cancel')
    await f.page.getByRole('button', { name: '取消本次登录' }).click()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).waitFor()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).click()
    await f.page.getByRole('button', { name: '取消本次登录' }).waitFor()
  } finally { await f.close() }
})

caseTest('the startup gate offers self-service registration that establishes a session and releases the workbench', { category: 'unit', reason: 'Users without a platform account and without enterprise OAuth must be able to register from the gate; the fixture distinguishes register from login (409 on duplicates) so the flow proves the real register action carries the session.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ loginMethods: [{ id: 'local', kind: 'local', name: '账号密码' }] })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    await f.page.getByRole('button', { name: '账号密码' }).click()
    await f.page.getByRole('link', { name: '注册新账号' }).click()
    await f.page.locator('[name=username]').fill('new-user')
    await f.page.locator('[name=password]').fill('new-pass-123')
    await f.page.locator('[name=confirm]').fill('new-pass-123')
    await f.page.getByRole('button', { name: '注册并进入' }).click()
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    assert.equal(await f.page.locator('[name=employee]').isVisible(), false, 'self-service registration must not show employee id during onboarding')
    await f.page.locator('[name=nickname]').fill('新成员')
    await f.page.locator('[name=department]').fill('创新实验室')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.ok(f.state.calls.includes('register'), `register must be issued: ${f.state.calls.join(',')}`)
    assert.ok(!f.state.calls.includes('login'), `login must not be issued for a fresh registration: ${f.state.calls.join(',')}`)
    const profile = await f.profile()
    assert.equal(profile?.username, 'new-user')
    assert.equal(profile?.employeeId, '')
    assert.equal(profile?.department, '创新实验室')
    await f.page.getByRole('link', { name: '个人信息与设置', exact: true }).click()
    await f.page.locator('[data-account-card]').waitFor()
    assert.equal(await f.page.locator('[data-account-card] [name=employee]').isVisible(), false, 'registered local account must not show employee id on profile page')
    assert.equal(await f.page.locator('[data-account-card] [name=department]').inputValue(), '创新实验室')
    f.state.statusAccount = null
    f.state.calls.length = 0
    await f.page.evaluate(() => localStorage.clear())
    await f.page.reload()
    await f.page.getByRole('button', { name: '账号密码' }).click()
    await f.page.getByRole('link', { name: '注册新账号' }).click()
    await f.page.locator('[name=username]').fill('new-user')
    await f.page.locator('[name=password]').fill('new-pass-123')
    await f.page.locator('[name=confirm]').fill('new-pass-123')
    await f.page.getByRole('button', { name: '注册并进入' }).click()
    await f.page.getByText(/username already exists/).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    f.state.failBindOn = new Set(['register'])
    await f.page.evaluate(() => sessionStorage.setItem('teams.account.return-route', '#projects'))
    await f.page.locator('[name=username]').fill('bind-fail-user')
    await f.page.locator('[name=password]').fill('new-pass-123')
    await f.page.locator('[name=confirm]').fill('new-pass-123')
    await f.page.getByRole('button', { name: '注册并进入' }).click()
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    await f.page.locator('[name=nickname]').fill('待补绑成员')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    await f.page.locator('[data-account-card]').waitFor()
    assert.equal(new URL(f.page.url()).hash, '#account', 'BindFailed releases onto #account so the member sees the binding error and retry action')
    assert.equal(await f.page.evaluate(() => sessionStorage.getItem('teams.account.return-route')), null)
    await assertLocatorInnerText(f.page.locator('[data-status]'), /账号已登录，但当前设备绑定失败：register-bind-rejected/)
    await f.page.getByRole('button', { name: '绑定当前设备', exact: true }).click()
    await f.page.getByText(/当前设备已绑定到 bind-fail-user/).waitFor()
    assert.equal(f.state.deviceBindError, undefined)
  } finally { await f.close() }
})

caseTest('an open profile form stays bound across CLI login, foreground refresh, service replacement and late replies', {
  category: 'unit', reason: 'Chromium drives the real account form and Core CLI with isolated account Workers. A controlled HTTP authority records the authenticated target and pauses updates before replying.', timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'profile-identity-'))
  const f = await startupAccountFixture()
  const accounts = ['alice', 'bravo'].map((username, index) => ({
    username, userId: `user-${index}`, accessToken: String(index).repeat(43), refreshToken: String(index + 2).repeat(43),
  }))
  const writes: string[] = []
  const refreshes: string[] = []
  let gate: ReturnType<typeof testGate<void>> | undefined
  let rejectUpdate = false
  let wrongSubject = false
  let pendingIdentity: ReturnType<typeof testGate<void>> | undefined
  const services = [0, 1].map(service => createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { input } = JSON.parse(raw)
    const account = accounts.find(entry => input.action === 'login' ? entry.username === input.username : req.headers.authorization === `Bearer ${entry.accessToken}`)
    if (input.action === 'refresh') {
      const current = accounts.find(entry => entry.refreshToken === input.refreshToken)
      if (!current) { res.writeHead(401).end('{"error":"unexpected refresh"}'); return }
      refreshes.push(current.username)
      current.accessToken = input.nextAccessToken
      current.refreshToken = input.nextRefreshToken
      res.end(JSON.stringify({ userId: current.userId, operationId: input.operationId, accessExpiresAt: Date.now() + 900_000 }))
      return
    }
    if (!account) { res.writeHead(401).end('{"error":"expired"}'); return }
    const { userId, username, accessToken, refreshToken } = account
    if (input.action === 'login') { res.end(JSON.stringify({ userId, accessToken, refreshToken })); return }
    if (input.action === 'status') { res.end(JSON.stringify({ userId, username })); return }
    if (input.action === 'avatar-image') { res.end('null'); return }
    if (input.action === 'profile-update') {
      writes.push(`${service}:${username}:${input.displayName}:${input.department}`)
      if (gate) {
        await gate.enter()
        if (rejectUpdate) { res.writeHead(401).end('{"error":"expired"}'); return }
      }
    } else if (input.action !== 'profile-get') { res.writeHead(400).end('{"error":"unexpected action"}'); return }
    res.end(JSON.stringify({ userId: wrongSubject && input.action === 'profile-update' ? 'unrelated-user' : userId, username, displayName: input.displayName ?? '原姓名', department: input.department ?? '原部门', confirmationRequired: false, directoryConfigured: false, enterpriseIdentity: false }))
  }))
  const cores: Awaited<ReturnType<typeof startCore>>[] = []
  try {
    const packed = await packAccountAccess('1.0.0', join(root, 'account.json'))
    packed.manifest.sourceKind = 'teams'
    const artifactPath = join(root, 'bundle')
    await mkdir(artifactPath)
    await writeFile(join(artifactPath, 'manifest.json'), JSON.stringify(packed.manifest))
    for (const [name, content] of Object.entries(packed.files)) await writeFile(join(artifactPath, name), content)
    const credential = 'profile-test'
    for (const service of services) {
      service.listen(0, '127.0.0.1')
      await once(service, 'listening')
      const businessUrl = `http://127.0.0.1:${(service.address() as { port: number }).port}`
      const dataDir = join(root, `core-${cores.length}`)
      await installClientPlatformFixture(dataDir, {}, currentClientPlatformApis)
      cores.push(await startCore({ port: 0, credential, dataDir, businessUrl, initialBundles: [{ manifest: packed.manifest, artifactPath }] }))
    }
    let active = 0, sequence = 0
    const origin = () => `http://127.0.0.1:${cores[active]!.port}`
    const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
    await f.page.route('**/api/bundles/account-access/call*', async route => {
      const request = route.request()
      const response = await route.fetch({ url: origin() + new URL(request.url()).pathname, headers: { ...request.headers(), ...headers } })
      if (pendingIdentity && request.postDataJSON().action === 'request-identity') {
        const held = pendingIdentity
        pendingIdentity = undefined
        await held.enter()
      }
      await route.fulfill({ response })
    })
    const login = async (username: string) => {
      const result = await fetch(origin() + '/api/cli/execute', { method: 'POST', headers, body: JSON.stringify({
        componentId: 'account-access', commandId: 'account-login', values: { username, password: 'fixture-password', 'operation-id': `profile-login-${++sequence}` },
      }) })
      assert.equal(result.status, 200)
      assert.equal((await result.json() as { result: { value: { account: { username: string } } } }).result.value.account.username, username)
    }
    for (const scenario of ['normal', 'renew', 'before-refresh', 'after-refresh', 'same-user-other-service', 'late-401', 'late-success', 'late-service', 'late-refresh', 'wrong-subject']) {
      active = 0
      await login('alice')
      await f.open()
      await f.page.getByRole('link', { name: '个人信息与设置', exact: true }).click()
      await assertLocatorText(f.page.locator('[data-account-nickname]'), '原姓名')
      await f.settleCalls()
      const original = await f.profile()
      const name = f.page.locator('[data-account-card] [name=nickname]')
      await name.fill('新姓名')
      await f.page.locator('[data-account-card] [name=department]').fill('新部门')
      if (scenario === 'same-user-other-service') { active = 1; await login('alice') }
      if (scenario === 'before-refresh' || scenario === 'after-refresh') await login('bravo')
      if (scenario === 'after-refresh') {
        await f.page.evaluate(() => new Promise<void>(resolve => {
          window.addEventListener('teams-account-state-changed', () => resolve(), { once: true })
          window.dispatchEvent(new Event('teams-account-session-changed'))
        }))
      }
      writes.length = 0
      wrongSubject = scenario === 'wrong-subject'
      rejectUpdate = scenario === 'late-401' || scenario === 'renew'
      if (scenario.startsWith('late-') || scenario === 'renew') gate = testGate(t, scenario)
      await f.page.locator('[data-action=save-profile]').click()
      const refresh = scenario === 'late-refresh' ? testGate(t, scenario + ' identity') : undefined
      if (gate) {
        await gate.entered
        if (refresh) {
          pendingIdentity = refresh
          await f.page.evaluate(() => { window.dispatchEvent(new Event('teams-account-session-changed')) })
          await refresh.entered
        }
        if (scenario === 'late-service') { active = 1; await login('alice') }
        else if (scenario !== 'renew') await login('bravo')
        gate.release()
        gate = undefined
      }
      const status = f.page.locator('#account-access [data-status]')
      await assertLocatorInnerText(status, /已保存|保存失败|重新加载/)
      refresh?.release()
      const message = await status.innerText()
      const cached = await f.profile()
      const expectedWrites = scenario === 'renew' ? ['0:alice:新姓名:新部门', '0:alice:新姓名:新部门']
        : scenario === 'normal' || wrongSubject || scenario.startsWith('late-') ? ['0:alice:新姓名:新部门'] : []
      if (scenario === 'normal' || scenario === 'renew') {
        assert.match(message, /已保存/)
        assert.equal(cached?.nickname, '新姓名')
        assert.equal(cached?.department, '新部门')
      } else {
        assert.deepEqual(cached, original, scenario)
        assert.match(message, /重新加载/, scenario)
        await assertLocatorValue(name, '新姓名', scenario)
        await assertLocatorText(f.page.locator('[data-account-nickname]'), '原姓名')
      }
      assert.deepEqual(writes, expectedWrites, scenario)
    }
    assert.deepEqual(refreshes, ['alice'])
  } finally {
    gate?.release()
    await f.close()
    for (const core of cores) await core.close()
    for (const service of services) if (service.listening) await new Promise<void>(resolve => { service.close(() => resolve()); service.closeAllConnections() })
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('profile editing ignores unbound or foreign cached fields and preserves input during a delayed load', {
  category: 'unit', reason: 'Chromium seeds the old sidebar cache and a cache from another Service with the same username and subject. The profile response is paused while the user edits.', timeout: 30_000,
}, async t => {
  const f = await startupAccountFixture({ statusAccount: { username: 'alice' }, profiles: { alice: { displayName: '当前姓名', confirmedAt: '2026-01-01T00:00:00.000Z' } } })
  try {
    await f.page.addInitScript(() => localStorage.setItem('teams.account.profile', JSON.stringify({
      username: 'alice', nickname: '历史姓名', department: '历史部门', employeeId: 'old', color: 'var(--ui-color-avatar-2)',
    })))
    await f.open()
    await f.page.locator('.application-bar').waitFor()
    const current = await f.profile()
    assert.equal(current?.department, '')
    assert.equal(current?.employeeId, '')
    await f.page.evaluate(() => localStorage.setItem('teams.account.profile', JSON.stringify({
      username: 'alice', nickname: '其他服务', department: '其他部门', employeeId: 'other', color: 'var(--ui-color-avatar-3)',
      identity: { contractVersion: 1, subject: 'fixture:alice', serviceBindingId: 'sha256:' + 'b'.repeat(64) },
    })))
    const loading = testGate(t, 'profile-get response')
    await f.page.route('**/api/bundles/account-access/call-bound', async route => {
      if (route.request().postDataJSON().action === 'profile-get') await loading.enter()
      await route.continue()
    })
    await f.page.getByRole('link', { name: '个人信息与设置', exact: true }).click()
    await loading.entered
    const name = f.page.locator('[data-account-card] [name=nickname]')
    const department = f.page.locator('[data-account-card] [name=department]')
    await assertLocatorValue(name, 'alice')
    await assertLocatorValue(department, '')
    await name.fill('手动编辑')
    loading.release()
    await assertLocatorText(f.page.locator('[data-account-nickname]'), '当前姓名')
    await assertLocatorValue(name, '手动编辑')
    await name.press('Enter')
    await f.page.getByText('个人资料已保存。').waitFor()
    assert.equal(f.state.profiles.alice?.displayName, '手动编辑')
    assert.equal(f.state.profiles.alice?.department, '')
  } finally { await f.close() }
})

caseTest('profile onboarding and directory retry cannot commit against another account', {
  category: 'unit', reason: 'Exercise both production forms through the Gateway and reject stale confirmation and directory synchronization before updating cached or fixture profiles.', timeout: 30_000,
}, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'alice' } })
  try {
    await f.open()
    await f.page.locator('[data-onboard] [name=nickname]').fill('待确认')
    f.state.statusAccount = { username: 'bravo' }
    await f.page.locator('[data-save]').click()
    await assertLocatorInnerText(f.page.locator('[data-error]'), /重新加载/)
    assert.equal(f.state.calls.includes('profile-confirm'), false)
    assert.equal(await f.profile(), null)
    await assertLocatorCount(f.page.locator('.application-bar'), 0)
    f.state.statusAccount = { username: 'alice' }
    f.state.directoryConfigured = true
    f.state.enterpriseAccounts.add('alice')
    f.state.syncFailures = 1
    f.state.profiles.alice = { displayName: '已确认', confirmedAt: '2026-01-01T00:00:00.000Z' }
    await f.page.reload()
    await f.page.getByRole('link', { name: '个人信息与设置', exact: true }).click()
    await f.page.locator('[data-retry-directory]').waitFor()
    await f.settleCalls()
    const original = await f.profile()
    f.state.statusAccount = { username: 'bravo' }
    await f.page.locator('[data-retry-directory]').click()
    await assertLocatorInnerText(f.page.locator('#account-access [data-status]'), /重新加载/)
    assert.equal(f.state.calls.filter(action => action === 'profile-sync').length, 1)
    assert.equal(f.state.profiles.bravo, undefined)
    assert.deepEqual(await f.profile(), original)
  } finally { await f.close() }
})

caseTest('a legacy icode-profile migrates once when the username matches the session', { category: 'unit', reason: 'The pre-plugin localStorage key is adopted exactly once for the matching account and removed afterwards; mismatched or corrupt entries are ignored.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'w3user' }, profiles: { w3user: { displayName: '旧昵称', confirmedAt: '2026-01-01T00:00:00.000Z' } } })
  try {
    await f.page.addInitScript(() => {
      localStorage.setItem('icode-profile', JSON.stringify({ username: 'w3user', nickname: '旧昵称', color: 'var(--ui-color-avatar-3)', employeeId: 'w3user', department: '旧部门' }))
    })
    await f.open()
    await f.page.locator('.application-bar').waitFor()
    const migrated = await f.profile()
    assert.equal(migrated?.username, 'w3user')
    assert.equal(migrated?.nickname, '旧昵称')
    assert.equal(migrated?.color, 'var(--ui-color-avatar-3)')
    assert.equal(await f.page.evaluate(() => localStorage.getItem('icode-profile')), null)
  } finally { await f.close() }
})

caseTest('the startup gate waits calmly on explicit 503 core-starting without flashing service unavailable, while other failures stay explicit', {
  category: 'unit',
  reason: 'Real Chromium verifies that core-starting 503 during Core plugin initialization renders a non-error starting state and releases the workbench once ready, without masking unrelated 500 errors.',
  timeout: 30_000,
}, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'ready-user' }, coreStartingStatus: true, profiles: { 'ready-user': { displayName: 'ready-user', confirmedAt: '2026-01-01T00:00:00.000Z' } } })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '正在启动服务…' }).waitFor()
    assert.equal(await f.page.getByRole('heading', { name: '服务不可用' }).count(), 0)
    f.state.coreStartingStatus = false
    await f.page.locator('.application-bar').waitFor({ timeout: 5_000 })
    f.state.failActions.add('status')
    await f.page.reload()
    await f.page.getByRole('heading', { name: '服务不可用' }).waitFor()
  } finally { await f.close() }
})

caseTest('the account profile page lets signed-in users edit nickname and department while keeping employee id disabled and greyed out', { category: 'unit', reason: 'Real Chromium drives an enterprise OAuth account into the profile page inside the real Gateway shell, verifying greyed-out disabled employee id, editable nickname and department, live sidebar sync, empty-nickname rejection, and reload persistence.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ oauthCreated: false, profiles: { 'w3-user': { displayName: 'w3-user', employeeNumber: 'w3-user', confirmedAt: '2026-01-01T00:00:00.000Z' } } })
  try {
    await f.page.clock.install()
    await f.open()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).click()
    await f.page.getByText(/等待浏览器完成授权/).waitFor()
    await f.page.clock.runFor(2_000)
    await f.page.locator('.application-bar').waitFor()
    await f.page.getByRole('link', { name: '个人信息与设置', exact: true }).click()
    await f.page.locator('[data-account-card]').waitFor()

    const employeeInput = f.page.locator('[data-account-card] [name=employee]')
    const nicknameInput = f.page.locator('[data-account-card] [name=nickname]')
    const departmentInput = f.page.locator('[data-account-card] [name=department]')
    const saveButton = f.page.getByRole('button', { name: '保存资料', exact: true })
    const claimButton = f.page.getByRole('button', { name: '绑定当前设备', exact: true })
    const logoutButton = f.page.getByRole('button', { name: '退出登录', exact: true })

    assert.equal(await f.page.locator('#account-access [data-status]').isHidden(), true, 'idle logged-in page must not show redundant bottom status text')
    assert.equal(await f.page.locator('[data-account-card] .account-footer button').count(), 3, 'save, claim-device, and logout share one footer bar')
    assert.equal(await logoutButton.getAttribute('class'), 'ui-button-danger')
    const footerLayout = await f.page.evaluate(() => {
      const save = document.querySelector('[data-account-card] .account-footer [data-action="save-profile"]')!.getBoundingClientRect()
      const claim = document.querySelector('[data-account-card] .account-footer [data-action="claim-device"]')!.getBoundingClientRect()
      const logout = document.querySelector('[data-account-card] .account-footer [data-action="logout"]')!.getBoundingClientRect()
      return { saveTop: Math.round(save.top), claimTop: Math.round(claim.top), logoutTop: Math.round(logout.top), claimRight: claim.right, logoutLeft: logout.left }
    })
    assert.equal(footerLayout.saveTop, footerLayout.claimTop)
    assert.equal(footerLayout.claimTop, footerLayout.logoutTop)
    assert.ok(footerLayout.logoutLeft > footerLayout.claimRight + 20, 'logout button is separated on the right of the footer bar')
    assert.equal(await claimButton.isVisible(), true)

    assert.equal(await employeeInput.inputValue(), 'w3-user')
    assert.equal(await employeeInput.isDisabled(), true)
    assert.equal(await nicknameInput.inputValue(), 'w3-user')
    assert.equal(await departmentInput.inputValue(), '')
    assert.equal(await saveButton.isDisabled(), true, 'save button stays disabled before any edit')

    const callsBeforeLogout = f.state.calls.filter(action => action === 'logout').length
    await logoutButton.click()
    const dialog = f.page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await dialog.count(), 0)
    assert.equal(f.state.calls.filter(action => action === 'logout').length, callsBeforeLogout)

    const styles = await f.page.evaluate(() => {
      const emp = getComputedStyle(document.querySelector('[data-account-card] [name=employee]')!)
      const dept = getComputedStyle(document.querySelector('[data-account-card] [name=department]')!)
      return { empColor: emp.color, deptColor: dept.color, empBg: emp.backgroundColor, deptBg: dept.backgroundColor, empCursor: emp.cursor }
    })
    assert.notEqual(styles.empColor, styles.deptColor)
    assert.notEqual(styles.empBg, styles.deptBg)
    assert.equal(styles.empCursor, 'not-allowed')

    await nicknameInput.fill('   ')
    assert.equal(await saveButton.isDisabled(), false)
    await saveButton.click()
    await f.page.getByText('请填写姓名。', { exact: true }).waitFor()
    assert.equal((await f.profile())?.nickname, 'w3-user')

    const updatesBeforeInvalid = f.state.calls.filter(action => action === 'profile-update').length
    for (const badNickname of ['\u200b', '\u202eadmin']) {
      await nicknameInput.fill(badNickname)
      await saveButton.click()
      await f.page.getByText('姓名需为 1-64 个有效字符且不能包含控制字符。', { exact: true }).waitFor()
    }
    assert.equal(f.state.calls.filter(action => action === 'profile-update').length, updatesBeforeInvalid)

    const xssNickname = '<img src=x onerror="window.__profileXss=1">'
    await nicknameInput.fill(xssNickname)
    await saveButton.click()
    await f.page.getByText('个人资料已保存。', { exact: true }).waitFor()
    await assertLocatorText(f.page.locator('[data-account-nickname]'), xssNickname)
    assert.equal(await f.page.locator('[data-account-nickname] img').count(), 0)
    await assertLocatorText(f.page.locator('.sidebar-user .nav-label'), xssNickname)
    assert.equal(await f.page.evaluate(() => (window as unknown as { __profileXss?: number }).__profileXss), undefined)

    f.state.failActions.add('profile-update')
    await nicknameInput.fill('失败昵称')
    await saveButton.click()
    await f.page.getByText(/个人资料保存失败/).waitFor()
    assert.equal((await f.profile())?.nickname, xssNickname)
    assert.equal(await saveButton.isDisabled(), false)
    f.state.failActions.delete('profile-update')

    await nicknameInput.fill('测试昵称')
    await departmentInput.fill('研发效能部')
    await saveButton.click()
    await f.page.getByText('个人资料已保存。', { exact: true }).waitFor()
    assert.equal(f.state.profiles['w3-user']?.displayName, '测试昵称')
    assert.equal(f.state.profiles['w3-user']?.department, '研发效能部')
    assert.equal(await saveButton.isDisabled(), true, 'save button disables again after saving')
    await assertLocatorText(f.page.locator('[data-account-nickname]'), '测试昵称')
    await assertLocatorText(f.page.locator('[data-avatar-letter]'), '测')
    await assertLocatorText(f.page.locator('[data-account-meta]'), '账号 w3-user · 研发效能部')
    await f.page.waitForFunction(() => document.querySelector('.sidebar-user .nav-label')?.textContent === '测试昵称')
    await assertLocatorText(f.page.locator('.sidebar-user .nav-label'), '测试昵称')

    const saved = await f.profile()
    assert.equal(saved?.username, 'w3-user')
    assert.equal(saved?.employeeId, 'w3-user')
    assert.equal(saved?.nickname, '测试昵称')
    assert.equal(saved?.department, '研发效能部')

    await f.page.evaluate(() => localStorage.removeItem('teams.account.profile'))
    await f.page.reload()
    await f.page.locator('[data-account-card]').waitFor()
    await f.page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-account-card] [name=nickname]')?.value === '测试昵称')
    assert.equal(await f.page.locator('[data-account-card] [name=nickname]').inputValue(), '测试昵称')
    assert.equal(await f.page.locator('[data-account-card] [name=department]').inputValue(), '研发效能部')
    await f.page.waitForFunction(() => document.querySelector('.sidebar-user .nav-label')?.textContent === '测试昵称')
    await assertLocatorText(f.page.locator('.sidebar-user .nav-label'), '测试昵称')
  } finally { await f.close() }
})

caseTest('the startup gate and profile page tolerate enterprise names containing invisible or control characters', { category: 'unit', reason: 'Upstream enterprise directories may store RTL marks, zero-width spaces, C1 controls, or >64-char names; real Chromium startup gate and account page must seed clean values without trapping login.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({
    oauthCreated: true,
    profiles: {
      'w3-user': { displayName: '企业员工\u200e\u0085', department: '平台研发部\u200b\u200f', employeeNumber: '00000002' },
      'invisible-user': { displayName: '\u200b\u200e', department: '\u200b' },
    },
  })
  try {
    await f.page.clock.install()
    await f.open()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).click()
    await f.page.getByText(/等待浏览器完成授权/).waitFor()
    await f.page.clock.runFor(2_000)
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    assert.equal(await f.page.locator('[name=nickname]').inputValue(), '企业员工')
    assert.equal(await f.page.locator('[name=department]').inputValue(), '平台研发部')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(f.state.profiles['w3-user']?.displayName, '企业员工')
    assert.equal(f.state.profiles['w3-user']?.department, '平台研发部')

    await f.page.evaluate(() => localStorage.clear())
    f.state.statusAccount = null
    f.state.oauthCreated = false
    f.state.profiles['w3-user'] = { displayName: '企业员工\u200e\u0085', department: '平台研发部\u200b\u200f', employeeNumber: '00000002', confirmedAt: '2026-01-01T00:00:00.000Z' }
    await f.page.reload()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).click()
    await f.page.getByText(/等待浏览器完成授权/).waitFor()
    await f.page.clock.runFor(2_000)
    await f.page.locator('.application-bar').waitFor()
    const directProfile = await f.profile()
    assert.equal(directProfile?.nickname, '企业员工')
    assert.equal(directProfile?.department, '平台研发部')
    assert.equal(directProfile?.employeeId, '00000002')

    await f.page.locator('.sidebar-user').click()
    await f.page.locator('[data-account-card]').waitFor()
    await f.settleCalls()
    assert.equal(await f.page.getByText(/个人资料加载失败/).count(), 0)
    assert.equal(await f.page.locator('[data-account-card] [name=nickname]').inputValue(), '企业员工')
    assert.equal(await f.page.locator('[data-account-card] [name=department]').inputValue(), '平台研发部')
    assert.equal(await f.page.locator('[data-account-card] [data-action="save-profile"]').isDisabled(), true)

    const longEnterpriseName = '长'.repeat(80)
    f.state.profiles['w3-user'] = { displayName: longEnterpriseName, department: '平台研发部\u200b', employeeNumber: '00000002', confirmedAt: '2026-01-01T00:00:00.000Z' }
    await f.page.evaluate(() => localStorage.clear())
    await f.page.reload()
    await f.page.locator('[data-account-card]').waitFor()
    await f.page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-account-card] [name=nickname]')?.value.length === 64)
    assert.equal(await f.page.locator('[data-account-card] [name=nickname]').inputValue(), '长'.repeat(64))
    assert.equal(await f.page.locator('[data-account-card] [name=department]').inputValue(), '平台研发部')
    assert.equal(await f.page.getByText(/个人资料加载失败/).count(), 0)

    await f.page.evaluate(() => localStorage.clear())
    f.state.statusAccount = null
    await f.page.reload()
    await f.page.getByRole('button', { name: '账号密码' }).click()
    await f.page.locator('[name=username]').fill('invisible-user')
    await f.page.locator('[name=password]').fill('password-123')
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    assert.equal(await f.page.locator('[name=nickname]').inputValue(), '')
    assert.equal(await f.page.locator('[name=department]').inputValue(), '')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.getByText('请填写姓名', { exact: true }).waitFor()
    await f.page.locator('[name=nickname]').fill('可见姓名')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(f.state.profiles['invisible-user']?.displayName, '可见姓名')
  } finally { await f.close() }
})


const signInWithPassword = async (f: Awaited<ReturnType<typeof startupAccountFixture>>, username: string, password: string) => {
  await f.page.getByRole('button', { name: '账号密码' }).click()
  await f.page.locator('[name=username]').fill(username)
  await f.page.locator('[name=password]').fill(password)
  await f.page.getByRole('button', { name: '登录', exact: true }).click()
}

caseTest('intranet first login blocks on directory failures, hints admin after 3 failures, then prefills and confirms on recovery', { category: 'unit', reason: 'HIS failures during first-login confirmation must block without manual entry or writes, point to the admin after 3 failures, and prefill + confirm once a retry succeeds.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ oauthCreated: true, directoryConfigured: true, syncFailures: 3, directoryPerson: { displayName: '李四', department: '产品部', employeeNumber: '30010002' } })
  try {
    await f.page.clock.install()
    await f.open()
    await f.page.getByRole('button', { name: 'W3 跳转验证' }).click()
    await f.page.getByText(/等待浏览器完成授权/).waitFor()
    await f.page.clock.runFor(2_000)
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    await f.page.getByText(/企业人员目录暂时不可用，请重试/).waitFor()
    assert.equal(await f.page.locator('[name=nickname]').isDisabled(), true, 'no manual entry while the directory is failing')
    assert.equal(await f.page.getByRole('button', { name: '保存并进入' }).isDisabled(), true)
    assert.equal(await f.page.getByText(/请联系 iCode-teams 管理员/).count(), 0)
    const retry = f.page.getByRole('button', { name: '重试获取企业人员信息' })
    await retry.click(); await f.settleCalls()
    assert.equal(await f.page.getByText(/请联系 iCode-teams 管理员/).count(), 0, 'the administrator hint waits for the third failure')
    await retry.click(); await f.settleCalls()
    await f.page.getByText(/请联系 iCode-teams 管理员/).waitFor()
    assert.equal(f.state.calls.filter(action => action === 'profile-sync').length, 3, f.state.calls.join(','))
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.equal(f.state.calls.includes('profile-confirm'), false)
    assert.deepEqual(f.state.profiles, {})
    await retry.click()
    await f.page.waitForFunction(() => document.querySelector<HTMLInputElement>('[name=nickname]')?.value === '李四')
    assert.equal(await f.page.locator('[name=department]').inputValue(), '产品部')
    assert.equal(await f.page.locator('[name=employee]').inputValue(), '30010002')
    assert.equal(await f.page.locator('[name=employee]').isDisabled(), true)
    assert.equal(await f.page.getByRole('button', { name: '保存并进入' }).isDisabled(), false)
    assert.ok(f.state.calls.indexOf('profile-sync') > f.state.calls.indexOf('profile-get'), f.state.calls.join(','))
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(f.state.calls.filter(action => action === 'profile-confirm').length, 1, f.state.calls.join(','))
    assert.equal(f.state.profiles['w3-user']?.confirmedAt !== undefined, true)
    const profile = await f.profile()
    assert.equal(profile?.nickname, '李四'); assert.equal(profile?.department, '产品部'); assert.equal(profile?.employeeId, '30010002')
  } finally { await f.close() }
})

caseTest('a confirmed intranet member keeps entering on directory failure, retries on the account page, and syncs fresh values at the gate', { category: 'unit', reason: 'Post-confirmation directory failures must not block entry and must be retryable on the account page; subsequent gate passes sync fresh directory fields.', timeout: 30_000 }, async () => {
  const confirmedAt = '2026-01-01T00:00:00.000Z'
  const f = await startupAccountFixture({
    statusAccount: { username: 'w3user' }, directoryConfigured: true, syncFailures: 1, enterpriseAccounts: new Set(['w3user']),
    directoryPerson: { displayName: '赵六', department: '质量部', employeeNumber: '30010009' },
    profiles: { w3user: { displayName: '赵六', department: '旧部门', employeeNumber: '30010003', confirmedAt } },
  })
  try {
    await f.open()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(await f.page.getByRole('heading', { name: '确认成员信息' }).count(), 0)
    assert.equal((await f.profile())?.nickname, '赵六')
    assert.equal((await f.profile())?.employeeId, '30010003')
    await f.page.getByRole('link', { name: '个人信息与设置', exact: true }).click()
    await f.page.locator('[data-account-card]').waitFor()
    await f.page.getByText(/企业人员目录同步失败：企业人员目录暂时不可用，请重试/).waitFor()
    await f.page.getByRole('button', { name: '重试', exact: true }).click()
    await f.page.getByText('已从企业人员目录更新姓名、部门与工号。', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-directory-notice]').isHidden(), true)
    assert.equal(await f.page.locator('[data-account-card] [name=employee]').inputValue(), '30010009')
    assert.equal((await f.profile())?.employeeId, '30010009')
    f.state.directoryPerson = { displayName: '赵六', department: '质量二部', employeeNumber: '30010009' }
    f.state.calls.length = 0
    await f.page.reload()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(f.state.calls.filter(action => action === 'profile-sync').length, 1, f.state.calls.join(','))
    assert.equal((await f.profile())?.department, '质量二部')
  } finally { await f.close() }
})

caseTest('a local password account on an intranet Service fills in by hand: no directory sync, no lock-in, no stale notice', { category: 'unit', reason: 'Directory sync needs an enterprise identity; a local account must never enter the blocking retry path or see a directory failure notice.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ directoryConfigured: true, directoryPerson: { displayName: '目录里的人', department: '目录部', employeeNumber: '30019999' } })
  try {
    await f.open()
    await signInWithPassword(f, 'gate-user', 'gate-pass-123')
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    await f.page.getByText(/当前账号未关联企业身份，无法自动获取姓名/).waitFor()
    assert.equal(await f.page.locator('[name=nickname]').isDisabled(), false)
    assert.equal(await f.page.getByRole('button', { name: '重试获取企业人员信息' }).count(), 0)
    assert.equal(f.state.calls.includes('profile-sync'), false)
    await f.page.locator('[name=nickname]').fill('本地成员')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(f.state.profiles['gate-user']?.displayName, '本地成员')
    assert.equal(f.state.calls.includes('profile-sync'), false)
    await f.page.getByRole('link', { name: '个人信息与设置', exact: true }).click()
    await f.page.locator('[data-account-card]').waitFor()
    await f.settleCalls()
    assert.equal(await f.page.locator('[data-directory-notice]').isHidden(), true)
    assert.equal(await f.page.locator('[data-account-card] [name=employee]').isVisible(), false)
  } finally { await f.close() }
})

caseTest('an older server without confirmation marks or rejecting the confirmation key is blocked with an upgrade notice', { category: 'unit', reason: 'Servers upgrade before clients; both missing confirmation marks and 400 invalid profile command must block with an upgrade notice without releasing cached profiles.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'legacy-user' }, legacyProfile: true })
  try {
    await f.page.addInitScript(() => { localStorage.setItem('teams.account.profile', JSON.stringify({ username: 'legacy-user', nickname: '本机旧名字', color: 'var(--ui-color-avatar-2)' })) })
    await f.open()
    await f.page.getByRole('heading', { name: '服务端需要升级' }).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.equal(await f.page.getByRole('heading', { name: '确认成员信息' }).count(), 0)
    assert.equal((await f.profile())?.nickname, '本机旧名字')
    assert.equal(f.state.calls.includes('profile-confirm') || f.state.calls.includes('profile-sync'), false)
    f.state.legacyProfile = false
    for (const error of ['invalid profile command', 'unsupported account command']) {
      f.state.errors = { 'profile-get': { status: 400, error } }
      await f.page.getByRole('button', { name: '重试', exact: true }).click()
      await f.settleCalls()
      assert.equal(await f.page.getByRole('heading', { name: '服务端需要升级' }).count(), 1)
      assert.equal(await f.page.getByRole('heading', { name: '服务不可用' }).count(), 0)
      assert.equal(await f.page.locator('.application-bar').count(), 0)
      assert.equal((await f.profile())?.nickname, '本机旧名字')
    }
  } finally { await f.close() }
})

caseTest('an existing session releases the workbench when the business server cannot be reached, keeping the offline behaviour', { category: 'unit', reason: 'Only a protocol mismatch or explicit server error may block; a transport failure on a reused session keeps the offline path.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'offline-user' }, dropActions: new Set(['profile-get']) })
  try {
    await f.page.addInitScript(() => { localStorage.setItem('teams.account.profile', JSON.stringify({ username: 'offline-user', nickname: '离线成员', department: '研发部', employeeId: 'offline-user', color: 'var(--ui-color-avatar-1)' })) })
    await f.open()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(await f.page.getByRole('heading', { name: '服务端需要升级' }).count(), 0)
    assert.equal(await f.page.getByRole('heading', { name: '服务不可用' }).count(), 0)
    assert.equal((await f.profile())?.nickname, '离线成员')
    assert.equal(f.state.calls.includes('profile-sync'), false)
  } finally { await f.close() }
})

caseTest('confirmation save failures keep back-to-login usable and return to freshly loaded login methods', { category: 'unit', reason: 'A failed confirmation save must restore the back button, and returning to login from a cold-start confirmation page must log out and fetch login-methods so Portal is enabled.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'w3-pending' }, enterpriseAccounts: new Set(['w3-pending']), errors: { 'profile-confirm': { status: 401, error: 'business login is required' } } })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    await f.page.locator('[name=nickname]').fill('被锁成员')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.getByText(/^business login is required（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    const back = f.page.getByRole('button', { name: '返回登录', exact: true })
    assert.equal(await back.isEnabled(), true, 'a failed save restores the back button')
    f.state.errors = {}
    await back.click()
    const oauthButton = f.page.locator('[data-start-oauth]')
    await oauthButton.waitFor()
    assert.equal(await oauthButton.isDisabled(), false)
    await assertLocatorText(oauthButton, 'W3 跳转验证', { trim: true })
    assert.equal(await f.page.getByText('使用 W3 完成验证。', { exact: true }).count(), 1)
    assert.ok(f.state.calls.lastIndexOf('login-methods') > f.state.calls.lastIndexOf('logout'), f.state.calls.join(','))
    assert.equal(f.state.statusAccount, null)
  } finally { await f.close() }
})

caseTest('explicit server errors on cold-start or interactive profile reads stay at the gate with retry and sign-out', { category: 'unit', reason: 'An explicit 500 on cold-start or right after interactive login must stay on the unavailable card with retry and sign-out instead of releasing offline.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({ statusAccount: { username: 'cold-user' }, errors: { 'profile-get': { status: 400, error: 'business request failed (500): 账号存储维护中' } } })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '服务不可用' }).waitFor()
    await f.page.getByText(/成员信息读取失败：business request failed \(500\): 账号存储维护中（诊断 ID：[0-9a-f]{32}）。/).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    await f.page.getByRole('button', { name: '退出登录', exact: true }).click()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    assert.equal(f.state.statusAccount, null)
    await signInWithPassword(f, 'fresh-user', 'fresh-pass-123')
    await f.page.getByRole('heading', { name: '服务不可用' }).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.equal((await f.profile())?.nickname, undefined)
    f.state.errors = {}
    f.state.holdProfileGet = true
    await f.page.getByRole('button', { name: '重试', exact: true }).click()
    await waitFor(() => f.heldProfileGetCount(), count => count >= 1, 'retry profile-get in flight')
    await f.page.getByRole('button', { name: '退出登录', exact: true }).click()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    f.dropHeldProfileGet()
    await f.settleCalls()
    assert.equal(await f.page.getByRole('heading', { name: '登录 iCode Teams' }).count(), 1, 'stale in-flight profile-get never overrides signed-out login view')
    assert.equal(await f.page.locator('.application-bar').count(), 0, 'stale profile-get timeout never bypasses the startup gate while signed out')
    assert.equal(await f.profile(), null, 'stale profile-get never restores cleared local profile')
    await signInWithPassword(f, 'fresh-user', 'fresh-pass-123')
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    assert.equal(await f.page.locator('[name=nickname]').inputValue(), '')
  } finally { await f.close() }
})

caseTest('expired sessions (401 or lost local session) stop retrying and let the member sign out and sign in again', { category: 'unit', reason: 'Explicit 401 and business login is required must render the expired-session card without auto-retry, surface logout errors, and recover cleanly to login.', timeout: 30_000 }, async () => {
  const f = await startupAccountFixture({
    statusAccount: { username: 'expired-user' },
    errors: { 'profile-get': { status: 400, error: 'business request failed (401): invalid refresh token' } },
    profiles: { 'fresh-user': { displayName: '重新登录成员', confirmedAt: '2026-01-01T00:00:00.000Z' } },
  })
  try {
    await f.page.clock.install()
    await f.open()
    await f.page.evaluate(() => { localStorage.setItem('teams.account.profile', JSON.stringify({ username: 'expired-user', nickname: '过期旧成员', department: '旧部门', employeeId: '', color: 'var(--ui-color-avatar-1)' })) })
    await f.page.getByRole('heading', { name: '登录已失效' }).waitFor()
    assert.equal(await f.page.getByRole('heading', { name: '服务不可用' }).count(), 0)
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    await f.settleCalls()
    const statusCalls = f.state.calls.filter(action => action === 'status').length
    const profileCalls = f.state.calls.filter(action => action === 'profile-get').length
    await f.page.clock.runFor(6_500); await f.settleCalls()
    assert.equal(f.state.calls.filter(action => action === 'status').length, statusCalls, 'no automatic retry loop for an expired session')
    assert.equal(f.state.calls.filter(action => action === 'profile-get').length, profileCalls)
    f.state.failActions.add('logout')
    const relogin = f.page.getByRole('button', { name: '重新登录', exact: true })
    await relogin.click()
    await f.page.getByText(/fixture rejects logout/).waitFor()
    assert.equal(await relogin.isEnabled(), true)
    assert.equal(f.state.statusAccount?.username, 'expired-user')
    f.state.failActions.delete('logout'); f.state.errors = {}
    await relogin.click()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    assert.equal(f.state.statusAccount, null); assert.equal(await f.profile(), null)
    assert.equal(await f.page.locator('[data-start-oauth]').isEnabled(), true)
    f.state.statusAccount = { username: 'raced-user' }
    f.state.errors = { 'profile-get': { status: 400, error: 'business login is required' } }
    await f.page.reload()
    await f.page.getByRole('heading', { name: '登录已失效' }).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    f.state.errors = {}
    await f.page.getByRole('button', { name: '重新登录', exact: true }).click()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    await signInWithPassword(f, 'fresh-user', 'fresh-pass-123')
    await f.page.locator('.application-bar').waitFor()
    assert.equal((await f.profile())?.nickname, '重新登录成员')
  } finally { await f.close() }
})

caseTest('username input pattern compiles cleanly in RegExp v mode across startup gate and account login forms', {
  category: 'unit',
  reason: 'Chromium compiles HTML input pattern attributes with the unicodeSets (/v) flag; an unescaped hyphen in a character class throws SyntaxError and disables native form validation.',
  timeout: 30_000,
}, async () => {
  const patternRegex = new RegExp(USERNAME_INPUT_PATTERN, 'v')
  const fullRegex = new RegExp(`^(?:${USERNAME_INPUT_PATTERN})$`, 'v')
  assert.ok(patternRegex instanceof RegExp)
  for (const valid of ['abc', 'alice_1.2-3', 'User-01.name', 'A_9']) {
    assert.equal(fullRegex.test(valid), true, `expected ${valid} to match ${USERNAME_INPUT_PATTERN}`)
  }
  for (const invalid of ['', 'bad user', 'a@b.com', '中文账号', 'user/name', 'user!']) {
    assert.equal(fullRegex.test(invalid), false, `expected ${invalid} to be rejected by ${USERNAME_INPUT_PATTERN}`)
  }

  const f = await startupAccountFixture({ loginMethods: [{ id: 'local', kind: 'local', name: '账号密码' }] })
  const consoleErrors: string[] = []
  f.page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  f.page.on('pageerror', error => { consoleErrors.push(String(error)) })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()

    const verifyUsernameInput = async (selector: string) => {
      const input = f.page.locator(selector)
      await input.waitFor()
      assert.equal(await input.getAttribute('pattern'), USERNAME_INPUT_PATTERN)
      await input.fill('valid_user.1-2')
      assert.equal(await input.evaluate(el => (el as HTMLInputElement).checkValidity()), true)
      await input.fill('bad user!')
      assert.equal(await input.evaluate(el => (el as HTMLInputElement).checkValidity()), false)
      await input.fill('')
    }

    await verifyUsernameInput('[data-password] input[name=username]')

    await f.page.getByRole('link', { name: '注册新账号' }).click()
    await verifyUsernameInput('[data-register] input[name=username]')

    await f.page.getByRole('link', { name: '返回登录' }).click()
    await f.page.locator('[data-password] input[name=username]').fill('valid_user.1-2')
    await f.page.locator('[data-password] input[name=password]').fill('valid-pass-123')
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await f.page.getByRole('heading', { name: '确认成员信息' }).waitFor()
    await f.page.locator('[name=nickname]').fill('校验用户')
    await f.page.getByRole('button', { name: '保存并进入' }).click()
    await f.page.locator('.application-bar').waitFor()
    f.state.statusAccount = null
    await f.page.getByRole('link', { name: '个人信息与设置', exact: true }).click()
    await f.page.getByRole('button', { name: /账号密码登录/ }).click()
    await verifyUsernameInput('#account-access input[name=username]')

    assert.deepEqual(
      consoleErrors.filter(text => /Invalid regular expression|pattern/i.test(text)),
      [],
      `unexpected Chromium pattern errors: ${consoleErrors.join(' | ')}`,
    )
  } finally { await f.close() }
})

caseTest('local-only login defaults to the password tab and localizes 401 invalid credentials errors while keeping OAuth-active and non-401 errors intact', {
  category: 'unit',
  reason: 'When the server only exposes local password login (no OAuth), the startup gate must land on the password tab directly and translate 401/invalid credentials into a clear Chinese message without hiding non-401 failures or breaking active OAuth state.',
  timeout: 30_000,
}, async () => {
  const f = await startupAccountFixture({
    loginMethods: [{ id: 'local', kind: 'local', name: '账号密码' }],
    errors: { login: { status: 400, error: 'business request failed (401): invalid credentials' } },
  })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    assert.equal(await f.page.locator('[data-tab="password"].active').count(), 1)
    await f.page.locator('[data-password] input[name=username]').waitFor()

    await f.page.locator('[data-password] input[name=username]').fill('gate-user')
    await f.page.locator('[data-password] input[name=password]').fill('wrong-pass-123')
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await f.page.getByText(/^账号或密码错误，请检查后重试（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    assert.equal(await f.page.getByText(/invalid credentials/i).count(), 0)

    f.state.errors = { login: { status: 401, error: 'invalid credentials' } }
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await f.page.getByText(/^账号或密码错误，请检查后重试（诊断 ID：[0-9a-f]{32}）$/).waitFor()

    f.state.errors = { login: { status: 500, error: 'business request failed (500): 账号服务维护中' } }
    await f.page.getByRole('button', { name: '登录', exact: true }).click()
    await f.page.getByText(/business request failed \(500\): 账号服务维护中/).waitFor()

    f.state.errors = {}
    f.state.oauthStage = 'authorizing'
    await f.page.reload()
    await f.page.getByRole('heading', { name: '登录 iCode Teams' }).waitFor()
    assert.equal(await f.page.locator('[data-tab="internal"].active').count(), 1)
    await f.page.getByRole('button', { name: '取消本次登录', exact: true }).waitFor()
  } finally { await f.close() }
})
