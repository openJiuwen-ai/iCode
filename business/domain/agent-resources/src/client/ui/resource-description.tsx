// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useRef, useState } from 'react'
import { Button, Popover, Tooltip } from 'antd'
import { DownOutlined, InfoCircleOutlined, UpOutlined } from '@ant-design/icons'
import type { LocalResourceCard } from '../../shared/local-resource-contract.js'
import { DirectoryPath } from './discovery-settings.js'

function SkillSourceInfo({ source, distinguish }: { source: NonNullable<LocalResourceCard['skillSource']>; distinguish: boolean }) {
  const [open, setOpen] = useState(false)
  const { origin, entryRoot, realRoot } = source
  const parts = entryRoot.split(/[\\/]/).filter(Boolean)
  const directory = parts.slice(-3, -1).join(' / ') || entryRoot
  const project = origin.kind === 'project' && origin.projectName
  const label = project || (origin.kind === 'shared' ? '~/.agents/skills' : directory)
  const worktree = origin.kind === 'project' && distinguish && origin.worktree?.split(/[\\/]/).slice(-2).join(' / ')
  const details = <div style={{ maxWidth: 'min(380px, 80vw)', overflowWrap: 'anywhere' }}>
    {origin.kind === 'project' && origin.projectName && <div>{origin.projectName}</div>}
    {origin.kind === 'project' && origin.worktree && <div>工作目录 <DirectoryPath path={origin.worktree} /></div>}
    {origin.kind === 'agent' && origin.instanceId && <div>{origin.instanceId}</div>}
    <div>资源目录 <DirectoryPath path={entryRoot} /></div>
    {entryRoot !== realRoot && <div>实际目录 <DirectoryPath path={realRoot} /></div>}
    {origin.kind === 'project' && <div>此 Skill 位于项目目录，由 Agent 按项目设置加载。如需跨项目应用，请先另存本地副本。</div>}
    {origin.kind === 'shared' && <div>支持该目录的 Agent 可发现此 Skill。</div>}
  </div>
  return <> · <span style={{ display: 'inline-flex', alignItems: 'center', verticalAlign: 'middle', maxWidth: '100%' }}>
    {project && <span style={{ whiteSpace: 'nowrap' }}>来自「</span>}
    <span style={{ maxWidth: 'min(24em, 40vw)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
    {project && <span style={{ whiteSpace: 'nowrap' }}>」项目</span>}
    {worktree && <span style={{ overflowWrap: 'anywhere' }}> · {worktree}</span>}
    <Popover content={details} trigger={['hover', 'click']} open={open} onOpenChange={setOpen}>
      <Button type="text" size="small" aria-label="查看来源详情" aria-expanded={open} icon={<InfoCircleOutlined />}
        style={{ color: 'inherit' }} onClick={() => setOpen(true)} />
    </Popover>
  </span></>
}

export function LocalResourceInfo({ source, distinguish, description, expanded, onExpand }: {
  source?: LocalResourceCard['skillSource']; distinguish: boolean; description?: string
  expanded: boolean; onExpand(open: boolean): void
}) {
  const [open, setOpen] = useState(expanded)
  return <>
    {source && <SkillSourceInfo source={source} distinguish={distinguish} />}
    {description && <> · <Button type="text" size="small" aria-expanded={open}
      style={{ color: 'inherit', font: 'inherit', gap: 4, paddingInline: 2, verticalAlign: 'middle' }}
      onClick={() => { onExpand(!open); setOpen(!open) }}>
      简介{open ? <UpOutlined /> : <DownOutlined />}
    </Button></>}
    {description && open && <span style={{ display: 'block', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', paddingTop: 4 }}>{description}</span>}
  </>
}

export function ResourceDescription({ text }: { text: string }) {
  const paragraph = useRef<HTMLParagraphElement>(null)
  const [open, setOpen] = useState(false)
  return <Tooltip title={text} open={open} trigger={['hover', 'focus']}
    color="var(--ui-color-surface)"
    styles={{
      root: { maxWidth: 'min(520px, calc(100vw - 32px))' },
      container: { color: 'var(--ui-color-text)', border: '1px solid var(--ui-color-border)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 'min(480px, 60vh)', overflowY: 'auto' },
    }}
    onOpenChange={next => {
      const node = paragraph.current
      setOpen(next && !!node && (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth))
    }}>
    <p ref={paragraph} className="resource-description" tabIndex={0} onKeyDown={event => { if (event.key === 'Escape') setOpen(false) }}>{text}</p>
  </Tooltip>
}
