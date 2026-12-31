# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import hashlib
import json
import os
import re
import shlex
from datetime import date
from pathlib import Path

from engineering.testing.ci_environment import (
    environment_identity,
    environments_equal,
    runtime_environment,
    unit_environments_equal,
)
from engineering.testing.container_inputs import CONSUMERS
from engineering.testing.evidence_inputs import (
    FINGERPRINT_VERSION,
    decode as decode_inputs,
    encode as encode_inputs,
    input_manifest,
    input_state_digest,
    plan_digest,
    read as read_inputs,
    require_fingerprint_version,
)
from engineering.testing.test_scope import HANDOVER_TEST, LINUX_NODE_SUPERVISOR_TEST

SCHEMA = 1
CI_PROTOCOL = 11
RUNTIME = 'v24.14.1'
BUILD_ENV = (
    'ICODE_SAMPLE_VERSION', 'ICODE_AGENT_MANAGEMENT_VERSION', 'ICODE_ACCOUNT_VERSION',
    'ICODE_TEAM_GROUPS_VERSION', 'ICODE_PLATFORM_VERSION', 'ICODE_AUTH_VERSION',
    'ICODE_CLIENT_CONFIGURATION_VERSION', 'ICODE_RELEASE_PLAN_FILE', 'NODE_OPTIONS', 'TZ',
)
PLATFORMS = {
    'linux': ('linux', ['self-hosted', 'Linux', 'X64', 'icode-linux']),
    'windows': ('win32', ['self-hosted', 'Windows', 'X64', 'icode-windows-native-v1']),
    'macos': ('darwin', 'macos-15'),
}
HOSTED_RUNNERS = {'linux': 'ubuntu-latest', 'windows': 'windows-latest', 'macos': 'macos-15'}
SELF_HOSTED_ENVIRONMENT = json.loads(
    (Path(__file__).resolve().parents[2] / 'ci/self-hosted/environment.json').read_text(encoding='utf-8')
)['environmentVersion']

ARTIFACT_FILES = [f'dist/components/{component}/artifact.json' for component in (
    'client-daemon', 'client-core', 'client-web-gateway', 'client-ui', 'client-cli', 'client-installer'
)] + ['dist/platform/bom.json']
LINUX_INSTALL_TEST = 'framework/tests/system/client/linux-client-install.test.ts'
LINUX_INSTALL_IMAGE = 'node:24.14.1-bookworm-slim'
SERVER_PACKAGE_TEST = 'engineering/tests/integration/release/server-package-layout.test.ts'
CLIENT_PACKAGE_TEST = 'engineering/tests/integration/release/client-package-layout.test.ts'
L2_ARTIFACT_TESTS = frozenset({CLIENT_PACKAGE_TEST, SERVER_PACKAGE_TEST})
L2_DELIVERY_TESTS = L2_ARTIFACT_TESTS | {'operations/tests/integration/applications/deployment/host-updater-v3.test.ts'}
L2_DELIVERY_WORKFLOW = '.github/workflows/main-delivery.yml'
DOCKER_RESOURCE_INPUTS = {
    'engineering/testing/service-pg.ts',
    LINUX_NODE_SUPERVISOR_TEST,
    'operations/tests/system/applications/deployment/client-upgrade.test.ts',
    'framework/tests/support/client/linux-install-container.ts',
    'business/tests/integration/agent-management/icode-archive-ownership.test.ts',
    'operations/tests/support/deployment/server-journey.ts',
    'engineering/tests/support/release/produce-release.ts',
    'engineering/tests/system/release/publication-matrix-adapter.ts',
    'engineering/tests/system/release/publication-matrix-image.ts',
    'engineering/tests/system/release/publication-matrix-native.ts',
    'operations/tests/system/applications/deployment/single-host-server-components-e2e.test.ts',
    SERVER_PACKAGE_TEST,
    *CONSUMERS,
}
PRODUCT_COMBINATION_TEST = 'operations/tests/system/applications/deployment/product-combination-upgrade.test.ts'
UNIFIED_UPGRADE_TEST = 'operations/tests/system/applications/deployment/client-upgrade.test.ts'
ARTIFACT_TESTS = (
    UNIFIED_UPGRADE_TEST, LINUX_INSTALL_TEST, LINUX_NODE_SUPERVISOR_TEST,
    'framework/tests/system/client/windows-client-install.test.ts',
    'framework/tests/system/client/windows-client-multi-instance.test.ts',
    'framework/tests/system/client/windows-client-node-install.test.ts',
    'framework/tests/system/client/windows-client-replacement.test.ts', 'framework/tests/system/client/macos-client-install.test.ts',
    CLIENT_PACKAGE_TEST, SERVER_PACKAGE_TEST, HANDOVER_TEST,
)

CAPACITY_TEST = 'console/tests/integration/capacity/control-component-capacity.test.ts'
CAPACITY_TESTS = (
    'console/tests/integration/capacity/control-capacity.test.ts', CAPACITY_TEST,
    'console/tests/integration/capacity/control-component-capacity-on.test.ts',
    'console/tests/integration/capacity/control-component-capacity-fault.test.ts',
)
QUARANTINE_FILE = 'engineering/testing/test-quarantine.json'

COMPONENT_RUNTIME_TEST = 'framework/tests/system/client/client-component-runtime.test.ts'
COMPONENT_CAPABILITY_TEST = 'framework/tests/system/client/client-component-capability.test.ts'
COMPONENT_HANDOFF_TEST = 'framework/tests/system/client/client-component-handoff.test.ts'
COMPONENT_EDITING_TEST = 'framework/tests/system/client/client-component-editing.test.ts'
COMPONENT_RUNTIME_TESTS = (COMPONENT_RUNTIME_TEST, COMPONENT_CAPABILITY_TEST, COMPONENT_HANDOFF_TEST, COMPONENT_EDITING_TEST)
PUBLICATION_DIRECTORY = 'dist/client-update-publication'
PUBLICATION_COMMAND = ['node', '--import', 'tsx', 'engineering/tests/support/release/produce-client-publication.ts', PUBLICATION_DIRECTORY]
PUBLICATION_KEY = 'check:' + shlex.join(PUBLICATION_COMMAND)
PRODUCT_PUBLICATION_DIRECTORY = 'dist/product-update-publication'
PRODUCT_PUBLICATION_COMMAND = ['node', '--import', 'tsx', 'engineering/tests/support/release/produce-product-publication.ts', PRODUCT_PUBLICATION_DIRECTORY]
PRODUCT_PUBLICATION_KEY = 'check:' + shlex.join(PRODUCT_PUBLICATION_COMMAND)
PUBLICATIONS = {
    'publication': dict(key=PUBLICATION_KEY, command=PUBLICATION_COMMAND, directory=PUBLICATION_DIRECTORY,
                        manifest='dist/ci-publication.json', artifact='verified-client-publication',
                        consumers=COMPONENT_RUNTIME_TESTS, lane='upgrade'),
    'product-publication': dict(key=PRODUCT_PUBLICATION_KEY, command=PRODUCT_PUBLICATION_COMMAND,
                        directory=PRODUCT_PUBLICATION_DIRECTORY, manifest='dist/ci-product-publication.json',
                        artifact='verified-product-publication', consumers=(PRODUCT_COMBINATION_TEST,), lane='product'),
}
PUBLICATION_KEYS = {value['key']: name for name, value in PUBLICATIONS.items()}
PUBLICATION_CONSUMERS = {test: name for name, value in PUBLICATIONS.items() for test in value['consumers']}
REGISTRY_REPLAY_TEST = 'engineering/tests/integration/release/manual-release-acceptance.test.ts'

