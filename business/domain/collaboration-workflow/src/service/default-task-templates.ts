// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NodeStandard, WorkflowDefinition } from '../contract.js'
import { validateSource, validateHistoricalBuiltinSource } from '../shared/validate.js'

const standards = {
  work: ['处理任务', '理解目标和已有依据，完成具体事项', '目标达成，留下可查看的结果'],
  analysis: ['分析需求', '明确目标、范围、验收标准及关键疑问', '信息足够支持实施，后续工作安排清楚'],
  develop: ['开发实现', '按需求实现，完成必要自检', '实现可定位，自检通过，遗留事项已说明'],
  verify: ['验证结果', '对照验收标准检查实现', '验收通过，留下验证结论和必要依据'],
  diagnose: ['定位问题', '确认现象、影响范围，分析原因', '有证据支持问题原因和修复方向'],
  repair: ['修复问题', '完成修复，检查相关影响', '修复可定位，必要自检通过'],
  regression: ['回归验证', '验证原问题及受影响的相关功能', '原问题已解决，相关验证通过'],
} as const
type StandardKey = keyof typeof standards

function standard(key: StandardKey): NodeStandard {
  const [purpose, guidance, completion] = standards[key]
  return { id: `builtin.standard.${key}`, version: '1.0.0', purpose, roles: { responsible: ['任务负责人'], participants: [], confirmers: [] }, inputs: {}, outputs: {}, configuration: {}, guidance: [guidance], completion: [completion], confirmation: [], display: { icon: 'work', fields: [] } }
}

function definition(id: string, title: string, typeKey: string, keys: StandardKey[], expansion: string, staged = false): WorkflowDefinition {
  const entries = keys.map(standard)
  if (staged) {
    entries[0].version = '1.1.0'
    entries[0].guidance.push(expansion, '本节点完成只代表分析或定位工作完成；整项任务仍须完成后续必需节点，核对任务目标和完成标准。完成时留下简短结论和必要结果引用。')
  } else {
    entries[0].guidance.push(expansion, '初始节点直接结束任务前，须确认整个任务目标已达成；仅分析或定位完成而仍需实施时先展开后续工作。完成时留下简短结论和必要结果引用。')
  }
  const nodeKeys = staged ? keys : keys.slice(0, 1)
  return { schemaVersion: 1, id, title, taskTypes: [typeKey], standards: entries, nodes: nodeKeys.map((key, index) => ({ id: key, title: entries[index].purpose, standard: { id: entries[index].id, version: entries[index].version }, configuration: {}, join: 'all', inputs: {} })), edges: nodeKeys.slice(1).map((key, index) => ({ id: `${nodeKeys[index]}-${key}`, from: nodeKeys[index], to: key, kind: 'dependency', label: '完成后继续' })) }
}


