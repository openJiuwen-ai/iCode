// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  Action,
  Detail,
  Link,
  Section,
  Tag,
  s,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { DemoWorkTarget } from "@icode-teams/plugin-sdk/ui/workspace";
import type {
  ProjectICodeSession,
  ProjectICodeState,
} from "./project-icode-state.js";

export type ICodePanel = {
  mode: "list" | "session" | "result";
  id?: string;
} | null;
const labels = {
  management: "任务管理",
  delivery: "任务交付",
  release: "发布跟踪",
};
const statuses = {
  working: "进行中",
  waiting: "等待继续",
  returned: "成果已回传",
};
export function ProjectICodePanel({
  view,
  state,
  projectName,
  notice,
  onView,
  onClose,
  onResume,
  onReturn,
  onSource,
  onOpen,
}: {
  view: NonNullable<ICodePanel>;
  state: ProjectICodeState;
  projectName: string;
  notice: string;
  onView(view: NonNullable<ICodePanel>): void;
  onClose(): void;
  onResume(id: string): void;
  onReturn(id: string): void;
  onSource(target: DemoWorkTarget): void;
  onOpen(job: ProjectICodeSession): void;
}) {
  const entry = state.jobs.find((job) => job.id === view.id);
  const row = (job: ProjectICodeSession) => (
    <article
      key={job.id}
      data-icode-job={job.id}
      style={{
        ...s.stack,
        gap: 8,
        padding: "15px 0",
        borderBottom: "1px solid var(--ui-color-workspace-line)",
      }}
    >
      <button
        type="button"
        onClick={() => onView({ mode: "session", id: job.id })}
        style={{
          border: 0,
          padding: 0,
          color: "inherit",
          background: "transparent",
          textAlign: "left",
          font: "inherit",
        }}
      >
        <Tag tone={statuses[job.status]}>{statuses[job.status]}</Tag>
        <strong
          style={{
            display: "block",
            marginTop: 7,
            fontSize: 13,
            fontWeight: 500,
          }}
        >
          {job.action} · {job.context.title}
        </strong>
        <small style={{ ...s.note, display: "block" }}>
          {labels[job.context.target.page]} · {job.context.location}
        </small>
        <small style={s.note}>
          {job.owner} · {job.id} · {job.updated}
        </small>
      </button>
      <div style={{ ...s.row, gap: 16 }}>
        <Link
          onClick={() =>
            job.status === "waiting"
              ? onResume(job.id)
              : onView({ mode: job.result ? "result" : "session", id: job.id })
          }
        >
          {job.status === "waiting"
            ? "继续会话"
            : job.result
              ? "查看成果"
              : "查看作业"}
        </Link>
        <Link onClick={() => onSource(job.context.target)}>返回事项 →</Link>
      </div>
    </article>
  );
  return (
    <Detail
      viewport
      title={
        view.mode === "list"
          ? "iCode 作业"
          : view.mode === "result"
            ? "回传成果"
            : "iCode 作业详情"
      }
      width={460}
      onClose={onClose}
    >
      <p style={s.note}>{projectName} · 演示</p>
      {view.mode === "list" ? (
        <>
          <Section
            title={`进行中与等待继续 · ${state.jobs.filter((job) => job.status !== "returned").length}`}
          >
            {state.jobs.filter((job) => job.status !== "returned").map(row)}
            {state.jobs.every((job) => job.status === "returned") && (
              <p style={s.note}>当前没有进行中的作业。</p>
            )}
          </Section>
          <Section
            title={`最近回传 · ${state.jobs.filter((job) => job.status === "returned").length}`}
          >
            {state.jobs.filter((job) => job.status === "returned").map(row)}
          </Section>
          <p style={s.note}>
            列表在项目四个页面间共享。每条记录保留启动时的事项与原会话；数字表示进行中及等待继续；列表另保留最近回传历史。
          </p>
        </>
      ) : entry ? (
        <>
          <Link onClick={() => onView({ mode: "list" })}>← 全部作业</Link>
          <Tag tone={statuses[entry.status]}>{statuses[entry.status]}</Tag>
          <h3 style={{ ...s.h2, fontSize: 15 }}>{entry.action}</h3>
          <div
            style={{ ...s.panel, background: "var(--ui-color-workspace-soft)" }}
          >
            <small style={s.note}>
              关联事项 · {labels[entry.context.target.page]}
            </small>
            <p>
              <strong>{entry.context.title}</strong>
            </p>
            <p>{entry.context.location}</p>
            <Link onClick={() => onSource(entry.context.target)}>
              返回事项 →
            </Link>
          </div>
          {notice && <p role="status">{notice}</p>}
          {entry.result && (
            <section style={s.panel}>
              <small
                style={{ ...s.note, color: "var(--ui-color-workspace-accent)" }}
              >
                回传成果 · 草稿 · 演示数据
              </small>
              <h3 style={{ ...s.h2, marginTop: 8 }}>
                {entry.context.resultTitle}
              </h3>
              <p>{entry.context.resultText}</p>
              <ul>
                {entry.context.criteria.map((value) => (
                  <li key={value}>{value}</li>
                ))}
              </ul>
              <p style={s.note}>
                已关联到原事项，待负责人核对后采用。尚未完成节点确认、任务验收或版本发布。
              </p>
            </section>
          )}
          {view.mode !== "result" && (
            <>
              <Section title="本次作业携带的上下文">
                <ul>
                  {entry.context.inputs.filter(Boolean).map((value, index) => (
                    <li key={index}>{value}</li>
                  ))}
                </ul>
              </Section>
              <dl
                style={{
                  display: "grid",
                  gridTemplateColumns: "66px 1fr",
                  gap: "9px 12px",
                  fontSize: 12,
                  overflowWrap: "anywhere",
                }}
              >
                <dt>工作目录</dt>
                <dd>
                  {state.projectId === "teams"
                    ? "iCode"
                    : "example-manager"}{" "}
                  / 项目工作空间
                </dd>
                <dt>作业指导</dt>
                <dd>{entry.action} Skill · 节点输入与成果要求</dd>
                <dt>会话</dt>
                <dd>
                  {entry.session}
                  {entry.resumes > 0 && ` · 已继续 ${entry.resumes} 次`}
                </dd>
                <dt>操作者</dt>
                <dd>成员 {entry.owner}</dd>
              </dl>
            </>
          )}
          <div style={s.row}>
            <Action
              primary
              onClick={() =>
                entry.status === "working" ? onOpen(entry) : onResume(entry.id)
              }
            >
              {entry.status === "working"
                ? "打开会话"
                : entry.status === "waiting"
                  ? "继续会话"
                  : "继续补充"}
            </Action>
            {entry.status === "working" && (
              <Action onClick={() => onReturn(entry.id)}>模拟回传成果</Action>
            )}
            {entry.result && view.mode !== "result" && (
              <Action onClick={() => onView({ mode: "result", id: entry.id })}>
                查看完整成果
              </Action>
            )}
          </div>
        </>
      ) : (
        <p role="alert">该项目 iCode 会话不存在。</p>
      )}
      <p style={s.note}>
        iCode 启动、继续及回传均为交互演示，没有调用真实
        CLI。任务验收与发布确认仍在各业务页面进行。
      </p>
    </Detail>
  );
}
