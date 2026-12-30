// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { compatibleDependencyRange } from '../../../shared/dependencies/dependencies.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { packPlatformUpdateFixture } from '../../fixtures/client/platform-update-plugin/pack.js'

export const CLIENT_CLI_UPDATE_VERSION = '1.9.9'

const requireSingleBoundary = (source: string, boundary: string, message = 'release recipe injection boundary must occur exactly once') => {
  if (source.split(boundary).length !== 2) throw new Error(message)
}

export type FixtureAssembly = 'platform' | 'product'

export function editingVersions(assembly: FixtureAssembly) {
  return assembly === 'product'
    ? { baseline: '1.14.0', retry: '1.15.0', accepted: '1.16.0', background: '1.17.0', final: '1.18.0' }
    : { baseline: '14.0.0', retry: '15.0.0', accepted: '16.0.0', background: '17.0.0', final: '18.0.0' }
}

export async function clientUpdateArtifacts(assembly: FixtureAssembly) {
  const edit = editingVersions(assembly)
  const installerBytes = await readFile('dist/components/client-installer/artifact.json')
  const ui = JSON.parse(await readFile('dist/components/client-ui/artifact.json', 'utf8'))
  const oldContents = Buffer.from(ui.files['ui/app.js'], 'base64').toString('utf8')
    const next = JSON.parse(await readFile('dist/components/client-ui/artifact.json', 'utf8'))
    next.version = '3.0.0'
    next.files['ui/app.js'] = Buffer.from('globalThis.updatedShell = true;\n' + oldContents).toString('base64')
    const daemonNext = JSON.parse(await readFile('dist/components/client-daemon/artifact.json', 'utf8'))
    daemonNext.version = '3.0.0'
    const gatewayNext = JSON.parse(await readFile('dist/components/client-web-gateway/artifact.json', 'utf8'))
    gatewayNext.version = '3.0.0'
    const cliNext = JSON.parse(await readFile('dist/components/client-cli/artifact.json', 'utf8'))
    cliNext.version = CLIENT_CLI_UPDATE_VERSION
    cliNext.files['cli/index.js'] = Buffer.from('console.log("updated-cli");\n' + Buffer.from(cliNext.files['cli/index.js'], 'base64').toString()).toString('base64')
    const installerNext = JSON.parse(await readFile('dist/components/client-installer/artifact.json', 'utf8'))
    installerNext.version = '3.0.0'
    installerNext.files['deploy/platform-command.js'] = Buffer.from('console.error("updated-installer-dispatcher");\n' + Buffer.from(installerNext.files['deploy/platform-command.js'], 'base64').toString()).toString('base64')
    const failedInstaller = structuredClone(installerNext)
    failedInstaller.version = '4.0.0'
    failedInstaller.files['deploy/platform-command.js'] = Buffer.from('throw new Error("candidate-installer-cannot-start")').toString('base64')
    const coreNext = JSON.parse(await readFile('dist/components/client-core/artifact.json', 'utf8'))
    coreNext.version = '3.0.0'
    coreNext.files['core/index.js'] = Buffer.from(
      `await (await import('node:fs/promises')).appendFile(process.env.ICODE_DATA_DIR + '/core-update-started', 'started\\n');\n`
      + `while (!(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/core-update-continue')) await new Promise(resolve => setTimeout(resolve, 20));\n`
      + Buffer.from(coreNext.files['core/index.js'], 'base64').toString('utf8'),
    ).toString('base64')
    const failingCore = structuredClone(coreNext)
    failingCore.version = '5.0.0'
    failingCore.files['core/index.js'] = Buffer.from('process.exit(23)').toString('base64')
    const combinedCore = structuredClone(coreNext)
    combinedCore.version = '6.0.0'
    const receiptCommit = 'await this.retainExecution(result);'
    const combinedCoreSource = Buffer.from(combinedCore.files['core/index.js'], 'base64').toString('utf8')
    requireSingleBoundary(combinedCoreSource, receiptCommit)
    combinedCore.files['core/index.js'] = Buffer.from(combinedCoreSource.replace(receiptCommit,
      `if (process.env.ICODE_COMPONENT_VERSION === '6.0.0' && result.items.some(item => item.componentId === 'client-core' && item.version === '6.0.0')) {
        await (await import('node:fs/promises')).writeFile(process.env.ICODE_DATA_DIR + '/receipt-six-started', '');
        while (!(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/receipt-six-continue')) await new Promise(resolve => setTimeout(resolve, 20));
      }
` + receiptCommit)).toString('base64')
    const combinedUi = JSON.parse(await readFile('dist/components/client-ui/artifact.json', 'utf8'))
    combinedUi.version = '6.0.0'
    combinedUi.dependencies = [{ componentId: 'client-core', range: ">=6.0.0 <7.0.0-0" }]
    combinedUi.files['ui/app.js'] = Buffer.from('globalThis.combinedShell = true;').toString('base64')
    const incompatibleCore = structuredClone(combinedCore)
    incompatibleCore.version = '7.0.0'
    const coreEight = { ...combinedCore, version: '8.0.0', dependencies: [{ componentId: 'client-installer', range: compatibleDependencyRange(installerNext.version) }] }
    const uiEight = { ...combinedUi, version: '8.0.0', dependencies: [{ componentId: 'client-core', range: ">=8.0.0 <9.0.0-0" }] }
    const resumedCore = { ...combinedCore, version: '9.0.0', dependencies: [{ componentId: 'client-installer', range: ">=9.0.0 <10.0.0-0" }, { componentId: 'client-daemon', range: compatibleDependencyRange(daemonNext.version) }] }
    const resumedInstaller = JSON.parse(installerBytes.toString())
    resumedInstaller.version = '9.0.0'
    resumedInstaller.files['deploy/platform-command.js'] = Buffer.from(
      `if (process.argv[3] === 'client-installer' && process.argv[4] === '--pin') {\n`
      + `await (await import('node:fs/promises')).writeFile(process.env.ICODE_DATA_DIR + '/installer-preflight-started', String(process.pid));\n`
      + `while (!(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/installer-preflight-continue')) await new Promise(resolve => setTimeout(resolve, 20));\n}\n`
      + Buffer.from(resumedInstaller.files['deploy/platform-command.js'], 'base64').toString('utf8'),
    ).toString('base64')
    const pairedDaemon = structuredClone(daemonNext)
    pairedDaemon.version = '10.0.0'
    const activationEndpoint = '/api/recovery/core-candidate/activate'
    pairedDaemon.files['daemon/index.js'] = Buffer.from(Buffer.from(pairedDaemon.files['daemon/index.js'], 'base64').toString('utf8')
      .replaceAll(activationEndpoint, activationEndpoint + '-v2')).toString('base64')
    const pairedCore = { ...resumedCore, version: '10.0.0', dependencies: [{ componentId: 'client-installer', range: ">=9.0.0 <10.0.0-0" }, { componentId: 'client-daemon', range: ">=10.0.0 <11.0.0-0" }], files: { ...resumedCore.files } }
    pairedCore.files['core/index.js'] = Buffer.from(Buffer.from(pairedCore.files['core/index.js'], 'base64').toString('utf8')
      .replaceAll(activationEndpoint, activationEndpoint + '-v2')).toString('base64')
    const failureDaemon = { ...pairedDaemon, version: '11.0.0', files: { ...pairedDaemon.files } }
    const handoffResponse = 'json(response, 202, { accepted: true, planId: input.planId });\n        if (handoff.runningTarget)'
    const failureDaemonSource = Buffer.from(failureDaemon.files['daemon/index.js'], 'base64').toString('utf8')
    requireSingleBoundary(failureDaemonSource, handoffResponse, 'inject at the real accepted-handoff response boundary')
    failureDaemon.files['daemon/index.js'] = Buffer.from(failureDaemonSource.replace(handoffResponse,
      `if (input.version === '13.0.0') {\n`
      + `response.destroy();\n`
      + `await (await import('node:fs/promises')).writeFile(process.env.ICODE_DATA_DIR + '/handoff-response-dropped', input.planId);\n`
      + `while (!(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/handoff-response-continue')) await new Promise(resolve => setTimeout(resolve, 20));\n}\n`
      + handoffResponse)).toString('base64')
    const failureCore = { ...pairedCore, version: '11.0.0', dependencies: [{ componentId: 'client-daemon', range: ">=11.0.0 <12.0.0-0" }],
      files: { ...pairedCore.files, 'core/index.js': Buffer.from("throw new Error('injected paired Core startup failure')\n").toString('base64') } }
    const repairedCore = { ...pairedCore, version: '12.0.0', dependencies: [{ componentId: 'client-daemon', range: ">=11.0.0 <12.0.0-0" }] }
    const responseLossDaemon = { ...pairedDaemon, version: '13.0.0', files: { ...pairedDaemon.files } }
    const beforeHandoff = 'const handoff = await withCoreMaintenance(async () => {'
    const responseLossDaemonSource = Buffer.from(responseLossDaemon.files['daemon/index.js'], 'base64').toString('utf8')
    requireSingleBoundary(responseLossDaemonSource, beforeHandoff)
    responseLossDaemon.files['daemon/index.js'] = Buffer.from(responseLossDaemonSource.replace(beforeHandoff,
      `if (input.version === '14.0.0' && !(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/handoff-request-dropped')) {\n`
      + `await (await import('node:fs/promises')).writeFile(process.env.ICODE_DATA_DIR + '/handoff-request-dropped', input.planId);\n`
      + `response.destroy(); return;\n}\n` + beforeHandoff)).toString('base64')
    const responseLossCore = { ...pairedCore, version: '13.0.0', dependencies: [{ componentId: 'client-daemon', range: ">=13.0.0 <14.0.0-0" }] }
    const interactiveUi = JSON.parse(await readFile('dist/components/client-ui/artifact.json', 'utf8'))
    const interactiveUiVersion = (version: string) => ({ ...interactiveUi, version, dependencies: [{ componentId: 'client-core', range: compatibleDependencyRange(version) }],
      files: { ...interactiveUi.files, 'ui/app.js': Buffer.from(`globalThis.resumedShellVersion = ${JSON.stringify(version)};\n`
        + Buffer.from(interactiveUi.files['ui/app.js'], 'base64').toString('utf8')).toString('base64') } })
    const ordinaryDaemon = { ...pairedDaemon, version: '14.0.0', files: { ...pairedDaemon.files } }
    const ordinarySource = Buffer.from(ordinaryDaemon.files['daemon/index.js'], 'base64').toString('utf8')
    const activationBoundary = 'const same = platform.activationId === input.planId && !platform.handoffDaemon;'
    requireSingleBoundary(ordinarySource, activationBoundary)
    ordinaryDaemon.files['daemon/index.js'] = Buffer.from(ordinarySource.replace(activationBoundary,
      `if (input.version === ${JSON.stringify(edit.retry)} && !(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/ordinary-request-dropped')) {\n`
      + `await (await import('node:fs/promises')).writeFile(process.env.ICODE_DATA_DIR + '/ordinary-request-dropped', input.planId);\n`
      + `response.destroy(); return;\n}\n` + activationBoundary)).toString('base64')
    const ordinaryAcceptedSource = Buffer.from(ordinaryDaemon.files['daemon/index.js'], 'base64').toString('utf8')
    const ordinaryAcceptedBoundary = 'scheduleCoreSwitch(desired, release);'
    requireSingleBoundary(ordinaryAcceptedSource, ordinaryAcceptedBoundary)
    ordinaryDaemon.files['daemon/index.js'] = Buffer.from(ordinaryAcceptedSource.replace(ordinaryAcceptedBoundary,
      `if (input.version === ${JSON.stringify(edit.accepted)}) {\n`
      + `response.destroy();\n`
      + `await (await import('node:fs/promises')).writeFile(process.env.ICODE_DATA_DIR + '/ordinary-response-dropped', input.planId);\n`
      + `while (!(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/ordinary-response-continue')) await new Promise(resolve => setTimeout(resolve, 20));\n}\n`
      + ordinaryAcceptedBoundary)).toString('base64')
    const acceptedCore = { ...pairedCore, version: edit.accepted, dependencies: [{ componentId: 'client-daemon', range: ">=14.0.0 <15.0.0-0" }], files: { ...pairedCore.files } }
    acceptedCore.files['core/index.js'] = Buffer.from(
      `await (await import('node:fs/promises')).appendFile(process.env.ICODE_DATA_DIR + '/ordinary-core-starts', 'started\\n');\n`
      + Buffer.from(acceptedCore.files['core/index.js'], 'base64').toString('utf8')).toString('base64')
    const backgroundCore = { ...pairedCore, version: edit.background, dependencies: [{ componentId: 'client-daemon', range: ">=14.0.0 <15.0.0-0" }], files: { ...pairedCore.files } }
    backgroundCore.files['core/index.js'] = Buffer.from(
      `if (await (await import('node:fs/promises')).readFile(process.env.ICODE_INSTALL_ROOT + '/background-completed', 'utf8') !== 'finished\\n') throw new Error('background cleanup did not finish before Core startup');\n`
      + Buffer.from(backgroundCore.files['core/index.js'], 'base64').toString('utf8')).toString('base64')
  return { edit, next, daemonNext, gatewayNext, cliNext, installerNext, failedInstaller, coreNext, failingCore, combinedCore, combinedUi, incompatibleCore, coreEight, uiEight, resumedCore, resumedInstaller, pairedDaemon, pairedCore, failureDaemon, failureCore, repairedCore, responseLossDaemon, responseLossCore, interactiveUiVersion, ordinaryDaemon, acceptedCore, backgroundCore }
}

