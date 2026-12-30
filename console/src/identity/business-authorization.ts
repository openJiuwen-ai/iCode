// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { bearer } from '../../../framework/shared/http/http.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'

export function authorizeBusinessManagementRequest(request: IncomingMessage, businessToken: string | undefined, hashCredential: (value: string) => string): void {
  const supplied = bearer(request)
  if (!businessToken || !supplied || !timingSafeEqual(Buffer.from(hashCredential(supplied)), Buffer.from(hashCredential(businessToken)))) throw new HttpError(401, 'unauthorized')
}
