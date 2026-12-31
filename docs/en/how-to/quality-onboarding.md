# Generic Quality Onboarding Guide for External Projects

This guide explains how any external project can onboard its existing test reports, business use-case catalog, and business blueprint into iCode Teams quality delivery using the standalone `@icode-teams/quality-cli` tool. It covers the three-layer responsibility boundary, progressive onboarding tiers, authorization and Scoped API Tokens, versioned configuration and validation rules, v2 catalog/run protocols, framework adapters, platform-agnostic CI integration, and error diagnostics.

---

## 1. Three-Layer Responsibility Boundary

Generic quality onboarding enforces a clean separation across three layers so project repositories never couple to iCode Teams internals:

| Layer | Component | Responsibility Boundary |
| --- | --- | --- |
| **1. Project Engineering** | Target project repository and its CI pipeline | Owns application source code, existing test frameworks (Java Maven/Gradle, Python pytest, Playwright, custom scripts, etc.), versioned onboarding config (`teams-quality.yaml`), optional business blueprint (`blueprint.yaml`), authoritative business use-case / DFX declarations, and optional workspace-local custom adapters. Executes tests in its own environment and generates raw reports. |
| **2. Standalone Onboarding Tool** | `@icode-teams/quality-cli` (CLI binary: `teams-quality`) | Zero-runtime-dependency Node.js 22+ CLI and library. Parses `teams-quality.yaml`, validates blueprint/declaration/reference integrity read-only (`validate` and `catalog` never execute tests or untrusted scripts), generates canonical `CatalogInput` and `QualityMapInput`, converts framework reports via built-in or sandboxed custom adapters into standard `TestingBundle` JSON, aggregates multi-verifier case outcomes, and performs idempotent submission (`x-icode-operation-id`) with transient retries and atomic offline retry bundle persistence. |
| **3. Teams Blueprint & Quality Delivery Plugins** | `project-blueprint` / `project-testing` (`project-blueprint-server` / `project-testing-server`) | Enforces project membership, RBAC, Scoped API Token scopes, quality source `reportingSubjects`, the 1 MiB active directory budget, server-side catalog-to-blueprint reference validation, immutable snapshot storage, idempotent operation receipts, and cross-version case latest/history queries. |

> **Platform SDK boundary**: [`@icode-teams/plugin-sdk`](../../../framework/sdk/README.md) strictly carries host, UI, and foundation platform contracts and stays completely free of business quality protocols (`CatalogInput`, `RunInput`, `TestingBundle`, report adapters). External projects onboarding quality data consume `@icode-teams/quality-cli` directly without importing `@icode-teams/plugin-sdk` or cloning any private extensions repository.

---

## 2. Progressive Onboarding Tiers & Minimal Flow

Projects can adopt Teams quality delivery incrementally across three tiers:

| Tier | What You Add | What Teams Receives & Displays |
| --- | --- | --- |
| **Tier 1: Basic Onboarding** | Only `teams-quality.yaml` declaring `sourceId` and `suites[]` | Ingests raw JUnit XML, Playwright JSON, or standard JSON reports directly. **Never fabricates synthetic business cases**; reports faithful test-level `counts` (`unit: "check"`) and `caseOutcomes` (capped at 1,000 entries prioritizing failures/errors while `counts` reflect 100% of executed tests). |
| **Tier 2: Business Onboarding** | Adds `blueprint.yaml`, declarative business use cases (`declarations[]`), and verifier mappings (`verifiers[]` or Playwright `caseId` annotations) | Publishes business blueprint, business use-case catalog, and quality map; aggregates multiple unit/integration/UI checks onto stable business `caseId` records (`counts.unit: "case"`) mapped to business domains and cross-domain flows. |
| **Tier 3: Deep Onboarding** | Adds DFX cases (`kind: dfx`, `measurement[]`, structured `budgets[]`), custom metric adapters, and optional delivery records (`prImpacts`, `readiness`, `releases`) | Tracks non-functional budgets (`dfxMetrics`, `violations`, `artifacts`) such as latency and zero-oversell invariants alongside functional coverage, release readiness, and delivery stages. |

### What Is NOT Required

- **No need to clone private extensions repositories**: `@icode-teams/quality-cli` is standalone and decoupled from Teams source repositories.
- **No GitHub Actions lock-in**: Works identically in GitLab CI, Jenkins, Buildkite, self-hosted runners, or local shell scripts.
- **No Docker or PostgreSQL required in project CI**: Keep your project's native test environment untouched.
- **No need to rewrite tests into E2E YAML**: Keep existing Java/Python/JS test suites and map them incrementally via `verifiers[]`.

### Minimal Onboarding Flow

1. A project manager registers the quality source (`sourceId` + `reportingSubjects`) in Teams and issues a project-scoped API Token (`ict_...`).
2. Add `teams-quality.yaml` to the project root.
3. Run `teams-quality validate` locally, then run your native tests to produce reports.
4. Run `teams-quality report` to build a standard `TestingBundle` JSON and upload it with `teams-quality submit` (or run `teams-quality sync` first when syncing a blueprint/catalog).

---

## 3. Quality Source Registration, RBAC & Transport Modes

### 3.1 Quality Source Registration & RBAC

