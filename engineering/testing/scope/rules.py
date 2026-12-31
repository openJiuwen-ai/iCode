# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import fnmatch
import json
import os
import re
import subprocess
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from pathlib import Path

RUNNER = ['node', 'engineering/testing/run-tests.mjs']
DOCS_CHECK = 'python3 engineering/architecture/docs.py'
VERSIONS_PATH = 'engineering/release/versions.json'
APPLICATION_VERSION_FIELDS = ('clientVersion', 'serverVersion')
VERSION_DECLARATIONS_TEST = 'engineering/tests/unit/release/version-declarations.test.ts'
GRAPH_INPUTS = ['src', 'tools', 'deploy', 'tests', 'examples',
                'business', 'framework', 'operations', 'observability', 'engineering', 'console', 'packages']
SOURCE_SUFFIXES = {'.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'}
EXECUTABLE_SUFFIXES = SOURCE_SUFFIXES | {'.py', '.json', '.yaml', '.yml', '.sh', '.ps1', '.conf', '.go'}
PLATFORM_TESTS = {
    'linux': 'framework/tests/system/client/linux-client-install.test.ts',
    'windows': 'framework/tests/system/client/windows-client-install.test.ts',
    'macos': 'framework/tests/system/client/macos-client-install.test.ts',
}
LINUX_NODE_SUPERVISOR_TEST = 'framework/tests/system/client/linux-node-supervisor.test.ts'
WINDOWS_INSTALL_TESTS = (PLATFORM_TESTS['windows'],
    'framework/tests/system/client/windows-client-multi-instance.test.ts',
    'framework/tests/system/client/windows-client-node-install.test.ts',
    'framework/tests/system/client/windows-client-replacement.test.ts')
UPGRADE_TESTS = ('operations/tests/system/applications/deployment/client-upgrade.test.ts',)
PRODUCT_COMBINATION_TEST = 'operations/tests/system/applications/deployment/product-combination-upgrade.test.ts'
WINDOWS_PLATFORM_TESTS = (
    'business/tests/integration/agent-management/icode-process-consent-windows.test.ts',
    'business/tests/integration/agent-management/dsh-windows-launch.test.ts',
    'business/tests/integration/agent-management/icode-command-environment-windows.test.ts',
    'business/tests/integration/agent-management/opencode-windows-launch.test.ts',
    'business/tests/integration/agent-management/windows-agent-environment.test.ts',
    'engineering/tests/integration/testing/windows-job.test.ts',
    'engineering/tests/integration/testing/windows-dependency-protection.test.ts',
)
HANDOVER_TEST = 'framework/tests/system/client/core-handover-platform.test.ts'
MANUAL_TESTS = {
    'engineering/tests/integration/performance/daemon.test.ts',
    'engineering/tests/integration/performance/control-mixed.test.ts',
    'engineering/tests/integration/performance/control-io.test.ts',
    'engineering/tests/integration/performance/control.test.ts',
    'engineering/tests/integration/performance/service.test.ts',
    'engineering/tests/integration/performance/client.test.ts',
    'engineering/tests/integration/performance/cli.test.ts',
    'business/tests/integration/performance/business-pg-baseline.test.ts',

    'engineering/tests/system/release/manual-release-journey.test.ts',
    'operations/tests/system/applications/deployment/manual-server-journey.test.ts',
    'operations/tests/system/applications/deployment/single-host-server-components-e2e.test.ts',
    'console/tests/system/capacity/prod-reliability-perf-guard.test.ts',
    'framework/tests/system/client/client-idle-budget.test.ts',
    'framework/tests/system/client/windows-supervisor-receipt-recovery.test.ts',
}
PR_FAST_CONTRACT_TESTS = frozenset({
    VERSION_DECLARATIONS_TEST,
    'engineering/tests/integration/release/actions-storage.test.ts',
    'engineering/tests/integration/release/bundled-worker-runtime.test.ts',
    'engineering/tests/integration/release/consecutive-publication-proof.test.ts',
    'engineering/tests/integration/release/incremental-scope.test.ts',
    'engineering/tests/integration/release/product-publication-members.test.ts',
    'engineering/tests/integration/release/object-storage-declaration.test.ts',
    'engineering/tests/integration/release/verified-teams-catalog.test.ts',
    'engineering/tests/unit/release/catalog-batches.test.ts',
    'engineering/tests/unit/release/catalog-reader.test.ts',
    'engineering/tests/unit/release/catalog-records.test.ts',
    'engineering/tests/unit/release/catalog-tree.test.ts',
    'engineering/tests/unit/release/feature-release.test.ts',
    'engineering/tests/unit/release/component-version-refresh.test.ts',
    'engineering/tests/unit/release/main-integration-workflow.test.ts',
    'engineering/tests/unit/release/offline-release-bundle.test.ts',
    'engineering/tests/unit/release/publication-archive-evidence.test.ts',
    'engineering/tests/unit/release/publication-plan-recovery.test.ts',
    'engineering/tests/unit/release/registry-mirror-sync.test.ts',
    'engineering/tests/unit/release/release-format.test.ts',
    'engineering/tests/unit/release/release-request.test.ts',
    'engineering/tests/unit/release/ui-api-release.test.ts',
    'engineering/tests/unit/release/version-source.test.ts',
    'framework/tests/integration/client/core-handover.test.ts',
    'framework/tests/integration/client/installation/client-environment.test.ts',
    'framework/tests/integration/client/installation/client-install-download.test.ts',
    'framework/tests/integration/client/installation/client-install-readiness.test.ts',
    'framework/tests/integration/client/installation/client-installation-binding.test.ts',
    'framework/tests/integration/client/installation/file-lock.test.ts',
    'framework/tests/integration/client/installation/management-flow.test.ts',
    'framework/tests/integration/client/installation/startup-evidence.test.ts',
    'framework/tests/integration/client/installation/windows-runtime-evidence.test.ts',
    'framework/tests/integration/client/plugins/installation-operations.test.ts',
    'framework/tests/integration/client/plugins/npm-plugin-package-validation.test.ts',
    'framework/tests/integration/client/plugins/published-plugin-install.test.ts',
    'framework/tests/system/client/skeleton.test.ts',
    'framework/tests/system/ui/extensions-closure.test.ts',
    'framework/tests/unit/client/installation/platform-component-store.test.ts',
    'framework/tests/unit/client/installation/stored-artifact-json.test.ts',
    'framework/tests/unit/client/installation/stored-base64.test.ts',
    'framework/tests/unit/client/installation/client-installer.test.ts',
    'operations/tests/integration/applications/deployment/bootstrap-scripts.test.ts',
    'operations/tests/integration/applications/deployment/business-yaml.test.ts',
    'operations/tests/integration/applications/deployment/server-ssh-arguments.test.ts',
    'operations/tests/integration/applications/deployment/change-set-planning.test.ts',
    'operations/tests/integration/applications/deployment/client-install-plan.test.ts',
    'operations/tests/integration/applications/deployment/client-update-delivery.test.ts',
    'operations/tests/integration/applications/deployment/component-deployment-behavior.test.ts',
    'operations/tests/integration/applications/deployment/platform-install-plan.test.ts',
    'operations/tests/integration/applications/deployment/control-catalog-singleflight.test.ts',
    'operations/tests/integration/applications/deployment/control-component-operations.test.ts',
    'operations/tests/integration/applications/deployment/coordinated-deployments.test.ts',
    'operations/tests/integration/applications/deployment/coordinated-fixture-lifecycle.test.ts',
    'operations/tests/integration/applications/deployment/deployment-dependency-isolation.test.ts',
    'operations/tests/integration/applications/deployment/deployment-history.test.ts',
    'operations/tests/integration/applications/deployment/deployment-plan.test.ts',
    'operations/tests/integration/applications/deployment/main-client-waits.test.ts',
    'operations/tests/integration/applications/deployment/main-client-push.test.ts',
    'operations/tests/integration/applications/deployment/plugin-retirement.test.ts',
    'operations/tests/integration/applications/deployment/deployment-query.test.ts',
    'operations/tests/integration/applications/deployment/deployment-tool-push.test.ts',
    'operations/tests/integration/applications/deployment/host-deployment-lifecycle.test.ts',
    'operations/tests/integration/applications/deployment/installation-isolation.test.ts',
    'operations/tests/integration/applications/deployment/plugin-market-policy.test.ts',
    'operations/tests/integration/applications/deployment/plugin-market-routes.test.ts',
    'operations/tests/integration/applications/deployment/published-operation.test.ts',
    'operations/tests/integration/applications/deployment/server.test.ts',
    'operations/tests/integration/applications/deployment/server-component-view.test.ts',
    'operations/tests/integration/applications/deployment/server-install-recovery.test.ts',
    'operations/tests/integration/applications/deployment/service-persistence.test.ts',
    'operations/tests/unit/applications/deployment/candidate-catalog.test.ts',
    'operations/tests/unit/applications/deployment/client-platform.test.ts',
    'operations/tests/unit/applications/deployment/dependency-graph.test.ts',
    'operations/tests/unit/applications/deployment/dependency-ranges.test.ts',
    'operations/tests/unit/applications/deployment/offline-infra-bundle.test.ts',
    'operations/tests/unit/applications/deployment/offline-private-plugin-coexistence.test.ts',
})
INTEGRATION_SMOKE_TESTS = (
    'engineering/tests/integration/release/client-package-layout.test.ts',
    'engineering/tests/integration/release/server-package-layout.test.ts',
    'operations/tests/integration/applications/deployment/host-updater-v3.test.ts',
    'operations/tests/system/applications/deployment/business-ingress.test.ts',
    HANDOVER_TEST,
    PLATFORM_TESTS['linux'],
    LINUX_NODE_SUPERVISOR_TEST,
)
REAL_ENV_ACCEPTANCE_TESTS = (
    *UPGRADE_TESTS,
    *WINDOWS_INSTALL_TESTS,
    PLATFORM_TESTS['macos'],
    'engineering/tests/system/release/manual-release-journey.test.ts',
    'operations/tests/system/applications/deployment/manual-server-journey.test.ts',
    'operations/tests/system/applications/deployment/single-host-server-components-e2e.test.ts',
    PRODUCT_COMBINATION_TEST,
)
PR_DELIVERY_TEST_PATTERNS = {
    'integration-smoke': INTEGRATION_SMOKE_TESTS,
    'real-env-acceptance': REAL_ENV_ACCEPTANCE_TESTS,
}


PR_FRAMEWORK_ASSURANCE_TESTS = frozenset({
    'framework/tests/integration/client/plugins/npm-plugin-package.test.ts',
    'framework/tests/system/client/plugin-market-closure.test.ts',
})


def pr_delivery_category(path):
    if path in PR_FAST_CONTRACT_TESTS or path in PR_FRAMEWORK_ASSURANCE_TESTS:
        return None
    return next((category for category, patterns in PR_DELIVERY_TEST_PATTERNS.items()
                 if any(fnmatch.fnmatchcase(path, pattern) for pattern in patterns)), None)


LEGACY_PLUGIN_TESTS = {
    'agent-management': ['business/tests/integration/agent-management/agent-tool-providers.test.ts',
                         'framework/tests/system/ui/extensions-closure.test.ts'],
    'tool-management': ['business/tests/integration/tool-management/feature-bundle.test.ts'],
}

PUBLIC_TESTS = [
    'engineering/tests/unit/architecture/architecture-boundaries.test.ts',
    'engineering/tests/unit/architecture/layered-architecture.test.ts',
    'engineering/tests/unit/architecture/sdk-contract-guards.test.ts',
    'engineering/tests/unit/architecture/stage2-guards.test.ts',
    'engineering/tests/unit/architecture/fallback-policy.test.ts',
    'engineering/tests/unit/architecture/whitelist-policy.test.ts',
    'engineering/tests/unit/architecture/plugin-risk.test.ts',
    'framework/tests/integration/business-host/plugin-guards.test.ts',
    'framework/tests/integration/client/contracts.test.ts',
    'engineering/tests/integration/testing/test-controls.test.ts',
    'engineering/tests/integration/testing/test-runner.test.ts',
    'engineering/tests/integration/testing/test-resources.test.ts',
    'engineering/tests/integration/testing/test-evidence.test.ts',
    'engineering/tests/integration/testing/flow-test-framework.test.ts',
    'engineering/tests/unit/architecture/fallback-behavior.test.ts',
    'framework/tests/integration/business-host/plugin-isolation.test.ts',
    'framework/tests/integration/business-host/plugin-lifecycle.test.ts',
    'framework/tests/integration/business-host/plugin-resource-evidence.test.ts',
    'observability/tests/integration/telemetry/logger.test.ts',
    'observability/tests/integration/telemetry/telemetry-isolation.test.ts',
    'observability/tests/integration/telemetry/browser-telemetry-isolation.test.ts',
    'engineering/tests/integration/testing/runner-lifecycle.test.ts',
    'console/tests/integration/management/control-responsibilities.test.ts',
    'observability/tests/integration/telemetry/trace-flow.test.ts',
]
SCAN_TESTS = {
    'engineering/tests/unit/architecture/architecture-boundaries.test.ts',
    'engineering/tests/unit/architecture/layered-architecture.test.ts',
    'engineering/tests/unit/architecture/sdk-contract-guards.test.ts',
    'engineering/tests/unit/architecture/stage2-guards.test.ts',
    'engineering/tests/unit/architecture/fallback-policy.test.ts',
    'engineering/tests/unit/architecture/whitelist-policy.test.ts',
}
PUBLIC_CHECKS = ['python3 engineering/architecture/source_comments.py',
                 'python3 engineering/tests/unit/testing/test_test_scope.py',
                 'python3 engineering/tests/unit/ci/test_pr_base.py',
                 'python3 engineering/tests/unit/ci/test_pr_candidates.py',
                 'python3 engineering/tests/unit/testing/test_container_inputs.py',
                 'python3 engineering/tests/unit/ci/test_self_hosted_runners.py']

