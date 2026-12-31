// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertLocatorAttribute, assertLocatorChecked, assertLocatorCount, assertLocatorDisabled, assertLocatorValue } from '../../../../engineering/testing/browser.js'
import { build } from 'esbuild'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { captureResourceUi, launchResourceUiBrowser, resourceUiStateFixture } from './application-ui-fixtures.js'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'
import { displayLocations, draftFrom, firstResourceTab, groupResults, groupSelection, initialLimit, joinCustom, retainedActivities, type RowActivity } from '../../../domain/agent-resources/src/client/ui/discovery-model.js'
import type { DiscoverySettings, LocationResult, SkillHit, SkillLocation } from '../../../domain/agent-resources/src/shared/skill-discovery.js'

const user: SkillLocation = { kind: 'shared', id: 'one', name: '用户共享目录', path: '/skills', physicalPath: '/skills' }
const project: SkillLocation = { kind: 'project', id: 'two', name: '项目 A', projectId: 'p', path: '/project', physicalPath: '/project' }
const custom: SkillLocation = { ...user, kind: 'custom', name: '自选', id: 'three' }
const settings: DiscoverySettings = { revision: 1, locations: [project, user], selected: [user.id], projectsUnavailable: false, issues: [] }
function hit(row: SkillLocation, index: number): SkillHit {
  return { candidateId: row.id + index, locationId: row.id, rootKey: 'actual-' + index, name: 'skill-' + index, entry: row.path + '/skill-' + index, parent: '', directory: row.path }
}
function result(row: SkillLocation): LocationResult {
  return { locationId: row.id, directories: [{ directory: row.path, missing: false, truncated: false, problems: [], hits: Array.from({ length: 7 }, (_, index) => hit(row, index)) }] }
}
caseTest('自定义目录名只补齐区分所需的路径，用户设置的名称优先', {
  category: 'unit', reason: '用不同系统的路径验证同名、通用末段和显式别名的显示。',
}, () => {
  const dirs = ['D:/a/team/tools', 'D:/b/team/tools', 'D:/widgets', 'D:\\Work\\skills', 'E:/demo/skills']
  const rows = dirs.map((path, index) => ({ ...custom, path, name: path.split(/[\\/]/).at(-1)!, alias: index === 4 ? '我的工具' : undefined }))
  assert.deepEqual(displayLocations(rows).map(row => row.name), ['a / team / tools', 'b / team / tools', 'widgets', 'Work / skills', '我的工具'])
})