Before any catalog or run can be uploaded for a `sourceId`, a **project manager** (`project.manage` capability) must register the quality source (`quality.source.put`):

```sh
icode-teams business quality source put \
  --project "$TEAMS_PROJECT_ID" \
  --source order-commerce \
  --expected-revision 0 \
  --operation-id "source-init-order-commerce" \
  --input '{
    "name": "Order Commerce Quality",
    "provider": "repository",
    "namespace": "commerce",
    "externalProject": "commerce/order-commerce",
    "reportingSubjects": ["ci-bot-subject"]
  }'
```

Key rules:

- Up to 32 quality sources per project; `provider`, `namespace`, and `externalProject` are immutable after creation; updates must pass the current `expectedRevision`.
- `reportingSubjects` must be a non-empty list (up to 32 entries) of eligible project member subject IDs.
- **Server-side RBAC**:
  - Project membership is required for all quality reads and writes.
  - `quality.source.put`, `quality.map.publish`, and `project.blueprint.publish` require project manager (`project.manage`).
  - `quality.catalog.publish`, `quality.run.import`, `quality.pr-impact.import`, `quality.readiness.publish`, `quality.release.publish`, and evidence upload resolution require project `contribute` permission **and** the caller's subject must be listed in `source.reportingSubjects`.

### 3.2 Scoped API Token (`ict_`, Recommended for CI)

A project manager creates a project-scoped API Token (the `ict_...` plaintext secret is displayed once at creation):

```sh
icode-teams business projects token create \
  --project "$TEAMS_PROJECT_ID" \
  --name "Order Commerce CI Quality" \
  --scope quality:report \
  --scope blueprint:write \
  --expires-in-days 90
```

Available token scopes:

| Scope | Permitted Actions | Typical Use |
| --- | --- | --- |
| `quality:read` | Read sources, catalogs, maps, runs, latest/history case outcomes, overview, PR impacts, readiness, releases, and resolve evidence downloads | Read-only dashboards, audit scripts |
| `quality:report` | Includes `quality:read` plus `quality.catalog.publish`, `quality.run.import`, `quality.pr-impact.import`, `quality.readiness.publish`, `quality.release.publish`, and evidence upload resolution | Routine CI catalog publishing and test run submission |
| `quality:admin` | Includes `quality:report` plus `quality.source.put` and `quality.map.publish` | Publishing `QualityMapInput` via `teams-quality sync` or managing sources |
| `blueprint:write` | `project.blueprint.get` and `project.blueprint.publish` | Syncing `blueprint.yaml` via `teams-quality sync` or `submit --blueprint` |

> A Scoped API Token inherits its creator's subject and project roles: for `quality.catalog.publish` / `quality.run.import`, the creator's subject must be in `source.reportingSubjects`; for `quality.map.publish` / `project.blueprint.publish`, the creator must hold `project.manage`.

Environment variables & flags:

- `TEAMS_SERVICE_URL` (or `--service-url <origin>`): HTTPS origin (or loopback HTTP `http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>`). Origin only — no path, query string, fragment, or embedded credentials.
- `TEAMS_API_TOKEN` (or a custom env var name via `--token-env <ENV_NAME>`): holds the `ict_` token. Never place tokens in config files or CLI argument values.

### 3.3 Mutually Exclusive Local Client Mode (`--client`)

Developers with a signed-in local Teams client can submit through `--client <abs-path>` (for example, `--client /usr/local/bin/icode-teams`):

- `--client` requires an explicit **absolute path** to the client executable.
- **Strictly mutually exclusive**: `--client` cannot be combined with `--service-url`, `--token-env`, or `TEAMS_SERVICE_URL` in the environment. Passing both fails immediately.

---

## 4. Versioned Configuration & Business Use-Case Declarations

### 4.1 `teams-quality.yaml` (`version: 1`)

`teams-quality` discovers configuration under `--root` (default `.`) in order, or loads an explicit `--config <path>`:

`teams-quality.yaml` → `teams-quality.yml` → `teams-quality.json` → `.agents/teams/quality.yaml` → `.agents/teams/quality.yml` → `.agents/teams/quality.json`

Example configuration:

```yaml
version: 1
sourceId: order-commerce
repository: https://git.example.com/commerce/order-commerce
blueprint: blueprint.yaml
declarations:
  - quality-cases/checkout-scenarios.yaml
  - quality-cases/checkout-dfx.yaml
# Optional: include pre-generated standard CatalogInput JSON files
# standardCatalogs:
#   - build/legacy-catalog.json
defaults:
  profile: ci-business
  environment: staging-ci
  reportTitle: Order Commerce CI Report
  reportUrl: https://ci.example.com/commerce/order-commerce/builds/202
  targetKind: source
suites:
  - key: backend
    title: Backend Checkout Unit & Integration Suite
    method: integration
    format: junit
    domainKey: order
    owners:
      - order-team
      - payment-team
    reports: reports/junit-backend.xml
    assets: tests/test_checkout.py
    command: pytest --junitxml=reports/junit-backend.xml
    verifiers:
      - caseId: uc-checkout-01-reserve-and-pay
        required: true
        match: tests.test_checkout::test_reserve_stock_success
        matchType: exact
        stageId: reserve-and-price
        stepId: lock-sku
      - caseId: uc-checkout-01-reserve-and-pay
        required: true
        match: tests.test_checkout::test_authorize_payment_and_confirm
        stageId: authorize-and-confirm
        stepId: charge-card
```

