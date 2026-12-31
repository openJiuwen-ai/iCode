// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { waitForScrollEnd, launchTestBrowser, assertLocatorInnerText, assertLocatorText } from "../../../../engineering/testing/browser.js"
import { projectStateFixture } from './project-state.fixture.js';
import { selectReleaseTarget } from "../../../domain/team-collaboration/src/client/ui/project-release-model.js";
import { initialDemoState } from "../../../domain/team-collaboration/src/client/ui/project-demo-state.js";
import {
  beginSession,
  decodeICodeState,
  initialICodeState,
  matchingSession,
  resumeSession,
  returnSessionDraft,
  unfinishedCount,
} from "../../../foundation/project-management/src/client/ui/project-icode-state.js";
import { workKey, createDemoSessions } from "../../../foundation/project-management/src/client/ui/demo-state.js";
import { getReleaseVersions } from "../../../domain/team-collaboration/src/client/ui/project-release-model.js";
import { pathToFileURL } from "node:url";
import { importFixtureModule } from "../../../../engineering/testing/fixture-module.js";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caseTest } from "../../../../engineering/testing/flow-test.js";
import { packProjectManagement } from "../../../foundation/project-management/pack.js";

import { projectContractVersion } from "../../../foundation/project-management/src/contract.js";
import { deliveryNodeOverview } from "../../../domain/team-collaboration/src/client/ui/project-real-client.js";
import { projects } from "../../../foundation/project-management/src/client/ui/demo-data.js";
import { projectRoute } from "../../../foundation/project-management/src/client/ui/project-navigation.js";
import {
  initialTasks,
  chrysTasks,
} from "../../../domain/team-collaboration/src/client/ui/project-demo-data.js";
import {
  nodeStage,
  taskNodes,
  type DemoState,
} from "../../../domain/team-collaboration/src/client/ui/project-demo-state.js";
import { isTaskDraftIntent } from "../../../domain/team-collaboration/src/client/ui/demo-contract.js";
import { validateUiContribution } from "../../../../framework/client/ui/src/contracts/ui-contributions.js";
import { build } from "esbuild";
import type { Page } from "playwright"
import { once } from "node:events";
import { createServer } from "node:http";
import { layoutIdentity, layoutLabel, layoutPath, projectLayoutReply } from "./project-layout.fixture.js";

const projectScrollDiagnosticsScript = `(() => {
  const events = [], inputs = [];
  let pointer = null;
  function name(element) {
    return element ? element.tagName.toLowerCase() + (element.id ? '#' + element.id : '') +
      (typeof element.className === 'string' && element.className ? '.' + element.className.trim().split(/\\s+/).join('.') : '') +
      (element.hasAttribute('data-workspace-scroll') ? '[data-workspace-scroll]' : '') : null;
  }
  function metrics(element) {
    if (!element) return null;
    const rect = element.getBoundingClientRect(), css = getComputedStyle(element);
    return { element: name(element), top: element.scrollTop, left: element.scrollLeft,
      client: [element.clientWidth, element.clientHeight], scroll: [element.scrollWidth, element.scrollHeight],
      rect: [rect.x, rect.y, rect.width, rect.height], overflow: [css.overflowX, css.overflowY],
      scrollBehavior: css.scrollBehavior, position: css.position };
  }
  document.addEventListener('mousemove', event => { pointer = [event.clientX, event.clientY]; }, { passive: true, capture: true });
  for (const type of ['scroll', 'scrollend', 'wheel', 'keydown', 'keyup']) {
    document.addEventListener(type, event => {
      const target = event.target === document ? document.scrollingElement : event.target;
      const element = target instanceof Element ? target : null;
      const entry = { time: Math.round(performance.now()), type, target: name(element),
        top: element && element.scrollTop, left: element && element.scrollLeft };
      if (type === 'wheel') {
        pointer = [event.clientX, event.clientY];
        Object.assign(entry, { delta: [event.deltaX, event.deltaY], deltaMode: event.deltaMode, pointer });
      }
      if (type === 'keydown' || type === 'keyup') entry.key = event.key;
      events.push(entry); if (events.length > 64) events.shift();
      if (type === 'wheel' || type === 'keydown' || type === 'keyup') {
        inputs.push(entry); if (inputs.length > 12) inputs.shift();
      }
    }, { passive: true, capture: true });
  }
  globalThis.__projectScrollDiagnostics = { snapshot() {
    const owner = document.querySelector('[data-workspace-scroll]') || document.querySelector('.page-scroll');
    const ancestors = [];
    for (let element = owner; element; element = element.parentElement) ancestors.push(metrics(element));
    const hit = pointer ? document.elementFromPoint(pointer[0], pointer[1]) : null;
    return { view: location.search, viewport: [innerWidth, innerHeight], devicePixelRatio,
      userAgent: navigator.userAgent, pointer, hit: metrics(hit), active: metrics(document.activeElement),
      ownerAndAncestors: ancestors, document: metrics(document.scrollingElement), events, inputs };
  } };
})();`;

async function reportProjectScrollFailure(page: Page, test: string, error: unknown) {
  try {
    const snapshot = await page.evaluate("globalThis.__projectScrollDiagnostics.snapshot()");
    console.error("[PROJECT_LAYOUT_SCROLL_FAILURE] " + JSON.stringify({ test, error: String(error), snapshot }));
  } catch (diagnosticError) {
    console.error("[PROJECT_LAYOUT_SCROLL_FAILURE] " + JSON.stringify({ test, error: String(error), diagnosticError: String(diagnosticError) }));
  }
}

const projectLayoutBundleCache = new Map<string, Promise<{ outputFiles: [{ text: string }] }>>();
function getProjectLayoutBundle(graphTaskJson: string) {
  let pending = projectLayoutBundleCache.get(graphTaskJson);
  if (!pending) {
    pending = build({
      stdin: { contents: 'import { mountProjectLayoutFixture } from "./business/tests/integration/project-management/project-layout.fixture.tsx"; mountProjectLayoutFixture(' + graphTaskJson + ');', resolveDir: process.cwd(), loader: "tsx" },
      bundle: true, write: false, platform: "browser", format: "esm", define: { "process.env.NODE_ENV": '"test"' },
    }).then(res => ({ outputFiles: [{ text: res.outputFiles[0].text }] }));
    projectLayoutBundleCache.set(graphTaskJson, pending);
  }
  return pending;
}

async function projectLayoutBrowser(workReply?: (input: Record<string, unknown>, headers: Record<string, string | string[] | undefined>) => unknown, graphTask?: unknown) {
  const bundle = await getProjectLayoutBundle(JSON.stringify(graphTask ?? null));
  const calls: string[] = [], unexpected: string[] = [];
  let options = { readOnly: false, empty: false };
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    if (url.pathname === "/fixture.js") { response.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0].text); return; }
    if (url.pathname.startsWith("/api/otlp/")) { response.writeHead(200, { "content-type": "application/json" }).end("{}"); return; }
    if (url.pathname.startsWith("/api/bundles/")) {
      let body = ""; request.on("data", chunk => { body += String(chunk); }); request.on("end", async () => {
        try {
          const input = JSON.parse(body); calls.push(input.action);
          if (input.action !== "request-identity") assert.deepEqual(JSON.parse(String(request.headers["x-icode-expected-identity"])), layoutIdentity);
          const result = await (workReply ? workReply(input, request.headers) : projectLayoutReply(input, options));
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result }));
        } catch (error) { unexpected.push(String(error)); response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: String(error) })); }
      }); return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script type="module" src="/fixture.js"></script></html>');
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const browser = await launchTestBrowser();
  const page = await browser.newPage({ viewport: { width: 1196, height: 852 } }); page.setDefaultTimeout(6000);
  await page.addInitScript({ content: projectScrollDiagnosticsScript });
  return {
    page, calls, unexpected,
    async open(view: "list" | "content" | "settings" | "release" | "workspace" | "work" | "graph", next = { readOnly: false, empty: false }) {
      options = next; await page.goto(`${origin}/?view=${view}`);
      if (view === "work") { await page.getByRole("button", { name: "用 Agent 处理", exact: true }).waitFor(); return; }
      if (view === "graph") return;
      await page.getByRole("heading", { name: view === "workspace" ? "自有滚动工作区" : view === "release" ? "项目版本" : view === "list" ? "项目" : /多阶段协作平台/, exact: view !== "content" && view !== "settings" }).waitFor();
    },
    async close() { await browser.close(); await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }); },
  };
}

caseTest("delivery graph reads the exact historical definition and displays owners without migrating it", {
  category: "unit", reason: "Chromium renders the real delivery graph against the packed workflow provider, including its pinned manifest request and explicit rejection of changed source.", timeout: 30_000,
}, async () => {
  const { validateSource } = await import("../../../domain/collaboration-workflow/src/shared/validate.js");
  const { canonical, sha256 } = await import("../../../domain/collaboration-workflow/src/shared/source.js");
  const { packCollaborationWorkflow } = await import("../../../domain/collaboration-workflow/pack.js");
  const { observedTestContext } = await import("../../../../engineering/testing/observed-operation-flow.js");
  const source = await readFile("business/domain/collaboration-workflow/examples/feature.collaboration.txt", "utf8"), validated = validateSource(source);
  assert.ok(validated.valid);
  const historicalSource = source.replace("configuration: {}, guidance:", "skills: [], configuration: {}, guidance:");
  const manifest = structuredClone(validated.manifest);
  for (const standard of manifest.standards) Object.assign(standard, { skills: [] }); manifest.source.sha256 = sha256(historicalSource);
  const { manifestSha256: _hash, ...body } = manifest; manifest.manifestSha256 = sha256(canonical(body));
  const task = { taskId: "pinned-task", agreement: { title: "历史任务" }, workflow: { revision: 1, source: { text: historicalSource }, providerDocument: manifest,
    nodes: manifest.nodes.map(node => ({ nodeId: node.id, title: node.title })), edges: manifest.edges },
    nodes: manifest.nodes.map(node => ({ nodeId: node.id, participantIds: ["owner"], status: "ready" })) };
  const original = structuredClone(task), root = await mkdtemp(join(tmpdir(), "pinned-graph-")), observed = observedTestContext("pinned-graph");
  let fixture: Awaited<ReturnType<typeof projectLayoutBrowser>> | undefined;
  try {
    const artifact = await packCollaborationWorkflow("1.0.0", join(root, "artifact.json")), entry = join(root, "business.mjs");
    await writeFile(entry, artifact.files["business.js"]);
    await observed.context.plugin((await importFixtureModule(pathToFileURL(entry).href)).default);
    const service = observed.context.get("collaboration-workflow") as { call(input: unknown): Promise<unknown> };
    let tamper = false, layouts = 0;
    fixture = await projectLayoutBrowser(input => {
      if (input.action === "request-identity") return layoutIdentity;
      if (input.action === "directory") return [{ id: "owner", username: "demo-user" }];
      assert.equal(input.action, "definition.layout"); assert.deepEqual(input.manifest, manifest); layouts++;
      return service.call(tamper ? { ...input, source: String(input.source) + "\n" } : input);
    }, task);
    await fixture.open("graph");
    const clarify = fixture.page.getByRole("button", { name: "任务分析 可推进 负责人 demo-user", exact: true });
    await clarify.waitFor(); assert.equal(await clarify.getAttribute("aria-pressed"), "true");
    await fixture.page.getByRole("button", { name: "开发 可推进 负责人 demo-user", exact: true }).click();
    assert.equal(await fixture.page.locator("body").getAttribute("data-selected-node"), "develop");
    assert.deepEqual(task, original); assert.equal(layouts, 1);
    tamper = true; await fixture.page.reload();
    await fixture.page.getByRole("alert").filter({ hasText: "流程布局与任务已采用定义不匹配" }).waitFor();
    assert.equal(await fixture.page.getByRole("region", { name: "任务交付流程画布" }).count(), 0);
    assert.deepEqual(fixture.unexpected, []);
  } finally { await fixture?.close(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }); }
});

