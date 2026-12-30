// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useRef, useState } from "react";
import { colors, Link, s, Tag } from "@icode-teams/plugin-sdk/ui/workspace";
import type { DemoTaskDraft } from "@icode-teams/plugin-sdk/ui/workspace";
import {
  nodeNames,
  nodeStage,
  taskNodes,
  type DemoState,
  type UpdateDemo,
} from "./project-demo-state.js";
export function DeliveryGraph({
  task,
  state,
  selected,
  onChange,
  onWorkflow,
}: {
  task: DemoTaskDraft;
  state: DemoState;
  selected: string;
  onChange: UpdateDemo;
  onWorkflow(): void;
}) {
  const nodes = taskNodes(task);
  const [showReturn, setShowReturn] = useState(true);
  const graphRef = useRef<HTMLDivElement>(null);
  const [graphWidth, setGraphWidth] = useState(720);
  useEffect(() => {
    const observer = new ResizeObserver((entries) =>
      setGraphWidth(Math.max(720, Math.round(entries[0].contentRect.width))),
    );
    observer.observe(graphRef.current!);
    return () => observer.disconnect();
  }, []);
  const parallel = nodes.includes("prep");
  const cardWidth = parallel
    ? Math.min(124, (graphWidth - 158) / 6)
    : Math.min(140, (graphWidth - 106) / 4);
  const pitch = (graphWidth - 28 - cardWidth) / (parallel ? 5 : 3);
  const positions = nodes.map((id, index) => ({
    id,
    x: 14 + (id === "prep" ? 1 : index) * pitch,
    y: id === "prep" ? 203 : 28,
    w: cardWidth,
  }));
  const position = (id: string) => positions.find((node) => node.id === id)!;
  const edges = parallel
    ? [
        ["clarify", "design"],
        ["design", "review"],
        ["review", "build"],
        ["build", "test"],
        ["test", "accept"],
        ["clarify", "prep"],
        ["prep", "test"],
      ]
    : nodes.slice(0, -1).map((node, index) => [node, nodes[index + 1]]);
  return (
    <>
      {" "}
      <div
        style={{
          overflow: "hidden",
          border: `1px solid ${colors.line}`,
          borderRadius: 8,
          background: colors.soft,
        }}
        aria-label="任务交付流程画布"
      >
        {" "}
        <div
          style={{
            ...s.between,
            flexWrap:"wrap",
            padding: "10px 14px",
            fontSize: "var(--ui-font-size-caption)",
          }}
        >
          <div style={{ ...s.row, gap: "var(--ui-space-1)",flex:"1 1 260px",minWidth:0 }}>
            <h2 style={s.h2}>{task.title}</h2>
            <Tag tone={task.status}>{task.status}</Tag>
          </div>
          <div style={s.row}>
            {parallel && (
              <label style={s.note}>
                <input
                  type="checkbox"
                  checked={showReturn}
                  onChange={(event) => setShowReturn(event.target.checked)}
                />{" "}
                返工路径
              </label>
            )}
            <Link onClick={() => onChange({ collapsed: !state.collapsed })}>
              {state.collapsed ? "展开任务资料" : "收起任务资料"}
            </Link>
          </div>
        </div>
        <div style={{overflowX:"auto"}}>
        <div
          ref={graphRef}
          style={{
            position: "relative",
            minWidth: 720,
            height: parallel ? 310 : 160,
          }}
        >
          <svg
            viewBox={`0 0 ${graphWidth} ${parallel ? 310 : 160}`}
            preserveAspectRatio="none"
            style={{
              position: "absolute",
              width: "100%",
              height: "100%",
              inset: 0,
            }}
            role="img"
            aria-label={
              parallel
                ? `澄清后设计与测试准备并行，评审后实现，实现与测试准备汇合进入测试，最后验收${showReturn ? "；评审可返回设计" : ""}。`
                : "任务各环节从左到右串行交付"
            }
          >
            <defs>
              <marker
                id="project-demo-arrow"
                markerWidth="6"
                markerHeight="6"
                refX="5"
                refY="3"
                orient="auto"
              >
                <path d="M0 0L6 3L0 6Z" fill={colors.muted} />
              </marker>
              <marker
                id="project-demo-return-arrow"
                markerWidth="6"
                markerHeight="6"
                refX="5"
                refY="3"
                orient="auto"
              >
                <path d="M0 0L6 3L0 6Z" fill={colors.amber} />
              </marker>
            </defs>
            {edges.map(([from, to]) => {
              const a = position(from),
                b = position(to),
                x1 = a.x + a.w,
                y1 = a.y + 47,
                x2 = b.x - 3,
                y2 = b.y + 47,
                mid = from === "prep" ? x2 - 15 : x1 + 12;
              return (
                <path
                  key={`${from}-${to}`}
                  d={`M${x1} ${y1} H${mid} V${y2} H${x2}`}
                  fill="none"
                  stroke={colors.muted}
                  strokeWidth="1.2"
                  markerEnd="url(#project-demo-arrow)"
                />
              );
            })}
            {parallel && showReturn && (
              <path
                d={`M${position("review").x + cardWidth / 2} 122V156H${position("design").x + cardWidth / 2}V122`}
                fill="none"
                stroke={colors.amber}
                strokeDasharray="5 4"
                markerEnd="url(#project-demo-return-arrow)"
              />
            )}
            {parallel && (
              <g fill={colors.muted} fontSize="var(--ui-font-size-eyebrow)">
                <text x={position("prep").x} y={186}>
                  与方案设计并行
                </text>
                <text
                  x={
                    (position("prep").x + cardWidth + position("test").x + cardWidth / 2) / 2
                  }
                  y={231}
                  textAnchor="middle"
                >
                  场景就绪
                </text>
                <text x={position("test").x + cardWidth / 2 + 10} y={187}>
                  两项输入汇合
                </text>
                {showReturn && (
                  <text
                    x={
                      (position("review").x + position("design").x + cardWidth) / 2
                    }
                    y={147}
                    textAnchor="middle"
                    fill={colors.amber}
                  >
                    补充设计
                  </text>
                )}
              </g>
            )}
          </svg>
          {positions.map((node) => {
            const info = nodeStage(task, node.id, state);
            return (
              <button
                key={node.id}
                type="button"
                aria-pressed={selected === node.id}
                onClick={() => onChange({ nodeId: node.id })}
                style={{
                  position: "absolute",
                  left: node.x,
                  top: node.y,
                  width: node.w,
                  height: 94,
                  boxSizing: "border-box",
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                  padding: 0,
                  font: "inherit",
                  background: colors.bg,
                  border: `1px solid ${selected === node.id ? colors.purple : colors.line}`,
                  borderRadius: 7,
                  textAlign: "center",
                  cursor: "pointer",
                  boxShadow:
                    selected === node.id
                      ? "0 0 0 2px var(--ui-color-primary-soft)"
                      : undefined,
                  color: colors.ink,
                }}
              >
                <strong
                  style={{
                    display: "block",
                    alignSelf: "stretch",
                    borderBottom: `1px solid ${colors.line}`,
                    padding: "var(--ui-space-1) 3px",
                    color: selected === node.id ? colors.purple : colors.ink,
                    background: selected === node.id ? colors.tint : undefined,
                    fontSize: "var(--ui-font-size-note)",
                    fontWeight: 550,
                  }}
                >
                  {nodeNames[node.id]}
                </strong>
                <span
                  style={{
                    fontSize: "var(--ui-font-size-eyebrow)",
                    alignSelf: "center",
                    padding: "6px 3px 1px",
                    whiteSpace: "nowrap",
                    color: /待|补充/.test(info.status)
                      ? colors.amber
                      : /已完成|已通过|已确认/.test(info.status)
                        ? colors.green
                        : colors.purple,
                  }}
                >
                  ● {info.status}
                </span>
                <small
                  style={{
                    ...s.note,
                    display: "block",
                    alignSelf: "center",
                    fontSize: "var(--ui-font-size-eyebrow)",
                    lineHeight: 1.4,
                    whiteSpace: "nowrap",
                    paddingBottom: 5,
                    margin: 0,
                  }}
                >
                  {info.owner} · {info.output === "—" ? "暂无产出" : "已有产出"}
                </small>
              </button>
            );
          })}
        </div>
        </div>
      </div>
      <div style={{ ...s.row, ...s.note, margin: 0 }}>
        <span>── 依赖关系</span>
        {parallel && showReturn && (
          <span style={{ color: colors.amber }}>┄┄ 需补充时返回</span>
        )}
        <Link onClick={() => onWorkflow()}>查看流程定义边界</Link>
      </div>
    </>
  );
}
