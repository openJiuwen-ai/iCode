# 外部项目通用质量接入指南

本指南说明任意外部项目如何通过独立工具 `@icode-teams/quality-cli` 将现有测试报告、业务用例清单与业务蓝图接入 iCode Teams 的质量交付能力，涵盖渐进式接入分级、权限与凭据配置、声明与蓝图校验规则、标准协议、多框架适配、平台无关 CI 接入与常见错误排查。

---

## 1. 三层职责边界

通用质量接入严格分为三层，避免项目代码与 Teams 内部实现耦合：

| 层级 | 载体 | 职责边界 |
| --- | --- | --- |
| **1. 项目工程仓** | 待接入项目的代码仓库与 CI 流水线 | 维护业务源码、既有测试框架（Java Maven/Gradle、Python pytest、Playwright、自定义脚本等）、版本化接入配置（`teams-quality.yaml`）、可选业务蓝图（`blueprint.yaml`）、业务用例/DFX 声明文件与自定义适配器；在项目自身环境执行测试并产出原始报告。 |
| **2. 独立接入工具** | `@icode-teams/quality-cli`（命令行入口 `teams-quality`） | 零外部运行时依赖的 Node.js 22+ 独立 CLI 与库。负责读取配置、只读校验蓝图/声明/引用关系（`validate` 与 `catalog` 阶段绝不执行测试或任意脚本）、生成标准 `CatalogInput` 与 `QualityMapInput`、通过内置或工作区内自定义适配器将测试报告转换为标准 `TestingBundle`、执行多校验器聚合、携带确定性 `x-icode-operation-id` 幂等上报，以及处理瞬时重试与离线补报落盘。 |
| **3. Teams 蓝图与质量交付插件** | `project-blueprint` / `project-testing`（服务端 `project-blueprint-server` / `project-testing-server`） | 负责项目成员与 RBAC 鉴权、Scoped API Token 权限校验、质量来源（`reportingSubjects`）治理、1 MiB 活跃目录预算看护、目录与蓝图引用的服务端强校验、不可变快照持久化、幂等操作回执，以及跨版本/跨目标的用例最新态与历史追踪查询。 |

> **平台 SDK 边界**：[`@icode-teams/plugin-sdk`](../../../framework/sdk/README.md) 仅承载宿主、UI 与基础层公开平台契约，不耦合业务质量交付协议（`CatalogInput`、`RunInput`、`TestingBundle`、报告适配器等）。外部项目接入质量数据只需安装或调用 `@icode-teams/quality-cli`，无需引入 `@icode-teams/plugin-sdk`，也无需克隆或依赖任何私有扩展仓。

---

## 2. 三级渐进式接入与最小流程

项目不必一次性完成所有治理，可以按成熟度分三级平滑演进：

| 接入级别 | 需准备的材料 | 上报内容与平台视图 |
| --- | --- | --- |
| **Tier 1：基础接入** | 仅 `teams-quality.yaml`（声明 `sourceId` 与 `suites[]`） | 直接采集现有 JUnit XML、Playwright JSON 等原始报告。**不伪造业务场景**，如实上报测试级统计（`counts.unit: "check"`）与测试级 `caseOutcomes`（超 1,000 条时优先保留失败/错误项，`counts` 反映全量测试）。 |
| **Tier 2：业务接入** | 在 Tier 1 基础上增加 `blueprint.yaml` 与 `declarations[]` 业务用例声明，并配置 `verifiers[]` 或测试注解映射 | 同步业务蓝图、业务用例目录与质量地图；将多框架单测/集成/UI 测试结果聚合到稳定的业务用例 `caseId`（`counts.unit: "case"`），呈现按业务域和跨域流程归类的质量覆盖。 |
| **Tier 3：深度接入** | 在 Tier 2 基础上补充 DFX 声明（`kind: dfx`、测量方式 `measurement`、量化预算 `budgets[]`）、自定义指标适配器，以及可选的标准交付记录（`prImpacts` / `readiness` / `releases`） | 在功能覆盖之外持续追踪延迟、零超卖等非功能指标（`dfxMetrics` / `violations` / `artifacts`）与发版就绪度、交付阶段追踪。 |

