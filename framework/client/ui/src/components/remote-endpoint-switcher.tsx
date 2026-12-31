// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeClipboardText } from '../contracts/context-menu.js'
import { useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Alert,
  App as AntdApp,
  Button,
  Checkbox,
  Collapse,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Modal,
  Popover,
  Segmented,
  Select,
  Switch,
  Tag,
  Tooltip,
  type MenuProps,
} from 'antd'
import {
  CheckOutlined,
  CloudServerOutlined,
  CodeOutlined,
  ContainerOutlined,
  CopyOutlined,
  DeleteOutlined,
  DesktopOutlined,
  EditOutlined,
  FileTextOutlined,
  InfoCircleOutlined,
  KeyOutlined,
  LockOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  SyncOutlined,
  UserOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import {
  LOCAL_ENDPOINT_ID,
  type RemoteDeployStep,
  type RemoteEndpointColor,
  type RemoteEndpointConnectOptions,
  type RemoteEndpointInput,
  type RemoteEndpointKind,
  type RemoteEndpointStatus,
  type RemoteLocalSshKeyCandidate,
  type RemoteSshHostCandidate,
} from '../contracts/remote-endpoints.js'
import {
  REMOTE_DEPLOY_STEPS,
  REMOTE_ENDPOINT_COLOR_LABELS,
  REMOTE_ENDPOINT_COLORS,
  remoteColorSoftVar,
  remoteColorVar,
  type RemoteEndpointsController,
} from '../use-remote-endpoints.js'
import type { ProductVersionState } from '../../../../../engineering/release/contracts/product-release.js'

type ConnectionFormMode = 'key' | 'password' | 'config'

const KEY_SELECT_AUTO = '__auto__'
const KEY_SELECT_CUSTOM = '__custom__'

interface EndpointFormValues {
  name: string
  kind: RemoteEndpointKind
  color: RemoteEndpointColor
  host?: string
  user?: string
  port?: number
  keySelection?: string
  identityFile?: string
  proxyJump?: string
  sshConfigHost?: string
  configUsePassword?: boolean
  allowAuthResolveEnv: boolean
}

function sshSummary(status: RemoteEndpointStatus): string {
  const { user, host, port } = status.config.ssh
  const prefix = user ? `${user}@` : ''
  const suffix = port && port !== 22 ? `:${port}` : ''
  return `${prefix}${host}${suffix}`
}

function formatCandidateAddress(candidate: RemoteSshHostCandidate): string {
  const userPrefix = candidate.user ? `${candidate.user}@` : ''
  const host = candidate.hostName || candidate.alias
  const portSuffix = candidate.port && candidate.port !== 22 ? `:${candidate.port}` : ''
  return `${userPrefix}${host}${portSuffix}`
}

function buildSshCopyIdCommand(
  pubKeyPath: string | undefined,
  user: string | undefined,
  host: string | undefined,
  port: number | undefined,
): string {
  const safeHost = host?.trim() || '<host>'
  const safeUser = user?.trim()
  const target = safeUser ? `${safeUser}@${safeHost}` : safeHost
  const portFlag = port && port !== 22 ? ` -p ${port}` : ''
  const keyFlag = pubKeyPath ? ` -i ${pubKeyPath}` : ''
  return `ssh-copy-id${keyFlag}${portFlag} ${target}`
}

function deployStepIndex(step: RemoteDeployStep | undefined, state: RemoteEndpointStatus['state']): number {
  if (step) {
    const idx = REMOTE_DEPLOY_STEPS.findIndex(item => item.key === step)
    if (idx >= 0) return idx
  }
  if (state === 'connecting') return 0
  if (state === 'syncing') return 1
  if (state === 'starting') return 2
  if (state === 'connected') return 3
  return -1
}

function endpointDotColor(status: RemoteEndpointStatus): string {
  if (status.state === 'connected') return remoteColorVar(status.config.color)
  if (
    status.state === 'connecting'
    || status.state === 'syncing'
    || status.state === 'starting'
    || status.state === 'takeover-required'
    || status.state === 'version-mismatch'
    || status.state === 'rebuilt'
  ) {
    return 'var(--ui-color-warning)'
  }
  return 'var(--ui-color-danger)'
}

function errorCodeOf(cause: unknown): string | undefined {
  const code = (cause as { code?: unknown })?.code
  return typeof code === 'string' && code ? code : undefined
}

function ColorSwatchPicker({
  value,
  onChange,
  endpointName,
}: {
  value: RemoteEndpointColor
  onChange: (color: RemoteEndpointColor) => void
  endpointName?: string
}) {
  return (
    <div className="remote-color-swatches" role="radiogroup" aria-label={endpointName ? `${endpointName} 标记色` : '标记色'}>
      {REMOTE_ENDPOINT_COLORS.map(color => {
        const selected = value === color
        return (
          <button
            key={color}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={REMOTE_ENDPOINT_COLOR_LABELS[color]}
            title={REMOTE_ENDPOINT_COLOR_LABELS[color]}
            className={`remote-color-swatch${selected ? ' selected' : ''}`}
            style={{ '--ui-swatch-color': remoteColorVar(color) } as CSSProperties}
            onClick={event => {
              event.stopPropagation()
              onChange(color)
            }}
          />
        )
      })}
    </div>
  )
}

function DeployProgressStrip({ status }: { status: RemoteEndpointStatus }) {
  const current = deployStepIndex(status.deployStep, status.state)
  return (
    <div className="remote-deploy-steps" role="status" aria-label={`${status.config.name} 部署进度`}>
      {REMOTE_DEPLOY_STEPS.map((step, index) => {
        const stateClass = index < current ? 'done' : index === current ? 'active' : 'pending'
        return (
          <span key={step.key} className={`remote-deploy-step ${stateClass}`}>
            <span className="remote-deploy-step-dot" aria-hidden="true" />
            <span>{step.label}</span>
          </span>
        )
      })}
    </div>
  )
}

export function RemoteEndpointSwitcher({
  remote,
  online,
  localOnline = online,
  cloudOnline = online,
  children,
  showAccountLinks = false,
  productVersion,
}: {
  remote: RemoteEndpointsController
  online: boolean
  localOnline?: boolean
  cloudOnline?: boolean
  children: ReactNode
  showAccountLinks?: boolean
  productVersion?: ProductVersionState
}) {
  const localVersionLabel = !remote.isRemote && productVersion
    ? (productVersion.version ? (productVersion.version.startsWith('v') ? productVersion.version : `v${productVersion.version}`) : '未确认')
    : undefined
  const { modal, message } = AntdApp.useApp()
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<RemoteEndpointStatus | undefined>(undefined)
  const [formMode, setFormMode] = useState<ConnectionFormMode>('key')
  const [showKeyCmd, setShowKeyCmd] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [form] = Form.useForm<EndpointFormValues>()
  const confirmModalOpenRef = useRef(false)

  const [pwdModalTarget, setPwdModalTarget] = useState<RemoteEndpointStatus | undefined>(undefined)
  const [pwdValue, setPwdValue] = useState('')
  const [pwdSetupPasswordless, setPwdSetupPasswordless] = useState(true)
  const [pwdSubmitting, setPwdSubmitting] = useState(false)
  const [pwdError, setPwdError] = useState('')

  const watchedSshConfigHost = Form.useWatch('sshConfigHost', form)
  const watchedConfigUsePassword = Form.useWatch('configUsePassword', form)
  const watchedKeySelection = Form.useWatch('keySelection', form)
  const watchedHost = Form.useWatch('host', form)
  const watchedUser = Form.useWatch('user', form)
  const watchedPort = Form.useWatch('port', form)

  const selectedConfigCandidate = useMemo<RemoteSshHostCandidate | undefined>(
    () => (watchedSshConfigHost ? remote.sshHosts.find(item => item.alias === watchedSshConfigHost) : undefined),
    [remote.sshHosts, watchedSshConfigHost],
  )

  const selectedLocalKey = useMemo<RemoteLocalSshKeyCandidate | undefined>(
    () => (watchedKeySelection && watchedKeySelection !== KEY_SELECT_AUTO && watchedKeySelection !== KEY_SELECT_CUSTOM
      ? remote.sshKeys.find(item => item.privateKeyPath === watchedKeySelection)
      : undefined),
    [remote.sshKeys, watchedKeySelection],
  )

  const keySelectOptions = useMemo(() => {
    const items = remote.sshKeys.map(item => ({
      value: item.privateKeyPath,
      label: `${item.privateKeyPath}（已检测到公钥）`,
    }))
    items.push(
      { value: KEY_SELECT_AUTO, label: '自动使用默认密钥 / ssh-agent' },
      { value: KEY_SELECT_CUSTOM, label: '自定义私钥路径…' },
    )
    return items
  }, [remote.sshKeys])

  const copyText = async (text: string, successLabel: string) => {
    try {
      await writeClipboardText(text)
      message.success(successLabel)
    } catch (cause) {
      message.error(`复制失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  const notifyPasswordlessOutcome = (status: RemoteEndpointStatus) => {
    if (status.passwordlessSetup?.status === 'configured') {
      message.success('已自动配置免密登录，后续连接无需再输密码')
    } else if (status.passwordlessSetup?.status === 'failed') {
      message.warning(`已通过密码连接，但自动配置免密失败：${status.passwordlessSetup.reason || '请检查远端公钥认证配置'}`)
    }
  }

  const openPasswordPrompt = (endpoint: RemoteEndpointStatus, initialError = '') => {
    setPopoverOpen(false)
    setPwdModalTarget(endpoint)
    setPwdValue('')
    setPwdSetupPasswordless(true)
    setPwdError(initialError)
  }

  const openCreateModal = () => {
    setPopoverOpen(false)
    setEditing(undefined)
    setFormMode('key')
    setShowKeyCmd(false)
    setSubmitError('')
    form.setFieldsValue({
      name: '',
      kind: 'container',
      color: 'teal',
      host: '',
      user: '',
      port: 22,
      keySelection: KEY_SELECT_AUTO,
      identityFile: '',
      proxyJump: '',
      sshConfigHost: undefined,
      configUsePassword: false,
      allowAuthResolveEnv: false,
    })
    setModalOpen(true)
    if (remote.available) {
      void remote.loadSshHosts().catch(cause => {
        setSubmitError(cause instanceof Error ? cause.message : String(cause))
      })
      void remote.loadSshKeys().then(keys => {
        if (keys.length > 0 && form.getFieldValue('keySelection') === KEY_SELECT_AUTO) {
          form.setFieldValue('keySelection', keys[0]!.privateKeyPath)
        }
      }).catch(cause => {
        setSubmitError(cause instanceof Error ? cause.message : String(cause))
      })
    }
  }

  const openEditModal = (endpoint: RemoteEndpointStatus) => {
    setPopoverOpen(false)
    setEditing(endpoint)
    setShowKeyCmd(false)
    setSubmitError('')
    const isConfig = Boolean(endpoint.config.ssh.sshConfigHost)
    const isPassword = endpoint.config.ssh.authMode === 'password'
    const mode: ConnectionFormMode = isConfig ? 'config' : isPassword ? 'password' : 'key'
    setFormMode(mode)

    const existingIdentity = endpoint.config.ssh.identityFile ?? ''
    const matchedLocal = remote.sshKeys.find(item => item.privateKeyPath === existingIdentity)
    const keySelection = !existingIdentity
      ? KEY_SELECT_AUTO
      : matchedLocal
        ? matchedLocal.privateKeyPath
        : KEY_SELECT_CUSTOM

    form.setFieldsValue({
      name: endpoint.config.name,
      kind: endpoint.config.kind,
      color: endpoint.config.color,
      host: endpoint.config.ssh.host,
      user: endpoint.config.ssh.user ?? '',
      port: endpoint.config.ssh.port ?? 22,
      keySelection,
      identityFile: existingIdentity,
      proxyJump: endpoint.config.ssh.proxyJump ?? '',
      sshConfigHost: endpoint.config.ssh.sshConfigHost,
      configUsePassword: isConfig && isPassword,
      allowAuthResolveEnv: endpoint.config.allowAuthResolveEnv,
    })
    setModalOpen(true)
    if (remote.available) {
      void remote.loadSshHosts().catch(cause => {
        setSubmitError(cause instanceof Error ? cause.message : String(cause))
      })
      void remote.loadSshKeys().then(keys => {
        if (existingIdentity && keys.some(item => item.privateKeyPath === existingIdentity)) {
          form.setFieldValue('keySelection', existingIdentity)
        }
      }).catch(cause => {
        setSubmitError(cause instanceof Error ? cause.message : String(cause))
      })
    }
  }

  const applyCandidate = (alias: string) => {
    const candidate = remote.sshHosts.find(item => item.alias === alias)
    if (!candidate) return
    form.setFieldsValue({
      sshConfigHost: candidate.alias,
      name: form.getFieldValue('name') || candidate.alias,
      host: candidate.hostName || candidate.alias,
      user: candidate.user ?? '',
      port: candidate.port ?? 22,
      proxyJump: candidate.proxyJump ?? '',
      configUsePassword: !candidate.identityFile,
    })
  }

  const handleModeSwitch = (nextMode: ConnectionFormMode) => {
    setFormMode(nextMode)
    setSubmitError('')
    if (nextMode !== 'key') {
      setShowKeyCmd(false)
    }
    if (nextMode === 'key' && !form.getFieldValue('keySelection')) {
      form.setFieldValue('keySelection', remote.sshKeys[0]?.privateKeyPath ?? KEY_SELECT_AUTO)
    }
  }

  const confirmStandaloneTakeover = async (
    endpoint: RemoteEndpointStatus,
    extraConnectOptions?: Pick<RemoteEndpointConnectOptions, 'setupPasswordless'>,
  ) => {
    const info = endpoint.standaloneDetected
    if (!info) return
    const profileLabel = info.profile === 'test'
      ? (info.instance ? `测试版 (${info.instance})` : '测试版')
      : (info.instance ? `正式版 (${info.instance})` : '正式版')
    const metaParts = [
      `${profileLabel} ${info.root}`,
      ...(info.version ? [`v${info.version}`] : []),
      info.running ? '运行中' : '已停止',
    ]
    const pluginSummary = info.migratablePlugins.length > 0
      ? `将迁移 ${info.migratablePlugins.length} 项本地业务数据（不含登录凭据）`
      : '未发现需要迁移的本地插件数据'
    let confirmed: boolean
    confirmModalOpenRef.current = true
    try {
      confirmed = await modal.confirm({
        title: `覆盖远端独立版 Teams？`,
        content: (
          <div>
            <p style={{ marginTop: 0, marginBottom: 8 }}>{metaParts.join(' · ')}</p>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              <li>停止原独立版服务与自启，并接管 CLI 命令</li>
              <li>{pluginSummary}</li>
              <li>原安装目录将保留为备份目录，不会删除</li>
            </ul>
          </div>
        ),
        okText: '覆盖并迁移',
        cancelText: '取消',
      })
    } finally {
      confirmModalOpenRef.current = false
    }
    if (!confirmed) return
    setPopoverOpen(true)
    try {
      const next = await remote.connect(endpoint.config.id, {
        takeoverStandalone: true,
        ...(extraConnectOptions?.setupPasswordless ? { setupPasswordless: true } : {}),
      })
      if (next.state === 'connected' || next.state === 'version-mismatch' || next.state === 'rebuilt') {
        setPopoverOpen(false)
        await remote.selectEndpoint(endpoint.config.id)
        if (next.standaloneTakeover) {
          message.success(`已覆盖并迁移数据，原目录已备份至 ${next.standaloneTakeover.backupRoot}`)
        }
        notifyPasswordlessOutcome(next)
      }
    } catch (cause) {
      const code = errorCodeOf(cause)
      if (code === 'SSH_PASSWORD_REQUIRED' || code === 'SSH_AUTH_FAILED') {
        openPasswordPrompt(endpoint, code === 'SSH_AUTH_FAILED' ? (cause instanceof Error ? cause.message : String(cause)) : '')
        return
      }
      message.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const connectEndpoint = async (endpoint: RemoteEndpointStatus, options?: RemoteEndpointConnectOptions) => {
    if (
      endpoint.config.ssh.authMode === 'password'
      && !endpoint.passwordCached
      && !options?.password
    ) {
      openPasswordPrompt(endpoint)
      return
    }
    try {
      const next = await remote.connect(endpoint.config.id, options)
      if (next.state === 'takeover-required' && next.standaloneDetected) {
        await confirmStandaloneTakeover(next, { setupPasswordless: options?.setupPasswordless })
        return
      }
      if (next.state === 'connected' || next.state === 'version-mismatch' || next.state === 'rebuilt') {
        setPopoverOpen(false)
        await remote.selectEndpoint(endpoint.config.id)
        notifyPasswordlessOutcome(next)
      }
    } catch (cause) {
      const code = errorCodeOf(cause)
      if (code === 'SSH_PASSWORD_REQUIRED' || code === 'SSH_AUTH_FAILED') {
        openPasswordPrompt(endpoint, code === 'SSH_AUTH_FAILED' ? (cause instanceof Error ? cause.message : String(cause)) : '')
        return
      }
      message.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const buildPayloadFromValues = (values: EndpointFormValues): RemoteEndpointInput => {
    const name = values.name.trim()
    if (formMode === 'config') {
      const alias = values.sshConfigHost?.trim()
      const candidate = alias ? remote.sshHosts.find(item => item.alias === alias) : undefined
      const host = (candidate?.hostName || alias || values.host || '').trim()
      const user = (candidate?.user || values.user || '').trim()
      const port = candidate?.port ?? values.port
      const proxyJump = (candidate?.proxyJump || values.proxyJump || '').trim()
      const usePassword = Boolean(values.configUsePassword)
      return {
        name,
        kind: values.kind,
        color: values.color,
        ssh: {
          host,
          ...(user ? { user } : {}),
          ...(port && port !== 22 ? { port } : {}),
          ...(!usePassword && candidate?.identityFile ? { identityFile: candidate.identityFile } : {}),
          ...(proxyJump ? { proxyJump } : {}),
          ...(alias ? { sshConfigHost: alias } : {}),
          authMode: usePassword ? 'password' : 'key',
        },
        allowAuthResolveEnv: Boolean(values.allowAuthResolveEnv),
      }
    }

    const host = (values.host ?? '').trim()
    const user = (values.user ?? '').trim()
    const proxyJump = (values.proxyJump ?? '').trim()

    if (formMode === 'password') {
      return {
        name,
        kind: values.kind,
        color: values.color,
        ssh: {
          host,
          ...(user ? { user } : {}),
          ...(values.port && values.port !== 22 ? { port: values.port } : {}),
          ...(proxyJump ? { proxyJump } : {}),
          authMode: 'password',
        },
        allowAuthResolveEnv: Boolean(values.allowAuthResolveEnv),
      }
    }

    const resolvedIdentity = values.keySelection === KEY_SELECT_CUSTOM
      ? (values.identityFile ?? '').trim()
      : values.keySelection && values.keySelection !== KEY_SELECT_AUTO
        ? values.keySelection.trim()
        : ''

    return {
      name,
      kind: values.kind,
      color: values.color,
      ssh: {
        host,
        ...(user ? { user } : {}),
        ...(values.port && values.port !== 22 ? { port: values.port } : {}),
        ...(resolvedIdentity ? { identityFile: resolvedIdentity } : {}),
        ...(proxyJump ? { proxyJump } : {}),
        authMode: 'key',
      },
      allowAuthResolveEnv: Boolean(values.allowAuthResolveEnv),
    }
  }

  const handleSubmit = async (connectAfterSave: boolean) => {
    const values = await form.validateFields()
    setSubmitting(true)
    setSubmitError('')
    const payload = buildPayloadFromValues(values)
    try {
      let saved: RemoteEndpointStatus
      if (editing) {
        saved = await remote.updateEndpoint(editing.config.id, payload)
        message.success(`已更新远端设备「${payload.name}」`)
      } else {
        saved = await remote.createEndpoint(payload)
        message.success(`已添加远端设备「${payload.name}」`)
      }
      setModalOpen(false)
      if (!editing && connectAfterSave) {
        void connectEndpoint(saved)
      }
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSubmitting(false)
    }
  }

  const handlePasswordSubmit = async () => {
    if (!pwdModalTarget) return
    if (!pwdValue) {
      setPwdError('请输入 SSH 登录密码')
      return
    }
    setPwdSubmitting(true)
    setPwdError('')
    try {
      const next = await remote.connect(pwdModalTarget.config.id, {
        password: pwdValue,
        setupPasswordless: pwdSetupPasswordless,
      })
      setPwdModalTarget(undefined)
      setPwdValue('')
      if (next.state === 'takeover-required' && next.standaloneDetected) {
        await confirmStandaloneTakeover(next, { setupPasswordless: pwdSetupPasswordless })
        return
      }
      if (next.state === 'connected' || next.state === 'version-mismatch' || next.state === 'rebuilt') {
        await remote.selectEndpoint(pwdModalTarget.config.id)
        notifyPasswordlessOutcome(next)
      }
    } catch (cause) {
      const code = errorCodeOf(cause)
      const errMessage = cause instanceof Error ? cause.message : String(cause)
      if (code === 'SSH_AUTH_FAILED' || code === 'SSH_PASSWORD_REQUIRED' || code === 'INVALID_PASSWORD') {
        setPwdError(errMessage)
        return
      }
      setPwdModalTarget(undefined)
      setPwdValue('')
      message.error(errMessage)
    } finally {
      setPwdSubmitting(false)
    }
  }

  const handleSelectLocal = async () => {
    setPopoverOpen(false)
    await remote.selectEndpoint(LOCAL_ENDPOINT_ID)
  }

  const handleSelectRemote = async (endpoint: RemoteEndpointStatus) => {
    if (endpoint.state === 'takeover-required' && endpoint.standaloneDetected) {
      await confirmStandaloneTakeover(endpoint)
      return
    }
    const connectable = endpoint.state === 'disconnected' || endpoint.state === 'error' || endpoint.state === 'takeover-required'
    if (connectable) {
      await connectEndpoint(endpoint)
      return
    }
    setPopoverOpen(false)
    await remote.selectEndpoint(endpoint.config.id)
  }

  const handleDisconnect = async (endpoint: RemoteEndpointStatus) => {
    try {
      await remote.disconnect(endpoint.config.id)
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const handleClearPassword = async (endpoint: RemoteEndpointStatus) => {
    try {
      await remote.clearPassword(endpoint.config.id)
      message.success(`已清除「${endpoint.config.name}」的内存缓存密码`)
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const handleSyncVersion = async (endpoint: RemoteEndpointStatus) => {
    try {
      await remote.syncVersion(endpoint.config.id)
      message.success(`已同步「${endpoint.config.name}」运行时版本`)
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const handleDelete = async (endpoint: RemoteEndpointStatus) => {
    confirmModalOpenRef.current = true
    let confirmed: boolean
    try {
      confirmed = await modal.confirm({
        title: `移除远端设备「${endpoint.config.name}」`,
        content: '仅移除本机连接配置，不会删除远端机器上的代码和工作数据。',
        okText: '移除',
        okButtonProps: { danger: true },
        cancelText: '取消',
      })
    } finally {
      confirmModalOpenRef.current = false
    }
    if (!confirmed) return
    try {
      await remote.deleteEndpoint(endpoint.config.id)
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const handleColorChange = async (endpoint: RemoteEndpointStatus, color: RemoteEndpointColor) => {
    if (endpoint.config.color === color) return
    try {
      await remote.updateEndpoint(endpoint.config.id, { color })
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const buildRowMenu = (endpoint: RemoteEndpointStatus): MenuProps => ({
    items: [
      {
        key: 'color',
        type: 'group',
        label: (
          <div className="remote-menu-swatches" onClick={event => event.stopPropagation()}>
            <ColorSwatchPicker
              value={endpoint.config.color}
              endpointName={endpoint.config.name}
              onChange={color => void handleColorChange(endpoint, color)}
            />
          </div>
        ),
      },
      {
        key: 'edit',
        icon: <EditOutlined />,
        label: '编辑配置',
        onClick: () => openEditModal(endpoint),
      },
      ...(endpoint.passwordCached ? [{
        key: 'clear-password',
        icon: <LockOutlined />,
        label: '清除缓存密码',
        onClick: () => void handleClearPassword(endpoint),
      }] : []),
      { type: 'divider' as const },
      {
        key: 'delete',
        icon: <DeleteOutlined />,
        label: '移除设备',
        danger: true,
        onClick: () => void handleDelete(endpoint),
      },
    ],
  })

  const popoverContent = (
    <div className="remote-switcher-panel" role="dialog" aria-label="设备切换与管理">
      {showAccountLinks && (
        <div className="remote-switcher-account-links">
          <a href="#account" onClick={() => setPopoverOpen(false)}>
            <UserOutlined aria-hidden="true" />
            <span>个人信息</span>
          </a>
          <a href="#settings" onClick={() => setPopoverOpen(false)}>
            <SettingOutlined aria-hidden="true" />
            <span>客户端设置</span>
          </a>
        </div>
      )}
      <div className="remote-switcher-head">
        <span>连接设备</span>
        {remote.available && (
          <Tooltip title="刷新设备状态">
            <Button
              type="text"
              size="small"
              aria-label="刷新设备状态"
              icon={<ReloadOutlined spin={remote.loading} />}
              onClick={() => void remote.refreshEndpoints()}
            />
          </Tooltip>
        )}
      </div>

      {remote.error && (
        <Alert type="error" showIcon message={remote.error} className="remote-switcher-alert" />
      )}

      <div className="remote-endpoint-list">
        <div className={`remote-endpoint-row${!remote.isRemote ? ' active' : ''}`}>
          <button
            type="button"
            className="remote-endpoint-main"
            aria-current={!remote.isRemote ? 'true' : undefined}
            onClick={() => void handleSelectLocal()}
          >
            <span className="remote-endpoint-icon local">
              <DesktopOutlined />
              <span
                className="remote-endpoint-icon-dot"
                style={{ '--ui-dot-color': !localOnline ? 'var(--ui-color-danger)' : cloudOnline ? 'var(--ui-color-online)' : 'var(--ui-color-warning)' } as CSSProperties}
                aria-hidden="true"
              />
            </span>
            <span className="remote-endpoint-meta">
              <span className="remote-endpoint-title-line">
                <span className="remote-endpoint-name">本机</span>
                {localVersionLabel && <span className="remote-endpoint-version">{localVersionLabel}</span>}
              </span>
              <span className="remote-endpoint-sub">{!localOnline ? '本地服务未连接' : cloudOnline ? '本地服务已连接' : '本机运行中 · 云端离线'}</span>
            </span>
            {!remote.isRemote && <CheckOutlined className="remote-endpoint-check" aria-hidden="true" />}
          </button>
        </div>

        {remote.endpoints.map(endpoint => {
          const isActive = remote.activeEndpointId === endpoint.config.id
          const isDeploying = endpoint.state === 'connecting' || endpoint.state === 'syncing' || endpoint.state === 'starting'
          const isConnected = endpoint.state === 'connected' || endpoint.state === 'version-mismatch' || endpoint.state === 'rebuilt'
          const isBusy = remote.busyEndpointId === endpoint.config.id
          const isPasswordAuth = endpoint.config.ssh.authMode === 'password'
          const icon = endpoint.config.kind === 'container' ? <ContainerOutlined /> : <CloudServerOutlined />
          return (
            <div key={endpoint.config.id} className={`remote-endpoint-row${isActive ? ' active' : ''}`}>
              <div className="remote-endpoint-top">
                <button
                  type="button"
                  className="remote-endpoint-main"
                  aria-current={isActive ? 'true' : undefined}
                  disabled={isBusy}
                  onClick={() => void handleSelectRemote(endpoint)}
                >
                  <span
                    className="remote-endpoint-icon"
                    style={{
                      '--ui-endpoint-fg': remoteColorVar(endpoint.config.color),
                      '--ui-endpoint-bg': remoteColorSoftVar(endpoint.config.color),
                    } as CSSProperties}
                  >
                    {icon}
                    <span
                      className="remote-endpoint-icon-dot"
                      style={{ '--ui-dot-color': endpointDotColor(endpoint) } as CSSProperties}
                      aria-hidden="true"
                    />
                  </span>
                  <span className="remote-endpoint-meta">
                    <span className="remote-endpoint-title-line">
                      <span className="remote-endpoint-name">{endpoint.config.name}</span>
                      {isPasswordAuth && (
                        <Tooltip title={endpoint.passwordCached ? '密码认证（已缓存本次会话）' : '密码认证（连接时输入）'}>
                          <LockOutlined className="remote-endpoint-auth-icon" />
                        </Tooltip>
                      )}
                    </span>
                    <span className="remote-endpoint-sub">{sshSummary(endpoint)}</span>
                  </span>
                  {isActive && <CheckOutlined className="remote-endpoint-check" aria-hidden="true" />}
                </button>
                <div className="remote-endpoint-actions">
                  {isConnected ? (
                    <Button
                      size="small"
                      className="remote-endpoint-connect-btn"
                      aria-label={`断开 ${endpoint.config.name}`}
                      loading={isBusy}
                      onClick={() => void handleDisconnect(endpoint)}
                    >
                      断开
                    </Button>
                  ) : !isDeploying ? (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      className="remote-endpoint-connect-btn"
                      aria-label={`连接 ${endpoint.config.name}`}
                      loading={isBusy}
                      onClick={() => void handleSelectRemote(endpoint)}
                    >
                      连接
                    </Button>
                  ) : null}
                  <Dropdown trigger={['click']} placement="bottomRight" menu={buildRowMenu(endpoint)}>
                    <Button
                      type="text"
                      size="small"
                      aria-label={`更多操作 ${endpoint.config.name}`}
                      icon={<MoreOutlined />}
                    />
                  </Dropdown>
                </div>
              </div>

              {isDeploying && <DeployProgressStrip status={endpoint} />}

              {(endpoint.state === 'takeover-required' || endpoint.state === 'version-mismatch' || endpoint.rebuilt || endpoint.state === 'rebuilt' || endpoint.state === 'error') && (
                <div className="remote-endpoint-badges">
                  {endpoint.state === 'takeover-required' && (
                    <>
                      <Tag color="warning" icon={<WarningOutlined />}>检测到独立版</Tag>
                      <Button
                        size="small"
                        type="link"
                        disabled={isBusy}
                        onClick={() => void confirmStandaloneTakeover(endpoint)}
                      >
                        覆盖并迁移
                      </Button>
                    </>
                  )}
                  {endpoint.state === 'version-mismatch' && (
                    <>
                      <Tag color="warning">版本不一致</Tag>
                      <Button
                        size="small"
                        type="link"
                        icon={<SyncOutlined spin={isBusy} />}
                        disabled={isBusy}
                        onClick={() => void handleSyncVersion(endpoint)}
                      >
                        同步版本
                      </Button>
                    </>
                  )}
                  {(endpoint.rebuilt || endpoint.state === 'rebuilt') && (
                    <Tooltip title="检测到远端实例已重建，请核对工作目录与状态">
                      <Tag color="warning" icon={<WarningOutlined />}>已重建</Tag>
                    </Tooltip>
                  )}
                  {endpoint.state === 'error' && (
                    <Tooltip title={endpoint.lastError || '连接失败'}>
                      <Tag color="error">连接失败</Tag>
                    </Tooltip>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div className="remote-switcher-foot">
        <Tooltip title={remote.available ? '' : '当前宿主未启用远端设备服务'}>
          <Button
            type="dashed"
            block
            icon={<PlusOutlined />}
            disabled={!remote.available}
            onClick={openCreateModal}
          >
            添加远端设备
          </Button>
        </Tooltip>
      </div>
    </div>
  )

  const sshCopyCommand = buildSshCopyIdCommand(selectedLocalKey?.publicKeyPath, watchedUser, watchedHost, watchedPort)

  return (
    <>
      <Popover
        trigger="click"
        placement="topLeft"
        arrow={false}
        open={popoverOpen}
        onOpenChange={open => {
          if (!open && confirmModalOpenRef.current) return
          setPopoverOpen(open)
          if (open && remote.available) void remote.refreshEndpoints()
        }}
        content={popoverContent}
      >
        {children}
      </Popover>

      <Modal
        open={modalOpen}
        title={editing ? '编辑远端设备' : '添加远端设备'}
        destroyOnHidden
        onCancel={() => setModalOpen(false)}
        footer={(
          <div className="remote-form-footer">
            <Button onClick={() => setModalOpen(false)}>取消</Button>
            {editing ? (
              <Button type="primary" loading={submitting} onClick={() => void handleSubmit(false)}>
                保存
              </Button>
            ) : (
              <>
                <Button disabled={submitting} onClick={() => void handleSubmit(false)}>
                  仅保存
                </Button>
                <Button type="primary" loading={submitting} onClick={() => void handleSubmit(true)}>
                  添加并连接
                </Button>
              </>
            )}
          </div>
        )}
      >
        {submitError && (
          <Alert type="error" showIcon message={submitError} style={{ marginBottom: 12 }} />
        )}
        <Form<EndpointFormValues> form={form} layout="vertical">
          <div className="remote-form-mode-bar">
            <Segmented<ConnectionFormMode>
              block
              value={formMode}
              onChange={handleModeSwitch}
              options={[
                { label: 'SSH 密钥', value: 'key', icon: <KeyOutlined /> },
                { label: '账号密码', value: 'password', icon: <LockOutlined /> },
                { label: 'SSH Config', value: 'config', icon: <FileTextOutlined /> },
              ]}
            />
          </div>

          {formMode === 'config' ? (
            <>
              <Form.Item
                label="从 ~/.ssh/config 选择"
                name="sshConfigHost"
                rules={[{ required: true, message: '请选择已配置的 SSH Host' }]}
              >
                <Select
                  allowClear
                  loading={remote.sshHostsLoading}
                  placeholder={remote.sshHosts.length ? '选择已配置的 SSH Host' : '未发现可导入的 SSH Host'}
                  disabled={!remote.sshHosts.length && !remote.sshHostsLoading}
                  options={remote.sshHosts.map(item => ({
                    value: item.alias,
                    label: item.hostName && item.hostName !== item.alias
                      ? `${item.alias} (${formatCandidateAddress(item)})`
                      : item.alias,
                  }))}
                  onChange={value => { if (typeof value === 'string') applyCandidate(value) }}
                />
              </Form.Item>

              {selectedConfigCandidate && (
                <div className="remote-form-summary">
                  <div className="remote-form-summary-head">
                    <span className="remote-form-summary-addr">{formatCandidateAddress(selectedConfigCandidate)}</span>
                    <Tag color={watchedConfigUsePassword ? 'warning' : 'default'}>
                      {watchedConfigUsePassword
                        ? '将使用密码认证'
                        : selectedConfigCandidate.identityFile
                          ? '沿用 Config 密钥'
                          : '使用默认密钥 / Agent'}
                    </Tag>
                  </div>
                  {(selectedConfigCandidate.identityFile || selectedConfigCandidate.proxyJump) && (
                    <div className="remote-form-summary-meta">
                      {selectedConfigCandidate.identityFile && <span>IdentityFile {selectedConfigCandidate.identityFile}</span>}
                      {selectedConfigCandidate.proxyJump && <span>ProxyJump {selectedConfigCandidate.proxyJump}</span>}
                    </div>
                  )}
                </div>
              )}

              <div className="remote-form-switch-row">
                <span className="remote-form-label-with-tip">
                  <span>连接时使用密码认证</span>
                  <Tooltip title="当 ~/.ssh/config 未配置免密公钥时开启，连接时将弹窗输入密码（默认连上后自动配置免密）">
                    <InfoCircleOutlined className="remote-form-info-icon" />
                  </Tooltip>
                </span>
                <Form.Item name="configUsePassword" valuePropName="checked">
                  <Switch aria-label="连接时使用密码认证" />
                </Form.Item>
              </div>
            </>
          ) : (
            <>
              <div className="remote-form-host-port">
                <Form.Item label="SSH 主机" name="host" rules={[{ required: true, message: '请输入主机地址' }]}>
                  <Input placeholder="host 或 IP" />
                </Form.Item>
                <Form.Item label="端口" name="port" initialValue={22}>
                  <InputNumber min={1} max={65535} style={{ width: '100%' }} />
                </Form.Item>
              </div>

              <Form.Item
                label="用户名"
                name="user"
                rules={formMode === 'password' ? [{ required: true, message: '请输入登录用户名' }] : undefined}
              >
                <Input placeholder="root / dev" />
              </Form.Item>

              {formMode === 'password' ? (
                <div className="remote-form-auth-pill">
                  <span className="remote-form-auth-pill-left">
                    <SafetyCertificateOutlined className="remote-form-auth-pill-icon" />
                    <span>连接时弹窗输入密码，默认连上后自动配置免密</span>
                  </span>
                  <Tooltip title="密码不写入磁盘配置；连上后默认自动写入本机公钥并切换免密登录，也可在认证弹窗取消勾选仅当次会话生效">
                    <InfoCircleOutlined className="remote-form-info-icon" />
                  </Tooltip>
                </div>
              ) : (
                <>
                  <Form.Item
                    label={(
                      <span className="remote-form-key-label-row">
                        <span>本机私钥</span>
                        <Button
                          type="link"
                          size="small"
                          icon={<CodeOutlined />}
                          style={{ padding: 0, height: 'auto' }}
                          onClick={() => setShowKeyCmd(prev => !prev)}
                        >
                          {showKeyCmd ? '收起配置命令' : '配置到远端'}
                        </Button>
                      </span>
                    )}
                    name="keySelection"
                  >
                    <Select
                      loading={remote.sshKeysLoading}
                      options={keySelectOptions}
                    />
                  </Form.Item>

                  {watchedKeySelection === KEY_SELECT_CUSTOM && (
                    <Form.Item
                      label="私钥路径"
                      name="identityFile"
                      rules={[{ required: true, message: '请输入私钥路径' }]}
                    >
                      <Input placeholder="~/.ssh/id_ed25519" />
                    </Form.Item>
                  )}

                  {selectedLocalKey && (
                    <div className="remote-form-key-bar">
                      <span className="remote-form-key-bar-left">
                        <KeyOutlined className="remote-form-auth-pill-icon" />
                        <span className="remote-form-key-bar-text">公钥：{selectedLocalKey.publicKeyPath}</span>
                      </span>
                      <Button
                        size="small"
                        type="link"
                        icon={<CopyOutlined />}
                        onClick={() => void copyText(selectedLocalKey.publicKey, '已复制本机公钥')}
                      >
                        复制公钥
                      </Button>
                    </div>
                  )}

                  {showKeyCmd && (
                    <div className="remote-form-cmd-box">
                      <div className="remote-form-cmd-head">
                        <span>本机终端执行一次即可配置免密</span>
                        <Button
                          size="small"
                          type="link"
                          icon={<CopyOutlined />}
                          onClick={() => void copyText(sshCopyCommand, '已复制免密配置命令')}
                        >
                          复制命令
                        </Button>
                      </div>
                      <pre className="remote-form-cmd-code">{sshCopyCommand}</pre>
                    </div>
                  )}
                </>
              )}
            </>
          )}

          <div className="remote-form-divider" />

          <Form.Item label="设备名称" name="name" rules={[{ required: true, message: '请输入设备名称' }]}>
            <Input placeholder="例如：dev-container" maxLength={64} />
          </Form.Item>

          <div className="remote-form-split">
            <Form.Item label="设备类型" name="kind" initialValue="container">
              <Segmented
                block
                options={[
                  { label: '远端容器', value: 'container' },
                  { label: 'Linux 主机', value: 'linux-host' },
                ]}
              />
            </Form.Item>
            <Form.Item label="标记色" name="color" initialValue="teal">
              <FormColorField />
            </Form.Item>
          </div>

          <Collapse
            ghost
            size="small"
            className="remote-form-advanced-collapse"
            items={[
              {
                key: 'advanced',
                label: '高级连接选项',
                forceRender: true,
                children: (
                  <div className="remote-form-advanced">
                    {formMode !== 'config' && (
                      <Form.Item label="跳板机 (ProxyJump)" name="proxyJump">
                        <Input placeholder="bastion-host" />
                      </Form.Item>
                    )}
                    <div className="remote-form-switch-row">
                      <span className="remote-form-label-with-tip">
                        <span>允许委托短期环境变量</span>
                        <Tooltip title="按需向该远端设备内存注入短期认证环境变量（仅注入目标 Agent 子进程，不落盘）">
                          <InfoCircleOutlined className="remote-form-info-icon" />
                        </Tooltip>
                      </span>
                      <Form.Item name="allowAuthResolveEnv" valuePropName="checked">
                        <Switch aria-label="允许委托短期环境变量" />
                      </Form.Item>
                    </div>
                  </div>
                ),
              },
            ]}
          />
        </Form>
      </Modal>

      <Modal
        open={Boolean(pwdModalTarget)}
        title="SSH 登录认证"
        okText="连接"
        cancelText="取消"
        confirmLoading={pwdSubmitting}
        destroyOnHidden
        onOk={() => void handlePasswordSubmit()}
        onCancel={() => {
          if (pwdSubmitting) return
          setPwdModalTarget(undefined)
          setPwdValue('')
          setPwdError('')
        }}
      >
        {pwdModalTarget && (
          <>
            <div className="remote-pwd-target">
              <span
                className="remote-endpoint-icon"
                style={{
                  '--ui-endpoint-fg': remoteColorVar(pwdModalTarget.config.color),
                  '--ui-endpoint-bg': remoteColorSoftVar(pwdModalTarget.config.color),
                } as CSSProperties}
              >
                {pwdModalTarget.config.kind === 'container' ? <ContainerOutlined /> : <CloudServerOutlined />}
              </span>
              <div className="remote-pwd-target-meta">
                <span className="remote-pwd-target-name">{pwdModalTarget.config.name}</span>
                <span className="remote-pwd-target-sub">{sshSummary(pwdModalTarget)}</span>
              </div>
            </div>

            {pwdError && (
              <Alert type="error" showIcon message={pwdError} style={{ marginBottom: 12 }} />
            )}

            <Form layout="vertical">
              <Form.Item label="SSH 密码" required style={{ marginBottom: 10 }}>
                <Input.Password
                  autoFocus
                  value={pwdValue}
                  placeholder="输入远端主机登录密码"
                  onChange={event => {
                    setPwdValue(event.target.value)
                    if (pwdError) setPwdError('')
                  }}
                  onPressEnter={() => void handlePasswordSubmit()}
                />
              </Form.Item>
            </Form>

            <div className="remote-pwd-option-row">
              <Checkbox
                checked={pwdSetupPasswordless}
                onChange={event => setPwdSetupPasswordless(event.target.checked)}
              >
                连上后自动配置免密登录
              </Checkbox>
              <Tooltip title="连上后自动将本机公钥写入远端 ~/.ssh/authorized_keys 并验证，成功后转为密钥登录，密码不落盘；取消勾选则仅在本次桌面端会话内暂存">
                <InfoCircleOutlined className="remote-form-info-icon" />
              </Tooltip>
            </div>
          </>
        )}
      </Modal>
    </>
  )
}

function FormColorField({ value = 'teal', onChange }: { value?: RemoteEndpointColor; onChange?: (value: RemoteEndpointColor) => void }) {
  return <ColorSwatchPicker value={value} onChange={next => onChange?.(next)} />
}
