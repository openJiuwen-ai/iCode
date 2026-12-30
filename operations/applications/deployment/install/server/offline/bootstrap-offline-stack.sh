#!/usr/bin/env bash
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -euo pipefail
umask 077

infra_bundle=""
infra_dir=""
state_root="/var/lib/icode-teams/offline"
deployment_root="/opt/icode-teams/offline"
bundled_pg=false
pg_url=""
database_url=""
public_origin=""
tls_cert=""
tls_key=""
ca_cert=""
self_signed=false
skip_docker_load=false
network_internal=false
project_name="icode-teams-offline"
http_port=""
checksums_file=""
registry_bind_port="14873"
control_bind_port="45830"
business_bind_port="45840"

usage() {
  echo "usage: bootstrap-offline-stack.sh (--infra-bundle FILE | --infra-dir DIR) (--bundled-pg | --pg-url URL | --database-url URL) --public-origin ORIGIN [--state-root DIR] [--deployment-root DIR] [--tls-cert FILE --tls-key FILE [--ca-cert FILE] | --self-signed] [--http-port PORT] [--project-name NAME] [--checksums FILE] [--network-internal] [--skip-docker-load]" >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --infra-bundle) infra_bundle=${2:?}; shift 2 ;;
    --infra-dir) infra_dir=${2:?}; shift 2 ;;
    --state-root) state_root=${2:?}; shift 2 ;;
    --deployment-root) deployment_root=${2:?}; shift 2 ;;
    --bundled-pg) bundled_pg=true; shift ;;
    --pg-url) pg_url=${2:?}; shift 2 ;;
    --database-url) database_url=${2:?}; shift 2 ;;
    --public-origin) public_origin=${2:?}; shift 2 ;;
    --tls-cert) tls_cert=${2:?}; shift 2 ;;
    --tls-key) tls_key=${2:?}; shift 2 ;;
    --ca-cert) ca_cert=${2:?}; shift 2 ;;
    --self-signed) self_signed=true; shift ;;
    --skip-docker-load) skip_docker_load=true; shift ;;
    --network-internal) network_internal=true; shift ;;
    --project-name) project_name=${2:?}; shift 2 ;;
    --http-port) http_port=${2:?}; shift 2 ;;
    --checksums) checksums_file=${2:?}; shift 2 ;;
    --registry-bind-port) registry_bind_port=${2:?}; shift 2 ;;
    --control-bind-port) control_bind_port=${2:?}; shift 2 ;;
    --business-bind-port) business_bind_port=${2:?}; shift 2 ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

if [[ -n "$infra_bundle" && -n "$infra_dir" ]] || [[ -z "$infra_bundle" && -z "$infra_dir" ]]; then
  echo "exactly one of --infra-bundle or --infra-dir is required" >&2
  usage
fi

db_modes=0
[[ "$bundled_pg" = true ]] && db_modes=$((db_modes + 1))
[[ -n "$pg_url" ]] && db_modes=$((db_modes + 1))
[[ -n "$database_url" ]] && db_modes=$((db_modes + 1))
if [[ "$db_modes" -ne 1 ]]; then
  echo "exactly one of --bundled-pg, --pg-url, or --database-url is required" >&2
  usage
fi

if [[ -n "$pg_url" || -n "$database_url" ]]; then
  python3 - "$pg_url" "$database_url" <<'PY'
import ipaddress
import re
import sys
from urllib.parse import parse_qsl, urlparse

pg_url, db_url = sys.argv[1], sys.argv[2]
raw = pg_url or db_url
if any(c.isspace() for c in raw):
    raise SystemExit("database URL must not contain whitespace")
parsed = urlparse(raw)
if pg_url:
    if parsed.scheme not in ("postgres", "postgresql") or not parsed.hostname:
        raise SystemExit("--pg-url requires a valid postgres:// or postgresql:// URL")
    raise SystemExit(0)
if parsed.scheme in ("postgres", "postgresql"):
    if not parsed.hostname:
        raise SystemExit("--database-url PostgreSQL URL requires a hostname")
