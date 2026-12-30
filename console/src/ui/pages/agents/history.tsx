// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { textCopy } from '../../../../../framework/client/ui/src/contracts/context-menu.js'
import { Alert, Button, Card, Drawer, Empty, Flex, Input, Progress, Space, Spin, Switch, Table, Tag, Typography } from 'antd'
import { useCallback, useState } from 'react'
import type { ExecutionEvent } from '../../../../contracts/agent-inventory.js'
import { readExecutionHistory } from '../../data/agent-inventory.js'
import type { SessionController } from '../../shell/session.js'
import { usePageRead } from '../../shell/use-page-read.js'
import { ExecutionDetails, time } from './execution-details.js'
import { ExecutionLifecycleSection } from './execution-lifecycle.js'

type Props = {
  session: Pick<SessionController, 'request'>
  nodeId: string
  componentId: string
  onOpenTrace(id: string): void
}

function ResourceTrend({ samples }: { samples: ExecutionEvent[] }) {
  function metric(key: 'rssBytes' | 'cpuMs', title: string) {
    const peak = Math.max(...samples.map(({ run }) => run.resources?.state === 'sampled' ? run.resources[key] : 0))
    return { title, key, render: (_: unknown, { run }: ExecutionEvent) => {
      if (run.resources?.state !== 'sampled') return '采集失败'
      const value = run.resources[key]
      return <Flex vertical>
        {key === 'rssBytes' ? (value / 1048576).toFixed(1) : value}
        <Progress size="small" showInfo={false} percent={peak ? 100 * value / peak : 0} />
      </Flex>
    } }
  }
  return <Table<ExecutionEvent> size="small" rowKey={event => event.run.sequence} dataSource={samples}
    pagination={false} scroll={{ y: 260 }} columns={[
      { title: '采样时间', dataIndex: 'at', render: time },
      metric('rssBytes', '驻留内存 · MiB'), metric('cpuMs', '累计 CPU · ms'),
    ]} />
}

function History({ session, nodeId, componentId, onOpenTrace }: Props) {
  const [search, setSearch] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const read = useCallback((signal: AbortSignal) => readExecutionHistory(session, nodeId, componentId, signal), [session, nodeId, componentId])
  const { result, refresh } = usePageRead(read)
  if (!result) return <Spin />
  if (result instanceof Error) return <Alert type="error" title={result.message} action={<Button onClick={refresh}>重试</Button>} />
  const query = search.trim().toLowerCase()
  const rows = result.runs.filter(({ latest: { run }, failure }) => (!errorsOnly || failure)
    && [run.runId, run.instanceKey, run.entry?.operationKey, run.entry?.taskKey, run.entry?.stepKey].some(key => key?.includes(query)))
  return <Flex vertical gap="middle">
    <ExecutionLifecycleSection session={session} nodeId={nodeId} componentId={componentId} onOpenTrace={onOpenTrace} />
    <Input allowClear aria-label="筛选执行历史" placeholder="执行 ID、操作、实例、任务或节点摘要" value={search} onChange={event => setSearch(event.target.value)} />
    <Flex align="center" justify="space-between">
      <Space><Switch checked={errorsOnly} onChange={setErrorsOnly} aria-label="只看异常" />只看异常</Space>
      <Button onClick={refresh}>刷新</Button>
    </Flex>
    {result.truncated && <Typography.Text type="secondary">仅显示最近 {result.runs.length} 次执行</Typography.Text>}
    {result.invalid > 0 && <Alert type="warning" title={`${result.invalid} 条快照格式异常`} />}
    {!rows.length && <Empty description={errorsOnly ? '没有匹配的异常执行' : '暂无执行记录'} />}
    {rows.map(({ first, latest, failure, samples, truncated, observations, missingSequences }) => <Card key={latest.run.runId} size="small"
      title={<Typography.Text copyable>{latest.run.runId}</Typography.Text>}
      extra={failure?.traceId !== latest.traceId && <Button size="small" onClick={() => onOpenTrace(latest.traceId)}>最近快照 Trace</Button>}>
      <Flex vertical gap="small">
        <Space wrap>
          <Typography.Text type="secondary">首次观测 {time(first.at)} · {observations} 条快照</Typography.Text>
          {missingSequences > 0 && <Tag color="warning">序列缺失 {missingSequences} 条</Tag>}
          {first.traceId !== latest.traceId && <Button size="small" onClick={() => onOpenTrace(first.traceId)}>首次快照 Trace</Button>}
        </Space>
        <Space wrap>
          {latest.run.instanceKey && <Typography.Text ref={textCopy([{ label: '复制完整 ID', copy: latest.run.instanceKey }], { preview: true })} copyable={{ text: latest.run.instanceKey }}>实例 {latest.run.instanceKey.slice(0, 12)}</Typography.Text>}
          {latest.run.entry && <Typography.Text ref={textCopy([{ label: '复制完整 ID', copy: latest.run.entry.operationKey }], { preview: true })} copyable={{ text: latest.run.entry.operationKey }}>操作 {latest.run.entry.operationKey.slice(0, 12)}</Typography.Text>}
          {latest.run.entry?.taskKey && <Typography.Text ref={textCopy([{ label: '复制完整 ID', copy: latest.run.entry.taskKey }], { preview: true })} copyable={{ text: latest.run.entry.taskKey }}>任务 {latest.run.entry.taskKey.slice(0, 12)}</Typography.Text>}
          {latest.run.entry?.stepKey && <Typography.Text ref={textCopy([{ label: '复制完整 ID', copy: latest.run.entry.stepKey }], { preview: true })} copyable={{ text: latest.run.entry.stepKey }}>节点 {latest.run.entry.stepKey.slice(0, 12)}</Typography.Text>}
        </Space>
        <ExecutionDetails historical execution={{ ...latest, state: 'observed' }} />
        {failure && <Alert type="error" showIcon title={`异常 · ${time(failure.at)}`}
          description={failure.run.sequence !== latest.run.sequence && <ExecutionDetails historical execution={{ ...failure, state: 'observed' }} />}
          action={<Button size="small" onClick={() => onOpenTrace(failure.traceId)}>异常 Trace</Button>} />}
        {!!samples.length && <>
          <Typography.Text strong>资源趋势{truncated && ` · 最近 ${samples.length} 个样本`}</Typography.Text>
          <ResourceTrend samples={samples} />
        </>}
      </Flex>
    </Card>)}
  </Flex>
}

export function HistoryButton(props: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <Button size="small" onClick={() => setOpen(true)}>执行历史</Button>
    <Drawer title={`${props.componentId} · 近 30 分钟`} size={760} open={open} onClose={() => setOpen(false)}>
      {open && <History {...props} onOpenTrace={id => { setOpen(false); props.onOpenTrace(id) }} />}
    </Drawer>
  </>
}