### 最小接入前提（无需额外绑定）

- **无需克隆私有扩展仓**：`@icode-teams/quality-cli` 是独立工具包，不依赖 Teams 源码仓。
- **不绑定 GitHub Actions**：所有命令为纯 CLI，适用于 GitLab CI、Jenkins、Buildkite、自建 Runner 或本地 Shell。
- **不要求 CI 运行 Docker 或 PostgreSQL**：测试执行完全沿用项目原有基础设施。
- **无需重写既有测试为 E2E YAML**：保留现有 Java/Python/JS 测试代码，仅通过声明与 `verifiers[]` 建立映射。

### 最小接入流程

1. 项目管理员在 Teams 中登记质量来源（`sourceId` 与 `reportingSubjects`）并签发项目级 Scoped API Token（`ict_...`）。
2. 在项目根目录新增 `teams-quality.yaml`。
3. 本地运行 `teams-quality validate` 验证配置，运行项目原有测试生成报告。
4. 运行 `teams-quality report` 转换为标准 `TestingBundle` JSON，通过 `teams-quality submit`（或先 `teams-quality sync` 同步蓝图/目录）上传至 Teams。

---

## 3. 质量来源登记、RBAC 权限与认证模式

### 3.1 质量来源登记与 RBAC

在向某个项目的 `sourceId` 发布目录或导入运行记录前，**项目管理员**（具备 `project.manage` 能力）必须先登记质量来源（`quality.source.put`）：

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

关键规则：

- 每个项目最多登记 32 个质量来源；`provider`、`namespace`、`externalProject` 创建后不可变；更新时须携带当前 `expectedRevision`。
- `reportingSubjects` 必须为非空数组（最多 32 项），且每个主体都必须是当前项目的有效成员。
- **服务端 RBAC 强制规则**：
  - 所有质量读取和写入均要求调用方为目标项目成员。
  - `quality.source.put`、`quality.map.publish` 与 `project.blueprint.publish` 要求项目管理员权限（`project.manage`）。
  - `quality.catalog.publish`、`quality.run.import`、`quality.pr-impact.import`、`quality.readiness.publish`、`quality.release.publish` 及证据上传解析要求调用方同时具备项目贡献权限（`contribute`）且位于对应来源的 `reportingSubjects` 列表中。

### 3.2 Scoped API Token（CI 推荐）

项目管理员通过客户端 CLI 或项目设置创建绑定单个项目的 Scoped API Token（明文以 `ict_` 开头，仅在创建时返回一次）：

```sh
icode-teams business projects token create \
  --project "$TEAMS_PROJECT_ID" \
  --name "Order Commerce CI Quality" \
  --scope quality:report \
  --scope blueprint:write \
  --expires-in-days 90
```

可用 Scope 与最小权限对照：

| Scope | 覆盖能力 | 典型场景 |
| --- | --- | --- |
| `quality:read` | 读取来源、目录、地图、运行、用例最新态/历史、概览、PR 影响、就绪度、发布记录与证据下载解析 | 只读看板、巡检脚本 |
| `quality:report` | 包含 `quality:read`，并允许 `quality.catalog.publish`、`quality.run.import`、`quality.pr-impact.import`、`quality.readiness.publish`、`quality.release.publish` 与证据上传解析 | CI 日常同步目录与上报测试结果（最常用） |
| `quality:admin` | 包含 `quality:report`，并允许 `quality.source.put` 与 `quality.map.publish` | 需要通过 `teams-quality sync` 自动发布 `QualityMapInput` 或维护来源配置 |
| `blueprint:write` | 允许 `project.blueprint.get` 与 `project.blueprint.publish` | 需要通过 `teams-quality sync` 或 `submit --blueprint` 同步业务蓝图 |

> Token 继承创建者的主体身份与项目角色：执行 `quality.catalog.publish` / `quality.run.import` 时，Token 创建者须位于 `source.reportingSubjects`；执行 `quality.map.publish` / `project.blueprint.publish` 时，Token 创建者须具备 `project.manage` 能力。