function analysisDefinition(typeKey: 'default' | 'feature' | 'bug', withDeliverables = false): WorkflowDefinition {
  const guidance = typeKey === 'bug' ? '核实问题现象、影响范围和已有证据，明确修复方向。' : typeKey === 'feature' ? '明确需求目标、范围、验收标准与关键疑问。' : '理解任务目标与已有结论，明确范围和完成标准。'
  const analysis: NodeStandard = {
    id: 'builtin.standard.task-analysis',
    version: withDeliverables ? '1.1.0' : '1.0.0',
    nodeType: 'task-analysis',
    purpose: '任务分析',
    roles: { responsible: ['任务负责人'], participants: [], confirmers: [] },
    inputs: {},
    outputs: {},
    ...(withDeliverables && typeKey === 'feature' ? {
      deliverables: [{
        key: 'prd',
        name: 'PRD 文档',
        kind: 'material' as const,
        required: true,
        description: '需求目标、范围、方案要点与验收标准文档，须发布为任务材料并关联到本次采纳成果',
      }],
    } : {}),
    configuration: {},
    guidance: [
      '确认目标、范围、完成标准以及后续实际流程；已有创建结论直接采用，不重复询问。',
      '简单任务可快速确认沿用当前流程；需要后续工作时按实际结论细化依赖、并行和汇合。',
      ...(withDeliverables && typeKey === 'feature' ? ['分析定稿后须将 PRD 发布为任务材料并按 deliverableKey=prd 关联到本次采纳成果，供下游开发与验证按需查阅。'] : []),
    ],
    completion: [
      withDeliverables && typeKey === 'feature'
        ? '任务目标、范围、完成标准已明确；显式确认当前后续流修订，并已发布关联 PRD 材料（或由有权 Owner 显式豁免）。'
        : '任务目标、范围、完成标准已明确；显式确认当前后续流修订。',
    ],
    confirmation: ['细化使用任务内流程修订，不自动修改公共模板。'],
    display: { icon: 'work', fields: [] },
  }
  const keys: StandardKey[] = typeKey === 'feature' ? ['develop', 'verify'] : typeKey === 'bug' ? ['repair', 'regression'] : []
  const rest = keys.map(key => {
    const item = standard(key)
    if (withDeliverables && typeKey === 'feature' && key === 'verify') {
      item.version = '1.1.0'
      item.deliverables = [{
        key: 'verification-report',
        name: '验证报告',
        kind: 'material',
        required: false,
        description: '自动化测试输出、关键截图或验收记录材料（按需发布并关联到采纳成果）',
      }]
    }
    return item
  })
  const nodes: WorkflowDefinition['nodes'] = [{ id: 'analysis', title: '任务分析', standard: { id: analysis.id, version: analysis.version }, configuration: {}, join: 'all', inputs: {} }, ...keys.map((key, index) => ({ id: key, title: rest[index].purpose, standard: { id: rest[index].id, version: rest[index].version }, configuration: {}, join: 'all' as const, inputs: {} }))]
  analysis.configuration = { taskGuidance: { type: 'string', required: true, description: '按任务类别采用的分析指导' } }
  nodes[0].configuration = { taskGuidance: guidance }
  return { schemaVersion: 1, id: `builtin.task.${typeKey}`, title: typeKey === 'default' ? '直接处理' : typeKey === 'feature' ? '分步推进 · 功能开发' : '分步推进 · 问题修复', taskTypes: [typeKey], standards: [analysis, ...rest], nodes, edges: nodes.slice(1).map((node, index) => ({ id: `${nodes[index].id}-${node.id}`, from: nodes[index].id, to: node.id, kind: 'dependency', label: '完成后继续' })) }
}

const prReviewMergeStandard: NodeStandard = {
  id: 'builtin.standard.pr-review-merge',
  version: '1.0.0',
  purpose: 'PR 审查与合入',
  roles: { responsible: ['任务负责人'], participants: [], confirmers: [] },
  inputs: {},
  outputs: {
    reviewOutcome: {
      type: 'string',
      required: false,
      description: 'PR 审查与最终回归结论（merged 或 rework）',
    },
  },
  deliverables: [{
    key: 'final-regression',
    name: '最终回归证据',
    kind: 'material',
    required: false,
    description: '基于最终提交的回归结论、报告链接或截图（按需上传并关联到 PR）',
  }],
  configuration: {},
  guidance: [
    '执行提交前通用自检并提交 PR（尽量收敛在单个 PR 内）。',
    '先收敛代码 Review，处理全部自检与审查反馈。',
    '基于最终提交完成最终回归（CI 门禁与适用范围的真实 E2E 回归，不复用修改前的旧结果）。',
    '将最终回归结果关联到 PR 上，等待有合入权限的 Owner 审查通过并合入主分支。',
  ],
  completion: [
    'Review 意见全部收敛，基于最终 HEAD 的回归通过并已关联到 PR，对应 PR 已审查通过并合入主分支。',
  ],
  confirmation: [],
  display: { icon: 'work', fields: [] },
}