Key constraints:

- `version` must be `1`; identifiers (`sourceId`, `suites[].key`, `caseId`, etc.) must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`.
- `suites[].method` must be one of `unit`, `integration`, `ui`, `e2e`, `performance`, `static`.
- `defaults.targetKind` must be one of `source`, `artifact`, `deployment`.
- **Workspace path containment**: All relative paths (`blueprint`, `map`, `declarations`, `standardCatalogs`, `suites[].reports`, `suites[].assets`, `suites[].adapter`) must stay inside the project root without `..`, backslashes, absolute prefixes, or symlink escapes.
- **Secret rejection**: Configs, blueprints, declarations, standard catalogs, and bundles are recursively checked; secret field names (`token`, `apiToken`, `secret`, `password`, `authorization`, `apiKey`, `privateKey`, `credential`, `cookie`, etc.) and credential patterns (`ict_...`, `Bearer ...`, URL userinfo, PEM private key blocks) are rejected immediately.

### 4.2 Business Use-Case Declaration Rules

Each file matched by `declarations[]` may be `{ version: 1, capability?: {...}, cases: [...] }`, a JSON/YAML array of cases, or a single case object.

1. **Stable `id` (`caseId`)**: Keep `id` stable across test refactors so historical execution timelines (`quality.case.history`) remain continuous.
2. **Single authoritative source**: Every `caseId` must be declared in **at most one** file across all `declarations[]` and `standardCatalogs[]`. Duplicate `caseId` fails validation immediately.
3. **Exactly one step format (`steps` vs `stages`)**:
   - **Simple step strings**: `steps` as an array of 1–256 strings (cannot mix with objects).
   - **Given-When-Then milestones**: `steps` as 1–256 `{ title, Given, When, Then }` objects.
   - **Structured v2 `stages`**: 1–16 stages (`id`, `title`, `goal`, optional `page`, `mode: agent|ui|automated`, `skill`, `prompt`, `cli[]`, `teardown`, and 1–24 `steps: [{ id, action, expect, capture? }]`), automatically projected into milestone `steps` and preserved in `presentation.stages`.
4. **DFX declarations (Tier 3)**: Declare `kind: dfx`, `dfxDimension`, `maxAgeMinutes` (1–525600), `tags[]`, `relatedUseCases[]`, `measurement: [{ label, value }]`, and `budgets[]` (where `budget` is a string or `{ operator: "≤"|"≥"|"="|"<="|">=", value: number }` with optional `unit`).

Example showing v2 `stages`, Given-When-Then, and simple steps:

```yaml
version: 1
capability:
  key: checkout-scenarios
  title: Checkout Business Scenarios
  method: e2e
  scope: Cross-domain checkout, payment authorization, inventory consistency, and receipt delivery.
  owners: [order-team, payment-team, inventory-team]
  conditions: [Isolated test database and mock payment gateway]
  limits: [External card settlement is simulated in staging.]
  command: bash ci/quality-onboarding.sh
cases:
  - id: uc-checkout-01-reserve-and-pay
    title: Customer reserves stock and authorizes payment for checkout
    domainKey: order
    relatedDomainKeys: [payment, inventory]
    flowRefs:
      - flowKey: checkout-fulfillment
        stepKey: reserve-stock
      - flowKey: checkout-fulfillment
        stepKey: authorize-payment
    actors: [shopper, checkout-service]
    stages:
      - id: reserve-and-price
        title: Reserve SKU stock and lock order total
        goal: Ensure requested SKU quantity is atomically reserved before charging.
        mode: automated
        steps:
          - id: lock-sku
            action: Submit checkout request for SKU-BOOK-01 with quantity 2
            expect: Stock reservation succeeds and available stock drops by 2
      - id: authorize-and-confirm
        title: Authorize payment and confirm order
        goal: Confirm payment authorization commits order state idempotently.
        page: checkout
        mode: ui
        steps:
          - id: charge-card
            action: Submit valid payment token in checkout form
            expect: Payment authorizes exact total and order transitions to CONFIRMED
    verifiers:
      - suiteKey: browser
        testId: e2e/checkout.spec.ts::Checkout flow > completes stock reservation and payment authorization
        required: true
        stageId: authorize-and-confirm
        stepId: charge-card

  - id: uc-checkout-02-notify-receipt
    title: Confirmed order dispatches customer receipt notification
    domainKey: notification
    relatedDomainKeys: [order]
    flowRefs:
      - flowKey: checkout-fulfillment
        stepKey: notify-customer
    actors: [shopper, notification-worker]
    steps:
      - title: Emit receipt after order confirmation
        Given: Order ORD-1001 is confirmed with a valid customer email
        When: Notification worker consumes OrderConfirmedEvent
        Then: Exactly one confirmation receipt containing order ID and total is dispatched

  - id: uc-inventory-01-stock-audit
    title: Inventory reconciliation audit confirms zero oversell
    domainKey: inventory
    flowRefs:
      - flowKey: checkout-fulfillment
        stepKey: reserve-stock
    actors: [inventory-auditor]
    steps:
      - Collect active stock reservations and committed order lines
      - Verify no SKU has negative available stock or unlinked reservation holds
