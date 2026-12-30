// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const accountGroupsOperations = [
  { componentId: 'account-access-server', name: 'accounts.login' },
  { componentId: 'team-groups-server', name: 'groups.list' },
] as const

export async function probeAccountGroups(
  call: (component: string, body: unknown, expected: { componentId: string; name: string }) => Promise<unknown>,
  credentials: { username: string; password: string },
): Promise<string> {
  const loggedIn = await call('account-access', { action: 'login', username: credentials.username, password: credentials.password }, accountGroupsOperations[0]) as { account?: { username: string }; device?: { nodeId: string; bound: boolean } }
  if (loggedIn.account?.username !== credentials.username || !loggedIn.device?.bound || !loggedIn.device.nodeId) throw new Error('main login did not bind the independent device')
  if (!Array.isArray(await call('team-groups', { action: 'list' }, accountGroupsOperations[1]))) throw new Error('main group query returned an invalid business result')
  return loggedIn.device.nodeId
}
