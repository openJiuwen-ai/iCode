// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { FormSelect } from "@icode-teams/plugin-sdk/ui/workspace";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Button, Dropdown, Space, Tooltip } from "antd";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import { colors, Region } from "@icode-teams/plugin-sdk/ui/workspace";
import {
  projectPages,
  type ProjectPage,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { DemoWorkContext } from "@icode-teams/plugin-sdk/ui/workspace";
import type { ProjectICodeSession } from "./project-icode-state.js";
import { projects } from "./demo-data.js";

export function workActionLabel(
  job: ProjectICodeSession | undefined,
  context: DemoWorkContext,
) {
  return !job
    ? `iCode ${context.action}`
    : job.status === "working"
      ? "查看 iCode 作业"
      : job.status === "waiting"
        ? "继续 iCode 会话"
        : "查看回传成果";
}
function Icon({ kind }: { kind: "back" | "terminal" | "list" | "down" | "settings" }) {
  const paths = {
    back: "M19 12H5m7-7-7 7 7 7",
    terminal: "m5 7 5 5-5 5m8 0h6",
    list: "M3 4h18v16H3zM8 4v16m4-11h5m-5 5h5",
    down: "m6 9 6 6 6-6",
    settings: "m9 5 1-3h4l1 3 2 1 3-.5 2 3.5-2 2v2l2 2-2 3.5-3-.5-2 1-1 3h-4l-1-3-2-1-3 .5L2 15l2-2v-2L2 9l2-3.5L7 6l2-1Zm6 7a3 3 0 1 0-6 0 3 3 0 0 0 6 0",
  };
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={paths[kind]} />
    </svg>
  );
}
function ProjectStageNavigation({ page, onPage }: { page: ProjectPage; onPage(value: ProjectPage): void }) {
  return <nav aria-label="项目页面" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--ui-space-1)" }}>
    {projectPages.filter(([id]) => id !== "release").map(([id, title]) => <Button key={id} type="text" aria-current={page === id ? "page" : undefined} onClick={() => onPage(id)} style={{ color: page === id ? colors.purple : colors.muted, background: page === id ? colors.tint : "transparent" }}>{title}</Button>)}
    <Dropdown trigger={["click"]} menu={{ items: [{ key: "release", label: "发布跟踪" }], onClick: () => onPage("release") }}><Button type="text" aria-label="更多项目页面" aria-current={page === "release" ? "page" : undefined}>{page === "release" ? "发布跟踪" : "更多"} ▾</Button></Dropdown>
  </nav>;
}
export function ProjectToolbar({
  projectId,
  page,
  context,
  work,
  job,
  count,
  onBack,
  onProject,
  onPage,
  onPrimary,
  onAlternative,
  onNew,
  onList,
  real,
}: {
  projectId: string;
  page: ProjectPage;
  context: UiMountContext;
  work: DemoWorkContext | null;
  job?: ProjectICodeSession;
  count: number;
  onBack(): void;
  onProject(value: string): void;
  onPage(value: ProjectPage): void;
  onPrimary(): void;
  onAlternative(value: string): void;
  onNew(): void;
  onList(): void;
  real?: { projects: Array<{ projectId: string; name: string }>; projectId: string; onProject(id: string): void; actions: ReactNode };
}) {
  const roleContext = useMemo(
    () => ({ ...context, projectId, preview: true }),
    [context, projectId],
  );
  const label = work ? workActionLabel(job, work) : "";
  const ref = useRef<HTMLElement>(null),
    [width, setWidth] = useState(1200);
  useEffect(() => {
    const element = ref.current!;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(entry.contentRect.width),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const compact = width <= 1120,
    narrow = width <= 820,
    small = width <= 550;
  const buttonStyle: CSSProperties = {
    fontSize: "var(--ui-font-size-navigation)",
    height: 32,
    borderRadius: 6,
    padding: "5px 10px",
    boxShadow: "none",
  };
  return (
    <header
      ref={ref}
      className="project-toolbar"
      data-project-toolbar
      style={{
        display: "flex",
        alignItems: "center",
        gap: small ? "4px 12px" : narrow ? "0 16px" : compact ? 12 : 18,
        flexWrap: "wrap",
        minHeight: 58,
        margin:0,
        padding: `${narrow ? 8 : 0}px ${small ? 12 : compact ? 16 : 20}px`,
        borderBottom: "1px solid var(--ui-color-workspace-line)",
        background: "var(--ui-color-workspace)",
        fontSize: "var(--ui-font-size-project-toolbar)",
        position: "relative",
        zIndex: 5,
      }}
    >
      <div
        className="project-switch"
        style={{ display: "flex", alignItems: "center", gap: 5, flex: "none" }}
      >
        <Tooltip title="返回项目总览">
          <Button
            style={buttonStyle}
            type="text"
            aria-label="返回项目总览"
            icon={<Icon kind="back" />}
            onClick={onBack}
          />
        </Tooltip>
        <FormSelect
          variant="borderless"
          aria-label="切换项目"
          style={{
            font: "inherit",
            fontSize: "var(--ui-font-size-project-toolbar)",
            maxWidth: 145,
            border: 0,
            color: "var(--ui-color-workspace-text)",
            background: "transparent",
            padding: "5px 2px",
          }}
          value={real ? real.projectId : projectId}
          onChange={(value) =>
            real ? real.onProject(value) : onProject(value)
          }
        >
          {(real ? real.projects.map(project => [project.projectId, project] as const) : Object.entries(projects)).map(([id, project]) => (
            <option
              key={id}
              value={id}
              style={{
                background: "var(--ui-color-workspace)",
                color: "var(--ui-color-workspace-text)",
              }}
            >
              {project.name}
            </option>
          ))}
        </FormSelect>
      </div>
      <ProjectStageNavigation page={page} onPage={onPage} />
      <div
        className="project-icode"
        style={{
          display: "flex",
          alignItems: "center",
          gap: small ? 8 : 12,
          marginLeft: narrow ? 0 : "auto",
          minWidth: 0,
          flex: narrow ? "1 1 100%" : undefined,
          minHeight: narrow ? 40 : undefined,
          justifyContent: small
            ? "space-between"
            : narrow
              ? "flex-end"
              : undefined,
          order: small ? 6 : undefined,
          flexWrap: "wrap",
        }}
      >
        {real ? real.actions : <>
        {work && (
          <>
            <Tooltip
              title={`${work.title} · ${work.location} · ${work.status}`}
            >
              <span
                className="project-object"
                tabIndex={0}
                style={{
                  fontSize: "var(--ui-font-size-eyebrow)",
                  color: "var(--ui-color-workspace-muted)",
                  maxWidth: compact ? 100 : 140,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {work.short}
              </span>
            </Tooltip>
            <Space.Compact>
              <Button
                style={buttonStyle}
                type="primary"
                onClick={(event) => {
                  event.currentTarget.focus();
                  onPrimary();
                }}
                icon={<Icon kind="terminal" />}
                aria-label={`${label}：${work.title}，${work.location}`}
              >
                {label}
              </Button>
              <Dropdown
                trigger={["click"]}
                menu={{
                  items: [
                    ...(job
                      ? [{ key: "new", label: "为当前事项新建会话" }]
                      : []),
                    ...work.alternatives.map((value, index) => ({
                      key: `alternative:${index}`,
                      label: value,
                    })),
                    { key: "list", label: "查看项目全部 iCode 作业" },
                  ],
                  onClick: ({ key }) =>
                    key === "new"
                      ? onNew()
                      : key === "list"
                        ? onList()
                        : onAlternative(
                            work.alternatives[Number(key.split(":")[1])],
                          ),
                }}
              >
                <Button
                  style={buttonStyle}
                  type="primary"
                  aria-label="其他 iCode 作业"
                  icon={<Icon kind="down" />}
                />
              </Dropdown>
            </Space.Compact>
          </>
        )}
        <Tooltip title={`当前项目关联的 iCode 会话 · ${count} 项尚未回传结束`}>
          <Button
            style={buttonStyle}
            type="text"
            aria-label={`项目 iCode 作业，${count} 项未结束`}
            icon={<Icon kind="list" />}
            onClick={(event) => {
              event.currentTarget.focus();
              onList();
            }}
          >
            作业{" "}
            <span
              className="project-job-count"
              style={{
                fontSize: "var(--ui-font-size-eyebrow)",
                background: "var(--ui-color-workspace-tint)",
                color: "var(--ui-color-workspace-accent)",
                borderRadius: 5,
                padding: "1px 5px",
                minWidth: 19,
              }}
            >
              {count}
            </span>
          </Button>
        </Tooltip>
        {page !== "content" && (
          <div className="project-role">
            <Region context={roleContext} target="project.icode-role" />
          </div>
        )}
        </>}
      </div>
    </header>
  );
}
