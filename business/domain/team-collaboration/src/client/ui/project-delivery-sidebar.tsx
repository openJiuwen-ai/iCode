// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  colors,
  Link,
  s,
  Section,
  Tag,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { ProjectPage } from "@icode-teams/plugin-sdk/ui/workspace";
import type { DemoTaskDraft } from "./demo-contract.js";
import {
  taskNodes,
  type DemoState,
  type UpdateDemo,
} from "./project-demo-state.js";
type Props = { task: DemoTaskDraft; state: DemoState; onChange: UpdateDemo };
export function DeliveryTaskList({ task, state, onChange }: Props) {
  return (
    <aside
      style={{
        width: 190,
        flexShrink: 0,
        borderRight: `1px solid ${colors.line}`,
        background: colors.soft,
        padding: "var(--ui-space-3)",
      }}
    >
      <h2 style={{ ...s.h2, marginBottom: "var(--ui-space-3)" }}>任务列表</h2>
      <div style={s.stack}>
        {state.tasks
          .toSorted(
            (a, b) =>
              Number(a.status === "已验收") - Number(b.status === "已验收"),
          )
          .map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={task.id === item.id}
              onClick={() =>
                onChange({
                  taskId: item.id,
                  nodeId:
                    item.status === "待验收"
                      ? "accept"
                      : taskNodes(item).includes("review")
                        ? "review"
                        : "clarify",
                })
              }
              style={{
                ...s.panel,
                textAlign: "left",
                background: task.id === item.id ? colors.tint : "transparent",
                borderColor:
                  task.id === item.id ? colors.purple : "transparent",
                cursor: "pointer",
                color: colors.ink,
                padding: "var(--ui-space-inner)",
              }}
            >
              <small style={s.note}>
                {item.id} {item.version}
              </small>
              <strong
                style={{
                  display: "block",
                  fontWeight: 500,
                  margin: "var(--ui-space-1) 0",
                }}
              >
                {item.title}
              </strong>
              <Tag tone={item.status}>{item.status}</Tag>
              <small style={{ ...s.note, display: "block" }}>
                成员 {item.owner} · {item.due.slice(5)}
              </small>
            </button>
          ))}
      </div>
    </aside>
  );
}
export function DeliveryContext({
  task,
  state,
  onChange,
  onNavigate,
}: Props & { onNavigate(tab: ProjectPage): void }) {
  const row = (title: string, content: string) => (
    <Section title={title}>
      <p style={{ margin: 0, color: colors.muted }}>{content}</p>
    </Section>
  );
  return (
    <>
      {" "}
      {!state.collapsed && (
        <aside
          style={{
            ...s.stack,
            width: 230,
            flexShrink: 0,
            fontSize: "var(--ui-font-size-caption)",
            lineHeight: 1.85,
            borderLeft: `1px solid ${colors.line}`,
            padding: "var(--ui-space-3) var(--ui-card-padding)",
          }}
        >
          <h2 style={s.h2}>任务资料</h2>
          <div style={s.row}>
            <span>负责人 {task.owner}</span>
            <span>{task.due.slice(5)}</span>
            <Link
              onClick={() => {
                onChange({
                  selectedVersion:
                    task.version === "unscheduled" ? "10.30" : task.version,
                });
                onNavigate("release");
              }}
            >
              {task.version} →
            </Link>
          </div>
          <Link
            onClick={() => {
              onChange({ taskDrawer: task.id });
              onNavigate("management");
            }}
          >
            查看来源与任务安排 →
          </Link>
          {row("任务目标", task.goal)}
          {row("背景与来源", task.origin)}
          {row("范围与约定", task.scope)}
          <Section title="验收标准">
            <ol style={{ paddingLeft: 20, margin: 0 }}>
              {task.criteria.map((item) => (
                <li
                  key={item}
                  style={{
                    marginBottom: "var(--ui-space-1)",
                    color: colors.muted,
                  }}
                >
                  {item}
                </li>
              ))}
            </ol>
          </Section>
        </aside>
      )}
    </>
  );
}
