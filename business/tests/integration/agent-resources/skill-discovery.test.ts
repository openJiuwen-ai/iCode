// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { dispatchSkillDiscovery } from '../../../domain/agent-resources/src/shared/discovery-commands.js'
import { createSkillDiscovery, type SkillDiscoveryDependencies } from '../../../domain/agent-resources/src/client/skill-discovery.js'
import type { AgentSkillLocations } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-locations'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { discoveryPathKey, inspectCustomDirectory, scanSkillDirectory } from '../../../domain/agent-resources/src/client/skill-scan.js'
import { discoveryScope, discoverySettingsStore } from '../../../domain/agent-resources/src/client/discovery-settings.js'
import type { DiscoveryIdentity } from '../../../domain/agent-resources/src/shared/skill-discovery.js'

async function isolated(operation: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'skill-discovery-'))
  try { await operation(root) } finally { await rm(root, { force: true, recursive: true }) }
}
const identity = (subject: string, service = 'a') => ({ contractVersion: 1 as const, subject, serviceBindingId: 'sha256:' + service.repeat(64) })
async function seed(path: string) {
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'SKILL.md'), Buffer.from([0xff, 0x00, 0x30]))
}
function scan(directory: string, signal = new AbortController().signal) {
  return scanSkillDirectory({ directory, locationId: 'test', depth: 2, optional: false, signal })
}
caseTest('本地发现只识别浅层入口，别名与实际根相同，目录联接不展开', {
  category: 'unit', reason: '临时目录包含不可解析的正文、嵌套附件、别名和断链，检查只读发现边界。',
}, () => isolated(async root => {
  const base = join(root, '.agents', 'skills')
  for (const path of ['alpha', 'alpha/reference', 'test/review', 'examples/review', 'a/b/c', '.system/internal', 'node_modules/pkg', '__pycache__/x']) await seed(join(base, path))
  await seed(join(root, 'away', 'nested'))
  await symlink(join(root, 'away'), join(base, 'outside'), 'junction')
  await symlink(join(base, 'alpha'), join(base, 'alias'), 'junction')
  await symlink(join(root, 'missing'), join(base, 'broken'), 'junction')
  const results = await scan(base)
  assert.deepEqual(results.hits.map(hit => hit.name).sort(), ['alias', 'alpha', 'review', 'review'])
  assert.equal(new Set(results.hits.map(hit => hit.rootKey)).size, 3)
  assert.equal(results.problems.length, 1)
  assert.match(results.problems[0], /broken/)
  assert.equal((await scan(join(base, 'alpha'))).hits.length, 1)
  assert.deepEqual((await scan(join(base, 'outside'))).hits.map(hit => hit.name), ['nested'])
  assert.equal((await scan(join(base, '.system'))).hits[0].name, 'internal')
  await assert.rejects(scan(base, AbortSignal.abort()), /abort/i)
  for (const path of [parse(root).root, homedir(), 'relative', join(base, 'alpha', 'SKILL.md')]) await assert.rejects(inspectCustomDirectory(path))
  assert.equal((await inspectCustomDirectory(join(base, 'alias'))).physicalPath, await realpath(join(base, 'alpha')))
}))
caseTest('单起点的第五百个子目录仍可命中，只在另有待查内容时截断', {
  category: 'unit', reason: '用实际目录核对增量枚举预算及边界，不依赖文件系统顺序。',
}, () => isolated(async root => {
  for (let i = 0; i < 500; i += 25) await Promise.all(Array.from({ length: 25 }, (_, j) => seed(join(root, String(i + j)))))
  const complete = await scan(root)
  assert.equal(complete.hits.length, 500)
  assert.equal(complete.truncated, false)
  await seed(join(root, 'extra'))
  const partial = await scan(root)
  assert.equal(partial.hits.length, 500)
  assert.equal(partial.truncated, true)
}))
caseTest('发现设置按服务、账号和明确访客隔离，冲突或切换身份不覆盖旧设置', {
  category: 'unit', reason: '验证临时文件原子提交、损坏数据与跨窗口条件保存。',
}, () => isolated(async root => {
  let active: DiscoveryIdentity = null
  const store = () => discoverySettingsStore(root, active, async () => active)
  const empty = async () => ({ users: [], knownUsers: [], projects: [], custom: [] })
  for (const who of [null, identity('a'), identity('a', 'b'), identity('b')]) {
    active = who
    assert.equal(await store().read(), undefined)
    assert.equal((await store().change(0, empty)).revision, 1)
  }
  const first = store()
  const results = await Promise.allSettled([first.change(1, empty), store().change(1, empty)])
  assert.equal(results.filter(reply => reply.status === 'fulfilled').length, 1)
  assert.equal((await first.read())?.revision, 2)
  await assert.rejects(first.change(2, async () => { active = null; return empty() }), /账号或服务/)
  assert.equal((await store().read())?.revision, 1)
  const dir = join(root, 'discovery-settings')
  assert.equal((await readdir(dir)).filter(name => name.endsWith('.json')).length, 4)
  assert.equal((await readdir(dir)).some(name => name.includes('.part-')), false)
  const file = join(dir, discoveryScope(null) + '.json')
  await writeFile(file, '{"format":2}')
  await assert.rejects(store().change(0, empty), /版本/)
  assert.equal(await readFile(file, 'utf8'), '{"format":2}')
  assert.throws(() => discoveryScope(undefined as unknown as DiscoveryIdentity))
}))