BROWSER_TESTS = {
    *PUBLICATION_CONSUMERS, 'framework/tests/system/client/client-event-recovery.test.ts', 'console/tests/system/management/coordinated-console.test.ts',
    'business/tests/integration/agent-execution/native-host.test.ts',
    'framework/tests/system/client/plugin-market-closure.test.ts', 'framework/tests/system/client/local-plugin-closure.test.ts', 'business/tests/integration/data-access/data-access-ui.test.ts', 'framework/tests/integration/ui/ui-shell-contracts.test.ts',
    'business/tests/integration/agent-management/agent-lifecycle-ui.test.ts', 'business/tests/integration/agent-management/icode-ui.test.ts',
}
METADATA_PLAN_STEPS = (
    'Set up job', 'Run actions/checkout@v6', 'Verify workflow and executor protocol before dispatch',
    'Load base validator from the workflow revision', 'Verify authoritative PR base before dispatch',
    'Check complete diff whitespace before dispatch', 'Verify qualified self-hosted environment',
    'Validate PR scenario declaration before tests', 'Archive rejected PR declaration', 'Classify complete PR',
    'Run npm ci --no-audit', 'Plan and resolve verified evidence', 'Run ./.github/actions/ci-storage',
    'Post Load base validator from the workflow revision', 'Post Run actions/checkout@v6', 'Complete job',
)
METADATA_GATE_STEPS = (
    'Set up job', 'Run actions/checkout@v6',
    'Prepare isolated gate workspace', 'Run ./.github/actions/ci-storage', 'Run actions/github-script@v8',
    'Run ./.github/actions/ci-storage', 'Run ./.github/actions/ci-storage',
    'Post Run actions/checkout@v6', 'Complete job',
)
QUALIFICATION_STEPS = (
    'Set up job', 'Prepare isolated qualification workspace', 'Checkout qualified input',
    'Materialize frozen merge candidate',
    'Verify qualified self-hosted environment', 'Download frozen qualification plan',
    'Resolve current Docker input digests', 'Archive qualification receipt',
    'Post Checkout qualified input', 'Complete job',
)
LANES = ('qualification', 'container', 'public', 'functional', 'capacity', 'build', 'publication', 'product-publication', 'install', 'upgrade', 'product', 'handover', 'browser', 'contract')
SCOPE_SELFTEST_KEY = 'check:python3 engineering/tests/unit/testing/test_test_scope.py'
EVIDENCE_SELFTEST_KEY = 'check:python3 engineering/tests/unit/testing/test_ci_evidence.py'
PUBLIC_SELFTESTS = {SCOPE_SELFTEST_KEY: 'public-scope', EVIDENCE_SELFTEST_KEY: 'public-evidence'}
WINDOWS_CONTRACT_SELFTESTS = {
    'engineering/tests/integration/testing/windows-dependencies.test.ts': 'contract-dependencies',
    'engineering/tests/integration/testing/windows-dependencies-reuse.test.ts': 'contract-dependencies-reuse',
    'engineering/tests/integration/testing/windows-dependencies-configuration.test.ts': 'contract-dependencies-configuration',
    'engineering/tests/integration/testing/windows-dependency-protection.test.ts': 'contract-dependency-protection',
    'engineering/tests/integration/testing/windows-job.test.ts': 'contract-host',
}
FUNCTIONAL_SHARDS = 8
PR_FUNCTIONAL_SHARDS = 4
BROWSER_SHARDS = 2
BROWSER_SPLIT_SECONDS = 90.0
PUBLIC_SHARDS = 1
PUBLIC_SPLIT_SECONDS = 60.0
WINDOWS_CONTRACT_SHARDS = 2
WINDOWS_CONTRACT_SPLIT_SECONDS = 120.0
FUNCTIONAL_SECONDS = {
    'business/tests/integration/account-access/account-access-oauth-login.test.ts': 5.4,
    'business/tests/integration/account-access/account-access.test.ts': 5.1,
    'business/tests/integration/account-access/account-avatar-storage.test.ts': 2.3,
    'business/tests/integration/account-access/account-avatar-timeout.test.ts': 2.4,
    'business/tests/integration/account-access/account-avatar-ui.test.ts': 1.2,
    'business/tests/integration/account-access/account-navigation-ui.test.ts': 1.7,
    'business/tests/integration/account-access/account-startup-gate.test.ts': 7.6,
    'business/tests/integration/account-access/account-store-pg.test.ts': 12.4,
    'business/tests/integration/account-access/enterprise-identity.test.ts': 18.3,
    'business/tests/integration/account-access/service-identity.test.ts': 17.6,
    'business/tests/integration/agent-execution/native-coordinator.test.ts': 8.1,
    'business/tests/integration/agent-execution/native-host.test.ts': 8.9,
    'business/tests/integration/agent-execution/native-ownership.test.ts': 10.1,
    'business/tests/integration/agent-execution/native-protocol.test.ts': 43.3,
    'business/tests/integration/agent-management/agent-adapter-ui.test.ts': 7.9,
    'business/tests/integration/agent-management/agent-lifecycle-ui.test.ts': 13.6,
    'business/tests/integration/agent-management/agent-management-observation.test.ts': 11.9,
    'business/tests/integration/agent-management/agent-native-files-ui.test.ts': 1.9,
    'business/tests/integration/agent-management/agent-native-files.test.ts': 0.5,
    'business/tests/integration/agent-management/agent-plugin-boundaries.test.ts': 11.9,
    'business/tests/integration/agent-management/agent-plugin-migration.test.ts': 0.4,
    'business/tests/integration/agent-management/agent-tool-capabilities.test.ts': 2.3,
    'business/tests/integration/agent-management/agent-tool-providers.test.ts': 14.9,
    'business/tests/integration/agent-management/codex-integration.test.ts': 0.8,
    'business/tests/integration/agent-management/codex-native-tabs-ui.test.ts': 2.3,
    'business/tests/integration/agent-management/directory-picker.test.ts': 0.4,
    'business/tests/integration/agent-management/icode-archive-ownership.test.ts': 0.9,
    'business/tests/integration/agent-management/icode-archive-worker.test.ts': 0.8,
    'business/tests/integration/agent-management/icode-bundles.test.ts': 5.6,
    'business/tests/integration/agent-management/icode-command-environment.test.ts': 3.0,
    'business/tests/integration/agent-management/icode-discovery.test.ts': 2.8,
    'business/tests/integration/agent-management/icode-feature-flow.test.ts': 9.2,
    'business/tests/integration/agent-management/icode-install-guide-ui.test.ts': 1.3,
    'business/tests/integration/agent-management/icode-local-configuration-ui.test.ts': 3.4,
    'business/tests/integration/agent-management/icode-local-configuration.test.ts': 10.9,
    'business/tests/integration/agent-management/icode-model-editor-ui.test.ts': 2.4,
    'business/tests/integration/agent-management/icode-model-editor.test.ts': 0.5,
    'business/tests/integration/agent-management/icode-release-catalog.test.ts': 0.8,
    'business/tests/integration/agent-management/icode-runtime.test.ts': 21.0,
    'business/tests/integration/agent-management/icode-skill-editor.test.ts': 2.4,
    'business/tests/integration/agent-management/icode-status-performance.test.ts': 0.4,
    'business/tests/integration/agent-management/icode-ui.test.ts': 3.2,
    'business/tests/integration/agent-management/icode-update-ui.test.ts': 1.3,
    'business/tests/integration/agent-management/icode-worker-lifecycle.test.ts': 1.2,
    'business/tests/integration/agent-management/native-adapters.test.ts': 10.8,
    'business/tests/integration/agent-management/opencode-adapter.test.ts': 2.2,
    'business/tests/integration/agent-management/opencode-configuration-ui.test.ts': 2.2,
    'business/tests/integration/agent-management/opencode-configuration.test.ts': 2.4,
    'business/tests/integration/agent-management/pi-configuration.test.ts': 0.4,
    'business/tests/integration/agent-management/pi-enabled-ui.test.ts': 2.0,
    'business/tests/integration/agent-management/unified-configuration.test.ts': 3.6,
    'business/tests/integration/agent-management/workflow-entry-card.test.ts': 2.9,
    'business/tests/integration/agent-resources/mcp-market.test.ts': 0.5,
    'business/tests/integration/agent-resources/native-templates.test.ts': 0.5,
    'business/tests/integration/agent-resources/resource-acquisition.test.ts': 4.5,
    'business/tests/integration/agent-resources/resource-application-dialog-ui.test.ts': 3.6,
    'business/tests/integration/agent-resources/resource-application-status.test.ts': 7.3,
    'business/tests/integration/agent-resources/resource-obtain-flow.test.ts': 2.5,
    'business/tests/integration/agent-resources/resource-pages.test.ts': 5.3,
    'business/tests/integration/agent-resources/resource-publication-ui.test.ts': 2.5,
    'business/tests/integration/agent-resources/resource-real-flow.test.ts': 8.9,
    'business/tests/integration/agent-resources/resource-service-host.test.ts': 2.1,
    'business/tests/integration/agent-resources/resource-sharing.test.ts': 0.9,
    'business/tests/integration/agent-resources/skill-market.test.ts': 0.5,
    'business/tests/integration/agent-resources/skill-native-application.test.ts': 0.7,
    'business/tests/integration/agent-runtime/pi-chat.test.ts': 1.6,
    'business/tests/integration/auth-management/auth-management-api-token.test.ts': 2.0,
    'business/tests/integration/auth-management/auth-management-contract.test.ts': 0.4,
    'business/tests/integration/auth-management/auth-management-oauth2.test.ts': 2.2,
    'business/tests/integration/client-configuration/client-configuration.test.ts': 18.8,
    'business/tests/integration/collaboration-workflow/authoring.test.ts': 12.9,
    'business/tests/integration/collaboration-workflow/draft-trial-ui.test.ts': 38.7,
    'business/tests/integration/data-access/data-access-auth.test.ts': 22.9,
    'business/tests/integration/data-access/data-access-bundle.test.ts': 1.3,
    'business/tests/integration/data-access/data-access-events-worker.test.ts': 36.0,
    'business/tests/integration/data-access/data-access-events.test.ts': 18.6,
    'business/tests/integration/data-access/data-access-flow.test.ts': 12.8,
    'business/tests/integration/data-access/data-access-query.test.ts': 12.7,
    'business/tests/integration/data-access/data-access-server.test.ts': 12.0,
    'business/tests/integration/data-access/data-access-storage.test.ts': 19.0,
    'business/tests/integration/data-access/data-access-sync.test.ts': 42.5,
    'business/tests/integration/data-access/data-access-tree.test.ts': 23.6,
    'business/tests/integration/data-access/data-access-ui.test.ts': 11.3,
    'business/tests/integration/data-platform/data-platform-agent-config.test.ts': 2.0,
    'business/tests/integration/data-platform/data-platform-archive.test.ts': 0.4,
    'business/tests/integration/code-attribution/data-platform-attribution.test.ts': 0.5,
    'business/tests/integration/data-platform/data-platform-body-transport.test.ts': 0.5,
    'business/tests/integration/data-platform/data-platform-capture.test.ts': 0.5,
    'business/tests/integration/data-platform/data-platform-client.test.ts': 12.7,
    'business/tests/integration/data-platform/data-platform-code-change.test.ts': 0.6,
    'business/tests/integration/data-platform/data-platform-hook-install.test.ts': 3.1,
    'business/tests/integration/data-platform/data-platform-hook-trigger.test.ts': 1.1,
    'business/tests/integration/data-platform/data-platform-ingest.test.ts': 0.3,
    'business/tests/integration/data-access/data-platform-internal-api.test.ts': 2.9,
    'business/tests/integration/session-management/data-platform-personal-ui.test.ts': 16.2,
    'business/tests/integration/data-platform/data-platform-sync-trigger.test.ts': 0.6,
    'business/tests/integration/data-platform/data-platform-upload.test.ts': 2.9,
    'business/tests/integration/data-platform/data-platform-workspace-state.test.ts': 0.9,
    'business/tests/integration/enterprise-connections/enterprise-ui.test.ts': 33.4,
    'business/tests/integration/environment-management/access.test.ts': 0.9,
    'business/tests/integration/environment-management/client-artifact.test.ts': 1.1,
    'business/tests/integration/environment-management/client-execution.test.ts': 1.6,
    'business/tests/integration/environment-management/huawei.test.ts': 0.3,
    'business/tests/integration/environment-management/local-source.test.ts': 0.4,
    'business/tests/integration/environment-management/server-host.test.ts': 2.0,
    'business/tests/integration/environment-management/ui-interaction.test.ts': 1.9,
    'business/tests/integration/hook-management/git-hook-registration.test.ts': 20.0,
    'business/tests/integration/hook-management/hook-configuration.test.ts': 1.5,
    'business/tests/integration/hook-management/hook-delivery.test.ts': 2.2,
    'business/tests/integration/hook-management/hook-handler-registration.test.ts': 1.5,
    'business/tests/integration/hook-management/hook-writer-registry.test.ts': 0.5,
    'business/tests/integration/hook-management/native-hook-registration.test.ts': 4.8,
    'business/tests/integration/owner-delivery/owner-delivery.test.ts': 11.8,
    'business/tests/integration/project-management/project-foundation.test.ts': 19.4,
    'business/tests/integration/project-management/project-lifecycle.test.ts': 13.6,
    'business/tests/integration/project-management/project-live.test.ts': 91.7,
    'business/tests/integration/project-management/project-ui.test.ts': 12.8,
    'business/tests/integration/scheduled-tasks/scheduled-tasks-boundaries.test.ts': 18.8,
    'business/tests/integration/scheduled-tasks/scheduled-tasks-contract.test.ts': 0.5,
    'business/tests/integration/scheduled-tasks/scheduled-tasks-install.test.ts': 1.7,
    'business/tests/integration/scheduled-tasks/scheduled-tasks-scheduler.test.ts': 0.4,
    'business/tests/integration/scheduled-tasks/scheduled-tasks-store.test.ts': 1.2,
    'business/tests/integration/scheduled-tasks/scheduled-tasks-ui.test.ts': 1.7,
    'business/tests/integration/team-collaboration/task-experience-live.test.ts': 149.2,
    'business/tests/integration/team-collaboration/task-session-client.test.ts': 12.0,
    'business/tests/integration/team-collaboration/task-session-host.test.ts': 45.8,
    'business/tests/integration/team-collaboration/task-sources-host.test.ts': 26.0,
    'business/tests/integration/team-collaboration/team-collaboration-delivery-host.test.ts': 15.3,
    'business/tests/integration/team-collaboration/team-collaboration-install.test.ts': 8.7,
    'business/tests/integration/team-groups/service-groups.test.ts': 13.2,
    'business/tests/integration/team-groups/team-groups-my.test.ts': 1.7,
    'business/tests/integration/team-groups/team-groups.test.ts': 12.0,
    'business/tests/integration/teams-assistant/assistant-ui.test.ts': 44.5,
    'business/tests/integration/tool-management/feature-bundle.test.ts': 6.3,
    'business/tests/integration/workflow-designer/acp.test.ts': 1.2,
    'business/tests/integration/workflow-designer/chat-registry.test.ts': 0.4,
    'business/tests/integration/workflow-designer/chat.test.ts': 1.5,
    'business/tests/integration/workflow-designer/directory.test.ts': 0.4,
    'business/tests/integration/workflow-designer/engine-channel.test.ts': 27.2,
    'business/tests/integration/workflow-designer/engine.test.ts': 1.3,
    'business/tests/integration/workflow-designer/entry-ui.test.ts': 11.3,
    'business/tests/integration/workflow-designer/graph-layout.test.ts': 0.4,
    'business/tests/integration/workflow-designer/guidance.test.ts': 0.5,
    'business/tests/integration/workflow-designer/markdown.test.ts': 0.4,
    'business/tests/integration/workflow-designer/orchestrator-ui.test.ts': 40.7,
    'business/tests/integration/workflow-designer/ownership.test.ts': 6.3,
    'business/tests/integration/workflow-designer/plugin-skeleton.test.ts': 0.9,
    'business/tests/integration/workflow-designer/preview-engine.test.ts': 0.4,
    'business/tests/integration/workflow-designer/preview.test.ts': 0.5,
    'business/tests/integration/workflow-designer/script-edit.test.ts': 0.4,
    'business/tests/integration/workflow-designer/script-generate.test.ts': 0.4,
    'business/tests/integration/workflow-designer/script-graph.test.ts': 0.4,
    'business/tests/integration/workflow-designer/script-parse.test.ts': 0.4,
    'business/tests/integration/workflow-designer/script-roundtrip.test.ts': 0.4,
    'business/tests/integration/workflow-designer/script-save.test.ts': 0.4,
    'business/tests/integration/workflow-designer/script-write.test.ts': 0.4,
    'business/tests/integration/workflow-designer/scripts-enter.test.ts': 1.0,
    'business/tests/integration/workflow-designer/scripts-store.test.ts': 1.0,
    'business/tests/integration/workflow-designer/ui-shell.test.ts': 2.0,
    'business/tests/integration/workflow-designer/workspace-channel.test.ts': 13.5,
    'business/tests/integration/workflow-designer/workspace-script.test.ts': 0.5,
    'check:npm run typecheck': 58.5,
    'check:python3 engineering/architecture/docs.py': 4.0,
    'check:python3 engineering/ci/check_workflows.py': 5.0,
    'check:python3 engineering/tests/unit/ci/test_pr_base.py': 2.0,
    'check:python3 engineering/tests/unit/ci/test_pr_candidates.py': 20.5,
    'check:python3 engineering/tests/unit/ci/test_self_hosted_runners.py': 1.4,
    'check:python3 engineering/tests/unit/ci/test_workflows.py': 18.0,
    'check:python3 engineering/tests/unit/testing/test_ci_evidence.py': 100.3,
    'check:python3 engineering/tests/unit/testing/test_container_inputs.py': 2.0,
    'check:python3 engineering/tests/unit/testing/test_test_scope.py': 78.5,
    'console/tests/system/management/client-update-console.test.ts': 43.9,
    'console/tests/system/management/coordinated-console.test.ts': 17.0,
    'console/tests/integration/capacity/control-small-scale.test.ts': 3.0,
    'console/tests/integration/management/control-admin-api.test.ts': 6.9,
    'console/tests/integration/management/control-cli-skill.test.ts': 52.4,
    'console/tests/integration/management/control-composition.test.ts': 1.3,
    'console/tests/integration/management/control-console.test.ts': 0.9,
    'console/tests/integration/management/control-initial-admin.test.ts': 11.6,
    'console/tests/integration/management/control-persistence.test.ts': 5.4,
    'console/tests/integration/management/control-platform-overview.test.ts': 1.2,
    'console/tests/integration/management/control-responsibilities.test.ts': 0.7,
    'console/tests/integration/management/control-server-overview.test.ts': 1.4,
    'console/tests/integration/management/control-version-comparison.test.ts': 0.4,
    'console/tests/integration/management/purpose-persistence.test.ts': 2.9,
    'console/tests/unit/avatar-routes.test.ts': 0.6,
    'engineering/tests/system/release/client-archive-publication.test.ts': 2.2,
    'engineering/tests/system/release/client-default-publication.test.ts': 61.4,
    'engineering/tests/system/release/feature-release-closure.test.ts': 19.1,
    'engineering/tests/integration/architecture/source-dependencies.test.ts': 65.0,
    'engineering/tests/integration/development/local-test-users.test.ts': 2.2,
    'engineering/tests/integration/release/actions-storage.test.ts': 0.3,
    'engineering/tests/integration/release/archive-publication-lock.test.ts': 1.0,
    'engineering/tests/integration/release/archive-storage.test.ts': 1.5,
    'engineering/tests/integration/release/bundled-npm-runtime.test.ts': 5.8,
    'engineering/tests/integration/release/bundled-worker-runtime.test.ts': 0.7,
    'engineering/tests/integration/release/component-candidate-recovery.test.ts': 23.4,
    'engineering/tests/integration/release/component-publication-batch.test.ts': 17.7,
    'engineering/tests/integration/release/consecutive-publication-proof.test.ts': 1.6,
    'engineering/tests/integration/release/environment-releases.test.ts': 5.5,
    'engineering/tests/integration/release/incremental-build-isolation.test.ts': 50.4,
    'engineering/tests/integration/release/incremental-control.test.ts': 17.9,
    'engineering/tests/integration/release/incremental-core-publication.test.ts': 47.7,
    'engineering/tests/integration/release/incremental-history.test.ts': 55.2,
    'engineering/tests/integration/release/incremental-installer-inputs.test.ts': 33.1,
    'engineering/tests/integration/release/incremental-plan.test.ts': 69.9,
    'engineering/tests/integration/release/incremental-publication.test.ts': 25.3,
    'engineering/tests/integration/release/incremental-scope.test.ts': 63.9,
    'engineering/tests/integration/release/manual-release-acceptance.test.ts': 1.6,
    'engineering/tests/integration/release/npm-artifacts.test.ts': 2.6,
    'engineering/tests/integration/release/npm-control-download.test.ts': 5.5,
    'engineering/tests/integration/release/npm-publication.test.ts': 64.0,
    'engineering/tests/integration/release/npm-release-catalog.test.ts': 2.7,
    'engineering/tests/integration/release/object-storage-declaration.test.ts': 0.4,
    'engineering/tests/integration/release/plugin-release-isolation.test.ts': 54.3,
    'engineering/tests/integration/release/publication-batch.test.ts': 4.2,
    'engineering/tests/integration/release/publication-matrix-harness.test.ts': 6.8,
    'engineering/tests/integration/release/release-feedback.test.ts': 4.4,
    'engineering/tests/integration/release/releases.test.ts': 1.5,
    'engineering/tests/integration/release/verdaccio.test.ts': 7.4,
    'engineering/tests/integration/release/verified-teams-catalog.test.ts': 0.6,
    'engineering/tests/integration/testing/container-input.test.ts': 0.8,
    'engineering/tests/integration/testing/flow-test-framework.test.ts': 9.8,
    'engineering/tests/integration/testing/runner-lifecycle.test.ts': 3.7,
    'engineering/tests/integration/testing/test-controls.test.ts': 0.4,
    'engineering/tests/integration/testing/test-evidence.test.ts': 0.7,
    'engineering/tests/integration/testing/test-resources.test.ts': 0.4,
    'engineering/tests/integration/testing/test-runner.test.ts': 9.6,
    'engineering/tests/integration/testing/windows-dependencies-configuration.test.ts': 10.0,
    'engineering/tests/integration/testing/windows-dependencies-reuse.test.ts': 21.7,
    'engineering/tests/integration/testing/windows-dependencies.test.ts': 15.6,
    'engineering/tests/unit/architecture/architecture-boundaries.test.ts': 31.0,
    'engineering/tests/unit/architecture/layered-architecture.test.ts': 5.0,
    'engineering/tests/unit/architecture/sdk-contract-guards.test.ts': 3.0,
    'engineering/tests/unit/architecture/stage2-guards.test.ts': 2.0,
    'engineering/tests/unit/architecture/fallback-behavior.test.ts': 4.3,
    'engineering/tests/unit/architecture/fallback-policy.test.ts': 3.8,
    'engineering/tests/unit/architecture/whitelist-policy.test.ts': 3.0,
    'engineering/tests/unit/architecture/lint-gates.test.ts': 1.7,
    'engineering/tests/unit/architecture/plugin-risk.test.ts': 1.0,
    'engineering/tests/unit/release/feature-release.test.ts': 0.4,
    'engineering/tests/unit/release/main-integration-workflow.test.ts': 102.8,
    'engineering/tests/unit/release/release-format.test.ts': 0.6,
    'engineering/tests/unit/release/release-request.test.ts': 10.4,
    'engineering/tests/unit/release/ui-api-release.test.ts': 0.4,
    'engineering/tests/unit/release/version-source.test.ts': 2.9,
    'engineering/tests/unit/testing/browser.test.ts': 1.7,
    'framework/tests/system/client/client-event-recovery.test.ts': 42.4,
    'framework/tests/system/client/client-install-cli.test.ts': 5.5,
    'framework/tests/system/client/plugin-market-closure.test.ts': 16.8,
    'framework/tests/system/client/skeleton.test.ts': 4.0,
    'framework/tests/system/ui/extensions-closure.test.ts': 7.7,
    'framework/tests/integration/business-host/background-job-lifecycle.test.ts': 23.3,
    'framework/tests/integration/business-host/content-stream.test.ts': 12.4,
    'framework/tests/integration/business-host/dependency-initialization.test.ts': 21.9,
    'framework/tests/integration/business-host/plugin-call-contracts.test.ts': 6.1,
    'framework/tests/integration/business-host/plugin-guards.test.ts': 1.1,
    'framework/tests/integration/business-host/plugin-isolation.test.ts': 47.3,
    'framework/tests/integration/business-host/plugin-lifecycle.test.ts': 10.1,
    'framework/tests/integration/business-host/plugin-resource-evidence.test.ts': 0.7,
    'framework/tests/integration/business-host/plugin-shapes.test.ts': 2.1,
    'framework/tests/integration/business-host/server-bootstrap.test.ts': 18.6,
    'framework/tests/integration/business-host/service-business-transport.test.ts': 6.3,
    'framework/tests/integration/business-host/service-pg.test.ts': 1.1,
    'framework/tests/integration/business-host/service-plugin-database.test.ts': 20.0,
    'framework/tests/integration/business-host/service-plugin-fs-storage.test.ts': 5.9,
    'framework/tests/integration/business-host/service-plugin-github.test.ts': 1.9,
    'framework/tests/integration/business-host/service-plugin-object-storage.test.ts': 3.2,
    'framework/tests/integration/client/client-cli.test.ts': 2.9,
    'framework/tests/integration/client/client-lifecycle.test.ts': 0.9,
    'framework/tests/integration/client/client-process.test.ts': 7.7,
    'framework/tests/integration/client/client-service-adapters.test.ts': 0.4,
    'framework/tests/integration/client/contracts.test.ts': 0.9,
    'framework/tests/integration/client/core-handover.test.ts': 12.3,
    'framework/tests/integration/client/core-identity.test.ts': 15.5,
    'framework/tests/integration/client/core-shutdown.test.ts': 2.0,
    'framework/tests/integration/client/core-signal-shutdown.test.ts': 2.2,
    'framework/tests/integration/client/core-supervision-trace.test.ts': 9.0,
    'framework/tests/integration/client/custom-extension-host.test.ts': 4.8,
    'framework/tests/integration/client/dependency-hosts.test.ts': 24.7,
    'framework/tests/integration/client/hook-delivery.test.ts': 1.2,
    'framework/tests/integration/client/hook-handler.test.ts': 2.0,
    'framework/tests/integration/client/installation/client-command-install.test.ts': 1.8,
    'framework/tests/integration/client/installation/client-environment.test.ts': 0.9,
    'framework/tests/integration/client/installation/client-install-download.test.ts': 0.8,
    'framework/tests/integration/client/installation/client-install-readiness.test.ts': 1.0,
    'framework/tests/integration/client/installation/client-installation-binding.test.ts': 0.6,
    'framework/tests/integration/client/installation/client-management-trace.test.ts': 4.9,
    'framework/tests/integration/client/installation/client-posix-command-install.test.ts': 1.8,
    'framework/tests/integration/client/installation/client-uninstall.test.ts': 1.5,
    'framework/tests/integration/client/installation/file-lock.test.ts': 0.4,
    'framework/tests/integration/client/installation/install-management-boundary.test.ts': 7.3,
    'framework/tests/integration/client/installation/install-plan-plugins.test.ts': 9.5,
    'framework/tests/integration/client/installation/install-transport-archive.test.ts': 0.8,
    'framework/tests/integration/client/installation/management-flow.test.ts': 0.7,
    'framework/tests/integration/client/installation/platform-command.test.ts': 4.6,
    'framework/tests/integration/client/installation/runner-enrollment.test.ts': 4.9,
    'framework/tests/integration/client/installation/startup-evidence.test.ts': 0.6,
    'framework/tests/integration/client/installation/windows-runtime-evidence.test.ts': 0.4,
    'framework/tests/integration/client/native-plugin-transport.test.ts': 0.5,
    'framework/tests/integration/client/plugins/host-dispatch.test.ts': 2.5,
    'framework/tests/integration/client/plugins/installation-operations.test.ts': 14.9,
    'framework/tests/integration/client/plugins/npm-plugin-package-validation.test.ts': 0.3,
    'framework/tests/integration/client/plugins/npm-plugin-package.test.ts': 7.7,
    'framework/tests/integration/client/plugins/peer-caller.test.ts': 1.6,
    'framework/tests/integration/client/plugins/plugin-market-gateway.test.ts': 1.2,
    'framework/tests/integration/client/plugins/plugin-usage-scope.test.ts': 0.4,
    'framework/tests/integration/client/plugins/published-plugin-install.test.ts': 41.0,
    'framework/tests/integration/client/updates/client-framework-compatible-upgrade.test.ts': 4.6,
    'framework/tests/integration/client/updates/core-recovery.test.ts': 19.2,
    'framework/tests/integration/client/updates/core-release.test.ts': 1.5,
    'framework/tests/integration/client/updates/local-dependent-batch-matrix.test.ts': 30.6,
    'framework/tests/integration/client/updates/platform-release.test.ts': 18.8,
    'framework/tests/integration/client/updates/platform-updates.test.ts': 17.3,
    'framework/tests/integration/gateway/lan-share.test.ts': 2.0,
    'framework/tests/integration/gateway/transfer.test.ts': 6.7,
    'framework/tests/integration/ui/notifications.test.ts': 0.3,
    'framework/tests/integration/ui/startup-slot.test.ts': 10.5,
    'framework/tests/integration/ui/teams-extensions-view.test.ts': 6.3,
    'framework/tests/integration/ui/ui-bundles.test.ts': 2.9,
    'framework/tests/integration/ui/ui-extensions.test.ts': 3.0,
    'framework/tests/integration/ui/ui-page-registry.test.ts': 1.2,
    'framework/tests/integration/ui/ui-regions.test.ts': 1.6,
    'framework/tests/integration/ui/ui-shell-contracts.test.ts': 82.0,
    'framework/tests/integration/ui/ui.test.ts': 7.5,
    'framework/tests/integration/ui/update-notifications.test.ts': 4.4,
    'framework/tests/unit/client/application/client-paths.test.ts': 9.8,
    'framework/tests/unit/client/application/client-test-ports.test.ts': 0.3,
    'framework/tests/unit/client/installation/client-installer.test.ts': 31.7,
    'framework/tests/unit/client/installation/platform-component-store.test.ts': 3.9,
    'framework/tests/unit/client/installation/stored-artifact-json.test.ts': 0.5,
    'framework/tests/unit/client/installation/stored-base64.test.ts': 0.6,
    'framework/tests/unit/client/plugins/npm-plugin-loading.test.ts': 0.8,
    'framework/tests/unit/client/updates/update-plan.test.ts': 0.4,
    'observability/tests/integration/diagnostics/feature-analysis-api.test.ts': 1.6,
    'observability/tests/integration/telemetry/browser-telemetry-isolation.test.ts': 2.5,
    'observability/tests/integration/telemetry/client-otlp-relay.test.ts': 1.7,
    'observability/tests/integration/telemetry/control-otlp.test.ts': 1.9,
    'observability/tests/integration/telemetry/logger.test.ts': 9.7,
    'observability/tests/integration/telemetry/observation-files.test.ts': 4.0,
    'observability/tests/integration/telemetry/server-observability.test.ts': 1.9,
    'observability/tests/integration/telemetry/telemetry-isolation.test.ts': 5.5,
    'observability/tests/integration/telemetry/telemetry-relay.test.ts': 3.3,
    'observability/tests/integration/telemetry/trace-flow.test.ts': 4.6,
    'observability/tests/unit/diagnostics/feature-analysis.test.ts': 0.3,
    'operations/tests/system/applications/deployment/business-ingress.test.ts': 1.8,
    'operations/tests/system/applications/deployment/full-closure.test.ts': 8.5,
    'operations/tests/system/applications/deployment/update-flow.test.ts': 6.8,
    'operations/tests/system/applications/deployment/updater-maintenance.test.ts': 2.5,
    'operations/tests/integration/applications/deployment/bootstrap-client.test.ts': 6.1,
    'operations/tests/integration/applications/deployment/bootstrap-plan.test.ts': 2.6,
    'operations/tests/integration/applications/deployment/bootstrap-scripts.test.ts': 0.4,
    'operations/tests/integration/applications/deployment/bootstrap-transaction.test.ts': 4.6,
    'operations/tests/integration/applications/deployment/business-deployment.test.ts': 2.0,
    'operations/tests/integration/applications/deployment/business-yaml.test.ts': 1.1,
    'operations/tests/integration/applications/deployment/change-set-planning.test.ts': 0.6,
    'operations/tests/integration/applications/deployment/change-set.test.ts': 21.0,
    'operations/tests/integration/applications/deployment/client-deployment.test.ts': 18.3,
    'operations/tests/integration/applications/deployment/client-install-plan.test.ts': 0.7,
    'operations/tests/integration/applications/deployment/component-deployment-behavior.test.ts': 7.8,
    'operations/tests/integration/applications/deployment/component-update.test.ts': 0.9,
    'operations/tests/integration/applications/deployment/control-catalog-singleflight.test.ts': 0.7,
    'operations/tests/integration/applications/deployment/control-component-operations.test.ts': 9.2,
    'operations/tests/integration/applications/deployment/control-server-tools.test.ts': 1.6,
    'operations/tests/integration/applications/deployment/coordinated-deployments.test.ts': 7.7,
    'operations/tests/integration/applications/deployment/coordinated-fixture-lifecycle.test.ts': 1.3,
    'operations/tests/integration/applications/deployment/cross-end-dependent-batch-upgrade.test.ts': 14.7,
    'operations/tests/integration/applications/deployment/cross-end-unrelated-fault-upgrade.test.ts': 40.4,
    'operations/tests/integration/applications/deployment/deployment-dependency-isolation.test.ts': 0.7,
    'operations/tests/integration/applications/deployment/deployment-history.test.ts': 0.5,
    'operations/tests/integration/applications/deployment/deployment-plan.test.ts': 0.8,
    'operations/tests/integration/applications/deployment/deployment-query.test.ts': 0.4,
    'operations/tests/integration/applications/deployment/deployment-scope-regression.test.ts': 8.2,
    'operations/tests/integration/applications/deployment/deployment-tool-push.test.ts': 0.7,
    'operations/tests/integration/applications/deployment/host-component-upgrade.test.ts': 7.9,
    'operations/tests/integration/applications/deployment/host-deployment-lifecycle.test.ts': 0.4,
    'operations/tests/integration/applications/deployment/host-deployment-recovery.test.ts': 1.3,
    'operations/tests/integration/applications/deployment/host-only-deployment.test.ts': 41.0,
    'operations/tests/integration/applications/deployment/host-updater-v3.test.ts': 1.3,
    'operations/tests/integration/applications/deployment/independent-batch-preparation-wait.test.ts': 46.2,
    'operations/tests/integration/applications/deployment/independent-batch-upgrade.test.ts': 43.8,
    'operations/tests/integration/applications/deployment/independent-local-recovery.test.ts': 25.0,
    'operations/tests/integration/applications/deployment/independent-task-interleaving.test.ts': 68.4,
    'operations/tests/integration/applications/deployment/install-recovery.test.ts': 30.7,
    'operations/tests/integration/applications/deployment/installation-isolation.test.ts': 0.7,
    'operations/tests/integration/applications/deployment/legacy-upgrade-entrypoints.test.ts': 2.0,
    'operations/tests/integration/applications/deployment/mac-test-release-e2e.test.ts': 4.3,
    'operations/tests/integration/applications/deployment/main-candidate.test.ts': 8.8,
    'operations/tests/integration/applications/deployment/main-client-waits.test.ts': 0.9,
    'operations/tests/integration/applications/deployment/platform-install-plan.test.ts': 2.7,
    'operations/tests/integration/applications/deployment/plugin-market-policy.test.ts': 0.3,
    'operations/tests/integration/applications/deployment/plugin-market-routes.test.ts': 0.5,
    'operations/tests/integration/applications/deployment/plugin-retirement.test.ts': 1.8,
    'operations/tests/integration/applications/deployment/production-bootstrap.test.ts': 1.9,
    'operations/tests/integration/applications/deployment/published-operation.test.ts': 0.4,
    'operations/tests/integration/applications/deployment/server-component-view.test.ts': 0.4,
    'operations/tests/integration/applications/deployment/server-platform.test.ts': 4.8,
    'operations/tests/integration/applications/deployment/server-release.test.ts': 3.6,
    'operations/tests/integration/applications/deployment/server-upgrade-batch.test.ts': 14.6,
    'operations/tests/integration/applications/deployment/server.test.ts': 2.4,
    'operations/tests/integration/applications/deployment/service-coordinated-switch.test.ts': 6.8,
    'operations/tests/integration/applications/deployment/service-execution-authority.test.ts': 3.2,
    'operations/tests/integration/applications/deployment/service-persistence.test.ts': 19.0,
    'operations/tests/integration/applications/deployment/service-single-component-matrix.test.ts': 15.9,
    'operations/tests/integration/applications/deployment/service-tool-inventory.test.ts': 2.0,
    'operations/tests/integration/applications/deployment/upgrade-matrix-regression.test.ts': 4.5,
    'operations/tests/integration/applications/version-comparison.test.ts': 1.9,
    'operations/tests/integration/applications/version-source-collection.test.ts': 1.5,
    'operations/tests/integration/devices/bootstrap-enrollment.test.ts': 2.1,
    'operations/tests/integration/devices/control-management.test.ts': 1.8,
    'operations/tests/integration/devices/core-management.test.ts': 2.1,
    'operations/tests/integration/devices/deployment-fleet-simulation.test.ts': 10.2,
    'operations/tests/integration/devices/remote-operations.test.ts': 5.6,
    'operations/tests/unit/applications/deployment/client-platform.test.ts': 0.6,
    'operations/tests/unit/applications/deployment/dependency-graph.test.ts': 0.4,
    'operations/tests/unit/applications/deployment/dependency-ranges.test.ts': 0.7,
}