```

### 4.3 Multi-Check Aggregation (`verifiers[]`)

A business use case can be verified by multiple checks across multiple suites (declared under `suites[].verifiers`, `cases[].verifiers`, or Playwright `caseId` annotations):

- **`matchType`**: `exact` (default), `prefix`, or `glob` (`*`, `?`).
- **Step attribution**: Provide `stageId` and `stepId` together to record verifier results into `stepOutcomes`.
- **Strict pass rules (missing or skipped required checks never pass)**:
  - Any `required: true` (default) verifier with `error` or ambiguous duplicate match → case `error`.
  - Any `required: true` verifier with `failed` or **missing** execution → case `failed` (adds `missing-required-verifier` diagnostic and violation).
  - Any `required: true` verifier with `skipped` → case `skipped` (adds `required-verifier-skipped` violation; run cannot be `passed`).
  - A case is `passed` only when all required verifiers executed and passed.
  - Partial runs (`--case <id>`) explicitly record scope limits in `scope.limits` and count missing selected cases under `counts.missing`.

---

## 5. Business Blueprint, Domains & Cross-Domain Flows

In Tier 2 / Tier 3, projects define domains and cross-domain flows in a versioned `blueprint.yaml` (`version: 2` or `1`, `topology: layered` or `pipeline`):

```yaml
version: 2
topology: layered
sourceId: order-commerce
repository: https://git.example.com/commerce/order-commerce
sourcePath: blueprint.yaml
title: Order Commerce Platform Blueprint
summary: Independent e-commerce platform covering order, inventory, payment, and notification.
layers:
  - key: core-commerce
    title: Core Commerce
    placement: band
    summary: Core transaction domains.
  - key: supporting
    title: Supporting Services
    placement: band
    summary: Asynchronous customer messaging services.
domains:
  - key: order
    title: Order Management
    group: core-commerce
    summary: Orchestrates cart checkout and order state transitions.
    status: stable
    boundaries:
      in: [Create orders and coordinate reservation and payment capture]
      out: [Does not manage warehouse bins or debit payment instruments directly]
    owners: [order-team]
    modules: [services/order]
    docs:
      - title: Order Domain Spec
        url: https://git.example.com/commerce/order-commerce/blob/main/docs/order.md
        kind: architecture
  - key: inventory
    title: Inventory & Stock
    group: core-commerce
    summary: Tracks SKU availability and atomic stock reservations.
    boundaries:
      in: [Reserve, release, and reconcile SKU stock]
      out: [Does not compute promotional pricing]
    owners: [inventory-team]
    modules: [services/inventory]
    docs: []
  - key: payment
    title: Payment Gateway
    group: core-commerce
    summary: Handles card authorization and idempotent capture.
    boundaries:
      in: [Authorize and capture payments with idempotency keys]
      out: [Does not manage shopping carts]
    owners: [payment-team]
    modules: [services/payment]
    docs: []
  - key: notification
    title: Customer Notification
    group: supporting
    summary: Sends transactional order confirmation receipts.
    boundaries:
      in: [Dispatch order confirmation notifications asynchronously]
      out: [Does not mutate order or payment records]
    owners: [messaging-team]
    modules: [services/notification]
    docs: []
flows:
  - key: checkout-fulfillment
    title: Checkout & Fulfillment Flow
    steps:
      - key: reserve-stock
        title: Reserve Stock
        domainKeys: [inventory, order]
      - key: authorize-payment
        title: Authorize Payment
        domainKeys: [payment, order]
      - key: confirm-order
        title: Confirm Order
        domainKeys: [order]
      - key: notify-customer
        title: Notify Customer
        domainKeys: [notification, order]
relations:
  - from: order
    to: inventory
    kind: depends
    label: StockReservationContract