caseTest("reported session modal keeps failure reasons visible and retries only on explicit action", {
  category: "unit", reason: "Real work controls in Chromium receive controlled resume receipts; checks visible failure, original association, explicit retry, and that unknown results never masquerade as success.", timeout: 45_000,
}, async () => {
  const resumes: Record<string, unknown>[] = [];
  let status = "failed";
  const failure = "原 iCode 会话加载失败：原会话使用的模型配置已不存在。";
  const f = await projectLayoutBrowser((input, headers) => {
    if (input.action === "request-identity") return layoutIdentity;
    if (input.action === "delivery.session.list") return { sessions: [], states: [], completion: "unverified" };
    if (input.action === "work.session.list") return { contractVersion: 1, subject: layoutIdentity.subject, sessions: [{
      associationId: "original-association", subject: layoutIdentity.subject, projectId: "layout-project", operationId: "original-report", reportedAt: "2026-10-23T12:00:00Z",
      business: { componentId: "team-collaboration", purpose: "clarify", objects: [{ type: "task", id: "11111111-1111-4111-8111-111111111111" }, { type: "node", id: "clarify" }] },
      native: { adapterId: "chrys", instanceId: "/local/icode", environment: "local", sessionId: "original-session", cwd: "/original/project" }, source: {},
    }] };
    if (input.action === "work.session.resume") {
      assert.equal(headers["x-icode-business-call-timeout-ms"], "300000", "ReportedSession resume must request 300s budget");
      resumes.push(input);
      return { status, ...(status === "failed" ? { message: failure } : status === "already-open" ? { message: "已返回原 iCode 终端。" } : {}) };
    }
    throw new Error(`Unexpected work action: ${String(input.action)}`);
  });
  try {
    await f.open("work");
    await f.page.getByRole("button", { name: "用 Agent 处理", exact: true }).click();
    const modal = f.page.getByRole("dialog");
    await modal.getByRole("button", { name: "继续工作", exact: true }).click();
    await modal.getByRole("alert").filter({ hasText: failure }).waitFor();
    assert.equal(resumes.length, 1);
    assert.equal(resumes[0].associationId, "original-association");
    status = "already-open";
    await modal.getByRole("button", { name: /^重\s*试$/ }).click();
    await modal.waitFor({ state: "hidden" });
    assert.equal(resumes.length, 2);
    assert.notEqual(resumes[1].requestId, resumes[0].requestId);
    assert.equal(resumes[1].associationId, resumes[0].associationId);
    status = "resumed";
    await f.page.getByRole("button", { name: "用 Agent 处理", exact: true }).click();
    await modal.getByRole("button", { name: "继续工作", exact: true }).click();
    await modal.waitFor({ state: "hidden" });
    assert.equal(resumes.length, 3);
    assert.notEqual(resumes[2].requestId, resumes[1].requestId);
    status = "unknown";
    await f.page.getByRole("button", { name: "用 Agent 处理", exact: true }).click();
    await modal.getByRole("button", { name: "继续工作", exact: true }).click();
    await modal.getByRole("alert").filter({ hasText: "尚未确认" }).waitFor();
    await modal.getByRole("button", { name: "继续工作", exact: true }).click();
    assert.equal(resumes.length, 5);
    assert.equal(resumes[4].requestId, resumes[3].requestId);
    assert.deepEqual(f.unexpected, []);
  } finally { await f.close(); }
});
caseTest("iCode startup keeps in-flight writes out of the recovery banner and retains uncertain results", {
  category: "unit", reason: "Chromium runs the production launch modal, transport capture and recovery banner. A held response proves persistence without warning flashes; partial results remain recoverable after reload.", timeout: 45_000,
}, async () => {
  const owner = { adapterId: "chrys", instanceId: "/fixture/icode", environment: "local" };
  let partial = false, release: (() => void) | undefined, entered!: () => void;
  let arrival = new Promise<void>(resolve => { entered = resolve; });
  const started: Record<string, unknown>[] = [];
  const f = await projectLayoutBrowser(async input => {
    if (input.action === "request-identity") return layoutIdentity;
    if (input.action === "delivery.session.list") return { sessions: [], states: [], completion: "unverified" };
    if (input.action === "work.session.list") return { contractVersion: 1, subject: layoutIdentity.subject, sessions: [] };
    if (input.action === "project.get") return projectLayoutReply(input, { readOnly: false, empty: false });
    if (input.action === "collaboration.work.instances") return { contractVersion: 1, instances: [{ owner, name: "iCode fixture", selected: true, capability: { status: "supported" } }] };
    if (input.action === "binding.resolve") return { contractVersion: 1, subject: layoutIdentity.subject, valid: true, binding: { projectId: "layout-project", bindingId: "bound", revision: 1, root: "/fixture/project" } };
    if (input.action === "work.defaults") return { contractVersion: 1, owner, configuration: { role: "code", model: "test", roleLabel: "Code", modelLabel: "Test" } };
    if (input.action === "collaboration.work.prepare" || input.action === "collaboration.work.start") {
      const start = input.action.endsWith(".start");
      if (start) { started.push(input); await new Promise<void>(resolve => { release = resolve; entered(); }); }
      return { state: start && partial ? "partial" : "prepared", association: { associationId: "fixture-association" }, receipt: {
        contractVersion: 1, requestId: input.requestId, authority: { subject: layoutIdentity.subject, serviceBinding: layoutIdentity.serviceBindingId },
        intent: { projectId: "layout-project" }, preparation: "ready", launch: start ? "unknown" : "not-started", skills: [], diagnostics: [],
        association: { status: "not-recorded" }, ...(start && !partial ? { handoff: { kind: "terminal-requested", message: "fixture terminal request" } } : {}),
        materials: { delivery: "not-staged", submitted: "unverified", read: "unverified", adopted: "unverified", composerCurrent: "unverified" },
      } };
    }
    throw new Error(`Unexpected launch action: ${String(input.action)}`);
  });
  try {
    await f.open("work");
    await f.page.evaluate(`(() => {
      window.pendingBannerFlashes = 0;
      new MutationObserver(() => { if (document.querySelector('[aria-label="待核对写入"]')) window.pendingBannerFlashes++; }).observe(document.body, {subtree:true, childList:true});
    })()`);
    await f.page.getByRole("button", { name: "用 Agent 处理", exact: true }).click();
    await f.page.getByRole("button", { name: "开始工作", exact: true }).click();
    await arrival;
    await f.page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith("icode.project-ui.pending-write.v1:") && JSON.parse(localStorage.getItem(key)!).body.includes("collaboration.work.start")));
    assert.equal(await f.page.getByRole("region", { name: "待核对写入" }).count(), 0);
    assert.equal(await f.page.evaluate("window.pendingBannerFlashes"), 0);
    release!();
    await f.page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(await f.page.evaluate("window.pendingBannerFlashes"), 0);
    assert.equal(await f.page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("icode.project-ui.pending-write.v1:")).length), 0);
    partial = true; arrival = new Promise<void>(resolve => { entered = resolve; });
    await f.page.getByRole("button", { name: /^新\s*建$/ }).click();
    await f.page.getByRole("button", { name: "开始工作", exact: true }).click();
    await arrival;
    await f.page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith("icode.project-ui.pending-write.v1:") && JSON.parse(localStorage.getItem(key)!).body.includes("collaboration.work.start")));
    assert.equal(await f.page.getByRole("region", { name: "待核对写入" }).count(), 0);
    release!();
    const pending = f.page.getByRole("region", { name: "待核对写入" });
    await pending.waitFor();
    assert.equal(await pending.getByText("有 1 项操作结果待核对 · 查看详情").isVisible(), true);
    assert.equal(await pending.getByRole("button", { name: "显式重试原写入" }).isVisible(), false);
    await pending.locator("summary").first().click();
    assert.equal(await pending.getByRole("button", { name: "显式重试原写入" }).isVisible(), true);
    assert.equal(await pending.locator("code").count(), 1);
    await pending.locator("summary").first().click();
    assert.equal(await pending.getByRole("button", { name: "显式重试原写入" }).isVisible(), false);
    const original = await f.page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("icode.project-ui.pending-write.v1:")).map(key => localStorage.getItem(key)));
    assert.equal(original.length, 1);
    await f.page.reload();
    await f.page.getByRole("region", { name: "待核对写入" }).waitFor();
    assert.deepEqual(await f.page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("icode.project-ui.pending-write.v1:")).map(key => localStorage.getItem(key))), original);
    assert.equal(started.length, 2);
    assert.deepEqual(f.unexpected, []);
  } finally { release?.(); await f.close(); }
});

async function assertNoPageOverflow(page: Page) {
  const widths = await page.locator(".page-scroll").evaluate(element => ({ client: element.clientWidth, scroll: element.scrollWidth, document: document.documentElement.scrollWidth, viewport: innerWidth }));
  assert.ok(widths.scroll <= widths.client + 1, JSON.stringify(widths));
  assert.ok(widths.document <= widths.viewport + 1, JSON.stringify(widths));
}
async function scrollProjectByInput(page: Page) {
  const scroll = page.locator(".page-scroll");
  await scroll.evaluate(element => { element.scrollTop = 0; }); await scroll.focus();
  await waitForScrollEnd(scroll, () => page.keyboard.press("PageDown"), "down");
  await scroll.evaluate(element => { element.scrollTop = 0; });
  const box = (await scroll.boundingBox())!; await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.wheel(0, 100000);
  await page.waitForFunction(() => { const element = document.querySelector(".page-scroll")!; return element.scrollTop > 0 && element.scrollTop + element.clientHeight >= element.scrollHeight - 2; });
  assert.equal(await page.evaluate(() => document.scrollingElement!.scrollTop), 0, "native content scrolls without moving the document or application bar");
}

caseTest("native full-height workspace retains its own two-axis scroll owner", {
  category: "unit", reason: "Production shell CSS surrounds a synthetic bounded workspace; real input and geometry assertions cover nested scroll ownership and accessible toolbar/footer, not full real-canvas behavior.", timeout: 45_000,
}, async () => {
  const f = await projectLayoutBrowser();
  try {
    for (const viewport of [{ width: 1196, height: 852 }, { width: 640, height: 600 }]) {
      await f.page.setViewportSize(viewport); await f.open("workspace");
      const inner = f.page.getByRole("region", { name: "内部画布" }), toolbar = f.page.locator("[data-workspace-toolbar]"), footer = f.page.locator("[data-workspace-footer]");
      const toolbarBefore = (await toolbar.boundingBox())!, footerBefore = (await footer.boundingBox())!;
      const bounds = (await inner.boundingBox())!;
      assert.ok(bounds.height > 100 && bounds.width > 100, "the plugin owns a usable bounded viewport");
      assert.ok(toolbarBefore.y + toolbarBefore.height <= bounds.y + 1 && bounds.y + bounds.height <= footerBefore.y + 1);
      assert.ok(footerBefore.y + footerBefore.height <= viewport.height + 1, "the fixed workspace footer fits within the application viewport");
      assert.equal(await inner.evaluate(element => element.scrollHeight > element.clientHeight && element.scrollWidth > element.clientWidth), true, "both overflow axes belong to the inner viewport");
      await inner.focus();
      await waitForScrollEnd(inner, () => f.page.keyboard.press("PageDown"), "down");
      await f.page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2); await f.page.mouse.wheel(0, 100000);
      await f.page.waitForFunction(() => { const element = document.querySelector("[data-workspace-scroll]")!; return element.scrollTop + element.clientHeight >= element.scrollHeight - 2; });
      await f.page.mouse.wheel(100000, 0);
      await f.page.waitForFunction(() => { const element = document.querySelector("[data-workspace-scroll]")!; return element.scrollLeft > 0 && element.scrollLeft + element.clientWidth >= element.scrollWidth - 2; });
      const end = (await f.page.getByRole("button", { name: "画布末端操作", exact: true }).boundingBox())!;
      assert.ok(end.x >= bounds.x && end.y >= bounds.y && end.x + end.width <= bounds.x + bounds.width && end.y + end.height <= bounds.y + bounds.height, "wheel input reaches the actual bottom-right action without locator scrolling");
      await f.page.mouse.click(end.x + end.width / 2, end.y + end.height / 2);
      assert.equal(await f.page.locator("body").getAttribute("data-workspace-action"), "画布末端操作");
      assert.deepEqual(await toolbar.boundingBox(), toolbarBefore, "inner scrolling leaves the toolbar fixed");
      assert.deepEqual(await footer.boundingBox(), footerBefore, "inner scrolling leaves the footer fixed");
      for (const name of ["工作区工具操作", "工作区底部操作"]) {
        const box = (await f.page.getByRole("button", { name, exact: true }).boundingBox())!;
        assert.ok(box.y >= 0 && box.y + box.height <= viewport.height);
        await f.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        assert.equal(await f.page.locator("body").getAttribute("data-workspace-action"), name);
      }
      const outer = await f.page.locator(".page-scroll").evaluate(element => ({ top: element.scrollTop, left: element.scrollLeft, verticalOverflow: element.scrollHeight - element.clientHeight, horizontalOverflow: element.scrollWidth - element.clientWidth, documentTop: document.scrollingElement!.scrollTop, documentLeft: document.scrollingElement!.scrollLeft }));
      assert.deepEqual({ top: outer.top, left: outer.left, documentTop: outer.documentTop, documentLeft: outer.documentLeft }, { top: 0, left: 0, documentTop: 0, documentLeft: 0 });
      assert.ok(outer.verticalOverflow <= 1 && outer.horizontalOverflow <= 1, "outer page must not acquire a duplicate scroll range");
      await assertNoPageOverflow(f.page);
    }
    assert.deepEqual(f.calls, [], "synthetic scroll geometry does not issue business requests"); assert.deepEqual(f.unexpected, []);
  } catch (error) {
    await reportProjectScrollFailure(f.page, "native-workspace", error);
    throw error;
  } finally { await f.close(); }
});

caseTest("populated project layout keeps long content, creation forms, paths and release navigation reachable", {
  category: "unit", reason: "Chromium renders production project components and native shell CSS against isolated read-only endpoints; verifies actual wheel/keyboard scrolling, text bounds, responsive geometry and unchanged write guards.", timeout: 90_000,
}, async () => {
  const f = await projectLayoutBrowser();
  try {
    await f.open("settings"); await f.page.getByText(layoutPath, { exact: true }).waitFor();
    await assertNoPageOverflow(f.page); await scrollProjectByInput(f.page);
    const last = (await f.page.locator("summary").filter({ hasText: "添加项目资料" }).boundingBox())!;
    assert.ok(last.y >= 0 && last.y + last.height <= 852, "bottom project edit/resource actions are reachable by wheel");
    for (const width of [1196, 1440, 640]) {
      await f.page.setViewportSize({ width, height: 852 });
      await f.page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await assertNoPageOverflow(f.page);
      const path = f.page.locator("code").filter({ hasText: layoutPath });
      await assertLocatorText(path, layoutPath);
      assert.equal(await path.evaluate(element => { const parent = element.parentElement!.getBoundingClientRect(); return Array.from(element.getClientRects()).every(rect => rect.left >= parent.left - 1 && rect.right <= parent.right + 1); }), true, "every path line stays inside its card without truncating text");
      assert.equal(await path.locator("..").getByRole("button").count(), 1, "the complete path retains its explicit copy action");
    }
    await f.page.setViewportSize({ width: 1196, height: 852 });
    await f.open("list"); await f.page.locator("summary").filter({ hasText: "新建项目" }).click();
    await f.page.getByLabel("项目根目录", {exact:true}).waitFor(); assert.equal(await f.page.getByRole("button", {name:"创建项目",exact:true}).isDisabled(), true);
    await f.page.getByLabel("项目名称", { exact: true }).fill("unchanged-draft-name");
    await scrollProjectByInput(f.page);
    const create = (await f.page.getByRole("button", { name: "创建项目", exact: true }).boundingBox())!;
    assert.ok(create.y >= 0 && create.y + create.height <= 852, "the final create action is reachable without implicit locator scrolling");
    assert.equal(await f.page.getByLabel("项目名称", { exact: true }).inputValue(), "unchanged-draft-name");
    await f.page.locator("summary").filter({ hasText: "新建项目" }).click();
    await f.page.locator("summary").filter({ hasText: "新建项目" }).click();
    assert.equal(await f.page.getByLabel("项目名称", { exact: true }).inputValue(), "unchanged-draft-name", "native details preserves the draft when collapsed");
    await f.open("release");
    const versions = f.page.locator('aside[aria-label="项目版本"] button[aria-pressed]');
    await versions.first().click(); await f.page.getByRole("heading", { name: `${layoutLabel} 1`, exact: true }).waitFor();
    for (const width of [1196, 640]) {
      await f.page.setViewportSize({ width, height: 852 }); await assertNoPageOverflow(f.page);
      assert.equal(await versions.evaluateAll(elements => elements.every(element => { const box = element.getBoundingClientRect(); return element.scrollWidth <= element.clientWidth + 1 && [...element.querySelectorAll("strong,p,small")].every(child => [...child.getClientRects()].every(rect => rect.left >= box.left - 1 && rect.right <= box.right + 1)); })), true, "release labels and goals stay inside their own selection buttons");
    }
    await f.page.getByRole("button", { name: "下一页", exact: true }).click(); await versions.filter({ hasText: `${layoutLabel} 21` }).waitFor();
    await assertLocatorInnerText(versions.first(), /21/);
    assert.equal(await f.page.getByRole("button", { name: "下一页", exact: true }).isDisabled(), true);
    await f.page.getByRole("button", { name: "上一页", exact: true }).click();
    await f.page.waitForFunction(() => document.querySelectorAll('aside[aria-label="项目版本"] button[aria-pressed]').length === 3);
    await f.open("release", { readOnly: true, empty: false }); await versions.first().click();
    await f.page.getByRole("heading", { name: `${layoutLabel} 1`, exact: true }).waitFor();
    assert.equal(await f.page.getByRole("button", { name: /创建版本计划|编辑版本计划|添加特性/ }).count(), 0);
    await f.open("settings", { readOnly: true, empty: false });
    assert.equal(await f.page.locator("summary").filter({ hasText: /编辑项目信息|添加项目资料/ }).count(), 0);
    await f.open("list", { readOnly: false, empty: true });
    await assertLocatorText(f.page.locator(".navigation-empty"), "暂无项目");
    await f.page.locator("summary").filter({ hasText: "新建项目" }).click();
    await f.page.getByLabel("项目根目录", {exact:true}).waitFor(); assert.equal(await f.page.getByRole("button", {name:"创建项目",exact:true}).isDisabled(), true);
    assert.deepEqual(f.unexpected, []);
    assert.ok(f.calls.every(action => ["request-identity", "project.authority", "project.list", "project.get", "binding.list", "release.list", "release.get", "members", "directory"].includes(action)), "layout interactions must not dispatch a business write");
  } catch (error) {
    await reportProjectScrollFailure(f.page, "populated-project", error);
    throw error;
  } finally { await f.close(); }
});