环境变量与参数：

- `TEAMS_SERVICE_URL`（或 `--service-url <origin>`）：Teams 服务 Origin。只接受 `https://...` 或本机回环 `http://127.0.0.1:<port>` / `http://localhost:<port>` / `http://[::1]:<port>`，禁止包含路径、查询参数、锚点或内嵌凭据。
- `TEAMS_API_TOKEN`（或通过 `--token-env <ENV_NAME>` 指定自定义环境变量名）：存放 `ict_` 前缀的 Scoped API Token。严禁将 Token 写入配置文件或作为命令行参数值传递。

### 3.3 本地客户端模式（`--client`）与互斥约束

本机已登录 Teams 客户端的开发者可通过 `--client <绝对路径>` 复用到本地客户端 CLI 执行同步或上报（例如 `--client /usr/local/bin/icode-teams`）：

- `--client` 必须传入可执行文件的**绝对路径**。
- **传输模式严格互斥**：`--client` 与 `--service-url`、`--token-env` 或环境变量 `TEAMS_SERVICE_URL` 不能同时出现；若同时配置，CLI 会立即拒绝执行，避免凭据来源歧义。

---

## 4. 版本化配置与业务用例声明规则

### 4.1 `teams-quality.yaml`（`version: 1`）

`teams-quality` 默认在 `--root`（默认当前目录）按以下顺序自动发现配置文件，也可通过 `--config <path>` 显式指定：

`teams-quality.yaml` → `teams-quality.yml` → `teams-quality.json` → `.agents/teams/quality.yaml` → `.agents/teams/quality.yml` → `.agents/teams/quality.json`

完整字段示例：

```yaml
version: 1
sourceId: order-commerce
repository: https://git.example.com/commerce/order-commerce
blueprint: blueprint.yaml
declarations:
  - quality-cases/checkout-scenarios.yaml
  - quality-cases/checkout-dfx.yaml
# 可选：直接并入已生成的标准 CatalogInput JSON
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

关键约束：

- `version` 必须为 `1`；`sourceId`、`suites[].key`、`caseId` 等标识符须满足 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`。
- `suites[].method` 仅允许 `unit`、`integration`、`ui`、`e2e`、`performance`、`static`。
- `defaults.targetKind` 仅允许 `source`、`artifact`、`deployment`。
- **路径隔离**：配置中的所有相对路径（`blueprint`、`map`、`declarations`、`standardCatalogs`、`suites[].reports`、`suites[].assets`、`suites[].adapter`）不得包含 `..`、反斜杠或绝对路径，且解析符号链接后必须留在项目根目录内。
- **凭据扫描**：配置文件、蓝图、用例声明、标准目录与输出包均会递归扫描，出现 `token` / `apiToken` / `secret` / `password` / `authorization` / `apiKey` / `privateKey` / `credential` / `cookie` 等敏感字段名，或包含 `ict_...`、`Bearer ...`、URL 内嵌账密、`-----BEGIN ... PRIVATE KEY-----` 内容时立即报错拒绝。

### 4.2 业务用例声明规则

`declarations[]` 中的每个 YAML/JSON 文件支持三种根形态：带元数据的 `{ version: 1, capability?: {...}, cases: [...] }`、纯用例数组 `[...]` 或单条用例对象。

1. **稳定 `id`（`caseId`）**：用例 `id` 是跨提交、跨环境的唯一主键，重构测试文件名或方法名时保持 `id` 稳定，以维系历史追踪连续性。
2. **单一权威来源**：同一个 `caseId` 在所有 `declarations[]` 与 `standardCatalogs[]` 中**只能声明一次**；重复声明会在 `validate` 与 `catalog` 阶段直接失败。
3. **步骤声明三选一（`steps` 与 `stages` 互斥，必须二选一）**：
   - **简洁步骤列表**：`steps` 为 1–256 条字符串数组（不可与对象混写）。
   - **Given-When-Then 场景列表**：`steps` 为 1–256 条 `{ title, Given, When, Then }` 对象数组。
   - **结构化 v2 `stages`**：1–16 个阶段（每阶段含 `id`、`title`、`goal`，可选 `page`、`mode: agent|ui|automated`、`skill`、`prompt`、`cli[]`、`teardown`，以及 1–24 个 `steps: [{ id, action, expect, capture? }]`）。CLI 会自动将其投影为里程碑 `steps` 并在 `presentation.stages` 中保留完整结构。
