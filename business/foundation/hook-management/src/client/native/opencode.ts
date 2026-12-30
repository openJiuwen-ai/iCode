// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NativeHookRequest, NativeHookCapabilities } from '../../contract.js'
import { readCodeHooks } from './code-hooks.js'
import { checkedDirectory } from '@icode-teams/plugin-sdk/node/configuration-files'

export const openCodeHookCapabilities: NativeHookCapabilities = {tool:'opencode',scope:'user',events:[],operations:{list:true,register:false,update:false,setEnabled:false,remove:false},payload:'Plugin 中的原生代码回调；清单是离线静态线索，不代表完整加载。',reason:'2.0.9 的已核实 v2 API 仅提供配置 transform 等注册点；运行事件命令桥与 v1 兼容加载未验证，暂不自动生成 Plugin。'}
export async function openCodeNativeHooks(request: NativeHookRequest) {
  const target = request.target
  if (target.tool !== 'opencode') throw new Error('OpenCode Hooks require the OpenCode installation binding')
  const capabilities = openCodeHookCapabilities
  if (request.action === 'hooks.capabilities') return {capabilities}
  if (request.action !== 'hooks.list') throw new Error(capabilities.reason)
  await checkedDirectory(target.configRoot)
  return {capabilities, native: await readCodeHooks(target.configRoot,['plugin','plugins'],'opencode'), registrations: []}
}