caseTest('project creation refreshes the already mounted navigation without leaving the list', { category: 'unit', reason: 'Chromium mounts the independent production navigation and creation form; a successful original workspace write must invalidate both consumers of the authorized project index.', timeout: 30000 }, async () => {
  let created = false
  const f = await projectLayoutBrowser(input => {
    if (input.action === 'workspace.inspect') return { root: input.root, fingerprint: 'current-scan', repositories: [{ repositoryId: 'primary', identity: 'example.invalid/new', remoteUrl: 'https://example.invalid/new.git', directories: ['.'] }] }
    if (input.action === 'workspace.create') { created = true; return { state: 'succeeded', operationId: input.operationId } }
    return projectLayoutReply(input, { readOnly: false, empty: !created })
  })
  try {
    await f.open('list', { readOnly: false, empty: true })
    await f.page.locator('#navigation .navigation-empty').waitFor()
    await f.page.locator('summary').filter({ hasText: '新建项目' }).click()
    await f.page.getByLabel('项目根目录', { exact: true }).fill('/new-project')
    await f.page.getByRole('button', { name: '识别仓库', exact: true }).click()
    await f.page.getByRole('checkbox').first().waitFor()
    await f.page.locator('input[name="name"]').fill('导航新增项目')
    await f.page.getByRole('button', { name: '创建项目', exact: true }).click()
    await f.page.locator('#navigation a').first().waitFor()
    assert.equal(await f.page.locator('#navigation .navigation-empty').count(), 0)
    assert.equal(f.calls.filter(action => action === 'workspace.create').length, 1)
    assert.equal(new URL(f.page.url()).searchParams.get('view'), 'list')
    assert.deepEqual(f.unexpected, [])
  } finally { await f.close() }
})

caseTest("delivery overview preserves current submission identity and never presents reopened results as confirmed", {
  category: "unit", reason: "Protects the delivery overview against stale accepted conclusions after rework, another node's newer records, and unordered collaboration history.",
}, () => {
  const basis = { agreementRevision: 1, workflowRevision: 1, specification: { provider: "workflow", kind: "node-standard", id: "clarify", version: "1", digest: "a".repeat(64) }, inputs: [] };
  const value: Parameters<typeof deliveryNodeOverview>[0] = {
    node: { nodeId: "clarify", participantIds: ["alice", "bob"], confirmerIds: ["carol"], assignmentMode: "explicit", revision: 3, status: "confirmed", round: 1, currentResultId: "accepted" },
    results: [{ resultId: "accepted", nodeId: "clarify", actorId: "alice", version: 1, revision: 2, adoptionId: "basis", basis, draft: { summary: "Scope agreed", fields: {}, artifactIds: [], remainingIssues: [] }, status: "confirmed", confirmations: [], createdAt: "2026-10-22T01:00:00Z" }],
    contributions: [
      { contributionId: "new-progress", nodeId: "clarify", actorId: "bob", adoptionId: "basis", kind: "progress", text: "Checked acceptance criteria", resultIds: [], createdAt: "2026-10-22T03:00:00Z" },
      { contributionId: "old-progress", nodeId: "clarify", actorId: "alice", adoptionId: "basis", kind: "progress", text: "Read inputs", resultIds: [], createdAt: "2026-10-22T01:00:00Z" },
      { contributionId: "question", nodeId: "clarify", actorId: "alice", adoptionId: "basis", kind: "question", text: "Which viewport?", resultIds: [], createdAt: "2026-10-22T02:00:00Z" },
      { contributionId: "other-node", nodeId: "implement", actorId: "bob", adoptionId: "basis", kind: "progress", text: "Implementation started", resultIds: [], createdAt: "2026-10-22T04:00:00Z" },
    ],
  };
  const before = structuredClone(value), confirmed = deliveryNodeOverview(value);
  assert.equal(confirmed.progress?.contributionId, "new-progress");
  assert.equal(confirmed.question?.contributionId, "question");
  assert.equal(confirmed.conclusionStatus, "已确认");
  assert.deepEqual(value, before);
  assert.equal(deliveryNodeOverview({ ...value, node: { ...value.node, status: "rework", round: 2 } }).conclusionStatus, "待更新");
  const submitted = { ...value.results[0], resultId: "pending", version: 2, status: "submitted" as const };
  const pending = deliveryNodeOverview({ ...value, node: { ...value.node, status: "awaiting-confirmation", currentResultId: "pending" }, results: [submitted, ...value.results] });
  assert.equal(pending.result?.resultId, "pending");
  assert.equal(pending.conclusionStatus, "待确认");
  const unsubmitted = deliveryNodeOverview({ ...value, node: { ...value.node, status: "ready", currentResultId: undefined }, contributions: [] });
  assert.equal(unsubmitted.result, undefined);
  assert.equal(unsubmitted.conclusionStatus, "尚无结论");
  assert.equal(unsubmitted.progress, undefined);
  assert.throws(() => deliveryNodeOverview({ ...value, results: [] }), /当前成果缺失/);
  assert.throws(() => deliveryNodeOverview({ ...value, results: [{ ...value.results[0], nodeId: "implement" }] }), /当前成果缺失/);
});

