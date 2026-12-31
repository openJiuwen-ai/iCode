// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState, type ReactNode } from 'react'
import { Alert, Breadcrumb, Button, Drawer, Empty, Form, Input, Popconfirm, Select, Space, Table, Tag, Tooltip } from 'antd'
import { InfoCircleOutlined, LinkOutlined } from '@ant-design/icons'
import { ui, type UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { s } from '@icode-teams/plugin-sdk/ui/workspace'
import { PageHeading } from '@icode-teams/plugin-sdk/ui/workspace'
import { ReadView, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import { checkedConnectionTest, type EnterpriseConnection, type EnterpriseSystem } from '../../contract.js'
import { checkedConnection, checkedConnections, connectionTeamId, connectionTestFailure, instanceHost, instanceHostAllowed, invokeConnection, normalizeInstanceUrl, providerLabel, useConnectionOperations, type ConnectionList } from './connection-operations.js'
import { ConnectionAssistantBinding } from './assistant.js'

const SYSTEM_TILE_TONES = [
  { bg: 'var(--ui-color-primary-soft)', fg: 'var(--ui-color-primary)' },
  { bg: 'var(--ui-color-info-soft)', fg: 'var(--ui-color-info)' },
  { bg: 'var(--ui-color-remote-teal-soft)', fg: 'var(--ui-color-remote-teal)' },
  { bg: 'var(--ui-color-remote-amber-soft)', fg: 'var(--ui-color-remote-amber)' },
  { bg: 'var(--ui-color-remote-rose-soft)', fg: 'var(--ui-color-remote-rose)' },
] as const

function systemTone(key: string) {
  let hash = 0
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  return SYSTEM_TILE_TONES[hash % SYSTEM_TILE_TONES.length]!
}

const tableCardStyle = {
  background: 'var(--ui-color-surface)',
  border: 'var(--ui-border-block)',
  borderRadius: 'var(--ui-radius-card)',
  boxShadow: 'var(--ui-shadow-block)',
  overflow: 'hidden',
} as const

const kvBoxStyle = {
  display: 'grid',
  gridTemplateColumns: '108px minmax(0, 1fr)',
  gap: '10px 14px',
  padding: '12px 16px',
  borderRadius: 'var(--ui-radius)',
  background: 'var(--ui-color-surface-sunken)',
  border: '1px solid var(--ui-color-border)',
  fontSize: 13,
  alignItems: 'center',
} as const

const kvKeyStyle = {
  color: 'var(--ui-color-muted)',
  fontSize: 12.5,
  fontWeight: 500,
} as const

const kvValStyle = {
  color: 'var(--ui-color-text)',
  minWidth: 0,
  overflowWrap: 'anywhere' as const,
} as const

const configTagStyle = {
  margin: 0,
  borderRadius: 6,
  background: 'var(--ui-color-surface-sunken)',
  borderColor: 'var(--ui-color-border)',
  color: 'var(--ui-color-text-secondary)',
  fontSize: 12,
  fontWeight: 550,
} as const

function ConnectionEmptyState({ title }: { title: string }) {
  return <div style={{ display: 'grid', justifyItems: 'center', textAlign: 'center', gap: 10, padding: '48px 24px' }}>
    <div aria-hidden="true" style={{ width: 48, height: 48, borderRadius: 14, display: 'grid', placeItems: 'center', background: 'var(--ui-color-surface)', border: '1px solid var(--ui-color-border)', boxShadow: 'var(--ui-shadow-card)', color: 'var(--ui-color-primary)', outline: '1px dashed var(--ui-color-border-strong)', outlineOffset: 7, marginBottom: 4 }}>
      <LinkOutlined style={{ fontSize: 20 }} />
    </div>
    <div style={{ fontSize: 15, fontWeight: 650, color: 'var(--ui-color-text)' }}>{title}</div>
  </div>
}

function SystemMark({ system }: { system: EnterpriseSystem }) {
  const tone = systemTone(system.provider || system.name)
  const initials = (system.name.replace(/[a-z]/g, '').slice(0, 2) || system.name.slice(0, 2)).toUpperCase()
  return <div style={{ display: 'inline-flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
    <span aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none', width: 34, height: 34, borderRadius: 9, background: tone.bg, color: tone.fg, border: `1px solid color-mix(in srgb, ${tone.fg} 22%, transparent)`, fontWeight: 700, fontSize: 13 }}>{initials}</span>
    <span style={{ display: 'grid', gap: 2, minWidth: 0 }}>
      <strong style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 1.3, color: 'var(--ui-color-text)' }}>{system.name}</strong>
      {system.instance && <span style={{ fontSize: 12, color: 'var(--ui-color-muted)', fontFamily: 'var(--ui-font-family-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{instanceHost(system.instance)}</span>}
    </span>
  </div>
}
function CheckStatus({ connection }: { connection: EnterpriseConnection }) {
  const check = connection.lastCheck
  if (!check) return <span className={ui.pill} data-dot="true">未检查</span>
  const failed = check.outcome !== 'passed'
  const denied = check.code?.endsWith('-access-denied') || check.code?.endsWith('-account-mismatch')
  const tone = !failed ? 'ok' : denied ? 'err' : 'warn'
  const label = !failed ? '正常' : denied ? '授权失效' : '检查失败'
  return <Tooltip title={`最近授权检查 · ${new Date(check.checkedAt).toLocaleString()}`}>
    <span className={ui.pill} data-dot="true" data-tone={tone}>{label}</span>
  </Tooltip>
}
function SystemStatus({ connections }: { connections: EnterpriseConnection[] }) {
  if (!connections.length) return <span className={ui.pill} data-dot="true">未授权</span>
  const failed = connections.filter(item => item.lastCheck?.outcome === 'failed').length
  if (failed) return <span className={ui.pill} data-dot="true" data-tone="err">{failed} 项检查失败</span>
  const passed = connections.filter(item => item.lastCheck?.outcome === 'passed').length
  return passed === connections.length
    ? <span className={ui.pill} data-dot="true" data-tone="ok">{passed} 项正常</span>
    : <span className={ui.pill} data-dot="true" data-tone="info">待检查</span>
}
function latestCheckText(connections: EnterpriseConnection[]): string {
  const timestamps = connections
    .map(item => item.lastCheck?.checkedAt)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .sort()
  const latest = timestamps.at(-1)
  return latest ? new Date(latest).toLocaleString() : '—'
}
function CheckFailure({ connection }: { connection: EnterpriseConnection }) {
  const code = connection.lastCheck?.code
  return connection.lastCheck?.outcome === 'failed' ? <Alert type="warning" title={code?.endsWith('-access-denied') ? '授权已失效或被拒绝，请更新 Token。' : code?.endsWith('-rate-limited') ? `${providerLabel(connection.provider)} 请求受限，请稍后检查。` : code?.endsWith('-account-mismatch') ? '授权账号与配置不一致，请更新 Token。' : code?.endsWith('-credential-corrupt') ? '保存的凭据无法读取，请更新 Token 或联系管理员。' : '最近检查未能完成，请稍后重试。'} /> : null
}
interface ConfigurationValues { name: string; token: string; projectIds: string[]; instanceUrl?: string }
function ConnectionInventory({ context, data, reload, picker, selected, onSelected, heading = true }: { context: UiMountContext; data: ConnectionList; reload(): void; heading?: boolean; picker?: boolean; selected?: EnterpriseConnection; onSelected?(id: string): void }) {
  const [systemId, setSystemId] = useState<string>(), [editing, setEditing] = useState<{ system: EnterpriseSystem; connectionId?: string; revision?: number }>(), [checking, setChecking] = useState(false), [checkError, setCheckError] = useState(''), [retryToken, setRetryToken] = useState(''), [dirty, setDirty] = useState(false), [testing, setTesting] = useState(false), [testResult, setTestResult] = useState<{ ok: boolean; text: string }>()
  const [form] = Form.useForm<ConfigurationValues>(), [editorKey, setEditorKey] = useState(0)
  const current = editing?.connectionId ? data.connections.find(item => item.connectionId === editing.connectionId) : undefined
  const operations = useConnectionOperations(context, connection => { if (connection) onSelected?.(connection.connectionId); form.resetFields(); setDirty(false); setEditing(undefined); reload() })
  const blocked = operations.busy || checking || Boolean(operations.pending)
  const canEdit = editing?.connectionId ? current?.canManage === true : data.canManage
  const stale = Boolean(current && current.revision !== editing?.revision)
  const instanceEditable = editing?.system.userConfigurableInstance === true && !editing.connectionId
  const instanceMismatch = Boolean(current && editing && (editing.system.userConfigurableInstance ? !instanceHostAllowed(current.instance, editing.system.allowedHosts) : current.instance !== editing.system.instance))
  useEffect(() => { context.setDirty(dirty || Boolean(retryToken || operations.pending)); return () => context.setDirty(false) }, [context, dirty, retryToken, operations.pending])
  const close = () => { form.resetFields(); setDirty(false); setCheckError(''); setTestResult(undefined); setEditing(undefined) }
  const open = (system: EnterpriseSystem, connection?: EnterpriseConnection) => { setEditorKey(value => value + 1); form.resetFields(); form.setFieldsValue({ name: connection?.name ?? '', token: '', projectIds: connection?.projectIds ?? [], instanceUrl: '' }); setDirty(false); setCheckError(''); setTestResult(undefined); setEditing({ system, connectionId: connection?.connectionId, revision: connection?.revision }) }
  const draftInstance = (values: ConfigurationValues): string | undefined => {
    if (!editing) return undefined
    if (instanceEditable) return normalizeInstanceUrl(String(values.instanceUrl ?? ''))
    return current?.instance ?? editing.system.instance
  }
  const check = async () => {
    if (!current || blocked || !current.canManage) return
    setChecking(true); setCheckError('')
    try { checkedConnection(await invokeConnection(context, { action: 'connection.check', connectionId: current.connectionId, expectedRevision: current.revision })); context.signal.throwIfAborted(); reload() }
    catch { if (!context.signal.aborted) setCheckError('检查未完成，请重新读取配置后重试。') }
    finally { if (!context.signal.aborted) setChecking(false) }
  }
  const testConnection = async () => {
    if (!editing || blocked || testing) return
    const values = form.getFieldsValue(), token = String(values.token ?? '').trim(), instance = draftInstance(values)
    if (!token) { setTestResult({ ok: false, text: '请先输入访问令牌' }); return }
    if (!instance) { setTestResult({ ok: false, text: '请填写 https 开头、路径为空或 /api/v4 的 API 地址' }); return }
    setTesting(true); setTestResult(undefined)
    try {
      const result = checkedConnectionTest(await invokeConnection(context, { action: 'connection.test', provider: editing.system.provider, instance, token }))
      context.signal.throwIfAborted()
      setTestResult({ ok: true, text: `连接正常 · 账号 ${result.login}` })
    } catch (error) {
      if (!context.signal.aborted) setTestResult({ ok: false, text: connectionTestFailure(error) })
    } finally { if (!context.signal.aborted) setTesting(false) }
  }
  const recovery = <>
    {operations.error && <Alert type="error" title={operations.error} />}
    {operations.pending && <div style={s.stack}>
      <Alert type="warning" title={<Space>配置操作结果待核对<Tooltip title={`操作编号：${operations.pending.operationId}`}><InfoCircleOutlined tabIndex={0} aria-label="操作编号" /></Tooltip></Space>} action={<Button aria-label="核对原操作" loading={operations.busy} disabled={checking} onClick={operations.verify}>核对原操作</Button>} />
      <Space wrap>{operations.pending.kind === 'connect' && <Input.Password aria-label="原操作的 Token" autoComplete="new-password" value={retryToken} placeholder="重新输入原 Token" onChange={event => setRetryToken(event.target.value)} />}<Button disabled={operations.busy || checking || operations.pending.kind === 'connect' && !retryToken.trim()} onClick={() => { const secret = retryToken; setRetryToken(''); operations.retry(secret) }}>重试原操作</Button></Space>
    </div>}
  </>
  const system = data.systems.find(item => item.provider === systemId)
  const selectedSystem = selected && data.systems.find(item => item.provider === selected.provider)
  const configs = (provider: string) => data.connections.filter(item => item.provider === provider)
  return <>
    {!picker && <ConnectionAssistantBinding context={context} connection={current} system={editing?.system ?? system} dialog={!!editing} canManage={canEdit} />}
    {picker ? <Space wrap>
      <Select aria-label="团队授权配置" placeholder="选择团队授权配置" value={selected?.connectionId} options={data.connections.map(item => ({ value: item.connectionId, label: `${item.name} · ${item.login}` }))} onChange={onSelected} disabled={blocked} style={{ minWidth: 220, maxWidth: '100%' }} />
      {selectedSystem && <Button disabled={blocked} onClick={() => open(selectedSystem, selected)}>{selected?.canManage ? '管理配置' : '查看配置'}</Button>}
      {data.canManage && data.systems.map(item => <Button key={item.provider} disabled={blocked} onClick={() => open(item)}>添加 {item.name} 团队配置</Button>)}
    </Space> : system ? <>
      <Breadcrumb items={[{ title: <Button type="link" style={{ padding: 0 }} onClick={() => setSystemId(undefined)}>企业连接</Button> }, { title: system.name }]} />
      <PageHeading title={system.name} actions={<Button type="primary" disabled={!data.canManage || blocked} onClick={() => open(system)}>添加团队配置</Button>} />
      {system.instance && <span style={{ fontSize: 12.5, color: 'var(--ui-color-muted)', fontFamily: 'var(--ui-font-family-mono)' }}>{system.instance}</span>}
      <div style={tableCardStyle}>
        <Table<EnterpriseConnection> rowKey="connectionId" pagination={{ pageSize: 20, hideOnSinglePage: true }} dataSource={configs(system.provider)} scroll={{ x: 860 }} locale={{ emptyText: <ConnectionEmptyState title="此团队尚未配置授权" /> }} columns={[
          { title: '配置名称', dataIndex: 'name', render: value => <strong style={{ fontWeight: 600, color: 'var(--ui-color-text)' }}>{value}</strong> },
          { title: '授权账号', dataIndex: 'login', render: value => <span style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 12.5, color: 'var(--ui-color-text-secondary)' }}>{value}</span> },
          ...(system.userConfigurableInstance ? [{ title: '实例地址', render: (_: unknown, item: EnterpriseConnection) => <Tooltip title={item.instance}><span style={{ display: 'block', fontFamily: 'var(--ui-font-family-mono)', fontSize: 12.5, color: 'var(--ui-color-text-secondary)' }}>{instanceHost(item.instance)}</span></Tooltip> }] : []),
          { title: '适用项目', render: (_, item) => <Space wrap size={[6, 6]}>{item.projectIds.map(id => <Tag key={id} style={configTagStyle}>{data.projects.find(project => project.projectId === id)?.name ?? id}</Tag>)}</Space> },
          { title: '最近检查', render: (_, item) => <span style={{ fontSize: 12.5, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>{item.lastCheck ? new Date(item.lastCheck.checkedAt).toLocaleString() : '—'}</span> },
          { title: '授权状态', render: (_, item) => <CheckStatus connection={item} /> },
          { title: '操作', width: 100, fixed: 'right', align: 'right', render: (_, item) => <Button size="small" autoInsertSpace={false} aria-label={item.canManage ? '管理' : '查看'} disabled={blocked} onClick={() => open(system, item)}>{item.canManage ? '管理' : '查看'}</Button> },
        ]} />
      </div>
    </> : <>
      {heading && <PageHeading title="企业连接" />}
      <div style={tableCardStyle}>
        <Table<EnterpriseSystem> rowKey="provider" pagination={false} dataSource={data.systems} scroll={{ x: 660 }} locale={{ emptyText: <ConnectionEmptyState title="企业尚未开启连接能力" /> }} columns={[
          { title: '系统', width: 280, render: (_, item) => <SystemMark system={item} /> },
          { title: '团队配置', render: (_, item) => configs(item.provider).length ? <Space wrap size={[6, 6]}>{configs(item.provider).map(connection => <Tag key={connection.connectionId} style={configTagStyle}>{connection.name}</Tag>)}</Space> : <span style={{ color: 'var(--ui-color-muted)', fontSize: 13 }}>未配置</span> },
          { title: '授权状态', width: 150, render: (_, item) => <SystemStatus connections={configs(item.provider)} /> },
          { title: '最近检查', width: 180, render: (_, item) => <span style={{ fontSize: 12.5, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>{latestCheckText(configs(item.provider))}</span> },
          { title: '操作', width: 120, align: 'right', render: (_, item) => {
            const configured = configs(item.provider).length > 0
            return <Button size="small" autoInsertSpace={false} aria-label={configured ? '管理配置' : '配置'} disabled={blocked || !configured && !data.canManage} style={configured ? undefined : { background: 'var(--ui-color-primary-soft)', borderColor: 'transparent', color: 'var(--ui-color-primary-deep)', fontWeight: 550 }} onClick={() => configured ? setSystemId(item.provider) : open(item)}>{configured ? '管理配置' : '配置'}</Button>
          } },
        ]} />
      </div>
    </>}
    {!editing && recovery}
    <Drawer key={editorKey} open={!!editing} title={editing?.connectionId ? '管理团队配置' : '添加团队配置'} size={540} styles={{ wrapper: { maxWidth: '100vw' } }} onClose={close} destroyOnHidden closable={!operations.busy && !checking} mask={{ closable: !operations.busy && !checking }} keyboard={!operations.busy && !checking} footer={canEdit && <Space style={{ display: 'flex', justifyContent: 'flex-end' }}><Button aria-label="测试连接" loading={testing} disabled={blocked} onClick={() => void testConnection()}>测试连接</Button><Button onClick={close} disabled={operations.busy || checking}>取消</Button><Button type="primary" aria-label="验证并保存" aria-busy={operations.busy} loading={operations.busy} disabled={blocked || stale || Boolean(editing?.connectionId && !current) || instanceMismatch} onClick={() => form.submit()}>验证并保存</Button></Space>}>
      {editing && <div style={s.stack}>
        <SystemMark system={editing.system} />
        {recovery}
        {editing.connectionId && !current && <Alert type="warning" title="此配置已移除，请重新读取。" />}
        {stale && <Alert type="warning" title="配置已变化，请关闭并重新打开后操作。" />}
        {current && <>
          <div style={kvBoxStyle}>
            <span style={kvKeyStyle}>授权账号</span>
            <span style={{ ...kvValStyle, fontFamily: 'var(--ui-font-family-mono)', fontSize: 12.5 }}>{current.login}</span>
            <span style={kvKeyStyle}>授权状态</span>
            <span style={kvValStyle}><CheckStatus connection={current} /></span>
            <span style={kvKeyStyle}>维护人</span>
            <span style={kvValStyle}>{current.maintainedBy}</span>
            {current.lastCheck && <>
              <span style={kvKeyStyle}>最近检查</span>
              <span style={{ ...kvValStyle, fontVariantNumeric: 'tabular-nums', color: 'var(--ui-color-text-secondary)' }}>{new Date(current.lastCheck.checkedAt).toLocaleString()}</span>
            </>}
          </div>
          <CheckFailure connection={current} />
          {current.canManage && <Space wrap><Button loading={checking} disabled={blocked} onClick={() => void check()}>检查授权</Button><Popconfirm title="移除此团队授权配置？" description="使用此配置的项目将需要重新配置授权。" onConfirm={() => operations.write('disconnect', { ...current, revision: editing.revision! })} okText="移除" cancelText="取消" disabled={blocked || stale}><Button danger disabled={blocked || stale}>移除配置</Button></Popconfirm></Space>}
        </>}
        {checkError && <Alert type="error" title={checkError} />}
        {instanceMismatch && <Alert type="warning" title={editing.system.userConfigurableInstance ? '此配置的实例地址已不在当前允许范围，请移除旧配置后重新授权。' : '系统 API 地址已变更，请移除旧配置后重新授权。'} />}
        {testResult && <Alert type={testResult.ok ? 'success' : 'error'} title={testResult.text} />}
        <Form form={form} layout="vertical" disabled={blocked || !canEdit} onValuesChange={() => { setDirty(true); setTestResult(undefined) }} onFinish={values => {
          if (!canEdit || blocked || stale || editing.connectionId && !current) { setCheckError('配置或权限已变化，请重新读取后操作。'); return }
          const instance = draftInstance(values)
          if (!instance) { setCheckError('请检查 API 地址格式：须为 https 且路径为空或 /api/v4。'); return }
          const secret = values.token; form.setFieldValue('token', '')
          operations.write('connect', current ? { ...current, revision: editing.revision! } : undefined, secret, { provider: editing.system.provider, instance, name: values.name.trim(), projectIds: values.projectIds })
        }}>
          <Form.Item label="配置名称" name="name" rules={[{ required: true, whitespace: true, max: 120, message: '请输入配置名称（最多 120 字）' }]}><Input aria-label="配置名称" maxLength={120} /></Form.Item>
          {instanceEditable ? <Form.Item label={<Space size={4}>API 地址<Tooltip title="须为 https 地址，路径为空或 /api/v4；域名须在企业允许的实例范围内"><InfoCircleOutlined tabIndex={0} aria-label="API 地址说明" /></Tooltip></Space>} name="instanceUrl" required rules={[{ required: true, whitespace: true, message: '请输入 API 地址' }, { validator: (_, value: unknown) => normalizeInstanceUrl(String(value ?? '')) ? Promise.resolve() : Promise.reject(new Error('须为 https 地址，路径为空或 /api/v4')) }]}><Input aria-label="API 地址" placeholder="https://codehub-dev.corp.example" maxLength={2048} /></Form.Item>
            : <Form.Item label="API 地址" tooltip="由企业部署配置提供"><Input aria-label="系统 API 地址" value={current?.instance ?? editing.system.instance} disabled /></Form.Item>}
          {canEdit && <Form.Item label={current ? '新访问令牌' : '个人访问令牌'} name="token" rules={[{ required: true, whitespace: true, message: '请输入访问令牌' }]}><Input.Password aria-label={`${providerLabel(editing.system.provider)} 访问令牌`} autoComplete="new-password" maxLength={4096} /></Form.Item>}
          <Form.Item label="适用项目" name="projectIds" rules={[{ required: true, type: 'array', min: 1, max: 50, message: '请选择适用项目（最多 50 个）' }]}><Select aria-label="适用项目" mode="multiple" options={data.projects.map(project => ({ value: project.projectId, label: project.name, disabled: !project.canManage }))} /></Form.Item>
        </Form>
      </div>}
    </Drawer>
  </>
}
function ConnectionPickerContents({ context, data, reload, children }: { context: UiMountContext; data: ConnectionList; reload(): void; children(connection: EnterpriseConnection): ReactNode }) {
  const [selected, select] = useState(() => data.connections[0]?.connectionId)
  const connection = data.connections.find(item => item.connectionId === selected)
  return <div style={s.stack}>
    <ConnectionInventory context={context} data={data} reload={reload} picker selected={connection} onSelected={select} />
    {!connection && <Empty description={selected ? '所选团队配置已不可用，请重新选择' : '此项目尚无可用的团队授权配置'} />}
    {connection && <div key={`${data.teamId}:${connection.connectionId}:${connection.revision}`}>{children(connection)}</div>}
  </div>
}
export function ConnectionPicker({ context, children }: { context: UiMountContext; children(connection: EnterpriseConnection): ReactNode }) {
  const teamId = connectionTeamId(context), input = context.regionInput as { projectId?: string } | undefined, projectId = input?.projectId ?? context.projectId
  const query = useRead(context, `team-connections:${teamId}:${projectId}`, signal => invokeConnection(context, { action: 'connection.list', projectId }, signal).then(value => checkedConnections(value, teamId)))
  return <ReadView state={query.state} retry={query.reload}>{data => <ConnectionPickerContents key={`${teamId}:${projectId}`} context={context} data={data} reload={query.reload}>{children}</ConnectionPickerContents>}</ReadView>
}

export function ConnectionManagement({ context, heading = true }: { context: UiMountContext; heading?: boolean }) {
  const teamId = connectionTeamId(context)
  const query = useRead(context, `enterprise-systems:${teamId}`, signal => invokeConnection(context, { action: 'connection.list' }, signal).then(value => checkedConnections(value, teamId)))
  return <div style={s.stack}><ReadView state={query.state} retry={query.reload}>{data => <ConnectionInventory key={teamId} context={context} data={data} reload={query.reload} heading={heading} />}</ReadView></div>
}
