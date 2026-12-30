// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientInstallationServices } from '../contracts/installation.js'
import { BundleArchive } from './bundle-archive.js'
import { BundleInventory } from './bundle-inventory.js'
import { BundleReleasePreparation } from './bundle-release-preparation.js'
import { RejectedBundleRelease } from './rejected-bundle-release.js'
import { checkComponentOperation, sameComponentOperation, checkRestoration, sameInstallation } from '../../../shared/installation/component-operation.js'

export function createClientInstallationServices(artifactRoot?: string, inventoryFile?: string): ClientInstallationServices {
  const archive = new BundleArchive(artifactRoot)
  return {
    artifactRoot, inventoryFile, archive,
    inventory: new BundleInventory(inventoryFile),
    releasePreparation: checkedManifest => new BundleReleasePreparation(artifactRoot!, archive, checkedManifest),
    rejected: message => new RejectedBundleRelease(message),
    operations: { check: checkComponentOperation, same: sameComponentOperation, restoration: checkRestoration, sameInstallation },
  }
}