function discoveryFixture(root: string) {
  const agentsRoot = join(root, '.agents')
  const tools: AgentSkillLocations = { users: [], projects: [], failures: [] }
  const state = { active: identity('a') as DiscoveryIdentity, tools, cards: new Map<string, 'excluded' | { cardId: string }>(), queries: 0, offline: false, revoked: false, revision: 1, lifecycle: 'first', submitted: 0 }
  const deps: SkillDiscoveryDependencies = {
    dataDir: join(root, 'data'), agentsRoot,
    async currentIdentity() { return state.active },
    async agents() { return state.tools },
    async projects(who) {
      state.queries++
      if (state.offline) throw new Error('offline')
      return { contractVersion: 1, serviceBindingId: who.serviceBindingId, subject: who.subject, bindings: state.revoked ? [] : [{
        projectId: 'p', projectName: '项目', bindingId: 'b', lifecycleId: state.lifecycle, root: join(root, 'work'), revision: state.revision, valid: true,
      }] }
    },
    async knownRoots() { return state.cards },
    async describe() { return '仅指定候选' },
    async add(candidate) {
      await candidate.verifyBeforeCommit()
      state.submitted++
      return { state: 'added', cardId: 'new' }
    },
  }
  const service = createSkillDiscovery(deps)
  return { service, deps, state, api: service.forIdentity(state.active), shared: join(agentsRoot, 'skills') }
}

caseTest('首次只选择共享及明确接入的目录，关闭后重启不补选，未选位置不进入计划', {
  category: 'unit', reason: '验证只读位置清单、保存范围和未登录隔离，关闭后不读取隐藏目录。',
}, () => isolated(async root => {
  const { api, deps, state, service, shared } = discoveryFixture(root)
  await seed(join(shared, 'one'))
  for (const name of ['known', 'unknown']) {
    const directory = join(root, name)
    await seed(join(directory, 'test'))
    state.tools.users.push({ directory, physicalPath: directory, attached: name === 'known', owners: [{ adapterId: 'test', name }], depth: 1 })
  }
  const plan = await api.plan(false)
  assert.deepEqual(plan.locations.map(row => row.name), ['用户共享目录', 'known'])
  assert.equal(state.queries, 0)
  const settings = await api.settings()
  const other = settings.locations.find(row => row.name === 'unknown')!
  await assert.rejects(api.scan(plan.planId, other.id), /范围/)
  await api.save({ revision: plan.revision, priorSelected: plan.selected, selected: [], custom: [] })
  await assert.rejects(api.scan(plan.planId, plan.selected[0]), /范围/)
  state.tools.users[1].attached = true
  const fresh = join(root, 'fresh')
  state.tools.users.push({ directory: fresh, physicalPath: fresh, attached: true, owners: [{ adapterId: 'fresh', name: 'fresh' }], depth: 1 })
  const restored = await createSkillDiscovery(deps).forIdentity(state.active).plan(false)
  assert.deepEqual(restored.selected, [])
  assert.equal(restored.newUserLocations, 1)
  let toolCalls = 0
  const disabled = await createSkillDiscovery({ ...deps, agents: async () => {
    toolCalls++
    throw new Error('停用后不得自动请求工具目录')
  } }).forIdentity(state.active).plan(false, 'local')
  assert.equal(toolCalls, 0)
  assert.deepEqual(disabled.selected, [])
  assert.deepEqual(disabled.issues, [])
  assert.equal(disabled.pending, false)
  state.active = null
  const queries = state.queries
  assert.equal((await service.forIdentity(null).settings()).locations.length, 4)
  assert.equal(state.queries, queries)
  await assert.rejects(api.settings(), /账号/)
  await assert.rejects(service.forIdentity(null).save({ revision: 1, priorSelected: [], selected: ['fake'], custom: [] }), /范围/)
}))

