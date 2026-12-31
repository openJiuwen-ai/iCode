// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SlotContribution } from '../../../framework/client/ui/src/contracts/slot-contribution.js'

export interface TestUser { username: string; password: string; label: string }
export interface TestUsersConfig { businessUrl: string; users: TestUser[] }
export const componentId = 'local-test-users'
export const contributions: SlotContribution[] = [{ id: 'switch-user', slot: 'page', title: '切换测试账号', icon: 'members', groupId: 'personal', order: 90 }]

export function checkedTestUsersConfig(value: unknown): TestUsersConfig {
  const config = value as TestUsersConfig
  if (!config || typeof config.businessUrl !== 'string' || !Array.isArray(config.users) || !config.users.length || config.users.length > 10) throw new Error('Invalid local test-user configuration')
  const url = new URL(config.businessUrl)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Test users require an explicit loopback development Service')
  if (config.users.some(user => !user || typeof user.username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(user.username) || typeof user.password !== 'string' || user.password.length < 8 || user.password.length > 128 || typeof user.label !== 'string' || !user.label.trim()) || new Set(config.users.map(user => user.username)).size !== config.users.length) throw new Error('Invalid local test users')
  return { businessUrl: url.origin, users: config.users.map(({ username, password, label }) => ({ username, password, label })) }
}