elif parsed.scheme == "mysql":
    if (
        not parsed.hostname
        or not parsed.username
        or not re.fullmatch(r"/[a-z][a-z0-9_]{0,62}", parsed.path or "")
        or parsed.fragment
        or any(k != "ssl" or v != "true" for k, v in parse_qsl(parsed.query, keep_blank_values=True))
    ):
        raise SystemExit("--database-url MySQL requires an explicit host, user, database and optional ssl=true")
    if any(k == "ssl" for k, _ in parse_qsl(parsed.query, keep_blank_values=True)):
        try:
            ipaddress.ip_address(parsed.hostname)
            raise SystemExit("MySQL TLS requires a DNS hostname for identity verification")
        except ValueError:
            pass
elif parsed.scheme == "sqlite":
    if not re.fullmatch(r"sqlite:///var/lib/icode-teams/business/[a-z][a-z0-9_]{0,62}\.(?:sqlite|db)", raw):
        raise SystemExit("--database-url SQLite requires a named .db or .sqlite file in /var/lib/icode-teams/business")
else:
    raise SystemExit("--database-url must use postgresql://, mysql://, or sqlite:///")
PY
fi

if [[ -z "$public_origin" ]]; then
  echo "--public-origin is required" >&2
  usage
fi

if [[ ( -n "$tls_cert" && -z "$tls_key" ) || ( -z "$tls_cert" && -n "$tls_key" ) ]]; then
  echo "--tls-cert and --tls-key must be provided together" >&2
  usage
fi

if [[ "$self_signed" = true && -n "$tls_cert" ]]; then
  echo "--self-signed cannot be combined with --tls-cert/--tls-key" >&2
  usage
fi

if [[ "$self_signed" = true && -n "$ca_cert" ]]; then
  echo "--self-signed cannot be combined with --ca-cert" >&2
  usage
fi

for cmd in docker python3 tar; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "required command missing: $cmd" >&2; exit 1; }
done
docker compose version >/dev/null 2>&1 || { echo "docker compose plugin is required" >&2; exit 1; }

origin_info=$(python3 - "$public_origin" "$http_port" <<'PY'
import re
import sys
from urllib.parse import urlparse

raw, override_port = sys.argv[1], sys.argv[2]
if any(c.isspace() for c in raw):
    raise SystemExit("public-origin must not contain whitespace")
parsed = urlparse(raw)
if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ("", "/"):
    raise SystemExit("public-origin must be a plain http:// or https:// origin")
if not re.fullmatch(r"[A-Za-z0-9.-]+", parsed.hostname):
    raise SystemExit("public-origin hostname contains unsupported characters")
port = int(override_port) if override_port else (parsed.port or (8443 if parsed.scheme == "https" else 8080))
if not (1 <= port <= 65535):
    raise SystemExit("http port out of range")
origin = f"{parsed.scheme}://{parsed.hostname}" + (f":{parsed.port}" if parsed.port else "")
print(f"{parsed.scheme}\t{parsed.hostname}\t{port}\t{origin}")
PY
)
IFS=$'\t' read -r origin_scheme origin_host resolved_http_port normalized_origin <<<"$origin_info"

if [[ "$origin_scheme" = "https" && "$self_signed" = false && -z "$tls_cert" ]]; then
  echo "https public-origin requires either --tls-cert/--tls-key or --self-signed" >&2
  exit 2
fi

work_dir=""
cleanup() {
  if [[ -n "$work_dir" && -d "$work_dir" ]]; then
    rm -rf -- "$work_dir"
  fi
}
trap cleanup EXIT INT TERM

atomic_write_file() {
  local target=$1
  local mode=$2
  local content=$3
  local parent tmp
  parent=$(dirname "$target")
  mkdir -p "$parent"
  tmp=$(mktemp "$parent/.tmp.XXXXXX")
  chmod "$mode" "$tmp"
  printf '%s' "$content" >"$tmp"
  python3 -c 'import os, sys; fd = os.open(sys.argv[1], os.O_RDONLY); os.fsync(fd); os.close(fd)' "$tmp"
  mv -f "$tmp" "$target"
}

