// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import type { ProjectDefinition, ProjectRepository } from '@icode-teams/plugin-sdk/foundation/workspace'
import { UiOperations } from '../../../domain/session-management/src/client/ui-operations.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { liveFixtureRegion } from './project-live.fixture.js'
import { observeBrowserReads, assertAntdOptions, waitForScrollEnd, assertLocatorAttribute, assertLocatorCount, assertLocatorValue, launchTestBrowser, selectAntdOption, selectAntdPopoverOption, openAntdSelectDropdown, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { builtinTemplates } from '../../../domain/collaboration-workflow/src/service/builtin-templates.js'
import { validateSource, validatePinnedSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { newWorkflow, workflowSource } from '../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'
import type { WorkflowManifest } from '../../../domain/collaboration-workflow/contracts/contract.js'
import type { TaskPersonalWork } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import type { ICodeRecentSession } from '../../../domain/team-collaboration/contracts/icode-entry.js'
import type { TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import type { GroupListEntry, GroupSummary } from '../../../foundation/team-groups/src/contract.js'

const shots = mkdtempSync(join(tmpdir(), 'icode-project-live-shots-'))
after(() => rmSync(shots, { recursive: true, force: true }))

function lifecycleTask(id: string, title: string, nodeId = 'node'): TaskView {
  return { contractVersion: 1, subject: 'business-owner', access: 'member',
    task: { projectId: 'project-one', taskId: id, displayKey: id, title, purpose: 'ordinary', typeKey: 'default', typeName: '普通任务', templateRef: null, ownerId: 'business-owner', revision: 1, requirementRevision: 1, flowRevision: 1, policyRevision: 1, cycle: 1, status: 'not-started', started: false, activeDecisionId: null, createdBy: 'business-owner', createdAt: '2026-11-07', updatedAt: '2026-11-07' },
    nodes: [{ nodeId, title: '默认处理节点', ownerId: 'business-owner', active: true, required: true, revision: 1, round: { roundId: `round-${id}`, roundNo: 1, cycle: 1, state: 'pending', decisionId: null, applicabilityDecisionId: null } }],
    requirement: { revision: 1, goal: '处理已有任务', scope: '已确认范围', completionCriteria: '提供实际结果', reason: 'initial' },
    flow: { revision: 1, nodes: [{ nodeId, title: '默认处理节点', ownerId: 'business-owner', required: true, impact: 'keep', join: 'all', instructions: '', inputs: '', outputs: '', completion: '', confirmation: '' }], edges: [], reason: 'initial' },
    policy: { revision: 1, id: 'default-single-node-v1', rules: { nodeOwnerOrBusinessOwnerDirect: true, memberContribute: true, assignment: 'member', memberFlow: 'add-only', businessOwnerTaskDecision: true, requiredResult: true, dependency: 'declared-join', conditional: 'owner-attested', rework: 'manual' } }, snapshotCursor: 'initial', readSequence: 1,
    summary: { activeRequiredNodeCount: 1, completedRequiredNodeCount: 0, notApplicableRequiredNodeCount: 0, resultCount: 0 },
  }
}

caseTest('project route changes retain loaded reads and choose only an authorized visible default task', { category: 'unit', reason: 'Chromium runs the production navigation, Region component and live task controller with controlled Owner reads; records animation frames and mount/request counts, without native execution.', timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'project-lifecycle-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(directory, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'project lifecycle cleanup failed')
  })
  const f = await browserFixture(); cleanups.push(async () => { if (f.state.errors.length) console.log('lifecycle browser errors', f.state.errors); await f.close() }); f.state.live = true; f.state.taskViews = [lifecycleTask('first', '首个已有任务'), lifecycleTask('second', '第二个已有任务')]; f.state.personalWork.first = { actions: [{ kind: 'continue', nodeId: 'node', nodeTitle: '默认处理节点' }], waiting: 'none' }; f.state.delay = 180;
  const { page } = f; page.setDefaultTimeout(6000);
  await page.addInitScript(`
    const frames = window.routeFrames = [];
    requestAnimationFrame(function sample() {
      const root = document.querySelector('[data-project-experience]');
      const body = root?.innerText ?? '';
      const screen = root?.getAttribute('data-screen');
      const overview = !!root?.querySelector('[data-overview-page="true"]');
      const table = !!root?.querySelector('table');
      const tasks = table && !!root?.querySelector('[data-task-management-panel]');
      const workspace = body.includes('· 任务流');
      const wrongPage = (overview && screen !== 'overview') || (tasks && screen !== 'tasks') || (workspace && screen !== 'workspace');
      frames.push({ screen, wrongPage, stripes: !!root?.querySelector('.ant-skeleton-paragraph'),
        loading: !!root?.querySelector('[aria-label="任务加载中"]'), overview,
        invalid: /请选择任务|节点不存在|还没有项目任务/.test(body), height: root?.getBoundingClientRect().height ?? 0 });
      requestAnimationFrame(sample);
    });
  `);
  await page.goto(`${f.url}/?experience=live#projects?team=team-one`);
  await page.getByRole('button', { name: '项目概览', exact: true }).click();
  await page.getByText('首个已有任务', { exact: true }).first().waitFor();
  type Frame = { screen?: string; stripes: boolean; loading: boolean; overview: boolean; invalid: boolean; height: number };
  const cold: Frame[] = await page.evaluate(() => (window as any).routeFrames.filter((frame: { screen?: string }) => frame.screen === 'overview'));
  t.diagnostic(JSON.stringify({ phase: 'cold-entry', frames: cold.length, stripes: cold.filter(frame => frame.stripes).length,
    overviewWhileLoading: cold.filter(frame => frame.loading && frame.overview).length, minimumHeight: Math.min(...cold.map(frame => frame.height)) }));
  assert.ok(cold.some(frame => frame.loading && frame.overview), 'overview structure remains visible during the controlled cold task read');
  assert.ok(cold.every(frame => !frame.stripes && !frame.invalid && frame.height >= 800), 'no full-page skeleton, false empty state or collapsed canvas during entry');
  assert.deepEqual(
    await page.locator('[aria-label="项目页头"] [role="tab"]').evaluateAll(elements => elements.map(element => element.getAttribute('aria-label') || element.textContent?.trim() || '')),
    ['项目概览', '任务管理', '任务协作', 'Agent 会话', 'AI 指南', '业务蓝图', '架构蓝图', '质量看护', 'CI/CD', '项目环境', '项目设置'],
  );
  const countReads = () => Object.fromEntries(['members', 'binding.list', 'binding.resolve', 'project.list', 'task.list', 'task.view.get'].map(action => [action, f.state.calls.filter(item => item.action === action).length]));
  const entryReads = countReads();
  assert.equal(entryReads.members, 1, 'opening a project reads its roster once without preloading the closed creation form');
  const initial = await page.evaluate(() => ({ ...(window as any).regionLifecycle }));
  await page.evaluate(() => { (window as any).routeFrames.length = 0 });
  for (const name of ['任务管理', '任务协作']) { await page.getByRole('tab', { name, exact: true }).click(); await page.waitForFunction(() => !document.querySelector('[aria-label="任务加载中"]')); }
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('task') === 'first');
  assert.equal(await page.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('node')), 'node');
  const workspace = page.locator('[data-project-experience]');
  await workspace.getByRole('button', { name: /第二个已有任务/ }).first().click().catch(async error=>{console.log('lifecycle fixture',await workspace.innerText(),await workspace.boundingBox(),await page.getByRole('button').allTextContents());await page.screenshot({path:join(directory,'lifecycle-fixture-problem.png')});throw error});
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('task') === 'second');
  await page.locator('[data-workspace-node-title]', { hasText: '默认处理节点' }).waitFor();
  await page.evaluate(() => { (window as any).routeFrames.length = 0 });
  const reads = f.state.calls.filter(item => item.action === 'task.view.get').length;
  for (const [screen, name] of [['settings', '项目设置'], ['tasks', '任务管理'], ['overview', '项目概览'], ['workspace', '任务协作'], ['tasks', '任务管理'], ['workspace', '任务协作']]) {
    await page.getByRole('tab', { name, exact: true }).click();
    await page.waitForFunction(expected => {
      const frame = (window as any).routeFrames.at(-1);
      return frame?.screen === expected && !frame.loading;
    }, screen);
    if (screen === 'settings') await page.getByRole('button', { name: '普通任务',exact:true }).waitFor();
  }
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('task') === 'second');
  const evidence = await page.evaluate(() => ({ counts: (window as any).regionLifecycle, frames: (window as any).routeFrames }));
  assert.ok(evidence.frames.length > 0, 'the regression must observe intermediate animation frames');
  t.diagnostic(JSON.stringify({ phase: 'warm-tabs', frames: evidence.frames.length, entryReads, tabReads: countReads(), initial, final: evidence.counts }));
  assert.equal(evidence.counts.mounts, initial.mounts); assert.equal(evidence.counts.disposals, initial.disposals);
  for (const action of ['members', 'binding.list', 'binding.resolve', 'project.list']) assert.equal(countReads()[action], entryReads[action], action);
  assert.equal(evidence.frames.some((frame: Frame & { wrongPage: boolean }) => frame.loading || frame.invalid || frame.stripes || frame.wrongPage || frame.height < 800), false, JSON.stringify(evidence));
  assert.equal(f.state.calls.filter(item => item.action === 'task.view.get').length, reads, 'loaded task details are not reread on every tab');
  await page.reload(); await page.waitForFunction(() => !document.querySelector('[aria-label="任务加载中"]') && document.body.textContent?.includes('第二个已有任务'));
  assert.equal(new URL(page.url()).hash.includes('task=second'), true);
  await page.getByRole('tab', { name: '项目概览', exact: true }).click();
  await page.getByRole('heading', { name: '任务分布' }).waitFor();
  await page.getByRole('combobox', { name: '切换项目' }).click();
  await page.getByRole('button', { name: '返回项目列表' }).click();
  await page.getByRole('button', { name: '项目概览', exact: true }).waitFor();
  const returned = await page.evaluate(() => ({ ...(window as any).regionLifecycle }));
  await page.goBack();
  await page.getByRole('heading', { name: '任务分布' }).waitFor();
  await page.getByText('首个已有任务', { exact: true }).first().waitFor();
  await page.goForward();
  await page.getByRole('button', { name: '项目概览', exact: true }).waitFor();
  const traversed = await page.evaluate(() => ({ ...(window as any).regionLifecycle }));
  assert.equal(traversed.mounts, returned.mounts + 1);
  assert.equal(traversed.disposals, returned.disposals + 1);
  const historyFrames: Array<Frame & { wrongPage: boolean }> = await page.evaluate(() => (window as any).routeFrames);
  assert.ok(historyFrames.every(frame => !frame.stripes && !frame.wrongPage && !frame.invalid), JSON.stringify(historyFrames));
  t.diagnostic(JSON.stringify({ phase: 'return-and-history', frames: historyFrames.length, returned, traversed }));
  assert.equal(f.state.calls.some(item => /\.start$|\.append$|\.write$|\.create$|\.prepare$|icode\.entry/.test(String(item.action))), false);
  assert.deepEqual(f.state.errors, []);
});

caseTest('empty active list switches to completed tasks without a transient empty history', {
  category: 'unit', reason: 'Chromium checks the first history render before the filter effect runs and the following delayed read, including the final empty response.',
  timeout: 30000,
}, async t => {
  const f = await browserFixture()
  t.after(() => f.close())
  const { page, state } = f
  state.live = true
  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=tasks`)
  const panel = page.locator('[data-task-management-panel]')
  await panel.getByText('还没有项目任务', { exact: true }).waitFor()
  const completed = lifecycleTask('completed-task', '已完成的验收任务')
  completed.task.status = 'completed'
  completed.nodes[0].round.state = 'completed'
  state.taskViews = [completed]
  state.delay = 250
  const emptyRows = await panel.evaluateHandle(root => {
    const rows: string[] = []
    const observer = new MutationObserver(() => {
      const label = root.querySelector('.ant-empty-description')?.textContent
      if (label) rows.push(label)
    })
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return { rows, observer }
  })
  await panel.getByText('已完成 / 历史', { exact: true }).click()
  await panel.getByLabel('任务加载中').waitFor()
  await panel.getByText('已完成的验收任务', { exact: true }).waitFor()
  assert.deepEqual(await emptyRows.evaluate(({ rows, observer }) => { observer.disconnect(); return rows }), [])
  assert.ok(state.calls.some(call => call.action === 'task.list' && (call.input as { view?: string }).view === 'done'))
  state.taskViews = []
  await panel.getByText('全部活跃', { exact: true }).click()
  await panel.getByText('还没有项目任务', { exact: true }).waitFor()
  await panel.getByText('已完成 / 历史', { exact: true }).click()
  await panel.getByText('没有匹配的任务', { exact: true }).waitFor()
  assert.deepEqual(state.errors, [])
})

caseTest('task collaboration preserves explicit failures and empty filters instead of silently choosing another task', { category: 'unit', reason: 'Controlled live Owner responses distinguish zero tasks, unread denied targets and failed task lists; browsing must not produce business writes.', timeout: 35000 }, async t => {
  const f = await browserFixture(); t.after(async () => { if (f.state.errors.length) console.log('lifecycle browser errors', f.state.errors); await f.close() }); f.state.live = true;
  f.page.setDefaultTimeout(6000);
  await f.page.goto(`${f.url}/?experience=live&case=1#projects?project=project-one&tab=workspace`);
  await f.page.waitForFunction(() => !document.querySelector('[aria-label="任务加载中"]') && document.body.textContent?.includes('还没有项目任务'));
  assert.equal(new URL(f.page.url()).hash.includes('task='), false);
  f.state.taskViews = [lifecycleTask('first', '已有任务')]; f.state.taskDenied = true;
  await f.page.goto(`${f.url}/?experience=live&case=2#projects?project=project-one&tab=workspace&task=missing&node=node`);
  await f.page.getByText(/task access denied/).first().waitFor();
  assert.equal(new URL(f.page.url()).hash.includes('task=missing'), true);
  await f.page.goto(`${f.url}/?experience=live&case=3#projects?project=project-one&tab=workspace`);
  await f.page.getByText(/task access denied/).first().waitFor();
  await f.page.getByLabel('任务加载中').waitFor({ state: 'hidden' });
  assert.equal(new URL(f.page.url()).hash.includes('task='), false);
  f.state.taskDenied = false; f.state.listFailed = true;
  await f.page.goto(`${f.url}/?experience=live&case=4#projects?project=project-one&tab=workspace`);
  await f.page.getByText(/task list failed/).first().waitFor();
  assert.equal(await f.page.getByText('还没有项目任务', { exact: true }).count(), 0);
  assert.equal(new URL(f.page.url()).hash.includes('task='), false);
  f.state.listFailed = false;
  await f.page.getByRole('alert').filter({ hasText: 'task list failed' }).getByRole('button', { name: '重新读取' }).click();
  await f.page.locator('[data-workspace-node-title]', { hasText: '默认处理节点' }).waitFor();
  assert.equal(await f.page.getByText(/task list failed/).count(), 0);
  await f.page.goto(`${f.url}/?experience=live&case=5#projects?project=project-one&tab=tasks`);
  await f.page.getByText('已有任务', { exact: true }).first().waitFor();
  await f.page.getByRole('columnheader', { name: '任务' }).getByRole('button').click();
  const taskSearch = f.page.getByLabel('搜索任务', { exact: true });
  await taskSearch.fill('找不到这个任务');
  await taskSearch.press('Enter');
  await f.page.getByText('没有匹配的任务', { exact: true }).waitFor();
  const reads = f.state.calls.filter(item => item.action === 'task.view.get').length;
  await f.page.getByRole('tab', { name: '任务协作', exact: true }).click();
  await f.page.getByText('没有匹配的任务', { exact: true }).first().waitFor();
  assert.equal(new URL(f.page.url()).hash.includes('task='), false);
  assert.equal(f.state.calls.filter(item => item.action === 'task.view.get').length, reads, 'an invisible task must not become the default');
});

caseTest('task collaboration defaults to active tasks, enforces 3-state scope exclusion, syncs right pane on filter changes, and preserves direct links until filtered', { category: 'unit', reason: 'Chromium verifies default active-only status filtering, in-progress-first ordering, 3-state all/mine/member mutual exclusion, activeNodeOwnerIds matching, master-detail right-pane sync and empty-state recovery, and direct-link preservation.', timeout: 60000 }, async t => {
  const f = await browserFixture(); t.after(async () => { if (f.state.errors.length) console.log('workspace filter browser errors', f.state.errors); await f.close() });
  const { page, state } = f; page.setDefaultTimeout(8000); state.live = true;
  state.extraMembers = [{ id: 'member-three', username: 'n00000004', displayName: '示例成员三', department: 'iCode 平台部' }];

  const doneP0 = lifecycleTask('done-p0', '历史 P0 已完成任务');
  doneP0.task.status = 'completed'; doneP0.task.priority = 'p0'; doneP0.task.ownerId = 'member-two';
  doneP0.nodes[0].ownerId = 'member-two'; doneP0.nodes[0].round.state = 'completed'; doneP0.nodes[0].round.decisionId = 'decision-done-p0';
  doneP0.summary!.completedRequiredNodeCount = 1;

  const todoTask = lifecycleTask('todo-task', '待开始的普通任务');
  todoTask.task.status = 'not-started'; todoTask.task.ownerId = 'business-owner';

  const inProgressTask = lifecycleTask('in-progress-task', '进行中的高优任务');
  inProgressTask.task.status = 'in-progress'; inProgressTask.task.ownerId = 'business-owner';
  inProgressTask.nodes[0].round.state = 'in-progress';

  const nodeOwnedByMemberTwo = lifecycleTask('node-owned-task', '仅节点归属成员二的任务');
  nodeOwnedByMemberTwo.task.status = 'not-started'; nodeOwnedByMemberTwo.task.ownerId = 'business-owner';
  nodeOwnedByMemberTwo.nodes[0].ownerId = 'member-two';

  const doneNan = lifecycleTask('done-nan', '客户端支持 Intel Mac');
  doneNan.task.status = 'completed'; doneNan.task.ownerId = 'member-three';
  doneNan.nodes[0].ownerId = 'member-three'; doneNan.nodes[0].round.state = 'completed'; doneNan.nodes[0].round.decisionId = 'decision-done-nan';
  doneNan.summary!.completedRequiredNodeCount = 1;

  state.taskViews = [doneP0, todoTask, inProgressTask, nodeOwnedByMemberTwo, doneNan];

  const detailPane = page.locator('[data-workspace-grid] > main');
  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=workspace`);
  await detailPane.locator('h2', { hasText: '进行中的高优任务' }).waitFor();
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('task') === 'in-progress-task');

  const taskList = page.locator('[data-workspace-task-list]');
  assert.equal(await taskList.getByText('历史 P0 已完成任务', { exact: true }).count(), 0);
  assert.equal(await taskList.getByText('客户端支持 Intel Mac', { exact: true }).count(), 0);
  const firstCardTitle = await taskList.locator('button strong').first().innerText();
  assert.equal(firstCardTitle, '进行中的高优任务');

  const scopeGroup = page.getByRole('radiogroup', { name: '任务范围', exact: true });
  const allRadio = scopeGroup.getByRole('radio', { name: '全部', exact: true });
  const mineRadio = scopeGroup.getByRole('radio', { name: '我的', exact: true });
  await assertLocatorAttribute(allRadio, 'aria-checked', 'true');
  await assertLocatorAttribute(mineRadio, 'aria-checked', 'false');

  const ownerFilter = page.getByRole('combobox', { name: '按负责人筛选', exact: true });
  await selectAntdOption(page, ownerFilter, '项目成员');
  await assertLocatorAttribute(allRadio, 'aria-checked', 'false');
  await assertLocatorAttribute(mineRadio, 'aria-checked', 'false');
  await detailPane.locator('h2', { hasText: '仅节点归属成员二的任务' }).waitFor();
  assert.equal(await taskList.getByText('仅节点归属成员二的任务', { exact: true }).count(), 1);
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('task') === 'node-owned-task');

  await mineRadio.click();
  await assertLocatorAttribute(mineRadio, 'aria-checked', 'true');
  await assertLocatorAttribute(allRadio, 'aria-checked', 'false');
  await taskList.getByText('进行中的高优任务', { exact: true }).waitFor();

  await selectAntdOption(page, ownerFilter, '项目成员');
  await detailPane.locator('h2', { hasText: '仅节点归属成员二的任务' }).waitFor();
  await allRadio.click();
  await assertLocatorAttribute(allRadio, 'aria-checked', 'true');
  await taskList.getByText('进行中的高优任务', { exact: true }).waitFor();

  await selectAntdOption(page, ownerFilter, '示例成员三');
  await detailPane.getByText('没有匹配的任务', { exact: true }).waitFor();
  assert.equal(await detailPane.locator('h2', { hasText: '进行中的高优任务' }).count(), 0);
  assert.equal(await detailPane.locator('h2', { hasText: '仅节点归属成员二的任务' }).count(), 0);
  await page.waitForFunction(() => !location.hash.includes('task='));

  await detailPane.getByRole('button', { name: '查看全部状态', exact: true }).click();
  await detailPane.locator('h2', { hasText: '客户端支持 Intel Mac' }).waitFor();
  assert.equal(await taskList.getByText('客户端支持 Intel Mac', { exact: true }).count(), 1);
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('task') === 'done-nan');

  await page.goto(`${f.url}/?experience=live&direct=1#projects?project=project-one&tab=workspace&task=done-nan`);
  await detailPane.locator('h2', { hasText: '客户端支持 Intel Mac' }).waitFor();
  assert.equal(await taskList.getByText('客户端支持 Intel Mac', { exact: true }).count(), 0);
  await selectAntdOption(page, page.getByRole('combobox', { name: '按负责人筛选', exact: true }), '项目成员');
  await detailPane.locator('h2', { hasText: '仅节点归属成员二的任务' }).waitFor();
  assert.deepEqual(state.errors, []);
});

caseTest('retained task reads are revoked on project identity service and permission changes', { category: 'unit', reason: 'Production project navigation and retained live region reject old slow reads after a scope switch; backend transport is controlled and no native execution is performed.', timeout: 30000 }, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; page.setDefaultTimeout(6000);
  state.live = true; state.otherProject = true; state.delay = 500;
  const old = lifecycleTask('old', '旧项目迟到的任务'), fresh = lifecycleTask('fresh', '当前隔离项目任务'); fresh.task.projectId = 'project-two'; state.taskViews = [old, fresh];
  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=workspace`);
  await page.getByLabel('任务加载中').waitFor();
  await page.evaluate(`window.scopeFrames=[]; requestAnimationFrame(function sample(){
    const scope=window.workspaceState.snapshots()[2].value?.scope?.projectId;
    if(scope==='project-two') window.scopeFrames.push(document.querySelector('[data-project-experience]')?.innerText?.includes('旧项目迟到的任务') ?? false);
    requestAnimationFrame(sample);
  })`);
  await page.evaluate(() => { location.hash = '#projects?project=project-two&tab=workspace' });
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('task') === 'fresh');
  assert.equal(await page.getByText('旧项目迟到的任务', { exact: true }).count(), 0);
  const before = await page.evaluate(() => ({ ...(window as any).regionLifecycle }));
  await page.getByLabel('搜索任务', { exact: true }).fill('旧身份专用筛选');
  state.subject = 'member-two'; state.public = true;
  await page.evaluate(() => window.dispatchEvent(new Event('teams-account-session-changed')));
  await page.waitForFunction(() => document.querySelector('[data-project-experience]')?.getAttribute('data-screen') === 'projects');
  const after = await page.evaluate(() => ({ ...(window as any).regionLifecycle }));
  assert.ok(after.disposals > before.disposals);
  await page.evaluate(() => { location.hash = '#projects?project=project-two&tab=tasks' });
  await page.locator('[data-project-experience]').getByText('只读访问', { exact: true }).waitFor();
  await page.getByRole('columnheader', { name: '任务' }).getByRole('button').click();
  assert.equal(await page.getByLabel('搜索任务', { exact: true }).inputValue(), '');
  await page.keyboard.press('Escape');
  state.service = 'b';
  await page.evaluate(() => window.dispatchEvent(new Event('teams-account-session-changed')));
  await page.waitForFunction(() => document.querySelector('[data-project-experience]')?.getAttribute('data-screen') === 'projects');
  assert.equal(await page.getByText('旧项目迟到的任务', { exact: true }).count(), 0);
  const scopeFrames: boolean[] = await page.evaluate(() => (window as any).scopeFrames);
  assert.ok(scopeFrames.length > 0 && !scopeFrames.includes(true), 'a late reply must never paint the previous project in the newly committed scope');
  assert.deepEqual(state.errors, []);
});

caseTest('same-scope recovery restores a real task progress editor after canvas revocation without carrying it to another identity or node', {
  category: 'unit', reason: 'The actual account/team/project providers and common ExtensionContribution mount LiveProjects and the production task Modal; current failures revoke the canvas, while only reverified identical scope recovers unsent input.', timeout: 45000,
}, async t => {
  const f = await browserFixture({ hostContribution: true }); t.after(() => f.close());
  const { page, state } = f; state.live = true;
  const otherProjectTask = lifecycleTask('recovery-task', '另一个项目的同名任务节点', 'recovery-node'); otherProjectTask.task.projectId = 'project-two';
  const recoveryTask = lifecycleTask('recovery-task', '恢复中的真实任务', 'recovery-node'), anotherNode = lifecycleTask('recovery-task', '节点隔离', 'other-node');
  recoveryTask.nodes.push(...anotherNode.nodes); recoveryTask.flow.nodes.push(...anotherNode.flow.nodes); recoveryTask.summary.activeRequiredNodeCount++;
  state.otherProject = true; state.taskViews = [recoveryTask, lifecycleTask('other-task', '另一个隔离任务', 'recovery-node'), otherProjectTask];
  const hash = '#projects?team=team-one&project=project-one&tab=workspace&task=recovery-task&node=recovery-node';
  await page.goto(`${f.url}/?experience=live${hash}`);
  await page.getByRole('button', { name: '记录进展', exact: true }).click();
  const dialog = page.getByRole('dialog').filter({ hasText: '记录进展' });
  await dialog.getByRole('textbox', { name: '进展正文' }).fill('Core 恢复前尚未提交的原始进展');
  await page.evaluate(() => { (window as any).originalTaskCanvas = document.querySelector('[data-project-experience]') });
  const identityConsumed = await observeBrowserReads(page, { action: 'request-identity' });
  const identityRead = page.waitForResponse(response => response.url().endsWith('/api/bundles/account-access/call') && response.request().postDataJSON().action === 'request-identity');
  await page.evaluate(() => (window as any).workspaceState.resyncBundles()); await identityRead;
  await identityConsumed();
  assert.equal(await page.evaluate(() => (window as any).originalTaskCanvas.isConnected), true, 'an unchanged healthy resync retains the actual task component');
  assert.equal(await dialog.getByRole('textbox', { name: '进展正文' }).inputValue(), 'Core 恢复前尚未提交的原始进展');
  let unavailable = true;
  await page.route('**/api/bundles/account-access/call', route => unavailable && route.request().postDataJSON().action === 'status'
    ? route.fulfill({ status: 502, json: { error: 'owned Core transport is unavailable' } }) : route.continue());
  assert.equal(await page.evaluate(() => (window as any).workspaceState.refreshAccount().then(() => true, () => false)), false);
  await page.getByRole('alert').filter({ hasText: 'owned Core transport is unavailable' }).waitFor();
  assert.equal(await page.locator('[data-project-experience]').count(), 0, 'current identity failure still revokes the canvas');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await dialog.count(), 0, 'an unverified scope cannot keep an actionable editor on screen');
  assert.deepEqual(await page.evaluate(() => (window as any).workspaceState.snapshots().map((snapshot: { status: string }) => snapshot.status)), ['failed', 'failed', 'failed']);
  const retired = await page.evaluate(() => (window as any).workspaceState.retiredEditor());
  assert.equal(retired.aborted, true); assert.match(retired.error, /范围不可用|no longer active/);
  let releaseFreshRead!: () => void;
  const freshRead = new Promise<void>(resolve => { releaseFreshRead = resolve });
  await page.route('**/api/bundles/team-collaboration/call-bound', async route => { if (route.request().postDataJSON().action === 'task.view.get') await freshRead; await route.continue() });
  const reverifiedTask = page.waitForRequest(request => request.url().endsWith('/api/bundles/team-collaboration/call-bound') && request.postDataJSON().action === 'task.view.get');
  unavailable = false;
  await page.evaluate(() => (window as any).workspaceState.resyncBundles());
  const taskReadRequest = await reverifiedTask;
  try {
    assert.deepEqual(taskReadRequest.postDataJSON(), { contractVersion: 1, action: 'task.view.get', scope: { projectId: 'project-one', taskId: 'recovery-task' } });
    assert.deepEqual(JSON.parse(taskReadRequest.headers()['x-icode-expected-identity']), { contractVersion: 1, subject: 'business-owner', serviceBindingId: `sha256:${'a'.repeat(64)}` });
    assert.equal(await dialog.count(), 0, 'identity recovery alone cannot reopen the editor before a fresh task/node read');
  }
  finally { releaseFreshRead(); }
  await dialog.getByRole('textbox', { name: '进展正文' }).waitFor();
  assert.equal(await dialog.getByRole('textbox', { name: '进展正文' }).inputValue(), 'Core 恢复前尚未提交的原始进展');
  assert.equal(await page.evaluate(() => (window as any).originalTaskCanvas.isConnected), false, 'the assertion observes a genuinely remounted production workspace');
  assert.equal(state.calls.some(call => call.action === 'progress.append'), false, 'restoring an editor never submits it');
  await dialog.getByRole('button', { name: '保留草稿', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  state.subject = 'another-member';
  await page.evaluate(() => (window as any).workspaceState.refreshAccount());
  await page.waitForFunction(() => document.querySelector('[data-project-experience]')?.getAttribute('data-screen') === 'projects');
  assert.equal(await dialog.count(), 0);
  await page.evaluate(hash => (window as any).workspaceState.navigate(hash), hash);
  await page.getByRole('button', { name: '记录进展', exact: true }).click();
  assert.equal(await dialog.getByRole('textbox', { name: '进展正文' }).inputValue(), '', 'another subject cannot inherit the former input');
  await dialog.getByRole('button', { name: '保留草稿', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  state.subject = 'business-owner'; state.service = 'b';
  await page.evaluate(() => (window as any).workspaceState.refreshAccount());
  await page.waitForFunction(() => document.querySelector('[data-project-experience]')?.getAttribute('data-screen') === 'projects');
  await page.evaluate(hash => (window as any).workspaceState.navigate(hash), hash);
  await page.getByRole('button', { name: '记录进展', exact: true }).click();
  assert.equal(await dialog.getByRole('textbox', { name: '进展正文' }).inputValue(), '', 'a different service binding cannot inherit the former editor');
  await dialog.getByRole('button', { name: '保留草稿', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  state.service = 'a';
  await page.evaluate(() => (window as any).workspaceState.refreshAccount());
  await page.waitForFunction(() => document.querySelector('[data-project-experience]')?.getAttribute('data-screen') === 'projects');
  await page.evaluate(hash => (window as any).workspaceState.navigate(hash), '#projects?team=team-one&project=project-one&tab=workspace&task=other-task&node=recovery-node');
  await page.getByRole('button', { name: '记录进展', exact: true }).click();
  assert.equal(await dialog.getByRole('textbox', { name: '进展正文' }).inputValue(), '', 'a different task with the same node ID cannot inherit the former input');
  await dialog.getByRole('button', { name: '保留草稿', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(hash => (window as any).workspaceState.navigate(hash), '#projects?team=team-one&project=project-one&tab=workspace&task=recovery-task&node=other-node');
  await page.getByRole('button', { name: '记录进展', exact: true }).click();
  assert.equal(await dialog.getByRole('textbox', { name: '进展正文' }).inputValue(), '', 'another node on the original task cannot inherit the former input');
  await dialog.getByRole('button', { name: '保留草稿', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(hash => (window as any).workspaceState.navigate(hash), '#projects?team=team-one&project=project-two&tab=workspace&task=recovery-task&node=recovery-node');
  await page.getByRole('button', { name: '记录进展', exact: true }).click();
  assert.equal(await dialog.getByRole('textbox', { name: '进展正文' }).inputValue(), '', 'another project with the same task/node IDs cannot inherit the input');
  assert.equal(state.calls.some(call => call.action === 'progress.append'), false);
  assert.deepEqual(state.errors, []);
});

caseTest('unchanged workspace refreshes retain the public canvas while replaced account failures cannot revoke it', {
  category: 'unit', reason: 'Chromium runs the real provider chain, navigation and live task UI with controlled read timing; checks DOM ownership, explicit upstream failures and recovery without changing service data.', timeout: 30000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; page.setDefaultTimeout(6000);
  state.live = true; state.public = true;
  const task = lifecycleTask('public-task', '持续可读的公开任务'); task.access = 'public'; state.taskViews = [task];
  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=workspace&task=public-task`);
  await page.locator('[data-workspace-node-title]', { hasText: '默认处理节点' }).waitFor();
  await page.evaluate(() => { (window as any).workspaceRoot = document.querySelector('[data-project-experience]'); });
  const before = await page.evaluate(() => ({ snapshots: (window as any).workspaceState.snapshots(), lifecycle: { ...(window as any).regionLifecycle } }));
  await page.evaluate(() => (window as any).workspaceState.refreshTeam());
  assert.deepEqual(await page.evaluate(() => (window as any).workspaceState.snapshots()), before.snapshots, 'a read refresh must not publish pending or a new scope when nothing changed');
  assert.equal(await page.evaluate(() => (window as any).workspaceRoot.isConnected), true);
  assert.deepEqual(await page.evaluate(() => (window as any).regionLifecycle), before.lifecycle);

  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve });
  let slow = true, failed = false;
  await page.route('**/api/bundles/account-access/call', async route => {
    if (route.request().postDataJSON().action !== 'status') { await route.continue(); return; }
    if (slow) { slow = false; entered(); await gate; await route.fulfill({ status: 503, json: { error: 'replaced account read timed out' } }); }
    else if (failed) await route.fulfill({ status: 503, json: { error: 'current account read failed' } });
    else await route.continue();
  });
  await page.evaluate(() => { (window as any).accountRead = (window as any).workspaceState.refreshAccount().then(() => true, () => false); });
  await started; await page.evaluate(() => (window as any).workspaceState.recheckAccount()); release();
  assert.equal(await page.evaluate(() => (window as any).accountRead), true, 'a failure from a replaced observation cannot fail the latest account read');
  assert.deepEqual(await page.evaluate(() => (window as any).workspaceState.snapshots()), before.snapshots);
  assert.equal(await page.evaluate(() => (window as any).workspaceRoot.isConnected), true);
  assert.deepEqual(await page.evaluate(() => (window as any).regionLifecycle), before.lifecycle);

  failed = true;
  assert.equal(await page.evaluate(() => (window as any).workspaceState.refreshProject().then(() => true, () => false)), false);
  await page.getByRole('alert').filter({ hasText: 'current account read failed' }).waitFor();
  assert.deepEqual(await page.evaluate(() => (window as any).workspaceState.snapshots().map((snapshot: { status: string }) => snapshot.status)), ['failed', 'failed', 'failed']);
  assert.equal(await page.locator('[data-project-experience]').count(), 0, 'a current identity failure revokes the canvas');
  assert.equal(await page.getByText('正在读取项目范围…', { exact: true }).count(), 0);
  failed = false; await page.getByRole('button', { name: '重新读取', exact: true }).click();
  await page.locator('[data-workspace-node-title]', { hasText: '默认处理节点' }).waitFor();
  assert.equal(await page.getByLabel(/^节点状态：.*，只读$/).count(), 1);
  assert.equal(await page.getByRole('combobox', { name: '节点状态', exact: true }).count(), 0);
  const recovered = await page.evaluate(() => (window as any).workspaceState.snapshots());
  assert.equal(recovered[1].value.teamId, undefined); assert.equal(recovered[2].value.scope.access, 'public');
  assert.equal(recovered[2].value.scope.permissions.loadContext, false);
  state.denied = true;
  await page.evaluate(() => {
    const base = Date.now; Date.now = () => base() + 61_000;
    try { window.dispatchEvent(new Event('focus')); } finally { Date.now = base; }
  });
  await page.getByRole('alert').filter({ hasText: 'project access denied' }).waitFor();
  assert.equal((await page.evaluate(() => (window as any).workspaceState.snapshots()))[2].status, 'failed');
  assert.equal(await page.locator('[data-project-experience]').count(), 0, 'real project permission loss revokes the canvas');
  assert.equal(state.calls.some(item => item.action === 'binding.list' || item.action === 'members'), false);
  assert.deepEqual(state.errors, []);
});

