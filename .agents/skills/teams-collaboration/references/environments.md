# Project environments and resources

Use `<cli> business env ... --json` to discover project environments, reserve shared release windows or ephemeral hosts, refresh live health, record observations, and export local profiles. Never store or submit passwords, tokens, private keys, AK/SK, or query/fragment URLs.

## Read & export (read-only)

In standalone mode (no injected bound project focus), `--project PROJECT` is **required** on every `business env ...` read/write command (resolve `PROJECT` via `business projects binding match --path . --json` or `business projects search --query "<name>" --limit 20 --json`).

- List environments (optional `--category delivery|ephemeral|personal`):
  `business env list --project PROJECT --json`
- Inspect one environment (endpoints, resolved resource bindings, live cloud status, window, latest observation):
  `business env get --project PROJECT --env ENV_ID --json`
- List project resources (`fixed` and `pooled`, with current holder for leased hosts):
  `business env resource list --project PROJECT --json`
- Read project environment types:
  `business env types get --project PROJECT --json`
- Export a local `EnvProfile v2` JSON file (`0600` atomic write) for scripts or E2E runners:
  `business env export-profile --project PROJECT --env ENV_ID --output PATH --json`
- Obtain a short-lived SSH user certificate and ready-to-use `ssh_config` for bound hosts (private key stays local; never shares static keys):
  `business env ssh-connect --project PROJECT --env ENV_ID [--resource RES_ID] [--ttl-minutes 60] [--output-dir DIR] --json`
- Inspect or initialize/rotate the project SSH CA (managers only for init):
  `business env ssh-ca get --project PROJECT --json`
  `business env ssh-ca init --project PROJECT --operation-id OP --expected-revision REV --json`

## Using environments safely

Every mutation requires a fresh `--operation-id <unique-id>` and `--expected-revision <N>` (`0` on create; read current revision before updating).

- **Public delivery environments (`test` / `main` / `prod`)**:
  1. Check `env list` / `env get` first to verify health and whether a release window is active.
  2. Before changing a shared environment, open a release window:
     `business env window open --env ENV_ID --purpose "REASON" [--ttl-minutes 120] [--linked-task TASK_ID] --operation-id OP --expected-revision REV --json`
     (`test` allows project members; `main` / `prod` require project manager permission.)
  3. After work finishes, close the window with `business env window close --env ENV_ID --operation-id OP --expected-revision REV --json`.
- **Ephemeral / E2E environments (`ephemeral`)**:
  1. Check `env resource list` for free `pooled` hosts (`heldBy: null`, not disabled).
  2. Resources sharing `labels.leaseGroup` form one suite: include every member, such as its Linux server and Windows client, in the same lease. An incomplete group or a group under maintenance must not be used. Read `env types get` for slots and the resource access information for URLs and installed client locations.
  3. Create a leased environment with `business env create --env NEW_UUID --operation-id OP --expected-revision 0 --input '<JSON>' --json` binding the chosen pooled resource(s). Omitted `--ttl-minutes` defaults to 480 (8 hours). Allocation conflicts return `allocation-conflict`; do not split the suite or steal another user's lease.
  4. CLI creation of a host lease returns its local SSH access under `value.ssh`. On successful issuance, run the returned per-host command. For a UI lease, renewal on the same lease, or a reported issuance error, use `env ssh-connect` on the deployment device. Managed ephemeral jump routes use short-lived certificates and the generated configuration on both hops. Export the profile after acquiring the lease. Use the newly returned environment ID, not a previous occupant's or an archived personal environment. Only the holder can obtain certificates, including for administrator accounts; certificate expiry is capped by the remaining lease. Administrators can reclaim a lease before acquiring it themselves.
  5. Extend with `business env renew --env ENV_ID ...` (default 8 hours from now, or explicit `--ttl-minutes`). In a `finally` cleanup path, finish the test and call `business env release --env ENV_ID ...` with its current revision. An abandoned lease becomes reusable on expiry; managers may force-reclaim with `business env revoke`. Releasing a lease does not shut down hosts, delete business data, disconnect existing SSH sessions or immediately invalidate certificates already issued.
- **Personal environments (`personal`)**:
  Project members can read, export and obtain SSH access using the current local Teams login; ownership records attribution and does not restrict access. They do not lock shared resources. Use the returned SSH command to inspect versions, processes, logs and existing login instructions in the environment.

## Business E2E on an existing environment

For a shared pool, acquire the whole suite first using the lease flow above. Resolve the resulting environment with `env get`, export its profile and obtain the SSH configuration. Run the repository's existing `business/tests/e2e/runner/orchestrator.ts` with `--env-profile /absolute/profile.json --ssh-config /absolute/ssh_config --usecases <id> --skip-deploy --no-publish`. Explicit environment profiles run against already deployed versions. Keep the selected environment's server and client bindings together; never substitute the shared E2E pool when a binding or login is missing.

Use the existing report and `env observe` to record the result. Remote process inspection and environment diagnostics use the returned SSH access. Windows UI cases require the existing Windows E2E daemon and an active interactive desktop; initialize them with the repository's daemon deployment entry rather than changing the test to a headless substitute.

## Live health refresh & observations

- Trigger a server-side read-only HTTP `GET` health probe (configured by the environment type's `healthCheck`):
  `business env refresh --env ENV_ID --operation-id OP --expected-revision REV --json`
- Record a manual/CI/deploy verification result (status `healthy|degraded|failed|passed|unknown`, optional versions, summary, `linkedTaskId`, `reportUrl`):
  `business env observe --env ENV_ID --operation-id OP --expected-revision REV --input '<JSON>' --json`

## Configuration mutations

- Apply or update environment types: `business env types put --operation-id OP --expected-revision REV --input '<JSON>' --json`
- Manage resources: `business env resource create|update|archive`
- Manage environments: `business env create|update|archive`
- Check `--help --json` on any command for exact fields when needed.