atomic_copy_file() {
  local source=$1
  local target=$2
  local mode=$3
  local parent tmp
  parent=$(dirname "$target")
  mkdir -p "$parent"
  tmp=$(mktemp "$parent/.tmp.XXXXXX")
  cp "$source" "$tmp"
  chmod "$mode" "$tmp"
  python3 -c 'import os, sys; fd = os.open(sys.argv[1], os.O_RDONLY); os.fsync(fd); os.close(fd)' "$tmp"
  mv -f "$tmp" "$target"
}

ensure_secret_file() {
  local target=$1
  if [[ -L "$target" ]]; then
    echo "secret path must not be a symlink: $target" >&2
    exit 1
  fi
  if [[ -f "$target" && -s "$target" ]]; then
    return 0
  fi
  local value
  value=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32), end="")')
  atomic_write_file "$target" 600 "$value"
}

resolved_infra_dir="$infra_dir"
if [[ -n "$infra_bundle" ]]; then
  [[ -f "$infra_bundle" && ! -L "$infra_bundle" ]] || { echo "missing infra bundle file: $infra_bundle" >&2; exit 1; }
  resolved_checksums="$checksums_file"
  if [[ -z "$resolved_checksums" ]]; then
    candidate_checksums="$(dirname "$infra_bundle")/SHA256SUMS.txt"
    if [[ -f "$candidate_checksums" ]]; then
      resolved_checksums="$candidate_checksums"
    fi
  fi
  if [[ -n "$resolved_checksums" ]]; then
    [[ -f "$resolved_checksums" && ! -L "$resolved_checksums" ]] || { echo "missing checksums file: $resolved_checksums" >&2; exit 1; }
    python3 - "$infra_bundle" "$resolved_checksums" <<'PY'
import hashlib
import os
import re
import sys

bundle, checksums = sys.argv[1], sys.argv[2]
expected_name = os.path.basename(bundle)
matches = []
with open(checksums, "r", encoding="utf-8") as fh:
    for raw in fh:
        line = raw.strip()
        if not line:
            continue
        m = re.fullmatch(r"([a-f0-9]{64})  (.+)", line)
        if not m:
            raise SystemExit(f"invalid SHA256SUMS.txt line: {line}")
        if m.group(2) == expected_name:
            matches.append(m.group(1))
if len(matches) != 1:
    raise SystemExit(f"SHA256SUMS.txt must contain one entry for {expected_name}")
h = hashlib.sha256()
with open(bundle, "rb") as fh:
    for chunk in iter(lambda: fh.read(1024 * 1024), b""):
        h.update(chunk)
actual = h.hexdigest()
if actual != matches[0]:
    raise SystemExit(f"infra bundle SHA-256 mismatch: expected {matches[0]}, actual {actual}")
PY
  fi

  work_dir=$(mktemp -d "${TMPDIR:-/tmp}/icode-offline-infra.XXXXXX")
  python3 - "$infra_bundle" "$work_dir" <<'PY'
import os
import sys
import tarfile

bundle, dest = sys.argv[1], sys.argv[2]
dest_real = os.path.realpath(dest)
with tarfile.open(bundle, "r:gz") as tar:
    members = tar.getmembers()
    if len(members) > 500:
        raise SystemExit("infra bundle exceeds maximum entry count")
    for member in members:
        name = member.name.replace("\\", "/")
        if not name or name.startswith("/") or "\x00" in name:
            raise SystemExit(f"unsafe infra bundle path: {member.name}")
        parts = [p for p in name.split("/") if p and p != "."]
        if not parts or ".." in parts:
            raise SystemExit(f"infra bundle path traversal rejected: {member.name}")
        if not (member.isfile() or member.isdir()):
            raise SystemExit(f"infra bundle contains unsupported entry type: {member.name}")
        target = os.path.realpath(os.path.join(dest_real, *parts))
        if target != dest_real and not target.startswith(dest_real + os.sep):
            raise SystemExit(f"infra bundle member escapes target root: {member.name}")
    tar.extractall(dest_real, filter="data")
PY
  resolved_infra_dir="$work_dir"
fi

[[ -d "$resolved_infra_dir" ]] || { echo "missing infra directory: $resolved_infra_dir" >&2; exit 1; }
manifest_path="$resolved_infra_dir/infra-manifest.json"
[[ -f "$manifest_path" && ! -L "$manifest_path" ]] || { echo "missing infra-manifest.json in $resolved_infra_dir" >&2; exit 1; }

