// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  colors,
  Link,
  s,
  Section,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { ProjectPage } from "@icode-teams/plugin-sdk/ui/workspace";
import { projects } from "./demo-data.js";
export function ProjectContent({
  projectId,
  onDetail,
  onNavigate,
}: {
  projectId: keyof typeof projects;
  onDetail(value: { title: string; body: string; path?: string }): void;
  onNavigate(value: ProjectPage): void;
}) {
  const project = projects[projectId];
  const contentItem = (title: string, body: string, path?: string) => (
    <button
      key={title}
      type="button"
      onClick={() => onDetail({ title, body, path })}
      style={{
        ...s.between,
        border: 0,
        borderBottom: `1px solid ${colors.line}`,
        padding: "var(--ui-space-inner) 0",
        width: "100%",
        background: "transparent",
        color: colors.ink,
        textAlign: "left",
        cursor: "pointer",
      }}
    >
      <span>
        <strong style={{ fontWeight: 500 }}>{title}</strong>
        <small style={{ ...s.note, display: "block" }}>{body}</small>
      </span>
      <span style={{ color: colors.muted }}>↗</span>
    </button>
  );
  return (
    <main style={{ ...s.pad, ...s.stack, gap: "var(--ui-block-padding-y)" }}>
      <header style={s.row}>
        <span style={s.avatar}>{project.initial}</span>
        <div>
          <h1 style={{ ...s.h1, fontSize: 21 }}>{project.name}</h1>
          <p style={s.note}>{project.description}</p>
        </div>
        <small style={{ ...s.note, marginLeft: "auto" }}>{project.phase}</small>
      </header>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0,1.65fr) minmax(260px,1fr)",
          gap: "var(--ui-block-padding-x)",
        }}
      >
        <div style={s.stack}>
          <section style={s.panel}>
            <Section title={`代码仓 ${project.repos.length} 个`}>
              {project.repos.map((repo) => (
                <div key={repo.name}>
                  <a
                    style={{ color: colors.purple }}
                    href={`https://github.com/${repo.name}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    ⑂ {repo.name} ↗
                  </a>
                  <span style={{ ...s.note, float: "right" }}>
                    {repo.branch}
                  </span>
                  <p style={s.note}>{repo.note}</p>
                  <p style={s.note}>{project.repoNote}</p>
                </div>
              ))}
            </Section>
          </section>
          <section style={s.panel}>
            <Section title="项目文档">
              {project.docs.map((doc) =>
                contentItem(doc.name, doc.description, doc.path),
              )}
            </Section>
          </section>
          <section style={s.panel}>
            <Section title="Agent 规范与 Skill">
              <strong>
                AGENTS.md{" "}
                <small
                  style={{
                    color: project.agents ? colors.green : colors.amber,
                  }}
                >
                  {project.agents ? "根目录已发现" : "根目录未发现"}
                </small>
              </strong>
              <p style={s.note}>
                {project.agents
                  ? project.agentsNote
                  : "开发约定见项目文档；当前资料快照中没有根目录 AGENTS.md。"}
              </p>
              {project.agents && (
                <Link
                  onClick={() =>
                    onDetail({
                      title: "AGENTS.md",
                      body: project.agentsNote,
                      path: "AGENTS.md",
                    })
                  }
                >
                  查看规范摘要 →
                </Link>
              )}
              <h3 style={s.h2}>项目 Skill {project.skills.length} 个</h3>
              {project.skills.map((skill) =>
                contentItem(
                  skill.name,
                  skill.description,
                  `.agents/skills/${skill.name}/SKILL.md`,
                ),
              )}
              <p style={s.note}>Agent 实际加载情况在本地工作环境中确认。</p>
            </Section>
          </section>
        </div>
        <aside style={s.stack}>
          <section style={s.panel}>
            <Section title="项目成员 Teams 开发团队">
              {[
                ["A", "项目 Owner"],
                ["B", "开发与特性交付"],
                ["C", "评审与验证"],
              ].map(([id, role]) => (
                <div key={id} style={s.between}>
                  <span>成员 {id}</span>
                  <small style={s.note}>{role}</small>
                </div>
              ))}
            </Section>
          </section>
          <section style={s.panel}>
            <Section title="信息来源">
              {project.sources.map((source) =>
                contentItem(source.name, source.description),
              )}
              <Link onClick={() => onNavigate("management")}>
                进入任务管理 →
              </Link>
            </Section>
          </section>
          <section style={s.panel}>
            <Section title="工程关联 配置示意">
              {[
                ["质量门禁", "GitHub Actions · PR 检查"],
                ["构建制品", "GitHub Actions · 构建产物"],
                ["版本发布", "GitHub Releases / Control"],
                [
                  "升级与使用",
                  projectId === "teams"
                    ? "Control · 客户端与特性数据"
                    : "Data Server · 使用数据",
                ],
              ].map(([name, value]) => (
                <div key={name} style={s.between}>
                  <span>{name}</span>
                  <small style={s.note}>{value}</small>
                </div>
              ))}
            </Section>
          </section>
        </aside>
      </div>
      <p style={s.note}>项目资料沿用仓库快照；成员与接入配置为演示数据。</p>
    </main>
  );
}