function engineeringDefinition(typeKey: 'default' | 'feature' | 'bug'): WorkflowDefinition {
  if (typeKey === 'default') {
    const work: NodeStandard = {
      id: 'builtin.standard.direct-work',
      version: '1.0.0',
      purpose: '直接处理',
      roles: { responsible: ['任务负责人'], participants: [], confirmers: [] },
      inputs: {},
      outputs: {},
      configuration: {},
      guidance: [
        '直接完成文档修订、配置调整、技术调研或小改动，并确认必要基础检查通过。',
        '处理过程中如发现复杂度上升，可直接切换任务类型升级为「功能开发」或「问题修复」。',
      ],
      completion: [
        '改动或结论可定位（PR / 提交 / 说明），基础检查通过。',
      ],
      confirmation: [],
      display: { icon: 'work', fields: [] },
    }
    return {
      schemaVersion: 1,
      id: 'builtin.task.default',
      title: '通用任务',
      taskTypes: ['default'],
      standards: [work],
      nodes: [{ id: 'work', title: work.purpose, standard: { id: work.id, version: work.version }, configuration: {}, join: 'all', inputs: {} }],
      edges: [],
    }
  }
  if (typeKey === 'feature') {
    const analysis: NodeStandard = {
      id: 'builtin.standard.feature-analysis',
      version: '1.0.0',
      nodeType: 'task-analysis',
      purpose: '需求与方案分析',
      roles: { responsible: ['任务负责人'], participants: [], confirmers: [] },
      inputs: {},
      outputs: {},
      deliverables: [{
        key: 'design-doc',
        name: '方案 / Spec / E2E 场景分析',
        kind: 'material',
        required: false,
        description: '大需求或需跨领域决策时按需上传方案说明、Spec 或 E2E 场景分析材料',
      }],
      configuration: {},
      guidance: [
        '明确业务目标、范围边界、代码落盘目录与架构约束（遵循项目规范），判断是否涉及跨端协议兼容与组件升版。',
        '完成验证与 E2E 场景分析：明确需补齐的单测/集成用例，以及真实 E2E 回归计划（现有用例是否可回归、是否需新增或调整；不涉及实机/E2E 时说明原因）。',
        '需要拍板或跨领域协调的事项在此步找项目 Owner 确认；复杂需求可在当前任务内展开并行开发节点。',
      ],
      completion: [
        '目标、范围、验收标准与测试/E2E 回归计划已明确，并显式确认当前后续流程。',
      ],
      confirmation: [
        '任务内细化流程不自动修改公共模板。',
      ],
      display: { icon: 'work', fields: [] },
    }
    const developVerify: NodeStandard = {
      id: 'builtin.standard.develop-verify',
      version: '1.0.0',
      purpose: '开发与回归验证',
      roles: { responsible: ['任务负责人'], participants: [], confirmers: [] },
      inputs: {},
      outputs: {},
      deliverables: [{
        key: 'verification-report',
        name: '开发期验证与回归记录',
        kind: 'material',
        required: false,
        description: '本地测试输出、实机验证记录或关键截图（按需上传）',
      }],
      configuration: {},
      guidance: [
        '按方案编码：遵守项目目录、依赖与代码规范，禁止未授权 fallback。',
        '补齐单测/集成测试及分析阶段确定的 E2E 用例。',
        '完成本地必要检查与测试，以及适用范围的真实 E2E / 回归验证。',
      ],
      completion: [
        '实现可定位，新增/调整用例已就位，开发期本地与回归验证通过。',
      ],
      confirmation: [],
      display: { icon: 'work', fields: [] },
    }
    const prReviewMerge = structuredClone(prReviewMergeStandard)
    return {
      schemaVersion: 1,
      id: 'builtin.task.feature',
      title: '功能开发',
      taskTypes: ['feature'],
      standards: [analysis, developVerify, prReviewMerge],
      nodes: [
        { id: 'analysis', title: analysis.purpose, standard: { id: analysis.id, version: analysis.version }, configuration: {}, join: 'all', inputs: {} },
        { id: 'develop-verify', title: developVerify.purpose, standard: { id: developVerify.id, version: developVerify.version }, configuration: {}, join: 'all', inputs: {} },
        { id: 'pr-review-merge', title: prReviewMerge.purpose, standard: { id: prReviewMerge.id, version: prReviewMerge.version }, configuration: {}, join: 'all', inputs: {} },
      ],
      edges: [
        { id: 'analysis-to-develop', from: 'analysis', to: 'develop-verify', kind: 'dependency', label: '方案与回归计划确认后进入开发' },
        { id: 'develop-to-pr', from: 'develop-verify', to: 'pr-review-merge', kind: 'dependency', label: '开发与回归验证完成后进入 PR 审查' },
        { id: 'pr-rework-develop', from: 'pr-review-merge', to: 'develop-verify', kind: 'rework', label: 'Review 或最终回归未通过，返工修复', condition: { nodeId: 'pr-review-merge', output: 'reviewOutcome', equals: 'rework' } },
      ],
    }
  }
  const analysis: NodeStandard = {
    id: 'builtin.standard.bug-analysis',
    version: '1.0.0',
    nodeType: 'task-analysis',
    purpose: '定位与根因分析',
    roles: { responsible: ['任务负责人'], participants: [], confirmers: [] },
    inputs: {},
    outputs: {},
    deliverables: [{
      key: 'root-cause-note',
      name: '根因分析与定位证据',
      kind: 'material',
      required: false,
      description: '日志、Trace 片段、复现步骤或根因说明（按需上传）',
    }],
    configuration: {},
    guidance: [
      '核实现象、复现条件、版本/环境与影响范围，给出有证据的根因结论（日志 / Trace / 源码定位），严禁未查根因直接以静默 fallback 掩盖。',
      '完成回归与 E2E 覆盖分析：明确需补齐的最小复现用例，以及现有 E2E 能否回归或是否需新增。',
      '涉及跨模块改动或需申请 fallback 例外时在此步找项目 Owner 确认。',
    ],
    completion: [
      '根因证据、影响范围、修复方向与回归/E2E 补测计划已明确，并显式确认当前后续流程。',
    ],
    confirmation: [
      '任务内细化流程不自动修改公共模板。',
    ],
    display: { icon: 'work', fields: [] },
  }
  const repairVerify: NodeStandard = {
    id: 'builtin.standard.repair-verify',
    version: '1.0.0',
    purpose: '修复与回归验证',
    roles: { responsible: ['任务负责人'], participants: [], confirmers: [] },
    inputs: {},
    outputs: {},
    deliverables: [{
      key: 'verification-report',
      name: '修复期复现与回归记录',
      kind: 'material',
      required: false,
      description: '最小复现测试对比、本地验证或实机回归记录（按需上传）',
    }],
    configuration: {},
    guidance: [
      '按根因完成修复，遵守架构边界并禁止未授权 fallback。',
      '补齐最小复现回归用例并执行必要本地测试。',
      '完成适用范围的真实 E2E / 实机复验，确认原问题现象消除且未引入回归。',
    ],
    completion: [
      '修复可定位，复现回归用例通过，原问题现象消除且未引入回归。',
    ],
    confirmation: [],
    display: { icon: 'work', fields: [] },
  }
  const prReviewMerge = structuredClone(prReviewMergeStandard)
  return {
    schemaVersion: 1,
    id: 'builtin.task.bug',
    title: '问题修复',
    taskTypes: ['bug'],
    standards: [analysis, repairVerify, prReviewMerge],
    nodes: [
      { id: 'analysis', title: analysis.purpose, standard: { id: analysis.id, version: analysis.version }, configuration: {}, join: 'all', inputs: {} },
      { id: 'repair-verify', title: repairVerify.purpose, standard: { id: repairVerify.id, version: repairVerify.version }, configuration: {}, join: 'all', inputs: {} },
      { id: 'pr-review-merge', title: prReviewMerge.purpose, standard: { id: prReviewMerge.id, version: prReviewMerge.version }, configuration: {}, join: 'all', inputs: {} },
    ],
    edges: [
      { id: 'analysis-to-repair', from: 'analysis', to: 'repair-verify', kind: 'dependency', label: '根因与回归计划确认后进入修复' },
      { id: 'repair-to-pr', from: 'repair-verify', to: 'pr-review-merge', kind: 'dependency', label: '修复与回归验证完成后进入 PR 审查' },
      { id: 'pr-rework-repair', from: 'pr-review-merge', to: 'repair-verify', kind: 'rework', label: 'Review 或最终回归未通过，返工修复', condition: { nodeId: 'pr-review-merge', output: 'reviewOutcome', equals: 'rework' } },
    ],
  }
}

