// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { launchTestBrowser } from '../../../testing/browser.js'
import { caseTest } from '../../../testing/flow-test.js'
import { checkedTestUsersConfig } from '../../../development/local-test-users/contract.js'
import { packLocalTestUsers } from '../../../development/local-test-users/pack.js'
import { importFixtureModule } from '../../../testing/fixture-module.js'

caseTest('local test-user helper requires a loopback source instance and keeps authentication failures visible', { category: 'unit', reason: 'Exercises the source-only helper artifact and browser controls with explicit account HTTP responses; it does not replace production account authentication or authorization tests.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'teams-test-users-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'local test-user cleanup failed')
  })
  const config = { businessUrl: 'http://127.0.0.1:52840', users: [{ username: 'fixture-owner', password: 'fixture-owner-password', label: '发起人' }, { username: 'fixture-member', password: 'fixture-member-password', label: '成员' }] }
  for (const businessUrl of ['https://service.example.com', 'http://127.0.0.1:52840/private', 'http://secret@127.0.0.1:52840']) assert.throws(() => checkedTestUsersConfig({ ...config, businessUrl }))
  const configFile = join(root, 'users.json'); await writeFile(configFile, JSON.stringify(config))
  const artifact = await packLocalTestUsers('1.2.0-dev.fixture', join(root, 'artifact.json'), configFile)
  await writeFile(join(root, 'business.mjs'), artifact.files['business.js'])
  const business = await importFixtureModule(pathToFileURL(join(root, 'business.mjs')).href)
  const services: Record<string, { call(input: unknown): Promise<unknown> }> = {}
  const ctx = { provide(id: string, service: { call(input: unknown): Promise<unknown> }) { services[id] = service } }
  for (const profile of ['prod', 'test', undefined]) assert.throws(() => business.default(ctx, { launcher: { profile }, businessUrl: config.businessUrl }))
  assert.throws(() => business.default(ctx, { launcher: { profile: 'source' }, businessUrl: 'http://127.0.0.1:52841' }))
  business.default(ctx, { launcher: { profile: 'source' }, businessUrl: config.businessUrl }); assert.deepEqual(await services['local-test-users'].call({ action: 'status' }), { available: true })
  let current = 'fixture-owner', rejected = true, loads = 0
  const logins: string[] = []
  const server = createServer((request, response) => {
    if (request.url === '/ui.js') { response.setHeader('content-type', 'text/javascript'); response.end(artifact.files['ui.js']); return }
    if (request.url?.startsWith('/api/bundles/')) {
      let raw = ''; request.on('data', chunk => { raw += chunk }); request.on('end', () => {
        const input = JSON.parse(raw)
        response.setHeader('content-type', 'application/json')
        if (request.url === '/api/bundles/local-test-users/call') { response.end(JSON.stringify({ result: { available: true } })); return }
        assert.equal(request.url, '/api/bundles/account-access/call')
        if (input.action === 'login') {
          logins.push(input.username)
          if (rejected) { response.statusCode = 401; response.end(JSON.stringify({ error: 'fixture login rejected' })); return }
          assert.equal(input.password, config.users.find(user => user.username === input.username)?.password); current = input.username
        } else assert.equal(input.action, 'status')
        response.end(JSON.stringify({ result: { account: { username: current } } }))
      }); return
    }
    loads++; response.setHeader('content-type', 'text/html'); response.end(`<main></main><script type="module">import {mount} from '/ui.js'; mount(document.querySelector('main'), {signal:new AbortController().signal,observation:{tracedJson:async(_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}}});</script>`)
  }).listen(0, '127.0.0.1'); await once(server, 'listening'); cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const browser = await launchTestBrowser(); cleanups.push(() => browser.close()); const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  await page.getByText('当前用户', { exact: true }).waitFor()
  await page.getByRole('button', { name: '切换到 fixture-member', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: 'fixture login rejected' }).waitFor(); assert.equal(current, 'fixture-owner'); const before = loads
  rejected = false
  await page.getByRole('button', { name: '切换到 fixture-member', exact: true }).click()
  await page.getByRole('button', { name: '切换到 fixture-owner', exact: true }).waitFor()
  assert.equal(current, 'fixture-member'); assert.ok(loads > before); assert.deepEqual(logins, ['fixture-member', 'fixture-member'])
  assert.equal(await page.getByRole('alert').count(), 0)
})
