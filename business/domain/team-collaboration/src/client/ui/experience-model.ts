// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeliverableWaiver, TaskExternalSourceProjection, TaskFacetsSummary, TaskFlowDefinition, TaskImpact, TaskImpactSelection, TaskListFilterInput, TaskListSummary, TaskPriority, TaskTemplateRef } from '../../../contracts/task-kernel.js';
export type { TaskImpact };
import type {
  ExperienceMember,
  ExperienceSource,
  ExperienceWorkflow,
  ProjectExperienceInput,
  WorkflowTrialInput,
} from "@icode-teams/plugin-sdk/ui/workspace";

export function experienceMemberName(
  members: readonly ExperienceMember[],
  id: string,
  role: string,
  people?: Readonly<Record<string, string>>,
): string {
  const active = members.find(member => member.id === id)?.name.trim();
  if (active) return active;
  const historical = people?.[id]?.trim();
  if (historical) return `${historical}（已移出）`;
  return role;
}

export function canManageTask(
  input: ProjectExperienceInput,
  task?: Pick<PreviewTask, 'owner'> | null,
): boolean {
  return (
    input.access === 'owner' ||
    (input.access !== 'public' && Boolean(task?.owner) && task!.owner === input.actor.id)
  );
}

export function canDecideNode(
  input: ProjectExperienceInput,
  task?: Pick<PreviewTask, 'owner'> | null,
  node?: Pick<PreviewNode, 'owner'> | null,
): boolean {
  return (
    canManageTask(input, task) ||
    (input.access !== 'public' && Boolean(node?.owner) && node!.owner === input.actor.id)
  );
}