INCREMENTAL_RELEASE_TESTS = [
    'engineering/tests/integration/release/incremental-build-isolation.test.ts',
    'engineering/tests/integration/release/incremental-control.test.ts',
    'engineering/tests/integration/release/incremental-core-publication.test.ts',
    'engineering/tests/integration/release/incremental-history.test.ts',
    'engineering/tests/integration/release/incremental-installer-inputs.test.ts',
    'engineering/tests/integration/release/incremental-plan.test.ts',
    'engineering/tests/integration/release/incremental-publication.test.ts',
    'engineering/tests/integration/release/incremental-scope.test.ts',
]

DYNAMIC_RULES = [
    dict(inputs=['engineering/testing/project-testing/component-tiers.json',
                 'engineering/testing/project-testing/component-graph.py',
                 '.github/PULL_REQUEST_TEMPLATE.md'],
         tests=['engineering/tests/unit/release/component-version-refresh.test.ts'],
         reason='Component tier manifest, static component-graph resolver, and PR business summary template are loaded at runtime and validated by release refresh unit tests.'),
    dict(inputs=['.agents/teams/architecture.json',
                 '.agents/teams/architecture-intents.json'],
         tests=['engineering/tests/unit/architecture/architecture-boundaries.test.ts'],
         reason='Repository architecture principle and intent manifests are validated against the live module tree by architecture-boundaries.test.ts.'),
    dict(inputs=['.agents/teams/quality.json',
                 'engineering/testing/e2e-schema-loader.ts',
                 'engineering/testing/project-testing/**'],
         tests=['engineering/tests/unit/security/security-dfx.test.ts',
                'engineering/tests/unit/release/component-version-refresh.test.ts',
                'business/tests/integration/project-management/project-contracts.test.ts'],
         reason='The project-testing CLI, quality catalog, explicit quality declaration, contracts, blueprint parser and test classifier are retained for active workflows and guarded by security DFX, version-refresh and blueprint contract tests.'),
    dict(inputs=['engineering/security/secret-allowlist.json',
                 'engineering/security/sast-baseline.json'],
         tests=['engineering/tests/unit/security/security-dfx.test.ts'],
         reason='The secret allowlist and SAST baseline manifests are loaded at runtime by the security scanners and validated against the live repository in security-dfx.test.ts.'),
    dict(inputs=['docs/project-blueprint.json'],
         tests=['business/tests/integration/project-management/project-contracts.test.ts'],
         reason='Legacy docs/project-blueprint.json stays covered for retirement and contract verification.'),
    dict(inputs=['engineering/testing/platform-performance/notify-feishu.py'],
         checks=['workflows-test'],
         reason='The workflow tests load the notifier by file path and exercise signing with a local transport.'),
    dict(inputs=['engineering/architecture/teams-test-topology.mjs'],
         tests=['engineering/tests/integration/testing/test-evidence.test.ts'],
         reason='The evidence tests import the topology collector by URL to verify version attribution.'),
    dict(inputs=['framework/tests/fixtures/platform-performance/client.ts',
                 'framework/tests/fixtures/platform-performance/service.ts',
                 'framework/tests/fixtures/platform-performance/ui.ts'],
         tests=['engineering/tests/integration/testing/test-resources.test.ts'],
         reason='The performance harness dynamically bundles the three probe entries for its lifecycle checks.'),
    dict(inputs=['.github/actions/project-testing-report/**',
                 '.github/workflows/*.yml'],
         checks=['workflows', 'workflows-test'],
         reason='Workflow and composite action changes require full Actions schema/context validation.'),
    dict(inputs=['.github/workflows/**', '.github/actions/setup-ci-lane/**', '.github/actions/teardown-ci-lane/**',
                 '.github/actions/install-deps/**', 'engineering/ci/install-deps.mjs',
                 '.github/actionlint.yaml',
                 'engineering/ci/check_workflows.py', 'engineering/tests/unit/ci/test_workflows.py'],
         checks=['workflows', 'workflows-test'],
         reason='Workflow and shared composite action changes require full Actions schema/context validation, resilience policy checks, and executable legal/illegal fixtures, independently of publication dispatch.'),
    dict(inputs=['engineering/development/local-test-users/ui.tsx'],
         tests=['engineering/tests/integration/development/local-test-users.test.ts'], follow_imports=True,
         reason='The source-only helper packer compiles its UI entry by path; the browser test exercises the packed controls and authentication responses.'),
    dict(inputs=['engineering/tests/support/release/produce-product-publication.ts'],
         tests=['engineering/tests/integration/release/product-publication-members.test.ts'], follow_imports=True,
         reason='The fast closure check packs the same member factory as the product publisher, including its transitive pack inputs, before full artifact production.'),
    dict(inputs=['engineering/release/versions.json',
                 *[f'business/{scope}/**/{name}' for scope in ('domain', 'foundation', 'third-party')
                   for name in ('manifest.json', 'server-manifest.json')]],
         tests=['engineering/tests/integration/release/incremental-scope.test.ts'],
         reason='Incremental scope fixtures read pinned versions and dependency manifests through Git rather than imports; declaration changes must validate new members against the reusable baseline.'),
    dict(inputs=['business/foundation/agent-execution/src/client/work-hook-handler.mjs'],
         tests=['business/tests/integration/agent-management/icode-command-environment-windows.test.ts'],
         reason='The Windows platform test executes the copied E handler as a child process; retain executable argv, environment and private decision-channel checks when its asset changes.'),
    dict(inputs=['console/src/cli/index.ts'], follow_imports=True,
         tests=['business/tests/integration/team-collaboration/team-collaboration-releases.test.ts'],
         reason='The release observation fixture bundles the real Control CLI entry with esbuild, publishes its bytes to an isolated committed catalog and executes them outside the source tree; CLI entry/import changes must retain that business closure.'),
    dict(inputs=['engineering/tests/fixtures/tool-management/**'],
         tests=['business/tests/integration/tool-management/feature-bundle.test.ts'],
         reason='The test-only sample packers load manifests and computed Business/UI/Contract entries; retain the actual bundle lifecycle checks when any sample fixture changes; Owner publication and installed upgrades use their own explicit inputs.'),
    dict(inputs=['engineering/ci/self-hosted/linux-resource.py',
                 'engineering/ci/self-hosted/provision-linux-resources.sh',
                 'engineering/ci/self-hosted/install-linux-runners.sh',
                 'engineering/tests/unit/ci/test_linux_resource.py',
                 'operations/tests/support/applications/deployment/client-update-publication.ts',
                 '.github/workflows/pr.yml', '.github/workflows/targeted-test.yml',
                 '.github/actions/setup-ci-lane/**', '.github/actions/teardown-ci-lane/**'],
         checks=['linux-resource'],
         reason='Fixed-origin publication consumers must preserve host-local registry ownership, cancellation and cross-user exclusion.'),
    dict(inputs=['engineering/ci/self-hosted/postgres-container.py',
                 'engineering/ci/self-hosted/windows-postgres.ps1',
                 'engineering/tests/unit/ci/test_postgres_container.py', '.github/workflows/pr.yml',
                 '.github/actions/setup-ci-lane/**', '.github/actions/teardown-ci-lane/**'],
         checks=['postgres-container'],
         reason='Concurrent PostgreSQL lanes must bind dynamic loopback ports and clean only their exact owned containers.'),
    dict(inputs=['engineering/ci/self-hosted/windows-dependencies.mjs',
                 'engineering/ci/self-hosted/windows-dependencies.d.mts',
                 'engineering/ci/self-hosted/windows-dependency-tree.ps1',
                 'engineering/tests/integration/testing/windows-dependencies.test.ts',
                 'engineering/tests/integration/testing/windows-dependencies-reuse.test.ts',
                 'engineering/tests/integration/testing/windows-dependencies-configuration.test.ts',
                 'engineering/tests/integration/testing/windows-dependency-protection.test.ts',
                 'engineering/tests/support/testing/windows-dependency-fixture.ts',
                 'package.json', 'package-lock.json', '.npmrc',
                 '.github/workflows/pr.yml', '.github/workflows/targeted-test.yml'],
         platform_tests={'linux': ['engineering/tests/integration/testing/windows-dependencies.test.ts',
                                   'engineering/tests/integration/testing/windows-dependencies-reuse.test.ts',
                                   'engineering/tests/integration/testing/windows-dependencies-configuration.test.ts'],
                         'windows': ['engineering/tests/integration/testing/windows-dependencies.test.ts',
                                     'engineering/tests/integration/testing/windows-dependencies-reuse.test.ts',
                                     'engineering/tests/integration/testing/windows-dependencies-configuration.test.ts',
                                     'engineering/tests/integration/testing/windows-dependency-protection.test.ts']},
         reason='Windows installed-tree reuse must preserve real npm lifecycle scripts, source cleanup and installation receipts on Linux and Windows, plus Windows write protection without per-file scanning.'),
    dict(inputs=['engineering/ci/self-hosted/windows-job.ps1',
                 'engineering/ci/self-hosted/configure-windows-native.ps1',
                 'engineering/ci/self-hosted/install-windows-runners.ps1',
                 'engineering/ci/self-hosted/prepare-windows.ps1',
                 'engineering/ci/self-hosted/verify-windows.ps1',
                 'engineering/ci/self-hosted/verify-job-environment.py',
                 'engineering/ci/self-hosted/environment.json',
                 'engineering/tests/integration/testing/windows-job.test.ts',
                 '.github/workflows/pr.yml', '.github/workflows/targeted-test.yml'],
         platform_tests={'windows': ['engineering/tests/integration/testing/windows-job.test.ts']},
         reason='Every Windows workflow admits and revalidates the same physical host lease; native account configuration, runner installation and environment inputs must invalidate its real Windows guard tests.'),
    dict(inputs=['engineering/testing/container_inputs.py', 'engineering/testing/container-input.ts',
                 'engineering/testing/ci_environment.py'],
         tests=['framework/tests/system/client/linux-client-install.test.ts',
                'operations/tests/system/applications/deployment/business-ingress.test.ts'],
         reason='Both Linux consumers resolve immutable Docker inputs through the shared Python CLI.'),
    dict(inputs=['engineering/ci/container_revalidation.py', 'engineering/tests/unit/testing/test_container_inputs.py'], checks=['pr-validation', 'scope'],
         reason='The PR gate validates exact container replacement against the original API and evidence source.'),
    dict(inputs=['engineering/testing/parallel_py_runner.py'], checks=['pr-validation', 'scope'],
         reason='Standalone Python selftest suites execute through the process-isolated parallel runner; runner changes must revalidate both public-evidence and public-scope suites.'),
    dict(inputs=['.github/workflows/migrate-publication-catalog.yml', 'engineering/release/migrate-publication-catalog.ts'],
         tests=['engineering/tests/unit/release/catalog-records.test.ts'],
         reason='The explicit catalog representation migration must retain manual reader confirmation, signed authority and complete immutable history.'),
    dict(inputs=['.github/workflows/promote-release.yml', 'engineering/release/environment-release.ts', 'operations/applications/deployment/promote-release.ts'],
         tests=['engineering/tests/unit/release/main-integration-workflow.test.ts', 'engineering/tests/integration/release/environment-releases.test.ts', 'operations/tests/integration/applications/deployment/main-candidate.test.ts'],
         follow_imports=True,
         reason='Environment views and promotion orchestration require signed role separation, exact acceptance binding, immutable catalog transactions and prod installer admission.'),
    dict(inputs=['console/src/index.ts'],
         tests=['console/tests/integration/management/control-initial-admin.test.ts'], follow_imports=True,
         reason='The production Control entry is spawned by path; startup tests enforce deployment-owned initial credentials and preservation of persisted accounts.'),
    dict(inputs=['.github/workflows/main-checks.yml', '.github/workflows/main-integration.yml',
                 '.github/workflows/recover-main-validation.yml', '.github/workflows/pr.yml', '.github/workflows/publish-release.yml',
                 'engineering/ci/self-hosted/verify-main-prerequisites.sh',
                 '.github/workflows/main-delivery-validation.yml', 'engineering/ci/main_delivery.py',
                 'engineering/ci/upgrade_lab_plan.py',
                 'engineering/release/main-latest.ts', 'engineering/release/publish-main-versions.ts', 'engineering/release/dispatch-release.ts'],
         tests=['engineering/tests/unit/release/main-integration-workflow.test.ts'],
         reason='Main release scripts are invoked by workflow paths; version triggers, complete-package selection, immutable retries, publication and independent deployment acceptance require explicit harness coverage.'),
    dict(inputs=['engineering/testing/main_side_upgrades.py',
                 'operations/applications/deployment/main-side-validation.ts',
                 'operations/applications/deployment/prepare-main-side-validation.ts',
                 'operations/applications/deployment/main-multiuser-validation.ts',
                 'operations/applications/deployment/src/main-side-validation.ts',
                 'operations/applications/deployment/src/main-multiuser-validation.ts',
                 'operations/applications/deployment/acceptance/linux-fresh-probe.mjs',
                 'operations/applications/deployment/acceptance/linux-multiuser-probe.mjs'],
         tests=['engineering/tests/unit/release/main-integration-workflow.test.ts'],
         checks=['scope'],
         reason='Recognize removal of the retired MAIN side-validation entrypoints replaced by main-upgrade-lab.yml (U07).'),
    dict(inputs=['operations/applications/deployment/install/business/verify-host.sh'],
         tests=['operations/tests/integration/applications/deployment/business-yaml.test.ts'],
         reason='The YAML deployer streams this shell script over SSH and its harness executes the same bytes; script edits must rerun the preflight and invalidate earlier evidence.'),
    dict(inputs=['business/tests/integration/agent-execution/fixtures/native-rpc.mjs'],
         tests=['business/tests/integration/agent-execution/native-host.test.ts'],
         reason='The formal Shell/Core scenario spawns its isolated native executable, whose imported structured protocol fixture is a runtime URL.'),
    dict(inputs=['business/tests/integration/agent-execution/fixtures/native-rpc.mjs',
                 'business/tests/integration/agent-execution/fixtures/opencode-server.mjs'],
         tests=['business/tests/integration/agent-execution/native-protocol.test.ts'],
         reason='Native protocol fixtures are passed to owned child processes as runtime arguments, so file changes must select their consumers.'),
    dict(inputs=['business/tests/integration/agent-execution/fixtures/dsh-acp-server.mjs'],
         tests=['business/tests/integration/agent-execution/dsh-native-sessions.test.ts',
                'business/tests/integration/agent-management/dsh-configuration.test.ts',
                'business/tests/integration/agent-management/dsh-windows-launch.test.ts'],
         reason='DSH ACP protocol fixture is spawned as a runtime argument by DSH session, configuration and Windows launch tests.'),
    dict(inputs=['business/tests/support/agent-management/icode-archive-ownership.ts'],
         tests=['business/tests/integration/agent-management/icode-archive-ownership.test.ts'], follow_imports=True,
         reason='The ownership test bundles the real installer and its foreign-owner fixture into an isolated Linux root container.'),
    dict(inputs=['business/domain/agent-adapter-icode/src/client/lifecycle.ts'],
         tests=['business/tests/integration/agent-management/icode-runtime.test.ts'], follow_imports=False,
         reason='The runtime test drives the packed chrys adapter through its real lifecycle operations (chrys.runtime.upgrade/start/status, maintenance and dispose) instead of importing lifecycle.ts directly.'),
    dict(inputs=['business/domain/agent-resources/src/**',
                 'business/domain/mcp-market/**',
                 'business/domain/skill-market/**'],
         tests=['business/tests/integration/agent-resources/resource-sharing.test.ts',
                'business/tests/integration/agent-resources/resource-pages.test.ts',
                'business/tests/integration/agent-resources/resource-service-host.test.ts',
                'business/tests/integration/agent-resources/resource-real-flow.test.ts',
                'business/tests/integration/agent-resources/mcp-market.test.ts',
                'business/tests/integration/agent-resources/skill-market.test.ts'],
         reason='The Agent resource client and Service plugins package entries by path; the resource tests exercise publication authorization, immutable bundles, local acquisition, migration, real Service identity, market subscription and browser acquisition through Core.'),
    dict(inputs=['framework/client/installation/contracts/state-copy.ts'],
         tests=['framework/tests/integration/client/installation/client-install-download.test.ts',
                'framework/tests/integration/client/installation/install-plan-plugins.test.ts'],
         reason='The installation executor receives the product copy policy through a type-only port; real state-copy tests preserve originals, reject active Control state and enforce confined exclusions.'),
    dict(inputs=['business/foundation/project-management/src/**', 'business/domain/project-management/src/**', 'business/domain/team-collaboration/src/client/ui/project-real-delivery.tsx', 'packages/plugin-sdk/src/ui/workspace/**', 'engineering/development/project-ui-preview.ts'],
         tests=['business/tests/integration/project-management/project-ui.test.ts'], follow_imports=True,
         reason='The project UI packer compiles Business/UI/Contract entries by path; this test builds the actual artifact, checks public region declarations, explicit demo data, graph identities and the real read-only HTTP preview.'),
    dict(inputs=['business/foundation/client-configuration/**'],
         tests=['business/tests/integration/client-configuration/client-configuration.test.ts'],
         reason='The owner pack module compiles its manifest, business and UI entries by path; the integration test loads the produced artifact through real Core/Worker and Chromium Shell.'),
    dict(inputs=['engineering/architecture/source-boundaries.ts', 'engineering/architecture/public-boundaries.json'],
         tests=['engineering/tests/unit/architecture/architecture-boundaries.test.ts'],
         reason='The boundary checker and public-seam registration are exercised by discovery, import-spelling, ownership, cycle and consumer-registration counterexamples; these assertions validate checker behavior, separately from scanning product sources.'),

    dict(inputs=['engineering/ci/codex_review.py', 'engineering/ci/pr_base.py',
                 'engineering/tests/unit/ci/test_codex_review.py',
                 'engineering/ci/agy_review.py',
                 'engineering/ci/icode_review.py', 'engineering/ci/icode_review_mcp.py',
                 'engineering/ci/review_summary.py',
                 'engineering/tests/unit/ci/test_icode_review.py',
                 '.github/workflows/codex-review.yml', 'engineering/ci/self-hosted/install-codex-review-runner.sh'],
         checks=['codex-review', 'icode-review'],
         reason='Explicit AGY + iCode dual-agent review admission, fixed commits, parallel execution, OS sandboxes, summary validation and publication failures are exercised without using provider credentials.'),
    dict(inputs=['engineering/ci/github_retry.py'],
         checks=['ci-storage', 'pr-validation', 'main-autofix'],
         reason='The shared GitHub read transport is used by CI identity, history, PR admission and failure triage.'),
    dict(inputs=['engineering/ci/main_autofix.py',
                 'engineering/tests/unit/ci/test_main_autofix.py',
                 '.github/workflows/main-triage.yml',
                 '.github/workflows/main-autofix.yml',
                 'engineering/ci/self-hosted/install-main-autofix-runner.sh'],
         checks=['main-autofix', 'workflows'],
         reason='Main branch failure triage, issue deduplication, agy autofix invocation and workflow structure are exercised without invoking live external providers.'),
    dict(inputs=['engineering/ci/main_status.py',
                 'engineering/tests/unit/ci/test_main_status.py'],
         checks=['main-status'],
         reason='Unified main assurance status CLI formatting, workflow aggregation and failure exit semantics are covered by unit tests.'),
    dict(inputs=['engineering/ci/flake_report.py',
                 'engineering/tests/unit/ci/test_flake_report.py'],
         checks=['flake-report'],
         reason='CI flake leaderboard, failure signature clustering and quarantine governance CLI are covered by unit tests.'),
    dict(inputs=['engineering/ci/pr_local_gate.mjs',
                 'engineering/ci/pr_local_gate.d.mts'],
         tests=['engineering/tests/unit/ci/pr-local-gate.test.ts'],
         checks=['pr-validation'],
         reason='The extracted PR local-gate script is imported by pr.yml via actions/github-script and covered by dedicated contract tests.'),
    dict(inputs=['engineering/ci/pr_validation_check.py', 'engineering/tests/unit/ci/test_pr_validation_check.py',
                 'engineering/ci/pr_candidate.py', 'engineering/ci/pr_reconcile.py', 'engineering/ci/pr_run.py',
                 'engineering/tests/unit/ci/test_pr_candidates.py', '.github/workflows/trusted-pr-scheduler.yml',
                 'engineering/ci/pr_base.py', 'engineering/tests/unit/ci/test_pr_base.py',
                 '.github/workflows/pr-validation.yml',
                 'engineering/testing/evidence_inputs.py', 'engineering/testing/ci_evidence.py',
                 'engineering/testing/evidence/**', 'engineering/testing/ci-protocol.schema.json',
                 'engineering/tests/unit/testing/test_ci_protocol_schema.py',
                 'engineering/testing/ci_environment.py',
                 '.github/actions/setup-ci-lane/**', '.github/actions/teardown-ci-lane/**',
                 '.github/workflows/pr.yml'], checks=['pr-validation', 'scope', 'ci-protocol-schema'],
         reason='The existing PR gate rejects stale declarations, failed or missing source evidence and unrelated workflow sources.'),
    dict(inputs=['engineering/testing/evidence_inputs.py', 'engineering/ci/storage/**', '.github/actions/ci-storage/**',
                 'engineering/tests/unit/ci/test_ci_storage.py', 'engineering/tests/support/ci/**',
                 'engineering/ci/ci_history.py', 'engineering/ci/history/**', 'engineering/tests/unit/testing/test_ci_evidence.py',
                 '.github/workflows/pr.yml', '.github/workflows/targeted-test.yml',
                 '.github/workflows/main-checks.yml',
                 '.github/workflows/main-integration.yml', '.github/workflows/test-integration.yml'],
         tests=['engineering/tests/integration/release/actions-storage.test.ts'], checks=['ci-storage'],
         reason='CI storage actions and history use immutable run-scoped HTTP archives; actual transfers, identity rejection, digest failures and expiration are exercised against the service.'),
    dict(inputs=['engineering/release/recover-component-candidates-cli.ts'],
         tests=['engineering/tests/integration/release/component-candidate-recovery.test.ts'], follow_imports=True,
         reason='Explicit candidate recovery CLI is invoked by path; its integration case verifies source admission and original candidate byte preservation.'),
    dict(inputs=['engineering/release/publish-components.ts', '.github/workflows/publish-release.yml'],
         tests=['engineering/tests/integration/release/component-publication-batch.test.ts',
                'engineering/tests/integration/release/component-candidate-recovery.test.ts',
                'engineering/tests/unit/release/catalog-records.test.ts'], follow_imports=True,
         reason='The workflow component coordinator is spawned by path; the integration test exercises actual isolated builds, partial publication and persisted receipts.'),
    dict(inputs=['engineering/tests/system/release/**', 'engineering/tests/support/release/**', 'operations/tests/support/deployment/**', 'engineering/testing/product-api.ts', 'engineering/tests/system/release/manual-release-journey.test.ts', 'operations/tests/system/applications/deployment/manual-server-journey.test.ts'],
         tests=['engineering/tests/integration/release/manual-release-acceptance.test.ts', 'engineering/tests/integration/release/consecutive-publication-proof.test.ts', 'engineering/tests/unit/release/main-integration-workflow.test.ts'],
         reason='Manual release journeys have explicit disposable-VM admission and immutable input/report harness regression; full user acceptance is workflow_dispatch only.'),
    dict(inputs=['engineering/release/publish-release.ts', 'engineering/release/assemble-release.ts',
                 'business/foundation/account-access/src/client/pack.ts', 'business/foundation/account-access/src/service/pack.ts',
                 'business/foundation/team-groups/src/client/pack.ts', 'business/foundation/team-groups/src/service/pack.ts',
                 'business/foundation/auth-management/src/service/pack.ts',
                 'business/foundation/agent-management/src/client/pack.ts', 'business/foundation/agent-management/src/service/pack.ts',
                 'engineering/tests/fixtures/tool-management/pack.ts',
                 'business/foundation/agent-execution/pack.ts'],
         tests=['framework/tests/integration/client/plugins/published-plugin-install.test.ts'], follow_imports=True,
         reason='Published installation dynamically loads the actual plugin pack modules and launches the real release CLI before Control planning and offline installation.'),

    dict(inputs=['framework/client/ui/src/**', 'framework/client/ui/src/client-management/**', 'observability/diagnostics/ui/client/**', 'framework/client/ui/src/contracts/ui.ts', 'framework/client/ui/src/contracts/ui-contributions.ts',
                 'business/foundation/auth-management/src/client/ui/index.ts', 'framework/tests/integration/ui/ui-shell-contracts.test.ts',
                 'framework/tests/integration/ui/startup-slot.test.ts'],
         tests=['framework/tests/integration/ui/ui-shell-contracts.test.ts',
               'framework/tests/integration/ui/startup-slot.test.ts'],
         follow_imports=['framework/client/ui/src/app.tsx', 'framework/client/gateway/src/server.ts', 'business/foundation/auth-management/src/client/ui/index.ts'],
         reason='Formal Shell contract tests load browser modules through Gateway; new UI files and removed import edges must retain admission, composition and lifecycle coverage.'),
    dict(inputs=['business/domain/agent-adapter-codex/src/client/app-server.ts',
                 'business/domain/agent-adapter-codex/src/client/configuration.ts',
                 'business/domain/agent-adapter-codex/src/client/installation.ts',
                 'business/foundation/agent-management/src/client/index.ts',
                 'business/foundation/agent-management/src/client/ui/configuration-*.ts',
                 'engineering/tests/fixtures/tool-management/business.ts',
                 'business/foundation/agent-execution/src/client/index.ts',
                 'framework/shared/agent-runtime-utils/**'],
         tests=['business/tests/integration/agent-management/codex-integration.test.ts',
                'business/tests/integration/agent-management/agent-tool-providers.test.ts',
                'business/tests/integration/agent-management/agent-plugin-boundaries.test.ts'],
         reason='Plugin packers use computed source entrypoints; old and new Agent implementation paths require explicit behavioral selection.'),
    dict(inputs=['business/domain/agent-adapter-icode/src/client/index.ts',
                 'business/domain/agent-adapter-codex/src/client/index.ts',
                 'business/domain/agent-adapter-opencode/src/client/index.ts',
                 'business/domain/agent-adapter-pi/src/client/index.ts',
                 'business/domain/agent-adapter-dsh/src/client/index.ts',
                 'business/domain/agent-adapter-claude-code/src/client/index.ts',
                 'business/domain/agent-adapter-agy/src/client/index.ts'],
         tests=['business/tests/integration/agent-management/agent-plugin-boundaries.test.ts',
                'business/tests/integration/agent-management/icode-bundles.test.ts',
                'business/tests/integration/agent-management/codex-integration.test.ts',
                'business/tests/integration/agent-management/dsh-adapter.test.ts',
                'business/tests/integration/agent-management/dsh-configuration.test.ts',
                'business/tests/integration/agent-management/claude-code-adapter.test.ts',
                'business/tests/integration/agent-management/gemini-adapter.test.ts',
                'business/tests/integration/agent-management/agy-adapter.test.ts',
                'business/tests/integration/agent-management/resource-application.test.ts'],
         reason='Adapter business entries route the shared configuration.application dispatcher through real plugin calls; computed pack entrypoints require explicit behavioral selection.'),
    dict(inputs=['business/foundation/hook-management/src/client/index.ts',
                 'business/foundation/hook-management/src/client/ui/index.ts',
                 'business/foundation/hook-management/src/client/ui/**',
                 'business/domain/hook-writer-git/src/client/index.ts'],
         tests=['business/tests/integration/hook-management/native-hook-registration.test.ts',
                'business/tests/integration/hook-management/hook-delivery.test.ts',
                'business/tests/integration/hook-management/hook-handler-registration.test.ts',
                'business/tests/integration/hook-management/git-hook-registration.test.ts',
                'business/tests/integration/hook-management/hook-configuration.test.ts',
                'business/tests/integration/hook-management/declared-icode-registration.test.ts'],
         follow_imports=True,
         reason='The Hook plugin and its git writer entries are compiled by path from their integration tests, and the settings entry is bundled from source by the browser presentation case; every Hook execution path — including the declared iCode configuration root channel — keeps explicit behavioral selection.'),
    dict(inputs=['business/tests/fixtures/owner-delivery/**', 'business/domain/owner-delivery-fixture/src/**'],
         tests=['business/tests/integration/owner-delivery/owner-delivery.test.ts', *UPGRADE_TESTS],
         follow_imports=['business/tests/fixtures/owner-delivery/pack.ts', 'business/tests/fixtures/owner-delivery/business.ts', 'business/tests/fixtures/owner-delivery/contract.ts'],
         reason='The test-only ordinary Owner packs these explicit Business/Contract entries through the public tools and the unified installed-upgrade matrix; production business plugins are not coupled into platform fixtures.'),
    dict(inputs=['business/foundation/account-access/src/client/ui/startup-gate.ts',
                 'business/foundation/account-access/src/client/ui/index.ts'],
         tests=['business/tests/integration/account-access/account-startup-gate.test.ts',
                'business/tests/integration/account-access/account-navigation-ui.test.ts'],
         reason='The account plugin UI entries are compiled into a browser bundle by string and mounted through the real Gateway; the integration tests drive login, onboarding, migration, retry and navigation-guard behavior in Chromium.'),
    dict(inputs=['observability/diagnostics/src/routes/queries.ts', 'observability/diagnostics/src/observability/**',
                 'observability/telemetry/contracts/evidence.ts'],
         tests=['observability/tests/unit/diagnostics/telemetry-query.test.ts',
                'observability/tests/integration/telemetry/server-observability.test.ts'],
         reason='The diagnostics query route owns the shared evidence envelope, half-open Trace window, server-side aggregate/export and retained-record completeness contracts consumed by the Control server page.'),
    dict(inputs=['console/src/ui/admin.ts'],
         tests=['console/tests/system/management/coordinated-console.test.ts'],
         reason='The browser loads the shipped shell page through real Control HTTP and verifies server progress authorization, client workspaces and the migrated release, dependency and version pages.'),
    dict(inputs=['console/src/ui/app.tsx', 'console/src/ui/production-clients-page.tsx', 'console/src/ui/production-server-page.tsx', 'console/src/ui/production-business-page.tsx',
                 'console/src/ui/production-dependencies-page.tsx', 'console/src/ui/production-versions-page.tsx',
                 'console/src/ui/shell/**', 'console/src/ui/data/releases.ts', 'console/src/ui/data/dependencies.ts', 'console/src/ui/data/versions.ts',
                 'console/src/ui/data/health.ts', 'console/src/ui/data/evidence.ts', 'console/src/ui/data/committed-operations.ts',
                 'console/src/ui/data/server-logs.ts', 'console/src/ui/data/visible-refresh.ts',
                 'console/src/ui/app.css', 'console/src/ui/styles.ts', 'console/src/ui/shell-script.js', 'console/src/ui/theme-bootstrap.js',
                 'console/src/ui/pages/clients/**', 'console/src/ui/pages/diagnostics/**', 'console/src/ui/pages/agents/**', 'console/src/ui/data/agent-inventory.ts', 'console/src/ui/pages/server/**', 'console/src/ui/pages/business/**',
                 'console/src/ui/pages/dependencies/**', 'console/src/ui/pages/versions/**'],
         tests=['console/tests/integration/management/control-console.test.ts',
                'console/tests/integration/management/control-version-comparison.test.ts',
                'console/tests/system/management/client-update-console.test.ts',
                'console/tests/system/management/coordinated-console.test.ts'],
         reason='The shipped Control browser entry mounts the React pages through the shell; static asset tests and Chromium flows exercise their routing, session, navigation, release catalog, dependency and version views.'),
    dict(inputs=['engineering/release/registry/**', 'operations/tests/fixtures/applications/deployment/test_verdaccio.py', 'operations/tests/fixtures/applications/deployment/verdaccio-acceptance.py'],
         tests=['engineering/tests/integration/release/verdaccio.test.ts'],
         reason='Standalone registry tests execute the Python deployment adapter and start its generated configuration with the bundled middleware.'),
    dict(inputs=['engineering/release/registry/htpasswd/**', 'engineering/release/registry/matcher/**',
                 'engineering/security/delivery-dependencies.ts', 'engineering/release/registry/prepare.sh',
                 'engineering/release/registry/write-notices.mjs', 'engineering/release/registry/package*.json'],
         tests=['operations/tests/unit/applications/deployment/offline-infra-bundle.test.ts'],
         reason='Offline registry packaging validates the installed matcher and authentication sources, licenses and delivery dependencies.'),
    dict(inputs=['engineering/release/registry/plugins/**'],
         tests=['engineering/tests/integration/release/npm-release-catalog.test.ts', 'engineering/tests/integration/release/npm-artifacts.test.ts', 'engineering/tests/integration/release/npm-publication.test.ts', 'engineering/tests/integration/release/plugin-release-isolation.test.ts'],
         reason='Real npm artifact, catalog concurrency and publication CLI tests load this Verdaccio middleware from disk.'),
    dict(inputs=['engineering/release/assemble-release.ts'],
         tests=['engineering/tests/integration/release/npm-publication.test.ts', 'engineering/tests/integration/release/incremental-publication.test.ts', 'engineering/tests/integration/release/incremental-core-publication.test.ts', 'engineering/tests/integration/release/incremental-control.test.ts', 'engineering/tests/integration/release/plugin-release-isolation.test.ts', 'engineering/tests/integration/release/client-package-layout.test.ts', 'engineering/tests/integration/release/server-package-layout.test.ts'],
         checks=['package'], follow_imports=True,
         reason='The production publication wrapper and explicit local fixture path spawn this assembler and verify component/full-package bytes.'),
    dict(inputs=['operations/applications/deployment/install/server/download-installation.ts'],
         tests=['engineering/tests/integration/release/npm-publication.test.ts'], follow_imports=True,
         reason='The real publication integration launches the download CLI, verifies original zip bytes and its companion release manifest.'),
    dict(inputs=['engineering/release/compare_plugin_outputs.py'],
         tests=['engineering/tests/integration/architecture/source-dependencies.test.ts',
                'engineering/tests/unit/release/component-version-refresh.test.ts'],
         reason='Version refresh invokes the fixed-version plugin comparison through a Python subprocess.'),
    dict(inputs=['engineering/release/release-components.json', 'engineering/tests/unit/release/test_build_inputs.py', 'engineering/release/build_inputs.py', 'engineering/release/dispatcher-input.mjs',
                 'engineering/release/build/plugin-targets.json',
                 'engineering/release/build/server-runtime-image.sh'],
         tests=['engineering/tests/integration/architecture/source-dependencies.test.ts'],
         reason='Source declaration tests execute Python build-input graph regression for provider code, imported contracts, common packing inputs and runtime image toolchain checks.'),
    dict(inputs=['engineering/release/release-components.json', 'engineering/release/build_inputs.py', 'engineering/release/dispatcher-input.mjs',
                 'engineering/release/build/plugin-targets.json',
                 'engineering/release/incremental-plan-cli.ts', 'engineering/release/materialize-reused.ts',
                 'engineering/release/archive_transfer.py', 'engineering/release/reuse-files.ts',
                 'tools/release/select-runtimes.ts'],
         tests=[*INCREMENTAL_RELEASE_TESTS, 'engineering/tests/unit/release/release-request.test.ts'], checks=['package'], evidence_inputs=['engineering/release/versions.json'],
         reason='Incremental plan tests exercise reviewed version declarations, source input fingerprints and the release CLI materialization boundaries.'),
    dict(inputs=['engineering/release/build_inputs.py', 'engineering/release/dispatcher-input.mjs',
                 'business/foundation/*/manifest.json', 'business/domain/*/manifest.json', 'business/third-party/**/manifest.json'],
         tests=['engineering/tests/integration/release/plugin-release-isolation.test.ts', 'engineering/tests/integration/release/npm-publication.test.ts'], evidence_inputs=['engineering/release/versions.json'],
         reason='Plugin isolation and feature-default publication scenarios read pinned declarations through the Python build-input entry point.'),
    dict(inputs=[f'business/{scope}/**/{name}' for scope in ('domain', 'foundation', 'third-party')
                 for name in ('manifest.json', 'server-manifest.json')],
         tests=['engineering/tests/unit/release/release-request.test.ts'],
         reason='The declaration compatibility check reads every authored manifest, including nested marketplace and server manifests.'),
    dict(inputs=['engineering/release/versions.json'],
         tests=[VERSION_DECLARATIONS_TEST],
         reason='Version data validates the real declaration parser and every authored dependency range in the unified release check; UI contract boundaries use fixed examples independent of current versions.'),
    dict(inputs=[f'business/{scope}/**/{name}' for scope in ('domain', 'foundation', 'third-party')
                 for name in ('manifest.json', 'server-manifest.json')],
         tests=[VERSION_DECLARATIONS_TEST],
         reason='The version declaration check reads actual authored dependency ranges without building artifacts.'),
    dict(inputs=['business/domain/data-access/src/service/pack.ts', 'business/domain/data-platform/src/service/pack.ts'],
         tests=['engineering/tests/integration/release/plugin-release-isolation.test.ts'],
         reason='Plugin isolation scenarios create A/B source commits by changing these real packing entries.'),
    dict(inputs=['engineering/testing/flow-tests.ts', 'engineering/testing/flow-test.ts'],
         tests=['engineering/tests/integration/testing/flow-test-framework.test.ts'],
         reason='Categorized tests enforce checkpoint ownership and Trace lifecycle; migration registry changes require review.'),
    dict(inputs=['business/tests/support/workflow-designer/fake-acp.mjs'],
         tests=['business/tests/integration/workflow-designer/acp.test.ts'],
         reason='The fake ACP server is spawned as a real child process and speaks the stdio protocol; import graphs cannot express that runtime edge.'),
    dict(inputs=['business/tests/support/workflow-designer/fake-engine.mjs'],
         tests=['business/tests/integration/workflow-designer/engine.test.ts',
                'business/tests/integration/workflow-designer/acp.test.ts',
                'business/tests/integration/workflow-designer/chat.test.ts'],
         reason='The deterministic engine double is spawned as the launcher itself (CLI argv, stderr progress header, run directory, ACP handoff to the ACP double); import graphs cannot express those runtime edges.'),
    dict(inputs=['business/tests/support/workflow-designer/fake-preview-python.mjs'],
         tests=['business/tests/integration/workflow-designer/preview.test.ts'],
         reason='The SIGTERM-ignoring preview double served the removed run-lifecycle case; its deletion ships with the run domain and the surviving preview behaviour is covered by preview.test.ts.'),
    dict(inputs=['business/tests/support/workflow-designer/capture-corpus.mjs'],
         tests=['business/tests/integration/workflow-designer/script-graph.test.ts'],
         reason='Development-time tool (never run in CI) that regenerates the oracle manifests the reconciliation case compares against; the case that consumes its output is the behavioural guard.'),
    dict(inputs=['business/tests/support/workflow-designer/scripts/**'],
         tests=['business/tests/integration/workflow-designer/script-graph.test.ts',
                'business/tests/integration/workflow-designer/script-parse.test.ts',
                'business/tests/integration/workflow-designer/script-roundtrip.test.ts'],
         reason='The handwritten corpus scripts are the data those cases parse, project and re-run; a fixture has no import edge to its reader.'),
    dict(inputs=['business/tests/support/workflow-designer/oracle/**'],
         tests=['business/tests/integration/workflow-designer/script-graph.test.ts'],
         reason='The oracle manifests were captured from real engine runs and are the field-for-field reference of the self-held projection.'),
    dict(inputs=['framework/client/ui/src/startup-app.tsx'],
         tests=['framework/tests/integration/ui/update-notifications.test.ts'],
         follow_imports=True, reason='The startup browser regression bundles this independent entry by path and drives the real launcher progress server.'),
    dict(inputs=['framework/tests/support/client/startup-probe.ts'],
         tests=['framework/tests/integration/client/installation/startup-evidence.test.ts'],
         follow_imports=True, reason='The startup evidence test bundles the Node diagnostic probe by file path.'),
    dict(inputs=['framework/client/updates/**', 'framework/client/installation/**',
                 'framework/client/daemon/**', 'framework/client/core/**', 'framework/client/gateway/**',
                 'framework/shared/plugin-isolation/**', 'framework/service/business-host/**', 'engineering/release/build/**',
                 'framework/tests/support/client/client-component-fixture.ts',
                 'framework/tests/support/client/client-component-scenario.ts',
                 'framework/tests/support/client/platform-component-fixture.ts',
                 'operations/tests/support/applications/deployment/product-component-fixture.ts',
                 'framework/client/updates/src/client-update-intent.ts',
                 'framework/client/integrations/control/src/deployment-snapshots.ts',
                 'framework/shared/file-lock/file-lock.ts',
                 'operations/tests/system/applications/deployment/container_upgrade_lab.py',
                 'operations/tests/system/applications/deployment/container_upgrade_scenarios.py',
                 'operations/tests/fixtures/applications/deployment/upgrade-lab/**',
                 'operations/tests/support/applications/deployment/container-upgrade-lab-*.ts',
                 *UPGRADE_TESTS],
         platform_tests={'linux': list(UPGRADE_TESTS)},
         tests=['framework/tests/unit/client/installation/client-installer.test.ts',
                'operations/tests/integration/applications/deployment/container-upgrade-lab-harness.test.ts'],
         checks=['package'],
         follow_imports=['framework/client/core/src/entry/client-core.ts', 'framework/client/daemon/src/runtime.ts',
                         'framework/client/gateway/src/server.ts', 'framework/service/business-host/src/runtime/index.ts',
                         'framework/client/updates/src/installation.ts',
                         'framework/client/updates/src/client-update-intent.ts',
                         'operations/tests/support/applications/deployment/container-upgrade-lab-artifacts.ts',
                         'operations/tests/support/applications/deployment/container-upgrade-lab-server.ts'],
         reason='Unified Installer coverage consumes the real current-source Docker matrix, historical build, exact frozen artifacts, and OS-owned recovery entries; native installation acceptance remains separately selected.'),
    dict(inputs=['operations/tests/system/applications/deployment/single-host-server-components-e2e.test.ts', 'operations/tests/system/applications/deployment/run-single-host-server-components-e2e.sh',
                 'engineering/testing/check-test-postgres.mjs'],
         tests=['operations/tests/system/applications/deployment/single-host-server-components-e2e.test.ts'], checks=['package'],
         follow_imports=['operations/tests/system/applications/deployment/single-host-server-components-e2e.test.ts'],
         reason='The manual Linux process entry consumes immutable published server artifacts and drives independent Control and Business upgrade and rollback through the formal CLI.'),
    dict(inputs=['engineering/release/registry/plugins/verdaccio-teams-publish-guard/index.cjs',
                 'engineering/release/publish-release.ts', 'engineering/release/assemble-release.ts'],
         platform_tests={platform: list(UPGRADE_TESTS) for platform in ('linux',)},
         checks=['package'], follow_imports=['engineering/release/publish-release.ts', 'engineering/release/assemble-release.ts'], publication_inputs=['publication', 'product-publication'],
         reason='The publication producer loads the registry middleware from disk and spawns the release assembler; changes regenerate publication bytes and invalidate every platform consumer.'),
    dict(inputs=['framework/tests/system/client/client-event-recovery.test.ts', 'framework/client/ui/src/app.tsx', 'framework/client/gateway/src/server.ts'],
         platform_tests={platform: ['framework/tests/system/client/client-event-recovery.test.ts'] for platform in ('linux', 'windows', 'macos')},
         follow_imports=True,
         reason='The browser recovery test loads the Shell through Gateway esbuild and verifies SSE recovery on each supported platform.'),
    dict(inputs=['operations/tests/support/applications/deployment/installed-deployment-client.ts', 'framework/client/daemon/src/runtime.ts',
                 'framework/client/core/src/entry/client-core.ts', 'framework/shared/plugin-isolation/plugin-worker.ts'],
         tests=list(UPGRADE_TESTS),
         follow_imports=['framework/client/daemon/src/runtime.ts', 'framework/client/core/src/entry/client-core.ts', 'framework/shared/plugin-isolation/plugin-worker.ts'],
         reason='Retired process-fixture changes and actual Daemon/Core process entries select the current OS-level Installer matrix and retain their transitive inputs.'),
    dict(inputs=['framework/client/core/src/entry/client-core.ts'],
         tests=['framework/tests/integration/client/core-supervision-trace.test.ts'], follow_imports=True,
         reason='The supervision trace test launches a real child Core through Daemon; its process entry and transitive imports affect both selection and evidence.'),
    dict(inputs=[PLATFORM_TESTS['linux'], LINUX_NODE_SUPERVISOR_TEST, 'framework/tests/support/client/linux-install-container.ts',
                 'framework/tests/fixtures/client/linux-client-install/Dockerfile', 'framework/client/installation/src/*.sh',
                 'framework/client/installation/src/native/linux-process-runner.go',
                 'framework/client/installation/src/*.ts', 'engineering/release/build/package.ts',
                 'engineering/release/build/context.ts', 'engineering/release/build/component-artifact.ts',
                 'engineering/release/build/targets/client-*.ts', 'engineering/release/assemble-bootstrap.ts',
                 'operations/tests/support/applications/deployment/platform-mechanism-plan.ts', 'framework/client/core/src/runtime.ts',
                 'framework/client/daemon/src/runtime.ts', 'framework/client/gateway/src/server.ts']
                + [f'src/client/cli/management/{name}.ts' for name in (
                    'systemd', 'posix-processes', 'installation', 'execute', 'lifecycle',
                    'assets', 'lock', 'probe', 'process', 'service-definition', 'commands', 'journal', 'observe-local')],
         tests=['engineering/tests/integration/release/client-package-layout.test.ts'],
         platform_tests={'linux': [PLATFORM_TESTS['linux'], LINUX_NODE_SUPERVISOR_TEST]}, checks=['package'],
         follow_imports=['framework/client/core/src/runtime.ts', 'framework/client/daemon/src/runtime.ts', 'framework/client/gateway/src/server.ts', 'framework/client/cli/src/management/*.ts'],
         reason='Linux installation validates root and ordinary users and upgrades from a stock WebIDE container with the packaged process runner.'),
    dict(inputs=['framework/shared/file-lock/file-lock.ts', 'framework/tests/integration/client/installation/file-lock.test.ts'],
         platform_tests={platform: ['framework/tests/integration/client/installation/file-lock.test.ts'] for platform in ('linux', 'windows', 'macos')},
         reason='A real compiled Worker consumes the kernel lock with copied Windows environment casing; exclusive ownership and release must hold on every OS.'),
    dict(inputs=['framework/client/installation/src/platform-command.ts'],
         tests=['framework/tests/integration/client/installation/platform-command.test.ts',
                *UPGRADE_TESTS], checks=['package'],
         reason='The command test bundles and spawns the dispatcher to load immutable CLI/installer programs; the installed runtime test starts the selected Runner through it.'),
    dict(inputs=['engineering/release/build/plugin.ts', 'engineering/release/build/package.ts', 'engineering/development/dev-plugin.ts',
                 'engineering/release/publish-release.ts', 'engineering/tests/fixtures/release/**'],
         tests=['business/tests/integration/owner-delivery/owner-delivery.test.ts'],
         reason='The Owner delivery test launches the generic build, development and publication CLIs with an actual external pack module and verifies Core/Service installation and upgrade.'),
    dict(inputs=['business/third-party/wetty/**', 'business/third-party/fixtures/terminal.json'],
         tests=['engineering/tests/integration/architecture/plugin-source-layout.test.ts',
                'framework/tests/unit/sdk/plugin-sdk.test.ts',
                'framework/tests/integration/client/native-plugin-transport.test.ts'],
         reason='Removing the WeTTY sample must preserve third-party source classification, SDK admission and terminal transport independently of the sample.'),
    dict(inputs=['engineering/release/publication-batch-cli.ts'],
         tests=['engineering/tests/integration/release/publication-batch.test.ts'],
         reason='Batch tests execute the real migration CLI in a child process and validate catalog visibility.'),
    dict(inputs=['framework/client/installation/src/*-start.*', 'framework/client/installation/src/*-desktop.*',
                 'framework/client/installation/src/install.*', 'framework/client/installation/src/icode-teams-client.service',
                 'framework/client/installation/src/desktop.ts', 'framework/client/cli/src/management/installation.ts'],
         tests=['framework/tests/unit/client/application/client-paths.test.ts'],
         reason='Client path tests read native launchers and their desktop/metadata delegates, and exercise installed Runner ownership.'),
    dict(inputs=['framework/client/installation/src/client-install-cli.ts'],
         tests=['framework/tests/system/client/client-install-cli.test.ts'],
         reason='The test bundles and launches this CLI entry through a real child process and HTTP download.'),
    dict(inputs=['engineering/release/assemble-bootstrap-cli.ts'],
         tests=['engineering/tests/integration/release/client-package-layout.test.ts'], checks=['package'],
         reason='The package layout test launches the assembly CLI and checks its actual output files.'),
    dict(inputs=['operations/tests/fixtures/applications/deployment/windows-install-archive.ps1', 'framework/tests/integration/client/installation/install-transport-archive.test.ts', 'framework/client/installation/src/install.ps1'],
         platform_tests={'windows': ['framework/tests/integration/client/installation/install-transport-archive.test.ts']},
         reason='The archive preflight test launches this PowerShell script against the actual installer function.'),
    dict(inputs=['operations/tests/fixtures/applications/deployment/windows-install-recovery.ps1', 'operations/tests/integration/applications/deployment/install-recovery.test.ts', 'framework/client/installation/src/install.ps1', 'framework/client/installation/src/uninstall.ps1'],
         platform_tests={'windows': [PLATFORM_TESTS['windows']]},
         reason='Retired shell recovery inputs select the native Windows Installer suite; recovery ownership now belongs to the independent Installer.'),
    dict(inputs=['engineering/architecture/source_comments.py', 'engineering/architecture/source-comments.mjs',
                 'engineering/tests/unit/architecture/test_source_comments.py'],
         checks=['source-comments-test'],
         reason='Source comment detection must distinguish directives and legal notices from explanatory comments and string data.'),
    dict(inputs=['engineering/architecture/docs.py', 'engineering/tests/unit/architecture/test_docs.py'],
         checks=['docs-test'],
         reason='Documentation validation has isolated link, anchor and command regression checks.'),

    dict(inputs=['framework/client/cli/src/index.ts', 'framework/client/cli/src/management/journal.ts', 'framework/client/cli/src/registry.ts'],
         tests=['framework/tests/integration/client/client-cli.test.ts', 'framework/tests/integration/client/installation/client-management-trace.test.ts'],
         reason='Public CLI tests spawn the TypeScript entry as a child process and validate primary command journals.'),
    dict(inputs=['framework/tests/support/client/management-trace-entry.ts', 'framework/client/cli/src/management/*.ts'],
         tests=['observability/tests/integration/telemetry/trace-flow.test.ts'],
         reason='Trace flow spawns the isolated management Node entry and checks real Core/Control delivery.'),
    dict(inputs=['README.md', 'CONTRIBUTING.md', 'docs/architecture/overview.md',
                 'framework/docs/business-plugin.md', '.agents/skills/architecture-self-check/SKILL.md',
                 'AGENTS.md'],
         tests=['engineering/tests/unit/architecture/architecture-boundaries.test.ts'], coverage='scan',
         reason='The existing document-link protection reads these specific authoritative documents.'),
    dict(inputs=['package.json', 'package-lock.json'],
         tests=['engineering/tests/integration/testing/test-runner.test.ts'], checks=['scope', 'package'],
         reason='Toolchain and locked runtime inputs invalidate all necessary file results in the CI plan.'),
    dict(inputs=['console/tests/integration/capacity/control-capacity.ts'],
         tests=['console/tests/integration/capacity/control-capacity.test.ts'], follow_imports=True,
         reason='The capacity smoke test launches this script against isolated Control state; sustained load remains a separate benchmark.'),
    dict(inputs=['src/**', 'business/**', 'framework/**', 'operations/**', 'observability/**', 'engineering/release/**', 'console/src/**'],
         tests=['engineering/tests/unit/architecture/architecture-boundaries.test.ts'],
         coverage='scan', reason='The architecture boundary test scans the complete source tree at runtime.'),
    dict(inputs=['console/src/index.ts'],
         tests=['operations/tests/integration/applications/deployment/server-platform.test.ts'],
         reason='The Control process entrypoint requires npm and permits only an explicit source-development local release directory; the suite validates actual process startup and catalog boundaries.'),
    dict(inputs=['framework/service/business-host/src/runtime/index.ts'],
         tests=['framework/tests/integration/business-host/service-pg.test.ts', 'business/tests/integration/account-access/service-identity.test.ts'],
         reason='The Service process entrypoint maps host infrastructure configuration into the business runtime boundary.'),
    dict(inputs=['framework/sdk/**', 'packages/plugin-sdk/**', 'business/foundation/*/contracts/**', 'business/foundation/*/src/contract.ts', 'framework/client/ui/src/contracts/assistant.ts', 'LICENSE', 'NOTICE', 'engineering/release/build/package-licenses.ts'],
         tests=['framework/tests/unit/sdk/plugin-sdk.test.ts',
                'engineering/tests/unit/architecture/layered-architecture.test.ts',
                'engineering/tests/unit/architecture/sdk-contract-guards.test.ts',
                'engineering/tests/unit/release/plugin-cli-stage2.test.ts'],
         reason='Changes to the unified plugin SDK or re-exported foundation/host contracts require running its contract, UI-token parity, layered-architecture purity, penetrating SDK abstraction guard and packed tarball consumer tests.'),
    dict(inputs=['engineering/architecture/sdk-contract-guards.ts', 'engineering/architecture/sdk-contract-policy.json', 'engineering/architecture/sdk-contract-baseline.json'],
         tests=['engineering/tests/unit/architecture/sdk-contract-guards.test.ts'],
         reason='SDK contract purity rules, ownership policy and debt ratchet baseline are verified by synthetic fixtures, framework/sdk control checks and live workspace assertions.'),
    dict(inputs=['engineering/architecture/layered-architecture-guards.ts'],
         tests=['engineering/tests/unit/architecture/layered-architecture.test.ts',
                'engineering/tests/unit/architecture/sdk-contract-guards.test.ts'],
         reason='Stage 1 layered architecture guard helpers are validated by layered-architecture and SDK contract guard fixtures and live workspace checks.'),
    dict(inputs=['engineering/architecture/sdk-node-exports.ts'],
         tests=['engineering/tests/unit/architecture/layered-architecture.test.ts'],
         reason='SDK Node export restriction rules are validated by positive/negative fixtures and live workspace checks.'),
    dict(inputs=['engineering/architecture/sdk-node-policy.json'],
         tests=['engineering/tests/unit/architecture/architecture-boundaries.test.ts',
                'engineering/tests/unit/architecture/layered-architecture.test.ts',
                'engineering/tests/unit/architecture/lint-gates.test.ts'],
         reason='Changes to Node SDK policy affect source ownership, SDK export guards and lint gates together.'),
    dict(inputs=['engineering/architecture/internal-packages-policy.json', 'packages/internal-*/**'],
         tests=['engineering/tests/unit/architecture/architecture-boundaries.test.ts',
                'engineering/tests/unit/architecture/layered-architecture.test.ts',
                'engineering/tests/unit/architecture/sdk-contract-guards.test.ts',
                'engineering/tests/unit/architecture/lint-gates.test.ts'],
         reason='Changes to internal domain packages affect source ownership, SDK purity, foundation-internal backdoor guards and lint gates together.'),
    dict(inputs=['engineering/architecture/stage2-deployment-guards.ts', 'engineering/architecture/external-plugin-guard.ts'],
         tests=['engineering/tests/unit/architecture/stage2-guards.test.ts'],
         reason='Stage 2 external plugin and deployment hardcoding guard rules are validated by positive/negative fixtures and live workspace checks.'),
    dict(inputs=['packages/plugin-cli/**'],
         tests=['engineering/tests/unit/architecture/stage2-guards.test.ts',
                'engineering/tests/unit/release/plugin-cli-stage2.test.ts',
                'engineering/tests/unit/testing/plugin-cli-harness.test.ts',
                'engineering/tests/integration/release/stage2-multirepo-closed-loop.test.ts'],
         reason='Changes to @icode-teams/plugin-cli require running Guard 6/7 checks, CLI build/check/pack/sign, harness and Stage 2 multi-repo closed-loop tests.'),
    dict(inputs=['examples/third-party-plugin-template/**'],
         tests=['engineering/tests/unit/architecture/stage2-guards.test.ts',
                'engineering/tests/unit/release/plugin-cli-stage2.test.ts'],
         reason='Changes to the third-party plugin scaffold require verifying Guard 6 external plugin compliance and plugin-cli build/check compatibility.'),
    dict(inputs=['engineering/testing/project-testing/contracts/**'],
         tests=['engineering/tests/unit/security/security-dfx.test.ts',
                'engineering/tests/unit/release/component-version-refresh.test.ts'],
         reason='Project testing contract changes require running its security DFX and version-refresh unit suites.'),
    dict(inputs=['framework/shared/plugin-isolation/isolated-plugin.ts', 'framework/shared/plugin-isolation/plugin-worker.ts'],
         tests=['framework/tests/integration/business-host/plugin-isolation.test.ts',
                'framework/tests/integration/business-host/plugin-lifecycle.test.ts',
                'engineering/tests/integration/release/bundled-worker-runtime.test.ts'],
         plugin_tests=True,
         reason='Native plugins execute through the shared dynamic plugin hosts.'),
    dict(inputs=['framework/shared/plugin-isolation/plugin-worker.ts'],
         tests=['business/tests/integration/data-platform/data-platform-capture.test.ts'], follow_imports=True,
         reason='The receiver report disposal regression loads the actual Worker and its observation producer through IsolatedPlugin.'),
    dict(inputs=['framework/service/business-host/src/host/host.ts'],
         tests=['framework/tests/integration/business-host/plugin-isolation.test.ts',
                'framework/tests/integration/business-host/plugin-lifecycle.test.ts'],
         platform_tests={platform: ['framework/tests/integration/business-host/plugin-isolation.test.ts'] for platform in ('windows', 'macos')},
         plugin_pack='server-pack.ts',
         reason='The Service plugin host loads server plugin bundles.'),
    dict(inputs=['framework/client/plugins/src/bundle-host.ts'],
         tests=['framework/tests/integration/business-host/plugin-isolation.test.ts',
                'framework/tests/integration/business-host/plugin-lifecycle.test.ts'],
         plugin_pack='client-pack.ts',
         reason='The Core plugin host loads client plugin bundles.'),
    dict(inputs=['framework/tests/integration/business-host/plugin-isolation.test.ts'],
         platform_tests={platform: ['framework/tests/integration/business-host/plugin-isolation.test.ts'] for platform in ('windows', 'macos')},
         reason='The changed Worker and Service/Core host contract must run on each native Node platform.'),
    dict(inputs=['business/foundation/*/manifest.json', 'business/domain/*/manifest.json', 'business/foundation/*/pack.ts', 'business/domain/*/pack.ts',
                 'framework/client/core/examples/extensions/samples/**'],
         tests=['engineering/tests/integration/release/client-package-layout.test.ts'], checks=['package'],
         reason='Plugin manifests, packers and sample assets contribute to packaged artifacts.'),
    dict(inputs=['engineering/release/build/package.ts', 'engineering/release/build/context.ts',
                 'engineering/release/build/component-artifact.ts', 'engineering/release/build/targets/client-*.ts'],
         tests=['engineering/tests/integration/release/client-package-layout.test.ts'],
         platform_tests={
             'windows': [*WINDOWS_INSTALL_TESTS, 'framework/tests/integration/business-host/plugin-isolation.test.ts'],
             'macos': [PLATFORM_TESTS['macos'], 'framework/tests/integration/business-host/plugin-isolation.test.ts'],
         }, checks=['package'],
         reason='The common package assembly produces artifacts consumed by both platform installers.'),
    dict(inputs=['framework/client/installation/src/*.ts'],
         tests=['framework/tests/integration/client/installation/client-management-trace.test.ts',
                'framework/tests/integration/client/installation/client-command-install.test.ts',
                'framework/tests/integration/client/client-service-adapters.test.ts',
                'engineering/tests/integration/release/client-package-layout.test.ts'],
         platform_tests={'windows': [*WINDOWS_INSTALL_TESTS],
                         'macos': [PLATFORM_TESTS['macos']]}, checks=['package'],
         reason='Client command installation and desktop entrypoints execute packaged management code and require real platform installation coverage.'),
    dict(inputs=['framework/client/installation/src/*.ps1',
                 'framework/client/installation/src/native/windows-control-pipe.go'],
         tests=['engineering/tests/integration/release/client-package-layout.test.ts'],
         platform_tests={'windows': [*WINDOWS_INSTALL_TESTS,
                                     'framework/tests/integration/business-host/plugin-isolation.test.ts']},
         reason='PowerShell and native Go control-pipe assets are packaged and exercised by Windows installation tests.',
         checks=['package']),
    dict(inputs=['framework/client/installation/src/*.sh', 'framework/client/installation/src/posix-*.sh',
                 'framework/client/installation/src/native/darwin-process-runner.go'],
         tests=['engineering/tests/integration/release/client-package-layout.test.ts', 'framework/tests/integration/client/installation/client-management-trace.test.ts'],
         platform_tests={'macos': [PLATFORM_TESTS['macos'],
                                   'framework/tests/integration/business-host/plugin-isolation.test.ts']},
         reason='POSIX and native Go process-runner assets are packaged and exercised by macOS installation tests.',
         checks=['package']),
    *[dict(inputs=[test], platform_tests={'windows': [test, 'framework/tests/integration/business-host/plugin-isolation.test.ts']}, checks=['package'],
           reason='This native Windows scenario consumes the packaged client artifacts.')
      for test in WINDOWS_INSTALL_TESTS],
    dict(inputs=['framework/tests/support/client/windows-client-install-scenario.ts', 'framework/tests/support/client/windows-command.ts'],
         platform_tests={'windows': [*WINDOWS_INSTALL_TESTS,
                                     'framework/tests/integration/business-host/plugin-isolation.test.ts']},
         checks=['package'], reason='Shared Windows native helpers affect every installation scenario.'),
    dict(inputs=[PLATFORM_TESTS['macos']],
         platform_tests={'macos': [PLATFORM_TESTS['macos'],
                                   'framework/tests/integration/business-host/plugin-isolation.test.ts']},
         checks=['package'], reason='The changed macOS test consumes packaged client artifacts.'),
    dict(inputs=['operations/applications/deployment/install/server/nginx.conf', 'operations/applications/deployment/install/server/compose.yaml',
                 'operations/applications/deployment/install/server/*.service', 'operations/applications/deployment/install/server/*.sh'],
         tests=['operations/tests/system/applications/deployment/business-ingress.test.ts'],
         checks=['docker'],
         reason='Control deployment assets are exercised through the deployment boundary.'),
    dict(inputs=['operations/applications/deployment/install/server/deploy-server-stack.sh'],
         tests=['operations/tests/integration/applications/deployment/server-ssh-arguments.test.ts'],
         reason='The SSH entrypoint sends a command string that the remote shell reparses; execute both package modes and malformed argument rejection.'),
    dict(inputs=['operations/applications/deployment/install/server/compose.yaml'],
         tests=['engineering/tests/integration/release/server-package-layout.test.ts'],
         reason='The packaged Compose template is asserted by the release layout test through a file read the import graph cannot see; a removed or unstable hostname must invalidate that assertion.'),
    dict(inputs=['operations/applications/deployment/monitoring/**'],
         tests=['operations/tests/integration/applications/deployment/monitoring-assets.test.ts'],
         reason='Monitoring templates, alert rules, dashboard, remote verification and deployment entrypoints are executed by the operator flow and asserted by the monitoring contract test.'),
    dict(inputs=['framework/client/installation/src/*.service'],
         tests=['framework/tests/integration/client/custom-extension-host.test.ts'], checks=['package'],
         reason='Client service definitions launch packaged extension processes.'),
    dict(inputs=['framework/client/core/examples/extensions/samples/**', 'framework/client/core/examples/extensions/sample-source.ts'],
         tests=['framework/tests/integration/client/custom-extension-host.test.ts',
                'framework/tests/system/ui/extensions-closure.test.ts'],
         reason='Extension assets are loaded dynamically from generated artifacts or HTTP.'),
    dict(inputs=['business/foundation/account-access/src/client/index.ts',
                 'business/foundation/account-access/src/service/index.ts'], follow_imports=True,
         tests=['business/tests/integration/team-groups/service-groups.test.ts'],
         reason='Team groups consume account projections through runtime plugin IDs.'),
    dict(inputs=['engineering/testing/test_scope.py', 'engineering/testing/scope/**',
                 'engineering/architecture/pack-dependencies.mjs', 'engineering/architecture/type-inputs.mjs',
                 'engineering/architecture/runtime-dependencies.mjs', 'engineering/architecture/runtime-inputs.json',
                 'engineering/testing/runtime_inputs.py', 'engineering/testing/artifact-consumers.json',
                 'engineering/architecture/migration-paths.json', 'engineering/architecture/source-path-map.json',
                 'engineering/testing/control-test-scopes.json',
                 'engineering/tests/unit/testing/test_test_scope.py',
                 'engineering/tests/unit/testing/test_ci_protocol_schema.py',
                 'engineering/tests/unit/ci/test_self_hosted_runners.py',
                 'engineering/testing/evidence_inputs.py', 'engineering/testing/ci_evidence.py',
                 'engineering/testing/evidence/**', 'engineering/testing/ci-protocol.schema.json',
                 'engineering/tests/unit/testing/test_ci_evidence.py',
                 'engineering/ci/ci_history.py', 'engineering/ci/history/**', 'engineering/ci/ci_wait.py',
                 'engineering/architecture/change_facts.py',
                 'engineering/ci/self-hosted/**',
                 '.github/workflows/trusted-pr-scheduler.yml',
                 '.dependency-cruiser.cjs', '.gitattributes', '.gitignore',
                 'tsconfig.json'],
         checks=['scope'],
         reason='The scope selector and its dependency/configuration surface are self-tested.'),
    dict(inputs=['engineering/testing/test-quarantine.json'], checks=['scope'],
         reason='The planner filters quarantined suites; registry changes must rerun the scope self-test that proves filtering, expiry and lane handling.'),
    dict(inputs=['engineering/testing/coverage.mjs', 'engineering/testing/run-tests.mjs', 'engineering/testing/test-reporter.mjs',
                 'engineering/testing/test-targets.json', 'engineering/testing/test-suites.json', '.github/workflows/targeted-test.yml'],
         tests=['engineering/tests/integration/testing/test-runner.test.ts'], checks=['scope'],
         reason='The shared test runner, failure reporter and focused workflow are tested together.'),
    dict(inputs=['eslint.config.mjs', 'engineering/architecture/check-style-tokens.mjs',
                 'engineering/tests/unit/architecture/lint-gates.test.ts'],
         tests=['engineering/tests/unit/architecture/lint-gates.test.ts', 'engineering/tests/integration/testing/test-runner.test.ts'],
         reason='The lint gates are exercised by dedicated positive/negative fixture tests and gate-wiring assertions.'),
    dict(inputs=['engineering/release/install-control-cli.mjs',
                 'engineering/release/install-control-cli.d.mts'],
         tests=['console/tests/integration/management/control-cli-skill.test.ts',
                'engineering/tests/unit/release/catalog-reader.test.ts',
                'business/tests/integration/team-collaboration/team-collaboration-release-contract.test.ts'],
         reason='The Control CLI installer contract is exercised as executable code and keeps exact-version, registry, catalog-reader and packed-guidance boundaries.'),
    dict(inputs=['.agents/skills/teams-resource-upgrade/**'],
         platform_tests={platform: ['business/tests/integration/agent-resources/skill-native-application.test.ts',
                                    'business/tests/integration/agent-resources/resource-library-lifecycle.test.ts',
                                    'business/tests/integration/agent-resources/resource-application-status.test.ts']
                         for platform in ('linux', 'windows')},
         reason='The portable offline upgrade Skill owns its subprocess locks and recovery journal; Linux and Windows exercise conversion, resumed/rolled-back commits, resource lifecycle and the client legacy gate.'),
    dict(inputs=['business/domain/teams-assistant/src/client/ui/index.tsx',
                 'business/tests/integration/teams-assistant/assistant-ui.fixture.tsx'], follow_imports=True,
         tests=['business/tests/integration/teams-assistant/assistant-ui.test.ts'],
         reason='The global assistant is loaded through browser blob modules; Chromium exercises the actual UI fixture, generic slot and provider regions.'),
    dict(inputs=['business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx',
                 'business/domain/collaboration-workflow/src/client/ui/shared-workflow-library.tsx',
                 'business/domain/collaboration-workflow/src/client/ui/assistant-shared-authoring.tsx',
                 'business/domain/collaboration-workflow/src/client/ui/assistant-workflow.tsx',
                 'business/domain/collaboration-workflow/src/client/ui/assistant-page.ts',
                 'business/foundation/account-access/src/contract.ts',
                 'packages/internal-collab-ui/src/assistant-pages.ts',
                 'framework/client/ui/src/styles.ts',
                 'framework/client/ui/src/ui-state-runtime.ts'], follow_imports=True,
         tests=['business/tests/integration/collaboration-workflow/authoring.test.ts'],
         reason='The authoring Chromium fixtures compile real canvas, assistant and UI-state entries from inline esbuild strings; retain their actual import closure.'),
    dict(inputs=['business/domain/teams-assistant/src/client/index.ts',
                 'business/domain/teams-assistant/src/contract.ts'],
         tests=['business/tests/integration/teams-assistant/assistant-plugin.test.ts'],
         reason='The assistant business module and portable contract are packed into an artifact and loaded by the production Worker host.'),
    dict(inputs=['.agents/skills/teams-configuration/**', '.agents/skills/teams-collaboration/**',
                 'engineering/testing/agent-efficiency/**',
                 'business/tests/support/agent-efficiency/**',
                 'business/tests/support/configuration/**',
                 'business/tests/support/teams-assistant/native-scenarios.ts',
                 'business/domain/collaboration-workflow/src/client/**',
                 'business/domain/collaboration-workflow/src/service/template-directory.ts',
                 'business/domain/team-collaboration/src/client/task-configuration*',
                 'business/domain/team-collaboration/src/client/task-kernel-cli*',
                 'business/domain/team-collaboration/src/service/task-kernel-read.ts',
                 'business/domain/team-collaboration/src/service/task-kernel.ts',
                 'business/foundation/agent-execution/src/client/*prompt*',
                 'packages/plugin-sdk/src/foundation/agent-runtime/work-invocation.ts'],
         tests=['business/tests/integration/collaboration-workflow/configuration-query.test.ts',
                'engineering/tests/unit/testing/agent-efficiency.test.ts',
                'business/tests/integration/team-collaboration/task-kernel-contracts.test.ts',
                'business/tests/integration/team-collaboration/task-kernel-rich-service.test.ts',
                'business/tests/integration/agent-execution/native-coordinator.test.ts'],
         reason='Both Skill entries, directed help, compact summaries and prompt/invocation inputs retain deterministic efficiency/behavior checks; paid native measurement is opt-in and never runs in CI.'),
    dict(inputs=['.agents/skills/teams-collaboration/**', '.agents/skills/teams-configuration/**',
                 '.agents/skills/requirement-discussion/SKILL.md',
                 'engineering/release/skills/teams-collaboration.json',
                 'engineering/release/skills/teams-configuration.json',
                 'business/domain/collaboration-workflow/examples/feature.collaboration.txt',
                 'business/domain/collaboration-workflow/examples/research.collaboration.txt',
                 'business/domain/collaboration-workflow/contracts/contract.ts',
                 'business/domain/collaboration-workflow/src/shared/sdk.d.ts'],
         tests=['business/tests/integration/agent-resources/builtin-skill-sync.test.ts'],
         checks=['scope', 'package'],
         reason='Builtin Skill packing recursively reads both Skill trees and their declarations, plus four copied workflow attachments; the packing, Store and sync regression retains these actual bytes.'),
    dict(inputs=['.agents/skills/teams-configuration/**'],
         tests=['business/tests/integration/collaboration-workflow/authoring.test.ts',
                'business/tests/integration/collaboration-workflow/client.test.ts'],
         checks=['scope', 'package'],
         reason='Configuration guidance is packaged with the workflow contract and used by the workflow authoring client.'),
    dict(inputs=['.gitattributes', '.github/workflows/pr.yml',
                 '.github/actions/setup-ci-lane/**', '.github/actions/teardown-ci-lane/**',
                 '.github/workflows/targeted-test.yml', 'engineering/testing/evidence_inputs.py',
                 'engineering/testing/ci_evidence.py', 'engineering/testing/evidence/**',
                 'engineering/testing/run-tests.mjs', 'engineering/testing/test-reporter.mjs'],
         platform_tests={'windows': ['framework/tests/integration/business-host/plugin-isolation.test.ts'],
                         'macos': ['framework/tests/integration/business-host/plugin-isolation.test.ts']},
         reason='CI execution and runner changes exercise platform contracts without invoking installers.'),
    dict(inputs=['.github/workflows/pr.yml', 'AGENTS.md',
                 '.agents/skills/architecture-self-check/SKILL.md',
                 '.agents/skills/review-teams-plugins/SKILL.md'],
         tests=['engineering/tests/integration/testing/test-runner.test.ts'],
         checks=['scope'],
         reason='The PR workflow and review skill are governance inputs invoked by the repository test gate.'),
    dict(inputs=['engineering/development/*.ts', 'framework/client/core/src/entry/*.ts', 'framework/client/daemon/src/entry/*.ts'],
         tests=['engineering/tests/unit/architecture/architecture-boundaries.test.ts',
                UPGRADE_TESTS[0]],
         reason='Development entrypoints assemble the same client and server runtime boundaries.'),
    dict(inputs=['framework/client/installation/src/component-runner.ts'], follow_imports=True,
         tests=['framework/tests/integration/client/client-process.test.ts',
                'framework/tests/integration/client/installation/runner-enrollment.test.ts',
                'framework/tests/unit/client/application/client-paths.test.ts',
                'engineering/tests/unit/architecture/fallback-behavior.test.ts'], checks=['package'],
         platform_tests={'linux': list(UPGRADE_TESTS), 'windows': list(WINDOWS_INSTALL_TESTS), 'macos': [PLATFORM_TESTS['macos']]},
         reason='The production Runner owns Daemon/Gateway child processes and is packaged for every client platform.'),
    dict(inputs=['tests/fixtures/hold-runner-retry.mjs'],
         tests=['framework/tests/integration/client/client-process.test.ts'],
         reason='The legacy retry fixture belonged to client process supervision tests.'),
    dict(inputs=['business/tests/fixtures/data-platform/ui-telemetry-stub.ts'],
         tests=['business/tests/integration/data-platform/data-platform-client.test.ts'],
         reason='The client integration test bundles the plugin UI with this telemetry test double substituted in through an esbuild resolve callback, so the fixture is a runtime input of that test rather than an import edge.'),
    dict(inputs=['framework/client/installation/src/bootstrap-client.ts'],
         tests=['operations/tests/integration/applications/deployment/bootstrap-client.test.ts',
                'operations/tests/integration/devices/bootstrap-enrollment.test.ts'], checks=['package'], follow_imports=True,
         reason='The bootstrap installer executes this generated client configuration entrypoint.'),
    dict(inputs=['framework/client/installation/src/install.sh'],
         tests=list(UPGRADE_TESTS), checks=['package'],
         reason='The unified matrix executes the public POSIX bootstrap and independent Installer through actual OS jobs.'),
    dict(inputs=['framework/client/installation/src/install.sh', 'framework/client/installation/src/install.ps1', 'framework/client/installation/src/windows-desktop.ps1'],
         tests=['operations/tests/integration/applications/deployment/bootstrap-scripts.test.ts'], checks=['package'],
         reason='Static platform guards read these installer and desktop scripts.'),
    dict(inputs=['engineering/release/publish-bootstrap.sh', 'engineering/release/build/check-runtime.ts',
                 'engineering/release/bootstrap-manifest.ts'],
         tests=['engineering/tests/integration/release/client-package-layout.test.ts',
                'engineering/tests/integration/release/npm-publication.test.ts',
                'engineering/tests/integration/release/incremental-publication.test.ts'], checks=['package'],
         reason='The bootstrap publisher assembles runtime transports for full and incremental publication.'),
    dict(inputs=['engineering/release/publish-release.ts'],
         tests=['engineering/tests/integration/release/client-package-layout.test.ts'], checks=['package'],
         reason='The generic publisher commits the platform BOM exercised by package layout tests.'),
    dict(inputs=['operations/applications/deployment/install/server/server-updater.ts',
                 'operations/applications/deployment/install/server/install-server.ts',
                 'operations/applications/deployment/install/server/env-file.ts'],
         tests=['operations/tests/integration/applications/deployment/server-platform.test.ts',
                'engineering/tests/integration/release/server-package-layout.test.ts'], checks=['package'],
         reason='The external host runtime applies full installations and Control-issued host component updates.'),
    dict(inputs=['engineering/release/archive/**'],
         tests=['business/tests/integration/agent-management/icode-archive-worker.test.ts',
                'engineering/tests/integration/release/server-package-layout.test.ts'], checks=['package'],
         reason='The independent Chrys Archive Worker, systemd unit and Nginx boundary are published as shared Archive installation assets.'),
    dict(inputs=['engineering/release/archive/**', 'engineering/release/archive/icode-archive-storage.*', 'engineering/release/archive/icode-archive-backup.*',
                 '.github/workflows/publish-release.yml'],
         tests=['engineering/tests/integration/release/archive-storage.test.ts'],
         reason='Archive retention, deployment reference export, backup failures and the publisher lock are exercised by the storage behavior suite.'),
    dict(inputs=['.github/workflows/publish-release.yml', '.github/workflows/publish-server-image.yml',
                 'operations/applications/deployment/install/server/Dockerfile.prebuilt',
                 'operations/applications/deployment/install/server/Dockerfile.prebuilt.dockerignore', 'operations/applications/deployment/install/server/bootstrap-business-plugins.ts',
                 'deploy/service/.gitkeep', 'tools/release/publish-agent-management.sh',
                 'tools/release/publish-agent-management.ts', 'tools/release/publish-business-scope.sh',
                 'tools/release/publish-feature.ts', 'tools/release/publish-server-platform.ts',
                 'engineering/release/dispatch-release.ts', 'engineering/release/release-feedback.ts',
                 'engineering/release/release-result.ts'],
         tests=['engineering/tests/integration/release/server-package-layout.test.ts',
                'engineering/tests/integration/release/release-feedback.test.ts'], checks=['package'],
         reason='The unified release workflow and server bundle test cover the current entry and removed legacy entrypoints.'),
    dict(inputs=['engineering/tests/unit/release/test_archive_storage.py', 'engineering/release/archive/archive_storage.py'],
         checks=['archive-test'],
         reason='Archive storage behavior, locking and failure handling remain covered by the Python self-test.'),
    dict(inputs=['observability/tests/integration/telemetry/observability.ts'],
         checks=['observe-benchmark'],
         reason='The observability benchmark retains its existing latency, memory and CPU thresholds.'),
    dict(inputs=['operations/applications/deployment/install/server/Dockerfile.prebuilt',
                 'engineering/release/registry/prepare.sh', 'engineering/release/registry/write-notices.mjs'],
         tests=['operations/tests/unit/applications/deployment/offline-infra-bundle.test.ts'],
         reason='Offline infrastructure tests check both runtime build stages and generate registry notices from the staged files.'),
    dict(inputs=['operations/applications/deployment/install/server/offline/**',
                 'engineering/release/export-release-bundle.ts',
                 'engineering/release/import-release-bundle.ts',
                 'engineering/release/src/offline-release-bundle.ts'],
         tests=['engineering/tests/unit/release/offline-release-bundle.test.ts',
                'operations/tests/unit/applications/deployment/offline-infra-bundle.test.ts',
                'operations/tests/unit/applications/deployment/offline-private-plugin-coexistence.test.ts'],
         follow_imports=True,
         reason='Offline enterprise release bundle tooling and built-in offline registry stack are validated by fast unit contract gates in PR checks.'),
    dict(inputs=['engineering/architecture/fallback-exceptions.json'],
         tests=['engineering/tests/unit/architecture/fallback-policy.test.ts'],
         reason='Fallback exception records are verified by the fallback policy test.'),
]