caseTest('project scope reads share an in-flight focus check and recover the same task after a network error', {
  category: 'unit', reason: 'Chromium drives project access revalidation while task collaboration is open, then injects a transport failure and verifies the explicit read-only recovery path.', timeout: 30000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f;
  state.live = true; state.taskViews = [lifecycleTask('selected-task', '窗口切换后的任务')];
  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=workspace&task=selected-task`);
  const node = page.locator('[data-workspace-node-title]', { hasText: '默认处理节点' });
  await node.waitFor();
  let entered!: () => void, release!: () => void, reads = 0, fail = false;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/bundles\/(project-management|project-blueprint)\/call-bound$/, async route => {
    const command = route.request().postDataJSON();
    if (command.action !== 'project.get') return route.continue();
    reads++;
    if (reads === 1) { entered(); await gate; }
    if (fail) return route.fulfill({ status: 502, json: { error: 'fetch failed' } });
    return route.continue();
  });
  const resolved = page.waitForResponse(response => response.url().endsWith('/project-management/call-bound') &&
    response.request().postDataJSON().action === 'project.access.resolve');
  await page.evaluate(() => {
    const base = Date.now; let offset = 61_000;
    (window as any).__advanceFocusClock = (ms: number) => { offset += ms; };
    Date.now = () => base() + offset;
    window.dispatchEvent(new Event('focus'));
  });
  await started;
  await page.evaluate(() => { (window as any).__advanceFocusClock(61_000); window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('focus')); });
  release();
  await resolved;
  assert.equal(reads, 1);
  assert.equal(await node.isVisible(), true);
  fail = true;
  await page.evaluate(() => { (window as any).__advanceFocusClock(61_000); window.dispatchEvent(new Event('focus')); });
  await page.getByRole('alert').filter({ hasText: '云端服务暂不可达' }).waitFor();
  assert.equal(await node.count(), 0, 'a failed authorization read cannot leave task data on screen');
  fail = false;
  await page.getByRole('button', { name: '重新读取', exact: true }).click();
  await node.waitFor();
  assert.match(new URL(page.url()).hash, /task=selected-task/);
  assert.equal(state.calls.some(item => Object.hasOwn(item, 'operationId')), false);
  assert.deepEqual(state.errors, []);
});

caseTest('project-only permission changes revoke retained management forms without changing the selected team', {
  category: 'unit', reason: 'Chromium runs the production scope provider and project settings after an authoritative Owner change; unchanged team membership must not retain old management actions.', timeout: 20000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; page.setDefaultTimeout(6000);
  await page.clock.install();
  await page.goto(`${f.url}/#projects?project=project-one&tab=settings`);
  await page.getByRole('button', { name: '保存项目信息', exact: true }).waitFor();
  const before = await page.evaluate(() => (window as any).workspaceState.snapshots());
  const initialSettledDeadline = Date.now() + 5_000;
  while (state.calls.filter(c => c.action === 'project.template.list').length < 1) {
    if (Date.now() > initialSettledDeadline) throw new Error('timed out waiting for initial task configuration template list to settle');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const templateListsBeforeFocus = state.calls.filter(c => c.action === 'project.template.list').length;
  state.projectOwner = 'member-two'; state.projectRevision = 2;
  await page.clock.fastForward(61_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => (window as any).workspaceState.snapshots()[2].value?.scope?.permissions.manage === false);
  await page.getByRole('button', { name: '保存项目信息', exact: true }).waitFor({ state: 'hidden' });
  const after = await page.evaluate(() => (window as any).workspaceState.snapshots());
  assert.equal(after[1].value.selectionRevision, before[1].value.selectionRevision);
  assert.equal(after[2].value.scope.projectRevision, 2);
  assert.equal(after[2].value.scope.permissions.loadContext, true, 'the same team member retains their own local context access');
  assert.equal(await page.getByRole('button', { name: '保存任务配置', exact: true }).count(), 0);
  await page.locator('[data-project-experience]').waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-project-experience] [aria-busy="true"]'));
  const settledDeadline = Date.now() + 5_000;
  while (state.calls.filter(c => c.action === 'project.template.list').length <= templateListsBeforeFocus) {
    if (Date.now() > settledDeadline) throw new Error('timed out waiting for remounted task configuration template list to settle');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const callsBeforeIdle = state.calls.length;
  state.denied = true;
  await page.clock.fastForward(61_000);
  assert.equal(state.calls.filter(c => c.action === 'project.get' || c.action === 'project.access.resolve').length, state.calls.slice(0, callsBeforeIdle).filter(c => c.action === 'project.get' || c.action === 'project.access.resolve').length, 'idle page without focus does not run background project polling');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => {
    const project = (window as any).workspaceState.snapshots()[2];
    return project.status === 'failed' && project.error?.includes('project access denied');
  });
  await page.locator('[data-project-experience]').waitFor({ state: 'detached' });
  await page.getByRole('alert').filter({ hasText: 'project access denied' }).waitFor();
  assert.equal(await page.locator('[data-project-experience]').count(), 0, 'foreground visibility return revokes the denied scope');
  assert.equal(state.calls.some(item => item.action === 'project.update' || item.action === 'task.configuration.application.replace'), false);
  assert.deepEqual(state.errors, []);
});

caseTest('project settings owner picker labels the roster with display name and employee number and searches by either', {
  category: 'unit', reason: 'Project settings owner picker shows display name + employee number (falling back to username) and searches by name, account or employee number.', timeout: 30000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; page.setDefaultTimeout(6000);
  await page.goto(`${f.url}/#projects?project=project-one&tab=settings`);
  const owner = page.getByRole('combobox', { name: '项目业务 Owner', exact: true }); await owner.waitFor();
  const dropdown = await openAntdSelectDropdown(page, owner);
  await assertAntdOptions(dropdown, ['业务负责人E1001', '团队创建者E1002', '项目成员'], { unordered: true });
  for (const [query, expected] of [['E1002', ['团队创建者E1002']], ['成员', ['项目成员']], ['business-owner', ['业务负责人E1001']]] as const) {
    await owner.fill(query); await assertAntdOptions(dropdown, expected);
  }
  await page.keyboard.press('Escape');
  assert.equal(state.calls.some(call => call.action === 'project.update'), false);
  assert.deepEqual(state.errors, []);
});

caseTest('task configuration center publishes the selected project object and its explicit configuration dialog', {category:'unit',reason:'The production global page and project configuration modal share the same provider context, with no publication or task write while opening and closing.',timeout:30000},async t=>{
  const f=await browserFixture({configurationCenter:true});t.after(()=>f.close());const {page,state}=f
  await page.goto(`${f.url}/#task-configuration`);await selectAntdOption(page,'模板所属项目','正式协作项目')
  await page.getByRole('button',{name:'普通任务',exact:true}).waitFor()
  const objects=()=>page.evaluate(()=>(window as any).workspaceState.assistantObjects())
  await page.waitForFunction(()=>(window as any).workspaceState.assistantObjects().objects.some((item:any)=>item.capability==='team-collaboration.task-configuration'))
  const original=await objects();assert.deepEqual(original.issues,[]);assert.equal(original.objects.length,1);assert.deepEqual(original.objects[0].input.target,{scene:'project-task-configuration',projectId:'project-one',teamId:'team-one'})
  await page.getByRole('button',{name:'通过 iCode 配置',exact:true}).click();const dialog=page.getByRole('dialog',{name:'启动协作会话',exact:true});await dialog.waitFor()
  await page.waitForFunction(()=>(window as any).workspaceState.assistantObjects().objects.some((item:any)=>item.layer==='dialog'))
  const opened=await objects();assert.equal(opened.objects.length,1,'the active dialog owns the same project configuration capability');assert.equal(opened.objects[0].layer,'dialog');assert.deepEqual(opened.objects[0].input.target,original.objects[0].input.target)
  await dialog.getByRole('button',{name:'Close',exact:true}).click();await dialog.waitFor({state:'hidden'});await page.waitForFunction(()=>(window as any).workspaceState.assistantObjects().objects.length===1)
  assert.deepEqual((await objects()).objects,original.objects);assert.equal(state.calls.some(call=>/publish|replace|task.create/.test(String(call.action))),false);assert.deepEqual(state.errors,[])
})

caseTest('project settings retain their read-only object around the explicit project task configuration dialog', {
  category: 'unit', reason: 'Chromium mounts the real project settings and task configuration region with their own provider state; verifies original project scope, dialog focus, dirty-state protection and absence of native or service writes.', timeout: 30000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; page.setDefaultTimeout(6000);
  await page.goto(`${f.url}/#projects?team=team-one`);
  await page.getByRole('button', { name: '项目概览', exact: true }).click();
  await page.getByRole('tab', { name: '项目设置', exact: true }).click();
  const configure = page.getByRole('button', { name: '通过 iCode 配置', exact: true }); await configure.waitFor();
  const objects = () => page.evaluate(() => (window as any).workspaceState.assistantObjects());
  await page.waitForFunction(() => (window as any).workspaceState.assistantObjects().objects.length === 1);
  const original = await objects(); assert.deepEqual(original.issues, []); assert.equal(original.objects[0].capability, 'project-management.project-reading');
  assert.equal(original.objects[0].input.projectId, 'project-one'); assert.equal(original.objects[0].access.launch, false);
  const launch = page.getByRole('button', { name: '用 Agent 处理', exact: true }); assert.equal(await launch.isDisabled(), true);
  await configure.click(); const dialog = page.getByRole('dialog', { name: '启动协作会话', exact: true }); await dialog.getByRole('button', { name: '新建会话', exact: true }).waitFor();
  await page.waitForFunction(() => (window as any).workspaceState.assistantObjects().objects.some((item: { layer?: string }) => item.layer === 'dialog'));
  const opened = await objects(), focused = opened.objects.filter((item: { layer?: string }) => item.layer === 'dialog');
  assert.equal(opened.objects.length, 2); assert.equal(focused.length, 1); assert.equal(focused[0].capability, 'team-collaboration.task-configuration');
  const target = { scene: 'project-task-configuration', projectId: 'project-one', teamId: 'team-one' };
  assert.deepEqual(focused[0].input.target, target); assert.equal(focused[0].access.launch, true);
  assert.equal(opened.objects.find((item: { capability: string }) => item.capability === 'project-management.project-reading').key, original.objects[0].key);
  await page.waitForFunction(() => !document.querySelector('[role="dialog"] button.ant-btn-primary')?.hasAttribute('disabled'));
  assert.deepEqual(state.calls.filter(call => call.action === 'assistant.session.list').at(-1)?.target, target);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => (window as any).workspaceState.assistantObjects().objects.length === 1);
  assert.deepEqual((await objects()).objects, original.objects); assert.equal(await launch.isDisabled(), true);
  await page.getByRole('button',{name:'普通任务',exact:true}).click();await page.getByRole('textbox',{name:'模板定义'}).fill('{');assert.equal(await configure.isDisabled(),true,'an unsaved project template cannot be overwritten by starting another editor');
  assert.equal(state.calls.some(call => /prepare|start|publish|replace|create/.test(String(call.action))), false);
  assert.deepEqual(state.errors, []);
});


function textContrast(foreground: string, background: string) {
  const luminance = (color: string) => color.match(/\d+(?:\.\d+)?/g)!.slice(0, 3).map(value => Number(value) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0)
  const [low, high] = [luminance(foreground), luminance(background)].sort((a, b) => a - b)
  return (high + .05) / (low + .05)
}

