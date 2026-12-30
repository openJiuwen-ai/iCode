# Teams version and release tracking

Read `release.context` for the current project/version before acting. Its business-guidance payload contains the fixed official Skill reference (id/component/version/sha256), with native discovery/reading/adoption=unverified; it does not distribute the Skill body. Load the installed `teams-collaboration` Skill through the native tool. Keep the context's fixed reference and business basis when rereading; a mismatch requires explicit re-preparation. Receiving a reference is not installation, native load_skill, or business adoption. The auxiliary Control collector has its own business artifact version; it need not match the Skill version. Use the authenticated Teams business CLI `<bound-cli> business teams releases <action> --input '<JSON>' --json`. The action is one of list, get, context, task-versions, history, create, plan, record, observe, evidence, confirm, issue, control-tool (association commands are listed below). Commands remain unavailable until the host registers this contribution; do not substitute direct database writes.

Version arrangement references the same unified Task used by project collaboration. A discussion may save version/personnel/schedule suggestions without creating a Task. Explicitly create or associate a Task through the `teams-collaboration` Skill, preserving the selected scope and evidence. Release tracking owns version scope, while Task state and results remain with team-collaboration. Pin taskId/revision when adding scope and resolve current summaries before changing it. Use the same projectId/versionId everywhere. Query task-versions rather than maintaining a second task.versionId.

Every mutation includes `--operation-id <stable-id>` and `--expected-revision <number>` outside the input JSON. Creation expects 0. On a lost response, repeat the identical request under the same operationId. Content conflicts or revision conflicts require reading the original object and deciding the change; do not blindly retry with a new identity.

Plan includes label, goal, targetAt (UTC or null), ownerId, readiness, preparation, and features. Each feature has featureId, title, impact, ownerId and tasks [{taskId,revision}]. Owners must be project members. Readiness is a business preparation statement. It does not execute deployment.

Record only an actual external engineering/Control release reference, its environment/time and exact component versions. Release fact recording is an attributed business statement; it is not independent proof of deployment. Keep the immutable published plan and historical scope. Actual deployment uses existing engineering/operations tools and their own authorization.

For upgrade observation, use the installed control-tool command and the standalone Node tool described below. It carries the actual Control Skill preparer and requires no Teams source checkout. Select explicit client IDs and an explicit heartbeat window. Preserve CLI version/catalog revision, context/environment, payload digest, query times, exact component mapping, counts and completeness. The collector reports a current component-version snapshot, not a feature usage rate or historical upgrade event. Offline/stale/missing clients, failed queries, no data and unsupported capabilities must remain distinct. No synthetic metrics or substitute data source.

Submit observations through observe with explicit featureIds and metric=component-version-snapshot. These are actor-submitted CLI observations; server persistence does not independently attest to Control. Only the Owner named in the immutable published feature scope may confirm, and every confirmation names a dimension: upgrade, behavior, or usage. Upgrade confirmation requires an available exact-version snapshot. It is not a statement that a feature behaves correctly or is used.

Feature behavior or usage confirmation requires immutable evidence submitted through evidence: kind=manual-verification, dimension, statement, performedAt, exact released component/version and target description, plus any versioned external references. Evidence gets server-owned version 1, author and recording time. Owner confirmation pins evidenceId/version. A behavior or usage confirmed conclusion without matching manual evidence is rejected even if upgrade data is available. Feature-level usage metrics stay explicitly unsupported until a verified provider exists; manual verification is displayed separately. Failed/no-data snapshots may accompany inconclusive tracking; they never become an upgrade pass.

Project access is required for every action. Project managers create versions; assigned version Owners (including ordinary members) and project managers may revise plans/record release references. Published version Owners or Owners of every selected feature may add upgrade observations; published version/feature Owners may add manual evidence or issues. Project administration alone never grants feature confirmation or tracking responsibility. Unassigned members cannot alter another Owner's scope or tracking. A completed Agent session does not confirm any dimension.

For a post-release issue, retain source provider/id/URL, release/feature, optional observationId, exact manual evidenceRefs and note. Link an existing authorized taskId/revision from task delivery, or leave followUp null until it exists. To add a later link, append a new issue record with the same source.id and a new issueId. Do not create an independent task or copy task status into release tracking.

Use installed CLI action help for the exact input and result structures, constraints, examples and errors. A rejected response is a refusal; an unknown response requires reconciliation of the original operation.

