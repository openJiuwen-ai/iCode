// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { produceClientPublication } from './client-publication.js'
import { productPublicationMembers } from './product-publication-members.js'

await produceClientPublication(process.argv[2], 'product', productPublicationMembers)