caseTest('位置草稿的组操作只修改匹配行，不可读的已选位置仍计数，可以取消', {
  category: 'unit', reason: '隔离测试组内选择、路径重叠及重复添加行为。',
}, () => {
  const blocked = { ...user, id: 'blocked', problem: '暂不可读' }
  const draft = draftFrom({ ...settings, locations: [user, project, blocked], selected: [user.id, blocked.id] })
  const matching = groupSelection([project, blocked], draft)
  assert.equal(matching.count, 1)
  assert.equal(matching.toggle().selected.size, 3)
  const cleared = groupSelection([project, blocked], matching.toggle()).toggle()
  assert.deepEqual([...cleared.selected], [user.id])
  assert.equal(groupSelection([blocked], cleared).disabled, true)
  const added = joinCustom(draft, custom)
  assert.match(added.message, /路径相同/)
  assert.equal(joinCustom({ rows: [], selected: new Set() }, custom).message, '')
  assert.equal(joinCustom({ ...added.draft, selected: new Set() }, custom).message, '')
  assert.equal(joinCustom(added.draft, custom).message, '该位置已在列表中')
  assert.equal(joinCustom(added.draft, custom).draft.rows.length, 4)
  assert.equal(draft.rows.length, 3)
})
caseTest('按真实根合并，晚到入口不覆盖操作行，搜索和成功计数独立', {
  category: 'unit', reason: '用相反顺序回包核对来源优先级、同一入口确认、加载更多和初始页签。',
}, () => {
  assert.equal(firstResourceTab(1), 'added')
  assert.equal(firstResourceTab(0), 'discovery')
  assert.deepEqual([initialLimit(false, 6), initialLimit(false, 7), initialLimit(true, 7)], [6, 5, 20])
  const pinned = hit(project, 1)
  for (const rows of [[project, custom], [custom, project]]) {
    const results = new Map(rows.map(row => [row.id, result(row)]))
    assert.deepEqual(groupResults(rows, results, [], new Map(), '', '').map(group => group.location.id), [project.id])
    assert.deepEqual(groupResults(rows, results, [custom.id], new Map(), '', '').map(group => group.location.id), [custom.id])
    assert.equal(groupResults(rows, results, [], new Map(), '项目 A', project.id).length, 0)
    const filtered = groupResults(rows, results, [], new Map([[pinned.rootKey, { hit: pinned, result: { state: 'added', cardId: 'id' } }]]), 'skill-1', '')
    assert.deepEqual(filtered.map(item => [item.total, item.rows.length]), [[7, 1]])
  }
})
caseTest('只保留同一有效入口的提醒与成功卡片，移除卡片后恢复可添加', {
  category: 'unit', reason: '防止同一实际目录从另一个入口出现时沿用旧授权，或者卡片移除后仍显示成功。',
}, () => {
  const row = hit(user, 1), other = hit(project, 2)
  const activities = new Map<string, RowActivity>([
    [row.rootKey, { hit: row, result: { state: 'added', cardId: 'saved' } }],
    [other.rootKey, { hit: other, result: { state: 'confirmation', confirmationId: 'confirm', risks: ['风险'] } }],
  ])
  const current = result(user)
  assert.deepEqual([...retainedActivities(activities, current).keys()], [other.rootKey])
  current.directories[0].hits[1].cardId = 'saved'
  assert.deepEqual([...retainedActivities(activities, current).keys()], [row.rootKey, other.rootKey])
  current.directories[0].hits[1].cardId = 'changed'
  assert.equal(retainedActivities(activities, current).has(row.rootKey), false)
  const changed = result(project)
  changed.directories[0].hits[2].candidateId = 'changed'
  assert.deepEqual([...retainedActivities(activities, changed).keys()], [row.rootKey])
})
caseTest('发现列表使用正式页面入口，筛选和草稿不重新枚举，保存停用只更新一次范围', {
  category: 'unit', reason: '真实浏览器使用类型化位置与候选响应，核对空库页签、确认、草稿、键盘及窄屏。',
}, async () => {
  const fixture = { settings: { ...settings, locations: [user], newUserLocations: 1 }, result: result(user), custom }
  const bundle = await build({ stdin: { contents: `
    import { mountResourcePage } from './business/domain/agent-resources/src/client/ui/index.ts'
    import { discoveryClient } from './business/domain/agent-resources/src/shared/discovery-commands.ts'
    ${resourceUiStateFixture}
    resourceIdentitySnapshot.value.identity = null
    const fixture = ${JSON.stringify(fixture)}
    const calls = window.discoveryCalls = []
    const appearance = {mode:()=>document.documentElement.dataset.theme,subscribe(fn){window.addEventListener('themechange',fn);return ()=>window.removeEventListener('themechange',fn)}}
    const local = {catalog:{resources:[],applications:[],revision:'fixture'}}
    const reply = async command => {
      calls.push(command)
      const settings = fixture.settings
      switch(command.action) {
        case 'local.page': return window.__resourceApplicationFixture(command,local,local)
        case 'local.discovery.plan': return {...settings,planId:String(calls.length),locations:settings.locations.filter(row=>settings.selected.includes(row.id))}
        case 'local.discovery.scan-location': return fixture.result
        case 'local.discovery.settings': return settings
        case 'local.discovery.cancel': return null
        case 'local.discovery.inspect':
          if (command.path === '/home/user') throw new Error('请选择更具体的文件夹，不能选择整盘或用户主目录')
          return fixture.custom
        case 'local.discovery.choose': return fixture.custom.path
        case 'local.discovery.describe': return '单条简介 ' + command.candidate.candidateId
        case 'local.discovery.add': return command.confirmationId ? {state:'added',cardId:'card',warnings:['附件链接失效']} : {state:'confirmation',confirmationId:'opaque',risks:['请核对 SKILL.md']}
        case 'local.discovery.save': settings.selected = command.changes.selected; return {revision:++settings.revision}
        default: throw new Error('unexpected request '+command.action)
      }
    }
    mountResourcePage(document.querySelector('main'),{appearance,state:resourceState,contributionId:'agent-resource-local',signal:resourceStateLifetime.signal,
      observation:{tracedJson: async (_,url,init)=>({response:new Response(),value:{result:await reply(JSON.parse(init.body))}})}}, discoveryClient)
  `, resolveDir: process.cwd() }, write: false, bundle: true, format: 'iife', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const browser = await launchResourceUiBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 540, height: 680 } })
    page.setDefaultTimeout(6000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setContent('<style>' + uiCss + '</style><main></main>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('加载更多').waitFor()
    await assertLocatorCount(page.getByText(/发现\s*\d+\s*个新位置/), 0)
    await assertLocatorCount(button('刷新'), 1)
    await assertLocatorCount(button('刷新').locator('svg'), 1)
    await assertLocatorAttribute(button('刷新'), 'title', '刷新')
    await assertLocatorCount(page.getByLabel('来源筛选'), 0)
    assert.equal(await page.evaluate('window.discoveryCalls.some(c=>c.action==="local.discovery.describe")'), false)
    const first = page.locator('[data-hit="one0"]')
    await first.getByText('skill-0', { exact: true }).click()
    await first.getByText('单条简介 one0').waitFor()
    await captureResourceUi(page, 'skill-discovery-narrow')
    await first.getByText('skill-0', { exact: true }).click()
    await assertLocatorCount(first.getByText('单条简介 one0'), 0)
    await assertLocatorCount(button('添加到我的资源'), 5)
    await button('加载更多').click()
    await assertLocatorCount(button('添加到我的资源'), 7)
    const pendingOnly = page.getByRole('checkbox', { name: '只显示未添加' })
    await assertLocatorChecked(pendingOnly, false)
    await pendingOnly.check()
    await page.getByLabel('搜索本地资源').fill('skill-2')
    const currentHit = page.locator('[data-hit]').filter({ has: button('skill-2') })
    await currentHit.getByRole('button', { name: '添加到我的资源' }).waitFor()
    await button('添加到我的资源').click()
    await button('查看风险').click()
    await button('继续添加').click()
    await page.getByText('附件链接失效', { exact: true }).waitFor()
    await page.getByText('当前范围内的 Skill 均已添加').waitFor()
    await assertLocatorCount(page.locator('[data-hit]'), 0)
    await assertLocatorValue(page.getByLabel('搜索本地资源'), 'skill-2')
    await assertLocatorChecked(pendingOnly, true)
    await assertLocatorCount(button('添加到我的资源'), 0)
    await assertLocatorCount(button('查看卡片'), 0)
    await button('显示全部').click()
    await assertLocatorChecked(pendingOnly, false)
    await assertLocatorValue(page.getByLabel('搜索本地资源'), 'skill-2')
    await currentHit.getByRole('button', { name: '查看卡片' }).waitFor()
    await assertLocatorCount(button('添加到我的资源'), 0)
    await assertLocatorCount(page.getByText('当前范围内的 Skill 均已添加'), 0)
    await button('查看提醒').waitFor()
    await page.getByText('用户共享目录（1/7）').waitFor()
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; window.dispatchEvent(new Event('themechange')) })
    await button('管理发现位置（已选 1）').click()
    const searchLocation = page.getByPlaceholder('搜索已有位置')
    await searchLocation.fill('skill-2')
    await assertLocatorValue(searchLocation, 'skill-2')
    await page.getByRole('dialog', { name: '发现位置', exact: true }).getByRole('button', { name: '自定义目录（0/0）' }).waitFor()
    await assertLocatorCount(page.getByText('未保存', { exact: true }), 0)
    await searchLocation.clear()
    await button('选择文件夹').click()
    await button('修改显示名称').click()
    await page.getByLabel('目录显示名称').fill('日常工具')
    await page.getByLabel('目录显示名称').press('Enter')
    await page.getByRole('checkbox', { name: '日常工具' }).waitFor()
    await captureResourceUi(page, 'skill-locations')
    await button('移除位置').click()
    await button('选择文件夹').click()
    await button('移除位置').click()
    const path = page.getByLabel('自定义目录路径')
    await path.fill('/home/user')
    await path.press('Enter')
    await page.getByRole('alert').filter({ hasText: '不能选择整盘或用户主目录' }).waitFor()
    await page.getByRole('button', { name: /自定义目录（/ }).click()
    await path.waitFor({ state: 'hidden' })
    await button('请先添加或清空路径').click()
    await path.waitFor()
    await path.fill('/skills')
    await assertLocatorDisabled(button('保存并查找'), true)
    await path.press('Enter')
    await button('移除位置').click()
    await button('撤销').click()
    await button('取消').click()
    await button('放弃修改').click()
    await button('管理发现位置（已选 1）').click()
    await button('选择文件夹').click()
    await button('移除位置').click()
    assert.deepEqual(await page.evaluate('window.discoveryCalls.filter(c=>c.action==="local.discovery.choose").map(c=>c.initialPath)'), [undefined, custom.path, undefined])
    await page.getByRole('checkbox', { name: user.name }).uncheck()
    await button('保存并停用').click()
    await page.getByText('尚未设置发现位置').waitFor()
    await button('管理发现位置（已选 0）').waitFor()
    const calls = await page.evaluate(() => (window as unknown as { discoveryCalls: { action: string }[] }).discoveryCalls.map(command => command.action))
    assert.equal(calls.filter(name => name === 'local.discovery.plan').length, 2)
    assert.equal(calls.filter(name => name === 'local.discovery.scan-location').length, 1)
    assert.equal(calls.filter(name => name === 'local.discovery.settings').length, 2)
    assert.equal(calls.filter(name => name === 'local.discovery.describe').length, 1)
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})