manifest_meta=$(python3 - "$resolved_infra_dir" "$bundled_pg" <<'PY'
import hashlib
import json
import os
import sys

root, need_pg = sys.argv[1], sys.argv[2] == "true"
with open(os.path.join(root, "infra-manifest.json"), "r", encoding="utf-8") as fh:
    manifest = json.load(fh)
if manifest.get("schemaVersion") != 1 or manifest.get("kind") != "infra-bundle":
    raise SystemExit("invalid infra-manifest.json schemaVersion or kind")
if need_pg and not manifest.get("bundledPostgres"):
    raise SystemExit("--bundled-pg requested, but infra bundle does not contain bundled postgres")

def verify_file(rel, expected_sha, expected_size):
    full = os.path.join(root, rel)
    if os.path.islink(full) or not os.path.isfile(full):
        raise SystemExit(f"missing or invalid file in infra bundle: {rel}")
    actual_size = os.path.getsize(full)
    h = hashlib.sha256()
    with open(full, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    if actual_size != expected_size or h.hexdigest() != expected_sha:
        raise SystemExit(f"integrity mismatch in infra bundle: {rel}")

for rel, meta in manifest["files"].items():
    verify_file(rel, meta["sha256"], meta["size"])

roles = {}
image_files = []
for img in manifest["images"]:
    verify_file(img["file"], img["sha256"], img["size"])
    roles[img["role"]] = img["tag"]
    image_files.append(img["file"])

for req in ("runtime", "registry"):
    if req not in roles:
        raise SystemExit(f"infra-manifest.json missing required image role: {req}")

print(f"RUNTIME={roles['runtime']}")
print(f"REGISTRY={roles['registry']}")
print(f"POSTGRES={roles.get('postgres', 'postgres:16-alpine')}")
print(f"NGINX={roles.get('nginx', 'nginx:1.27-alpine')}")
for rel in image_files:
    print(f"IMAGE_FILE={rel}")
PY
)

runtime_image=""
registry_image=""
postgres_image="postgres:16-alpine"
nginx_image="nginx:1.27-alpine"
image_files=()
while IFS= read -r line; do
  case "$line" in
    RUNTIME=*) runtime_image=${line#RUNTIME=} ;;
    REGISTRY=*) registry_image=${line#REGISTRY=} ;;
    POSTGRES=*) postgres_image=${line#POSTGRES=} ;;
    NGINX=*) nginx_image=${line#NGINX=} ;;
    IMAGE_FILE=*) image_files+=("${line#IMAGE_FILE=}") ;;
  esac
done <<<"$manifest_meta"

if [[ "$skip_docker_load" = false ]]; then
  for rel in "${image_files[@]}"; do
    docker load -i "$resolved_infra_dir/$rel"
  done
fi

mkdir -p \
  "$state_root/registry" \
  "$state_root/control" \
  "$state_root/business" \
  "$state_root/releases" \
  "$state_root/artifacts/sha256" \
  "$deployment_root/config" \
  "$deployment_root/feed-keys" \
  "$deployment_root/ca" \
  "$deployment_root/secrets" \
  "$deployment_root/tls" \
  "$deployment_root/components/control-host" \
  "$deployment_root/components/business-host"

chmod 755 "$deployment_root/feed-keys" "$deployment_root/ca"

if [[ "$bundled_pg" = true ]]; then
  mkdir -p "$state_root/postgres"
fi

if [[ "$(id -u)" -eq 0 ]]; then
  chown -R 1000:1000 "$state_root/registry" "$state_root/control" "$state_root/business" "$state_root/artifacts/sha256"
fi

ensure_secret_file "$deployment_root/secrets/artifact-archive-signing-key"
ensure_secret_file "$deployment_root/secrets/business-token"
ensure_secret_file "$deployment_root/secrets/business-call-token"
ensure_secret_file "$deployment_root/secrets/host-token"
ensure_secret_file "$deployment_root/secrets/enrollment-token"
ensure_secret_file "$deployment_root/secrets/admin-password"
ensure_secret_file "$deployment_root/secrets/metrics-token"