COMMON_INPUTS = [
    'package.json', 'package-lock.json', 'tsconfig.json', '.dependency-cruiser.cjs',
    'engineering/testing/ci_evidence.py', 'engineering/testing/evidence/**',
    'engineering/testing/ci-protocol.schema.json',
    'engineering/testing/evidence_inputs.py', 'engineering/testing/ci_environment.py',
    'engineering/testing/container_inputs.py', 'engineering/testing/test_scope.py',
    'engineering/testing/scope/**',
    'engineering/testing/parallel_py_runner.py',
    'engineering/testing/runtime_inputs.py', 'engineering/testing/artifact-consumers.json',
    'engineering/architecture/runtime-dependencies.mjs', 'engineering/architecture/runtime-inputs.json',
    'engineering/testing/test-targets.json',
    '.github/workflows/pr.yml',
    '.github/actions/setup-ci-lane/**', '.github/actions/teardown-ci-lane/**',
    'engineering/ci/pr_local_gate.mjs', 'engineering/ci/self-hosted/windows-postgres.ps1',
    'engineering/ci/pr_candidate.py', 'engineering/ci/pr_run.py',
    'engineering/ci/ci_history.py', 'engineering/ci/history/**', 'engineering/ci/pr_base.py', 'engineering/ci/github_retry.py',
    'engineering/ci/pr_validation_check.py', 'engineering/ci/container_revalidation.py',
    '.github/actions/ci-storage/**', 'engineering/ci/storage/client.py',
    'engineering/ci/self-hosted/environment.json',
    'engineering/ci/self-hosted/verify-job-environment.py',
]
EXECUTION_ENTRIES = ['engineering/testing/run-tests.mjs', 'engineering/testing/test-reporter.mjs']

