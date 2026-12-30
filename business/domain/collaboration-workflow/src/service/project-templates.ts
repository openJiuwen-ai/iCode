// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowQuery, workflowLock, tableName } from './database.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type {
  FlatWorkflowDefinition,
  FlatWorkflowNode,
  ProjectTemplateRevision,
  ProjectTemplateSummary,
  WorkflowManifest,
} from '../contract.js'
import { canonical, parseSource, sha256 } from '../shared/source.js'
import { validateSource } from '../shared/validate.js'
import { initialTaskTemplates } from './default-task-templates.js'

export const projectTemplateDdl = [
  `CREATE TABLE IF NOT EXISTS project_template_seeds (project_id text PRIMARY KEY, seeded_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS project_template_items (project_id text NOT NULL, id text NOT NULL, title text NOT NULL, category text, is_default boolean NOT NULL DEFAULT false, latest_revision integer NOT NULL DEFAULT 1, deleted_at timestamptz, updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(project_id, id))`,
  `CREATE TABLE IF NOT EXISTS project_template_revisions (project_id text NOT NULL, id text NOT NULL, revision integer NOT NULL, source text NOT NULL, manifest jsonb NOT NULL, digest text NOT NULL, published_by text NOT NULL, published_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(project_id, id, revision), FOREIGN KEY(project_id, id) REFERENCES project_template_items(project_id, id))`,
  `CREATE TABLE IF NOT EXISTS project_template_ops (project_id text NOT NULL, actor_id text NOT NULL, operation_id text NOT NULL, digest text NOT NULL, receipt jsonb NOT NULL, PRIMARY KEY(project_id, actor_id, operation_id))`,
] as const

const fail = (status: number, code: string, message: string): never => {
  throw Object.assign(new Error(`${code}: ${message}`), { status, code })
}

type Tx = PluginDatabaseTransaction

interface SeedTemplate {
  id: string
  title: string
  category: string
  isDefault: boolean
  source: string
  manifest: WorkflowManifest
  digest: string
}

function buildSeedTemplates(): SeedTemplate[] {
  return initialTaskTemplates.map(item => {
    const cleanId = item.manifest.id.startsWith('builtin.task.')
      ? item.manifest.id.slice('builtin.task.'.length)
      : item.manifest.id
    const standardMap = new Map(item.manifest.standards.map(s => [`${s.id}@${s.version}`, s]))
    const flatNodes: FlatWorkflowNode[] = item.manifest.nodes.map(node => {
      const std = standardMap.get(`${node.standard.id}@${node.standard.version}`)!
      const extraGuidance = typeof node.configuration?.taskGuidance === 'string' && node.configuration.taskGuidance.trim()
        ? [node.configuration.taskGuidance]
        : []
      return {
        id: node.id,
        title: node.title,
        ...(std.nodeType ? { nodeType: std.nodeType } : {}),
        purpose: std.purpose,
        join: node.join,
        roles: std.roles,
        ...(Object.keys(std.inputs).length ? { inputs: std.inputs } : {}),
        ...(Object.keys(std.outputs).length ? { outputs: std.outputs } : {}),
        ...(std.deliverables?.length ? { deliverables: std.deliverables } : {}),
        guidance: [...extraGuidance, ...std.guidance],
        completion: std.completion,
        ...(std.confirmation.length ? { confirmation: std.confirmation } : {}),
        display: std.display,
      }
    })
    const flatDef: FlatWorkflowDefinition = {
      id: cleanId,
      title: item.manifest.title,
      category: item.typeKey,
      nodes: flatNodes,
      edges: item.manifest.edges,
    }
    const source = `${JSON.stringify(flatDef, null, 2)}\n`
    const validated = validateSource(source)
    if (!validated.valid) {
      throw new Error(`Invalid seed template ${cleanId}: ${JSON.stringify(validated.diagnostics)}`)
    }
    return {
      id: cleanId,
      title: validated.manifest.title,
      category: item.typeKey,
      isDefault: cleanId === 'feature',
      source,
      manifest: validated.manifest,
      digest: validated.manifest.manifestSha256,
    }
  })
}

const seedTemplates: SeedTemplate[] = buildSeedTemplates()

