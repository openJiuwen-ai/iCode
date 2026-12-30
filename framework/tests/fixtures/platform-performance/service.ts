// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const version = '1.0.0'
export default function apply(ctx: any, config: any) {
  const id = config.probeId
  let active = 0
  ctx.provide(id, {
    version, health: () => true,
    authorize(request: any) {
      if (request.credential !== 'performance-session') throw Object.assign(new Error('unauthorized'), { status: 401 })
      return { subject: 'performance-subject' }
    },
    async background() { await config.database.query('SELECT pg_sleep(0.2)'); return { more: false } },
    async call(input: any) {
      if (['start', 'status', 'cancel', 'retry'].includes(input.action)) return { jobId: input.jobId }
      if (input.action === 'echo') return { sequence: input.sequence, length: input.padding?.length ?? 0 }
      if (input.action === 'active') return active
      if (input.action === 'sleep') { active++; try { await new Promise(resolve => setTimeout(resolve, input.ms)); return true } finally { active-- } }
      if (input.action === 'db') return config.database.query('SELECT pg_sleep($1), 1 AS value', [input.seconds ?? 0])
      if (input.action === 'transaction') return config.database.transaction(async (tx: any) => {
        await tx.query('SELECT pg_sleep($1)', [input.seconds ?? 0]); return (await tx.query('SELECT 1 AS value')).rows
      })
      throw new Error('unknown performance action')
    },
  })
}