BOUNDARY_PATTERNS = {
    'dynamic import': re.compile(r'\bimport\s*\(\s*[^\'\"]'),
    'Worker': re.compile(r'\bnew\s+Worker\s*\('),
    'child process': re.compile(r'\b(?:spawn|fork|execFile)\s*\('),
    'HTTP boundary': re.compile(r'\b(?:fetch|createServer|request)\s*\('),
    'runtime file': re.compile(r'\b(?:readFile|copyFile|cp)\s*\('),
}

CONTROL_SCOPES = 'engineering/testing/control-test-scopes.json'
MIGRATION_PATHS = 'engineering/architecture/migration-paths.json'


def git(root, *args, text=True):
    return subprocess.check_output(['git', '-C', str(root), *args], stderr=subprocess.PIPE,
                                   text=text, encoding='utf-8' if text else None, env=dict(os.environ))


def changed_files(root, base, committed=False):
    commands = [('diff', '--name-only', '-z', '--no-renames', f'{base}...HEAD')]
    if not committed:
        commands += [('diff', '--name-only', '-z', '--no-renames', 'HEAD'),
                     ('diff', '--cached', '--name-only', '-z', '--no-renames', 'HEAD'),
                     ('ls-files', '--others', '--exclude-standard', '-z')]
    files = set()
    for command in commands:
        files.update(git(root, *command).split('\0'))
    return sorted(files - {''})


