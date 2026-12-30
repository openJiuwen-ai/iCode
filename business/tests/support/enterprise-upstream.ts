// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, type IncomingMessage } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export interface EnterpriseMockPerson { uid: string; employee_number: string; cn_name: string; person_mail: string; depart1_name: string; depart2_name?: string }
export interface EnterpriseMockFixture { oauth: { clientId: string; clientSecret: string }; person: { appId: string; tenantId: string; secret: string }; users: EnterpriseMockPerson[] }
const body = async (request: IncomingMessage) => {
  let text = ''
  for await (const chunk of request) { text += chunk; if (Buffer.byteLength(text) > 65536) throw new Error('mock request too large') }
  return request.headers['content-type']?.startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(text)) : text ? JSON.parse(text) : {}
}
export async function startEnterpriseMock(options: { port?: number; fixture?: EnterpriseMockFixture } = {}) {
  const fixture: EnterpriseMockFixture = options.fixture ?? JSON.parse(await readFile(new URL('../fixtures/enterprise-upstream.json', import.meta.url), 'utf8'))
  const codes = new Map<string, { uid: string; challenge: string; redirectUri: string }>(), tokens = new Map<string, string>(), iamTokens = new Set<string>()
  const requests: { method: string; path: string; employeeNumber?: string; authenticated: boolean }[] = []
  const faults = { personStatus: 200, tokenStatus: 200, malformed: false, duplicate: false, delayMs: 0, oauthDelayMs: 0, returnedEmployeeNumber: '', oauthNumericSubject: false, tokenExpiryAsString: false }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    requests.push({ method: request.method ?? '', path: url.pathname, ...(url.searchParams.has('employee_number') ? { employeeNumber: url.searchParams.get('employee_number')! } : {}), authenticated: Boolean(request.headers.authorization) })
    const json = (status: number, value: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)) }
    try {
      if (url.pathname === '/health') { json(200, { service: 'enterprise-api-mock' }); return }
      if (request.method === 'GET' && url.pathname === '/oauth/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '', uid = url.searchParams.get('login_hint') ?? fixture.users[0]?.uid
        if (!/^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/callback$/.test(redirectUri) || !fixture.users.some(person => person.uid === uid) || url.searchParams.get('client_id') !== fixture.oauth.clientId || url.searchParams.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('code_challenge') ?? '')) { json(400, { error: 'invalid_authorization_request' }); return }
        const code = randomUUID(); codes.set(code, { uid, challenge: url.searchParams.get('code_challenge')!, redirectUri })
        const redirect = new URL(redirectUri); redirect.search = new URLSearchParams({ code, state: url.searchParams.get('state') ?? '' }).toString()
        response.writeHead(302, { location: redirect.href }).end(); return
      }
      if (request.method === 'POST' && url.pathname === '/oauth/token') {
        const input = await body(request), proof = codes.get(input.code)
        if (!proof || input.client_id !== fixture.oauth.clientId || input.client_secret !== fixture.oauth.clientSecret || input.redirect_uri !== proof.redirectUri || input.grant_type !== 'authorization_code' || createHash('sha256').update(String(input.code_verifier)).digest('base64url') !== proof.challenge) { json(401, { error: 'invalid_grant' }); return }
        codes.delete(input.code); const token = randomUUID(); tokens.set(token, proof.uid)
        if (faults.oauthDelayMs) await new Promise(resolve => setTimeout(resolve, faults.oauthDelayMs))
        json(200, { access_token: token, expires_in: 3600, token_type: 'Bearer' }); return
      }
      if (url.pathname === '/oauth/userinfo' && ['GET','POST'].includes(request.method ?? '')) {
        const input = request.method === 'POST' ? await body(request) : {}, token = request.headers.authorization?.replace(/^Bearer /, '') ?? input.access_token
        const person = fixture.users.find(person => person.uid === tokens.get(token))
        if (!person || request.method === 'POST' && input.client_id !== fixture.oauth.clientId) { json(401, { error: 'invalid_token' }); return }
        if (faults.oauthDelayMs) await new Promise(resolve => setTimeout(resolve, faults.oauthDelayMs))
        json(200, { uid: faults.oauthNumericSubject ? person.employee_number : person.uid, employee_number: person.employee_number, name: person.cn_name, department: person.depart1_name }); return
      }
      if (request.method === 'POST' && url.pathname === '/iam/auth/token') {
        const input = await body(request), attributes = input.data?.attributes
        if (input.data?.type !== 'JWT-Token' || attributes?.method !== 'CREATE' || attributes.account !== fixture.person.appId || attributes.project !== fixture.person.appId || attributes.enterprise !== fixture.person.tenantId || attributes.secret !== fixture.person.secret) { json(401, { error: 'invalid_application_credential' }); return }
        if (faults.tokenStatus !== 200) { json(faults.tokenStatus, { error: 'injected_token_failure' }); return }
        const token = randomUUID(); iamTokens.add(token)
        json(200, { access_token: token, expires_in: faults.tokenExpiryAsString ? '3600' : 3600, token_type: 'IAM_SERVICE' }); return
      }
      if (request.method === 'GET' && url.pathname === `/hr/v2/projects/${fixture.person.appId}/getBatchPersonInfo`) {
        if (!iamTokens.has(String(request.headers.authorization)) || url.searchParams.get('lang') !== 'zh' || url.searchParams.get('system_person_type') !== '1') { json(401, { error: 'invalid_person_request' }); return }
        if (faults.delayMs) await new Promise(resolve => setTimeout(resolve, faults.delayMs))
        if (faults.personStatus !== 200) { json(faults.personStatus, { error: 'injected_person_failure' }); return }
        if (faults.malformed) { response.writeHead(200, { 'content-type': 'application/json' }).end('{invalid'); return }
        let result = fixture.users.filter(person => person.employee_number === url.searchParams.get('employee_number') || person.uid === url.searchParams.get('uid')).map(person => ({ ...person, employee_number: faults.returnedEmployeeNumber || person.employee_number, w3_account: person.uid }))
        if (faults.duplicate) result = [...result, ...result]
        json(200, { data: { result } }); return
      }
      json(404, { error: 'not_found' })
    } catch { json(400, { error: 'invalid_mock_request' }) }
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve() }) })
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { origin, fixture, requests, faults, close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()) }) }
}
