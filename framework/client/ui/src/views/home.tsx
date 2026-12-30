// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button } from 'antd'
import { AppstoreOutlined, MonitorOutlined, RobotOutlined } from '@ant-design/icons'
import { domainIcons, navigate, titles } from '../navigation.js'
import type { AppView } from '../types.js'

interface HomeViewProps {
  hostname?: string
  online: boolean
  componentCount: number
  customAppCount: number
}

export function HomeView({ hostname, online, componentCount, customAppCount }: HomeViewProps) {
  return <>
    <section className="panel home-summary"><div><p className="eyebrow">当前客户端</p><h2>{hostname ?? '本机'}</h2><p className={`status ${online ? 'online' : 'offline'}`}>● {online ? '在线' : '离线'} · {componentCount} 个组件 · {customAppCount} 个自定义应用</p></div><div className="quick-actions"><Button type="primary" icon={<RobotOutlined />} onClick={() => navigate('agent')}>管理 Agent</Button><Button icon={<AppstoreOutlined />} onClick={() => navigate('custom')}>打开应用</Button><Button icon={<MonitorOutlined />} onClick={() => navigate('diagnostics')}>查看诊断</Button></div></section>
    <section className="panel"><h2>业务入口</h2><div className="domain-cards">{(['collaboration', 'agent', 'compat', 'knowledge', 'data', 'configuration'] as AppView[]).map(target => <button key={target} onClick={() => navigate(target)}><strong><span className="nav-icon">{domainIcons[target]}</span>{titles[target][0]}</strong><span>{titles[target][1]}</span></button>)}</div></section>
  </>
}
