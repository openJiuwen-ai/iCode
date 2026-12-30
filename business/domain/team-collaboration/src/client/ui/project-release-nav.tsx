// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { colors, s, Tag } from "@icode-teams/plugin-sdk/ui/workspace";
import type { getReleaseVersions } from "./project-release-model.js";
import type { DemoState } from "./project-demo-state.js";
export function ReleaseVersionNav({
  state,
  versions,
  current,
  selectVersion,
}: {
  state: DemoState;
  versions: ReturnType<typeof getReleaseVersions>;
  current: string;
  selectVersion(value: string): void;
}) {
  return (
    <aside
      style={{
        width: 198,
        flexShrink: 0,
        background: colors.soft,
        borderRight: `1px solid ${colors.line}`,
        padding: "var(--ui-card-padding)",
      }}
    >
      <h2 style={s.h2}>版本发布</h2>
      <p style={s.note}>进行中</p>
      <div style={s.stack}>
        {["10.23", "10.30"].map((version) => (
          <button
            key={version}
            type="button"
            onClick={() => selectVersion(version)}
            style={{
              ...s.panel,
              padding: "var(--ui-space-inner)",
              borderColor: current === version ? colors.purple : "transparent",
              background: current === version ? colors.tint : "transparent",
              color: colors.ink,
              textAlign: "left",
              cursor: "pointer",
            }}
          >
            <strong>{version}</strong>
            <p style={s.note}>
              {versions.find((item) => item.name === version)!.title}
            </p>
            <small style={s.note}>
              计划 {version.replace(".", "-")} ·{" "}
              {state.tasks.filter((task) => task.version === version).length}{" "}
              项变更
            </small>
            <br />
            <Tag tone={state.published[version] ? "已发布" : "待发布"}>
              {state.published[version] ? "观察中" : "准备中"}
            </Tag>
          </button>
        ))}
      </div>
      <p style={{ ...s.note, marginTop: "var(--ui-block-padding-y)" }}>
        历史发布 · {versions.length - 2}
      </p>
      <div style={s.stack}>
        {versions
          .filter((version) => !["10.23", "10.30"].includes(version.name))
          .map((version) => (
            <button
              key={version.id}
              type="button"
              onClick={() => selectVersion(version.name)}
              style={{
                ...s.panel,
                padding: "var(--ui-space-inner)",
                background:
                  current === version.name ? colors.tint : "transparent",
                borderColor:
                  current === version.name ? colors.purple : "transparent",
                color: colors.ink,
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              <strong>{version.name}</strong>
              <p style={s.note}>{version.title}</p>
              <small style={s.note}>
                {version.features.length} 项变更 · {version.status}
              </small>
            </button>
          ))}
      </div>
    </aside>
  );
}
