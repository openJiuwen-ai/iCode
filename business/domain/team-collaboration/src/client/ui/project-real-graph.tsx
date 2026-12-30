// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button, Checkbox, Tooltip } from "antd";
import { useState } from "react";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { DeliveryTask } from "../../../contracts/contract.js";
import type { WorkflowDiagram, WorkflowManifest } from "../../../../collaboration-workflow/contracts/contract.js";
import { Action, colors, s, Tag } from "@icode-teams/plugin-sdk/ui/workspace";
import { ReadView, record, useRead } from "@icode-teams/plugin-sdk/ui/workspace";
import { taskStatus, workflowCall } from "./project-real-client.js";
import { PeopleNames } from "./project-real-people.js";

interface GraphProps { context: UiMountContext; task: DeliveryTask; selected: string; status?: string; collapsed: boolean; onToggleContext(): void; onSelect(id: string): void }
export function RealDeliveryGraph({ context, task, selected, onSelect, status, collapsed, onToggleContext }: GraphProps) {
  const query = useRead(context, `layout:${task.taskId}:${task.workflow.revision}`, async signal => {
    if (!task.workflow.source) throw new Error("任务缺少已采用的流程定义源");
    const manifest = record(task.workflow.providerDocument) as unknown as WorkflowManifest;
    const value = record(await workflowCall(context, { action: "definition.layout", source: task.workflow.source.text, manifest }, signal));
    const validation = record(value.validation), original = record(task.workflow.providerDocument);
    if (validation.valid !== true || record(validation.manifest).manifestSha256 !== original.manifestSha256) throw new Error("流程布局与任务已采用定义不匹配");
    const diagram = record(value.diagram), positions = record(diagram.positions);
    if (typeof diagram.width !== "number" || typeof diagram.height !== "number" || task.workflow.nodes.some(node => { const p = record(positions[node.nodeId]); return typeof p.x !== "number" || typeof p.y !== "number"; })) throw new Error("流程布局坐标无效");
    return value.diagram as WorkflowDiagram;
  });
  return <ReadView state={query.state} retry={query.reload}>{layout => <RealGraphCanvas context={context} task={task} selected={selected} onSelect={onSelect} layout={layout} status={status} collapsed={collapsed} onToggleContext={onToggleContext} />}</ReadView>;
}
function RealGraphCanvas({ context, task, selected, onSelect, layout, status, collapsed, onToggleContext }: GraphProps & { layout: WorkflowDiagram }) {
  const [showReturn, setShowReturn] = useState(true);
  const cardWidth = 168, cardHeight = 96, inset = 16;
  const positions = new Map(Object.entries(layout.positions).map(([id, value]) => [id, { x: value.x * 0.875 + inset, y: value.y * 1.6 + inset }]));
  const hasReturn = task.workflow.edges.some(edge => edge.kind === "rework");
  const width = Math.max(...[...positions.values()].map(p => p.x)) + cardWidth + inset;
  const height = Math.max(...[...positions.values()].map(p => p.y)) + cardHeight + inset + (hasReturn && showReturn ? 32 : 0);
  return <section aria-label="任务交付流程画布" style={{ border: `1px solid ${colors.line}`, borderRadius: 8, overflow: "hidden", background: colors.soft }}>
    <div style={{ ...s.between, padding: "10px 14px", flexWrap: "wrap" }}><div style={s.row}><h2 style={s.h2}>{task.agreement.title}</h2>{status && <Tag tone={taskStatus[status]}>{taskStatus[status]}</Tag>}</div>
      <div style={s.row}>{hasReturn && <Checkbox checked={showReturn} onChange={event => setShowReturn(event.target.checked)} style={s.note}>返工路径</Checkbox>}<Action onClick={onToggleContext}>{collapsed ? "展开任务详情" : "收起任务详情"}</Action></div>
    </div>
    <div style={{ overflowX: "auto" }}><div style={{ position: "relative", width, height, minWidth: "100%" }}>
      <svg width={width} height={height} style={{ position: "absolute", inset: 0 }} aria-label="任务固定流程中的依赖、汇合与返工关系" role="img">
        <defs><marker id="real-delivery-arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill={colors.muted} /></marker><marker id="real-delivery-return" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill={colors.amber} /></marker></defs>
        {task.workflow.edges.filter(edge => edge.kind !== "rework" || showReturn).map(edge => {
          const from = positions.get(edge.from), to = positions.get(edge.to);
          if (!from || !to || !edge.id || typeof edge.label !== "string") throw new Error("任务流程连线与固定说明不匹配");
          const rework = edge.kind === "rework", x1 = from.x + cardWidth, y1 = from.y + cardHeight / 2, x2 = to.x - 4, y2 = to.y + cardHeight / 2;
          const lane = Math.max(from.y, to.y) + cardHeight + 28;
          return <g key={edge.id} aria-label={edge.label}>
            <title>{edge.label}</title>
            <path d={rework ? `M${from.x + cardWidth / 2} ${from.y + cardHeight}V${lane}H${to.x + cardWidth / 2}V${to.y + cardHeight + 4}` : `M${x1} ${y1}H${(x1 + x2) / 2}V${y2}H${x2}`} fill="none" stroke={rework ? colors.amber : colors.muted} strokeDasharray={rework ? "5 4" : undefined} markerEnd={`url(#${rework ? "real-delivery-return" : "real-delivery-arrow"})`} />
            {edge.kind !== "dependency" && <text x={rework ? (from.x + to.x + cardWidth) / 2 : (x1 + x2) / 2} y={rework ? lane - 7 : Math.min(y1, y2) - 12} textAnchor="middle" fill={rework ? colors.amber : colors.muted} fontSize="var(--ui-font-size-eyebrow)">{rework ? "返工" : "条件"}</text>}
          </g>;
        })}
      </svg>
      {task.workflow.nodes.map(definition => {
        const node = task.nodes.find(item => item.nodeId === definition.nodeId), position = positions.get(definition.nodeId);
        if (!node || !position) throw new Error("任务节点快照不完整");
        const active = node.nodeId === selected;
        return <Button key={node.nodeId} htmlType="button" aria-pressed={active} onClick={() => onSelect(node.nodeId)} style={{ position: "absolute", left: position.x, top: position.y, width: cardWidth, height: cardHeight, display: "block", padding: 0, textAlign: "left", border: `1px solid ${active ? colors.purple : colors.line}`, borderRadius: 8, background: colors.bg, color: colors.ink, overflow: "hidden", cursor: "pointer" }}>
          <span style={{ ...s.between, padding: "10px", borderBottom: `1px solid ${colors.line}`, background: active ? colors.tint : undefined }}><strong title={definition.title} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", color: active ? colors.purple : colors.ink, fontSize: "var(--ui-font-size-note)" }}>{definition.title}</strong><Tag tone={taskStatus[node.status]}>{taskStatus[node.status]}</Tag></span>
          <Tooltip title={<PeopleNames context={context} ids={node.participantIds} />}><span style={{ display: "block", padding: "12px 10px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--ui-font-size-caption)" }}><span style={{ color: colors.muted }}>负责人 </span><PeopleNames context={context} ids={node.participantIds} /></span></Tooltip>
        </Button>;
      })}
    </div></div>
  </section>;
}
