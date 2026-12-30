// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DemoWorkDraft } from "@icode-teams/plugin-sdk/ui/workspace";
import { Input } from "antd";
import {
  Action,
  colors,
  Detail,
  Link,
  s,
  Section,
  Tag,
} from "@icode-teams/plugin-sdk/ui/workspace";
import type { DemoState, UpdateDemo } from "./project-demo-state.js";
import type { ReleaseFeature } from "./project-release-model.js";
export function ReleaseFeatureDetails({
  draft,
  feature,
  current,
  state,
  onChange,
  onTask,
  note,
  setNote,
  confirm,
  followup,
  message,
  published,
  history,
}: {
  draft?: DemoWorkDraft;
  feature: ReleaseFeature;
  current: string;
  state: DemoState;
  onChange: UpdateDemo;
  onTask(id: string): void;
  note: string;
  setNote(value: string): void;
  confirm(): void;
  followup(): void;
  message: string;
  published?: string[];
  history: boolean;
}) {
  const section = (title: string, value: string) => (
    <Section title={title}>
      <p style={{ margin: 0, color: colors.muted }}>{value}</p>
    </Section>
  );
  return (
    <Detail
      modal={false}
      title={`${current} · ${feature.name}`}
      onClose={() => onChange({ featureOpen: false })}
    >
      <div style={s.row}>
        <Tag>{feature.kind}</Tag>
        <span>特性 Owner {feature.owner}</span>
        <Link
          onClick={() => {
            onChange({ featureId: null });
            onTask(feature.task);
          }}
        >
          {feature.task} →
        </Link>
      </div>
      {draft &&
        draft.context.target.version === current &&
        draft.context.target.feature === feature.id && (
          <Section title="iCode 回传草稿 · 待确认">
            <p>{draft.context.resultText}</p>
            <Action onClick={() => setNote(draft.context.resultText)}>
              填入确认草稿
            </Action>
          </Section>
        )}
      {section("交付范围与变更", feature.change)}
      {section("影响范围", `${feature.scope}；${feature.impact}`)}
      {section("确认标准", feature.criterion)}
      <Section title="使用数据">
        <div style={{ ...s.row, ...s.panel }}>
          <span>使用 {feature.observed}</span>
          <span>完成 {feature.completed}</span>
          <span>失败 {feature.failed}</span>
          <span>设备 {feature.devices}</span>
        </div>
        <p style={s.note}>
          {"signal" in feature ? String(feature.signal) : ""}
        </p>
        <p style={s.note}>
          升级、使用与效果确认分别记录；示例指标不代表已接通数据源。
        </p>
      </Section>
      {section(
        "Owner 判断与确认",
        state.confirmations[`${current}:${feature.id}`] ||
          feature.conclusion ||
          "尚未形成最终结论。",
      )}
      {(published || history) && (
        <>
          <Input.TextArea
            aria-label="特性确认结论"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            rows={3}
            placeholder="结合样本记录效果、问题或仍缺的证据"
          />
          <div style={s.row}>
            <Action
              primary
              disabled={state.role !== feature.owner || !note.trim()}
              onClick={confirm}
            >
              确认效果（本地演示）
            </Action>
            <Action disabled={!note.trim()} onClick={followup}>
              形成演示跟进任务
            </Action>
          </div>
          {state.role !== feature.owner && (
            <p style={s.note}>
              当前身份 {state.role} 可查看，效果由特性 Owner {feature.owner}{" "}
              确认。
            </p>
          )}
        </>
      )}
      {message && <p role="status">{message}</p>}
    </Detail>
  );
}
