ARG ICODE_BASE_IMAGE=node:24.14.1-bookworm-slim
FROM ${ICODE_BASE_IMAGE}
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends procps python3 curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
CMD ["sleep", "infinity"]
