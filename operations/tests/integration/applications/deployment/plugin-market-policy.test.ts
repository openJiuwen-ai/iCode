// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import type { GroupManagementSnapshot } from '../../../../../business/foundation/team-groups/src/contract.js'
import { canAcquirePlugin, checkedPluginPackageName, pluginPublisherLimit, requirePluginPublication } from '../../../../applications/src/plugin-market-policy.js'

const author = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'
const groupId = '33333333-3333-4333-8333-333333333333'
const userPackage = `@teams-user-${author}/example`
const groupPackage = `@teams-group-${groupId}/example`
const groups: GroupManagementSnapshot = {
  revision: 1,
  groups: [{ id: groupId, ownerUserId: author, name: 'Example', createdAt: new Date(0).toISOString() }],
  members: [{ groupId, userId: other, role: 'member' as const, createdAt: new Date(0).toISOString() }],
}

caseTest('published npm scopes bind server-verified owner and exact compressed package limits', {
  category: 'unit', reason: 'Ownership and quota decisions are pure policy over server-verified account and group facts.',
}, () => {
  assert.deepEqual(checkedPluginPackageName(userPackage), { kind: 'user', ownerId: author })
  assert.throws(() => checkedPluginPackageName('@icode-teams/example'), /user or group scope/)
  assert.equal(pluginPublisherLimit(other, groups), 52_428_800)
  assert.equal(pluginPublisherLimit(author, groups), 209_715_200)
  requirePluginPublication(`@teams-user-${other}/example`, other, groups, 52_428_800)
  assert.throws(() => requirePluginPublication(`@teams-user-${other}/example`, other, groups, 52_428_801), /52428801 bytes exceeds allowed 52428800 bytes/)
  requirePluginPublication(userPackage, author, groups, 209_715_200)
  requirePluginPublication(groupPackage, author, groups, 209_715_200)
  assert.throws(() => requirePluginPublication(groupPackage, other, groups, 1), /does not own/)
  assert.throws(() => requirePluginPublication(userPackage, other, groups, 1), /does not own/)
  assert.throws(() => requirePluginPublication(userPackage, author, groups, 209_715_201), /exceeds allowed/)
  assert.throws(() => requirePluginPublication(userPackage, author, groups, 1, { ordinary: 1, groupAdministrator: 0 }), /invalid plugin package limits/)
})

caseTest('unset market audience is not public and group access follows membership without local revocation', {
  category: 'unit', reason: 'Visibility and acquisition share the same explicit audience predicate.',
}, () => {
  assert.equal(canAcquirePlugin(undefined, other, groups), false)
  assert.equal(canAcquirePlugin({ audience: 'all' }, other, groups), true)
  assert.equal(canAcquirePlugin({ audience: 'group', groupId }, other, groups), true)
  assert.equal(canAcquirePlugin({ audience: 'group', groupId }, author, groups), true)
  assert.equal(canAcquirePlugin({ audience: 'group', groupId }, '44444444-4444-4444-8444-444444444444', groups), false)
  assert.equal(canAcquirePlugin({ audience: 'group', groupId }, other, { revision: 1, groups: [], members: groups.members }), false)
})