caseTest('复用结果前按当前卡片过滤，刷新与取消后不接受失效候选', {
  category: 'unit', reason: '验证同一计划的重复扫描、过期范围、伪造候选、原件重定向及提交回调。',
}, () => isolated(async root => {
  const { api, state, deps, shared } = discoveryFixture(root)
  const skill = join(shared, 'one')
  await seed(skill)
  const plan = await api.plan(false), id = plan.selected[0]
  const result = await api.scan(plan.planId, id)
  const hit = result.directories[0].hits[0]
  const ref = { revision: plan.revision, planId: plan.planId, candidateId: hit.candidateId, locationId: id }
  await assert.rejects(api.add({ ...ref, candidateId: 'forged' }), /范围/)
  assert.equal((await api.add(ref)).state, 'added')
  deps.add = async candidate => {
    assert.equal(candidate.entry, skill)
    assert.equal(candidate.physicalRoot, await realpath(skill))
    state.active = null
    await candidate.verifyBeforeCommit()
    throw new Error('不应写入')
  }
  await assert.rejects(api.add(ref), /账号/)
  state.active = identity('a')
  state.cards.set(discoveryPathKey(await realpath(skill)), { cardId: 'existing' })
  await seed(join(shared, 'new'))
  const again = await api.plan(false)
  const cached = await api.scan(again.planId, id)
  assert.deepEqual(cached.directories[0].hits.map(row => row.cardId), ['existing'])
  const fresh = await api.plan(true)
  state.cards.set(hit.rootKey, 'excluded')
  assert.deepEqual((await api.scan(fresh.planId, id)).directories[0].hits.map(row => row.name), ['new'])
  await api.cancel(plan.planId)
  await assert.rejects(api.add(ref), /范围/)
  assert.equal(state.submitted, 1)
}))

caseTest('项目仅查已选绑定约定目录，权限不明保留选择，删除重建或变更修订不继承', {
  category: 'unit', reason: '使用公开成员快照的类型化数据，校验旧计划与提交前的绑定复核。',
}, () => isolated(async root => {
  const { api, state, deps } = discoveryFixture(root)
  await seed(join(root, 'work', '.agents', 'skills', 'visible'))
  await seed(join(root, 'work', 'repo', '.agents', 'skills', 'hidden'))
  const settings = await api.settings(), id = settings.locations.find(row => row.kind === 'project')!.id
  await api.save({ revision: settings.revision, priorSelected: settings.selected, selected: [id], custom: [] })
  const plan = await api.plan(false)
  assert.deepEqual(plan.selected, [id])
  const result = await api.scan(plan.planId, id)
  assert.deepEqual(result.directories.flatMap(row => row.hits.map(hit => hit.name)), ['visible'])
  assert.equal(result.directories[1].missing, true)
  const ref = { candidateId: result.directories[0].hits[0].candidateId, locationId: id, planId: plan.planId, revision: plan.revision }
  deps.add = async candidate => {
    state.lifecycle = 'new'
    await candidate.verifyBeforeCommit()
    throw new Error('不应写入')
  }
  const revoked = await api.add(ref)
  assert.ok(revoked.state === 'failed' && revoked.withdrawn)
  await assert.rejects(api.add(ref), /范围/)
  assert.equal((await api.plan(false)).locations.length, 0)
  state.lifecycle = 'first'
  state.revoked = true
  await assert.rejects(api.scan(plan.planId, id), /范围/)
  state.revoked = false
  state.offline = true
  const unavailable = await api.settings()
  assert.ok(unavailable.projectsUnavailable)
  assert.equal(unavailable.locations.some(row => row.kind === 'project'), false)
  assert.ok(!JSON.stringify(unavailable).includes(JSON.stringify(join(root, 'work')).slice(1, -1)))
  await api.save({ revision: unavailable.revision, priorSelected: unavailable.selected, selected: [], custom: [] })
  state.offline = false
  assert.deepEqual((await api.plan(false)).selected, [id])
  state.revision++
  assert.deepEqual((await api.plan(false)).selected, [])
  const rebound = await api.settings()
  const updated = rebound.locations.find(row => row.kind === 'project')!
  assert.notEqual(updated.id, id)
  await api.save({ revision: rebound.revision, priorSelected: rebound.selected, selected: [updated.id], custom: [] })
  const active = await api.plan(true)
  assert.deepEqual(active.selected, [updated.id])
  assert.equal(active.issues.length, 0)
  await api.save({ revision: active.revision, priorSelected: active.selected, selected: [], custom: [] })
  assert.deepEqual((await api.plan(true)).selected, [])
}))

