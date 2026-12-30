// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { FormSelect } from "@icode-teams/plugin-sdk/ui/workspace";
import { PeopleField } from "./project-real-people.js";
import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import type { Mission } from "../../../contracts/mission.js";
import type { RealProjectView } from "@icode-teams/plugin-sdk/ui/workspace";
import { CommandForm, Field, linesField, textField } from "@icode-teams/plugin-sdk/ui/workspace";
import { ReadView, useRead } from "@icode-teams/plugin-sdk/ui/workspace";
import { s } from "@icode-teams/plugin-sdk/ui/workspace";
import { deliveryCall, publication, templateList } from "./project-real-client.js";

export function TaskForm({ context, project, candidate, mission, saved }: {
  context: UiMountContext; project: RealProjectView;
  mission?: Mission; candidate?: { candidateId: string; revision: number; conclusionVersion: number }; saved(): void;
}) {
  const templates = useRead(context, `templates:${project.teamId}`, signal => templateList(context, project.teamId, signal));
  return <ReadView state={templates.state} retry={templates.reload}>{choices => !choices.length
    ? <p style={s.note}>团队尚未发布可采用的交付流程。</p>
    : <CommandForm principal={project.subject} context={context} scope={`${project.subject}:${project.projectId}:task:${candidate?.candidateId ?? mission?.missionId ?? "new"}`} label={candidate ? "形成正式任务" : "创建任务"} onSaved={saved}
      verify={(operationId, signal) => deliveryCall(context, { action: "operation.get", projectId: project.projectId, operationId }, signal)}
      send={async (data, operationId, signal) => {
        const adopted = await publication(context, project.teamId, textField(data, "template"), signal);
        const responsibility = { ownerId: textField(data, "owner"), participantIds: linesField(data, "participants"), confirmerIds: linesField(data, "confirmers") };
        return candidate ? deliveryCall(context, { action: "delivery.task.form", projectId: project.projectId, operationId, candidateId: candidate.candidateId, expectedCandidateRevision: candidate.revision, conclusionVersion: candidate.conclusionVersion, responsibility, publication: adopted }, signal)
          : deliveryCall(context, { action: "delivery.task.create", projectId: project.projectId, operationId, publication: adopted, ...(mission ? { missionId: mission.missionId, expectedMissionRevision: mission.revision } : {}), inputs: mission?.sources ?? [], agreement: { ...responsibility, title: textField(data, "title"), taskType: textField(data, "type"), goal: textField(data, "goal"), scope: textField(data, "scope"), acceptanceCriteria: linesField(data, "acceptance") } }, signal);
      }}>
      {!candidate && <><Field label="任务标题" name="title" value={mission?.title} /><Field label="任务类型" name="type" /><Field label="目标" name="goal" value={mission?.goal} multiline /><Field label="范围" name="scope" multiline /><Field label="交付标准（每行一条）" name="acceptance" multiline /></>}
      <label style={s.stack}>采用流程<FormSelect name="template" required defaultValue="" style={s.select}><option value="" disabled>请选择固定发布版本</option>{choices.map(choice => <option key={`${choice.template.id}:${choice.template.version}`} value={JSON.stringify(choice.template)}>{choice.title} · {choice.template.version}</option>)}</FormSelect></label>
      <PeopleField context={context} label="负责人" name="owner" value={mission?.ownerId ?? project.subject} /><PeopleField context={context} label="参与者" name="participants" value={project.subject} multiple /><PeopleField context={context} label="确认人" name="confirmers" value={project.subject} multiple />
    </CommandForm>}</ReadView>;
}
