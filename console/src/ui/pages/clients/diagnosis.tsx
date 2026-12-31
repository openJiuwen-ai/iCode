// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button, Card, Collapse, Empty, Radio, Space, Table, Tag, Typography } from 'antd'
import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type { NodeState } from '../../../../../operations/devices/contracts/device.js'
import { ServerLogsPanel } from '../diagnostics/logs.js'
import { ClientTracePanel, type EvidenceSession } from '../diagnostics/evidence.js'
import { DiagnosisTimeline, useDiagnosisSources } from './diagnosis-timeline.js'
import type { EvidenceContext } from '../diagnostics/evidence-model.js'
import { traceRangeFor, traceRangeOptions, traceWindowFor, traceWindowLabel, type DiagnosisScope, type TraceRangeKey } from '../diagnostics/diagnosis-scope.js'

export const isAbnormalComponent = (component: NodeState['components'][number]) =>
  component.health === 'critical' || component.health === 'offline'

function groupAbnormalComponents(components: NodeState['components']) {
  const groups = new Map<string, { error?: string; components: NodeState['components'] }>()
  for (const component of components.filter(isAbnormalComponent)) {
    const error = component.lastError?.trim() || undefined
    const key = error ? 'error/' + error : 'component/' + component.id
    const group = groups.get(key)
    if (group) group.components.push(component)
    else groups.set(key, { error, components: [component] })
  }
  return [...groups.values()].sort((a, b) => b.components.length - a.components.length)
}

