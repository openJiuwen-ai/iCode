// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { initializeArchitecture } from './architecture-init.js'
import { useRegionPresent } from './region-probe.js'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Checkbox, Select } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { WorkspaceScan } from '../../contract.js'
import { CommandForm, Field, PathInput, textField } from '@icode-teams/plugin-sdk/ui/workspace'
import { filterPersonOption, personOptions } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, KnownWriteFailure, ownerCall, record } from '@icode-teams/plugin-sdk/ui/workspace'

export function CreateWorkspace({ context, teamId, teams, roster, onTeam, onSaved }: {
  context: UiMountContext; teamId: string; teams: { id: string; name: string }[]; roster: { id: string; name: string }[]
  onTeam(teamId: string): void; onSaved(projectId?: string): void
}) {
  const identity = contextIdentity(context)
  const hasArchitecture = useRegionPresent(context, 'project.architecture')
  const [root, setRoot] = useState(''), [scan, setScan] = useState<WorkspaceScan>(), [selected, select] = useState<string[]>([])
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [owner, setOwner] = useState(identity.subject)
  const [initialize, setInitialize] = useState(true)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  const invalidate = () => { active.current?.abort(); setScan(undefined); select([]); setError(''); setBusy(false) }
  const inspect = async (targetRoot?: string) => {
    const nextRoot = (targetRoot ?? root).trim()
    invalidate()
    const controller = new AbortController(); active.current = controller
    const signal = AbortSignal.any([context.signal, controller.signal]); setBusy(true)
    try {
      const result = await ownerCall(context, 'project-management', { action: 'workspace.inspect', teamId, root: nextRoot, expectedIdentity: identity }, signal) as WorkspaceScan
      signal.throwIfAborted()
      if (!result || typeof result.root !== 'string' || typeof result.fingerprint !== 'string' || !Array.isArray(result.repositories) || result.repositories.some(r => !r.repositoryId || !r.identity || !r.remoteUrl || !Array.isArray(r.directories))) throw new Error('目录识别响应无效')
      setScan(result); select(result.repositories.map(r => r.repositoryId))
    } catch (cause) {
      if (!signal.aborted) {
        const raw = failureMessage(cause)
        setError(raw.replace(/^[a-z0-9]+(?:-[a-z0-9]+)+:\s*/, ''))
      }
    }
    finally { if (!signal.aborted) setBusy(false) }
  }
  return <CommandForm context={context} principal={identity.subject} scope={`project-create:${teamId}`} label="创建项目" canSubmit={!!scan} onSaved={saved => {
    const project = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as { project?: { projectId?: unknown } }).project : undefined
    const projectId = typeof project?.projectId === 'string' && project.projectId ? project.projectId : undefined
    if (hasArchitecture && projectId && initialize && selected.length && owner === identity.subject) initializeArchitecture(context, projectId, 1)
    onSaved(projectId)
  }} verifyLabel="确认采用项目当前默认目录" verify={(_id, signal, original) => {
    const request = record(JSON.parse(original.body))
    if (request.action !== 'workspace.create' || request.teamId !== teamId) throw new Error('请显式重试原写入')
    return ownerCall(context, 'project-management', { ...request, action: 'workspace.reconcile' }, signal)
  }} send={async (data, operationId, signal) => {
    if (!scan) throw new KnownWriteFailure('请先识别项目根目录', 422)
    if (!roster.some(m => m.id === owner)) throw new KnownWriteFailure('请选择当前团队成员作为业务 Owner', 422)
    const name = textField(data, 'name'), description = textField(data, 'description')
    if (!name || name.length > 120 || description.length > 4096) throw new KnownWriteFailure('项目名称须为 1–120 个字符，说明至多 4096 个字符', 422)
    const result = record(await ownerCall(context, 'project-management', { action: 'workspace.create', operationId, teamId, expectedIdentity: identity, root: root.trim(), canonicalRoot: scan.root, fingerprint: scan.fingerprint,
      definition: { name, description, businessOwnerId: owner, visibility: 'team',
        repositories: scan.repositories.filter(r => selected.includes(r.repositoryId)).map(({ repositoryId, identity, remoteUrl }) => ({ repositoryId, identity, remoteUrl, mainBranch: textField(data, 'main-' + repositoryId) || undefined })), resources: [] } }, signal))
    if (result.state === 'workspace-review-required') { invalidate(); throw new KnownWriteFailure(String(result.diagnostic), 422) }
    return result
  }}>
    <label>所属团队<Select aria-label="所属团队" showSearch optionFilterProp="label" value={teamId} options={teams.map(t => ({ value: t.id, label: t.name }))} onChange={id => { invalidate(); onTeam(id) }} style={{ width: '100%' }} /></label>
    <label>项目根目录<PathInput pathPicker={context.pathPicker} mode="directory" pickerTitle="选择项目根目录" ariaLabel="项目根目录" required value={root} onPressEnter={e => { e.preventDefault(); if (root.trim()) void inspect() }} onBlur={e => {
      const next = e.relatedTarget
      if (!busy && !scan && !error && root.trim() && next instanceof HTMLElement && e.currentTarget.form?.contains(next) && !next.closest('button')) void inspect()
    }} onChange={next => { invalidate(); setRoot(next) }} onPicked={picked => { setRoot(picked); if (picked.trim()) void inspect(picked) }} placeholder="本机目录的绝对路径" /></label>
    <Button htmlType="button" loading={busy} disabled={!root.trim()} onClick={() => void inspect()}>识别仓库</Button>
    {error && <Alert type="error" title={error} />}
    {scan && (scan.repositories.length ? <label>纳入项目的仓库<Checkbox.Group value={selected} onChange={v => select(v.map(String))} options={scan.repositories.map(r => ({ value: r.repositoryId, label: <span>{r.identity} · {r.directories.join('、')}<br/>{r.remoteUrl}</span> }))} /></label> : <span>未识别到远端仓库</span>)}
    {scan?.repositories.filter(r => selected.includes(r.repositoryId)).map(r => <Field key={r.repositoryId} required={false} label={r.identity + ' 主干分支（留空自动识别远端默认分支）'} name={'main-' + r.repositoryId}/>)}
    {hasArchitecture && !!selected.length && (owner === identity.subject ? <Checkbox checked={initialize} onChange={e => setInitialize(e.target.checked)}>创建后自动发布首版架构蓝图</Checkbox> : <span>由指定的业务 Owner 在架构蓝图中初始化</span>)}
    <Field label="项目名称" name="name" /><Field label="说明" name="description" multiline required={false} />
    <label>业务 Owner<Select aria-label="项目业务 Owner" showSearch filterOption={filterPersonOption} placeholder="按姓名或工号选择" value={owner} options={personOptions(roster)} onChange={setOwner} style={{ width: '100%' }} /></label>
  </CommandForm>
}
