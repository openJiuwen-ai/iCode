import type { PluginCatalogEntry } from './plugin-catalog.js'

export const pluginCatalog: readonly PluginCatalogEntry[] = [
  {
    "id": "account-access",
    "client": "account-access",
    "service": "account-access-server",
    "requiredStoragePermissions": [
      "upload",
      "download",
      "stat"
    ]
  },
  {
    "id": "agent-adapter-agy",
    "client": "agent-adapter-agy"
  },
  {
    "id": "agent-adapter-claude-code",
    "client": "agent-adapter-claude-code"
  },
  {
    "id": "agent-adapter-codex",
    "client": "agent-adapter-codex"
  },
  {
    "id": "agent-adapter-dsh",
    "client": "agent-adapter-dsh"
  },
  {
    "id": "agent-adapter-icode",
    "client": "agent-adapter-icode",
    "service": "chrys-release-catalog-server"
  },
  {
    "id": "agent-adapter-opencode",
    "client": "agent-adapter-opencode"
  },
  {
    "id": "agent-adapter-pi",
    "client": "agent-adapter-pi"
  },
  {
    "id": "agent-execution",
    "client": "agent-execution"
  },
  {
    "id": "agent-management",
    "client": "agent-management"
  },
  {
    "id": "agent-resources",
    "client": "agent-resources",
    "service": "agent-resources-server",
    "requiredStoragePermissions": [
      "upload",
      "download",
      "stat"
    ]
  },
  {
    "id": "auth-management",
    "client": "auth-management",
    "service": "auth-management-server"
  },
  {
    "id": "client-configuration",
    "client": "client-configuration"
  },
  {
    "id": "code-attribution",
    "client": "code-attribution",
    "service": "code-attribution-server"
  },
  {
    "id": "collaboration-workflow",
    "client": "collaboration-workflow",
    "service": "collaboration-workflow-server"
  },
  {
    "id": "data-access",
    "client": "data-access",
    "service": "data-access-server"
  },
  {
    "id": "data-platform",
    "client": "data-platform",
    "service": "data-platform-server",
    "requiredStoragePermissions": [
      "upload",
      "download",
      "stat"
    ],
    "requiredStorageCapabilities": [
      "matchChangeTagDownload"
    ]
  },
  {
    "id": "enterprise-connections",
    "client": "enterprise-connections",
    "service": "enterprise-connections-server"
  },
  {
    "id": "hook-management",
    "client": "hook-management"
  },
  {
    "id": "hook-writer-git",
    "client": "hook-writer-git"
  },
  {
    "id": "mcp-market",
    "client": "mcp-market"
  },
  {
    "id": "project-management",
    "client": "project-management",
    "service": "project-management-server"
  },
  {
    "id": "scm-platform",
    "client": "scm-platform",
    "service": "scm-platform-server"
  },
  {
    "id": "session-management",
    "client": "session-management",
    "service": "session-management-server"
  },
  {
    "id": "skill-market",
    "client": "skill-market"
  },
  {
    "id": "team-collaboration",
    "client": "team-collaboration",
    "service": "team-collaboration-server",
    "requiredStoragePermissions": [
      "upload",
      "download",
      "stat"
    ],
    "requiredStorageCapabilities": [
      "matchChangeTagDownload"
    ]
  },
  {
    "id": "team-groups",
    "client": "team-groups",
    "service": "team-groups-server"
  },
  {
    "id": "teams-assistant",
    "client": "teams-assistant"
  },
  {
    "id": "workflow-designer",
    "client": "workflow-designer"
  }
]