async function browserFixture(options: { domainSessions?: Record<string, unknown>[]; hostContribution?: boolean; configurationCenter?: boolean; overviewRegions?: boolean } = {}) {
  const bundle = await build({ stdin: { contents: `import { mountLiveProjectFixture } from "./business/tests/integration/project-management/project-live.fixture.tsx"; mountLiveProjectFixture(${JSON.stringify(options)});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'esm', define: { 'process.env.NODE_ENV': '"production"', BUNDLE_VERSION: '"1.0.0-test"' } })
  const state = { extraMembers: [] as Array<Record<string, unknown>>, newerRuntime:undefined as Record<string,unknown>|undefined,architectureRuntime:undefined as Record<string,unknown>|undefined,architectureVersion:1,architectureError:false, personalWork: {} as Record<string,TaskPersonalWork>, recentSessions: [] as ICodeRecentSession[], recentFailed: false, shared:false, importSupported:true,invalidImport:false,pendingEntry:undefined as Record<string,unknown>|undefined,projectOwner: 'business-owner', projectRevision: 1, projectVisibility: 'public' as 'team' | 'public', projectRepositories: undefined as ProjectRepository[] | undefined, projectResources: [] as Array<Record<string, unknown>>, projectOverviewConfig: undefined as ProjectDefinition['overviewConfig'], projectBlueprint: null as Record<string, unknown> | null, domainOverview: null as Record<string, unknown> | null, qualityOverview: null as Record<string, unknown> | null, qualityReadiness: [] as Array<Record<string, unknown>>, environments: [] as Array<Record<string, unknown>>, memberCapabilities: undefined as string[] | undefined, failProjectUpdate: false, service: 'a', otherProject: false, live: false, taskViews: [] as TaskView[], delay: 0, taskDenied: false, listFailed: false, subject: 'business-owner', public: false, denied: false, switchAt: '', hasBinding: true, selectedBinding: 'local-checkout' as string | null, bindingId: 'local-checkout', bindingRoot: '', bindingResolveDiagnostic: '', selectionRevision: 1, rejectBinding: false, calls: [] as Array<Record<string, unknown>>, bundleCalls: [] as Array<{ bundle: string; action: string }>, errors: [] as string[], template: undefined as undefined | Record<string, unknown>, templateHistory: [] as Array<Record<string, unknown>>, sharedTemplates: [] as Array<Record<string, any>>, teams: [{ id: 'team-one', name: '协作团队', ownerUserId: 'team-owner', ownerUsername: '团队创建者', createdAt: '2026-11-04T00:00:00.000Z', memberCount: 2, myRole: 'member' }] as GroupListEntry[] }
  const identity = () => ({ contractVersion: 1, subject: state.subject, serviceBindingId: `sha256:${state.service.repeat(64)}` })
  const project = { projectId: 'project-one', teamId: 'team-one', name: '正式协作项目', description: '真实合同浏览器 fixture', revision: 1, updatedAt: '2026-11-12T02:00:00.000Z', businessOwnerId: 'business-owner', visibility: 'public', repositories: [{ repositoryId: 'primary', identity: 'example.invalid/owner/repo', remoteUrl: 'https://example.invalid/owner/repo.git' }], resources: [] }
  const canManageProject = () => !state.public && (state.subject === state.projectOwner || state.memberCapabilities?.includes('project.manage') === true)
  const view = (projectId = project.projectId) => ({ contractVersion: 1, subject: state.subject, project: { ...project, projectId, businessOwnerId: state.projectOwner, revision: state.projectRevision, visibility: state.projectVisibility, repositories: state.projectRepositories ?? project.repositories, resources: state.projectResources, ...(state.projectOverviewConfig ? { overviewConfig: state.projectOverviewConfig } : {}), name: projectId === project.projectId ? project.name : '另一个隔离项目' }, permissions: { read: true, write: canManageProject() } })
  const templates = builtinTemplates('team-one','project-one').map(item=>({...item,ownerId:'builtin',seriesRevision:item.revision}))
  const projectTemplates=['default','feature','bug'].map((id,index)=>{const definition=newWorkflow(id);definition.title=['普通任务','功能开发','问题修复'][index];const source=JSON.stringify(definition),result=validateSource(source);if(!result.valid)throw Error('invalid project fixture');return {contractVersion:1,projectId:'project-one',id,title:definition.title,isDefault:index===0,latestRevision:1,revision:1,deletedAt:null,manifestSha256:result.manifest.manifestSha256,manifest:result.manifest,source,updatedBy:'business-owner',updatedAt:'2026-11-30',publishedBy:'business-owner',publishedAt:'2026-11-30'}})
  const uiTasks = new UiOperations()
  const reply = (input: Record<string, unknown>): unknown => {
    const manage = state.subject === state.projectOwner && !state.public
    switch (input.action) {
      case 'ui.submit': {
        const command = input.command
        if (!command || typeof command !== 'object' || Array.isArray(command)) throw new Error('Invalid UI task command')
        state.calls.push(command as Record<string, unknown>)
        return uiTasks.submit(async () => reply(command as Record<string, unknown>), JSON.stringify(identity()))
      }
      case 'ui.result':
        return uiTasks.read(String(input.id), JSON.stringify(identity()))
      case 'status': return { account: { userId: state.subject, username: state.subject } }
      case 'request-identity': return identity()
      case 'connection.list': return { configured: true, connections: [{ connectionId: 'remote-connection', provider: 'github', instance: 'https://api.github.com', accountId: '44', login: 'remote-owner', revision: 1 }] }
      case 'repository.list': return { items: [{ repositoryId: '123', instance: 'https://api.github.com', fullName: 'remote-owner/live-repo', url: 'https://github.com/remote-owner/live-repo', private: true }] }
      case 'workspace.inspect': return { root: input.root, fingerprint: 'scan', repositories: ['api','ui'].map(name => ({ repositoryId: name, identity: 'example.invalid/'+name, remoteUrl: 'https://example.invalid/'+name, directories: [name] })) }
      case 'workspace.create': if (state.rejectBinding) throw Object.assign(new Error('项目已创建，本机目录绑定未确认'), { status: 503 }); return { state: 'succeeded', operationId: input.operationId }
      case 'project.authority': return { contractVersion: 1, subject: state.subject }
      case 'project.list': return { contractVersion: 1, projects: input.teamId && input.teamId !== project.teamId ? [] : [view(), ...(state.otherProject ? [view('project-two')] : [])] }
      case 'project.get': return view(String(input.projectId))
      case 'project.blueprint.get': return { contractVersion: 1, subject: state.subject, projectId: String(input.projectId), blueprint: state.projectBlueprint, permissions: { read: true, publish: manage } }
      case 'ai-guide.read': return { directory: 'checkout', hasRules: false, skills: [] }
      case 'project.domain.overview': return state.domainOverview ?? { contractVersion: 1, subject: state.subject, projectId: String(input.projectId), domains: [] }
      case 'quality.overview.get': return state.qualityOverview ?? { projectId: String(input.projectId), catalogs: [], recent: [], cases: { total: 0, linked: 0, unlinked: 0 } }
      case 'quality.readiness.list': return { items: state.qualityReadiness, nextCursor: null }
      case 'env.list': {
        const canEnvUse = !state.public && (manage || (state.memberCapabilities ? state.memberCapabilities.includes('env.use') : true))
        if (!canEnvUse) throw Object.assign(new Error('env.use capability required'), { status: 403, code: 'permission-denied' })
        return { environments: state.environments, hasMore: false, subject: state.subject, permissions: { use: canEnvUse, manage } }
      }
      case 'architecture.environments': return [{envId:'test-id',revision:4,name:'集成测试',slug:'integration',tier:'test'}]
      case 'architecture.agents': return ['chrys','codex'].map(adapterId=>({name:adapterId,owner:{adapterId,instanceId:'local-'+adapterId,environment:'local'}}))
      case 'architecture.models': return [{id:(input.owner as {adapterId:string}).adapterId+'-model',label:'Test Model '+(input.owner as {adapterId:string}).adapterId}]
      case 'architecture.explore':
        state.architectureRuntime={environment:'source',source:'Agent',start:'2026-01-01T10:00Z',end:'2026-01-01T10:31Z',truncated:false,edges:[]}
        return {snapshot:state.architectureVersion}
      case 'architecture.plan': return [{...project.repositories[0],current:'feature',branch:'main',revision:'b'.repeat(40),choices:{main:'b'.repeat(40)}}]
      case 'architecture.refresh':
        if(state.architectureError) throw Object.assign(new Error('仓库采集失败'),{status:409})
        state.architectureVersion++
        return {snapshot:state.architectureVersion}
      case 'project.architecture.get': {
        const history=Array.from({length:state.architectureVersion},(_,i)=>({snapshot:state.architectureVersion-i,publishedBy:state.projectOwner,publishedAt:'2026-12-16T11:00:00Z'}))
        const header=history.find(h=>String(h.snapshot)===input.snapshot)??history[0]
        return {history, ...header, canPublish:manage,projectRevision:state.projectRevision,repositories:header?[{
          runtime:header.snapshot===1?state.architectureRuntime:state.newerRuntime,
          identity:project.repositories[0].identity,branch:'main',activity:{shallow:false,paths:['app/main.ts','lib/model.ts'],commits:[['abc',8,[[0,20,2],[1,4,1]]]]},
          discovery:{facts:[{kind:'source',from:'app',to:'Redis',path:'app/main.ts',line:7,rule:'驱动或 SDK 导入'},
            {kind:'source',from:'worker/src',to:'Redis',path:'worker/src/cache.ts',line:3,rule:'驱动或 SDK 导入'},
            {kind:'source',from:'engineering/testing',to:'Redis',path:'engineering/testing/cache.ts',line:4,rule:'驱动或 SDK 导入'}],issues:[],truncated:false},
          roots:[],tests:[['app/tests/example.ts',5]],repositoryId:'primary',revision:(header.snapshot===1?'a':'b').repeat(40),
          files:[['app/main.ts',30],['lib/model.ts',10]],edges:[[0,1,true]],errors:[],analyzed:2,unresolved:0,
        }]:[]}
      }
      case 'project.update': {
        if (!canManageProject()) throw Object.assign(new Error('project manage denied'), { status: 403 })
        if (state.failProjectUpdate) throw Object.assign(new Error('项目修订已过期，请刷新后重试'), { status: 409 })
        if (input.expectedRevision !== state.projectRevision) throw Object.assign(new Error('revision conflict'), { status: 409 })
        const definition = input.definition as ProjectDefinition
        state.projectRepositories = definition.repositories
        project.name = definition.name
        if (definition.visibility === 'team' || definition.visibility === 'public') state.projectVisibility = definition.visibility
        if (typeof definition.businessOwnerId === 'string') state.projectOwner = definition.businessOwnerId
        if (typeof definition.description === 'string') project.description = definition.description
        state.projectOverviewConfig = definition.overviewConfig
        state.projectRevision++
        return view(String(input.projectId))
      }
      case 'project.access.resolve': if (state.denied) throw Object.assign(new Error('project access denied'), { status: 403 }); return { contractVersion: 1, subject: state.subject, projectId: input.projectId, teamId: project.teamId, projectRevision: state.projectRevision, businessOwnerId: state.projectOwner, visibility: state.projectVisibility, access: state.public ? 'public' : 'member', rolesRevision: 0, roleIds: state.public ? [] : manage ? ['owner'] : ['member'], capabilities: state.public ? [] : manage ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : (state.memberCapabilities ?? ['env.use', 'testcase.use', 'task.use']), permissions: { read: true, manage: canManageProject(), contribute: !state.public, loadContext: !state.public } }
      case 'icode.entry.recent': if (state.recentFailed) throw Object.assign(new Error('recent sessions failed'), {status:503}); return {contractVersion:1,subject:state.subject,projectId:input.projectId,sessions:state.recentSessions.filter(item=>item.scope.projectId===input.projectId)}
      case 'icode.entry.sessions': { const scope=input.scope as {projectId:string;taskId?:string;nodeId?:string}; return {sessions:state.recentSessions.filter(item=>item.scope.projectId===scope.projectId&&item.scope.taskId===scope.taskId&&(!scope.nodeId||item.scope.nodeId===scope.nodeId)),hasMore:false} }
      case 'icode.entry.preview': {
        const scope = input.scope as { projectId:string; taskId?: string; nodeId?: string }, original = state.recentSessions.find(item=>item.scope.projectId===scope.projectId&&item.scope.taskId===scope.taskId&&(!input.sourceRequestId||item.requestId===input.sourceRequestId)), ready = state.hasBinding && !!state.selectedBinding
        const result = { ...(state.pendingEntry?{pendingOperation:state.pendingEntry,pendingEnd:{operation:state.pendingEntry,reason:'directory-revision-changed',message:'上次导入的本机项目目录已变更。'}}:{}),sharedSessions:state.shared&&scope.taskId?[{scope:{projectId:project.projectId,taskId:scope.taskId,...(scope.nodeId?{nodeId:scope.nodeId}:{}),linkId:'private-shared-link'},snapshotId:'fixed-shared-snapshot',title:'跨设备原生会话',contributor:'源贡献者',syncedAt:'2026-11-07T08:00:00Z',pending:true,option:{available:ready&&state.importSupported,proof:`shared:${state.selectionRevision}:${state.importSupported}`,cwd:state.bindingRoot||'/recipient/project-parent',instanceName:'接收机 iCode',roleName:'接收机角色',modelName:'接收机模型',...(!ready?{setup:'directory',reason:'先设置本机项目根目录'}:!state.importSupported?{reason:'当前 iCode 实例不支持原生会话导入。'}:{})}}]:[],projectName:project.name, ...(scope.taskId?{taskTitle:scope.taskId,taskKey:scope.taskId}:{}), ...(scope.nodeId?{nodeTitle:scope.nodeId}:{}), recent:original?{exists:true,available:original.available,sourceRequestId:original.requestId,proof:'fixed-recent-proof',session:{title:original.title,state:'restorable',successfulAt:original.successfulAt}}:{exists:false,available:false,proof:'none',reason:'当前范围暂无会话'},newSession:{available:ready,proof:`binding:${state.selectionRevision}`,cwd:state.bindingRoot||`/device/${state.subject}/repo`,instanceName:'iCode',roleName:'受控角色',modelName:'受控模型',...(!ready?{setup:'directory',reason:'先设置本机项目根目录'}:{})} }
        if(input.part==='new')delete (result as any).recent;else if(input.part==='recent')delete (result as any).newSession
        return result
      }
      case 'icode.entry.open': if(state.invalidImport){state.pendingEntry={...input};return{status:'attention',message:'目录版本已变化，请核对原请求。'}}return {status:'opened',message:'已打开'}
      case 'icode.entry.end': if(!state.pendingEntry)throw new Error('No invalid import');state.pendingEntry=undefined;state.invalidImport=false;return{status:'ended',reason:'import-ended',message:'已结束该请求，请重新选择共享会话。'}
      case 'project-session.get': return { sessionId: String(input.sessionId), scope: {kind:'project-session',projectId:input.projectId}, bindingId: input.sessionId, scopeRevision:1,streamId:'project-stream',ownerId:'member-two',title:'项目排查记录',selection:'entire-session',
        ...(input.sessionId === 'cloud-session' ? { hasTextIndex: true, textVersion: 'cloud-text-13', meaningful: true } : {}),
        identity:{adapterId:'chrys',instanceId:'sender',nativeSessionId:'native-one',workspaceId:'source'},latestReadySnapshotRef:{provider:'data-platform-server',snapshotId:'fixed-cloud',bindingId:input.sessionId,scopeRevision:1,streamId:'project-stream',sourceRevision:13,root:{kind:'page',sha256:'a'.repeat(64),sizeBytes:123},descriptor:{selection:'entire-session',complete:true}} }
      case 'project-session.domain.stats': return { projectId: input.projectId, stats: {} }
      case 'project-session.query': return {
        totalCount: options.domainSessions?.length ?? 0,
        projectId: String(input.projectId),
        sessions: (options.domainSessions ?? []).map((item: Record<string, unknown>) => ({
          ...item,
          sessionId: String(item.projectSessionId ?? item.sessionId ?? ''),
          bindingId: String(item.projectSessionId ?? item.sessionId ?? ''),
          ownerId: String(item.ownerId ?? item.authorId ?? 'member-two'),
          canContinue: item.canContinue !== false,
          hasTextIndex: item.hasTextIndex ?? item.sourceKind === 'domain-indexed',
          snapshotState: item.snapshotState ?? (item.sourceKind === 'domain-indexed' ? 'text-ready' : 'synced'),
          taskRefs: Array.isArray(item.taskRefs) ? item.taskRefs : [],
          relatedDomainKeys: Array.isArray(item.relatedDomainKeys) ? item.relatedDomainKeys : [],
          touchedFiles: Array.isArray(item.touchedFiles) ? item.touchedFiles : [],
        })),
        hasMore: false,
        nextCursor: null,
      }
      case 'project-session.text.read': return {
        version: 'cloud-text-13', sourceRevision: 13,
        turns: input.sessionId === 'cloud-session' ? [{ turnId: 'cloud-question', role: 'user', turnNumber: 1, phase: 'unknown', content: '项目会话历史问答' }] : [],
      }
      case 'project-session.domain.set': return { ok: true }
      case 'project-session.list': return {sessions:[]}
      case 'project-session.read': return {state:'ready',messages:[{role:'user',content:'项目会话完整历史'}],total:1}
      case 'project-session.children.get': return {children:[]}
      case 'shared-session.lineage.origin.get': return {parent:null}
      case 'task.session.list': return {sessions:[],nextCursor:null}
      case 'assistant.session.options': return {title:'项目任务配置',canLaunch:true,canModify:true,environment:{available:true,instanceName:'iCode'}}
      case 'assistant.session.list': return {sessions:[],hasMore:false}
      case 'project.template.list': return {contractVersion:1,projectId:input.projectId,templates:projectTemplates.map(item=>({...item,projectId:input.projectId})),permissions:{manage}}
      case 'project.template.read': return {...projectTemplates.find(item=>item.id===input.templateId),projectId:input.projectId}
      case 'project.template.publish': {if(!manage)throw Object.assign(Error('permission denied'),{status:403});const validation=validateSource(String(input.source));if(!validation.valid)throw Error('invalid definition');const existing=projectTemplates.find(item=>item.id===validation.manifest.id);if(!existing)throw Error('unknown fixture template');if(input.expectedRevision!==existing.revision)throw Error('revision conflict');Object.assign(existing,{source:String(input.source),title:validation.manifest.title,manifest:validation.manifest,manifestSha256:validation.manifest.manifestSha256,revision:existing.revision+1,latestRevision:existing.revision+1});return existing}
      case 'task.configuration.permissions': return {contractVersion:1,canCreate:manage}
      case 'shared.template.read': { const ref=input.template as {id:string;version:string}; const found=[...templates,...state.sharedTemplates].find(item=>item.template.id===ref.id&&item.template.version===ref.version); if(!found)throw new Error('Unknown fixed built-in template'); return found }
      case 'task.configuration.effective': return { contractVersion: 1, projectId: input.projectId, teamId:'team-one',model:'project-templates',defaultTemplateId:'default',permissions:{manage},templates:projectTemplates,source: 'project-template', projectRevision: 0, entries: [{ typeId:'default', typeRevision:1, name:'普通任务', description:'',ownerId:'builtin',template:{ id:'builtin.task.default', version:'1.0.0', manifestSha256:'a'.repeat(64) }, templateTitle:'直接处理' }] }
      case 'task.configuration.type.list': return { contractVersion:1, types:[{id:'default',revision:1,ownerId:'builtin',name:'普通任务',description:'',template:{id:'builtin.task.default',version:'1.0.0',manifestSha256:'a'.repeat(64)}}] }
      case 'shared.template.list': return { contractVersion:1, templates:[...templates,...state.sharedTemplates].map(item=>({...item,title:item.manifest.title,manifestSha256:item.manifest.manifestSha256})) }
      case 'task.configuration.application.get': return { contractVersion:1, application:null }
      case 'my-groups': return state.public ? [] : state.teams.map(({ myRole: _role, ownerUsername: _owner, ...group }): GroupSummary => group)
      case 'list': return state.public ? [] : state.teams
      case 'create': {
        const group: GroupSummary = { id: 'created-team', name: String(input.name), ownerUserId: state.subject, createdAt: '2026-11-04T00:00:00.000Z', memberCount: 0 }
        state.teams.push({ ...group, myRole: 'owner', ownerUsername: '业务负责人' }); return group
      }
      case 'members': return [{ id: 'business-owner', username: 'business-owner', displayName: '业务负责人', employeeNumber: 'E1001', department: '平台研发部' }, { id: 'member-two', username: '项目成员' }, ...state.extraMembers]
      case 'directory': return (input.input as { userIds: string[] }).userIds.map(id => ({ id, username: id === 'business-owner' ? 'business-owner' : id === 'team-owner' ? 'team-owner' : 'new-account', ...(id === 'business-owner' ? { displayName: '业务负责人', employeeNumber: 'E1001', department: '平台研发部' } : id === 'team-owner' ? { displayName: '团队创建者', employeeNumber: 'E1002' } : { displayName: '新账号' }) }))
      case 'binding.list': return { contractVersion: 1, bindings: state.hasBinding ? [{ bindingId: state.bindingId, projectId: input.projectId, repositoryId: 'primary', revision: 1, root: state.bindingRoot || `/device/${state.subject}/repo` }] : [], selection: { revision: state.selectionRevision, bindingId: state.selectedBinding } }
      case 'binding.resolve': return state.bindingResolveDiagnostic
        ? { contractVersion: 1, valid: false, reason: 'directory-missing', diagnostic: state.bindingResolveDiagnostic }
        : { contractVersion: 1, valid: true, subject: state.subject, root: state.bindingRoot || `/device/${state.subject}/repo` }
      case 'binding.set': {
        if (state.rejectBinding) return { contractVersion: 1, valid: false, reason: 'directory-missing', diagnostic: '所选目录的目录不存在或不可访问' }
        if (input.expectedSelectionRevision !== state.selectionRevision) throw Object.assign(new Error('selection changed'), { status: 409 })
        state.hasBinding = true; state.bindingId = String(input.bindingId); state.bindingRoot = String(input.root); state.selectedBinding = state.bindingId; state.selectionRevision++
        return { bindingId: state.bindingId, projectId: input.projectId, root: state.bindingRoot, revision: 1 }
      }
      case 'binding.select': {
        if (input.expectedRevision !== state.selectionRevision) throw Object.assign(new Error('selection changed'), { status: 409 })
        state.selectedBinding = String(input.bindingId); state.selectionRevision++; return { bindingId: state.selectedBinding, revision: state.selectionRevision }
      }
      case 'task.view.get': if (state.live) { if (state.taskDenied) throw Object.assign(new Error('task access denied'), { status:403 }); const task = state.taskViews.find(item => item.task.taskId === (input.scope as { taskId:string }).taskId && item.task.projectId === (input.scope as { projectId:string }).projectId); if (!task) throw Object.assign(new Error('task missing'), { status:404 }); return { ...task, subject:state.subject, access:state.public ? 'public' : 'member' } }; return { contractVersion: 1, task: { projectId: project.projectId, taskId: 'trial-probe', purpose: 'template-trial', templateRef: { id: 'template-one', kind: 'draft-snapshot', snapshotId:'snapshot-one' } } }
      case 'task.template.get': return { contractVersion: 1, template: { manifest: { id: 'template-one', title: '测试模板' }, templateRef: { id: 'template-one', kind:'draft-snapshot', snapshotId:'snapshot-one' }, trialBasis: { participantIds: ['business-owner'], materials: [] } } }
      case 'task.requirements.get': return { contractVersion: 1, requirement: { goal: '测试需求', completionCriteria: '完成' } }
      case 'task.overview.summary': {
        if (state.listFailed) throw Object.assign(new Error('task summary failed'), { status: 503 });
        const scopeId = (input.scope as { projectId: string }).projectId
        const today = (input.input as { today?: string } | undefined)?.today ?? new Date().toISOString().slice(0, 10)
        const weekEnd = new Date(Date.parse(`${today}T00:00:00Z`) + 6 * 86400000).toISOString().slice(0, 10)
        const matching = state.live ? state.taskViews.filter(item => item.task.projectId === scopeId && item.task.purpose === 'ordinary') : []
        let inProgress = 0, notStarted = 0, completed = 0, cancelled = 0, overdue = 0, dueThisWeek = 0, unassigned = 0
        for (const item of matching) {
          const st = item.task.status
          if (st === 'in-progress') inProgress++
          else if (st === 'not-started') notStarted++
          else if (st === 'completed') completed++
          else if (st === 'cancelled') cancelled++
          if (st === 'in-progress' || st === 'not-started') {
            if (!item.task.ownerId) unassigned++
            if (item.task.deliveryDate) {
              if (item.task.deliveryDate < today) overdue++
              else if (item.task.deliveryDate <= weekEnd) dueThisWeek++
            }
          }
        }
        return { contractVersion: 1, total: inProgress + notStarted + completed + cancelled, byStatus: { inProgress, notStarted, completed, cancelled }, risks: { overdue, dueThisWeek, unassigned } }
      }
      case 'task.list': {
        if (state.listFailed) throw Object.assign(new Error('task list failed'), { status:503 });
        const listFilter = (input.input as { participantId?: string; query?: string; includePersonalWork?: boolean }) ?? {};
        const searchTerm = (listFilter.query ?? '').trim().toLowerCase();
        return { contractVersion: 1, tasks: state.live ? state.taskViews.filter(item => item.task.projectId === (input.scope as { projectId:string }).projectId && (!listFilter.participantId || item.task.ownerId === listFilter.participantId || item.nodes.some(node => node.active && node.ownerId === listFilter.participantId)) && (!searchTerm || [item.task.taskId, item.task.displayKey, item.task.title, item.requirement?.goal].some(v => typeof v === 'string' && v.toLowerCase().includes(searchTerm)))).map(item => { const nodes = item.nodes.filter(node => node.active && node.required); const activeNodeOwnerIds = [...new Set(item.nodes.filter(n => n.active && n.round.state !== 'completed' && n.round.state !== 'not-applicable' && n.ownerId).map(n => n.ownerId!))]; return { ...item.task, ...(activeNodeOwnerIds.length ? { activeNodeOwnerIds } : {}), ...(listFilter.includePersonalWork?{personalWork:state.personalWork[item.task.taskId]??{actions:[],waiting:'members'}}:{}), readSequence: item.readSequence, summary: { activeRequiredNodeCount: nodes.length, completedRequiredNodeCount: nodes.filter(node => node.round.state === 'completed').length, notApplicableRequiredNodeCount: nodes.filter(node => node.round.state === 'not-applicable').length, resultCount: 0 } } }) : [], hasMore: false }
      }
      case 'node.list': {
        const scope = input.scope as { projectId:string;taskId:string }, filter = input.input as {ownerId?:string}
        const task = state.taskViews.find(item => item.task.projectId === scope.projectId && item.task.taskId === scope.taskId)
        if (!task) throw Object.assign(new Error('task missing'), {status:404})
        return {contractVersion:1,subject:state.subject,task:task.task,nodes:task.nodes.filter(node=>node.active && (!filter.ownerId || node.ownerId===filter.ownerId)),hasMore:false,nextCursor:null}
      }
      case 'content.list': return { content:[], hasMore:false }
      case 'task.requests.list': return { items:[], hasMore:false }
      case 'task.decision.get': return { decision: { decisionId: String((input.input as { decisionId?: string })?.decisionId ?? 'decision'), nodeId: 'node', roundId: `round-${String((input.scope as { taskId?: string })?.taskId ?? '')}`, kind: 'node-complete', actorId: state.subject, createdAt: '2026-11-29T00:00:00Z', body: { resultRefs: [], requirementRevision: 1 } } }
      case 'task.source.list': return { sources:[], hasMore:false }
      case 'task.material.list': return { materials:[], links:[], hasMore:false }
      case 'task.relation.list': return { relations:[], hasMore:false }
      case 'task.changes.list': return { contractVersion:1,subject:state.subject,access:state.public?'public':'member',changes:[],readSequence:1,nextCursor:'latest',hasMore:false }
      case 'task.sync.latest': return { jobId:null }
      case 'template.list': return { contractVersion: 1, templates: [...state.templateHistory,...(state.template ? [state.template] : [])].map(item => ({...item,title:(item.manifest as WorkflowManifest).title,seriesRevision:1})) }
      case 'definition.layout': return { validation: validatePinnedSource(input.source as string, input.manifest as WorkflowManifest) }
      case 'definition.validate': return validateSource(input.source as string, input.manifest as WorkflowManifest | undefined)
      case 'shared.template.publish': {
        assert.deepEqual(input.scope, {}); assert.equal(manage, true); assert.equal(input.expectedRevision, 0)
        const parsed = validateSource(input.source as string, input.manifest as WorkflowManifest); assert.equal(parsed.valid, true)
        const saved = { contractVersion: 1, template: input.template, revision: 1, seriesRevision: 1, source: input.source, manifest: input.manifest, ownerId: state.subject, publishedAt: new Date().toISOString() }
        state.sharedTemplates.push(saved); return saved
      }
      case 'template.read': return [...state.templateHistory,...(state.template ? [state.template] : [])].find(item => JSON.stringify(item.template) === JSON.stringify(input.template))
      default: throw new Error(`Unexpected fixture action ${String(input.action)}`)
    }
  }
  const server = createServer((request, response) => {
    if (request.url === '/fixture.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].text); return }
    if (request.url?.startsWith('/api/otlp/')) { response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (request.url?.startsWith('/api/bundles/')) {
      let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => {
        try {
          const input = JSON.parse(body); state.calls.push(input)
          const bundle = request.url?.split('/')[3] ?? ''
          const action = input.action === 'ui.submit' && input.command && typeof input.command === 'object' ? String((input.command as Record<string, unknown>).action ?? '') : String(input.action ?? '')
          state.bundleCalls.push({ bundle, action })
          if (state.switchAt === input.action) { state.subject = 'member-two'; state.public = true; state.switchAt = '' }
          if (!['request-identity', 'status'].includes(input.action) && JSON.stringify(JSON.parse(String(request.headers['x-icode-expected-identity']))) !== JSON.stringify(identity())) throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
          const result = reply(input)
          const send = () => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result })); if (state.delay && (['task.list','task.view.get'].includes(input.action) || input.action === 'workspace.inspect' && input.root === '/slow')) setTimeout(send, state.delay); else send()
        } catch (error) { const status = (error as { status?: number }).status ?? 400; if (!('status' in (error as object))) state.errors.push(String(error)); response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) })) }
      }); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><meta charset="utf-8"><script type="module" src="/fixture.js"></script></html>')
  }).listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(6000)
  page.on('pageerror', error => state.errors.push(error.message))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { state, page, url, async close() { await browser.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) } }
}
caseTest('project experience fills the available viewport and grows with content', { category: 'unit', reason: 'Chromium measures the project and global assistant in their production Region, slot and framework scroll owners.', timeout: 30000 }, async t => {
  const fixture = await browserFixture(); t.after(() => fixture.close()); const { page } = fixture
  await page.goto(`${fixture.url}/?experience=real#projects?project=project-one&tab=overview`)
  await page.getByRole('button',{name:'切换 Teams 助手',exact:true}).click()
  await page.getByRole('complementary',{name:'Teams 助手',exact:true}).waitFor()
  const assistant = page.getByRole('complementary',{name:'Teams 助手',exact:true}); await assistant.waitFor()
  const measure = () => page.evaluate(() => {
    const project=document.querySelector<HTMLElement>('[data-project-experience]')!,aside=document.querySelector<HTMLElement>('.global-tool-panel')!,scroll=document.querySelector<HTMLElement>('.page-scroll')!
    return {bottom:aside.getBoundingClientRect().bottom,projectBottom:project.getBoundingClientRect().bottom,projectWidth:project.getBoundingClientRect().width,availableWidth:document.querySelector('.framework-main')!.getBoundingClientRect().width,viewport:innerHeight,scrollHeight:scroll.scrollHeight,height:scroll.clientHeight,scrollTop:scroll.scrollTop}
  })
  for(const height of [900,1100]){await page.setViewportSize({width:1280,height});const box=await measure();assert.ok(Math.abs(box.bottom-height)<=1&&Math.abs(box.projectBottom-height)<=1&&Math.abs(box.projectWidth-box.availableWidth)<=1,JSON.stringify(box))}
  await page.screenshot({path:join(shots,'project-viewport-short.png')})
  await page.getByRole('tab',{name:'任务管理',exact:true}).click(); assert.ok(Math.abs((await measure()).bottom-1100)<=1)
  await page.getByRole('button',{name:'关闭Teams 助手',exact:true}).click();assert.equal(await assistant.isVisible(),false)
  assert.ok(Math.abs((await measure()).projectBottom-1100)<=1)
  await page.getByRole('button',{name:'切换 Teams 助手',exact:true}).click();await assistant.waitFor()
  await page.getByRole('tab',{name:'项目概览',exact:true}).click()
  await page.setViewportSize({width:800,height:900});await page.locator('.global-panel-scrim').waitFor();const narrow=await measure();assert.ok(narrow.projectBottom>=899,JSON.stringify(narrow))
  await page.setViewportSize({width:1280,height:1100});await assistant.waitFor()
  await page.getByRole('tab',{name:'任务协作',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[data-project-experience]')?.getAttribute('data-screen')==='workspace')
  await page.setViewportSize({width:1280,height:1400});assert.ok(Math.abs((await measure()).bottom-1400)<=1)
  await page.getByRole('tab',{name:'项目概览',exact:true}).click();await page.setViewportSize({width:1280,height:1100})
  await page.evaluate(()=>{const extra=document.createElement('div');extra.style.cssText='height:1400px;flex:none';extra.textContent='Long content end';document.querySelector('[data-project-experience]')!.append(extra)})
  await page.getByText('Long content end',{exact:true}).scrollIntoViewIfNeeded();const long=await measure()
  assert.ok(long.scrollHeight>long.height&&long.scrollTop>0&&Math.abs(long.bottom-long.viewport)<=1,JSON.stringify(long))
  assert.equal(await page.evaluate(()=>window.scrollY),0);await page.screenshot({path:join(shots,'project-viewport-long.png')})
  assert.deepEqual(fixture.state.errors,[])
})
caseTest('workspace fills the host viewport with independent split-pane scrolling on desktop', { category: 'unit', reason: 'Chromium measures the production Region with the global assistant inside the framework scroll layout, verifying independent desktop split-pane scrolling while preserving compact and trial layouts.', timeout: 30000 }, async t => {
  const fixture=await browserFixture();t.after(()=>fixture.close());const {page,state}=fixture
  await page.goto(`${fixture.url}/?experience=real&scene=normal#projects?project=project-one&tab=workspace`)
  await page.getByText('前端实现',{exact:true}).first().waitFor();await page.getByRole('button',{name:'切换 Teams 助手',exact:true}).click()
  await page.getByRole('complementary',{name:'Teams 助手',exact:true}).waitFor()
  const measure=()=>page.evaluate(()=>{
    const project=document.querySelector<HTMLElement>('[data-project-experience]')!,scroll=document.querySelector<HTMLElement>('.page-scroll')!,aside=document.querySelector<HTMLElement>('.global-tool-panel')!,main=project.querySelector<HTMLElement>('main')!,leftAside=project.querySelector<HTMLElement>('aside'),list=project.querySelector<HTMLElement>('[data-workspace-task-list]')
    return {bottom:project.getBoundingClientRect().bottom,assistantBottom:aside.getBoundingClientRect().bottom,viewport:innerHeight,scrollHeight:scroll.scrollHeight,height:scroll.clientHeight,scrollTop:scroll.scrollTop,mainScrollHeight:main.scrollHeight,mainHeight:main.clientHeight,mainScrollTop:main.scrollTop,asideScrollTop:leftAside?.scrollTop??0,listScrollTop:list?.scrollTop??0,windowScroll:scrollY}
  })
  for(const height of [900,1100,1400,700,1400]){await page.setViewportSize({width:1280,height});const box=await measure();assert.ok(Math.abs(box.bottom-height)<=1&&Math.abs(box.assistantBottom-height)<=1&&box.scrollTop===0&&box.windowScroll===0,JSON.stringify(box))}
  await page.getByRole('button',{name:'关闭Teams 助手',exact:true}).click();assert.ok(Math.abs((await measure()).bottom-1400)<=1)
  await page.getByRole('button',{name:'切换 Teams 助手',exact:true}).click()
  await page.getByRole('complementary',{name:'Teams 助手',exact:true}).waitFor()
  await page.getByRole('button',{name:'收起任务列表',exact:true}).click();await page.getByRole('button',{name:'展开任务列表',exact:true}).click()
  await page.getByText('后端实现',{exact:true}).first().click();await page.getByRole('button',{name:'收起任务流',exact:true}).click();await page.getByRole('button',{name:'展开任务流',exact:true}).click()
  await page.evaluate(()=>{const main=document.querySelector<HTMLElement>('[data-project-experience] main')!,extra=document.createElement('div');extra.style.height='1800px';const button=document.createElement('button');button.textContent='workspace long end';main.append(extra,button)})
  await page.getByRole('button',{name:'workspace long end',exact:true}).scrollIntoViewIfNeeded();const long=await measure();assert.ok(long.mainScrollHeight>long.mainHeight&&long.mainScrollTop>0&&long.scrollTop===0&&long.asideScrollTop===0&&long.listScrollTop===0&&long.windowScroll===0,JSON.stringify(long))
  await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'展开任务列表',exact:true}).waitFor();await page.waitForFunction(()=>document.documentElement.scrollWidth<=innerWidth)
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
  state.live = true
  const materialTask = lifecycleTask('long-material-task', '保留长资料的任务')
  materialTask.nodes[0].title = materialTask.flow.nodes[0].title = '任务分析'
  state.taskViews = [materialTask]
  const materialRows = Array.from({length: 40}, (_, index) => ({ materialId: `geometry-material-${index}`, version: 1, name: `长资料材料 ${index + 1}`, kind: 'url', state: 'published', createdBy: 'business-owner', createdAt: '2026-11-29T00:00:00Z', url: `https://example.invalid/material-${index}` }))
  await page.route('**/api/bundles/team-collaboration/call-bound', async route => {
    const command = route.request().postDataJSON(), body = command.input ?? {}
    if (command.action === 'task.material.list') { await route.fulfill({json:{result:{materials: materialRows, links: [], hasMore: false}}}); return }
    if (command.action === 'content.list' && body.kind === 'progress') { await route.fulfill({json:{result:{content:[{id:'task-level-geometry-progress'}],hasMore:false}}}); return }
    if (command.action === 'content.get' && body.id === 'task-level-geometry-progress') { await route.fulfill({json:{result:{content:{id:body.id,kind:'progress',actorId:'business-owner',createdAt:'2026-11-29T00:00:00Z',body:{title:'任务范围协调',text:'保留任务级进展原文'}}}}}); return }
    await route.continue()
  })
  const materialUrl = `${fixture.url}/?experience=live#projects?project=project-one&tab=workspace&task=long-material-task&node=node`
  await page.setViewportSize({width:1600,height:1000});await page.goto(materialUrl)
  await page.getByRole('tab',{name:'详情',exact:true}).click()
  await page.getByRole('region',{name:'最新材料与关联'}).getByText('长资料材料 40',{exact:true}).waitFor()
  const root = page.locator('[data-project-experience]'), footer = root.locator('aside').first().locator(':scope > div:last-child')
  const footerGeometry = () => page.evaluate(() => {
    const scroll = document.querySelector<HTMLElement>('.page-scroll')!, root = document.querySelector<HTMLElement>('[data-project-experience]')!, aside = root.querySelector<HTMLElement>('aside')!, main = root.querySelector<HTMLElement>('main')!, footer = aside.lastElementChild!, bounds = footer.getBoundingClientRect()
    return {viewport:innerHeight,rootHeight:root.getBoundingClientRect().height,rootBottom:root.getBoundingClientRect().bottom,footerTop:bounds.top,footerBottom:bounds.bottom,footerHeight:bounds.height,asideHeight:aside.clientHeight,asideScrollHeight:aside.scrollHeight,asideScrollTop:aside.scrollTop,mainHeight:main.clientHeight,mainScrollHeight:main.scrollHeight,mainScrollTop:main.scrollTop,hostHeight:scroll.clientHeight,hostScrollHeight:scroll.scrollHeight,hostScrollTop:scroll.scrollTop,windowScroll:scrollY}
  })
  for (const height of [1000,700]) {
    await page.setViewportSize({width:1600,height});await page.locator('[data-project-experience] main').evaluate(element=>{element.scrollTop=0})
    const initial = await footerGeometry();t.diagnostic(JSON.stringify({phase:'long-material-initial',...initial}))
    assert.ok(Math.abs(initial.rootBottom - height) <= 1 && initial.footerTop >= 0 && initial.footerBottom <= height + 1 && initial.hostScrollTop === 0 && initial.windowScroll === 0,JSON.stringify(initial))
    await page.getByRole('region',{name:'最新材料与关联'}).getByText('长资料材料 40',{exact:true}).scrollIntoViewIfNeeded()
    const reached = await footerGeometry();t.diagnostic(JSON.stringify({phase:'long-material-footer-reached',...reached}))
    assert.ok(reached.mainScrollHeight > reached.mainHeight && reached.mainScrollTop > 0, JSON.stringify(reached))
    assert.ok(reached.hostScrollTop === 0 && reached.windowScroll === 0, 'desktop workspace main owns the long material scroll while host and window stay at 0')
    assert.ok(reached.footerTop >= 0 && reached.footerBottom <= height + 1, 'left sidebar footer stays anchored in viewport while scrolling main')
    await page.screenshot({path:join(process.env.ICODE_WORKSPACE_GEOMETRY_DIR ?? shots,`long-material-footer-${height}.png`),animations:'disabled'})
  }
  await page.setViewportSize({width:1600,height:440})
  await footer.scrollIntoViewIfNeeded()
  const shortViewport = await footerGeometry()
  assert.ok(shortViewport.footerTop >= 0 && shortViewport.footerBottom <= 441 && shortViewport.hostScrollTop === 0 && shortViewport.windowScroll === 0, JSON.stringify(shortViewport))
  await page.setViewportSize({width:1600,height:1000})
  const longNodeTitle = '完整保留的很长节点标题，用于核对实际截断时仍能查看全部业务名称与节点身份'
  materialTask.nodes[0].title = materialTask.flow.nodes[0].title = longNodeTitle
  await page.reload();const longTab = page.locator('[data-workspace-node-title]',{hasText:longNodeTitle});await longTab.hover()
  await page.getByRole('tooltip',{name:longNodeTitle,exact:true}).waitFor()
  materialTask.nodes[0].title = materialTask.flow.nodes[0].title = '任务分析'
  await page.reload();const shortTab = page.locator('[data-workspace-node-title]',{hasText:'任务分析'});await shortTab.waitFor()
  await page.clock.install();await shortTab.hover();await page.clock.runFor(350)
  assert.equal(await page.getByRole('region',{name:'任务级最新进展',exact:true}).count(),0)
  assert.equal(await page.getByRole('tooltip',{name:'任务分析',exact:true}).isVisible(),false,'a complete short tab needs no tooltip')
  await page.getByRole('tab',{name:'详情',exact:true}).click()
  const legacyRecord = page.getByRole('button',{name:'查看详情：任务范围协调',exact:true})
  await legacyRecord.waitFor()
  await legacyRecord.click()
  await page.getByRole('dialog').getByText('保留任务级进展原文',{exact:true}).waitFor()
  await page.getByRole('dialog').getByRole('button',{name:'Close',exact:true}).click()
  assert.deepEqual(fixture.state.errors,[])

})
caseTest('template trial workspace stretches through both production Regions', { category: 'unit', reason: 'Chromium checks nested workflow and experience Regions alongside the retained global slot at high and short heights.', timeout: 30000 }, async t => {
  const fixture=await browserFixture();t.after(()=>fixture.close());const {page}=fixture
  await page.setViewportSize({width:1600,height:1400});await page.goto(`${fixture.url}/?experience=real&scene=trial#projects?project=project-one&tab=templates&task=trial-probe`)
  await page.getByText('前端实现',{exact:true}).first().waitFor();await page.getByRole('button',{name:'切换 Teams 助手',exact:true}).click()
  await page.getByRole('complementary',{name:'Teams 助手',exact:true}).waitFor()
  for(const height of [1400,900,1400]){await page.setViewportSize({width:1600,height});const box=await page.evaluate(()=>({bottom:document.querySelector('[data-project-experience]')!.getBoundingClientRect().bottom,assistant:document.querySelector('.global-tool-panel')!.getBoundingClientRect().bottom}));assert.ok(box.bottom>=height-1&&Math.abs(box.assistant-height)<=1,JSON.stringify(box))}
  assert.deepEqual(fixture.state.errors,[])
})
caseTest('workspace task menu opens only on click without jumping scroll and keeps panes independent', { category: 'unit', reason: 'Chromium regression verifies selecting a bottom task scrolls only the left list, hovering or clicking the task more-actions menu never jumps the right pane or clips the menu, and scrolling main keeps the left sidebar fixed in view.', timeout: 30000 }, async t => {
  const fixture = await browserFixture(); t.after(() => fixture.close()); const { page, state } = fixture
  state.live = true
  const tasks = Array.from({ length: 16 }, (_, index) => {
    const id = `scroll-task-${index + 1}`
    const task = lifecycleTask(id, `第 ${index + 1} 号协作任务`, 'node-a')
    if (index === 15) {
      task.nodes = [
        { ...task.nodes[0], nodeId: 'node-a', title: '需求分析' },
        { ...task.nodes[0], nodeId: 'node-b', title: '方案实现', round: { ...task.nodes[0].round, roundId: `round-${id}-b` } },
      ]
      task.flow = {
        ...task.flow,
        nodes: [
          { ...task.flow.nodes[0], nodeId: 'node-a', title: '需求分析' },
          { ...task.flow.nodes[0], nodeId: 'node-b', title: '方案实现' },
        ],
        edges: [{ id: 'edge-a-b', from: 'node-a', to: 'node-b', kind: 'dependency' }],
      }
      task.summary = { activeRequiredNodeCount: 2, completedRequiredNodeCount: 0, notApplicableRequiredNodeCount: 0, resultCount: 0 }
    }
    return task
  })
  state.taskViews = tasks
  const longMaterials = Array.from({ length: 30 }, (_, index) => ({
    materialId: `menu-reg-mat-${index}`,
    version: 1,
    name: `独立滚动资料 ${index + 1}`,
    kind: 'url',
    state: 'published',
    createdBy: 'business-owner',
    createdAt: '2026-11-29T00:00:00Z',
    url: `https://example.invalid/menu-reg-${index}`,
  }))
  await page.route('**/api/bundles/team-collaboration/call-bound', async route => {
    const command = route.request().postDataJSON()
    if (command.action === 'task.material.list') {
      await route.fulfill({ json: { result: { materials: longMaterials, links: [], hasMore: false } } })
      return
    }
    await route.continue()
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`${fixture.url}/?experience=live#projects?project=project-one&tab=workspace&task=scroll-task-1&node=node-a`)
  await page.getByRole('heading', { name: '第 1 号协作任务', exact: true }).waitFor()
  const snapshot = () => page.evaluate(() => {
    const pageScroll = document.querySelector<HTMLElement>('.page-scroll')!
    const root = document.querySelector<HTMLElement>('[data-project-experience]')!
    const aside = root.querySelector<HTMLElement>('aside')!
    const asideHeader = aside.firstElementChild!.getBoundingClientRect()
    const search = aside.querySelector<HTMLElement>('[aria-label="搜索任务"]')!.getBoundingClientRect()
    const list = aside.querySelector<HTMLElement>('[data-workspace-task-list]')!
    const listRect = list.getBoundingClientRect()
    const lastTask = [...list.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('第 16 号协作任务'))!
    const lastTaskRect = lastTask.getBoundingClientRect()
    const main = root.querySelector<HTMLElement>('main')!
    const heading = main.querySelector<HTMLElement>('h2')!.getBoundingClientRect()
    const menu = document.querySelector<HTMLElement>('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu')
    const firstItem = menu?.querySelector<HTMLElement>('[role="menuitem"]')
    return {
      viewportHeight: innerHeight,
      windowScrollY: scrollY,
      pageScrollTop: pageScroll.scrollTop,
      pageScrollOverflow: pageScroll.scrollHeight - pageScroll.clientHeight,
      listScrollHeight: list.scrollHeight,
      listClientHeight: list.clientHeight,
      listScrollTop: list.scrollTop,
      listTop: listRect.top,
      listBottom: listRect.bottom,
      lastTaskTop: lastTaskRect.top,
      lastTaskBottom: lastTaskRect.bottom,
      asideHeaderTop: asideHeader.top,
      searchTop: search.top,
      mainScrollHeight: main.scrollHeight,
      mainClientHeight: main.clientHeight,
      mainScrollTop: main.scrollTop,
      headingTop: heading.top,
      headingBottom: heading.bottom,
      menuVisible: Boolean(menu),
      menuTop: menu?.getBoundingClientRect().top ?? null,
      firstItemTop: firstItem?.getBoundingClientRect().top ?? null,
      firstItemBottom: firstItem?.getBoundingClientRect().bottom ?? null,
    }
  })
  const initial = await snapshot()
  assert.ok(initial.listScrollHeight > initial.listClientHeight, JSON.stringify(initial))
  assert.ok(initial.lastTaskBottom > initial.listBottom, 'last task starts below the left task-list fold')
  await page.evaluate(() => { location.hash = '#projects?project=project-one&tab=workspace&task=scroll-task-16&node=node-a' })
  await page.getByRole('heading', { name: '第 16 号协作任务', exact: true }).waitFor()
  await page.waitForFunction(() => {
    const list = document.querySelector<HTMLElement>('[data-workspace-task-list]')
    if (!list) return false
    const lastTask = [...list.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('第 16 号协作任务'))
    if (!lastTask) return false
    const lr = list.getBoundingClientRect(), tr = lastTask.getBoundingClientRect()
    return tr.top >= lr.top - 1 && tr.bottom <= lr.bottom + 1
  })
  const afterSelect = await snapshot()
  assert.ok(afterSelect.listScrollTop > 0 && afterSelect.lastTaskTop >= afterSelect.listTop - 1 && afterSelect.lastTaskBottom <= afterSelect.listBottom + 1, JSON.stringify(afterSelect))
  assert.equal(afterSelect.mainScrollTop, 0)
  assert.equal(afterSelect.pageScrollTop, 0)
  assert.equal(afterSelect.windowScrollY, 0)
  await page.locator('[data-workspace-task-list]').evaluate(element => { element.scrollTop = 0 })
  const beforeMenu = await snapshot()
  assert.ok(beforeMenu.listScrollTop === 0 && beforeMenu.lastTaskBottom > beforeMenu.listBottom, JSON.stringify(beforeMenu))
  const moreButton = page.getByRole('button', { name: '任务更多操作', exact: true })
  await page.clock.install()
  await moreButton.hover()
  await page.clock.runFor(350)
  const afterHover = await snapshot()
  assert.equal(afterHover.menuVisible, false, 'more-actions menu must require click rather than hover')
  assert.equal(afterHover.listScrollTop, 0)
  assert.equal(afterHover.mainScrollTop, 0)
  assert.equal(afterHover.pageScrollTop, 0)
  assert.equal(afterHover.windowScrollY, 0)
  await moreButton.click()
  await page.locator('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu').waitFor()
  const afterClick = await snapshot()
  assert.equal(afterClick.menuVisible, true)
  assert.equal(afterClick.listScrollTop, 0)
  assert.equal(afterClick.mainScrollTop, 0)
  assert.equal(afterClick.pageScrollTop, 0)
  assert.equal(afterClick.windowScrollY, 0)
  assert.ok(Math.abs(afterClick.headingTop - beforeMenu.headingTop) <= 1, JSON.stringify({ before: beforeMenu.headingTop, after: afterClick.headingTop }))
  assert.ok(afterClick.menuTop !== null && afterClick.menuTop >= 0 && afterClick.firstItemTop !== null && afterClick.firstItemTop >= 0 && afterClick.firstItemBottom !== null && afterClick.firstItemBottom <= afterClick.viewportHeight, JSON.stringify(afterClick))
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: '详情', exact: true }).click()
  const materialsRegion = page.getByRole('region', { name: '最新材料与关联' })
  await materialsRegion.getByText('独立滚动资料 30', { exact: true }).waitFor()
  await materialsRegion.getByText('独立滚动资料 30', { exact: true }).scrollIntoViewIfNeeded()
  const afterMainScroll = await snapshot()
  assert.ok(afterMainScroll.mainScrollHeight > afterMainScroll.mainClientHeight && afterMainScroll.mainScrollTop > 0, JSON.stringify(afterMainScroll))
  assert.equal(afterMainScroll.pageScrollTop, 0)
  assert.equal(afterMainScroll.windowScrollY, 0)
  assert.equal(afterMainScroll.listScrollTop, beforeMenu.listScrollTop)
  assert.ok(Math.abs(afterMainScroll.asideHeaderTop - beforeMenu.asideHeaderTop) <= 1, JSON.stringify({ before: beforeMenu.asideHeaderTop, after: afterMainScroll.asideHeaderTop }))
  assert.ok(Math.abs(afterMainScroll.searchTop - beforeMenu.searchTop) <= 1, JSON.stringify({ before: beforeMenu.searchTop, after: afterMainScroll.searchTop }))
  assert.ok(Math.abs(afterMainScroll.listTop - beforeMenu.listTop) <= 1, JSON.stringify({ before: beforeMenu.listTop, after: afterMainScroll.listTop }))
  await page.getByRole('tab', { name: '流程', exact: true }).click()
  await page.getByRole('button', { name: '收起任务流', exact: true }).evaluate(button => (button as HTMLElement).click())
  await page.locator('[aria-label="紧凑任务流步骤"]').waitFor()
  await page.locator('[data-project-experience] main').evaluate(element => {
    const spacer = document.createElement('div'); spacer.style.height = '1200px'; spacer.style.flexShrink = '0'; element.append(spacer); element.scrollTop = 240
  })
  const scrolledBeforeCompactMenu = (await snapshot()).mainScrollTop
  assert.ok(scrolledBeforeCompactMenu > 0)
  await moreButton.evaluate(button => (button as HTMLElement).click())
  await page.locator('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu').waitFor()
  const scrolledAfterCompactMenu = (await snapshot()).mainScrollTop
  assert.equal(scrolledAfterCompactMenu, scrolledBeforeCompactMenu)
  assert.deepEqual(state.errors, [])
})
caseTest('formal project region uses authoritative business owner and device path, and account switch removes private context', { category: 'unit', reason: 'Browser contract wiring against explicit HTTP provider fixture; persistence and authorization are tested separately with real PG.' }, async t => {
  const fixture = await browserFixture(); t.after(() => fixture.close()); const { page, state } = fixture
  await page.goto(`${fixture.url}/#projects?project=project-one&tab=workspace`)
  await page.locator(`[data-region="${liveFixtureRegion}"]`).waitFor()
  const input = JSON.parse(await page.locator(`[data-region="${liveFixtureRegion}"]`).innerText())
  assert.equal(input.access, 'owner'); assert.equal(input.actor.name, '业务负责人'); assert.equal(input.project.localPath, '/device/business-owner/repo'); assert.equal(input.requestIdentity.subject, 'business-owner'); assert.ok(input.members.some((m: { name: string }) => m.name === '团队创建者'))
  state.subject = 'member-two'; state.public = true; state.calls.length = 0
  await page.evaluate('window.dispatchEvent(new Event("teams-account-session-changed"))')
  await page.locator('[data-region]').waitFor({ state: 'detached' })
  assert.equal(state.calls.some(call => ['binding.list', 'binding.resolve', 'members'].includes(String(call.action))), false)
  await page.getByText('公开项目', { exact: true }).click()
  await page.getByRole('button', { name: '项目概览', exact: true }).click()
  await page.locator('[data-region]').waitFor()
  const next = JSON.parse(await page.locator(`[data-region="${liveFixtureRegion}"]`).innerText()); assert.equal(next.project.localPath, ''); assert.equal(next.requestIdentity.subject, 'member-two'); assert.deepEqual(next.members, [])
  assert.equal(state.calls.some(call => ['binding.list', 'binding.resolve', 'members'].includes(String(call.action))), false)
  assert.equal(await page.getByRole('button', { name: '用 Agent 处理' }).isDisabled(), true); assert.deepEqual(state.errors, [])
})
caseTest('iCode configures a missing project root inside the launch modal and preserves the original task after a valid save', { category: 'unit', reason: 'The actual global tool embeds the public directory Region in one launch modal; invalid roots remain blocked and a valid save refreshes the pinned preview without starting a session.' }, async t => {
  const fixture=await browserFixture();t.after(()=>fixture.close());const {page,state}=fixture
  state.live=true;state.taskViews=[lifecycleTask('task-one','原任务','node-one')];state.hasBinding=false;state.selectedBinding=null;state.selectionRevision=0
  const original=`${fixture.url}/?experience=live#projects?project=project-one&tab=workspace&task=task-one&node=node-one`
  await page.goto(original);await page.getByRole('button',{name:'用 Agent 处理',exact:true}).click()
  const dialog=page.getByRole('dialog').filter({hasText:'启动协作会话'});await dialog.getByRole('textbox',{name:'本机项目根目录',exact:true}).waitFor()
  assert.equal(await page.getByRole('dialog').count(),1)
  assert.equal(page.url(),original);assert.equal(await page.getByRole('heading',{name:'项目设置',exact:true}).count(),0)
  await dialog.getByRole('textbox',{name:'本机项目根目录',exact:true}).fill('/device/work/repo');state.rejectBinding=true
  await dialog.getByRole('button',{name:'保存并使用本机目录',exact:true}).click();await dialog.getByRole('alert').filter({hasText:'目录不存在或不可访问'}).waitFor()
  assert.equal(state.hasBinding,false);assert.equal(state.calls.some(call=>call.action==='icode.entry.open'),false);assert.equal(await dialog.getByRole('button',{name:'新建会话',exact:true}).isDisabled(),true)
  state.rejectBinding=false;await dialog.getByRole('button',{name:'保存并使用本机目录',exact:true}).click();await dialog.getByRole('textbox',{name:'本机项目根目录',exact:true}).waitFor({state:'hidden'})
  const launch=dialog;await launch.getByText('/device/work/repo',{exact:true}).waitFor();assert.equal(await page.getByRole('dialog').count(),1);assert.equal(await launch.getByRole('button',{name:'新建会话',exact:true}).isEnabled(),true)
  const preview=state.calls.filter(call=>call.action==='icode.entry.preview').at(-1)!
  assert.equal(page.url(),original);assert.deepEqual(preview.scope,{projectId:'project-one',taskId:'task-one',nodeId:'node-one'})
  assert.equal(state.calls.some(call=>call.action==='binding.select'||call.action==='icode.entry.open'),false);assert.equal(state.selectionRevision,1)
  await launch.getByRole('button',{name:'取消',exact:true}).click();assert.deepEqual(state.errors,[])
})
caseTest('iCode reuses an existing unselected checkout and cancelling preparation does not navigate or write', { category: 'unit', reason: 'The production global tool reuses a selected binding without registration, while cancellation preserves the exact route and issues no binding or native write.' }, async t => {
  const fixture=await browserFixture();t.after(()=>fixture.close());const {page,state}=fixture
  state.live=true;state.taskViews=[lifecycleTask('task-one','原任务','node-one')];state.selectedBinding=null;state.selectionRevision=0
  const original=`${fixture.url}/?experience=live#projects?project=project-one&tab=workspace&task=task-one&node=node-one`
  const enter=async()=>{await page.getByRole('button',{name:'用 Agent 处理',exact:true}).click();await page.getByRole('dialog').getByRole('textbox',{name:'本机项目根目录',exact:true}).waitFor()}
  await page.goto(original);await enter();const dialog=page.getByRole('dialog').filter({hasText:'启动协作会话'});assert.equal(await page.getByRole('dialog').count(),1);await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'hidden'})
  assert.equal(page.url(),original);assert.equal(state.calls.some(call=>['binding.set','binding.select','icode.entry.open'].includes(String(call.action))),false)
  await enter();await dialog.getByRole('button',{name:'使用此项目根目录',exact:true}).click();await dialog.getByRole('textbox',{name:'本机项目根目录',exact:true}).waitFor({state:'hidden'})
  const launch=page.getByRole('dialog').filter({hasText:'启动协作会话'});await launch.getByText('/device/business-owner/repo',{exact:true}).waitFor()
  assert.equal(page.url(),original);assert.deepEqual(state.calls.filter(call=>call.action==='icode.entry.preview').at(-1)!.scope,{projectId:'project-one',taskId:'task-one',nodeId:'node-one'})
  assert.equal(state.selectedBinding,'local-checkout');assert.equal(state.selectionRevision,1);assert.equal(state.calls.some(call=>call.action==='binding.set'||call.action==='icode.entry.open'),false)
  await launch.getByRole('button',{name:'取消',exact:true}).click();assert.deepEqual(state.errors,[])
})
caseTest('iCode can edit an existing project root in the same modal without launching or changing scope', { category: 'unit', reason: 'Exercises the reusable directory form from project-level launch, cancellation of an edit and the refreshed preview proof after an explicit save.' }, async t => {
  const fixture=await browserFixture();t.after(()=>fixture.close());const {page,state}=fixture
  state.live=true
  const original=`${fixture.url}/?experience=live#projects?project=project-one&tab=overview`
  await page.goto(original);await page.getByRole('button',{name:'用 Agent 处理',exact:true}).click()
  const launch=page.getByRole('dialog').filter({hasText:'启动协作会话'});await launch.getByText('/device/business-owner/repo',{exact:true}).waitFor()
  await launch.getByRole('button',{name:'更换目录',exact:true}).click();const root=launch.getByRole('textbox',{name:'本机项目根目录',exact:true});await root.fill('/device/unsaved')
  assert.equal(await launch.getByRole('button',{name:'新建会话',exact:true}).isDisabled(),true)
  await launch.getByRole('button',{name:'取消修改目录',exact:true}).click();await root.waitFor({state:'hidden'});assert.equal(state.calls.some(call=>call.action==='binding.set'),false)
  await launch.getByRole('button',{name:'更换目录',exact:true}).click();await root.fill('/device/project-with-multiple-repositories');await launch.getByRole('button',{name:'保存并使用本机目录',exact:true}).click()
  await root.waitFor({state:'hidden'});await launch.getByText('/device/project-with-multiple-repositories',{exact:true}).waitFor();assert.equal(await page.getByRole('dialog').count(),1)
  assert.equal(page.url(),original);assert.deepEqual(state.calls.filter(call=>call.action==='icode.entry.preview').at(-1)!.scope,{projectId:'project-one'})
  assert.equal(state.calls.some(call=>call.action==='icode.entry.open'),false);assert.equal(await launch.getByRole('button',{name:'新建会话',exact:true}).isEnabled(),true)
  await launch.getByRole('button',{name:'取消',exact:true}).click();assert.deepEqual(state.errors,[])
})
caseTest('local launch does not offer shared import and configures a directory only for a new local session', {category:'unit',reason:'Shared continuation belongs to the project session region; local launch retains directory validation and one explicit new-session action.'},async t=>{
  const f=await browserFixture();t.after(()=>f.close());const {page,state}=f;
  state.live=true;state.shared=true;state.hasBinding=false;state.selectedBinding=null;state.taskViews=[lifecycleTask('task-one','同一任务','node-one')];
  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=workspace&task=task-one&node=node-one`);
  await page.getByRole('button',{name:'用 Agent 处理',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'启动协作会话'});
  await dialog.getByRole('textbox',{name:'本机项目根目录',exact:true}).waitFor();
  assert.equal(await dialog.getByRole('radio',{name:'导入共享会话',exact:true}).count(),0);
  assert.equal(await dialog.getByRole('region',{name:'共享来源',exact:true}).count(),0);
  state.rejectBinding=true;await dialog.getByRole('textbox',{name:'本机项目根目录',exact:true}).fill('/recipient/project-parent');
  await dialog.getByRole('button',{name:'保存并使用本机目录',exact:true}).click();await dialog.getByRole('alert').filter({hasText:'目录不存在或不可访问'}).waitFor();
  assert.equal(state.calls.some(command=>command.action==='icode.entry.open'),false);
  state.rejectBinding=false;await dialog.getByRole('button',{name:'保存并使用本机目录',exact:true}).click();await dialog.getByRole('textbox',{name:'本机项目根目录',exact:true}).waitFor({state:'hidden'});
  await dialog.getByRole('button',{name:'新建会话',exact:true}).click();await dialog.waitFor({state:'hidden'});
  const opened=state.calls.filter(command=>command.action==='icode.entry.open');assert.equal(opened.length,1);assert.equal(opened[0].mode,'new');
  assert.deepEqual(opened[0].scope,{projectId:'project-one',taskId:'task-one',nodeId:'node-one'});
  assert.equal(Object.hasOwn(opened[0],'sharedSource'),false);assert.deepEqual(state.errors,[]);
});

caseTest('project authority rejection and request identity switch do not mount a task region', { category: 'unit', reason: 'UI fails closed when its authoritative access or account binding changes during an asynchronous read.' }, async t => {
  const fixture = await browserFixture(); t.after(() => fixture.close()); fixture.state.denied = true
  await fixture.page.goto(`${fixture.url}/#projects?project=project-one&tab=tasks`)
  await fixture.page.getByRole('alert').filter({ hasText: 'project access denied' }).waitFor(); assert.equal(await fixture.page.locator(`[data-region="${liveFixtureRegion}"]`).count(), 0)
  fixture.state.denied = false; fixture.state.switchAt = 'project.list'; fixture.state.calls.length = 0
  await fixture.page.reload(); await fixture.page.getByRole('alert').filter({ hasText: 'account-request-identity-changed' }).waitFor(); assert.equal(await fixture.page.locator(`[data-region="${liveFixtureRegion}"]`).count(), 0); assert.equal(fixture.state.calls.some(call => call.action === 'binding.list'), false); assert.deepEqual(fixture.state.errors, [])
})
caseTest('project settings preserve independent branch values and omissions across administrator and owner saves', {
  category: 'unit',
  reason: 'Chromium submits the real project form against controlled project reads and inspects the serialized replacement for each revision.',
  timeout: 30000,
}, async t => {
  const f = await browserFixture()
  t.after(() => f.close())
  const { page, state } = f
  const repo = (repositoryId: string) => ({
    repositoryId, identity: `example.invalid/team/${repositoryId}`, remoteUrl: `https://example.invalid/team/${repositoryId}.git`,
  })
  const primary = { ...repo('primary'), mainBranch: 'release', defaultBranch: 'develop' }
  const others = [{ ...repo('api'), mainBranch: 'stable' }, { ...repo('ui'), defaultBranch: 'preview' }, repo('docs')]
  state.projectRepositories = [primary, ...others]
  state.projectOverviewConfig = { checklistDismissed: true }
  state.subject = 'member-two'
  state.memberCapabilities = ['project.manage']
  const saveButton = page.getByRole('button', { name: '保存项目信息', exact: true })
  const description = page.getByRole('textbox', { name: '说明', exact: true })
  const mainBranch = page.getByRole('textbox', { name: /primary 主干分支/ })
  const defaultBranch = page.getByRole('textbox', { name: /primary 默认分支/ })
  const save = async (expected: ProjectRepository) => {
    const revision = state.projectRevision
    await saveButton.click()
    await page.getByText('项目信息已保存。', { exact: true }).waitFor()
    assert.equal(state.projectRevision, revision + 1)
    assert.equal(state.projectOwner, 'business-owner')
    assert.deepEqual(state.projectRepositories, [expected, ...others])
    assert.deepEqual(state.projectOverviewConfig, { checklistDismissed: true })
    await page.reload()
    await saveButton.waitFor()
  }

  await page.goto(`${f.url}/#projects?project=project-one&tab=settings`)
  await description.fill('管理员仅修改说明')
  await save(primary)
  assert.equal(await page.getByRole('combobox', { name: '项目业务 Owner' }).isDisabled(), true)
  assert.equal(await mainBranch.isDisabled(), true)
  await assertLocatorValue(mainBranch, 'release')
  await assertLocatorValue(defaultBranch, 'develop')
  await defaultBranch.fill('')
  await save({ ...repo('primary'), mainBranch: 'release' })
  await assertLocatorValue(defaultBranch, '')
  await defaultBranch.fill('dev')
  const changed = { ...primary, defaultBranch: 'dev' }
  await save(changed)
  state.subject = 'business-owner'
  state.memberCapabilities = undefined
  await page.reload()
  await assertLocatorValue(description, '管理员仅修改说明')
  await description.fill('负责人仅修改说明')
  await save(changed)
  await assertLocatorValue(mainBranch, 'release')
  await assertLocatorValue(defaultBranch, 'dev')
  await mainBranch.fill('release/next')
  await save({ ...changed, mainBranch: 'release/next' })
  await defaultBranch.fill('preview')
  await save({ ...primary, mainBranch: 'release/next', defaultBranch: 'preview' })
  await mainBranch.fill('   ')
  await save({ ...repo('primary'), defaultBranch: 'preview' })
  await assertLocatorValue(mainBranch, '')
  await defaultBranch.fill('')
  await save(repo('primary'))
  await assertLocatorValue(defaultBranch, '')
  state.subject = 'member-two'
  await page.reload()
  await page.getByText('负责人仅修改说明', { exact: true }).first().waitFor()
  await assertLocatorCount(saveButton, 0)
  await assertLocatorCount(mainBranch, 0)
  await assertLocatorCount(defaultBranch, 0)
  assert.deepEqual(state.errors, [])
})