def documentation(path):
    p = Path(path)
    return (p.name.endswith('.example') or '.example.' in p.name
            or ((path.startswith('docs/') or p.parts[0] in {'business', 'framework', 'operations',
                                                            'observability', 'engineering', 'console'}
                 and 'docs' in p.parts[1:-1]) and p.suffix.lower() in {'.md', '.txt', '.rst', '.html', '.png'})
            or path in {'README.md', 'README.zh.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md'}) \
        and p.name not in {'AGENTS.md', 'SKILL.md'}


def parse_version_declarations(source):
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('Duplicate version declaration key: ' + key)
            result[key] = value
        return result
    return json.loads(source, object_pairs_hook=unique_object)


def _matches(path, patterns):
    return any(fnmatch.fnmatchcase(path, pattern) for pattern in patterns)


_path_matcher = ContextVar('plan_path_matcher', default=None)


@contextmanager
def path_match_cache():
    token = _path_matcher.set(lru_cache(maxsize=65536)(_matches))
    try:
        yield
    finally:
        _path_matcher.reset(token)


def matches(path, patterns):
    matcher = _path_matcher.get()
    return matcher(path, tuple(patterns)) if matcher is not None else _matches(path, patterns)


def root_configuration(root, base, files):
    inputs = sorted(set(files) & {'package.json', 'package-lock.json', 'tsconfig.json'})
    result = {'globalInputs': inputs, 'scripts': [], 'kind': 'global' if inputs else 'none'}
    if 'package.json' not in inputs:
        return result
    merge_base = git(root, 'merge-base', base, 'HEAD').strip()
    before = json.loads(git(root, 'show', f'{merge_base}:package.json'))
    after = json.loads((root / 'package.json').read_text())
    if not isinstance(before, dict) or not isinstance(after, dict):
        raise ValueError('Package configuration must be an object')
    for package in (before, after):
        scripts = package.get('scripts', {})
        if not isinstance(scripts, dict) or any(not isinstance(value, str) or not value.strip() for value in scripts.values()):
            raise ValueError('Package scripts must contain nonempty commands')
    changed = {key for key in before.keys() | after.keys()
               if key not in before or key not in after or before[key] != after[key]}
    known = {'name', 'private', 'version', 'type', 'main', 'module', 'exports', 'imports', 'bin', 'types',
             'scripts', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
             'peerDependenciesMeta', 'overrides', 'engines', 'devEngines', 'packageManager', 'workspaces',
             'os', 'cpu', 'libc', 'config', 'files', 'publishConfig', 'license', 'description', 'repository'}
    if changed - known:
        raise ValueError('Unclassified package fields: ' + ', '.join(sorted(changed - known)))
    old_scripts, new_scripts = before.get('scripts', {}), after.get('scripts', {})
    result['scripts'] = sorted(name for name in old_scripts.keys() | new_scripts.keys()
                               if old_scripts.get(name) != new_scripts.get(name))
    if inputs == ['package.json'] and (not changed or
            changed == {'scripts'} and result['scripts'] == ['test:pr']):
        result.update(globalInputs=[], kind='scripts' if changed else 'formatting')
    return result


