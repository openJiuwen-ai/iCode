// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedTaskConfigurationEffective } from '../../contracts/task-configuration.js'
import { ConfigurationSessions, type ConfigurationSessionDefinition } from '@icode-teams/internal-collab-ui/configuration-session'
import type { ConfigurationInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { taskConfigurationCli } from './task-configuration-cli.js'

const object = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('任务配置响应无效'); return value as Record<string, unknown> }
export function taskConfigurationAssistant(config: ClientPluginConfig) {
  const forward = async (command: unknown, call: CallClientPlugin) => {
    const expectedIdentity = await call('account-access', { action: 'request-identity' })
    return call('account-access', { action: 'invoke-bound', componentId: 'team-collaboration-server', expectedIdentity, input: command })
  }
  const authorize = async (target: Readonly<Record<string, unknown>>, call: CallClientPlugin): Promise<ConfigurationSessionDefinition> => {
    if (target.scene !== 'project-task-configuration' || Object.keys(target).sort().join(',') !== 'projectId,scene,teamId') throw new Error('任务模板归属项目，请从当前项目配置进入。')
    const result=object(await forward(checkedTaskConfigurationEffective({contractVersion:1,action:'task.configuration.effective',projectId:target.projectId}),call))
    if(result.projectId!==target.projectId||result.teamId!==target.teamId||typeof object(result.permissions).manage!=='boolean')throw new Error('项目模板配置权限无效')
    const canModify=object(result.permissions).manage===true
    return {title:'项目任务模板',context:{target,read:{componentId:'team-collaboration',commandId:'task-configuration-read',values:{kind:'task.configuration.effective',input:JSON.stringify({projectId:target.projectId})}}},summary:'本次聚焦当前项目模板和默认项。直接管理项目模板；新任务固定所选修订，已有任务及其历史流程保持不变。',canView:true,canLaunch:true,canModify,capability:{contractVersion:1,capability:'team-collaboration.task-configuration',guidance:{skill:'teams-configuration',topics:['task-configuration']},commands:[
      {componentId:'team-collaboration',commandId:'task-configuration-read',actions:['task.configuration.effective','task.configuration.application.get'],bindInvocation:true},
      {componentId:'team-collaboration',commandId:'task-configuration-write',actions:['task.configuration.project.adopt'],bindInvocation:true},
      ...['project-list','project-read','project-publish','project-delete','project-set-default','validate','layout'].map(commandId=>({componentId:'collaboration-workflow',commandId})),
    ]}}
  }

  const sessions = new ConfigurationSessions('team-collaboration', config, authorize, taskConfigurationCli)
  return { sessions, async check(_command: unknown, invocation: ConfigurationInvocationContext, call: CallClientPlugin) {
    await sessions.permission(invocation, call)
  } }
}