caseTest('project information save feedback survives revision refresh while unknown writes keep their original scope', { category: 'unit', reason: 'The real settings route must acknowledge a committed save after its form remounts; a later uncertain write retains the revision-bound original receipt without claiming success.', timeout: 30000 }, async t => {
  const f=await browserFixture();t.after(()=>f.close());const {page,state}=f;page.setDefaultTimeout(6000);
  const repositories = [{ repositoryId: 'primary', identity: 'example.invalid/owner/repo', remoteUrl: 'https://example.invalid/owner/repo.git', mainBranch: 'release', defaultBranch: 'dev' }]
  state.projectRepositories = repositories
  await page.goto(`${f.url}/#projects?project=project-one&tab=settings`);
  await page.getByRole('textbox',{name:'说明',exact:true}).fill('保存后的项目说明');
  await page.getByRole('button',{name:'保存项目信息',exact:true}).click();
  await page.getByText('项目信息已保存。',{exact:true}).waitFor();
  await page.getByRole('button',{name:'保存项目信息',exact:true}).waitFor();
  assert.equal(state.projectRevision,2);
  assert.deepEqual(state.projectRepositories, repositories)
  assert.equal(await page.getByRole('textbox',{name:'说明',exact:true}).inputValue(),'保存后的项目说明');
  await page.getByText('项目信息已保存。',{exact:true}).waitFor({state:'detached'});
  await page.route('**/api/bundles/project-management/call-bound',async route=>{
    const wire=route.request().postDataJSON();const command=wire.action==='ui.submit'?wire.command:wire;
    if(command.action==='project.update'){await route.fulfill({status:503,json:{error:'write outcome unknown'}});return;}
    await route.continue();
  });
  await page.getByRole('textbox',{name:'说明',exact:true}).fill('待核对的下一次写入');
  await page.getByRole('button',{name:'保存项目信息',exact:true}).click();
  await page.getByText('结果尚未确认，已保留原操作；请先核对，避免重复写入。',{exact:true}).waitFor();
  assert.equal(await page.getByText('项目信息已保存。',{exact:true}).count(),0);
  const pending=await page.evaluate(()=>Object.keys(localStorage).filter(key=>key.startsWith('icode.project-ui.pending-write.v1:')).map(key=>JSON.parse(localStorage.getItem(key)!)));
  assert.equal(pending.length,1);assert.match(pending[0].scope,/project-settings:project-one:2/);
  assert.equal(JSON.parse(pending[0].body).expectedRevision,2);
  assert.equal(state.projectRevision,2);assert.deepEqual(state.errors,[]);
});

caseTest('project settings own task configuration and guard unsaved navigation and identity changes', {category:'unit',reason:'Chromium edits the project template through the actual settings mount, then checks cancelled departure and account replacement without any publication.'},async t=>{
  const fixture=await browserFixture();t.after(()=>fixture.close());const {page,state}=fixture
  await page.goto(`${fixture.url}/#projects?project=project-one&tab=settings`);await page.getByRole('button',{name:'普通任务',exact:true}).waitFor()
  assert.equal(await page.getByRole('tab',{name:'任务配置',exact:true}).count(),0);assert.equal(await page.getByRole('region',{name:'项目任务配置'}).count(),1)
  await page.getByRole('button',{name:'普通任务',exact:true}).click();await page.getByRole('textbox',{name:'模板定义'}).fill('{')
  await page.getByRole('tab',{name:'任务管理',exact:true}).evaluate(button=>(button as HTMLElement).click());await page.getByText('放弃未保存的更改？',{exact:true}).waitFor();await page.getByRole('button',{name:'继续编辑',exact:true}).click();assert.ok(page.url().includes('tab=settings'));assert.equal(await page.getByRole('textbox',{name:'模板定义'}).inputValue(),'{')
  await page.getByRole('tab',{name:'任务管理',exact:true}).evaluate(button=>(button as HTMLElement).click());await page.getByRole('button',{name:'放弃并离开',exact:true}).click();await page.waitForFunction(()=>location.hash.includes('tab=tasks'))
  await page.getByRole('tab',{name:'项目设置',exact:true}).click();await page.getByRole('button',{name:'普通任务',exact:true}).click();await page.getByRole('textbox',{name:'模板定义'}).fill('{')
  state.subject='member-two';await page.evaluate(()=>window.dispatchEvent(new Event('teams-account-session-changed')));await page.waitForFunction(()=>document.body.dataset.dirty==='false'&&!document.querySelector('textarea[aria-label="模板定义"]'))
  await page.reload();await page.getByRole('button',{name:'普通任务',exact:true}).click();assert.equal(await page.getByRole('textbox',{name:'模板定义'}).count(),0);assert.equal(await page.getByRole('button',{name:'发布模板',exact:true}).count(),0);assert.equal(state.calls.some(item=>item.action==='project.template.publish'||item.action==='task.configuration.application.replace'),false);assert.deepEqual(state.errors,[])
})

caseTest('project template publication uses the project directory without rewriting loaded task history', {category:'unit',reason:'Chromium reads a real task page, publishes a project template through the same project portal and returns to the original task without any task or shared-template write.',timeout:30000},async t=>{
  const fixture=await browserFixture();t.after(()=>fixture.close());const {page,state}=fixture;state.live=true;state.taskViews=[lifecycleTask('first','已有任务')]
  const before=structuredClone(state.taskViews[0])
  await page.goto(`${fixture.url}/?experience=live#projects?team=team-one&project=project-one&tab=workspace&task=first&node=node`);await page.getByText('已有任务',{exact:true}).first().waitFor()
  await page.evaluate(()=>(window as any).workspaceState.navigate('#projects?team=team-one&project=project-one&tab=templates'))
  await page.getByRole('button',{name:'普通任务',exact:true}).click();const source=JSON.parse(await page.getByRole('textbox',{name:'模板定义'}).inputValue());source.title='项目专属新版';await page.getByRole('textbox',{name:'模板定义'}).fill(JSON.stringify(source));await page.getByRole('button',{name:'发布模板',exact:true}).click();await page.getByRole('button',{name:'项目专属新版',exact:true}).waitFor()
  const writes=state.calls.filter(call=>call.action==='project.template.publish');assert.equal(writes.length,1);assert.equal(writes[0].projectId,'project-one');assert.equal(writes[0].expectedRevision,1);assert.equal(state.calls.some(call=>['shared.template.publish','template.publish','task.create','task.flow.apply'].includes(String(call.action))),false)
  await page.evaluate(()=>(window as any).workspaceState.navigate('#projects?team=team-one&project=project-one&tab=workspace&task=first&node=node'));await page.getByText('已有任务',{exact:true}).first().waitFor();assert.deepEqual(state.taskViews[0],before);assert.deepEqual(state.errors,[])
})

caseTest('project creation confirms repositories from the current local directory', { category: 'unit', reason: 'Browser controls must invalidate stale scans and serialize only the checked repositories with the fixed account and team.' }, async t => {
  const host = await browserFixture(); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/#projects?team=team-one`); const open = page.getByRole('button', { name: /新建项目/ }); await open.click()
  const create = page.getByRole('button', { name: '创建项目', exact: true }), root = page.getByRole('textbox', { name: '项目根目录' })
  assert.equal(await create.isDisabled(), true)
  assert.equal(await page.getByRole('dialog').getByRole('switch').count(), 0, 'project creation modal must not expose a public visibility toggle')
  await root.fill('/first'); await page.getByRole('button', { name: '识别仓库' }).click()
  const checks = page.getByRole('checkbox'); await checks.first().waitFor()
  await root.fill('/second'); assert.equal(await checks.count(), 0); assert.equal(await create.isDisabled(), true)
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await open.click(); assert.equal(await root.inputValue(), '')
  await root.fill('/second'); await page.getByRole('button', { name: '识别仓库' }).click(); await checks.first().uncheck()
  assert.ok(await page.getByRole('checkbox',{name:/创建后自动发布首版架构蓝图/}).isChecked())
  await page.locator('input[name="main-ui"]').fill('release/trunk')
  await page.locator('input[name="name"]').fill('目录项目')
  await create.click(); await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const writes = host.state.calls.filter(call => call.action === 'workspace.create'); assert.equal(writes.length, 1)
  const command = writes[0]; assert.equal(command.root, '/second'); assert.equal(command.teamId, 'team-one')
  const definition = command.definition as { visibility: string; repositories: { repositoryId: string }[] }; assert.equal(definition.visibility, 'team'); assert.deepEqual(definition.repositories.map(r => r.repositoryId), ['ui']); assert.equal(JSON.stringify(definition).includes('/second'), false); assert.equal((definition.repositories[0] as {mainBranch?:string}).mainBranch,'release/trunk')
  assert.equal(host.state.calls.some(call => call.action === 'repository.list'), false); assert.deepEqual(host.state.errors, [])
})

caseTest('workspace form ignores late scans and recovers an uncertain creation with the original request', { category:'unit', reason:'The browser must retain one exact account-bound write across modal cancellation, stale reads and a partial response.' }, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f
  state.delay = 400; state.rejectBinding = true
  await page.goto(`${f.url}/#projects?team=team-one`); const open = page.getByRole('button',{name:/新建项目/}); await open.click()
  const root = page.getByRole('textbox',{ name:'项目根目录' }), scan = page.getByRole('button',{name:'识别仓库'})
  await root.fill('/slow')
  const started = page.waitForRequest(r => r.method() === 'POST' && r.postDataJSON()?.action === 'workspace.inspect')
  await scan.click(); await started
  await root.fill('/current'); await scan.click(); await page.getByRole('checkbox').first().waitFor()
  await page.locator('input[name="name"]').fill('原请求')
  const create = page.getByRole('button',{name:'创建项目',exact:true})
  await create.dblclick(); const dialog = page.getByRole('dialog')
  await dialog.getByText(/项目已创建，本机目录绑定未确认/).waitFor()
  assert.equal(await create.isDisabled(),true); assert.equal(state.calls.filter(c => c.action === 'workspace.create').length,1)
  await dialog.getByRole('button',{name:'Close'}).click(); await open.click(); assert.equal(await create.isDisabled(),true)
  state.rejectBinding = false
  await dialog.getByText('显式重试原写入',{exact:true}).click(); await dialog.waitFor({state:'hidden'})
  const writes = state.calls.filter(c => c.action === 'workspace.create'); assert.equal(writes.length,2); assert.deepEqual(writes[0],writes[1]); assert.equal(writes[1].root,'/current')
})

caseTest('live project index asks for a team before reporting an empty team', {
  category: 'unit', reason: 'The index has a team with projects but no selection on first entry.',
}, async t => {
  const f = await browserFixture(); t.after(() => f.close())
  f.state.live = true
  await f.page.goto(`${f.url}/?experience=live#projects`)
  await f.page.getByText('请选择团队查看项目', { exact: true }).waitFor()
  assert.equal(await f.page.getByText('暂无项目', { exact: true }).count(), 0)
  await f.page.locator('[aria-label="项目上下文导航"]').getByText('选择团队', { exact: true }).waitFor()
  await selectAntdOption(f.page, f.page.getByRole('combobox', { name: '选择团队查看项目', exact: true }), '协作团队')
  await f.page.getByRole('button', { name: '项目概览', exact: true }).waitFor()
})

caseTest('project home preserves project browsing without team creation or editing controls', { category: 'unit', reason: 'Chromium checks Owner, member, no-team and public views: project filtering remains usable and the home never exposes team writes.' }, async t => {
  for (const access of ['owner', 'member', 'none', 'public']) {
    const fixture = await browserFixture(); t.after(() => fixture.close()); const { page, state } = fixture
    if (access === 'member') { state.subject = 'member-two'; state.teams[0].myRole = 'member' }
    if (access === 'none') state.teams = []
    if (access === 'public') state.public = true
    await page.goto(`${fixture.url}/#projects${access === 'owner' || access === 'member' ? '?team=team-one' : ''}`)
    const createProject = page.getByRole('button', { name: /新建项目/ })
    await createProject.waitFor()
    assert.equal(await page.getByRole('button', { name: /^(新建团队|编辑团队)$/ }).count(), 0)
    assert.equal(await createProject.isEnabled(), access !== 'none' && access !== 'public')
    await page.getByText('公开项目', { exact: true }).click()
    await page.getByRole('button', { name: /正式协作项目/ }).waitFor()
    await page.getByRole('textbox', { name: '搜索项目', exact: true }).fill('没有匹配的项目')
    await page.getByText('未找到匹配项目', { exact: true }).waitFor()
    await page.getByRole('textbox', { name: '搜索项目', exact: true }).fill('正式协作')
    await page.getByRole('button', { name: /正式协作项目/ }).waitFor()
    assert.equal(await page.getByRole('button', { name: /^(新建团队|编辑团队)$/ }).count(), 0)
    assert.equal(state.calls.some(call => call.action === 'create' || call.action === 'update'), false)
    assert.equal(state.calls.some(call => call.action === 'my-groups'), false)
    assert.deepEqual(state.errors, [])
  }
})

