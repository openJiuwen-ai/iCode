// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export {
  agentEnvironmentKeys,
  expandWindowsEnvironmentValues,
  parseWindowsNativeEnvironmentOutput,
  readWindowsAgentEnvironment,
  readWindowsPersistedEnvironment,
  resolveWindowsEnvironmentHelper,
  windowsNetworkEnvironmentKeys,
  type AgentEnvironmentKey,
  type WindowsAgentEnvironment,
  type WindowsNativeEnvironmentSnapshot,
  type WindowsNetworkEnvironmentKey,
  type WindowsRegEnvEntry,
  type WindowsRegValueKind,
} from '../process-environment/windows-environment.js'
export { resolveClientEnvironment } from '../process-environment/environment.js'
