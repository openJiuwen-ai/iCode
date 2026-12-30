// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createRoot } from 'react-dom/client'
import { ConfigProvider } from 'antd'
import { documentPalette } from '../appearance.js'
import { teamsTheme } from '../theme.js'
import type { ObservedUiMountContext } from '../contracts/ui.js'
import type { PathPickOptions, PathPickResult, UiPathPicker } from '../contracts/path-picker.js'
import { createFsFetcher, PathPickerView } from '../components/path-picker-modal.js'

let activeClose: (() => void) | undefined

export function createPathPicker(context: ObservedUiMountContext): UiPathPicker {
  return {
    pick(options: PathPickOptions): Promise<PathPickResult> {
      if (typeof document === 'undefined' || context.signal.aborted) {
        return Promise.resolve({ cancelled: true })
      }
      activeClose?.()
      const endpoint = options.target === 'local' ? undefined : context.remoteEndpoint
      const fetchDirectory = createFsFetcher(context.observation, endpoint?.id)
      const opener = document.activeElement
      return new Promise<PathPickResult>(resolve => {
        let settled = false
        const life = new AbortController()
        const dialog = document.createElement('dialog')
        dialog.className = 'path-picker-dialog'
        dialog.setAttribute('aria-modal', 'true')
        dialog.setAttribute('aria-label', options.title ?? (options.mode === 'file' ? '选择文件' : '选择目录'))
        const root = createRoot(dialog)
        const finish = (result: PathPickResult) => {
          if (settled) return
          settled = true
          if (activeClose === cancel) activeClose = undefined
          life.abort()
          context.signal.removeEventListener('abort', cancel)
          if (dialog.open) dialog.close()
          dialog.remove()
          queueMicrotask(() => root.unmount())
          if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
          resolve(result)
        }
        const cancel = () => finish({ cancelled: true })
        activeClose = cancel
        context.signal.addEventListener('abort', cancel, { once: true })
        dialog.addEventListener('cancel', event => {
          event.preventDefault()
          cancel()
        }, { signal: life.signal })
        dialog.addEventListener('click', event => {
          if (event.target === dialog) cancel()
        }, { signal: life.signal })
        window.addEventListener('pagehide', cancel, { signal: life.signal })
        window.addEventListener('hashchange', cancel, { signal: life.signal })
        document.body.append(dialog)
        dialog.showModal()
        root.render(
          <ConfigProvider
            button={{ autoInsertSpace: false }}
            theme={teamsTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', documentPalette())}
            getPopupContainer={() => dialog}
          >
            <PathPickerView
              options={options}
              remoteEndpointName={endpoint?.name}
              fetchDirectory={fetchDirectory}
              onSelect={path => finish({ cancelled: false, path })}
              onCancel={cancel}
            />
          </ConfigProvider>,
        )
      })
    },
  }
}