HISTORY_INPUTS = [
    'engineering/release/**', 'engineering/tests/integration/release/**',
    'engineering/tests/integration/architecture/source-dependencies.test.ts',
    'engineering/tests/unit/release/**',
    'engineering/tests/unit/testing/test_test_scope.py',
    'engineering/tests/unit/testing/test_ci_evidence.py',
    'operations/tests/integration/applications/deployment/deployment-scope-regression.test.ts',
]
TRUSTED_EXECUTOR_INPUTS = [*COMMON_INPUTS, *EXECUTION_ENTRIES]
TEST_ROOTS = ('business', 'framework', 'operations', 'observability', 'engineering', 'console')

WORKTREE_WRITABLE_TESTS = frozenset({
    'business/tests/integration/owner-delivery/owner-delivery.test.ts',
    'engineering/tests/integration/testing/flow-test-framework.test.ts',
    'engineering/tests/integration/testing/test-runner.test.ts',
    'engineering/tests/unit/architecture/lint-gates.test.ts',
    'framework/tests/integration/client/installation/startup-evidence.test.ts',
    'check:python3 engineering/tests/unit/ci/test_self_hosted_runners.py',
    'check:python3 engineering/tests/unit/testing/test_ci_evidence.py',
})
CONCURRENT_SERIAL_TESTS = frozenset({
    'framework/tests/integration/client/core-handover.test.ts',
    *WORKTREE_WRITABLE_TESTS,
})
BROWSER_SUPPORT_INPUTS = frozenset({
    'engineering/testing/browser.ts',
    'console/tests/support/contrast.ts',
    'operations/tests/support/deployment/client-journey.ts',
    'engineering/testing/ui-performance/measure.mjs',
})
_PLAYWRIGHT_PATTERN = re.compile(
    r"""(?:from\s+['"]playwright['"]|import\(\s*['"]playwright['"]\s*\)|chromium\.launch\s*\(|engineering/testing/browser\.js['"]|launchTestBrowser\s*\(|openTestPage\s*\()"""
)


