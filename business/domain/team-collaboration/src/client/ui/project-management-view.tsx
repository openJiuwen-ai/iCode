// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  Action,
  Link,
  Region,
  s,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { ProjectPage } from "@icode-teams/plugin-sdk/ui/workspace";
import type { IntakeDemoInput } from "./demo-contract.js";
import type { DemoState, UpdateDemo } from "./project-demo-state.js";
export function TaskManagementDemo({
  context,
  state,
  update,
  input,
  onDraft,
  navigate,
  view,
}: {
  context: UiMountContext;
  state: DemoState;
  update: UpdateDemo;
  input: IntakeDemoInput;
  onDraft(value: unknown): void;
  navigate(tab: ProjectPage, objectId?: string): void;
  view: string;
}) {
  return (
    <>
      {view === "intake" ? (
        <Region
          context={context}
          target="task.intake"
          input={input}
          onIntent={onDraft}
          optional
        />
      ) : (
        <div style={{ ...s.pad, ...s.stack }}>
          <div style={s.row}>
            <Action
              onClick={() => {
                update({ taskDrawer: null });
                navigate("management");
              }}
            >
              信息收集与讨论
            </Action>
            <strong>版本安排</strong>
          </div>
          {["10.23", "10.30", "unscheduled"].map((version) => (
            <section key={version} style={s.stack}>
              <div style={s.between}>
                <h2 style={s.h2}>
                  {version === "unscheduled" ? "待安排" : `${version} 迭代`}
                </h2>
                <Link
                  onClick={() => {
                    update({
                      selectedVersion:
                        version === "unscheduled" ? "10.30" : version,
                    });
                    navigate("release");
                  }}
                >
                  查看发布范围 →
                </Link>
              </div>
              <div style={{ overflowX: "auto" }}>
                <table style={{ ...s.table, minWidth: 760 }}>
                  <thead>
                    <tr>
                      {[
                        "任务与交付标准",
                        "负责人",
                        "交付时间",
                        "版本",
                        "当前状态",
                      ].map((title) => (
                        <th key={title} style={s.cell}>
                          {title}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {state.tasks
                      .filter((task) => task.version === version)
                      .map((task) => (
                        <tr key={task.id}>
                          <td style={{ ...s.cell, width: "40%" }}>
                            <Link
                              onClick={() =>
                                update({
                                  taskDrawer: task.id,
                                  managementWork: task.id,
                                })
                              }
                            >
                              {task.id} · {task.title}
                            </Link>
                            <p style={s.note}>{task.criteria[0]}</p>
                          </td>
                          <td style={s.cell}>
                            <select
                              aria-label={`${task.id} 负责人`}
                              style={s.select}
                              value={task.owner}
                              disabled={state.role !== "A"}
                              onChange={(event) =>
                                update((previous) => ({
                                  ...previous,
                                  tasks: previous.tasks.map((item) =>
                                    item.id === task.id
                                      ? {
                                          ...item,
                                          owner: event.target.value,
                                        }
                                      : item,
                                  ),
                                }))
                              }
                            >
                              {["A", "B", "C", "U"].map((id) => (
                                <option key={id}>{id}</option>
                              ))}
                            </select>
                          </td>
                          <td style={s.cell}>
                            <input
                              type="date"
                              aria-label={`${task.id} 交付时间`}
                              style={s.select}
                              disabled={state.role !== "A"}
                              value={task.due}
                              onChange={(event) =>
                                update((previous) => ({
                                  ...previous,
                                  tasks: previous.tasks.map((item) =>
                                    item.id === task.id
                                      ? { ...item, due: event.target.value }
                                      : item,
                                  ),
                                }))
                              }
                            />
                          </td>
                          <td style={s.cell}>
                            <select
                              aria-label={`${task.id} 版本`}
                              style={s.select}
                              disabled={state.role !== "A"}
                              value={task.version}
                              onChange={(event) =>
                                update((previous) => ({
                                  ...previous,
                                  tasks: previous.tasks.map((item) =>
                                    item.id === task.id
                                      ? {
                                          ...item,
                                          version: event.target.value,
                                        }
                                      : item,
                                  ),
                                }))
                              }
                            >
                              {["10.23", "10.30", "unscheduled"].map(
                                (version) => (
                                  <option key={version} value={version}>
                                    {version === "unscheduled"
                                      ? "待安排"
                                      : version}
                                  </option>
                                ),
                              )}
                            </select>
                          </td>
                          <td style={s.cell}>
                            {task.status}
                            <p>
                              <Link
                                onClick={() => {
                                  update({
                                    taskId: task.id,
                                    taskDrawer: null,
                                  });
                                  navigate("delivery");
                                }}
                              >
                                进入交付 →
                              </Link>
                            </p>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
