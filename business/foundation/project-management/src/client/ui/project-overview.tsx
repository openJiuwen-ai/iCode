// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  Link,
  Region,
  s,
  colors,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { ProjectPage } from "@icode-teams/plugin-sdk/ui/workspace";
import { projects } from "./demo-data.js";
type ProjectId = keyof typeof projects;
export function ProjectOverview({
  context,
  onOpen,
  onDetail,
}: {
  context: UiMountContext;
  onOpen(id: ProjectId, page?: ProjectPage): void;
  onDetail(value: { title: string; body: string }): void;
}) {
  const open = onOpen,
    setDetail = onDetail;
  return (
    <main style={{ ...s.pad, ...s.stack, gap: "var(--ui-block-padding-y)" }}>
      <header style={s.between}>
        <div>
          <h1 style={s.h1}>团队项目总览</h1>
          <p style={s.note}>Teams 开发团队 · 2 个项目</p>
        </div>
        <Link
          onClick={() =>
            setDetail({
              title: "Teams 开发团队",
              body: "成员 A · 项目 Owner；成员 B · 开发与特性交付；成员 C · 评审与验证。此处是演示成员资料。正式成员管理继续使用团队管理。",
            })
          }
        >
          团队资料 →
        </Link>
      </header>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,340px),1fr))",
          gap: 20,
        }}
      >
        {Object.entries(projects).map(([id, p]) => (
          <article key={id} style={{ ...s.panel, ...s.stack, padding: 20 }}>
            <div style={s.row}>
              <span style={s.avatar}>{p.initial}</span>
              <Link onClick={() => open(id as ProjectId)}>
                <strong style={{ fontSize: 18, color: colors.ink }}>
                  {p.name}
                </strong>
              </Link>
            </div>
            <p
              style={{
                ...s.note,
                margin: 0,
                fontSize: "var(--ui-font-size-note)",
              }}
            >
              {p.description}
            </p>
            <div style={{ ...s.row, ...s.note }}>
              <span>⑂ {p.repos.length} 个代码仓</span>
              <span>✧ {p.skills.length} 个 Skill</span>
            </div>
            <Region
              context={{ ...context, projectId: id, preview: true }}
              target="project.summary"
              onIntent={(value) => {
                if (value && typeof value === "object" && "tab" in value)
                  open(
                    id as ProjectId,
                    value.tab === "release"
                      ? "release"
                      : value.tab === "management"
                        ? "management"
                        : "content",
                  );
              }}
            />
          </article>
        ))}
      </div>
      <p style={s.note}>
        项目资料沿用设计快照；任务、成员、版本进度与运行数据均为演示。
      </p>
    </main>
  );
}
