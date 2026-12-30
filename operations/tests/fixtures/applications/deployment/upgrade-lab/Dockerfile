# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

FROM node:24.14.1-bookworm-slim AS laboratory
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends curl ca-certificates procps util-linux socat \
    && useradd --create-home --uid 1001 lab \
    && useradd --create-home --uid 1101 teamsuser1 \
    && useradd --create-home --uid 1102 teamsuser2 \
    && chmod 0700 /home/lab /home/teamsuser1 /home/teamsuser2 \
    && install -d -o lab -g lab -m 0700 /opt/teams /opt/teams/quota-cache /opt/teams/quota-cache/artifacts \
    && printf '#!/bin/sh\nprintf "%%s\\n" "$1" >> /tmp/lab-opened-urls.log\n' > /usr/local/bin/xdg-open \
    && chmod 0755 /usr/local/bin/xdg-open \
    && rm -rf /var/lib/apt/lists/*

FROM laboratory AS legacy
ENV container=docker
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd-sysv dbus-user-session unzip \
    && systemctl mask console-getty.service getty@tty1.service \
    && rm -rf /var/lib/apt/lists/*
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