def registered_tests(root, levels=('unit', 'integration', 'system')):
    return (path for scope in TEST_ROOTS for level in levels
            for path in (root / scope / 'tests' / level).rglob('*.test.ts'))


def quarantined_tests(root, today=None):
    path = Path(root) / QUARANTINE_FILE
    if not path.is_file():
        return {}
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError('invalid test quarantine registry')
    today = today or date.today()
    tests = {}
    for name, metadata in value.items():
        if not isinstance(name, str) or not isinstance(metadata, dict):
            raise ValueError('invalid test quarantine entry')
        if not {'reason', 'owner', 'expires'} <= set(metadata):
            raise ValueError(f'incomplete test quarantine entry: {name}')
        if not all(isinstance(metadata[key], str) and metadata[key].strip()
                   for key in ('reason', 'owner', 'expires')):
            raise ValueError(f'empty test quarantine field: {name}')
        try:
            expires = date.fromisoformat(metadata['expires'])
        except ValueError as error:
            raise ValueError(f'invalid test quarantine expiry: {name}') from error
        lanes = metadata.get('lanes', list(PLATFORMS))
        if (not isinstance(lanes, list) or not lanes
                or any(not isinstance(lane, str) or lane not in PLATFORMS for lane in lanes)):
            raise ValueError(f'invalid test quarantine lanes: {name}')
        if expires < today:
            continue
        tests[name] = {'lanes': set(lanes), 'reason': metadata['reason'],
                       'owner': metadata['owner'], 'expires': metadata['expires']}
    return tests


