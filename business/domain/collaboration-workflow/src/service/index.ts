// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowSchema } from './database.js'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, PluginCaller, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { ddl, invokeWorkflow } from './store.js'
export { ddl, dispatch } from './store.js'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export default async function collaborationWorkflow(ctx: Context, config: ServerPluginConfig) {
  const database = config.database
  if (!database) throw new Error('collaboration-workflow requires host PluginDatabase')
  for (const statement of workflowSchema(database,ddl)) await database.query(statement)
  ctx.provide('collaboration-workflow-server', {
    version, health: () => true,
    call(value: unknown, principal?: BusinessPrincipal, call?: CallBusinessPlugin, caller?: PluginCaller) {
      return invokeWorkflow(ctx.observe, version, database, value, principal, call, caller)
    },
  })
}
