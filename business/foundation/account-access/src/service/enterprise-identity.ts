// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { store } from './store.js'
import { createHash } from 'node:crypto'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { checkedEnterpriseCommand, checkedEnterpriseIdentity, type EnterpriseIdentityConfig, type EnterpriseIdentityState, type OAuthLoginConfig, type EmployeeCandidate } from '../contract.js'
import { EnterprisePersonClient } from './enterprise-person.js'

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
export const enterpriseDdl = [
  `CREATE TABLE IF NOT EXISTS account_access.enterprise_identity (singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), revision integer NOT NULL, config jsonb, administrators uuid[] NOT NULL DEFAULT '{}')`,
  `INSERT INTO account_access.enterprise_identity(singleton, revision) VALUES(true, 0) ON CONFLICT DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS account_access.enterprise_config_operations (actor_id uuid NOT NULL, operation_id uuid NOT NULL, request_hash text NOT NULL, revision integer NOT NULL, PRIMARY KEY(actor_id, operation_id))`,
  `CREATE TABLE IF NOT EXISTS account_access.employee_profiles (user_id uuid PRIMARY KEY REFERENCES account_access.users(id) ON DELETE CASCADE, enterprise_id text NOT NULL, source_id text NOT NULL, subject text NOT NULL, employee_number text NOT NULL, display_name text NOT NULL, department text, UNIQUE(enterprise_id,source_id,subject), UNIQUE(enterprise_id,employee_number))`,
  `ALTER TABLE account_access.employee_profiles ALTER COLUMN employee_number DROP NOT NULL, ALTER COLUMN display_name DROP NOT NULL`,
  `ALTER TABLE account_access.employee_profiles ADD COLUMN IF NOT EXISTS authenticated_at timestamptz`,
  `ALTER TABLE account_access.oauth_login_config ADD COLUMN IF NOT EXISTS employee_number_claim text, ADD COLUMN IF NOT EXISTS department_claim text`,
  `CREATE TABLE IF NOT EXISTS account_access.profile_changes (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES account_access.users(id) ON DELETE CASCADE,
    actor_id uuid NOT NULL REFERENCES account_access.users(id) ON DELETE CASCADE,
    source text NOT NULL CHECK (source IN ('first-confirm','user-edit','enterprise-sync')),
    changes jsonb NOT NULL,
    changed_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS profile_changes_user ON account_access.profile_changes (user_id, changed_at)`,
]
type Query = Pick<PluginDatabase, 'query' | 'schema' | 'dialect'>
export interface EnterpriseAccountProfile { enterpriseSubject: string; employeeNumber?: string; displayName?: string; department?: string }
export async function saveOAuthLogin(db: Query, config?: OAuthLoginConfig) {
  if (!config) { await store(db).query('clearLogin'); return }
  await store(db).query('saveLogin',
    [config.name,config.clientId,config.authorizeUrl,config.exchangeUrl,config.userinfoUrl,config.userinfoMethod,config.callbackHost ?? null,config.scope ?? null,config.subjectClaims,config.displayNameClaims,config.employeeNumberClaim ?? null,config.departmentClaim ?? null])
}
export class EnterpriseIdentityStore {
  private person = new EnterprisePersonClient()
  constructor(private db: PluginDatabase, private oauth: (db: Query) => Promise<OAuthLoginConfig | undefined>) {}
  async read(db: Query = this.db): Promise<{ revision: number; config: EnterpriseIdentityConfig | null; administrators: string[] }> {
    if (db === this.db) return this.db.transaction(tx => this.read(tx), { readOnlySnapshot: true })
    const row = (await store(db).query<{ revision: number; config: unknown; administrators: string[] }>('identity')).rows[0]
    if (!row || !Number.isSafeInteger(row.revision) || row.revision < 0 || !Array.isArray(row.administrators)) throw new Error('invalid enterprise identity store')
    const login = await this.oauth(db)
    const config = row.config ? checkedEnterpriseIdentity({ ...(row.config as object), ...(login ? { login } : {}) }) : login ? { enterpriseId: 'default', sourceId: 'oauth', name: login.name, login } : null
    return { revision: row.revision, config, administrators: row.administrators }
  }
  async state(subject: string): Promise<EnterpriseIdentityState> {
    return this.db.transaction(async tx => {
      const value = await this.read(tx)
      return { revision: value.revision, config: value.config, canManage: value.administrators.includes(subject), credentials: { login: Boolean(process.env.ICODE_ACCOUNT_OAUTH_SECRET), directory: Boolean(process.env.ICODE_ACCOUNT_DIRECTORY_SECRET) } }
    }, { readOnlySnapshot: true })
  }
  private async configureAdministrators(value: unknown, db: Query) {
    let ids: unknown
    try { ids = typeof value === 'string' ? JSON.parse(value) : undefined } catch { return fail(400, '企业管理员列表格式无效') }
    if (!Array.isArray(ids) || ids.length > 100 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))) return fail(400, '企业管理员列表格式无效')
    await store(db).query('setAdministrators', [ids])
  }
  private async commit(tx: PluginDatabaseTransaction, config: EnterpriseIdentityConfig, expectedRevision: number, subject?: string) {
    await store(tx).query('lockUsers')
    await store(tx).query('lockIdentity')
    const current = await this.read(tx)
    if (subject && !current.administrators.includes(subject)) return fail(403, '需要企业接入管理权限')
    if (current.revision !== expectedRevision) return fail(409, '企业配置已变化，请重新读取后保存')
    const external = (await store(tx).query('anyExternal')).rows.length > 0
    const binding = (value: EnterpriseIdentityConfig) => JSON.stringify([value.enterpriseId, value.sourceId, value.login?.userinfoUrl, value.login?.subjectClaims])
    if (external && current.config && (binding(current.config) !== binding(config) || current.config.directory && config.directory && current.config.directory.subjectClaim !== config.directory.subjectClaim)) return fail(409, '已有企业账号，企业标识及身份映射需通过迁移变更')
    const { login, ...metadata } = config
    await saveOAuthLogin(tx, login)
    const revision = current.revision + 1
    await store(tx).query('setIdentity', [revision, JSON.stringify(metadata)])
    return revision
  }
  async configureLogin(login: OAuthLoginConfig, administrators?: unknown) {
    await this.db.transaction(async tx => {
      const current = await this.read(tx)
      const config = current.config ?? { enterpriseId: 'default', sourceId: 'oauth', name: login.name }
      await this.commit(tx, { ...config, login }, current.revision)
      if (administrators !== undefined) await this.configureAdministrators(administrators, tx)
    })
  }
  async configure(config?: EnterpriseIdentityConfig, administrators?: unknown) {
    await this.db.transaction(async tx => {
      if (config !== undefined) { const current = await this.read(tx); await this.commit(tx, checkedEnterpriseIdentity(config), current.revision) }
      if (administrators !== undefined) await this.configureAdministrators(administrators, tx)
    })
  }
  async command(input: unknown, subject: string): Promise<unknown> {
    const command = checkedEnterpriseCommand(input)
    if (command.action === 'get') return this.state(subject)
    const current = await this.read()
    if (!current.administrators.includes(subject)) return fail(403, '需要企业接入管理权限')
    if (command.action === 'save') {
      const hash = createHash('sha256').update(JSON.stringify({ config: command.config, expectedRevision: command.expectedRevision })).digest('hex')
      return this.db.transaction(async tx => {
        await store(tx).query('lockUsers')
        await store(tx).query('lockIdentity')
        const authority = await this.read(tx)
        if (!authority.administrators.includes(subject)) return fail(403, '需要企业接入管理权限')
        const prior = (await store(tx).query<{ request_hash: string; revision: number }>('configOperation', [subject,command.operationId])).rows[0]
        if (prior) {
          if (prior.request_hash !== hash) return fail(409, '配置操作标识已被其他内容使用')
          return { revision: prior.revision, state: 'applied' }
        }
        const revision = await this.commit(tx, command.config, command.expectedRevision, subject)
        await store(tx).query('recordConfigOperation', [subject,command.operationId,hash,revision])
        return { revision, state: 'applied' }
      })
    }
    if (current.revision !== command.expectedRevision) return fail(409, '企业配置已变化，请重新检查')
    if (command.kind === 'login') {
      if (!current.config?.login || !process.env.ICODE_ACCOUNT_OAUTH_SECRET) return fail(503, '企业登录配置或凭据尚未就绪')
      return { revision: current.revision, outcome: 'configuration-ready' }
    }
    const employee = await this.lookup(command.employeeNumber!)
    const latest = await this.read()
    if (latest.revision !== current.revision || !latest.administrators.includes(subject)) return fail(409, '企业配置或管理权限已变化，请重新检查')
    return { revision: current.revision, outcome: 'passed', employee }
  }
  async lookup(employeeNumber: string, kind: 'employee' | 'subject' = 'employee'): Promise<EmployeeCandidate> {
    const current = await this.read()
    if (!current.config?.directory) return fail(503, '企业人员目录尚未配置')
    const person = await this.person.lookup(current.config.directory, current.revision, employeeNumber, kind)
    if ((await this.read()).revision !== current.revision) return fail(409, '企业配置已变化，请重新查询工号')
    const users = (await store(this.db).query<{ id: string; username: string }>('externalUser', [person.enterpriseSubject])).rows
    return { ...person, ...(users[0] ? { id: users[0].id, username: users[0].username } : {}) }
  }
  async checkProvision(tx: PluginDatabaseTransaction, revision: number) {
    const config = await this.checkRevision(tx, revision)
    if (!config.directory) return fail(409, '企业目录已停用，请重新查询工号')
    return config
  }
  async checkRevision(tx: PluginDatabaseTransaction, revision: number) {
    await store(tx).query('shareIdentity')
    const current = await this.read(tx)
    if (!current.config || current.revision !== revision) return fail(409, '企业配置已变化，请重新操作')
    return current.config
  }
  async profile(tx: Query, userId: string, config: EnterpriseIdentityConfig, person: EnterpriseAccountProfile, options: boolean | { authenticated?: boolean; allowEmployeeNumberUpdate?: boolean } = false) {
    const authenticated = typeof options === 'boolean' ? options : Boolean(options.authenticated)
    const allowEmployeeNumberUpdate = typeof options === 'object' && Boolean(options.allowEmployeeNumberUpdate)
    for (const [value, limit] of [[person.enterpriseSubject, 128], [person.employeeNumber, 128], [person.displayName, 128], [person.department, 256]] as const) {
      if (value !== undefined && (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > limit || [...value].some(char => char.charCodeAt(0) < 32))) return fail(502, '企业身份资料字段无效')
    }
    const existing = (await store(tx).query<{ enterprise_id: string; source_id: string; subject: string; employee_number: string | null }>('profile', [userId])).rows[0]
    if (existing && (existing.enterprise_id !== config.enterpriseId || existing.source_id !== config.sourceId || existing.subject !== person.enterpriseSubject || !allowEmployeeNumberUpdate && existing.employee_number !== null && person.employeeNumber !== undefined && existing.employee_number !== person.employeeNumber)) return fail(409, '企业人员身份关联冲突')
    const collision = (await store(tx).query('collision', [config.enterpriseId,userId,person.employeeNumber ?? null,config.sourceId,person.enterpriseSubject])).rows
    if (collision.length) return fail(409, '企业人员身份已关联其他账号')
    await store(tx).query(existing ? 'updateProfile' : 'saveProfile', [userId,config.enterpriseId,config.sourceId,person.enterpriseSubject,person.employeeNumber ?? null,person.displayName ?? null,person.department ?? null,authenticated ? new Date() : null])
  }
  async profiles(userIds: string[], db: Query = this.db) {
    if (!userIds.length) return []
    return (await store(db).query<{ user_id: string; subject: string; employee_number: string | null; display_name: string | null; department: string | null }>('profiles', [userIds])).rows
  }
}