export type WorkStatus = "待开始" | "进行中" | "阻塞" | "已完成" | "不适用";
export interface Requirement {
  requestId?: string;
  version: number;
  goal: string;
  scope: string;
  criteria: string;
  reason?: string;
  impacts?: TaskImpactSelection[];
  author: string;
  at: string;
}
export interface Submission {
  id: string;
  author: string;
  sessionId: string;
  text: string;
  basis: number;
  at: string;
  kind: "成员" | "iCode 预览" | "CLI 预览";
  roundId?: string;
}
export interface PreviewSession {
  id: string;
  owner: string;
  title: string;
  status: "可接续" | "不可恢复";
  at: string;
  basis: number;
}
export interface PreviewNode {
  applicability?: import("./experience-applicability-model.js").ApplicabilityProjection;
  id: string;
  roundId?: string;
  round?: number;
  title: string;
  instructions: string;
  owner: string;
  status: WorkStatus;
  submissions: Submission[];
  adopted?: string;
  sessions: PreviewSession[];
  requested?: { author: string; status: WorkStatus; resultId?: string };
  completions?: { resultId: string; basis: number; confirmedBy: string; at: string; materials?: Array<{ materialId: string; version: number }>; waivedDeliverables?: DeliverableWaiver[] }[];
  handoff?: {
    author: string;
    delivered: string;
    unresolved: string;
    next: string;
  };
  feedback?: string;
}
export interface Material {
  version?: number;
  id: string;
  title: string;
  url: string;
  author: string;
  at: string;
  nodeId?: string;
  submissionId?: string;
  deliverableKey?: string;
  links?: Array<{ linkId?: string; roundId?: string; nodeId?: string; submissionId?: string; deliverableKey?: string; current?: boolean }>;
  sourcePath?: string;
  file?: { sizeBytes: number; sha256: string; contentType: string };
  kind: "文件" | "仓库" | "链接" | "PR";
  size?: number;
}
export interface ProcessEntry {
  id: string;
  title?: string;
  kind?: string;
  author: string;
  text: string;
  at: string;
  nodeId?: string;
  roundId?: string;
}
export interface PreviewTask {
  summary?: TaskListSummary;
  readSequence?: number;
  revision?: number;
  sourceHistory?: boolean;
  purpose?: 'ordinary' | 'template-trial';
  priority?: TaskPriority | null;
  deliveryDate?: string | null;
  labels?: string[];
  primaryDomain?: string | null;
  relatedDomains?: string[];
  externalSource?: TaskExternalSourceProjection | null;
  updatedAt?: string;
  createdAt?: string;
  taskAction?: { requestId: string; kind: 'cancel' | 'reopen'; author: string };
  displayKey?: string;
  serverStatus?: WorkStatus;
  id: string;
  title: string;
  type: string;
  typeKey?: string;
  owner: string;
  activeNodeOwnerIds?: string[];
  lifecycle: "active" | "cancelled";
  requirements: Requirement[];
  requirementProposal?: Requirement;
  workflow: ExperienceWorkflow;
  workflowProposal?: ExperienceWorkflow & { requestId?: string };
  typeProposal?: { requestId: string; typeName: string; reason: string; flow?: TaskFlowDefinition };
  nodes: PreviewNode[];
  sources: ExperienceSource[];
  materials: Material[];
  events: ProcessEntry[];
  people?: Record<string, string>;
  related?: string;
  relations?: Array<{ taskId: string; title: string; status: string }>;
  completedAt?: string;
  trial?: { input: WorkflowTrialInput; definition: ExperienceWorkflow };
}
export interface PreviewDraft {
  shareSources?: boolean;
  taskGoalAchieved?: boolean;
  analysisConfirmation?: { flowRevision: number };
  waivedDeliverables?: DeliverableWaiver[];
  typeKey?: string;
  templateId?: string;
  template?: TaskTemplateRef;
  workflow?: ExperienceWorkflow;
  delivered?: string;
  unresolved?: string;
  next?: string;
  assignee?: string;
  link?: string;
  fileTitle?: string;
  materialScope?: "task" | "node";
  materialKind?: "链接" | "仓库" | "PR";
  submissionId?: string;
  deliverableKey?: string;
  title?: string;
  goal?: string;
  scope?: string;
  criteria?: string;
  reason?: string;
  continueNodes?: string[];
  impacts?: Record<string, TaskImpact>;
  type?: string;
  owner?: string;
  text?: string;
  sessionId?: string;
  status?: WorkStatus;
  basis?: number;
  baseVersion?: number;
  sources?: ExperienceSource[];
  related?: string;
  primaryDomain?: string | null;
  relatedDomains?: string[];
}
export interface ExperienceState {
  access?: 'member' | 'public'; pendingCreation?: string; live?: boolean; loading?: boolean; busy?: boolean; error?: string; pendingOperation?: string;
  people?: Record<string, string>;
  defaultTemplateId?: string | null;
  configurationTypes?: Array<{ id: string; name: string; templateTitle?: string; templateVersion: string }>;
  listError?: string;
  facetsSummary?: TaskFacetsSummary;
  listQuery?: TaskListFilterInput;
  taskPage?: { hasPrevious: boolean; hasMore: boolean };
  taskReads?: Record<string, 'loading' | 'ready' | 'error'>;
  tasks: PreviewTask[];
  selectedTask: string;
  selectedNode: string;
  tab: string;
  drafts: Record<string, PreviewDraft>;
  lastCommand: number;
  revision: number;
}
export const statuses: WorkStatus[] = ["待开始", "进行中", "阻塞", "已完成"];
export const taskTypes = ["功能开发", "需求分析", "问题修复", "普通任务"];
export function taskSummary(task: PreviewTask, live = false): TaskListSummary {
  if (task.summary) return task.summary;
  if (live) throw new Error('任务缺少服务端统计');
  return {
    activeRequiredNodeCount: task.nodes.length,
    completedRequiredNodeCount: task.nodes.filter(node => node.status === '已完成').length,
    notApplicableRequiredNodeCount: task.nodes.filter(node => node.status === '不适用').length,
    resultCount: task.nodes.reduce((sum, node) => sum + node.submissions.length, 0),
  };
}
export const now = () => new Date().toLocaleString("zh-CN", { hour12: false });
let sequence = 100;
let taskSequence = 910;
const uid = (prefix: string) => `${prefix}-${++sequence}`;
export function taskStatus(task: PreviewTask): WorkStatus {
  if (task.serverStatus) return task.serverStatus;
  return task.nodes.length &&
    task.nodes.every((node) => node.status === "已完成")
    ? "已完成"
    : task.nodes.some((node) => node.status !== "待开始")
      ? "进行中"
      : "待开始";
}
export function validateWorkflow(workflow: ExperienceWorkflow): void {
  if (!workflow.nodes.length) throw new Error("任务流至少保留一个节点");
  const ids = new Set(workflow.nodes.map((node) => node.id));
  if (
    ids.size !== workflow.nodes.length ||
    workflow.nodes.some((node) => !node.id.trim() || !node.title.trim())
  )
    throw new Error("节点编号必须唯一，编号与名称不能为空");
  const seen = new Set<string>();
  for (const edge of workflow.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to))
      throw new Error("关系引用了不存在的节点");
    const key = `${edge.from}:${edge.to}:${edge.kind}`;
    if (seen.has(key)) throw new Error("任务流包含重复关系");
    seen.add(key);
    if (edge.from === edge.to) throw new Error("节点不能关联自身");
  }
  const visiting = new Set<string>(),
    visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error("硬依赖关系不能形成环");
    if (visited.has(id)) return;
    visiting.add(id);
    workflow.edges
      .filter((edge) => edge.kind === "dependency" && edge.from === id)
      .forEach((edge) => visit(edge.to));
    visiting.delete(id);
    visited.add(id);
  };
  ids.forEach(visit);
}
export function initialWorkflow(
  mode: "single" | "parallel" = "single",
): ExperienceWorkflow {
  return mode === "single"
    ? {
        id: "single-analysis",
        version: "1.0",
        title: "分析后展开",
        description: "默认业务配置",
        taskTypes,
        nodes: [
          {
            id: "analysis",
            title: "需求分析",
            role: "负责人",
            instructions:
              "确认目标、范围与完成标准；分析完成后可展开设计、并行实现和验证。",
          },
        ],
        edges: [],
      }
    : {
        id: "parallel-delivery",
        version: "1.0",
        title: "设计 · 并行实现 · 联合验证",
        description: "可配置的初始流程",
        taskTypes,
        nodes: [
          {
            id: "design",
            title: "需求设计",
            role: "Owner",
            instructions: "确认需求及接口约定",
          },
          {
            id: "frontend",
            title: "前端实现",
            role: "开发",
            instructions: "完成前端交互及验证",
            inputs: "已确认需求、设计稿与接口约定",
            outputs: "前端实现、交互验证与材料引用",
            completion: "主路径与异常场景验证通过，明确采纳本节点成果",
            confirmation: "节点 Owner 或业务 Owner 确认状态",
          },
          {
            id: "backend",
            title: "后端实现",
            role: "开发",
            instructions: "完成接口及验证",
            inputs: "已确认需求和接口约定",
            outputs: "接口实现、合同与验证结果",
            completion: "接口行为符合约定并保留验证依据",
            confirmation: "节点 Owner 或业务 Owner 确认状态",
          },
          {
            id: "verify",
            title: "联合验证与验收",
            role: "Owner",
            instructions: "汇合前后端结果，核验完成标准",
          },
        ],
        edges: [
          { from: "design", to: "frontend", kind: "dependency" },
          { from: "design", to: "backend", kind: "dependency" },
          { from: "frontend", to: "verify", kind: "dependency" },
          { from: "backend", to: "verify", kind: "dependency" },
        ],
      };
}
const makeNodes = (
  workflow: ExperienceWorkflow,
  owner: string,
): PreviewNode[] =>
  workflow.nodes.map((node) => ({
    id: node.id,
    title: node.title,
    instructions: node.instructions,
    owner,
    status: "待开始",
    submissions: [],
    sessions: [],
  }));
