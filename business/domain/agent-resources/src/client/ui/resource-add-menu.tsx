// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button, ConfigProvider, Dropdown, theme } from 'antd'
import { createRoot } from 'react-dom/client'
import { reactRootIdentifierPrefix } from '@icode-teams/plugin-sdk/ui'
import { prefersReducedMotion } from '@icode-teams/plugin-sdk/ui'

export function resourceAddMenu(doc: Document, signal: AbortSignal, options: {
  fromAgent(): void
  fromSquare(): void
  createModel(): void
  createMcp(): void
}) {
  const host = doc.createElement('span')
  const root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
  const render = () => {
    if (signal.aborted) return
    const css = getComputedStyle(doc.documentElement)
    const color = (name: string) => css.getPropertyValue(`--ui-color-${name}`).trim() || undefined
    root.render(<ConfigProvider theme={{ algorithm: doc.documentElement.dataset.theme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
      token: { colorPrimary: color('primary'), colorText: color('text'), colorBgContainer: color('surface'), colorBgElevated: color('surface'), colorBorder: color('border'), ...(prefersReducedMotion() ? { motion: false } : {}) } }}>
      <Dropdown trigger={['click']} menu={{ items: [
        { key: 'agent', label: '从 Agent 配置添加' },
        { key: 'square', label: '去资源广场获取' },
        { type: 'divider' },
        { key: 'model', label: '创建模型' },
        { key: 'mcp', label: '创建 MCP' },
      ], onClick: ({ key, domEvent }) => {
        if (domEvent.type === 'keydown') {
          domEvent.preventDefault()
          domEvent.stopPropagation()
        }
        if (key === 'agent') options.fromAgent()
        else if (key === 'square') options.fromSquare()
        else if (key === 'model') options.createModel()
        else if (key === 'mcp') options.createMcp()
      } }}>
        <Button type="primary" aria-label="添加资源">＋ 添加资源 ▾</Button>
      </Dropdown>
    </ConfigProvider>)
  }
  const observer = new MutationObserver(render)
  observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  signal.addEventListener('abort', () => { observer.disconnect(); root.unmount() }, { once: true })
  render()
  return host
}
