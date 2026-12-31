// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AgentUiInstance } from '../../../contracts/ui-contract.js'

const labels: Record<string,string> = {
  healthy:'可用',ready:'可用',critical:'异常',error:'异常',failed:'失败',unavailable:'不可用',
  'not-installed':'未安装',missing:'未找到',checking:'检测中',unverified:'版本未验证',
  'external-app':'外部应用',detached:'未接入',
}
export const instanceName = (instance: Pick<AgentUiInstance,'name'|'version'>) => instance.version && !instance.name.includes(instance.version) ? `${instance.name} ${instance.version}` : instance.name
export const instanceState = (state: string) => labels[state.toLowerCase()] ?? state
export function instanceTone(state: string): 'success'|'danger'|'warning'|'neutral' {
  state=state.toLowerCase()
  if(['healthy','ready','可用'].includes(state))return 'success'
  if(['critical','error','failed','unavailable','读取失败','不可用','异常'].includes(state))return 'danger'
  if(['unverified','checking','版本未验证','待确认'].includes(state))return 'warning'
  return 'neutral'
}
