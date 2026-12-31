// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { BrowserObservation } from './contracts/browser-observation.js'
import { readCoreRecovery, RecoveryReadError, type CoreRecoveryObservation } from './client-management/recovery.js'
import { formatClientServiceError } from './client-service-error.js'

const HEALTHY_RECOVERY_POLL_MS = 30_000
const UNHEALTHY_RECOVERY_POLL_MS = 2_000

function sameRecoveryObservation(left: CoreRecoveryObservation | undefined, right: CoreRecoveryObservation | undefined): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.availability === right.availability
    && left.confirmed === right.confirmed
    && left.error === right.error
    && JSON.stringify(left.platform) === JSON.stringify(right.platform)
}

export function useClientRecovery(observation: Pick<BrowserObservation, 'tracedJson'> & Partial<Pick<BrowserObservation, 'observeBrowserOperation'>>, suspended = false) {
  const [snapshot, setSnapshot] = useState<CoreRecoveryObservation>()
  const [rescueError, setRescueError] = useState('')
  const snapshotRef = useRef<CoreRecoveryObservation | undefined>(undefined)
  const rescueErrorRef = useRef('')
  const failedSince = useRef<number | undefined>(undefined)
  const unavailableSince = useRef<number | undefined>(undefined)
  const active = useRef<AbortController | undefined>(undefined)
  const pending = useRef<Promise<void> | undefined>(undefined)
  const scheduleNextRef = useRef<(() => void) | undefined>(undefined)
  const halted = useRef(false)
  const suspendedRef = useRef(suspended)
  useEffect(() => { suspendedRef.current = suspended }, [suspended])
  const commitSnapshot = useCallback((next: CoreRecoveryObservation | undefined) => {
    if (sameRecoveryObservation(snapshotRef.current, next)) return
    snapshotRef.current = next
    setSnapshot(next)
  }, [])
  const commitRescueError = useCallback((next: string) => {
    if (rescueErrorRef.current === next) return
    rescueErrorRef.current = next
    setRescueError(next)
  }, [])
  const refreshRecovery = useCallback((explicit = false): Promise<void> => {
    if (suspendedRef.current || !active.current || active.current.signal.aborted) return Promise.resolve()
    if (explicit) halted.current = false
    if (halted.current) return Promise.resolve()
    if (pending.current) return pending.current
    const signal = active.current.signal
    const previousAvailability = snapshotRef.current?.availability
    const quietWhenOk = !explicit && previousAvailability === 'available'
    pending.current = (async () => {
      try {
        const value = await readCoreRecovery(observation, signal, { quietWhenOk })
        if (signal.aborted || suspendedRef.current) return
        failedSince.current = undefined
        let next: CoreRecoveryObservation
        if (value.availability === 'unavailable') {
          const now = Date.now()
          unavailableSince.current ??= now
          next = { ...value, error: value.confirmed || now - unavailableSince.current >= 2_000 ? value.error : '' }
        } else {
          unavailableSince.current = undefined
          next = value
        }
        if (quietWhenOk && value.availability !== previousAvailability && observation.observeBrowserOperation) {
          void observation.observeBrowserOperation('ui.refresh.daemon.state_changed', {
            previousAvailability: previousAvailability ?? 'unknown',
            availability: value.availability,
          }, async () => undefined)
        }
        commitSnapshot(next)
        commitRescueError('')
      } catch (cause) {
        if (signal.aborted || suspendedRef.current) return
        commitSnapshot(undefined)
        unavailableSince.current = undefined
        if (cause instanceof SyntaxError || cause instanceof RecoveryReadError && cause.terminal) halted.current = true
        const now = Date.now()
        failedSince.current ??= now
        if (halted.current || new URLSearchParams(location.search).has('recovery') || now - failedSince.current >= 5_000) {
          const message = formatClientServiceError(cause, '读取客户端救援状态超时，请检查网络或点击重新检查')
          commitRescueError(message)
        }
      }
    })().finally(() => {
      pending.current = undefined
      scheduleNextRef.current?.()
    })
    return pending.current
  }, [commitRescueError, commitSnapshot, observation])
  useEffect(() => {
    if (suspended) {
      active.current = undefined
      scheduleNextRef.current = undefined
      failedSince.current = undefined
      unavailableSince.current = undefined
      halted.current = false
      return
    }
    const abort = new AbortController()
    active.current = abort
    let timer: ReturnType<typeof setTimeout> | undefined
    const scheduleNext = () => {
      clearTimeout(timer)
      if (abort.signal.aborted || document.visibilityState === 'hidden') return
      const nextDelay = snapshotRef.current?.availability === 'available' ? HEALTHY_RECOVERY_POLL_MS : UNHEALTHY_RECOVERY_POLL_MS
      timer = setTimeout(poll, nextDelay)
    }
    const poll = () => {
      clearTimeout(timer)
      if (abort.signal.aborted || document.visibilityState === 'hidden') return
      void refreshRecovery()
    }
    scheduleNextRef.current = scheduleNext
    const visibility = () => { clearTimeout(timer); if (document.visibilityState !== 'hidden') poll() }
    document.addEventListener('visibilitychange', visibility)
    poll()
    return () => {
      abort.abort()
      clearTimeout(timer)
      if (scheduleNextRef.current === scheduleNext) scheduleNextRef.current = undefined
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [refreshRecovery, suspended])
  return {
    platform: snapshot?.platform,
    coreError: suspended ? '' : snapshot?.error ?? '',
    coreAvailability: snapshot?.availability ?? 'unknown',
    rescueError: suspended ? '' : rescueError,
    refreshRecovery,
  }
}

export function useConnectionNotice(error: string, terminal: boolean): string {
  const [persistent, setPersistent] = useState('')
  const persistentRef = useRef('')
  const started = useRef<number | undefined>(undefined)
  useEffect(() => {
    const commitPersistent = (next: string) => {
      if (persistentRef.current === next) return
      persistentRef.current = next
      setPersistent(next)
    }
    if (!error) { started.current = undefined; commitPersistent(''); return }
    started.current ??= Date.now()
    if (terminal) { commitPersistent(error); return }
    const timer = setTimeout(() => commitPersistent(error), Math.max(0, 5_000 - (Date.now() - started.current)))
    return () => clearTimeout(timer)
  }, [error, terminal])
  return error ? terminal ? error : persistent : ''
}