4. **DFX 非功能声明（Tier 3）**：可通过 `kind: dfx`、`dfxDimension`、`maxAgeMinutes`（1–525600）、`tags[]`、`relatedUseCases[]`、`measurement: [{ label, value }]` 与 `budgets[]`（`budget` 支持字符串或 `{ operator: "≤"|"≥"|"="|"<="|">=", value: number }` + `unit`）声明量化指标预算。

用例声明示例（涵盖 v2 `stages`、Given-When-Then 与简洁步骤）：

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

### 4.3 `verifiers[]` 多校验器聚合规则

每个业务用例可关联来自多个测试套件的多个校验器（配置在 `suites[].verifiers`、`cases[].verifiers` 或 Playwright `caseId` 注解中）：

- **匹配方式（`matchType`）**：`exact`（默认）、`prefix`、`glob`（支持 `*`、`?`）。
- **步骤归属**：同时提供 `stageId` 与 `stepId`（二者必须成对出现）时，该校验器结果会自动写入对应 `stepOutcomes`。
- **严格判定规则（缺失或跳过绝不放行）**：
  - 任意 `required: true`（默认）校验器出现 `error` 或歧义重复匹配 → 用例为 `error`。
  - 任意 `required: true` 校验器为 `failed` 或**未执行（missing）** → 用例为 `failed`（同时记录 `missing-required-verifier` 诊断与 violation）。
  - 任意 `required: true` 校验器为 `skipped` → 用例为 `skipped`（记录 `required-verifier-skipped` violation，且整体运行不能为 `passed`）。
  - 仅当所有必需校验器均执行且 `passed` 时，用例才为 `passed`。
  - 若使用 `--case <id>` 执行局部运行，未选中的用例不会被错误标记为通过，并在 `scope.limits` 中显式标注局部运行范围。

---

## 5. 业务蓝图、业务域与跨域流程

在 Tier 2 / Tier 3 中，项目通过版本化的 `blueprint.yaml`（`version: 2` 或 `1`，拓扑 `topology: layered` 或 `pipeline`）声明业务域与跨域流程：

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

### 强校验规则与单一事实源

以下规则由 `teams-quality validate` / `catalog` 在本地检查，同时由 `project-testing-server` 在 `quality.catalog.publish` 时再次强制校验：

1. **必须先有活跃蓝图**：若任意用例声明了 `domainKey`、`relatedDomainKeys` 或 `flowRefs`，项目必须先发布活跃蓝图，否则触发 `missing-blueprint`。
2. **域引用必须存在**：`domainKey` 与 `relatedDomainKeys[]` 中的每个值必须存在于 `blueprint.domains`（否则触发 `unknown-domain` / `unknown-related-domain`），且 `relatedDomainKeys` 不得重复 `domainKey`。
3. **流程引用必须存在**：`flowRefs[]` 中的每项 `{ flowKey, stepKey }` 必须存在于 `blueprint.flows` 及其 `steps`（否则触发 `unknown-flow` / `unknown-flow-step`）。
4. **流程步骤与域谱系必须相交**：当用例声明了域（`domainKey` + `relatedDomainKeys`，含父子域谱系）且对应流程步骤声明了 `domainKeys` 时，两者必须存在交集，否则触发 `flow-step-domain-mismatch`。
5. **禁止 UI 手工编辑结构定义**：蓝图、质量目录与质量地图均以代码仓库版本化文件为唯一事实源，以不可变快照方式发布。Teams 界面只读呈现蓝图与质量覆盖投影，不在界面上提供蓝图或用例目录编辑入口，避免与 Git 历史漂移。

