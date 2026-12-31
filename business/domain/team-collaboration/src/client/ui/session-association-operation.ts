// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { record } from '@icode-teams/plugin-sdk/ui/workspace'

type Scope = { projectId: string; taskId: string; nodeId?: string }
export class SessionAssociationOperation {
  value?: Record<string, unknown>
  constructor(private readonly key: string, private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, private readonly scope: Scope, private readonly call: (command: Record<string, unknown>) => Promise<unknown>) {
    const saved = storage.getItem(key)
    if (saved !== null) this.value = this.checked(JSON.parse(saved))
  }
  private checked(raw: unknown) {
    const command = record(raw), scope = record(command.scope)
    if (!['task.session.link', 'task.session.unlink'].includes(String(command.action)) || typeof command.operationId !== 'string' || !command.operationId || typeof scope.linkId !== 'string' || !scope.linkId || scope.projectId !== this.scope.projectId || scope.taskId !== this.scope.taskId || scope.nodeId !== this.scope.nodeId) throw new Error('本机任务关联记录损坏')
    return command
  }
  async execute(command?: Record<string, unknown>) {
    if (command) {
      if (this.value || this.storage.getItem(this.key) !== null) throw new Error('请先核对原关联操作')
      const checked = this.checked(command)
      this.storage.setItem(this.key, JSON.stringify(checked)); this.value = checked
    }
    if (!this.value) throw new Error('没有待核对的关联操作')
    const result = await this.call(this.value)
    this.storage.removeItem(this.key); this.value = undefined
    return result
  }
}
