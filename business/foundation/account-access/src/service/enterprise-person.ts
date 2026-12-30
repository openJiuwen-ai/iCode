// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { enterpriseEndpoint, directoryDepartmentClaims } from '../contract.js'
import type { HisDirectoryConfig, EmployeeCandidate } from '../contract.js'

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
export function personClaim(value: unknown, path: string): string | undefined {
  let current = value
  for (const part of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, part)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return typeof current === 'string' && current.trim() ? current.trim() : undefined
}
function leafDepartment(person: Record<string, unknown>, claims: string[]): string | undefined {
  let leaf: string | undefined
  for (const claim of claims) { const value = personClaim(person, claim); if (value) leaf = value }
  return leaf
}
async function request(url: URL, init: RequestInit, signal: AbortSignal): Promise<Record<string, unknown>> {
  let response: Response
  try { response = await fetch(url, { ...init, signal, redirect: 'error' }) } catch { return fail(503, '企业人员目录暂时不可用，请重试') }
  if (!response.ok) return fail(503, `企业人员目录请求失败 (${response.status})`)
  if (!response.body) return fail(503, '企业人员目录返回格式无效')
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > 1_048_576) { await reader.cancel(); return fail(503, '企业人员目录响应超过限制') }
      chunks.push(value)
    }
  } catch (error) { if ((error as { status?: number }).status) throw error; return fail(503, '企业人员目录响应未完成，请重试') }
  finally { reader.releaseLock() }
  try {
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail(503, '企业人员目录返回格式无效')
    return payload
  } catch { return fail(503, '企业人员目录返回格式无效') }
}
export class EnterprisePersonClient {
  private cached?: { key: string; token: string; expiresAt: number }
  private pending?: { key: string; promise: Promise<string> }
  async lookup(config: HisDirectoryConfig, revision: number, employeeNumber: string, kind: 'employee' | 'subject' = 'employee', parentSignal?: AbortSignal): Promise<EmployeeCandidate> {
    if (typeof employeeNumber !== 'string' || employeeNumber !== employeeNumber.trim() || employeeNumber.length < 3 || employeeNumber.length > 128 || [...employeeNumber].some(char => char.charCodeAt(0) < 32)) return fail(400, '请输入完整工号')
    enterpriseEndpoint(config.personUrl); enterpriseEndpoint(config.tokenUrl)
    const timeout = AbortSignal.timeout(config.timeoutMs), signal = parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout, secret = process.env.ICODE_ACCOUNT_DIRECTORY_SECRET
    if (!secret || secret.length > 4096) return fail(503, '企业人员目录凭据尚未配置')
    const key = JSON.stringify([revision, config.tokenUrl, config.appId, config.tenantId, secret])
    const token = await new Promise<string>((resolve, reject) => {
      const aborted = () => { signal.removeEventListener('abort', aborted); reject(Object.assign(new Error('企业人员目录查询超时，请重试'), { status: 503 })) }
      signal.addEventListener('abort', aborted, { once: true })
      this.token(config, key, secret).then(value => { signal.removeEventListener('abort', aborted); resolve(value) }, error => { signal.removeEventListener('abort', aborted); reject(error) })
      if (signal.aborted) aborted()
    })
    if (signal.aborted) return fail(503, '企业人员目录查询超时，请重试')
    const url = new URL(config.personUrl)
    url.search = new URLSearchParams({ lang: 'zh', system_person_type: '1', uid: kind === 'subject' ? employeeNumber : '', employee_number: kind === 'employee' ? employeeNumber : '' }).toString()
    const payload = await request(url, { method: 'GET', headers: { authorization: token } }, signal)
    const data = payload.data as Record<string, unknown> | undefined
    if (!data || !Array.isArray(data.result)) return fail(503, '企业人员目录返回格式无效')
    if (!data.result.length) return fail(404, '未找到该工号')
    if (data.result.length !== 1) return fail(409, '工号对应多个人员，请联系管理员')
    const person = data.result[0], subject = personClaim(person, config.subjectClaim), number = personClaim(person, config.employeeNumberClaim), name = personClaim(person, config.displayNameClaim), department = leafDepartment(person, directoryDepartmentClaims(config))
    if (!subject || subject.length < 3 || subject.length > 128 || !number || number.length < 3 || number.length > 128 || (kind === 'employee' ? number !== employeeNumber : subject !== employeeNumber) || !name || name.length > 128 || department && department.length > 256) return fail(503, '企业人员目录身份字段不匹配')
    return { username: subject, employeeNumber: number, displayName: name, ...(department ? { department } : {}), enterpriseSubject: subject, directoryRevision: revision }
  }
  private async token(config: HisDirectoryConfig, key: string, secret: string): Promise<string> {
    if (this.cached?.key === key && this.cached.expiresAt > Date.now()) return this.cached.token
    if (this.pending?.key === key) return this.pending.promise
    const promise = (async () => {
      const payload = await request(new URL(config.tokenUrl), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: { type: 'JWT-Token', attributes: { method: 'CREATE', account: config.appId, secret, project: config.appId, enterprise: config.tenantId } } }) }, AbortSignal.timeout(config.timeoutMs))
      const expiresIn = typeof payload.expires_in === 'number' || typeof payload.expires_in === 'string' && /^\d+$/.test(payload.expires_in) ? Number(payload.expires_in) : Number.NaN
      if (typeof payload.access_token !== 'string' || !payload.access_token || payload.access_token.length > 8192 || !Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 86400) return fail(503, '企业人员目录授权响应无效')
      this.cached = { key, token: payload.access_token, expiresAt: Date.now() + Math.max(0, expiresIn - Math.min(300, expiresIn / 10)) * 1000 }
      return payload.access_token
    })()
    const pending = { key, promise }; this.pending = pending
    try { return await promise } finally { if (this.pending === pending) this.pending = undefined }
  }
}
