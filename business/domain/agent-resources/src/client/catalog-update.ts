// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isSharedResourceCategory, type CatalogUpdateRequest, type CatalogUpdateResult } from '@icode-teams/internal-agent-domain/agent-resources'
import { validName, validUpdateVersion } from '../shared/validation.js'

function keys(value: object, expected: string) {
  return Object.keys(value).sort().join(',') === expected
}

export function checkedCatalogUpdate(value: unknown, request: CatalogUpdateRequest, local: { category: string; toolType: string | null }): CatalogUpdateResult {
  const reply = value as CatalogUpdateResult
  const invalid = (): never => { throw new Error('资源广场来源或版本回复无效') }
  if (!reply || typeof reply !== 'object' || Array.isArray(reply) || reply.publicationId !== request.publicationId || reply.recordedVersion !== request.recordedVersion) return invalid()
  if (reply.state === 'unavailable') return keys(reply, 'publicationId,recordedVersion,state') ? reply : invalid()
  if (!isSharedResourceCategory(reply.category) || reply.category !== local.category || reply.toolType !== local.toolType
    || reply.toolType !== null && !validName(reply.toolType)) return invalid()
  if (reply.state === 'no-version') return keys(reply, 'category,publicationId,recordedVersion,state,toolType') ? reply : invalid()
  if (reply.state !== 'ready' || !keys(reply, 'candidate,category,publicationId,recordedVersion,recordedVersionVisible,state,toolType')
    || typeof reply.recordedVersionVisible !== 'boolean') return invalid()
  const { candidate } = reply
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) || !validUpdateVersion(candidate)
    || candidate.version === request.recordedVersion && !reply.recordedVersionVisible) return invalid()
  if (candidate.publishedBy !== undefined && !validName(candidate.publishedBy)) return invalid()
  if (!keys(candidate, candidate.publishedBy === undefined ? 'bytes,sha256,version' : 'bytes,publishedBy,sha256,version')) return invalid()
  return reply
}