interface ItemRow {
  project_id: string
  id: string
  title: string
  category: string | null
  is_default: boolean
  latest_revision: number
  digest?: string
  manifest?: WorkflowManifest
  deleted_at: string | Date | null
  updated_by: string
  updated_at: string | Date
}

interface RevisionRow {
  project_id: string
  id: string
  revision: number
  source: string
  manifest: WorkflowManifest
  digest: string
  published_by: string
  published_at: string | Date
}

const toIso = (value: string | Date): string => value instanceof Date ? value.toISOString() : new Date(value).toISOString()

function toSummary(row: ItemRow): ProjectTemplateSummary {
  return {
    projectId: row.project_id,
    id: row.id,
    title: row.title,
    ...(row.category ? { category: row.category } : {}),
    isDefault: row.is_default,
    latestRevision: row.latest_revision,
    manifestSha256: row.digest!,
    ...(row.manifest ? {
      flow: {
        nodes: row.manifest.nodes.map(node => ({ id: node.id, title: node.title })),
        edges: row.manifest.edges.map(edge => ({
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
          ...(edge.label ? { label: edge.label } : {}),
        })),
      },
    } : {}),
    deletedAt: row.deleted_at ? toIso(row.deleted_at) : null,
    updatedBy: row.updated_by,
    updatedAt: toIso(row.updated_at),
  }
}

export async function ensureProjectSeeded(database: PluginDatabase, projectId: string, actorId: string): Promise<void> {
  const existing = await workflowQuery<{ seeded_at: string | Date }>(database, `SELECT seeded_at FROM ${tableName(database,'project_template_seeds')} WHERE project_id = $1`,
    [projectId],
  )
  if (existing.rows.length > 0) return

  await database.transaction(async (tx: Tx) => {
    await workflowLock(tx, JSON.stringify(['project-template-seed', projectId]))
    const check = await workflowQuery<{ seeded_at: string | Date }>(tx, `SELECT seeded_at FROM ${tableName(tx,'project_template_seeds')} WHERE project_id = $1`,
      [projectId],
    )
    if (check.rows.length > 0) return

    const now = new Date().toISOString()
    await workflowQuery(tx, `INSERT INTO ${tableName(tx,'project_template_seeds')} (project_id, seeded_at) VALUES ($1, $2)`, [projectId, now])
    for (const seed of seedTemplates) {
      await workflowQuery(tx, `INSERT INTO ${tableName(tx,'project_template_items')} (project_id, id, title, category, is_default, latest_revision, deleted_at, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, 1, NULL, $6, $7)
         ${tx.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE id=id' : 'ON CONFLICT (project_id, id) DO NOTHING'}`,
        [projectId, seed.id, seed.title, seed.category, seed.isDefault, actorId, now],
      )
      await workflowQuery(tx, `INSERT INTO ${tableName(tx,'project_template_revisions')} (project_id, id, revision, source, manifest, digest, published_by, published_at)
         VALUES ($1, $2, 1, $3, $4, $5, $6, $7)
         ${tx.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE id=id' : 'ON CONFLICT (project_id, id, revision) DO NOTHING'}`,
        [projectId, seed.id, seed.source, JSON.stringify(seed.manifest), seed.digest, actorId, now],
      )
    }
  })
}

export class ProjectTemplateStore {
  constructor(private readonly database: PluginDatabase) {}

