// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { authorizeTeam } from '../../../domain/collaboration-workflow/src/service/authorization.js'
caseTest('template writes trust only a valid current can-write grant and never fall back to role visibility', { category: 'unit', reason: 'Exercises the exact permission seam, including malformed provider responses and a still-visible owner whose official authority was revoked.' }, async () => {
  const commands: unknown[] = []
  let response: unknown = { revision: 1, allowed: false, role: 'owner', capabilities: [], reason: 'not-an-admin' }
  const peer: CallBusinessPlugin = async (id, input) => { assert.equal(id, 'team-groups-server'); commands.push(input); return response }
  await assert.rejects(authorizeTeam(peer, 'team', true), e => (e as { status: number }).status === 403)
  assert.deepEqual(commands, [{ action: 'can-write', groupId: 'team' }])
  for (const invalid of [{ revision: 1, role: 'owner', capabilities: [] }, { revision: 1, allowed: true, role: 'member', capabilities: [] }, { revision: '1', allowed: true, role: 'owner', capabilities: [] }]) {
    response = invalid
    await assert.rejects(authorizeTeam(peer, 'team', true), /invalid team write authorization response/)
  }
  response = { revision: 2, allowed: true, role: 'admin', capabilities: [] }
  await authorizeTeam(peer, 'team', true)
  response = { revision: 3, groups: [{ id: 'team', name: 'Team', myRole: 'member', capabilities: [] }] }
  await authorizeTeam(peer, 'team', false)
  assert.deepEqual(commands.at(-1), { action: 'visible-groups' })
})
