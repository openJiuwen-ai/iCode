// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeploymentList } from '../../../../applications/deployment/contracts/deployment-history.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'

type RecordPair = { preview: StoredDeploymentPreview | null; execution: StoredDeploymentExecution | null }
export async function readDeploymentPageRecords(page: DeploymentList, load: (id: string) => Promise<RecordPair>) {
  const previews: StoredDeploymentPreview[] = [], executions: StoredDeploymentExecution[] = []
  for (const item of page.previews) {
    const value = (await load(item.id)).preview
    if (!value || value.id !== item.id) throw new Error('listed preview differs from full record')
    previews.push(value)
  }
  for (const item of page.executions) {
    const value = (await load(item.plan.id)).execution
    if (!value || value.plan.id !== item.plan.id) throw new Error('listed execution differs from full record')
    executions.push(value)
  }
  return { previews, executions }
}
