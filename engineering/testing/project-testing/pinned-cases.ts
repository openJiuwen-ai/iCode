// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const pinnedCases = [
  { id: 'platform-upgrade-lab', workflow: 'main-upgrade-lab.yml', file: undefined, runner: 'icode-linux' },
  ...['install', 'multi-instance', 'node-install', 'replacement'].map(name => ({
    id: 'platform-windows-native-' + name, workflow: 'targeted-test.yml', runner: 'icode-windows', file: 'framework/tests/system/client/windows-client-' + name + '.test.ts',
  })),
  { id: 'standalone-account-rotation-recovery', workflow: 'targeted-test.yml', runner: 'icode-linux', file: 'business/tests/integration/account-access/rotation-recovery.test.ts' },
]

export function pinnedRerunCommand(id: string, revision: string) {
  if (!/^[a-f0-9]{40}$/.test(revision)) return undefined
  if (id === 'standalone-env-lease-relay') {
    return `node --import tsx engineering/testing/project-testing/live-report.ts --case ${id} --revision ${revision}`
  }
  const item = pinnedCases.find(item => item.id === id)
  if (!item) return undefined
  const args = item.file ? `-f test_file=${item.file} -f runner=${item.runner}` : '-f cases=all'
  return `gh workflow run ${item.workflow} --ref main -f ref=${revision} -f pinned_report=true ${args}`
}
