// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClientBootstrapPlan } from '../../installation/contracts/install-plan.js'
import type { InstallationStateCopyPolicy } from '../../installation/contracts/state-copy.js'
import { verifyInstalled } from '../../installation/src/client-install.js'
import { completeControlReinstall,prepareControlReinstallCopy } from '../../integrations/control/src/environment-state.js'
import { finishFullRepair } from '../../updates/src/installation-state.js'
import { parseClientEnvironment } from './bound-installation.js'

export const prepareClientReinstallCopy: InstallationStateCopyPolicy = prepareControlReinstallCopy

export async function finalizeClientReinstall(plan: ClientBootstrapPlan, root: string) {
  await verifyInstalled(plan, root)
  await finishFullRepair(root, plan.planId, (previous, offer) => completeControlReinstall(join(root, 'state'), previous, offer))
}

export async function previewClientReinstall(root: string, server: string, planId: string): Promise<{ id: string; planId: string } | undefined> {
  let raw: string
  try { raw = await readFile(join(root, 'state/client.env'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  const environment = parseClientEnvironment(raw)
  if (!environment.ICODE_NODE_ID) return
  if (server.replace(/\/$/, '') !== environment.ICODE_SERVER_URL?.replace(/\/$/, '')) throw new Error('enrolled full repair must keep the bound Control; use environment switching to change it')
  const response = await fetch(new URL('/api/node/repair-preview', server), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${environment.ICODE_NODE_CREDENTIAL}`, 'content-type': 'application/json' }, body: JSON.stringify({ nodeId: environment.ICODE_NODE_ID, planId }) })
  if (!response.ok) throw new Error(`full repair planning rejected (${response.status}): ${await response.text()}`)
  const offer = await response.json() as { id: string; planId: string }
  if (!/^[a-f0-9]{64}$/.test(offer.id) || offer.planId !== planId) throw new Error('full repair offer does not bind the installed plan')
  return offer
}
