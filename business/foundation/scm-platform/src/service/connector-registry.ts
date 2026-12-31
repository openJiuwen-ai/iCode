// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  isValidConnectorId,
  type ConnectorCapabilities,
  type ConnectorDriver,
  type ConnectorId,
} from '@icode-teams/plugin-sdk/foundation/connection-vault'

export class ConnectorRegistry {
  private readonly drivers = new Map<ConnectorId, ConnectorDriver>()

  register(driver: ConnectorDriver): void {
    if (!isValidConnectorId(driver.id)) throw new Error(`invalid connector id: ${String(driver.id)}`)
    if (this.drivers.has(driver.id)) throw new Error(`duplicate connector id: ${driver.id}`)
    this.drivers.set(driver.id, driver)
  }

  get(id: ConnectorId): ConnectorDriver | undefined {
    return this.drivers.get(id)
  }

  require(id: ConnectorId): ConnectorDriver {
    const driver = this.drivers.get(id)
    if (!driver) throw Object.assign(new Error(`unknown connector: ${id}`), { status: 404, code: 'connector-unavailable' })
    return driver
  }

  list(): ConnectorCapabilities[] {
    return [...this.drivers.values()]
      .map(driver => driver.describe())
      .sort((a, b) => a.id.localeCompare(b.id))
  }
}
