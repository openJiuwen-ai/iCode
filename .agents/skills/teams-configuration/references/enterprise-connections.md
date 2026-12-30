# Enterprise connections

The enterprise identity tab (OAuth login and HIS directory) is enterprise-scoped and owned by account-access. Its dedicated UI uses enterprise administration grants; team connection CLI commands do not configure it.

The scene is one explicitly bound team's deployed systems, one system's authorization configurations, or one selected team configuration. The available systems come from deployed and enabled plugins; a team cannot add systems. Never substitute a personal connection or another team's authorization. Project repositories, tasks, personal profile and Agent management are separate businesses. Never enumerate every repository accessible to the account to check or manage a connection.

Use the actual `"$ICODE_TEAMS_CLI" business connections` commands. `list` requires the original team and supports an existing provider, project and short configuration-name/login/instance filter and bounded pages; `operation` reads the original pending/committed/rejected operation. `check` explicitly revalidates the selected connection identity and records a lastCheck observation; a listed earlier check is not a fresh validation. Known commands execute directly; unfamiliar arguments use only `connections COMMAND --help --json`. The registered command Schema is authoritative.

For a selected configuration, keep its actual team, system, configuration/account/platform identity and current revision. Create a configuration only under the selected deployed system. Team administrators or business Owners of every applicable project may manage authorization; current members may use it only for its allowed projects. Use the returned project and management permissions. Do not silently replace the target with a different instance or account. An incomplete filtered page is not a unique match or no match.

`connect` requires the team, deployed provider, configuration name, applicable projects, and (for updates) the existing configuration ID. It uses the existing private token-file interface; the UI's secure form remains available. Token bytes never enter the prompt, command line, output or log. Do not read a token file into the conversation. `disconnect` requires the real selected connection and its revision. Connection checks do not enumerate repositories or create test tasks.

Keep the original operation ID and identical payload after uncertainty. Read the original receipt, or replay only the identical idempotent request. UI operations and CLI operations retain their own original receipts; never replace an unknown UI write with a newly invented CLI operation. Report committed, denied, partial and unknown accurately.

Reply with login/platform name, connection/check state and the requested conclusion. Internal IDs, operation fields, private file paths and raw receipts stay in tools.
