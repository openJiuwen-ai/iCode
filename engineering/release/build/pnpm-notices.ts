// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export async function pnpmBundle() {
  const require = createRequire(import.meta.url)
  const manifest = require.resolve('pnpm')
  const dir = dirname(manifest)
  const { name, version, license } = JSON.parse(await readFile(manifest, 'utf8'))
  const bundle = await readFile(join(dir, 'dist/pnpm.mjs'))
  const digest = createHash('sha256').update(bundle).digest('hex')
  return {
    header: `${name}@${version} (${license})\ndist/pnpm.mjs SHA-256 ${digest}`,
    license: await readFile(join(dir, 'LICENSE'), 'utf8'),
    version,
    bundle,
  }
}

export function formatPnpmNotice(header: string, body: string) {
  const digest = createHash('sha256').update(body).digest('hex')
  return `${header}\nNotice SHA-256 ${digest}\n\n${body}`
}

export async function pnpmNotices(): Promise<string> {
  const { header, license } = await pnpmBundle()
  const notice = (await readFile(join(import.meta.dirname, 'pnpm-licenses/NOTICE'), 'utf8')).replaceAll('\r\n', '\n')
  const body = notice.slice(notice.indexOf('\n\n') + 2)
  if (notice !== formatPnpmNotice(header, body) || !body.includes(license.trim())) {
    throw new Error('pnpm distribution changed. Review and regenerate engineering/release/build/pnpm-licenses/NOTICE')
  }
  return notice
}
