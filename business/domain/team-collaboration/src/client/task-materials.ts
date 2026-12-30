// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedTaskMaterialCommand, taskMaterialMaxBytes, type TaskMaterialCommand, type TaskMaterial, type TaskMaterialList, type TaskMaterialUploadReceipt, type TaskMaterialScope } from '../../contracts/task-materials.js'
import { checkWorkInvocationAuthority, checkedWorkInvocationContext, resolveWorkScope, type WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import { taskMaterialDocumentation } from './task-material-cli-docs.js'
import { observeTaskMaterialSource, type TaskMaterialSourceInput } from './task-material-source.js'

type Forward = (command: TaskMaterialCommand, invocation?: WorkInvocationContext) => Promise<unknown>
export const taskMaterialInlineTextMaxBytes = 256 * 1024
export interface TaskMaterialLocalUpload extends TaskMaterialSourceInput { scope:TaskMaterialScope;materialId:string;version:number;operationId:string;path:string;contentType:string }
export interface TaskMaterialLocalDeliver extends TaskMaterialLocalUpload {
  linkId: string
  nodeId: string
  roundId: string
  resultId?: string
  resultVersion?: 1
  deliverableKey?: string
  expectedLinkId?: string
}
export interface TaskMaterialDeliverReceipt {
  contractVersion: 1
  operationId: string
  stage: 'linked'
  completedStages: Array<'upload' | 'complete' | 'publish' | 'link'>
  transfer: TaskMaterialUploadReceipt['transfer']
  material: TaskMaterial
  link?: unknown
  changeSequence?: number
  receipts: {
    upload: TaskMaterialUploadReceipt
    complete: unknown
    publish: unknown
    link: unknown
  }
}
export interface TaskMaterialLocalDownload { scope: TaskMaterialScope; materialId: string; version?: number; outputPath?: string }
export interface TaskMaterialDownloadReceipt {
  contractVersion: 1
  material: TaskMaterial
  contentType: string
  sizeBytes: number
  sha256: string
  encoding?: 'utf-8'
  text?: string
  outputPath?: string
}
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const httpError = (status: number, message: string): Error & { status: number } => Object.assign(new Error(message), { status })
const isSafeText = (value: unknown, max = 128): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\p{Cc}\p{Cs}]/u.test(value)

export function isInlineTextContentType(contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (mime.startsWith('text/')) return true
  if (mime === 'application/json' || mime.endsWith('+json')) return true
  if (mime === 'application/xml' || mime.endsWith('+xml')) return true
  return ['application/yaml', 'application/x-yaml', 'application/toml', 'application/javascript', 'application/typescript', 'application/x-ndjson'].includes(mime)
}

async function resolveLatestPublishedMaterialVersion(scope: TaskMaterialScope, materialId: string, forward: Forward, invocation?: WorkInvocationContext): Promise<number> {
  let cursor: string | undefined
  let latest: number | undefined
  for (let pageIndex = 0; pageIndex < 50; pageIndex++) {
    const page = await forward({
      contractVersion: 1,
      action: 'task.material.list',
      scope,
      input: { limit: 100, ...(cursor ? { cursor } : {}) },
    }, invocation) as TaskMaterialList
    if (!page || page.contractVersion !== 1 || !Array.isArray(page.materials)) {
      throw new Error('Invalid Task material list response')
    }
    for (const item of page.materials) {
      if (item.materialId === materialId && (latest === undefined || item.version > latest)) {
        latest = item.version
      }
    }
    if (!page.hasMore || !page.nextCursor) break
    cursor = page.nextCursor
  }
  if (latest === undefined) throw httpError(404, `Published Task material "${materialId}" not found`)
  return latest
}