function seed(projectId: string): PreviewTask[] {
  const workflow = initialWorkflow("parallel"),
    nodes = makeNodes(workflow, "demo");
  nodes[0].owner = "lin";
  nodes[0].status = "已完成";
  nodes[0].submissions.push({
    id: "result-design",
    author: "lin",
    sessionId: "preview-design",
    text: "接口约定 v1 已确认：任何会话可读取任务当前上下文，保留历史成果及依据。",
    basis: 1,
    at: "2026/11/3 10:20:00",
    kind: "成员",
  });
  nodes[0].adopted = "result-design";
  nodes[1].status = "进行中";
  nodes[2].owner = "chen";
  nodes[2].status = "进行中";
  nodes[3].owner = "lin";
  nodes[1].submissions.push(
    {
      id: "result-ui",
      author: "demo",
      sessionId: "preview-ui-1",
      text: "已完成任务定位、三栏工作区和进度读取；待核对原会话不可恢复场景。",
      basis: 1,
      at: "2026/11/3 14:18:00",
      kind: "iCode 预览",
    },
    {
      id: "result-ui-review",
      author: "chen",
      sessionId: "preview-ui-2",
      text: "补充换人接续检查：新会话必须显式选择，原会话关联保留。",
      basis: 1,
      at: "2026/11/3 14:24:00",
      kind: "成员",
    },
  );
  nodes[1].adopted = "result-ui";
  nodes[1].sessions.push(
    {
      id: "preview-ui-1",
      owner: "demo",
      title: "接续交互实现",
      status: "可接续",
      at: "2026/11/3 14:18:00",
      basis: 1,
    },
    {
      id: "preview-ui-2",
      owner: "chen",
      title: "换人接续核对",
      status: "可接续",
      at: "2026/11/3 14:24:00",
      basis: 1,
    },
  );
  const first: PreviewTask = {
    id: "T-901",
    title:
      projectId === "chrys"
        ? "Example Manager 任务上下文接续"
        : "支持任意会话接续协作任务",
    type: "功能开发",
    owner: "demo",
    lifecycle: "active",
    workflow,
    nodes,
    requirements: [
      {
        version: 1,
        goal: "任意会话接续任务，保留进展与交付依据",
        scope: "任务上下文、多人协作与原会话/新会话接续",
        criteria:
          "新会话能读取当前要求和成果\n旧成果及其依据保留\n原会话失败时显式提示，不能自动新建",
        author: "demo",
        at: "2026/11/3 09:00:00",
      },
    ],
    sources: [
      {
        id: `icode:${projectId}:github-731`,
        provider: "GitHub",
        kind: "Issue",
        title: "示例 Issue 731 任意会话接续任务",
        state: "开放",
        url: "https://github.com/example/demo/issues/731",
        body: "为任务保留共享进展和依据，团队成员可以从新会话继续同一任务。",
      },
    ],
    materials: [
      {
        id: "material-pr",
        title: "示例 PR 731 · 共享上下文接口",
        url: "https://github.com/example/demo/pull/731",
        author: "chen",
        at: "2026/11/3 14:20:00",
        nodeId: "backend",
        kind: "PR",
      },
    ],
    events: [
      {
        id: "event-seed",
        author: "lin",
        text: "确认接口约定 v1；前端与后端并行推进，联合验证汇合验收。",
        at: "2026/11/3 10:20:00",
      },
    ],
  };
  const done: PreviewTask = {
    ...structuredClone(first),
    id: "T-898",
    title: "项目成员只读范围核对",
    type: "问题修复",
    workflow: initialWorkflow(),
    nodes: makeNodes(initialWorkflow(), "chen"),
    sources: [],
    materials: [],
    events: [],
    completedAt: "2026/11/2 18:00:00",
  };
  done.nodes[0].status = "已完成";
  done.nodes[0].submissions = [
    {
      id: "result-done",
      author: "chen",
      sessionId: "preview-done",
      text: "公开身份只读，不加载会话；成员身份按当前规则参与。核对完成。",
      basis: 1,
      at: done.completedAt!,
      kind: "成员",
    },
  ];
  done.nodes[0].adopted = "result-done";
  const pending: PreviewTask = {
    ...structuredClone(done),
    id: "T-905",
    title: "分析来源事项与验收范围",
    type: "需求分析",
    owner: "lin",
    nodes: makeNodes(initialWorkflow(), "lin"),
    completedAt: undefined,
  };
  return [first, pending, done];
}
export class ExperienceController {
  private listeners = new Set<() => void>();
  private state: ExperienceState;
  constructor(projectId: string, empty: boolean) {
    this.state = {
      tasks:
        empty || !["teams", "chrys"].includes(projectId) ? [] : seed(projectId),
      selectedTask: empty ? "" : "T-901",
      selectedNode: "frontend",
      tab: "requirements",
      drafts: {},
      lastCommand: 0,
      revision: 0,
    };
  }
  ensureTrial(input: WorkflowTrialInput): string {
    const existing = this.state.tasks.find((task) => task.trial?.input.trialId === input.trialId);
    if (existing) {
      if (existing.trial!.input.templateId !== input.templateId) throw new Error("试运行编号属于其他模板");
      return existing.id;
    }
    if (input.access === "public") throw new Error("公开访问只读，不能创建试运行");
    if (!input.trialId || !input.templateId || !input.basis.trim() || !input.requirement.trim())
      throw new Error("请补齐试运行编号、模板、定义依据与测试需求");
    if (!input.localPath.trim()) throw new Error("请先配置试运行工作目录");
    if (!input.participantIds.length || input.participantIds.some((id) => !input.members.some((member) => member.id === id)))
      throw new Error("请选择当前团队的试运行参与成员");
    validateWorkflow(input.workflow);
    const nodes = makeNodes(input.workflow, input.participantIds[0]);
    let adoptedRequirements: Requirement[] | undefined;
    if (input.restart) {
      const source = this.state.tasks.find((task) => task.trial?.input.trialId === input.restart!.sourceTrialId);
      if (!source || source.trial!.input.templateId !== input.templateId) throw new Error("原试运行不存在或不属于当前模板");
      this.validateTrialRestart(source.id, input.restart.nodeId, input.restart.adoptedInputs, input.restart.adoptedResults, input.workflow);
      adoptedRequirements = structuredClone(source.requirements);
      for (const adopted of input.restart.adoptedResults) {
        const original = source.nodes.find((node) => node.id === adopted.nodeId)!;
        const target = nodes.find((node) => node.id === adopted.nodeId)!;
        target.submissions = [structuredClone(original.submissions.find((result) => result.id === adopted.resultId)!)];
        target.adopted = adopted.resultId;
        target.status = "已完成";
      }
    }
    const id = `trial:${input.trialId}`;
    this.change((state) => {
      state.tasks.push({
        id, title: input.requirement, type: "模板调试", owner: input.actor.id,
        lifecycle: "active", workflow: structuredClone(input.workflow), nodes,
        trial: { input: structuredClone(input), definition: structuredClone(input.workflow) },
        requirements: adoptedRequirements ?? [{ version: 1, goal: input.requirement, scope: input.basis,
          criteria: "核对节点输入、成果及完成要求", author: input.actor.name, at: now() }],
        sources: [], materials: [],
        events: [{ id: uid("event"), author: input.actor.name, at: now(),
          text: `创建模板调试，固定采用 ${input.basis}${input.restart ? `；从 ${input.restart.sourceTrialId} 的 ${input.restart.nodeId} 重跑，已明确采用前置输入与成果` : ""}` }],
      });
    });
    return id;
  }
  trialPrerequisites(taskId: string, nodeId: string, workflow?: ExperienceWorkflow): PreviewNode[] {
    const task = this.state.tasks.find((task) => task.id === taskId);
    if (!task?.trial) throw new Error("试运行不存在");
    const definition = workflow ?? task.workflow;
    if (!definition.nodes.some((node) => node.id === nodeId)) throw new Error("重跑节点不存在");
    const required = new Set<string>();
    const collect = (id: string) => {
      for (const edge of definition.edges.filter((edge) => edge.to === id && edge.kind === "dependency")) {
        if (required.has(edge.from)) continue;
        required.add(edge.from);
        collect(edge.from);
      }
    };
    collect(nodeId);
    return [...required].map((id) => {
      const node = task.nodes.find((node) => node.id === id);
      if (!node) throw new Error(`前置节点 ${id} 没有可采用的运行成果，请从头试运行`);
      return node;
    });
  }
  validateTrialRestart(taskId: string, nodeId: string, inputs: string[], results: Array<{ nodeId: string; resultId: string }>, workflow?: ExperienceWorkflow) {
    const task = this.state.tasks.find((task) => task.id === taskId);
    if (!task?.trial) throw new Error("试运行不存在");
    const requiredInputs = [task.trial.input.requirement, ...task.trial.input.materials];
    if (requiredInputs.some((input) => !inputs.includes(input))) throw new Error("请明确采用测试需求及全部输入材料");
    const required = this.trialPrerequisites(taskId, nodeId, workflow);
    for (const node of required) {
      const choice = results.find((result) => result.nodeId === node.id);
      if (!choice || !node.submissions.some((result) => result.id === choice.resultId))
        throw new Error(`请先补齐并明确采用「${node.title}」的成果`);
    }
    if (results.some((result) => !required.some((node) => node.id === result.nodeId)))
      throw new Error("只能采用所选节点的硬依赖前置成果");
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.state;
  change = (update: (state: ExperienceState) => void) => {
    const next = structuredClone(this.state);
    update(next);
    next.revision++;
    this.state = next;
    this.listeners.forEach((listener) => listener());
  };
  select(taskId: string, nodeId?: string) {
    this.change((state) => {
      const task = state.tasks.find((task) => task.id === taskId);
      if (!task) throw new Error("任务不存在");
      if (nodeId && !task.nodes.some((node) => node.id === nodeId))
        throw new Error("节点不存在");
      if (!task.trial) {
        state.selectedTask = taskId;
        state.selectedNode = nodeId ?? task.nodes[0].id;
      }
    });
  }
  draft(key: string, patch: PreviewDraft) {
    this.change((state) => {
      state.drafts[key] = { ...state.drafts[key], ...patch };
    });
  }
  clearDraft(key: string) {
    this.change((state) => {
      delete state.drafts[key];
    });
  }
  edit(
    input: ProjectExperienceInput,
    taskId: string,
    text: string,
    update: (task: PreviewTask) => void,
    nodeId?: string,
  ) {
    if (input.access === "public") throw new Error("公开访问只读");
    this.change((state) => {
      const task = state.tasks.find((task) => task.id === taskId);
      if (!task) throw new Error("任务不存在");
      update(task);
      task.events.unshift({
        id: uid("event"),
        author: input.actor.name,
        text,
        at: now(),
        nodeId,
      });
    });
  }
  create(
    input: ProjectExperienceInput,
    draft: PreviewDraft,
    workflow: ExperienceWorkflow,
  ): string {
    if (input.access === "public") throw new Error("公开访问只读");
    if (
      !draft.title?.trim() ||
      !draft.goal?.trim() ||
      !draft.scope?.trim() ||
      !draft.criteria?.trim() ||
      !draft.owner
    )
      throw new Error("请填写标题、目标、范围、完成标准与负责人");
    validateWorkflow(workflow);
    if (!input.members.some((member) => member.id === draft.owner))
      throw new Error("请选择当前团队成员作为负责人");
    const id = `T-${++taskSequence}`;
    this.change((state) => {
      state.tasks.unshift({
        id,
        title: draft.title!.trim(),
        type: draft.type ?? "普通任务",
        owner: draft.owner!,
        lifecycle: "active",
        workflow: structuredClone(workflow),
        nodes: makeNodes(workflow, draft.owner!),
        requirements: [
          {
            version: 1,
            goal: draft.goal!,
            scope: draft.scope!,
            criteria: draft.criteria!,
            author: input.actor.name,
            at: now(),
          },
        ],
        sources: draft.sources ?? [],
        materials: [],
        related: draft.related,
        primaryDomain: draft.primaryDomain ?? null,
        relatedDomains: draft.relatedDomains
          ? (draft.primaryDomain ? draft.relatedDomains.filter(key => key !== draft.primaryDomain) : [...draft.relatedDomains])
          : [],
        events: [
          {
            id: uid("event"),
            text: "创建任务，固定采用流程版本 " + workflow.version,
            author: input.actor.name,
            at: now(),
          },
        ],
      });
      state.selectedTask = id;
      state.selectedNode = workflow.nodes[0].id;
    });
    return id;
  }
  requirements(
    input: ProjectExperienceInput,
    taskId: string,
    draft: PreviewDraft,
  ) {
    if (!draft.goal?.trim() || !draft.scope?.trim() || !draft.criteria?.trim())
      throw new Error("目标、范围与完成标准不能为空");
    const direct = canManageTask(
      input,
      this.state.tasks.find((task) => task.id === taskId),
    );
    this.edit(
      input,
      taskId,
      direct
        ? "更新任务要求，保留原版本与成果依据"
        : "提出任务要求变更，当前要求继续生效",
      (task) => {
        const current = task.requirements.at(-1)!;
        if (draft.baseVersion !== current.version)
          throw new Error("任务要求已有新版本，本地草稿已保留");
        const decided = task.nodes.filter(node => node.status === "已完成" || node.status === "不适用");
        const impacts: TaskImpactSelection[] = decided.map(node => ({
          nodeId: node.id,
          impact: draft.impacts?.[node.id] ?? "keep",
        }));
        const requirement: Requirement = {
          version: current.version + 1,
          goal: draft.goal!,
          scope: draft.scope!,
          criteria: draft.criteria!,
          ...(draft.reason?.trim() ? { reason: draft.reason.trim() } : {}),
          ...(impacts.length ? { impacts } : {}),
          author: input.actor.name,
          at: now(),
        };
        if (canManageTask(input, task)) {
          for (const item of impacts) {
            const target = task.nodes.find(node => node.id === item.nodeId);
            if (!target) continue;
            if (item.impact === "recheck") target.status = "进行中";
            else if (item.impact === "new-round") { target.status = "待开始"; delete target.adopted; }
          }
          task.requirements.push(requirement);
        }
        else task.requirementProposal = requirement;
      },
    );
  }
  confirmRequirements(
    input: ProjectExperienceInput,
    taskId: string,
    approve: boolean,
    _requestId?: string,
  ) {
    this.edit(
      input,
      taskId,
      approve ? "确认要求变更" : "退回要求变更",
      (task) => {
        if (!canManageTask(input, task)) throw new Error("需要任务负责人或业务 Owner 确认");
        if (!task.requirementProposal) throw new Error("没有待确认变更");
        if (
          approve &&
          task.requirementProposal.version !==
            task.requirements.at(-1)!.version + 1
        )
          throw new Error("提案依据已有新版本，请核对后重新提交；原提案保留");
        if (approve)
          task.requirements.push({
            ...task.requirementProposal,
            version: task.requirements.at(-1)!.version + 1,
          });
        delete task.requirementProposal;
      },
    );
  }
  submit(
    input: ProjectExperienceInput,
    taskId: string,
    nodeId: string,
    draft: PreviewDraft,
    kind: Submission["kind"] = "成员",
  ) {
    if (!draft.text?.trim()) throw new Error("请填写进展或成果");
    this.edit(
      input,
      taskId,
      `提交${kind}进展与结果`,
      (task) => {
        const node = task.nodes.find((node) => node.id === nodeId)!;
        const session = draft.sessionId
          ? node.sessions.find(
              (session) =>
                session.id === draft.sessionId &&
                session.owner === input.actor.id,
            )
          : undefined;
        if (draft.sessionId && !session)
          throw new Error("来源会话必须属于当前节点与当前成员");
        const basis =
          session?.basis ?? draft.basis ?? task.requirements.at(-1)!.version;
        if (
          !task.requirements.some(
            (requirement) => requirement.version === basis,
          )
        )
          throw new Error("成果依据版本不存在");
        const resultId = uid("result");
        node.submissions.unshift({
          id: resultId,
          author: input.actor.id,
          sessionId: draft.sessionId ?? "",
          text: draft.text!,
          basis,
          at: now(),
          kind,
        });
        if (draft.status === "已完成") {
          this.completeNode(input, task, node, resultId);
        } else if (draft.status && draft.status !== node.status) {
          if (canDecideNode(input, task, node))
            this.transitionNode(task, node, draft.status);
          else
            node.requested = { author: input.actor.id, status: draft.status };
        }
      },
      nodeId,
    );
  }
  private completeNode(input: ProjectExperienceInput, task: PreviewTask, node: PreviewNode, resultId: string) {
    const result = node.submissions.find((entry) => entry.id === resultId);
    if (!result) throw new Error("请选择本次完成对应的成果版本");
    if (!canDecideNode(input, task, node)) {
      node.requested = { author: input.actor.id, status: "已完成", resultId };
      return;
    }
    node.adopted = result.id;
    this.transitionNode(task, node, "已完成");
    (node.completions ??= []).push({ resultId: result.id, basis: result.basis, confirmedBy: input.actor.id, at: now() });
    delete node.requested;
  }
  complete(input: ProjectExperienceInput, taskId: string, nodeId: string, resultId: string, _taskGoalAchieved?: boolean, _analysisConfirmation?: { flowRevision: number }, _waivedDeliverables?: DeliverableWaiver[]) {
    this.edit(input, taskId, "核对成果并完成节点 / 提交完成申请", (task) => {
      this.completeNode(input, task, task.nodes.find((entry) => entry.id === nodeId)!, resultId);
    }, nodeId);
  }
  rejectRequest(input: ProjectExperienceInput, taskId: string, nodeId: string) {
    this.edit(input, taskId, '退回节点状态变更', task => { delete task.nodes.find(node => node.id === nodeId)!.requested; }, nodeId);
  }
  rejectCompletion(input: ProjectExperienceInput, taskId: string, nodeId: string, reason: string) {
    if (!reason.trim()) throw new Error('请填写退回原因');
    this.edit(input, taskId, `退回修改：${reason.trim()}`, task => {
      const node = task.nodes.find(entry => entry.id === nodeId);
      if (node?.requested?.status !== '已完成') throw new Error('没有待验收的完成申请');
      delete node.requested;
    }, nodeId);
  }
  progress(input: ProjectExperienceInput, taskId: string, nodeId: string, message: string) {
    if (input.access === 'public') throw new Error('公开访问只读');
    if (!message.trim()) throw new Error('请填写进展');
    this.change(state => {
      const task = state.tasks.find(task => task.id === taskId);
      if (!task?.nodes.some(node => node.id === nodeId)) throw new Error('任务节点不存在');
      task.events.unshift({ id: uid('event'), kind: '进展', author: input.actor.id, text: message, at: now(), nodeId });
    });
  }
  private transitionNode(
    task: PreviewTask,
    node: PreviewNode,
    status: WorkStatus,
  ) {
    if (status === "已完成") {
      const unfinished = task.workflow.edges
        .filter((edge) => edge.to === node.id && edge.kind === "dependency")
        .some(
          (edge) =>
            task.nodes.find((node) => node.id === edge.from)?.status !==
            "已完成",
        );
      if (unfinished) throw new Error("硬依赖节点尚未完成，请先处理前置工作");
      if (!node.adopted) throw new Error("请选择本次完成对应的成果");
    }
    node.status = status;
    if (task.lifecycle === "active" && taskStatus(task) === "已完成") task.completedAt = now();
  }
  status(
    input: ProjectExperienceInput,
    taskId: string,
    nodeId: string,
    status: WorkStatus,
    approve = false,
  ) {
    this.edit(
      input,
      taskId,
      approve ? `确认节点状态：${status}` : `提出节点状态调整：${status}`,
      (task) => {
        const node = task.nodes.find((node) => node.id === nodeId)!;
        if (canDecideNode(input, task, node)) {
          if (status === "已完成") this.completeNode(input, task, node, node.requested?.resultId ?? node.adopted ?? "");
          else this.transitionNode(task, node, status);
          delete node.requested;
        } else node.requested = { author: input.actor.id, status };
      },
      nodeId,
    );
  }
  adopt(
    input: ProjectExperienceInput,
    taskId: string,
    nodeId: string,
    resultId: string,
  ) {
    this.edit(
      input,
      taskId,
      "明确采纳成果，其他提交继续保留",
      (task) => {
        const node = task.nodes.find((node) => node.id === nodeId)!;
        if (!canDecideNode(input, task, node))
          throw new Error("需要节点 Owner、任务负责人或业务 Owner 采纳");
        if (!node.submissions.some((result) => result.id === resultId))
          throw new Error("成果不存在");
        node.adopted = resultId;
      },
      nodeId,
    );
  }
  assign(
    input: ProjectExperienceInput,
    taskId: string,
    nodeId: string,
    owner: string,
    handoff: { delivered: string; unresolved: string; next: string },
  ) {
    if (!input.members.some((member) => member.id === owner))
      throw new Error("请选择团队成员");
    this.edit(
      input,
      taskId,
      `分工调整：${owner}，立即生效`,
      (task) => {
        const node = task.nodes.find((node) => node.id === nodeId)!;
        node.owner = owner;
        node.handoff = { author: input.actor.id, ...handoff };
      },
      nodeId,
    );
  }
  lifecycle(
    input: ProjectExperienceInput,
    taskId: string,
    action: "cancel" | "reopen",
    details?: { reason: string; nodeIds?: string[] },
  ) {
    if (details && !details.reason.trim()) throw new Error("请填写原因");
    if (details && action === "reopen" && !details.nodeIds?.length) throw new Error("请选择继续节点");
    this.edit(
      input,
      taskId,
      details ? `${action === "cancel" ? "取消任务" : "重开任务"}：${details.reason.trim()}` : {
        cancel: "取消任务，不计为完成，保留全部过程",
        reopen: "重开原任务，保留上次完成记录与成果",
      }[action],
      (task) => {
        if (!canManageTask(input, task)) throw new Error("需要任务负责人或业务 Owner 操作");
        if (action === "cancel") task.lifecycle = "cancelled";
        else {
          task.lifecycle = "active";
          if (details) {
            for (const id of details.nodeIds!) {
              const node = task.nodes.find(node => node.id === id);
              if (!node) throw new Error("继续节点已变化，请重新核对");
              node.status = "进行中";
            }
          } else task.nodes.at(-1)!.status = "进行中";
        }
      },
    );
  }
  workflow(
    input: ProjectExperienceInput,
    taskId: string,
    workflow: ExperienceWorkflow,
    proposal = false,
    _taskGoalAchieved = false,
  ) {
    validateWorkflow(workflow);
    const direct =
      canManageTask(
        input,
        this.state.tasks.find((task) => task.id === taskId),
      ) && !proposal;
    this.edit(
      input,
      taskId,
      direct
        ? `应用任务内流程 ${workflow.title} @ ${workflow.version}`
        : "提交流程调整，原流程继续生效",
      (task) => {
        if (!canManageTask(input, task) || proposal) {
          task.workflowProposal = structuredClone(workflow);
          return;
        }
        this.applyWorkflow(task, workflow);
      },
    );
  }
  private applyWorkflow(task: PreviewTask, workflow: ExperienceWorkflow) {
    if (
      task.nodes.some(
        (node) =>
          (node.submissions.length || node.sessions.length) &&
          !workflow.nodes.some((next) => next.id === node.id),
      )
    )
      throw new Error("已有成果或会话的节点不可删除，请保留该节点或局部返工");
    task.nodes = workflow.nodes.map((def) => {
      const old = task.nodes.find((node) => node.id === def.id);
      return old
        ? { ...old, title: def.title, instructions: def.instructions }
        : makeNodes({ ...workflow, nodes: [def] }, task.owner)[0];
    });
    task.workflow = structuredClone(workflow);
    delete task.workflowProposal;
  }
  confirmWorkflow(
    input: ProjectExperienceInput,
    taskId: string,
    approve: boolean,
    _requestId?: string,
    _taskGoalAchieved?: boolean,
  ) {
    this.edit(
      input,
      taskId,
      approve ? "确认任务内流程调整" : "退回流程调整",
      (task) => {
        if (!canManageTask(input, task)) throw new Error("需要任务负责人或业务 Owner 确认");
        if (!task.workflowProposal) throw new Error("没有待确认流程");
        if (approve) this.applyWorkflow(task, task.workflowProposal);
        else delete task.workflowProposal;
      },
    );
  }
  expand(
    input: ProjectExperienceInput,
    taskId: string,
    nodeId: string,
    rework: boolean,
  ) {
    this.edit(
      input,
      taskId,
      rework
        ? "追加局部返工节点，保留原节点成果"
        : "按当前业务配置展开并行工作和汇合验收",
      (task) => {
        const id = uid(rework ? "rework" : "work"),
          workflow = structuredClone(task.workflow);
        if (rework) {
          workflow.nodes.push({
            id,
            title: "局部返工与复核",
            role: "开发",
            instructions: "只修订受影响部分，引用原成果并补充验证",
          });
          workflow.edges.push({ from: nodeId, to: id, kind: "rework" });
        } else {
          for (const [suffix, title] of [
            ["a", "前端实现"],
            ["b", "后端实现"],
            ["merge", "联合验证与验收"],
          ])
            workflow.nodes.push({
              id: `${id}-${suffix}`,
              title,
              role: "开发",
              instructions: "基于当前要求及已有成果推进",
            });
          workflow.edges.push(
            { from: nodeId, to: `${id}-a`, kind: "dependency" },
            { from: nodeId, to: `${id}-b`, kind: "dependency" },
            { from: `${id}-a`, to: `${id}-merge`, kind: "dependency" },
            { from: `${id}-b`, to: `${id}-merge`, kind: "dependency" },
          );
        }
        validateWorkflow(workflow);
        this.applyWorkflow(task, workflow);
      },
      nodeId,
    );
  }
  session(
    input: ProjectExperienceInput,
    taskId: string,
    nodeId: string,
    original?: string,
  ): string {
    if (!input.project.localPath) throw new Error("请先配置我的本机目录");
    const id = original ?? uid("preview-session");
    this.edit(
      input,
      taskId,
      original
        ? `预览接续本人原会话 ${id}`
        : `预览新建会话 ${id}，读取同一任务当前上下文`,
      (task) => {
        if (task.lifecycle !== "active") throw new Error("任务已取消，请明确重开后继续；历史会话关联保留");
        const node = task.nodes.find((node) => node.id === nodeId)!;
        if (original) {
          const session = node.sessions.find(
            (session) => session.id === original,
          );
          if (!session || session.owner !== input.actor.id)
            throw new Error("只能恢复本人原会话；可明确新开会话继续此任务");
          if (
            session.status === "不可恢复" ||
            input.scene === "session-unavailable"
          ) {
            throw new Error("原会话不可恢复，原关联已保留。请选择新开会话继续");
          }
        } else
          node.sessions.unshift({
            id,
            owner: input.actor.id,
            title: "接续 " + node.title,
            status: "可接续",
            at: now(),
            basis: task.requirements.at(-1)!.version,
          });
      },
      nodeId,
    );
    return id;
  }
  material(
    input: ProjectExperienceInput,
    taskId: string,
    material: Omit<Material, "id" | "at" | "author">,
  ) {
    if (!material.title.trim()) throw new Error("请填写材料名称");
    const url = new URL(material.url);
    if (
      material.kind === "文件"
        ? url.protocol !== "blob:"
        : !["http:", "https:"].includes(url.protocol)
    )
      throw new Error("链接只接受 http 或 https；本地文件请通过文件选择器添加");
    this.edit(
      input,
      taskId,
      `添加${material.kind}材料：${material.title}`,
      (task) => {
        task.materials.unshift({
          ...material,
          id: uid("material"),
          at: now(),
          author: input.actor.id,
        });
      },
      material.nodeId,
    );
  }
}
const controllers = new Map<string, ExperienceController>();
export function experienceController(
  projectId: string,
  empty = false,
): ExperienceController {
  const key = `${projectId}:${empty ? "empty" : "normal"}`;
  let controller = controllers.get(key);
  if (!controller) {
    controller = new ExperienceController(projectId, empty);
    controllers.set(key, controller);
  }
  return controller;
}