```

### Strict Validation Rules & No UI Editing

Both `teams-quality validate` / `catalog` locally and `project-testing-server` on `quality.catalog.publish` enforce:

1. **Active blueprint required**: Declaring `domainKey`, `relatedDomainKeys`, or `flowRefs` without an active project blueprint fails with `missing-blueprint`.
2. **Valid domains**: `domainKey` and every entry in `relatedDomainKeys` must exist in `blueprint.domains` (`unknown-domain` / `unknown-related-domain`); `relatedDomainKeys` cannot repeat `domainKey`.
3. **Valid flow steps**: Every `{ flowKey, stepKey }` in `flowRefs` must exist in `blueprint.flows` (`unknown-flow` / `unknown-flow-step`).
4. **Domain lineage intersection**: When both the case's domains (`domainKey` + `relatedDomainKeys`, including parent/child domain lineage) and the referenced flow step's `domainKeys` are non-empty, they must intersect (`flow-step-domain-mismatch`).
5. **Code as single source of truth (no UI editing)**: Blueprints, quality catalogs, and quality maps are immutable snapshots published from versioned repository files. Teams renders them read-only in the UI and does not allow ad-hoc UI editing of structural blueprint/catalog definitions, preventing drift from Git.

---

## 6. Catalog Protocol & Run Protocol (`schemaVersion: 2`)

### 6.1 Catalog Protocol (`CatalogInput`)

```json
{
  "schemaVersion": 2,
  "sourceId": "order-commerce",
  "repository": "https://git.example.com/commerce/order-commerce",
  "revision": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  "capabilities": [
    {
      "key": "backend",
      "title": "Backend Checkout Unit & Integration Suite",
      "method": "integration",
      "owners": ["order-team"],
      "scope": "Backend checkout integration verification",
      "conditions": [],
      "limits": [],
      "assets": ["tests/test_checkout.py"],
      "entry": { "command": "pytest --junitxml=reports/junit-backend.xml" },
      "maintenance": [],
      "useCases": []
    }
  ],
  "provenance": {
    "sources": [
      {
        "repository": "https://git.example.com/commerce/order-commerce",
        "revision": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        "role": "primary"
      }
    ],
    "blueprintRevision": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    "inputDigest": "..."
  }
}
```

- **Content-addressed immutability**: `catalogId = sha256(canonical(catalog))`. Publishing different content under an existing `(sourceId, revision)` returns `409 revision-conflict`.
- **1 MiB active directory budget**: The combined byte size of all active source catalogs plus the active `QualityMapInput` in a project must not exceed **1 MiB** (`413 directory-too-large`). Keep detailed unit-test inventories in the source repository or CI reports rather than expanding thousands of low-level tests into `useCases`.

### 6.2 Run Protocol (`RunInput`)

```json
{
  "schemaVersion": 2,
  "sourceId": "order-commerce",
  "catalogId": "<64-char-sha256>",
  "testRevision": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  "external": { "runId": "pipeline-20261230-42", "jobId": "backend", "attempt": 1 },
  "target": {
    "kind": "source",
    "identity": "git:order-commerce@a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    "label": "order-commerce@a1b2c3d4e5f6",
    "repository": "https://git.example.com/commerce/order-commerce",
    "revision": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
  },
  "profile": "ci-business",
  "environment": { "name": "staging-ci", "dimensions": { "os": "linux", "region": "cn" } },
  "scope": {
    "capabilityKeys": ["backend"],
    "selectors": ["suite:backend", "case:uc-checkout-01-reserve-and-pay"],
    "limits": []
  },
  "outcome": "passed",
  "summary": "Suite backend passed: 1 business case(s) (passed 1, failed 0, error 0, skipped 0, missing 0).",
  "report": {
    "title": "backend test report",
    "url": "https://ci.example.com/commerce/order-commerce/builds/202"
  },
  "counts": {
    "unit": "case",
    "total": 1,
    "passed": 1,
    "failed": 0,
    "error": 0,
    "skipped": 0,
    "missing": 0
  },
  "caseOutcomes": [
    {
      "caseId": "uc-checkout-01-reserve-and-pay",
      "status": "passed",
      "title": "Customer reserves stock and authorizes payment for checkout",
      "durationMs": 312
    }
  ],
  "startedAt": "2026-12-30T00:10:00.000Z",
  "finishedAt": "2026-12-30T00:10:05.000Z"
}
```

Key invariants and identity rules:

- **Target identity (`target.kind`)**:
  - `source`: requires `repository` and `revision`; defaults to `identity: "git:<sourceId>@<revision>"`.
  - `artifact`: requires a 64-char lowercase hex `--artifact-digest` (`artifactDigest`); defaults to `identity: "artifact:<sourceId>@<digest12>"`.
  - `deployment`: identifies a deployed environment or release via `--target-identity` / `--target-label`, with optional `repository` / `revision`.
- **`counts` & `outcome` consistency**: `passed + failed + error + skipped + missing === total`. When `outcome === "passed"`, `total > 0`, `failed + error + skipped + missing === 0`, and every entry in `caseOutcomes` must have `status === "passed"`.
- **Idempotency (`external` & `operationId`)**:
  - Run identity is `runId = sha256(canonical({ sourceId, external: { runId, jobId, attempt } }))`. Re-importing identical content for the same `(sourceId, external)` succeeds idempotently; submitting different content under the same tuple returns `409 revision-conflict`.
  - Every write request uses a deterministic `operationId = "quality:" + sha256(canonical(payload))` (sent both in the payload and as the `x-icode-operation-id` HTTP header), deduplicated per `(projectId, actorId, operationId)`.

---

## 7. Practical Adapter Examples & Custom Adapters

### 7.1 JUnit XML (Java Maven Surefire / Gradle & Python pytest)

The built-in `junit` adapter parses `<testsuite>` / `<testsuites>` XML, normalizes each `<testcase>` to `testId = "<classname>::<name>"` (with `<classname>.<name>` as an alternate match key), handles `<failure>`, `<error>`, `<skipped>`, `<flakyFailure>` / `<flakyError>`, and `<rerunFailure>` / `<rerunError>`, blocks XML DTD `<!ENTITY` declarations (XXE protection), and redacts local paths.

**Java (Maven Surefire / Gradle)**:

```sh
# Maven Surefire writes target/surefire-reports/TEST-*.xml
mvn test

