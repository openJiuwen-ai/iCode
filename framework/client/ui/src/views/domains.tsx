// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button } from 'antd'
import { ApiOutlined, AppstoreOutlined, ControlOutlined, DatabaseOutlined, LinkOutlined, RobotOutlined } from '@ant-design/icons'
import type { PageDefinition } from '../page-registry.js'
import type { AppView } from '../types.js'

export function DomainView({ view, pages }: { view: AppView; pages: PageDefinition[] }) {
  if (view === 'compat') return <section className="panel"><h2>已安装业务插件</h2><div className="commands">{pages.filter(item => item.contribution).map(item => <Button key={item.id} onClick={() => location.hash = item.route}>{item.title}</Button>)}</div></section>
  if (view === 'knowledge') return <section className="panel"><h2>知识全生命周期</h2><p>候选知识与治理、版本发布、检索推荐、引用和效果反馈。</p><p className="empty">当前 Demo 尚未移植知识管理插件。</p></section>
  if (view === 'data') return <section className="panel"><h2>采集与数据开放</h2><div className="domain-cards"><article><strong><span className="nav-icon"><DatabaseOutlined /></span>采集与上报</strong><span>Hook、Relay、可靠上传和状态诊断。</span></article><article><strong><span className="nav-icon"><ApiOutlined /></span>数据开放</strong><span>为轨迹分析、知识挖掘和业务效果分析提供数据。</span></article></div><p className="empty">当前能力运行在后台，业务管理页面待数据插件接入。</p></section>
  if (view === 'configuration') return <section className="panel"><h2>配置中心</h2><div className="domain-cards"><article><strong><span className="nav-icon"><RobotOutlined /></span>Agent 配置</strong><span>运行参数、默认能力与应用版本。</span></article><article><strong><span className="nav-icon"><LinkOutlined /></span>Model 连接</strong><span>模型来源、凭据引用和可用性。</span></article><article><strong><span className="nav-icon"><AppstoreOutlined /></span>Skill / MCP</strong><span>组件选择、启停、版本与作用范围。</span></article><article><strong><span className="nav-icon"><ControlOutlined /></span>配置应用状态</strong><span>Desired / Applied Revision 和失败回退。</span></article></div><p className="empty">当前先确定业务入口，具体配置插件将在后续业务迁移中补充。</p></section>
  return null
}