caseTest('自定义目录别名按账号保存，清空恢复默认名称，修改不改变候选身份', {
  category: 'unit', reason: '通过落盘重读核对旧设置、重命名、无效提交和取消选择后保留别名。保留真实路径用于去重。',
}, () => isolated(async root => {
  const { api, deps, state } = discoveryFixture(root)
  const path = join(root, 'work', 'skills')
  await seed(path)
  const { id } = await api.inspect(path)
  const before = await api.settings()
  await api.save({ revision: before.revision, priorSelected: before.selected, selected: [id], custom: [path] })
  const legacy = await api.plan(true)
  const draft = { revision: legacy.revision, priorSelected: [id], selected: [id], custom: [path] }
  await assert.rejects(api.save({ ...draft, aliases: { invalid: '其他目录' } }), /名称无效/)
  await assert.rejects(api.save({ ...draft, aliases: { [id]: 'a\nb' } }), /名称无效/)
  await api.save({ ...draft, aliases: { [id]: '工作常用' } })
  const restored = createSkillDiscovery(deps).forIdentity(state.active)
  const local = await restored.plan(false, 'local')
  assert.deepEqual(local.locations, [{ ...legacy.locations[0], alias: '工作常用' }])
  assert.deepEqual(local.selected, [id])
  await restored.save({ ...draft, revision: local.revision, selected: [] })
  const inactive = await restored.settings()
  assert.equal(inactive.locations.find(row => row.id === id)?.alias, '工作常用')
  await restored.save({ ...draft, revision: inactive.revision, priorSelected: [], aliases: {} })
  assert.deepEqual((await restored.plan(false)).locations, legacy.locations)
  state.active = identity('b')
  assert.equal((await createSkillDiscovery(deps).forIdentity(state.active).settings()).locations.some(row => row.id === id), false)
}))

