// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { NotificationCenter } from '../../../client/ui/src/notifications.js'
import { isSupportedUiApi, UI_NOTIFICATION_API_VERSION } from '../../../client/ui/src/contracts/ui.js'

caseTest('Scoped host notifications retain dismissals and reject invalid content without affecting other plugins', { category: 'unit', reason: 'Pure presentation receipt and ownership contract with an in-memory Storage adapter.' }, () => {
  const saved = new Map<string, string>()
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value) } }
  const center = new NotificationCenter(storage)
  let active = true
  const alpha = center.scope('alpha', () => active)
  const beta = center.scope('beta', () => true)
  const notice = { id: 'quota', revision: 'near-limit', title: '接近额度上限', level: 'warning' as const }
  alpha.attention(notice); beta.attention(notice)
  assert.equal(center.snapshot().length, 2)
  center.dismiss(center.snapshot()[0].key, notice.revision)
  alpha.attention(notice)
  assert.deepEqual(center.snapshot().map(item => item.owner), ['beta'])
  const reloaded = new NotificationCenter(storage)
  reloaded.scope('alpha', () => true).attention(notice)
  assert.equal(reloaded.snapshot().length, 0)
  alpha.attention({ ...notice, revision: 'limit-reached', level: 'error' })
  assert.equal(center.snapshot().length, 2)
  center.dismiss(center.snapshot().find(item => item.owner === 'alpha')!.key, 'near-limit')
  assert.equal(center.snapshot().length, 2, 'late close animations cannot dismiss a newer status')
  alpha.resolveAttention('quota')
  assert.deepEqual(center.snapshot().map(item => item.owner), ['beta'])
  const emitted: string[] = []
  const unsubscribe = center.subscribeNotify(item => emitted.push(item.title))
  alpha.notify({ ...notice, id: 'saved', level: 'success' }); alpha.notify({ ...notice, id: 'saved', level: 'success' })
  assert.deepEqual(emitted, [notice.title])
  const latest = new NotificationCenter(storage)
  const repeated: string[] = []
  latest.subscribeNotify(item => repeated.push(item.title))
  latest.scope('alpha', () => true).notify({ ...notice, id: 'saved', level: 'success' })
  assert.deepEqual(repeated, [])
  active = false
  alpha.attention({ ...notice, id: 'late' }); alpha.notify({ ...notice, id: 'late' })
  assert.equal(center.snapshot().length, 1); assert.equal(emitted.length, 1)
  assert.throws(() => beta.attention({ ...notice, action: { label: '打开', href: 'javascript:alert(1)' } }), /local route/)
  assert.throws(() => beta.notify({ ...notice, title: 'x'.repeat(161) }), /content/)
  for (let index = 0; index < 7; index++) beta.attention({ ...notice, id: `quota-${index}` })
  assert.throws(() => beta.attention({ ...notice, id: 'overflow' }), /capacity/)
  center.removeOwner('beta'); assert.equal(center.snapshot().length, 0)
  let callbackActive = true
  let actions = 0
  const callbacks = center.scope('callbacks', () => callbackActive)
  const publishAction = (revision: string) => callbacks.attention({ ...notice, id: 'action', revision, action: { label: '处理', onInvoke: () => { actions++ } } })
  publishAction('1')
  const oldAction = center.snapshot()[0].action!.onInvoke!
  oldAction(); assert.equal(actions, 1)
  publishAction('2'); oldAction(); assert.equal(actions, 1, 'replaced actions cannot invoke stale callbacks')
  const current = center.snapshot()[0]
  current.action!.onInvoke!(); assert.equal(actions, 2)
  center.dismiss(current.key, current.revision)
  current.action!.onInvoke!(); assert.equal(actions, 2, 'dismissed actions are inactive')
  publishAction('3')
  const lateAction = center.snapshot()[0].action!.onInvoke!
  callbackActive = false; lateAction(); assert.equal(actions, 2, 'unmounted contexts cannot execute actions')
  center.removeOwner('callbacks'); lateAction(); assert.equal(actions, 2)
  assert.throws(() => beta.attention({ ...notice, action: { label: '冲突', href: '#home', onInvoke: () => {} } as never }), /local route or callback/)
  unsubscribe()
  assert.equal(isSupportedUiApi(UI_NOTIFICATION_API_VERSION), true)
  assert.equal(isSupportedUiApi('5'), true)
  assert.equal(isSupportedUiApi('6'), true)
  assert.equal(isSupportedUiApi('7'), true)
  assert.equal(isSupportedUiApi('8'), true)
  assert.equal(isSupportedUiApi('9'), true)
  assert.equal(isSupportedUiApi('10'), true)
  assert.throws(() => new NotificationCenter({ ...storage, getItem: () => '{}' }), /receipts/)
})
