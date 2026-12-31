// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ui } from '@icode-teams/plugin-sdk/ui'

export const hookButton = (doc: Document, signal: AbortSignal, label: string, action: () => void): HTMLButtonElement => {
  const control = doc.createElement('button'); control.type = 'button'; control.className = ui.button; control.textContent = label; control.addEventListener('click', action, { signal })
  return control
}
