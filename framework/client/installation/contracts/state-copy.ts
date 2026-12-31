// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type InstallationStateCopyPolicy = (dataDir: string) => Promise<readonly string[]>