---

## 6. 目录协议与运行协议（`schemaVersion: 2`）

### 6.1 目录协议（`CatalogInput`）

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

- **内容寻址不可变**：`catalogId = sha256(canonical(catalog))`。同一 `(sourceId, revision)` 若发布不同内容的目录，服务端返回 `409 revision-conflict`。
- **1 MiB 活跃目录预算**：项目下所有来源的当前活跃目录加上当前活跃 `QualityMapInput` 的总大小不得超过 **1 MiB**（超限返回 `413 directory-too-large`）。目录仅应收录有治理价值的业务能力与业务用例，不应将上万条底层单测展开写入 `useCases`。

### 6.2 运行协议（`RunInput`）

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

关键不变量与身份规则：

- **`target` 三种被测目标**：
  - `kind: "source"`：面向代码提交，必须提供 `repository` 与 `revision`；默认 `identity` 为 `git:<sourceId>@<revision>`。
  - `kind: "artifact"`：面向不可变构建制品（镜像/安装包/JAR），必须提供 64 位小写 hex 的 `--artifact-digest`（`artifactDigest`）；默认 `identity` 为 `artifact:<sourceId>@<digest前12位>`。
  - `kind: "deployment"`：面向已部署环境或线上版本，通过 `--target-identity` / `--target-label` 标识部署目标，可选携带 `repository` / `revision`。
- **`counts` 与 `outcome` 一致性**：必须满足 `passed + failed + error + skipped + missing === total`；若 `outcome === "passed"`，则 `total > 0`、`failed + error + skipped + missing === 0` 且 `caseOutcomes` 中不得存在非 `passed` 项。
- **幂等键（`external` 与 `operationId`）**：
  - 服务端按 `runId = sha256(canonical({ sourceId, external: { runId, jobId, attempt } }))` 标识一次运行；同一 `(sourceId, external)` 重复提交完全相同的内容会幂等返回既有结果，若内容不同则返回 `409 revision-conflict`。
  - 每次写操作均携带确定性 `operationId = "quality:" + sha256(canonical(payload))`（同时置于请求体与 HTTP 头 `x-icode-operation-id`），按 `(projectId, actorId, operationId)` 去重并防篡改重放。

---

## 7. 多框架实践示例与自定义适配器

### 7.1 JUnit XML（Java Maven Surefire / Gradle 与 Python pytest）

内置 `junit` 适配器解析标准 `<testsuite>` / `<testsuites>` XML，将每条 `<testcase>` 规范化为 `testId = "<classname>::<name>"`（同时支持 `<classname>.<name>` 作为备用匹配键），支持 `<failure>`、`<error>`、`<skipped>`、`<flakyFailure>` / `<flakyError>`、`<rerunFailure>` / `<rerunError>`，拒绝包含 `<!ENTITY` 的 XML（防 XXE），并自动脱敏本机路径。

**Java（Maven Surefire / Gradle）**：

```sh
# Maven Surefire 默认产出 target/surefire-reports/TEST-*.xml
mvn test

# 或 Gradle 默认产出 build/test-results/test/TEST-*.xml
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

在 `teams-quality.yaml` 中将 Java 用例映射到业务场景（如 `com.example.order.CheckoutServiceTest::shouldReserveAndAuthorize`）：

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

**Python（pytest）**：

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

内置 `playwright` 适配器将测试路径规范化为相对路径，生成 `testId = "<相对文件>::<describe 链> > <spec 标题>"`（多浏览器项目时追加 `[<projectName>]`），自动识别 `{ type: 'caseId', description: '<caseId>' }` 注解，保留 flaky 重试信息并将 `timedOut` / `interrupted` 映射为 `error`。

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

### 7.3 标准 JSON（`standard`）

当上游工具或自研压测脚本直接输出符合 `RunInput` 或 `TestingBundle`（`schemaVersion: 2`）格式的 JSON 时，使用 `format: standard` 直接校验并封装（支持合并多个 JSON 文件，也支持携带 `prImpacts`、`readiness` / `readinessList`、`releases`）：

```sh
teams-quality report \
  --root . \
  --source order-commerce \
  --format standard \
  --input reports/native-run.json \
  --output build/standard-bundle.json
