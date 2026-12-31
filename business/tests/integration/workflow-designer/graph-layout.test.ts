// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { NODE_HEIGHT, NODE_WIDTH, edgeLabel, layoutGraph } from '../../../domain/workflow-designer/src/client/ui/ui-graph.js'
import type { EngineManifest } from '../../../domain/workflow-designer/src/contract.js'

const LOOP_BODY = ['open_round', 'brief', 'write_tour', 'join:review', 'review']

const manifest: EngineManifest = {
  schema_version: 1, title: '循环样例', description: null, start: 'read_request', outputs: ['render'],
  nodes: [
    { id: 'read_request', kind: 'python', parent_loop: null, timeout: 300, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'read_request', arity: 1, async: false }, loop: null },
    { id: 'prep', kind: 'python', parent_loop: null, timeout: 300, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'prep', arity: 1, async: false }, loop: null },
    { id: 'open_round', kind: 'python', parent_loop: 'refine', timeout: 300, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'open_round', arity: 2, async: false }, loop: null },
    { id: 'brief', kind: 'python', parent_loop: 'refine', timeout: 300, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'brief', arity: 1, async: false }, loop: null },
    { id: 'write_tour', kind: 'agent', parent_loop: 'refine', timeout: null, retry: { max_attempts: 2, backoff: 5 }, agent: { profile: 'QA', model: null, instructions_suffix: null }, callable: null, loop: null },
    { id: 'join:review', kind: 'join', parent_loop: 'refine', timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'keep_round_state', arity: 1, async: false }, loop: null },
    { id: 'review', kind: 'python', parent_loop: 'refine', timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'review', arity: 2, async: true }, loop: null },
    { id: 'refine', kind: 'loop', parent_loop: null, timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: null, loop: { entry: 'open_round', exit: 'review', body: LOOP_BODY, until: 'topic_settled', max_iterations: 2, on_exhausted: 'continue' } },
    { id: 'render', kind: 'python', parent_loop: null, timeout: 300, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'render', arity: 1, async: false }, loop: null },
  ],
  edges: [
    { id: 'read_request->prep', src: 'read_request', dst: 'prep', conditional: false, predicate: null, switch: null },
    { id: 'prep->refine', src: 'prep', dst: 'refine', conditional: true, predicate: 'wants_deep', switch: null },
    { id: 'refine->render', src: 'refine', dst: 'render', conditional: false, predicate: null, switch: null },
    { id: 'open_round->brief', src: 'open_round', dst: 'brief', conditional: false, predicate: null, switch: null },
    { id: 'brief->write_tour', src: 'brief', dst: 'write_tour', conditional: false, predicate: null, switch: null },
    { id: 'open_round->join:review', src: 'open_round', dst: 'join:review', conditional: false, predicate: null, switch: null },
    { id: 'write_tour->join:review', src: 'write_tour', dst: 'join:review', conditional: false, predicate: null, switch: null },
    { id: 'join:review->review', src: 'join:review', dst: 'review', conditional: false, predicate: null, switch: null },
  ],
  warnings: [],
}

const boxes = (layout: ReturnType<typeof layoutGraph>, id: string) => {
  const point = layout.positions.get(id)!
  return { left: point.x, top: point.y, right: point.x + NODE_WIDTH, bottom: point.y + NODE_HEIGHT }
}
const overlaps = (a: { left: number; top: number; right: number; bottom: number }, b: { left: number; top: number; right: number; bottom: number }) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top

