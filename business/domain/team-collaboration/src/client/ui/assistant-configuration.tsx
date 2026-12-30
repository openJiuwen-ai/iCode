// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { AssistantRegionInput } from '@icode-teams/plugin-sdk/foundation/assistant'
import { createAssistantPagePublisher } from '@icode-teams/plugin-sdk/ui/assistant'
import { ConfigurationSessionPanel } from '@icode-teams/internal-collab-ui/assistant'
import { contextIdentity, ownerCall, record } from '@icode-teams/plugin-sdk/ui/workspace'
import { mountReact } from '@icode-teams/plugin-sdk/ui/workspace'
import { taskConfigurationAssistantPage } from '../../assistant-contributions.js'

export const taskConfigurationPage = createAssistantPagePublisher(taskConfigurationAssistantPage)
export function TaskConfigurationBinding({ context, type, project, canModify, dialog = false }: { context: UiMountContext; type?: { id: string; name: string }; project?: { id: string; teamId: string }; canModify: boolean; dialog?: boolean }) {
  const target = project ? { scene: 'project-task-configuration', projectId: project.id, teamId: project.teamId } : type ? { scene: 'task-type', typeId: type.id } : { scene: 'task-types' }
  taskConfigurationPage.usePage(context, { capability: 'team-collaboration.task-configuration', key: JSON.stringify([target,dialog?'dialog':'page']), title: project ? '项目任务配置' : type?.name ?? '任务类型', kind: project ? 'configuration' : 'task-type', region: 'assistant.task-configuration', layer: dialog ? 'dialog' : 'page', input: { target }, access: { view: true, modify: canModify, launch: canModify && !context.preview, sessions: true, records: false }, reason: canModify ? undefined : '当前任务配置为只读' })
  return null
}
export function mountAssistantTaskConfiguration(container: HTMLElement, context: UiMountContext) {
  contextIdentity(context)
  const request = record(context.regionInput) as unknown as AssistantRegionInput
  if (request.schema !== 'teams-assistant-view-v1' || request.object.region !== 'assistant.task-configuration' || !['sessions', 'launch'].includes(request.view)) throw new Error('任务配置助手请求无效')
  const execute = (input: Record<string, unknown>, signal: AbortSignal) => ownerCall(context, 'team-collaboration', input, signal)
  return mountReact(container, context, <ConfigurationSessionPanel context={context} request={request} execute={execute} />)
}

export function ProjectTaskConfigurationDialog({ context, project, onClose }: { context: UiMountContext; project: { id: string; teamId: string }; onClose(): void }) {
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => { onCloseRef.current = onClose }, [onClose])
  const identity = contextIdentity(context)
  const request = useMemo<AssistantRegionInput>(() => {
    const target = { scene: 'project-task-configuration', projectId: project.id, teamId: project.teamId }
    return { schema: 'teams-assistant-view-v1', requestIdentity: identity, view: 'launch', query: '', mine: true, object: { capability: 'team-collaboration.task-configuration', key: JSON.stringify(target), title: '项目任务配置', kind: 'configuration', region: 'assistant.task-configuration', input: { target }, access: { view: true, modify: true, launch: !context.preview, sessions: true, records: false } } }
  }, [project.id, project.teamId, context.preview, identity])
  const localContext = useMemo<UiMountContext>(() => ({
    ...context,
    emitIntent(value: unknown) { if (record(value).type === 'assistant.close') onCloseRef.current(); else context.emitIntent?.(value) },
  }), [context])
  const execute = useCallback((input: Record<string, unknown>, signal: AbortSignal) => ownerCall(context, 'team-collaboration', input, signal), [context])
  return <><TaskConfigurationBinding context={context} project={project} canModify dialog /><ConfigurationSessionPanel context={localContext} request={request} execute={execute} /></>
}
