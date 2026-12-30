// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest } from '../../../../engineering/testing/flow-test.js'
import { controlComponentCapacity } from '../../support/capacity/control-component-capacity.js'

flowTest('ten coordinated requests preserve 1000 clients and 100000 history with Service observation fault',
  { category: 'business', timeout: 180_000 }, async flow => { await controlComponentCapacity(flow, 'fault') })