caseTest('iCode scope follows the explicit route and leaving a task clears its selection', { category: 'unit', reason: 'The actual global handling object follows explicit task/node focus, clears it on project overview, and uses the authorized default after reloading project scope.' }, async t => {
  const fixture=await browserFixture();t.after(()=>fixture.close());const {page,state}=fixture
  state.live=true;state.taskViews=[lifecycleTask('default-task','首个可见任务','default-node'),lifecycleTask('task-one','原任务','node-one')]
  const preview=async()=>{const before=state.calls.length;await page.getByRole('button',{name:'用 Agent 处理',exact:true}).click();const dialog=page.getByRole('dialog').filter({hasText:'启动协作会话'});await dialog.getByRole('button',{name:'新建会话',exact:true}).waitFor();const call=state.calls.slice(before).filter(item=>item.action==='icode.entry.preview').at(-1)!;await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'hidden'});return call.scope}
  await page.goto(`${fixture.url}/?experience=live#projects?project=project-one&tab=workspace&task=task-one&node=node-one`)
  await page.locator('[data-workspace-node-title]').waitFor();assert.deepEqual(await preview(),{projectId:'project-one',taskId:'task-one',nodeId:'node-one'})
  await page.getByRole('tab',{name:'项目概览',exact:true}).click();await page.waitForFunction(()=>!new URLSearchParams(location.hash.split('?')[1]).has('task'))
  assert.deepEqual(await preview(),{projectId:'project-one'});assert.equal(new URLSearchParams(page.url().split('#')[1].split('?')[1]).get('node'),null)
  await page.reload();await page.getByRole('tab',{name:'项目概览',exact:true}).waitFor();
  await page.getByRole('tab',{name:'任务协作',exact:true}).click();await page.waitForFunction(()=>new URLSearchParams(location.hash.split('?')[1]).get('task')==='default-task')
  assert.deepEqual(await preview(),{projectId:'project-one',taskId:'default-task',nodeId:'default-node'})
  assert.equal(state.calls.some(call=>['task.create','node.start','project.launch.prepare','icode.entry.open'].includes(String(call.action))),false);assert.deepEqual(state.errors,[])
});
caseTest('project header rejects retired and late page actions and keeps scope callbacks current', { category: 'unit', reason: 'Protects the module-local presentation bridge from stale project, task or node commands during route changes and unmount.', }, async () => {
  const { createProjectHeaderStore } = await import('../../../foundation/project-management/src/client/ui/project-header.js')
  const store = createProjectHeaderStore(), calls: string[] = []
  const make = (name: string) => ({ teams: [], projects: [], page: 'workspace' as const, tabs: true, readOnly: false, onTeam: () => {}, onProject: () => {}, onBack: () => {}, onPage: () => {}, onICode: () => calls.push(name), onAssistant: () => calls.push(`${name}:assistant`) })
  const old = store.publisher(); old.activate(); old.publish(make('old-node'))
  const oldView = store.read()!; oldView.onICode()
  const next = store.publisher(); next.activate(); assert.equal(store.read(), undefined)
  old.publish(make('late-old-node')); assert.equal(store.read(), undefined); oldView.onICode()
  next.publish(make('current-task')); const current = store.read()!; current.onICode()
  old.release(); assert.equal(store.read(), current)
  next.publish(make('current-project')); current.onAssistant(); store.read()!.onICode()
  next.release(); assert.equal(store.read(), undefined); current.onICode(); next.publish(make('after-unmount'))
  assert.equal(store.read(), undefined); assert.deepEqual(calls, ['old-node', 'current-task', 'current-project'])
})
caseTest('live project navigation stays in one responsive bar and owns project transitions', { category: 'unit', reason: 'Real project controller publishes the same navigation used by preview; the header switches tabs/projects without a second content header.', }, async t => {
  const fixture = await browserFixture(); t.after(() => fixture.close()); const { page, state } = fixture; state.live = true
  await page.goto(`${fixture.url}/?experience=live#projects?project=project-one&tab=workspace`)
  await page.getByRole('tab', { name: '任务协作', exact: true }).waitFor()
  assert.equal(await page.locator('.application-bar [aria-label="项目上下文导航"]').count(), 1)
  assert.equal(await page.locator('main [aria-label="项目上下文导航"]').count(), 0)
  await page.setViewportSize({ width: 1600, height: 1000 })
  const navigation = page.getByLabel('项目上下文导航', { exact: true })
  const contextWidths = () => navigation.locator('.ant-select').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width))
  const widths = await contextWidths()
  assert.equal(widths.length, 2)
  assert.ok(widths.every(width => width > 60 && width < 200), `short context names stay compact: ${JSON.stringify(widths)}`)
  await page.setViewportSize({ width: 2200, height: 1000 })
  assert.deepEqual(await contextWidths(), widths, 'context selectors do not expand to fill a wider window')
  await page.getByRole('combobox', { name: '当前团队', exact: true }).hover()
  await page.getByRole('tooltip', { name: '协作团队', exact: true }).waitFor()
  await page.getByRole('combobox', { name: '切换项目', exact: true }).hover()
  await page.getByRole('tooltip', { name: '正式协作项目', exact: true }).waitFor()

  await page.getByRole('tab', { name: '任务管理', exact: true }).click()
  await page.waitForFunction(() => location.hash.includes('tab=tasks'))
  assert.equal(await page.getByRole('tab',{name:'任务配置',exact:true}).count(),0)
  await page.getByRole('tab', { name: '项目设置', exact: true }).click()
  await page.getByRole('button',{name:'普通任务',exact:true}).waitFor()
  assert.equal(await page.getByRole('link', { name:'进入配置中心' }).count(),0)
  await page.getByRole('tab', { name: '任务管理', exact: true }).click()
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  const launch = page.getByRole('dialog').filter({hasText:'启动协作会话'}); await launch.getByRole('button',{name:'新建会话',exact:true}).waitFor()
  assert.deepEqual(state.calls.filter(call=>call.action==='icode.entry.preview').at(-1)!.scope,{projectId:'project-one'}); await launch.getByRole('button',{name:'取消',exact:true}).click()
  await page.setViewportSize({ width: 390, height: 800 })
  await page.getByRole('button', { name: '打开项目导航', exact: true }).waitFor()
  const actionBounds = await page.getByRole('button', { name: '切换 Teams 助手', exact: true }).boundingBox()
  assert.ok(actionBounds && actionBounds.x + actionBounds.width <= 390)
  assert.equal(await page.evaluate(() => document.querySelector('.application-bar')!.scrollWidth <= innerWidth), true)
  await page.getByRole('button', { name: '打开项目导航', exact: true }).click()
  await page.getByRole('combobox', { name: '切换项目', exact: true }).click()
  await page.getByRole('button', { name: '返回项目列表', exact: true }).click()
  await page.getByRole('heading', { name: '项目', exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '用 Agent 处理', exact: true }).isDisabled(), true)
  assert.deepEqual(fixture.state.errors, [])
})

caseTest('personal workbench composes live personal tasks, current work and project navigation', { category: 'unit', reason: 'Chromium exercises the production home contribution, bound reads, cross-project personal filtering and exact task/node navigation without business writes.', timeout: 45000 }, async t => {
  const f = await browserFixture({ hostContribution: true }); t.after(() => f.close())
  const { page, state } = f; state.live = true; state.otherProject = true
  const owned = lifecycleTask('my-task', '完成个人工作台'), participating = lifecycleTask('node-task', '参与接口联调'), completed = lifecycleTask('completed-task', '已经完成的旧任务'), cancelled = lifecycleTask('cancelled-task', '已取消的旧任务'), unrelated = lifecycleTask('unrelated-task', '其他成员的工作')
  owned.task.status = 'in-progress'; owned.nodes[0].round.state = 'in-progress'; owned.nodes[0].title = '实现工作台'
  participating.task.projectId = 'project-two'; participating.task.ownerId = 'another-owner'; participating.nodes[0].round.state = 'recheck'; participating.nodes[0].title = '补充接口验证'
  completed.task.status = 'completed'; cancelled.task.status = 'cancelled'
  unrelated.task.ownerId = 'another-owner'; unrelated.nodes[0].ownerId = 'another-owner'
  const waiting=lifecycleTask('waiting-task','等待别人处理的任务');waiting.nodes[0].ownerId='someone-else'
  state.taskViews = [owned, participating, completed, cancelled, unrelated, waiting]
  state.personalWork[owned.task.taskId]={actions:[{kind:'continue',nodeId:'node',nodeTitle:'实现工作台'}],waiting:'none'}
  state.personalWork[participating.task.taskId]={actions:[{kind:'rework',nodeId:'node',nodeTitle:'补充接口验证'}],waiting:'none'}
  state.recentSessions=[{scope:{projectId:'project-two',taskId:'node-task',nodeId:'node'},requestId:'original-session-request',title:'接口联调原会话',taskTitle:'参与接口联调',nodeTitle:'补充接口验证',successfulAt:'2026-11-12T03:00:00Z',available:true}]
  await page.goto(`${f.url}/?experience=live#projects?project=project-two&tab=overview`)
  await page.getByRole('heading',{name:'任务分布',exact:true}).waitFor()
  await page.evaluate(() => (window as any).workspaceState.navigate('#projects?project=project-one&tab=overview'))
  await page.waitForFunction(() => document.querySelector('[data-project-experience]')?.textContent?.includes('完成个人工作台'))
  await page.evaluate(() => (window as any).workspaceState.navigate('#home?team=team-one'))
  const home = page.locator('[data-personal-workbench]')
  await home.getByRole('heading', { name: '我的工作' }).waitFor()
  await home.getByRole('button', { name: '完成个人工作台', exact: true }).waitFor()
  await home.getByRole('button', { name: '参与接口联调', exact: true }).waitFor()
  assert.equal(await home.getByRole('button', { name: '等待别人处理的任务', exact: true }).count(), 0)
  await home.getByRole('tab', { name: /我负责/ }).click()
  await home.getByRole('button', { name: '等待别人处理的任务', exact: true }).waitFor()
  assert.equal(await home.getByRole('button', { name: '参与接口联调', exact: true }).count(), 0)
  await home.getByRole('tab', { name: /我参与/ }).click()
  await home.getByRole('button', { name: '参与接口联调', exact: true }).waitFor()
  await home.getByRole('tab', { name: /已完成 1/ }).click()
  await home.getByRole('button', { name: '已经完成的旧任务', exact: true }).waitFor()
  assert.equal(await home.getByRole('button', { name: /已取消的旧任务|其他成员的工作|完成个人工作台/ }).count(), 0)
  await home.getByRole('tab', { name: /待我处理/ }).click()
  await home.getByText('补充接口验证 · 需要你补充内容', { exact: true }).waitFor()
  assert.equal(await home.getByRole('button', { name: /已经完成的旧任务|已取消的旧任务|其他成员的工作/ }).count(), 0)
  assert.equal(state.calls.filter(call => call.action === 'task.list' && (call.input as {includePersonalWork?:boolean})?.includePersonalWork).every(call => (call.input as {participantId:string}).participantId === 'business-owner'), true)
  assert.equal(await home.getByRole('heading', { name: '最近项目' }).count(), 1)
  assert.deepEqual(await home.locator('[data-recent-project]').evaluateAll(elements=>elements.map(element=>element.getAttribute('data-recent-project'))),['project-one','project-two'])
  assert.equal(await home.locator('[role="progressbar"]').count(),0)
  await page.screenshot({ path: join(shots, 'personal-workbench-light.png'), fullPage: true })
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
  await page.waitForFunction(() => {
    const header = document.querySelector('[data-personal-workbench] section')
    return !!header && getComputedStyle(header).backgroundColor.match(/\d+/g)!.slice(0, 3).every(channel => Number(channel) < 100)
  })
  await page.screenshot({ path: join(shots, 'personal-workbench-dark.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'mobile layout must not overflow the page')
  await page.screenshot({ path: join(shots, 'personal-workbench-mobile.png'), fullPage: true })
  t.diagnostic(`Workbench screenshots: ${shots}`)
  await home.getByRole('button', { name: '查看环节' }).click()
  await page.waitForFunction(() => location.hash.includes('project=project-two') && location.hash.includes('task=node-task') && location.hash.includes('node=node'))
  await page.goBack(); await home.getByRole('heading', { name: '最近项目' }).waitFor()
  await home.getByRole('button', { name: '继续会话', exact: true }).click()
  const continuation = page.getByRole('dialog').filter({hasText:'打开本机原会话'})
  await continuation.getByText('接口联调原会话', {exact:true}).waitFor()
  assert.equal(await continuation.getByRole('radio', {name:'新建会话'}).count(), 0)
  assert.equal(state.calls.some(call => call.action === 'icode.entry.open'), false)
  await continuation.getByRole('button', {name:'打开原会话',exact:true}).click()
  await continuation.waitFor({state:'hidden'})
  const resumed=state.calls.find(call=>call.action==='icode.entry.open')!
  assert.equal(resumed.mode,'default');assert.equal(resumed.previewProof,'fixed-recent-proof')
  assert.deepEqual(resumed.scope,{projectId:'project-two',taskId:'node-task',nodeId:'node'})
  assert.equal(state.calls.some(call => /\.create$|\.start$|\.assign$|\.prepare$/.test(String(call.action))), false)
  assert.deepEqual(state.errors, [])
})

caseTest('personal workbench keeps failures distinct from empty work and discards previous team results', { category: 'unit', reason: 'A denied/failed read must remain actionable, while switching the team cancels delayed personal reads and shows the real empty project state.', timeout: 45000 }, async t => {
  const f = await browserFixture({ hostContribution: true }); t.after(() => f.close())
  const { page, state } = f; state.live = true; state.listFailed = true
  state.taskViews = [lifecycleTask('previous-team-task', '上一个团队的工作')];state.personalWork['previous-team-task']={actions:[{kind:'start',nodeId:'node',nodeTitle:'处理任务'}],waiting:'none'}
  state.teams.push({ ...state.teams[0], id: 'team-two', name: '空白团队' })
  await page.goto(`${f.url}/?experience=live#home?team=team-one`)
  const home = page.locator('[data-personal-workbench]')
  await home.getByText(/task list failed/).first().waitFor()
  assert.equal(await home.getByText('暂无需要你处理的事项', { exact: true }).count(), 0)
  state.listFailed = false
  await home.getByRole('button', { name: '刷新工作台', exact: true }).click()
  await home.getByRole('button', { name: '上一个团队的工作', exact: true }).waitFor()
  state.delay = 700
  const staleRead = await observeBrowserReads(page, { path: '/api/bundles/team-collaboration/call-bound', allowAbort: true })
  const staleRequest = page.waitForRequest(req => req.url().includes('/api/bundles/team-collaboration/call-bound') && req.method() === 'POST')
  await home.getByRole('button', { name: '刷新工作台', exact: true }).click()
  const delayedReq = await staleRequest
  const delayedSettled = Promise.race([
    delayedReq.response(),
    page.waitForEvent('requestfailed', req => req === delayedReq).then(() => null),
  ])
  await page.evaluate(() => (window as any).workspaceState.navigate('#home?team=team-two'))
  await home.getByText('当前团队暂无项目', { exact: true }).waitFor()
  await delayedSettled
  await staleRead()
  assert.equal(await home.getByText('上一个团队的工作', { exact: true }).count(), 0)
  await home.getByRole('button', { name: '浏览项目 / 接入仓库', exact: true }).click()
  await page.waitForFunction(() => location.hash.startsWith('#projects'))
  assert.deepEqual(state.errors, [])
})

caseTest('personal workbench follows task pages and exposes invalid cursors and foreign scopes', { category: 'unit', reason: 'Controlled paginated Owner responses ensure work beyond the first page remains visible, while malformed continuations and cross-project replies fail explicitly.', timeout: 35000 }, async t => {
  const f = await browserFixture({ hostContribution: true }); t.after(() => f.close())
  const { page, state } = f; state.live = true
  const active = lifecycleTask('second-page-task', '后续页的个人任务'), done = lifecycleTask('old-task', '历史完成任务'); done.task.status = 'completed'
  state.taskViews = [active]
  let mode = 'pages'
  const calls: string[] = []
  await page.route('**/api/bundles/team-collaboration/call-bound', async route => {
    const input = route.request().postDataJSON()
    if (input.action !== 'task.list') { await route.continue(); return }
    const cursor = input.input.cursor; calls.push(cursor ?? 'first')
    const task = mode === 'foreign' ? { ...active.task, projectId: 'another-project' } : cursor && mode !== 'cycle' ? active.task : done.task
    const more = !cursor || mode === 'cycle'
    await route.fulfill({ json: { result: { contractVersion: 1, tasks: [{ ...task, readSequence: 1, summary: { activeRequiredNodeCount: 1, completedRequiredNodeCount: 0, notApplicableRequiredNodeCount: 0, resultCount: 0 }, personalWork:{actions:[{kind:'start',nodeId:'node',nodeTitle:'处理任务'}],waiting:'none'} }], hasMore: more, nextCursor: more ? 'next-personal-page' : null } } })
  })
  await page.goto(`${f.url}/?experience=live#home?team=team-one`)
  const home = page.locator('[data-personal-workbench]')
  await home.getByRole('button', { name: '后续页的个人任务', exact: true }).waitFor()
  assert.deepEqual(calls, ['first', 'next-personal-page'])
  assert.equal(await home.getByText('历史完成任务', { exact: true }).count(), 0)
  mode = 'cycle'
  await home.getByRole('button', { name: '刷新工作台', exact: true }).click()
  await home.getByText('读取失败。 工作台分页游标无效', { exact: true }).first().waitFor()
  mode = 'foreign'
  await home.getByRole('button', { name: '刷新工作台', exact: true }).click()
  await home.getByText('读取失败。 个人任务响应无效', { exact: true }).first().waitFor()
  assert.deepEqual(state.errors, [])
})

caseTest('personal workbench keeps a changed original session explicit and never offers a new session', {category:'unit',reason:'The continuation card fixes the selected native request; a later different preview must disable continuation rather than create or resume another session.',timeout:30000},async t=>{
  const f=await browserFixture({hostContribution:true});t.after(()=>f.close());const{page,state}=f;state.live=true
  state.recentSessions=[{scope:{projectId:'project-one',taskId:'task-one'},requestId:'original',title:'原任务会话',available:true,successfulAt:'2026-11-12T03:00:00Z'}]
  await page.goto(`${f.url}/?experience=live#home?team=team-one`)
  const home=page.locator('[data-personal-workbench]');await home.getByText('原任务会话',{exact:true}).waitFor()
  state.recentSessions[0].requestId='changed'
  await home.getByRole('button',{name:'继续会话',exact:true}).click()
  const dialog=page.getByRole('dialog');await dialog.getByText('原会话已变化或不可用，请刷新工作台后重新选择。',{exact:true}).waitFor()
  assert.equal(await dialog.getByRole('button',{name:'重新读取',exact:true}).isEnabled(),true)
  const beforeRetry=state.calls.filter(call=>call.action==='icode.entry.preview').length
  await dialog.getByRole('button',{name:'重新读取',exact:true}).click()
  await dialog.getByText('原会话已变化或不可用，请刷新工作台后重新选择。',{exact:true}).waitFor()
  assert.ok(state.calls.filter(call=>call.action==='icode.entry.preview').length>beforeRetry)
  assert.equal(await dialog.getByRole('radio',{name:'新建会话'}).count(),0)
  assert.equal(state.calls.some(call=>call.action==='icode.entry.open'),false)
  await dialog.getByRole('button',{name:'取消',exact:true}).click()
  state.recentFailed=true;await home.getByRole('button',{name:'刷新工作台',exact:true}).click()
  await home.getByText(/recent sessions failed/).first().waitFor();await home.getByRole('heading',{name:'我的工作'}).waitFor()
  assert.deepEqual(state.errors,[])
})

caseTest('project session deep links preserve selection across refresh and copy a member-readable route', {category:'unit',reason:'The production project router mounts the session-management reader directly for a session link; no sender share operation or local native setup is needed.'}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); f.state.live = true; f.state.hasBinding = false; f.state.selectedBinding = null;
  await f.page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=sessions&session=cloud-session`);
  await f.page.getByText('项目会话历史问答', {exact:true}).waitFor();
  assert.equal(await f.page.getByRole('tab', {name:'Agent 会话',exact:true}).getAttribute('aria-selected'), 'true');
  await f.page.context().grantPermissions(['clipboard-read','clipboard-write'], {origin:f.url});
  await f.page.getByRole('button', {name:'更多会话操作',exact:true}).click();
  await f.page.getByRole('menuitem', {name:'复制会话链接',exact:true}).click();
  await f.page.waitForFunction(async () => (await navigator.clipboard.readText()).includes('session=cloud-session'));
  const copied = await f.page.evaluate(() => navigator.clipboard.readText());
  const query = new URLSearchParams(new URL(copied).hash.split('?')[1]);
  assert.equal(query.get('project'),'project-one'); assert.equal(query.get('tab'),'sessions'); assert.equal(query.get('session'),'cloud-session');
  await f.page.reload(); await f.page.getByText('项目会话历史问答', {exact:true}).waitFor();
  assert.equal(new URLSearchParams(new URL(f.page.url()).hash.split('?')[1]).get('session'),'cloud-session');
  const reads = f.state.calls.filter(call => call.action === 'project-session.text.read');
  assert.ok(reads.length >= 2);
  assert.ok(reads.every(call => call.projectId === 'project-one' && call.sessionId === 'cloud-session' && call.view === 'qa' && call.version === 'cloud-text-13'));
  assert.ok(f.state.bundleCalls.filter(call => call.action === 'project-session.text.read').every(call => call.bundle === 'session-management'));
  assert.equal(f.state.bundleCalls.some(call => call.bundle === 'data-platform' && call.action.startsWith('project-session.')), false);
  assert.equal(f.state.calls.some(call=>['project-session.options','project-session.read','project-session.versions.list'].includes(String(call.action))||String(call.action).startsWith('session-share.')),false);
  assert.deepEqual(f.state.errors,[]);
});

caseTest('workbench recent reads overlap within a fixed bound and preserve all project scopes', { category: 'unit', reason: 'Controlled Owner replies prove that project fan-out is bounded, all scopes contribute, and aborted or failed groups never publish partial results.' }, async () => {
  const { workbenchSessions } = await import('../../../domain/team-collaboration/src/client/ui/workbench-data.js')
  const projects = Array.from({ length: 12 }, (_, index) => ({ projectId: `p-${index}` })) as never
  const abort = new AbortController()
  let active = 0, peak = 0, calls = 0, release!: () => void, ready!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const wave = new Promise<void>(resolve => { ready = resolve })
  const context = { signal: abort.signal, regionInput: { requestIdentity: { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) } }, observation: {
    async tracedJson(_name: string, _url: string, init: { body: string }) {
      const { projectId } = JSON.parse(init.body)
      peak = Math.max(peak, ++active); if (++calls === 4) ready()
      await gate; active--
      return { response: { ok: true }, value: { result: { contractVersion: 1, subject: 'owner', projectId,
        sessions: [{ scope: { projectId }, requestId: projectId, title: projectId, available: true, successfulAt: `2026-11-17T00:00:${projectId.slice(2).padStart(2, '0')}Z` }] } } }
    },
  } } as never
  const loading = workbenchSessions(context, projects, abort.signal)
  await wave; assert.equal(calls, 4); release()
  const result = await loading
  assert.equal(peak, 4); assert.equal(calls, 12)
  assert.deepEqual(result.map(row => row.requestId), ['p-11', 'p-10', 'p-9', 'p-8'])
  assert.deepEqual(await workbenchSessions(context, [], abort.signal), [])
  abort.abort(); await assert.rejects(workbenchSessions(context, projects, abort.signal), /abort/i)
})


caseTest('workbench task fan-out uses bounded service capacity and stops queued reads after failure', { category: 'unit', reason: 'Real task collection must overlap project reads without exceeding admission, losing project scopes, or turning one denied read into partial success.' }, async () => {
  const { workbenchTasks } = await import('../../../domain/team-collaboration/src/client/ui/workbench-data.js')
  const projects = Array.from({ length: 12 }, (_, index) => ({ projectId: `p-${index}` })) as never
  const abort = new AbortController()
  let active = 0, peak = 0, release!: () => void, ready!: () => void
  const seen: string[] = []
  const gate = new Promise<void>(resolve => { release = resolve })
  const wave = new Promise<void>(resolve => { ready = resolve })
  const context = { signal: abort.signal, regionInput: { requestIdentity: { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) } }, observation: {
    async tracedJson(_name: string, _url: string, init: { body: string }) {
      const command = JSON.parse(init.body)
      assert.equal(command.input.participantId, 'owner')
      assert.equal(command.input.includePersonalWork, true)
      assert.equal(command.input.limit, 20)
      seen.push(command.scope.projectId); peak = Math.max(peak, ++active)
      if (seen.length === 6) ready()
      await gate; active--
      return { response: { ok: true }, value: { result: { contractVersion: 1, tasks: [], hasMore: false } } }
    },
  } } as never
  const pending = workbenchTasks(context, projects, abort.signal)
  await wave; assert.equal(seen.length, 6); release()
  assert.deepEqual(await pending, [])
  assert.equal(peak, 6)
  assert.deepEqual(seen.sort(), Array.from({ length: 12 }, (_, index) => `p-${index}`).sort())
  let calls = 0
  const failing = { ...context as object, observation: { async tracedJson() { calls++; throw new Error('permission denied') } } } as never
  await assert.rejects(workbenchTasks(failing, projects, abort.signal), /permission denied/)
  assert.equal(calls, 6, 'a failed wave must not dispatch queued projects')
  abort.abort()
  await assert.rejects(workbenchTasks(failing, projects, abort.signal), /abort/i)
  assert.equal(calls, 6, 'an aborted invocation must not dispatch any project')
})

caseTest('iCode launch modal preserves bound cwd on Agent failure, avoids duplicate bindings, and admits verified 0.36.0', {
  category: 'unit',
  reason: 'Wires real projectExecutionEnvironment, ICodeEntryCoordinator.preview, and previewNativeWork into the production Chromium launch modal across Agent version rejection, same-directory reuse, directory switch, missing directory, and verified 0.36.0.',
  timeout: 60000,
}, async t => {
  const { chmod, mkdir, mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { previewNativeWork } = await import('../../../domain/agent-adapter-icode/src/client/work-preview.js')
  const workDir = await realpath(await mkdtemp(join(tmpdir(), 'project-live-real-preview-')))
  const configRoot = join(workDir, 'config'), entryData = join(workDir, 'entry-data'), terminalData = join(workDir, 'terminal-data')
  const acpEntry = join(workDir, 'icode-acp.cjs')
  await mkdir(join(configRoot, 'agents'), { recursive: true })
  await mkdir(join(configRoot, 'models'), { recursive: true })
  await writeFile(join(configRoot, 'agents', 'Code.yaml'), 'name: Code\ninstructions: Work\n', { mode: 0o600 })
  await writeFile(join(configRoot, 'models', 'model.yaml'), 'id: model\nname: 测试模型\napi_key: test-only\n', { mode: 0o600 })
  await writeFile(acpEntry, `#!/usr/bin/env node
const rl=require('node:readline');
rl.createInterface({input:process.stdin}).on('line',line=>{
  const v=JSON.parse(line); if(v.id===undefined)return;
  let result;
  if(v.method==='initialize')result={protocolVersion:1,agentInfo:{name:'iCode',version:'0.36.0'},agentCapabilities:{loadSession:true}};
  else if(v.method==='_settings/options')result={options:[{key:'default_agent',baseValue:'Code'},{key:'model_profile',baseValue:'model'}]};
  else if(v.method==='_profiles/agents/list')result={agents:[{name:'Code',displayName:'默认角色'}]};
  else if(v.method==='_profiles/models/list')result={models:[{id:'model',name:'测试模型'}]};
  else if(v.method==='_profiles/agents/read')result={profile:{name:'Code'}};
  else if(v.method==='_profiles/models/read')result={profile:{id:'model',name:'测试模型'}};
  else{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,error:{code:-32601,message:'Unexpected'}})+'\\n');return}
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,result})+'\\n');
});`, { mode: 0o700 })
  await chmod(acpEntry, 0o700)

  const businessUrl = 'https://service.example.test/'
  const serviceBindingId = 'sha256:' + (await import('node:crypto')).createHash('sha256').update(businessUrl).digest('hex')
  const coordinator = new ICodeEntryCoordinator({ dataDir: entryData, businessUrl, device: { nodeId: 'device-1' } as any })
  const bundle = await build({
    stdin: { contents: 'import { mountLiveProjectFixture } from "./business/tests/integration/project-management/project-live.fixture.tsx"; mountLiveProjectFixture();', resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"', BUNDLE_VERSION: '"1.0.0-test"' },
  })
  const state = {
    subject: 'business-owner',
    version: '0.29.1' as '0.29.1' | '0.36.0',
    bindings: [{ projectId: 'project-one', bindingId: 'default', revision: 1, root: '/device/bound-project' }],
    selection: { revision: 1, bindingId: 'default' as string | null },
    calls: [] as Array<Record<string, unknown>>,
    errors: [] as string[],
  }
  const identity = () => ({ contractVersion: 1 as const, subject: state.subject, serviceBindingId })
  const project = { projectId: 'project-one', teamId: 'team-one', name: '演示项目', description: '', revision: 1, updatedAt: '2026-11-23T06:00:00Z', businessOwnerId: state.subject, visibility: 'team' as const, repositories: [], resources: [] }
  const owner = { adapterId: 'chrys', instanceId: acpEntry, environment: 'local' as const }
  const peerCall = async (componentId: string, command: Record<string, unknown>): Promise<unknown> => {
    if (componentId === 'account-access' && command.action === 'request-identity') return identity()
    if (componentId === 'project-management' && command.action === 'binding.selected') {
      const selected = state.bindings.find(item => item.bindingId === state.selection.bindingId)
      if (!selected) return { contractVersion: 1, valid: false, reason: 'binding-missing', diagnostic: '请先设置本机项目根目录。', selection: state.selection, project, subject: state.subject }
      return { contractVersion: 1, valid: true, root: selected.root, binding: selected, subject: state.subject, selection: state.selection, project }
    }
    if (componentId === 'project-management' && command.action === 'project.get') return { contractVersion: 1, subject: state.subject, project }
    if (componentId === 'agent-management' && command.action === 'work.instances') {
      return { contractVersion: 1, instances: [{ owner, name: `iCode · ${state.version}`, selected: true, capability: { status: 'supported' } }] }
    }
    if (componentId === 'agent-management' && command.action === 'work.preview') {
      const result = await previewNativeWork({ entry: acpEntry, target: acpEntry, method: 'external', owner: state.subject, version: state.version, environment: { HOME: workDir }, paths: { config: { path: configRoot, confidence: 'verified' }, sessionRoot: { path: workDir, confidence: 'verified' } } }, terminalData, undefined)
      return { ...result, instanceName: `iCode · ${state.version}`, instanceRevision: 'rev-1' }
    }
    if (componentId === 'agent-management' && command.action === 'work.history') return []
    if (componentId === 'account-access' && command.action === 'invoke-bound') return { subject: state.subject, items: [] }
    throw new Error(`Unexpected peerCall ${componentId}.${String(command.action)}`)
  }
  const reply = async (input: Record<string, unknown>): Promise<unknown> => {
    const selected = state.bindings.find(item => item.bindingId === state.selection.bindingId)
    switch (input.action) {
      case 'status': return { account: { userId: state.subject, username: '业务负责人' } }
      case 'request-identity': return identity()
      case 'project.authority': return { contractVersion: 1, subject: state.subject }
      case 'project.list': return { contractVersion: 1, projects: [{ contractVersion: 1, subject: state.subject, project, permissions: { read: true, write: true } }] }
      case 'project.get': return { contractVersion: 1, subject: state.subject, project, permissions: { read: true, write: true } }
      case 'project.blueprint.get': return { contractVersion: 1, subject: state.subject, projectId: project.projectId, blueprint: null, permissions: { read: true, publish: true } }
      case 'project.access.resolve': return { contractVersion: 1, subject: state.subject, projectId: project.projectId, teamId: project.teamId, projectRevision: 1, businessOwnerId: state.subject, visibility: 'team', access: 'member', rolesRevision: 0, roleIds: ['owner'], capabilities: ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'], permissions: { read: true, manage: true, contribute: true, loadContext: true } }
      case 'my-groups': return [{ id: 'team-one', name: '协作团队', ownerUserId: state.subject, createdAt: '2026-11-04T00:00:00.000Z', memberCount: 1 }]
      case 'list': return [{ id: 'team-one', name: '协作团队', ownerUserId: state.subject, ownerUsername: '业务负责人', createdAt: '2026-11-04T00:00:00.000Z', memberCount: 1, myRole: 'owner' }]
      case 'members': return [{ id: state.subject, username: '业务负责人' }]
      case 'directory': return [{ id: state.subject, username: '业务负责人' }]
      case 'binding.list': return { contractVersion: 1, bindings: state.bindings, selection: state.selection }
      case 'binding.resolve': {
        const target = state.bindings.find(item => item.bindingId === (input.bindingId ?? state.selection.bindingId))
        return target ? { contractVersion: 1, valid: true, subject: state.subject, root: target.root, binding: target } : { contractVersion: 1, valid: false, reason: 'binding-missing', diagnostic: '请先设置本机项目根目录。' }
      }
      case 'binding.set': {
        const next = { projectId: project.projectId, bindingId: String(input.bindingId), revision: 1, root: String(input.root) }
        state.bindings.push(next)
        state.selection = { revision: state.selection.revision + 1, bindingId: next.bindingId }
        return next
      }
      case 'binding.select': {
        state.selection = { revision: state.selection.revision + 1, bindingId: String(input.bindingId) }
        return state.selection
      }
      case 'icode.entry.sessions': return { sessions: [], hasMore: false }
      case 'icode.entry.recent': return { contractVersion: 1, subject: state.subject, projectId: project.projectId, sessions: [] }
      case 'icode.entry.preview': return await coordinator.preview(input.scope as any, peerCall as any, input.part as any, input.sourceRequestId as any)
      case 'task.list': return { contractVersion: 1, tasks: [], hasMore: false }
      case 'task.overview.summary': return { contractVersion: 1, total: 0, byStatus: { inProgress: 0, notStarted: 0, completed: 0, cancelled: 0 }, risks: { overdue: 0, dueThisWeek: 0, unassigned: 0 } }
      case 'task.sync.latest': return { jobId: null }
      case 'task.configuration.effective': return { contractVersion: 1, projectId: project.projectId, teamId:project.teamId,model:'project-templates',defaultTemplateId:null,permissions:{manage:true},source: 'project-template', projectRevision: 0, entries: [] }
      case 'task.configuration.type.list': return { contractVersion: 1, types: [] }
      case 'task.configuration.permissions': return { contractVersion: 1, canCreate: true }
      case 'task.configuration.application.get': return { contractVersion: 1, application: null }
      case 'task.session.list': return { sessions: [], nextCursor: null }
      case 'project-session.list': return { sessions: [] }
      case 'shared.template.list': return { contractVersion: 1, templates: [] }
      case 'template.list': return { contractVersion: 1, templates: [] }
      case 'assistant.session.options': return { title: project.name, canLaunch: true, canModify: true, environment: { available: true, instanceName: 'iCode' } }
      case 'assistant.session.list': return { sessions: [], hasMore: false }
      default: throw new Error(`Unexpected real-preview fixture action ${String(input.action)}`)
    }
  }
  const server = createServer((req, res) => {
    if (req.url === '/fixture.js') { res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].text); return }
    if (req.url?.startsWith('/api/otlp/')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (req.url?.startsWith('/api/bundles/')) {
      let body = ''; req.on('data', chunk => { body += chunk }); req.on('end', () => {
        void (async () => {
          try { const input = JSON.parse(body); state.calls.push(input); const result = await reply(input); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result })) }
          catch (error) { state.errors.push(String(error)); res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) })) }
        })()
      }); return
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><meta charset="utf-8"><script type="module" src="/fixture.js"></script></html>')
  }).listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => state.errors.push(error.message))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  t.after(async () => { await browser.close(); await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); await rm(workDir, { recursive: true, force: true }) })

  await page.goto(`${url}/?experience=live#projects?project=project-one&tab=overview`)
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: '启动协作会话' })
  await dialog.getByText('/device/bound-project', { exact: true }).waitFor()
  assert.equal(await dialog.getByText('尚未设置工作目录', { exact: true }).count(), 0)
  await dialog.getByText('Agent 暂不可用', { exact: true }).waitFor()
  await dialog.getByText('当前 iCode 版本尚未验证会话准备或恢复能力。', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: '准备 Agent', exact: true }).waitFor()
  assert.equal(await dialog.getByRole('button', { name: '新建会话', exact: true }).isDisabled(), true)

  const beforeSameSave = state.calls.filter(c => c.action === 'binding.set').length
  await dialog.getByRole('button', { name: '更换目录', exact: true }).click()
  const inputBox = dialog.getByRole('textbox', { name: '本机项目根目录', exact: true })
  await inputBox.waitFor()
  assert.equal(await inputBox.inputValue(), '/device/bound-project')
  await dialog.getByRole('button', { name: '保存并使用本机目录', exact: true }).click()
  await inputBox.waitFor({ state: 'hidden' })
  await dialog.getByText('/device/bound-project', { exact: true }).waitFor()
  assert.equal(state.calls.filter(c => c.action === 'binding.set').length, beforeSameSave)
  assert.equal(state.bindings.length, 1)

  await dialog.getByRole('button', { name: '更换目录', exact: true }).click()
  await inputBox.waitFor()
  await inputBox.fill('/device/updated-project')
  await dialog.getByRole('button', { name: '保存并使用本机目录', exact: true }).click()
  await inputBox.waitFor({ state: 'hidden' })
  await dialog.getByText('/device/updated-project', { exact: true }).waitFor()
  assert.equal(await dialog.getByText('尚未设置工作目录', { exact: true }).count(), 0)

  if (process.platform !== 'win32') {
    state.version = '0.36.0'
    await dialog.getByRole('button', { name: '重新读取', exact: true }).click()
    await dialog.getByText('测试模型', { exact: true }).waitFor()
    await dialog.getByText('/device/updated-project', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '新建会话', exact: true }).isEnabled(), true)
  }
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })

  state.bindings = []
  state.selection = { revision: 0, bindingId: null }
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  await dialog.getByRole('textbox', { name: '本机项目根目录', exact: true }).waitFor()
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  assert.deepEqual(state.errors, [])
})