caseTest('位置设置和卡片定位共用正式查询条件，取消后旧结果不能再提交', {
  category: 'unit', reason: '同名跨页按 ID 定位，用户新增的自定义入口不能将原入口伪造为页面提交路径。',
}, () => isolated(async root => {
  const { api, service, state } = discoveryFixture(root)
  const source = join(root, 'custom')
  await seed(source)
  const custom = await api.inspect(source)
  const initial = await api.settings()
  await api.save({ revision: initial.revision, priorSelected: initial.selected, custom: [source], selected: [custom.id] })
  const plan = await api.plan(true)
  const result = await api.scan(plan.planId, custom.id)
  const candidate = { planId: plan.planId, revision: plan.revision, locationId: custom.id, candidateId: result.directories[0].hits[0].candidateId }
  const dispatch = (action: string, payload: object) => dispatchSkillDiscovery(service, { action, ...payload, discoveryIdentity: state.active },
    async () => Array.from({ length: 11 }, (_, index) => ({ id: String(index), name: '同名', category: 'skill' })))
  assert.deepEqual(await dispatch('local.discovery.locate', { query: { page: 1, pageSize: 10, category: 'model', keyword: '同名' }, cardId: '0' }), { page: 2, pageSize: 10, keyword: '同名' })
  await assert.rejects(dispatch('local.discovery.add', { candidate: { ...candidate, entry: root } }), /无效/)
  await assert.rejects(dispatch('local.discovery.describe', { candidate: { ...candidate, entry: root } }), /无效/)
  assert.equal(await dispatch('local.discovery.describe', { candidate }), '仅指定候选')
  assert.equal(state.submitted, 0)
  await api.cancel(plan.planId)
  await assert.rejects(dispatch('local.discovery.add', { candidate }), /范围/)
  await assert.rejects(dispatch('local.discovery.describe', { candidate }), /范围/)
  await rm(source, { recursive: true, force: true })
  const unavailable = await api.plan(true)
  assert.deepEqual(unavailable.selected, [custom.id])
  assert.ok((await api.settings()).locations.find(row => row.id === custom.id)?.problem)
  await assert.rejects(api.scan(unavailable.planId, custom.id))
  await seed(source)
  assert.equal((await api.scan(unavailable.planId, custom.id)).directories[0].hits.length, 1)
}))

caseTest('同一位置并发请求复用，取消后即使较慢的卡片读取已完成也不发布结果', {
  category: 'unit', reason: '独立位置可先完成，旧任务不会覆盖新一轮查找。',
}, () => isolated(async root => {
  const { api, deps, shared } = discoveryFixture(root)
  await seed(join(shared, 'slow'))
  const custom = join(root, 'fast')
  await seed(custom)
  const row = await api.inspect(custom)
  const initial = await api.settings()
  const id = initial.selected[0]
  await api.save({ revision: initial.revision, priorSelected: initial.selected, selected: [id, row.id], custom: [custom] })
  const plan = await api.plan(true)
  let release!: () => void, started!: () => void, reads = 0
  const wait = new Promise<void>(done => { release = done })
  const blocked = new Promise<void>(done => { started = done })
  deps.knownRoots = async keys => {
    if (keys[0].endsWith('slow')) { reads++; started(); await wait }
    return new Map()
  }
  const slow = Promise.allSettled([api.scan(plan.planId, id), api.scan(plan.planId, id)])
  await blocked
  try {
    const result = await api.scan(plan.planId, row.id)
    assert.equal(result.directories[0].hits[0].name, 'fast')
    await api.cancel(plan.planId)
  } finally { release() }
  assert.equal(reads, 1)
  assert.deepEqual((await slow).map(item => item.status), ['rejected', 'rejected'])
}))

caseTest('发现与草稿只看元数据，既不读取 Skill 正文也不进入未选根或附件', {
  category: 'unit', reason: '记录文件系统实际调用，守住新增路径、保存和单位置查找各自的读取范围。',
}, t => isolated(async root => {
  const { api, shared } = discoveryFixture(root)
  const first = join(shared, 'listed'), other = join(root, 'unchecked')
  await seed(first); await seed(join(first, 'references', 'deep')); await seed(join(other, 'hidden'))
  const settings = await api.settings()
  const open = t.mock.method(fs, 'open')
  const read = t.mock.method(fs, 'readFile')
  const enumerate = t.mock.method(fs, 'opendir')
  const list = t.mock.method(fs, 'readdir')
  syncBuiltinESMExports()
  try {
    await api.inspect(other)
    await api.save({ revision: settings.revision, priorSelected: settings.selected, selected: settings.selected, custom: [other] })
    await api.settings()
    assert.equal(enumerate.mock.callCount(), 0)
    const plan = await api.plan(false)
    const result = await api.scan(plan.planId, settings.selected[0])
    assert.equal(result.directories[0].hits.length, 1)
    assert.deepEqual(enumerate.mock.calls.map(call => String(call.arguments[0])), [await realpath(shared)])
    assert.equal(list.mock.callCount(), 0)
    for (const operation of [...open.mock.calls, ...read.mock.calls]) {
      const path = String(operation.arguments[0])
      assert.ok(!path.startsWith(shared) && !path.startsWith(other), path)
    }
  } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
}))