caseTest('多位置下筛选仅限已选目录，保存自定义名称并刷新，窄屏控件换行且不卡住搜索', {
  category: 'unit', reason: '从正式资源页面入口核实位置草稿、筛选与折叠简介在宽窄视口下的行为。',
}, async () => {
  const locations = [
    { ...user, path: 'C:/Users/demo/.agents/skills' },
    { ...project, path: 'D:/Work/Toolbox', name: 'Toolbox' },
    { ...custom, path: 'D:/Work/skills', name: 'skills' },
    { ...project, id: 'other', path: 'D:/Work/Portal', name: 'Portal' },
  ].map(row => ({ ...row, physicalPath: row.path }))
  const fixture = { ...settings, locations, selected: ['one', 'two', 'three'] }
  const bundle = await build({ stdin: { contents: `
    import { mountResourcePage } from './business/domain/agent-resources/src/client/ui/index.ts'
    import { discoveryClient } from './business/domain/agent-resources/src/shared/discovery-commands.ts'
    ${resourceUiStateFixture}
    resourceIdentitySnapshot.value.identity = null
    const settings = ${JSON.stringify(fixture)}
    const local = {catalog:{resources:[],applications:[],revision:'fixture'}}
    const names = {one:['code-review','release-notes'],two:['project-setup','test-helper'],three:['log-summary']}
    window.loadLongGroups = () => {
      names.one = ['saved-user', ...Array.from({length:10}, (_, i) => 'user-' + i)]
      names.two = ['saved-project', ...Array.from({length:8}, (_, i) => 'project-' + i)]
    }
    const reply = async command => {
      switch(command.action) {
        case 'local.page': return window.__resourceApplicationFixture(command,local,local)
        case 'local.discovery.plan': return {...settings,planId:String(settings.revision),locations:settings.locations.filter(row=>settings.selected.includes(row.id))}
        case 'local.discovery.settings': return structuredClone(settings)
        case 'local.discovery.cancel': return null
        case 'local.discovery.describe': return '检查代码改动，列出需要关注的问题和对应的文件位置。'
        case 'local.discovery.scan-location': {
          const locationId=command.locationId
          const row=settings.locations.find(row=>row.id===locationId)
          const directory=row.path+(row.kind==='project'?'/.agents/skills':'')
          const hits=names[locationId].map(name=>({locationId,directory,name,parent:'',rootKey:name,candidateId:name,entry:directory+'/'+name,cardId:name==='log-summary'||name.startsWith('saved-')?'card-'+name:undefined}))
          return {locationId,directories:[{directory,hits,missing:false,truncated:false,problems:[]}]}
        }
        case 'local.discovery.save':
          for(const row of settings.locations) row.alias=command.changes.aliases[row.id]
          settings.selected=command.changes.selected
          return {revision:++settings.revision}
        default: throw new Error('unexpected request '+command.action)
      }
    }
    mountResourcePage(document.querySelector('main'),{state:resourceState,contributionId:'agent-resource-local',signal:resourceStateLifetime.signal,
      observation:{tracedJson: async (_,url,init)=>({response:new Response(),value:{result:await reply(JSON.parse(init.body))}})}}, discoveryClient)
  `, resolveDir: process.cwd() }, write: false, bundle: true, format: 'iife', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const browser = await launchResourceUiBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 770 } })
    page.setDefaultTimeout(6000)
    await page.setContent('<style>' + uiCss + '</style><main style="padding: 20px"></main>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.getByText('Work / skills（1）').waitFor()
    const manage = page.getByRole('button', { name: '管理发现位置（已选 3）' })
    await manage.click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '修改显示名称' }).click()
    await dialog.getByLabel('目录显示名称').fill('工作常用')
    await dialog.getByLabel('目录显示名称').press('Enter')
    await dialog.getByRole('button', { name: '保存并查找' }).click()
    await page.getByText('工作常用（1）').waitFor()
    await page.getByRole('button', { name: 'code-review', exact: true }).click()
    await page.getByText('检查代码改动，列出需要关注的问题和对应的文件位置。').waitFor()
    await page.mouse.move(10, 10)
    await captureResourceUi(page, 'discovery-desktop')
    await manage.click()
    await dialog.getByRole('checkbox', { name: 'Portal' }).waitFor()
    await dialog.getByLabel('自定义目录路径').waitFor()
    await captureResourceUi(page, 'discovery-directories')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const skillSearch = page.getByLabel('搜索本地资源')
    for (const query of ['agent', '工作常用']) {
      await skillSearch.fill(query)
      await page.getByText('未找到匹配的资源', { exact: true }).waitFor()
      await assertLocatorCount(page.locator('[data-hit]'), 0)
    }
    await skillSearch.fill('  ReVi  ')
    await page.getByRole('button', { name: 'code-review', exact: true }).waitFor()
    await assertLocatorCount(page.locator('[data-hit]'), 1)
    await skillSearch.clear()
    await page.evaluate('window.loadLongGroups()')
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await page.getByText('用户共享目录（11）').waitFor()
    await page.getByText('Toolbox（9）').waitFor()
    const pending = page.getByRole('checkbox', { name: '只显示未添加' })
    const cards = page.getByRole('button', { name: '查看卡片', exact: true })
    await assertLocatorCount(cards, 3)
    await page.getByRole('button', { name: '加载更多', exact: true }).first().click()
    await pending.check()
    await assertLocatorCount(cards, 0)
    await assertLocatorCount(page.locator('[data-hit^="user-"]'), 10)
    await pending.uncheck()
    await assertLocatorCount(page.locator('[data-hit^="user-"]'), 10)
    await assertLocatorCount(cards, 3)
    await captureResourceUi(page, 'discovery-long-groups')
    await page.getByLabel('来源筛选').click()
    await page.getByText('用户共享目录 · ~/.agents/skills').first().waitFor()
    await assertLocatorCount(page.getByText('Portal', { exact: true }), 0)
    await page.getByText('工作常用', { exact: true }).last().click()
    await assertLocatorCount(page.locator('[data-hit]'), 1)
    await page.setViewportSize({ width: 540, height: 650 })
    await page.getByLabel('搜索本地资源').fill('log')
    await page.getByRole('checkbox', { name: '只显示未添加' }).check()
    await page.getByText('当前范围内的 Skill 均已添加').waitFor()
    await page.getByLabel('搜索本地资源').fill('no-match')
    await page.getByText('未找到匹配的资源').waitFor()
    await page.getByLabel('搜索本地资源').fill('log')
    await page.getByRole('button', { name: '显示全部' }).click()
    await page.getByRole('button', { name: '查看卡片' }).waitFor()
    const layout = await page.evaluate(() => {
      const search = document.querySelector('.discovery-filters')!.getBoundingClientRect()
      const button = document.querySelector('.skill-discovery-tools > button')!.getBoundingClientRect()
      return { wrapped: search.top > button.bottom, fits: document.documentElement.scrollWidth <= innerWidth }
    })
    assert.deepEqual(layout, { wrapped: true, fits: true })
  } finally { await browser.close() }
})

