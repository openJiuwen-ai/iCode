// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { isVerifiedCodexVersion } from './verified-version.js'

export const codexEngine = (item: CodexInstallation) => item.kind==='app'?item.engine:item.kind==='cli'&&item.version?{entry:item.entry,target:item.target,version:item.version}:undefined
export const codexCanConfigure = (item: CodexInstallation) => ['ready','needs-auth','external-app'].includes(item.status) && !!item.configRoot && !!codexEngine(item)
export const codexCanWrite = (item: CodexInstallation) => codexCanConfigure(item) && isVerifiedCodexVersion(codexEngine(item)?.version)