artifact_signing_key=$(cat "$deployment_root/secrets/artifact-archive-signing-key")
business_token=$(cat "$deployment_root/secrets/business-token")
business_call_token=$(cat "$deployment_root/secrets/business-call-token")
host_token=$(cat "$deployment_root/secrets/host-token")
enrollment_token=$(cat "$deployment_root/secrets/enrollment-token")
admin_password=$(cat "$deployment_root/secrets/admin-password")
metrics_token=$(cat "$deployment_root/secrets/metrics-token")

postgres_admin_password=""
postgres_app_password=""
effective_database_url="$database_url"
effective_pg_url="$pg_url"
if [[ "$bundled_pg" = true ]]; then
  ensure_secret_file "$deployment_root/secrets/postgres-admin-password"
  ensure_secret_file "$deployment_root/secrets/postgres-app-password"
  postgres_admin_password=$(cat "$deployment_root/secrets/postgres-admin-password")
  postgres_app_password=$(cat "$deployment_root/secrets/postgres-app-password")
  effective_pg_url="postgresql://icode_app:${postgres_app_password}@postgres:5432/icode_teams"
fi

tls_cert_target="$deployment_root/tls/tls.crt"
tls_key_target="$deployment_root/tls/tls.key"
control_extra_ca_certs=""
business_extra_ca_certs=""
if [[ "$self_signed" = true ]]; then
  if [[ ! -f "$tls_cert_target" || ! -f "$tls_key_target" ]]; then
    command -v openssl >/dev/null 2>&1 || { echo "openssl is required for --self-signed" >&2; exit 1; }
    san_entry=$(python3 - "$origin_host" <<'PY'
import ipaddress
import sys
host = sys.argv[1]
try:
    ipaddress.ip_address(host)
    primary = f"IP:{host}"
except ValueError:
    primary = f"DNS:{host}"
print(primary if host == "nginx" else f"{primary},DNS:nginx")
PY
)
    tmp_crt=$(mktemp "$deployment_root/tls/.tls.crt.XXXXXX")
    tmp_key=$(mktemp "$deployment_root/tls/.tls.key.XXXXXX")
    chmod 644 "$tmp_crt"
    chmod 600 "$tmp_key"
    openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 825 \
      -keyout "$tmp_key" -out "$tmp_crt" \
      -subj "/CN=${origin_host}" \
      -addext "subjectAltName=${san_entry}" >/dev/null 2>&1
    mv -f "$tmp_key" "$tls_key_target"
    mv -f "$tmp_crt" "$tls_cert_target"
  fi
  control_extra_ca_certs="/run/icode-tls/tls.crt"
  business_extra_ca_certs="/run/icode-tls/tls.crt"
elif [[ -n "$tls_cert" ]]; then
  [[ -f "$tls_cert" && ! -L "$tls_cert" ]] || { echo "missing TLS certificate file: $tls_cert" >&2; exit 1; }
  [[ -f "$tls_key" && ! -L "$tls_key" ]] || { echo "missing TLS private key file: $tls_key" >&2; exit 1; }
  atomic_copy_file "$tls_cert" "$tls_cert_target" 644
  atomic_copy_file "$tls_key" "$tls_key_target" 600
else
  [[ -f "$tls_cert_target" ]] || atomic_write_file "$tls_cert_target" 644 ""
  [[ -f "$tls_key_target" ]] || atomic_write_file "$tls_key_target" 600 ""
fi

if [[ -n "$ca_cert" ]]; then
  [[ -f "$ca_cert" && ! -L "$ca_cert" ]] || { echo "missing CA certificate file: $ca_cert" >&2; exit 1; }
  atomic_copy_file "$ca_cert" "$deployment_root/ca/ca.crt" 644
  control_extra_ca_certs="/run/icode-ca/ca.crt"
  business_extra_ca_certs="/run/icode-ca/ca.crt"
fi

atomic_copy_file "$resolved_infra_dir/compose.offline.yaml" "$deployment_root/compose.offline.yaml" 644