caseTest('慢项目不阻塞本机候选，撤销授权清除项目行，并发添加与定位使用最新卡片', {
  category: 'unit', reason: '用受控的计划与卡片回包交错顺序，验证真实页签、冲突筛选和单项失权处理。',
}, async () => {
  const localHits = result(user), projectHits = result(project)
  localHits.directories[0].hits = [hit(user, 1), hit(user, 2)]
  projectHits.directories[0].hits = [hit(project, 3)]
  const fixture = { first: { ...settings, locations: [user] }, full: { ...settings, selected: [user.id, project.id] }, localHits, projectHits }
  const bundle = await build({ stdin: { contents: `
    import { mountResourcePage } from './business/domain/agent-resources/src/client/ui/index.ts'
    import { discoveryClient } from './business/domain/agent-resources/src/shared/discovery-commands.ts'
    ${resourceUiStateFixture}
    const fixture = ${JSON.stringify(fixture)}
    const local = {catalog:{resources:[],applications:[],revision:'fixture'}}
    window.removeCard = name => { local.catalog.resources = local.catalog.resources.filter(row => row.name !== name) }
    const toolReady = new Promise(resolve => window.resumePlan = resolve)
    let plan = 0, withdrawn = false
    const reply = async command => {
      switch(command.action) {
        case 'acquisition.list': return window.__resourceApplicationFixture(command,[],local)
        case 'local.apply-targets': return window.__resourceApplicationFixture(command,{targets:[]},local)
        case 'local.page': {
          const snapshot = structuredClone(local)
          if (snapshot.catalog.resources.length === 1) await new Promise(resolve => window.releasePage = resolve)
          return window.__resourceApplicationFixture(command,snapshot,snapshot)
        }
        case 'local.discovery.plan':
          if (command.stage === 'local') return {...fixture.first,planId:String(++plan),pending:!withdrawn}
          await toolReady
          return {...fixture.full,planId:command.stage.resume}
        case 'local.discovery.scan-location': {
          const result = structuredClone(command.locationId === 'one' ? fixture.localHits : fixture.projectHits)
          for (const hit of result.directories[0].hits) hit.cardId = local.catalog.resources.find(row=>row.name===hit.name)?.id
          return result
        }
        case 'local.discovery.settings': return withdrawn ? fixture.first : fixture.full
        case 'local.discovery.cancel': return null
        case 'local.discovery.add': {
          if (command.candidate.locationId === 'two') {
            withdrawn = true
            return {state:'failed',message:'项目授权已撤销',withdrawn:true,rediscover:true}
          }
          const hit = fixture.localHits.directories[0].hits.find(row=>row.candidateId===command.candidate.candidateId)
          const id = '00000000-0000-0000-0000-00000000000'+hit.name.slice(-1)
          local.catalog.resources.push({id,name:hit.name,category:'skill',toolType:null,revision:'a'.repeat(64),payload:{kind:'skill',directory:hit.entry,content:'# demo'}})
          local.catalog.revision = 'r'+local.catalog.resources.length
          return {state:'added',cardId:id}
        }
        case 'local.discovery.locate': return {page:1,pageSize:command.query.pageSize}
        default: throw new Error('unexpected request '+command.action)
      }
    }
    mountResourcePage(document.querySelector('main'),{state:resourceState,contributionId:'agent-resource-local',signal:resourceStateLifetime.signal,
      observation:{tracedJson: async (_,url,init)=>({response:new Response(),value:{result:await reply(JSON.parse(init.body))}})}}, discoveryClient)
  `, resolveDir: process.cwd() }, write: false, bundle: true, format: 'iife', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const browser = await launchResourceUiBrowser()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(7500)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setContent('<style>' + uiCss + '</style><main></main>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const row = (id: string) => page.locator('[data-hit="' + id + '"]')
    const add = (id: string) => row(id).getByText('添加到我的资源').click()
    await add('one1')
    await page.waitForFunction('typeof window.releasePage === "function"')
    await assertLocatorCount(row('two3'), 0)
    await page.evaluate('window.resumePlan()')
    await page.getByLabel('来源筛选').waitFor()
    await captureResourceUi(page, 'skill-discovery-wide')
    await add('two3')
    await page.getByText('项目授权已撤销').waitFor()
    await assertLocatorCount(page.getByLabel('来源筛选'), 0)
    await assertLocatorCount(row('two3'), 0)
    await add('one2')
    await page.evaluate('window.releasePage()')
    await row('one2').getByText('查看卡片').waitFor()
    const refresh = page.getByRole('button', { name: '刷新', exact: true })
    await refresh.click()
    await page.getByText('用户共享目录（2）').waitFor()
    await assertLocatorCount(page.getByRole('button', { name: '查看卡片', exact: true }), 2)
    await assertLocatorCount(page.getByRole('button', { name: '添加到我的资源', exact: true }), 0)
    await captureResourceUi(page, 'discovery-already-added')
    await page.getByRole('tab', { name: '已添加' }).click()
    await page.locator('[data-local-id]').nth(1).waitFor()
    await page.getByLabel('搜索资源', { exact: true }).fill('no-match')
    await page.getByText('没有符合条件的资源。').waitFor()
    await page.getByRole('tab', { name: '本地发现' }).click()
    await row('one2').getByText('查看卡片').click()
    await page.getByText('恢复原筛选').waitFor()
    await page.waitForFunction('document.activeElement?.dataset.localId?.endsWith("2")')
    await page.getByText('恢复原筛选').click()
    await page.getByText('没有符合条件的资源。').waitFor()
    await assertLocatorValue(page.getByLabel('搜索资源', { exact: true }), 'no-match')
    await page.getByRole('tab', { name: '本地发现' }).click()
    await row('one1').getByText('查看卡片').click()
    await page.getByText('恢复原筛选').waitFor()
    await page.getByLabel('搜索资源', { exact: true }).fill('skill-1')
    await page.getByText('恢复原筛选').waitFor({ state: 'detached' })
    await page.evaluate('window.removeCard("skill-2")')
    await page.getByRole('tab', { name: '本地发现' }).click()
    await row('one2').getByText('添加到我的资源').waitFor()
    await row('one1').getByText('查看卡片').waitFor()
    await assertLocatorAttribute(page.locator('[data-hit]').first(), 'data-hit', 'one2')
    await captureResourceUi(page, 'discovery-mixed')
    const pendingOnly = page.getByRole('checkbox', { name: '只显示未添加' })
    await pendingOnly.check()
    await assertLocatorCount(page.locator('[data-hit]'), 1)
    await refresh.click()
    await row('one2').getByText('添加到我的资源').waitFor()
    await assertLocatorCount(row('one1'), 0)
    await page.getByRole('tab', { name: '已添加' }).click()
    await page.getByRole('tab', { name: '本地发现' }).click()
    await assertLocatorChecked(pendingOnly, true)
    await row('one2').getByText('添加到我的资源').waitFor()
    await captureResourceUi(page, 'discovery-pending')
    await add('one2')
    await page.getByText('「skill-2」已添加到我的资源', { exact: true }).waitFor()
    await page.getByText('当前范围内的 Skill 均已添加').waitFor()
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
