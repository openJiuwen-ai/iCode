// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { loadingResult, type ConfigurationChange } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'

const MINIMUM_VERIFIED_VERSIONS: Readonly<Record<string, string>> = {
  icode: '0.29.2',
  opencode: '2.0.9',
  pi: '0.85.1',
  'claude-code': '1.0.0',
  agy: '1.5.16',
}

export function configurationLoadPolicy(change: ConfigurationChange): ConfigurationChange {
  const { tool, version } = change.target
  const min = MINIMUM_VERIFIED_VERSIONS[tool]
  if (min && semverAtLeast(version, min)) {
    if (tool === 'icode') return loadingResult(change, 'pending', '配置管理连接已回读；需新启动执行会话读取。已有执行会话与显式参数保留')
    if (tool === 'opencode') return loadingResult(change, 'pending', '需原生运行进程重新加载或下次启动读取；不会自动停止正在执行的任务')
    if (tool === 'pi') {
      if (change.category === 'model' && change.path?.replaceAll('\\', '/').endsWith('/models.json')) return loadingResult(change, 'pending', 'Provider 定义已保存；需原生会话重新加载或下次启动读取，当前模型选择保留')
      if (change.category === 'model') return loadingResult(change, 'pending', '默认模型供新会话读取；当前会话的显式模型与推理参数保留')
      return loadingResult(change, 'pending', 'Skill 配置需原生会话重新加载或下次启动读取；发现清单不作为会话加载证据')
    }
    if (tool === 'claude-code') return loadingResult(change, 'pending', '配置已保存；新启动的 Claude Code 会话将读取最新配置，已有会话保持原配置')
    if (tool === 'agy') return loadingResult(change, 'pending', '新启动的 Antigravity CLI 会话将读取最新配置，已有会话保持原配置')
  }
  return loadingResult(change, 'unconfirmed', '此类别或版本的运行会话刷新能力未验证；保存已回读')
}
