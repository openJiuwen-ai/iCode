// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { textCopy } from '../../../../../framework/client/ui/src/contracts/context-menu.js'
import { Alert, Button, Card, Descriptions, Flex, Input, Space, Spin, Table, Tag, Typography } from 'antd'
import { useCallback, useState } from 'react'
import { ExecutionDetails, time } from './execution-details.js'
import { HistoryButton } from './history.js'
import { LifecycleButton } from './execution-lifecycle.js'
import type { AgentHost, AgentRuntime } from '../../../../contracts/agent-inventory.js'
import { readAgentInventory } from '../../data/agent-inventory.js'
import { usePageRead } from '../../shell/use-page-read.js'
import type { SessionController } from '../../shell/session.js'

type Props = {
  session: Pick<SessionController, 'request'>
  onOpenTrace(id: string): void
  onOpenLogs?(scope: { traceId?: string; componentId?: string }): void
}
const health = { healthy: '正常', critical: '异常', pending: '待确认', offline: '离线' }
const colors = { healthy: 'success', critical: 'error', pending: 'warning', offline: 'default' }
const detection = { missing: '暂无探测', invalid: '记录异常', observed: '最近探测', stale: '历史记录' }
const capabilities = { supported: '支持协作', unavailable: '不可用', unsupported: '不支持协作' }

function RuntimeTag({ item, offline }: { item: AgentRuntime; offline: boolean }) {
  const state = item.enabled === false ? '已禁用' : health[item.health]
  return <Tag color={offline || item.enabled === false ? 'default' : colors[item.health]}>
    {item.id.replace(/^agent-adapter-/, '')} · {item.version} · {offline ? '上次' : ''}{state}
  </Tag>
}

const failures = (host: AgentHost) => host.executions.reduce((sum, item) => sum + item.failures, 0)

function Details({ host, session, onOpenTrace, onOpenLogs }: Props & { host: AgentHost }) {
  const { discovery, lastCall } = host
  return <Flex vertical gap="middle">
    <Space wrap>
      <Typography.Text strong>执行生命周期</Typography.Text>
      <LifecycleButton session={session} nodeId={host.nodeId} onOpenTrace={onOpenTrace} onOpenLogs={onOpenLogs} />
    </Space>
    <Descriptions size="small" column={1}>
      <Descriptions.Item label="设备 ID"><Typography.Text copyable>{host.nodeId}</Typography.Text></Descriptions.Item>
      <Descriptions.Item label="最近运行快照">
        {host.executions.length ? <Flex vertical gap="small">{host.executions.map(item =>
          <Space key={item.componentId} wrap>
            <Typography.Text strong>{item.componentId === 'team-collaboration' ? 'iCode 协作' : item.componentId.replace(/^agent-adapter-/, '')}</Typography.Text>
            {item.failures > 0 && <Tag color="error">近 15 分钟异常 {item.failures}</Tag>}
            <ExecutionDetails execution={item.latest} />
            {(item.componentId === 'team-collaboration' || host.adapters.some(adapter => adapter.id === item.componentId)) &&
              <HistoryButton session={session} nodeId={host.nodeId} componentId={item.componentId} onOpenTrace={onOpenTrace} />}
          </Space>)}</Flex> : '暂无记录'}
      </Descriptions.Item>
      <Descriptions.Item label="最近管理调用">{lastCall ? <Space wrap>
        <Tag color={lastCall.status === 'error' ? 'error' : 'success'}>{lastCall.status === 'error' ? '调用失败' : '调用完成'}</Tag>
        {time(lastCall.at)}
        <Button size="small" onClick={() => onOpenTrace(lastCall.traceId)}>查看调用 Trace</Button>
      </Space> : '暂无记录'}</Descriptions.Item>
      <Descriptions.Item label="适配器"><Space wrap>{host.adapters.length
        ? host.adapters.map(item => <RuntimeTag key={item.id} item={item} offline={host.health === 'offline'} />)
        : '未上报'}</Space></Descriptions.Item>
    </Descriptions>
    {'instances' in discovery && <>
      <Flex align="center" wrap gap="small">
        <Typography.Text strong>协作实例 · {discovery.count}</Typography.Text>
        <Typography.Text type="secondary">{time(discovery.at)}</Typography.Text>
        <Button size="small" onClick={() => onOpenTrace(discovery.traceId)}>查看探测 Trace</Button>
      </Flex>
      {discovery.count > discovery.instances.length && <Alert type="warning" showIcon
        title={`本次仅上报 ${discovery.instances.length} / ${discovery.count} 个实例的详情`} />}
      {discovery.instances.map(item => <Space wrap key={item.key}>
        <Typography.Text strong>{item.adapter}</Typography.Text>
        <Typography.Text code ref={textCopy([{ label: '复制完整 ID', copy: item.key }], { preview: true })} copyable={{ text: item.key }}>{item.key.slice(0, 12)}</Typography.Text>
        <Typography.Text>{item.version ?? '版本未知'}</Typography.Text>
        <Tag>{capabilities[item.capability]}</Tag>{item.selected && <Tag color="blue">已选用</Tag>}
      </Space>)}
    </>}
  </Flex>
}

