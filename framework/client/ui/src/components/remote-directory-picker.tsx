// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback } from 'react'
import type { BrowserObservation } from '../contracts/browser-observation.js'
import type { FsListOptions, RemoteDirectoryListing } from '../contracts/remote-endpoints.js'
import { createFsFetcher, PathPickerModal } from './path-picker-modal.js'

export interface RemoteDirectoryPickerProps {
  open: boolean
  endpointId: string
  endpointName?: string
  initialPath?: string
  observation?: Pick<BrowserObservation, 'tracedFetch'>
  listDirectory?: (endpointId: string, path?: string, options?: FsListOptions) => Promise<RemoteDirectoryListing>
  onSelect: (path: string) => void
  onCancel: () => void
}

export function RemoteDirectoryPicker({
  open,
  endpointId,
  endpointName,
  initialPath,
  observation,
  listDirectory,
  onSelect,
  onCancel,
}: RemoteDirectoryPickerProps) {
  const fetchDirectory = useCallback((targetPath?: string, options?: FsListOptions) => {
    if (listDirectory) return listDirectory(endpointId, targetPath, options)
    if (observation) return createFsFetcher(observation, endpointId)(targetPath, options)
    return Promise.reject(new Error('缺少远端目录查询能力'))
  }, [endpointId, listDirectory, observation])

  return (
    <PathPickerModal
      open={open}
      options={{ mode: 'directory', initialPath }}
      remoteEndpointName={endpointName}
      fetchDirectory={fetchDirectory}
      onSelect={onSelect}
      onCancel={onCancel}
    />
  )
}