const definitions = [
  { typeKey: 'default', typeName: '普通任务', mode: 'direct', version: '1.0.0', revision: 1, definition: definition('builtin.task.default', '直接处理', 'default', ['work'], '需要时按实际工作拆分；简单任务可在初始节点直接完成。') },
  { typeKey: 'feature', typeName: '功能开发', mode: 'staged', version: '1.0.0', revision: 1, definition: definition('builtin.task.feature', '分步推进 · 功能开发', 'feature', ['analysis', 'develop', 'verify'], '参考分析需求、开发实现、验证结果，按实际分析结果展开；独立工作可并行，最后汇合验证。') },
  { typeKey: 'bug', typeName: '问题修复', mode: 'staged', version: '1.0.0', revision: 1, definition: definition('builtin.task.bug', '分步推进 · 问题修复', 'bug', ['diagnose', 'repair', 'regression'], '参考定位问题、修复问题、回归验证，按实际分析结果展开；独立工作可并行，最后汇合验证。') },
  { typeKey: 'feature', typeName: '功能开发', mode: 'staged', version: '1.1.0', revision: 2, definition: definition('builtin.task.feature', '分步推进 · 功能开发', 'feature', ['analysis', 'develop', 'verify'], '按分析需求、开发实现、验证结果依次推进；可按实际工作增加节点、并行分支和依赖，最后汇合验证。', true) },
  { typeKey: 'bug', typeName: '问题修复', mode: 'staged', version: '1.1.0', revision: 2, definition: definition('builtin.task.bug', '分步推进 · 问题修复', 'bug', ['diagnose', 'repair', 'regression'], '按定位问题、修复问题、回归验证依次推进；可按实际工作增加节点、并行分支和依赖，最后汇合验证。', true) },
  { typeKey: 'default', typeName: '普通任务', mode: 'direct', version: '2.0.0', revision: 2, definition: analysisDefinition('default') },
  { typeKey: 'feature', typeName: '功能开发', mode: 'staged', version: '2.0.0', revision: 3, definition: analysisDefinition('feature') },
  { typeKey: 'feature', typeName: '功能开发', mode: 'staged', version: '2.1.0', revision: 4, definition: analysisDefinition('feature', true) },
  { typeKey: 'bug', typeName: '问题修复', mode: 'staged', version: '2.0.0', revision: 3, definition: analysisDefinition('bug') },
  { typeKey: 'default', typeName: '通用任务', mode: 'direct', version: '3.0.0', revision: 3, definition: engineeringDefinition('default') },
  { typeKey: 'feature', typeName: '功能开发', mode: 'staged', version: '3.0.0', revision: 5, definition: engineeringDefinition('feature') },
  { typeKey: 'bug', typeName: '问题修复', mode: 'staged', version: '3.0.0', revision: 4, definition: engineeringDefinition('bug') },
] as const

export const initialTaskTemplateVersions = definitions.map(item => {
  const source = `export default defineWorkflow(${JSON.stringify(item.definition, null, 2)});\n`
  const result = item.version.startsWith('1.') ? validateHistoricalBuiltinSource(source) : validateSource(source)
  if (!result.valid) throw new Error(`Invalid initial task template ${item.definition.id}: ${JSON.stringify(result.diagnostics)}`)
  return { typeKey: item.typeKey, typeName: item.typeName, mode: item.mode, version: item.version, revision: item.revision, source, manifest: result.manifest }
})

export const initialTaskTemplates = initialTaskTemplateVersions.filter(item => !initialTaskTemplateVersions.some(next => next.typeKey === item.typeKey && next.revision > item.revision))
