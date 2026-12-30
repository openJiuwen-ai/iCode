// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const directory = process.argv[2],
  port = Number(process.argv[process.argv.indexOf('--port') + 1]),
  authorization =
    'Basic ' +
    Buffer.from(
      'opencode:' +
        process.env.OPENCODE_PASSWORD
    ).toString('base64')
await writeFile(join(directory, 'server-pid'), String(process.pid))
if (!process.argv.includes('--stdio') || !process.env.OPENCODE_PASSWORD) process.exit(2)
const sessions = new Map(),
  messages = new Map(),
  forms = new Map(),
  active = {}
createServer(async (request, response) => {
  response.setHeader('content-type', 'application/json')
  if (request.headers.authorization !== authorization || process.env.FIXTURE_MODE === 'wrong-auth') {
    response.writeHead(401).end('{}')
    return
  }
  const url = new URL(request.url, 'http://fixture'),
    path = url.pathname
  let body = ''
  for await (const chunk of request) body += chunk
  const value = body ? JSON.parse(body) : undefined
  const result = (data) => response.end(JSON.stringify(data))
  if (path === '/api/info') {
    result({ version: process.env.FIXTURE_MODE === 'wrong-version' ? '0.0.0' : '2.0.9', pid: process.pid,
      urls: [process.env.FIXTURE_MODE === 'wrong-url' ? 'http://127.0.0.1:1' : `http://127.0.0.1:${port}`], paths: { tmp: directory } })
    return
  }
  if (path === '/api/model') {
    result({
      data: [
        {
          providerID: 'fixture',
          modelID: 'model',
          name: 'Fixture',
          enabled: true,
          variants: [{ id: 'high' }]
        }
      ]
    })
    return
  }
  if (path === '/api/agent') {
    result({ data: [{ id: 'build', name: 'Build', mode: 'primary' }] })
    return
  }
  if (path === '/api/session/active') {
    result({ data: active })
    return
  }
  if (path === '/api/session') {
    if (request.method === 'POST') {
      const s = {
        id: 'native',
        location: value.location,
        time: { updated: 1700000000000 }
      }
      sessions.set(s.id, s)
      messages.set(s.id, [])
      result({ data: s })
    } else result({ data: [...sessions.values()], cursor: { next: null } })
    return
  }
  const parts = path.split('/'),
    id = parts[3],
    suffix = parts.slice(4).join('/'),
    s = sessions.get(id)
  if (!s) {
    response.writeHead(404).end('{}')
    return
  }
  if (!suffix) {
    if(request.method==='PATCH'){s.title=value.title;response.writeHead(204).end();return}
    if (request.method === 'DELETE') {
      sessions.delete(id)
      result({})
    } else result({ data: s })
    return
  }
  if (suffix === 'message') {
    if (url.searchParams.has('cursor') && url.searchParams.has('order')) { response.writeHead(400).end('{}'); return }
    result({
      data:
        url.searchParams.get('order') === 'desc'
          ? messages.get(id).toReversed()
          : messages.get(id),
      cursor: { next: null }
    })
    return
  }
  if (suffix === 'permission') {
    result({ data: [] })
    return
  }
  if (suffix === 'form') {
    result({ data: forms.has(id) ? [forms.get(id)] : [] })
    return
  }
  if (suffix === 'form/frm_fixture/reply' && request.method === 'POST') {
    await writeFile(join(directory, 'form-answer.json'), JSON.stringify(value))
    forms.delete(id)
    result({})
    return
  }
  if (suffix === 'form/frm_fixture' && request.method === 'DELETE') {
    forms.delete(id)
    result({})
    return
  }
  if (suffix === 'agent' || suffix === 'model') {
    result({})
    return
  }
  if (suffix === 'prompt') {
    if (typeof value.text !== 'string' || value.prompt) { response.writeHead(400).end('{}'); return }
    if (value.text === 'ask-form') forms.set(id, {id:'frm_fixture',sessionID:id,title:'Native input',fields:[
      {key:'name',type:'string',title:'Name'},
      {key:'choices',type:'multiselect',options:[{value:'a',label:'Choice A'},{value:'b',label:'Choice B'}]}
    ]})
    active[id] = {}
    messages.get(id).push(
      {
        id: 'user-' + messages.get(id).length,
        type: 'user',
        text: value.text
      },
      {
        id: 'assistant-' + messages.get(id).length,
        type: 'assistant',
        content:
          value.text === 'oversized-history'
            ? Array.from({ length: 2001 }, () => ({
                type: 'text',
                text: 'native part'
              }))
            : [{ type: 'text', text: 'Native OpenCode reply' }]
      }
    )
    setTimeout(() => delete active[id], 50)
    result({})
    return
  }
  if (suffix === 'interrupt') {
    delete active[id]
    result({})
    return
  }
  response.writeHead(400).end('{}')
}).listen(port, '127.0.0.1',()=>console.log(JSON.stringify({url:`http://127.0.0.1:${port}`})))
process.stdin.resume();process.stdin.once('end',()=>process.exit(0))
