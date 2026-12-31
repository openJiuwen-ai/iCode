// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { UpdateNotifications } from '../../../client/ui/src/client-management/components/update-notifications.js'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'
caseTest('update notification polling keeps visible actions usable while replaced and dismissed actions stay inactive', { category: 'harness', reason: 'Mounts the real React update notices and notification center in Chromium, retaining the callback a visible button owns across polling renders.' }, async () => {
  assert.equal(typeof UpdateNotifications, 'function')
  const props: Omit<Parameters<typeof UpdateNotifications>[0], 'onApply'> = {
    updates: { planId: 'a'.repeat(64), requiresConfirmation: true, items: [{ componentId: 'client-core', version: '3.0.0', phase: 'ready' }] },
    applying: false, error: '', refreshRequired: false, diagnostics: false,
  }
  const result = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import React, { act } from 'react';
    import { createRoot } from 'react-dom/client';
    import { UpdateNotifications } from './framework/client/ui/src/client-management/components/update-notifications.tsx';
    import { clientNotifications } from './framework/client/ui/src/notifications.ts';
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.getElementById('root'));
    window.calls = [];
    window.retries = [];
    window.notifies = [];
    window.center = clientNotifications();
    window.center.subscribeNotify(notice => window.notifies.push(notice));
    window.paint = async (planId, label, phase, execution, extra = {}) => {
      const props = ${JSON.stringify(props)};
      props.updates.planId = planId;
      if (extra.error !== undefined) props.error = extra.error;
      if (phase) {
        props.updates.requiresConfirmation = false;
        props.updates.restartTarget = { id: planId, phase, ...(extra.retryable ? { retryable: true } : {}), ...(extra.targetError ? { error: extra.targetError } : {}) };
      }
      if (execution !== undefined) {
        props.updates.requiresConfirmation = false;
        props.updates.execution = execution;
      }
      await act(async () => root.render(React.createElement(UpdateNotifications, {
        ...props,
        onApply: async () => { window.calls.push(label); },
        ...(extra.withRetry ? { onRetry: async () => { window.retries.push(label); } } : {}),
      })));
    };
  ` }, bundle: true, platform: 'browser', format: 'iife', write: false, define: { 'process.env.NODE_ENV': '"development"' } })
  const server = createServer((request, response) => request.url === '/app.js'
    ? response.writeHead(200, { 'content-type': 'text/javascript' }).end(result.outputFiles[0].contents)
    : response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div><script src="/app.js"></script>'))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    browser = await launchTestBrowser()
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await page.evaluate(async () => {
      const w = window as any
      await w.paint('a'.repeat(64), 'first')
      w.retained = w.center.snapshot()[0].action.onInvoke
      await w.retained()
      await w.paint('a'.repeat(64), 'latest')
      await w.retained()
    })
    assert.deepEqual(await page.evaluate(() => (window as any).calls), ['first', 'latest'], 'the visible action survives a same-plan poll and uses the latest committed callback')
    await page.evaluate(async () => {
      const w = window as any
      await w.paint('b'.repeat(64), 'replacement')
      await w.retained()
      w.current = w.center.snapshot()[0]
      await w.current.action.onInvoke()
      w.center.dismiss(w.current.key, w.current.revision)
      await w.current.action.onInvoke()
    })
    assert.deepEqual(await page.evaluate(() => (window as any).calls), ['first', 'latest', 'replacement'], 'replaced and dismissed actions remain inactive')
    await page.evaluate(async () => {
      const w = window as any
      await w.paint('c'.repeat(64), 'prepared', 'prepared')
      w.prepared = w.center.snapshot().find((item: { title: string }) => item.title === '更新已准备，待重启')
    })
    assert.equal(await page.evaluate(() => (window as any).prepared.action.label), '重启并更新')
    assert.equal(await page.evaluate(() => (window as any).center.snapshot().some((item: any) => item.title === '客户端更新完成')), false, 'download preparation cannot announce installed success')
    await page.evaluate(async () => {
      const w = window as any
      await w.paint('d'.repeat(64), 'new-download', 'downloading')
      await w.prepared.action.onInvoke()
    })
    assert.deepEqual(await page.evaluate(() => (window as any).calls), ['first', 'latest', 'replacement'], 'a newer unfinished download immediately invalidates the old restart action')
    assert.equal(await page.evaluate(() => (window as any).center.snapshot().some((item: any) => item.title === '更新已准备，待重启')), false)
    await page.evaluate(async () => {
      const w = window as any
      await w.paint('e'.repeat(64), 'zero-completed', undefined, { planId: 'e'.repeat(64), status: 'completed', items: [] })
    })
    assert.equal(await page.evaluate(() => (window as any).notifies.some((item: any) => item.title === '客户端更新完成')), false, 'completed plan with 0 items must not emit a 0-item success toast')
    await page.evaluate(async () => {
      const w = window as any
      await w.paint('f'.repeat(64), 'one-completed', undefined, { planId: 'f'.repeat(64), status: 'completed', items: [{ componentId: 'client-core', version: '3.0.1', phase: 'completed' }] })
    })
    assert.equal(await page.evaluate(() => (window as any).notifies.some((item: any) => item.title === '客户端更新完成' && item.message.includes('1 项组件已完成更新'))), true, 'completed plan with updated items still announces success')
    await page.evaluate(async () => {
      const w = window as any
      await w.paint('1'.repeat(64), 'failed-retry', 'failed', undefined, { retryable: true, withRetry: true, error: '升级失败，已自动恢复上一版本。' })
      w.failedNotice = w.center.snapshot().find((item: any) => item.id === 'current-update')
      await w.failedNotice.action.onInvoke()
      await w.paint('1'.repeat(64), 'failed-withdrawn', 'failed', undefined, { retryable: true, withRetry: true, error: 'original client publication was withdrawn' })
      w.withdrawnNotice = w.center.snapshot().find((item: any) => item.id === 'current-update')
      await w.paint('2'.repeat(64), 'retried-prepared', 'prepared', undefined, { withRetry: true, error: '' })
      w.afterRetryPrepared = w.center.snapshot().find((item: any) => item.id === 'current-update')
    })
    assert.equal(await page.evaluate(() => (window as any).failedNotice.action.label), '重试更新')
    assert.deepEqual(await page.evaluate(() => (window as any).retries), ['failed-retry'])
    assert.equal(await page.evaluate(() => (window as any).withdrawnNotice.message), 'original client publication was withdrawn')
    assert.equal(await page.evaluate(() => (window as any).afterRetryPrepared.action.label), '重启并更新')
    const failure = await page.evaluate(async () => {
      const w = window as any
      const error = "EPERM: operation not permitted, rename 'D:\\iCodeTeams\\state\\platform-artifacts\\client-installer\\.prepare-YITwFp' -> 'D:\\iCodeTeams\\state\\platform-artifacts\\client-installer\\04fd1bf0f2ef02cfc473103dfdeb7ab32c736bff42f03e6ba11e916516a799d1'"
      const args = ['3'.repeat(64), 'long-error', 'failed', undefined]
      const options = { retryable: true, withRetry: true, error }
      await w.paint(...args, options)
      const first = w.center.snapshot()[0]
      w.center.dismiss(first.key, first.revision)
      await w.paint(...args, options)
      const dismissed = w.center.snapshot().length === 0
      const rolledBackError = `升级失败，已自动恢复上一版本。EPERM: operation not permitted, rename 'D:\\iCodeTeams\\installation\\s\\7b44f956127e\\state\\native-artifacts\\.19b02f2e-8d83-4503-98a4-3cf727b23e88' -> 'D:\\iCodeTeams\\installation\\s\\7b44f956127e\\state\\native-artifacts\\3369aeeb3069910091d3653688c8f9aea93c6c434aa90ff6d540960ff8244f88'`
      await w.paint(...args, { ...options, error: rolledBackError })
      const rolledBack = w.center.snapshot()[0]
      await w.paint(...args, { ...options, error: error.repeat(6) })
      const changed = w.center.snapshot()[0]
      await changed.action.onInvoke()
      return {
        original: first.message === error,
        revisionBounded: first.revision.length <= 256 && rolledBack.revision.length <= 256 && changed.revision.length <= 256,
        dismissed,
        rolledBackDistinct: rolledBack.revision !== first.revision && rolledBack.message === rolledBackError,
        bounded: changed.message.length <= 1000,
        retry: w.retries.at(-1),
      }
    })
    assert.deepEqual(failure, { original: true, revisionBounded: true, dismissed: true, rolledBackDistinct: true, bounded: true, retry: 'long-error' })
  } finally {
    try { await browser?.close() }
    finally { await closeTestServer(server) }
  }
})

caseTest('desktop startup shows progress and retry in both themes and enters the workbench only after installation', {
  category: 'harness', reason: 'Bundles the independent startup browser entry and drives its actual loopback server in Chromium; native installation is represented by explicit completion barriers.',
}, async () => {
  const { serveStartupPage } = await import('../../../client/installation/src/startup-page.js')
  const result = await build({ entryPoints: ['framework/client/ui/src/startup-app.tsx'], bundle: true, platform: 'browser', format: 'esm', write: false, minify: true })
  const destination = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<h1>工作台</h1>'))
  await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(destination.address() as { port: number }).port}/`
  const browser = await launchTestBrowser()
  try {
    for (const colorScheme of ['light', 'dark'] as const) {
      let attempts = 0, failDownload!: () => void, finishInstallation!: () => void
      const download = new Promise<void>(resolve => { failDownload = resolve }), installation = new Promise<void>(resolve => { finishInstallation = resolve })
      const server = await serveStartupPage(Buffer.from(result.outputFiles[0].contents), async progress => {
        if (++attempts === 1) { progress({ phase: 'downloading' }); await download; throw new Error('下载连接中断') }
        progress({ phase: 'installing' }); await installation; return url
      })
      const page = await browser.newPage({ colorScheme })
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      try {
        server.start(); await page.goto(server.url)
        await page.getByText('正在下载更新', { exact: true }).waitFor()
        assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme)
        failDownload(); await page.getByText('下载连接中断', { exact: true }).waitFor()
        await page.getByRole('button', { name: '重试', exact: true }).click()
        await page.getByText('正在安装更新', { exact: true }).waitFor()
        assert.equal(page.url(), server.url + '/')
        finishInstallation(); await page.waitForURL(url)
        await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
        assert.equal(attempts, 2); assert.deepEqual(errors, [])
        await server.closed
      } finally { failDownload(); finishInstallation(); await page.close(); await server.close() }
    }
  } finally { await browser.close(); await closeTestServer(destination) }
})
