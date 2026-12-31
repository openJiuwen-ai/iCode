// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkDeliveryInputs } from '../delivery-check.js'
import { mkdir, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { writeJavascriptNotices } from '../package-licenses.js'

export async function buildClientUi(context: PackageBuildContext): Promise<void> {
  if (!context.has('client-ui')) return
  const version = context.componentVersion('client-ui')
  const ui = await build({
    metafile: true,
    entryPoints: ['framework/client/ui/src/app.tsx'],
    outfile: 'dist/ui/app.js',
    bundle: true,
    platform: 'browser',
    format: 'esm',
    minify: true,
  })
  await checkDeliveryInputs([ui.metafile])
  await writeJavascriptNotices(ui.metafile)
  const { uiCss } = await import('../../../../framework/client/ui/src/styles.js')
  await mkdir('dist/ui', { recursive: true })
  await writeFile('dist/ui/style.css', uiCss)
  await writeComponentArtifact('client-ui', version, ['ui/app.js', 'ui/style.css'], {
    supportedUiApis: [...SUPPORTED_UI_API_VERSIONS],
  })
}
