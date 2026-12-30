// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from "react";
import {
  Action,
  colors,
  Link,
  s,
  Tag,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { DemoState, UpdateDemo } from "./project-demo-state.js";
import type { ReleaseFeature } from "./project-release-model.js";
export function ReleaseFeatureTable({
  rows,
  state,
  current,
  phase,
  history,
  onChange,
  setNote,
  setMessage,
}: {
  rows: ReleaseFeature[];
  state: DemoState;
  current: string;
  phase: "prep" | "post";
  history: boolean;
  onChange: UpdateDemo;
  setNote(value: string): void;
  setMessage(value: string): void;
}) {
  return (
    <FeatureLedger statusLabel={phase === "prep" && !history ? "准备情况" : "使用与效果"}>
        {rows.map((feature) => (
          <tr key={feature.id}>
            <td style={{ ...s.cell, width: "33%" }}>
              <Link
                onClick={() => {
                  onChange({ featureId: feature.id, featureOpen: true });
                  setNote("");
                  setMessage("");
                }}
              >
                {feature.name}
              </Link>
              <small style={{ ...s.note, display: "block" }}>
                {feature.task} · {feature.kind}
              </small>
            </td>
            <td style={{ ...s.cell, width: "32%" }}>
              {feature.scope}
              <small style={{ ...s.note, display: "block" }}>
                {feature.impact}
              </small>
            </td>
            <td style={s.cell}>成员 {feature.owner}</td>
            <td style={s.cell}>
              <Tag tone={feature.ready ? "已验收" : "待验收"}>
                {phase === "prep" && !history
                  ? feature.ready
                    ? "已验收 · 可纳入"
                    : "待交付验收"
                  : state.confirmations[`${current}:${feature.id}`] ||
                      feature.status === "confirmed"
                    ? "已确认效果"
                    : feature.failed
                      ? "发现问题"
                      : feature.observed
                        ? "待 Owner 确认"
                        : "暂无使用样本"}
              </Tag>
              <small style={{ ...s.note, display: "block" }}>
                {phase === "prep" && !history
                  ? "查看交付约定与关联成果"
                  : `${feature.observed} 次使用 · ${feature.failed} 次失败`}
              </small>
            </td>
            <td style={s.cell}>
              <Action
                onClick={() =>
                  onChange({ featureId: feature.id, featureOpen: true })
                }
              >
                查看
              </Action>
            </td>
          </tr>
        ))}
        {!rows.length && (
          <tr>
            <td style={s.cell} colSpan={5}>
              当前版本尚无任务，前往任务管理安排范围。
            </td>
          </tr>
        )}
    </FeatureLedger>
  );
}

export function FeatureLedger({ statusLabel, children }: { statusLabel: string; children: ReactNode }) {
  return <table style={{ ...s.table, minWidth: 760 }}><thead><tr>{["特性变更", "影响范围", "Owner", statusLabel, ""].map(title => <th key={title} style={{ ...s.cell, color: colors.muted, fontWeight: 500 }}>{title}</th>)}</tr></thead><tbody>{children}</tbody></table>;
}
