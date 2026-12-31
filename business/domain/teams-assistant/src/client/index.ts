// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export default function teamsAssistant(ctx: Context) {
  ctx.provide('teams-assistant', { version, health: () => true, call() { throw new Error('Teams 助手仅提供 UI 编排，请使用业务 Owner 的公开动作') } })
}
