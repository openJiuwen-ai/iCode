// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BrowserObservation } from '../../../../framework/client/ui/src/contracts/browser-observation.js'
import { createNavigationController, type NavigationController } from './navigation.js'
import { createSessionController, type ControlSession, type SessionController, type SessionStorage } from './session.js'
import { createThemeController, type ThemeController } from './theme.js'

const sessionKey = 'icode-session'

export function createBrowserSessionController(observation: Pick<BrowserObservation, 'tracedFetch'>): SessionController {
  const storage: SessionStorage = {
    read() {
      const raw = sessionStorage.getItem(sessionKey)
      if (!raw) return undefined
      return JSON.parse(raw) as ControlSession
    },
    write(session) {
      if (session) sessionStorage.setItem(sessionKey, JSON.stringify(session))
      else sessionStorage.removeItem(sessionKey)
    },
  }
  return createSessionController({
    fetch: (input, init) => fetch(input, init),
    storage,
    observation,
  })
}

export function createBrowserNavigationController(): NavigationController {
  return createNavigationController({
    location: window.location,
    history: window.history,
    addEventListener: (type, listener) => window.addEventListener(type, listener),
    removeEventListener: (type, listener) => window.removeEventListener(type, listener),
  })
}

export function createBrowserThemeController(): ThemeController {
  return createThemeController({
    root: document.documentElement,
    storage: localStorage,
    matchMedia: query => window.matchMedia(query),
  })
}