export async function downloadTaskMaterial(
  ctx: Context,
  input: TaskMaterialLocalDownload,
  forward: Forward,
  callPlugin: CallClientPlugin,
  invocation?: WorkInvocationContext,
): Promise<TaskMaterialDownloadReceipt> {
  const deadline = Date.now() + 120_000
  const version = input.version ?? await resolveLatestPublishedMaterialVersion(input.scope, input.materialId, forward, invocation)
  const fetchMaterial = async (scope: TaskMaterialScope, materialId: string, ver: number): Promise<TaskMaterial> => {
    const response = await forward({
      contractVersion: 1,
      action: 'task.material.get',
      scope,
      input: { materialId, version: ver },
    }, invocation) as { contractVersion?: unknown; material?: TaskMaterial }
    if (!response || response.contractVersion !== 1 || !response.material || response.material.materialId !== materialId || response.material.version !== ver) {
      throw new Error('Invalid Task material metadata response')
    }
    return response.material
  }
  const topMaterial = await fetchMaterial(input.scope, input.materialId, version)
  if (topMaterial.state !== 'published') throw httpError(409, 'Only published Task materials can be downloaded')
  let current = topMaterial
  const seen = new Set<string>([JSON.stringify([input.scope.projectId, input.scope.taskId, topMaterial.materialId, topMaterial.version])])
  for (let depth = 0; depth < 8 && current.kind === 'reference'; depth++) {
    const ref = current.reference
    if (!ref) throw httpError(409, 'Published Task material reference is incomplete')
    const key = JSON.stringify([ref.scope.projectId, ref.scope.taskId, ref.materialId, ref.version])
    if (seen.has(key)) throw httpError(409, 'Circular Task material reference')
    seen.add(key)
    current = await fetchMaterial(ref.scope, ref.materialId, ref.version)
    if (current.state !== 'published') throw httpError(404, 'Referenced published Task material not found')
  }
  if (current.kind === 'reference') throw httpError(422, 'Task material reference chain exceeds eight versions')
  if (current.kind === 'url') {
    throw httpError(422, `Task material "${topMaterial.name}" is an external URL (${current.url}); external URLs retain their source permissions and are not proxied by Teams CLI.`)
  }
  if (current.kind !== 'file' || !current.file) {
    throw httpError(409, 'Published Task material has no verified file object')
  }
  const fileMeta = current.file
  if (input.outputPath === undefined) {
    if (!isInlineTextContentType(fileMeta.contentType)) {
      throw httpError(422, `Task material "${topMaterial.name}" (${fileMeta.contentType}, ${fileMeta.sizeBytes} bytes) is binary or non-text; pass --output <path> to save it to disk.`)
    }
    if (fileMeta.sizeBytes > taskMaterialInlineTextMaxBytes) {
      throw httpError(422, `Task material "${topMaterial.name}" is ${fileMeta.sizeBytes} bytes (exceeds ${taskMaterialInlineTextMaxBytes}-byte inline text limit); pass --output <path> to save it to disk.`)
    }
  } else {
    if (!isAbsolute(input.outputPath) || input.outputPath.includes('\0')) {
      throw httpError(400, 'Select an absolute local output file path')
    }
    try {
      const existing = await lstat(input.outputPath)
      if (existing.isDirectory() || existing.isSymbolicLink()) {
        throw httpError(400, 'Output path must not be a directory or symbolic link')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
  }
  return ctx.observe.run('collab.task.material.download', { componentId: 'team-collaboration', action: 'task.material.download' }, async operation => {
    const remainingMs = deadline - Date.now()
    if (remainingMs < 1000) throw new Error('Task material download exceeded its deadline')
    const currentIdentity = checkedClientRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
    const expectedIdentity = invocation ? checkWorkInvocationAuthority(invocation, currentIdentity) : currentIdentity
    const reference = { kind: 'task-material', scope: input.scope, materialId: topMaterial.materialId, version: topMaterial.version }
    const downloaded = await callPlugin('account-access', {
      action: 'content.transfer.download',
      expectedIdentity,
      componentId: 'team-collaboration-server',
      reference,
      sha256: fileMeta.sha256,
      sizeBytes: fileMeta.sizeBytes,
      timeoutMs: remainingMs,
    }) as { downloadId?: unknown; path?: unknown; sizeBytes?: unknown; sha256?: unknown }
    if (!downloaded || typeof downloaded.downloadId !== 'string' || typeof downloaded.path !== 'string' || downloaded.sizeBytes !== fileMeta.sizeBytes || downloaded.sha256 !== fileMeta.sha256) {
      if (typeof downloaded?.downloadId === 'string') {
        await callPlugin('account-access', { action: 'content.release', expectedIdentity, downloadId: downloaded.downloadId })
      }
      throw new Error('Task material download receipt mismatch')
    }
    try {
      const source = await open(downloaded.path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await source.stat()
        if (!info.isFile() || info.size !== fileMeta.sizeBytes) throw new Error('Downloaded Task material size mismatch')
        if (input.outputPath === undefined) {
          const bytes = await source.readFile()
          if (bytes.length !== fileMeta.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== fileMeta.sha256) {
            throw new Error('Downloaded Task material digest mismatch')
          }
          if (bytes.includes(0)) {
            throw httpError(422, `Task material "${topMaterial.name}" contains binary bytes; pass --output <path> to save it to disk.`)
          }
          let text: string
          try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          } catch {
            throw httpError(422, `Task material "${topMaterial.name}" is not valid UTF-8 text; pass --output <path> to save it to disk.`)
          }
          operation.event('collab.task.material.downloaded', { componentId: 'team-collaboration', sizeBytes: fileMeta.sizeBytes, mode: 'inline-text' })
          operation.result({ mode: 'inline-text', sizeBytes: fileMeta.sizeBytes })
          return {
            contractVersion: 1,
            material: topMaterial,
            contentType: fileMeta.contentType,
            sizeBytes: fileMeta.sizeBytes,
            sha256: fileMeta.sha256,
            encoding: 'utf-8',
            text,
          }
        }
        await mkdir(dirname(input.outputPath), { recursive: true })
        const staged = `${input.outputPath}.${randomUUID()}.tmp`
        try {
          const target = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
          try {
            const hash = createHash('sha256')
            let written = 0
            for await (const chunk of fileBytes(source, info.size)) {
              hash.update(chunk)
              let offset = 0
              while (offset < chunk.length) {
                const result = await target.write(chunk, offset, chunk.length - offset)
                offset += result.bytesWritten
              }
              written += chunk.length
            }
            if (written !== fileMeta.sizeBytes || hash.digest('hex') !== fileMeta.sha256) {
              throw new Error('Downloaded Task material digest mismatch')
            }
            await target.sync()
          } finally {
            await target.close()
          }
          await rename(staged, input.outputPath)
        } finally {
          await rm(staged, { force: true })
        }
        operation.event('collab.task.material.downloaded', { componentId: 'team-collaboration', sizeBytes: fileMeta.sizeBytes, mode: 'file' })
        operation.result({ mode: 'file', sizeBytes: fileMeta.sizeBytes })
        return {
          contractVersion: 1,
          material: topMaterial,
          contentType: fileMeta.contentType,
          sizeBytes: fileMeta.sizeBytes,
          sha256: fileMeta.sha256,
          outputPath: input.outputPath,
        }
      } finally {
        await source.close()
      }
    } finally {
      await callPlugin('account-access', { action: 'content.release', expectedIdentity, downloadId: downloaded.downloadId })
    }
  })
}

async function* fileBytes(file:FileHandle,size:number) {
  let offset=0
  while(offset<size){const buffer=Buffer.alloc(Math.min(262144,size-offset));const {bytesRead}=await file.read(buffer,0,buffer.length,offset);if(bytesRead!==buffer.length)throw new Error('Selected Task material changed while reading');offset+=bytesRead;yield buffer}
}
export async function uploadTaskMaterial(ctx:Context,input:TaskMaterialLocalUpload,forward:Forward,callPlugin:CallClientPlugin,invocation?:WorkInvocationContext):Promise<TaskMaterialUploadReceipt> {
  const deadline=Date.now()+120_000
  if(!input||typeof input.path!=='string'||!isAbsolute(input.path))throw httpError(400,'Select an absolute local Task material path')
  let before: Awaited<ReturnType<typeof lstat>>
  try { before=await lstat(input.path) } catch(error) {
    if((error as NodeJS.ErrnoException)?.code==='ENOENT')throw httpError(404,'Selected Task material file does not exist')
    throw error
  }
  if(!before.isFile()||before.isSymbolicLink()||before.size>taskMaterialMaxBytes)throw httpError(400,'Task material must be a regular file of at most 20 MiB')
  const file=await open(input.path,constants.O_RDONLY|constants.O_NOFOLLOW)
  try {
    const info=await file.stat()
    if(!info.isFile()||info.dev!==before.dev||info.ino!==before.ino||info.size!==before.size||process.getuid&&info.uid!==process.getuid())throw new Error('Task material identity or ownership changed')
    const hash=createHash('sha256');for await(const bytes of fileBytes(file,info.size))hash.update(bytes)
    const sha256=hash.digest('hex'),name=basename(input.path)
    let source: Awaited<ReturnType<typeof observeTaskMaterialSource>>
    try { source=await observeTaskMaterialSource(input,input.path,sha256) }
    catch(error) { throw httpError(400, `Cannot verify material repository source: ${error instanceof Error ? error.message : 'source verification failed'}`) }
    const command=checkedTaskMaterialCommand({contractVersion:1,action:'task.material.prepare',scope:input.scope,operationId:input.operationId,input:{materialId:input.materialId,version:input.version,name,contentType:input.contentType,sizeBytes:info.size,sha256,...(source?{sourcePath:source.path,source}:{})}})
    const prepared=await forward(command,invocation) as {contractVersion:number;material:TaskMaterial}
    const material=prepared.material
    if(prepared.contractVersion!==1||material?.materialId!==input.materialId||material.version!==input.version||material.kind!=='file'||material.file?.sha256!==sha256||material.file.sizeBytes!==info.size||material.name!==name||material.file.contentType!==input.contentType||material.sourcePath!==source?.path||JSON.stringify(material.source && Object.entries(material.source).sort())!==JSON.stringify(source && Object.entries(source).sort()))throw new Error('Task upload preparation changed the selected material')
    let transfer:TaskMaterialUploadReceipt['transfer']='already-verified'
    if(!['upload-pending','ready','published'].includes(material.state))throw new Error('Invalid Task material preparation state')
    if(material.state==='upload-pending') {
      await ctx.observe.run('collab.task.material.transfer',{componentId:'team-collaboration',action:'task.material.upload-local'},async operation=>{
        const remainingMs=deadline-Date.now();if(remainingMs<1000)throw new Error('Task material upload preparation exceeded its deadline')
        const currentIdentity=checkedClientRequestIdentity(await callPlugin('account-access',{action:'request-identity'}))
        const expectedIdentity=invocation?checkWorkInvocationAuthority(invocation,currentIdentity):currentIdentity
        const reference={kind:'task-material',scope:input.scope,materialId:input.materialId,version:input.version}
        let result:'uploaded'|'already-present'
        try {
          const uploaded=await callPlugin('account-access',{action:'content.transfer.upload',expectedIdentity,componentId:'team-collaboration-server',reference,path:input.path,sizeBytes:info.size,sha256,timeoutMs:remainingMs}) as {uploaded?:unknown;sizeBytes?:unknown;sha256?:unknown}
          if(!uploaded||uploaded.uploaded!==true||uploaded.sizeBytes!==info.size||uploaded.sha256!==sha256)throw new Error('Task material upload receipt mismatch')
          result='uploaded'
        } catch(error) {
          if((error as {status?:unknown;code?:unknown})?.status===409&&(error as {code?:unknown})?.code==='object-exists')result='already-present'
          else throw error
        }
        transfer=result
        const after=await file.stat()
        if(after.size!==info.size||after.mtimeMs!==info.mtimeMs)throw new Error('Task material changed during upload; reconcile the original operation')
        operation.event('collab.task.material.bytes',{componentId:'team-collaboration',sizeBytes:info.size,outcome:result});operation.result({outcome:result,sizeBytes:info.size})
      })
    }
    return {contractVersion:1,operationId:input.operationId,material,transfer}
  }finally{await file.close()}
}

const deriveDeliverOperationId = (baseOperationId: string, stage: 'upload' | 'complete' | 'publish' | 'link'): string => {
  const direct = `${baseOperationId}:${stage}`
  if (direct.length <= 128) return direct
  const digest = createHash('sha256').update(JSON.stringify([baseOperationId, stage])).digest('hex').slice(0, 12)
  return `${baseOperationId.slice(0, 96)}:${stage}:${digest}`
}

export async function deliverTaskMaterial(
  ctx: Context,
  input: TaskMaterialLocalDeliver,
  forward: Forward,
  callPlugin: CallClientPlugin,
  invocation?: WorkInvocationContext,
): Promise<TaskMaterialDeliverReceipt> {
  const completedStages: Array<'upload' | 'complete' | 'publish' | 'link'> = []
  const receipts: Partial<TaskMaterialDeliverReceipt['receipts']> = {}
  function wrapStageError(stage: 'upload' | 'complete' | 'publish' | 'link', stageOperationId: string, error: unknown): never {
    const status = (error as { status?: unknown } | null)?.status
    const detail = error instanceof Error && error.message ? error.message : String(error)
    const completed = completedStages.length ? completedStages.join(', ') : 'none'
    const committedSummary = Object.entries(receipts)
      .map(([name, receipt]) => `${name}=${(receipt as { operationId?: string } | undefined)?.operationId ?? 'ok'}`)
      .join(', ')
    const message = `Task material deliver failed at stage "${stage}" (completed: ${completed}${committedSummary ? `; receipts: ${committedSummary}` : ''}; operationId=${input.operationId}; stageOperationId=${stageOperationId}): ${detail}`
    const wrapped = new Error(message) as Error & { status?: number; stage?: string; completedStages?: string[]; receipts?: unknown }
    if (typeof status === 'number') wrapped.status = status
    wrapped.stage = stage
    wrapped.completedStages = [...completedStages]
    wrapped.receipts = { ...receipts }
    throw wrapped
  }

  const uploadOpId = deriveDeliverOperationId(input.operationId, 'upload')
  let uploadReceipt: TaskMaterialUploadReceipt
  try {
    uploadReceipt = await uploadTaskMaterial(ctx, {
      scope: input.scope,
      materialId: input.materialId,
      version: input.version,
      operationId: uploadOpId,
      path: input.path,
      contentType: input.contentType,
      ...(input.sourcePath !== undefined ? { sourcePath: input.sourcePath } : {}),
      ...(input.repositoryRoot !== undefined ? { repositoryRoot: input.repositoryRoot } : {}),
      ...(input.sourceCommit !== undefined ? { sourceCommit: input.sourceCommit } : {}),
    }, forward, callPlugin, invocation)
  } catch (error) {
    wrapStageError('upload', uploadOpId, error)
  }
  completedStages.push('upload')
  receipts.upload = uploadReceipt

  const completeOpId = deriveDeliverOperationId(input.operationId, 'complete')
  let completeReceipt: unknown
  try {
    completeReceipt = await forward(checkedTaskMaterialCommand({
      contractVersion: 1,
      action: 'task.material.complete',
      scope: input.scope,
      operationId: completeOpId,
      input: { materialId: input.materialId, version: input.version },
    }), invocation)
  } catch (error) {
    wrapStageError('complete', completeOpId, error)
  }
  completedStages.push('complete')
  receipts.complete = completeReceipt

  const publishOpId = deriveDeliverOperationId(input.operationId, 'publish')
  let publishReceipt: unknown
  try {
    publishReceipt = await forward(checkedTaskMaterialCommand({
      contractVersion: 1,
      action: 'task.material.publish',
      scope: input.scope,
      operationId: publishOpId,
      input: { materialId: input.materialId, version: input.version },
    }), invocation)
  } catch (error) {
    wrapStageError('publish', publishOpId, error)
  }
  completedStages.push('publish')
  receipts.publish = publishReceipt

  const linkOpId = deriveDeliverOperationId(input.operationId, 'link')
  let linkReceipt: unknown
  try {
    linkReceipt = await forward(checkedTaskMaterialCommand({
      contractVersion: 1,
      action: 'task.material.link',
      scope: input.scope,
      operationId: linkOpId,
      input: {
        materialId: input.materialId,
        version: input.version,
        linkId: input.linkId,
        nodeId: input.nodeId,
        roundId: input.roundId,
        ...(input.resultId !== undefined ? { resultId: input.resultId, resultVersion: 1 as const } : {}),
        ...(input.deliverableKey !== undefined ? { deliverableKey: input.deliverableKey } : {}),
        ...(input.expectedLinkId !== undefined ? { expectedLinkId: input.expectedLinkId } : {}),
      },
    }), invocation)
  } catch (error) {
    wrapStageError('link', linkOpId, error)
  }
  completedStages.push('link')
  receipts.link = linkReceipt

  const linked = linkReceipt as { material?: TaskMaterial; link?: unknown; changeSequence?: number }
  return {
    contractVersion: 1,
    operationId: input.operationId,
    stage: 'linked',
    completedStages,
    transfer: uploadReceipt.transfer,
    material: linked?.material ?? uploadReceipt.material,
    ...(linked?.link !== undefined ? { link: linked.link } : {}),
    ...(linked?.changeSequence !== undefined ? { changeSequence: linked.changeSequence } : {}),
    receipts: {
      upload: uploadReceipt,
      complete: completeReceipt,
      publish: publishReceipt,
      link: linkReceipt,
    },
  }
}

const contextOption = { name: 'context', type: 'string' as const, description: 'Original invocation; supplies default project/task/node focus and preserves account/service identity.' }
const projectOption = { name: 'project', type: 'string' as const, description: 'Explicit project ID; overrides launch focus and is authorized by the server.' }
const taskOption = { name: 'task', type: 'string' as const, description: 'Explicit task ID; overrides launch focus without inheriting the previous node.' }
const nodeOption = { name: 'node', type: 'string' as const, description: 'Explicit target node ID; overrides the launch node focus.' }

export const taskMaterialCli:PluginCliContribution[]=[
  {output:{kind:'record' as const},id:'task-material-upload',definition:{path:['task','material','upload'],description:'Upload one explicitly selected file; complete and publish separately',options:[{name:'operation-id',type:'string',required:true,description:'Stable upload operation identity'}, {name:'input',type:'string',required:true,description:'JSON {scope?,materialId,version,operationId?,path,contentType,sourcePath?}; maximum 20 MiB. Omit scope in a bound session (supports --input-file).'}, contextOption, projectOption, taskOption]},action:'task.material.upload-local',effect:'write',inputContract:'task.material.local-upload.v1',outputContract:'task.material.upload-receipt.v1',documentation:taskMaterialDocumentation('upload')},
  {output:{kind:'record' as const},id:'task-material-download',definition:{path:['task','material','download'],description:'Read or download a published Task material body (inline UTF-8 text for lightweight text/Markdown/JSON, or atomic save with --output)',options:[{name:'material',type:'string',description:'Published material ID (e.g. --material analysis-prd; alternative to --input.input)'}, {name:'version',type:'integer',description:'Optional material version (positive integer; omit to resolve latest published version)'}, {name:'output',type:'string',resolvePath:'cwd',description:'Optional local output path (resolved relative to cwd). Required for binary or >256 KiB materials.'}, {name:'input',type:'string',description:'Optional JSON {scope?,input?:{materialId,version?},output?} (supports --input-file). Scope accepts {projectId,taskId} (optional nodeId is ignored).'}, contextOption, projectOption, taskOption]},action:'task.material.download',effect:'read',inputContract:'task.material.local-download.v1',outputContract:'task.material.download-receipt.v1',documentation:taskMaterialDocumentation('download')},
  {output:{kind:'record' as const},id:'task-material-deliver',definition:{path:['task','material','deliver'],description:'Upload, verify, publish and link a Task material in one idempotent command (upload -> complete -> publish -> link)',options:[{name:'operation-id',type:'string',required:true,description:'Stable root delivery operation identity (derives deterministic stage sub-operation IDs)'}, {name:'input',type:'string',required:true,description:'JSON {scope?,materialId,version,path,contentType,sourcePath?,linkId?,nodeId?,roundId,resultId?,resultVersion?,deliverableKey?}; omit scope/nodeId in bound mode (supports --input-file).'}, contextOption, projectOption, taskOption, nodeOption]},action:'task.material.deliver',effect:'write',inputContract:'task.material.deliver.v1',outputContract:'task.material.deliver-receipt.v1',documentation:taskMaterialDocumentation('deliver')},
  ...['reference','complete','publish','link','get','list'].map(action=>({output:action==='list'?{kind:'table' as const,path:'materials',columns:['materialId','version','name','kind','state','createdBy','createdAt'],metadata:['links','hasMore','nextCursor']}:{kind:'record' as const},id:`task-material-${action}`,definition:{path:['task','material',action],description:`${action} fixed Task material versions`,options:[{name:'input',type:'string' as const,...(action==='list'?{}:{required:true}),description:action==='list'?'Optional Task material JSON {scope?,input?:{limit?,cursor?,nodeId?,query?,kind?,createdBy?}}. Defaults to limit=20; omit scope in a bound session or pass --project/--task (supports --input-file).':'Task material JSON {scope?,input,contractVersion?,action?,operationId?}. Omit scope in a bound session (supports --input-file).'}, ...['get','list'].includes(action)?[]:[{name:'operation-id',type:'string' as const,required:true,description:'Stable material operation identity'}], contextOption, projectOption, taskOption]},action:`task.material.${action}`,effect:['get','list'].includes(action)?'read' as const:'write' as const,inputContract:'task.material.command.v1',outputContract:'task.material.result.v1',documentation:taskMaterialDocumentation(action)}))
]

export type ParsedTaskMaterialCli =
  | { action: 'task.material.upload-local'; upload: TaskMaterialLocalUpload; invocation?: WorkInvocationContext }
  | { action: 'task.material.download'; download: TaskMaterialLocalDownload; invocation?: WorkInvocationContext }
  | { action: 'task.material.deliver'; deliver: TaskMaterialLocalDeliver; invocation?: WorkInvocationContext }
  | { action: Exclude<TaskMaterialCommand['action'], 'task.material.prepare' | 'task.material.remove'>; command: TaskMaterialCommand; invocation?: WorkInvocationContext }

export function taskMaterialCliCommand(raw: unknown): ParsedTaskMaterialCli {
  const input = raw as { action?: unknown; values?: Record<string, unknown> }
  if (!isRecord(input) || Object.keys(input).sort().join(',') !== 'action,values' || typeof input.action !== 'string' || !isRecord(input.values)) {
    throw httpError(400, 'Invalid Task material CLI envelope')
  }
  const allowedActions = ['task.material.upload-local', 'task.material.download', 'task.material.deliver', 'task.material.reference', 'task.material.complete', 'task.material.publish', 'task.material.link', 'task.material.get', 'task.material.list']
  if (!allowedActions.includes(input.action)) throw httpError(400, `Unknown Task material CLI action: ${input.action}`)
  const values = input.values
  if (input.action === 'task.material.download') {
    const allowedDownloadKeys = ['material', 'version', 'output', 'input', 'context', 'project', 'task']
    if (Object.keys(values).some(key => !allowedDownloadKeys.includes(key))) {
      throw httpError(400, 'Invalid Task material download CLI options')
    }
    if (values.context !== undefined && typeof values.context !== 'string') throw httpError(400, 'Invalid Task material CLI --context')
    if (values.project !== undefined && typeof values.project !== 'string') throw httpError(400, 'Invalid Task material CLI --project')
    if (values.task !== undefined && typeof values.task !== 'string') throw httpError(400, 'Invalid Task material CLI --task')
    if (values.material !== undefined && typeof values.material !== 'string') throw httpError(400, 'Invalid Task material CLI --material')
    if (values.version !== undefined && (!Number.isSafeInteger(values.version) || (values.version as number) < 1)) throw httpError(400, 'Invalid Task material CLI --version')
    if (values.output !== undefined && (typeof values.output !== 'string' || !values.output.trim() || values.output.includes('\0'))) throw httpError(400, 'Invalid Task material CLI --output')
    if (values.material === undefined && values.input === undefined) throw httpError(400, 'Specify --material <materialId> (or --input JSON)')
    let invocation: WorkInvocationContext | undefined
    if (values.context !== undefined) {
      invocation = checkedWorkInvocationContext(values.context)
      if (invocation.componentId !== 'team-collaboration') throw httpError(403, 'Task material CLI requires its collaboration work context')
    }
    let scope: Record<string, unknown> | undefined
    let materialId: unknown = values.material
    let version: number | undefined = values.version as number | undefined
    let outputPath: string | undefined = values.output as string | undefined
    if (values.input !== undefined) {
      if (typeof values.input !== 'string' || Buffer.byteLength(values.input) > 16384) {
        throw httpError(400, 'Invalid Task material CLI input: --input must be a UTF-8 JSON string under 16 KiB')
      }
      let parsed: unknown
      try { parsed = JSON.parse(values.input) } catch (syntaxError) {
        const detail = syntaxError instanceof Error ? syntaxError.message : 'malformed JSON'
        throw httpError(400, `Invalid Task material CLI input: failed to parse --input JSON (${detail}). On Windows PowerShell, pass --input-file <utf8-json-path>.`)
      }
      if (!isRecord(parsed) || Object.keys(parsed).some(key => !['contractVersion', 'action', 'scope', 'input', 'output'].includes(key))) {
        throw httpError(400, 'Invalid Task material download JSON payload')
      }
      if (parsed.contractVersion !== undefined && parsed.contractVersion !== 1) throw httpError(400, 'Invalid Task material contractVersion')
      if (parsed.action !== undefined && parsed.action !== 'task.material.download') throw httpError(400, 'Task material CLI action mismatch')
      if (parsed.scope !== undefined) {
        if (!isRecord(parsed.scope)) throw httpError(400, 'Invalid Task material scope: expected object { projectId, taskId }')
        const extraScopeKeys = Object.keys(parsed.scope).filter(key => !['projectId', 'taskId', 'nodeId'].includes(key))
        if (extraScopeKeys.length) {
          throw httpError(400, `Invalid Task material scope: unexpected field(s) ${extraScopeKeys.join(', ')} (expected { projectId, taskId })`)
        }
        if (parsed.scope.nodeId !== undefined && !isSafeText(parsed.scope.nodeId)) {
          throw httpError(400, 'Invalid Task material scope: nodeId must be a valid identifier when provided')
        }
        scope = { ...parsed.scope }
        delete scope.nodeId
      }
      if (values.material !== undefined) {
        if (parsed.input !== undefined) {
          throw httpError(400, 'Specify at most one of --material or --input.input (for standalone scope with --material, pass --project <projectId> --task <taskId> --material <materialId> [--version <n>])')
        }
      } else {
        if (!isRecord(parsed.input) || Object.keys(parsed.input).some(key => !['materialId', 'version'].includes(key))) {
          throw httpError(400, 'Invalid Task material download input object: expected { materialId, version? }')
        }
        materialId = parsed.input.materialId
        if (parsed.input.version !== undefined) {
          if (!Number.isSafeInteger(parsed.input.version) || (parsed.input.version as number) < 1) throw httpError(400, 'Invalid Task material version')
          if (version !== undefined && version !== parsed.input.version) throw httpError(400, 'Task material --version conflicts with JSON input.version')
          version = parsed.input.version as number
        }
      }
      if (parsed.output !== undefined) {
        if (typeof parsed.output !== 'string' || !parsed.output.trim() || parsed.output.includes('\0')) throw httpError(400, 'Invalid Task material output path')
        if (outputPath !== undefined && outputPath !== parsed.output) throw httpError(400, 'Task material --output conflicts with JSON output')
        outputPath = parsed.output
      }
    }
    if (values.project !== undefined) {
      if (scope?.projectId !== undefined && scope.projectId !== values.project) throw httpError(400, 'Task material --project conflicts with explicit scope')
      scope = { ...(scope ?? {}), projectId: values.project }
    }
    if (values.task !== undefined) {
      if (scope?.taskId !== undefined && scope.taskId !== values.task) throw httpError(400, 'Task material target conflicts with its explicit scope')
      scope = { ...(scope ?? {}), taskId: values.task }
    }
    if (invocation) {
      const focused = resolveWorkScope(invocation.scope, scope ?? {})
      delete focused.nodeId
      scope = focused
    }
    if (!isRecord(scope) || !isSafeText(scope.projectId) || !isSafeText(scope.taskId)) {
      throw httpError(400, 'Task material download requires scope { projectId, taskId } (use --project/--task in standalone mode or run in a bound session)')
    }
    if (!isSafeText(materialId)) throw httpError(400, 'Invalid Task material ID')
    return {
      action: 'task.material.download',
      download: {
        scope: { projectId: scope.projectId, taskId: scope.taskId },
        materialId,
        ...(version !== undefined ? { version } : {}),
        ...(outputPath !== undefined ? { outputPath } : {}),
      },
      invocation,
    }
  }
  const allowedOptionKeys = input.action === 'task.material.deliver' ? ['input', 'operation-id', 'context', 'project', 'task', 'node'] : ['input', 'operation-id', 'context', 'project', 'task']
  if (Object.keys(values).some(key => !allowedOptionKeys.includes(key))) {
    throw httpError(400, 'Invalid Task material CLI options')
  }
  const allowOmittedInput = input.action === 'task.material.list' && values.input === undefined
  if (!allowOmittedInput && (typeof values.input !== 'string' || Buffer.byteLength(values.input) > 16384)) {
    throw httpError(400, 'Invalid Task material CLI input: --input must be a UTF-8 JSON string under 16 KiB')
  }
  if (values.context !== undefined && typeof values.context !== 'string') throw httpError(400, 'Invalid Task material CLI --context')
  if (values.project !== undefined && typeof values.project !== 'string') throw httpError(400, 'Invalid Task material CLI --project')
  if (values.task !== undefined && typeof values.task !== 'string') throw httpError(400, 'Invalid Task material CLI --task')
  if (values.node !== undefined && typeof values.node !== 'string') throw httpError(400, 'Invalid Task material CLI --node')
  let parsed: unknown
  if (allowOmittedInput) {
    parsed = { input: { limit: 20 } }
  } else {
    try {
      parsed = JSON.parse(values.input as string)
    } catch (syntaxError) {
      const detail = syntaxError instanceof Error ? syntaxError.message : 'malformed JSON'
      throw httpError(400, `Invalid Task material CLI input: failed to parse --input JSON (${detail}). On Windows PowerShell, pass --input-file <utf8-json-path>.`)
    }
  }
  if (!isRecord(parsed)) throw httpError(400, 'Invalid Task material CLI input: JSON body must be an object')
  const command: Record<string, unknown> = { ...parsed }
  if (input.action === 'task.material.list') {
    if (command.input === undefined) {
      command.input = { limit: 20 }
    } else if (isRecord(command.input) && !Object.hasOwn(command.input, 'limit')) {
      command.input = { ...command.input, limit: 20 }
    }
  }
  let invocation: WorkInvocationContext | undefined
  if (values.context !== undefined) {
    invocation = checkedWorkInvocationContext(values.context)
    if (invocation.componentId !== 'team-collaboration') throw httpError(403, 'Task material CLI requires its collaboration work context')
  }
  let scopeNodeId: string | undefined
  if (command.scope !== undefined) {
    if (!isRecord(command.scope)) throw httpError(400, 'Invalid Task material scope: expected object { projectId, taskId }')
    const extraScopeKeys = Object.keys(command.scope).filter(key => !['projectId', 'taskId', 'nodeId'].includes(key))
    if (extraScopeKeys.length) {
      throw httpError(400, `Invalid Task material scope: unexpected field(s) ${extraScopeKeys.join(', ')} (expected { projectId, taskId })`)
    }
    if (command.scope.nodeId !== undefined) {
      if (!isSafeText(command.scope.nodeId)) throw httpError(400, 'Invalid Task material scope: nodeId must be a valid identifier when provided')
      scopeNodeId = command.scope.nodeId
    }
  }
  let scope: Record<string, unknown> | undefined = isRecord(command.scope) ? { ...command.scope } : undefined
  if (scope) delete scope.nodeId
  if (values.project !== undefined) {
    if (scope?.projectId !== undefined && scope.projectId !== values.project) throw httpError(400, 'Task material --project conflicts with explicit scope')
    scope = { ...(scope ?? {}), projectId: values.project }
  }
  if (values.task !== undefined) {
    if (scope?.taskId !== undefined && scope.taskId !== values.task) throw httpError(400, 'Task material target conflicts with its explicit scope')
    scope = { ...(scope ?? {}), taskId: values.task }
  }
  let focusedNodeId: unknown = scopeNodeId
  if (invocation) {
    const focused = resolveWorkScope(invocation.scope, scope ?? {})
    focusedNodeId = focused.nodeId ?? scopeNodeId
    delete focused.nodeId
    scope = focused
  }
  if (input.action === 'task.material.link' && isRecord(command.input) && command.input.nodeId === undefined && focusedNodeId !== undefined) {
    command.input = { ...command.input, nodeId: focusedNodeId }
  }
  if (scope !== undefined) command.scope = scope
  const write = !['task.material.get', 'task.material.list'].includes(input.action)
  if (write) {
    const id = values['operation-id']
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) || command.operationId !== undefined && command.operationId !== id) {
      throw httpError(400, 'Task material CLI operation identity mismatch')
    }
    command.operationId = id
  } else if (values['operation-id'] !== undefined) {
    throw httpError(400, 'Unexpected read operation identity')
  }
  if (input.action === 'task.material.upload-local' || input.action === 'task.material.deliver') {
    if (command.repositoryRoot !== undefined && (typeof command.repositoryRoot !== 'string' || !isAbsolute(command.repositoryRoot))) throw httpError(400, 'repositoryRoot must be an absolute path')
    if (command.sourceCommit !== undefined && (typeof command.sourceCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(command.sourceCommit))) throw httpError(400, 'sourceCommit must be a full Git commit')
    if ((command.sourcePath !== undefined || command.sourceCommit !== undefined) && command.repositoryRoot === undefined) throw httpError(400, 'Repository source requires repositoryRoot; omit sourcePath for temporary files')
  }
  if (input.action === 'task.material.upload-local') {
    if (Object.keys(command).some(key => !['scope', 'materialId', 'version', 'operationId', 'path', 'contentType', 'sourcePath', 'repositoryRoot', 'sourceCommit'].includes(key))) {
      throw httpError(400, 'Invalid Task material upload payload fields')
    }
    if (!isRecord(command.scope) || typeof command.scope.projectId !== 'string' || !command.scope.projectId || typeof command.scope.taskId !== 'string' || !command.scope.taskId) {
      throw httpError(400, 'Task material upload requires scope { projectId, taskId }')
    }
    return { action: 'task.material.upload-local', upload: command as unknown as TaskMaterialLocalUpload, invocation }
  }
  if (input.action === 'task.material.deliver') {
    const allowedDeliverFields = ['scope', 'materialId', 'version', 'operationId', 'path', 'contentType', 'sourcePath', 'repositoryRoot', 'sourceCommit', 'linkId', 'nodeId', 'roundId', 'resultId', 'resultVersion', 'deliverableKey', 'expectedLinkId']
    const extra = Object.keys(command).filter(key => !allowedDeliverFields.includes(key))
    if (extra.length) {
      throw httpError(400, `Invalid Task material deliver payload field(s): ${extra.join(', ')}`)
    }
    if (!isRecord(command.scope) || !isSafeText(command.scope.projectId) || !isSafeText(command.scope.taskId)) {
      throw httpError(400, 'Task material deliver requires scope { projectId, taskId }')
    }
    let nodeId = command.nodeId
    if (values.node !== undefined) {
      if (nodeId !== undefined && nodeId !== values.node) throw httpError(400, 'Task material deliver --node conflicts with JSON nodeId')
      nodeId = values.node
    }
    if (nodeId === undefined) nodeId = focusedNodeId
    if (!isSafeText(command.materialId)) throw httpError(400, 'Invalid Task material deliver field: materialId')
    if (!Number.isSafeInteger(command.version) || (command.version as number) < 1) throw httpError(400, 'Invalid Task material deliver field: version')
    if (typeof command.path !== 'string' || !isAbsolute(command.path)) throw httpError(400, 'Invalid Task material deliver field: path (absolute path required)')
    if (!isSafeText(command.contentType, 128) || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(command.contentType)) throw httpError(400, 'Invalid Task material deliver field: contentType')
    if (command.sourcePath !== undefined && (typeof command.sourcePath !== 'string' || !command.sourcePath || command.sourcePath.length > 512 || command.sourcePath.includes('\\') || command.sourcePath.startsWith('/') || /:\/\//.test(command.sourcePath) || command.sourcePath.split('/').some(segment => !segment || segment === '.' || segment === '..'))) {
      throw httpError(400, 'Invalid Task material deliver field: sourcePath')
    }
    if (!isSafeText(nodeId)) throw httpError(400, 'Invalid Task material deliver field: nodeId (pass nodeId, --node, or run in a node-bound session)')
    if (!isSafeText(command.roundId)) throw httpError(400, 'Invalid Task material deliver field: roundId')
    if (command.expectedLinkId !== undefined && !isSafeText(command.expectedLinkId)) throw httpError(400, 'Invalid Task material deliver field: expectedLinkId')
    if (command.resultId !== undefined && !isSafeText(command.resultId)) throw httpError(400, 'Invalid Task material deliver field: resultId')
    if (command.resultVersion !== undefined && command.resultVersion !== 1) throw httpError(400, 'Invalid Task material deliver field: resultVersion (must be 1)')
    if (command.resultVersion !== undefined && command.resultId === undefined) throw httpError(400, 'Invalid Task material deliver field: resultId is required when resultVersion is set')
    if (command.deliverableKey !== undefined && (typeof command.deliverableKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(command.deliverableKey))) {
      throw httpError(400, 'Invalid Task material deliver field: deliverableKey')
    }
    const linkId = command.linkId !== undefined
      ? command.linkId
      : `link-${createHash('sha256').update(JSON.stringify([command.scope.projectId, command.scope.taskId, command.materialId, command.version, command.operationId])).digest('hex').slice(0, 24)}`
    if (!isSafeText(linkId)) throw httpError(400, 'Invalid Task material deliver field: linkId')
    return {
      action: 'task.material.deliver',
      deliver: {
        scope: { projectId: command.scope.projectId, taskId: command.scope.taskId },
        materialId: command.materialId,
        version: command.version as number,
        operationId: command.operationId as string,
        path: command.path,
        contentType: command.contentType,
        ...(command.sourcePath !== undefined ? { sourcePath: command.sourcePath } : {}),
        ...(command.repositoryRoot !== undefined ? { repositoryRoot: command.repositoryRoot as string } : {}),
        ...(command.sourceCommit !== undefined ? { sourceCommit: command.sourceCommit as string } : {}),
        linkId,
        nodeId,
        roundId: command.roundId,
        ...(command.resultId !== undefined ? { resultId: command.resultId, resultVersion: 1 as const } : {}),
        ...(command.deliverableKey !== undefined ? { deliverableKey: command.deliverableKey } : {}),
        ...(command.expectedLinkId !== undefined ? { expectedLinkId: command.expectedLinkId } : {}),
      },
      invocation,
    }
  }
  if (command.contractVersion === undefined) command.contractVersion = 1
  if (command.action === undefined) command.action = input.action
  if (input.action !== command.action) throw httpError(400, 'Task material CLI action mismatch')
  const checked = checkedTaskMaterialCommand(command)
  if (input.action !== checked.action) throw httpError(400, 'Task material CLI action mismatch')
  return { action: checked.action as Exclude<TaskMaterialCommand['action'], 'task.material.prepare' | 'task.material.remove'>, command: checked, invocation }
}

