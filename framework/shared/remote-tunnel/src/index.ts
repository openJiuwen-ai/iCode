// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export {
  createStreamMux,
  MuxClosedError,
  MuxProtocolError,
  MuxStream,
  MuxStreamResetError,
  MuxTimeoutError,
  type MuxGoAwayEvent,
  type MuxRole,
  type MuxState,
  type MuxStreamMeta,
  type StreamMux,
  type StreamMuxOptions,
} from './mux.js'

export * from '../contracts/tunnel.js'