export function AgentInventoryPage({ session, onOpenTrace, onOpenLogs }: Props) {
  const [query, setQuery] = useState('')
  const read = useCallback((signal: AbortSignal) => readAgentInventory(session, signal), [session])
  const { result, refresh } = usePageRead(read)
  const filter = query.trim().toLowerCase()
  const report = result instanceof Error ? undefined : result
  const rows = report?.hosts.filter(host => [host.hostname, host.nodeId, ...host.adapters.map(item => item.id),
    ...('instances' in host.discovery ? host.discovery.instances.flatMap(item => [item.adapter, item.key]) : [])]
    .some(value => value.toLowerCase().includes(filter)))
  return <Card>
    <Flex vertical gap="middle">
      <Flex wrap align="center" gap="small" justify="space-between">
        <Input allowClear aria-label="搜索 Agent 资产" placeholder="设备、适配器或实例 ID" style={{ maxWidth: 320 }}
          value={query} onChange={event => setQuery(event.target.value)} />
        <Space wrap>
          {report && <Typography.Text type="secondary">已上报组件的设备 {report.hosts.length} / {report.activeNodes} · {time(report.observedAt)}</Typography.Text>}
          <LifecycleButton session={session} onOpenTrace={onOpenTrace} onOpenLogs={onOpenLogs} label="跨设备执行生命周期" />
          <Button loading={!result} onClick={refresh}>刷新资产</Button>
        </Space>
      </Flex>
      {!result ? <Spin /> : result instanceof Error ? <Alert type="error" showIcon title={result.message} /> :
        <Table<AgentHost> rowKey="nodeId" dataSource={rows} scroll={{ x: 1160 }} size="middle"
          pagination={{ pageSize: 12, hideOnSinglePage: true, showSizeChanger: false }}
          locale={{ emptyText: filter ? '没有匹配的设备或实例' : '暂无设备上报 Agent 组件' }}
          expandable={{ expandRowByClick: true, expandedRowRender: host => <Details host={host} session={session} onOpenTrace={onOpenTrace} onOpenLogs={onOpenLogs} /> }}
          columns={[
            { title: '设备', dataIndex: 'hostname', ellipsis: true },
            { title: '设备状态', width: 116, filters: Object.entries(health).map(([value, text]) => ({ value, text })),
              onFilter: (value, row) => row.health === value, render: (_, row) => <Tag color={colors[row.health]}>{health[row.health]}</Tag> },
            { title: '管理插件', width: 255, render: (_, row) => row.manager
              ? <RuntimeTag item={row.manager} offline={row.health === 'offline'} /> : '未上报' },
            { title: '适配器', width: 80, render: (_, row) => row.adapters.length },
            { title: '实例探测', width: 145, render: (_, { discovery }) => <Tag color={discovery.state === 'invalid' ? 'error' : 'default'}>
              {detection[discovery.state]}{'count' in discovery ? ` · ${discovery.count}` : ''}</Tag> },
            { title: '异常 · 15 分钟', width: 152, sorter: (a, b) => failures(a) - failures(b),
              render: (_, row) => failures(row) ? <Tag color="error">{failures(row)}</Tag> : '—' },
            { title: '最近调用', width: 110, render: (_, row) => row.lastCall
              ? <Tag color={row.lastCall.status === 'error' ? 'error' : 'default'}>{row.lastCall.status === 'error' ? '调用失败' : '调用完成'}</Tag> : '暂无记录' },
            { title: '最近心跳', width: 180, render: (_, row) => time(row.lastSeenAt) },
          ]} />}
    </Flex>
  </Card>
}
