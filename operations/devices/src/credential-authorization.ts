// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage } from 'node:http'
import { bearer } from '../../../framework/shared/http/http.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import type { FleetNode } from './fleet/index.js'

export function createNodeCredentialAccess(capabilities: {
  nodesByCredential(): ReadonlyMap<string, FleetNode>
  hashCredential(value: string): string
}) {
  type Denied = (reason: 'missing' | 'unknown' | 'revoked') => void
  const nodeForCredentialIncludingRevoked = (request: IncomingMessage, denied?: Denied): FleetNode => {
    const credential = bearer(request)
    const node = credential && capabilities.nodesByCredential().get(capabilities.hashCredential(credential))
    if (!node) { denied?.(credential ? 'unknown' : 'missing'); throw new HttpError(401, 'unauthorized') }
    return node
  }
  const nodeForCredential = (request: IncomingMessage, denied?: Denied): FleetNode => {
    const node = nodeForCredentialIncludingRevoked(request, denied)
    if (node.lifecycle === 'revoked') { denied?.('revoked'); throw new HttpError(401, 'unauthorized') }
    return node
  }
  return { nodeForCredential }
}
