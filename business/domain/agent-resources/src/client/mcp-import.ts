// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { configurationResourceStore, ConfigurationCommitError, ConfigurationCommitUncertainError, isAcquiredResource, checkedStoredDefinition, validateConfigurationCatalog } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { portableMcpPath } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-path'
import { mcpArchiveMaximumBytes } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution'
import { readSkillFile } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { readMcpZip } from './mcp-archive.js'
import { parseMcpImport, suggestMcpForm, publicValues } from './mcp-import-parser.js'
import { assertEditRevision } from './resource-policy.js'
import type { McpImportForm, McpImportPreview } from '../shared/mcp-import-contract.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const ownerKey = (identity: ClientRequestIdentity) => JSON.stringify([identity.serviceBindingId, identity.subject])
export function mcpImporter(dataDir: string) {
  const root = join(dataDir, 'mcp-imports'), catalog = configurationResourceStore(dataDir), content = mcpContentStore(dataDir, acquireFileLock)
  const path = (id: string, suffix: string) => { if (!uuid.test(id)) throw new Error('无效导入凭证'); return join(root, id + suffix) }
  async function atomic(path: string, value: unknown) {
    const staged = path + '.part-' + randomUUID()
    try { await writeFile(staged, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true }); await rename(staged, path) } finally { await rm(staged, { force: true }) }
  }
  async function uploadPaths(token: string) {
    const directory = path(token, '')
    try {
      const stat = await lstat(directory)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('导入暂存目录被替换')
      if ((await readdir(directory)).some(name => !['meta.json', 'payload.upload'].includes(name))) throw new Error('导入目录出现未登记文件，已保留现场')
      return { directory, metadata: join(directory, 'meta.json'), payload: join(directory, 'payload.upload') }
    } catch (error) { if (!absent(error)) throw error }
    return { directory: undefined, metadata: path(token, '.json'), payload: path(token, '.upload') }
  }
  async function clearUploadStage(directory: string) {
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('上传暂存归属损坏')
    const names = await readdir(directory)
    if (names.some(file => !['payload.upload', 'meta.json'].includes(file))) throw new Error('上传暂存出现未登记文件，已保留现场')
    for (const file of names) { const info = await lstat(join(directory, file)); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('上传暂存路径被替换，已保留现场') }
    for (const file of ['payload.upload', 'meta.json']) if (names.includes(file)) await rm(join(directory, file))
    await rmdir(directory)
  }
  async function clearUploadStages() {
    for (const name of await readdir(root)) if (name.startsWith('.upload-part-') && uuid.test(name.slice('.upload-part-'.length))) await clearUploadStage(join(root, name))
  }
  async function session(token: string, identity: ClientRequestIdentity) {
    const paths = await uploadPaths(token), info = await lstat(paths.metadata)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error('导入凭证损坏')
    const value = JSON.parse(await readFile(paths.metadata, 'utf8')) as { owner: string; fileName: string; sha256: string; createdAt: number }
    if (value.owner !== ownerKey(identity)) throw new Error('此导入属于其他账号或服务连接，请重新上传')
    if (!Number.isFinite(value.createdAt) || Date.now() - value.createdAt > 24 * 3600_000) throw new Error('导入凭证已过期，请重新上传')
    const { bytes } = await readSkillFile(paths.payload, mcpArchiveMaximumBytes)
    if (hash(bytes) !== value.sha256) throw new Error('上传暂存内容已变化，请重新上传')
    const files = /\.(?:mcpb|zip)$/i.test(value.fileName) ? readMcpZip(bytes) : [{ path: value.fileName, content: bytes.toString('base64'), sha256: value.sha256 }]
    return { ...value, files }
  }
  function checkedForm(value: McpImportForm): McpImportForm {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !['auto', 'http', 'npm', 'pypi', 'mcpb', 'bundle'].includes(value.type)
      || Object.keys(value).some(key => !['type', 'name', 'description', 'config', 'serverName', 'url', 'packageName', 'packageVersion', 'runtime', 'entry', 'platform', 'arch', 'platforms', 'runtimeVersion', 'upstreamVersion', 'args', 'env', 'headers'].includes(key))
      || typeof value.name !== 'string' || JSON.stringify(value).length > 1024 * 1024) throw new Error('无效 MCP 导入表单')
    return value
  }
  async function preview(token: string | undefined, input: McpImportForm, identity: ClientRequestIdentity, localId?: string, expectedResourceRevision?: string) {
    checkedForm(input)
    const current = await catalog.read(), existing = localId ? current.resources.find(resource => resource.id === localId) : undefined
    if (localId && (!existing || existing.provenance || existing.payload.kind !== 'mcp' || await isAcquiredResource(dataDir, localId))) throw new Error('仅支持编辑本地 MCP；已获取的资源请先另存副本')
    if (existing) assertEditRevision(existing, expectedResourceRevision)
    if (existing && input.name !== existing.name) throw new Error('MCP 名称用于原生配置标识，编辑时不能改名；请创建新资源')
    const old = existing?.payload.kind === 'mcp' && existing.payload.distribution?.type === 'bundle' ? existing.payload.distribution : undefined
    const source = token ? await session(token, identity) : old && existing && ['auto', 'mcpb', 'bundle'].includes(input.type)
      ? { files: await content.readOriginal(existing), fileName: old.format === 'file' ? old.entry : 'program.' + old.format } : { files: [], fileName: '' }
    const parsed = parseMcpImport(source.files, source.fileName, input)
    const payload = parsed.bundle.definition.payload
    const digest = payload.kind === 'mcp' && payload.distribution?.type === 'bundle' ? payload.distribution.digest : undefined
    const sameProgram = !!digest && old?.digest === digest && !!existing?.mcpProgram
    if (digest && !token && !sameProgram) throw new Error('程序文件清单已变化，请重新上传对应的程序包')
    const sameName = !existing && current.resources.some(card => card.category === 'mcp' && card.name === parsed.bundle.definition.name)
    const duplicate = !existing && digest && current.resources.find(card => card.mcpProgram && card.payload.kind === 'mcp' &&
      card.payload.distribution?.type === 'bundle' && card.payload.distribution.digest === digest)
    const notice = old && !digest ? '保存后将清理当前程序原件，已安装的运行目录会保留。'
      : sameProgram && token ? '将用本次上传的文件替换原件，现有运行目录将继续使用。'
      : old && token ? '将替换程序原件。下次应用或同步时使用新运行目录，旧目录及其中的数据会保留。'
      : duplicate ? `${sameName ? '本机已有同名 MCP，' : ''}程序文件与本机的「${duplicate.name}」一致，创建后将独立保存。`
      : sameName ? '本机已有同名 MCP，创建后将保留两份独立资源。' : undefined
    const bytes = parsed.bundle.files.reduce((total, file) => total + Buffer.byteLength(file.content, 'base64'), 0)
    const view: McpImportPreview = { contractVersion: 1, ...(localId ? { localId } : {}), ...(token ? { token } : {}), form: parsed.form, definition: parsed.bundle.definition, format: parsed.format, requirements: parsed.requirements,
      fileCount: parsed.bundle.files.length, bytes, additionalBytes: token ? bytes : 0, filePaths: parsed.bundle.files.map(file => file.path), ...(notice ? { notice } : {}),
      reviewedHash: hash(JSON.stringify([ownerKey(identity), token, localId, current.revision, parsed.bundle])), catalogRevision: current.revision }
    return { view, bundle: parsed.bundle }
  }
  async function discardBytesUnlocked(token: string) {
    const paths = await uploadPaths(token), staged = join(root, '.upload-part-' + token)
    if (paths.directory) await rename(paths.directory, staged)
    else {
      try { await lstat(staged) } catch (error) {
        if (!absent(error)) throw error
        await rm(paths.payload, { force: true })
        await rm(paths.metadata, { force: true })
        return
      }
    }
    await clearUploadStage(staged)
  }
  async function discardBytes(token: string) {
    const release = await acquireFileLock(join(root, 'uploads.lock'), { waitMs: 8000 })
    try { await discardBytesUnlocked(token) } finally { await release() }
  }
  async function status(operationId: string, identity: ClientRequestIdentity) {
    const file = path(operationId, '.operation.json')
    let value: { version: number; owner: string; resourceId: string; originalId?: string; hash: string; expectedRevision: string | null; previousResourceRevision?: string; token?: string; phase?: 'failed' | 'completed'; message?: string; resourceRevision: string; resource: SharedConfigurationResource }
    try { const { bytes } = await readSkillFile(file, 1024 * 1024); value = JSON.parse(bytes.toString('utf8')) } catch (error) { if (absent(error)) return { state: 'not-started' as const }; throw error }
    if (!value || Object.keys(value).some(key => !['version', 'owner', 'resourceId', 'originalId', 'hash', 'expectedRevision', 'previousResourceRevision', 'token', 'phase', 'message', 'resourceRevision', 'resource'].includes(key)) || value.version !== 1 || value.owner !== ownerKey(identity) || !uuid.test(value.resourceId)
      || value.originalId !== undefined && (!uuid.test(value.originalId) || !value.token || value.phase === 'completed' && value.resource?.mcpProgram?.originalId !== value.originalId)
      || !/^[a-f0-9]{64}$/.test(value.hash) || !/^[a-f0-9]{64}$/.test(value.resourceRevision) || value.expectedRevision !== null && !/^[a-f0-9]{64}$/.test(value.expectedRevision)
      || value.token !== undefined && !uuid.test(value.token) || value.phase !== undefined && !['failed', 'completed'].includes(value.phase)
      || value.message !== undefined && (typeof value.message !== 'string' || value.message.length > 4096)
      || value.previousResourceRevision !== undefined && !/^[a-f0-9]{64}$/.test(value.previousResourceRevision)
      || value.resource?.id !== value.resourceId || value.resource?.revision !== value.resourceRevision || value.resource?.payload.kind !== 'mcp') throw new Error('导入操作记录不合法或不属于当前账号')
    if (value.resource.mcpProgram !== undefined || value.phase === 'completed') {
      validateConfigurationCatalog({ version: 3, resources: [value.resource], applications: [] }, 3)
    } else {
      const definition = Object.fromEntries(Object.entries(value.resource).filter(([key]) => key !== 'id' && key !== 'revision'))
      checkedStoredDefinition(definition)
      if (value.resource.revision !== hash(JSON.stringify(definition))) throw new Error('导入操作记录的资源版本损坏')
    }
    const current = await catalog.read(), resource = current.resources.find(resource => resource.id === value.resourceId)
    const matched = resource?.revision === value.resourceRevision && (!value.originalId || resource.mcpProgram?.originalId === value.originalId)
    const completed = value.phase === 'completed' || value.phase !== 'failed' && matched
    const warnings: string[] = value.phase === 'completed' && value.message ? [value.message] : []
    if (completed && value.token) try { await discardBytes(value.token) } catch (error) { warnings.push('资源卡片已保存，但上传暂存收尾待处理：' + (error instanceof Error ? error.message : String(error))) }
    return completed ? { state: 'completed' as const, resource: !value.phase && resource ? resource : value.resource, warnings } : value.phase === 'failed' ? { state: 'failed' as const, message: value.message ?? '导入未写入，请重新预览', warnings } : { state: 'unconfirmed' as const, message: '导入操作已接收，但保存结果尚未确认；请刷新核对，勿重复创建' }
  }
  return {
    async upload(filePath: string, fileName: string, identity: ClientRequestIdentity) {
      if (!portableMcpPath(fileName) || fileName.includes('/')) throw new Error('文件名不能包含目录')
      const { bytes } = await readSkillFile(filePath, mcpArchiveMaximumBytes)
      if (!bytes.length) throw new Error('文件为空')
      const files = /\.(?:mcpb|zip)$/i.test(fileName) ? readMcpZip(bytes) : [{ path: fileName, content: bytes.toString('base64'), sha256: hash(bytes) }]
      await mkdir(root, { recursive: true, mode: 0o700 })
      const release = await acquireFileLock(join(root, 'uploads.lock'), { waitMs: 8000 })
      let token: string
      try {
        await clearUploadStages()
        for (const name of await readdir(root)) if (/^[a-f0-9-]{36}(?:\.json)?$/.test(name)) {
          const paths = await uploadPaths(name.replace(/\.json$/, '')), info = await lstat(paths.metadata)
          if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error('导入暂存记录损坏')
          const value = JSON.parse(await readFile(paths.metadata, 'utf8'))
          if (!Number.isFinite(value.createdAt)) throw new Error('导入暂存记录时间无效')
          if (Date.now() - value.createdAt > 24 * 3600_000) await discardBytesUnlocked(name.replace(/\.json$/, ''))
        }
        let total = 0
        for (const name of await readdir(root)) {
          if (name.endsWith('.upload')) total += (await lstat(join(root, name))).size
          else if (uuid.test(name)) total += (await lstat((await uploadPaths(name)).payload)).size
        }
        if (total + bytes.length > 3 * mcpArchiveMaximumBytes) throw new Error('导入暂存已满，请先完成或取消已有导入')
        token = randomUUID()
        const staged = join(root, '.upload-part-' + token)
        await mkdir(staged, { mode: 0o700 })
        try {
          await writeFile(join(staged, 'payload.upload'), bytes, { flag: 'wx', mode: 0o600, flush: true })
          await writeFile(join(staged, 'meta.json'), JSON.stringify({ owner: ownerKey(identity), fileName, sha256: hash(bytes), createdAt: Date.now() }), { flag: 'wx', mode: 0o600, flush: true })
          await rename(staged, path(token, ''))
        } finally { await rm(staged, { recursive: true, force: true }) }
      } finally { await release() }
      let form: McpImportForm = { type: 'auto', name: '' }, issue: string | undefined
      try { form = suggestMcpForm(files, fileName, form) } catch (error) { issue = error instanceof Error ? error.message : String(error) }
      delete form.config
      if (form.env) form.env = publicValues(form.env)
      if (form.headers) form.headers = publicValues(form.headers)
      return { contractVersion: 1, token, form, entries: files.filter(file => /\.(?:js|mjs|cjs|py|exe)$/.test(file.path)).map(file => file.path).slice(0, 500), ...(issue ? { issue } : {}) }
    },
    async preview(token: string | undefined, form: McpImportForm, identity: ClientRequestIdentity, localId?: string, expectedResourceRevision?: string) { return (await preview(token, form, identity, localId, expectedResourceRevision)).view },
    async status(operationId: string, identity: ClientRequestIdentity) { await mkdir(root, { recursive: true, mode: 0o700 }); const release = await acquireFileLock(join(root, 'confirm.lock'), { waitMs: 8000 }); try { return await status(operationId, identity) } finally { await release() } },
    async confirm(token: string | undefined, form: McpImportForm, reviewedHash: string, expectedRevision: string | null, operationId: string, identity: ClientRequestIdentity, localId?: string, beforeCommit?: (needsDistribution: boolean) => Promise<void>) {
      await mkdir(root, { recursive: true, mode: 0o700 })
      const release = await acquireFileLock(join(root, 'confirm.lock'), { waitMs: 8000 })
      try {
        const requestHash = hash(JSON.stringify([token, form, reviewedHash, expectedRevision, localId ?? null]))
        const prior = await status(operationId, identity)
        if (prior.state !== 'not-started') {
          const { bytes } = await readSkillFile(path(operationId, '.operation.json'), 1024 * 1024)
          const operation = JSON.parse(bytes.toString('utf8'))
          if (operation.hash !== requestHash) throw new Error('同一导入操作标识不能用于不同内容')
          return prior
        }
        const parsed = await preview(token, form, identity, localId)
        if (parsed.view.reviewedHash !== reviewedHash || parsed.view.catalogRevision !== expectedRevision) throw new Error('确认后的内容或资源目录已变化，请重新预览')
        const distribution = parsed.bundle.definition.payload.kind === 'mcp' ? parsed.bundle.definition.payload.distribution : undefined
        await beforeCommit?.(!!distribution)
        const resourceId = localId ?? randomUUID()
        const resourceRevision = hash(JSON.stringify(parsed.bundle.definition))
        if (parsed.bundle.definition.payload.kind !== 'mcp') throw new Error('导入结果必须为 MCP')
        const snapshot: SharedConfigurationResource = { ...parsed.bundle.definition, payload: parsed.bundle.definition.payload, id: resourceId, revision: resourceRevision }
        const originalId = token && distribution?.type === 'bundle' ? randomUUID() : undefined
        const record = { resourceRevision, resource: snapshot, version: 1, owner: ownerKey(identity), resourceId, originalId, hash: requestHash, expectedRevision, ...(token ? { token } : {}) }
        let started = false, saved = false
        try {
          await atomic(path(operationId, '.operation.json'), record); started = true
          const next = await catalog.save(parsed.bundle.definition, expectedRevision, resourceId, undefined, {
            ...(!localId ? { create: true as const } : {}), ...(originalId ? { originalId, mcpFiles: parsed.bundle.files } : {}),
          })
          saved = true
          await atomic(path(operationId, '.operation.json'), { ...record, resource: next.resources.find(item => item.id === resourceId), phase: 'completed' })
        } catch (error) {
          if (!started) throw error
          if (!saved && !(error instanceof ConfigurationCommitError) && !(error instanceof ConfigurationCommitUncertainError)) {
            await atomic(path(operationId, '.operation.json'), { ...record, phase: 'failed', message: error instanceof Error ? error.message : String(error) })
          } else {
            if (error instanceof ConfigurationCommitError) {
              const message = ('MCP 已保存，旧原件清理或提交回执未完成。' + String(error.cause)).slice(0, 4096)
              await atomic(path(operationId, '.operation.json'), { ...record, resource: error.catalog.resources.find(item => item.id === resourceId), phase: 'completed', message })
            }
            const result = await status(operationId, identity)
            if (result.state !== 'completed') throw error
            return result
          }
        }
        return status(operationId, identity)
      } finally { await release() }
    },
    async discard(token: string, identity: ClientRequestIdentity) {
      const release = await acquireFileLock(join(root, 'uploads.lock'), { waitMs: 8000 })
      try {
        const paths = await uploadPaths(token)
        let metadata: Buffer
        try { metadata = (await readSkillFile(paths.metadata, 4096)).bytes }
        catch (error) {
          if (!absent(error)) throw error
          try { await lstat(paths.payload) } catch (rawError) { if (absent(rawError)) return { discarded: true }; throw rawError }
          throw new Error('上传暂存归属记录缺失，文件已保留')
        }
        if (JSON.parse(metadata.toString('utf8')).owner !== ownerKey(identity)) throw new Error('此导入属于其他账号或服务连接')
        await discardBytesUnlocked(token)
        return { discarded: true }
      } finally { await release() }
    },
  }
}