  async list(
    projectId: string,
    actorId: string,
    options: { includeDeleted?: boolean; query?: string } = {},
  ): Promise<{ contractVersion: 1; projectId: string; templates: ProjectTemplateSummary[] }> {
    await ensureProjectSeeded(this.database, projectId, actorId)
    const whereDeleted = options.includeDeleted ? '' : ' AND i.deleted_at IS NULL'
    const rows = (await workflowQuery<ItemRow>(this.database, `SELECT i.project_id, i.id, i.title, i.category, i.is_default, i.latest_revision, i.deleted_at, i.updated_by, i.updated_at,
              r.digest, r.manifest
       FROM ${tableName(this.database,'project_template_items')} i
       LEFT JOIN ${tableName(this.database,'project_template_revisions')} r ON r.project_id = i.project_id AND r.id = i.id AND r.revision = (SELECT MAX(r2.revision) FROM ${tableName(this.database,'project_template_revisions')} r2 WHERE r2.project_id = i.project_id AND r2.id = i.id)
       WHERE i.project_id = $1${whereDeleted}
       ORDER BY i.is_default DESC, i.id ASC LIMIT 1001`,
      [projectId],
    )).rows

    if (rows.length > 1000) return fail(422, 'CAPACITY_EXCEEDED', 'project template directory exceeds 1000 entries')
    if (rows.some(row => !row.digest || !row.manifest)) throw new Error('project template revision missing')
    const needle = options.query?.trim().toLowerCase()
    const filtered = needle
      ? rows.filter(r =>
          r.id.toLowerCase().includes(needle)
          || r.title.toLowerCase().includes(needle)
          || (r.category ?? '').toLowerCase().includes(needle),
        )
      : rows

    return {
      contractVersion: 1,
      projectId,
      templates: filtered.map(toSummary),
    }
  }

  async read(
    projectId: string,
    actorId: string,
    templateId: string,
    revision?: number,
  ): Promise<ProjectTemplateRevision> {
    await ensureProjectSeeded(this.database, projectId, actorId)
    const item = (await workflowQuery<ItemRow>(this.database, `SELECT project_id, id, title, category, is_default, latest_revision, deleted_at, updated_by, updated_at
       FROM ${tableName(this.database,'project_template_items')}
       WHERE project_id = $1 AND id = $2`,
      [projectId, templateId],
    )).rows[0]
    if (!item) return fail(404, 'NOT_FOUND', 'project template not found')

    const rev = revision !== undefined
      ? (await workflowQuery<RevisionRow>(this.database, `SELECT project_id, id, revision, source, manifest, digest, published_by, published_at
           FROM ${tableName(this.database,'project_template_revisions')}
           WHERE project_id = $1 AND id = $2 AND revision = $3`,
          [projectId, templateId, revision],
        )).rows[0]
      : (await workflowQuery<RevisionRow>(this.database, `SELECT project_id, id, revision, source, manifest, digest, published_by, published_at
           FROM ${tableName(this.database,'project_template_revisions')}
           WHERE project_id = $1 AND id = $2
           ORDER BY revision DESC
           LIMIT 1`,
          [projectId, templateId],
        )).rows[0]

    if (!rev) return fail(404, 'NOT_FOUND', 'project template revision not found')

    return {
      contractVersion: 1,
      projectId: item.project_id,
      id: item.id,
      title: rev.manifest.title,
      ...(item.category ? { category: item.category } : {}),
      isDefault: item.is_default,
      revision: rev.revision,
      deletedAt: item.deleted_at ? toIso(item.deleted_at) : null,
      source: rev.source,
      manifest: rev.manifest,
      digest: rev.digest,
      publishedBy: rev.published_by,
      publishedAt: toIso(rev.published_at),
    }
  }