# Or Gradle writes build/test-results/test/TEST-*.xml
./gradlew test

teams-quality report \
  --root . \
  --source order-java \
  --suite backend-java \
  --format junit \
  --input "target/surefire-reports/TEST-*.xml" \
  --run-id "$CI_PIPELINE_ID" \
  --output build/java-bundle.json
```

Map Java test methods to business scenarios in `teams-quality.yaml`:

```yaml
suites:
  - key: backend-java
    title: Java Checkout Service Tests
    method: integration
    format: junit
    domainKey: order
    reports:
      - target/surefire-reports/TEST-*.xml
    verifiers:
      - caseId: uc-checkout-01-reserve-and-pay
        required: true
        match: com.example.order.CheckoutServiceTest::shouldReserveAndAuthorize
```

**Python (pytest)**:

```sh
pytest --junitxml=reports/junit-backend.xml

teams-quality report \
  --root . \
  --config teams-quality.yaml \
  --suite backend \
  --catalog build/catalog.json \
  --output build/python-bundle.json
```

### 7.2 Playwright JSON

The built-in `playwright` adapter normalizes relative spec paths into `testId = "<rel-file>::<describe chain> > <spec title>"` (appending `[<projectName>]` when multiple Playwright projects run the same spec), automatically binds `{ type: 'caseId', description: '<caseId>' }` annotations, preserves flaky retry details, and maps `timedOut` / `interrupted` to `error`.

```ts
import { test, expect } from '@playwright/test'

test('completes stock reservation and payment authorization', {
  annotation: { type: 'caseId', description: 'uc-checkout-01-reserve-and-pay' },
}, async ({ page }) => {
  await page.goto('/checkout')
  await expect(page.getByTestId('order-status')).toHaveText('CONFIRMED')
})
```

```sh
PLAYWRIGHT_JSON_OUTPUT_NAME=reports/playwright-results.json \
  npx playwright test --reporter=json

teams-quality report \
  --root . \
  --config teams-quality.yaml \
  --suite browser \
  --catalog build/catalog.json \
  --output build/browser-bundle.json
```

### 7.3 Standard JSON (`standard`)

When an upstream pipeline already emits `RunInput` or `TestingBundle` (`schemaVersion: 2`) JSON—including optional `prImpacts`, `readiness` / `readinessList`, or `releases`—pass `--format standard` (merges multiple files automatically):

```sh
teams-quality report \
  --root . \
  --source order-commerce \
  --format standard \
  --input reports/native-run.json \
  --output build/standard-bundle.json
```

### 7.4 Custom Adapters (`QualityReportAdapter`)

For proprietary or domain-specific reports (audit logs, latency benchmarks, static scanners), implement `QualityReportAdapter` without modifying `@icode-teams/quality-cli`:

```ts
export interface QualityReportAdapter {
  readonly format: string
  readonly capabilities: {
    readonly supportsCatalog?: boolean
    readonly supportsReport: boolean
    readonly supportsParameterizedTests?: boolean
    readonly supportsRetries?: boolean
  }
  parseReport(input: {
    readonly rootDir: string
    readonly suiteKey: string
    readonly sourceId: string
    readonly reportPaths: readonly string[]
  }): Promise<{
    readonly format: string
    readonly records?: NormalizedTestRecord[]
    readonly directRun?: RunInput
    readonly directBundle?: TestingBundle
    readonly startedAt?: string
    readonly finishedAt?: string
    readonly durationMs?: number
    readonly summary?: string
    readonly diagnostics: AdapterDiagnostic[]
  }>
  discoverCatalog?(input: AdapterCatalogInput): Promise<QualityCapability[]>
}
```

**Option A: Workspace-local adapter module (`suites[].adapter` or `--adapter`)**

Create `adapters/inventory-audit-adapter.mjs` inside the project root (export `export const adapter = ...` or `export default ...`):

```js
import { readFile } from 'node:fs/promises'

export const adapter = {
  format: 'inventory-audit',
  capabilities: {
    supportsReport: true,
    supportsParameterizedTests: false,
    supportsRetries: false,
  },
  async parseReport(input) {
    const records = []
    for (const filePath of input.reportPaths) {
      const payload = JSON.parse(await readFile(filePath, 'utf8'))
      for (const check of payload.checks) {
        records.push({
          testId: `inventory-audit::${check.id}`,
          name: check.title,
          suiteName: 'inventory-audit',
          status: check.passed ? 'passed' : 'failed',
          durationMs: check.durationMs,
          ...(Array.isArray(check.metrics) ? { dfxMetrics: check.metrics } : {}),
        })
      }
    }
    return { format: 'inventory-audit', records, diagnostics: [] }
  },
}

export default adapter
```

Reference it in `teams-quality.yaml` (`adapter: adapters/inventory-audit-adapter.mjs`) or via CLI:

```sh
teams-quality report \
  --root . \
  --config teams-quality.yaml \
  --suite inventory-audit \
  --adapter adapters/inventory-audit-adapter.mjs \
  --output build/audit-bundle.json
