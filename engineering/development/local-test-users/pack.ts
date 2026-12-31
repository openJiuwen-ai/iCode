// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '../../../framework/shared/plugin-contracts/declarations.js'
import { checkedTestUsersConfig, componentId, contributions } from './contract.js'

export async function packLocalTestUsers(version: string, artifactFile: string, configFile: string): Promise<BundleArtifact> {
  const config = checkedTestUsersConfig(JSON.parse(await readFile(configFile, 'utf8')))
  const manifest: BundleArtifact['manifest'] = { id: componentId, version, startup: 'optional', hostApi: '5', uiApi: '6', business: 'business.js', contract: 'contract.js', ui: 'ui.js', pluginScope: { layer: 'business', id: componentId }, dependencies: [{ componentId: 'account-access', range: '>=1.0.0-0 <4.0.0-0' }], contributions }
  const business = await build({ entryPoints: { business: fileURLToPath(new URL('./business.ts', import.meta.url)), contract: fileURLToPath(new URL('./contract.ts', import.meta.url)) }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', define: { BUNDLE_VERSION: JSON.stringify(version), LOCAL_TEST_SERVICE_URL: JSON.stringify(config.businessUrl) } })
  const ui = await build({ entryPoints: { ui: fileURLToPath(new URL('./ui.tsx', import.meta.url)) }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { BUNDLE_VERSION: JSON.stringify(version), LOCAL_TEST_USERS: JSON.stringify(config.users), 'process.env.NODE_ENV': '"production"' } })
  const artifact = { manifest, files: Object.fromEntries([...business.outputFiles, ...ui.outputFiles].map(file => [basename(file.path), file.text])) }
  await writeFile(artifactFile, JSON.stringify(artifact), { mode: 0o600 })
  return artifact
}