def changed_dependencies(root, base):
    merge_base = git(root, 'merge-base', base, 'HEAD').strip()
    previous = json.loads(git(root, 'show', f'{merge_base}:package.json'))
    current = json.loads((root / 'package.json').read_text())
    changed = set()
    for section in ('dependencies', 'devDependencies'):
        before, after = previous.get(section, {}), current.get(section, {})
        changed.update(name for name in before.keys() | after.keys()
                       if before.get(name) != after.get(name))
    return changed


def changed_package_scripts(root, base):
    merge_base = git(root, 'merge-base', base, 'HEAD').strip()
    previous = json.loads(git(root, 'show', f'{merge_base}:package.json'))
    current = json.loads((root / 'package.json').read_text())
    return previous.get('scripts', {}) != current.get('scripts', {})


def read_migration_paths(root):
    path = root / MIGRATION_PATHS
    if not path.is_file():
        if any((root / owner).exists() for owner in ('business', 'framework', 'operations',
                                                      'observability', 'engineering', 'console')):
            raise ValueError('Migration mapping is missing from the organized repository')
        return {}
    mapping = json.loads(path.read_text())
    if len(set(value for value in mapping.values() if value is not None)) != sum(
            value is not None for value in mapping.values()):
        raise ValueError('Migration mapping has duplicate targets')
    resolved = {}
    for old, new in mapping.items():
        if (root / old).exists():
            raise ValueError(f'Invalid migration path: {old} -> {new}')
        seen = {old}
        while new in mapping:
            if new in seen:
                raise ValueError(f'Migration mapping has a cycle: {old}')
            seen.add(new)
            new = mapping[new]
        if new is not None and not (root / new).is_file():
            raise ValueError(f'Invalid migration path: {old} -> {new}')
        resolved[old] = new
    return resolved


