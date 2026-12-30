#!/usr/bin/env bash
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -euo pipefail
umask 022

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
input=${ICODE_SINGLE_HOST_SERVER_INPUT:-}
evidence=${ICODE_SINGLE_HOST_SERVER_EVIDENCE_DIR:-}

if [[ -z "$input" || "$input" != /* || ! -d "$input/ee04-ee05/registry-storage" ]]; then
  echo 'ICODE_SINGLE_HOST_SERVER_INPUT must be an absolute extracted publication input with ee04-ee05/registry-storage' >&2
  exit 2
fi
if [[ -z "$evidence" || "$evidence" != /* ]]; then
  echo 'ICODE_SINGLE_HOST_SERVER_EVIDENCE_DIR must be an absolute directory outside the repository' >&2
  exit 2
fi
case "$evidence/" in "$repo/"*) echo 'single-host evidence must remain outside the repository' >&2; exit 2;; esac
if [[ -d "$evidence" && -n "$(find "$evidence" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
  echo 'ICODE_SINGLE_HOST_SERVER_EVIDENCE_DIR must be absent or empty to prevent mixed evidence' >&2
  exit 2
fi
for command in docker git node python3 unzip; do command -v "$command" >/dev/null || { echo "$command is required" >&2; exit 2; }; done
docker compose version >/dev/null
docker info >/dev/null
for port in 18749 "${ICODE_SINGLE_HOST_CONTROL_PORT:-45930}" "${ICODE_SINGLE_HOST_BUSINESS_PORT:-45940}"; do
  if ss -H -ltn "sport = :$port" | grep -q .; then echo "task port is already in use: $port" >&2; exit 2; fi
done

mkdir -p "$evidence"
git -C "$repo" status --short >"$evidence/source-status.txt"
git -C "$repo" rev-parse HEAD >"$evidence/source-commit.txt"
hostname >"$evidence/hostname.txt"
docker version >"$evidence/docker-version.txt"
docker compose version >"$evidence/compose-version.txt"
cd "$repo"
node engineering/testing/check-test-postgres.mjs >"$evidence/postgres-target.json"
(cd "$repo" && npm run package -- --quiet) 2>&1 | tee "$evidence/package.log"

export ICODE_RUN_SINGLE_HOST_SERVER_E2E=true
export ICODE_SINGLE_HOST_SERVER_INPUT="$input"
export ICODE_SINGLE_HOST_SERVER_EVIDENCE="$evidence/b1s-result.json"
export ICODE_SINGLE_HOST_SERVER_UPDATER="${ICODE_SINGLE_HOST_SERVER_UPDATER:-$repo/dist/deploy/server-updater.js}"
export ICODE_SINGLE_HOST_SERVER_CLI="$repo/dist/control-cli/index.js"
test -f "$ICODE_SINGLE_HOST_SERVER_CLI"
sha256sum "$ICODE_SINGLE_HOST_SERVER_CLI" >"$evidence/control-cli-sha256.txt"
export ICODE_TEST_RESULTS="$evidence/test-results.json"
cd "$repo"
node engineering/testing/run-tests.mjs operations/tests/system/applications/deployment/single-host-server-components-e2e.test.ts 2>&1 | tee "$evidence/raw-test.log"
