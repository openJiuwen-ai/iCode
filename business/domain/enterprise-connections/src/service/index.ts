// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { prepareStorage } from './persistence.js'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { ddl, invokeEnterprise } from './store.js'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export default async function enterpriseConnections(ctx: Context, config: ServerPluginConfig) {
  if (!config.database) throw new Error('enterprise-connections requires host PluginDatabase')
  const database = config.database
  await prepareStorage(database, ddl)
  ctx.provide('enterprise-connections-server', { version, health: () => true, call(value: unknown, principal?: BusinessPrincipal, call?: CallBusinessPlugin) { return invokeEnterprise(ctx.observe, version, database, value, principal, call) } })
}
