// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SkillFileCommand, SkillFileSelection } from '../../../domain/agent-resources/src/client/skill-file-operations.js'
import type { PublishPreparation, PublishPrepareInput } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'

export async function prepareSelectedSkill(run: (command: PublishPrepareInput | SkillFileCommand) => Promise<unknown>, input: Omit<PublishPrepareInput, 'action' | 'stage'>, choose?: (view: Extract<PublishPreparation, {state: 'selection'}>['view']) => string[]) {
  const request = { ...input, action: 'publish.prepare' as const }
  const result = await run({ ...request, stage: 'selection' }) as PublishPreparation
  if (result.state !== 'selection') throw new Error('预期 Skill 文件选项')
  const { operationId, selected } = result.view
  const paths = choose ? choose(result.view) : selected
  const { key } = await run({ action: 'local.skill-files.review', operationId, paths }) as { key: string }
  const selection: SkillFileSelection = { operationId, key, paths }
  const content = await run({ ...request, stage: 'content', selection }) as PublishPreparation
  if (content.state !== 'content' || !content.selection) throw new Error('预期发布内容与已核实的选集')
  return content
}
