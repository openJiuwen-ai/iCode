// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedSessionInvocation } from '../../../domain/agent-adapter-icode/src/client/session-invocation.js'
import { isConfigurationInvocation, type BusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'

export function measurementInvocation(basis: BusinessInvocationContext, native: { sessionId: string; cwd: string; entry: string; cli: string }) {
  const context: BusinessInvocationContext = { ...basis, source: { sessionId: native.sessionId, cwd: native.cwd, owner: { adapterId: 'chrys', instanceId: native.entry, environment: 'local' } } }
  return checkedSessionInvocation({ ICODE_TEAMS_CLI: native.cli, ICODE_TEAMS_WORK_CONTEXT: isConfigurationInvocation(context) ? '' : JSON.stringify(context.locator), ICODE_TEAMS_CONTEXT_PACKAGE: isConfigurationInvocation(context) ? JSON.stringify(context.locator) : '', ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(context) })
}
