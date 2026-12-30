// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { productPublicationMembers } from '../../../../../engineering/tests/support/release/product-publication-members.js'
import { installationPlanFixture } from './installation-plan-fixture.js'
export { DEFAULT_CLIENT_PLUGIN_VERSION } from '../../../../../engineering/tests/support/release/product-publication-members.js'
export { platformInstallReinstallBaseline } from './installation-plan-fixture.js'

export async function platformInstallPlan(directory: string, components: string, version: string) {
  const members = await productPublicationMembers(directory)
  const plugins = members.map(member => JSON.parse(member.bytes.toString('utf8'))).filter(artifact => artifact.manifest)
  return installationPlanFixture(directory, components, version, plugins)
}
