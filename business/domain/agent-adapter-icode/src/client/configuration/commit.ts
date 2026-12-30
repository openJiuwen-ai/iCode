// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ChrysConfigurationDocument } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { readBoundedBytes } from '@icode-teams/plugin-sdk/node/configuration-files'

export async function verifyCommittedDocument(document: ChrysConfigurationDocument, path: string, content: string) {
  let matches: boolean
  try { matches = (await readBoundedBytes(path))?.equals(Buffer.from(content, 'utf8')) === true }
  catch { matches = false }
  if (!matches) {
    document.saveNotice = '已保存；文件回读未能确认，请重新读取后继续修改。'
    document.issues = [...document.issues ?? [], { kind: document.resource.kind, path, code: 'verification', message: document.saveNotice }]
  }
  return document
}
