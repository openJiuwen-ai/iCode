// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseClientEnvironment } from '../../framework/client/application/src/bound-installation.js'
import { packProjectManagement } from '../../business/foundation/project-management/pack.js'
import { packTeamCollaboration } from '../../business/domain/team-collaboration/src/client/pack.js'
import { packCollaborationWorkflow } from '../../business/domain/collaboration-workflow/pack.js'
import type { BundleArtifact } from '../../framework/shared/plugin-contracts/declarations.js'
import type { DevelopmentUiManifest } from '../../framework/client/ui/src/contracts/development-ui.js'

const installation = process.env.PROJECT_UI_CLIENT_ROOT
if (!installation) throw new Error('Set PROJECT_UI_CLIENT_ROOT to the existing local test client installation')
const installed = parseClientEnvironment(await readFile(resolve(installation, 'state/client.env'), 'utf8'))
if (installed.ICODE_PROFILE !== 'test') throw new Error('Project UX development requires an explicit test client installation')
for (const name of ['ICODE_CORE_URL', 'ICODE_DAEMON_URL'] as const) {
  const url = new URL(installed[name])
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error(`${name} must identify a loopback client origin`)
}
if (!installed.ICODE_LOCAL_CREDENTIAL) throw new Error('The selected client has no local credential')
delete process.env.ICODE_INSTALL_ROOT
for (const name of ['ICODE_LOCAL_CREDENTIAL', 'ICODE_CORE_URL', 'ICODE_DAEMON_URL', 'ICODE_CORE_PORT', 'ICODE_DAEMON_PORT', 'ICODE_SERVER_URL', 'ICODE_BUSINESS_URL', 'ICODE_PROFILE', 'ICODE_NODE_ID']) process.env[name] = installed[name]
const directory = resolve('.demo-data/project-ux-review/local-client')
await mkdir(directory, { recursive: true })
process.env.ICODE_DATA_DIR = directory
const port = Number(process.env.PROJECT_UI_CLIENT_PORT ?? '56833')
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || port === Number(installed.ICODE_UI_PORT)) throw new Error('Use a separate valid source Gateway port')
process.env.ICODE_UI_PORT = String(port)
process.env.ICODE_COMPONENT_VERSION = '0.0.0-local-ux'
for (const origin of [installed.ICODE_CORE_URL, installed.ICODE_DAEMON_URL]) {
  const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(3000) })
  if (!response.ok) throw new Error(`Selected local client is unhealthy: ${origin}`)
}
const assets = new Map<string, { body: string; type: string }>()
const bundles = []
const packEntries: Array<readonly [string, (version: string, artifactFile: string, options?: { uiMode: 'preview' }) => Promise<BundleArtifact>]> = [
  ['project-management', packProjectManagement],
  ['team-collaboration', packTeamCollaboration],
  ['collaboration-workflow', packCollaborationWorkflow],
]
for (const [id, pack] of packEntries) {
  const artifact = await pack('0.0.0-local-ux', resolve(directory, `${id}.json`), { uiMode: "preview" })
  const ui = artifact.manifest.ui
  if (!ui || !artifact.files[ui]) throw new Error(`${id} did not provide its UI entry`)
  const module = `/development-ui/${id}/ui.js`
  assets.set(module, { body: artifact.files[ui], type: 'text/javascript; charset=utf-8' })
  bundles.push({ id, version: artifact.manifest.version, uiApi: artifact.manifest.uiApi, uiExtensions: artifact.manifest.uiExtensions, module, contributions: artifact.manifest.contributions })
}
const development: DevelopmentUiManifest = { previews: [{ id: 'project', title: '项目 UX 预览', entry: '#projects', exit: '#home', routes: ['projects'], bundles }] }
assets.set('/development-ui/previews.json', { body: JSON.stringify(development), type: 'application/json; charset=utf-8' })
const { startUiServer } = await import('../../framework/client/gateway/src/server.js')
const server = startUiServer(port, installed.ICODE_CORE_URL, {
  daemonUrl: installed.ICODE_DAEMON_URL,
  nodeId: installed.ICODE_NODE_ID,
  developmentAssets: assets,
  onListen: origin => console.log(JSON.stringify({ url: `${origin}/?ui-preview=project#projects`, core: installed.ICODE_CORE_URL, daemon: installed.ICODE_DAEMON_URL, mode: 'project-ux-preview', version: '0.0.0-local-ux' })),
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  server.emit('icode-drain')
  server.close(() => { void server.closeTrace().then(() => process.exit(0)) })
})