```

### 7.4 自定义适配器（`QualityReportAdapter`）

对私有或专有报告格式（如对账审计、性能基准、静态安全扫描），实现 `QualityReportAdapter` 接口即可接入，无需修改 `@icode-teams/quality-cli`：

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

**方式 A：工作区本地模块（推荐，配合 `suites[].adapter` 或 `--adapter`）**

新建项目内模块 `adapters/inventory-audit-adapter.mjs`（导出 `export const adapter = ...` 或 `export default ...`）：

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

在 `teams-quality.yaml` 中声明 `adapter: adapters/inventory-audit-adapter.mjs`，或命令行显式传入：

```sh
teams-quality report \
  --root . \
  --config teams-quality.yaml \
  --suite inventory-audit \
  --adapter adapters/inventory-audit-adapter.mjs \
  --output build/audit-bundle.json
```

> **工作区安全限制**：`suites[].adapter` 与 `--adapter` 只接受位于 `--root` 项目根目录内的相对路径，禁止 `..` 路径穿越、绝对路径或指向根目录外的符号链接；且导出的 `adapter.format` 必须与目标套件的 `format` 完全一致。

**方式 B：编程式注册（Node.js 集成脚本）**

在自定义 Node.js 编排脚本中通过 `createDefaultAdapterRegistry()` 注册适配器并传入 `validateProject` / `syncProject` / `generateReport`：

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

## 8. 平台无关 CI 自动同步、离线补报与历史追踪

### 8.1 平台无关 CI 脚本（`validate` → `catalog`/`sync` → `report` → `submit`）

以下 Bash 脚本可直接运行在 GitLab CI、Jenkins、Buildkite、GitHub Actions 或任意 Linux/macOS 构建节点上：

```bash
#!/usr/bin/env bash
set -euo pipefail

CLI="${TEAMS_QUALITY_CLI:-teams-quality}"
CONFIG="${TEAMS_QUALITY_CONFIG:-teams-quality.yaml}"
OUT_DIR="${QUALITY_OUT_DIR:-./build/quality}"
RUN_ID="${CI_PIPELINE_ID:-${BUILD_NUMBER:-local-$(date -u +%Y%m%dT%H%M%SZ)}}"
COMMIT_SHA="${CI_COMMIT_SHA:-$(git rev-parse HEAD)}"
mkdir -p "$OUT_DIR"

# 1. 只读校验配置、蓝图、用例声明与引用关系（不执行测试）
"$CLI" validate --root . --config "$CONFIG" --revision "$COMMIT_SHA"

# 2. 生成标准 CatalogInput（可选：同步蓝图/目录/地图至 Teams）
"$CLI" catalog --root . --config "$CONFIG" --revision "$COMMIT_SHA" --output "$OUT_DIR/catalog.json"

if [ "${SYNC_BLUEPRINT_AND_CATALOG:-false}" = "true" ] && [ -n "${TEAMS_PROJECT_ID:-}" ]; then
  # 需 Token 含 quality:report（发布蓝图需 blueprint:write，发布质量地图需 quality:admin 或加 --no-map）
  "$CLI" sync \
    --root . \
    --config "$CONFIG" \
    --revision "$COMMIT_SHA" \
    --project "$TEAMS_PROJECT_ID" \
    --service-url "$TEAMS_SERVICE_URL" \
    --retry-file "$OUT_DIR/sync-retry-bundle.json"
fi

# 3. 按项目原有方式执行测试并生成原始报告
pytest --junitxml=reports/junit-backend.xml
PLAYWRIGHT_JSON_OUTPUT_NAME=reports/playwright-results.json \
  npx playwright test --reporter=json

# 4. 聚合并生成标准 TestingBundle JSON（支持 source / artifact / deployment 目标）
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

