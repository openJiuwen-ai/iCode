// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface GroupTargetProjection {
  revision: number
  groups: Array<{ id: string; name: string; ownerUserId: string }>
  members: Array<{ groupId: string; userId: string }>
}