```

> **Workspace confinement**: `suites[].adapter` and `--adapter` must be project-relative paths inside `--root`. Path traversal (`..`), absolute paths, and symlink escapes are rejected, and `adapter.format` must match the suite's declared `format`.

**Option B: Programmatic registration (Node.js library usage)**

Register custom adapters on a `QualityAdapterRegistry` created by `createDefaultAdapterRegistry()` and pass `registry` into `validateProject`, `syncProject`, or `generateReport`:

```ts
import {
  createDefaultAdapterRegistry,
  generateReport,
  validateProject,
} from '@icode-teams/quality-cli'
import { adapter as inventoryAuditAdapter } from './adapters/inventory-audit-adapter.mjs'

const registry = createDefaultAdapterRegistry()
registry.register(inventoryAuditAdapter)

await validateProject({ rootDir: process.cwd(), registry })
await generateReport({
  rootDir: process.cwd(),
  suiteKey: 'inventory-audit',
  registry,
  outputPath: 'build/audit-bundle.json',
})
```

---

## 8. Platform-Agnostic CI Auto-Sync, Offline Retry & History Tracking

### 8.1 Platform-Agnostic CI Script (`validate` → `catalog`/`sync` → `report` → `submit`)

This Bash script works across GitLab CI, Jenkins, Buildkite, GitHub Actions, or any Linux/macOS runner:

```bash
#!/usr/bin/env bash
set -euo pipefail

CLI="${TEAMS_QUALITY_CLI:-teams-quality}"
CONFIG="${TEAMS_QUALITY_CONFIG:-teams-quality.yaml}"
OUT_DIR="${QUALITY_OUT_DIR:-./build/quality}"
RUN_ID="${CI_PIPELINE_ID:-${BUILD_NUMBER:-local-$(date -u +%Y%m%dT%H%M%SZ)}}"
COMMIT_SHA="${CI_COMMIT_SHA:-$(git rev-parse HEAD)}"
mkdir -p "$OUT_DIR"

# 1. Read-only validation of config, blueprint, declarations, and references (never executes tests)
"$CLI" validate --root . --config "$CONFIG" --revision "$COMMIT_SHA"

# 2. Generate canonical CatalogInput (optionally sync blueprint + catalog + map to Teams)
"$CLI" catalog --root . --config "$CONFIG" --revision "$COMMIT_SHA" --output "$OUT_DIR/catalog.json"

if [ "${SYNC_BLUEPRINT_AND_CATALOG:-false}" = "true" ] && [ -n "${TEAMS_PROJECT_ID:-}" ]; then
  # Requires quality:report (plus blueprint:write for blueprints and quality:admin for maps, or pass --no-map)
  "$CLI" sync \
    --root . \
    --config "$CONFIG" \
    --revision "$COMMIT_SHA" \
    --project "$TEAMS_PROJECT_ID" \
    --service-url "$TEAMS_SERVICE_URL" \
    --retry-file "$OUT_DIR/sync-retry-bundle.json"
fi

# 3. Execute your project's native tests
pytest --junitxml=reports/junit-backend.xml
PLAYWRIGHT_JSON_OUTPUT_NAME=reports/playwright-results.json \
  npx playwright test --reporter=json

# 4. Aggregate into a standard TestingBundle JSON (supports source / artifact / deployment targets)
"$CLI" report \
  --root . \
  --config "$CONFIG" \
  --catalog "$OUT_DIR/catalog.json" \
  --include-catalog \
  --run-id "$RUN_ID" \
  --revision "$COMMIT_SHA" \
  --target-kind source \
  --env-dim os=linux \
  --output "$OUT_DIR/report-bundle.json"

# 5. Idempotent upload with atomic offline retry bundle persistence
if [ -n "${TEAMS_PROJECT_ID:-}" ]; then
  "$CLI" submit \
    --bundle "$OUT_DIR/report-bundle.json" \
    --project "$TEAMS_PROJECT_ID" \
    --service-url "$TEAMS_SERVICE_URL" \
    --retry-file "$OUT_DIR/retry-bundle.json" \
    --activate
fi
```

### 8.2 Transient Retries & Offline Retry Persistence

- **Bounded transient retries**: In HTTP Token mode, `502`, `503`, `504`, and transient network errors (`ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`, `ECONNREFUSED`, etc.) are automatically retried 3 times with **2s → 5s → 15s** backoff while preserving the same `x-icode-operation-id`.
- **Offline retry persistence**: Passing `--retry-file <path>` atomically persists (flush + rename, mode `0600`) the complete validated `TestingBundle` before any network call. If upload still fails during an outage, archive the retry bundle artifact and replay it safely once connectivity returns:

```sh
teams-quality submit \
  --bundle ./build/quality/retry-bundle.json \
  --project "$TEAMS_PROJECT_ID" \
  --service-url "$TEAMS_SERVICE_URL" \
  --activate
```

Because `external` and deterministic `operationId` remain unchanged, replays never create duplicate runs.

### 8.3 Historical Result Retention & Target Version Tracking

Teams stores every imported run immutably with full `caseOutcomes` and `target` metadata—newer runs never overwrite historical outcomes. Query latest results and historical trends per commit, build artifact (`artifact:<sourceId>@<sha256>`), or deployment target:

- **`quality.case.latest`**: Returns the latest execution summary per business case, optionally filtered by `sourceId`, `caseIds`, exact `targetIdentity`, or substring `targetQuery`.
- **`quality.case.history`**: Returns the full reverse-chronological execution history for a `(sourceId, caseId)` pair across commits, artifacts, and deployments.

```sh
# Query latest case outcomes for an immutable artifact target
icode-teams business quality case latest \
  --project "$TEAMS_PROJECT_ID" \
  --source order-commerce \
  --target "artifact:order-commerce@9f86d081884c" \
  --json