caseTest('public project return-to-list stays authorized and settings isolate public visibility with risk confirmation', {
  category: 'unit',
  reason: 'Verifies non-member return-to-list omits foreign teamId and project settings manage public visibility in a dedicated section with explicit risk confirmation.',
  timeout: 45000,
}, async t => {
  const fixture = await browserFixture(); t.after(() => fixture.close())
  const { page, state } = fixture

  state.subject = 'member-two'; state.public = true; state.teams = []
  await page.goto(`${fixture.url}/#projects`)
  await page.getByText('公开项目', { exact: true }).click()
  await page.getByText('公开只读', { exact: true }).waitFor()
  await page.getByRole('button', { name: '项目概览', exact: true }).click()
  await page.getByText('只读访问', { exact: true }).waitFor()
  await page.getByText('公开空间', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-project-experience]').getAttribute('data-access'), 'public')
  await page.getByRole('combobox', { name: '切换项目', exact: true }).click()
  await page.getByRole('button', { name: '返回项目列表', exact: true }).click()
  await page.getByRole('heading', { name: '项目', exact: true }).waitFor()
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('team'), null)
  assert.deepEqual(state.errors, [])

  state.subject = 'business-owner'; state.public = false; state.projectVisibility = 'team'
  const repositories = [{ repositoryId: 'primary', identity: 'example.invalid/owner/repo', remoteUrl: 'https://example.invalid/owner/repo.git', mainBranch: 'release', defaultBranch: 'dev' }]
  state.projectRepositories = repositories
  state.teams = [{ id: 'team-one', name: '协作团队', ownerUserId: 'team-owner', ownerUsername: '团队创建者', createdAt: '2026-11-04T00:00:00.000Z', memberCount: 2, myRole: 'member' }]
  await page.goto(`${fixture.url}/#projects?project=project-one&tab=settings`)
  await page.getByRole('button', { name: '保存项目信息', exact: true }).waitFor()
  const infoForm = page.locator('form').filter({ has: page.getByRole('button', { name: '保存项目信息', exact: true }) })
  assert.equal(await infoForm.getByRole('switch').count(), 0, 'basic info form must not contain the public visibility toggle')

  const publicSection = page.locator('section[aria-label="公开访问"]')
  await publicSection.getByText('仅团队成员', { exact: true }).waitFor()
  const publicSwitch = publicSection.getByRole('switch', { name: '公开项目', exact: true })
  assert.equal(await publicSwitch.isChecked(), false)

  await publicSwitch.click()
  const confirmPublic = page.getByRole('dialog', { name: '确认公开项目' })
  await confirmPublic.getByText('公开后，所有已登录用户均可只读访问该项目', { exact: true }).waitFor()
  await confirmPublic.getByText(/请确认项目不含敏感信息/).waitFor()
  await confirmPublic.getByRole('button', { name: /^取\s*消$/ }).click()
  await confirmPublic.waitFor({ state: 'hidden' })
  assert.equal(state.calls.filter(c => c.action === 'project.update').length, 0)
  assert.equal(await publicSwitch.isChecked(), false)

  await publicSwitch.click()
  await confirmPublic.getByRole('button', { name: '确认公开', exact: true }).click()
  await confirmPublic.waitFor({ state: 'hidden' })
  await publicSection.getByText('公开可读', { exact: true }).waitFor()
  assert.equal(await publicSwitch.isChecked(), true)
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate(mode => { document.documentElement.dataset.theme = mode }, mode)
    await page.getByText('公开可读', { exact: true }).first().screenshot({ path: join(shots, `public-readable-${mode}.png`), animations: 'disabled' })
    const colors = await page.getByText('公开可读', { exact: true }).evaluateAll(elements => elements.map(element => ({ foreground: getComputedStyle(element).color, background: getComputedStyle(element).backgroundColor })))
    assert.equal(colors.length, 2)
    for (const color of colors) assert.ok(textContrast(color.foreground, color.background) >= 4.5, `${mode} public badge must retain readable small-text contrast: ${JSON.stringify(color)}`)
  }
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })

  const updatesAfterPublic = state.calls.filter(c => c.action === 'project.update')
  assert.equal(updatesAfterPublic.length, 1)
  assert.equal((updatesAfterPublic[0].definition as { visibility: string }).visibility, 'public')

  await publicSwitch.click()
  const confirmPrivate = page.getByRole('dialog', { name: '设为仅团队成员可见' })
  await confirmPrivate.getByRole('button', { name: '确认收回公开', exact: true }).click()
  await confirmPrivate.waitFor({ state: 'hidden' })
  await publicSection.getByText('仅团队成员', { exact: true }).waitFor()
  assert.equal(await publicSwitch.isChecked(), false)
  const updatesAfterPrivate = state.calls.filter(c => c.action === 'project.update')
  assert.equal(updatesAfterPrivate.length, 2)
  assert.equal((updatesAfterPrivate[1].definition as { visibility: string }).visibility, 'team')
  assert.deepEqual(state.projectRepositories, repositories)

  state.projectOwner = 'member-two'
  await page.reload()
  await publicSection.getByText('仅团队成员', { exact: true }).waitFor()
  assert.equal(await publicSection.getByRole('switch').count(), 0)
  assert.deepEqual(state.errors, [])
})

caseTest('iCode launch modal on a newly created task node survives background project and task revision refreshes', {
  category: 'unit',
  reason: 'Reproduces #885 end-to-end through production LiveProjects, selection-provider, Region(project.experience), LiveSessionPanel, ScopedICode, and teams-assistant without remounting or dismissing the open modal on same-authority revision refreshes.',
  timeout: 45000,
}, async t => {
  const f = await browserFixture({ hostContribution: true }); t.after(() => f.close())
  const { page, state } = f; page.setDefaultTimeout(8000)
  state.live = true; state.projectVisibility = 'team'; state.projectRevision = 1
  let createdTaskId = '', createdNodeId = 'node-initial'
  let holdNewPreview = false
  let releaseNewPreview: (() => void) | undefined
  let newPreviewStarted: (() => void) | undefined
  let newPreviewStartedPromise = new Promise<void>(resolve => { newPreviewStarted = resolve })
  let newPreviewRequests = 0
  let pendingChangeSequence = 0

  await page.route('**/api/bundles/team-collaboration/call-bound', async route => {
    const command = route.request().postDataJSON() as Record<string, unknown>
    if (command.action === 'task.create') {
      const scope = command.scope as { projectId: string; taskId: string }
      const input = command.input as { title: string; goal: string; scope?: string; completionCriteria: string; ownerId?: string }
      createdTaskId = scope.taskId
      const created = lifecycleTask(createdTaskId, input.title, createdNodeId)
      created.task.ownerId = input.ownerId ?? 'business-owner'
      created.requirement.goal = input.goal
      created.requirement.scope = input.scope ?? ''
      created.requirement.completionCriteria = input.completionCriteria
      state.taskViews.push(created)
      state.calls.push(command)
      await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, subject: state.subject, access: 'member', state: 'committed', changeSequence: 1, data: { task: created.task } } } })
      return
    }
    if (command.action === 'node.assign') {
      const scope = command.scope as { taskId: string; nodeId: string }
      const input = command.input as { ownerId: string | null }
      const task = state.taskViews.find(item => item.task.taskId === scope.taskId)!
      const targetNode = task.nodes.find(item => item.nodeId === scope.nodeId)!
      targetNode.ownerId = input.ownerId
      targetNode.revision++
      task.task.revision++
      task.readSequence++
      state.calls.push(command)
      await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, subject: state.subject, access: 'member', state: 'committed', changeSequence: task.readSequence, data: { task: task.task } } } })
      return
    }
    if (command.action === 'task.changes.list' && pendingChangeSequence > 0) {
      const scope = command.scope as { taskId: string }
      const task = state.taskViews.find(item => item.task.taskId === scope.taskId)
      if (task && scope.taskId === createdTaskId) {
        const seq = pendingChangeSequence
        pendingChangeSequence = 0
        task.task.revision++
        task.nodes[0].revision++
        task.readSequence = Math.max(task.readSequence + 1, seq)
        await route.fulfill({ json: { result: { contractVersion: 1, subject: state.subject, access: 'member', changes: [{ sequence: task.readSequence, kind: 'node.assign', nodeId: createdNodeId }], readSequence: task.readSequence, nextCursor: `seq-${task.readSequence}`, hasMore: false } } })
        return
      }
    }
    if (command.action === 'icode.entry.preview' && command.part === 'new' && holdNewPreview) {
      newPreviewRequests++
      newPreviewStarted?.()
      await new Promise<void>(resolve => { releaseNewPreview = resolve })
    }
    await route.continue()
  })

  await page.goto(`${f.url}/?experience=live#projects?team=team-one&project=project-one&tab=tasks`)
  await page.getByRole('button', { name: '创建任务', exact: true }).first().click()
  const createDialog = page.getByRole('dialog', { name: '创建任务' })
  await createDialog.getByLabel('标题').fill('新建普通任务')
  await createDialog.getByLabel('目标').fill('验证启动弹窗稳定性')
  await createDialog.getByLabel('完成标准').fill('刷新不关闭启动弹窗')
  await createDialog.getByRole('button', { name: '创建任务', exact: true }).click()
  await createDialog.waitFor({ state: 'hidden' })
  assert.ok(createdTaskId)

  await page.getByRole('button', { name: /^分配.*负责人$/ }).first().click()
  await page.getByRole('button', { name: '分工与交接', exact: true }).click()
  const assignDialog = page.getByRole('dialog', { name: '分工与交接' })
  await selectAntdOption(page, assignDialog.getByRole('combobox', { name: '交接负责人' }), '项目成员')
  await assignDialog.getByRole('button', { name: '保存分工与交接', exact: true }).click()
  await assignDialog.waitFor({ state: 'hidden' })
  await page.waitForFunction((id: string) => new URLSearchParams(location.hash.split('?')[1]).get('node') === id, createdNodeId)
  await page.getByRole('tab', { name: '会话', exact: true }).click()
  const sessionPanelLaunch = page.locator('[data-project-experience]').getByRole('button', { name: '新建会话', exact: true })
  await sessionPanelLaunch.waitFor()

  holdNewPreview = true
  await sessionPanelLaunch.click()
  const launchModal = page.getByRole('dialog', { name: '启动协作会话' })
  await launchModal.waitFor()
  await newPreviewStartedPromise
  await launchModal.getByRole('radio', { name: '新建会话', exact: true }).click()
  assert.equal(await launchModal.getByRole('button', { name: '新建会话', exact: true }).isDisabled(), true)
  await page.evaluate(() => {
    ;(window as any).__origCanvas = document.querySelector('[data-project-experience] main')
    ;(window as any).__origModal = document.querySelector('[role="dialog"]')
  })

  state.projectRevision = 2
  pendingChangeSequence = 10
  const projectReloadDone = page.waitForResponse(response => response.url().endsWith('/project-management/call-bound') && response.request().postDataJSON().action === 'project.get')
  const taskChangeDone = page.waitForResponse(response => response.url().endsWith('/team-collaboration/call-bound') && response.request().postDataJSON().action === 'task.view.get')
  await page.evaluate(() => {
    const base = Date.now; let offset = 61_000;
    (window as any).__advanceFocusClock = (ms: number) => { offset += ms; };
    Date.now = () => base() + offset;
    window.dispatchEvent(new Event('focus'));
  })
  await Promise.all([projectReloadDone, taskChangeDone])
  await page.waitForFunction(() => (window as any).workspaceState.snapshots()[2].value?.scope?.projectRevision === 2)
  await page.waitForFunction(() => !document.querySelector('[data-project-experience] [aria-busy="true"]'))
  assert.equal(pendingChangeSequence, 0, 'background task revision poll must have completed while modal was open')

  assert.equal(await page.evaluate(() => (window as any).__origCanvas?.isConnected), true, 'background projectRevision update must not remount the workspace')
  assert.equal(await page.evaluate(() => (window as any).__origModal?.isConnected), true, 'open launch modal must remain mounted in the DOM')
  assert.equal(await page.getByLabel('任务加载中').count(), 0, 'workspace must not fall back to loading state')
  assert.equal(await page.locator('#global-tools').getByRole('button', { name: '用 Agent 处理', exact: true }).isDisabled(), false)
  assert.equal(await launchModal.getByRole('radio', { name: '新建会话', exact: true }).isChecked(), true)
  assert.equal(newPreviewRequests, 1, 'in-flight preview must not be aborted and restarted by background refreshes')

  holdNewPreview = false
  releaseNewPreview!()
  await page.waitForFunction(() => !document.querySelector('[role="dialog"] button.ant-btn-primary')?.hasAttribute('disabled'))
  await launchModal.getByRole('button', { name: '新建会话', exact: true }).click()
  await launchModal.waitFor({ state: 'hidden' })
  const firstOpen = state.calls.filter(call => call.action === 'icode.entry.open').at(-1)!
  assert.equal(firstOpen.mode, 'new')
  assert.deepEqual(firstOpen.scope, { projectId: 'project-one', taskId: createdTaskId, nodeId: createdNodeId })

  holdNewPreview = true
  newPreviewRequests = 0
  newPreviewStartedPromise = new Promise<void>(resolve => { newPreviewStarted = resolve })
  await page.locator('#global-tools').getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  await launchModal.waitFor()
  await newPreviewStartedPromise
  await launchModal.getByRole('radio', { name: '新建会话', exact: true }).click()
  state.projectRevision = 3
  await page.evaluate(() => { (window as any).__advanceFocusClock(61_000); window.dispatchEvent(new Event('focus')) })
  await page.waitForFunction(() => (window as any).workspaceState.snapshots()[2].value?.scope?.projectRevision === 3)
  await page.waitForFunction(() => !document.querySelector('[data-project-experience] [aria-busy="true"]'))
  assert.equal(await launchModal.count(), 1)
  assert.equal(await page.getByLabel('任务加载中').count(), 0)
  assert.equal(newPreviewRequests, 1)
  holdNewPreview = false
  releaseNewPreview!()
  await page.waitForFunction(() => !document.querySelector('[role="dialog"] button.ant-btn-primary')?.hasAttribute('disabled'))
  await launchModal.getByRole('button', { name: '新建会话', exact: true }).click()
  await launchModal.waitFor({ state: 'hidden' })
  assert.equal(state.calls.filter(call => call.action === 'icode.entry.open').length, 2)

  await sessionPanelLaunch.click()
  await launchModal.waitFor()
  state.public = true
  state.projectRevision = 4
  await page.evaluate(() => { (window as any).__advanceFocusClock(61_000); window.dispatchEvent(new Event('focus')) })
  await launchModal.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('#global-tools').getByRole('button', { name: '用 Agent 处理', exact: true }).isDisabled(), true)
  assert.deepEqual(state.errors, [])
})

caseTest('workspace preserves active tab and open modal across unrelated team polls and snapshot-required resync with zero HTTP 400s', {
  category: 'unit',
  reason: 'Verifies that unrelated teams appearing during background focus polls and task.changes.list snapshot-required responses resync in-place with zero HTTP 400 responses, zero remounts, and localized surfacing of genuine 403 failures.',
  timeout: 45000,
}, async t => {
  const f = await browserFixture({ hostContribution: true }); t.after(() => f.close())
  const { page, state } = f; page.setDefaultTimeout(8000)
  state.live = true; state.projectVisibility = 'team'; state.projectRevision = 1
  state.taskViews = [lifecycleTask('sync-task', '实时游标恢复任务', 'node-sync')]
  const http400s: string[] = []
  const consoleErrors: string[] = []
  page.on('response', response => { if (response.status() === 400) http400s.push(`${response.status()} ${response.url()}`) })
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })

  let emitSnapshotRequired = false
  let emitForbidden = false
  let resyncedViewReads = 0
  await page.route('**/api/bundles/team-collaboration/call-bound', async route => {
    const command = route.request().postDataJSON() as Record<string, unknown>
    if (command.action === 'task.changes.list' && emitSnapshotRequired) {
      emitSnapshotRequired = false
      state.taskViews[0].task.title = '实时游标恢复任务（已重建快照）'
      state.taskViews[0].snapshotCursor = 'fresh-cursor-2'
      await route.fulfill({ json: { result: { contractVersion: 1, snapshotRequired: true } } })
      return
    }
    if (command.action === 'task.changes.list' && emitForbidden) {
      emitForbidden = false
      await route.fulfill({ status: 400, json: { error: 'business request failed (403): project is not visible', status: 403, code: 'forbidden' } })
      return
    }
    if (command.action === 'task.view.get') resyncedViewReads++
    await route.continue()
  })

  await page.goto(`${f.url}/?experience=live#projects?team=team-one&project=project-one&tab=workspace&task=sync-task&node=node-sync`)
  await page.getByRole('tab', { name: '会话', exact: true }).click()
  const sessionLaunch = page.locator('[data-project-experience]').getByRole('button', { name: '新建会话', exact: true })
  await sessionLaunch.waitFor()
  await sessionLaunch.click()
  const launchModal = page.getByRole('dialog', { name: '启动协作会话' })
  await launchModal.waitFor()
  await page.evaluate(() => {
    ;(window as any).__origMain = document.querySelector('[data-project-experience] main')
    ;(window as any).__origDialog = document.querySelector('[role="dialog"]')
  })

  state.teams.push({ id: 'team-unrelated', name: '其他并发团队', description: '', myRole: 'owner', ownerUserId: 'business-owner', ownerUsername: '业务Owner', createdAt: '2026-11-08', memberCount: 1 })
  emitSnapshotRequired = true
  const readsBefore = resyncedViewReads
  const viewResynced = page.waitForResponse(response => response.url().endsWith('/team-collaboration/call-bound') && response.request().postDataJSON().action === 'task.view.get')
  await page.evaluate(() => {
    const base = Date.now; let offset = 61_000;
    (window as any).__advanceFocusClock = (ms: number) => { offset += ms; };
    Date.now = () => base() + offset;
    window.dispatchEvent(new Event('focus'));
  })
  await viewResynced
  await page.waitForFunction(() => document.body.innerText.includes('实时游标恢复任务（已重建快照）'))

  assert.equal(resyncedViewReads, readsBefore + 1, 'snapshotRequired triggers a fresh task.view.get resync')
  assert.equal(await page.evaluate(() => (window as any).__origMain?.isConnected), true, 'workspace is never remounted')
  assert.equal(await page.evaluate(() => (window as any).__origDialog?.isConnected), true, 'open modal survives snapshot resync and unrelated team creation')
  assert.equal(await page.getByRole('tab', { name: '会话', exact: true }).getAttribute('aria-selected'), 'true', 'active 会话 tab is preserved')
  assert.equal(await page.getByRole('alert').filter({ hasText: /business request failed|cursor scope/ }).count(), 0, 'no raw 409 error banner is shown')
  assert.deepEqual(http400s, [], 'normal resync and unrelated team polls produce zero HTTP 400 responses')
  assert.deepEqual(consoleErrors, [], 'zero console errors during normal recovery')

  await launchModal.getByRole('button', { name: '取消', exact: true }).click()
  await launchModal.waitFor({ state: 'hidden' })
  emitForbidden = true
  await page.evaluate(() => { (window as any).__advanceFocusClock(61_000); window.dispatchEvent(new Event('focus')) })
  await page.getByRole('alert').filter({ hasText: '当前账号无权访问该内容或执行此操作' }).waitFor()
  assert.deepEqual(state.errors, [])
})

caseTest('revoked team member visiting an old project task deep link gets an explicit access-denied state without HTTP 400', { category: 'unit', reason: 'A removed member opening a stale workspace URL must see a clear revoked-access prompt with team switch and workbench actions instead of a blank selector or HTTP 400 calls.' }, async t => {
  const f = await browserFixture({ hostContribution: true }); t.after(() => f.close())
  const { page, state } = f
  state.live = true
  const badStatuses: Array<{ url: string; status: number }> = []
  page.on('response', response => {
    if (response.status() >= 400) badStatuses.push({ url: response.url(), status: response.status() })
  })
  await page.goto(`${f.url}/?experience=live#projects?team=revoked-team&project=revoked-project&tab=workspace&task=old-task&node=old-node`)
  await page.locator('[data-project-experience]').getByRole('alert').filter({ hasText: '无权访问该项目或已被移出团队' }).waitFor()
  assert.equal(await page.getByText('暂无项目', { exact: true }).count(), 0)
  assert.equal(state.calls.some(call => call.action === 'project.get' && call.projectId === 'revoked-project'), false)
  assert.deepEqual(badStatuses, [])
  await page.getByRole('button', { name: '切换到「协作团队」', exact: true }).click()
  await page.getByRole('heading', { name: '项目', exact: true }).waitFor()
  await page.getByRole('button', { name: /正式协作项目/ }).waitFor()
  assert.deepEqual(badStatuses, [])
  assert.deepEqual(state.errors, [])
})

caseTest('home team picker scales to 1000+ teams with bounded DOM pagination and workspace success notices do not shift or clip the task list column', {
  category: 'unit',
  reason: 'Real Chromium verifies scalable home team selection (paginated DOM for 1000+ teams, full-list search with page reset, bounded viewport height, no redundant prefix or misleading primary highlight) and non-layout-shifting toast feedback on task creation and progress recording.',
  timeout: 60_000,
}, async t => {
  const { mkdir } = await import('node:fs/promises')
  const f = await browserFixture({ hostContribution: true }); t.after(() => f.close())
  const { page, state } = f
  state.live = true
  await page.setViewportSize({ width: 1440, height: 1000 })

  const totalTeams = 1013
  state.teams = Array.from({ length: totalTeams }, (_, index) => {
    const n = String(index + 1).padStart(4, '0')
    return {
      ...state.teams[0],
      id: index === 0 ? 'team-one' : `team-${n}`,
      name: `协作团队 ${n}`,
      createdAt: new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
    }
  })
  await page.goto(`${f.url}/?experience=live#home?team=`)
  const picker = page.locator('[data-home-team-picker]')
  await picker.getByRole('heading', { name: '选择协作团队', exact: true }).waitFor()
  await picker.getByRole('button', { name: '创建或加入团队', exact: true }).waitFor()
  await picker.getByText(`${totalTeams} 个团队`, { exact: true }).waitFor()
  const list = picker.locator('[data-home-team-list]')
  await list.waitFor()
  const listBox = (await list.boundingBox())!
  assert.ok(listBox.height <= 560 && listBox.y + listBox.height <= 1000, `home team picker list must stay bounded in viewport, got y=${listBox.y} h=${listBox.height}`)
  assert.equal(await list.locator('button').count(), 24, '1013-team home picker must paginate rendered DOM buttons to page size 24')
  const firstBtnMeta = await list.locator('button').first().evaluate(el => ({
    text: el.textContent?.trim() ?? '',
    isPrimary: el.classList.contains('ant-btn-primary'),
  }))
  assert.equal(firstBtnMeta.text, '协作团队 1013', 'newest team appears first on page 1')
  assert.equal(firstBtnMeta.text.startsWith('进入 '), false, 'home team buttons must not repeat redundant "进入 " prefix')
  assert.equal(firstBtnMeta.isPrimary, false, 'unselected first team button must not carry misleading primary solid highlight')
  const pagination = picker.locator('[data-home-team-pagination]')
  await pagination.waitFor()
  if (process.env.ICODE_PKG4_SCREENSHOTS) {
    await mkdir(process.env.ICODE_PKG4_SCREENSHOTS, { recursive: true })
    await page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'home-team-picker-120-light.png'), animations: 'disabled' })
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
    await page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'home-team-picker-120-dark.png'), animations: 'disabled' })
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
  }
  await pagination.getByTitle('2').click()
  assert.equal(await list.locator('button').count(), 24, 'page 2 keeps rendered DOM bounded to 24 buttons')
  await assertLocatorText(list.locator('button').first(), '协作团队 0989', { trim: true, message: 'page 2 advances to next 24 teams' })
  const searchInput = picker.getByRole('textbox', { name: '搜索团队', exact: true })
  await searchInput.fill('协作团队 0088')
  assert.equal(await list.locator('button').count(), 1)
  await list.getByRole('button', { name: '协作团队 0088', exact: true }).waitFor()
  await picker.getByText(`1 / ${totalTeams} 个团队`, { exact: true }).waitFor()
  assert.equal(await pagination.count(), 0, 'pagination hides when filtered results fit on one page')
  await searchInput.fill('')
  assert.equal(await list.locator('button').count(), 24, 'clearing search resets to page 1 with 24 buttons')
  await assertLocatorText(list.locator('button').first(), '协作团队 1013', { trim: true, message: 'clearing search resets back to page 1' })
  await pagination.waitFor()

  const seeded = lifecycleTask('task-notice-check', '验证提示不推挤布局')
  state.taskViews = [seeded]
  await page.route('**/api/bundles/team-collaboration/call-bound', async route => {
    const command = route.request().postDataJSON() as Record<string, unknown>
    if (command.action === 'progress.append') {
      const scope = command.scope as { taskId: string; nodeId: string }
      const input = command.input as { content: string }
      const target = state.taskViews.find(item => item.task.taskId === scope.taskId)!
      target.task.revision++
      target.readSequence++
      state.calls.push(command)
      await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, subject: state.subject, access: 'member', state: 'committed', changeSequence: target.readSequence, data: { progress: { progressId: 'prog-1', taskId: scope.taskId, nodeId: scope.nodeId, roundId: target.nodes[0].round.roundId, content: input.content, authorId: state.subject, createdAt: '2026-11-26T00:00:00.000Z' } } } } })
      return
    }
    if (command.action === 'task.create') {
      const scope = command.scope as { projectId: string; taskId: string }
      const input = command.input as { title: string; goal: string; scope?: string; completionCriteria?: string; ownerId?: string }
      const created = lifecycleTask(scope.taskId, input.title, 'node-created')
      created.task.ownerId = input.ownerId ?? state.subject
      created.requirement.goal = input.goal
      created.requirement.scope = input.scope ?? ''
      created.requirement.completionCriteria = input.completionCriteria ?? ''
      state.taskViews.push(created)
      state.calls.push(command)
      await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, subject: state.subject, access: 'member', state: 'committed', changeSequence: 1, data: { task: created.task } } } })
      return
    }
    await route.fallback()
  })
  await page.goto(`${f.url}/?experience=live#projects?team=team-one&project=project-one&tab=workspace&task=task-notice-check`)
  const taskAside = page.locator('[data-project-experience] aside').first()
  await taskAside.getByText('验证提示不推挤布局', { exact: true }).waitFor()
  const projectFooter = taskAside.locator('> div').last()
  await projectFooter.waitFor()
  const beforeAside = (await taskAside.boundingBox())!
  const beforeFooter = (await projectFooter.boundingBox())!
  assert.ok(beforeFooter.y + beforeFooter.height <= 1001, `baseline task list footer fits in viewport (${beforeFooter.y + beforeFooter.height}px)`)

  await page.getByRole('button', { name: '记录进展', exact: true }).click()
  const progressDialog = page.getByRole('dialog', { name: '记录进展' })
  await progressDialog.getByRole('textbox').fill('同步记录一次工作进展')
  await progressDialog.getByRole('button', { name: '记录进展', exact: true }).click()
  await page.getByText('进展已记录', { exact: true }).waitFor()
  const afterProgressAside = (await taskAside.boundingBox())!
  const afterProgressFooter = (await projectFooter.boundingBox())!
  assert.ok(Math.abs(afterProgressAside.y - beforeAside.y) <= 1, `task list top must not shift downward on progress notice (before=${beforeAside.y}, after=${afterProgressAside.y})`)
  assert.ok(Math.abs(afterProgressFooter.y - beforeFooter.y) <= 1, `task list footer must not shift downward on progress notice (before=${beforeFooter.y}, after=${afterProgressFooter.y})`)
  assert.ok(afterProgressFooter.y + afterProgressFooter.height <= 1001, 'task list footer remains inside viewport')
  if (process.env.ICODE_PKG4_SCREENSHOTS) {
    await page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'workspace-notice-no-shift-light.png'), animations: 'disabled' })
  }

  await page.getByRole('button', { name: '创建工作区任务', exact: true }).click()
  const createDialog = page.getByRole('dialog', { name: '创建任务' })
  await createDialog.getByLabel('标题').fill('验证创建提示不推挤')
  await createDialog.getByLabel('目标').fill('核对任务列表列顶底不发生偏移')
  await createDialog.getByLabel('完成标准').fill('创建任务提示显示为浮层且列表列不偏移')
  await createDialog.getByRole('button', { name: '创建任务', exact: true }).click()
  await page.getByText('任务已创建', { exact: true }).waitFor()
  const afterCreateAside = (await taskAside.boundingBox())!
  const afterCreateFooter = (await projectFooter.boundingBox())!
  assert.ok(Math.abs(afterCreateAside.y - beforeAside.y) <= 1, `task list top must not shift downward on create notice (before=${beforeAside.y}, after=${afterCreateAside.y})`)
  assert.ok(afterCreateFooter.y + afterCreateFooter.height <= 1001, 'task list footer remains inside viewport after task creation')
  if (process.env.ICODE_PKG4_SCREENSHOTS) {
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
    await page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'workspace-notice-no-shift-dark.png'), animations: 'disabled' })
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
  }
  assert.deepEqual(state.errors, [])
})


caseTest('pending task entry selects its actual requested node while explicit historical node routes stay unchanged', {
  category: 'unit', reason: 'The production retained project UI receives a real pending node request from the controlled Owner API, routes its overview CTA to that node, and still respects an explicit completed-node deep link.', timeout: 30000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; state.live = true
  const task = lifecycleTask('pending-task', '核对真实待审节点', 'analysis'), core = lifecycleTask('pending-task', '', 'core')
  task.task.status = 'in-progress'; task.task.started = true
  task.nodes[0].title = task.flow.nodes[0].title = '任务分析'; task.nodes[0].round.state = 'completed'; task.nodes[0].round.decisionId = 'analysis-complete'
  core.nodes[0].title = core.flow.nodes[0].title = '核心实现'
  task.nodes.push(core.nodes[0]); task.flow.nodes.push(core.flow.nodes[0]); task.flow.edges = [{id:'analysis-core',from:'analysis',to:'core',kind:'dependency'}]
  task.summary = {activeRequiredNodeCount:2,completedRequiredNodeCount:1,notApplicableRequiredNodeCount:0,resultCount:0}
  state.taskViews = [task]
  state.personalWork['pending-task'] = { actions: [{ kind: 'confirm', nodeId: 'core', nodeTitle: '核心实现' }], waiting: 'none' }
  await page.route('**/api/bundles/team-collaboration/call-bound', async route => {
    const command = route.request().postDataJSON()
    if(command.action==='task.decision.get'){await route.fulfill({json:{result:{decision:{decisionId:'analysis-complete',nodeId:'analysis',roundId:task.nodes[0].round.roundId,kind:'node-complete',actorId:'business-owner',createdAt:'2026-11-29T00:00:00Z',body:{resultRefs:[],requirementRevision:1}}}}});return}
    if(command.action==='task.requests.list'){await route.fulfill({json:{result:{items:[{id:'request-core'}],hasMore:false}}});return}
    if(command.action==='task.request.get'){await route.fulfill({json:{result:{request:{requestId:'request-core',kind:'node-start',nodeId:'core',roundId:core.nodes[0].round.roundId,actorId:'member-two',status:'pending',body:{},createdAt:'2026-11-29T00:00:00Z'}}}});return}
    await route.continue()
  })
  const historical = '#projects?project=project-one&tab=workspace&task=pending-task&node=analysis'
  await page.goto(f.url+'/?experience=live'+historical)
  await page.locator('[data-workspace-node-title]',{hasText:'任务分析'}).waitFor()
  await page.getByRole('tab',{name:'项目概览',exact:true}).click()
  await page.getByRole('region',{name:'待我处理',exact:true}).getByRole('button',{name:/核对真实待审节点/}).click()
  await page.getByRole('button',{name:'任务更多操作',exact:true}).waitFor()
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('node'),'core')
  await page.locator('[data-workspace-node-title]',{hasText:'核心实现'}).waitFor()
  await page.evaluate(hash => (window as any).workspaceState.navigate(hash),historical)
  await page.locator('[data-workspace-node-title]',{hasText:'任务分析'}).waitFor()
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('node'),'analysis')
  assert.equal(state.calls.some(call=>typeof call.operationId==='string'),false)
  assert.deepEqual(state.errors,[])
})

