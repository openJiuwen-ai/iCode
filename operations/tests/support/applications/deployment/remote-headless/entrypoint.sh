#!/bin/sh
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

set -eu

mkdir -p /run/sshd
chmod 0755 /run/sshd
if [ ! -f /etc/ssh/ssh_host_ed25519_key ]; then
  ssh-keygen -A
fi

DEV_HOME="/home/dev"
SSH_DIR="${DEV_HOME}/.ssh"
AUTH_KEYS="${SSH_DIR}/authorized_keys"

mkdir -p "${DEV_HOME}" "${SSH_DIR}"
chown dev:dev "${DEV_HOME}" "${SSH_DIR}"
chmod 0700 "${SSH_DIR}"

install_keys_atomic() {
  src="$1"
  tmp="${SSH_DIR}/.authorized_keys.tmp.$$"
  umask 077
  cp "${src}" "${tmp}"
  chown dev:dev "${tmp}"
  chmod 0600 "${tmp}"
  mv -f "${tmp}" "${AUTH_KEYS}"
}

if [ -n "${REMOTE_LAB_AUTHORIZED_KEY:-}" ]; then
  tmp="${SSH_DIR}/.authorized_keys.tmp.$$"
  umask 077
  printf '%s\n' "${REMOTE_LAB_AUTHORIZED_KEY}" > "${tmp}"
  chown dev:dev "${tmp}"
  chmod 0600 "${tmp}"
  mv -f "${tmp}" "${AUTH_KEYS}"
elif [ -n "${REMOTE_LAB_AUTHORIZED_KEYS_FILE:-}" ]; then
  if [ ! -r "${REMOTE_LAB_AUTHORIZED_KEYS_FILE}" ]; then
    echo "REMOTE_LAB_AUTHORIZED_KEYS_FILE is not readable: ${REMOTE_LAB_AUTHORIZED_KEYS_FILE}" >&2
    exit 1
  fi
  install_keys_atomic "${REMOTE_LAB_AUTHORIZED_KEYS_FILE}"
elif [ -r /run/secrets/authorized_keys ]; then
  install_keys_atomic /run/secrets/authorized_keys
elif [ ! -s "${AUTH_KEYS}" ]; then
  echo "Missing injected test SSH public key for user dev (set REMOTE_LAB_AUTHORIZED_KEY or REMOTE_LAB_AUTHORIZED_KEYS_FILE)" >&2
  exit 1
fi

chown dev:dev "${AUTH_KEYS}"
chmod 0600 "${AUTH_KEYS}"

SSHD_PORT="${REMOTE_LAB_SSHD_PORT:-22}"
exec /usr/sbin/sshd -D -e -o "Port=${SSHD_PORT}"