# Inspect historical execution timeline for a business use case across versions
icode-teams business quality case history \
  --project "$TEAMS_PROJECT_ID" \
  --source order-commerce \
  --case uc-checkout-01-reserve-and-pay \
  --limit 50 \
  --json
```

Node.js automation scripts can call `queryCaseLatest(...)` and `queryCaseHistory(...)` exported from `@icode-teams/quality-cli` using the same HTTP Token or `--client` transport.

---

## 9. Common Error Diagnostics

| Status / Diagnostic | Typical Message | Root Cause | Resolution |
| --- | --- | --- | --- |
| `401` (`permission-denied`) | `Business identity required` / invalid `ict_` token | Missing `TEAMS_API_TOKEN`, token does not start with `ict_`, or token expired/revoked. | Verify secret env var name (`TEAMS_API_TOKEN` or `--token-env`); reissue a valid token if expired or revoked. |
| `403` (`permission-denied`) | `Caller is not an authorized source reporter` / `Project manager required` / scope denied | Caller is not a project member, token is bound to a different `projectId`, token lacks `quality:report`/`quality:admin`/`blueprint:write`, or creator subject is missing from `source.reportingSubjects`. | Verify token `projectId` and `scopes`; have a project manager add the subject to `reportingSubjects` via `quality.source.put`; pass `--no-map` to `sync` if you only have `quality:report`. |
| `404` (`not-found`) | `Quality source "<id>" is not registered in project` | Target `sourceId` has not been registered in the project, or a referenced `catalogId`/`mapId`/`runId` does not exist. | Register the source via `quality.source.put` and ensure `teams-quality.yaml` uses the exact `sourceId`. |
| `409` (`revision-conflict` / `operation-conflict`) | `Source revision changed` / `Immutable record identity has different content` / `Source revision has different definition content` / `Operation identity has different content` | Concurrent update changed `expectedRevision`/`expectedBlueprintId`/`expectedMapId`, different catalog content was published for an existing `(sourceId, revision)`, or an `external` tuple / `operationId` was reused with modified content. | Re-run `sync` to refresh revisions on concurrent updates; bump Git revision when catalog content changes; increment `--attempt` when retrying a run with modified content. |
| `400` (`invalid-input`) | `unknown-domain` / `unknown-related-domain` / `unknown-flow` / `unknown-flow-step` / `flow-step-domain-mismatch` / `missing-blueprint` | Use-case declaration references an unknown domain or flow step, case domain lineage does not intersect the flow step's `domainKeys`, or the project has no active blueprint yet. | Run `teams-quality validate` to inspect `caseId:ref`; publish the blueprint before the catalog (`teams-quality sync` enforces blueprint → catalog → map order). |
| `400` / local validation failure | `Duplicate caseId` / `must declare exactly one of steps or stages` / `must not contain secret or credential field` / `passing summary has incomplete counts` | Same `caseId` declared in multiple files; case specifies both or neither of `steps`/`stages`; forbidden secret key or `ict_`/`Bearer` string found in config/bundle; `outcome: passed` combined with failed/skipped/missing counts. | Enforce one authoritative file per `caseId`; remove secrets from configs and reports; ensure `counts` and `outcome` invariants hold. |
| `413` (`directory-too-large`) | `Active quality directory exceeds 1 MiB` / `quality input exceeds 2 MiB` | Combined active project catalogs + active map exceed 1 MiB, or a single command payload exceeds 2 MiB (host limit 3 MiB). | Keep only business capabilities and business/DFX scenarios in `CatalogInput.capabilities[].useCases`; keep raw unit-test inventories in source reports; split oversized batches. |
| Adapter / verifier diagnostics | `ambiguous-verifier-match` / `missing-required-verifier` / `unmatched-test-record` / `duplicate-test-id` / `invalid-adapter-path` | Multiple tests matched an `exact` verifier rule; a required verifier did not run; report contains unmapped tests; custom adapter escapes `--root` or declares a mismatched `format`. | Disambiguate parameterized test names; investigate skipped/missing required tests; ensure `adapter` stays inside `--root` and matches `suite.format`. |
| Transport conflict | `Submission modes are mutually exclusive` | Both `--client` and `--service-url`/`--token-env`/`TEAMS_SERVICE_URL` are present. | Choose one mode: use `TEAMS_SERVICE_URL` + `TEAMS_API_TOKEN` in CI, or `unset TEAMS_SERVICE_URL` before passing `--client <abs-path>` locally. |
| `502` / `503` / `504` / timeout | Failed after `transient HTTP 503, retry 1/3...` | Service restart, gateway blip, or network interruption exceeded 3 automatic backoff retries (2s / 5s / 15s). | Archive the `--retry-file` bundle and replay `teams-quality submit --bundle <retry-file>` once the service is reachable again. |
