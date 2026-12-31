#!/usr/bin/env bash
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -euo pipefail
docker_versions="$(docker version --format '{{.Client.Version}}/{{.Server.Version}}')"
client_version="${docker_versions%%/*}"
server_version="${docker_versions#*/}"
[[ "${client_version%%+*}/${server_version%%+*}" = 20.10.24/20.10.24 ]] || { echo 'runtime build requires Docker 20.10.24 client and engine'; exit 2; }
[[ "$(docker buildx version)" = *' v0.37.1 '* ]] || { echo 'runtime build requires Buildx v0.37.1'; exit 2; }
: "${VERSION:?runtime version required}" "${ARCHITECTURE:?required}" "${IMAGE_PLATFORM:?required}" "${RUNNER_TEMP:?required}" "${GITHUB_REPOSITORY:?required}"
case "$ARCHITECTURE/$IMAGE_PLATFORM/$(uname -m)" in
  x64/linux/amd64/x86_64|arm64/linux/arm64/aarch64) ;;
  *) echo 'runtime image requires its planned native architecture'; exit 2 ;;
esac
image="ghcr.io/${GITHUB_REPOSITORY,,}-runtime-v1"
tag="$VERSION-$ARCHITECTURE"
context="$(mktemp -d "$RUNNER_TEMP/runtime-context.XXXXXX")"
trap 'rm -rf "$context"' EXIT
cp operations/applications/deployment/install/server/Dockerfile.prebuilt "$context/Dockerfile"
DOCKER_BUILDKIT=1 docker build --platform "$IMAGE_PLATFORM" --label "org.opencontainers.image.source=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" \
  --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" --label "org.opencontainers.image.version=$VERSION" \
  -f "$context/Dockerfile" -t "$image:$tag" "$context"
node --import tsx engineering/release/build/check-image.ts "$image:$tag"
docker push "$image:$tag"
[[ "$(docker image inspect "$image:$tag" --format '{{.Os}}/{{.Architecture}}')" = "$IMAGE_PLATFORM" ]] || { echo 'Server image architecture mismatch'; exit 2; }
digest="$(docker buildx imagetools inspect "$image:$tag" --format '{{.Manifest.Digest}}')"
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'invalid registry digest'; exit 2; }
archive_image="$image:archive-${digest/:/-}"
docker tag "$image:$tag" "$archive_image"
docker image save --output "$RUNNER_TEMP/image.tar" "$archive_image"
printf '%s@%s\n' "$image" "$digest" > "$RUNNER_TEMP/reference.txt"
