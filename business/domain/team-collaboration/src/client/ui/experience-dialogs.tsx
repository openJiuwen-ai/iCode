// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { LiveSessionPanel } from "./experience-sessions.js";
import { formatExperienceError, LiveExperienceController, type ProjectExperienceController } from "./experience-live.js";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  Checkbox,
  Divider,
  Drawer,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Tag,
  Typography,
  Upload,
} from "antd";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type {
  ExperienceSource,
  ExperienceWorkflow,
  ProjectExperienceInput,
  SourcePickerInput,
  SourcePickerIntent,
  WorkflowLibraryInput,
  WorkflowLibraryIntent,
} from "@icode-teams/plugin-sdk/ui/workspace";
import { Region } from "@icode-teams/plugin-sdk/ui/workspace";
import { WorkflowEditor } from "@icode-teams/internal-collab-ui/workflow";
import { filterPersonOption, personOptions } from "@icode-teams/plugin-sdk/ui/workspace";
import {
  type PreviewDraft,
  type PreviewNode,
  type PreviewTask,
  type TaskImpact,
  canDecideNode,
  canManageTask,
  initialWorkflow,
  experienceMemberName,
  statuses,
  taskStatus,
  now,
} from "./experience-model.js";
import { ux } from "./experience-style.js";
import { TaskIdentifier } from './experience-task-identity.js';
import { TaskTypeChange } from './experience-type-change.js';
import { ReviewDrawer } from './experience-review.js';
import type { DialogState } from './experience-edit-session.js';
import { BLUEPRINT_OTHER_DOMAIN_KEY, withOtherDomainOption, type BlueprintDomainOption } from './task-domain-ui.js';
export type { ExperienceDialog, DialogState } from './experience-edit-session.js';
export function ExperienceDialogs({
  context,
  input,
  controller,
  state,
  task,
  node,
  dialogState,
  setDialog,
  navigate,
  notice,
  run,
  blueprintDomains = [],
  blueprintDomainsStatus = 'idle',
  onRetryBlueprintDomains,
}: {
  context: UiMountContext;
  input: ProjectExperienceInput;
  controller: ProjectExperienceController;
  state: ReturnType<ProjectExperienceController["getSnapshot"]>;
  task?: PreviewTask;
  node?: PreviewNode;
  dialogState: DialogState;
  setDialog(next: Partial<DialogState>): void;
  navigate(taskId: string, nodeId?: string, resetFilters?: boolean): void;
  notice(text: string): void;
  run(action: () => unknown | Promise<unknown>): Promise<void>;
  blueprintDomains?: readonly BlueprintDomainOption[];
  blueprintDomainsStatus?: 'idle' | 'loading' | 'ready' | 'error';
  onRetryBlueprintDomains?: () => void;
}) {
  const [error, setError] = useState("");
  const [original, setOriginal] = useState("");
  const [sessionChoice, setSessionChoice] = useState("new");
  const [conflictResolved, setConflictResolved] = useState(false);
  const [savingRequirements, setSavingRequirements] = useState(false);
  const [savingProgress, setSavingProgress] = useState(false);
  const progressInFlight = useRef(false);
  const [savingLifecycle, setSavingLifecycle] = useState(false);
  const lifecycleInFlight = useRef(false);
  const [savingSubmit, setSavingSubmit] = useState(false);
  const submitInFlight = useRef(false);
  const [selfCommittedRequirement, setSelfCommittedRequirement] = useState<{ taskId: string; fromVersion: number; toVersion: number } | null>(null);
  const [goalConfirmed, setGoalConfirmed] = useState(false);
  const [analysisRevision, setAnalysisRevision] = useState<number>();
  const nodeWorkflowDef = task?.workflow.nodes.find(entry => entry.id === node?.id);
  const isAnalysis = nodeWorkflowDef?.nodeType === 'task-analysis';
  const nodeDeliverables = nodeWorkflowDef?.deliverables ?? [];
  const requiredDeliverables = nodeDeliverables.filter(item => item.required);
  const analysisConfirmation = analysisRevision === Number(task?.workflow.version) ? {flowRevision:analysisRevision!} : undefined;
  const dialog = dialogState.dialog,
    readonly = input.access === "public";
  const taskManageable = canManageTask(input, task);
  const nodeDecidable = canDecideNode(input, task, node);
  const taskStopped = !!task && (task.lifecycle !== "active" || taskStatus(task) === "已完成");
  const draftKey = `${input.actor.id}:${dialog === "create" || dialog === "sources" ? "create" : `${task?.id}:${node?.id}:${dialog}`}`;
  const draft: PreviewDraft = state.drafts[draftKey] ?? {};
  const people: Readonly<Record<string, string>> = { ...state.people, ...task?.people };
  const memberName = (id: string, role: string) => experienceMemberName(input.members, id, role, people);
  const current = task?.requirements.at(-1);
  const liveViewNodes = task && controller instanceof LiveExperienceController && state.taskReads?.[task.id] === "ready"
    ? controller.view(task.id).nodes
    : undefined;
  const hasDownstreamEdges = Boolean(
    task && node && task.workflow.edges.some((edge) => edge.from === node.id && task.nodes.some((entry) => entry.id === edge.to)),
  );
  const otherOpenRequiredNodes = task && node
    ? liveViewNodes
      ? liveViewNodes.filter((entry) => entry.active && entry.required && entry.nodeId !== node.id && entry.round.state !== "completed" && entry.round.state !== "not-applicable")
      : task.nodes.filter((entry) => entry.id !== node.id && entry.status !== "已完成" && entry.status !== "不适用")
    : [];
  const willCompleteTask = state.live && otherOpenRequiredNodes.length === 0;
  const decidedRequirementNodes = task
    ? task.nodes
        .filter((entry) => entry.status === "已完成" || entry.status === "不适用")
        .map((entry) => {
          const liveNode = liveViewNodes?.find((item) => item.nodeId === entry.id);
          const requiresRecheck = Boolean(liveNode?.round.applicabilityDecisionId);
          return {
            id: entry.id,
            title: entry.title,
            status: entry.status,
            requiresRecheck,
            defaultImpact: (requiresRecheck ? "recheck" : "keep") as TaskImpact,
          };
        })
    : [];
  const defaultRequirementImpacts: Record<string, TaskImpact> = Object.fromEntries(
    decidedRequirementNodes.map((entry) => [entry.id, entry.defaultImpact]),
  );
  const requirementImpacts: Record<string, TaskImpact> = {
    ...defaultRequirementImpacts,
    ...draft.impacts,
  };
  const confirmationBasis = JSON.stringify([dialog, task?.id, node?.id, node?.status, node?.submissions.length, current?.version, task?.workflow.version]);
  const previousConfirmationBasis = useRef(confirmationBasis);
  useEffect(() => {
    if (previousConfirmationBasis.current === confirmationBasis) return;
    previousConfirmationBasis.current = confirmationBasis;
    setGoalConfirmed(false); setAnalysisRevision(undefined);
  }, [confirmationBasis]);
  const createWorkflow =
    state.drafts[`${input.actor.id}:create`]?.workflow ?? dialogState.workflow;
  const requirementsDraft: PreviewDraft = {
    goal: current?.goal ?? "",
    scope: current?.scope ?? "",
    criteria: current?.criteria ?? "",
    baseVersion: current?.version,
    ...draft,
    reason: draft.reason ?? "",
    impacts: requirementImpacts,
  };
  const submit = async (action: () => unknown | Promise<unknown>) => {
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(formatExperienceError(cause));
    }
  };
  const patch = (value: PreviewDraft) => controller instanceof LiveExperienceController && task && node
    ? controller.draft(draftKey, value, { taskId: task.id, nodeId: node.id })
    : controller.draft(draftKey, value);
  const link = draft.link ?? "",
    fileTitle = draft.fileTitle ?? "",
    materialScope = draft.materialScope ?? "node",
    submissionId = draft.submissionId,
    deliverableKey = draft.deliverableKey,
    materialKind = draft.materialKind ?? "链接",
    assignee = draft.assignee ?? "";
  const feedback = {
    delivered: draft.delivered ?? "",
    unresolved: draft.unresolved ?? "",
    next: draft.next ?? "",
  };
  const setLink = (link: string) => patch({ link }),
    setFileTitle = (fileTitle: string) => patch({ fileTitle }),
    setMaterialScope = (materialScope: "task" | "node") =>
      patch({ materialScope }),
    setSubmissionId = (submissionId: string | undefined) =>
      patch({ submissionId }),
    setDeliverableKey = (deliverableKey: string | undefined) =>
      patch({ deliverableKey }),
    setMaterialKind = (materialKind: "链接" | "仓库" | "PR") =>
      patch({ materialKind }),
    setAssignee = (assignee: string) => patch({ assignee });
  const setFeedback = (
    update: (previous: typeof feedback) => typeof feedback,
  ) => patch(update(feedback));
  const close = () => {
    setError("");
    setSelfCommittedRequirement(null);
    setConflictResolved(false);
    setDialog({ dialog: "" });
  };
  const field = (
    name: keyof PreviewDraft,
    label: string,
    value: string | undefined,
    multiline = true,
  ) => (
    <Form.Item label={label} required key={name}>
      {multiline ? (
        <Input.TextArea
          aria-label={label}
          rows={name === "criteria" ? 4 : 3}
          value={value ?? ""}
          onChange={(event) =>
            patch({
              ...(dialog === "requirements" && !draft.baseVersion
                ? requirementsDraft
                : {}),
              [name]: event.target.value,
            })
          }
        />
      ) : (
        <Input
          aria-label={label}
          value={value ?? ""}
          onChange={(event) => patch({ [name]: event.target.value })}
        />
      )}
    </Form.Item>
  );
  const sourceInput: SourcePickerInput = {
    requestIdentity: input.requestIdentity,
    schema: "project-source-picker-v1", repositories: input.project.repositories,
    projectId: input.project.id,
    teamId: input.project.teamId,
    readonly,
    taskRefs: state.tasks.filter((task) => !task.trial).flatMap((task) =>
      task.sources.map((source) => ({
        sourceId: source.id,
        taskId: task.id,
        title: task.title,
      })),
    ),
  };
  const workflowInput: WorkflowLibraryInput = {
    requestIdentity: input.requestIdentity,
    schema: "project-workflow-library-v1",
    projectId: input.project.id,
    teamId: input.project.teamId,
    access: dialogState.workflowPurpose === "edit-instance" && taskManageable ? "owner" : input.access,
    actor: input.actor,
    project: input.project,
    members: input.members,
    scene: input.scene,
    purpose: dialogState.workflowPurpose ?? "select",
    taskId: task?.id,
    current:
      dialogState.workflowPurpose === "edit-instance"
        ? task?.workflow
        : createWorkflow,
  };
  const onSources = (value: unknown) => {
    const intent = value as SourcePickerIntent;
    if (intent.type === "source.open-task") {
      close();
      navigate(intent.taskId, undefined, true);
      return;
    }
    if (intent.type !== "source.selected" || !Array.isArray(intent.sources))
      throw new Error("来源选择结果无效");
    const sources: ExperienceSource[] = intent.sources;
    const key = `${input.actor.id}:create`,
      previous = state.drafts[key] ?? {};
    controller.draft(key, {
      ...previous,
      title: previous.title || sources.find(source => !source.enterprise)?.title || "",
      goal: previous.goal || sources.map((source) => source.body).join("\n\n"),
      sources,
      shareSources: false,
    });
    setDialog({ dialog: "create" });
  };
  const onWorkflow = (value: unknown) => {
    const intent = value as WorkflowLibraryIntent;
    if (intent.type === "workflow.icode") {
      notice(`iCode 预览：${intent.title}；未启动真实作业`);
      return;
    }
    if (intent.type !== "workflow.apply" && intent.type !== "workflow.propose")
      throw new Error("流程区域返回了无效结果");
    if (dialogState.workflowPurpose === "edit-instance" && task) {
      submit(async () => {
        await controller.workflow(
          input,
          task.id,
          intent.workflow,
          intent.type === "workflow.propose",
          goalConfirmed,
        );
        notice(
          taskManageable && intent.type === "workflow.apply"
            ? "任务内流程已应用；其他任务保持各自固定版本"
            : "流程调整已提案，原流程继续生效",
        );
        close();
      });
    } else {
      controller.draft(`${input.actor.id}:create`, {
        workflow: intent.workflow,
        ...(intent.type === "workflow.apply" ? { template: intent.template } : {}),
      });
      setDialog({ dialog: "create", workflow: intent.workflow });
      notice(`已选择 ${intent.workflow.title} @ ${intent.workflow.version}`);
    }
  };
  const shareUrl = (() => {
    const url = new URL(window.location.href);
    const params = new URLSearchParams({
      ...(input.access !== "public" && input.project.teamId ? { team: input.project.teamId } : {}),
      project: input.project.id,
      tab: "workspace",
      task: task?.id ?? "",
      node: node?.id ?? "",
    });
    url.hash = `projects?${params}`;
    return url.href;
  })();
  const isOwnRequirementRefresh = Boolean(
    savingRequirements ||
    (selfCommittedRequirement &&
      selfCommittedRequirement.taskId === task?.id &&
      draft.baseVersion === selfCommittedRequirement.fromVersion &&
      current?.version === selfCommittedRequirement.toVersion),
  );
  const conflict =
    dialog === "requirements" &&
    !isOwnRequirementRefresh &&
    ((draft.baseVersion !== undefined &&
      draft.baseVersion !== current?.version) ||
      (input.scene === "conflict" && !conflictResolved));
  return (
    <>
      <Drawer
        title="从来源添加"
        open={dialog === "sources"}
        onClose={close}
        size={650}
        destroyOnHidden
        loading={state.busy}
      >
        <Region
          context={context}
          target="project.source-picker"
          input={sourceInput}
          onIntent={onSources}
        />
      </Drawer>
      {dialog === "workflow" && <section style={{ ...ux.stack, minHeight: 720 }}>
        <div style={{ ...ux.row, padding: "12px 16px", borderBottom: ux.line }}>
          <Button onClick={() => setDialog({ dialog: dialogState.workflowPurpose === "edit-instance" ? "" : "create" })}>
            {dialogState.workflowPurpose === "edit-instance" ? "返回任务工作区" : "返回任务草稿"}
          </Button>
          <strong>{dialogState.workflowPurpose === "edit-instance" ? "任务内流程" : "选择模板版本"}</strong>
        </div>
        {error && <Alert type="error" title={error} />}
        {state.live && !taskStopped && dialogState.workflowPurpose === 'edit-instance' && taskManageable && <Checkbox checked={goalConfirmed} onChange={event => setGoalConfirmed(event.target.checked)}>如本次调整直接结束任务，我确认任务目标已达成</Checkbox>}
        {taskStopped && dialogState.workflowPurpose === 'edit-instance' && task ? <WorkflowEditor value={task.workflow} onChange={() => {}} errors={[]} readonly /> : input.templateTrial && workflowInput.current ? <TrialFlowEditor value={workflowInput.current} editable={input.access !== "public"} onApply={workflow => onWorkflow({ type: "workflow.apply", workflow })} /> : state.live && dialogState.workflowPurpose === 'select' ? <Region context={context} target="shared.workflow-library" input={{ requestIdentity: input.requestIdentity, teamId: input.project.teamId, projectId: input.project.id, canManage: false, canCreate: false, purpose: 'select', typeOptions: state.configurationTypes ?? [] }} onIntent={onWorkflow} /> : <Region context={context} target="project.workflow-library" input={workflowInput} onIntent={onWorkflow} />}
      </section>}
      {task && node && <ReviewDrawer
        open={dialog === "complete"}
        input={input}
        controller={controller}
        state={state}
        task={task}
        node={node}
        dialogState={dialogState}
        setDialog={setDialog}
        notice={notice}
        isAnalysis={isAnalysis}
        requiredDeliverables={requiredDeliverables}
        willCompleteTask={Boolean(willCompleteTask)}
        otherOpenRequiredCount={otherOpenRequiredNodes.length}
        completion={nodeWorkflowDef?.completion}
      />}
      <Modal
        title={
          dialog === "create"
            ? dialogState.related
              ? "新建关联任务"
              : "创建任务"
            : dialog === "transfer-owner" ? "转派任务负责人" : dialog === "type" ? "修改任务类型" : dialog === "requirements"
              ? "任务要求"
              : dialog === "cancel" ? "取消任务" : dialog === "reopen" ? "重开任务"
              : dialog === "progress" ? "记录进展" : dialog === "submit"
                ? "提交成果"
                : dialog === "assign"
                  ? "分工与交接"
                  : dialog === "material"
                    ? "添加材料"
                    : dialog === "sessions"
                      ? "任务会话与接续"
                      : dialog === "share"
                        ? "分享任务与节点"
                        : "模拟外部进度"
        }
        open={!!dialog && !["sources", "workflow", "complete"].includes(dialog)}
        onCancel={close}
        closable={!savingProgress && !savingLifecycle && !savingSubmit}
        mask={{ closable: !savingProgress && !savingLifecycle && !savingSubmit }}
        keyboard={!savingProgress && !savingLifecycle && !savingSubmit}
        centered={dialog === "requirements"}
        width={dialog === "requirements" ? 800 : 650}
        styles={dialog === "requirements" ? { body: { paddingTop: 12, paddingBottom: 0 } } : undefined}
        footer={null}
        destroyOnHidden
        loading={state.busy && !["sessions", "progress", "cancel", "reopen", "type", "submit", "external"].includes(dialog)}
      >
        <div style={{ ...ux.stack, paddingTop: dialog === "requirements" ? 0 : 12 }}>
          {error && <Alert type="error" title={error} showIcon />}
          {dialog === 'type' && task && controller instanceof LiveExperienceController && <TaskTypeChange key={task.id} controller={controller} task={task} saved={(message, nodeId) => { notice(message); close(); if (nodeId) navigate(task.id, nodeId); }} />}
          {dialog === 'transfer-owner' && task && controller instanceof LiveExperienceController && dialogState.ownerTransfer?.taskId === task.id && (() => {
            const basis = dialogState.ownerTransfer;
            const live = controller;
            const stale = live.view(task.id).task.revision !== basis.taskRevision;
            return <Form layout="vertical" initialValues={{ ownerId: draft.assignee, reason: draft.text }}
              onValuesChange={(_, values: { ownerId?: string; reason?: string }) => patch({ assignee: values.ownerId, text: values.reason })}
              onFinish={(values: { ownerId: string; reason: string }) => submit(async () => {
              if (stale || readonly) throw new Error('任务已变更，请重新打开转派');
              await live.transferTaskOwner(basis.taskId, basis.taskRevision, values.ownerId, values.reason.trim());
              controller.clearDraft(draftKey);
              close();
              notice('任务负责人已转派');
            })}>
              {stale && <Alert type="warning" title="任务已变更，请重新打开转派" />}
              <Form.Item label="新负责人" name="ownerId" rules={[{ required: true, message: '请选择新负责人' }]}>
                <Select showSearch filterOption={filterPersonOption} options={personOptions(input.members.filter(member => member.id !== basis.ownerId))} />
              </Form.Item>
              <Form.Item label="转派原因" name="reason" rules={[{ required: true, whitespace: true, message: '请填写转派原因' }]}>
                <Input.TextArea rows={2} maxLength={2000} />
              </Form.Item>
              <Space><Button onClick={close}>取消</Button><Button type="primary" htmlType="submit" disabled={stale || readonly || !!state.pendingOperation}>确认转派</Button></Space>
            </Form>;
          })()}
          {dialog === "create" && (
            <Form
              layout="vertical"
              onFinish={() =>
                submit(async () => {
                  if (!context.preview && draft.sources?.some(source => source.enterprise) && draft.shareSources !== true) throw new Error("请确认将所选来源固定并共享给项目成员");
                  if (blueprintDomainsStatus === 'loading') throw new Error("正在加载项目领域，请稍候");
                  if (blueprintDomainsStatus === 'error') throw new Error("项目领域加载失败，请重试后再创建任务");
                  if (blueprintDomains.length > 0 && !draft.primaryDomain) throw new Error("请选择主归属领域（无匹配项请选择「其他」）");
                  const id = await controller.create(
                    input,
                    {
                      owner: input.actor.id,
                      type: "普通任务",
                      ...draft,
                      related: dialogState.related,
                    },
                    createWorkflow,
                  );
                  const createdNodeId = controller.getSnapshot().tasks.find((entry) => entry.id === id)?.nodes[0]?.id;
                  controller.clearDraft(draftKey);
                  close();
                  navigate(id, createdNodeId, true);
                  notice(context.preview ? "任务已创建于本页预览内存" : "任务已创建");
                })
              }
            >
              {dialogState.related && (
                <Alert
                  type="info"
                  title={`普通关联：${dialogState.related}；不建立父子或依赖关系`}
                  style={{ marginBottom: 14 }}
                />
              )}
              {field("title", "标题", draft.title, false)}
              {field("goal", "目标", draft.goal)}
              {field("scope", "范围", draft.scope)}
              {field("criteria", "完成标准", draft.criteria)}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 16,
                }}
              >
                <Form.Item label={state.live ? "任务模板" : "类型"}>
                  <Select
                    aria-label={state.live ? "任务模板" : "类型"}
                    value={state.live ? draft.templateId ?? state.defaultTemplateId ?? undefined : draft.type ?? "普通任务"}
                    options={state.live ? (state.configurationTypes ?? []).map(item => ({ value: item.id, label: item.name })) : [...new Set(state.tasks.map(item => item.type))].map(value => ({ value, label: value }))}
                    placeholder="请选择项目任务模板"
                    onChange={(value) => state.live ? patch({ templateId:value, typeKey:undefined, type:state.configurationTypes?.find(item=>item.id===value)?.name, template:undefined }) : patch({ type: value })}
                  />
                </Form.Item>
                <Form.Item label="负责人">
                  <Select
                    aria-label="负责人"
                    showSearch
                    filterOption={filterPersonOption}
                    value={draft.owner ?? input.actor.id}
                    options={personOptions(input.members)}
                    onChange={(owner) => patch({ owner })}
                  />
                </Form.Item>
              </div>
              {blueprintDomainsStatus === 'error' && (
                <Alert
                  type="error"
                  title="项目领域加载失败"
                  action={onRetryBlueprintDomains ? <Button size="small" onClick={onRetryBlueprintDomains}>重试</Button> : undefined}
                  style={{ marginBottom: 16 }}
                />
              )}
              {blueprintDomainsStatus !== 'error' && blueprintDomains.length > 0 && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: 16,
                  }}
                >
                  <Form.Item label="主归属领域" required>
                    <Select
                      aria-label="主归属领域"
                      showSearch
                      optionFilterProp="label"
                      allowClear={false}
                      placeholder="请选择主归属领域"
                      value={draft.primaryDomain ?? undefined}
                      options={withOtherDomainOption(blueprintDomains).map((domain) => ({
                        value: domain.key,
                        label: domain.title,
                      }))}
                      onChange={(value) => {
                        const nextPrimary = value ?? null;
                        const nextRelated = (draft.relatedDomains ?? []).filter((key) => key !== nextPrimary);
                        patch({ primaryDomain: nextPrimary, relatedDomains: nextRelated });
                      }}
                    />
                  </Form.Item>
                  <Form.Item label="关联领域">
                    <Select
                      mode="multiple"
                      showSearch
                      optionFilterProp="label"
                      allowClear
                      maxTagCount="responsive"
                      aria-label="关联领域"
                      placeholder="可选，多选"
                      value={draft.relatedDomains ?? []}
                      options={blueprintDomains
                        .filter((domain) => domain.key !== BLUEPRINT_OTHER_DOMAIN_KEY && domain.key !== draft.primaryDomain)
                        .map((domain) => ({
                          value: domain.key,
                          label: domain.title,
                        }))}
                      onChange={(values) => patch({ relatedDomains: values.slice(0, 16) })}
                    />
                  </Form.Item>
                </div>
              )}
              <Form.Item label="初始流程">
                {state.live ? <Typography.Text>修订 {state.configurationTypes?.find(item=>item.id===(draft.templateId ?? state.defaultTemplateId))?.templateVersion ?? '—'}</Typography.Text> :
                <div style={ux.row}>
                  <Select
                    aria-label="初始流程"
                    style={{ flex: 1 }}
                    value={
                      createWorkflow.id === "single-analysis"
                        ? "single"
                        : createWorkflow.id === "parallel-delivery"
                          ? "parallel"
                          : "template"
                    }
                    options={[
                      { value: "single", label: "分析后展开 · 单节点（默认）" },
                      {
                        value: "parallel",
                        label: "设计 → 并行实现 → 联合验证",
                      },
                      ...(!["single-analysis", "parallel-delivery"].includes(
                        createWorkflow.id,
                      )
                        ? [
                            {
                              value: "template",
                              label: `${createWorkflow.title} @ ${createWorkflow.version}`,
                            },
                          ]
                        : []),
                    ]}
                    onChange={(mode) =>
                      patch({
                        workflow: initialWorkflow(
                          mode === "parallel" ? "parallel" : "single",
                        ),
                      })
                    }
                  />
                  <Button
                    onClick={() =>
                      setDialog({
                        dialog: "workflow",
                        workflowPurpose: "select",
                      })
                    }
                  >
                    选择模板
                  </Button>
                </div>
                }
              </Form.Item>
              {draft.sources?.length ? (
                <Form.Item label="关联来源">
                  {!context.preview && draft.sources.some(source => source.enterprise) && <Checkbox checked={draft.shareSources === true} onChange={event => patch({ shareSources: event.target.checked })}>固定来源正文并共享给项目成员</Checkbox>}
                  {draft.sources.map((source) => (
                    <Tag key={source.id}>
                      {source.title} · {source.state}
                    </Tag>
                  ))}
                  <Button
                    size="small"
                    type="link"
                    onClick={() => setDialog({ dialog: "sources" })}
                  >
                    修改
                  </Button>
                </Form.Item>
              ) : (
                <Button
                  type="link"
                  onClick={() => setDialog({ dialog: "sources" })}
                >
                  从来源添加
                </Button>
              )}
              <Divider />
              <Space style={{ display: "flex", justifyContent: "flex-end" }}>
                <Button onClick={close}>保留草稿</Button>
                <Button
                  type="primary"
                  htmlType="submit"
                  loading={blueprintDomainsStatus === 'loading'}
                  disabled={readonly || blueprintDomainsStatus === 'loading' || blueprintDomainsStatus === 'error'}
                >
                  创建任务
                </Button>
              </Space>
            </Form>
          )}
          {dialog === "requirements" && current && (
            <Form
              disabled={readonly || savingRequirements}
              layout="vertical"
              onFinish={() => {
                if (savingRequirements) return;
                void submit(async () => {
                  if (conflict) throw new Error("先明确处理新版本，再保存草稿");
                  const submittedDraftKey = draftKey;
                  const submittedVersion = current.version;
                  const submittedTaskId = task!.id;
                  const directApply = taskManageable;
                  setSavingRequirements(true);
                  if (directApply) {
                    setSelfCommittedRequirement({
                      taskId: submittedTaskId,
                      fromVersion: submittedVersion,
                      toVersion: submittedVersion + 1,
                    });
                  }
                  try {
                    await controller.requirements(input, submittedTaskId, requirementsDraft);
                    controller.clearDraft(submittedDraftKey);
                    close();
                    notice(
                      directApply
                        ? `要求已生效（v${submittedVersion + 1}），原版本与成果依据保留`
                        : "变更提案已提交，当前要求保持生效",
                    );
                  } catch (cause) {
                    setSelfCommittedRequirement(null);
                    throw cause;
                  } finally {
                    setSavingRequirements(false);
                  }
                });
              }}
            >
              <div style={{ maxHeight: "min(70vh, calc(100dvh - 220px))", overflowY: "auto", paddingRight: 8, paddingBottom: 8 }}>
                <div style={ux.row}>
                  <Tag>当前 v{current.version}</Tag>
                  <span style={ux.muted}>
                    {taskManageable
                      ? "直接生效"
                      : "由任务负责人或业务 Owner 确认后生效"}
                  </span>
                </div>
                {conflict && (
                  <Alert
                    type="warning"
                    title="当前要求已有新版本，本地草稿已保留"
                    description={
                      <div style={ux.stack}>
                        <div style={{ ...ux.card, whiteSpace: "pre-wrap" }}>
                          当前版本 v{current.version}：{current.goal}
                          <br />
                          范围：{current.scope}
                          <br />
                          完成标准：{current.criteria}
                        </div>
                        <Space wrap>
                          <Button
                            onClick={() => {
                              patch({
                                goal: current.goal,
                                scope: current.scope,
                                criteria: current.criteria,
                                baseVersion: current.version,
                              });
                              setConflictResolved(true);
                            }}
                          >
                            使用当前版本
                          </Button>
                          <Button
                            onClick={() => {
                              patch({
                                ...requirementsDraft,
                                baseVersion: current.version,
                              });
                              setConflictResolved(true);
                            }}
                          >
                            以本地草稿继续修订
                          </Button>
                        </Space>
                      </div>
                    }
                    style={{ margin: "12px 0" }}
                  />
                )}
                {field("goal", "目标", requirementsDraft.goal)}
                {field("scope", "范围", requirementsDraft.scope)}
                {field("criteria", "完成标准", requirementsDraft.criteria)}
                <Form.Item label="变更原因">
                  <Input
                    aria-label="变更原因"
                    placeholder="请说明本次需求变更或返工原因"
                    value={requirementsDraft.reason ?? ""}
                    onChange={(event) =>
                      patch({
                        ...(!draft.baseVersion ? requirementsDraft : {}),
                        reason: event.target.value,
                      })
                    }
                  />
                </Form.Item>
                {decidedRequirementNodes.length > 0 && (
                  <Form.Item label="已完成节点影响策略" required style={{ marginBottom: 4 }}>
                    <div style={ux.stack}>
                      {decidedRequirementNodes.map((entry) => {
                        const chosen = requirementImpacts[entry.id] ?? entry.defaultImpact;
                        const updateImpact = (nextImpact: TaskImpact) => {
                          const updated: Record<string, TaskImpact> = {
                            ...requirementImpacts,
                            [entry.id]: nextImpact,
                          };
                          if (nextImpact !== "keep" && task) {
                            const queue = [entry.id];
                            const visited = new Set<string>(queue);
                            while (queue.length) {
                              const sourceId = queue.shift()!;
                              for (const edge of task.workflow.edges) {
                                if (
                                  edge.from === sourceId &&
                                  (edge.kind === "dependency" || edge.kind === "conditional") &&
                                  !visited.has(edge.to)
                                ) {
                                  visited.add(edge.to);
                                  queue.push(edge.to);
                                  if (updated[edge.to] === "keep") updated[edge.to] = "recheck";
                                }
                              }
                            }
                          }
                          patch({
                            ...(!draft.baseVersion ? requirementsDraft : {}),
                            impacts: updated,
                          });
                        };
                        return (
                          <div
                            key={entry.id}
                            style={{
                              ...ux.row,
                              justifyContent: "space-between",
                              padding: "8px 12px",
                              borderRadius: 8,
                              border: ux.line,
                              background: "var(--ui-color-surface-sunken)",
                            }}
                          >
                            <Space size={6}>
                              <strong>{entry.title}</strong>
                              <Tag style={{ margin: 0 }}>{entry.status}</Tag>
                            </Space>
                            <Select<TaskImpact>
                              aria-label={`已完成节点影响策略：${entry.title}`}
                              placement="topLeft"
                              style={{ minWidth: 180 }}
                              value={chosen}
                              options={[
                                {
                                  value: "keep",
                                  label: "保持当前结论",
                                  disabled: entry.requiresRecheck,
                                },
                                { value: "recheck", label: "重新核对" },
                                { value: "new-round", label: "新开一轮返工" },
                              ]}
                              onChange={updateImpact}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </Form.Item>
                )}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "12px 0", marginTop: 8, borderTop: ux.line }}>
                <Button disabled={savingRequirements} onClick={close}>保留草稿</Button>
                <Button
                  type="primary"
                  htmlType="submit"
                  loading={savingRequirements}
                  disabled={readonly || taskStopped || conflict || savingRequirements}
                >
                  {taskManageable ? "保存并生效" : "提交变更提案"}
                </Button>
              </div>
            </Form>
          )}
          {(dialog === 'cancel' || dialog === 'reopen') && task && <Form layout="vertical" disabled={readonly || savingLifecycle} onFinish={() => submit(async () => {
            if (lifecycleInFlight.current) return;
            const reason = draft.reason?.trim();
            if (!reason) throw new Error(dialog === 'cancel' ? '请填写取消原因' : '请填写重开原因');
            const nodeIds = draft.continueNodes ?? [];
            if (dialog === 'reopen' && !nodeIds.length) throw new Error('请选择继续节点');
            lifecycleInFlight.current = true; setSavingLifecycle(true);
            try {
              await controller.lifecycle(input, task.id, dialog, { reason, ...(dialog === 'reopen' ? { nodeIds } : {}) });
              controller.clearDraft(draftKey); close();
              notice(taskManageable ? dialog === 'cancel' ? '任务已取消' : '任务已重开' : '申请已提交');
            } finally { lifecycleInFlight.current = false; setSavingLifecycle(false); }
          })}>
            <Form.Item label={dialog === 'cancel' ? '取消原因' : '重开原因'} required><Input.TextArea aria-label={dialog === 'cancel' ? '取消原因' : '重开原因'} rows={3} maxLength={2000} value={draft.reason ?? ''} onChange={event => patch({ reason: event.target.value })} /></Form.Item>
            {dialog === 'reopen' && <Form.Item label="继续节点" required><Select mode="multiple" placement="topLeft" aria-label="继续节点" value={draft.continueNodes ?? []} options={(() => { const counts = new Map<string, number>(); for (const entry of task.nodes) counts.set(entry.title, (counts.get(entry.title) ?? 0) + 1); return task.nodes.map((entry, index) => ({ value: entry.id, label: (counts.get(entry.title) ?? 0) > 1 ? `${entry.title}（#${index + 1} · ${entry.status}）` : entry.title })); })()} onChange={continueNodes => patch({ continueNodes })} /></Form.Item>}
            <Space style={{ display: 'flex', justifyContent: 'flex-end' }}><Button disabled={savingLifecycle} onClick={close}>保留草稿</Button><Button type="primary" danger={dialog === 'cancel'} htmlType="submit" loading={savingLifecycle} disabled={readonly || savingLifecycle || !draft.reason?.trim() || dialog === 'reopen' && !draft.continueNodes?.length}>{`${taskManageable ? '' : '申请'}${dialog === 'cancel' ? '取消任务' : '重开任务'}`}</Button></Space>
          </Form>}
          {dialog === 'progress' && task && node && <Form layout="vertical" disabled={readonly || savingProgress} onFinish={() => submit(async () => {
            if (progressInFlight.current) return;
            if (!draft.text?.trim()) throw new Error('请填写进展');
            progressInFlight.current = true;
            setSavingProgress(true);
            try {
              await controller.progress(input, task.id, node.id, draft.text);
              controller.clearDraft(draftKey); close(); notice('进展已记录');
            } finally {
              progressInFlight.current = false;
              setSavingProgress(false);
            }
          })}>
            <strong>{node.title}</strong>
            <Form.Item label="进展正文" required><Input.TextArea aria-label="进展正文" rows={6} maxLength={16000} value={draft.text ?? ''} onChange={event => patch({ text: event.target.value })} /></Form.Item>
            <Space style={{ display: 'flex', justifyContent: 'flex-end' }}><Button disabled={savingProgress} onClick={close}>保留草稿</Button><Button type="primary" htmlType="submit" loading={savingProgress} disabled={readonly || savingProgress}>记录进展</Button></Space>
          </Form>}
          {(dialog === "submit" || dialog === "external") && task && node && (
            <Form
              layout="vertical"
              onFinish={() => {
                if (submitInFlight.current) return;
                submitInFlight.current = true;
                setSavingSubmit(true);
                void submit(async () => {
                  const effectiveStatus = draft.status ?? (nodeDecidable && node.status === "待开始" ? "进行中" : node.status);
                  await controller.submit(
                    input,
                    task.id,
                    node.id,
                    { ...draft, status: effectiveStatus, taskGoalAchieved: goalConfirmed, analysisConfirmation },
                    dialog === "external" ? "CLI 预览" : "成员",
                  );
                  controller.clearDraft(draftKey);
                  close();
                  notice(effectiveStatus === "已完成" ? (nodeDecidable ? "成果与完成确认已一并记录" : "成果已保留，完成申请等待 Owner 核对") : "成果已提交");
                }).finally(() => {
                  submitInFlight.current = false;
                  setSavingSubmit(false);
                });
              }}
            >
              {dialog === "external" && (
                <Alert
                  type="info"
                  title="仅模拟当前会话通过 CLI 写回，不调用真实 CLI"
                  style={{ marginBottom: 14 }}
                />
              )}
              <div style={ux.row}>
                <Tag><TaskIdentifier task={task} /></Tag>
                <strong>{node.title}</strong>
                <span style={ux.muted}>
                  要求 v{current?.version} · {input.actor.name}
                </span>
              </div>
              <Form.Item
                label="成果正文"
                required
                style={{ marginTop: 16 }}
              >
                <Input.TextArea
                  aria-label="成果正文"
                  rows={6}
                  value={draft.text ?? ""}
                  onChange={(event) =>
                    patch({
                      text: event.target.value,
                      basis: draft.basis ?? current?.version,
                    })
                  }
                />
              </Form.Item>
              <Form.Item label="来源会话">
                <Select
                  aria-label="来源会话"
                  allowClear
                  placeholder="成员直接提交"
                  value={draft.sessionId}
                  options={node.sessions
                    .filter((session) => session.owner === input.actor.id)
                    .map((session) => ({
                      value: session.id,
                      label: `${memberName(session.owner, '会话所有者')} · ${session.title} · ${session.id}`,
                    }))}
                  onChange={(sessionId) =>
                    patch({
                      sessionId,
                      basis: sessionId
                        ? node.sessions.find(
                            (session) => session.id === sessionId,
                          )?.basis
                        : current?.version,
                    })
                  }
                />
              </Form.Item>
              <Form.Item label="成果依据版本">
                <Select
                  aria-label="成果依据版本"
                  disabled={!!draft.sessionId}
                  value={
                    draft.sessionId
                      ? node.sessions.find(
                          (session) => session.id === draft.sessionId,
                        )?.basis
                      : (draft.basis ?? current?.version)
                  }
                  options={task.requirements.map((requirement) => ({
                    value: requirement.version,
                    label: `要求 v${requirement.version} · ${requirement.goal}`,
                  }))}
                  onChange={(basis) => patch({ basis })}
                />
              </Form.Item>
              <Form.Item label="节点状态">
                <Select
                  aria-label="节点状态"
                  value={draft.status ?? node.status}
                  options={(nodeDecidable ? statuses : [node.status, "已完成"]).filter((value, index, values) => values.indexOf(value) === index).map((value) => ({ value, label: value === "已完成" ? "同时申请 / 确认完成" : value }))}
                  onChange={(status) => patch({ status })}
                />
              </Form.Item>
              {draft.status === "已完成" && state.live && (isAnalysis || willCompleteTask) && <div style={{ ...ux.stack, gap: 8, marginBottom: 12 }}>
                {isAnalysis && <Checkbox checked={!!analysisConfirmation} onChange={event => setAnalysisRevision(event.target.checked ? Number(task.workflow.version) : undefined)}>确认沿用当前后续流程（v{task.workflow.version}{hasDownstreamEdges ? '' : '，当前无后续节点'}）</Checkbox>}
                {willCompleteTask && <Checkbox checked={goalConfirmed} onChange={event => setGoalConfirmed(event.target.checked)}>如本节点结束整个任务，我确认任务目标已达成</Checkbox>}
              </div>}
              {!nodeDecidable &&
                draft.status &&
                draft.status !== node.status && (
                  <Alert
                    type="info"
                    title="进展直接生效；节点状态变更待任一 Owner 确认"
                    style={{ marginBottom: 14 }}
                  />
                )}
              <Space style={{ display: "flex", justifyContent: "flex-end" }}>
                <Button disabled={savingSubmit} onClick={close}>保留草稿</Button>
                <Button type="primary" htmlType="submit" loading={savingSubmit} disabled={savingSubmit || readonly || (draft.status === "已完成" && state.live && ((isAnalysis && !analysisConfirmation) || (willCompleteTask && !goalConfirmed)))}>
                  {draft.status === "已完成" ? (nodeDecidable ? "提交并完成节点" : "提交成果与完成申请") : "提交"}
                </Button>
              </Space>
            </Form>
          )}
          {dialog === "assign" && node && task && (() => {
            const selectedOwner = assignee || node.owner;
            const departedOwner = Boolean(node.owner && !input.members.some((member) => member.id === node.owner));
            const departedLabel = memberName(node.owner, "原负责人（已移出）");
            const assignOptions = [
              ...(departedOwner
                ? [{ value: node.owner, label: departedLabel, disabled: true, search: departedLabel.toLowerCase() }]
                : []),
              ...personOptions(input.members),
            ];
            return (
            <Form
              layout="vertical"
              onFinish={() =>
                submit(async () => {
                  if (selectedOwner && !input.members.some((member) => member.id === selectedOwner)) {
                    throw new Error("原负责人已移出团队，请选择当前团队成员作为新负责人");
                  }
                  await controller.assign(
                    input,
                    task.id,
                    node.id,
                    selectedOwner,
                    feedback,
                  );
                  controller.clearDraft(draftKey);
                  close();
                  notice("分工已立即生效，交接记录保留");
                })
              }
            >
              <div style={{ ...ux.row, marginBottom: 16 }}><TaskIdentifier task={task} /><strong>{node.title}</strong></div>
              <Form.Item label="负责人">
                <Select
                  aria-label="交接负责人"
                  showSearch
                  filterOption={filterPersonOption}
                  value={selectedOwner || undefined}
                  placeholder="请选择负责人"
                  options={assignOptions}
                  onChange={setAssignee}
                />
              </Form.Item>
              {(["delivered", "unresolved", "next"] as const).map(
                (key, index) => (
                  <Form.Item
                    key={key}
                    label={["已交付", "未决问题", "下一步"][index]}
                  >
                    <Input.TextArea
                      rows={2}
                      aria-label={["已交付", "未决问题", "下一步"][index]}
                      value={feedback[key]}
                      onChange={(event) =>
                        setFeedback((previous) => ({
                          ...previous,
                          [key]: event.target.value,
                        }))
                      }
                    />
                  </Form.Item>
                ),
              )}
              <div style={ux.row}>
                <Button type="primary" htmlType="submit" disabled={readonly}>
                  保存分工与交接
                </Button>
                <Button
                  disabled={readonly}
                  onClick={() => {
                    if (!feedback.unresolved.trim()) {
                      setError("请在未决问题中写明无法承担或阻塞原因");
                      return;
                    }
                    run(async () => {
                      await controller.progress(input, task.id, node.id, feedback.unresolved);
                      controller.clearDraft(draftKey);
                      close();
                    });
                  }}
                >
                  反馈无法承担 / 阻塞
                </Button>
              </div>
            </Form>
            );
          })()}
          {dialog === "material" && task && (
            <Form layout="vertical">
              <div style={ux.row}>
                <Select
                  aria-label="材料关联范围"
                  value={materialScope}
                  options={[
                    { value: "task", label: "整个任务" },
                    { value: "node", label: `节点：${node?.title}` },
                  ]}
                  onChange={setMaterialScope}
                  style={{ minWidth: 200 }}
                />
                <Select
                  allowClear
                  aria-label="关联进展"
                  placeholder="关联本次进展（可选）"
                  style={{ minWidth: 230 }}
                  value={submissionId}
                  options={node?.submissions.map((result) => ({
                    value: result.id,
                    label: `${memberName(result.author, '提交者')} · ${result.text.slice(0, 24)}`,
                  }))}
                  onChange={setSubmissionId}
                />
                {materialScope === "node" && nodeDeliverables.length > 0 && (
                  <Select
                    allowClear
                    aria-label="对应交付物"
                    placeholder="对应交付物（可选）"
                    style={{ minWidth: 200 }}
                    value={deliverableKey}
                    options={nodeDeliverables.map((item) => ({
                      value: item.key,
                      label: `${item.name}${item.required ? "（必需）" : ""}`,
                    }))}
                    onChange={setDeliverableKey}
                  />
                )}
              </div>
              <Divider />
              <Upload
                showUploadList={false}
                disabled={readonly}
                beforeUpload={(file) => {
                  submit(async () => {
                    const url = context.preview ? URL.createObjectURL(file) : "";
                    const material = { title: file.name, url, kind: "文件" as const, size: file.size, nodeId: materialScope === "node" ? node?.id : undefined, submissionId, ...(materialScope === "node" && deliverableKey ? { deliverableKey } : {}) };
                    if (controller instanceof LiveExperienceController) await controller.material(input, task.id, material, file);
                    else controller.material(input, task.id, material);
                    controller.clearDraft(draftKey);
                    notice(context.preview ? "所选文件已保留于预览内存，可查看或下载" : "文件已校验并发布");
                    close();
                  });
                  return false;
                }}
              >
                <Button disabled={readonly}>选择本地文件</Button>
              </Upload>
              <Divider>或添加链接</Divider>
              <Form.Item label="名称">
                <Input
                  aria-label="材料名称"
                  value={fileTitle}
                  onChange={(event) => setFileTitle(event.target.value)}
                />
              </Form.Item>
              <Form.Item label="链接">
                <Input
                  aria-label="材料链接"
                  value={link}
                  onChange={(event) => setLink(event.target.value)}
                  placeholder="https://…"
                />
              </Form.Item>
              <Form.Item label="来源类型">
                <Select
                  aria-label="材料来源类型"
                  value={materialKind}
                  options={["链接", "仓库", "PR"].map((value) => ({
                    value,
                    label: value,
                  }))}
                  onChange={setMaterialKind}
                />
              </Form.Item>
              <Button
                type="primary"
                disabled={readonly}
                onClick={() =>
                  submit(async () => {
                    const url = new URL(link);
                    if (!["https:", "http:"].includes(url.protocol))
                      throw new Error("链接只接受 http 或 https");
                    if (!fileTitle.trim()) throw new Error("请填写材料名称");
                    await controller.material(input, task.id, {
                      title: fileTitle,
                      url: url.href,
                      kind: materialKind,
                      nodeId: materialScope === "node" ? node?.id : undefined,
                      submissionId,
                      ...(materialScope === "node" && deliverableKey ? { deliverableKey } : {}),
                    });
                    controller.clearDraft(draftKey);
                    close();
                  })
                }
              >
                添加链接
              </Button>
            </Form>
          )}
          {dialog === "sessions" && task && controller instanceof LiveExperienceController && (node
            ? <LiveSessionPanel key={`${task.id}:${node.id}`} context={context} input={input} taskId={task.id} nodeId={node.id} taskTitle={task.title} nodeTitle={node.title} roundId={controller.view(task.id).nodes.find(n => n.nodeId === node.id)!.round.roundId} />
            : <LiveSessionPanel key={`${task.id}:task`} context={context} input={input} taskId={task.id} taskTitle={task.title} />)}
          {dialog === "sessions" && task && node && context.preview && (
            <>
              <Alert
                type="info"
                title={
                  readonly
                    ? "公开只读，不提供会话加载或作业操作"
                    : "预览仅准备上下文与会话关联，不启动真实 iCode"
                }
              />
              {!readonly && (
                <>
                  <div style={ux.card}>
                    <strong>
                      {task.title} · {node.title}
                    </strong>
                    <p style={ux.copy}>
                      要求 v{current?.version}：{current?.goal}
                    </p>
                    <p style={ux.muted}>
                      {node.submissions.length} 项进展与成果 ·{" "}
                      {task.events.length} 项过程记录
                    </p>
                  </div>
                  <Select
                    aria-label="接续方式"
                    value={sessionChoice}
                    onChange={setSessionChoice}
                    options={[
                      { value: "new", label: "明确新开会话，继续同一任务" },
                      { value: "original", label: "恢复本人原会话" },
                    ]}
                  />
                  {sessionChoice === "original" && (
                    <Select
                      aria-label="本人原会话"
                      placeholder="选择本人原会话"
                      value={original || undefined}
                      onChange={setOriginal}
                      options={node.sessions
                        .filter((session) => session.owner === input.actor.id)
                        .map((session) => ({
                          value: session.id,
                          label: `${session.title} · ${session.id} · ${input.scene === "session-unavailable" ? "不可恢复" : session.status}`,
                        }))}
                      notFoundContent="没有本人原会话，请明确选择新开"
                    />
                  )}
                  <Button
                    type="primary"
                    onClick={() =>
                      submit(async () => {
                        if (!input.project.localPath) {
                          close();
                          context.emitIntent?.({
                            type: "experience.configure-path",
                          });
                          return;
                        }
                        if (task.lifecycle !== "active")
                          throw new Error(
                            "请先恢复或重开任务；历史会话关联保留",
                          );
                        if (sessionChoice === "original" && !original)
                          throw new Error("请选择本人原会话");
                        const id = controller.session(
                          input,
                          task.id,
                          node.id,
                          sessionChoice === "original" ? original : undefined,
                        );
                        notice(
                          `已准备预览上下文：${id} · ${now()}；未启动进程`,
                        );
                        close();
                      })
                    }
                  >
                    {!input.project.localPath
                      ? "配置我的本机目录"
                      : sessionChoice === "original"
                        ? "预览恢复原会话"
                        : "预览新会话接续"}
                  </Button>
                </>
              )}
            </>
          )}
          {dialog === "share" && task && (
            <>
              <Input.TextArea
                aria-label="任务定位链接"
                readOnly
                rows={3}
                value={shareUrl}
              />
              <div style={ux.row}>
                <Button
                  type="primary"
                  onClick={() =>
                    submit(async () => {
                      void writeClipboardText(shareUrl).then(
                        () => notice("定位链接已复制"),
                        () => setError("无法写入剪贴板，可从上方复制链接"),
                      );
                    })
                  }
                >
                  复制定位链接
                </Button>
                <Button
                  onClick={() => {
                    window.location.hash = new URL(shareUrl).hash;
                    notice("已定位当前任务与节点");
                  }}
                >
                  在当前页定位
                </Button>
              </div>
              <span style={ux.muted}>链接不扩大访问权限，公开身份仍只读。</span>
            </>
          )}
        </div>
      </Modal>
    </>
  );
}

function TrialFlowEditor({ value: initial, editable, onApply }: { value: ExperienceWorkflow; editable: boolean; onApply(value: ExperienceWorkflow): void }) {
  const [value, setValue] = useState(() => structuredClone(initial)), [valid, setValid] = useState(true)
  return <><WorkflowEditor value={value} onChange={setValue} readonly={!editable} errors={[]} onValidityChange={setValid} />{editable && <Button type="primary" disabled={!valid} onClick={() => onApply(value)}>应用到本次试运行</Button>}</>
}
