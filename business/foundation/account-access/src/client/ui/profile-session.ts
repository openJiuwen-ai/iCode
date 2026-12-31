// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import { accountBoundUiCall, accountIdentityState, accountRequestIdentityChanged, checkedAccountRequestIdentity, type AccountCommand, type AccountProfile, type AccountRequestIdentity } from '../../contract.js'

export interface ProfileOwner {
  username: string
  identity: AccountRequestIdentity
}

export class ProfileIdentityError extends Error {
  constructor(cause?: unknown) {
    super('账号身份校验失败，请重新加载页面。', { cause })
  }
}

type ProfileCommand = Extract<AccountCommand, { action: `profile-${string}` }>
type AvatarCommand = { action: 'avatar-image' } | Extract<AccountCommand, { action: 'avatar-upload' }>

export function sameIdentity(current: AccountRequestIdentity | null | undefined, expected: AccountRequestIdentity): boolean {
  return current?.contractVersion === expected.contractVersion && current.subject === expected.subject && current.serviceBindingId === expected.serviceBindingId
}

export async function bindProfile(context: UiMountContext, account: { userId: string; username: string }, call: (input: { action: 'request-identity' }, signal: AbortSignal) => Promise<unknown>, signal = context.signal) {
  const observation = context.observation
  if (!observation) throw new Error('账号页面需要宿主观测能力')
  const state = requireUiState(context)
  await state.request(accountIdentityState, { type: 'refresh' }, signal)
  const snapshot = state.read(accountIdentityState)
  if (snapshot.status !== 'ready' || !snapshot.value.identity || snapshot.value.identity.subject !== account.userId) throw new ProfileIdentityError()
  const identity = checkedAccountRequestIdentity(snapshot.value.identity)
  const owner: ProfileOwner = { username: account.username, identity }
  const checkPage = () => {
    signal.throwIfAborted()
    const current = state.read(accountIdentityState)
    if (current.status !== 'ready' || current.value.identityRevision !== snapshot.value.identityRevision || !sameIdentity(current.value.identity, identity)) throw new ProfileIdentityError()
  }
  const verify = async () => {
    checkPage()
    let current: AccountRequestIdentity
    try {
      const timeout = AbortSignal.timeout(10_000)
      current = checkedAccountRequestIdentity(await call({ action: 'request-identity' }, AbortSignal.any([signal, timeout])))
    } catch (cause) {
      signal.throwIfAborted()
      throw new ProfileIdentityError(cause)
    }
    checkPage()
    if (!sameIdentity(current, identity)) throw new ProfileIdentityError()
  }
  const request = async (command: ProfileCommand | AvatarCommand) => {
    checkPage()
    let result: unknown
    try {
      result = await accountBoundUiCall(observation, identity, 'account-access', command, signal)
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes(accountRequestIdentityChanged)) throw new ProfileIdentityError(cause)
      await verify()
      throw cause
    }
    await verify()
    return result
  }
  return {
    owner, verify,
    avatar: (command: AvatarCommand) => request(command),
    async profile(command: ProfileCommand): Promise<AccountProfile> {
      const profile = await request(command) as AccountProfile
      if (profile?.userId !== identity.subject || profile.username !== account.username) throw new ProfileIdentityError()
      return profile
    },
  }
}

export type ProfileSession = Awaited<ReturnType<typeof bindProfile>>
