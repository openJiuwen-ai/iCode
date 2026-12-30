// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { FleetNode } from '../fleet/index.js'
import type { NodeRegistration } from '../../contracts/device.js'
import { bearer, json, jsonBody } from '../../../../framework/shared/http/http.js'
import { HttpError, object, string } from '../../../../framework/shared/http/request-contract.js'
import { id, token } from '../../../../framework/shared/ids/ids.js'
import { platform } from '../component-contract.js'

interface DeviceRegistrationCapabilities {
  state: { readonly current: { nodes: FleetNode[] }; nodesByCredential: Map<string, FleetNode> }
  requestTelemetry: { observe: ObserveService }
  sessionForAdmin(request: IncomingMessage): AdminActor
  owner(): { id: string } | undefined
  managementUserCount(): number
  options: { enrollmentToken?: string }
  hash(value: string): string
  now(): number
  save(): Promise<void>
}

export function createDeviceRegistrationRoutes(capabilities: DeviceRegistrationCapabilities) {
  const { state, requestTelemetry, sessionForAdmin, owner, managementUserCount, options, hash, now, save } = capabilities
  return (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'POST' && url.pathname === '/api/nodes/register') return async () => {
      const session = sessionForAdmin(request)
      const input = object(await jsonBody<unknown>(request, 65_536))
      const credential = token()
      const node: FleetNode = {
        id: id(), userId: session.userId, hostname: string(input.hostname, 'hostname'), platform: platform(input.platform),
        lastSeenAt: new Date(0).toISOString(), health: 'offline', components: [], credentialHash: hash(credential),
      }
      state.current.nodes.push(node)
      state.nodesByCredential.set(node.credentialHash, node)
      await save()
      requestTelemetry.observe.event('control.node.registered', { 'target.nodeId': node.id, platform: node.platform, nodes: state.current.nodes.length, users: managementUserCount() })
      return json(response, 201, { nodeId: node.id, credential } satisfies NodeRegistration)
    }

    if (request.method === 'POST' && url.pathname === '/api/nodes/enroll') return async () => {
      if (!options.enrollmentToken || bearer(request) !== options.enrollmentToken) throw new HttpError(401, 'invalid enrollment token')
      const registeredOwner = owner()
      if (!registeredOwner) throw new HttpError(503, 'administrator account is not initialized')
      const input = object(await jsonBody<unknown>(request, 65_536))
      const nodeHostname = string(input.hostname, 'hostname')
      const nodePlatform = platform(input.platform)
      let enrollmentRequestId: string | undefined
      let enrollmentRequestHash: string | undefined
      let credential: string
      if (input.requestId !== undefined || input.credential !== undefined) {
        if (typeof input.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.requestId) || typeof input.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.credential)) throw new HttpError(400, 'invalid enrollment request identity')
        enrollmentRequestId = input.requestId.toLowerCase()
        credential = input.credential
        enrollmentRequestHash = hash(JSON.stringify([nodeHostname, nodePlatform, credential]))
        const existing = state.current.nodes.find(node => node.enrollmentRequestId === enrollmentRequestId)
        if (existing) {
          if (existing.enrollmentRequestHash !== enrollmentRequestHash || existing.lifecycle === 'revoked') throw new HttpError(409, 'enrollment request conflicts with existing registration')
          requestTelemetry.observe.event('control.node.enrolled', { 'target.nodeId': existing.id, platform: existing.platform, replay: true, nodes: state.current.nodes.length })
          return json(response, 200, { nodeId: existing.id, credential } satisfies NodeRegistration)
        }
        if (state.current.nodes.some(node => node.credentialHash === hash(credential))) throw new HttpError(409, 'device credential is already registered')
      } else credential = token()
      const node: FleetNode = {
        id: id(), userId: registeredOwner.id, hostname: nodeHostname, platform: nodePlatform,
        lastSeenAt: new Date(0).toISOString(), health: 'offline', components: [], credentialHash: hash(credential),
        ...(enrollmentRequestId ? { enrollmentRequestId, enrollmentRequestHash } : {}),
      }
      state.current.nodes.push(node)
      state.nodesByCredential.set(node.credentialHash, node)
      await save()
      requestTelemetry.observe.event('control.node.enrolled', { 'target.nodeId': node.id, platform: node.platform, replay: false, nodes: state.current.nodes.length })
      return json(response, 201, { nodeId: node.id, credential } satisfies NodeRegistration)
    }

  }
}
