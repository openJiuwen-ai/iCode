// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import { packPlatformFixture } from '../../../../../framework/tests/fixtures/client/platform-plugin/pack.js'
import { installationPlanFixture } from './installation-plan-fixture.js'
export { platformInstallReinstallBaseline } from './installation-plan-fixture.js'

export async function platformMechanismPlan(directory: string, components: string, version: string, appArchive?: 'app.zip' | 'app.tar.gz') {
  const plugin = await packPlatformFixture('1.0.0', join(directory, 'platform-plugin.json'))
  return installationPlanFixture(directory, components, version, [plugin], { appArchive })
}
