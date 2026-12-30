// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { virtualHostedObs, type ObsAddressing, type ObsRequestConfig } from './obs-requests.js'

export const obsAddressing: (config: ObsRequestConfig, now: () => number) => ObsAddressing = virtualHostedObs
