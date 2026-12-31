// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { once } from 'node:events'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'

export interface ClosableTestServer {
  close(callback?: (error?: Error) => void): unknown
  closeAllConnections?: () => void
}

export interface LoopbackPortReservation {
  readonly port: number
  release(): Promise<void>
}

export interface LoopbackPortsReservation {
  readonly ports: readonly number[]
  release(): Promise<void>
}

export async function reserveLoopbackPort(host = '127.0.0.1'): Promise<LoopbackPortReservation> {
  const sockets = new Set<Socket>()
  const server = createServer(connection => {
    sockets.add(connection)
    connection.once('close', () => sockets.delete(connection))
    connection.destroy()
  })
  server.listen(0, host)
  await once(server, 'listening')
  const address = server.address() as AddressInfo | null
  if (!address || typeof address === 'string') {
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw new Error(`failed to reserve loopback TCP port on ${host}`)
  }
  const { port } = address
  let releasing: Promise<void> | undefined
  return {
    port,
    release: () => {
      if (!releasing) {
        releasing = new Promise<void>((resolve, reject) => {
          if (!server.listening) {
            resolve()
            return
          }
          server.close(error => {
            if (!error || (error as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING') resolve()
            else reject(error)
          })
          for (const connection of sockets) connection.destroy()
        })
      }
      return releasing
    },
  }
}

export async function reserveLoopbackPorts(count: number, host = '127.0.0.1'): Promise<LoopbackPortsReservation> {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError(`reserveLoopbackPorts requires a positive integer count, got ${count}`)
  }
  const reservations: LoopbackPortReservation[] = []
  try {
    for (let i = 0; i < count; i += 1) {
      reservations.push(await reserveLoopbackPort(host))
    }
  } catch (error) {
    await Promise.allSettled(reservations.map(item => item.release()))
    throw error
  }
  let releasing: Promise<void> | undefined
  return {
    ports: reservations.map(item => item.port),
    release: () => {
      if (!releasing) {
        releasing = Promise.allSettled(reservations.map(item => item.release())).then(results => {
          const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
          if (errors.length) throw new AggregateError(errors, 'Loopback port reservation cleanup failed')
        })
      }
      return releasing
    },
  }
}

export function closeTestServer(server: ClosableTestServer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    server.close((error) => {
      settled = true
      if (!error || (error as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING') {
        resolve()
        return
      }
      reject(error)
    })
    if (!settled) {
      server.closeAllConnections?.()
    }
  })
}
