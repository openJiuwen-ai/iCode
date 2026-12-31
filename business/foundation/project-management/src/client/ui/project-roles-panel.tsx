// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useMemo, useState } from 'react'
import { Alert, Avatar, Button, Checkbox, Empty, Input, Modal, Popconfirm, Select, Space, Tag, Tooltip, Typography, message } from 'antd'
import { CopyOutlined, DeleteOutlined, EditOutlined, InfoCircleOutlined, LockOutlined, PlusOutlined, SafetyCertificateOutlined, UserAddOutlined } from '@ant-design/icons'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import {
  type ProjectAuthorizationConfig,
  type ProjectRoleDefinition,
} from '@icode-teams/plugin-sdk/foundation/workspace'
import {
  defaultMemberCapabilities,
  isProjectCapability,
  projectCapabilities,
  type BuiltInProjectCapability,
} from '../../shared/built-in-capabilities.js'
import type { ExperienceMember } from '@icode-teams/plugin-sdk/ui/workspace'
import { s } from '@icode-teams/plugin-sdk/ui/workspace'
import { ownerCall, ReadView, useRead } from '@icode-teams/plugin-sdk/ui/workspace'

interface CapabilityMeta {
  key: BuiltInProjectCapability
  label: string
  tip: string
  danger?: boolean
}

interface CapabilityGroup {
  domain: string
  items: CapabilityMeta[]
}

const capabilityGroups: CapabilityGroup[] = [
  {
    domain: '环境管理',
    items: [
      { key: 'env.use', label: '使用环境', tip: '借用/续期/释放临时环境、个人环境及 test 发布窗口' },
      { key: 'env.manage', label: '管理环境与资源', tip: '增删改项目资源、环境类型、非生产公共环境及回收临时环境' },
      { key: 'env.prod', label: '生产环境与证书', tip: '管理 prod/main 环境与发布窗口、签发生产 SSH 证书及初始化 SSH CA', danger: true },
    ],
  },
  {
    domain: '用例管理',
    items: [
      { key: 'testcase.use', label: '查看与执行用例', tip: '浏览测试集、执行用例并上报结果' },
      { key: 'testcase.manage', label: '管理用例与基线', tip: '维护测试集目录、用例定义与回归基线' },
    ],
  },
  {
    domain: '工作流',
    items: [
      { key: 'workflow.manage', label: '管理项目模板', tip: '起草、发布、设为默认及删除项目工作流模板' },
    ],
  },
  {
    domain: '任务协作',
    items: [
      { key: 'task.use', label: '参与任务协作', tip: '创建任务、推进负责节点及共享项目会话' },
      { key: 'task.manage', label: '跨任务治理与配置', tip: '跨任务兜底治理与项目任务类型配置' },
    ],
  },
  {
    domain: '项目配置',
    items: [
      { key: 'project.manage', label: '管理项目与角色', tip: '编辑项目信息与可见性，以及管理自定义角色（不含删除项目与转让 Owner）' },
    ],
  },
]

const capabilityLabel = new Map<BuiltInProjectCapability, CapabilityMeta>(
  capabilityGroups.flatMap(group => group.items.map(item => [item.key, item])),
)

type SelectedKey = 'builtin:owner' | 'builtin:member' | `role:${string}`

const canonicalCaps = (caps: Iterable<string>): string[] => mergeCanonicalCaps(caps)

const unknownCapsOf = (caps: readonly string[]): string[] =>
  [...new Set(caps.filter(cap => !isProjectCapability(cap)))].sort()

const mergeCanonicalCaps = (caps: Iterable<string>): string[] => {
  const set = new Set<string>(caps)
  const known = projectCapabilities.filter(cap => set.has(cap))
  const unknown = [...set].filter(cap => !isProjectCapability(cap)).sort()
  return [...known, ...unknown]
}

const sameCaps = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, index) => item === b[index])

function slugifyRoleId(name: string, existingIds: Set<string>): string {
  const ascii = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  const base = ascii && !['owner', 'member', 'viewer'].includes(ascii) ? `role-${ascii}` : `role-${crypto.randomUUID().slice(0, 8)}`
  let candidate = base
  let index = 2
  while (existingIds.has(candidate)) {
    candidate = `${base}-${index++}`
  }
  return candidate
}

export interface ProjectRolesPanelProps {
  context: UiMountContext
  projectId: string
  teamId: string
  roster: ExperienceMember[]
  peerProjects: Array<{ projectId: string; name: string }>
  onChanged?(): void
}