def unit_id(unit):
    return unit['platform'] + ':' + unit['key']


def unit_lane(unit):
    key = unit['key']
    if key == 'check:npm run package': return 'build'
    if key in PUBLICATION_KEYS: return PUBLICATION_KEYS[key]
    if key in CAPACITY_TESTS: return 'capacity'
    if key in PUBLICATION_CONSUMERS: return PUBLICATIONS[PUBLICATION_CONSUMERS[key]]['lane']
    if key == HANDOVER_TEST: return 'handover'
    if key == UNIFIED_UPGRADE_TEST: return 'upgrade'
    if key in ARTIFACT_TESTS or unit['command'][:3] == ['docker', 'pull', LINUX_INSTALL_IMAGE]: return 'install'
    if key in BROWSER_TESTS: return 'browser'
    if unit['platform'] != 'linux': return 'contract'
    return 'public' if unit.get('public') else 'functional'


def qualification_unit(unit):
    return (unit['platform'] == 'linux' and unit['command'] in
            (['docker', 'pull', LINUX_INSTALL_IMAGE], ['docker', 'pull', 'nginx:stable-alpine'])
            and unit['key'] == 'check:' + shlex.join(unit['command']))


def execution_commit(identity):
    return identity['candidate'] if 'candidate' in identity else identity['head']


