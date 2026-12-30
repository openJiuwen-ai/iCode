// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { App as AntdApp, Button, Collapse, Segmented } from 'antd'
import { DeleteOutlined } from '@ant-design/icons'
import { useBrowserObservation } from '../../browser-observation.js'
import type { CSSProperties } from 'react'
import type { ShellAppearance } from '../../appearance.js'
import { uiIconSvg } from '../../contracts/ui-icons.js'
import { uiPaletteIds, uiPaletteLabels, uiPalettes, type UiPaletteId, type UiThemeMode, type UiThemePreference } from '../../contracts/theme-palettes.js'

function InlineIcon({ name, size = 14 }: { name: Parameters<typeof uiIconSvg>[0]; size?: number }) {
  return <span style={{ display: 'inline-flex', alignItems: 'center' }} dangerouslySetInnerHTML={{ __html: uiIconSvg(name, size) }} />
}

export function SettingsView({
  appearance,
  onError,
  productVersion,
  onCheckUpdates,
}: {
  appearance: ShellAppearance
  onError: (message: string) => void
  productVersion?: import('../../../../../../engineering/release/contracts/product-release.js').ProductVersionState
  onCheckUpdates?: () => void
}) {
  const { tracedFetch } = useBrowserObservation()
  const { modal } = AntdApp.useApp()

  async function uninstall() {
    if (!await modal.confirm({ title: '卸载 iCode Teams', content: '将停止 iCode Teams 并移除程序，保留本地配置、设备身份和业务数据以便重装。确定继续？', okText: '确认卸载', okButtonProps: { danger: true }, cancelText: '取消' })) return
    const response = await tracedFetch('ui.client.uninstall', '/api/uninstall', { method: 'POST' })
    if (!response.ok) return onError((await response.json()).error ?? `卸载启动失败 (${response.status})`)
    modal.info({ title: '卸载已开始', content: '客户端即将关闭。' })
  }

  const { mode: themeMode, preference, selectPreference } = appearance
  const versionText = productVersion?.version ? `v${productVersion.version.replace(/^v/, '')}` : 'v2.0.0'
  const isModified = productVersion?.status === 'modified'
  return <div className="page-stack client-settings-page">
    <h1 className="client-settings-heading">外观与客户端</h1>
    <div className="client-set-rows">
      <div className="client-set-row">
        <div className="client-set-label">主题模式</div>
        <div className="client-set-control">
          <Segmented
            aria-label="主题"
            value={preference}
            options={[
              { label: <span className="client-seg-opt"><InlineIcon name="sun" size={13} />浅色</span>, value: 'light' },
              { label: <span className="client-seg-opt"><InlineIcon name="moon" size={13} />深色</span>, value: 'dark' },
              { label: <span className="client-seg-opt"><InlineIcon name="monitor" size={13} />跟随系统</span>, value: 'system' },
            ]}
            onChange={value => selectPreference(value as UiThemePreference)}
          />
        </div>
      </div>
      <div className="client-set-row">
        <div className="client-set-label">配色</div>
        <div className="client-set-control"><PalettePicker mode={themeMode} value={appearance.palette} onChange={appearance.selectPalette} /></div>
      </div>
      <div className="client-set-row">
        <div className="client-set-label">客户端版本</div>
        <div className="client-set-control client-version-row">
          <span className="client-version-text">{versionText}</span>
          <span className="ui-pill" data-dot="true" data-tone={isModified ? 'warn' : 'ok'}>{isModified ? '组件有差异' : '组件一致'}</span>
          <span style={{ flex: 1 }} />
          {onCheckUpdates && <Button size="small" icon={<InlineIcon name="refresh-cw" size={13} />} onClick={onCheckUpdates}>检查更新</Button>}
        </div>
      </div>
      <div className="client-set-row">
        <div className="client-set-label">诊断与维护</div>
        <div className="client-set-control" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Button href="#diagnostics" icon={<InlineIcon name="activity" size={14} />}>系统诊断</Button>
          <Button href="?recovery=1" icon={<InlineIcon name="wrench" size={14} />}>升级与恢复</Button>
        </div>
      </div>
    </div>
    <Collapse ghost className="client-advanced-collapse" items={[{ key: 'advanced', label: '高级选项', children: <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}><span style={{ color: 'var(--ui-color-muted)', fontSize: 'var(--ui-font-size-note)' }}>卸载客户端，保留本地配置和业务数据。</span><Button danger aria-label="卸载 iCode Teams" icon={<DeleteOutlined />} onClick={() => void uninstall()}>卸载 iCode Teams</Button></div> }]} />
  </div>
}

function PalettePicker({ mode, value, onChange }: { mode: UiThemeMode; value: UiPaletteId; onChange: (palette: UiPaletteId) => void }) {
  return <div className="appearance-palettes" role="radiogroup" aria-label="主题色">
    {uiPaletteIds.map(id => {
      const colors = uiPalettes[id][mode].colors
      const swatch = {
        '--swatch-canvas': colors.bg,
        '--swatch-rail': colors['surface-sunken'],
        '--swatch-card': colors.surface,
        '--swatch-line': colors.border,
        '--swatch-text': colors.text,
        '--swatch-muted': colors.faint,
        '--swatch-accent': colors.primary,
      } as CSSProperties
      const active = value === id
      return <button key={id} type="button" role="radio" aria-label={uiPaletteLabels[id]} aria-checked={active} className="appearance-palette" onClick={() => { if (!active) onChange(id) }}>
        <span className="appearance-palette-swatch" style={swatch} aria-hidden="true">
          <span className="appearance-palette-rail"><i /><i /><i /></span>
          <span className="appearance-palette-card"><i /><i /><i /><b /></span>
          {active && <span className="appearance-palette-check" dangerouslySetInnerHTML={{ __html: uiIconSvg('check', 11) }} />}
        </span>
        <span className="appearance-palette-name">{uiPaletteLabels[id]}</span>
      </button>
    })}
  </div>
}
