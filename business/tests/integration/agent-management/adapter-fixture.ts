// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { packHookWriterGit } from '../../../domain/hook-writer-git/pack.js'
import { packHookManagement } from '../../../foundation/hook-management/pack.js'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { packAccountAccess } from '../../../foundation/account-access/pack.js'
import { packAgentManagement } from '../../../foundation/agent-management/src/client/pack.js'
import { packAgentAdapterIcode } from '../../../domain/agent-adapter-icode/pack.js'
import { packAgentAdapterCodex } from '../../../domain/agent-adapter-codex/pack.js'
import { packAgentAdapterOpenCode } from '../../../domain/agent-adapter-opencode/pack.js'
import { packAgentAdapterPi } from '../../../domain/agent-adapter-pi/pack.js'
import { packAgentAdapterDsh } from '../../../domain/agent-adapter-dsh/pack.js'
import { packAgentAdapterClaudeCode } from '../../../domain/agent-adapter-claude-code/pack.js'
import { packAgentAdapterAgy } from '../../../domain/agent-adapter-agy/pack.js'
import { packAgentExecution } from '../../../foundation/agent-execution/pack.js'
import releaseVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
export async function writeAdapterArtifact(root:string,artifact:BundleArtifact){const manifest={...artifact.manifest,sourceKind:artifact.manifest.sourceKind??('teams' as const)};await mkdir(root,{recursive:true});await writeFile(join(root,'manifest.json'),JSON.stringify(manifest));await Promise.all(Object.entries(artifact.files).map(([name,text])=>writeFile(join(root,name),text)));return{manifest,artifactPath:root}}
export async function managementBundles(root:string){const items=[];for(const [name,pack]of[['account-access',packAccountAccess],['agent-adapter-icode',packAgentAdapterIcode],['agent-adapter-codex',packAgentAdapterCodex],['agent-adapter-opencode',packAgentAdapterOpenCode],['agent-adapter-pi',packAgentAdapterPi],['agent-adapter-dsh',packAgentAdapterDsh],['agent-adapter-claude-code',packAgentAdapterClaudeCode],['agent-adapter-agy',packAgentAdapterAgy],['hook-writer-git',packHookWriterGit],['hook-management',packHookManagement],['agent-execution',packAgentExecution],['agent-management',packAgentManagement]]as const){const directory=join(root,name);await mkdir(directory,{recursive:true});items.push(await writeAdapterArtifact(directory,await pack(releaseVersions.components[name],join(directory,'artifact.json'))))}return items}