def read_control_scopes(root):
    path = root / CONTROL_SCOPES
    if not path.exists():
        return None
    value = json.loads(path.read_text())
    if set(value) != {'version', 'composition', 'modules', 'tests'} or value['version'] != 1:
        raise ValueError('Invalid Control coverage registry schema')
    if value['composition'] != 'console/src/server.ts' or not isinstance(value['modules'], dict) or not isinstance(value['tests'], dict):
        raise ValueError('Invalid Control composition coverage')
    domains = set(value['modules'].values())
    if not domains or any(not isinstance(domain, str) or not domain for domain in domains):
        raise ValueError('Control coverage domains must be nonempty strings')
    source_map_path = root / 'engineering/architecture/source-path-map.json'
    source_map = json.loads(source_map_path.read_text()) if source_map_path.is_file() else None
    for module in value['modules']:
        recognized = (module.startswith('src/control/') if source_map is None
                      else source_map.get(module, '').startswith('control/'))
        if not recognized or not (root / module).is_file() or '..' in Path(module).parts:
            raise ValueError(f'Invalid Control coverage module: {module}')
    for test, coverage in value['tests'].items():
        test_root = test.startswith('tests/') if source_map is None else any(
            test.startswith(f'{owner}/tests/') for owner in ('business', 'framework', 'operations',
                                                              'observability', 'engineering', 'console'))
        if not test_root or not test.endswith('.test.ts') or not (root / test).is_file():
            raise ValueError(f'Invalid Control coverage test: {test}')
        if set(coverage) != {'excludes', 'reason'} or not isinstance(coverage['excludes'], list) or not coverage['reason'] or not set(coverage['excludes']) <= domains:
            raise ValueError(f'Invalid Control coverage ownership: {test}')
    return value


def registered_platform_scopes(root):
    registry = root / 'engineering/testing/test-targets.json'
    targets = json.loads(registry.read_text()) if registry.is_file() else {}
    names = {'linux': 'linux', 'win32': 'windows', 'darwin': 'macos'}
    scopes = {}
    for test, target in targets.items():
        if 'platforms' not in target:
            continue
        platforms = target['platforms']
        if (not isinstance(platforms, list) or not platforms
                or any(not isinstance(p, str) or p not in names for p in platforms)
                or len(set(platforms)) != len(platforms) or 'platform' in target):
            raise ValueError('Invalid registered platform scope: ' + test)
        scopes[test] = {names[p] for p in platforms}
    return scopes


def test_platform(path):
    if path == 'business/tests/integration/agent-management/macos-terminal-launch.test.ts':
        return 'macos'
    if path in WINDOWS_INSTALL_TESTS or path in WINDOWS_PLATFORM_TESTS:
        return 'windows'
    for platform, test in PLATFORM_TESTS.items():
        if path == test:
            return platform
    return 'linux'
