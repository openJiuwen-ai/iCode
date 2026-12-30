// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import React from 'react'
import { createRoot } from 'react-dom/client'
import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { StartupPage } from './startup.js'

createRoot(document.getElementById('root')!).render(<StartupPage observation={browserObservation} />)