export async function updatePluginArtifact(root: string, version: string, dependencies?: Array<{ componentId: string; range: string }>, failInitialization = false) {
      const artifact = await packPlatformUpdateFixture(version, join(root, `plugin-${version}.json`))
      if (dependencies) artifact.manifest.dependencies = dependencies
      if (version === '1.8.0') artifact.files[artifact.manifest.business] = `
        import { writeFile, appendFile } from 'node:fs/promises'; import { existsSync } from 'node:fs';
        export const version = '1.8.0';
        export default function(ctx) {
          let background, stopping = false;
          ctx.effect(() => async () => {
            if (!background) return;
            await writeFile(process.env.ICODE_INSTALL_ROOT + '/background-stop-started', 'stopping');
            while (!existsSync(process.env.ICODE_INSTALL_ROOT + '/background-stop-continue')) await new Promise(resolve => setTimeout(resolve, 20));
            stopping = true;
            await background;
          });
          ctx.provide('test-platform-update', {
          version, health: () => true,
          async call(input) {
            if (input.tool === 'background-start') {
              if (background) throw new Error('background task already started');
              background = (async () => {
                while (!stopping) await new Promise(resolve => setTimeout(resolve, 20));
                await appendFile(process.env.ICODE_INSTALL_ROOT + '/background-completed', 'finished\\n');
              })();
            }
            if (input.tool === 'held-write') {
              await writeFile(process.env.ICODE_INSTALL_ROOT + '/business-write-started', 'accepted');
              while (!existsSync(process.env.ICODE_INSTALL_ROOT + '/business-write-continue')) await new Promise(resolve => setTimeout(resolve, 20));
              await appendFile(process.env.ICODE_INSTALL_ROOT + '/business-writes.jsonl', 'committed\\n');
            }
            return { managed: true, version };
          }
        }) }
      `
      artifact.files[artifact.manifest.business] += `\nimport { appendFileSync as recordPluginStart } from 'node:fs';
        recordPluginStart(process.env.ICODE_INSTALL_ROOT + '/plugin-starts.jsonl', JSON.stringify({ plugin: ${JSON.stringify(version)}, core: process.env.ICODE_COMPONENT_VERSION }) + '\\n');`
      if (failInitialization) artifact.files[artifact.manifest.business] += `\nthrow new Error('injected plugin initialization failure');`
      return artifact
}
