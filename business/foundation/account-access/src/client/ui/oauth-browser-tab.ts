// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface OAuthStartResult { authorizeUrl: string; browserError?: string; browserMode?: 'manual' }

export class OAuthBrowserTab {
  private readonly tab: Window | null
  private cancelled = false

  constructor(manual: boolean) {
    this.tab = manual ? window.open('about:blank', '_blank') : null
    if (this.tab) this.tab.opener = null
  }

  navigate(result: OAuthStartResult): string {
    if (this.cancelled) return ''
    if (result.browserMode !== 'manual') {
      this.close()
      return result.browserError ? `浏览器未能自动打开（${result.browserError}），请使用授权链接。` : ''
    }
    const url = new URL(result.authorizeUrl)
    if (url.username || url.password || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('无效的企业授权地址')
    if (!this.tab || this.tab.closed) return '浏览器阻止或关闭了验证标签页，请使用授权链接。'
    const link = this.tab.document.createElement('a')
    link.href = url.href
    link.rel = 'noopener noreferrer'
    link.referrerPolicy = 'no-referrer'
    this.tab.document.body.append(link)
    link.click()
    link.remove()
    return ''
  }

  close(): void {
    this.cancelled = true
    this.tab?.close()
  }
}
