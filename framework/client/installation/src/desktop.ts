// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInstalledManagementCommand, openInstalledBrowser } from '../../cli/src/installed-management.js'
import { withManagementObserver } from './management/execute.js'
import { loadInstallation, checkBinding } from './management/installation.js'
import { serveStartupPage } from './startup-page.js'

export type DesktopStartupPage = Awaited<ReturnType<typeof serveStartupPage>>

export async function runDesktop(root: string, scriptPath: string, openPage: (page: DesktopStartupPage) => Promise<void> = page => openInstalledBrowser(page.url)) {
  const binding = checkBinding(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')))
  await withManagementObserver(await loadInstallation(root, binding.profile), async () => {
    const page = await serveStartupPage(await readFile(scriptPath), async progress => {
      let destination: string | undefined
      const result = await runInstalledManagementCommand(root, binding.profile, ['open'], { progress, open: async url => { destination = url } })
      if (result.exitCode !== 0 || !destination) throw new Error('client startup did not complete')
      return destination
    })
    try { await openPage(page) }
    catch (error) { await page.close(); throw error }
    page.start()
    await page.closed
  })
}

if (process.argv[1] && await realpath(fileURLToPath(import.meta.url)) === await realpath(process.argv[1])) {
  const root = process.argv[2]
  if (!root) throw new Error('desktop installation root is required')
  await runDesktop(root, join(dirname(process.argv[1]), 'startup-ui.js'))
}
