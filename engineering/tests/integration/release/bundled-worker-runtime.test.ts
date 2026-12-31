// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { buildNodeArtifact } from '../../../release/build/node-artifact.js'
import { build } from 'esbuild'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { stagePlatformComponent } from '../../../../framework/client/installation/src/platform-component-store.js'
import { UI_DISCOVERY_API_VERSION } from '../../../../framework/client/ui/src/contracts/ui.js'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

for (const inlinePluginWorker of [false, true]) caseTest(inlinePluginWorker
  ? 'production single-file CLI bundles retain UI validation, reflected plugin names and allocation-heavy calls'
  : 'production Worker bundles retain UI validation, reflected plugin names and allocation-heavy calls', {
  category: 'harness', reason: 'Runs the production build boundary outside node_modules; behavioral lifecycle and Trace coverage remains in plugin-isolation.', timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundled-worker-'))
  try {
    const entry = join(root, 'entry.ts'), runtime = join(root, 'runtime')
    await mkdir(runtime)
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    const source = (file: string) => JSON.stringify(resolve(file))
    const released = join(root, 'released')
    await writeFile(join(root, 'business.mjs'), `import {writeFile} from 'node:fs/promises';export const version='1.0.0';
      export default function namedPlugin(ctx){ctx.effect(()=>()=>writeFile(${JSON.stringify(released)},'released'));
        ctx.provide('bundle-probe',{version,health:()=>true,call:async input=>{
          if(input.action==='name')return namedPlugin.name+'/'+ctx.constructor.name;
          if(input.action==='uiImported')return Boolean(globalThis.__bundledUiImported);
          if(input.action==='allocate'){let count=0;for(let round=0;round<40;round++){const values=Array.from({length:12000},(_,id)=>({id,text:'allocation-'+id}));count+=values.length;}return count;}
          throw new Error('unexpected action');
        }});
      }`)
    await writeFile(entry, `import assert from 'node:assert/strict';import {writeFile,readFile} from 'node:fs/promises';import {pathToFileURL} from 'node:url';
      import {Context} from ${source('node_modules/@deepseek-ai/cordis/lib/index.js')};
      import {IsolatedPlugin} from ${source('framework/shared/plugin-isolation/isolated-plugin.ts')};
      const context=new Context(),ui=${JSON.stringify(join(root, 'ui.mjs'))};let plugin,uiCase=0;
      const observation={startup:(_identity,body)=>body({id:'bundled-worker',event(){},result(){}}),withContext:(_headers,body)=>body(),async replay(){}};
      const options=()=>({observation,journalDirectory:${JSON.stringify(root)},componentId:'bundle-probe',version:'1.0.0',moduleUrl:pathToFileURL(${JSON.stringify(join(root, 'business.mjs'))}).href,uiUrl:pathToFileURL(ui).href+'?case='+uiCase++,uiApi:'2'});
      try{
        await writeFile(ui,"export const version='2.0.0';export const uiApi='2'");
        await assert.rejects(IsolatedPlugin.start(context,options(),5000,5000),/UI module version must match/);
        await writeFile(ui,"export const version='1.0.0';export const uiApi='invalid'");
        await assert.rejects(IsolatedPlugin.start(context,options(),5000,5000),/UI module API must match/);
        await writeFile(ui,"throw new Error('broken UI');export const version='1.0.0';export const uiApi='2'");
        await assert.rejects(IsolatedPlugin.start(context,options(),5000,5000),/broken UI/);
        await writeFile(ui,"globalThis.__bundledUiImported=true;export const version='1.0.0';export const uiApi='2'");
        plugin=await IsolatedPlugin.start(context,options(),5000,5000);
        assert.equal(await plugin.invoke('call',[{action:'name'}]),'namedPlugin/PluginContext');
        assert.equal(await plugin.invoke('call',[{action:'uiImported'}]),false);
        assert.equal(await plugin.invoke('call',[{action:'allocate'}]),480000);
        assert.equal(await plugin.invoke('health'),true);
        await plugin.dispose();plugin=undefined;
        assert.equal(await readFile(${JSON.stringify(released)},'utf8'),'released');
        console.log(JSON.stringify({uiVersionRejected:true,uiApiRejected:true,uiExecutionRejected:true,uiImportedInBusinessWorker:false,allocatedObjects:480000,disposed:true}));
      }finally{await plugin?.dispose();await context.fiber.dispose();}`)
    const host = inlinePluginWorker ? 'cli/index' : 'host'
    const defines: Record<string, string> = {}
    if (inlinePluginWorker) {
      const worker = await build({ entryPoints: ['framework/shared/plugin-isolation/plugin-worker.ts'], bundle: true,
        platform: 'node', format: 'cjs', target: 'node22', write: false, minify: true, keepNames: true })
      defines.__ICODE_PLUGIN_WORKER_SOURCE__ = JSON.stringify(worker.outputFiles[0].text)
    }
    await buildNodeArtifact({ [host]: entry, ...(!inlinePluginWorker ? { 'plugin-worker': 'framework/shared/plugin-isolation/plugin-worker.ts' } : {}) }, runtime, '1.0.0', defines)
    let executable = join(runtime, `${host}.js`)
    if (inlinePluginWorker) {
      checkpoint.deepEqual((await readdir(join(runtime, 'cli'))).sort(), ['index.js', 'index.js.map'])
      const bytes = Buffer.from(JSON.stringify({ componentId: 'client-cli', version: '1.0.0', dependencies: [], supportedUiApis: [UI_DISCOVERY_API_VERSION],
        files: { 'cli/index.js': (await readFile(executable)).toString('base64') } }))
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const expanded = JSON.parse(bytes.toString())
      expanded.files['core/plugin-worker.js'] = Buffer.from('cross-component sidecar').toString('base64')
      const incompatible = Buffer.from(JSON.stringify(expanded))
      await checkpoint.rejects(stagePlatformComponent(join(root, 'incompatible'), { componentId: 'client-cli', version: '1.0.0', sha256: createHash('sha256').update(incompatible).digest('hex') }, incompatible), /file ownership mismatch/)
      const staged = await stagePlatformComponent(join(root, 'installation'), { componentId: 'client-cli', version: '1.0.0', sha256 }, bytes)
      executable = join(staged.directory, 'cli/index.js')
    }
    const env = { ...process.env }
    delete env.NODE_OPTIONS; delete env.NODE_PATH
    const result = await promisify(execFile)(process.execPath, [executable], { cwd: root, env, timeout: 20_000 })
    checkpoint.deepEqual(JSON.parse(result.stdout), { uiVersionRejected: true, uiApiRejected: true, uiExecutionRejected: true, uiImportedInBusinessWorker: false, allocatedObjects: 480000, disposed: true })
  } finally { await rm(root, { recursive: true, force: true }) }
})