export function ClientDiagnosis({ node, session, scope, onScope, healthBadge }: {
  node: NodeState
  session: EvidenceSession
  scope: DiagnosisScope
  onScope: (scope: DiagnosisScope) => void
  healthBadge: (health: string) => ReactNode
}) {
  const { since, until, traceId } = scope
  const groups = groupAbnormalComponents(node.components)
  const selectedIssue = groups.find(group => group.components.some(component => component.id === scope.issueComponentId))
  const staleIssue = !selectedIssue ? scope.issueComponentId : undefined
  const componentId = scope.componentId ?? staleIssue
  const context = useMemo<EvidenceContext>(() => ({
    kind: 'ready', nodes: [{ id: node.id, hostname: node.hostname }], missing: [],
  }), [node.id, node.hostname])
  const filter = useMemo(() => ({ since, until, componentId }), [since, until, componentId])
  const logScope = useMemo(() => traceId ? { since, until, traceId } : undefined, [since, until, traceId])
  const issueComponents = selectedIssue ? new Set(selectedIssue.components.map(component => component.id)) : undefined
  const { sources, reload } = useDiagnosisSources(node.id, filter, session)
  const problems = sources.problems
  const observedErrors = new Map<string, Set<string>>()
  if (problems.status === 'ready') for (const problem of problems.value.items) {
    const errors = observedErrors.get(problem.componentId) ?? new Set<string>()
    errors.add(problem.error.trim())
    observedErrors.set(problem.componentId, errors)
  }
  const abnormalCount = groups.reduce((count, group) => count + group.components.length, 0)
  const range = traceRangeFor(scope)
  const queryKey = JSON.stringify([node.id, since, until, componentId, scope.issueComponentId, traceId])
  const evidenceRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (componentId || scope.issueComponentId || scope.showTrace) evidenceRef.current?.scrollIntoView({ block: 'start' })
  }, [componentId, scope.issueComponentId, scope.showTrace, traceId])
  const selectComponent = (id?: string) => onScope({ since, until, componentId: id })
  const selection = { ...filter, issueComponentId: staleIssue ? undefined : scope.issueComponentId }
  const selectTrace = (id: string, showLogs?: true) => onScope({ ...selection, traceId: id, showTrace: true, showLogs })
  return <Space direction="vertical" size={16} style={{ width: '100%' }}>
    <Card size="small" title={<Space wrap>{node.hostname}{healthBadge(node.health)}</Space>}
      extra={<Typography.Text type="secondary">最后心跳 {new Date(node.lastSeenAt).toLocaleString('zh-CN')}</Typography.Text>}>
      <Space wrap>
        <Radio.Group size="small" optionType="button" aria-label="定位问题时间范围" value={range}
          options={traceRangeOptions} onChange={event => onScope({ ...scope, ...traceWindowFor(event.target.value as TraceRangeKey) })} />
        <Button size="small" onClick={() => onScope({ ...scope, ...traceWindowFor(range ?? '1h') })}>更新窗口</Button>
      </Space>
      <div><Typography.Text type="secondary">{traceWindowLabel(scope)}</Typography.Text></div>
    </Card>
    <Card size="small" title={`当前异常组件 · ${abnormalCount}`}>
      {groups.length ? <Collapse size="small" collapsible="header" items={groups.map(group => {
        const anchor = group.components[0]!
        const relevantComponents = componentId ? group.components.filter(component => component.id === componentId) : group.components
        const missingCount = relevantComponents.filter(component => {
          const observed = observedErrors.get(component.id)
          return !observed || (group.error !== undefined && !observed.has(group.error))
        }).length
        const selected = group === selectedIssue
        return {
          key: anchor.id,
          label: <Space direction="vertical" size={4}>
            <Typography.Text strong className="control-timeline-detail">{group.error ?? anchor.id}</Typography.Text>
            <Space wrap size={4}>
              <Tag>{group.components.length} 个组件</Tag>
              {selected ? <Tag color="processing">当前范围</Tag> : null}
              {relevantComponents.length > 0 && problems.status === 'error' ? <Tag color="error">问题证据查询失败</Tag> : null}
              {problems.status === 'ready' && missingCount > 0 ? <Tag color="warning">{problems.value.truncated
                ? `截断结果中未匹配 ${missingCount} 个组件`
                : `${missingCount} 个组件缺少问题证据`}</Tag> : null}
            </Space>
          </Space>,
          extra: <Button size="small" onClick={event => {
            event.stopPropagation()
            onScope({ since, until, issueComponentId: anchor.id })
          }}>查看这组证据</Button>,
          children: <Table rowKey="id" size="small" pagination={false} dataSource={group.components} scroll={{ x: 'max-content' }}
            columns={[
              { title: '组件', dataIndex: 'id' }, { title: '版本', dataIndex: 'version' },
              { title: '状态', render: (_, component) => healthBadge(component.health) },
              { title: '操作', render: (_, component) => <Button type="link" aria-label={`查看 ${component.id} 的证据`}
                onClick={() => selectComponent(component.id)}>查看证据</Button> },
            ]} />,
        }
      })} /> : <Empty description="当前设备没有上报异常组件" />}
    </Card>
    <div ref={evidenceRef}><Space wrap>
      {staleIssue ? <Tag color="warning">原异常组已变化</Tag> : null}
      <Typography.Text strong>{componentId ?? (selectedIssue ? `当前异常组 · ${selectedIssue.components.length} 个组件` : '全部组件')}</Typography.Text>
      {componentId || scope.issueComponentId ? <Button size="small" onClick={() => selectComponent()}>查看全部组件</Button> : null}
      <Button size="small" type={!scope.showTrace ? 'primary' : 'default'} onClick={() => onScope(selection)}>问题证据</Button>
      <Button size="small" type={scope.showTrace ? 'primary' : 'default'}
        onClick={() => onScope({ ...filter, showTrace: true })}>{selectedIssue ? '设备 Trace' : 'Trace'}</Button>
    </Space></div>
    {scope.showTrace ? <ClientTracePanel key={queryKey} context={context} session={session}
      exportNodeId={node.id} initialTraceId={traceId} window={filter} diagnosis={{
        nodeId: node.id, componentId, onTrace: selectTrace,
        traceActions: id => scope.showLogs && id === traceId && logScope
          ? <ServerLogsPanel session={session} active fixedScope={logScope} />
          : <Button size="small" onClick={() => selectTrace(id, true)}>查看关联服务端日志</Button>,
      }} />
      : <DiagnosisTimeline key={queryKey} sources={sources} reload={reload} issueComponents={issueComponents}
        hasAbnormal={groups.some(group => group.components.some(component => !componentId || component.id === componentId))} onTrace={selectTrace} />}
  </Space>
}