caseTest('保存时项目确认失败或工具暂时消失，也不会恢复用户明确取消的选择', {
  category: 'unit', reason: '弹窗打开时有权限，提交时无法再列出位置，用户取消全部后重新接入不自动启用。',
}, () => isolated(async root => {
  const { api, state } = discoveryFixture(root)
  const tool = { directory: root, physicalPath: root, owners: [{ adapterId: 'synthetic', name: '临时工具' }], depth: 1 as const, attached: true }
  state.tools.users.push(tool)
  const initial = await api.settings()
  await api.save({ revision: initial.revision, priorSelected: initial.selected, custom: [], selected: initial.locations.map(row => row.id) })
  const previouslyVisible = await api.settings()
  assert.equal(previouslyVisible.selected.length, 3)
  state.offline = true
  state.tools.users = []
  await api.save({ revision: previouslyVisible.revision, priorSelected: previouslyVisible.selected, custom: [], selected: [] })
  state.offline = false
  state.tools.users.push(tool)
  assert.deepEqual((await api.plan(true)).selected, [])
}))

caseTest('位置扫描在途时成员权限撤销，撤下旧入口并保留其他来源', {
  category: 'unit', reason: '在读取卡片索引时改变权限，不得返回原路径、保留候选或复用撤销前的缓存。',
}, () => isolated(async root => {
  const { api, state, deps, shared } = discoveryFixture(root)
  const directory = join(root, 'work', '.agents', 'skills')
  await seed(join(directory, 'private-skill'))
  await seed(join(shared, 'public-skill'))
  const initial = await api.settings()
  const project = initial.locations.find(item => item.kind === 'project')!
  await api.save({ revision: initial.revision, priorSelected: initial.selected, custom: [], selected: [...initial.selected, project.id] })
  const plan = await api.plan(false)
  deps.knownRoots = async () => { state.revoked = true; return new Map() }
  const first = await api.scan(plan.planId, project.id)
  assert.match(first.withdrawn!, /权限/)
  assert.deepEqual(first.directories, [])
  await assert.rejects(api.scan(plan.planId, project.id), /范围/)
  assert.equal((await api.scan(plan.planId, initial.selected[0])).directories[0].hits.length, 1)
  state.revoked = false
  deps.knownRoots = async () => new Map()
  await seed(join(directory, 'later'))
  const next = await api.plan(false)
  assert.equal((await api.scan(next.planId, project.id)).directories[0].hits.length, 2)
}))

caseTest('已保存的本机位置先返回，工具位置核验延迟不阻塞操作，取消会终止后续补全', {
  category: 'unit', reason: '按同一计划号分批核实位置，验证首批可独立扫描和添加，补全不重扫，不接受迟到计划。',
}, () => isolated(async root => {
  const { api, shared, deps, state } = discoveryFixture(root)
  await seed(join(shared, 'early'))
  const attached = join(root, 'attached')
  state.tools.users.push({ directory: attached, physicalPath: attached, attached: true, owners: [{ adapterId: 'test', name: '工具' }], depth: 1 })
  const initial = await api.settings()
  assert.equal(initial.selected.length, 2)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  deps.agents = async () => { await pending; return state.tools }
  const first = await api.plan(true, 'local')
  assert.ok(first.pending)
  assert.deepEqual(first.selected, initial.selected.slice(0, 1))
  const completion = api.plan(true, { resume: first.planId })
  const dropped = await api.plan(true, 'local')
  const cancelled = assert.rejects(api.plan(true, { resume: dropped.planId }), /范围|abort/i)
  await api.cancel(dropped.planId)
  const { directories } = await api.scan(first.planId, first.selected[0])
  const candidate = { planId: first.planId, revision: first.revision, candidateId: directories[0].hits[0].candidateId, locationId: first.selected[0] }
  const add = deps.add
  deps.add = async (record, confirmation) => {
    release()
    await completion
    return add(record, confirmation)
  }
  assert.equal((await api.add(candidate)).state, 'added')
  const full = await completion
  await cancelled
  assert.equal(full.planId, first.planId)
  assert.deepEqual(full.selected, initial.selected)
  assert.equal((await api.add(candidate)).state, 'added')
  await assert.rejects(api.plan(true, { resume: first.planId }), /范围/)
}))