# 5. 幂等上报，并在上报前原子落盘 --retry-file 以支持断网/故障补报
if [ -n "${TEAMS_PROJECT_ID:-}" ]; then
  "$CLI" submit \
    --bundle "$OUT_DIR/report-bundle.json" \
    --project "$TEAMS_PROJECT_ID" \
    --service-url "$TEAMS_SERVICE_URL" \
    --retry-file "$OUT_DIR/retry-bundle.json" \
    --activate
fi
```

### 8.2 瞬时重试与离线补报持久化

- **自动瞬时重试**：HTTP Token 模式下，遇到 `502`、`503`、`504` 或瞬时传输错误（`ECONNRESET`、`ETIMEDOUT`、`EAI_AGAIN`、`EPIPE`、`ECONNREFUSED` 等）时，CLI 会按 **2s → 5s → 15s** 退避自动重试 3 次，且复用同一 `x-icode-operation-id`。
- **离线补报**：指定 `--retry-file <path>` 后，CLI 会在发起网络请求前以 flush+rename 原子写入完整 `TestingBundle`（权限 `0600`）。若重试仍因服务维护或网络中断失败，只需将 `--retry-file` 作为 CI 产物归档，网络恢复后重新执行：

```sh
teams-quality submit \
  --bundle ./build/quality/retry-bundle.json \
  --project "$TEAMS_PROJECT_ID" \
  --service-url "$TEAMS_SERVICE_URL" \
  --activate
```

由于 `external` 与确定性 `operationId` 保持不变，补报不会产生重复运行记录。

### 8.3 历史结果留存与目标版本追踪

服务端不可变留存每次运行的完整 `caseOutcomes` 与 `target` 元数据，不会因新运行覆盖历史记录。可通过库函数或客户端 CLI 按目标版本/构建制品查询最新结果与历史演进：

- **最新用例态（`quality.case.latest`）**：查看各业务用例在最新运行或指定 `targetIdentity` / `targetQuery` 下的最新状态。
- **单用例历史（`quality.case.history`）**：按时间倒序回溯某个 `(sourceId, caseId)` 在不同提交、构建制品（`artifact:<sourceId>@<sha256>`）或部署版本上的全部执行记录。

```sh
# 通过本地客户端 CLI 查询某版本制品上的最新用例状态
icode-teams business quality case latest \
  --project "$TEAMS_PROJECT_ID" \
  --source order-commerce \
  --target "artifact:order-commerce@9f86d081884c" \
  --json

# 回溯核心结账用例在各版本上的完整历史
icode-teams business quality case history \
  --project "$TEAMS_PROJECT_ID" \
  --source order-commerce \
  --case uc-checkout-01-reserve-and-pay \
  --limit 50 \
  --json