rendered_nginx=$(python3 - "$resolved_infra_dir/nginx.conf.template" "$origin_scheme" "$origin_host" "$artifact_signing_key" <<'PY'
import sys

template_path, scheme, host, signing_key = sys.argv[1:5]
with open(template_path, "r", encoding="utf-8") as fh:
    content = fh.read()
listen_directive = "8443 ssl" if scheme == "https" else "8443"
tls_directives = (
    "ssl_certificate /etc/icode-teams/tls/tls.crt;\n        ssl_certificate_key /etc/icode-teams/tls/tls.key;"
    if scheme == "https"
    else ""
)
rendered = (
    content
    .replace("__ICODE_LISTEN_DIRECTIVE__", listen_directive)
    .replace("__ICODE_SERVER_NAME__", host)
    .replace("__ICODE_TLS_DIRECTIVES__", tls_directives)
    .replace("__ICODE_FORWARDED_PROTO__", scheme)
    .replace("__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__", signing_key)
)
if "__ICODE_" in rendered:
    raise SystemExit("unreplaced placeholder remains in rendered nginx.conf")
sys.stdout.write(rendered)
PY
)
atomic_write_file "$deployment_root/config/nginx.conf" 644 "$rendered_nginx"

plugin_market_registry="http://127.0.0.1:${registry_bind_port}/"
if [[ "$origin_scheme" = "https" ]]; then
  plugin_market_registry="${normalized_origin}/npm/"
fi

env_content=$(cat <<EOF
COMPOSE_PROJECT_NAME=${project_name}
ICODE_DEPLOYMENT_ENVIRONMENT=test
ICODE_INSTANCE_PURPOSE=dev
ICODE_NETWORK_INTERNAL=${network_internal}
ICODE_TEAMS_IMAGE=${runtime_image}
ICODE_REGISTRY_IMAGE=${registry_image}
ICODE_POSTGRES_IMAGE=${postgres_image}
ICODE_NGINX_IMAGE=${nginx_image}
ICODE_STATE_ROOT=${state_root}
ICODE_DEPLOYMENT_ROOT=${deployment_root}
ICODE_RELEASE_ROOT=${state_root}/releases
ICODE_ARTIFACT_ARCHIVE_ROOT_HOST=${state_root}/artifacts/sha256
ICODE_ARTIFACT_ARCHIVE_ORIGIN=${normalized_origin}
ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE=${deployment_root}/secrets/artifact-archive-signing-key
ICODE_NPM_REGISTRY=http://registry:4873/
ICODE_PLUGIN_MARKET_REGISTRY=${plugin_market_registry}
ICODE_NPM_TOKEN_FILE=${state_root}/registry/publisher.token
ICODE_REGISTRY_PUBLIC_URL=http://registry:4873/
ICODE_REGISTRY_MAX_BODY_SIZE_MB=512
ICODE_PUBLICATION_ENVIRONMENT=test
ICODE_REGISTRY_BIND_PORT=${registry_bind_port}
ICODE_CONTROL_BIND_PORT=${control_bind_port}
ICODE_BUSINESS_BIND_PORT=${business_bind_port}
ICODE_HTTP_BIND_ADDR=0.0.0.0
ICODE_HTTP_BIND_PORT=${resolved_http_port}
ICODE_TLS_CERT_FILE=${tls_cert_target}
ICODE_TLS_KEY_FILE=${tls_key_target}
ICODE_CONTROL_EXTRA_CA_CERTS=${control_extra_ca_certs}
ICODE_BUSINESS_EXTRA_CA_CERTS=${business_extra_ca_certs}
ICODE_CONTROL_MEMORY_LIMIT=2g
ICODE_BUSINESS_MEMORY_LIMIT=512m
ICODE_PLUGIN_POLICY={"defaults":[],"disabled":[],"config":{}}
ICODE_PLUGIN_FEED_FILE=
ICODE_DATABASE_URL=${effective_database_url}
ICODE_DATABASE_URL_FILE=
ICODE_PG_URL=${effective_pg_url}
ICODE_PG_URL_FILE=
ICODE_PG_MAX_CONNECTIONS=8
ICODE_POSTGRES_DB=icode_teams
ICODE_POSTGRES_USER=postgres
ICODE_POSTGRES_PASSWORD=${postgres_admin_password}
ICODE_BUSINESS_TOKEN=${business_token}
ICODE_BUSINESS_CALL_TOKEN=${business_call_token}
ICODE_BUSINESS_AUTHORIZER=account-access-server
ICODE_HOST_TOKEN=${host_token}
ICODE_ENROLLMENT_TOKEN=${enrollment_token}
ICODE_ADMIN_USERNAME=admin
ICODE_ADMIN_PASSWORD=${admin_password}
ICODE_METRICS_TOKEN=${metrics_token}
ICODE_CHRYS_ARCHIVE_SYNC_ENABLED=false
ICODE_CHRYS_CATALOG_URL=
ICODE_OBJECT_STORAGE_TRANSFER_ORIGIN=${normalized_origin}
ICODE_INTAKE_BACKFILL_DAYS=3
ICODE_INTAKE_STALLED_ALARM_HOURS=24
ICODE_INTAKE_DAILY_AT=00:30
ICODE_INTAKE_DAILY_TZ=Asia/Shanghai
ICODE_PROXY_NO_PROXY=localhost,127.0.0.1,registry,control,business,postgres,mysql,nginx
EOF
)
atomic_write_file "$deployment_root/.env" 600 "${env_content}"$'\n'