## Stable business work associations

The stable release work root keeps category `purpose:release-tracking` and the exact business object set
`version` plus the selected `feature` and `release` when present. A job target is
`{jobKind,releaseId?,featureId?}`. The native E intent must use the fixed
job-specific purpose and readable goal, not the root category:

| jobKind | E intent.business.purpose | Work goal |
| --- | --- | --- |
| plan-version | release.version-planning | Arrange goal, task scope, impact, Owners, target time and readiness. |
| prepare-release | release.release-preparation | Check readiness, blockers, references and the external procedure; do not deploy. |
| track-release | release.release-tracking | Track the exact release and component evidence with source/window/gaps. |
| verify-feature | release.feature-verification | Verify this published feature with explicit manual evidence and Owner confirmation. |

D uses F's releaseWorkPurpose and releaseWorkContext(material,skills,jobKind).
The context summary includes [jobKind] and that fixed objective. Each get/start/
reconcile/attach compares the original E purpose exactly. A plan-version receipt
cannot be reused for prepare-release on the same version; the intent and context
must both distinguish the job, independently of free-form supplement.

`plan-version` and `prepare-release` target only
the version; `track-release` requires a published release; `verify-feature`
requires both published release and feature. Business context responses expose
`principal.subject` from the current authenticated request. Owner or explicit
`participantIds` in that scope may obtain work material. Project management
permission alone does not grant this business work role. Feature confirmation
continues to require the published feature Owner.

Use these four additional registered commands:

- `teams releases association record`: input projectId/versionId/associationId,
  target and receipt; operation-id and expected-revision refer to the stable work
  association (0 for its first attempt), not the version revision.
- `teams releases association get`: projectId/versionId/associationId, returning
  the stable association with immutable attempts and reports and current principal.
- `teams releases association list`: projectId/versionId, optional offset/limit;
  lists one row per job, with attemptCount. Continued attempts add no job row.
- `teams releases association reconcile`: projectId/versionId/associationId and
  report:{reportId,requestId,requestDigest,materialsDigest,launch}, with the current
  association revision and a stable operation-id. Appends a report; initial
  attempt state and context stay unchanged.

A receipt contains receiptSubject, requestId/requestDigest/materialsDigest,
localReference:{requestId,clientNodeId?}, mode:{kind:new} or
{kind:continue,associationId,receiptId}, context:{versionRevision,guidance,sha256},
and launch:not-started|unknown|confirmed|failed. The client derives this narrow
report from E's own local receipt; never upload a native session ID, cwd, instance
path, agent configuration or full native receipt. clientNodeId is optional reported
routing metadata, never a device credential. A reported client reference cannot
be rebound later. A continuation must name this stable association and one of its
original request receipts. A local request can belong to only one attempt in the
project/account; replay its original operation or reconcile it.

Every record/get/list/reconcile rechecks project access and current scope duty,
then requires the same authenticated actor for local handles. Removed duty hides
list entries and refuses reads, writes and operation replay. The server saves the
exact historical F version for each explicitly pinned context revision, with its
guidance reference and reported context/material digests. It never substitutes
the current plan or current guidance for an old attempt. Request attempts and
reconciliation reports are immutable. Changed operation content, stale association
revision, wrong original receipt or changed target are explicit conflicts.

D owns the common client startup facade. Before each E prepare/start/get/reconcile/
association call, it obtains this business authorization and principal and fixes
the complete normalized config.businessUrl as serviceBinding before that request.
It passes E expectedAuthority:{subject,serviceBinding}; UI input supplies neither.
E still validates current identity and the original local receipt, business target,
mode, native owner and configuration. If the original local receipt is absent on
this client, continuation fails explicitly; do not open a new native session.
These reports remain client-reported: nativeSession/release/featureUsage verification
all remain unverified, even when a report says launch:confirmed. They do not prove
native Skill discovery, reading or adoption.


## Installed Control query tool

There is no automatic UI collection button. Run this as a guided Agent job through
the bound Teams CLI. The server only returns a fixed packaged tool; it never
executes a command or accepts a registry URL, executable path, shell, credential
or arbitrary API URL. You need Node 22 or later, npm, the private registry value
used by the existing Control Skill, and an already authenticated local Control
context. Missing configuration or access is an explicit failure, not an empty
fleet or an upgrade success. Keep the private registry and Control credentials
only on this machine, outside business context and server input/results.