caseTest(
  "project demo bundles declare public UI regions and preserve scoped task identities",
  {
    category: "unit",
    reason:
      "Builds the real Node business and browser UI artifact, checks channel-required business access and preserves the existing UI regions and task graph semantics.",
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "teams-project-ui-"));
    try {
      assert.equal(projectContractVersion, 1);
      const artifact = await packProjectManagement(
        "1.0.0-test",
        join(root, "artifact.json"),
      );
      assert.equal(artifact.manifest.uiApi, "13");
      assert.equal(
        artifact.manifest.dependencies?.some(
          (item) => item.componentId === "team-collaboration",
        ),
        false,
      );
      const modulePath = join(root, "business.mjs");
      await writeFile(modulePath, artifact.files["business.js"]);
      const module = (await importFixtureModule(
        pathToFileURL(modulePath).href,
      )) as { default(ctx: unknown): void };
      let service:
        | { version: string; health(): boolean; call(input: unknown): Promise<unknown> }
        | undefined;
      module.default({
        provide(id: string, value: typeof service) {
          assert.equal(id, "project-management");
          service = value;
        },
      });
      assert.equal(service!.version, "1.0.0-test");
      assert.equal(service!.health(), true);
      await assert.rejects(service!.call({ action: 'project.get', projectId: 'not-authorized-by-ui' }), /client plugin call contract is required/);

      for (const item of artifact.manifest.contributions)
        validateUiContribution(item, artifact.manifest.uiApi);
      assert.equal(
        artifact.manifest.contributions.find((item) => item.slot === "page")!
          .hostPage,
        "projects",
      );
      assert.equal(
        artifact.manifest.contributions.find((item) => item.slot === "page")!
          .title,
        "项目",
      );
      assert.ok(
        artifact.manifest.contributions.some(
          (item) =>
            item.slot === "region" && item.target === "navigation.projects",
        ),
      );
      assert.equal(projectRoute(), "#projects");
      assert.equal(projectRoute("teams"), "#projects?project=teams");
      assert.equal(
        projectRoute("chrys", "delivery"),
        "#projects?project=chrys&tab=delivery",
      );
      assert.equal(projectRoute("real-project", "delivery", "real-task", { nodeId: "node-one" }), "#projects?project=real-project&tab=delivery&selection=real-task&node=node-one");
      assert.match(artifact.files["ui.js"], /project\.experience/);
      assert.match(artifact.files["ui.js"], /project\.workflow-library/);
      assert.equal(Object.keys(projects).length, 2);
      assert.equal(
        getReleaseVersions("chrys").find((version) => version.name === "10.17")!
          .title,
        "Agent 列表与诊断",
      );
      assert.notEqual(
        getReleaseVersions("teams")[2].features[0].task,
        getReleaseVersions("chrys")[2].features[0].task,
      );
      assert.equal(
        new Set([...initialTasks, ...chrysTasks].map((task) => task.id)).size,
        initialTasks.length + chrysTasks.length,
      );
      for (const task of [...initialTasks, ...chrysTasks])
        assert.ok(task.criteria.length);
      const task = initialTasks.find((task) => task.id === "T104")!;
      assert.ok(
        taskNodes(task).includes("prep"),
        "parallel verification preparation is preserved",
      );
      const state = { nodeChanges: {}, feedback: {} } as DemoState;
      assert.equal(nodeStage(task, "review", state).status, "待 C 评审");
      assert.equal(
        nodeStage(task, "review", {
          ...state,
          nodeChanges: { "T104:review": "待补充" },
        }).status,
        "待补充",
      );
      assert.equal(
        isTaskDraftIntent({ type: "demo.task-draft", draft: task }),
        true,
      );
      assert.equal(
        isTaskDraftIntent({
          type: "demo.task-draft",
          draft: { ...task, criteria: [null] },
        }),
        false,
      );
      assert.equal(
        isTaskDraftIntent({ type: "service.task.create", draft: task }),
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

caseTest(
  "explicit project preview serves packed UI assets and rejects unrelated local paths",
  {
    category: "unit",
    reason:
      "Starts the actual loopback-only developer preview with an ephemeral port and checks its exact read-only routes.",
    timeout: 30000,
  },
  async () => {
    const previewDataDir = await mkdtemp(join(tmpdir(), "icode-project-ui-preview-"));
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "engineering/development/project-ui-preview.ts"],
      {
        cwd: new URL("../../../..", import.meta.url),
        env: { ...process.env, PROJECT_UI_PREVIEW_PORT: "0", PROJECT_UI_PREVIEW_DATA_DIR: previewDataDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    const closed = new Promise<void>((resolve) =>
      child.once("close", () => resolve()),
    );
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Preview did not become ready: " + output)),
          20000,
        );
        child.stdout.on("data", (data) => {
          output += String(data);
          const match = /http:\/\/127\.0\.0\.1:\d+\//.exec(output);
          if (match) {
            clearTimeout(timer);
            resolve(match[0]);
          }
        });
        child.stderr.on("data", (data) => {
          output += String(data);
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Preview exited ${code}: ${output}`));
        });
      });
      assert.match(await (await fetch(url)).text(), /id="root"/);
      const previewScript = await (await fetch(url + "preview.js")).text();
      assert.match(previewScript, /project-management/);
      assert.match(previewScript, /onToggleTheme: toggleTheme/);
      assert.match(previewScript, /project-preview-tools/);
      assert.doesNotMatch(previewScript, /\/reference\.html/);
      assert.equal((await fetch(url + "reference.html")).status, 404);
      const bundle = await fetch(url + "bundles/project-management/ui.js");
      assert.equal(bundle.status, 200);
      assert.match(await bundle.text(), /project\.experience/);
      assert.equal(
        (
          await fetch(url + "api/bundles/project-management/call", {
            method: "POST",
          })
        ).status,
        404,
      );
      assert.equal((await fetch(url + "AGENTS.md")).status, 404);
    } finally {
      child.kill("SIGINT");
      await closed;
      await rm(previewDataDir, { recursive: true, force: true });
    }
  },
);

caseTest(
  "project iCode sessions preserve original bindings through resume, draft return and reload",
  {
    category: "unit",
    reason:
      "Exercises the UI demo session model and real namespaced storage boundary; no CLI or service action is invoked.",
  },
  () => {
    const initial = initialICodeState("teams");
    assert.equal(unfinishedCount(initial), 2);
    const original = initial.jobs[1],
      snapshot = structuredClone(original.context);
    const another = {
      ...snapshot,
      target: { ...snapshot.target, node: "build" },
    };
    another.key = workKey(another.target);
    assert.equal(matchingSession(initial, another), undefined);
    const resumed = resumeSession(initial, original.id);
    assert.equal(resumed.jobs.length, 3);
    assert.equal(resumed.jobs[1].session, original.session);
    assert.deepEqual(resumed.jobs[1].context, snapshot);
    const started = beginSession(resumed, another);
    another.title = "later selection";
    assert.notEqual(started.jobs[0].context.title, another.title);
    assert.deepEqual(started.jobs[2].context, snapshot);
    const returned = returnSessionDraft(started, original.id);
    assert.equal(unfinishedCount(returned), 2);
    assert.equal(
      returned.jobs.find((item) => item.id === original.id)!.result,
      true,
    );
    assert.deepEqual(
      returned.jobs.find((item) => item.id === original.id)!.context,
      snapshot,
    );
    const decoded = decodeICodeState(
      JSON.parse(JSON.stringify(returned)),
      "teams",
    );
    assert.deepEqual(decoded, returned);
    assert.equal(initial.jobs[1].status, "waiting");
    assert.throws(
      () => beginSession(initial, initialICodeState("chrys").jobs[0].context),
      /其他项目/,
    );
    assert.throws(() => decodeICodeState(returned, "chrys"), /格式无效/);
    const damaged = structuredClone(returned);
    damaged.jobs[0].context.target.node = "another";
    assert.throws(() => decodeICodeState(damaged, "teams"), /上下文无效/);
    assert.throws(() => returnSessionDraft(initial, original.id), /进行中/);
  },
);
caseTest(
  "project demo persistence keeps projects isolated and exposes corrupt records and failed writes",
  {
    category: "unit",
    reason:
      "Uses the actual storage commit path, verifies a fresh store restores associations and a failed write cannot replace in-memory state.",
  },
  () => {
    const saved = new Map<string, string>();
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage",
    );
    let fail = false;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (fail) throw new Error("storage denied");
          saved.set(key, value);
        },
      },
    });
    try {
      const options = {
        namespace: "test-project-sessions",
        decode: decodeICodeState,
      };
      const first = createDemoSessions(initialICodeState, options),
        initial = first.read("teams"),
        job = initial.jobs[0];
      first.change("teams", (state) => resumeSession(state, job.id));
      const restored = createDemoSessions(initialICodeState, options);
      assert.equal(restored.read("teams").jobs[0].session, job.session);
      assert.equal(restored.read("teams").jobs[0].resumes, 1);
      assert.equal(restored.read("chrys").jobs[0].resumes, 0);
      fail = true;
      assert.throws(
        () =>
          first.change("teams", (state) => returnSessionDraft(state, job.id)),
        /storage denied/,
      );
      assert.equal(first.read("teams").jobs[0].status, "working");
      saved.set("test-project-sessions:teams", "{");
      assert.throws(
        () => createDemoSessions(initialICodeState, options).read("teams"),
        SyntaxError,
      );
    } finally {
      if (descriptor)
        Object.defineProperty(globalThis, "localStorage", descriptor);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  },
);

caseTest(
  "returning to a release session is idempotent and preserves business completion state",
  {
    category: "unit",
    reason:
      "Regression for the real release-selection effect write loop; validates the production source restoration transition and absent feature failure.",
  },
  () => {
    const state = initialDemoState("teams"),
      versions = getReleaseVersions("teams");
    const target = {
      page: "release" as const,
      version: "10.17",
      phase: "post" as const,
      feature: versions.find((version) => version.name === "10.17")!.features[0]
        .id,
    };
    const selected = selectReleaseTarget(state, target, versions);
    assert.equal(selected.featureId, target.feature);
    assert.equal(selected.featureOpen, true);
    assert.equal(
      selectReleaseTarget(selected, target, versions),
      selected,
      "replayed selection must not schedule another write",
    );
    assert.equal(selected.tasks, state.tasks);
    assert.equal(selected.nodeChanges, state.nodeChanges);
    assert.equal(selected.confirmations, state.confirmations);
    assert.equal(selected.published, state.published);
    const overall = selectReleaseTarget(
      selected,
      { page: "release", version: "10.10", phase: "post" },
      versions,
    );
    assert.equal(overall.featureId, null);
    assert.equal(overall.featureOpen, false);
    assert.throws(
      () =>
        selectReleaseTarget(state, { ...target, feature: "missing" }, versions),
      /特性不存在/,
    );
    assert.throws(
      () =>
        selectReleaseTarget(state, { ...target, version: "missing" }, versions),
      /版本不存在/,
    );
  },
);

import type { UiMountContext } from '../../../../framework/client/ui/src/contracts/ui.js';
import { ownerCall, settleRead, committed, definiteWriteRejection, readRequestIdentity, replayPending, ProjectRequestError } from '@icode-teams/plugin-sdk/ui/workspace';
import { captureWrite, listPending, readPending, clearPending, UnsentWriteError, type PendingStorage } from '@icode-teams/plugin-sdk/ui/workspace';
import { invalidateProjectIndex, projectIndex, projectRead } from '../../../foundation/project-management/src/client/ui/project-real-client.js';

class UiPendingStorage implements PendingStorage {
  values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}
const uiIdentity = { contractVersion: 1 as const, subject: "subject-one", serviceBindingId: `sha256:${"a".repeat(64)}` };
function uiTransport(reply: unknown, sent: string[], signal = new AbortController().signal): UiMountContext {
  return {
    regionInput: { requestIdentity: uiIdentity }, contributionId: 'test-real-project', device: 'local', preview: false, signal,
    setDirty() {}, reportError(error) { throw error; },
    observation: {
      async tracedJson<T>(_name: string, _input: RequestInfo | URL, init?: RequestInit) {
        sent.push(String(init?.body)); return { response: new Response(null, { status: 200 }), value: reply as T };
      },
      async tracedFetch() { throw new Error('unexpected unstructured fetch'); },
      async observeBrowserOperation(_name, _attributes, body) { return body({ event() {} }); },
    },
  };
}
caseTest('separately bundled project UIs distinguish live writes from interrupted durable intents', {
  category: 'unit', reason: 'Loads two independently bundled copies of the production capture module on one document event target; completion, abort, reload and unrelated request identities must remain distinct.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pending-write-bundles-'));
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const browserWindow = new EventTarget();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browserWindow });
  try {
    const bundle = await build({ stdin: { contents: 'export * from "./packages/plugin-sdk/src/ui/workspace/pending-writes.ts";', resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'esm' });
    await writeFile(join(root, 'owner.mjs'), bundle.outputFiles[0].text);
    await writeFile(join(root, 'shell.mjs'), bundle.outputFiles[0].text);
    const owner = await importFixtureModule(pathToFileURL(join(root, 'owner.mjs')).href);
    const shell = await importFixtureModule(pathToFileURL(join(root, 'shell.mjs')).href);
    const storage = new UiPendingStorage(), controller = new AbortController();
    const command = { action: 'project.launch.start', projectId: 'project-one', requestId: 'same-request' };
    const guard = owner.captureWrite(controller.signal, storage, uiIdentity.subject, 'launch-scope', command.requestId, uiIdentity, 'requestId');
    owner.beforeOwnerDispatch(controller.signal, 'team-collaboration', JSON.stringify(command), uiIdentity);
    const entry = shell.readPending(storage, 'launch-scope');
    assert.equal(shell.isPendingWriteActive(entry), true);
    assert.equal(shell.listPending(storage, uiIdentity.subject).length, 1, 'live writes stay durable');
    assert.equal(shell.isPendingWriteActive({ ...entry, operationId: 'another-request' }), false);
    assert.equal(shell.isPendingWriteActive({ ...entry, principal: 'another-subject' }), false);
    assert.equal(shell.isPendingWriteActive({ ...entry, requestIdentity: { ...uiIdentity, serviceBindingId: `sha256:${'b'.repeat(64)}` } }), false);
    let abortNotified = false;
    browserWindow.addEventListener('project-pending-writes-changed', () => { if (!shell.isPendingWriteActive(entry)) abortNotified = true; });
    controller.abort();
    assert.equal(shell.isPendingWriteActive(entry), false);
    assert.equal(abortNotified, true);
    assert.deepEqual(shell.readPending(storage, 'launch-scope'), entry);
    guard.dispose();
    const secondSignal = new AbortController().signal;
    const second = owner.captureWrite(secondSignal, storage, uiIdentity.subject, 'launch-scope', command.requestId, uiIdentity, 'requestId');
    owner.beforeOwnerDispatch(secondSignal, 'team-collaboration', JSON.stringify(command), uiIdentity);
    const secondEntry = shell.readPending(storage, 'launch-scope');
    assert.equal(shell.isPendingWriteActive(entry), true);
    Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
    assert.equal(shell.isPendingWriteActive(entry), false, 'a new document must reveal an interrupted intent');
    assert.deepEqual(shell.readPending(storage, 'launch-scope'), secondEntry, 'reload preserves the latest capture, including its own timestamp');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: browserWindow });
    second.dispose();
    assert.equal(shell.isPendingWriteActive(entry), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window');
    await rm(root, { recursive: true, force: true });
  }
});

caseTest('real project UI preserves exact pending writes across reload and rejects a replacement command', {
  category: 'unit', reason: 'Runs the real owner HTTP adapter and durable UI intent capture; an unknown result must retain the exact original IDs and command body without rebuilding it.',
}, async () => {
  const storage = new UiPendingStorage(), sent: string[] = [], signal = new AbortController().signal;
  const context = uiTransport({ result: { contractVersion: 1, operationId: 'op-one', result: { discussionId: 'discussion-one' } } }, sent);
  let built = 0;
  const build = () => { built++; return { action: 'collaboration.discussion.create', contractVersion: 1, projectId: 'project-one', operationId: 'op-one', discussionId: 'discussion-one', inputs: [{ sourceId: 'source-one', inputId: 'input-one', digest: 'a'.repeat(64) }], background: '原始背景', expectedOutput: '交付结论' }; };
  const guard = captureWrite(signal, storage, 'subject-one', 'subject-one:discussion', 'op-one', uiIdentity);
  await ownerCall(context, 'requirement-intake', build(), signal); guard.dispose();
  const recovered = readPending(storage, 'subject-one:discussion')!;
  await replayPending(context, recovered, new AbortController().signal);
  assert.equal(built, 1); assert.equal(sent.length, 2); assert.equal(sent[0], sent[1]);
  assert.equal(JSON.parse(sent[1]).discussionId, 'discussion-one');
  assert.equal(listPending(storage, 'different-subject').length, 0);
  const replacement = captureWrite(signal, storage, 'subject-one', recovered.scope, 'op-one', uiIdentity);
  await assert.rejects(ownerCall(context, 'requirement-intake', { ...JSON.parse(recovered.body), discussionId: 'replacement' }, signal), UnsentWriteError);
  assert.equal(sent.length, 2); assert.equal(readPending(storage, recovered.scope)!.body, recovered.body); replacement.dispose();
  clearPending(storage, recovered.scope, recovered.operationId);
  assert.equal(readPending(storage, recovered.scope), null);
});
caseTest('real project UI blocks dispatch on intent storage failure and exposes invalid owner responses', {
  category: 'unit', reason: 'A failed local intent save must precede all network effects; corrupt data, missing response envelopes, unsupported versions and partial business writes remain explicit failures.',
}, async () => {
  const storage = new UiPendingStorage(), sent: string[] = [], signal = new AbortController().signal;
  storage.setItem = () => { throw new Error('storage denied'); };
  const guard = captureWrite(signal, storage, 'subject-one', 'subject-one:write', 'op-one', uiIdentity);
  await assert.rejects(ownerCall(uiTransport({ result: {} }, sent), 'project-management', { action: 'project.create', projectId: 'p', operationId: 'op-one' }, signal), /尚未发送/);
  assert.deepEqual(sent, []); guard.dispose();
  await assert.rejects(ownerCall(uiTransport({ value: [] }, sent), 'project-management', { action: 'project.list' }, signal), /缺少结果/);
  assert.throws(() => projectRead({ contractVersion: 2 }), /版本不受支持/);
  assert.throws(() => committed({ state: 'partial' }), /尚未确认/);
  assert.throws(() => committed({ state: 'outcome-unknown' }), ProjectRequestError);
  assert.throws(() => committed({ associationRepair: { status: "failed", message: "owner index unknown" } }), ProjectRequestError);
  const corrupt = new UiPendingStorage(); corrupt.values.set('icode.project-ui.pending-write.v1:bad', '{broken');
  assert.throws(() => readPending(corrupt, 'bad'), SyntaxError);
});
caseTest('real project UI retires late reads when the selected project or object changes', {
  category: 'unit', reason: 'Uses the production async completion boundary with controlled deferred responses; aborted old successes and failures cannot enter the new project view.',
}, async () => {
  const events: string[] = [], first = new AbortController(), second = new AbortController();
  let resolveOld!: (value: string) => void;
  const old = settleRead(() => new Promise<string>(resolve => { resolveOld = resolve; }), first.signal, value => events.push(value), () => events.push('old-error'));
  first.abort();
  await settleRead(async () => 'new-project', second.signal, value => events.push(value), () => events.push('new-error'));
  resolveOld('old-project'); await old;
  await settleRead(async () => { throw new Error('late old request failed'); }, first.signal, () => events.push('old-success'), () => events.push('old-error'));
  assert.deepEqual(events, ['new-project']);
});

caseTest('real project UI refuses cross-Service replay and does not downgrade an unsupported bound host', {
  category: 'unit', reason: 'The same subject/project on another Service must not receive an original unknown write. Mixed old-host/new-account support and HTTP408 preserve the original guard, IDs and body without ordinary-call fallback.',
}, async () => {
  const storage = new UiPendingStorage(), sent: string[] = [], signal = new AbortController().signal;
  const context = uiTransport({ result: {} }, sent);
  const capture = captureWrite(signal, storage, uiIdentity.subject, 'bound-intent', 'op-bound', uiIdentity);
  await ownerCall(context, 'project-management', { action: 'project.update', operationId: 'op-bound', projectId: 'same-project', expectedRevision: 4, definition: { name: 'original' } }, signal);
  capture.dispose();
  const original = readPending(storage, 'bound-intent')!;
  const changed = { ...context, regionInput: { requestIdentity: { ...uiIdentity, serviceBindingId: `sha256:${'b'.repeat(64)}` } } };
  await assert.rejects(replayPending(changed, original, new AbortController().signal), /account-request-identity-changed/);
  assert.equal(sent.length, 1);
  assert.equal(listPending(storage, uiIdentity.subject, 'same-project', `sha256:${'b'.repeat(64)}`).length, 0);
  const routes: string[] = [], guards: string[] = [];
  let status = 404;
  const unsupported = { ...context, observation: { ...context.observation!, async tracedJson<T>(_name: string, input: RequestInfo | URL, init?: RequestInit) {
    routes.push(String(input)); guards.push(new Headers(init?.headers).get('x-icode-expected-identity')!);
    if (String(input).endsWith('/account-access/call')) return { response: new Response(null, { status: 200 }), value: { result: uiIdentity } as T };
    assert.equal(init?.body, original.body);
    return { response: new Response(null, { status }), value: { error: status === 404 ? 'route not found: call-bound' : 'request timeout' } as T };
  } } };
  assert.deepEqual(await readRequestIdentity(unsupported, new AbortController().signal), uiIdentity);
  for (const failure of [404, 408]) {
    status = failure;
    await assert.rejects(replayPending(unsupported, original, new AbortController().signal), error => error instanceof ProjectRequestError && error.status === status && !definiteWriteRejection(error));
  }
  assert.deepEqual(routes, ['/api/bundles/account-access/call', '/api/bundles/project-management/call-bound', '/api/bundles/project-management/call-bound']);
  assert.equal(guards[0], null);
  assert.ok(guards.slice(1).every(value => value === JSON.stringify(uiIdentity)));
  assert.equal(readPending(storage, 'bound-intent')!.body, original.body);
  assert.deepEqual(readPending(storage, 'bound-intent')!.requestIdentity, uiIdentity);
  assert.equal(definiteWriteRejection(new ProjectRequestError('account-request-identity-changed', 400, true)), false);
  const coreWrapped = { ...context, observation: { ...context.observation!, async tracedJson<T>() {
    return { response: new Response(null, { status: 400 }), value: { error: 'business request failed (409): cursor scope or authorization changed; obtain a new snapshot', status: 409, code: 'snapshot-required' } as T };
  } } };
  await assert.rejects(
    ownerCall(coreWrapped, 'team-collaboration', { contractVersion: 1, action: 'task.changes.list', scope: { projectId: 'p', taskId: 't' }, input: { cursor: 'c', limit: 20 } }, new AbortController().signal),
    error => error instanceof ProjectRequestError && error.status === 409 && error.code === 'snapshot-required',
  );
});

import { continueWorkCommand, prepareWorkCommand, workReadCommand } from '../../../domain/team-collaboration/src/client/ui/project-real-work-api.js';
import type { RealWorkReply } from '../../../domain/team-collaboration/src/client/ui/project-real-work-api.js';
import type { DirectoryBinding } from '@icode-teams/plugin-sdk/foundation/workspace';
caseTest('real project UI preserves original work bindings and uses only the selected business Owner', {
  category: 'unit', reason: 'Exercises production command builders across discussion, node and release work. Resuming keeps original native instance, directory and configuration; unknown/partial/unsaved identities must not allocate a continuation.',
}, () => {
  const target = { kind: 'task-node' as const, projectId: 'project-one', taskId: 'task-one', nodeId: 'node-one', title: '任务节点' };
  const owner = { adapterId: 'original-adapter', instanceId: 'original-instance', environment: 'local' as const };
  const directory = { bindingId: 'directory-original', expectedRevision: 7 };
  const original = { partial: false, associationId: 'stable-association', receipt: { native: { ...owner, sessionId: 'native-original', cwd: '/original' }, launch: 'confirmed', association: { status: 'saved', id: 'stable-association' }, intent: { owner, directory, configuration: { role: 'original-role', model: 'original-model' } } } } as unknown as RealWorkReply;
  const job = { associationId: 'stable-association', requestId: 'original-request', target, needsCheck: false };
  const continued = continueWorkCommand(target, 'continuation-request', job, original);
  assert.equal(continued.componentId, 'team-collaboration');
  assert.equal(continued.command.action, 'collaboration.work.prepare');
  assert.deepEqual('directory' in continued.command && continued.command.directory, directory);
  assert.deepEqual('owner' in continued.command && continued.command.owner, owner);
  assert.deepEqual('configuration' in continued.command && continued.command.configuration, original.receipt.intent.configuration);
  assert.deepEqual('mode' in continued.command && continued.command.mode, { kind: 'continue', receiptId: 'original-request', associationId: 'stable-association' });
  for (const unsafe of [{ ...original, partial: true }, { ...original, receipt: { ...original.receipt, launch: 'unknown' as const } }, { ...original, receipt: { ...original.receipt, association: { status: 'not-recorded' as const } } }]) assert.throws(() => continueWorkCommand(target, 'new-request', job, unsafe), /未核验/);
  const release = { kind: 'release' as const, projectId: 'project-one', versionId: 'version-one', jobKind: 'verify-feature' as const, releaseId: 'release-one', featureId: 'feature-one', title: '特性核对' };
  const prepared = prepareWorkCommand(release, 'new-release-request', owner, { bindingId: 'binding', revision: 3 } as DirectoryBinding, 'new-association', { role: 'selected-role', model: 'selected-model' });
  assert.equal(prepared.componentId, 'team-collaboration');
  assert.deepEqual('association' in prepared.command && prepared.command.association, { associationId: 'new-association', expectedRevision: 0 });
  assert.deepEqual('selection' in prepared.command && prepared.command.selection, { kind: 'release', projectId: 'project-one', versionId: 'version-one', jobKind: 'verify-feature', releaseId: 'release-one', featureId: 'feature-one' });
  assert.equal(Object.hasOwn(prepared.command, 'context'), false); assert.equal(Object.hasOwn(prepared.command, 'expectedAuthority'), false);
  const discussion = { kind: 'discussion' as const, projectId: 'project-one', discussionId: 'discussion-one', revision: 5, title: '讨论' };
  assert.equal(workReadCommand(discussion, 'reconcile', job).componentId, 'requirement-intake');
  const discussionContinuation = continueWorkCommand(discussion, 'continued-discussion', { ...job, target: discussion }, { ...original, associationRevision: 4 });
  assert.deepEqual(discussionContinuation, { componentId: 'requirement-intake', command: { action: 'discussion.work.continue', projectId: 'project-one', discussionId: 'discussion-one', requestId: 'continued-discussion', expectedRevision: 5, associationId: 'stable-association', expectedAssociationRevision: 4 } });
  assert.equal(Object.hasOwn(discussionContinuation.command, 'configuration'), false);
});

caseTest('real project UI loads named children for the existing project entry through bound reads', {
  category: 'unit', reason: 'Runs the real index loader used by navigation and overview: names/IDs come from authorized projects and identity drift stops the sequence without any demo-data substitution.',
}, async () => {
  const paths: string[] = [], actions: string[] = [];
  invalidateProjectIndex();
  let projectSubject = uiIdentity.subject;
  const project = { contractVersion: 1, subject: uiIdentity.subject, project: { projectId: 'real-project-id', teamId: 'real-team', revision: 1, name: '真实项目名称', description: '来源于项目 Owner', repositories: [{ repositoryId: 'repo', identity: 'host/org/repo', remoteUrl: 'https://host/org/repo' }], resources: [] }, permissions: { read: true, write: false } };
  const context = uiTransport({}, []);
  const unbound = { ...context, state: projectStateFixture(uiIdentity, "real-team"), regionInput: undefined };
  context.observation!.tracedJson = async <T>(_name: string, path: RequestInfo | URL, init?: RequestInit) => {
    paths.push(String(path));
    const command = JSON.parse(String(init?.body)); actions.push(command.action);
    if (command.action !== 'request-identity') assert.equal(new Headers(init?.headers).get('x-icode-expected-identity'), JSON.stringify(uiIdentity));
    const result = command.action === 'request-identity' ? uiIdentity : command.action === 'project.authority' ? { contractVersion: 1, subject: uiIdentity.subject } : { contractVersion: 1, projects: [{ ...project, subject: projectSubject }] };
    return { response: new Response(null, { status: 200 }), value: { result } as T };
  };
  const index = await projectIndex(unbound, new AbortController().signal);
  assert.deepEqual(index.projects.map(item => [item.project.projectId, item.project.name]), [['real-project-id', '真实项目名称']]);
  assert.deepEqual(actions, ['project.list']);
  assert.deepEqual(paths, ['/api/bundles/project-management/call-bound']);
  actions.length = 0; paths.length = 0;
  const cached = await projectIndex(unbound, new AbortController().signal);
  assert.deepEqual(cached.projects.map(item => item.project.projectId), ['real-project-id']);
  assert.deepEqual(actions, [], 'recent project index reuses the cached list and public identity snapshot');
  invalidateProjectIndex(); actions.length = 0; paths.length = 0;
  const [concurrentA, concurrentB] = await Promise.all([
    projectIndex(unbound, new AbortController().signal),
    projectIndex(unbound, new AbortController().signal),
  ]);
  assert.deepEqual(concurrentA.projects.map(item => item.project.projectId), ['real-project-id']);
  assert.deepEqual(concurrentB.projects.map(item => item.project.projectId), ['real-project-id']);
  assert.equal(actions.filter(action => action === 'request-identity').length, 0);
  assert.equal(actions.filter(action => action === 'project.list').length, 1, 'concurrent readers share one project list request');
  invalidateProjectIndex();
  projectSubject = 'other-subject'; paths.length = 0; actions.length = 0;
  await assert.rejects(projectIndex(unbound, new AbortController().signal), /读取项目期间账号已变化/);
  assert.deepEqual(actions, ['project.list']);
  invalidateProjectIndex(); projectSubject = uiIdentity.subject;
  const normalRead = context.observation!.tracedJson;
  let replaced = false;
  context.observation!.tracedJson = async <T>(name: string, path: RequestInfo | URL, init?: RequestInit) => {
    const command = JSON.parse(String(init?.body));
    if (command.action === 'project.list' && !replaced) {
      replaced = true;
      return new Promise((_, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
        queueMicrotask(invalidateProjectIndex);
      });
    }
    return normalRead<T>(name, path, init);
  };
  assert.equal((await projectIndex(unbound, new AbortController().signal)).projects[0].project.name, '真实项目名称');
  assert.equal(replaced, true, 'an internally replaced observation is re-read instead of rendered as a project failure');

});

import { decodeWorkReply, repairWorkCommand, workAvailability, workWaitingMessage } from '../../../domain/team-collaboration/src/client/ui/project-real-work-api.js';
import { missionPage, missionResourceBody, resourceOutputs, missionOverview } from '../../../domain/team-collaboration/src/client/ui/project-real-mission-api.js';
import type { TaskNodeDefinition } from '../../../domain/team-collaboration/contracts/contract.js';
const missionTarget = { kind: 'mission' as const, projectId: 'real-project', missionId: '62089582-e9c6-417a-bd25-4d5eaea5ac00', title: '持续调研', intent: '调研并保留资料' };
const missionWorkId = '3fbb44b5-da03-4947-8735-bf142bd09b11';
function missionReply() {
  return { state: 'prepared', work: { projectId: missionTarget.projectId, missionId: missionTarget.missionId, workId: missionWorkId, actorId: uiIdentity.subject, revision: 4, intent: '原始工作意图', attempts: [{ requestId: 'original-request', localReference: { requestId: 'original-request' }, launch: 'not-started', association: { status: 'not-recorded' } }] }, receipt: {
    contractVersion: 1, requestId: 'original-request', authority: { subject: uiIdentity.subject, serviceBinding: 'fixed-service' },
    intent: { projectId: missionTarget.projectId, owner: { adapterId: 'chrys', instanceId: 'isolated', environment: 'local' }, directory: { bindingId: 'original-dir', expectedRevision: 7 }, configuration: { role: 'same-role', model: 'same-model' }, business: { objects: [{ type: 'mission', id: missionTarget.missionId }, { type: 'work', id: missionWorkId }] } },
    preparation: 'verification-required', launch: 'not-started', skills: [], diagnostics: [], association: { status: 'not-recorded' },
    hook: { status: 'ready', mechanism: 'native-hooks', sessionPersisted: 'unverified' },
    materials: { delivery: 'hook-entry-returned', submitted: 'unverified', read: 'unverified', adopted: 'unverified', composerCurrent: 'unverified' },
  } };
}
caseTest('Mission UI accepts native Hook evidence without promising preparation reading or adoption', {
  category: 'unit', reason: 'Runs the real response consumer and action guard for verification-required, unknown, terminal observation, association failure, restored identity mismatch and hook failure.',
}, () => {
  const raw = missionReply();
  const value = decodeWorkReply(raw, missionTarget, 'original-request', uiIdentity.subject);
  assert.equal(value.receipt.preparation, 'verification-required'); assert.equal(value.receipt.materials.delivery, 'hook-entry-returned');
  assert.equal(value.receipt.materials.read, 'unverified'); assert.equal(value.receipt.materials.adopted, 'unverified');
  assert.equal(workAvailability(value).canStart, true); assert.equal(workAvailability(value).requiresVerification, true);
  const unknown = { ...value, receipt: { ...value.receipt, launch: 'unknown' as const } };
  assert.equal(workAvailability(unknown).canStart, false); assert.equal(workAvailability(unknown).canContinue, false); assert.equal(workAvailability(unknown).canReconcile, true);
  const confirmed = { ...value, receipt: { ...value.receipt, launch: 'confirmed' as const, native: { adapterId: 'chrys', instanceId: 'isolated', environment: 'local' as const, sessionId: 'restored', cwd: '/original' }, association: { status: 'saved' as const, id: missionWorkId } } };
  assert.equal(workAvailability(confirmed).canContinue, true);
  assert.equal(workAvailability({ ...confirmed, partial: true }).canContinue, false);
  assert.equal(workAvailability({ ...confirmed, receipt: { ...confirmed.receipt, diagnostics: [{ code: 'session-mismatch', message: 'wrong restored identity' }] } }).canContinue, false);
  assert.equal(workAvailability({ ...value, receipt: { ...value.receipt, hook: undefined } }).canStart, true);
  assert.equal(workAvailability({ ...confirmed, receipt: { ...confirmed.receipt, association: { status: 'failed' } } }).canReconcile, false);
  assert.throws(() => decodeWorkReply({ ...raw, work: { ...raw.work, missionId: 'different-mission' } }, missionTarget, 'original-request', uiIdentity.subject), /身份/);
  assert.throws(() => decodeWorkReply({ ...raw, receipt: { ...raw.receipt, materials: { ...raw.receipt.materials, read: 'verified' } } }, missionTarget, 'original-request', uiIdentity.subject), /不匹配/);
});
caseTest('Mission UI continuation and repair retain original work request instance directory and intent', {
  category: 'unit', reason: 'Exercises the exact public launch builders; continuation is a new request on the original work, while unknown/association repair reconciles the original request and never prepares or starts another session.',
}, () => {
  const value = decodeWorkReply(missionReply(), missionTarget, 'original-request', uiIdentity.subject);
  const confirmed = { ...value, receipt: { ...value.receipt, launch: 'confirmed' as const, native: { adapterId: 'chrys', instanceId: 'isolated', environment: 'local' as const, sessionId: 'restored', cwd: '/original' }, association: { status: 'saved' as const, id: missionWorkId } } };
  const job = { target: missionTarget, associationId: missionWorkId, requestId: 'original-request', needsCheck: false };
  const next = continueWorkCommand(missionTarget, 'explicit-continuation', job, confirmed).command;
  assert.equal(next.action, 'mission.launch.prepare');
  assert.ok('workId' in next && next.workId === missionWorkId);
  assert.ok('intent' in next && next.intent === '原始工作意图');
  assert.deepEqual('owner' in next && next.owner, value.receipt.intent.owner); assert.deepEqual('directory' in next && next.directory, value.receipt.intent.directory); assert.deepEqual('configuration' in next && next.configuration, value.receipt.intent.configuration);
  assert.equal('expectedRevision' in next && next.expectedRevision, 4);
  assert.deepEqual('mode' in next && next.mode, { kind: 'continue', receiptId: 'original-request', associationId: missionWorkId });
  assert.deepEqual(repairWorkCommand(missionTarget, job, value, 'unused-operation'), workReadCommand(missionTarget, 'reconcile', job));
  assert.equal(repairWorkCommand(missionTarget, job, value, 'unused-operation').command.action, 'mission.launch.reconcile');
  assert.throws(() => continueWorkCommand(missionTarget, 'different-request', job, value), /未核验/);
});
caseTest('Mission UI reads immutable versions and never replaces adopted D2 with directory D3', {
  category: 'unit', reason: 'Runs the production read adapter through the bound transport. It requests the exact D2 reference, rejects a D3 substitution and invalid pagination, and serializes only explicit named outputs.',
}, async () => {
  const fixed = { resourceId: missionWorkId, version: 2, digest: 'b'.repeat(64) }, draft = { ...fixed, version: 3, digest: 'c'.repeat(64) };
  const sent: string[] = [];
  const response = { resource: fixed, summary: '已确认 D2', sections: [{ id: 'design', title: '设计', content: 'D2 固定正文' }], complete: true, notReturned: [], reading: 'returned', adoption: 'not-recorded' };
  const context = uiTransport({ result: response }, sent);
  assert.equal((await missionResourceBody(context, missionTarget.projectId, missionTarget.missionId, fixed, context.signal)).sections[0].content, 'D2 固定正文');
  assert.deepEqual(JSON.parse(sent[0]).resource, fixed);
  await assert.rejects(missionResourceBody(uiTransport({ result: { ...response, resource: draft } }, []), missionTarget.projectId, missionTarget.missionId, fixed, context.signal), /版本不匹配/);
  assert.throws(() => missionPage({ items: [], complete: false, nextCursor: 'more' }, value => value), /分页/);
  assert.throws(() => missionPage({ items: [fixed], complete: true, nextCursor: 'more' }, value => value), /分页/);
  const definition = { outputResources: { design: { required: true } } } as unknown as TaskNodeDefinition;
  assert.throws(() => resourceOutputs(new FormData(), definition), /固定版本/);
  const form = new FormData(); form.set('resource:design', JSON.stringify(fixed));
  assert.deepEqual(resourceOutputs(form, definition), { design: fixed });
  const mission = { ...missionTarget, missionId: missionTarget.missionId, revision: 1, title: '调研', goal: '继续调研', ownerId: uiIdentity.subject, participantIds: [], sources: [], lifecycle: 'open' };
  const overview = await missionOverview(uiTransport({ result: { contractVersion: 1, subject: uiIdentity.subject, mission, formalAgreement: 'not-confirmed', delivery: null, changeCursor: 'fixed-cursor' } }, []), missionTarget.projectId, missionTarget.missionId, uiIdentity.subject, context.signal);
  assert.equal(overview.delivery, null); assert.equal(overview.formalAgreement, 'not-confirmed');
});

import { workConfigurationOptions, selectedWorkConfiguration, boundWorkSettings, selectedWorkInstance, savedContextWorkCommand, startBoundWork, startExistingWork } from '../../../domain/team-collaboration/src/client/ui/project-real-work-api.js';
caseTest('node start reads the manager selection and current project binding without discovery-order guesses', {
  category: 'unit', reason: 'Runs the production startup read adapter against public owners, preserves exact selected binding revisions, and rejects mismatched principals, owners and invalid directories before preparing work.',
}, async () => {
  const owner = { adapterId: 'chrys', instanceId: 'selected', environment: 'local' as const };
  const instance = { owner, name: 'iCode', selected: true, capability: { status: 'supported' as const } };
  const target = { kind: 'task-node' as const, projectId: 'project-one', taskId: 'task-one', nodeId: 'node-one', title: '需求澄清' };
  assert.equal(selectedWorkInstance([{ ...instance, selected: false }, instance]), instance);
  for (const instances of [[], [{ ...instance, selected: false }], [instance, instance], [{ ...instance, disabledReason: '停用' }]]) assert.throws(() => selectedWorkInstance(instances));
  const binding = { projectId: target.projectId, bindingId: 'current-binding', revision: 7, root: '/project' };
  const responses = [
    { contractVersion: 1, instances: [instance] },
    { contractVersion: 1, subject: uiIdentity.subject, project: { projectId: target.projectId, repositories: [{ repositoryId: 'primary' }] } },
    { contractVersion: 1, valid: true, subject: uiIdentity.subject, binding },
    { contractVersion: 1, owner, configuration: { role: 'code', model: 'model', roleLabel: 'Code', modelLabel: 'Model' } },
  ];
  const read = async (values: unknown[]) => {
    const sent: unknown[] = [], context = uiTransport({}, []);
    context.observation!.tracedJson = async <T>(_name: string, _path: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body))); return { response: new Response(null, { status: 200 }), value: { result: values[sent.length - 1] } as T };
    };
    return { settings: await boundWorkSettings(context, target, uiIdentity.subject, context.signal), sent };
  };
  const result = await read(responses);
  assert.deepEqual(result.settings.directory, binding);
  assert.deepEqual(result.settings.configuration, { role: 'code', model: 'model' });
  assert.deepEqual(result.sent, [{ action: 'collaboration.work.instances', selection: { kind: 'task-node', projectId: target.projectId, taskId: target.taskId, nodeId: target.nodeId } }, { action: 'project.get', projectId: target.projectId }, { action: 'binding.resolve', projectId: target.projectId }, { action: 'work.defaults', owner }]);
  await assert.rejects(read([responses[0], { ...responses[1], subject: 'other' }]));
  await assert.rejects(read([responses[0], responses[1], { contractVersion: 1, valid: false, diagnostic: '目录已变化' }]));
  await assert.rejects(read([...responses.slice(0, 3), { ...responses[3], owner: { ...owner, instanceId: 'replacement' } }]));
});
caseTest('one confirmation prepares and starts the same request while blocked preparation never starts', {
  category: 'unit', reason: 'Exercises the actual prepare/start transport sequence with the same work identity and frozen configuration; partial or blocked preparation must stop before the native launch boundary.',
}, async () => {
  const raw = missionReply(), owner = raw.receipt.intent.owner as { adapterId: string; instanceId: string; environment: 'local' };
  const settings = { instance: { owner, name: 'iCode', selected: true, capability: { status: 'supported' as const } }, directory: { bindingId: 'original-dir', revision: 7, root: '/project' } as DirectoryBinding, configuration: { role: 'same-role', model: 'same-model' }, roleLabel: 'Code', modelLabel: 'Model' };
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new UiPendingStorage() });
  try {
  for (const blocked of [false, true]) {
    const sent: Array<Record<string, unknown>> = [], context = uiTransport({}, []);
    context.observation!.tracedJson = async <T>(_name: string, _path: RequestInfo | URL, init?: RequestInit) => {
      const command = JSON.parse(String(init?.body)); sent.push(command);
      const reply = structuredClone(raw);
      if (blocked) reply.receipt.preparation = 'blocked';
      return { response: new Response(null, { status: 200 }), value: { result: reply } as T };
    };
    await startBoundWork(context, missionTarget, uiIdentity.subject, settings, 'original-request', missionWorkId, context.signal);
    assert.deepEqual(sent.map(c => c.action), blocked ? ['mission.launch.prepare'] : ['mission.launch.prepare', 'mission.launch.start']);
    assert.ok(sent.every(c => c.requestId === 'original-request' && c.workId === missionWorkId));
  }
  const savedWork={provenance:'client-reported-local-handle' as const,workId:missionWorkId,projectId:missionTarget.projectId,actorId:uiIdentity.subject,revision:8,purpose:'Continue the original matters',selection:{stage:'inputs' as const,inputs:[],sourceIds:[]},links:[{kind:'discussion' as const,id:'saved-discussion',revision:2}],continuation:'Saved scope and unresolved question',attempts:[],reservedRequestId:'original-request',bindingDigest:'a'.repeat(64),createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  const original={...decodeWorkReply(raw,missionTarget,'original-request',uiIdentity.subject),associationId:missionWorkId,projectWork:savedWork};
  const next=savedContextWorkCommand({kind:'project-stage',projectId:missionTarget.projectId,title:'Current entry',purpose:'A different current selection',selection:{stage:'content',inputs:[],sourceIds:[]}},'new-native-request',settings,original);
  assert.equal(next.command.action,'project.launch.prepare');
  if(next.command.action!=='project.launch.prepare')throw new Error('Wrong project command');
  assert.equal(next.command.workId,savedWork.workId);assert.equal(next.command.expectedRevision,8);assert.equal(next.command.requestId,'new-native-request');
  assert.deepEqual(next.command.selection,savedWork.selection);assert.equal(next.command.purpose,savedWork.purpose);assert.deepEqual(next.command.mode,{kind:'new'});
  } finally { if (storage) Object.defineProperty(globalThis, 'localStorage', storage); else Reflect.deleteProperty(globalThis, 'localStorage'); }
});
caseTest('node confirmation resumes and starts once with original bindings and retains the request after lost acknowledgement', {
  category: 'unit', reason: 'Runs the production continuation transport used by the launch modal: one confirmation reaches start, a lost start response replays the identical request, and unknown or blocked receipts never allocate a replacement session.',
}, async () => {
  const target = { kind: 'task-node' as const, projectId: missionTarget.projectId, taskId: missionTarget.missionId, nodeId: 'clarify', title: '需求澄清' };
  const raw = missionReply();
  const originalRaw = { ...raw, association: { associationId: missionWorkId }, receipt: { ...raw.receipt, launch: 'confirmed', native: { ...raw.receipt.intent.owner, sessionId: 'original-native', cwd: '/original' }, association: { status: 'saved', id: missionWorkId } } };
  const original = decodeWorkReply(originalRaw, target, 'original-request', uiIdentity.subject);
  const job = { target, requestId: 'original-request', associationId: missionWorkId, needsCheck: false };
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new UiPendingStorage() });
  try {
    for (const scenario of ['success', 'blocked', 'partial', 'lost-start'] as const) {
      const sent: Array<Record<string, unknown>> = [], context = uiTransport({}, []);
      const continuationRequestId = `continue-${scenario}`;
      context.observation!.tracedJson = async <T>(_name: string, _path: RequestInfo | URL, init?: RequestInit) => {
        const command = JSON.parse(String(init?.body)); sent.push(command);
        if (scenario === 'lost-start' && command.action === 'collaboration.work.start' && sent.length === 2) throw new Error('lost start response');
        const started = command.action === 'collaboration.work.start';
        const reply = { ...originalRaw, state: scenario === 'partial' ? 'partial' : 'prepared', receipt: { ...originalRaw.receipt, requestId: continuationRequestId, preparation: scenario === 'blocked' ? 'blocked' : 'verification-required', launch: started ? 'confirmed' : 'not-started' } };
        return { response: new Response(null, { status: 200 }), value: { result: reply } as T };
      };
      const launch = () => startExistingWork(context, job, uiIdentity.subject, original, continuationRequestId, context.signal);
      if (scenario === 'lost-start') await assert.rejects(launch(), /lost start response/);
      const reply = await launch();
      assert.deepEqual(sent.map(command => command.action), scenario === 'lost-start' ? ['collaboration.work.prepare', 'collaboration.work.start', 'collaboration.work.prepare', 'collaboration.work.start'] : scenario === 'blocked' || scenario === 'partial' ? ['collaboration.work.prepare'] : ['collaboration.work.prepare', 'collaboration.work.start']);
      assert.ok(sent.every(command => command.requestId === continuationRequestId));
      assert.deepEqual(sent[0].mode, { kind: 'continue', receiptId: job.requestId, associationId: job.associationId });
      assert.deepEqual(sent[0].owner, original.receipt.intent.owner);
      assert.deepEqual(sent[0].directory, original.receipt.intent.directory);
      assert.deepEqual(sent[0].configuration, original.receipt.intent.configuration);
      assert.deepEqual(sent[0].selection, { kind: 'task-node', projectId: target.projectId, taskId: target.taskId, nodeId: target.nodeId });
      if (scenario === 'lost-start') { assert.deepEqual(sent[0], sent[2]); assert.deepEqual(sent[1], sent[3]); }
      assert.equal(reply.receipt.launch, scenario === 'blocked' || scenario === 'partial' ? 'not-started' : 'confirmed');
    }
    const unknownRaw = { ...originalRaw, receipt: { ...originalRaw.receipt, launch: 'unknown' } };
    const unknown = decodeWorkReply(unknownRaw, target, job.requestId, uiIdentity.subject);
    const sent: string[] = [], context = uiTransport({ result: unknownRaw }, sent);
    await startExistingWork(context, job, uiIdentity.subject, unknown, 'must-not-prepare', context.signal);
    assert.deepEqual(sent.map(body => JSON.parse(body).action), ['collaboration.work.reconcile']);
    assert.equal(JSON.parse(sent[0]).requestId, job.requestId);
    await assert.rejects(startExistingWork(context, { ...job, associationId: 'different' }, uiIdentity.subject, original, 'must-not-prepare', context.signal), /不匹配/);
    assert.equal(sent.length, 1);
  } finally { if (storage) Object.defineProperty(globalThis, 'localStorage', storage); else Reflect.deleteProperty(globalThis, 'localStorage'); }
});
caseTest('terminal requests do not wait for session association or poll the page', {
  category: 'unit', reason: 'Terminal acknowledgement and business reporting are separate: a requested terminal must not enable another start or require association repair.',
}, async () => {
  const raw = missionReply();
  const requested = decodeWorkReply({ ...raw, receipt: { ...raw.receipt, launch: 'unknown', hook: undefined, handoff: { kind: 'terminal-requested', message: 'opened' } } }, missionTarget, 'original-request', uiIdentity.subject);
  assert.equal(workAvailability(requested).canStart, false);
  assert.equal(workAvailability(requested).canReconcile, false);
  assert.equal(workAvailability(requested).canContinue, false);
  assert.match(workWaitingMessage(requested), /CLI/);
  const sent: string[] = [], context = uiTransport({}, sent);
  await assert.rejects(startExistingWork(context, { target: missionTarget, requestId: 'original-request', associationId: missionWorkId, needsCheck: false }, uiIdentity.subject, requested, 'new-attempt', context.signal), /暂不能启动/);
  assert.equal(sent.length, 0);
});
caseTest('work preparation requires explicit native options and freezes role and model for every new target', {
  category: 'unit', reason: 'Runs the public native.options consumer and all new prepare builders. Missing, empty, malformed or stale selections cannot become empty/default configuration; prepared values cannot follow later picker edits.',
}, async () => {
  const owner = { adapterId: 'chrys', instanceId: 'selected-instance', environment: 'local' as const }, sent: string[] = [];
  const context = uiTransport({ result: { options: { roles: [{ id: 'real-role', label: '真实角色' }], models: [{ id: 'real-model', label: '真实模型' }] } } }, sent);
  const options = await workConfigurationOptions(context, owner, context.signal);
  assert.deepEqual(JSON.parse(sent[0]), { action: 'native.call', owner, command: { action: 'native.options' } });
  for (const [role, model] of [['', 'real-model'], ['real-role', ''], ['old-instance-role', 'real-model']]) assert.throws(() => selectedWorkConfiguration(options, role, model), /当前实例/);
  assert.throws(() => selectedWorkConfiguration({ roles: [], models: [] }, 'real-role', 'real-model'), /当前实例/);
  for (const response of [{}, { options: { roles: null, models: [] } }, { options: { roles: [{ id: '', label: 'bad' }], models: [] } }, { options: { roles: [], models: [{ id: 'same', label: '1' }, { id: 'same', label: '2' }] } }]) await assert.rejects(workConfigurationOptions(uiTransport({ result: response }, []), owner, context.signal));
  assert.deepEqual(await workConfigurationOptions(uiTransport({ result: { options: { roles: [], models: [] } } }, []), owner, context.signal), { roles: [], models: [] });
  const configuration = selectedWorkConfiguration(options, 'real-role', 'real-model'), binding = { bindingId: 'binding', revision: 1 } as DirectoryBinding;
  const targets = [missionTarget, { kind: 'discussion' as const, projectId: 'p', discussionId: 'discussion', revision: 3, title: '讨论' }, { kind: 'task-node' as const, projectId: 'p', taskId: 'task', nodeId: 'node', title: '节点' }, { kind: 'release' as const, projectId: 'p', versionId: 'version', jobKind: 'prepare-release' as const, title: '发布' }];
  for (const target of targets) {
    const prepared = prepareWorkCommand(target, 'request', owner, binding, missionWorkId, configuration);
    assert.deepEqual('configuration' in prepared.command && prepared.command.configuration, { role: 'real-role', model: 'real-model' });
    configuration.role = 'later-picker-value';
    assert.deepEqual('configuration' in prepared.command && prepared.command.configuration, { role: 'real-role', model: 'real-model' });
    configuration.role = 'real-role';
    assert.throws(() => prepareWorkCommand(target, 'missing', owner, binding, missionWorkId, {} as { role: string; model: string }), /明确选择/);
  }
});
caseTest('switching native option owners discards late results and failures from the old instance', {
  category: 'unit', reason: 'Exercises the same production settleRead cancellation guard used by the owner-keyed picker. A cancelled native.options response or error cannot overwrite the replacement owner options.',
}, async () => {
  const old = new AbortController(), current = new AbortController(), applied: string[] = [];
  let resolveOld!: (value: unknown) => void;
  const context = uiTransport({}, []);
  context.observation!.tracedJson = async <T>(_name: string, _path: RequestInfo | URL, init?: RequestInit) => {
    const command = JSON.parse(String(init?.body));
    if (command.owner.instanceId === 'old') return await new Promise<{ response: Response; value: T }>(resolve => { resolveOld = value => resolve(value as { response: Response; value: T }); });
    return { response: new Response(null, { status: 200 }), value: { result: { options: { roles: [{ id: 'new-role', label: 'New' }], models: [{ id: 'new-model', label: 'New' }] } } } as T };
  };
  const first = settleRead(signal => workConfigurationOptions(context, { adapterId: 'chrys', instanceId: 'old', environment: 'local' }, signal), old.signal, value => applied.push(value.roles[0].id), () => applied.push('old-error'));
  old.abort();
  await settleRead(signal => workConfigurationOptions(context, { adapterId: 'chrys', instanceId: 'new', environment: 'local' }, signal), current.signal, value => applied.push(value.roles[0].id), () => applied.push('new-error'));
  resolveOld({ response: new Response(null, { status: 200 }), value: { result: { options: { roles: [{ id: 'old-role', label: 'Old' }], models: [] } } } }); await first;
  await settleRead(signal => workConfigurationOptions(uiTransport({ result: { options: null } }, []), { adapterId: 'chrys', instanceId: 'old', environment: 'local' }, signal), old.signal, () => applied.push('old'), () => applied.push('late-error'));
  assert.deepEqual(applied, ['new-role']);
});

caseTest("project header keeps navigation reachable with long names and narrow windows", {
  category: "unit", reason: "Chromium exercises the shared project header with realistic long labels and a constrained host width.", timeout: 30_000,
}, async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import React, { useState } from 'react'; import { createRoot } from 'react-dom/client';
    import { ProjectHeaderNavigation, ProjectSunkHeader } from './business/foundation/project-management/src/client/ui/project-header';
    function App() { const [page, setPage] = useState('templates'); const view = {
      teams: [{ id: 't', name: '一个很长的团队名称用来确认完整名称提示' }], teamId: 't',
      projects: [{ id: 'p', name: '一个很长的项目名称用来确认完整名称提示' }], projectId: 'p', projectName: '一个很长的项目名称用来确认完整名称提示',
      page, tabs: true, readOnly: false, onTeam() {}, onProject() {}, onBack() {}, onPage: setPage, onICode() {}, onAssistant() {}
    }; return <><ProjectHeaderNavigation view={view} /><ProjectSunkHeader view={view} /></> } createRoot(document.getElementById('root')).render(<App />);
  ` }, bundle: true, write: false, platform: "browser", format: "iife" });
  const browser = await launchTestBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 480, height: 800 } });
    await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const compactTitle = page.getByRole('button', { name: '打开项目导航' });
    await compactTitle.waitFor();
    await assertLocatorInnerText(compactTitle, '一个很长的项目名称用来确认完整名称提示 · 任务模板');
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.getByRole('combobox', { name: '当前团队', exact: true }).waitFor();
    const widths = await page.getByLabel('项目上下文导航', { exact: true }).locator('.ant-select').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width));
    assert.equal(widths.length, 2);
    assert.ok(widths[0] > 60 && widths[0] <= 200 && widths[1] > 60 && widths[1] <= 240, `long context names stay bounded: ${JSON.stringify(widths)}`);
    for (const name of ["项目概览", "任务管理", "任务协作", "项目设置"]) {
      const tab = page.getByRole("tab", { name, exact: true }); await tab.click(); assert.equal(await tab.getAttribute("aria-selected"), "true");
    }
    await page.getByLabel("当前团队").hover();
    await page.getByRole("tooltip").filter({ hasText: "一个很长的团队名称" }).waitFor();
    await page.setViewportSize({ width: 480, height: 800 });
    const menu = page.getByRole("button", { name: "打开项目导航" }); await menu.focus(); await page.keyboard.press("Enter");
    const task = page.getByRole("tooltip").getByRole("tab", { name: "任务管理", exact: true }); await task.click(); assert.equal(await task.getAttribute("aria-selected"), "true");
  } finally { await browser.close(); }
});