compose_args=(--env-file "$deployment_root/.env" -f "$deployment_root/compose.offline.yaml")
start_services=(registry)
if [[ "$bundled_pg" = true ]]; then
  compose_args+=(--profile bundled-pg)
  start_services+=(postgres)
fi

docker compose "${compose_args[@]}" up -d "${start_services[@]}"

wait_service_healthy() {
  local service=$1
  local cid status i
  cid=$(docker compose "${compose_args[@]}" ps -q "$service")
  [[ -n "$cid" ]] || { echo "container missing for service: $service" >&2; exit 1; }
  for i in $(seq 1 60); do
    status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid")
    if [[ "$status" = "healthy" ]]; then
      return 0
    fi
    if [[ "$status" = "exited" || "$status" = "dead" ]]; then
      docker compose "${compose_args[@]}" logs --tail 50 "$service" >&2 || true
      echo "service failed during startup: $service ($status)" >&2
      exit 1
    fi
    sleep 1
  done
  docker compose "${compose_args[@]}" logs --tail 50 "$service" >&2 || true
  echo "timed out waiting for service health: $service" >&2
  exit 1
}

wait_service_healthy registry
if [[ "$bundled_pg" = true ]]; then
  wait_service_healthy postgres
  docker compose "${compose_args[@]}" exec -T \
    -e "PGPASSWORD=${postgres_admin_password}" \
    -e "APP_PG_PASSWORD=${postgres_app_password}" \
    postgres \
    psql -h 127.0.0.1 -U postgres -d icode_teams -v ON_ERROR_STOP=1 <<'SQL'
\getenv app_pw APP_PG_PASSWORD
SELECT format(
  CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'icode_app')
    THEN 'ALTER ROLE icode_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L'
    ELSE 'CREATE ROLE icode_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L'
  END,
  :'app_pw'
) \gexec
GRANT CONNECT, CREATE ON DATABASE icode_teams TO icode_app;
SQL
fi

token_file="$state_root/registry/publisher.token"
if [[ ! -s "$token_file" ]]; then
  docker compose "${compose_args[@]}" exec -T registry node /opt/icode-teams/registry/registry-entrypoint.mjs --init-token /var/lib/icode-teams/registry/publisher.token
fi
[[ -s "$token_file" ]] || { echo "failed to initialize registry publisher token: $token_file" >&2; exit 1; }
chmod 600 "$token_file"

echo "Offline infrastructure bootstrapped successfully."
echo "Next step: import a release bundle into the built-in registry:"
echo "  node --import tsx engineering/release/import-release-bundle.ts --bundle <icode-teams-release.tar.gz> --target-registry http://127.0.0.1:${registry_bind_port}/ --token-file ${token_file}"
echo "After importing host components, start the full stack with:"
if [[ "$bundled_pg" = true ]]; then
  echo "  docker compose --env-file ${deployment_root}/.env -f ${deployment_root}/compose.offline.yaml --profile bundled-pg up -d"
else
  echo "  docker compose --env-file ${deployment_root}/.env -f ${deployment_root}/compose.offline.yaml up -d"
fi