export function ProjectRolesPanel({ context, projectId, roster, peerProjects, onChanged }: ProjectRolesPanelProps) {
  const [notice, noticeHolder] = message.useMessage()
  const [config, setConfig] = useState<ProjectAuthorizationConfig | null>(null)
  const [selected, setSelected] = useState<SelectedKey>('builtin:owner')
  const [draftCaps, setDraftCaps] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [mutationError, setMutationError] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createDesc, setCreateDesc] = useState('')
  const [createCaps, setCreateCaps] = useState<string[]>([])
  const [editRole, setEditRole] = useState<ProjectRoleDefinition | null>(null)
  const [editName, setEditName] = useState('')
  const [editDesc, setEditDesc] = useState('')
  const [assignOpen, setAssignOpen] = useState(false)
  const [assignUsers, setAssignUsers] = useState<string[]>([])
  const [importOpen, setImportOpen] = useState(false)
  const [importSource, setImportSource] = useState<string>()
  const [inspectMemberId, setInspectMemberId] = useState<string>()

  const query = useRead(context, `project-roles:${projectId}`, async signal => {
    const result = await ownerCall(context, 'project-management', { action: 'project.roles.get', projectId }, signal) as ProjectAuthorizationConfig
    if (result?.contractVersion !== 1 || result.projectId !== projectId) throw new Error('角色配置响应无效')
    return result
  })

  const activeConfig = config ?? (query.state.status === 'ready' ? query.state.value : null)

  const selectedCustomRole = useMemo(() => {
    if (!activeConfig || !selected.startsWith('role:')) return null
    const id = selected.slice(5)
    return activeConfig.roles.find(role => role.roleId === id) ?? null
  }, [activeConfig, selected])

  const effectiveSelected: SelectedKey = selected.startsWith('role:') && !selectedCustomRole ? 'builtin:owner' : selected

  const currentCaps = useMemo<string[]>(() => {
    if (!activeConfig) return []
    if (effectiveSelected === 'builtin:owner') {
      return mergeCanonicalCaps([
        ...projectCapabilities,
        ...(activeConfig.defaultMemberCapabilities ?? []),
        ...(activeConfig.actorCapabilities ?? []),
        ...activeConfig.roles.flatMap(role => role.capabilities),
      ])
    }
    if (effectiveSelected === 'builtin:member') return [...activeConfig.defaultMemberCapabilities]
    return draftCaps ?? selectedCustomRole?.capabilities ?? []
  }, [activeConfig, effectiveSelected, draftCaps, selectedCustomRole])

  const capsDirty = Boolean(selectedCustomRole && draftCaps && !sameCaps(draftCaps, selectedCustomRole.capabilities))

  useEffect(() => {
    context.setDirty(capsDirty)
    return () => context.setDirty(false)
  }, [context, capsDirty])

  const memberById = useMemo(() => new Map(roster.map(member => [member.id, member])), [roster])
  const actorCapSet = useMemo(() => new Set<string>(activeConfig?.actorCapabilities ?? []), [activeConfig])
  const roleById = useMemo(() => new Map((activeConfig?.roles ?? []).map(role => [role.roleId, role])), [activeConfig])

  const isRoleLockedForActor = (role: ProjectRoleDefinition): boolean =>
    Boolean(activeConfig && role.capabilities.some(cap => !actorCapSet.has(cap)))

  const roleUnknownCaps = (role: ProjectRoleDefinition): string[] => unknownCapsOf(role.capabilities)

  const membersInRole = (roleId: string): string[] =>
    (activeConfig?.assignments ?? []).filter(entry => entry.roleIds.includes(roleId)).map(entry => entry.userId)

  const applyConfig = (next: ProjectAuthorizationConfig, toast?: string) => {
    setConfig(next)
    setDraftCaps(null)
    setMutationError('')
    if (toast) void notice.success(toast)
    onChanged?.()
  }

  const runMutation = async (payload: Record<string, unknown>, toast: string): Promise<ProjectAuthorizationConfig | null> => {
    setBusy(true)
    setMutationError('')
    try {
      const next = await ownerCall(context, 'project-management', payload, context.signal) as ProjectAuthorizationConfig
      applyConfig(next, toast)
      return next
    } catch (cause) {
      setMutationError(failureMessage(cause))
      return null
    } finally {
      setBusy(false)
    }
  }

  const handleSelectRole = (next: SelectedKey) => {
    setSelected(next)
    setDraftCaps(null)
    setMutationError('')
  }

  const handleToggleCap = (cap: BuiltInProjectCapability, checked: boolean) => {
    if (!selectedCustomRole) return
    const base = draftCaps ?? selectedCustomRole.capabilities
    const next = checked ? canonicalCaps([...base, cap]) : base.filter(item => item !== cap)
    setDraftCaps(next)
  }

  const handleSaveCaps = async () => {
    if (!activeConfig || !selectedCustomRole || !draftCaps) return
    await runMutation({
      action: 'project.roles.update',
      projectId,
      expectedRevision: activeConfig.revision,
      operationId: crypto.randomUUID(),
      roleId: selectedCustomRole.roleId,
      name: selectedCustomRole.name,
      description: selectedCustomRole.description,
      capabilities: draftCaps,
    }, '角色能力已更新')
  }

  const handleCreateRole = async () => {
    if (!activeConfig) return
    const name = createName.trim()
    if (!name) return
    const existingIds = new Set(activeConfig.roles.map(role => role.roleId))
    const roleId = slugifyRoleId(name, existingIds)
    const next = await runMutation({
      action: 'project.roles.create',
      projectId,
      expectedRevision: activeConfig.revision,
      operationId: crypto.randomUUID(),
      roleId,
      name,
      description: createDesc.trim(),
      capabilities: createCaps,
    }, `已创建角色「${name}」`)
    if (next) {
      setCreateOpen(false)
      setCreateName('')
      setCreateDesc('')
      setCreateCaps([])
      setSelected(`role:${roleId}`)
    }
  }

  const handleSaveRoleMeta = async () => {
    if (!activeConfig || !editRole) return
    const name = editName.trim()
    if (!name) return
    const next = await runMutation({
      action: 'project.roles.update',
      projectId,
      expectedRevision: activeConfig.revision,
      operationId: crypto.randomUUID(),
      roleId: editRole.roleId,
      name,
      description: editDesc.trim(),
      capabilities: editRole.capabilities,
    }, '角色信息已更新')
    if (next) setEditRole(null)
  }

  const handleDeleteRole = async (role: ProjectRoleDefinition) => {
    if (!activeConfig) return
    const next = await runMutation({
      action: 'project.roles.delete',
      projectId,
      expectedRevision: activeConfig.revision,
      operationId: crypto.randomUUID(),
      roleId: role.roleId,
    }, `已删除角色「${role.name}」`)
    if (next) setSelected('builtin:owner')
  }

  const handleAddMembers = async () => {
    if (!activeConfig || !selectedCustomRole || !assignUsers.length) return
    setBusy(true)
    setMutationError('')
    let latest = activeConfig
    try {
      for (const userId of assignUsers) {
        const currentRoleIds = latest.assignments.find(entry => entry.userId === userId)?.roleIds ?? []
        if (currentRoleIds.includes(selectedCustomRole.roleId)) continue
        latest = await ownerCall(context, 'project-management', {
          action: 'project.roles.assign',
          projectId,
          expectedRevision: latest.revision,
          operationId: crypto.randomUUID(),
          userId,
          roleIds: [...currentRoleIds, selectedCustomRole.roleId],
        }, context.signal) as ProjectAuthorizationConfig
      }
      applyConfig(latest, `已添加 ${assignUsers.length} 名成员`)
      setAssignOpen(false)
      setAssignUsers([])
    } catch (cause) {
      if (latest !== activeConfig) {
        setConfig(latest)
        onChanged?.()
      }
      setMutationError(failureMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveMember = async (userId: string) => {
    if (!activeConfig || !selectedCustomRole) return
    const currentRoleIds = activeConfig.assignments.find(entry => entry.userId === userId)?.roleIds ?? []
    await runMutation({
      action: 'project.roles.assign',
      projectId,
      expectedRevision: activeConfig.revision,
      operationId: crypto.randomUUID(),
      userId,
      roleIds: currentRoleIds.filter(id => id !== selectedCustomRole.roleId),
    }, '已移出该角色')
  }

  const handleImportRoles = async () => {
    if (!activeConfig || !importSource) return
    const next = await runMutation({
      action: 'project.roles.import',
      projectId,
      expectedRevision: activeConfig.revision,
      operationId: crypto.randomUUID(),
      sourceProjectId: importSource,
    }, '已复制源项目的自定义角色')
    if (next) {
      setImportOpen(false)
      setImportSource(undefined)
    }
  }

  const inspectedCapabilities = useMemo<string[]>(() => {
    if (!activeConfig || !inspectMemberId) return []
    if (inspectMemberId === activeConfig.businessOwnerId) {
      return mergeCanonicalCaps([
        ...projectCapabilities,
        ...(activeConfig.defaultMemberCapabilities ?? []),
        ...(activeConfig.actorCapabilities ?? []),
        ...activeConfig.roles.flatMap(role => role.capabilities),
      ])
    }
    const assigned = activeConfig.assignments.find(entry => entry.userId === inspectMemberId)?.roleIds ?? []
    const caps = new Set<string>(activeConfig.defaultMemberCapabilities ?? defaultMemberCapabilities)
    for (const roleId of assigned) {
      const role = roleById.get(roleId)
      if (role) role.capabilities.forEach(cap => caps.add(cap))
    }
    return mergeCanonicalCaps(caps)
  }, [activeConfig, inspectMemberId, roleById])

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {noticeHolder}
      <ReadView state={query.state} retry={() => { setConfig(null); query.reload() }}>
        {() => {
          if (!activeConfig) return null
          const canManage = activeConfig.canManageRoles
          const selectedLocked = selectedCustomRole ? isRoleLockedForActor(selectedCustomRole) : false
          const selectedUnknownCaps = selectedCustomRole ? roleUnknownCaps(selectedCustomRole) : []
          const currentUnknownCaps = unknownCapsOf(currentCaps)
          const canEditSelected = Boolean(selectedCustomRole && canManage && !selectedLocked && selectedUnknownCaps.length === 0)
          const assignedIds = selectedCustomRole ? membersInRole(selectedCustomRole.roleId) : []
          const assignableMembers = roster.filter(member => !assignedIds.includes(member.id))
          const ownerMember = memberById.get(activeConfig.businessOwnerId)

          return (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <Space size={8} align="center">
                  <Typography.Title level={4} style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>角色与能力矩阵</Typography.Title>
                  <Tooltip title="按项目独立配置；成员实际能力 = 团队成员基线 ∪ 所分配自定义角色的并集。离开团队后项目权限自动失效。">
                    <InfoCircleOutlined aria-label="权限模型说明" style={{ color: 'var(--ui-color-muted)' }} />
                  </Tooltip>
                </Space>
                {canManage && (
                  <Space size={8} wrap>
                    <Button
                      icon={<CopyOutlined />}
                      disabled={!peerProjects.length || busy}
                      onClick={() => setImportOpen(true)}
                    >
                      从项目复制
                    </Button>
                    <Button
                      type="primary"
                      icon={<PlusOutlined />}
                      disabled={activeConfig.roles.length >= 20 || busy}
                      onClick={() => setCreateOpen(true)}
                    >
                      新建角色
                    </Button>
                  </Space>
                )}
              </div>

              {mutationError && (
                <Alert
                  type="error"
                  showIcon
                  closable
                  onClose={() => setMutationError('')}
                  title={mutationError}
                />
              )}

              <section
                aria-label="项目角色与权限主从视图"
                style={{
                  ...s.panel,
                  padding: 0,
                  overflow: 'hidden',
                  display: 'grid',
                  gridTemplateColumns: 'minmax(220px, 260px) minmax(0, 1fr)',
                }}
              >
                <aside
                  aria-label="角色列表"
                  style={{
                    borderRight: '1px solid var(--ui-color-divider)',
                    background: 'var(--ui-color-surface-sunken)',
                    padding: 12,
                    display: 'grid',
                    gap: 14,
                    alignContent: 'start',
                  }}
                >
                  <div style={{ display: 'grid', gap: 4 }}>
                    <div style={{ padding: '4px 8px', fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)', fontWeight: 600 }}>
                      内置基线
                    </div>
                    {[
                      { key: 'builtin:owner' as const, label: '业务负责人', count: '1 人' },
                      { key: 'builtin:member' as const, label: '团队成员', count: `${roster.length} 人` },
                    ].map(item => {
                      const active = effectiveSelected === item.key
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => handleSelectRole(item.key)}
                          style={{
                            border: 'none',
                            width: '100%',
                            textAlign: 'left',
                            padding: '9px 10px',
                            borderRadius: 'var(--ui-radius)',
                            cursor: 'pointer',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                            background: active ? 'var(--ui-color-surface)' : 'transparent',
                            color: active ? 'var(--ui-color-primary-deep)' : 'var(--ui-color-text)',
                            fontWeight: active ? 600 : 500,
                            boxShadow: active ? 'var(--ui-shadow-block), inset 0 0 0 1px var(--ui-color-ring)' : 'none',
                          }}
                        >
                          <Space size={6}>
                            <LockOutlined style={{ fontSize: 12, color: active ? 'var(--ui-color-primary)' : 'var(--ui-color-muted)' }} />
                            <span>{item.label}</span>
                          </Space>
                          <span style={{ fontSize: 'var(--ui-font-size-caption)', color: active ? 'var(--ui-color-primary)' : 'var(--ui-color-muted)' }}>
                            {item.count}
                          </span>
                        </button>
                      )
                    })}
                  </div>

                  <div style={{ display: 'grid', gap: 4 }}>
                    <div style={{ padding: '4px 8px', display: 'flex', justifyContent: 'space-between', fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)', fontWeight: 600 }}>
                      <span>自定义角色</span>
                      <span>{activeConfig.roles.length}/20</span>
                    </div>
                    {!activeConfig.roles.length ? (
                      <div style={{ padding: '12px 8px', fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)' }}>
                        暂无自定义角色
                      </div>
                    ) : (
                      activeConfig.roles.map(role => {
                        const key: SelectedKey = `role:${role.roleId}`
                        const active = effectiveSelected === key
                        const count = membersInRole(role.roleId).length
                        return (
                          <button
                            key={role.roleId}
                            type="button"
                            onClick={() => handleSelectRole(key)}
                            style={{
                              border: 'none',
                              width: '100%',
                              textAlign: 'left',
                              padding: '9px 10px',
                              borderRadius: 'var(--ui-radius)',
                              cursor: 'pointer',
                              display: 'grid',
                              gap: 2,
                              background: active ? 'var(--ui-color-surface)' : 'transparent',
                              color: active ? 'var(--ui-color-primary-deep)' : 'var(--ui-color-text)',
                              boxShadow: active ? 'var(--ui-shadow-block), inset 0 0 0 1px var(--ui-color-ring)' : 'none',
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                              <span style={{ fontWeight: active ? 600 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {role.name}
                              </span>
                              <span style={{ fontSize: 'var(--ui-font-size-caption)', color: active ? 'var(--ui-color-primary)' : 'var(--ui-color-muted)', flexShrink: 0 }}>
                                {count} 人
                              </span>
                            </div>
                            <span style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)' }}>
                              {role.capabilities.length} 项能力
                            </span>
                          </button>
                        )
                      })
                    )}
                  </div>
                </aside>

                <div style={{ padding: 20, display: 'grid', gap: 20, alignContent: 'start' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap', paddingBottom: 14, borderBottom: '1px solid var(--ui-color-divider)' }}>
                    <div style={{ display: 'grid', gap: 4 }}>
                      <Space size={8} align="center" wrap>
                        <Typography.Title level={4} style={{ margin: 0, fontSize: 16 }}>
                          {effectiveSelected === 'builtin:owner'
                            ? '业务负责人'
                            : effectiveSelected === 'builtin:member'
                              ? '团队成员'
                              : selectedCustomRole!.name}
                        </Typography.Title>
                        {!selectedCustomRole ? (
                          <Tag style={{ margin: 0 }}>内置</Tag>
                        ) : (
                          <Typography.Text code style={{ fontSize: 'var(--ui-font-size-caption)' }}>
                            {selectedCustomRole.roleId}
                          </Typography.Text>
                        )}
                        {selectedCustomRole && selectedLocked && canManage && (
                          <Tooltip title="该角色包含你未持有的能力，不能修改或删除">
                            <Tag icon={<LockOutlined />} style={{ margin: 0, background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)', borderColor: 'transparent' }}>
                              受防提权保护
                            </Tag>
                          </Tooltip>
                        )}
                        {selectedCustomRole && selectedUnknownCaps.length > 0 && (
                          <Tooltip title={`该角色包含当前客户端版本未识别的能力（${selectedUnknownCaps.join('、')}），请更新客户端后再修改`}>
                            <Tag icon={<LockOutlined />} style={{ margin: 0, background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)', borderColor: 'transparent' }}>
                              需更新客户端
                            </Tag>
                          </Tooltip>
                        )}
                      </Space>
                      {selectedCustomRole?.description && (
                        <Typography.Text type="secondary" style={{ fontSize: 'var(--ui-font-size-note)' }}>
                          {selectedCustomRole.description}
                        </Typography.Text>
                      )}
                    </div>
                    {canEditSelected && selectedCustomRole && (
                      <Space size={8}>
                        <Button
                          size="small"
                          icon={<EditOutlined />}
                          disabled={busy}
                          onClick={() => {
                            setEditRole(selectedCustomRole)
                            setEditName(selectedCustomRole.name)
                            setEditDesc(selectedCustomRole.description)
                          }}
                        >
                          重命名
                        </Button>
                        <Popconfirm
                          title={`确认删除角色「${selectedCustomRole.name}」？`}
                          okText="删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void handleDeleteRole(selectedCustomRole)}
                        >
                          <Button size="small" danger icon={<DeleteOutlined />} disabled={busy}>
                            删除
                          </Button>
                        </Popconfirm>
                      </Space>
                    )}
                  </div>

                  <div style={{ display: 'grid', gap: 12 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                      <Space size={6} align="center">
                        <SafetyCertificateOutlined style={{ color: 'var(--ui-color-primary)' }} />
                        <span style={{ fontWeight: 600 }}>能力矩阵</span>
                      </Space>
                      {capsDirty && (
                        <Space size={8}>
                          <Button size="small" disabled={busy} onClick={() => setDraftCaps(null)}>还原</Button>
                          <Button size="small" type="primary" loading={busy} onClick={() => void handleSaveCaps()}>保存更改</Button>
                        </Space>
                      )}
                    </div>
                    <div style={{ display: 'grid', gap: 10 }}>
                      {capabilityGroups.map(group => (
                        <div
                          key={group.domain}
                          style={{
                            padding: '10px 12px',
                            borderRadius: 'var(--ui-radius)',
                            background: 'var(--ui-color-surface-sunken)',
                            display: 'grid',
                            gridTemplateColumns: '88px minmax(0, 1fr)',
                            gap: 12,
                            alignItems: 'center',
                          }}
                        >
                          <span style={{ fontSize: 'var(--ui-font-size-note)', color: 'var(--ui-color-text-secondary)', fontWeight: 500 }}>
                            {group.domain}
                          </span>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 18px' }}>
                            {group.items.map(item => {
                              const checked = currentCaps.includes(item.key)
                              const actorLacks = !actorCapSet.has(item.key)
                              const disabled = !canEditSelected || actorLacks || busy
                              const checkbox = (
                                <Checkbox
                                  checked={checked}
                                  disabled={disabled}
                                  onChange={event => handleToggleCap(item.key, event.target.checked)}
                                >
                                  <Space size={4}>
                                    <span>{item.label}</span>
                                    {item.danger && (
                                      <Tag style={{ margin: 0, fontSize: 11, lineHeight: '16px', paddingInline: 5, background: 'var(--ui-color-danger-soft)', color: 'var(--ui-color-danger)', borderColor: 'transparent' }}>
                                        高危
                                      </Tag>
                                    )}
                                  </Space>
                                </Checkbox>
                              )
                              return (
                                <Tooltip
                                  key={item.key}
                                  title={canEditSelected && actorLacks ? `你未持有 ${item.key}，无法授予` : `${item.key}：${item.tip}`}
                                >
                                  <span>{checkbox}</span>
                                </Tooltip>
                              )
                            })}
                          </div>
                        </div>
                      ))}
                      {currentUnknownCaps.length > 0 && (
                        <div
                          style={{
                            padding: '10px 12px',
                            borderRadius: 'var(--ui-radius)',
                            background: 'var(--ui-color-surface-sunken)',
                            display: 'grid',
                            gridTemplateColumns: '88px minmax(0, 1fr)',
                            gap: 12,
                            alignItems: 'center',
                          }}
                        >
                          <span style={{ fontSize: 'var(--ui-font-size-note)', color: 'var(--ui-color-text-secondary)', fontWeight: 500 }}>
                            未识别能力
                          </span>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 18px' }}>
                            {currentUnknownCaps.map(cap => (
                              <Tooltip key={cap} title={`${cap}：当前客户端版本未识别该能力，请更新客户端后再管理`}>
                                <span>
                                  <Checkbox checked disabled>
                                    <Typography.Text code style={{ fontSize: 'var(--ui-font-size-caption)' }}>
                                      {cap}
                                    </Typography.Text>
                                  </Checkbox>
                                </span>
                              </Tooltip>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  <div style={{ display: 'grid', gap: 12 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                      <span style={{ fontWeight: 600 }}>成员</span>
                      {canEditSelected && (
                        <Button
                          size="small"
                          icon={<UserAddOutlined />}
                          disabled={!assignableMembers.length || busy}
                          onClick={() => {
                            setAssignUsers([])
                            setAssignOpen(true)
                          }}
                        >
                          添加成员
                        </Button>
                      )}
                    </div>

                    {effectiveSelected === 'builtin:owner' ? (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px', borderRadius: 'var(--ui-radius)', border: '1px solid var(--ui-color-divider)' }}>
                        <Space size={10}>
                          <Avatar size={26}>{(ownerMember?.name ?? activeConfig.businessOwnerId).slice(0, 1)}</Avatar>
                          <span>{ownerMember?.name ?? activeConfig.businessOwnerId}</span>
                        </Space>
                        <Tag style={{ margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary)', borderColor: 'transparent' }}>
                          业务 Owner
                        </Tag>
                      </div>
                    ) : effectiveSelected === 'builtin:member' ? (
                      <div style={{ padding: '10px 12px', borderRadius: 'var(--ui-radius)', border: '1px solid var(--ui-color-divider)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                        <span style={{ color: 'var(--ui-color-text-secondary)' }}>当前团队全部成员自动生效</span>
                        <Tag style={{ margin: 0 }}>{roster.length} 人</Tag>
                      </div>
                    ) : !assignedIds.length ? (
                      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂未分配成员" style={{ margin: '8px 0' }} />
                    ) : (
                      <div style={{ display: 'grid', gap: 8 }}>
                        {assignedIds.map(userId => {
                          const member = memberById.get(userId)
                          const otherRoleIds = (activeConfig.assignments.find(entry => entry.userId === userId)?.roleIds ?? [])
                            .filter(id => id !== selectedCustomRole!.roleId)
                          return (
                            <div
                              key={userId}
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: 12,
                                padding: '8px 12px',
                                borderRadius: 'var(--ui-radius)',
                                border: '1px solid var(--ui-color-divider)',
                              }}
                            >
                              <Space size={10} wrap>
                                <Avatar size={24}>{(member?.name ?? userId).slice(0, 1)}</Avatar>
                                <span>{member?.name ?? userId}</span>
                                {!member && (
                                  <Tag style={{ margin: 0, background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)', borderColor: 'transparent' }}>
                                    已移出团队
                                  </Tag>
                                )}
                                {otherRoleIds.map(id => (
                                  <Tag key={id} style={{ margin: 0 }}>{roleById.get(id)?.name ?? id}</Tag>
                                ))}
                              </Space>
                              {canEditSelected && (
                                <Button size="small" type="text" danger disabled={busy} onClick={() => void handleRemoveMember(userId)}>
                                  移除
                                </Button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </section>

              <section
                aria-label="成员生效能力查询"
                style={{
                  ...s.panel,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <Space size={10} align="center" wrap>
                  <span style={{ fontSize: 'var(--ui-font-size-note)', color: 'var(--ui-color-text-secondary)', fontWeight: 500 }}>
                    生效能力核验
                  </span>
                  <Select
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    placeholder="选择成员查看合并后能力"
                    style={{ width: 220 }}
                    value={inspectMemberId}
                    onChange={setInspectMemberId}
                    options={roster.map(member => ({ value: member.id, label: member.name }))}
                  />
                </Space>
                {inspectMemberId && (
                  <Space size={[6, 6]} wrap>
                    {inspectedCapabilities.map(cap => {
                      const meta = isProjectCapability(cap) ? capabilityLabel.get(cap) : undefined
                      return (
                        <Tag
                          key={cap}
                          style={{
                            margin: 0,
                            ...(meta?.danger ? { background: 'var(--ui-color-danger-soft)', color: 'var(--ui-color-danger)', borderColor: 'transparent' } : {}),
                          }}
                        >
                          {meta?.label ?? cap}
                        </Tag>
                      )
                    })}
                  </Space>
                )}
              </section>

              <Modal
                title="新建自定义角色"
                open={createOpen}
                onCancel={() => setCreateOpen(false)}
                onOk={() => void handleCreateRole()}
                okText="创建"
                cancelText="取消"
                okButtonProps={{ disabled: !createName.trim(), loading: busy }}
                destroyOnHidden
                width={560}
              >
                <div style={{ display: 'grid', gap: 14, paddingTop: 8 }}>
                  <label style={{ display: 'grid', gap: 6, fontSize: 'var(--ui-font-size-note)' }}>
                    角色名称
                    <Input
                      aria-label="新角色名称"
                      maxLength={40}
                      placeholder="例如：环境管理员、测试负责人"
                      value={createName}
                      onChange={event => setCreateName(event.target.value)}
                    />
                  </label>
                  <label style={{ display: 'grid', gap: 6, fontSize: 'var(--ui-font-size-note)' }}>
                    说明（可选）
                    <Input
                      aria-label="新角色说明"
                      maxLength={200}
                      value={createDesc}
                      onChange={event => setCreateDesc(event.target.value)}
                    />
                  </label>
                  <div style={{ display: 'grid', gap: 8 }}>
                    <span style={{ fontSize: 'var(--ui-font-size-note)', fontWeight: 500 }}>能力</span>
                    {capabilityGroups.map(group => (
                      <div key={group.domain} style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px', alignItems: 'center' }}>
                        <span style={{ width: 68, fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)' }}>{group.domain}</span>
                        {group.items.map(item => {
                          const disabled = !actorCapSet.has(item.key)
                          return (
                            <Checkbox
                              key={item.key}
                              disabled={disabled}
                              checked={createCaps.includes(item.key)}
                              onChange={event => {
                                setCreateCaps(prev =>
                                  event.target.checked
                                    ? canonicalCaps([...prev, item.key])
                                    : prev.filter(cap => cap !== item.key),
                                )
                              }}
                            >
                              {item.label}
                            </Checkbox>
                          )
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </Modal>

              <Modal
                title="编辑角色信息"
                open={Boolean(editRole)}
                onCancel={() => setEditRole(null)}
                onOk={() => void handleSaveRoleMeta()}
                okText="保存"
                cancelText="取消"
                okButtonProps={{ disabled: !editName.trim(), loading: busy }}
                destroyOnHidden
                width={440}
              >
                <div style={{ display: 'grid', gap: 14, paddingTop: 8 }}>
                  <label style={{ display: 'grid', gap: 6, fontSize: 'var(--ui-font-size-note)' }}>
                    角色名称
                    <Input maxLength={40} value={editName} onChange={event => setEditName(event.target.value)} />
                  </label>
                  <label style={{ display: 'grid', gap: 6, fontSize: 'var(--ui-font-size-note)' }}>
                    说明（可选）
                    <Input maxLength={200} value={editDesc} onChange={event => setEditDesc(event.target.value)} />
                  </label>
                </div>
              </Modal>

              <Modal
                title={`添加成员到「${selectedCustomRole?.name ?? ''}」`}
                open={assignOpen}
                onCancel={() => setAssignOpen(false)}
                onOk={() => void handleAddMembers()}
                okText="添加"
                cancelText="取消"
                okButtonProps={{ disabled: !assignUsers.length, loading: busy }}
                destroyOnHidden
                width={440}
              >
                <Select
                  mode="multiple"
                  showSearch
                  optionFilterProp="label"
                  placeholder="选择团队成员"
                  style={{ width: '100%', marginTop: 8 }}
                  value={assignUsers}
                  onChange={setAssignUsers}
                  options={assignableMembers.map(member => ({ value: member.id, label: member.name }))}
                />
              </Modal>

              <Modal
                title="从同团队项目复制角色"
                open={importOpen}
                onCancel={() => setImportOpen(false)}
                onOk={() => void handleImportRoles()}
                okText="复制角色"
                cancelText="取消"
                okButtonProps={{ disabled: !importSource, loading: busy }}
                destroyOnHidden
                width={440}
              >
                <div style={{ display: 'grid', gap: 12, paddingTop: 8 }}>
                  <Select
                    showSearch
                    optionFilterProp="label"
                    placeholder="选择同团队源项目"
                    style={{ width: '100%' }}
                    value={importSource}
                    onChange={setImportSource}
                    options={peerProjects.map(item => ({ value: item.projectId, label: item.name }))}
                  />
                </div>
              </Modal>
            </>
          )
        }}
      </ReadView>
    </div>
  )
}
