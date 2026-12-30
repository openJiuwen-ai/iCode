// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'

export async function chrysHookProviderBundle(binding: { entry: string; target: string; configRoot: string; version?: string }): Promise<string> {
  const version = binding.version ?? '0.28.0'
  const built = await build({
    stdin: {
      contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const binding = ${JSON.stringify({ entry: binding.entry, target: binding.target, configRoot: binding.configRoot, version })}
const writer = createChrysHookWriter(async () => binding)
export const version = '1.0.0'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
      resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
    define: { BUNDLE_VERSION: '"1.0.0"' },
    banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
  })
  return built.outputFiles![0].text
}