import { UiStateRuntime } from '../../../../framework/client/ui/src/ui-state-runtime.js';
import { UiNavigationController } from '../../../../framework/client/ui/src/ui-navigation.js';
import { readyUiState, type UiPluginConfig, type UiStateRef } from '../../../../framework/client/ui/src/contracts/ui-state.js';
import { accountIdentityState } from '../../../foundation/account-access/src/contract.js';
import { teamSelectionState } from '../../../foundation/team-groups/src/contract.js';
import { projectSelectionState } from '@icode-teams/plugin-sdk/foundation/workspace';
import { installAccountIdentity, uiExtensions as accountExtensions } from '../../../foundation/account-access/src/client/ui/identity-provider.js';
import { installTeamSelection, uiExtensions as teamExtensions } from '../../../foundation/team-groups/src/client/ui/selection-provider.js';
import { loadLiveProject } from '../../../foundation/project-management/src/client/ui/project-live-client.js';
import { installProjectSelection, uiExtensions as projectExtensions } from '../../../foundation/project-management/src/client/ui/selection-provider.js';

caseTest('account team and project providers commit one authorized work scope and isolate cancelled or replaced observations', {
  category: 'unit', reason: 'Runs the real plugin provider chain with controlled identity and authorization HTTP replies; verifies the public cross-plugin contract and request fencing without changing service data.', timeout: 30_000,
}, async () => {
  const runtime = new UiStateRuntime(), values = new Map<string, string>();
  const memory = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } };
  let subject: string | null = 'alice', service = 'a', username = 'Alice';
  const reads: string[] = [];
  let groups = ['a', 'b'], denied = false, networkFailed = false, allow = true;
  let slow: { entered(): void; wait: Promise<void> } | undefined;
  let slowStatus: { entered(): void; wait: Promise<void> } | undefined;
  let slowGroups: { entered(): void; wait: Promise<void> } | undefined;
  const identity = () => ({ contractVersion: 1 as const, subject: subject!, serviceBindingId: `sha256:${service.repeat(64)}` });
  const accepted: string[] = [];
  const controller = new UiNavigationController(runtime.prepareNavigation.bind(runtime), async () => allow, next => { accepted.push(next.hash) });
  const observation = {
    async observeBrowserOperation<T>(_name: string, _attributes: Record<string, string | number | boolean>, body: (operation: { event(): void }) => Promise<T>) { return body({ event() {} }) },
    async tracedFetch() { throw new Error('unexpected untyped transport') },
    async tracedJson<T>(_name: string, path: RequestInfo | URL, init?: RequestInit): Promise<{ response: Response; value: T }> {
      const command = JSON.parse(String(init?.body));
      let result: unknown, status = 200;
      if (String(path).endsWith('/call-bound') && new Headers(init?.headers).get('x-icode-expected-identity') !== JSON.stringify(identity())) return { response: new Response(null, { status: 409 }), value: { error: 'account-request-identity-changed' } as T };
      if (networkFailed && command.action === 'list') return { response: new Response(null, { status: 503 }), value: { error: 'fixture network failed' } as T };
      reads.push(command.action);
      if (command.action === 'status') {
        result = { account: subject ? { userId: subject, username } : null };
        if (slowStatus) { const captured = slowStatus; slowStatus = undefined; captured.entered(); await captured.wait }
      }
      else if (command.action === 'request-identity') result = identity();
      else if (command.action === 'list') {
        result = groups.map(id => ({ id, name: id, ownerUserId: subject, ownerUsername: username, myRole: 'owner', memberCount: 1, createdAt: '2026-11-06' }));
        if (slowGroups) { const captured = slowGroups; slowGroups = undefined; captured.entered(); await captured.wait }
      }
      else if (command.action === 'binding.list') result = { contractVersion: 1, bindings: [], selection: { revision: 0, bindingId: null } };
      else if (command.action === 'project.get' || command.action === 'project.list') {
        command.projectId ??= 'pa';
        if (slow) { const captured = slow; slow = undefined; captured.entered(); await captured.wait }
        result = { contractVersion: 1, subject, project: { projectId: command.projectId, teamId: command.projectId === 'public' ? 'outside' : command.projectId === 'pa' ? 'a' : 'b', revision: 1, name: command.projectId, description: '', businessOwnerId: 'alice', visibility: command.projectId === 'public' ? 'public' : 'team', repositories: [{ repositoryId: 'primary', remoteUrl: 'https://example.invalid/repo', identity: 'example/repo' }], resources: [] }, permissions: { read: true, write: command.projectId !== 'public' } };
        if (command.action === 'project.list') result = { contractVersion: 1, projects: [result] };
      } else if (command.action === 'project.access.resolve') {
        if (denied) { status = 403; result = undefined }
        else { const member = command.projectId !== 'public'; result = { contractVersion: 1, subject, projectId: command.projectId, teamId: member ? command.projectId === 'pa' ? 'a' : 'b' : 'outside', projectRevision: 1, businessOwnerId: 'alice', visibility: member ? 'team' : 'public', access: member ? 'member' : 'public', rolesRevision: 0, roleIds: member ? ['owner'] : [], capabilities: member ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : [], permissions: { read: true, contribute: member, manage: member, loadContext: member } } }
      } else throw new Error(`unexpected action ${command.action}`);
      return { response: new Response(null, { status }), value: (status === 200 ? { result } : { error: 'fixture permission denied' }) as T };
    },
  };
  const leases = [runtime.prepare('account-access', accountExtensions), runtime.prepare('team-groups', teamExtensions), runtime.prepare('project-management', projectExtensions)];
  const config = (index: number): UiPluginConfig => ({ register: () => () => {}, signal: leases[index].controller.signal, state: leases[index].access, observation, provide: leases[index].provide.bind(leases[index]), onRefresh: leases[index].onRefresh.bind(leases[index]), navigation: leases[index].navigation.bind(leases[index]), navigate: controller });
  const settle = async <T>(ref: UiStateRef<T, any>) => {
    if (runtime.read(ref).status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { dispose(); reject(new Error(`provider did not become ready: ${ref.id}`)) }, 2000);
      const dispose = runtime.subscribe(() => { const value = runtime.read(ref); if (value.status === 'ready') { clearTimeout(timer); dispose(); resolve() } else if (value.status === 'failed') { clearTimeout(timer); dispose(); reject(new Error(value.error)) } });
    });
  };
  const readTeam = () => readyUiState(leases[1].access, teamSelectionState);
  const readProject = () => readyUiState(leases[2].access, projectSelectionState);
  const invalid: unknown[] = [];
  const unsubscribe = runtime.subscribe(() => {
    const team = runtime.read(teamSelectionState), project = runtime.read(projectSelectionState);
    if (project.status === 'ready' && project.value.scope && (team.status !== 'ready' || project.value.identityRevision !== team.value.identityRevision || project.value.teamSelectionRevision !== team.value.selectionRevision || project.value.scope.access === 'member' && project.value.scope.teamId !== team.value.teamId)) invalid.push({ team, project });
  });
  try {
    installAccountIdentity(config(0)); runtime.activate(leases[0]);
    installTeamSelection(config(1), memory); runtime.activate(leases[1]);
    installProjectSelection(config(2)); runtime.activate(leases[2]);
    await settle(projectSelectionState);
    assert.equal(readTeam().teamId, undefined, 'loading a member list never selects its first team');
    allow = false;
    assert.equal(await controller.go('#projects?team=a&project=pa'), false);
    assert.equal(readTeam().teamId, undefined); assert.equal(readProject().scope, undefined); assert.equal(values.size, 0);
    allow = true;
    assert.equal(await controller.go('#projects?team=a&project=pa'), true);
    assert.equal(readProject().scope?.projectId, 'pa'); assert.equal(readTeam().teamId, 'a');
    reads.length = 0;
    for (const destination of ['#account', '#settings', '#home', '#extension/unrelated/new-page', '#projects?team=a&project=pa', '#projects?project=pa&tab=settings']) {
      assert.equal(await controller.go(destination), true); assert.equal(readTeam().teamId, 'a'); assert.equal(readProject().scope?.projectId, 'pa');
    }
    assert.deepEqual(reads, [], 'unchanged scope navigation reuses ready account, team and project providers');
    invalidateProjectIndex();
    const selectedContext = { ...uiTransport({}, []), state: leases[2].access, observation, regionInput: { requestIdentity: identity() } };
    const selectedView = await loadLiveProject(selectedContext, 'pa', new AbortController().signal);
    assert.equal(selectedView.view.project.projectId, 'pa');
    assert.deepEqual(reads, ['project.list', 'binding.list'], 'project detail reuses the listed project at the authorized revision');
    reads.length = 0;
    await loadLiveProject(selectedContext, 'pa', new AbortController().signal);
    assert.deepEqual(reads, ['binding.list'], 'returning readers reuse the existing project index without another authorization or detail request');
    invalidateProjectIndex();
    groups.push('new-team');
    await controller.go('#projects?team=new-team');
    assert.equal(readTeam().teamId, 'new-team', 'a newly granted team deep link refreshes a directory that does not contain it');
    await controller.go('#projects?team=a&project=pa');
    allow = false;
    assert.equal(await controller.go('#projects'), false);
    assert.equal(readProject().scope?.projectId, 'pa', 'a cancelled return to the list preserves the current project');
    allow = true;
    for (const destination of ['#projects', '#projects?team=a']) {
      assert.equal(await controller.go(destination), true);
      assert.equal(readTeam().teamId, 'a', 'the project list keeps the selected team');
      assert.equal(readProject().scope, undefined, 'the project list does not inherit the previously opened project');
      assert.equal(runtime.context().projectId, undefined);
      assert.equal(await controller.go('#projects?project=pa'), true);
      assert.equal(readProject().scope?.projectId, 'pa', 'an explicit project remains reachable from the list');
    }
    const identityRevision = readyUiState(leases[0].access, accountIdentityState).identityRevision;
    const teamRevision = readTeam().selectionRevision;
    username = 'new display name'; await leases[1].access.request(teamSelectionState, { type: 'refresh' });
    await settle(projectSelectionState);
    assert.equal(readyUiState(leases[0].access, accountIdentityState).identityRevision, identityRevision);
    assert.equal(readTeam().selectionRevision, teamRevision);
    assert.equal(readProject().scope?.projectId, 'pa');
    await assert.rejects(controller.go('#projects?team=b&project=pa'), /冲突/);
    assert.equal(readTeam().teamId, 'a');
    await controller.go('#projects?team=b'); assert.equal(readTeam().teamId, 'b'); assert.equal(readProject().scope, undefined);
    await controller.go('#projects?project=pb'); assert.equal(readProject().scope?.teamId, 'b');
    await controller.go('#projects?project='); assert.equal(readProject().scope, undefined);
    await controller.go('#projects?project=public'); assert.equal(readProject().scope?.access, 'public'); assert.equal(readProject().scope?.permissions.loadContext, false); assert.equal(readProject().scope?.teamId, 'outside');
    denied = true;
    await assert.rejects(leases[2].access.request(projectSelectionState, { type: 'refresh' }), /permission denied/);
    assert.equal(runtime.read(projectSelectionState).status, 'failed', 'revoked access withdraws the reusable project snapshot');
    denied = false;
    await leases[2].access.request(projectSelectionState, { type: 'refresh' });
    await controller.go('#projects'); assert.equal(readTeam().teamId, 'b'); assert.equal(readProject().scope, undefined, 'a public project also returns to the directory');
    await controller.go('#projects?project=');
    denied = true; await assert.rejects(controller.go('#projects?team=a&project=pa'), /permission denied/); denied = false;
    assert.equal(readTeam().teamId, 'b'); assert.equal(readProject().scope, undefined);
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve });
    slow = { entered, wait: new Promise<void>(resolve => { release = resolve }) };
    const pending = controller.go('#projects?team=a&project=pa'); await started;
    await controller.go('#projects?team=b&project=pb'); release(); assert.equal(await pending, false); assert.equal(readProject().scope?.projectId, 'pb');
    let oldEntered!: () => void, failOld!: (error: Error) => void;
    const oldStarted = new Promise<void>(resolve => { oldEntered = resolve });
    slow = { entered: oldEntered, wait: new Promise<void>((_resolve, reject) => { failOld = reject }) };
    const oldRefresh = leases[2].access.request(projectSelectionState, { type: 'refresh' }); await oldStarted;
    await controller.go('#projects?team=a&project=pa'); failOld(new Error('late old transport failure'));
    await assert.rejects(oldRefresh, /abort|superseded/i); assert.equal(readProject().scope?.projectId, 'pa');
    await controller.go('#projects?team=b&project=pb');
    let groupsEntered!: () => void, releaseGroups!: () => void;
    const groupsStarted = new Promise<void>(resolve => { groupsEntered = resolve });
    slowGroups = { entered: groupsEntered, wait: new Promise<void>(resolve => { releaseGroups = resolve }) };
    const staleGroups = leases[1].access.request(teamSelectionState, { type: 'refresh' }); await groupsStarted;
    groups = ['a']; await leases[1].access.request(teamSelectionState, { type: 'refresh' }); await settle(projectSelectionState);
    releaseGroups(); await assert.rejects(staleGroups, /abort|superseded/i);
    assert.equal(readTeam().teamId, undefined); assert.equal(readProject().scope, undefined);
    networkFailed = true; await assert.rejects(leases[1].access.request(teamSelectionState, { type: 'refresh' }), /network failed/);
    assert.equal(runtime.read(teamSelectionState).status, 'failed'); assert.notEqual(runtime.read(projectSelectionState).status, 'ready');
    assert.equal(await controller.go('#account'), true, 'personal navigation can proceed while the team failure stays explicit');
    assert.equal(runtime.read(teamSelectionState).status, 'failed'); assert.notEqual(runtime.read(projectSelectionState).status, 'ready');
    networkFailed = false; await leases[1].access.request(teamSelectionState, { type: 'refresh' }); await settle(projectSelectionState);
    await controller.go('#projects?team=a&project=pa');
    let statusEntered!: () => void, releaseStatus!: () => void;
    const statusStarted = new Promise<void>(resolve => { statusEntered = resolve });
    slowStatus = { entered: statusEntered, wait: new Promise<void>(resolve => { releaseStatus = resolve }) };
    const statusRead = leases[0].access.request(accountIdentityState, { type: 'refresh' }); await statusStarted;
    subject = 'bob'; leases[0].refresh(); releaseStatus(); await statusRead; await settle(projectSelectionState);
    assert.equal(readTeam().teamId, undefined); assert.equal(readProject().identity?.subject, 'bob'); assert.equal(readProject().scope, undefined);
    await controller.go('#projects?team=a'); service = 'b'; await leases[0].access.request(accountIdentityState, { type: 'refresh' }); await settle(projectSelectionState);
    assert.equal(readTeam().teamId, undefined, 'Service changes use a different memory partition');
    subject = null; await leases[0].access.request(accountIdentityState, { type: 'refresh' }); await settle(projectSelectionState);
    assert.equal(readTeam().identity, null); assert.equal(readProject().scope, undefined);
    assert.deepEqual(invalid, [], 'no observer sees a new parent paired with an old member project');
    leases[1].dispose();
    const unavailableProject = runtime.read(projectSelectionState);
    assert.equal(unavailableProject.status, 'failed', 'an unavailable provider is a failure, not an in-progress read');
    assert.match(unavailableProject.error ?? '', /团队状态不可用/);
  } finally { unsubscribe(); controller.dispose(); for (const lease of leases.reverse()) lease.dispose() }
});

