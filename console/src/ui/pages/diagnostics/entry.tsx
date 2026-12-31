// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button, Form, Input, Modal } from 'antd'
import { globalDiagnosisId } from './diagnosis-model.js'
import { useState } from 'react'
import { SearchIcon } from '../../shell/search-icon.js'

export function DiagnosisEntry({ onOpen }: { onOpen: (traceId: string) => void }) {
  const [open, setOpen] = useState(false)
  return <>
    <Button icon={<SearchIcon />} onClick={() => setOpen(true)}>问题诊断</Button>
    <Modal title="问题诊断" open={open} onCancel={() => setOpen(false)} destroyOnHidden footer={null}>
      <Form layout="vertical" onFinish={({ traceId }: { traceId: string }) => {
        setOpen(false)
        onOpen(globalDiagnosisId(traceId)!)
      }}>
        <Form.Item name="traceId" label="诊断 ID" rules={[
          { required: true, transform: value => globalDiagnosisId(value ?? ''), message: '请输入完整诊断 ID（UUID 或 32 位 Trace ID）' },
        ]}>
          <Input autoFocus allowClear autoComplete="off" placeholder="粘贴诊断 ID 或报错信息" />
        </Form.Item>
        <Button type="primary" htmlType="submit">定位问题</Button>
      </Form>
    </Modal>
  </>
}
