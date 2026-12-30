// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NativeHookRequest, NativeHookCapabilities } from '../../contract.js'
import { readCodeHooks } from './code-hooks.js'
import { checkedDirectory } from '@icode-teams/plugin-sdk/node/configuration-files'

export const piHookCapabilities: NativeHookCapabilities = {tool:'pi',scope:'user',events:[],operations:{list:true,register:false,update:false,setEnabled:false,remove:false},payload:'Extension pi.on 原生事件；仅离线识别当前用户目录的字面注册，不执行扩展。',reason:'当前安装版本的 Extension 命令桥尚未验证，不自动写入或加载用户扩展。'}
export async function piNativeHooks(request: NativeHookRequest) {
  const target = request.target
  if (target.tool !== 'pi') throw new Error('Pi Hooks require the Pi installation binding')
  const capabilities = piHookCapabilities
  if (request.action === 'hooks.capabilities') return {capabilities}
  if (request.action !== 'hooks.list') throw new Error(capabilities.reason)
  await checkedDirectory(target.configRoot)
  return {capabilities, native: await readCodeHooks(target.configRoot,['extensions'],'pi'), registrations: []}
}
