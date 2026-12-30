// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BuiltinSkillArtifact, BuiltinSkillFile } from '../../../framework/shared/plugin-contracts/builtin-skills.js'
import { checkedBuiltinSkill, skillDigest } from '../../../framework/shared/plugin-validation/builtin-skills.js'

import { builtinSkillNames, retiredBuiltinSkillIds } from './builtin-skill-ids.js'

export { builtinSkillNames, retiredBuiltinSkillIds }

export async function packBuiltinSkill(root: string, name: typeof builtinSkillNames[number], version: string): Promise<BuiltinSkillArtifact> {
  if (!builtinSkillNames.includes(name)) throw new Error('unknown official Skill')
  const files: BuiltinSkillFile[] = []
  const add = async (path: string, source: string, transform = (text: string) => text) => {
    const info = await lstat(source)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('official Skill source must be a regular file')
    const bytes = path.endsWith('.md') ? Buffer.from(transform(await readFile(source, 'utf8'))) : await readFile(source)
    files.push({ path, sha256: skillDigest(bytes), executable: Boolean(info.mode & 0o111), content: bytes.toString('base64') })
  }
  const visit = async (directory: string, prefix = '') => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + entry.name, source = join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new Error('official Skill cannot contain links')
      if (entry.isDirectory()) await visit(source, path + '/')
      else await add(path, source, text => name === 'teams-configuration' ? text.replaceAll('../../../../business/domain/collaboration-workflow/examples/', './') : text)
    }
  }
  await visit(join(root, '.agents/skills', name))
  if (name === 'teams-configuration') {
    for (const file of ['feature.collaboration.txt', 'research.collaboration.txt']) await add(`references/${file}`, join(root, 'business/domain/collaboration-workflow/examples', file))
    await add('references/contract-types.ts', join(root, 'business/domain/collaboration-workflow/contracts/contract.ts'))
    const bytes = Buffer.from((await readFile(join(root, 'business/domain/collaboration-workflow/src/shared/sdk.d.ts'), 'utf8')).replace('../contract.js', './contract-types.js'))
    files.push({ path: 'references/sdk.d.ts', sha256: skillDigest(bytes), executable: false, content: bytes.toString('base64') })
  }
  const declaration = JSON.parse(await readFile(join(root, 'engineering/release/skills', name + '.json'), 'utf8')) as Pick<BuiltinSkillArtifact, 'dependencies' | 'supersedes'>
  return checkedBuiltinSkill({ schemaVersion: 1, componentId: `skill-${name}`, version, type: 'skill', hostApi: 'skill-v1', name,
    dependencies: declaration.dependencies, ...(declaration.supersedes ? { supersedes: declaration.supersedes } : {}), files: files.sort((a, b) => a.path.localeCompare(b.path)) })
}
export async function writeBuiltinSkill(root: string, name: typeof builtinSkillNames[number], version: string, file: string) {
  const artifact = await packBuiltinSkill(root, name, version)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(artifact))
  return artifact
}