export async function taskMaterialCliCall(ctx:Context,raw:unknown,forward:Forward,callPlugin:CallClientPlugin): Promise<PluginCliResult> {
  let parsed: ParsedTaskMaterialCli
  try {
    parsed = taskMaterialCliCommand(raw)
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    return { status: 'rejected', error: { code: status === 403 ? 'permission-denied' : 'invalid-input', message: error instanceof Error && error.message ? error.message : 'Invalid Task material CLI input.' } }
  }
  try {
    if (parsed.action === 'task.material.upload-local') {
      return { status: 'ok', value: await uploadTaskMaterial(ctx, parsed.upload, forward, callPlugin, parsed.invocation) }
    }
    if (parsed.action === 'task.material.download') {
      return { status: 'ok', value: await downloadTaskMaterial(ctx, parsed.download, forward, callPlugin, parsed.invocation) }
    }
    if (parsed.action === 'task.material.deliver') {
      return { status: 'ok', value: await deliverTaskMaterial(ctx, parsed.deliver, forward, callPlugin, parsed.invocation) }
    }
    return { status: 'ok', value: await forward(parsed.command, parsed.invocation) }
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    const codes: Record<number, 'invalid-input' | 'permission-denied' | 'not-found' | 'revision-conflict' | 'unsupported'> = {
      400: 'invalid-input',
      401: 'permission-denied',
      403: 'permission-denied',
      404: 'not-found',
      409: 'revision-conflict',
      422: 'invalid-input',
      501: 'unsupported',
      503: 'unsupported',
    }
    if (typeof status === 'number' && codes[status]) {
      return { status: 'rejected', error: { code: codes[status], message: error instanceof Error ? error.message : 'Task material command rejected.' } }
    }
    return { status: 'unknown', error: { code: 'result-unknown', message: error instanceof Error && error.message ? error.message : 'Task material outcome is unknown; reconcile the original operation before retrying.' } }
  }
}
