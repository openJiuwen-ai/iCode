// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from "@icode-teams/plugin-sdk/ui";
import { projects } from "./demo-data.js";
import type { ProjectPage, ProjectLocation } from "@icode-teams/plugin-sdk/ui/workspace";

export function projectRoute(projectId?: string, tab?: ProjectPage, selection?: string, location?: ProjectLocation, teamId?: string) {
  const query = new URLSearchParams();
  if (teamId) query.set("team", teamId);
  if (projectId) query.set("project", projectId);
  if (tab) query.set("tab", tab);
  if (selection) query.set("selection", selection);
  if (location?.nodeId) query.set("node", location.nodeId);
  if (location?.releaseId) query.set("release", location.releaseId);
  if (location?.featureId) query.set("feature", location.featureId);
  return `#projects${query.size ? `?${query}` : ""}`;
}

export function ProjectNavigation({ context }: { context: UiMountContext }) {
  return (
    <div role="group" aria-label="项目列表">
      {Object.entries(projects).map(([id, project]) => (
        <a
          key={id}
          className={`child${context.projectId === id ? " active" : ""}`}
          href={projectRoute(id)}
          aria-current={context.projectId === id ? "page" : undefined}
        >
          {project.name}
        </a>
      ))}
    </div>
  );
}
