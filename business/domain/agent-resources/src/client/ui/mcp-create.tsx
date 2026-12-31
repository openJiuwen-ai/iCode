// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useState } from 'react'
import { Alert, AutoComplete, Button, Collapse, Descriptions, Form, Input, Modal, Select, Space, Tooltip, Upload } from 'antd'
import { DownOutlined } from '@ant-design/icons'
import type { McpImportForm, McpImportPreview } from '../../shared/mcp-import-contract.js'
import type { SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export interface McpUploadResult { contractVersion: 1; token: string; form: McpImportForm; entries: string[]; issue?: string }
interface Props {
  initial?: { localId: string; expectedResourceRevision: string; form: McpImportForm }
  call<T>(command: Record<string, unknown>): Promise<T>
  upload(file: File): Promise<McpUploadResult>
  check(): void
  saved(): Promise<void>
  close(): void
}
export function mcpEditingForm(resource: SharedConfigurationResource): McpImportForm {
  if (resource.payload.kind !== 'mcp') throw new Error('资源不是 MCP')
  const payload = resource.payload, distribution = payload.distribution
  const common = { name: resource.name, description: resource.description, args: payload.args, env: payload.env, headers: payload.headers }
  if (payload.transport === 'http') return { ...common, type: 'http', url: payload.url }
  if (distribution?.type === 'npm' || distribution?.type === 'pypi') return { ...common, type: distribution.type, packageName: distribution.name, packageVersion: distribution.version, ...(distribution.type === 'pypi' ? { entry: distribution.entry } : {}) }
  if (distribution?.type === 'bundle') return { ...common, type: distribution.format === 'mcpb' ? 'mcpb' : 'bundle', runtime: distribution.runtime, entry: distribution.entry, platform: distribution.platform, platforms: distribution.platforms, arch: distribution.arch, runtimeVersion: distribution.runtimeVersion, upstreamVersion: distribution.version }
  throw new Error('此本机连接不能直接编辑为共享程序，请重新导入完整程序')
}
type Receipt = { state: 'completed'; resource: { id: string; name: string }; warnings?: string[] } | { state: 'unconfirmed'; message: string } | { state: 'not-started' } | { state: 'failed'; message: string; warnings?: string[] }
const formats = [{ value: 'auto', label: '自动识别 JSON / MCPB / 程序包' }, { value: 'http', label: 'HTTP 服务地址' }, { value: 'npm', label: 'npm 包引用' }, { value: 'pypi', label: 'PyPI 包引用' }, { value: 'mcpb', label: 'MCPB 程序包' }, { value: 'bundle', label: 'ZIP / 单文件程序' }]
export function newMcpOperationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function McpCreate(props: Props) {
  const [form, setForm] = useState<McpImportForm>(props.initial?.form ?? { type: 'auto', name: '' })
  const [token, setToken] = useState<string>(), [entries, setEntries] = useState<string[]>([])
  const [preview, setPreview] = useState<McpImportPreview>(), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [operationId, setOperationId] = useState<string>(), [unconfirmed, setUnconfirmed] = useState(false)
  const [completed, setCompleted] = useState(false)
  const [argsText, setArgsText] = useState(JSON.stringify(form.args ?? [], null, 2)), [envText, setEnvText] = useState(JSON.stringify(form.env ?? {}, null, 2)), [headersText, setHeadersText] = useState(JSON.stringify(form.headers ?? {}, null, 2))
  const change = <K extends keyof McpImportForm>(key: K, value: McpImportForm[K]) => { setPreview(undefined); setForm(current => ({ ...current, [key]: value })) }
  const run = async (work: () => Promise<void>) => { setBusy(true); setError(''); try { props.check(); await work() } catch (error) { setError(failureMessage(error)) } finally { setBusy(false) } }
  const finish = async (receipt: Receipt) => {
    props.check()
    if (receipt.state === 'failed') { setUnconfirmed(false); setOperationId(undefined); setPreview(undefined); setError([receipt.message, ...receipt.warnings ?? []].join('；')); return }
    if (receipt.state !== 'completed') { setUnconfirmed(true); setError(receipt.state === 'unconfirmed' ? receipt.message : '尚未查到导入记录，请稍后核对；不要重复创建'); return }
    setCompleted(true); setToken(undefined); setUnconfirmed(false)
    try { await props.saved() } catch (error) { throw new Error(`MCP 已保存，列表刷新失败：${failureMessage(error)}；关闭后重新刷新即可`) }
    if (receipt.warnings?.length) { setError('MCP 已保存；' + receipt.warnings.join('；')); return }
    props.close()
  }
  const inspect = () => run(async () => {
    const parse = (value: string, label: string) => { try { return JSON.parse(value) } catch { throw new Error(`${label}的 JSON 格式有误，请检查引号、括号与逗号`) } }
    const value = await props.call<McpImportPreview>({ action: 'local.mcp.preview', ...(props.initial ? { localId: props.initial.localId, expectedResourceRevision: props.initial.expectedResourceRevision } : {}), ...(token ? { token } : {}), form: { ...form, args: parse(argsText, '启动参数'), env: parse(envText, '环境变量'), headers: parse(headersText, '请求头') } })
    props.check()
    if (value.contractVersion !== 1 || !/^[a-f0-9]{64}$/.test(value.reviewedHash) || value.definition.category !== 'mcp') throw new Error('MCP 预览回复无效，请检查组件版本')
    setPreview(value); setForm(value.form)
    setArgsText(JSON.stringify(value.form.args ?? [], null, 2)); setEnvText(JSON.stringify(value.form.env ?? {}, null, 2)); setHeadersText(JSON.stringify(value.form.headers ?? {}, null, 2))
  })
  const confirm = () => run(async () => {
    if (!preview) return
    const id = operationId ?? newMcpOperationId(); setOperationId(id)
    let receipt: Receipt
    try { receipt = await props.call<Receipt>({ action: 'local.mcp.confirm', ...(props.initial ? { localId: props.initial.localId } : {}), ...(token ? { token } : {}), form: preview.form, reviewedHash: preview.reviewedHash, expectedRevision: preview.catalogRevision, operationId: id }) }
    catch (error) {
      let status: Receipt
      try { status = await props.call<Receipt>({ action: 'local.mcp.status', operationId: id }) }
      catch (queryError) {
        setUnconfirmed(true)
        throw new AggregateError([error, queryError], `导入结果尚未确认，操作编号 ${id}；请点击“核对结果”`)
      }
      if (status.state === 'not-started') {
        setOperationId(undefined); setUnconfirmed(false)
        throw error
      }
      setUnconfirmed(true)
      receipt = status
    }
    await finish(receipt)
  })
  const upload = (file: File) => {
    void run(async () => {
      if (token) await props.call({ action: 'local.mcp.discard', token })
      const result = await props.upload(file)
      props.check()
      if (result.contractVersion !== 1 || typeof result.token !== 'string' || !Array.isArray(result.entries)) throw new Error('上传回复无效')
      setToken(result.token); setEntries(result.entries); setForm({ ...result.form, ...(props.initial ? { name: props.initial.form.name } : {}) }); setPreview(undefined); setError(result.issue ?? '')
      setArgsText(JSON.stringify(result.form.args ?? [], null, 2)); setEnvText(JSON.stringify(result.form.env ?? {}, null, 2)); setHeadersText(JSON.stringify(result.form.headers ?? {}, null, 2))
    })
    return false
  }
  const cancel = () => { void run(async () => { if (token && !completed) await props.call({ action: 'local.mcp.discard', token }); props.close() }) }
  const packageType = form.type === 'npm' || form.type === 'pypi', bundleType = form.type === 'bundle' || form.type === 'mcpb'
  return <Modal open title={props.initial ? '编辑 MCP' : '创建 MCP'} modalRender={content => <div data-no-copy="">{content}</div>} width={620} onCancel={cancel} mask={{ closable: false }} closable={!busy} footer={<Space>
    <Button disabled={busy} onClick={cancel}>{completed ? '关闭' : '取消'}</Button>
    {completed ? null : unconfirmed ? <Button type="primary" loading={busy} onClick={() => void run(async () => { await finish(await props.call<Receipt>({ action: 'local.mcp.status', operationId })) })}>核对结果</Button>
      : preview ? <><Button disabled={busy} onClick={() => setPreview(undefined)}>返回修改</Button><Button type="primary" loading={busy} onClick={() => void confirm()}>{props.initial ? '确认更新' : '确认添加'}</Button></>
        : <Button type="primary" loading={busy} onClick={() => void inspect()}>识别并预览</Button>}
  </Space>}>
    {error && <Alert type={completed ? 'warning' : 'error'} showIcon description={error} style={{ marginBottom: 'var(--ui-space-2)' }} />}
    {preview?.notice && <Alert type="info" showIcon title={preview.notice} style={{ marginBottom: 'var(--ui-space-2)' }} />}
    {preview ? <Descriptions column={1} bordered size="small" items={[
      { key: 'name', label: '名称', children: preview.definition.name }, { key: 'format', label: '形式', children: preview.format },
      ...(preview.fileCount ? [{ key: 'files', label: <Tooltip title="全部程序文件会随发布共享，请先检查源码与附件中是否含有密码、令牌或个人数据。">程序文件 ⓘ</Tooltip>, children:
        <details><summary>{preview.fileCount} 个 · {(preview.bytes / 1024 / 1024).toFixed(2)} MiB{preview.additionalBytes !== undefined && ` · 保存时另需 ${preview.additionalBytes.toLocaleString()} 字节`}</summary>
          <pre style={{ maxHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview.filePaths?.join('\n')}</pre></details> }] : []),
      { key: 'requirements', label: props.initial ? <Tooltip title="编辑资源不会自动更新已经应用的 Agent，需要在资源卡片中另行同步。">运行要求 ⓘ</Tooltip> : '运行要求', children: preview.requirements },
      { key: 'definition', label: <Tooltip title="仅完成结构与文件检查；没有运行上传程序，也不代表已验证可用。参数将随发布公开，凭据与本机参数请使用引用。">连接描述 ⓘ</Tooltip>, children: <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 }}>{JSON.stringify(preview.definition.payload, null, 2)}</pre> },
    ]} /> : <Form layout="vertical" disabled={busy || unconfirmed}>
      <Form.Item label="资源形式"><Select aria-label="资源形式" value={form.type} options={formats} onChange={value => change('type', value)} /></Form.Item>
      <Form.Item label="上传配置或程序"><Upload.Dragger maxCount={1} accept=".json,.zip,.mcpb,.js,.mjs,.cjs,.py,.exe" beforeUpload={upload} showUploadList={false} disabled={busy}><p>{token ? '文件已上传，点击可替换' : '选择 JSON、MCPB、ZIP 或单文件程序'}</p></Upload.Dragger></Form.Item>
      <Form.Item label="MCP 名称" required><Input aria-label="MCP 名称" disabled={!!props.initial} value={form.name} onChange={event => change('name', event.target.value)} /></Form.Item>
      {form.type === 'auto' && <><Form.Item label="连接 JSON"><Input.TextArea aria-label="连接 JSON" rows={4} value={form.config} onChange={event => change('config', event.target.value)} /></Form.Item><Form.Item label="服务名称（JSON 包含多个服务时）"><Input value={form.serverName} onChange={event => change('serverName', event.target.value)} /></Form.Item></>}
      {form.type === 'http' && <Form.Item label="HTTP 地址" required><Input aria-label="HTTP 地址" value={form.url} onChange={event => change('url', event.target.value)} /></Form.Item>}
      {packageType && <><Form.Item label="包名" required><Input aria-label="包名" value={form.packageName} onChange={event => change('packageName', event.target.value)} /></Form.Item><Form.Item label="固定版本" required><Input aria-label="固定版本" value={form.packageVersion} placeholder="例如 1.2.3" onChange={event => change('packageVersion', event.target.value)} /></Form.Item></>}
      {bundleType && <Form.Item label="程序类型" required><Select aria-label="程序类型" value={form.runtime} options={[{ value: 'node', label: 'Node.js' }, { value: 'python', label: 'Python' }, { value: 'binary', label: '编译好的可执行程序' }]} onChange={value => change('runtime', value)} /></Form.Item>}
      {(bundleType || form.type === 'pypi') && <Form.Item label={form.type === 'pypi' ? '启动命令' : '包内入口文件'} required>
        {bundleType ? <AutoComplete<string> aria-label="入口" value={form.entry} options={entries.map(value => ({ value }))} suffix={entries.length ? <DownOutlined /> : null} showSearch={{ filterOption: (input, option) => String(option?.value ?? '').toLowerCase().includes(input.toLowerCase()) }} onChange={value => change('entry', value)} />
          : <Input aria-label="入口" value={form.entry} onChange={event => change('entry', event.target.value)} />}
      </Form.Item>}
      {bundleType && <Space align="start"><Form.Item label="适用系统"><Select aria-label="适用系统" style={{ minWidth: 160 }} value={form.platform ?? ''} options={[{ value: '', label: '未限制系统' }, { value: 'win32', label: 'Windows' }, { value: 'linux', label: 'Linux' }, { value: 'darwin', label: 'macOS' }]} onChange={value => change('platform', (value || undefined) as McpImportForm['platform'])} /></Form.Item><Form.Item label="处理器"><Select aria-label="处理器" style={{ minWidth: 140 }} value={form.arch ?? ''} options={[{ value: '', label: '未限制处理器' }, { value: 'x64', label: 'x64' }, { value: 'arm64', label: 'ARM64' }]} onChange={value => change('arch', (value || undefined) as McpImportForm['arch'])} /></Form.Item></Space>}
      <Collapse items={[{ key: 'advanced', label: '启动参数、环境变量与说明', children: <>
        <Form.Item label="参数（JSON 数组，随发布公开）"><Input.TextArea aria-label="启动参数" rows={3} value={argsText} onChange={event => setArgsText(event.target.value)} /></Form.Item>
        <Form.Item label="环境变量（JSON 对象）"><Input.TextArea aria-label="环境变量" rows={3} value={envText} onChange={event => setEnvText(event.target.value)} /></Form.Item>
        {form.type === 'http' && <Form.Item label="请求头（JSON 对象）"><Input.TextArea aria-label="请求头" rows={3} value={headersText} onChange={event => setHeadersText(event.target.value)} /></Form.Item>}
        <Form.Item label="说明"><Input.TextArea value={form.description} onChange={event => change('description', event.target.value)} /></Form.Item>
      </> }]} />
    </Form>}
  </Modal>
}
