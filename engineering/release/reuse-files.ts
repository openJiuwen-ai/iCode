// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { batchComponentVersion, checkedPublicationBatch, verifyHistoricalMember } from './src/publication-batch.js'
import { isClientPlatformId } from './contracts/client-platform.js'
import type { CombinationMember } from './contracts/release-combination.js'
import type { IncrementalPlan } from './incremental-plan.js'

const [action, root, planFile] = process.argv.slice(2)
if (!['list', 'verify'].includes(action) || !root || !planFile || process.argv.length !== 5) throw new Error('usage: reuse-files list|verify ARCHIVE_ROOT PLAN_FILE')
const plan = JSON.parse(await readFile(planFile, 'utf8')) as IncrementalPlan
if (plan.schemaVersion !== 1) throw new Error('invalid release plan')
const members: CombinationMember[] = plan.verificationMembers ?? plan.reuse.map(item => {
  if (!item.reuse) throw new Error(`missing reuse proof: ${item.componentId}`)
  return item.reuse
})

if (action === 'verify') {
  for (const member of members) await verifyHistoricalMember(root, member)
  console.log(JSON.stringify({ ok: true, verified: members.length }))
} else {
  const paths = new Set<string>()
  for (const member of members) {
    await verifyHistoricalMember(root, member, { metadataOnly: true })
    const batch = checkedPublicationBatch(JSON.parse(await readFile(join(root, 'batches', `${member.publicationBatch}.json`), 'utf8')))
    const id = member.componentId
    if (!batch.components.includes(id) || batchComponentVersion(batch, id) !== member.version) throw new Error(`historical release was not committed: ${id}@${member.version}`)
    if (id === 'platform') continue
    const directory = `releases/${id}/${member.version}/`
    const metadata = JSON.parse(await readFile(join(root, directory, 'manifest.json'), 'utf8'))
    if (id === 'bootstrap') {
      const files = batch.files.filter(file => file.path.startsWith(directory) && file.path !== `${directory}manifest.json`)
      if (!files.length || !metadata.platforms || typeof metadata.platforms !== 'object') throw new Error(`historical bootstrap proof is incomplete: ${member.version}`)
      for (const file of files) paths.add(file.path)
      for (const platform of Object.values(metadata.platforms) as Array<{ files?: Record<string, { sha256: string }> }>) {
        if (!platform.files) throw new Error(`historical bootstrap files are missing: ${member.version}`)
        for (const proof of Object.values(platform.files)) {
          if (!/^[a-f0-9]{64}$/.test(proof.sha256)) throw new Error('invalid bootstrap blob digest')
          paths.add(`sha256/${proof.sha256}`)
          paths.add(`client-sha256/${proof.sha256}`)
        }
      }
      continue
    }
    if (typeof metadata.artifact !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(metadata.artifact)) throw new Error(`invalid historical artifact path: ${id}`)
    const artifact = `${directory}${metadata.artifact}`
    if (!batch.files.some(file => file.path === artifact && file.sha256 === member.sha256)) throw new Error(`historical artifact proof missing: ${id}@${member.version}`)
    paths.add(artifact)
    paths.add(`sha256/${member.sha256}`)
    if (isClientPlatformId(id) || metadata.clientInstall !== undefined) paths.add(`client-sha256/${member.sha256}`)
  }
  for (const path of [...paths].sort()) console.log(path)
}