def execution_runner_pool(platform, lane, runner_pool):
    if platform == 'windows':
        if runner_pool != 'self-hosted':
            raise ValueError('Windows CI requires the qualified self-hosted pool')
        return 'self-hosted'
    return 'hosted' if platform == 'macos' or platform == 'linux' and lane == 'handover' else runner_pool


def validate_runner_provenance(platform, environment, runner_pool='self-hosted'):
    if platform == 'windows' and runner_pool != 'self-hosted':
        raise ValueError('Windows CI requires the qualified self-hosted pool')
    if runner_pool == 'self-hosted' and platform in ('linux', 'windows'):
        if environment['selfHostedEnvironment'] != SELF_HOSTED_ENVIRONMENT:
            raise ValueError(f'Missing or mismatched self-hosted runner environment: expected {SELF_HOSTED_ENVIRONMENT}')
        if platform == 'windows' and environment.get('windowsNativeEnvironment') != 'icode-windows-native-2026.10.17.1':
            raise ValueError('Missing Windows single-worker interactive qualification')
    elif runner_pool not in ('self-hosted', 'hosted'):
        raise ValueError(f'Unknown runner pool: {runner_pool}')
    elif not environment['imageVersion']:
        raise ValueError('Missing GitHub-hosted runner image provenance')


