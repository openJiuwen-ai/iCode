// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, type Server } from 'node:net'

export async function clientTestPorts(createReservation: () => Server = () => createServer(socket => socket.destroy())) {
  const reservations: Server[] = [], ports: number[] = []
  let failed = false, failure: unknown
  try {
    for (let index = 0; index < 3; index++) {
      const server = createReservation()
      reservations.push(server)
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('test port reservation has no TCP address')
      ports.push(address.port)
    }
  } catch (error) { failed = true; failure = error }
  const cleanup = await Promise.allSettled(reservations.filter(server => server.listening).map(server =>
    new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
  const errors = cleanup.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (errors.length) throw new AggregateError([...(failed ? [failure] : []), ...errors], 'test port reservation cleanup failed')
  if (failed) throw failure
  return { daemon: ports[0]!, core: ports[1]!, gateway: ports[2]! }
}
