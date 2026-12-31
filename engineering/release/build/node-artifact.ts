// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkDeliveryInputs } from './delivery-check.js'
import { build, type BuildOptions, type BuildResult } from 'esbuild'
import { writeJavascriptNotices } from './package-licenses.js'

interface ArtifactOptions extends Pick<BuildOptions, 'sourcemap'> {
  workspace?: string
  notices?: 'separate' | Record<string, string[]>
}

export async function buildNodeArtifact(entryPoints: Record<string, string>, outdir: string, buildVersion: string, defines: Record<string, string> = {}, output: ArtifactOptions = {}): Promise<BuildResult> {
  if (!Object.keys(entryPoints).length) throw new Error('Node artifact build requires an entry point')
  const options: BuildOptions = {
    outdir, bundle: true, platform: 'node', format: 'esm', target: 'node22',
    minify: true, keepNames: true,
    external: ['esbuild'], define: { 'process.env.ICODE_BUILD_COMPONENT_VERSION': JSON.stringify(buildVersion), ...defines },
    sourcemap: output.sourcemap ?? true, metafile: true,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const __filename = import.meta.filename; const __dirname = import.meta.dirname;" },
  }
  const result = await build({ ...options, entryPoints })
  await checkDeliveryInputs([result.metafile!], process.cwd(), output.workspace)
  if (output.notices !== 'separate') await writeJavascriptNotices(result.metafile!, output.notices)
  return result
}