  async publish(
    projectId: string,
    actorId: string,
    input: {
      source: string
      expectedRevision?: number
      operationId?: string
      setDefault?: boolean
      category?: string
    },
  ): Promise<ProjectTemplateRevision> {
    const validation = validateSource(input.source)
    if (!validation.valid) {
      return fail(400, 'INVALID_DEFINITION', JSON.stringify(validation.diagnostics))
    }
    const manifest = validation.manifest
    const templateId = manifest.id
    const parsedRaw = parseSource(input.source).definition as unknown as Record<string, unknown> | undefined
    const sourceCategory = typeof parsedRaw?.category === 'string' && parsedRaw.category.trim() ? parsedRaw.category : undefined

    await ensureProjectSeeded(this.database, projectId, actorId)

    const opDigest = input.operationId
      ? sha256(canonical({
          projectId,
          templateId,
          source: input.source,
          expectedRevision: input.expectedRevision ?? null,
          setDefault: input.setDefault ?? false,
          category: input.category ?? null,
        }))
      : undefined

    return this.database.transaction(async (tx: Tx) => {
      await workflowLock(tx, JSON.stringify(['project-template-write', projectId]))
      if (input.operationId && opDigest) {
        const prior = (await workflowQuery<{ digest: string; receipt: ProjectTemplateRevision }>(tx, `SELECT digest, receipt FROM ${tableName(tx,'project_template_ops')} WHERE project_id = $1 AND actor_id = $2 AND operation_id = $3`,
          [projectId, actorId, input.operationId],
        )).rows[0]
        if (prior) {
          if (prior.digest !== opDigest) {
            return fail(409, 'OPERATION_CONFLICT', 'operation ID was used for another request')
          }
          return prior.receipt
        }
      }

      const existing = (await workflowQuery<ItemRow>(tx, `SELECT project_id, id, title, category, is_default, latest_revision, deleted_at, updated_by, updated_at
         FROM ${tableName(tx,'project_template_items')}
         WHERE project_id = $1 AND id = $2
         ${tx.dialect === 'sqlite' ? '' : 'FOR UPDATE'}`,
        [projectId, templateId],
      )).rows[0]

      if (input.expectedRevision !== undefined) {
        const currentRevision = existing ? existing.latest_revision : 0
        if (currentRevision !== input.expectedRevision) {
          return fail(409, 'REVISION_CONFLICT', 'project template revision changed')
        }
      }

      const nextRevision = existing ? existing.latest_revision + 1 : 1
      const finalCategory = input.category ?? sourceCategory ?? existing?.category ?? manifest.taskTypes[0] ?? null

      if (input.setDefault === true) {
        await workflowQuery(tx, `UPDATE ${tableName(tx,'project_template_items')} SET is_default = false WHERE project_id = $1 AND is_default = true AND id <> $2`,
          [projectId, templateId],
        )
      }

      const isDefault = input.setDefault === true
        ? true
        : (existing ? (existing.deleted_at ? false : existing.is_default) : false)
      const now = new Date().toISOString()

      if (existing) {
        await workflowQuery(tx, `UPDATE ${tableName(tx,'project_template_items')}
           SET title = $3, category = $4, is_default = $5, latest_revision = $6, deleted_at = NULL, updated_by = $7, updated_at = $8
           WHERE project_id = $1 AND id = $2`,
          [projectId, templateId, manifest.title, finalCategory, isDefault, nextRevision, actorId, now],
        )
      } else {
        await workflowQuery(tx, `INSERT INTO ${tableName(tx,'project_template_items')} (project_id, id, title, category, is_default, latest_revision, deleted_at, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8)`,
          [projectId, templateId, manifest.title, finalCategory, isDefault, nextRevision, actorId, now],
        )
      }

      await workflowQuery(tx, `INSERT INTO ${tableName(tx,'project_template_revisions')} (project_id, id, revision, source, manifest, digest, published_by, published_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [projectId, templateId, nextRevision, input.source, JSON.stringify(manifest), manifest.manifestSha256, actorId, now],
      )

      const receipt: ProjectTemplateRevision = {
        contractVersion: 1,
        projectId,
        id: templateId,
        title: manifest.title,
        ...(finalCategory ? { category: finalCategory } : {}),
        isDefault,
        revision: nextRevision,
        deletedAt: null,
        source: input.source,
        manifest,
        digest: manifest.manifestSha256,
        publishedBy: actorId,
        publishedAt: now,
      }

      if (input.operationId && opDigest) {
        await workflowQuery(tx, `INSERT INTO ${tableName(tx,'project_template_ops')} (project_id, actor_id, operation_id, digest, receipt)
           VALUES ($1, $2, $3, $4, $5)`,
          [projectId, actorId, input.operationId, opDigest, JSON.stringify(receipt)],
        )
      }

      return receipt
    })
  }

  private async mutation<T>(projectId:string,actorId:string,operationId:string|undefined,request:unknown,body:(tx:Tx)=>Promise<T>):Promise<T> {
    return this.database.transaction(async tx=>{
      await workflowLock(tx, JSON.stringify(['project-template-write',projectId]))
      const digest=sha256(canonical(request))
      if(operationId){
        const prior=(await workflowQuery<{digest:string;receipt:T}>(tx, `SELECT digest,receipt FROM ${tableName(tx,'project_template_ops')} WHERE project_id=$1 AND actor_id=$2 AND operation_id=$3`,[projectId,actorId,operationId])).rows[0]
        if(prior){if(prior.digest!==digest)return fail(409,'OPERATION_CONFLICT','operation ID was used for another request');return prior.receipt}
      }
      const receipt=await body(tx)
      if(operationId)await workflowQuery(tx, `INSERT INTO ${tableName(tx,'project_template_ops')}(project_id,actor_id,operation_id,digest,receipt) VALUES($1,$2,$3,$4,$5)`,[projectId,actorId,operationId,digest,JSON.stringify(receipt)])
      return receipt
    })
  }

  async softDelete(
    projectId: string,
    actorId: string,
    input: { templateId: string; expectedRevision?: number; clearDefault?: boolean; operationId?: string },
  ): Promise<ProjectTemplateSummary> {
    await ensureProjectSeeded(this.database, projectId, actorId)

    return this.mutation(projectId,actorId,input.operationId,{action:'delete',templateId:input.templateId,expectedRevision:input.expectedRevision ?? null,clearDefault:input.clearDefault ?? false},async tx => {

      const existing = (await workflowQuery<ItemRow>(tx, `SELECT project_id, id, title, category, is_default, latest_revision, deleted_at, updated_by, updated_at
         FROM ${tableName(tx,'project_template_items')}
         WHERE project_id = $1 AND id = $2
         ${tx.dialect === 'sqlite' ? '' : 'FOR UPDATE'}`,
        [projectId, input.templateId],
      )).rows[0]

      if (!existing || existing.deleted_at !== null) {
        return fail(404, 'NOT_FOUND', 'active project template not found')
      }

      if (input.expectedRevision !== undefined && existing.latest_revision !== input.expectedRevision) {
        return fail(409, 'REVISION_CONFLICT', 'project template revision changed')
      }

      if (existing.is_default && !input.clearDefault) {
        return fail(409, 'DEFAULT_TEMPLATE_PROTECTED', 'cannot delete the current default template without switching default or passing clearDefault')
      }

      const nextRevision = existing.latest_revision + 1
      const now = new Date().toISOString()

      await workflowQuery(tx, `UPDATE ${tableName(tx,'project_template_items')}
         SET deleted_at = $3, is_default = false, latest_revision = $4, updated_by = $5, updated_at = $3
         WHERE project_id = $1 AND id = $2`,
        [projectId, input.templateId, now, nextRevision, actorId],
      )

      return {
        projectId,
        id: existing.id,
        title: existing.title,
        ...(existing.category ? { category: existing.category } : {}),
        isDefault: false,
        latestRevision: nextRevision,
        deletedAt: now,
        updatedBy: actorId,
        updatedAt: now,
      }
    })
  }

  async setDefault(
    projectId: string,
    actorId: string,
    templateId: string,
    operationId?: string,
  ): Promise<ProjectTemplateSummary> {
    await ensureProjectSeeded(this.database, projectId, actorId)

    return this.mutation(projectId,actorId,operationId,{action:'set-default',templateId},async tx => {

      const existing = (await workflowQuery<ItemRow>(tx, `SELECT project_id, id, title, category, is_default, latest_revision, deleted_at, updated_by, updated_at
         FROM ${tableName(tx,'project_template_items')}
         WHERE project_id = $1 AND id = $2
         ${tx.dialect === 'sqlite' ? '' : 'FOR UPDATE'}`,
        [projectId, templateId],
      )).rows[0]

      if (!existing || existing.deleted_at !== null) {
        return fail(404, 'NOT_FOUND', 'active project template not found')
      }

      const now = new Date().toISOString()
      await workflowQuery(tx, `UPDATE ${tableName(tx,'project_template_items')}
         SET is_default = (id = $2),
             updated_by = CASE WHEN id = $2 THEN $3 ELSE updated_by END,
             updated_at = CASE WHEN id = $2 THEN $4 ELSE updated_at END
         WHERE project_id = $1 AND (is_default = true OR id = $2)`,
        [projectId, templateId, actorId, now],
      )

      return {
        projectId,
        id: existing.id,
        title: existing.title,
        ...(existing.category ? { category: existing.category } : {}),
        isDefault: true,
        latestRevision: existing.latest_revision,
        deletedAt: null,
        updatedBy: actorId,
        updatedAt: now,
      }
    })
  }
}