1. Read the current version and select one published feature. Request the capsule:

   ```sh
   "<bound-cli>" business teams releases control-tool --input '<JSON below>' --json > "$PRIVATE_CAPSULE"
   ```

   Replace the input with actual IDs and UTC times:
   `{projectId,versionId,expectedVersionRevision,releaseId,featureId,observationId,context,componentId,componentVersion,nodeIds:[...],window:{from,to}}`.
   The published component/version must match exactly. The heartbeat window must
   follow the actual release time and end before collection. The server fixes
   environment, project/version revision and feature mapping from that authorized
   published scope; the capsule input contains no registry URL or credential.
   Use a new observationId for a new query. Owner or designated work responsibility
   is required to obtain the capsule; saving an observation still uses its own
   published Owner responsibility rule.

2. Materialize the actual capsule bytes to a newly owned private directory. These
   are Node tool files, not native Skill installation. The following program
   checks the fixed id, version and SHA before writing; files use exclusive create
   and must not overwrite any existing user file:

   ```sh
   node --input-type=module - "$PRIVATE_CAPSULE" "$PRIVATE_TOOL" "$PRIVATE_INPUT" <<'NODE'
   import { readFile, writeFile } from 'node:fs/promises';
   import { createHash } from 'node:crypto';
   const [capsulePath, toolPath, inputPath] = process.argv.slice(2);
   const response = JSON.parse(await readFile(capsulePath, 'utf8'));
   if (response.status !== 'ok') throw new Error('Business capsule was not authorized');
   const capsule = response.value, tool = capsule.tool;
   if (tool.id !== 'release-control-upgrades' || tool.format !== 'node-esm' || !tool.version ||
       createHash('sha256').update(tool.source).digest('hex') !== tool.sha256)
     throw new Error('Packaged Control tool identity or digest mismatch');
   await writeFile(toolPath, tool.source, { mode: 0o600, flag: 'wx' });
   await writeFile(inputPath, JSON.stringify(capsule.input), { mode: 0o600, flag: 'wx' });
   NODE
   ```

3. Run that fixed tool outside the source workspace:

   ```sh
   node "$PRIVATE_TOOL" --registry "$TEAMS_REGISTRY" --input "$PRIVATE_INPUT" --output "$PRIVATE_RESULT"
   ```

   The tool executes the unchanged existing Control Skill installer against the
   explicit private registry. It selects the committed eligible CLI, verifies
   its package/payload/catalog, and then uses only contexts list / clients list
   with the named context and existing local authentication. It does not set a
   context, log in, deploy, start operations or publish. Preparation is limited to
   150 seconds; the three read steps share 20 seconds. A local temporary copy of
   the packaged preparer and its owned process tree are cleaned up at completion
   or cancellation. The verified CLI uses an invocation-owned prefix, removed after the query; shared CLI caches are untouched.

   The tool exclusively creates the explicit private result file (0600), never
   overwrites an existing file and emits no plugin log/stdio data. If it cannot
   create that file it exits 1; preserve any existing file. Read that named output
   artifact after the process exits. Success writes `{contractVersion:1,projectId,versionId,versionRevision,query,
   verification:'client-reported',observation}`. Preserve the entire original
   local result. An observation can be available, no-data or failed; unknown,
   offline, missing and out-of-window clients never count as upgraded. Preparation
   failure returns `{status:'failed',stage:'input'|'prepare'|'query',code}` and
   supplies no fabricated observation. Exit 1 is failure, 130 is cancellation.
   Check the result file JSON even on a nonzero exit: an actual failed query can carry a failed
   observation with its original selection and diagnostic, suitable for explicit
   audit. Do not reconstruct a success observation from a tool error.

4. Re-read the version and current authorization, then explicitly save the exact
   returned observation through the existing observe command with a stable
   operation-id and the current expected-revision. Form only
   `{projectId:result.projectId,versionId:result.versionId,observation:result.observation}`;
   never submit the tool source, private registry, complete capsule or CLI stderr.
   Keep project/version/release/feature/mapping/window unchanged. If scope or
   authorization changed, stop and resolve it. Read get afterward to verify the
   same observationId/source digest is persisted under that release and feature.
   This is a client-reported Control snapshot, not independent server attestation,
   deployment success, feature usage or native Skill adoption.