caseTest('workbench team selection handles page cancellation and still reports active request failures', {
  category: 'unit',
  reason: 'Runs the real workbench and UiStateRuntime in Chromium: successful navigation cancels the old page request without an unhandled rejection, while selection and directory failures remain visible.',
  timeout: 60_000,
}, async () => {
  const source = (await build({
    stdin: { contents: `
import { mountWorkbench } from './business/domain/team-collaboration/src/client/ui/workbench.tsx';
import { UiStateRuntime } from './framework/client/ui/src/ui-state-runtime.ts';
import { accountIdentityState } from './business/foundation/account-access/src/contract.ts';
import { teamSelectionState } from './business/foundation/team-groups/src/contract.ts';
import { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.ts';
const runtime = new UiStateRuntime();
const accountLease = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] });
const account = accountLease.provide(accountIdentityState); runtime.activate(accountLease);
const teamLease = runtime.prepare('team-groups', { provides: [teamSelectionState], consumes: [accountIdentityState] });
let failing = true;
const abort = new AbortController();
let dispose;
const navigation = { go: async hash => {
  if (failing) throw new Error('fixture directory failure');
  history.replaceState({}, '', hash); abort.abort(); dispose();
  document.getElementById('root').textContent = '团队切换成功';
} };
const team = teamLease.provide(teamSelectionState, async action => {
  if (failing) throw new Error('fixture selection failure');
  return navigation.go('#home?team=' + action.teamId);
});
runtime.activate(teamLease);
const consumer = runtime.prepare('team-collaboration', { provides: [], consumes: [accountIdentityState, teamSelectionState] }); runtime.activate(consumer);
const identity = { contractVersion: 1, subject: 'u-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
account.publish({ identity, identityRevision: 'rev-1' });
team.publish({ identity, identityRevision: 'rev-1', selectionRevision: 'sel-1', teams: [{ id: 't-1', name: '回归测试团队', ownerUserId: 'u-1', myRole: 'owner' }] });
window.reports = [];
const context = { state: consumer.access, observation: browserObservation, navigation, signal: abort.signal,
  appearance: { mode: () => 'light', subscribe: () => () => {} }, device: 'local', preview: false, setDirty(){}, contributionId: 'personal-workbench',
  reportError(error) { window.reports.push({ message: error.message, aborted: abort.signal.aborted }); if (!abort.signal.aborted) document.getElementById('error').textContent = error.message; } };
dispose = mountWorkbench(document.getElementById('root'), context);
window.succeed = () => { failing = false; };
`, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  })).outputFiles[0].text;
  const browser = await launchTestBrowser(), page = await browser.newPage();
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/app.js' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/app.js' ? source : '<div id="root"></div><div id="error" role="alert"></div><script type="module" src="/app.js"></script>');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    (window as any).unhandled = [];
    window.addEventListener('unhandledrejection', event => (window as any).unhandled.push(String(event.reason)));
  });
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.getByRole('button', { name: /回归测试团队/ }).click();
    await page.getByRole('alert').getByText('fixture selection failure', { exact: true }).waitFor();
    await page.getByRole('button', { name: '创建或加入团队', exact: true }).click();
    await page.getByRole('alert').getByText('fixture directory failure', { exact: true }).waitFor();
    await page.evaluate(() => (window as any).succeed());
    await page.getByRole('button', { name: /回归测试团队/ }).click();
    await page.getByText('团队切换成功', { exact: true }).waitFor();
    await page.waitForFunction(() => (window as any).reports.some((item: any) => item.aborted));
    assert.match(page.url(), /#home\?team=t-1$/);
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => (window as any).unhandled), []);
    assert.deepEqual(await page.evaluate(() => (window as any).reports.filter((item: any) => !item.aborted).map((item: any) => item.message)), ['fixture selection failure', 'fixture directory failure']);
  } finally { await browser.close(); server.close(); await once(server, 'close'); }
});

