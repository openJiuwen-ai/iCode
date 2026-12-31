// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientPluginCaller } from '@icode-teams/plugin-sdk/host'
import { checkWorkInvocationAuthority, checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { ChrysInstallation } from './discovery.js'
import { bindSessionInvocation, checkedSessionInvocation } from './session-invocation.js'
import { savedSessionDirectory } from './saved-session-configuration.js'

export async function adoptOriginalInvocation(dataDir: string, installation: ChrysInstallation, command: Record<string, unknown>, caller: ClientPluginCaller | undefined, currentIdentity: () => Promise<unknown>) {
  if (caller?.componentId !== 'agent-execution') throw new Error('Invocation adoption requires the execution source owner')
  if (Object.keys(command).sort().join(',') !== 'action,invocation,native' || command.action !== 'work.invocation.adopt') throw new Error('Invalid original invocation adoption')
  const native = command.native as { sessionId?: unknown; cwd?: unknown } | undefined, invocation = checkedSessionInvocation(command.invocation)
  if (!native || Object.keys(native).sort().join(',') !== 'cwd,sessionId' || typeof native.sessionId !== 'string' || typeof native.cwd !== 'string') throw new Error('Invalid original native identity')
  const context = checkedWorkInvocationContext(invocation.ICODE_TEAMS_INVOCATION_CONTEXT)
  checkWorkInvocationAuthority(context, await currentIdentity())
  const saved = await savedSessionDirectory(installation, native.sessionId)
  if (saved.cwd !== native.cwd) throw new Error('Original native directory differs; no invocation was adopted')
  checkWorkInvocationAuthority(context, await currentIdentity())
  await bindSessionInvocation(dataDir, installation, { sessionId: native.sessionId, cwd: native.cwd }, invocation, true)
  return { status: 'adopted', sessionId: native.sessionId, cwd: native.cwd, locator: context.locator }
}
