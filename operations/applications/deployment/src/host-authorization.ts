// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { bearer } from '../../../../framework/shared/http/http.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'

export function authorizeHostRequest(request: IncomingMessage, hostToken: string | undefined, hashCredential: (value: string) => string): void {
  if (!hostToken) throw new HttpError(503, 'host updater token is not configured')
  const supplied = bearer(request)
  if (!supplied || !timingSafeEqual(Buffer.from(hashCredential(supplied)), Buffer.from(hashCredential(hostToken)))) throw new HttpError(401, 'unauthorized')
}
