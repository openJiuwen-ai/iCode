// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Checkbox, Collapse, Form, Input, InputNumber, Modal, Select, Space, Tabs, Tag, Tooltip, Typography } from 'antd'
import { InfoCircleOutlined, SafetyCertificateOutlined, TeamOutlined } from '@ant-design/icons'
import { ui, type UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { checkedEnterpriseIdentity, type EmployeeCandidate, type EnterpriseIdentityCommand, type EnterpriseIdentityConfig, type EnterpriseIdentityState } from '@icode-teams/plugin-sdk/foundation/identity'
import { ownerCall, ReadView, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import { s } from '@icode-teams/plugin-sdk/ui/workspace'

const invoke = (context: UiMountContext, input: EnterpriseIdentityCommand) => ownerCall(context, 'account-access', { action: 'enterprise', input }, context.signal)
type Draft = {
  enterpriseId: string; name: string; sourceId: string; loginEnabled: boolean; directoryEnabled: boolean
  clientId: string; authorizeUrl: string; exchangeUrl: string; userinfoUrl: string; userinfoMethod: 'get' | 'post'; callbackHost: '127.0.0.1' | 'localhost'; scope: string; subjectClaims: string; displayNameClaims: string; loginEmployeeNumberClaim: string; loginDepartmentClaim: string
  tokenUrl: string; personUrl: string; appId: string; tenantId: string; subjectClaim: string; employeeNumberClaim: string; displayNameClaim: string; departmentClaims: string; timeoutMs: number
}
const draftOf = (config: EnterpriseIdentityConfig | null): Draft => ({
  enterpriseId: config?.enterpriseId ?? 'default', name: config?.name ?? '', sourceId: config?.sourceId ?? 'oauth', loginEnabled: Boolean(config?.login), directoryEnabled: Boolean(config?.directory),
  clientId: config?.login?.clientId ?? '', authorizeUrl: config?.login?.authorizeUrl ?? '', exchangeUrl: config?.login?.exchangeUrl ?? '', userinfoUrl: config?.login?.userinfoUrl ?? '', userinfoMethod: config?.login?.userinfoMethod ?? 'post', callbackHost: config?.login?.callbackHost ?? '127.0.0.1', scope: config?.login?.scope ?? '', subjectClaims: config?.login?.subjectClaims.join(',') ?? 'uid', displayNameClaims: config?.login?.displayNameClaims.join(',') ?? 'name',
  loginEmployeeNumberClaim: config?.login?.employeeNumberClaim ?? '', loginDepartmentClaim: config?.login?.departmentClaim ?? '',
  tokenUrl: config?.directory?.tokenUrl ?? '', personUrl: config?.directory?.personUrl ?? '', appId: config?.directory?.appId ?? '', tenantId: config?.directory?.tenantId ?? '', subjectClaim: config?.directory?.subjectClaim ?? 'uid', employeeNumberClaim: config?.directory?.employeeNumberClaim ?? 'employee_number', displayNameClaim: config?.directory?.displayNameClaim ?? 'cn_name', departmentClaims: (config?.directory?.departmentClaims ?? (config?.directory?.departmentClaim ? [config.directory.departmentClaim] : ['depart1_name', 'depart2_name', 'depart3_name', 'depart4_name', 'depart5_name', 'depart6_name'])).join(','), timeoutMs: config?.directory?.timeoutMs ?? 5000,
})
function configOf(draft: Draft): EnterpriseIdentityConfig {
  const paths = (value: string) => value.split(',').map(item => item.trim()).filter(Boolean)
  return checkedEnterpriseIdentity({ enterpriseId: draft.enterpriseId.trim(), name: draft.name.trim(), sourceId: draft.sourceId.trim(),
    ...(draft.loginEnabled ? { login: { name: draft.name.trim(), clientId: draft.clientId.trim(), authorizeUrl: draft.authorizeUrl.trim(), exchangeUrl: draft.exchangeUrl.trim(), userinfoUrl: draft.userinfoUrl.trim(), userinfoMethod: draft.userinfoMethod, callbackHost: draft.callbackHost, ...(draft.scope.trim() ? { scope: draft.scope.trim() } : {}), subjectClaims: paths(draft.subjectClaims), displayNameClaims: paths(draft.displayNameClaims), ...(draft.loginEmployeeNumberClaim.trim() ? { employeeNumberClaim: draft.loginEmployeeNumberClaim.trim() } : {}), ...(draft.loginDepartmentClaim.trim() ? { departmentClaim: draft.loginDepartmentClaim.trim() } : {}) } } : {}),
    ...(draft.directoryEnabled ? { directory: { provider: 'his', tokenUrl: draft.tokenUrl.trim(), personUrl: draft.personUrl.trim(), appId: draft.appId.trim(), tenantId: draft.tenantId.trim(), subjectClaim: draft.subjectClaim.trim(), employeeNumberClaim: draft.employeeNumberClaim.trim(), displayNameClaim: draft.displayNameClaim.trim(), departmentClaims: paths(draft.departmentClaims), timeoutMs: draft.timeoutMs } } : {}),
  })
}
function Credential({ configured, name }: { configured: boolean; name: string }) {
  return <Tooltip title={`由服务管理员在服务端配置 ${name}`}><Space><Tag color={configured ? 'success' : undefined}>{configured ? '凭据已配置' : '凭据待配置'}</Tag><InfoCircleOutlined tabIndex={0} aria-label="凭据配置方式" /></Space></Tooltip>
}
function Editor({ context, value, close, saved }: { context: UiMountContext; value: EnterpriseIdentityState; close(): void; saved(): void }) {
  const [draft, setDraft] = useState(() => draftOf(value.config)), [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [uncertain, setUncertain] = useState(false)
  const pending = useRef<Extract<EnterpriseIdentityCommand, { action: 'save' }> | undefined>(undefined)
  const locked = useRef(false)
  useEffect(() => { context.setDirty(dirty); return () => context.setDirty(false) }, [context, dirty])
  const update = <K extends keyof Draft>(key: K, input: Draft[K]) => { setDraft(previous => ({ ...previous, [key]: input })); setDirty(true) }
  const field = (key: { [K in keyof Draft]: Draft[K] extends string ? K : never }[keyof Draft], label: string) => <Form.Item label={label}><Input aria-label={label} value={draft[key]} disabled={busy || uncertain} onChange={event => update(key, event.target.value as Draft[typeof key])} autoComplete="off" /></Form.Item>
  const save = async () => {
    if (locked.current) return
    locked.current = true; setBusy(true); setError('')
    try {
      pending.current ??= { action: 'save', config: configOf(draft), expectedRevision: value.revision, operationId: crypto.randomUUID() }
      await invoke(context, pending.current)
      context.signal.throwIfAborted(); pending.current = undefined; context.setDirty(false); saved()
    } catch (cause) {
      if (!context.signal.aborted) {
        const status = (cause as { status?: number }).status
        if (status && status < 500) pending.current = undefined
        setUncertain(pending.current !== undefined)
        setError(failureMessage(cause))
      }
    } finally { locked.current = false; if (!context.signal.aborted) setBusy(false) }
  }
  return <Modal centered width={760} title="企业身份配置" open onCancel={close} closable={!busy} mask={{ closable: !busy && !dirty }} keyboard={!busy} destroyOnHidden footer={<Space><Button disabled={busy} onClick={close}>取消</Button><Button type="primary" loading={busy} disabled={!dirty} onClick={() => void save()}>{uncertain ? '重试保存' : '保存配置'}</Button></Space>}>
    <Form layout="vertical" style={{ maxHeight: '65vh', overflowY: 'auto' }}>
      {error && <Alert type="error" title={error} />}
      {uncertain && <Alert type="warning" title="保存结果待核对，请重试原操作" />}
      {field('name', '企业名称')}
      <Tabs items={[
        { key: 'login', label: '企业登录', children: <>
          <Space style={{ marginBottom: 'var(--ui-space-block)' }}><Checkbox checked={draft.loginEnabled} disabled={busy || uncertain} onChange={event => { update('loginEnabled', event.target.checked); if (!event.target.checked) update('directoryEnabled', false) }}>启用企业登录</Checkbox><Credential configured={value.credentials.login} name="ICODE_ACCOUNT_OAUTH_SECRET" /></Space>
          {draft.loginEnabled && <>{field('clientId', '登录应用 ID')}{field('authorizeUrl', '授权地址')}{field('exchangeUrl', '令牌地址')}{field('userinfoUrl', '用户信息地址')}
            <Collapse ghost items={[{ key: 'mapping', label: '身份映射与回调', children: <>
              {field('enterpriseId', '企业标识')}{field('sourceId', '身份源标识')}{field('subjectClaims', '登录身份字段')}{field('displayNameClaims', '登录姓名字段')}{field('loginEmployeeNumberClaim', '登录工号字段（可选）')}{field('loginDepartmentClaim', '登录部门字段（可选）')}{field('scope', '授权范围')}
              <Form.Item label="用户信息请求方式"><Select aria-label="用户信息请求方式" value={draft.userinfoMethod} disabled={busy || uncertain} onChange={input => update('userinfoMethod', input)} options={[{ value: 'post', label: 'POST' }, { value: 'get', label: 'GET' }]} /></Form.Item>
              <Form.Item label="本机回调地址"><Select aria-label="本机回调地址" value={draft.callbackHost} disabled={busy || uncertain} onChange={input => update('callbackHost', input)} options={[{ value: '127.0.0.1', label: '127.0.0.1' }, { value: 'localhost', label: 'localhost' }]} /></Form.Item>
            </> }]} />
          </>}
        </> },
        { key: 'directory', label: '人员目录', children: <>
          <Space style={{ marginBottom: 'var(--ui-space-block)' }}><Checkbox checked={draft.directoryEnabled} disabled={!draft.loginEnabled || busy || uncertain} onChange={event => update('directoryEnabled', event.target.checked)}>启用 HIS 人员目录</Checkbox><Credential configured={value.credentials.directory} name="ICODE_ACCOUNT_DIRECTORY_SECRET" /></Space>
          {draft.directoryEnabled && <>{field('appId', '目录应用 ID')}{field('tenantId', '企业租户 ID')}{field('tokenUrl', '目录令牌地址')}{field('personUrl', '人员查询地址')}
            <Collapse ghost items={[{ key: 'mapping', label: '字段映射与超时', children: <>
              {field('subjectClaim', '目录身份字段')}{field('employeeNumberClaim', '工号字段')}{field('displayNameClaim', '姓名字段')}{field('departmentClaims', '部门字段（自上而下，逗号分隔，取末级非空）')}
              <Form.Item label="查询超时（毫秒）"><InputNumber aria-label="查询超时（毫秒）" min={100} max={8000} value={draft.timeoutMs} disabled={busy || uncertain} onChange={input => { if (input !== null) update('timeoutMs', input) }} /></Form.Item>
            </> }]} />
          </>}
        </> },
      ]} />
    </Form>
  </Modal>
}
function IdentityDetails({ context, value, reload }: { context: UiMountContext; value: EnterpriseIdentityState; reload(): void }) {
  const { message } = App.useApp(), [editing, setEditing] = useState(false), [employeeNumber, setEmployeeNumber] = useState(''), [result, setResult] = useState<EmployeeCandidate>(), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const check = async (kind: 'login' | 'directory') => {
    if (busy) return
    setBusy(true); setError(''); setResult(undefined)
    try {
      const response = await invoke(context, { action: 'check', kind, expectedRevision: value.revision, ...(kind === 'directory' ? { employeeNumber: employeeNumber.trim() } : {}) }) as { outcome: string; employee?: EmployeeCandidate }
      context.signal.throwIfAborted()
      if (kind === 'login') { if (response.outcome !== 'configuration-ready') throw new Error('企业登录检查结果无效'); void message.info('配置就绪，可在登录页验证企业登录') }
      else { if (response.outcome !== 'passed' || !response.employee) throw new Error('目录查询检查结果无效'); setResult(response.employee) }
    } catch (cause) { if (!context.signal.aborted) setError(failureMessage(cause)) }
    finally { if (!context.signal.aborted) setBusy(false) }
  }
  const cardStyle = {
    background: 'var(--ui-color-surface)',
    border: 'var(--ui-border-block)',
    borderRadius: 'var(--ui-radius-card)',
    boxShadow: 'var(--ui-shadow-block)',
    padding: '18px 20px',
    display: 'grid',
    gap: 14,
  } as const
  const kvGridStyle = {
    display: 'grid',
    gridTemplateColumns: '116px minmax(0, 1fr)',
    gap: '8px 16px',
    padding: '12px 14px',
    borderRadius: 'var(--ui-radius)',
    background: 'var(--ui-color-surface-sunken)',
    border: '1px solid var(--ui-color-border)',
    fontSize: 13,
    alignItems: 'baseline',
  } as const
  const kvKeyStyle = { color: 'var(--ui-color-muted)', fontSize: 12.5, fontWeight: 500 } as const
  const kvValStyle = { color: 'var(--ui-color-text)', fontFamily: 'var(--ui-font-family-mono)', fontSize: 12.5, minWidth: 0, overflowWrap: 'anywhere' as const } as const
  const login = value.config?.login
  const directory = value.config?.directory
  return <div style={{ display: 'grid', gap: 16, maxWidth: 880 }}>
    <div style={s.between}>
      <Typography.Title level={4} style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: '-0.01em' }}>{value.config?.name ?? '企业身份'}</Typography.Title>
      {value.canManage && <Button type="primary" onClick={() => setEditing(true)}>配置接入</Button>}
    </div>
    <div style={cardStyle}>
      <div style={s.between}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <span aria-hidden="true" className={ui.iconTile} style={{ width: 34, height: 34, borderRadius: 9, ['--ui-tile-tone' as string]: 'var(--ui-color-primary)' }}>
            <SafetyCertificateOutlined style={{ fontSize: 16 }} />
          </span>
          <Space size={10} wrap>
            <strong style={{ fontSize: 14, fontWeight: 650, color: 'var(--ui-color-text)' }}>企业登录</strong>
            <span className={ui.pill} data-dot="true" data-tone={login ? 'ok' : undefined}>{login ? '已启用' : '未配置'}</span>
          </Space>
        </div>
        {value.canManage && login && <Button size="small" loading={busy} onClick={() => void check('login')}>检查配置</Button>}
      </div>
      {login && <div style={kvGridStyle}>
        <span style={kvKeyStyle}>登录应用 ID</span><span style={kvValStyle}>{login.clientId}</span>
        <span style={kvKeyStyle}>授权地址</span><span style={kvValStyle}>{login.authorizeUrl}</span>
        <span style={kvKeyStyle}>本机回调地址</span><span style={kvValStyle}>{login.callbackHost}</span>
        <span style={kvKeyStyle}>服务端凭据</span><span><Credential configured={value.credentials.login} name="ICODE_ACCOUNT_OAUTH_SECRET" /></span>
      </div>}
    </div>
    <div style={cardStyle}>
      <div style={s.between}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <span aria-hidden="true" className={ui.iconTile} style={{ width: 34, height: 34, borderRadius: 9, ['--ui-tile-tone' as string]: 'var(--ui-color-remote-teal)' }}>
            <TeamOutlined style={{ fontSize: 16 }} />
          </span>
          <Space size={10} wrap>
            <strong style={{ fontSize: 14, fontWeight: 650, color: 'var(--ui-color-text)' }}>人员目录</strong>
            <span className={ui.pill} data-dot="true" data-tone={directory ? 'info' : undefined}>{directory ? 'HIS' : '本地账号'}</span>
          </Space>
        </div>
      </div>
      {directory && <div style={kvGridStyle}>
        <span style={kvKeyStyle}>目录应用 ID</span><span style={kvValStyle}>{directory.appId}</span>
        <span style={kvKeyStyle}>企业租户 ID</span><span style={kvValStyle}>{directory.tenantId}</span>
        <span style={kvKeyStyle}>查询超时</span><span style={{ ...kvValStyle, fontVariantNumeric: 'tabular-nums' }}>{directory.timeoutMs} ms</span>
        <span style={kvKeyStyle}>服务端凭据</span><span><Credential configured={value.credentials.directory} name="ICODE_ACCOUNT_DIRECTORY_SECRET" /></span>
      </div>}
      {value.canManage && directory && <Space.Compact block><Input aria-label="测试工号" placeholder="输入工号测试目录" value={employeeNumber} onChange={event => { setEmployeeNumber(event.target.value); setResult(undefined) }} onPressEnter={() => void check('directory')} disabled={busy} /><Button loading={busy} disabled={employeeNumber.trim().length < 3} onClick={() => void check('directory')}>查询测试</Button></Space.Compact>}
      {result && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '10px 14px', borderRadius: 'var(--ui-radius)', background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-border)' }}>
        <Space size={12} wrap>
          <strong style={{ fontSize: 13.5, color: 'var(--ui-color-text)' }}>{result.displayName}</strong>
          <span style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 12.5, color: 'var(--ui-color-text-secondary)' }}>{result.employeeNumber}</span>
          <span style={{ fontSize: 13, color: 'var(--ui-color-muted)' }}>{result.department}</span>
        </Space>
        <span className={ui.pill} data-dot="true" data-tone="ok">查询通过</span>
      </div>}
    </div>
    {error && <Alert type="error" title={error} />}
    {editing && <Editor context={context} value={value} close={() => setEditing(false)} saved={() => { setEditing(false); reload(); void message.success('企业配置已生效') }} />}
  </div>
}
export function EnterpriseIdentityPanel({ context }: { context: UiMountContext }) {
  const query = useRead(context, 'enterprise-identity', async () => {
    const value = await invoke(context, { action: 'get' }) as EnterpriseIdentityState
    if (!value || !Number.isSafeInteger(value.revision) || typeof value.canManage !== 'boolean' || typeof value.credentials?.login !== 'boolean' || typeof value.credentials?.directory !== 'boolean') throw new Error('企业身份状态格式无效')
    if (value.config !== null) checkedEnterpriseIdentity(value.config)
    return value
  })
  return <App><ReadView state={query.state} retry={query.reload}>{value => <IdentityDetails key={value.revision} context={context} value={value} reload={query.reload} />}</ReadView></App>
}
