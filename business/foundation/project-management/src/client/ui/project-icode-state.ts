// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createDemoSessions } from "@icode-teams/plugin-sdk/ui/workspace";
import {
  isRecord,
  isWorkContext,
  type DemoWorkContext,
} from "@icode-teams/plugin-sdk/ui/workspace";
import {
  projectPages,
  type ProjectPage,
} from "@icode-teams/plugin-sdk/ui/workspace";
import { sessionSeeds } from "./project-icode-seeds.js";

export interface ProjectICodeSession {
  id: string;
  context: DemoWorkContext;
  action: string;
  status: "working" | "waiting" | "returned";
  owner: string;
  session: string;
  resumes: number;
  result: boolean;
  updated: string;
}
export interface ProjectICodeState {
  schema: "project-icode-v1";
  projectId: string;
  next: number;
  page: ProjectPage;
  jobs: ProjectICodeSession[];
}
const job = (
  id: string,
  context: DemoWorkContext,
  status: ProjectICodeSession["status"],
): ProjectICodeSession => ({
  id,
  context: structuredClone(context),
  action: context.action,
  status,
  owner: context.owner,
  session: `ic-${context.projectId}-${id.toLowerCase()}`,
  resumes: 0,
  result: status === "returned",
  updated: "今天",
});
export function initialICodeState(projectId: string): ProjectICodeState {
  if (!["teams", "chrys"].includes(projectId))
    throw new Error("演示项目不存在");
  return {
    schema: "project-icode-v1",
    projectId,
    next: 4,
    page: "content",
    jobs: sessionSeeds(projectId).map((context, index) =>
      job(`J0${3 - index}`, context, index === 2 ? "returned" : "waiting"),
    ),
  };
}
export function decodeICodeState(
  value: unknown,
  projectId: string,
): ProjectICodeState {
  if (
    !isRecord(value) ||
    value.schema !== "project-icode-v1" ||
    value.projectId !== projectId ||
    !Number.isSafeInteger(value.next) ||
    Number(value.next) < 1 ||
    !projectPages.some(([id]) => id === value.page) ||
    !Array.isArray(value.jobs)
  )
    throw new Error("本地项目 iCode 演示记录格式无效");
  const ids = new Set<string>();
  for (const entry of value.jobs) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      !/^J\d+$/.test(entry.id) ||
      ids.has(entry.id) ||
      !isWorkContext(entry.context) ||
      entry.context.projectId !== projectId ||
      !["working", "waiting", "returned"].includes(String(entry.status)) ||
      typeof entry.action !== "string" ||
      typeof entry.owner !== "string" ||
      entry.session !== `ic-${projectId}-${entry.id.toLowerCase()}` ||
      !Number.isSafeInteger(entry.resumes) ||
      Number(entry.resumes) < 0 ||
      typeof entry.result !== "boolean" ||
      typeof entry.updated !== "string"
    )
      throw new Error("本地项目 iCode 会话身份或上下文无效");
    if (Number(entry.id.slice(1)) >= Number(value.next))
      throw new Error("本地项目 iCode 会话序号无效");
    ids.add(entry.id);
  }
  return value as unknown as ProjectICodeState;
}
export const projectICodeSessions = createDemoSessions(initialICodeState, {
  namespace: "icode.ui-demo.project-sessions.v1",
  decode: decodeICodeState,
});
export const unfinishedCount = (state: ProjectICodeState) =>
  state.jobs.filter((entry) => entry.status !== "returned").length;
export const matchingSession = (
  state: ProjectICodeState,
  context: DemoWorkContext,
) =>
  state.jobs.find(
    (entry) =>
      entry.context.projectId === context.projectId &&
      entry.context.key === context.key,
  );
export function beginSession(
  state: ProjectICodeState,
  context: DemoWorkContext,
  action = context.action,
): ProjectICodeState {
  if (context.projectId !== state.projectId)
    throw new Error("不能将 iCode 会话绑定到其他项目");
  const entry = job(
    `J${String(state.next).padStart(2, "0")}`,
    context,
    "working",
  );
  entry.action = action;
  return { ...state, next: state.next + 1, jobs: [entry, ...state.jobs] };
}
export function resumeSession(
  state: ProjectICodeState,
  id: string,
): ProjectICodeState {
  if (!state.jobs.some((entry) => entry.id === id))
    throw new Error("iCode 演示会话不存在");
  return {
    ...state,
    jobs: state.jobs.map((entry) =>
      entry.id === id
        ? {
            ...entry,
            status: "working",
            resumes: entry.resumes + 1,
            updated: "刚刚",
          }
        : entry,
    ),
  };
}
export function returnSessionDraft(
  state: ProjectICodeState,
  id: string,
): ProjectICodeState {
  if (
    !state.jobs.some((entry) => entry.id === id && entry.status === "working")
  )
    throw new Error("仅进行中的演示会话可以模拟回传成果");
  return {
    ...state,
    jobs: state.jobs.map((entry) =>
      entry.id === id
        ? { ...entry, status: "returned", result: true, updated: "刚刚" }
        : entry,
    ),
  };
}
