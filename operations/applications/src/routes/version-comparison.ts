// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import { createVersionComparison, validComparisonBranch, type VersionComparisonCapabilities } from '../version-comparison.js'
import { createVersionSourceCollection } from '../version-source-collection.js'

export function createVersionComparisonRoutes(capabilities: VersionComparisonCapabilities & { authenticate(request: IncomingMessage): Promise<AdminActor> }) {
  const comparison = createVersionComparison(capabilities)
  const collection = createVersionSourceCollection(capabilities)
  const route = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'POST' && url.pathname === '/api/version-comparison/collect') {
      return capabilities.observe.run('control.version-comparison.collect.request', {}, async () => {
        await capabilities.authenticate(request)
        const input = await jsonBody<{ branch?: unknown }>(request, 1024)
        if (!input || typeof input !== 'object' || Object.keys(input).some(key => key !== 'branch') || !validComparisonBranch(input.branch) || url.search) throw new HttpError(400, 'invalid source collection request')
        await capabilities.authenticate(request)
        return json(response, 202, collection.start(input.branch))
      })
    }
    if (request.method !== 'GET' || url.pathname !== '/api/version-comparison') return
    return capabilities.observe.run('control.version-comparison.request', {}, async () => {
      await capabilities.authenticate(request)
      const branch = url.searchParams.get('branch') ?? 'main', nodeIds = url.searchParams.getAll('nodeId')
      if ([...url.searchParams.keys()].some(key => !['branch', 'nodeId'].includes(key)) || url.searchParams.getAll('branch').length > 1
        || !validComparisonBranch(branch)
        || nodeIds.length > 100 || nodeIds.some(id => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) || new Set(nodeIds).size !== nodeIds.length) throw new HttpError(400, 'invalid version comparison request')
      const result = await comparison(branch, nodeIds)
      result.collection = collection.status()
      await capabilities.authenticate(request)
      response.setHeader('cache-control', 'no-store')
      return json(response, 200, result)
    })
  }
  return Object.assign(route, { startAutomatic: collection.startAutomatic, close: collection.close })
}