caseTest('task cancellation collects its reason and reopening selects nodes while late contribution controls remain available', {
  category: 'unit', reason: 'Chromium drives the production lifecycle UI and bound controller, checks exact unchanged backend command contracts, cancelled progression boundaries, preserved completed-node history, explicit reopen nodes, closed action menus and member request-only behavior.', timeout: 45000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; state.live = true
  const task = lifecycleTask('lifecycle-task','明确取消与重开范围','analysis'), core = lifecycleTask('lifecycle-task','','core')
  task.task.status='in-progress';task.task.started=true;task.nodes[0].title=task.flow.nodes[0].title='任务分析';task.nodes[0].round.state='completed';task.nodes[0].round.decisionId='analysis-complete'
  core.nodes[0].title=core.flow.nodes[0].title='核心实现';task.nodes.push(core.nodes[0]);task.flow.nodes.push(core.flow.nodes[0]);task.flow.edges=[{id:'analysis-core',from:'analysis',to:'core',kind:'dependency'}]
  task.summary = {activeRequiredNodeCount:2,completedRequiredNodeCount:1,notApplicableRequiredNodeCount:0,resultCount:0}
  state.taskViews=[task];const writes:Array<Record<string,any>>=[]
  await page.route('**/api/bundles/team-collaboration/call-bound',async route=>{
    const command=route.request().postDataJSON()
    if(command.action==='task.requests.list'){await route.fulfill({json:{result:{items:core.nodes[0].round.roundNo===1?[{id:'pending-core'}]:[],hasMore:false}}});return}
    if(command.action==='task.request.get'){await route.fulfill({json:{result:{request:{requestId:'pending-core',kind:'node-start',nodeId:'core',roundId:core.nodes[0].round.roundId,actorId:'member-two',status:'pending',body:{},createdAt:'2026-11-29T00:00:00Z'}}}});return}
    if(command.action==='task.changes.list'){await route.fulfill({json:{result:{contractVersion:1,subject:state.subject,access:'member',changes:[],readSequence:task.readSequence,nextCursor:'current',hasMore:false}}});return}
    if(command.action==='task.decision.get'){await route.fulfill({json:{result:{decision:{decisionId:'analysis-complete',nodeId:'analysis',roundId:task.nodes[0].round.roundId,kind:'node-complete',actorId:'business-owner',createdAt:'2026-11-29T00:00:00Z',body:{resultRefs:[],requirementRevision:1}}}}});return}
    if(['task.cancel','task.reopen','task.action.request'].includes(command.action)){
      writes.push(command)
      if(command.action==='task.cancel'){task.task.status='cancelled';task.task.revision++;task.readSequence++}
      if(command.action==='task.reopen'){task.task.status='in-progress';task.task.revision++;task.task.cycle++;task.readSequence++;for(const id of command.input.nodeIds){const node=task.nodes.find(node=>node.nodeId===id)!;node.round={...node.round,roundId:'reopened-'+id,roundNo:node.round.roundNo+1,cycle:task.task.cycle,state:'pending'}}}
      await route.fulfill({json:{result:{contractVersion:1,state:'committed',operationId:command.operationId}}});return
    }
    await route.continue()
  })
  const url=f.url+'/?experience=live#projects?project=project-one&tab=workspace&task=lifecycle-task&node=core'
  await page.goto(url);await page.getByRole('button',{name:'任务更多操作',exact:true}).click();await page.getByRole('menuitem',{name:'取消任务',exact:true}).click()
  const cancel=page.getByRole('dialog',{name:'取消任务',exact:true});await cancel.waitFor()
  await page.getByRole('menu').waitFor({state:'hidden'})
  assert.equal(await page.getByRole('menu').count(),0,'selecting a lifecycle action closes its original menu')
  assert.equal(writes.length,0,'opening the reason form must not cancel immediately')
  assert.equal(await cancel.getByRole('button',{name:'取消任务',exact:true}).isDisabled(),true);assert.equal(writes.length,0)
  await cancel.getByLabel('取消原因',{exact:true}).fill('本期不再推进，保留已有交付与迟到记录')
  await cancel.getByRole('button',{name:'取消任务',exact:true}).click();await cancel.waitFor({state:'hidden'})
  assert.equal(writes[0].action,'task.cancel');assert.equal(writes[0].input.reason,'本期不再推进，保留已有交付与迟到记录')
  assert.equal(await page.getByLabel('节点状态：已取消', { exact: true }).count(), 1)
  await page.getByRole('button',{name:'任务更多操作',exact:true}).click()
  assert.equal(await page.getByRole('menuitem',{name:'修改任务要求',exact:true}).getAttribute('aria-disabled'),'true')
  await page.keyboard.press('Escape')
  assert.equal(await page.getByRole('button',{name:'分配核心实现负责人',exact:true}).count(),0)
  assert.equal(await page.getByRole('button',{name:'变更核心实现状态',exact:true}).count(),0)
  assert.equal(await page.getByRole('button',{name:'确认状态',exact:true}).isDisabled(),true)
  assert.equal(await page.getByRole('button',{name:/^退\s*回$/,exact:true}).isEnabled(),true,'authorized rejection remains available after cancellation')
  assert.equal(await page.getByRole('button',{name:'记录进展',exact:true}).isEnabled(),true)
  assert.equal(await page.getByRole('button',{name:'提交成果',exact:true}).isEnabled(),true)
  await page.getByRole('tab',{name:'详情',exact:true}).click();assert.equal(await page.getByRole('button',{name:'添加材料',exact:true}).isEnabled(),true)
  await page.getByRole('button',{name:'任务更多操作',exact:true}).click()
  await page.getByRole('menuitem',{name:'调整任务流程',exact:true}).click()
  await page.getByRole('button',{name:'返回任务工作区',exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'添加节点',exact:true}).count(),0)
  await page.getByRole('button',{name:'返回任务工作区',exact:true}).click()
  await page.getByRole('button',{name:'任务更多操作',exact:true}).click();await page.getByRole('menuitem',{name:'重开任务',exact:true}).click()
  const reopen=page.getByRole('dialog',{name:'重开任务',exact:true});await reopen.waitFor()
  await reopen.getByLabel('重开原因',{exact:true}).fill('继续核心实现，保留任务分析结论')
  assert.equal(await reopen.getByRole('button',{name:'重开任务',exact:true}).isDisabled(),true)
  const reopenDropdown1 = await openAntdSelectDropdown(page, reopen.getByRole('combobox',{name:'继续节点',exact:true}));await reopenDropdown1.getByText('核心实现',{exact:true}).click();await reopen.getByLabel('重开原因',{exact:true}).click()
  await reopen.getByRole('button',{name:'重开任务',exact:true}).click();await reopen.waitFor({state:'hidden'})
  assert.equal(writes[1].action,'task.reopen');assert.equal(writes[1].input.reason,'继续核心实现，保留任务分析结论');assert.deepEqual(writes[1].input.nodeIds,['core'])
  assert.equal(task.nodes[0].round.state,'completed');assert.equal(task.nodes[0].round.roundId,'round-lifecycle-task')
  task.task.status='cancelled';task.task.revision++;state.subject='member-two';await page.reload()
  await page.getByRole('button',{name:'任务更多操作',exact:true}).click();await page.getByRole('menuitem',{name:'重开任务',exact:true}).click()
  await reopen.getByLabel('重开原因',{exact:true}).fill('申请继续核心实现')
  const reopenDropdown2 = await openAntdSelectDropdown(page, reopen.getByRole('combobox',{name:'继续节点',exact:true}));await reopenDropdown2.getByText('核心实现',{exact:true}).click();await reopen.getByLabel('重开原因',{exact:true}).click()
  await reopen.getByRole('button',{name:'申请重开任务',exact:true}).click();await reopen.waitFor({state:'hidden'})
  assert.equal(writes[2].action,'task.action.request');assert.equal(writes[2].input.kind,'reopen');assert.deepEqual(writes[2].input.nodeIds,['core']);assert.equal(task.task.status,'cancelled','a member request alone cannot reopen the task')
  assert.deepEqual(state.errors,[])
})

caseTest('stopped public tasks retain readonly access to the complete requirements without a write command', {
  category: 'unit', reason: 'The production workspace opens the existing requirements form for both cancelled and completed public tasks; exact requirement bodies stay readable, all editing and submit controls remain disabled and no business write is sent.', timeout: 30000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; page.setDefaultTimeout(6000)
  state.live = true; state.public = true; state.subject = 'public-reader'
  const task = lifecycleTask('public-stopped-task', '公开历史任务要求')
  task.requirement = { ...task.requirement, goal: '保留完整历史目标正文', scope: '保留原始业务范围', completionCriteria: '保留全部完成标准' }
  task.task.started = true; state.taskViews = [task]
  await page.route('**/api/bundles/team-collaboration/call-bound', async route => {
    const command = route.request().postDataJSON()
    if (command.action === 'task.decision.get') {
      await route.fulfill({ json: { result: { decision: { decisionId: 'public-complete', nodeId: 'node', roundId: task.nodes[0].round.roundId, kind: 'node-complete', actorId: 'business-owner', createdAt: '2026-11-29T00:00:00Z', body: { resultRefs: [], requirementRevision: 1 } } } } }); return
    }
    await route.continue()
  })
  for (const status of ['cancelled', 'completed'] as const) {
    task.task.status = status
    if (status === 'completed') { task.nodes[0].round.state = 'completed'; task.nodes[0].round.decisionId = 'public-complete'; task.summary!.completedRequiredNodeCount = 1 }
    await page.goto(f.url + '/?experience=live#projects?project=project-one&tab=workspace&task=public-stopped-task&node=node')
    await page.getByRole('tab', { name: '详情', exact: true }).click()
    await page.getByRole('button', { name: '查看要求', exact: true }).click()
    const requirements = page.getByRole('dialog', { name: '任务要求', exact: true }); await requirements.waitFor()
    for (const [label, value] of [['目标', task.requirement.goal], ['范围', task.requirement.scope], ['完成标准', task.requirement.completionCriteria]]) {
      const field = requirements.getByRole('textbox', { name: label, exact: true })
      assert.equal(await field.inputValue(), value); assert.equal(await field.isDisabled(), true)
    }
    assert.equal(await requirements.getByRole('button', { name: '提交变更提案', exact: true }).isDisabled(), true)
    await requirements.getByRole('button', { name: '保留草稿', exact: true }).click(); await requirements.waitFor({ state: 'hidden' })
  }
  assert.equal(state.calls.some(call => typeof call.operationId === 'string'), false, 'viewing public historical requirements cannot submit a business write')
  assert.deepEqual(state.errors, [])
})

caseTest('the real project overview exposes authorized project metadata and safe repository entries without granting public writes', {
  category: 'unit', reason: 'The production bundled provider chain and live ProjectExperience render the actual authorized project read, including multi-repository URLs; member/public scope, unknown Owner identity and unsafe remote values are checked without new RPCs, configuration or native execution.', timeout: 45000,
}, async t => {
  const f = await browserFixture(); t.after(() => f.close()); const { page, state } = f; state.live = true
  const repositories = [
    { repositoryId: 'web-one', identity: 'code.example/owner/one', remoteUrl: 'https://code.example/owner/one.git' },
    { repositoryId: 'web-two', identity: 'code.example/owner/two', remoteUrl: 'http://code.example/owner/two.git' },
    { repositoryId: 'ssh', identity: 'code.example/owner/ssh', remoteUrl: 'ssh://git@code.example/owner/ssh.git' },
    { repositoryId: 'scp', identity: 'code.example/owner/scp', remoteUrl: 'git@code.example:owner/scp.git' },
    { repositoryId: 'credentials', identity: 'code.example/owner/credentials', remoteUrl: 'https://private-user:private-secret@code.example/owner/credentials.git' },
    { repositoryId: 'invalid', identity: 'code.example/owner/invalid', remoteUrl: 'javascript:private-invalid-value' },
  ]
  let description = ''
  await page.route(/\/api\/bundles\/(project-management|project-blueprint)\/call-bound$/, async route => {
    const command = route.request().postDataJSON()
    if (!['project.get', 'project.list'].includes(command.action)) { await route.continue(); return }
    const response = await route.fetch(), body = await response.json()
    const views = command.action === 'project.get' ? [body.result] : body.result.projects
    for (const view of views) view.project = { ...view.project, description, repositories }
    await route.fulfill({ response, json: body })
  })
  for (const scenario of ['owner', 'member', 'public'] as const) {
    state.public = scenario === 'public'; state.subject = scenario === 'owner' ? 'business-owner' : 'member-two'
    state.projectVisibility = scenario === 'owner' ? 'team' : 'public'; state.teams = scenario === 'public' ? [] : [{ id: 'team-one', name: '协作团队', ownerUserId: 'team-owner', ownerUsername: '团队创建者', createdAt: '2026-11-04T00:00:00.000Z', memberCount: 2, myRole: 'member' }]
    description = scenario + ' 的已授权项目说明，保留当前读取的完整正文。'
    state.calls.length = 0
    await page.goto(f.url + '/?experience=live&overviewScenario=' + scenario + '#projects?project=project-one&tab=overview')
    await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
    await page.evaluate(mode => { document.documentElement.dataset.theme = mode }, scenario === 'member' ? 'dark' : 'light')
    const image = join(shots, `project-overview-${scenario}.png`); await page.screenshot({ path: image })
    console.log('[PROJECT_OVERVIEW_MEASUREMENT] ' + JSON.stringify({ scenario, image }))
    const summary = page.getByRole('region', { name: '项目基本情况', exact: true }); await summary.waitFor()
    await summary.getByRole('heading', { name: '正式协作项目', exact: true }).waitFor()
    assert.equal(await summary.getByText(description, { exact: true }).count(), 1)
    assert.equal(await summary.getByText(scenario === 'owner' ? '团队成员' : '公开可读', { exact: true }).count(), 1)
    assert.equal(await summary.getByText(scenario === 'public' ? 'business-owner' : '业务负责人', { exact: true }).count(), 1, 'unknown public Owner name must stay the actual Owner ID, not an invented person')
    assert.equal(await summary.getByText(scenario === 'public' ? 'team-one' : '协作团队', { exact: true }).count(), 1)
    assert.deepEqual(await summary.getByRole('link').evaluateAll(links => links.map(link => ({ href: link.getAttribute('href'), target: link.getAttribute('target'), rel: link.getAttribute('rel') }))), repositories.slice(0, 1).map(repo => ({ href: repo.remoteUrl, target: '_blank', rel: 'noopener noreferrer' })))
    assert.equal(await summary.getByText(repositories[0].identity, { exact: true }).count(), 1)
    const repoToggle = summary.getByRole('button', { name: '查看全部 6 个仓库', exact: true })
    await repoToggle.waitFor()
    await repoToggle.click()
    const repoPopover = page.getByRole('region', { name: '项目仓库列表', exact: true })
    await repoPopover.getByText('主仓', { exact: true }).waitFor()
    for (const repo of repositories) {
      await repoPopover.getByText(repo.identity, { exact: true }).waitFor()
      assert.equal(await repoPopover.getByText(repo.identity, { exact: true }).count(), 1)
    }
    assert.deepEqual(await repoPopover.getByRole('link').evaluateAll(links => links.map(link => ({ href: link.getAttribute('href'), target: link.getAttribute('target'), rel: link.getAttribute('rel') }))), repositories.slice(0, 2).map(repo => ({ href: repo.remoteUrl, target: '_blank', rel: 'noopener noreferrer' })))
    const combinedMarkup = (await summary.evaluate(element => element.outerHTML)) + (await repoPopover.evaluate(element => element.outerHTML))
    for (const secret of ['private-user', 'private-secret', 'private-invalid-value', 'git@']) assert.equal(combinedMarkup.includes(secret), false, 'non-web or credential-bearing remotes cannot leak through text/title/href')
    await repoToggle.click()
    await repoPopover.waitFor({ state: 'hidden' })
    assert.equal(await summary.getByRole('button', { name: '定制概览', exact: true }).count(), scenario === 'owner' ? 1 : 0, 'only project Owner sees overview customization action')
    if (scenario === 'public') {
      assert.equal(await page.getByRole('button', { name: '创建任务', exact: true }).isDisabled(), true)
      assert.equal(await page.getByRole('heading', { name: '待我处理', exact: true }).count(), 0, 'public visitors do not render member-only personal work card')
      assert.equal(state.calls.some(call => ['binding.list', 'binding.resolve', 'members', 'icode.entry.recent', 'project-session.list'].includes(String(call.action)) || (call.action === 'task.list' && Boolean((call.input as { includePersonalWork?: boolean } | undefined)?.includePersonalWork))), false, 'public summary cannot load private directories, roster, personal work or session context')
    }
    assert.equal(state.calls.some(call => typeof call.operationId === 'string' || ['ui.submit', 'project.update'].includes(String(call.action))), false)
  }
  assert.deepEqual(state.errors, [])
})

caseTest('project settings distinguishes remote directory copy in remote endpoint view while preserving local copy', {
  category: 'unit',
  reason: 'Verifies P2: when mounted with UiPageContext.remoteEndpoint, project settings labels the directory binding section, field, placeholder, and save button as remote directory instead of local directory, and persists the remote Linux path cleanly.',
  timeout: 45_000,
}, async t => {
  const fixture = await browserFixture()
  t.after(() => fixture.close())
  const { state, page, url } = fixture
  state.hasBinding = false
  state.selectedBinding = null
  state.bindingRoot = ''

  await page.goto(`${url}/?remoteEndpointId=e2e-ssh-box&remoteEndpointName=${encodeURIComponent('研发容器')}#projects?project=project-one&tab=settings`)
  await page.getByRole('heading', { name: '远端目录（研发容器）', exact: true }).waitFor()
  assert.equal(await page.getByRole('heading', { name: '我的本机目录', exact: true }).count(), 0)
  await page.getByText('研发容器 项目根目录', { exact: true }).waitFor()
  const remoteInput = page.getByRole('textbox', { name: '远端项目根目录', exact: true })
  await remoteInput.waitFor()
  assert.equal(await remoteInput.getAttribute('placeholder'), '远端绝对路径，例如 /home/dev/project')
  await remoteInput.fill('/home/dev/demo-repo')
  await page.getByRole('button', { name: '保存并使用远端目录', exact: true }).click()
  await page.getByText('远端目录已保存并生效。', { exact: true }).waitFor()
  assert.equal(state.bindingRoot, '/home/dev/demo-repo')

  await page.goto(`${url}/#projects?project=project-one&tab=settings`)
  await page.getByRole('heading', { name: '我的本机目录', exact: true }).waitFor()
  await page.getByRole('textbox', { name: '本机项目根目录', exact: true }).waitFor()
  await page.getByRole('textbox', { name: '本机项目根目录', exact: true }).fill('/device/second')
  await page.getByRole('button', { name: '保存并使用本机目录', exact: true }).click()
  await page.getByText('本机目录已保存并生效。', { exact: true }).waitFor()
  assert.equal(state.bindingRoot, '/device/second')
  assert.deepEqual(state.errors, [])
})

caseTest('redesigned project overview supports multi-repo search popover, task drill-down filters, cross-plugin cards and Owner customization', {
  category: 'unit',
  reason: 'Exercises the full P1+P2 Project Overview cockpit in Chromium: blueprint-matched primary repo with 12-repo search popover, task distribution drill-down into Tasks tab, cross-plugin domains/quality/environments regions and auto-hide defaults, plus Owner card toggle/reorder/reset persistence.',
  timeout: 60_000,
}, async t => {
  const f = await browserFixture({ overviewRegions: true })
  t.after(() => f.close())
  const { page, state } = f
  page.setDefaultTimeout(8000)
  state.live = true

  const repos = Array.from({ length: 12 }, (_, idx) => ({
    repositoryId: `repo-${idx + 1}`,
    ...(idx === 0 ? { mainBranch: 'release', defaultBranch: 'dev' } : {}),
    identity: `code.example/team/service-${String(idx + 1).padStart(2, '0')}`,
    remoteUrl: `https://code.example/team/service-${String(idx + 1).padStart(2, '0')}.git`,
  }))
  await page.route(/\/api\/bundles\/(project-management|project-blueprint)\/call-bound$/, async route => {
    const cmd = route.request().postDataJSON()
    if (!['project.get', 'project.list'].includes(cmd.action)) { await route.continue(); return }
    const response = await route.fetch(), body = await response.json()
    const views = cmd.action === 'project.get' ? [body.result] : body.result.projects
    for (const v of views) v.project = { ...v.project, repositories: repos }
    await route.fulfill({ response, json: body })
  })

  state.projectBlueprint = {
    schemaVersion: 2,
    projectName: '正式协作项目',
    repository: 'code.example/team/service-05',
    summary: '多仓协同平台',
    layers: [{ key: 'business', title: '业务层', placement: 'band' }],
    domains: [
      { key: 'area-order', layerKey: 'business', title: '订单交易域', summary: '交易核心链路' },
      { key: 'area-billing', layerKey: 'business', title: '计费结算域', summary: '账单与对账' },
    ],
    flows: [
      {
        key: 'main-flow',
        title: '核心业务闭环',
        steps: [
          { key: 'step-order', title: '下单受理', summary: '订单受理', domainKeys: ['area-order'] },
          { key: 'step-settle', title: '对账结算', summary: '资金结算', domainKeys: ['area-billing'] },
        ],
      },
    ],
    relations: [],
  }
  state.domainOverview = {
    contractVersion: 1,
    subject: 'business-owner',
    projectId: 'project-one',
    domains: [
      {
        domainKey: 'area-order',
        title: '订单交易域',
        layer: 'business',
        ownerIds: ['business-owner'],
        goals: [{ goalId: 'g1', title: '支付超时成功率达到 99.9%', status: 'active' }],
        latestProgress: { summary: '已完成幂等重试改造', blockers: ['下游通道限流待确认'], updatedAt: new Date().toISOString() },
        recentActivityCount: 4,
      },
      {
        domainKey: 'area-billing',
        title: '计费结算域',
        layer: 'business',
        ownerIds: ['member-two'],
        goals: [{ goalId: 'g2', title: '日终对账零差错', status: 'active' }],
        latestProgress: { summary: '对账任务稳定运行', blockers: [], updatedAt: new Date().toISOString() },
        recentActivityCount: 2,
      },
    ],
  }
  state.qualityOverview = {
    projectId: 'project-one',
    catalogs: [{ id: 'cat-1', name: '核心验收集', caseCount: 24 }],
    recent: [
      {
        runId: 'run-1',
        catalogId: 'cat-1',
        target: { kind: 'suite', label: '核心回归门禁' },
        outcome: 'passed',
        summary: { passed: 24, failed: 0, skipped: 0, total: 24 },
        finishedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
      },
    ],
    cases: { total: 24, linked: 20, unlinked: 4 },
  }
  state.qualityReadiness = [
    {
      snapshotId: 'snap-1',
      projectId: 'project-one',
      targetVersion: 'v2.1.0',
      fromCommit: 'a'.repeat(40),
      toCommit: 'b'.repeat(40),
      caseFreshness: [
        { caseId: 'UC-01', title: '核心回归', status: 'fresh_pass', runner: 'linux' },
        { caseId: 'UC-02', title: '权限边界', status: 'fresh_pass', runner: 'linux' },
      ],
      rerunCommands: { standalone: [] },
      createdAt: new Date(Date.now() - 15 * 60_000).toISOString(),
    },
  ]
  state.environments = [
    {
      environment: {
        envId: 'env-staging',
        projectId: 'project-one',
        typeId: 'type-delivery',
        category: 'delivery',
        tier: 'test',
        name: '预发联调环境',
        slug: 'staging',
        endpoints: [],
        window: { state: 'open', label: '发版窗口' },
        revision: 1,
      },
      bindingCount: 2,
      latestObservation: { status: 'healthy', source: 'probe', observedAt: new Date().toISOString() },
    },
    {
      environment: {
        envId: 'env-feature',
        projectId: 'project-one',
        typeId: 'type-ephemeral',
        category: 'ephemeral',
        tier: 'custom',
        name: '特性验证沙箱',
        slug: 'feature-box',
        endpoints: [],
        expiresAt: new Date(Date.now() + 5 * 3600_000).toISOString(),
        revision: 1,
      },
      bindingCount: 1,
      latestObservation: { status: 'degraded', source: 'probe', observedAt: new Date().toISOString() },
    },
  ]

  const overdueTask = lifecycleTask('t-overdue', '修复支付超时重试')
  overdueTask.task.status = 'in-progress'
  overdueTask.task.deliveryDate = '2020-01-01'
  overdueTask.task.primaryDomain = 'area-order'
  const unassignedTask = lifecycleTask('t-unassigned', '补齐结算监控指标')
  unassignedTask.task.status = 'not-started'
  unassignedTask.task.ownerId = ''
  unassignedTask.task.primaryDomain = 'area-billing'
  const doneTask = lifecycleTask('t-done', '归档历史对账脚本')
  doneTask.task.status = 'completed'
  state.taskViews = [overdueTask, unassignedTask, doneTask]
  state.personalWork['t-overdue'] = { actions: [{ kind: 'review', nodeId: 'node', nodeTitle: '方案评审' }], waiting: 'none' }

  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=overview`)
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await page.getByRole('heading', { name: '业务域进展', exact: true }).waitFor()
  await page.getByRole('heading', { name: '质量门禁', exact: true }).waitFor()
  await page.getByRole('heading', { name: '项目环境', exact: true }).waitFor()

  const header = page.getByRole('region', { name: '项目基本情况', exact: true })
  await header.getByText('code.example/team/service-05', { exact: true }).waitFor()
  const repoToggle12 = header.getByRole('button', { name: '查看全部 12 个仓库', exact: true })
  await repoToggle12.click()
  const popover = page.getByRole('region', { name: '项目仓库列表', exact: true })
  await popover.getByText('主仓', { exact: true }).waitFor()
  const searchInput = popover.getByRole('textbox', { name: '搜索项目仓库', exact: true })
  await searchInput.fill('service-11')
  await popover.getByText('code.example/team/service-11', { exact: true }).waitFor()
  assert.equal(await popover.getByText('code.example/team/service-02', { exact: true }).count(), 0)
  await repoToggle12.click()
  await popover.waitFor({ state: 'hidden' })

  await page.screenshot({ path: join(shots, 'overview-redesign-light.png'), fullPage: true })
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
  await page.screenshot({ path: join(shots, 'overview-redesign-dark.png'), fullPage: true })
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })

  const taskSummary = page.getByRole('region', { name: '任务分布', exact: true })
  await taskSummary.getByRole('button', { name: /逾期\s*1/ }).click()
  const tasksPanel = page.locator('[data-task-management-panel]')
  await tasksPanel.waitFor()
  await tasksPanel.getByText('修复支付超时重试', { exact: true }).waitFor()
  assert.equal(await tasksPanel.locator('[data-column-filter-active="true"]').count() > 0, true, 'overdue drill-down activates column filter')
  await page.getByRole('tab', { name: '项目概览', exact: true }).click()
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await page.getByRole('tab', { name: '任务管理', exact: true }).click()
  await tasksPanel.waitFor()
  assert.equal(await tasksPanel.locator('[data-column-filter-active="true"]').count(), 0, 'normal top-tab navigation must not re-apply consumed overview taskFilterRequest')

  await page.getByRole('tab', { name: '项目概览', exact: true }).click()
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await header.getByRole('button', { name: '定制概览', exact: true }).click()
  const drawer = page.getByRole('dialog', { name: '定制项目概览', exact: true })
  await drawer.waitFor()
  await drawer.getByRole('switch', { name: '显示 项目环境' }).click()
  await drawer.getByRole('button', { name: '上移 质量门禁' }).click()
  await drawer.getByRole('button', { name: /^保\s*存$/ }).click()
  await drawer.waitFor({ state: 'hidden' })
  assert.ok(state.projectOverviewConfig, 'project.update must persist overviewConfig')
  assert.deepEqual(state.projectRepositories, repos)
  const guideCard = page.getByRole('region', { name: 'AI 指南', exact: true })
  await guideCard.getByText('项目根目录暂无 AGENTS.md 或 Skill', { exact: true }).waitFor()
  await assertLocatorCount(page.getByRole('region', { name: '项目环境', exact: true }), 0)
  await assertLocatorCount(page.getByRole('heading', { name: '项目环境', exact: true }), 0)

  await header.getByRole('button', { name: '定制概览', exact: true }).click()
  await drawer.waitFor()
  await drawer.getByRole('button', { name: '恢复默认', exact: true }).click()
  await drawer.waitFor({ state: 'hidden' })
  await page.getByRole('heading', { name: '项目环境', exact: true }).waitFor()

  await assertLocatorCount(guideCard, 0)

  await page.goto(`${f.url}/?experience=live&emptyCaps=1#projects?project=project-one&tab=overview`)
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('[aria-label="质量门禁"]') && !document.querySelector('[aria-label="项目环境"]'))
  assert.equal(await page.getByRole('heading', { name: '质量门禁', exact: true }).count(), 0)
  assert.equal(await page.getByRole('heading', { name: '项目环境', exact: true }).count(), 0)

  state.projectBlueprint = null
  state.failProjectUpdate = true
  await page.goto(`${f.url}/?experience=live&checklistFail=1#projects?project=project-one&tab=overview`)
  const checklist = page.getByRole('region', { name: '启动清单', exact: true })
  await checklist.waitFor()
  await checklist.getByRole('button', { name: '收起', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: '项目修订已过期，请刷新后重试' }).waitFor()
  state.failProjectUpdate = false

  await page.goto('about:blank')
  state.subject = 'member-two'
  state.memberCapabilities = ['testcase.use', 'task.use']
  state.projectOverviewConfig = {
    cards: [
      { id: 'my-work', enabled: true },
      { id: 'task-summary', enabled: true },
      { id: 'environments', enabled: true },
      { id: 'quality', enabled: true },
    ],
  }
  state.calls.length = 0
  await page.goto(`${f.url}/?experience=live&noEnvCap=1#projects?project=project-one&tab=overview`)
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await page.getByRole('region', { name: '质量门禁', exact: true }).waitFor()
  assert.equal(state.calls.some(call => call.action === 'env.list'), false, 'member without env.use must not issue doomed 403 env.list read')
  assert.equal(
    state.calls.some(call => call.action === 'task.list' && (call.input as { includePersonalWork?: boolean; view?: string } | undefined)?.includePersonalWork === true && (call.input as { view?: string } | undefined)?.view === 'active'),
    true,
    'OverviewMyWorkCard must filter active tasks via view=active so closed tasks cannot crowd out pending work',
  )
  assert.equal(await page.getByRole('heading', { name: '项目环境', exact: true }).count(), 0)
  const visibleGridChildren = await page.locator('.project-overview-grid > div').evaluateAll(nodes =>
    nodes.filter(node => getComputedStyle(node).display !== 'none').length,
  )
  assert.equal(visibleGridChildren, 3, 'forbidden environments card must collapse its grid wrapper instead of leaving a blank cell')
  assert.equal(await page.getByRole('alert').count(), 0)
  assert.deepEqual(state.errors, [])
})