def digest(value):
    return input_state_digest(value)


def write_json(path, value, *, compact_inputs=None):
    if compact_inputs is None:
        input_format = os.getenv('ICODE_CI_INPUT_FORMAT', 'expanded')
        if input_format not in ('expanded', 'catalog-v1'):
            raise ValueError('Unknown CI input format')
        compact_inputs = input_format == 'catalog-v1'
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(encode_inputs(value) if compact_inputs else value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temporary.replace(path)


def read_json(path):
    return read_inputs(path)


def artifact_hashes(root):
    return {path: hashlib.sha256((root / path).read_bytes()).hexdigest() for path in ARTIFACT_FILES}


def verify_artifact_files(root, files):
    if not isinstance(files, dict) or set(files) != set(ARTIFACT_FILES):
        raise ValueError('Incomplete installer artifact manifest')
    if files != artifact_hashes(root):
        raise ValueError('Installer artifact content mismatch')


def delivery_artifact_digest(root):
    dist = root / 'dist'
    hashes = {}
    for path in sorted(dist.rglob('*')):
        relative = path.relative_to(dist)
        if relative.parts[:2] == ('logs', 'operations') or relative.as_posix() == 'ci-artifacts.json':
            continue
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError('Unexpected package output: ' + str(path))
        if path.is_file():
            with path.open('rb') as stream:
                hashes[relative.as_posix()] = hashlib.file_digest(stream, 'sha256').hexdigest()
    if not hashes:
        raise ValueError('Package layout requires built outputs')
    return digest(hashes)


def publication_proof(root, artifact, publication_identity=None, *, producer='publication'):
    publication_identity = publication_identity or artifact['identity']
    path = root / PUBLICATIONS[producer]['directory'] / 'fixture.json'
    fixture = read_json(path)
    if fixture.get('schema') != 2 or fixture.get('sourceCommit') != execution_commit(publication_identity) or fixture.get('inputs') != artifact['files']:
        raise ValueError('Published fixture source or component artifacts mismatch')
    registry = fixture.get('registry', '')
    if not isinstance(registry, str) or not re.fullmatch(r'http://127\.0\.0\.1:([1-9][0-9]{3,4})/', registry) or not 1024 < int(registry.rsplit(':', 1)[1][:-1]) <= 65535:
        raise ValueError('Published fixture registry origin is invalid')
    if not isinstance(fixture.get('catalogRevision'), str) or not re.fullmatch(r'[0-9a-f]{64}', fixture['catalogRevision']):
        raise ValueError('Published fixture catalog revision is invalid')
    if fixture.get('catalogVersion') != '0.0.0-c' + fixture['catalogRevision']:
        raise ValueError('Published fixture catalog version does not match its batches-v1 revision')
    return {'producer': producer, 'source': publication_identity, 'artifactSource': artifact['identity'], 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}


def input_state(unit):
    return {'inputs': unit['inputs'], 'conditions': unit['conditions']}


def changed_execution_inputs(unit, result):
    before, after = result.get('inputState'), input_state(unit)
    if (not isinstance(before, dict) or set(before) != {'inputs', 'conditions'}
            or not all(isinstance(before[field], dict) for field in before)
            or digest(before) != result['fingerprint']):
        raise ValueError('Historical execution input manifest is missing or corrupt')
    old, new = before['inputs'], after['inputs']
    same = old == new
    return {'added': [] if same else sorted(new.keys() - old.keys()), 'removed': [] if same else sorted(old.keys() - new.keys()),
            'changed': [] if same else sorted(path for path in old.keys() & new.keys() if old[path] != new[path]),
            'conditions': sorted(field for field in before['conditions'].keys() | after['conditions'].keys()
                                 if before['conditions'].get(field) != after['conditions'].get(field))}


def validation_digest(requirements):
    normalized = []
    for item in requirements:
        normalized.append({**item, 'checks': sorted(item.get('checks', [])),
                           'tests': sorted(item['tests'], key=lambda ref: (ref['file'], ref['platform'], ref['name']))})
    normalized.sort(key=lambda item: json.dumps(item, sort_keys=True))
    return digest(normalized)


def execution_digest(requirements):
    return validation_digest([{key: value for key, value in item.items() if key != 'how'}
                              for item in requirements])


def selection_identity(plan):
    return digest({'protocol': CI_PROTOCOL, 'head': plan['identity']['head'], 'base': plan['identity']['base'],
                   'execution': execution_digest(plan['requirements']), 'runnerPool': plan.get('runnerPool'),
                   'full': plan.get('full'), 'controlCapacity': plan.get('controlCapacity'),
                   'excludedPlatforms': plan.get('excludedPlatforms', []),
                   **({key: plan[key] for key in ('mainReleaseScope', 'mainDeliveryUnits', 'mainFullReason')}
                      if 'mainReleaseScope' in plan else {}),
                   'units': sorted((unit_id(unit), unit['fingerprint']) for unit in plan['units'])})
