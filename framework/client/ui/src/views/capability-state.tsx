// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from 'react'
import { ApiOutlined, AppstoreOutlined, BarChartOutlined, BookOutlined, CommentOutlined, FolderOutlined, HomeOutlined, LinkOutlined, RobotOutlined, SendOutlined, SettingOutlined, ShopOutlined, TeamOutlined } from '@ant-design/icons'
import { pageRouteHash, type ClientContext, type PageDefinition } from '../page-registry.js'

const icons: Record<string, ReactNode> = {
  home: <HomeOutlined />, agent: <RobotOutlined />, sessions: <CommentOutlined />, projects: <FolderOutlined />,
  insights: <BarChartOutlined />, members: <TeamOutlined />, settings: <SettingOutlined />, connections: <LinkOutlined />,
  integrations: <ApiOutlined />, marketplace: <ShopOutlined />, publications: <SendOutlined />, subscriptions: <BookOutlined />,
}

export function CapabilityState({ page, context }: { page: PageDefinition; context?: ClientContext }) {
  const icon = icons[page.icon ?? page.id] ?? <AppstoreOutlined />
  return <section className="page-state capability-state" role="status" aria-label={`${page.title}能力状态`}>
    <span className="capability-state-icon" aria-hidden="true">{icon}</span>
    <div className="capability-state-content">
      <h3>{page.title}尚未接入</h3>
      {page.id === 'insights' && context?.teamId && <a href={pageRouteHash({ route: 'projects', groupId: 'team' }, context)}>返回团队项目</a>}
    </div>
  </section>
}
