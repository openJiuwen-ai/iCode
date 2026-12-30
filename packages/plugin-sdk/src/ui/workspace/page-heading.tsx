// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from 'react'
import { Typography } from 'antd'
import { ui } from '../../../../../framework/client/ui/src/contracts/ui.js'

export function PageHeading({ title, actions }: { title: string; actions?: ReactNode }) {
  return <header className={ui.panelHead} style={{ marginBottom: 4 }}>
    <Typography.Title level={2} style={{ margin: 0, fontSize: 'var(--ui-font-size-page-title)', fontWeight: 650, letterSpacing: '-0.015em', lineHeight: 1.25 }}>{title}</Typography.Title>
    {actions}
  </header>
}
