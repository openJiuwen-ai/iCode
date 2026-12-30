// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Collapse, Descriptions, Select, Space, Spin, Tag, Typography } from 'antd'
import { useMemo, useReducer, useRef, useState } from 'react'
import { committedComponents, createCommittedOperationsApi, type CommittedComponentId } from '../../data/committed-operations.js'
import {
  commitsFailureText, commitsIdleText, commitsLoadingText, commitsReducer, commitsSwitchedText, commitsView, initialCommitsState,
  type CommitsView,
} from './commits-model.js'

export interface CommitsPanelProps {
  session: { request<T>(path: string, init?: RequestInit): Promise<T> }
  onOpenTrace?: (traceId: string) => void
}

function Receipt({ view, onOpenTrace }: { view: CommitsView; onOpenTrace?: (traceId: string) => void }) {
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      {view.notices.map(notice => notice.level === 'error'
        ? <Alert key={notice.key} type="error" showIcon message={notice.text} />
        : <Typography.Text key={notice.key} type="secondary">{notice.text}</Typography.Text>)}
      {view.missingHistory
        ? <Alert type="info" showIcon message={view.missingHistory} />
        : <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Typography.Text type="secondary">{view.summary}</Typography.Text>
          <Collapse size="small" items={view.commits.map(commit => ({
            key: commit.key,
            label: <Space size={8} wrap>
              <Typography.Text strong>{commit.actionLabel}</Typography.Text>
              <Typography.Text type="secondary">{commit.committedAt}</Typography.Text>
              <Tag color="success">已提交</Tag>
            </Space>,
            children: <Space direction="vertical" size={10} style={{ width: '100%' }}>
              <Descriptions size="small" column={1} bordered items={[
                { key: 'target', label: commit.targetLabel, children: <Typography.Text code>{commit.target}</Typography.Text> },
                ...(commit.targetDevice
                  ? [{ key: 'device', label: '绑定目标设备', children: <Typography.Text code>{commit.targetDevice}</Typography.Text> }]
                  : []),
                ...(commit.memberId
                  ? [{ key: 'member', label: '成员', children: <Typography.Text code>{commit.memberId}</Typography.Text> }]
                  : []),
                { key: 'actor', label: '执行人', children: <Typography.Text code>{commit.actorId}</Typography.Text> },
                { key: 'version', label: '服务端版本', children: commit.version },
                { key: 'operation', label: '操作 ID', children: <Typography.Text code>{commit.operationId}</Typography.Text> },
                { key: 'receipt', label: '提交凭证', children: <Typography.Text code>{commit.receiptId}</Typography.Text> },
              ]} />
              {commit.evidence.map(entry => <Space key={entry.key} direction="vertical" size={2} style={{ width: '100%' }}>
                <Space size={8} wrap>
                  <Typography.Text strong>{entry.name}</Typography.Text>
                  <Tag color={entry.status === 'error' ? 'error' : 'success'}>{entry.status}</Tag>
                  <Typography.Text type="secondary">{entry.component} · {entry.endedAt}</Typography.Text>
                </Space>
                {onOpenTrace
                  ? <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => onOpenTrace(entry.traceId)}>{`Trace ${entry.traceId} →`}</Button>
                  : <Typography.Text type="secondary" code>Trace {entry.traceId}</Typography.Text>}
                {entry.error ? <Typography.Text type="danger">{entry.error}</Typography.Text> : null}
              </Space>)}
              <Typography.Text type="secondary">{commit.evidenceNote}</Typography.Text>
            </Space>,
          }))} />
        </Space>}
    </Space>
  )
}

export function BusinessCommits({ session, onOpenTrace }: CommitsPanelProps) {
  const api = useMemo(() => createCommittedOperationsApi(session), [session])
  const [componentId, setComponentId] = useState<CommittedComponentId>('team-groups-server')
  const [state, dispatch] = useReducer(commitsReducer, initialCommitsState)
  const sequence = useRef(0)

  const read = async () => {
    const current = ++sequence.current
    dispatch({ type: 'read' })
    try {
      const detail = await api.read(componentId)
      if (current === sequence.current) dispatch({ type: 'loaded', detail })
    } catch (error) {
      if (current === sequence.current) dispatch({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
    }
  }

  const switchBusiness = (value: CommittedComponentId) => {
    sequence.current += 1
    setComponentId(value)
    dispatch({ type: 'switch' })
  }

  const content = state.status === 'idle'
    ? <Typography.Text type="secondary">{state.switched ? commitsSwitchedText : commitsIdleText}</Typography.Text>
    : state.status === 'loading'
      ? <Space size={8}><Spin size="small" /><Typography.Text type="secondary">{commitsLoadingText}</Typography.Text></Space>
      : state.status === 'failed'
        ? <Alert type="error" showIcon message={commitsFailureText(state.error ?? '')} />
        : state.detail ? <Receipt view={commitsView(state.detail)} onOpenTrace={onOpenTrace} /> : null

  return (
    <Card size="small" className="control-card-with-actions" title="业务已提交操作" extra={
      <Space wrap>
        <Select<CommittedComponentId> aria-label="业务" value={componentId} style={{ width: 120 }}
          onChange={switchBusiness} options={committedComponents.map(item => ({ value: item.value, label: item.label }))} />
        <Button loading={state.status === 'loading'} onClick={() => void read()}>读取提交记录</Button>
      </Space>
    }>
      <div id="business-commits" aria-live="polite">{content}</div>
    </Card>
  )
}
