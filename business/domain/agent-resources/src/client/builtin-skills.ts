// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readSkillFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { builtinSkillShape, type InstalledBuiltinSkill, type PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export async function obtainBuiltinSkill(dataDir: string, selected: InstalledBuiltinSkill): Promise<PreparedBuiltinSkill> {
  const artifact = builtinSkillShape(selected.artifact), bytes = Buffer.from(JSON.stringify(artifact))
  if (hash(bytes) !== selected.sha256) throw new Error('Official Skill selection digest mismatch')
  const target = join(dataDir, 'builtin', selected.sha256), staged = target + '.part-' + randomUUID()
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const unlock = await acquireFileLock(target + '.lock')
  try {
    let exists = false
    try { const info = await lstat(target); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Official Skill cache is not a regular directory'); exists = true }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (!exists) {
      await mkdir(staged, { mode: 0o700 })
      await writeFile(join(staged, 'artifact.json'), bytes, { flag: 'wx', mode: 0o600, flush: true })
      for (const file of artifact.files) {
        const destination = join(staged, file.path)
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await writeFile(destination, Buffer.from(file.content, 'base64'), { flag: 'wx', mode: file.executable ? 0o700 : 0o600, flush: true })
      }
      const { files, ...identity } = artifact
      await writeFile(join(staged, 'skill.json'), JSON.stringify({ ...identity, files: files.map(({ content: _, ...file }) => file) }), { flag: 'wx', mode: 0o600, flush: true })
      await rename(staged, target)
    }
    if (hash((await readSkillFile(join(target, 'artifact.json'), 4 * 1024 * 1024)).bytes) !== selected.sha256) throw new Error('Official Skill cache has changed')
    let remaining = 2 * 1024 * 1024
    for (const file of artifact.files) {
      const snapshot = await readSkillFile(join(target, file.path), remaining)
      remaining -= snapshot.bytes.length
      if (hash(snapshot.bytes) !== file.sha256 || snapshot.executable !== file.executable) throw new Error('Official Skill cached content has changed')
    }
    return { componentId: artifact.componentId, version: artifact.version, name: artifact.name, sha256: selected.sha256, directory: target }
  } finally { await rm(staged, { recursive: true, force: true }); await unlock() }
}

export async function obtainFrozenBuiltinSkill(dataDir: string, basis: { componentId: string; version: string; name: string; sha256: string; contentSha256: string }): Promise<PreparedBuiltinSkill> {
  if (!basis || !/^[a-f0-9]{64}$/.test(basis.sha256) || !/^[a-f0-9]{64}$/.test(basis.contentSha256) || typeof basis.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(basis.name) || basis.componentId !== `skill-${basis.name}` || typeof basis.version !== 'string' || !basis.version) throw new Error('Invalid frozen official Skill identity')
  const bytes = (await readSkillFile(join(dataDir, 'builtin', basis.sha256, 'artifact.json'), 4 * 1024 * 1024)).bytes
  if (hash(bytes) !== basis.sha256) throw new Error('Frozen official Skill cache changed')
  const artifact = builtinSkillShape(JSON.parse(bytes.toString('utf8')))
  if (artifact.componentId !== basis.componentId || artifact.name !== basis.name || artifact.version !== basis.version || artifact.files.find(file => file.path === 'SKILL.md')?.sha256 !== basis.contentSha256) throw new Error('Frozen official Skill identity differs')
  return obtainBuiltinSkill(dataDir, { artifact, sha256: basis.sha256 })
}
