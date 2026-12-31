// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PublicationTestExecutor { ref: string; sha: string }
export function checkedPublicationTestExecutor(value: unknown): PublicationTestExecutor
