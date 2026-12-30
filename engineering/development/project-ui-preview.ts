// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import type { BundleArtifact } from "../../framework/shared/plugin-contracts/declarations.js";
import { packProjectManagement } from "../../business/foundation/project-management/pack.js";
import { packTeamCollaboration } from "../../business/domain/team-collaboration/src/client/pack.js";
import { packCollaborationWorkflow } from "../../business/domain/collaboration-workflow/pack.js";

const root = resolve(process.env.PROJECT_UI_PREVIEW_DATA_DIR || ".demo-data/project-ui-preview");
await mkdir(root, { recursive: true });
const assets = new Map<string, { body: string; type: string }>();
const bundles = [];
const packEntries: Array<readonly [string, (version: string, artifactFile: string, options?: { uiMode: "preview" }) => Promise<BundleArtifact>]> = [
  ["project-management", packProjectManagement],
  ["team-collaboration", packTeamCollaboration],
  ["collaboration-workflow", packCollaborationWorkflow],
];
for (const [id, pack] of packEntries) {
  const artifact = await pack("0.0.0-demo", resolve(root, `${id}.json`), { uiMode: "preview" });
  for (const [name, body] of Object.entries(artifact.files))
    assets.set(`/bundles/${id}/${name}`, { body, type: "text/javascript" });
  bundles.push({
    id,
    version: artifact.manifest.version,
    uiApi: artifact.manifest.uiApi,
    uiExtensions: artifact.manifest.uiExtensions,
    module: `/bundles/${id}/ui.js`,
    contributions: artifact.manifest.contributions,
  });
}
const entry = `
import React, {useEffect, useRef, useState} from 'react'; import {createRoot} from 'react-dom/client';
import {Button, ConfigProvider, Empty} from 'antd';
import {MenuFoldOutlined, MenuUnfoldOutlined, CodeOutlined, MessageOutlined, FolderOutlined, HistoryOutlined, OrderedListOutlined, LinkOutlined, FileTextOutlined, ArrowRightOutlined, PlusOutlined} from '@ant-design/icons';
import {syncUiBundles} from './framework/client/ui/src/extension-runtime.tsx';
import {ExtensionContribution} from './framework/client/ui/src/components/extension-contribution.tsx';
import {FrameworkSidebar} from './framework/client/ui/src/components/framework-sidebar.tsx';
import {builtinPages} from './framework/client/ui/src/page-registry.ts';
import {BrowserObservationProvider} from './framework/client/ui/src/browser-observation.tsx';
import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';
import {uiCss} from './framework/client/ui/src/styles.ts';
import {teamsTheme} from './framework/client/ui/src/theme.ts';
const style=document.createElement('style');style.textContent=uiCss;document.head.prepend(style);
const slots=await syncUiBundles(${JSON.stringify(bundles)},undefined,browserObservation);
const item=slots.find(slot=>slot.bundleId==='project-management'&&slot.slot==='page');
if(!item)throw new Error('Project preview page is not registered');
const context={device:'local',preview:true};
const projectEntry={item,context,workspace:true,showTitle:false};
const toolsItem=slots.find(slot=>slot.bundleId==='project-management'&&slot.id==='project-preview-tools');
if(!toolsItem)throw new Error('Project preview controls are not registered');
const toolsEntry={item:toolsItem,context,workspace:false,showTitle:false};
const headerItem=slots.find(slot=>slot.bundleId==='project-management'&&slot.target==='header.projects');
if(!headerItem)throw new Error('Project context header is not registered');
const headerEntry={item:headerItem,context,workspace:false,showTitle:false};
const actionsItem=slots.find(slot=>slot.target==='header-actions.projects');
if(!actionsItem)throw new Error('Project header actions are not registered');
const actionsEntry={item:actionsItem,context,workspace:false,showTitle:false};
const sidebarIcons={home:<FolderOutlined/>,agent:<CodeOutlined/>,sessions:<MessageOutlined/>,projects:<FolderOutlined/>,insights:<HistoryOutlined/>,'team-settings':<OrderedListOutlined/>,connections:<LinkOutlined/>,subscriptions:<FileTextOutlined/>,resources:<FolderOutlined/>,publications:<ArrowRightOutlined/>,'scheduled-tasks':<HistoryOutlined/>,extensions:<PlusOutlined/>};
const retainedIds=['home','agent','projects','insights','team-settings','connections','subscriptions','resources','publications','extensions'];
const pages=[...builtinPages.filter(page=>retainedIds.includes(page.id)),
  {id:'sessions',route:'sessions',title:'会话管理',groupId:'personal',order:3,layout:'list',icon:'agent'},
  {id:'scheduled-tasks',route:'scheduled-tasks',title:'定时任务',groupId:'custom',order:0,layout:'list',icon:'work'},
].sort((left,right)=>left.order-right.order);
const readPage=()=>location.hash.replace(/^#\\/?/,'').split('?')[0]||'projects';
function ProjectPreview(){
  const [selected,setSelected]=useState(readPage);
  const [collapsed,setCollapsed]=useState(()=>innerWidth<760||location.hash.includes('tab=workspace'));
  const [width,setWidth]=useState(204);
  const [mode,setMode]=useState('light');
  const projectRoute=useRef(readPage()==='projects'?location.hash||'#projects':'#projects');
  useEffect(()=>{
    const update=()=>{const next=readPage();if(next==='projects')projectRoute.current=location.hash||'#projects';setSelected(next)};
    window.addEventListener('hashchange',update);window.addEventListener('popstate',update);
    return()=>{window.removeEventListener('hashchange',update);window.removeEventListener('popstate',update)};
  },[]);
  useEffect(()=>{document.documentElement.dataset.theme=mode;document.documentElement.style.colorScheme=mode},[mode]);
  const toggleTheme=()=>setMode(value=>value==='dark'?'light':'dark');
  const title=pages.find(page=>page.id===selected)?.title??(selected==='account'?'个人信息':selected==='settings'?'客户端设置':'页面不可用');
  return <ConfigProvider theme={teamsTheme(mode)}><BrowserObservationProvider value={browserObservation}>
    <div className="framework-root project-preview-root" style={{'--ui-shell-sidebar':width+'px'}}>
      <header className="application-bar preview-toolbar">
        <div className="preview-brand" style={{width:collapsed?58:width}}><span className="preview-brand-name"><span className="preview-brand-icon">i</span>iCode Teams</span><Button type="text" aria-label={collapsed?'展开全局导航':'收起全局导航'} aria-expanded={!collapsed} icon={collapsed?<MenuUnfoldOutlined/>:<MenuFoldOutlined/>} onClick={()=>setCollapsed(value=>!value)}/></div>
        <div className="preview-project-header" hidden={selected!=='projects'}><ExtensionContribution entry={headerEntry}/></div>
        <div hidden={selected!=='projects'}><ExtensionContribution entry={actionsEntry}/></div>
        <div className="preview-debug-bar"><ExtensionContribution entry={toolsEntry}/></div>
      </header>
      <div className={'app-shell framework-shell project-preview-shell'+(collapsed?' collapsed':'')}>
        <div className="preview-navigation" onClickCapture={event=>{if(event.target.closest('a')&&readPage()==='projects')projectRoute.current=location.hash||'#projects'}}>
          <FrameworkSidebar iconOverrides={sidebarIcons} pages={pages} navigation={{}} selected={selected} context={context} collapsed={collapsed} width={width} onResize={setWidth} online={false} themeMode={mode} onToggleTheme={toggleTheme} account={{nickname:'示例用户',color:'var(--ui-color-avatar-1)'}}/>
        </div>
        <div className="preview-content">
          <div hidden={selected!=='projects'}><ExtensionContribution entry={projectEntry}/></div>
          {selected!=='projects'&&<div className="preview-retained-page"><h1>{title}</h1><Empty description="此页面沿用 Teams 现有实现；当前预览仅加载项目协作。"><Button type="primary" onClick={()=>{location.hash=projectRoute.current}}>返回项目协作</Button></Empty></div>}
        </div>
      </div>
    </div>
  </BrowserObservationProvider></ConfigProvider>;
}
createRoot(document.getElementById('root')).render(<ProjectPreview/>);
`;
const compiled = await build({
  stdin: { contents: entry, loader: "tsx", resolveDir: process.cwd() },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  target: "es2023",
  define: { "process.env.NODE_ENV": '"development"' },
});
assets.set("/preview.js", {
  body: compiled.outputFiles[0].text,
  type: "text/javascript",
});
const html = `<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Teams 项目协作 UI · 本地演示</title><style>.project-preview-root{min-width:0}.preview-debug-bar{flex:none;min-width:0;margin-left:auto}.project-preview-root .preview-toolbar{height:56px;min-height:56px;gap:16px;padding:0 16px 0 0;margin:0;background:var(--ui-color-surface);overflow-x:auto;overflow-y:hidden}.preview-brand{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none;white-space:nowrap;padding:0 12px;color:var(--ui-color-primary);font-size:16px;font-weight:650}.preview-brand-name{display:flex;align-items:center;gap:7px}.preview-brand-icon{display:grid;place-items:center;width:24px;height:24px;background:var(--ui-color-primary-soft);border-radius:6px}.preview-brand:has([aria-expanded="false"]) .preview-brand-name{display:none}.preview-project-header{flex:1;min-width:0}.preview-project-header[hidden]{display:none}.project-preview-root .framework-sidebar{background:var(--ui-color-surface)}.project-preview-root .framework-sidebar nav a{font-size:13px;min-height:40px;padding:9px 12px;gap:12px}.project-preview-root .framework-sidebar .nav-icon{font-size:16px}.project-preview-root .framework-sidebar .nav-group{padding-top:22px;padding-bottom:14px}.project-preview-root .framework-sidebar nav a.active{background:var(--ui-color-primary-soft);color:var(--ui-color-primary)}.project-preview-shell{min-height:0;position:relative}.preview-navigation{display:flex;flex:none;min-height:0}.preview-content{flex:1;min-width:0;overflow:auto}.preview-content>div[hidden]{display:none}.preview-retained-page{padding:32px}.preview-retained-page h1{font-size:var(--ui-font-size-h2)}#root,.native-page-mount{min-width:0}.project-preview-shell.collapsed .framework-sidebar{width:58px}.project-preview-shell.collapsed .nav-group{font-size:0;min-height:12px;padding:0}.project-preview-shell.collapsed .nav-icon{min-width:18px}.project-preview-shell.collapsed .framework-sidebar nav a{justify-content:center;padding:8px}.project-preview-shell.collapsed .standalone-nav-entry{margin-top:8px}.project-preview-shell.collapsed .framework-sidebar .sidebar-profile-menu{padding:0}@media(max-width:760px){.project-preview-root .preview-toolbar{gap:6px;padding-right:6px}.preview-project-header{min-width:0}.preview-debug-bar .ant-btn{padding-inline:5px;font-size:11px}.project-preview-shell:not(.collapsed) .preview-navigation{position:absolute;inset:0 auto 0 0;z-index:20;box-shadow:var(--ui-shadow-elevated)}.project-preview-shell:not(.collapsed) .framework-sidebar{width:220px}.project-preview-shell:not(.collapsed) .nav-label{display:inline}.project-preview-shell:not(.collapsed) .nav-group{font-size:var(--ui-font-size-eyebrow)}.project-preview-shell:not(.collapsed) .sidebar-profile-row{display:flex}.project-preview-shell:not(.collapsed) .sidebar-profile-menu{display:none}}</style><div id="root"></div><script type="module" src="/preview.js"></script></html>`;
assets.set("/", { body: html, type: "text/html; charset=utf-8" });
await writeFile(resolve(root, "index.html"), html);
const port = Number(process.env.PROJECT_UI_PREVIEW_PORT ?? 56334);
const server = createServer((request, response) => {
  const asset = assets.get(
    new URL(request.url ?? "/", "http://127.0.0.1").pathname,
  );
  if (request.method !== "GET" || !asset) {
    response.writeHead(404);
    response.end("Not found");
    return;
  }
  response.writeHead(200, {
    "content-type": asset.type,
    "cache-control": "no-store",
  });
  response.end(asset.body);
});
server.listen(port, "127.0.0.1", () =>
  console.log(
    `Project UI preview: http://127.0.0.1:${(server.address() as { port: number }).port}/`,
  ),
);
process.once("SIGINT", () => server.close());
