// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { createReleasesApi, type ReleaseCatalog, type ReleaseDirectory, type ReleaseWithdrawalRequest } from '../../data/releases.js'
import type { ClientPageSession } from '../../shell/session.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import type { NodeState } from '../../../../../operations/devices/contracts/device.js'
import type { ServerComponentState } from '../../../../../operations/applications/deployment/contracts/host-state.js'

interface Read<T> {
  loading: boolean
  value?: T
  error?: string
}

const initialRead = { loading: true }
const markLoading = <T>(previous: Read<T>): Read<T> => ({ loading: true, value: previous.value })

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
export const catalogChanged = (error: unknown) => {
  const status = (error as { status?: unknown } | null)?.status
  return status === 409 || status === 404
}

export function useBusinessCatalog(session: Pick<ClientPageSession, 'request'>, active: boolean) {
  const [lease] = useState(createPageLease)
  const [directory, setDirectory] = useState<Read<ReleaseDirectory>>(initialRead)
  const [catalog, setCatalog] = useState<Read<ReleaseCatalog>>(initialRead)
  const [nodes, setNodes] = useState<Read<NodeState[]>>(initialRead)
  const [server, setServer] = useState<Read<ServerComponentState[]>>(initialRead)
  const [withdrawing, setWithdrawing] = useState(false)
  const started = useRef(false)
  const currentRead = useRef<AbortController | undefined>(undefined)

  useEffect(() => () => lease.dispose(), [lease])

  const refresh = useCallback(() => {
    if (!lease.active()) return
    currentRead.current?.abort()
    const controller = new AbortController()
    currentRead.current = controller
    const signal = AbortSignal.any([controller.signal, lease.signal()])
    const api = createReleasesApi(session)

    async function read<T>(request: Promise<T>, update: Dispatch<SetStateAction<Read<T>>>) {
      update(markLoading)
      try {
        const value = await request
        if (!signal.aborted) update({ loading: false, value })
      } catch (error) {
        if (!signal.aborted) update({ loading: false, error: errorMessage(error) })
      }
    }

    void read(api.directory(signal), setDirectory)
    void read(api.catalog(signal), setCatalog)
    void read(api.nodes(signal), setNodes)
    void read(api.serverCurrent(signal), setServer)
  }, [lease, session])

  useEffect(() => {
    if (!active || started.current) return
    started.current = true
    refresh()
  }, [active, refresh])

  const withdrawVersion = async (input: ReleaseWithdrawalRequest) => {
    setWithdrawing(true)
    try {
      await createReleasesApi(session).withdraw(input, lease.signal())
      refresh()
    } catch (error) {
      if (catalogChanged(error)) refresh()
      throw error
    } finally {
      if (lease.active()) setWithdrawing(false)
    }
  }

  return { directory, catalog, nodes, server, withdrawing, refresh, withdrawVersion }
}

export type BusinessCatalog = ReturnType<typeof useBusinessCatalog>
