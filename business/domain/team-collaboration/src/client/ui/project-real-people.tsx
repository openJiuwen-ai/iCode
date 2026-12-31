// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Fragment, useState } from "react";
import { Select } from "antd";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { AccountCommand, DirectoryCommand, EmployeeDirectoryUser } from "@icode-teams/plugin-sdk/foundation/identity";
import { s } from "@icode-teams/plugin-sdk/ui/workspace";
import { filterPersonOption, personOptions, type PersonLike } from "@icode-teams/plugin-sdk/ui/workspace";
import { ownerCall, record, useRead } from "@icode-teams/plugin-sdk/ui/workspace";

async function employees(context: UiMountContext, command: DirectoryCommand, signal: AbortSignal): Promise<EmployeeDirectoryUser[]> {
  const value = await ownerCall(context, "account-access", { action: "directory", input: command } satisfies AccountCommand, signal);
  if (!Array.isArray(value) || value.some(item => { const user = record(item); return typeof user.id !== "string" || typeof user.username !== "string"; })) throw new Error("账号目录响应无效");
  return value as EmployeeDirectoryUser[];
}
const person = (user: EmployeeDirectoryUser): PersonLike => ({ id: user.id, name: user.displayName?.trim() || user.username, username: user.username, employeeNumber: user.employeeNumber?.trim() || undefined, department: user.department?.trim() || undefined });
const identity = (user: EmployeeDirectoryUser) => [...new Set([user.username, user.employeeNumber, user.department].filter(Boolean))].join(" · ");
export function PeopleNames({ context, ids }: { context: UiMountContext; ids: string[] }) {
  const unique = [...new Set(ids)];
  const query = useRead(context, `people:${JSON.stringify(unique)}`, signal => unique.length ? employees(context, { action: "lookup-employees", userIds: unique }, signal) : Promise.resolve([]));
  if (query.state.status === "loading") return <span>正在读取账号名称…</span>;
  if (query.state.status !== "ready") return <span role="alert">账号名称读取失败：{query.state.error.message}</span>;
  if (!unique.length) return <span>未指定</span>;
  const users = query.state.value;
  return <span>{unique.map((id, index) => { const user = users.find(user => user.id === id); return <Fragment key={id}>{index > 0 && "、"}{user ? <span title={identity(user)}>{person(user).name}</span> : `目录未返回账号（${id}）`}</Fragment>; })}</span>;
}
export function PeopleField({ context, label, name, value = "", multiple = false }: { context: UiMountContext; label: string; name: string; value?: string; multiple?: boolean }) {
  const [selected, setSelected] = useState(() => value.split("\n").filter(Boolean));
  const [search, setSearch] = useState("");
  const lookup = useRead(context, `selected-people:${JSON.stringify(selected)}`, signal => selected.length ? employees(context, { action: "lookup-employees", userIds: selected }, signal) : Promise.resolve([]));
  const query = useRead(context, `directory-search:${search}`, signal => search ? employees(context, { action: "users", query: search }, signal).then(users => employees(context, { action: "lookup-employees", userIds: users.map(user => user.id) }, signal)) : Promise.resolve([]));
  const users = [...(lookup.state.status === "ready" ? lookup.state.value : []), ...(query.state.status === "ready" ? query.state.value : [])];
  const choices = new Map(personOptions(users.map(person)).map(option => [option.value, option]));
  for (const id of selected) if (!choices.has(id)) choices.set(id, { value: id, label: `账号 ${id}（名称待核对）`, search: id.toLowerCase() });
  return <label style={s.stack}>{label}<input type="hidden" name={name} value={selected.join("\n")} /><Select mode={multiple ? "multiple" : undefined} showSearch filterOption={filterPersonOption} placeholder="输入姓名、工号或账号搜索" value={multiple ? selected : selected[0]} options={[...choices.values()]} onSearch={setSearch} onChange={(next: string | string[]) => setSelected(Array.isArray(next) ? next : [next])} loading={lookup.state.status === "loading" || query.state.status === "loading"} />{lookup.state.status !== "ready" && lookup.state.status !== "loading" && <small role="alert">账号名称读取失败：{lookup.state.error.message}</small>}{query.state.status !== "ready" && query.state.status !== "loading" && <small role="alert">账号搜索失败：{query.state.error.message}</small>}</label>;
}
