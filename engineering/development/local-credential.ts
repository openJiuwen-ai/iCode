// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, rename, mkdir, open, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { sourceClientLauncherPlan } from '../../framework/client/application/src/source-cli-launcher.js'
import type { ClientPluginLauncher } from '../../framework/shared/plugin-contracts/client-service.js'

export async function writeSourceClientLauncher(dataDir: string, coreUrl: string): Promise<ClientPluginLauncher> {
  const { launcher, files } = sourceClientLauncherPlan(dataDir, coreUrl)
  const directory = resolve(dataDir)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  for (const [path, content] of files) {
    const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
    try {
      const handle = await open(temporary, 'wx', 0o700)
      try { await handle.writeFile(content); await handle.sync() } finally { await handle.close() }
      await rename(temporary, path)
    } finally { await rm(temporary, { force: true }) }
  }
  return launcher
}

export function credentialFile(): string {
  return resolve(process.env.ICODE_DEMO_DATA ?? '.demo-data', 'local-credential')
}

function coreUrlFile(): string {
  return resolve(process.env.ICODE_DEMO_DATA ?? '.demo-data', 'local-core-url')
}

export function businessUrlFile(): string {
  return resolve(process.env.ICODE_DEMO_DATA ?? '.demo-data', 'local-business-url')
}

export function businessTokenFile(): string {
  return resolve(process.env.ICODE_DEMO_DATA ?? '.demo-data', 'local-business-token')
}

export async function writeAtomicSecretFile(destination: string, value: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true })
  const temporary = `${destination}.${randomBytes(8).toString('hex')}.tmp`
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try { await handle.writeFile(value); await handle.sync() } finally { await handle.close() }
    await rename(temporary, destination)
  } finally { await rm(temporary, { force: true }) }
}

async function readLocalRuntimeFile(file: string, label: string): Promise<string> {
  let value: string
  try {
    value = (await readFile(file, 'utf8')).trim()
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('Start npm run dev or npm run dev:watch before npm run dev:plugin')
    }
    throw error
  }
  if (!value) throw new Error(`Local development ${label} is empty`)
  return value
}

export async function saveLocalCredential(credential: string): Promise<void> {
  await writeAtomicSecretFile(credentialFile(), credential)
}

export async function saveLocalCoreUrl(url: string): Promise<void> {
  await writeAtomicSecretFile(coreUrlFile(), url)
}

export async function saveLocalBusinessUrl(url: string): Promise<void> {
  await writeAtomicSecretFile(businessUrlFile(), url)
}

export async function saveLocalBusinessToken(token: string): Promise<void> {
  await writeAtomicSecretFile(businessTokenFile(), token)
}

export async function loadLocalCoreUrl(): Promise<string> {
  if (process.env.ICODE_CORE_URL) return process.env.ICODE_CORE_URL
  return readLocalRuntimeFile(coreUrlFile(), 'core URL')
}

export async function loadLocalCredential(): Promise<string> {
  if (process.env.ICODE_LOCAL_CREDENTIAL) return process.env.ICODE_LOCAL_CREDENTIAL
  return readLocalRuntimeFile(credentialFile(), 'credential')
}

export async function loadLocalBusinessUrl(): Promise<string> {
  if (process.env.ICODE_BUSINESS_URL) return process.env.ICODE_BUSINESS_URL
  return readLocalRuntimeFile(businessUrlFile(), 'business URL')
}

export async function loadLocalBusinessToken(): Promise<string> {
  if (process.env.ICODE_BUSINESS_TOKEN) return process.env.ICODE_BUSINESS_TOKEN
  return readLocalRuntimeFile(businessTokenFile(), 'business token')
}
