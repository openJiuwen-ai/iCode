// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'

const avatarBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

caseTest('the account page shows the sidebar-matching default avatar and switches to an uploaded one through the JSON channel', { category: 'unit', reason: 'Real browser exercises the account avatar UI: default letter circle, compressed upload command, display refresh and the local sidebar cache against a controlled backend.', timeout: 60_000 }, async () => {
  let uploaded = false
  const uploads: Array<{ bytesBase64: string; contentType: string }> = []
  const identity = { contractVersion: 1, subject: 'fixture-user-id', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const source = await build({ stdin: { contents: `import { mount } from './business/foundation/account-access/src/client/ui/index.ts'; import { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.ts'; mount(document.querySelector('main'), { observation: browserObservation, state: { async request() {}, read() { return { status: 'ready', value: { identity: ${JSON.stringify(identity)}, identityRevision: '1' } } } }, signal: new AbortController().signal, setDirty() {}, reportError() {}, contributionId: 'fixture', preview: false })`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.setHeader('content-type', 'text/javascript'); response.end(source.outputFiles[0]!.text); return }
    if (request.url === '/api/bundles/account-access/call' || request.url === '/api/bundles/account-access/call-bound') {
      let text = ''
      for await (const chunk of request) text += chunk
      const command = JSON.parse(text) as { action: string; bytesBase64?: string; contentType?: string }
      response.setHeader('content-type', 'application/json')
      if (command.action === 'request-identity') { response.end(JSON.stringify({ result: identity })); return }
      if (command.action === 'status') { response.end(JSON.stringify({ result: { account: { username: 'fixture-user', userId: identity.subject } } })); return }
      if (command.action === 'login-methods') { response.end(JSON.stringify({ result: [{ id: 'local', kind: 'local', name: '账号密码登录' }] })); return }
      assert.equal(request.url, '/api/bundles/account-access/call-bound')
      assert.deepEqual(JSON.parse(String(request.headers['x-icode-expected-identity'])), identity)
      if (command.action === 'avatar-upload') {
        uploads.push({ bytesBase64: command.bytesBase64 ?? '', contentType: command.contentType ?? '' })
        uploaded = true
        response.end(JSON.stringify({ result: { ok: true, avatar: { digest: 'a'.repeat(64), contentType: 'image/png', size: 70, updatedAt: '2026-10-09T00:00:00.000Z' } } })); return
      }
      if (command.action === 'avatar-image') {
        response.end(JSON.stringify({ result: uploaded ? { contentType: 'image/png', bytesBase64: avatarBytes.toString('base64') } : null })); return
      }
      if (command.action === 'profile-get') {
        response.end(JSON.stringify({ result: { userId: 'fixture-user-id', username: 'fixture-user' } })); return
      }
      response.writeHead(400).end('{"error":"unexpected action"}'); return
    }
    response.setHeader('content-type', 'text/html'); response.end('<main></main><script type="module" src="/app.js"></script>')
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage()
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    await page.goto(origin)
    await page.locator('[data-account-status]').waitFor()
    await assertLocatorText(page.locator('[data-account-status]'), '已登录')
    const avatar = page.locator('[data-avatar]')
    const letter = page.locator('[data-avatar-letter]')
    await letter.waitFor()
    await assertLocatorText(letter, 'F', 'the default avatar is the nickname-initial circle the sidebar also shows')
    assert.ok(await avatar.isHidden(), 'the uploaded-image element stays hidden before any upload')

    await page.locator('[data-avatar-file]').setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: avatarBytes })
    await page.getByText('头像已更新。').waitFor()
    assert.equal(uploads.length, 1, 'exactly one upload command was sent')
    assert.equal(uploads[0]!.contentType, 'image/png')
    const encoded = Buffer.from(uploads[0]!.bytesBase64, 'base64')
    assert.ok(encoded.subarray(0, 8).equals(avatarBytes.subarray(0, 8)), 'the upload carries canvas-reencoded PNG bytes')
    assert.ok(encoded.length <= 52_428, 'the upload stays inside the account JSON channel bound')
    assert.match(await avatar.getAttribute('src') ?? '', /^data:image\/png;base64,/, 'the displayed avatar switches to the uploaded image')
    assert.ok(await avatar.isVisible(), 'the uploaded avatar renders inside its visible 64px box')
    assert.ok(await letter.isHidden(), 'the letter circle yields to the uploaded image')
    assert.match(await page.evaluate(() => localStorage.getItem('teams.account.profile') ?? '') ?? '', /"avatarDataUrl":"data:image\/png;base64,/, 'the uploaded avatar is cached into the local profile that feeds the sidebar')

    const photo = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 256; canvas.height = 256
      const context = canvas.getContext('2d')!
      const noise = context.createImageData(256, 256)
      for (let index = 0; index < noise.data.length; index += 4) {
        noise.data[index] = Math.floor(Math.random() * 256); noise.data[index + 1] = Math.floor(Math.random() * 256); noise.data[index + 2] = Math.floor(Math.random() * 256); noise.data[index + 3] = 255
      }
      context.putImageData(noise, 0, 0)
      return canvas.toDataURL('image/png')
    })
    await page.locator('[data-avatar-file]').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from(photo.slice(photo.indexOf(',') + 1), 'base64') })
    await page.getByText('头像已更新。').waitFor({ timeout: 10_000 })
    assert.equal(uploads.length, 2)
    assert.equal(uploads[1]!.contentType, 'image/jpeg', 'an incompressible photograph falls through to JPEG encoding')
    assert.ok(Buffer.from(uploads[1]!.bytesBase64, 'base64').length <= 39_000, 'the JPEG candidate stays inside the binary budget')
    assert.match(await avatar.getAttribute('src') ?? '', /^data:image\/jpeg;base64,/, 'the displayed avatar switches to the JPEG image')
    assert.match(await page.evaluate(() => localStorage.getItem('teams.account.profile') ?? '') ?? '', /"avatarDataUrl":"data:image\/jpeg;base64,/, 'the sidebar cache follows the JPEG avatar')

    await page.locator('[data-avatar-file]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') })
    await page.getByText('仅支持 png、jpeg、gif 或 webp 图片。').waitFor()
    assert.equal(uploads.length, 2, 'a non-image pick never reaches the backend')
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
