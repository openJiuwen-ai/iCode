// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dirname } from 'node:path'
import { observeLocal } from '../../../../observability/telemetry/src/observe-local.js'
import { finalizeClientReinstall,prepareClientReinstallCopy,previewClientReinstall } from '../../application/src/reinstall-state.js'
import { ClientInstaller } from '../../updates/src/installation.js'
import { downloadInstallPlan,installPreparedPlugins,prepareInstall,readInstallPlan,resolveReinstallPlan,verifyInstalled } from './client-install.js'
import { captureRollbackBaseline,checkLegacyRollbackPlan,observeRollbackReadiness,verifyRollbackBaseline } from './install-rollback.js'

const args = process.argv.slice(2)
const [action, planFile, first, second, third, fourth] = args
const rollback = ['rollback-observe', 'rollback-capture', 'rollback-capture-legacy', 'rollback-verify', 'rollback-check-legacy'].includes(action)
const expected = action === 'full' ? 6 : rollback ? 4 : ['resolve', 'plugins'].includes(action) ? 4 : action === 'prepare' ? 6 : ['download', 'verify', 'finalize'].includes(action) ? 3 : 0
if (!expected || args.length !== expected && !(action === 'full' && args.length === 7 && args[6] === 'migrate-service-manager')) throw new Error('usage: client-install full PLAN ROOT SERVER RUNTIME BINDING_BASE64 [migrate-service-manager] | resolve PLAN ROOT SERVER | download PLAN DIRECTORY | prepare PLAN DOWNLOADS CANDIDATE ROOT SERVER | plugins PLAN DOWNLOADS CANDIDATE | verify PLAN ROOT | rollback-check-legacy PLAN ROOT PREVIOUS | rollback-observe PLAN ROOT PREVIOUS | rollback-capture[-legacy] PLAN ROOT PREVIOUS | rollback-verify BASELINE ROOT backup|files|readiness')
const journalRoot = action === 'download' ? dirname(first) : action === 'prepare' ? third : action === 'plugins' ? dirname(planFile) : first
if (action === 'rollback-check-legacy') console.log(JSON.stringify(await checkLegacyRollbackPlan(planFile, first, second)))
else if (action === 'full') {
  const binding = Buffer.from(fourth, 'base64')
  if (binding.toString('base64') !== fourth) throw new Error('invalid bootstrap binding encoding')
  await new ClientInstaller(first).bootstrap(planFile, second, third, JSON.parse(binding.toString('utf8')), args[6] === 'migrate-service-manager')
}
else await observeLocal(journalRoot, 'client.install.cli', { action }, async () => {
  if (rollback) {
    if (action === 'rollback-observe') await observeRollbackReadiness(planFile, first, second)
    else if (action === 'rollback-verify') console.log(JSON.stringify(await verifyRollbackBaseline(planFile, first, second)))
    else await captureRollbackBaseline(planFile, first, second, action === 'rollback-capture-legacy')
    return
  }
  if (action === 'resolve') { await resolveReinstallPlan(planFile, first, second, prepareClientReinstallCopy); return }
  const plan = await readInstallPlan(planFile, process.env.ICODE_PROFILE ?? '')
  if (action === 'download') await downloadInstallPlan(plan, first)
  else if (action === 'prepare') await prepareInstall(plan, first, second, third, fourth, prepareClientReinstallCopy, await previewClientReinstall(third, fourth, plan.planId))
  else if (action === 'plugins') await installPreparedPlugins(plan, first, second)
  else if (action === 'finalize') await finalizeClientReinstall(plan, first)
  else await verifyInstalled(plan, first)
})
