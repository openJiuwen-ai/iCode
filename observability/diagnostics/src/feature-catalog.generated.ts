import { checkedFeatureCatalog } from './feature-analysis.js'

export const generatedFeatureCatalog = checkedFeatureCatalog({
  "schema": 1,
  "revision": "3012b951c886d2407761119d0b9e7bbc4ebb1ffc454fed956e697a963f1cceb2",
  "features": [
    {
      "id": "account-login",
      "paths": [
        {
          "id": "d905c875eeea8b80",
          "sources": [
            {
              "file": "business/tests/integration/account-access/account-avatar-storage.test.ts",
              "scenario": "account login records the credential decision without exposing credentials"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "accounts.login",
              "componentId": "account-access-server",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        },
        {
          "id": "fbb3f1379f7e7811",
          "sources": [
            {
              "file": "business/tests/integration/account-access/account-avatar-storage.test.ts",
              "scenario": "account login records the credential decision without exposing credentials"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "accounts.login",
              "componentId": "account-access-server",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.completed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "agent-resource-install",
      "paths": [
        {
          "id": "352f784fe0fc5e86",
          "sources": [
            {
              "file": "business/tests/integration/agent-resources/resource-acquisition.test.ts",
              "scenario": "successful subscribe records the market acquisition entry"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "agent.resource.install",
              "componentId": "agent-resources",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        },
        {
          "id": "3dafe20f46564ee7",
          "sources": [
            {
              "file": "business/tests/integration/agent-resources/resource-acquisition.test.ts",
              "scenario": "successful subscribe records the market acquisition entry"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "agent.resource.install",
              "componentId": "agent-resources",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "agent.resource.installed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "agent-resource-mcp",
      "paths": [
        {
          "id": "92b2ac9b38184d64",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "agent resources MCP operations record verified completion and failure paths"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "agent.resources.mcp.mutate",
              "componentId": "agent-resources",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        },
        {
          "id": "e77546e25b01c4be",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "agent resources MCP operations record verified completion and failure paths"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "agent.resources.mcp.mutate",
              "componentId": "agent-resources",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.completed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "agent-session-import",
      "paths": [
        {
          "id": "af82b74abe976f60",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "agent session import records verified completion and failure paths"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "agent.session.import.execute",
              "componentId": "agent-execution",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.completed"
                }
              ]
            }
          ]
        },
        {
          "id": "d098007723c08682",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "agent session import records verified completion and failure paths"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "agent.session.import.execute",
              "componentId": "agent-execution",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "agent-work-launch",
      "paths": [
        {
          "id": "0867f67bbf28a588",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/native-coordinator.test.ts",
              "scenario": "work start records a rejected creation and a confirmed retry separately"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "agent.work.start",
              "componentId": "agent-execution",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "agent.work.confirmed"
                }
              ]
            }
          ]
        },
        {
          "id": "555c44df8277decf",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/native-coordinator.test.ts",
              "scenario": "work start records a rejected creation and a confirmed retry separately"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "agent.work.start",
              "componentId": "agent-execution",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        },
        {
          "id": "ec33b67f1749ce76",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/native-coordinator.test.ts",
              "scenario": "work start records a rejected creation and a confirmed retry separately"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "agent.work.start",
              "componentId": "agent-execution",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "agent.work.rejected"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "agent-work-session",
      "paths": [
        {
          "id": "6cf47e0422e9e4fb",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "agent work session records verified completion and failure paths"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "agent.work.session.mutate",
              "componentId": "agent-execution",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.completed"
                }
              ]
            }
          ]
        },
        {
          "id": "a3ae230bfdd0ff74",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "agent work session records verified completion and failure paths"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "agent.work.session.mutate",
              "componentId": "agent-execution",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "chrys-upgrade",
      "paths": [
        {
          "id": "010fcaf79669431d",
          "sources": [
            {
              "file": "business/tests/integration/agent-management/icode-upgrade-feature.test.ts",
              "scenario": "iCode upgrade records a verified completion path through the real runtime"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "chrys.runtime.upgrade",
              "componentId": "agent-adapter-icode",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "completed",
                  "event": "operation.completed"
                }
              ]
            }
          ]
        },
        {
          "id": "c4ff70185bc1b9e4",
          "sources": [
            {
              "file": "business/tests/integration/agent-management/icode-upgrade-feature.test.ts",
              "scenario": "iCode upgrade records a failed path without hiding the failure"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "chrys.runtime.upgrade",
              "componentId": "agent-adapter-icode",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "collab-icode-entry",
      "paths": [
        {
          "id": "2b7de5ded22ea5db",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "collaboration iCode entry job records an unconfirmed normal return as failure"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "collab.icode.job",
              "componentId": "team-collaboration",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "collab.icode.failed"
                }
              ]
            }
          ]
        },
        {
          "id": "bd4de66689decf9a",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "collaboration iCode entry job records waiting outcomes as pending"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "pending",
          "operations": [
            {
              "name": "collab.icode.job",
              "componentId": "team-collaboration",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "collab.icode.waiting"
                }
              ]
            }
          ]
        },
        {
          "id": "cf890d30fd74c47a",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "collaboration iCode entry job records verified completion and failure paths"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "collab.icode.job",
              "componentId": "team-collaboration",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "collab.icode.opened"
                }
              ]
            }
          ]
        },
        {
          "id": "f87baa506170d181",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "collaboration iCode entry job records unknown outcomes as pending"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "pending",
          "operations": [
            {
              "name": "collab.icode.job",
              "componentId": "team-collaboration",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "collab.icode.unknown"
                }
              ]
            }
          ]
        },
        {
          "id": "fad41f0b99ac3774",
          "sources": [
            {
              "file": "business/tests/integration/agent-execution/observability-feature-contracts.test.ts",
              "scenario": "collaboration iCode entry job records verified completion and failure paths"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "collab.icode.job",
              "componentId": "team-collaboration",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "collaboration-task-create",
      "paths": [
        {
          "id": "186ffcb9810b68f0",
          "sources": [
            {
              "file": "business/tests/integration/team-collaboration/task-kernel-rich-service.test.ts",
              "scenario": "task creation distinguishes a persisted task from a rejected creation"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "collab.task.task.create",
              "componentId": "team-collaboration-server",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.completed"
                }
              ]
            }
          ]
        },
        {
          "id": "fba0be4f0c0dea56",
          "sources": [
            {
              "file": "business/tests/integration/team-collaboration/task-kernel-rich-service.test.ts",
              "scenario": "task creation distinguishes a persisted task from a rejected creation"
            }
          ],
          "actor": "user",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "collab.task.task.create",
              "componentId": "team-collaboration-server",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "component-deploy",
      "paths": [
        {
          "id": "613fb9d7797e117e",
          "sources": [
            {
              "file": "operations/tests/integration/applications/deployment/deployment-feature-contracts.test.ts",
              "scenario": "server component deployment records verified start and commit-failure paths"
            }
          ],
          "actor": "admin",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "control.delivery.start",
              "componentId": "teams-server",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "started",
                  "event": "control.delivery.started"
                }
              ]
            }
          ]
        },
        {
          "id": "61e10f3319665488",
          "sources": [
            {
              "file": "operations/tests/integration/applications/deployment/deployment-feature-contracts.test.ts",
              "scenario": "server component deployment records verified start and commit-failure paths"
            }
          ],
          "actor": "admin",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "control.delivery.start",
              "componentId": "teams-server",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "component-deploy-prepare",
      "paths": [
        {
          "id": "8beb4f78b761baf6",
          "sources": [
            {
              "file": "operations/tests/integration/applications/deployment/deployment-feature-contracts.test.ts",
              "scenario": "server deployment preparation records verified completion and failure paths"
            }
          ],
          "actor": "admin",
          "trigger": "interactive",
          "outcome": "completed",
          "operations": [
            {
              "name": "control.delivery.prepare",
              "componentId": "teams-server",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "prepared",
                  "event": "control.delivery.prepared"
                }
              ]
            }
          ]
        },
        {
          "id": "b47b1cfb72fefaf8",
          "sources": [
            {
              "file": "operations/tests/integration/applications/deployment/deployment-feature-contracts.test.ts",
              "scenario": "server deployment preparation records verified completion and failure paths"
            }
          ],
          "actor": "admin",
          "trigger": "interactive",
          "outcome": "failed",
          "operations": [
            {
              "name": "control.delivery.prepare",
              "componentId": "teams-server",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "id": "component-deploy-recover",
      "paths": [
        {
          "id": "44f155e8156dcfbe",
          "sources": [
            {
              "file": "operations/tests/integration/applications/deployment/deployment-feature-contracts.test.ts",
              "scenario": "server deployment recovery records verified completion and failure paths"
            }
          ],
          "actor": "admin",
          "trigger": "recovery",
          "outcome": "completed",
          "operations": [
            {
              "name": "control.delivery.recover",
              "componentId": "teams-server",
              "terminal": "ok",
              "checkpoints": [
                {
                  "name": "recovered",
                  "event": "control.delivery.recovered"
                }
              ]
            }
          ]
        },
        {
          "id": "b652d4551e75778c",
          "sources": [
            {
              "file": "operations/tests/integration/applications/deployment/deployment-feature-contracts.test.ts",
              "scenario": "server deployment recovery records verified completion and failure paths"
            }
          ],
          "actor": "admin",
          "trigger": "recovery",
          "outcome": "failed",
          "operations": [
            {
              "name": "control.delivery.recover",
              "componentId": "teams-server",
              "terminal": "error",
              "checkpoints": [
                {
                  "name": "result",
                  "event": "operation.failed"
                }
              ]
            }
          ]
        }
      ]
    }
  ]
})
