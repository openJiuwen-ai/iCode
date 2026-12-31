// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const ARCHIVE_PEER_ACTIONS = [
  'archive.source.get',
  'archive.snapshot.get',
  'archive.text.publish',
  'archive.text.read',
  'archive.text-version.resolve',
  'archive.transfer.grant',
] as const

export const SHARED_ARCHIVE_ACTIONS = [
  'shared-session.source.register',
  'shared-session.bind',
  'shared-session.snapshot.prepare',
  'shared-session.object.prepare',
  'shared-session.object.verify',
  'shared-session.snapshot.finalize',
  'shared-session.snapshot.status',
  'shared-session.binding.get',
  'shared-session.operation.get',
  'shared-session.manifest.page.get',
  'shared-session.content.resolve',
  'shared-session.content.upload.resolve',
  ...ARCHIVE_PEER_ACTIONS,
] as const

export function observeSharedSession<T>(observe: { run<R>(name: string, attributes: Record<string, string>, body: () => Promise<R>): Promise<R> }, version: string, action: string, body: () => Promise<T>): Promise<T> {
  if (!(SHARED_ARCHIVE_ACTIONS as readonly string[]).includes(action)) throw new Error('invalid shared-session action')
  return observe.run(`data.server.${action}`, { componentId: 'data-platform-server', version, 'business.scope': 'data-platform' }, body)
}
