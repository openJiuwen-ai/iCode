// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const fail: (status: number, message: string) => never = (status, message) => { throw Object.assign(new Error(message), { status }) }
