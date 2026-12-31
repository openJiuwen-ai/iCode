// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createTarArchive as create } from '../../../../framework/shared/archive/safe-tar.js'
import { createHash } from 'node:crypto'

export async function writeDockerImageArchive(file: string, architecture = 'amd64', layout: 'legacy' | 'blobs' = 'legacy'): Promise<void> {
  const directory = join(dirname(file), `.docker-archive-${architecture}`)
  await mkdir(directory, { recursive: true })
  const content = JSON.stringify({ os: 'linux', architecture })
  const digest = createHash('sha256').update(content).digest('hex')
  const config = layout === 'blobs' ? `blobs/sha256/${digest}` : `${digest}.json`
  await mkdir(dirname(join(directory, config)), { recursive: true })
  await writeFile(join(directory, config), content)
  await writeFile(join(directory, 'manifest.json'), JSON.stringify([{ Config: config, RepoTags: ['registry.example/image:test'], Layers: [] }]))
  await create({ cwd: directory, file, portable: true }, [config, 'manifest.json'])
}

export async function writeServerRuntimeFixture(directory: string, metadata: Record<string, any>, architecture = 'amd64') {
  const { readFile, rm } = await import('node:fs/promises')
  const { execFileSync } = await import('node:child_process')
  const runtimeDir = join(directory, '.runtime-fixture')
  await mkdir(runtimeDir, { recursive: true })
  await writeDockerImageArchive(join(runtimeDir, 'image.tar'), architecture)
  await writeDockerImageArchive(join(runtimeDir, 'image-arm64.tar'), 'arm64')
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const images = {
    x64: { image: metadata.image, archive: 'image.tar', sha256: hash(await readFile(join(runtimeDir, 'image.tar'))) },
    arm64: { image: metadata.arm64Image?.image ?? metadata.image, archive: 'image-arm64.tar', sha256: hash(await readFile(join(runtimeDir, 'image-arm64.tar'))) },
  }
  for (const role of ['control', 'business']) {
    const bytes = await readFile(join(directory, 'bootstrap', `${role}-host.json`))
    await writeFile(join(directory, 'bootstrap', `${role}-host.release.json`), JSON.stringify({ componentId: `${role}-host`, hostApi: 'server-host-v1', version: metadata.hosts[role].version, sha256: hash(bytes), serverRuntime: 'server-runtime-v1' }))
  }
  const runtime = { schemaVersion: 1, version: '1.0.0', contract: 'server-runtime-v1', images }
  await writeFile(join(runtimeDir, 'runtime.json'), JSON.stringify(runtime))
  execFileSync('zip', ['-X', '-q', join(directory, 'server-runtime.zip'), 'runtime.json', 'image.tar', 'image-arm64.tar'], { cwd: runtimeDir })
  const release = { componentId: 'server-runtime', version: '1.0.0', type: 'infrastructure', hostApi: 'server-runtime-v1', artifact: 'server-runtime.zip',
    publisher: 'icode-teams-official', source: { ref: 'main', commit: 'a'.repeat(40) }, sha256: hash(await readFile(join(directory, 'server-runtime.zip'))) }
  await writeFile(join(directory, 'runtime.json'), JSON.stringify(runtime))
  await writeFile(join(directory, 'runtime.release.json'), JSON.stringify(release))
  await writeFile(join(directory, 'server-install.json'), JSON.stringify({ ...metadata, schemaVersion: 2,
    materialsSha256: 'e'.repeat(64), runtime: { version: release.version, sha256: release.sha256 },
    initialization: ['control-host', 'business-host', 'account-access-server', 'auth-management-server', 'team-groups-server', 'chrys-release-catalog-server', 'agent-resources-server'],
    imageArchive: 'image.tar', imagePlatform: 'linux-x64',
    arm64Image: { image: images.arm64.image, imageArchive: 'image-arm64.tar', imagePlatform: 'linux-arm64' } }))
  await rm(runtimeDir, { recursive: true, force: true })
}
