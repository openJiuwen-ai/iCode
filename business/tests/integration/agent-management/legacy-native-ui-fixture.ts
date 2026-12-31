// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { legacyLibraryFixture } from '../agent-resources/legacy-library-fixture.js'

export async function legacyNativeUiFixture(fixture: Awaited<ReturnType<typeof legacyLibraryFixture>>) {
  const nativeRoot = join(fixture.root, 'native')
  await mkdir(nativeRoot)
  const counts = { catalog: 0, list: 0, save: 0, remove: 0, status: 0 }
  const categories = ['agent', 'model', 'mcp', 'skill', 'hook']
  for (const category of categories) await writeFile(join(nativeRoot, category + '.json'), '{"value":"before"}')
  const built = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const request=async body=>{const response=await fetch('/api',{method:'POST',body:JSON.stringify(body)}),value=await response.json();if(!response.ok)throw Error(value.error);return value.result};
    const entry=category=>({id:category,name:'Native '+category,scope:'user'});
    const port={toolType:'fixture',target:'fixture',categories:['agent','model','mcp','skill'],nativeOnly:['hook'],
      list:category=>request({action:'native.list',category}),read:(category)=>request({action:'native.read',category}),groups:()=>[],patch:(_c,_d,content)=>content,validate(_c,_d,content){JSON.parse(content)},
      save:(category,document,content)=>request({action:'native.save',category,expectedRevision:document.revision,content}),remove:(category,document)=>request({action:'native.remove',category,expectedRevision:document.revision})};
    const client={read:()=>request({action:'resource.list'}),collect(){throw Error('Public collection must not execute')}};
    const mountNative=container=>{let nativeId='hook';window.selectNativeKey=key=>{nativeId=key};const save=document.createElement('button');save.textContent='Save native Hook';container.append(save);save.onclick=async()=>{const doc=await request({action:'native.read',category:'hook'});await request({action:'native.save',category:'hook',expectedRevision:doc.revision,content:'{"value":"native-saved"}'});container.dispatchEvent(new CustomEvent('configuration-resource-saved'));};return {activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){},applyResource(){},resourceCategories:['hook'],resourceDefinition:()=>({nativeId,definition:{category:'hook',name:'Hook',toolType:'fixture',payload:{kind:'native',format:'json',content:'{}'}}})}};
    window.editor=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,mountNative,{target:'fixture',client,status:()=>request({action:'resource.library-status'})});
    window.editor.selectCategory(new URLSearchParams(location.search).get('category')||'agent');
  ` }, bundle: true, write: false, format: 'iife', platform: 'browser' })
  const server = createServer(async (request, response) => {
    if (request.url !== '/api') { response.setHeader('content-type', request.url === '/app.js' ? 'text/javascript' : 'text/html'); response.end(request.url === '/app.js' ? built.outputFiles[0]!.text : '<main style="height:850px"></main><script src="/app.js"></script>'); return }
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const command = JSON.parse(Buffer.concat(chunks).toString())
      let result: unknown
      if (command.action === 'resource.library-status') { counts.status++; result = await fixture.management(command) }
      else if (command.action === 'resource.list') { counts.catalog++; result = await fixture.management(command) }
      else {
        if (!categories.includes(command.category)) throw new Error('Invalid fixture category')
        const path = join(nativeRoot, command.category + '.json'), resource = { id: command.category, name: 'Native ' + command.category, scope: 'user' }
        let bytes: string | undefined
        try { bytes = await readFile(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        const revision = bytes === undefined ? null : createHash('sha256').update(bytes).digest('hex')
        if (command.action === 'native.list') { counts.list++; result = bytes === undefined ? [] : [resource] }
        else if (command.action === 'native.read') result = { resource, content: bytes, revision, format: 'json' }
        else if (command.expectedRevision !== revision) throw new Error('Native CAS rejected')
        else if (command.action === 'native.save') { counts.save++; JSON.parse(command.content); await writeFile(path, command.content); result = { resource, content: command.content, revision: createHash('sha256').update(command.content).digest('hex'), format: 'json' } }
        else if (command.action === 'native.remove') { counts.remove++; await rm(path); result = undefined }
        else throw new Error('Unexpected native fixture command')
      }
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ result }))
    } catch (error) { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })) }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  return { nativeRoot, counts, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}