```

在自动化脚本中也可直接调用 `@icode-teams/quality-cli` 导出的 `queryCaseLatest(...)` 与 `queryCaseHistory(...)`（支持同样的 `TEAMS_SERVICE_URL` + `TEAMS_API_TOKEN` 或 `--client` 模式）。

---

## 9. 常见错误诊断表

| 错误码 / 诊断标识 | 典型报错表现 | 根因说明 | 排查与修复建议 |
| --- | --- | --- | --- |
| `401` (`permission-denied`) | `Business identity required` / Token 校验失败 | 未提供 `TEAMS_API_TOKEN`，Token 不以 `ict_` 开头，或 Token 已过期/被吊销。 | 检查 CI 密钥注入变量名（默认 `TEAMS_API_TOKEN` 或 `--token-env`）；确认未过期或重新签发 Token。 |
| `403` (`permission-denied`) | `Caller is not an authorized source reporter` / `Project manager required` / Scope 拒绝 | 调用方非目标项目成员、Token 绑定了其他 `projectId`、Token 缺少 `quality:report`/`quality:admin`/`blueprint:write` Scope，或 Token 创建者不在 `source.reportingSubjects` 中。 | 核对 Token 的 `projectId` 与 `scopes`；由项目管理员通过 `quality.source.put` 将上报主体加入 `reportingSubjects`；仅同步目录与运行时如无 `quality:admin` 权限可加 `--no-map`。 |
| `404` (`not-found`) | `Quality source "<id>" is not registered in project` | 指定的 `sourceId` 尚未在目标项目登记，或引用的 `catalogId`/`mapId`/`runId` 不存在。 | 先由项目管理员执行 `quality.source.put` 登记 `sourceId`；确认 `teams-quality.yaml` 的 `sourceId` 与登记值一致。 |
| `409` (`revision-conflict` / `operation-conflict`) | `Source revision changed` / `Immutable record identity has different content` / `Source revision has different definition content` / `Operation identity has different content` | 并发更新导致 `expectedRevision`/`expectedBlueprintId`/`expectedMapId` 过期；或在同一 `(sourceId, revision)` 发布了不同目录内容；或复用同一 `external`（`runId`/`jobId`/`attempt`）/ `operationId` 提交了不同内容。 | 并发冲突直接重试 `sync` 刷新最新版本；修改目录内容后须更新 Git 提交或 `revision`；重试同一构建但内容变化时递增 `--attempt`。 |
| `400` (`invalid-input`) | `unknown-domain` / `unknown-related-domain` / `unknown-flow` / `unknown-flow-step` / `flow-step-domain-mismatch` / `missing-blueprint` | 用例声明引用了不存在的蓝图域或流程步骤，域谱系与流程步骤 `domainKeys` 无交集，或项目尚未发布活跃蓝图。 | 先运行 `teams-quality validate` 定位具体 `caseId:ref`；确保蓝图先于目录发布（`teams-quality sync` 自动按蓝图 → 目录 → 地图顺序发布）。 |
| `400` / 本地校验失败 | `Duplicate caseId` / `must declare exactly one of steps or stages` / `must not contain secret or credential field` / `passing summary has incomplete counts` | 多个声明文件定义了相同 `caseId`；用例同时声明或均未声明 `steps`/`stages`；配置或报告中混入密钥字段或 `ict_` / `Bearer` 值；`outcome: passed` 但存在失败/跳过/缺失计数。 | 保持每个 `caseId` 单一权威来源；清理配置与测试输出中的凭据内容；确保 `counts` 与 `outcome` 一致。 |
| `413` (`directory-too-large`) | `Active quality directory exceeds 1 MiB` / `quality input exceeds 2 MiB` | 项目下所有活跃目录与活跃质量地图总计超过 1 MiB，或单次请求体超过 2 MiB（宿主上限 3 MiB）。 | 仅在 `declarations[]` 中声明核心业务场景与 DFX 指标，避免将海量单测展开写入 `CatalogInput.capabilities[].useCases`；拆分过大批次的运行提交。 |
| 校验器与适配器诊断 | `ambiguous-verifier-match` / `missing-required-verifier` / `unmatched-test-record` / `duplicate-test-id` / `invalid-adapter-path` | 多个同名测试命中了 `exact` 规则导致歧义；必需校验器未执行；报告中存在未映射测试；自定义适配器路径越出项目根或 `format` 不匹配。 | 为参数化测试使用唯一名称或精确 `testId`；排查被跳过/未执行的测试；确认 `adapter` 位于 `--root` 内部且导出 `format` 与套件一致。 |
| 传输配置冲突 | `Submission modes are mutually exclusive` | 同时传入 `--client` 与 `--service-url` / `--token-env` 或环境中已导出 `TEAMS_SERVICE_URL`。 | 二选一：CI 场景仅用 `TEAMS_SERVICE_URL` + `TEAMS_API_TOKEN`；本地 CLI 场景先 `unset TEAMS_SERVICE_URL` 再传 `--client <绝对路径>`。 |
| `502` / `503` / `504` / 网络超时 | `transient HTTP 503, retry 1/3...` 后仍失败 | 服务端重启、网关短暂不可达或网络抖动，超过 3 次自动退避重试（2s / 5s / 15s）。 | 利用 `--retry-file` 保存的原子 `TestingBundle` 产物，待网络或服务恢复后执行 `teams-quality submit --bundle <retry-file>` 安全补报。 |
