#!/usr/bin/env sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

target=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) target=${2:?}; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
test -n "$target" || { echo 'usage: deploy-nginx.sh --target SSH_TARGET' >&2; exit 2; }
test -f operations/applications/deployment/install/server/nginx.conf || { echo 'missing operations/applications/deployment/install/server/nginx.conf' >&2; exit 1; }

remote_template=/tmp/icode-teams.nginx.conf
scp operations/applications/deployment/install/server/nginx.conf "$target:$remote_template"
ssh "$target" 'set -eu
read_key() {
  test -s "$1" || { echo "missing signing key: $1" >&2; exit 1; }
  value=$(tr -d "\r\n" < "$1")
  case "$value" in *[!A-Za-z0-9_-]*) echo "invalid signing key: $1" >&2; exit 1;; esac
  test "${#value}" -ge 43 || { echo "invalid signing key: $1" >&2; exit 1; }
  printf %s "$value"
}
test -f /etc/letsencrypt/live/teams.example.com/fullchain.pem
openssl x509 -in /etc/letsencrypt/live/teams.example.com/fullchain.pem -noout -checkhost teams.example.com >/dev/null
openssl x509 -in /etc/letsencrypt/live/teams.example.com/fullchain.pem -noout -checkhost teams-test.example.com >/dev/null
artifact_key=$(read_key /opt/icode-teams/shared-secrets/artifact-archive-signing-key)
chrys_key=$(read_key /opt/icode-teams/shared-secrets/chrys-archive-signing-key)
sed -e "s/__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__/$artifact_key/" -e "s/__ICODE_CHRYS_ARCHIVE_SIGNING_KEY__/$chrys_key/" /tmp/icode-teams.nginx.conf > /tmp/icode-teams.rendered.conf
install -o root -g root -m 600 /tmp/icode-teams.rendered.conf /etc/nginx/sites-available/icode-teams
ln -sfn /etc/nginx/sites-available/icode-teams /etc/nginx/sites-enabled/icode-teams
rm /tmp/icode-teams.nginx.conf /tmp/icode-teams.rendered.conf
nginx -t
systemctl reload nginx
for port in 18087 18088; do
  code=$(curl -ksS -o /dev/null -w "%{http_code}" "https://127.0.0.1:$port/metrics" || true)
  test "$code" = 404 || { echo "public ingress on port $port must reject /metrics (got $code)" >&2; exit 1; }
done'
echo "iCode Teams Nginx ingress deployed to $target"
