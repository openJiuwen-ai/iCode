// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, writeFile } from 'node:fs/promises'

export async function writeComponentArtifact(
  componentId: string,
  version: string,
  names: readonly string[],
  metadata: Record<string, unknown> = {},
): Promise<void> {
  const directory = `dist/components/${componentId}`
  await mkdir(directory, { recursive: true })
  await writeFile(`${directory}/artifact.json`, JSON.stringify({
    componentId,
    version,
    ...metadata,
    files: Object.fromEntries(await Promise.all(names.map(async name => [name, (await readFile(`dist/${name}`)).toString('base64')]))),
  }))
}
