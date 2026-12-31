// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function unownedManifest(digest: string, files: unknown[]) {
  return JSON.stringify({ version: 1, digest, files })
}

export function unownedReservation(pin: { id: string; digest: string; target: string; nativeId: string; createdAt: string }) {
  const { id, digest, target, nativeId, createdAt } = pin
  return { version: 1, id, digest, target, nativeId, createdAt }
}