caseTest('project, task and session context menus act on the right-clicked object without changing selection', {
  category: 'unit', reason: 'Mounts the host menu separately from live plugin bundles and checks project navigation and row identity.',
}, async t => {
  const f = await browserFixture({ domainSessions: [
    { sessionId: 'index-only', title: '索引会话', authorId: 'member-two', sourceKind: 'domain-indexed', meaningful: true },
    { sessionId: 'shared', title: '共享快照会话', authorId: 'member-two', projectSessionId: 'cloud-session', snapshotState: 'synced' },
  ] })
  t.after(() => f.close())
  const { page, state } = f
  state.live = true
  state.taskViews = [lifecycleTask('first', '第一条任务'), lifecycleTask('second', '第二条任务')]
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: f.url })
  await page.goto(f.url + '/?experience=live#projects?team=team-one')
  const host = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import { App } from 'antd'
    import { ContextMenuHost } from './framework/client/ui/src/components/context-menu.tsx'
    createRoot(document.body.appendChild(document.createElement('div'))).render(<App><ContextMenuHost /></App>)
  ` }, bundle: true, write: false, platform: 'browser' })
  await page.addScriptTag({ content: host.outputFiles[0].text })
  await page.locator('.ant-card').filter({ hasText: '正式协作项目' }).first().click({ button: 'right' })
  const menu = page.getByRole('menu', { name: '快捷操作' })
  await assertLocatorCount(menu.getByText('复制项目名称'), 0)
  await menu.getByText('任务管理').click()
  const target = page.locator('[data-task-management-panel] tr').filter({ hasText: '第二条任务' })
  await target.click({ button: 'right' })
  await menu.getByText('查看任务详情').waitFor()
  await assertLocatorCount(menu.getByText(/复制标题|复制任务 ID|复制任务描述/), 0)
  await page.keyboard.press('Escape')
  const floating = page.locator('[data-text-copy]')
  await target.getByText('第二条任务', { exact: true }).hover()
  await floating.getByRole('button', { name: '复制标题' }).click()
  await page.waitForFunction(async () => (await navigator.clipboard.readText()) === '第二条任务')
  await target.getByText('second', { exact: true }).hover()
  await floating.getByRole('button', { name: '复制任务 ID' }).click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'second')
  assert.match(page.url(), /tab=tasks/)
  await target.click({ button: 'right' })
  await menu.getByRole('menuitem').getByText('查看任务详情', { exact: true }).click()
  await page.waitForFunction(() => location.hash.includes('task=second'))
  await page.getByRole('tab', { name: 'Agent 会话', exact: true }).click()
  await page.locator('tr[data-row-key="index-only"]').click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '继续会话' }).waitFor()
  await menu.getByText('关联到任务').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('tr[data-row-key="cloud-session"]').click({ button: 'right' })
  await menu.getByText('关联到任务').waitFor()
  await menu.getByText('复制会话链接').click()
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).includes('session=cloud-session'))
  await page.evaluate(() => { location.hash = '#projects?project=project-one&tab=sessions&session=cloud-session' })
  const dialogue = page.getByText('项目会话历史问答', { exact: true })
  await dialogue.hover()
  await floating.getByRole('button', { name: '复制消息' }).click()
  await page.waitForFunction(async () => (await navigator.clipboard.readText()) === '项目会话历史问答')
  assert.equal(state.calls.some(call => call.action === 'project-session.read'), false)
  await page.getByRole('button', {name:'更多会话操作',exact:true}).click()
  await page.getByRole('menuitem', {name:'查看原生记录',exact:true}).click()
  const message = page.getByText('项目会话完整历史', { exact: true })
  await message.hover()
  assert.ok(state.calls.some(call => call.action === 'project-session.read' && call.sessionId === 'cloud-session' && call.snapshotId === 'fixed-cloud'))
  await floating.getByRole('button', { name: '复制消息' }).click()
  await page.waitForFunction(async () => (await navigator.clipboard.readText()) === '项目会话完整历史')
  await message.hover()
  await floating.getByRole('button', { name: '复制完整会话' }).click()
  await page.waitForFunction(async () => (await navigator.clipboard.readText()) === 'user\n项目会话完整历史')
  assert.deepEqual(state.errors, [])
})

caseTest('project AI guide opens member-only rules and browses skill resources on demand in the shared preview', {
  category: 'unit',
  reason: 'Checks actual project navigation and a mounted overview region in Chromium with controlled directory responses.',
  timeout: 60_000,
}, async t => {
  const f = await browserFixture({ overviewRegions: true })
  t.after(() => f.close())
  const { state, page } = f
  state.live = true
  page.setDefaultTimeout(6500)
  const header = '---\r\nname: verify\r\ndescription: 测试验收\r\n---\r\n'
  const files = {
    'AGENTS.md': '# 项目开发约定\n\n提交前完成**检查**。\n\n<img src="bad" />',
    '.agents/skills/verify/SKILL.md': header + [
      '# 测试验收', '', '- **运行测试**，执行 `npm test`', '',
      '## 验收结果', '', '| 项目 | 状态 |', '| --- | --- |', '| 接口 | 已通过 |', '',
      '~~~sh', 'npm run typecheck', '~~~', '',
      '![远程图](https://outside.invalid/img) [不安全链接](javascript:alert(1))', '',
      '<script>throw Error("unexpected")</script>',
    ].join('\n'),
    '.agents/skills/migrate/SKILL.md': '# 数据迁移',
  }
  const skills = [
    { name: 'verify', title: '测试验收', description: '交付前执行回归测试，与其他团队协作完成部署', example: '执行变更回归', path: '.agents/skills/verify/SKILL.md' },
    { name: 'migrate', title: '数据迁移', description: '部署前确认迁移步骤', path: '.agents/skills/migrate/SKILL.md' },
  ]
  const resources = [
    { path: 'references/usage.md', id: 'a'.repeat(64), text: '# 操作手册' },
    { path: 'scripts/nested/check.mjs', id: 'b'.repeat(64), text: 'const check = () => "已执行"' },
    { path: 'assets/example.bin', id: 'c'.repeat(64), text: 'opaque' },
    { path: 'assets/example.png', id: 'd'.repeat(64), text: '' },
    { path: 'templates/report.html', id: 'e'.repeat(64), text: '<h1>报告模板</h1><script>document.body.remove()</script>' },
  ]
  let missingRules = false
  const calls: Array<{ projectId: string; path?: keyof typeof files; fileId?: string; expectedIdentity: { subject: string } }> = []
  await page.route(/\/api\/bundles\/(project-management|project-blueprint)\/call-bound$/, async route => {
    const cmd = route.request().postDataJSON()
    if (cmd.action !== 'ai-guide.read') return route.continue()
    calls.push(cmd)
    if (missingRules && cmd.path === 'AGENTS.md') {
      return route.fulfill({ status: 404, json: { error: '项目规范已移除', code: 'guide-source-missing' } })
    }
    if (cmd.fileId) {
      const entry = resources.find(candidate => candidate.id === cmd.fileId)
      if (cmd.path !== skills[0].path || !entry) return route.fulfill({ status: 404, json: { error: '无效文件' } })
      const base64 = entry.path.endsWith('.png')
        ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
        : Buffer.from(entry.text).toString('base64')
      return route.fulfill({ json: { result: { base64 } } })
    }
    const result = cmd.path
      ? { path: cmd.path, content: files[cmd.path as keyof typeof files], bodyOffset: cmd.path === skills[0].path ? header.length : undefined, modifiedAt: 1_700_000_000_000,
          files: cmd.path === skills[0].path ? resources.map(({ path, id }) => ({ path, id })) : [] }
      : { directory: 'checkout', hasRules: true, skills }
    await route.fulfill({ json: { result } })
  })
  const url = f.url + '/?experience=live#projects?project=project-one&tab='
  await page.goto(url + 'overview')
  const card = page.getByRole('region', { name: 'AI 指南' })
  await card.getByRole('button', { name: /查看全部 2 个 Skill/ }).waitFor()
  assert.ok(calls.every(cmd => cmd.projectId === 'project-one' && cmd.expectedIdentity.subject === state.subject && !cmd.path))
  await card.getByRole('button', { name: /项目规范/ }).click()
  const preview = page.getByRole('dialog', { name: '文件预览' })
  const tree = preview.getByRole('complementary', { name: '文件树' })
  const toolbar = preview.getByRole('group', { name: '文件预览工具栏' })
  const rules = preview.getByRole('article', { name: '项目规范' })
  await rules.getByRole('heading', { name: '项目开发约定' }).waitFor()
  await assertLocatorCount(rules.locator('img'), 0)
  await assertLocatorCount(tree, 0)
  await assertLocatorText(rules.locator('strong'), '检查')
  await preview.getByRole('button', { name: '关闭预览' }).click()
  await preview.waitFor({ state: 'hidden' })
  await card.getByRole('button', { name: /研发与验证/ }).click()
  const search = page.getByRole('textbox', { name: '搜索使用场景或 Skill' })
  await search.waitFor()
  await assertLocatorValue(search, '研发与验证')
  const list = page.getByRole('region', { name: '仓库 Skill' })
  await assertLocatorCount(list.getByText('数据迁移'), 0)
  const detail = page.getByRole('region', { name: 'AI 指南详情' })
  await detail.getByText(skills[0].description, { exact: true }).waitFor()
  await detail.getByText('执行变更回归', { exact: true }).waitFor()
  await detail.getByRole('button', { name: '打开预览', exact: true }).click()
  await preview.getByText('.agents/skills/verify/SKILL.md', { exact: true }).waitFor()
  const body = preview.getByRole('article', { name: '测试验收' })
  await body.getByRole('heading', { name: '测试验收' }).waitFor()
  await assertLocatorCount(preview.locator('iframe'), 0)
  await assertLocatorText(body.locator('li strong'), '运行测试')
  await assertLocatorText(body.locator('li code'), 'npm test')
  await assertLocatorText(body.locator('td').last(), '已通过')
  await assertLocatorText(body.locator('pre code'), /npm run typecheck/)
  await assertLocatorCount(body.locator('a[href], img[src], script'), 0)
  await assertLocatorCount(body.getByText(/name: verify/), 0)
  await assertLocatorCount(preview.getByRole('button', { name: /源码|阅读|下载|新窗口打开|运行交互/ }), 0)
  await assertLocatorCount(toolbar, 1)
  await toolbar.getByRole('button', { name: '复制 Markdown' }).waitFor()
  const routeBeforeJump = page.url()
  const originalSize = page.viewportSize()!
  await page.setViewportSize({ width: 390, height: 812 })
  await toolbar.getByRole('button', { name: '文档目录' }).click()
  const outline = preview.getByRole('navigation', { name: '章节导航' })
  await outline.getByRole('link', { name: '验收结果' }).hover()
  assert.equal(await outline.evaluate(nav => {
    const box = nav.getBoundingClientRect()
    const dialog = nav.closest('dialog')!.getBoundingClientRect()
    return box.left >= dialog.left && box.right <= dialog.right
  }), true)
  await waitForScrollEnd(body, () => outline.getByRole('link', { name: '验收结果' }).click(), 'down')
  await outline.waitFor({ state: 'hidden' })
  const headingTop = await body.evaluate(el => el.querySelector('h2')!.getBoundingClientRect().top - el.getBoundingClientRect().top)
  assert.ok(Math.abs(headingTop - 20) < 2, `验收结果 heading landed at ${headingTop}px`)
  assert.equal(page.url(), routeBeforeJump)
  await page.setViewportSize(originalSize)
  await toolbar.getByRole('button', { name: '放大' }).click()
  await toolbar.getByText('125%', { exact: true }).waitFor()
  await tree.getByText('SKILL.md', { exact: true }).waitFor()
  assert.ok(calls.every(cmd => !cmd.fileId))
  await tree.getByText('scripts', { exact: true }).click()
  await tree.getByText('check.mjs', { exact: true }).waitFor({ state: 'hidden' })
  await tree.getByText('scripts', { exact: true }).click()
  await tree.getByText('check.mjs', { exact: true }).waitFor()
  await tree.getByText('usage.md', { exact: true }).click()
  await preview.getByRole('article', { name: 'references/usage.md' }).getByRole('heading', { name: '操作手册' }).waitFor()
  await assertLocatorCount(toolbar.getByLabel('文档目录'), 0)
  await toolbar.getByText('100%', { exact: true }).waitFor()
  await tree.getByText('check.mjs', { exact: true }).click()
  await assertLocatorText(preview.locator('pre'), /const check/)
  await preview.getByLabel('查找行').waitFor()
  await assertLocatorCount(toolbar, 0)
  await assertLocatorCount(preview.locator('iframe'), 0)
  await tree.getByText('example.bin', { exact: true }).click()
  await preview.getByText(/此格式暂不支持预览/).waitFor()
  await tree.getByText('example.png', { exact: true }).click()
  await preview.getByRole('img', { name: 'assets/example.png' }).waitFor()
  await toolbar.getByRole('button', { name: '放大' }).waitFor()
  await assertLocatorCount(toolbar.getByRole('button', { name: /复制|下载|源码/ }), 0)
  await tree.getByText('report.html', { exact: true }).click()
  await preview.frameLocator('iframe').getByRole('heading', { name: '报告模板' }).waitFor()
  await assertLocatorAttribute(preview.locator('iframe'), 'sandbox', '')
  await assertLocatorCount(toolbar.getByRole('button', { name: /复制 HTML|源码|下载|运行/ }), 0)
  await tree.getByText('SKILL.md', { exact: true }).click()
  await body.getByRole('heading', { name: '测试验收' }).waitFor()
  await preview.getByRole('button', { name: '收起文件树' }).click()
  await tree.waitFor({ state: 'hidden' })
  await preview.getByRole('button', { name: '展开文件树' }).click()
  await tree.waitFor()
  assert.deepEqual(calls.flatMap(cmd => cmd.fileId ? [cmd.fileId] : []), resources.map(entry => entry.id))
  await preview.getByRole('button', { name: '全屏', exact: true }).click()
  await preview.getByRole('button', { name: '退出全屏' }).waitFor()
  await page.keyboard.press('Escape')
  await preview.getByRole('button', { name: '全屏', exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  await search.fill('迁移步骤')
  await list.getByText('数据迁移', { exact: true }).click()
  await detail.getByRole('heading', { name: '数据迁移' }).waitFor()
  await detail.getByRole('button', { name: '打开预览', exact: true }).click()
  await preview.getByRole('article').getByRole('heading', { name: '数据迁移' }).waitFor()
  await assertLocatorCount(tree.getByRole('treeitem'), 1)
  await tree.getByRole('treeitem', { selected: true }).getByText('SKILL.md', { exact: true }).waitFor()
  await preview.getByRole('button', { name: '收起文件树' }).click()
  await tree.waitFor({ state: 'hidden' })
  await preview.getByRole('button', { name: '展开文件树' }).click()
  await tree.getByRole('treeitem', { selected: true }).waitFor()
  await preview.getByRole('button', { name: '关闭预览' }).click()
  await preview.waitFor({ state: 'hidden' })
  await search.fill('unknown')
  await list.getByText('没有匹配的仓库 Skill').waitFor()
  await list.getByRole('button', { name: '查看全部' }).click()
  await list.getByText('测试验收', { exact: true }).waitFor()
  await page.getByRole('tab', { name: '项目概览' }).click()
  await card.getByRole('button', { name: /查看全部 2 个 Skill/ }).click()
  await list.getByText('数据迁移', { exact: true }).waitFor()
  await assertLocatorValue(search, '')
  assert.deepEqual(
    [...new Set(calls.flatMap(cmd => cmd.path && !cmd.fileId ? [cmd.path] : []))],
    ['AGENTS.md', skills[0].path, skills[1].path],
  )
  missingRules = true
  await list.getByRole('button', { name: /AGENTS\.md/ }).click()
  const missing = detail.getByRole('alert').filter({ hasText: '项目规范已移除' })
  await missing.waitFor()
  await assertLocatorCount(preview, 0)
  missingRules = false
  await missing.getByRole('button', { name: '重新读取' }).click()
  await detail.getByText(/项目开发约定/).waitFor()
  await detail.getByRole('button', { name: '打开预览', exact: true }).click()
  await rules.getByRole('heading', { name: '项目开发约定' }).waitFor()
  await page.goto(url + 'overview')
  await preview.waitFor({ state: 'hidden' })
  await card.getByRole('button', { name: /项目规范/ }).waitFor()
  state.subject = 'member-two'
  state.public = true
  state.teams = []
  state.projectVisibility = 'public'
  calls.length = 0
  await page.goto(f.url + '/?experience=live&viewer=public#projects?project=project-one&tab=ai-guide')
  await page.getByText('AI 指南仅项目成员可见').waitFor()
  await assertLocatorCount(page.getByRole('tab', { name: 'AI 指南' }), 0)
  await page.getByRole('tab', { name: '项目概览' }).click()
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await assertLocatorCount(card, 0)
  assert.deepEqual(calls, [])
  assert.deepEqual(state.errors, [])
})

caseTest('trimmed project shell hides undeployed extension tabs, falls back missing tab routes, omits undeployed readiness items and mounts dynamic tabs', {
  category: 'unit',
  reason: 'Verifies ProjectManagement live shell probes regions dynamically without calling undeployed optional plugins or throwing on missing tab routes.',
  timeout: 45000,
}, async t => {
  const f = await browserFixture({ overviewRegions: true })
  t.after(f.close)
  const { page, state } = f
  const blueprintRequests: string[] = []
  page.on('request', req => {
    if (req.url().includes('/api/bundles/project-blueprint/')) blueprintRequests.push(req.url())
  })
  await page.goto(`${f.url}/?experience=live&disabledRegions=project.blueprint,project.architecture,project.testing,project.cicd,project.environments#projects?project=project-one&tab=blueprint`)
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('tab') === 'overview')
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await assertLocatorCount(page.getByRole('tab', { name: '业务蓝图', exact: true }), 0)
  await assertLocatorCount(page.getByRole('tab', { name: '架构蓝图', exact: true }), 0)
  await assertLocatorCount(page.getByRole('tab', { name: '质量看护', exact: true }), 0)
  await assertLocatorCount(page.getByRole('tab', { name: 'CI/CD', exact: true }), 0)
  await assertLocatorCount(page.getByRole('tab', { name: '项目环境', exact: true }), 0)
  await assertLocatorCount(page.getByRole('tab', { name: 'AI 指南', exact: true }), 1)
  assert.deepEqual(blueprintRequests, [])
  await assertLocatorCount(page.getByRole('region', { name: '启动清单', exact: true }), 0)
  await page.evaluate(() => {
    ;(window as unknown as { fixtureRegions: { setDisabled(targets: string[]): void } }).fixtureRegions.setDisabled([
      'project.blueprint',
      'project.architecture',
      'project.environments',
    ])
  })
  const readiness = page.getByRole('region', { name: '启动清单', exact: true })
  await readiness.waitFor()
  await assertLocatorCount(readiness.locator('[data-readiness-key="workflow"]'), 1)
  await assertLocatorCount(readiness.locator('[data-readiness-key="quality"]'), 1)
  await assertLocatorCount(readiness.locator('[data-readiness-key="sessions"]'), 1)
  await assertLocatorCount(readiness.locator('[data-readiness-key="blueprint"]'), 0)
  await assertLocatorCount(readiness.locator('[data-readiness-key="environments"]'), 0)
  assert.deepEqual(blueprintRequests, [])
  await page.getByRole('tab', { name: 'AI 指南', exact: true }).click()
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('tab') === 'ai-guide')
  await page.getByRole('heading', { name: 'AI 指南', exact: true }).waitFor()
  await page.evaluate(() => {
    ;(window as unknown as { fixtureRegions: { setDisabled(targets: string[]): void } }).fixtureRegions.setDisabled([
      'project.ai-guide',
      'project.blueprint',
      'project.architecture',
      'project.testing',
      'project.environments',
    ])
  })
  await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('tab') === 'overview')
  await assertLocatorCount(page.getByRole('tab', { name: 'AI 指南', exact: true }), 0)
  await page.evaluate(() => {
    ;(window as unknown as { fixtureRegions: { setDynamicTabs(tabs: Array<{ key: string; title: string; text: string }>): void } }).fixtureRegions.setDynamicTabs([
      { key: 'custom-ext', title: '自定义扩展', text: '动态扩展内容' },
    ])
  })
  const dynamicTab = page.getByRole('tab', { name: '自定义扩展', exact: true })
  await dynamicTab.waitFor()
  await dynamicTab.click()
  await page.getByRole('region', { name: '自定义扩展', exact: true }).getByText('动态扩展内容', { exact: true }).waitFor()
  assert.deepEqual(state.errors, [])
})

caseTest('create workspace hides architecture auto-init checkbox when project.architecture region is absent', {
  category: 'unit',
  reason: 'Verifies CreateWorkspace gates architecture initialization UI strictly on project.architecture region presence.',
  timeout: 45000,
}, async t => {
  const f = await browserFixture()
  t.after(f.close)
  const { page, state } = f
  await page.goto(`${f.url}/?experience=live&disabledRegions=project.architecture#projects?team=team-one`)
  await page.getByRole('button', { name: /新建项目/ }).click()
  const dialog = page.getByRole('dialog', { name: '新建项目', exact: true })
  await dialog.waitFor()
  await dialog.getByLabel('项目根目录').fill('/device/workspace')
  await dialog.getByRole('button', { name: '识别仓库', exact: true }).click()
  await dialog.getByText('纳入项目的仓库').waitFor()
  await assertLocatorCount(dialog.getByRole('checkbox', { name: /自动发布首版架构蓝图/ }), 0)
  await page.evaluate(() => {
    ;(window as unknown as { fixtureRegions: { setDisabled(targets: string[]): void } }).fixtureRegions.setDisabled([])
  })
  await dialog.getByRole('checkbox', { name: /自动发布首版架构蓝图/ }).waitFor()
  assert.deepEqual(state.errors, [])
})

caseTest('project.testing region receives generic project workspace metadata for decoupled companion composition', {
  category: 'unit',
  reason: 'Verifies ProjectManagement passes projectId, teamId, revision, repositories and members to project.testing without coupling to extension-internal tab parameters.',
  timeout: 45000,
}, async t => {
  const f = await browserFixture()
  t.after(f.close)
  const { page, state } = f
  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=testing&view=checks`)
  const testingRegion = page.getByRole('region', { name: '质量看护', exact: true })
  await testingRegion.waitFor()
  const raw = await testingRegion.getAttribute('data-region-input')
  assert.ok(raw)
  const input = JSON.parse(raw) as { projectId?: string; teamId?: string; revision?: number; repositories?: unknown[]; members?: unknown[] }
  assert.equal(input.projectId, 'project-one')
  assert.equal(input.teamId, 'team-one')
  assert.equal(typeof input.revision, 'number')
  assert.ok(Array.isArray(input.repositories))
  assert.ok(Array.isArray(input.members))
  await page.getByRole('tab', { name: 'CI/CD', exact: true }).click()
  const cicdRegion = page.getByRole('region', { name: 'CI/CD', exact: true })
  await cicdRegion.waitFor()
  const cicdRaw = await cicdRegion.getAttribute('data-region-input')
  assert.ok(cicdRaw)
  const cicdInput = JSON.parse(cicdRaw) as { projectId?: string; teamId?: string }
  assert.equal(cicdInput.projectId, 'project-one')
  assert.equal(cicdInput.teamId, 'team-one')
  assert.deepEqual(state.errors, [])
})

caseTest('project API tokens panel loads registered scopes dynamically and renders historical unregistered scopes cleanly', {
  category: 'unit',
  reason: 'Verifies ProjectApiTokensPanel uses project.api-token.scopes instead of static scope metadata and tolerates historical scopes from trimmed plugins.',
  timeout: 45000,
}, async t => {
  const bundle = await build({
    stdin: {
      contents: `
        import { mountReact } from './packages/plugin-sdk/src/ui/workspace/components.tsx'
        import { uiCss } from './framework/client/ui/src/styles.ts'
        import { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.ts'
        import { projectStateFixture } from './business/tests/integration/project-management/project-state.fixture.ts'
        import { ProjectApiTokensPanel } from './business/foundation/project-management/src/client/ui/project-api-tokens-panel.tsx'

        const style = document.createElement('style')
        style.textContent = uiCss
        document.head.append(style)
        document.body.innerHTML = '<div class="framework-root"><div id="app"></div></div>'

        const identity = { contractVersion: 1, subject: 'owner-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
        const context = {
          device: 'local',
          preview: false,
          contributionId: 'project-api-tokens-test',
          projectId: 'project-one',
          teamId: 'team-one',
          state: projectStateFixture(identity, 'team-one', 'project-one'),
          signal: new AbortController().signal,
          observation: browserObservation,
          regionInput: { requestIdentity: identity },
          appearance: { mode: () => 'light', subscribe: () => () => {} },
          setDirty: () => {},
          reportError: err => { window.__renderError = String(err) },
        }
        mountReact(
          document.getElementById('app'),
          context,
          <ProjectApiTokensPanel context={context} projectId="project-one" />,
          { surface: 'inherit' },
        )
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    define: { BUNDLE_VERSION: '"1.0.0"', 'process.env.NODE_ENV': '"test"' },
  })

  const createdPayloads: Array<Record<string, unknown>> = []
  const tokens = [{
    id: 'tok-existing',
    projectId: 'project-one',
    userId: 'owner-1',
    createdByUsername: 'owner',
    createdByDisplayName: '项目负责人',
    name: '历史流水线同步',
    tokenPrefix: 'ict_hist01',
    scopes: ['blueprint:write', 'legacy:removed'],
    expiresAt: '2027-06-01T00:00:00.000Z',
    lastUsedAt: null,
    revokedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
  }]
  const server = createServer((req, res) => {
    if (req.url === '/fixture.js') { res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].text); return }
    if (req.url?.startsWith('/api/otlp/')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (req.url === '/api/bundles/project-management/call-bound') {
      let body = ''; req.on('data', chunk => { body += String(chunk) }); req.on('end', () => {
        const command = JSON.parse(body) as Record<string, unknown>
        if (command.action === 'project.api-token.scopes') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            result: {
              scopes: [{
                id: 'blueprint:write',
                label: '蓝图同步',
                description: '读取并发布项目业务蓝图快照',
                componentId: 'project-blueprint-server',
              }],
            },
          }))
          return
        }
        if (command.action === 'project.api-token.list') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { items: tokens } }))
          return
        }
        if (command.action === 'project.api-token.create') {
          createdPayloads.push(command)
          const created = {
            id: 'tok-new',
            projectId: 'project-one',
            userId: 'owner-1',
            createdByUsername: 'owner',
            createdByDisplayName: '项目负责人',
            name: String(command.name),
            tokenPrefix: 'ict_new001',
            scopes: command.scopes as string[],
            expiresAt: '2027-06-01T00:00:00.000Z',
            lastUsedAt: null,
            revokedAt: null,
            createdAt: '2026-12-23T00:00:00.000Z',
          }
          tokens.push(created)
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            result: { ...created, token: 'ict_new001_secret_value' },
          }))
          return
        }
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `Unexpected action ${String(command.action)}` }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><script type="module" src="/fixture.js"></script></html>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const browser = await launchTestBrowser()
  t.after(async () => {
    await browser.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const errors: string[] = []
  page.on('pageerror', err => errors.push(err.message))
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.getByText('历史流水线同步', { exact: true }).waitFor()
  await page.getByText('blueprint:write', { exact: true }).waitFor()
  await page.getByText('legacy:removed', { exact: true }).waitFor()
  await page.getByRole('button', { name: /创建 Token/ }).click()
  const modal = page.getByRole('dialog', { name: '创建项目 API Token', exact: true })
  await modal.waitFor()
  await modal.getByText('蓝图同步', { exact: true }).waitFor()
  await modal.getByRole('checkbox', { name: /blueprint:write/ }).check()
  await modal.getByPlaceholder('例如：GitHub Actions 质量同步').fill('动态范围同步')
  await modal.getByRole('button', { name: '创 建', exact: true }).or(modal.getByRole('button', { name: '创建', exact: true })).click()
  await page.getByRole('dialog', { name: '已创建 API Token', exact: true }).waitFor()
  assert.equal(createdPayloads.length, 1)
  assert.deepEqual(createdPayloads[0]?.scopes, ['blueprint:write'])
  assert.deepEqual(errors, [])
  assert.equal(await page.evaluate(() => (window as unknown as { __renderError?: string }).__renderError ?? ''), '')
})

caseTest('invalid project tab renders an explicit error alert without crashing and recovers when navigating to a valid tab', {
  category: 'unit',
  reason: 'Regression for uc-data-02: unknown tab query parameter must render explicit error UI rather than throwing during render and wedging the plugin error boundary.',
  timeout: 30_000,
}, async t => {
  const f = await browserFixture()
  t.after(async () => { await f.close() })
  f.state.live = true
  const { page } = f
  page.setDefaultTimeout(6000)
  await page.goto(`${f.url}/?experience=live#projects?team=team-one&project=project-one&tab=agent-sessions`)
  const alert = page.getByRole('alert').filter({ hasText: '项目页签不存在' })
  await alert.waitFor()
  assert.deepEqual(f.state.errors, [])
  await alert.getByRole('button', { name: '返回项目概览' }).click()
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  assert.deepEqual(f.state.errors, [])
})

caseTest('project sessions tab renders a clean empty state instead of crashing when project.sessions region is absent', {
  category: 'unit',
  reason: 'Verifies LiveProjectBody guards project.sessions with useRegionPresent and displays a concise Chinese empty state rather than throwing an uncaught missing-provider error when session-management is offline.',
  timeout: 30_000,
}, async t => {
  const f = await browserFixture()
  t.after(async () => { await f.close() })
  f.state.live = true
  const { page } = f
  page.setDefaultTimeout(6000)
  await page.goto(`${f.url}/?experience=live&disabledRegions=project.sessions#projects?team=team-one&project=project-one&tab=sessions`)
  await page.getByText('会话管理插件未启用，暂不可查看项目会话', { exact: true }).waitFor()
  await assertLocatorCount(page.getByText(/expected one provider, found 0/), 0)
  assert.deepEqual(f.state.errors, [])

  await page.getByRole('tab', { name: '项目概览', exact: true }).click()
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await page.getByRole('tab', { name: 'Agent 会话', exact: true }).click()
  await page.getByText('会话管理插件未启用，暂不可查看项目会话', { exact: true }).waitFor()
  assert.deepEqual(f.state.errors, [])
})

caseTest('project overview guides missing or invalid local directory in-place without launching iCode and hides controls for public visitors', {
  category: 'unit',
  reason: 'Verifies overview directory banner, per-device dismiss persistence, metadata trigger, in-place configure-only modal save without launching iCode, invalid diagnostic state, remote endpoint label, and public read-only hiding.',
  timeout: 45_000,
}, async t => {
  const f = await browserFixture()
  t.after(async () => { await f.close() })
  const { page, state } = f
  page.setDefaultTimeout(6000)
  state.live = true
  state.hasBinding = false
  state.selectedBinding = null
  state.selectionRevision = 0
  state.projectRepositories = [
    { repositoryId: 'repo-main', identity: 'github.com/Example-Org/Sample-Project', remoteUrl: 'https://github.com/Example-Org/Sample-Project.git' },
    { repositoryId: 'repo-ext', identity: 'github.com/Example-Org/Sample-Project-extensions', remoteUrl: 'https://github.com/Example-Org/Sample-Project-extensions.git' },
  ]

  const overviewUrl = `${f.url}/?experience=live#projects?team=team-one&project=project-one&tab=overview`
  await page.goto(overviewUrl)
  const missingBanner = page.locator('[data-overview-directory-banner="missing"]')
  await missingBanner.waitFor()
  await missingBanner.getByText('尚未配置本机工作目录', { exact: true }).waitFor()
  await page.locator('[data-overview-directory-trigger="missing"]').waitFor()

  await missingBanner.getByRole('button', { name: '暂不提示', exact: true }).click()
  await missingBanner.waitFor({ state: 'hidden' })
  await page.reload()
  await page.locator('[data-overview-directory-trigger="missing"]').waitFor()
  await assertLocatorCount(page.locator('[data-overview-directory-banner="missing"]'), 0)

  await page.locator('[data-overview-directory-trigger="missing"]').click()
  const dialog = page.getByRole('dialog', { name: '设置本机工作目录', exact: true })
  await dialog.waitFor()
  const input = dialog.getByRole('textbox', { name: '本机项目根目录', exact: true })
  assert.equal(await input.getAttribute('placeholder'), '本机绝对路径，建议填写包含项目代码仓的目录')
  await input.fill('/Users/member/workspace/icode-teams')
  await dialog.getByRole('button', { name: '保存并使用本机目录', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })

  await page.locator('[data-overview-directory-trigger="configured"]').waitFor()
  await assertLocatorText(page.locator('[data-overview-directory-trigger="configured"]'), /…\/workspace\/icode-teams/)
  await assertLocatorCount(page.locator('[data-overview-directory-banner]'), 0)
  assert.equal(page.url(), overviewUrl)
  assert.equal(state.calls.some(call => call.action === 'icode.entry.open' || call.action === 'icode.entry.preview'), false)

  state.bindingResolveDiagnostic = '原目录已不存在，请重新选择'
  await page.reload()
  const invalidBanner = page.locator('[data-overview-directory-banner="invalid"]')
  await invalidBanner.waitFor()
  await invalidBanner.getByText('本机工作目录不可用', { exact: true }).waitFor()
  await invalidBanner.getByText('原目录已不存在，请重新选择', { exact: true }).waitFor()
  await assertLocatorCount(invalidBanner.getByRole('button', { name: '暂不提示', exact: true }), 0)
  await page.locator('[data-overview-directory-trigger="invalid"]').waitFor()
  await invalidBanner.getByRole('button', { name: '重新配置', exact: true }).click()
  const repairDialog = page.getByRole('dialog', { name: '设置本机工作目录', exact: true })
  await repairDialog.waitFor()
  state.bindingResolveDiagnostic = ''
  await repairDialog.getByRole('textbox', { name: '本机项目根目录', exact: true }).fill('/Users/member/workspace/icode-teams-fixed')
  await repairDialog.getByRole('button', { name: '保存并使用本机目录', exact: true }).click()
  await repairDialog.waitFor({ state: 'hidden' })
  await page.locator('[data-overview-directory-trigger="configured"]').waitFor()
  await assertLocatorText(page.locator('[data-overview-directory-trigger="configured"]'), /…\/workspace\/icode-teams-fixed/)
  await assertLocatorCount(page.locator('[data-overview-directory-banner]'), 0)

  state.hasBinding = false
  state.selectedBinding = null
  state.selectionRevision = 0
  await page.goto(`${f.url}/?experience=live&remoteEndpointId=rem-1&remoteEndpointName=dev-linux-02#projects?team=team-one&project=project-one&tab=overview`)
  const remoteBanner = page.locator('[data-overview-directory-banner="missing"]')
  await remoteBanner.waitFor()
  await remoteBanner.getByText('尚未配置远端目录（dev-linux-02）', { exact: true }).waitFor()
  await page.locator('[data-overview-directory-trigger="missing"]').waitFor()

  state.subject = 'public-visitor'
  state.public = true
  await page.goto(`${f.url}/?experience=live#projects?project=project-one&tab=overview`)
  await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor()
  await assertLocatorCount(page.locator('[data-overview-directory-banner]'), 0)
  await assertLocatorCount(page.locator('[data-overview-directory-trigger]'), 0)
  assert.deepEqual(state.errors, [])
})