caseTest('a loop body is laid out inside its container and no outsider lands in it', {
  category: 'unit',
  reason: '§9.1: the loop node is one placeholder item in the outer column (it takes the height it needs), while its body is a separate sub-graph rooted at loop.entry. Body nodes must sit inside the container rectangle, and no other node may overlap that rectangle — otherwise the container is drawn around whatever happens to be there.',
}, () => {
  const layout = layoutGraph(manifest)
  const region = layout.regions.get('refine')
  assert.ok(region, '循环节点必须有容器矩形')

  for (const id of LOOP_BODY) {
    const box = boxes(layout, id)
    assert.ok(box.left >= region!.x + region!.padding, `${id} 太靠左`)
    assert.ok(box.right <= region!.x + region!.width, `${id} 超出容器右边界`)
    assert.ok(box.top >= region!.y + region!.headerHeight + region!.padding, `${id} 落在标题带里`)
    assert.ok(box.bottom <= region!.y + region!.height, `${id} 超出容器下边界`)
  }

  assert.ok(region!.height >= region!.headerHeight + region!.padding * 2 + NODE_HEIGHT, `容器高度不足：${region!.height}`)
  assert.ok(region!.width >= NODE_WIDTH * 3, `容器宽度要覆盖体内的列：${region!.width}`)

  const rect = { left: region!.x, top: region!.y, right: region!.x + region!.width, bottom: region!.y + region!.height }
  for (const node of manifest.nodes) {
    if (node.id === 'refine' || LOOP_BODY.includes(node.id)) continue
    assert.ok(!overlaps(boxes(layout, node.id), rect), `${node.id} 不该落进循环容器`)
  }

  const loop = layout.positions.get('refine')!
  assert.equal(loop.x, region!.x)
  assert.equal(loop.y, region!.y)
  assert.ok(layout.positions.get('prep')!.x < loop.x, '容器排在它的上游右边')
  assert.ok(layout.positions.get('render')!.x > loop.x, '容器排在它的下游左边')

  for (const edge of manifest.edges) {
    if (!LOOP_BODY.includes(edge.src) || !LOOP_BODY.includes(edge.dst)) continue
    const from = boxes(layout, edge.src)
    const to = boxes(layout, edge.dst)
    for (const box of [from, to]) {
      assert.ok(box.left >= region!.x && box.right <= region!.x + region!.width, `${edge.id} 的端点跑出容器`)
      assert.ok(box.top >= region!.y && box.bottom <= region!.y + region!.height, `${edge.id} 的端点跑出容器`)
    }
  }

  const entry = layout.positions.get('open_round')!
  const brief = layout.positions.get('brief')!
  const reviewPoint = layout.positions.get('review')!
  assert.ok(entry.x < brief.x && brief.x < reviewPoint.x, '体内按它自己的边分层')
})

caseTest('a loop whose body is empty degrades to a plain node instead of an empty container', {
  category: 'unit',
  reason: 'A loop node without body members (or whose body members are missing from the manifest) must not produce a container rectangle around nothing — it has to fall back to being an ordinary node in the outer layout.',
}, () => {
  const degenerate: EngineManifest = {
    ...manifest,
    nodes: manifest.nodes.filter(node => node.id === 'refine').map(node => ({ ...node, loop: { ...node.loop!, body: [] } })),
    edges: [],
    start: 'refine',
    outputs: ['refine'],
  }
  const layout = layoutGraph(degenerate)
  assert.equal(layout.regions.size, 0, '空体的循环不该有容器矩形')
  assert.deepEqual(layout.positions.get('refine'), { x: 0, y: 0 })
})

caseTest('switch case edges carry their predicate while the default edge says 默认', {
  category: 'unit',
  reason: '§9.2: a switch is read branch by branch, so every case edge has to show its own predicate. Labelling them all with the switch group (the source node id) made the branches indistinguishable, unlike the engine\'s own diagram which labels the case and leaves the default bare.',
}, () => {
  const base = { id: 'plan->fan_out', src: 'plan', dst: 'fan_out', conditional: true, predicate: 'wants_deep' as string | null }
  assert.equal(edgeLabel({ ...base, switch: { group: 'plan', position: 0, default: false } }), 'wants_deep')
  assert.equal(edgeLabel({ ...base, predicate: null, switch: { group: 'plan', position: null, default: true } }), '默认')
  assert.equal(edgeLabel({ ...base, switch: null }), 'wants_deep')
  assert.equal(edgeLabel({ ...base, conditional: false, predicate: null, switch: null }), '')
  assert.equal(edgeLabel({ ...base, conditional: true, predicate: null, switch: null }), '条件')
})

caseTest('a loop whose members are all missing from the manifest leaves no empty frame', {
  category: 'unit',
  reason: 'The container exists to wrap its members: if the manifest names body members that are not in the node list (or names none), there is nothing to wrap — drawing a frame around nothing is a lie about the graph, so the loop has to degrade to a plain node.',
}, () => {
  const ghost: EngineManifest = {
    ...manifest,
    nodes: manifest.nodes.map(node => (node.id === 'refine'
      ? { ...node, loop: { ...node.loop!, body: ['ghost'] } }
      : node)),
    edges: manifest.edges.filter(edge => edge.src !== 'refine' && edge.dst !== 'refine'),
    start: 'prep',
    outputs: ['refine'],
  }
  const layout = layoutGraph(ghost)
  assert.equal(layout.regions.size, 0, '体内节点都不存在时不该画空容器')
  assert.ok(layout.positions.has('refine'), '循环本体仍要有一个位置（退化成普通节点）')
})