caseTest('RealProjectNavigation stays loading while identity is pending and auto-recovers from failed identity without manual retry', {
  category: 'unit',
  reason: 'Regresses the sidebar project list getting permanently stuck on a red error when accountIdentityState fails or is pending during Core restart and later recovers without changing teamId.',
  timeout: 60_000,
}, async () => {
  const source = await build({
    stdin: {
      contents: `import { mountReact } from './packages/plugin-sdk/src/ui/workspace/components.tsx';
import { RealProjectNavigation } from './business/foundation/project-management/src/client/ui/project-real.tsx';
import { UiStateRuntime } from './framework/client/ui/src/ui-state-runtime.ts';
import { accountIdentityState } from './business/foundation/account-access/src/contract.ts';
import { teamSelectionState } from './business/foundation/team-groups/src/contract.ts';
import { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.ts';
const runtime = new UiStateRuntime();
const accountLease = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] });
const accountOwner = accountLease.provide(accountIdentityState);
runtime.activate(accountLease);
const teamLease = runtime.prepare('team-groups', { provides: [teamSelectionState], consumes: [accountIdentityState] });
const teamOwner = teamLease.provide(teamSelectionState);
runtime.activate(teamLease);
const consumerLease = runtime.prepare('project-management', { provides: [], consumes: [accountIdentityState, teamSelectionState] });
runtime.activate(consumerLease);
const context = { observation: browserObservation, state: consumerLease.access, signal: consumerLease.controller.signal, appearance: { mode: () => 'light', subscribe: () => () => {} }, setDirty(){}, reportError(){}, contributionId: 'sidebar-nav', preview: false, route: { path: 'home', hash: '#home', params: {} } };
mountReact(document.getElementById('root')!, context as any, <RealProjectNavigation context={context as any} />, { surface: 'inherit' });
const identity = { contractVersion: 1, subject: 'u-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
(window as any).setFailed = () => { accountOwner.fail(new Error('transient backend error')); teamOwner.fail(new Error('账号状态不可用：transient backend error')); };
(window as any).setReady = () => { accountOwner.publish({ identity, identityRevision: 'rev-1' }); teamOwner.publish({ identity, identityRevision: 'rev-1', selectionRevision: 'sel-1', teams: [{ id: 't-1', name: '团队 1', ownerUserId: 'u-1', myRole: 'owner' }] }); };`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  });
  const server = createServer(async (req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(source.outputFiles[0].text); return; }
    if (req.url === '/api/bundles/project-management/call-bound') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: { contractVersion: 1, projects: [{ contractVersion: 1, subject: 'u-1', project: { projectId: 'p-1', teamId: 't-1', name: '恢复后的项目', description: '', revision: 1, resources: [], repositories: [] }, permissions: { read: true, write: true } }] } }));
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<div id="root"></div><script type="module" src="/app.js"></script>');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await launchTestBrowser(), page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.getByText('正在读取…', { exact: true }).waitFor({ timeout: 5_000 });
    assert.deepEqual(pageErrors, []);
    assert.equal(await page.getByRole('alert').count(), 0, 'pending identity must show loading state, not a red alert');
    await page.evaluate(() => (window as any).setFailed());
    await page.getByRole('alert').getByText(/account-access\.identity: failed \(transient backend error\)/).waitFor({ timeout: 5_000 });
    await page.evaluate(() => (window as any).setReady());
    await page.getByRole('link', { name: '恢复后的项目' }).waitFor({ timeout: 5_000 });
    assert.equal(await page.getByRole('alert').count(), 0, 'sidebar project list must auto-recover when identity and team states become ready');
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)} (pageErrors=${JSON.stringify(pageErrors)}, html=${await page.locator('#root').innerHTML().catch(() => '')})`, { cause: err });
  } finally { await browser.close(); await new Promise<void>(r => server.close(() => r())); }
});

caseTest('RealProjectNavigation shows only member team projects and excludes foreign public projects', {
  category: 'unit',
  reason: 'Prevents non-member public projects from appearing in the team sidebar where clicking them with a foreign teamId fails authorization.',
  timeout: 60_000,
}, async () => {
  const source = await build({
    stdin: {
      contents: `import { mountReact } from './packages/plugin-sdk/src/ui/workspace/components.tsx';
