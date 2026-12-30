// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DemoWorkDraft } from "@icode-teams/plugin-sdk/ui/workspace";
import { DeliveryGraph } from "./project-delivery-graph.js";
import {
  DeliveryTaskList,
  DeliveryContext,
} from "./project-delivery-sidebar.js";
import { useState } from "react";
import { Input } from "antd";
import {
  Action,
  colors,
  Detail,
  Link,
  s,
  Section,
  Tag,
} from "@icode-teams/plugin-sdk/ui/workspace";
import {
  nodeNames,
  nodeStage,
  taskNodes,
  type DemoState,
  type UpdateDemo,
} from "./project-demo-state.js";
import type { ProjectPage } from "@icode-teams/plugin-sdk/ui/workspace";

export function DeliveryDemo({
  state,
  onChange,
  onNavigate,
  draft,
}: {
  draft?: DemoWorkDraft;
  state: DemoState;
  onChange: UpdateDemo;
  onNavigate(tab: ProjectPage): void;
}) {
  const [modal, setModal] = useState<
    | { kind: "workflow" }
    | { kind: "artifact"; title: string; brief: string }
    | null
  >(null);
  const task = state.tasks.find((task) => task.id === state.taskId)!;
  const nodes = taskNodes(task),
    selected = nodes.includes(state.nodeId) ? state.nodeId : nodes[0];
  const parallel = nodes.includes("prep");
  const stage = nodeStage(task, selected, state);
  const review = selected === "review";
  const design = review ? nodeStage(task, "design", state) : null;
  const waitingReview = review && stage.status === "待 C 评审";
  const reviewQuestion =
    task.id === "T104"
      ? "取消应用能否保持原配置？重复加入时，会不会覆盖已确认的目录配置？"
      : `请对照交付约定检查方案：${task.criteria.join("；")}`;
  const canWork = stage.owner.includes(state.role),
    key = `${task.id}:${selected}`;
  const note = state.notes[key] ?? "";
  const setNote = (value: string) =>
    onChange((previous) => ({
      ...previous,
      notes: { ...previous.notes, [key]: value },
    }));
  const reviewPassed = nodeStage(task, "review", state).status === "已通过";
  const buildDone = nodeStage(task, "build", state).status === "已完成";
  const testDone = nodeStage(task, "test", state).status === "已通过";
  const changeNode = (status: string) => {
    onChange((previous) => ({
      ...previous,
      nodeChanges: {
        ...previous.nodeChanges,
        [key]: status,
        ...(selected === "review" && status === "待补充"
          ? { [`${task.id}:design`]: "待补充" }
          : {}),
      },
      feedback: { ...previous.feedback, [key]: note },
      history: [
        `${nodeNames[selected]} · ${status} · 成员 ${previous.role}${note ? "：" + note : ""}`,
        ...previous.history,
      ],
      tasks:
        selected === "accept" && status === "已通过"
          ? previous.tasks.map((item) =>
              item.id === task.id ? { ...item, status: "已验收" } : item,
            )
          : previous.tasks,
    }));
    setNote("");
  };
  const row = (title: string, content: string) => (
    <Section title={title}>
      <p style={{ margin: 0, color: colors.muted }}>{content}</p>
    </Section>
  );
  return (
    <div style={{ display: "flex", minHeight: 750, minWidth: 0 }}>
      <DeliveryTaskList task={task} state={state} onChange={onChange} />
      <main
        style={{
          margin:0,
          flex: 1,
          minWidth: 0,
          ...s.stack,
          padding: "var(--ui-block-padding-y) 20px",
        }}
      >
        <DeliveryGraph
          task={task}
          state={state}
          selected={selected}
          onChange={onChange}
          onWorkflow={() => setModal({ kind: "workflow" })}
        />{" "}
        <section
          style={{
            ...s.stack,
            gap: "var(--ui-space-3)",
            borderTop: `1px solid ${colors.line}`,
            paddingTop: "var(--ui-space-3)",
          }}
        >
          <div style={s.between}>
            <h2 style={{ ...s.h2, fontSize: 16 }}>{nodeNames[selected]}</h2>
            <small style={s.note}>责任人 {stage.owner}</small>
          </div>
          <div style={s.row}>
            <Tag tone={stage.status}>{stage.status}</Tag>
            <span style={s.note}>{stage.brief}</span>
          </div>
          {draft &&
            draft.context.target.task === task.id &&
            draft.context.target.node === selected && (
              <Section title="iCode 回传草稿 · 待确认">
                <p>{draft.context.resultText}</p>
                <Action onClick={() => setNote(draft.context.resultText)}>
                  填入节点意见
                </Action>
              </Section>
            )}
          <Section title="输入">
            <p style={{ margin: 0, color: colors.muted }}>
              {selected === "clarify"
                ? `${task.origin} · 原始来源与背景`
                : selected === "test"
                  ? "开发实现结果 ＋ 测试准备的验证场景（汇合输入）"
                  : "任务目标、交付标准、上游节点成果及当前修订的约定"}
            </p>
            {design && design.output !== "—" && (
              <div style={{ ...s.panel, padding: "var(--ui-space-inner)" }}>
                <Link
                  onClick={() => setModal({
                    kind: "artifact", title: design.output, brief: design.brief,
                  })}
                >
                  ▤ {design.output} →
                </Link>
                <small style={{ ...s.note, display: "block" }}>
                  B 提交 · 本次评审依据
                </small>
              </div>
            )}
          </Section>
          {row("工作进展", stage.brief)}
          <Section title="产出">
            {stage.output === "—" ? (
              <span style={s.note}>尚无产出</span>
            ) : (
              <Link
                onClick={() => setModal({
                  kind: "artifact", title: stage.output, brief: stage.brief,
                })}
              >
                ▤ {stage.output} →
              </Link>
            )}
          </Section>
          <Section title="协作结论">
            {review && (
              <div style={{
                borderLeft: `2px solid ${colors.green}`,
                paddingLeft: "var(--ui-space-inner)",
              }}>
                <h3 style={s.h2}>A · 产品范围已确认</h3>
                <p style={{ ...s.note, marginBottom: 0 }}>
                  {task.id === "T104"
                    ? "首期只处理成员选中的目录；批量应用不在本次范围。与当前交付约定一致。"
                    : `已确认本次范围：${task.scope}与当前交付约定一致。`}
                </p>
              </div>
            )}
            {waitingReview || (review && stage.status === "待补充") ? (
              <div style={{
                ...s.panel,
                borderColor: "var(--ui-color-warning)",
                background: "var(--ui-color-warning-soft)",
                padding: "var(--ui-space-inner)",
              }}>
                <h3 style={{ ...s.h2, color: colors.amber }}>
                  {waitingReview
                    ? `${state.role === "C" ? "需要你评审" : "等待 C 评审"} · 技术方案`
                    : "待 B 补充 · C 的评审意见"}
                </h3>
                <p style={{ marginBottom: 0 }}>
                  {waitingReview ? reviewQuestion : state.feedback[key]}
                </p>
                {waitingReview && state.role !== "C" && (
                  <p style={{ ...s.note, marginBottom: 0 }}>评审结论会保留在这个环节。</p>
                )}
              </div>
            ) : (
              <p style={{ margin: 0, color: colors.muted }}>
                {state.feedback[key] ||
                  (stage.status === "已通过" || stage.status === "已完成"
                    ? "已按当前任务约定确认，记录保留在本次演示中。"
                    : "尚未形成最终确认结论。")}
              </p>
            )}
          </Section>
          {canWork && task.status !== "已验收" && (
            <div style={s.stack}>
              <Input.TextArea
                aria-label="节点意见"
                placeholder="记录结论、待解决问题或补充要求（本地演示）"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                rows={2}
              />
              <div style={s.row}>
                {selected === "review" && (
                  <>
                    <Action primary onClick={() => changeNode("已通过")}>
                      确认评审通过
                    </Action>
                    <Action
                      disabled={!note.trim()}
                      onClick={() => changeNode("待补充")}
                    >
                      要求补充 · 返回设计
                    </Action>
                  </>
                )}
                {selected === "design" && (
                  <Action
                    primary
                    onClick={() => {
                      changeNode("已提交");
                      onChange((previous) => ({
                        ...previous,
                        nodeChanges: {
                          ...previous.nodeChanges,
                          [`${task.id}:review`]: "待 C 评审",
                        },
                      }));
                    }}
                  >
                    提交修订方案
                  </Action>
                )}
                {selected === "build" && (
                  <Action
                    primary
                    disabled={parallel && !reviewPassed}
                    onClick={() => changeNode("已完成")}
                  >
                    模拟提交实现与自测
                  </Action>
                )}
                {selected === "test" && (
                  <Action
                    primary
                    disabled={!buildDone}
                    onClick={() => changeNode("已通过")}
                  >
                    模拟提交验证记录
                  </Action>
                )}
                {selected === "accept" && (
                  <Action
                    primary
                    disabled={task.status !== "待验收" && !testDone}
                    onClick={() => changeNode("已通过")}
                  >
                    确认交付验收
                  </Action>
                )}
                {["clarify", "prep", "research", "proposal"].includes(
                  selected,
                ) && (
                  <Action onClick={() => changeNode("已完成")}>
                    模拟提交本环节成果
                  </Action>
                )}
              </div>
            </div>
          )}
          {!!state.history.length && (
            <Section title="协作记录">
              {state.history.slice(0, 4).map((entry, index) => (
                <p key={index} style={s.note}>
                  {entry}
                </p>
              ))}
            </Section>
          )}
        </section>
      </main>
      <DeliveryContext
        task={task}
        state={state}
        onChange={onChange}
        onNavigate={onNavigate}
      />{" "}
      {modal && (
        <Detail
          modal={false}
          title={modal.kind === "workflow" ? "协作流程定义" : modal.title}
          onClose={() => setModal(null)}
        >
          {modal.kind === "workflow" ? (
            <>
              <p>当前展示任务采用的协作关系与节点作业边界。</p>
              <p>
                高码定义、模板版本与修订协议仍待确认，本次不提供未经确认的编辑器。
              </p>
              <p>{nodes.map((id) => nodeNames[id]).join(" → ")}</p>
            </>
          ) : (
            <>
              <p>
                {task.id} · {nodeNames[selected]} · {modal.title}
              </p>
              <p>{modal.brief}</p>
              <p style={s.note}>
                设计原型中的演示成果。没有上传或提交真实代码。
              </p>
            </>
          )}
        </Detail>
      )}
    </div>
  );
}
