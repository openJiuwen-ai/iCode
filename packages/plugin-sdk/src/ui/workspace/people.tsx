// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from "react";
import type { ExperienceMember } from "./experience-contract.js";

export type PersonLike = Pick<ExperienceMember, "id" | "name" | "username" | "employeeNumber" | "department">;
export interface PersonOption { value: string; label: ReactNode; search: string }

export function personSearchText(person: PersonLike): string {
  const parts = [person.name, person.username, person.employeeNumber].filter((value): value is string => typeof value === "string" && value.trim() !== "");
  return [...new Set(parts.map(value => value.trim().toLowerCase()))].join(" ");
}

export function personSecondaryLabel(person: PersonLike): string {
  const name = person.name.trim();
  const number = person.employeeNumber?.trim() ?? "";
  if (number && number !== name) return number;
  const username = person.username?.trim() ?? "";
  return username && username !== name ? username : "";
}

export function PersonOptionLabel({ person }: { person: PersonLike }): ReactNode {
  const code = personSecondaryLabel(person);
  return <span style={{ display: "inline-flex", alignItems: "baseline", gap: 6, minWidth: 0 }}>
    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{person.name}</span>
    {code && <span style={{ color: "var(--ui-color-muted)", fontSize: "var(--ui-font-size-note)", fontVariantNumeric: "tabular-nums" }}>{code}</span>}
  </span>;
}

export function personOptions(members: readonly PersonLike[]): PersonOption[] {
  return members.map(person => ({ value: person.id, label: <PersonOptionLabel person={person} />, search: personSearchText(person) }));
}

export function filterPersonOption(input: string, option?: { search?: unknown }): boolean {
  const query = input.trim().toLowerCase();
  return query === "" || typeof option?.search === "string" && option.search.includes(query);
}
