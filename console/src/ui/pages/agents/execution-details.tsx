// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Space, Tag, Typography } from 'antd'
import type { RunObservation } from '../../../../contracts/agent-inventory.js'

export const time = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false })
const entries = { running: '准备中', opened: '已打开', pending: '待确认', attention: '需处理', setup: '待配置', failed: '失败' }
const processes = { starting: '启动中', spawned: '已启动', 'spawn-failed': '启动失败', exited: '已退出' }
const turns = { preparing: '准备中', running: '执行中', completed: '已完成', cancelled: '已取消', interrupted: '未正常结束', failed: '失败', stopped: '已停止' }

export function ExecutionDetails({ execution, historical }: { execution: RunObservation; historical?: boolean }) {
  if (!('run' in execution)) return '记录异常'
  const { run } = execution
  return <Space wrap>
    <Typography.Text type="secondary">{historical || execution.state === 'stale' ? '历史记录' : '采样于'} {time(execution.at)}</Typography.Text>
    {run.entry && <Tag>会话准备 · {entries[run.entry.status]}</Tag>}
    {run.process !== 'unobserved' && <Tag>进程 · {processes[run.process]}</Tag>}
    {run.turn !== 'unobserved' && <Tag color={run.turn === 'failed' ? 'error' : 'default'}>回合 · {turns[run.turn]}</Tag>}
    {run.requested && <Tag>主动关闭</Tag>}
    {run.resources?.state === 'sampled' && <>
      <span>驻留内存 {(run.resources.rssBytes / 1048576).toFixed(1)} MiB</span>
      <span>累计 CPU {run.resources.cpuMs} ms</span>
    </>}
    {run.resources?.state === 'unavailable' && <Tag>资源采集失败</Tag>}
    {run.exitCode !== undefined && <Tag>退出码 {run.exitCode}</Tag>}
    {run.signal && <Tag>{run.signal}</Tag>}
    <span>累计 {run.elapsedMs} ms</span>
    {run.totalTokens !== undefined && <span>{run.totalTokens} Tokens</span>}
  </Space>
}
