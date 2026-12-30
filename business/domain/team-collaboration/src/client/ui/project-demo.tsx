// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { TaskManagementDemo } from "./project-management-view.js";
import { useCallback, useMemo, useEffect } from "react";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import {
  Action,
  colors,
  Detail,
  Link,
  mountReact,
  s,
  Section,
} from "@icode-teams/plugin-sdk/ui/workspace";
import {
  isTaskDraftIntent,
  type IntakeDemoInput,
  type ProjectPage,
} from "@icode-teams/plugin-sdk/ui/workspace";
import { DeliveryDemo } from "./project-delivery.js";
import { ReleaseDemo } from "./project-release.js";
import { demoSessions } from "./project-demo-state.js";

import {
  isRecord,
  isWorkspaceInput,
  workKey,
  type DemoWorkContext,
} from "@icode-teams/plugin-sdk/ui/workspace";
import { nodeNames, taskNodes } from "./project-demo-state.js";

function CollaborationDemo({ context }: { context: UiMountContext }) {
  const [state, update] = demoSessions.useSession(context.projectId ?? "teams");
  const workspace = context.regionInput;
  if (!isWorkspaceInput(workspace)) throw new Error("项目工作区输入无效");
  const tab: ProjectPage =
    context.tab === "delivery" || context.tab === "release"
      ? context.tab
      : "management";
  const view =
    context.objectId === "versions" || state.taskDrawer ? "versions" : "intake";
  const input = useMemo<IntakeDemoInput>(
    () => ({
      schema: "intake-demo-v1",
      role: state.role,
      tasks: state.tasks,
      workspace,
    }),
    [state.role, state.tasks, workspace],
  );
  const onDraft = useCallback(
    (intent: unknown) => {
      if (
        isRecord(intent) &&
        ["demo.work-context", "demo.navigation-applied"].includes(
          String(intent.type),
        )
      ) {
        context.emitIntent?.(intent);
        return;
      }
      if (
        intent &&
        typeof intent === "object" &&
        "type" in intent &&
        intent.type === "navigate"
      ) {
        if (
          "objectId" in intent &&
          typeof intent.objectId === "string" &&
          state.tasks.some((task) => task.id === intent.objectId)
        )
          update({
            taskDrawer: intent.objectId,
            managementWork: intent.objectId,
          });
        context.emitIntent?.(intent);
        return;
      }
      if (!isTaskDraftIntent(intent))
        throw new Error("需求区域返回了无效的演示任务草稿");
      update((previous) => ({
        ...previous,
        tasks: previous.tasks.some((task) => task.id === intent.draft.id)
          ? previous.tasks
          : [...previous.tasks, structuredClone(intent.draft)],
      }));
    },
    [update, context, state.tasks],
  );
  const navigate = (tab: ProjectPage, objectId?: string) =>
    context.emitIntent?.({ type: "navigate", tab, objectId });
  const task = state.tasks.find((task) => task.id === state.taskDrawer);
  useEffect(() => {
    const target = workspace.selection?.target;
    if (
      !target ||
      target.page !== tab ||
      tab === "release" ||
      (target.page === "management" && !target.item?.startsWith("T"))
    )
      return;
    const item = state.tasks.find(
      (task) =>
        task.id === (target.page === "delivery" ? target.task : target.item),
    );
    if (!item) throw new Error("会话关联任务不存在");
    if (target.page === "delivery") {
      if (!taskNodes(item).includes(target.node!))
        throw new Error("会话关联节点不存在");
      update({ taskId: item.id, nodeId: target.node! });
    } else update({ taskDrawer: item.id, managementWork: item.id });
    context.emitIntent?.({
      type: "demo.navigation-applied",
      id: workspace.selection!.id,
    });
  }, [workspace.selection, tab, context, update, state.tasks]);
  useEffect(() => {
    if (
      workspace.closeDetails &&
      workspace.closeDetails !== state.lastCloseDetails
    )
      update({
        taskDrawer: null,
        featureOpen: false,
        lastCloseDetails: workspace.closeDetails,
      });
  }, [workspace.closeDetails, update, state.lastCloseDetails]);
  const selectedTask = state.tasks.find(
    (item) => item.id === (state.taskDrawer ?? state.managementWork),
  );
  const activeTask = state.tasks.find((item) => item.id === state.taskId)!;
  const selectedNode = taskNodes(activeTask).includes(state.nodeId)
    ? state.nodeId
    : taskNodes(activeTask)[0];
  const work =
    tab === "delivery"
      ? {
          projectId: context.projectId!,
          target: {
            page: "delivery" as const,
            task: activeTask.id,
            node: selectedNode,
          },
          title: activeTask.title,
          short: `${activeTask.id} · ${nodeNames[selectedNode]}`,
          location: `${activeTask.id} / ${nodeNames[selectedNode]}`,
          status: activeTask.status,
          action:
            (
              {
                review: "辅助评审",
                build: "开发实现",
                clarify: "澄清需求",
                design: "设计方案",
                test: "测试验证",
                accept: "交付验收",
              } as Record<string, string>
            )[selectedNode] ?? nodeNames[selectedNode],
          alternatives: ["整理节点成果", "分析实现影响"],
          inputs: [activeTask.goal, activeTask.scope, activeTask.origin],
          criteria: activeTask.criteria,
          resultTitle: `${nodeNames[selectedNode]}成果草稿`,
          resultText: `结合${activeTask.title}的目标和验收标准，补充${nodeNames[selectedNode]}记录，待负责人核对。`,
          owner: state.role,
        }
      : tab === "management" && view === "versions" && selectedTask
        ? {
            projectId: context.projectId!,
            target: { page: "management" as const, item: selectedTask.id },
            title: selectedTask.title,
            short: selectedTask.id,
            location: `版本安排 / ${selectedTask.version}`,
            status: selectedTask.status,
            action: "细化任务",
            alternatives: ["澄清交付标准"],
            inputs: [selectedTask.goal, selectedTask.scope],
            criteria: selectedTask.criteria,
            resultTitle: "任务细化草稿",
            resultText: "核对目标、范围、负责人和可验证的交付标准。",
            owner: state.role,
          }
        : null;
  const workJson = JSON.stringify(
    work
      ? ({ ...work, key: workKey(work.target) } satisfies DemoWorkContext)
      : null,
  );
  useEffect(() => {
    if (tab === "delivery" || (tab === "management" && view === "versions"))
      context.emitIntent?.({
        type: "demo.work-context",
        context: JSON.parse(workJson),
      });
  }, [context, tab, view, workJson]);
  return (
    <div style={{ ...s.root, minHeight: 750 }}>
      {tab === "management" ? (
        <TaskManagementDemo
          context={context}
          state={state}
          update={update}
          input={input}
          onDraft={onDraft}
          navigate={navigate}
          view={view}
        />
      ) : tab === "delivery" ? (
        <DeliveryDemo
          state={state}
          onChange={update}
          onNavigate={navigate}
          draft={workspace.draft}
        />
      ) : (
        <ReleaseDemo
          projectId={context.projectId ?? "teams"}
          state={state}
          onChange={update}
          workspace={workspace}
          context={context}
          onTask={(id) => {
            if (!state.tasks.some((task) => task.id === id)) {
              update({ taskDrawer: id });
              return;
            }
            update({ taskId: id });
            navigate("delivery");
          }}
        />
      )}
      {task && tab === "management" && (
        <Detail
          modal={false}
          title={`${task.id} · ${task.title}`}
          onClose={() => update({ taskDrawer: null })}
        >
          <Section title="目标与范围">
            <p>{task.goal}</p>
            <p>{task.scope}</p>
          </Section>
          <Section title="来源与背景">
            <p>{task.origin}</p>
            <p>{task.sourceIds.join("、") || "项目 Owner 确认"}</p>
          </Section>
          <Section title="交付标准">
            <ul>
              {task.criteria.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </Section>
          <p>
            负责人 {task.owner} · {task.due} · {task.version}
          </p>
          <Action
            primary
            onClick={() => {
              update({ taskId: task.id, taskDrawer: null });
              navigate("delivery");
            }}
          >
            进入任务交付
          </Action>
        </Detail>
      )}
      {state.taskDrawer && !task && (
        <Detail
          modal={false}
          title="历史任务引用"
          onClose={() => update({ taskDrawer: null })}
        >
          <p>
            {state.taskDrawer}{" "}
            属于历史版本，当前演示任务列表未提供其完整交付记录。
          </p>
        </Detail>
      )}
    </div>
  );
}
export function mountProjectDemo(
  container: HTMLElement,
  context: UiMountContext,
) {
  if (!context.preview || !["teams", "chrys"].includes(context.projectId ?? ""))
    throw new Error("项目协作区域仅支持显式演示项目");
  return mountReact(
    container,
    context,
    <CollaborationDemo context={context} />,
  );
}

function ProjectSummary({ context }: { context: UiMountContext }) {
  const [state, update] = demoSessions.useSession(context.projectId ?? "teams");
  const tasks = state.tasks.filter((task) => task.version === "10.23"),
    published = !!state.published["10.23"];
  return (
    <footer
      style={{
        ...s.between,
        borderTop: `1px solid ${colors.line}`,
        paddingTop: "var(--ui-space-3)",
        flexWrap: "wrap",
      }}
    >
      <div>
        <Link
          onClick={() => {
            update({ selectedVersion: "10.23" });
            context.emitIntent?.({
              type: "navigate",
              tab: published ? "release" : "management",
            });
          }}
        >
          10.23 {published ? "已发布 · 观察中" : "迭代"} →
        </Link>
        <small style={{ ...s.note, display: "block" }}>
          {tasks.filter((task) => task.status === "已验收").length} /{" "}
          {tasks.length} 项任务已验收
        </small>
      </div>
      <Action
        primary
        onClick={() =>
          context.emitIntent?.({ type: "navigate", tab: "content" })
        }
      >
        进入项目 →
      </Action>
    </footer>
  );
}
export function mountProjectSummary(
  container: HTMLElement,
  context: UiMountContext,
) {
  if (!context.preview) throw new Error("项目摘要需要显式演示上下文");
  return mountReact(container, context, <ProjectSummary context={context} />);
}

function ProjectRole({ context }: { context: UiMountContext }) {
  const [state, update] = demoSessions.useSession(context.projectId!);
  return (
    <select
      style={{
        font: "inherit",
        fontSize: "var(--ui-font-size-eyebrow)",
        maxWidth: 88,
        border: 0,
        background: "var(--ui-color-workspace)",
        color: "var(--ui-color-workspace-text)",
        padding: 5,
      }}
      aria-label="预览身份"
      value={state.role}
      onChange={(event) => update({ role: event.target.value })}
    >
      <option value="A">A · Owner</option>
      <option value="B">B · 交付人员</option>
      <option value="C">C · 协作人员</option>
    </select>
  );
}
export function mountProjectRole(
  container: HTMLElement,
  context: UiMountContext,
) {
  if (!context.preview || !["teams", "chrys"].includes(context.projectId ?? ""))
    throw new Error("演示身份需要项目上下文");
  return mountReact(container, context, <ProjectRole context={context} />, {
    surface: "inherit",
  });
}