import { RealProjectNavigation } from './business/foundation/project-management/src/client/ui/project-real.tsx';
import { UiStateRuntime } from './framework/client/ui/src/ui-state-runtime.ts';
import { accountIdentityState } from './business/foundation/account-access/src/contract.ts';
import { teamSelectionState } from './business/foundation/team-groups/src/contract.ts';
import { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.ts';
const runtime = new UiStateRuntime();
const accountLease = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] });
const accountOwner = accountLease.provide(accountIdentityState);
runtime.activate(accountLease);
const teamLease = runtime.prepare('team-groups', { provides: [teamSelectionState], consumes: [accountIdentityState] });
const teamOwner = teamLease.provide(teamSelectionState);
runtime.activate(teamLease);
const consumerLease = runtime.prepare('project-management', { provides: [], consumes: [accountIdentityState, teamSelectionState] });
runtime.activate(consumerLease);
const identity = { contractVersion: 1, subject: 'user-b', serviceBindingId: 'sha256:' + 'b'.repeat(64) };
accountOwner.publish({ identity, identityRevision: 'rev-b-1' });
teamOwner.publish({ identity, identityRevision: 'rev-b-1', selectionRevision: 'sel-0', teams: [] });
const context = { observation: browserObservation, state: consumerLease.access, signal: consumerLease.controller.signal, appearance: { mode: () => 'light', subscribe: () => () => {} }, setDirty(){}, reportError(){}, contributionId: 'sidebar-nav', preview: false, route: { path: 'projects', hash: '#projects', params: {} } };
mountReact(document.getElementById('root')!, context as any, <RealProjectNavigation context={context as any} />, { surface: 'inherit' });
(window as any).joinTeamB = () => { teamOwner.publish({ identity, identityRevision: 'rev-b-1', selectionRevision: 'sel-1', teamId: 'team-b', teams: [{ id: 'team-b', name: '团队 B', ownerUserId: 'user-b', myRole: 'owner' }] }); };`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  });
  const server = createServer(async (req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(source.outputFiles[0].text); return; }
    if (req.url === '/api/bundles/project-management/call-bound') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        result: {
          contractVersion: 1,
          projects: [
            { contractVersion: 1, subject: 'user-b', project: { projectId: 'p-a-public', teamId: 'team-a', name: 'A 的公开项目', description: '', visibility: 'public', revision: 1, resources: [], repositories: [] }, permissions: { read: true, write: false } },
            { contractVersion: 1, subject: 'user-b', project: { projectId: 'p-b-team', teamId: 'team-b', name: 'B 的团队项目', description: '', visibility: 'team', revision: 1, resources: [], repositories: [] }, permissions: { read: true, write: true } },
          ],
        },
      }));
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<div id="root"></div><script type="module" src="/app.js"></script>');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await launchTestBrowser(), page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.getByText('暂无项目', { exact: true }).waitFor({ timeout: 5_000 });
    assert.equal(await page.getByRole('link', { name: 'A 的公开项目' }).count(), 0, 'non-member public project must not appear when user has no teams');
    await page.evaluate(() => (window as any).joinTeamB());
    const memberLink = page.getByRole('link', { name: 'B 的团队项目' });
    await memberLink.waitFor({ timeout: 5_000 });
    assert.equal(await memberLink.getAttribute('href'), '#projects?team=team-b&project=p-b-team');
    assert.equal(await page.getByRole('link', { name: 'A 的公开项目' }).count(), 0, 'foreign public project must still be excluded after joining another team');
    assert.deepEqual(pageErrors, []);
  } finally { await browser.close(); await new Promise<void>(r => server.close(() => r())); }
});

caseTest('Workbench and RealProjectNavigation render calm offline degraded states with local entries and preserve explicit 403/500 errors', {
  category: 'unit',
  reason: 'Browser contract test verifying Workbench offline local shortcuts, RealProjectNavigation compact offline state, and non-masking of explicit 403/500 server rejections.',
  timeout: 30_000,
}, async () => {
  const source = await build({
    stdin: {
      contents: `
import { mountReact } from './packages/plugin-sdk/src/ui/workspace/components.tsx';
import { RealProjectNavigation } from './business/foundation/project-management/src/client/ui/project-real.tsx';
import { Workbench } from './business/domain/team-collaboration/src/client/ui/workbench.tsx';
import { UiStateRuntime } from './framework/client/ui/src/ui-state-runtime.ts';
import { accountIdentityState, BUSINESS_CALL_TIMEOUT_CODE } from './business/foundation/account-access/src/contract.ts';
import { teamSelectionState } from './business/foundation/team-groups/src/contract.ts';
import { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.ts';
const runtime = new UiStateRuntime();
const accountLease = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] });
const accountOwner = accountLease.provide(accountIdentityState);
runtime.activate(accountLease);
let refreshCalls = 0;
const teamLease = runtime.prepare('team-groups', { provides: [teamSelectionState], consumes: [accountIdentityState] });
const teamOwner = teamLease.provide(teamSelectionState, async () => {
  refreshCalls += 1;
  (window as any).__refreshCalls = refreshCalls;
  return undefined;
});
runtime.activate(teamLease);
const consumerLease = runtime.prepare('team-collaboration', { provides: [], consumes: [accountIdentityState, teamSelectionState] });
runtime.activate(consumerLease);
const identity = { contractVersion: 1, subject: 'offline-u1', serviceBindingId: 'sha256:' + 'c'.repeat(64) };
accountOwner.publish({ identity, identityRevision: 'rev-1' });
teamOwner.fail(Object.assign(new Error('business call exceeded its 10000ms budget'), { code: BUSINESS_CALL_TIMEOUT_CODE }));
const navigated: string[] = [];
(window as any).__navigated = navigated;
const context = {
  observation: browserObservation,
  state: consumerLease.access,
  navigation: { async go(hash: string) { navigated.push(hash); return true }, subscribe: () => () => {}, current: () => ({ hash: '#home', path: 'home', params: {} }) },
  signal: consumerLease.controller.signal,
  appearance: { mode: () => 'light', subscribe: () => () => {} },
  setDirty(){},
  reportError(){},
  contributionId: 'personal-workbench',
  preview: false,
  route: { path: 'home', hash: '#home', params: {} },
};
mountReact(document.getElementById('workbench')!, context as any, <Workbench context={context as any} />, { surface: 'inherit' });
mountReact(document.getElementById('nav')!, context as any, <RealProjectNavigation context={context as any} />, { surface: 'inherit' });
(window as any).failForbidden = () => { teamOwner.fail(Object.assign(new Error('business request failed (403): forbidden'), { status: 403 })); };
(window as any).failServer = () => { teamOwner.fail(Object.assign(new Error('business request failed (503): unavailable'), { status: 503 })); };`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  });
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(source.outputFiles[0].text); return; }
    res.setHeader('content-type', 'text/html');
    res.end('<div id="workbench"></div><div id="nav"></div><script type="module" src="/app.js"></script>');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await launchTestBrowser(), page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    const wb = page.locator('#workbench');
    const nav = page.locator('#nav');
    await wb.locator('[data-offline-workbench]').waitFor({ timeout: 5_000 });
    await wb.getByText('当前处于离线状态', { exact: true }).waitFor();
    for (const label of ['Agent 管理', '会话管理', '我的资源', '定时任务']) {
      await wb.getByRole('button', { name: label }).waitFor();
    }
    await wb.getByRole('button', { name: 'Agent 管理' }).click();
    assert.deepEqual(await page.evaluate(() => (window as any).__navigated), ['#agent']);
    await wb.getByRole('button', { name: '重新连接' }).click();
    assert.equal(await page.evaluate(() => (window as any).__refreshCalls), 1);

    await nav.locator('[data-read-state="offline"]').waitFor();
    const navText = (await nav.textContent()) ?? '';
    assert.ok(navText.includes('云端暂不可达') && !navText.includes('10000ms budget'), `sidebar project nav must show concise offline text, got: ${navText}`);

    await page.evaluate(() => (window as any).failForbidden());
    await wb.getByText('工作台不可用', { exact: true }).waitFor();
    assert.equal(await wb.locator('[data-offline-workbench]').count(), 0, '403 must not render offline workbench');
    await nav.locator('[data-read-state="forbidden"]').waitFor();

    await page.evaluate(() => (window as any).failServer());
    await wb.getByText('工作台不可用', { exact: true }).waitFor();
    await nav.locator('[data-read-state="failed"]').waitFor();
    assert.deepEqual(pageErrors, []);
  } finally { await browser.close(); await new Promise<void>(r => server.close(() => r())); }
});
