#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from __future__ import annotations

import argparse
import dataclasses
import datetime as dt
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import uuid

REPOSITORY = Path(__file__).resolve().parents[5]
SUPPORT_DIR = REPOSITORY / "operations/tests/support/applications/deployment/remote-headless"
BARE_SSH_DOCKERFILE = SUPPORT_DIR / "Dockerfile.bare-ssh"
DEFAULT_BARE_IMAGE = "icode-teams-remote-bare-ssh:local"
DEFAULT_HUB_IMAGE = "icode-teams-remote-hub-driver:local"

DELEGATED_ACCOUNT_ALLOWED_ACTIONS = (
    "status",
    "request-identity",
    "invoke",
    "invoke-bound",
    "directory",
    "enterprise",
    "avatar-get",
    "avatar-image",
    "profile-get",
    "content-upload-plan",
    "content-download-plan",
)
DELEGATED_ACCOUNT_FORBIDDEN_ACTIONS = (
    "login",
    "logout",
    "register",
    "refresh",
    "oauth-login",
    "oauth-complete",
    "oauth-cancel",
    "claim-device",
    "check-registration",
    "market-credential",
    "profile-update",
    "profile-sync",
    "profile-confirm",
    "avatar-upload",
)

HUB_DRIVER_DOCKERFILE = """\
FROM node:24.14.1-bookworm-slim
RUN apt-get update \\
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
        openssh-client \\
        curl \\
        ca-certificates \\
        tar \\
        gzip \\
    && rm -rf /var/lib/apt/lists/*
"""


class ProductFailure(AssertionError):
    pass


class EnvironmentFailure(RuntimeError):
    pass


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ProductFailure(message)


def run_cmd(
    *args: str | Path,
    timeout: int = 120,
    check: bool = True,
    input_data: bytes | str | None = None,
    cwd: Path | None = None,
) -> subprocess.CompletedProcess:
    text_mode = not isinstance(input_data, bytes)
    result = subprocess.run(
        [str(a) for a in args],
        cwd=cwd or REPOSITORY,
        input=input_data,
        capture_output=True,
        text=text_mode,
        timeout=timeout,
    )
    if check and result.returncode != 0:
        stderr = result.stderr.decode(errors="replace") if isinstance(result.stderr, bytes) else result.stderr
        stdout = result.stdout.decode(errors="replace") if isinstance(result.stdout, bytes) else result.stdout
        cmd_preview = " ".join(str(a) for a in args[:4])
        raise RuntimeError(f"{cmd_preview} exited {result.returncode}: {(stderr or stdout)[-3000:]}")
    return result


def atomic_json(path: Path, value: object) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    with tmp.open("w", encoding="utf-8") as stream:
        os.chmod(tmp, 0o600)
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    tmp.replace(path)


def atomic_text(path: Path, content: str) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    with tmp.open("w", encoding="utf-8") as stream:
        os.chmod(tmp, 0o600)
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())
    tmp.replace(path)


def allocate_unused_subnets(count: int = 2) -> list[str]:
    occupied: list[ipaddress.IPv4Network] = []
    net_ids = run_cmd("docker", "network", "ls", "-q", timeout=30).stdout.split()
    if net_ids:
        inspected = json.loads(run_cmd("docker", "network", "inspect", *net_ids, timeout=30).stdout)
        for net in inspected:
            for cfg in (net.get("IPAM") or {}).get("Config") or []:
                subnet = cfg.get("Subnet")
                if subnet:
                    parsed = ipaddress.ip_network(subnet, strict=False)
                    if parsed.version == 4:
                        occupied.append(parsed)
    route_probe = subprocess.run(["ip", "-j", "route"], capture_output=True, text=True, timeout=15)
    if route_probe.returncode == 0 and route_probe.stdout.strip():
        for route in json.loads(route_probe.stdout):
            dst = route.get("dst")
            if dst and dst != "default":
                try:
                    parsed = ipaddress.ip_network(dst, strict=False)
                    if parsed.version == 4:
                        occupied.append(parsed)
                except ValueError:
                    pass
    chosen: list[str] = []
    for candidate in ipaddress.ip_network("172.24.0.0/14").subnets(new_prefix=24):
        if any(candidate.overlaps(used) for used in occupied):
            continue
        occupied.append(candidate)
        chosen.append(str(candidate))
        if len(chosen) == count:
            return chosen
    raise EnvironmentFailure("unable to allocate unused IPv4 /24 subnets for remote headless lab")


def verify_bare_image_invariants(image: str, docker_platform: str | None = None) -> dict[str, object]:
    probe_script = textwrap.dedent(
        """\
        set -eu
        ! command -v node >/dev/null 2>&1 || { echo "FAIL: node is preinstalled" >&2; exit 11; }
        ! command -v systemctl >/dev/null 2>&1 || { echo "FAIL: systemd/systemctl is preinstalled" >&2; exit 12; }
        ! command -v icode-teams >/dev/null 2>&1 || { echo "FAIL: icode-teams is preinstalled" >&2; exit 13; }
        id -u dev >/dev/null 2>&1 || { echo "FAIL: user dev missing" >&2; exit 14; }
        for bin in sshd git tar gzip curl; do
          command -v "$bin" >/dev/null 2>&1 || { echo "FAIL: required binary missing: $bin" >&2; exit 15; }
        done
        grep -Eq '^AllowTcpForwarding[[:space:]]+no$' /etc/ssh/sshd_config
        grep -Eq '^AllowStreamLocalForwarding[[:space:]]+no$' /etc/ssh/sshd_config
        grep -Eq '^PermitRootLogin[[:space:]]+no$' /etc/ssh/sshd_config
        grep -Eq '^PasswordAuthentication[[:space:]]+no$' /etc/ssh/sshd_config
        grep -Eq '^PubkeyAuthentication[[:space:]]+yes$' /etc/ssh/sshd_config
        uname -s -m
        """
    )
    platform_args = ["--platform", docker_platform] if docker_platform else []
    proc = run_cmd(
        "docker",
        "run",
        "--rm",
        *platform_args,
        "--entrypoint",
        "/bin/sh",
        image,
        "-c",
        probe_script,
        timeout=60,
    )
    image_id = run_cmd("docker", "image", "inspect", image, "--format", "{{.Id}}", timeout=30).stdout.strip()
    return {
        "image": image,
        "imageId": image_id,
        "uname": proc.stdout.strip(),
        "noNode": True,
        "noSystemd": True,
        "noTeamsClient": True,
        "sshdConfigVerified": True,
    }


def build_images(bare_image: str, hub_image: str, build_hub: bool = True, remote_arch: str = "x64") -> dict[str, object]:
    if not BARE_SSH_DOCKERFILE.is_file():
        raise EnvironmentFailure(f"missing bare SSH Dockerfile: {BARE_SSH_DOCKERFILE}")
    docker_platform = "linux/arm64" if remote_arch == "arm64" else "linux/amd64"
    expected_uname = "Linux aarch64" if remote_arch == "arm64" else "Linux x86_64"
    run_cmd(
        "docker",
        "build",
        "--platform",
        docker_platform,
        "-f",
        BARE_SSH_DOCKERFILE,
        "-t",
        bare_image,
        SUPPORT_DIR,
        timeout=600,
    )
    invariants = verify_bare_image_invariants(bare_image, docker_platform=docker_platform)
    require(
        invariants["uname"] == expected_uname,
        f"bare SSH image uname mismatch: expected {expected_uname!r}, got {invariants['uname']!r}",
    )
    result: dict[str, object] = {"bareImage": invariants, "remoteArch": remote_arch, "dockerPlatform": docker_platform}
    if build_hub:
        run_cmd(
            "docker",
            "build",
            "-t",
            hub_image,
            "-",
            input_data=HUB_DRIVER_DOCKERFILE,
            timeout=600,
        )
        hub_id = run_cmd("docker", "image", "inspect", hub_image, "--format", "{{.Id}}", timeout=30).stdout.strip()
        result["hubImage"] = {"image": hub_image, "imageId": hub_id}
    return result


MOCK_OBS_SERVER_JS = r"""
const http = require('node:http')
const crypto = require('node:crypto')

const objects = new Map()
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: 'mock-obs', objectCount: objects.size }))
    return
  }
  if (req.method === 'PUT' && url.pathname.startsWith('/objects/')) {
    const key = decodeURIComponent(url.pathname.slice('/objects/'.length))
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
      objects.set(key, { key, size: buf.length, sha256, body: buf.toString('utf8'), raw: buf, uploadedAt: new Date().toISOString() })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, key, size: buf.length, sha256 }))
    })
    return
  }
  if (req.method === 'GET' && url.pathname.startsWith('/objects/')) {
    const key = decodeURIComponent(url.pathname.slice('/objects/'.length))
    const item = objects.get(key)
    if (!item) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'object-not-found', key }))
      return
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': item.raw.length,
      'x-obs-sha256': item.sha256,
    })
    res.end(item.raw)
    return
  }
  if (req.method === 'GET' && url.pathname === '/objects') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      objects: [...objects.values()].map(({ key, size, sha256, body, uploadedAt }) => ({ key, size, sha256, body, uploadedAt })),
    }))
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not-found' }))
})
server.listen(45990, '0.0.0.0', () => console.log('mock-obs listening on 45990'))
"""

MOCK_CONTROL_SERVER_JS = r"""
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const ARTIFACT_DIR = process.env.LAB_ARTIFACT_DIR || '/lab-artifacts'
const NODE_CREDENTIAL = process.env.LAB_NODE_CREDENTIAL || 'lab-node-cred'

const nodes = new Map()
const rollouts = []
const operations = []
let activeManifestVersion = '1.0.0-lab.1'

function isControlPushEligibleNode(node) {
  return node.runtimeMode !== 'remote-headless'
    && (node.clientUpdateOwner === undefined || node.clientUpdateOwner === 'daemon')
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

function artifactMeta(filename) {
  const full = path.join(ARTIFACT_DIR, filename)
  const buf = fs.readFileSync(full)
  return {
    filename,
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(200, { ok: true, service: 'mock-control', activeManifestVersion })
    }
    if (req.method === 'POST' && url.pathname === '/api/node/heartbeat') {
      const body = await readJson(req)
      const prev = nodes.get(body.nodeId) || {}
      const record = {
        id: body.nodeId,
        hostname: body.hostname || body.nodeId,
        platform: body.platform || 'linux-x64',
        runtimeMode: body.runtimeMode || 'standard',
        clientUpdateOwner: body.clientUpdateOwner || 'daemon',
        productVersion: body.productVersion || prev.productVersion || activeManifestVersion,
        attachedEndpoints: Array.isArray(body.attachedEndpoints) ? body.attachedEndpoints : [],
        lastSeenAt: new Date().toISOString(),
      }
      nodes.set(record.id, record)
      const pendingOps = operations.filter(op => op.nodeId === record.id && op.status === 'pending')
      return send(200, { ok: true, desired: [], operations: pendingOps, node: record })
    }
    if (req.method === 'POST' && url.pathname === '/api/operations') {
      const body = await readJson(req)
      const kind = body.kind
      if (kind !== 'collect-logs' && kind !== 'collect-remote-logs') {
        return send(400, { error: 'unsupported-operation-kind', kind })
      }
      const allNodes = [...nodes.values()]
      const attachedMap = new Map()
      for (const n of allNodes) {
        for (const ep of n.attachedEndpoints || []) attachedMap.set(ep.endpointId, { hostNodeId: n.id, ep })
      }
      if (attachedMap.has(body.nodeId)) {
        return send(409, { error: 'remote-headless-not-direct-operation-target', nodeId: body.nodeId })
      }
      const hostNode = nodes.get(body.nodeId)
      if (!hostNode) return send(404, { error: 'node-not-found', nodeId: body.nodeId })
      if (kind === 'collect-logs' && body.endpointId !== undefined) {
        return send(400, { error: 'endpointId is only supported for collect-remote-logs' })
      }
      if (kind === 'collect-remote-logs') {
        if (typeof body.endpointId !== 'string' || !body.endpointId) {
          return send(400, { error: 'collect-remote-logs requires endpointId' })
        }
        const matched = (hostNode.attachedEndpoints || []).find(ep => ep.endpointId === body.endpointId)
        if (!matched) return send(404, { error: 'attached-endpoint-not-found', endpointId: body.endpointId })
      }
      const op = {
        id: crypto.randomUUID(),
        nodeId: hostNode.id,
        kind,
        ...(body.endpointId ? { endpointId: body.endpointId } : {}),
        status: 'pending',
        createdAt: new Date().toISOString(),
      }
      operations.push(op)
      return send(201, op)
    }
    if (req.method === 'GET' && url.pathname === '/api/operations') {
      return send(200, { operations })
    }
    const uploadTicketMatch = url.pathname.match(/^\/api\/node\/operations\/([0-9a-f-]+)\/log-upload-ticket$/)
    if (req.method === 'POST' && uploadTicketMatch) {
      if (req.headers.authorization !== `Bearer ${NODE_CREDENTIAL}`) return send(401, { error: 'unauthorized' })
      const op = operations.find(item => item.id === uploadTicketMatch[1])
      if (!op) return send(404, { error: 'operation-not-found' })
      if (op.status !== 'pending') return send(409, { error: 'operation-not-pending' })
      const body = await readJson(req)
      if (!Number.isSafeInteger(body.sizeBytes) || body.sizeBytes < 1 || !/^[a-f0-9]{64}$/.test(String(body.sha256 || ''))) {
        return send(400, { error: 'invalid-log-upload-ticket-request' })
      }
      const day = op.createdAt.slice(0, 10)
      const key = `test/logs/teams-control-client-logs/${day}/${op.nodeId}/${op.id}.jsonl.gz`
      return send(200, {
        key,
        method: 'PUT',
        url: `http://mock-obs:45990/objects/${encodeURIComponent(key)}`,
        headers: { 'content-type': 'application/gzip' },
        body: { kind: 'raw' },
        successStatuses: [200],
      })
    }
    const opResultMatch = url.pathname.match(/^\/api\/node\/operations\/([0-9a-f-]+)\/result$/)
    if (req.method === 'POST' && opResultMatch) {
      if (req.headers.authorization !== `Bearer ${NODE_CREDENTIAL}`) return send(401, { error: 'unauthorized' })
      const op = operations.find(item => item.id === opResultMatch[1])
      if (!op) return send(404, { error: 'operation-not-found' })
      const body = await readJson(req)
      op.status = body.status === 'succeeded' ? 'succeeded' : 'failed'
      if (body.result) op.result = body.result
      if (body.error) op.error = body.error
      op.completedAt = new Date().toISOString()
      return send(200, op)
    }
    const downloadUrlMatch = url.pathname.match(/^\/api\/operations\/([0-9a-f-]+)\/log-download-url$/)
    if (req.method === 'POST' && downloadUrlMatch) {
      const op = operations.find(item => item.id === downloadUrlMatch[1])
      if (!op) return send(404, { error: 'operation-not-found' })
      if (op.status !== 'succeeded' || !op.result || typeof op.result.objectKey !== 'string') {
        return send(409, { error: `log collection is ${op.status}` })
      }
      return send(200, {
        operationId: op.id,
        nodeId: op.nodeId,
        ...(op.endpointId ? { endpointId: op.endpointId } : {}),
        downloadUrl: `http://mock-obs:45990/objects/${encodeURIComponent(op.result.objectKey)}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        contentType: 'application/gzip',
        sizeBytes: op.result.sizeBytes,
        sha256: op.result.sha256,
        sources: op.result.sources,
        truncated: op.result.truncated,
      })
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/nodes') {
      return send(200, { nodes: [...nodes.values()] })
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/rollout') {
      const body = await readJson(req)
      const targetVersion = body.productVersion || '1.0.0-lab.2'
      const explicitIds = Array.isArray(body.nodeIds) ? body.nodeIds : null
      const allNodes = [...nodes.values()]
      const attachedMap = new Map()
      for (const n of allNodes) {
        for (const ep of n.attachedEndpoints || []) {
          attachedMap.set(ep.endpointId, ep)
        }
      }
      if (explicitIds) {
        for (const id of explicitIds) {
          const direct = nodes.get(id)
          const attached = attachedMap.get(id)
          if (attached || (direct && !isControlPushEligibleNode(direct))) {
            return send(409, {
              error: 'remote-headless-not-control-push-eligible',
              message: `Endpoint ${id} is managed by host-desktop (runtimeMode=remote-headless, clientUpdateOwner=host-desktop) and cannot receive Control rollout pushes`,
              endpointId: id,
            })
          }
        }
      }
      const eligible = allNodes.filter(n => isControlPushEligibleNode(n) && (!explicitIds || explicitIds.includes(n.id)))
      const excludedAttached = [...attachedMap.values()].map(ep => ({
        endpointId: ep.endpointId,
        runtimeMode: ep.runtimeMode,
        clientUpdateOwner: ep.clientUpdateOwner,
      }))
      const rollout = {
        rolloutId: 'rollout-' + (rollouts.length + 1),
        targetVersion,
        targetNodeIds: eligible.map(n => n.id),
        denominator: eligible.length,
        excludedRemoteHeadless: excludedAttached,
      }
      rollouts.push(rollout)
      activeManifestVersion = targetVersion
      return send(200, rollout)
    }
    if (req.method === 'GET' && url.pathname === '/api/node/remote-runtime-manifest') {
      if (req.headers.authorization !== `Bearer ${NODE_CREDENTIAL}`) {
        return send(401, { error: 'unauthorized' })
      }
      const targetPlatform = url.searchParams.get('targetPlatform') || ''
      const productVersion = url.searchParams.get('productVersion') || activeManifestVersion
      const corruptSha = url.searchParams.get('corruptSha') === '1'
      if (targetPlatform !== 'linux-x64' && targetPlatform !== 'linux-arm64') {
        return send(400, {
          error: 'unsupported-target-platform',
          message: `Unsupported remote targetPlatform: ${targetPlatform}`,
        })
      }
      const runtimeFilename = `runtime-${targetPlatform}.tar.gz`
      if (!fs.existsSync(path.join(ARTIFACT_DIR, runtimeFilename))) {
        return send(409, {
          error: 'missing-runtime-artifact',
          message: `remote Node.js runtime.tar.gz missing for ${targetPlatform} in product ${productVersion}`,
        })
      }
      const runtimeMeta = artifactMeta(runtimeFilename)
      const bundleFile = productVersion.endsWith('.2') ? 'core-bundle-v2.tar.gz' : 'core-bundle-v1.tar.gz'
      const bundleMeta = artifactMeta(bundleFile)
      return send(200, {
        productVersion,
        targetPlatform,
        runtime: {
          componentId: 'client-runtime',
          version: '24.14.1',
          sha256: runtimeMeta.sha256,
          size: runtimeMeta.size,
          artifactUrl: `http://mock-control:45830/artifacts/${runtimeMeta.filename}`,
        },
        releases: [
          {
            componentId: 'client-core',
            version: productVersion,
            sha256: corruptSha ? '0'.repeat(64) : bundleMeta.sha256,
            size: bundleMeta.size,
            artifactUrl: `http://mock-control:45830/artifacts/${bundleMeta.filename}`,
          },
        ],
      })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/artifacts/')) {
      const name = path.basename(url.pathname.slice('/artifacts/'.length))
      const full = path.join(ARTIFACT_DIR, name)
      if (!fs.existsSync(full)) return send(404, { error: 'artifact-not-found' })
      res.writeHead(200, { 'content-type': 'application/gzip' })
      fs.createReadStream(full).pipe(res)
      return
    }
    send(404, { error: 'not-found' })
  } catch (err) {
    send(500, { error: String(err && err.message || err) })
  }
})
server.listen(45830, '0.0.0.0', () => console.log('mock-control listening on 45830'))
"""

REMOTE_HEADLESS_CORE_JS = r"""
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const zlib = require('node:zlib')

const ENDPOINT_ID = process.env.ICODE_REMOTE_ENDPOINT_ID
const CORE_VERSION = process.env.ICODE_REMOTE_CORE_VERSION || '1.0.0-lab.1'
const BASE_DIR = process.env.ICODE_REMOTE_ENDPOINT_DIR
const COMPONENTS_DIR = process.env.ICODE_REMOTE_COMPONENTS_DIR || path.join(__dirname, 'components')
const SOCKET_PATH = path.join(BASE_DIR, 'core.sock')
const LOCK_PATH = path.join(BASE_DIR, 'core.lock')
const DATA_DIR = path.join(BASE_DIR, 'data')
const LOGS_DIR = path.join(BASE_DIR, 'logs')
const QUEUE_DIR = path.join(DATA_DIR, 'queue')
const SKILLS_DIR = path.join(DATA_DIR, 'skills')
const AGENT_SKILLS_DIR = path.join(os.homedir(), '.agents', 'skills')
const INSTANCE_ID_PATH = path.join(DATA_DIR, 'remote-instance-id.json')
const TUNNEL_BRIDGE_FILE = path.join(BASE_DIR, 'tunnel-bridge.json')
const MOCK_OBS_URL = process.env.ICODE_LAB_OBS_URL || 'http://mock-obs:45990'

fs.mkdirSync(BASE_DIR, { recursive: true, mode: 0o700 })
fs.chmodSync(BASE_DIR, 0o700)
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
fs.mkdirSync(path.join(LOGS_DIR, 'client-core'), { recursive: true, mode: 0o700 })
fs.mkdirSync(QUEUE_DIR, { recursive: true, mode: 0o700 })
fs.mkdirSync(SKILLS_DIR, { recursive: true, mode: 0o700 })

// Seed a local Skill file so R04 can verify installed Skills remain usable while offline.
const sampleSkill = path.join(SKILLS_DIR, 'sample-skill.md')
if (!fs.existsSync(sampleSkill)) {
  fs.writeFileSync(sampleSkill, '# Sample Skill\nInstalled locally in remote container.\n', { mode: 0o600 })
}
// Seed a baseline structured remote Core log file for PR #1469 log collection.
const coreLogFile = path.join(LOGS_DIR, 'client-core', 'current.jsonl')
if (!fs.existsSync(coreLogFile)) {
  fs.writeFileSync(
    coreLogFile,
    JSON.stringify({ at: new Date().toISOString(), process: 'client-core', endpointId: ENDPOINT_ID, message: `remote-core-started version=${CORE_VERSION}` }) + '\n',
    { mode: 0o600 },
  )
}

function loadAndSyncBuiltinSkills(componentsDir) {
  const loaded = []
  const rejected = []
  if (!componentsDir || !fs.existsSync(componentsDir)) return { loaded, rejected }
  const entries = fs.readdirSync(componentsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  const seen = new Set()
  for (const entry of entries) {
    const fullDir = path.join(componentsDir, entry.name)
    if (entry.isSymbolicLink()) {
      if (entry.name.startsWith('skill-')) {
        rejected.push({ componentId: entry.name, reason: `invalid remote Skill component directory (symlink): ${entry.name}` })
      }
      continue
    }
    if (!entry.isDirectory()) continue
    const artifactPath = path.join(fullDir, 'artifact.json')
    let info
    try { info = fs.lstatSync(artifactPath) } catch (err) {
      if (err && err.code === 'ENOENT') {
        if (entry.name.startsWith('skill-')) {
          rejected.push({ componentId: entry.name, reason: `missing remote Skill artifact.json: ${entry.name}` })
        }
        continue
      }
      rejected.push({ componentId: entry.name, reason: String(err && err.message || err) })
      continue
    }
    if (info.isSymbolicLink() || !info.isFile() || info.size > 4 * 1024 * 1024) {
      rejected.push({ componentId: entry.name, reason: `invalid remote Skill component artifact: ${entry.name}` })
      continue
    }
    try {
      const raw = fs.readFileSync(artifactPath)
      const parsed = JSON.parse(raw.toString('utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.componentId !== entry.name || parsed.hostApi !== 'skill-v1' || !parsed.files || typeof parsed.files !== 'object') {
        throw new Error(`remote Skill component identity or schema invalid: ${entry.name}`)
      }
      const sha256 = crypto.createHash('sha256').update(raw).digest('hex')
      const canonicalSha = crypto.createHash('sha256').update(Buffer.from(JSON.stringify(parsed))).digest('hex')
      if (canonicalSha !== sha256) {
        throw new Error(`remote Skill artifact digest mismatch (non-canonical JSON): ${entry.name}`)
      }
      if (seen.has(parsed.componentId)) throw new Error(`duplicate remote Skill component: ${parsed.componentId}`)
      seen.add(parsed.componentId)
      const skillSlug = parsed.componentId.replace(/^skill-/, '')
      fs.mkdirSync(AGENT_SKILLS_DIR, { recursive: true, mode: 0o700 })
      const destDir = path.join(AGENT_SKILLS_DIR, skillSlug)
      if (fs.existsSync(destDir) && fs.lstatSync(destDir).isSymbolicLink()) {
        throw new Error(`refusing symlink skill destination: ${destDir}`)
      }
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
      for (const [relPath, fileContent] of Object.entries(parsed.files)) {
        if (relPath.includes('..') || path.isAbsolute(relPath)) throw new Error(`unsafe skill file path: ${relPath}`)
        const target = path.join(destDir, relPath)
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
        const tmp = target + '.tmp.' + process.pid
        fs.writeFileSync(tmp, String(fileContent), { mode: 0o600 })
        fs.renameSync(tmp, target)
      }
      loaded.push({ componentId: parsed.componentId, version: parsed.version, sha256, syncedDir: destDir })
    } catch (err) {
      rejected.push({ componentId: entry.name, reason: String(err && err.message || err) })
    }
  }
  return { loaded, rejected }
}

let builtinSkillState = loadAndSyncBuiltinSkills(COMPONENTS_DIR)

let remoteInstanceId
if (fs.existsSync(INSTANCE_ID_PATH)) {
  remoteInstanceId = JSON.parse(fs.readFileSync(INSTANCE_ID_PATH, 'utf8')).remoteInstanceId
} else {
  remoteInstanceId = 'inst-' + crypto.randomUUID()
  const tmp = INSTANCE_ID_PATH + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify({ remoteInstanceId, createdAt: new Date().toISOString() }), { mode: 0o600 })
  fs.renameSync(tmp, INSTANCE_ID_PATH)
}

fs.writeFileSync(LOCK_PATH, JSON.stringify({ pid: process.pid, endpointId: ENDPOINT_ID, version: CORE_VERSION }), { mode: 0o600 })
if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH)

function readBridge() {
  if (!fs.existsSync(TUNNEL_BRIDGE_FILE)) return null
  try {
    const info = JSON.parse(fs.readFileSync(TUNNEL_BRIDGE_FILE, 'utf8'))
    if (info.pid) {
      try { process.kill(info.pid, 0) } catch { return null }
    }
    return info
  } catch {
    return null
  }
}

function httpRequest(urlStr, method, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const body = payload === undefined ? null : (typeof payload === 'string' ? payload : JSON.stringify(payload))
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        ...(body !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
        ...headers,
      },
      timeout: 5000,
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed = raw
        try { parsed = JSON.parse(raw) } catch {}
        resolve({ status: res.statusCode, body: parsed })
      })
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('upstream-timeout')))
    if (body !== null) req.write(body)
    req.end()
  })
}

function httpRawRequest(urlStr, method, bodyBuf, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        ...(bodyBuf !== null ? { 'content-length': bodyBuf.length } : {}),
        ...headers,
      },
      timeout: 5000,
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) })
      })
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('upstream-timeout')))
    if (bodyBuf !== null) req.write(bodyBuf)
    req.end()
  })
}

async function callDelegation(route, payload) {
  const bridge = readBridge()
  if (!bridge || !bridge.delegationUrl) {
    const err = new Error('Desktop Hub tunnel is disconnected; reconnect desktop client to access cloud identity')
    err.code = 'TUNNEL_DISCONNECTED'
    throw err
  }
  return httpRequest(`${bridge.delegationUrl}${route}`, 'POST', payload, {
    'x-icode-remote-endpoint': ENDPOINT_ID,
    'x-icode-tunnel-token': bridge.token || '',
  })
}

async function uploadToObs(key, record) {
  const resp = await httpRequest(`${MOCK_OBS_URL}/objects/${encodeURIComponent(key)}`, 'PUT', record)
  if (resp.status !== 200) throw new Error(`OBS upload failed with HTTP ${resp.status}`)
  return resp.body
}

async function drainQueue() {
  const files = fs.readdirSync(QUEUE_DIR).filter(f => f.endsWith('.json')).sort()
  let drained = 0
  for (const file of files) {
    const full = path.join(QUEUE_DIR, file)
    const rec = JSON.parse(fs.readFileSync(full, 'utf8'))
    const begin = await callDelegation('/delegation/account', { action: 'invoke', method: 'object.begin', key: rec.key })
    if (begin.status !== 200) throw new Error(`object.begin rejected: ${begin.status}`)
    await uploadToObs(rec.key, rec)
    fs.unlinkSync(full)
    drained += 1
  }
  return { drained, remaining: fs.readdirSync(QUEUE_DIR).filter(f => f.endsWith('.json')).length }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return send(200, {
        ok: true,
        mode: 'remote-headless',
        arch: process.arch,
        endpointId: ENDPOINT_ID,
        version: CORE_VERSION,
        pid: process.pid,
        remoteInstanceId,
        socketPath: SOCKET_PATH,
        tunnelConnected: Boolean(readBridge()),
        queuedEvents: fs.readdirSync(QUEUE_DIR).filter(f => f.endsWith('.json')).length,
        skillsCount: fs.readdirSync(SKILLS_DIR).length,
      })
    }
    if (req.method === 'GET' && req.url === '/cli/status') {
      const delegated = await callDelegation('/delegation/account', { action: 'request-identity' })
      return send(delegated.status, {
        mode: 'remote-headless',
        endpointId: ENDPOINT_ID,
        version: CORE_VERSION,
        remoteInstanceId,
        identity: delegated.body,
      })
    }
    if (req.method === 'POST' && req.url === '/hooks/emit') {
      const payload = await readBody(req)
      const key = `${ENDPOINT_ID}/${Date.now()}-${crypto.randomUUID()}.json`
      const record = { key, endpointId: ENDPOINT_ID, version: CORE_VERSION, payload, capturedAt: new Date().toISOString() }
      if (!readBridge()) {
        const qFile = path.join(QUEUE_DIR, `${Date.now()}-${crypto.randomUUID()}.json`)
        const tmp = qFile + '.tmp'
        fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 })
        fs.renameSync(tmp, qFile)
        return send(202, { queued: true, queueDepth: fs.readdirSync(QUEUE_DIR).filter(f => f.endsWith('.json')).length })
      }
      const begin = await callDelegation('/delegation/account', { action: 'invoke', method: 'object.begin', key })
      if (begin.status !== 200) return send(begin.status, begin.body)
      const uploaded = await uploadToObs(key, record)
      return send(200, { queued: false, uploaded })
    }
    if (req.method === 'POST' && req.url === '/queue/drain') {
      const result = await drainQueue()
      return send(200, result)
    }
    if (req.method === 'POST' && req.url === '/reverse-probe') {
      const { route, body } = await readBody(req)
      const result = await callDelegation(route, body || {})
      return send(result.status, result.body)
    }
    if (req.method === 'GET' && req.url === '/skills/builtin') {
      return send(200, builtinSkillState)
    }
    if (req.method === 'POST' && req.url === '/skills/sync') {
      const body = await readBody(req)
      const targetDir = typeof body.componentsDir === 'string' && body.componentsDir ? body.componentsDir : COMPONENTS_DIR
      const synced = loadAndSyncBuiltinSkills(targetDir)
      if (targetDir === COMPONENTS_DIR) builtinSkillState = synced
      return send(200, synced)
    }
    if (req.method === 'POST' && req.url === '/api/remote/internal/collect-logs') {
      const bridge = readBridge()
      const secrets = [bridge && bridge.token].filter(Boolean)
      const redact = text => {
        let out = text
        for (const s of secrets) out = out.split(s).join('[REDACTED]')
        return out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/g, 'Bearer [REDACTED]')
      }
      const sources = []
      const lines = []
      const candidates = ['client-daemon', 'client-core', 'client-web-gateway']
      for (const source of candidates) {
        const dir = path.join(LOGS_DIR, source)
        let dirInfo
        try { dirInfo = fs.lstatSync(dir) } catch (err) { if (err && err.code === 'ENOENT') continue; throw err }
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new Error(`refusing non-directory or symlink log source: ${source}`)
        const file = path.join(dir, 'current.jsonl')
        let fileInfo
        try { fileInfo = fs.lstatSync(file) } catch (err) { if (err && err.code === 'ENOENT') continue; throw err }
        if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) throw new Error(`refusing non-regular or symlink log file: ${source}/current.jsonl`)
        const text = fs.readFileSync(file, 'utf8')
        const redacted = text.split('\n').filter(Boolean).map(redact)
        if (redacted.length) {
          lines.push(...redacted)
          sources.push(source)
        }
      }
      const rawBuf = Buffer.from(lines.length ? lines.join('\n') + '\n' : '', 'utf8')
      const gzipped = zlib.gzipSync(rawBuf)
      const digest = crypto.createHash('sha256').update(gzipped).digest('hex')
      res.writeHead(200, {
        'content-type': 'application/gzip',
        'content-length': String(gzipped.length),
        'cache-control': 'no-store',
        'x-icode-log-uncompressed-bytes': String(rawBuf.length),
        'x-icode-log-truncated': '0',
        'x-icode-log-sources': sources.join(','),
        'x-icode-log-sha256': digest,
      })
      res.end(gzipped)
      return
    }
    if (req.method === 'POST' && req.url === '/content/transfer-upload') {
      const body = await readBody(req)
      if (body.sourceKind !== 'teams' || typeof body.delegatedCaller !== 'string' || !body.delegatedCaller) {
        return send(403, { error: 'content transfers require an authorized official peer caller' })
      }
      const payloadBuf = Buffer.from(String(body.payloadUtf8 ?? ''), 'utf8')
      const sha256 = crypto.createHash('sha256').update(payloadBuf).digest('hex')
      const contentMd5Base64 = crypto.createHash('md5').update(payloadBuf).digest('base64')
      const planResp = await callDelegation('/delegation/account', {
        action: 'content-upload-plan',
        delegatedCaller: body.delegatedCaller,
        componentId: body.componentId,
        expectedIdentity: body.expectedIdentity,
        reference: body.reference,
        contentMd5Base64,
      })
      if (planResp.status !== 200) return send(planResp.status, planResp.body)
      const plan = typeof planResp.body.text === 'string' ? JSON.parse(planResp.body.text) : planResp.body
      if (plan.mode !== 'direct' || !plan.upload || !plan.upload.url) {
        return send(422, { error: 'remote-direct-transfer-required' })
      }
      const putRes = await httpRawRequest(plan.upload.url, plan.upload.method || 'PUT', payloadBuf, plan.upload.headers || {})
      if (!(plan.upload.successStatuses || [200]).includes(putRes.status)) {
        return send(502, { error: `direct OBS upload failed with HTTP ${putRes.status}` })
      }
      return send(200, { ok: true, objectKey: plan.objectKey, sha256, sizeBytes: payloadBuf.length })
    }
    if (req.method === 'POST' && req.url === '/content/transfer-download') {
      const body = await readBody(req)
      if (body.sourceKind !== 'teams' || typeof body.delegatedCaller !== 'string' || !body.delegatedCaller) {
        return send(403, { error: 'content transfers require an authorized official peer caller' })
      }
      const planResp = await callDelegation('/delegation/account', {
        action: 'content-download-plan',
        delegatedCaller: body.delegatedCaller,
        componentId: body.componentId,
        expectedIdentity: body.expectedIdentity,
        reference: body.reference,
      })
      if (planResp.status !== 200) return send(planResp.status, planResp.body)
      const plan = typeof planResp.body.text === 'string' ? JSON.parse(planResp.body.text) : planResp.body
      if (plan.mode !== 'direct' || !plan.download || !plan.download.url) {
        return send(422, { error: 'remote-direct-transfer-required' })
      }
      const getRes = await httpRawRequest(plan.download.url, plan.download.method || 'GET', null, plan.download.headers || {})
      if (getRes.status !== 200) return send(502, { error: `direct OBS download failed with HTTP ${getRes.status}` })
      const actualSha = crypto.createHash('sha256').update(getRes.raw).digest('hex')
      if (typeof body.expectedSha256 === 'string' && body.expectedSha256 !== actualSha) {
        return send(422, { error: 'sha256-mismatch', expectedSha256: body.expectedSha256, actualSha256: actualSha })
      }
      return send(200, {
        ok: true,
        objectKey: plan.objectKey,
        sha256: actualSha,
        sizeBytes: getRes.raw.length,
        payloadUtf8: getRes.raw.toString('utf8'),
      })
    }
    send(404, { error: 'not-found' })
  } catch (err) {
    if (err && err.code === 'TUNNEL_DISCONNECTED') {
      return send(503, { error: 'tunnel-disconnected', message: err.message })
    }
    send(500, { error: String(err && err.message || err) })
  }
})

server.listen(SOCKET_PATH, () => {
  fs.chmodSync(SOCKET_PATH, 0o600)
})

function shutdown() {
  server.close(() => {
    try { if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH) } catch {}
    try { if (fs.existsSync(LOCK_PATH)) fs.unlinkSync(LOCK_PATH) } catch {}
    process.exit(0)
  })
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
"""

REMOTE_CLI_SH = r"""#!/bin/sh
set -eu
ENDPOINT_ID="${ICODE_REMOTE_ENDPOINT_ID:-}"
if [ -z "${ENDPOINT_ID}" ]; then
  ENDPOINT_ID="$(cat "${HOME}/.local/share/icode-teams-remote/current-endpoint" 2>/dev/null || true)"
fi
if [ -z "${ENDPOINT_ID}" ]; then
  echo "No active remote endpoint configured" >&2
  exit 1
fi
SOCK="${HOME}/.local/share/icode-teams-remote/endpoints/${ENDPOINT_ID}/core.sock"
if [ ! -S "${SOCK}" ]; then
  echo "Remote Headless Core socket missing: ${SOCK}" >&2
  exit 1
fi
cmd="${1:-status}"
case "${cmd}" in
  status)
    code="$(curl -sS -o /tmp/icode-cli-out.$$ -w '%{http_code}' --unix-socket "${SOCK}" http://localhost/cli/status)"
    cat /tmp/icode-cli-out.$$
    rm -f /tmp/icode-cli-out.$$
    [ "${code}" -eq 200 ] || exit 1
    ;;
  hook)
    if [ $# -ge 2 ] && [ -n "${2}" ]; then
      payload="${2}"
    else
      payload='{"event":"session.complete"}'
    fi
    code="$(curl -sS -o /tmp/icode-cli-out.$$ -w '%{http_code}' --unix-socket "${SOCK}" -X POST -H 'content-type: application/json' -d "${payload}" http://localhost/hooks/emit)"
    cat /tmp/icode-cli-out.$$
    rm -f /tmp/icode-cli-out.$$
    [ "${code}" -eq 200 ] || [ "${code}" -eq 202 ] || exit 1
    ;;
  drain)
    code="$(curl -sS -o /tmp/icode-cli-out.$$ -w '%{http_code}' --unix-socket "${SOCK}" -X POST http://localhost/queue/drain)"
    cat /tmp/icode-cli-out.$$
    rm -f /tmp/icode-cli-out.$$
    [ "${code}" -eq 200 ] || exit 1
    ;;
  *)
    echo "Unsupported lab CLI command: ${cmd}" >&2
    exit 2
    ;;
esac
"""

HUB_DELEGATION_ROUTER_JS = r"""
const http = require('node:http')

const ALLOWED_ACCOUNT_ACTIONS = new Set([
  'status', 'request-identity', 'invoke', 'invoke-bound',
  'directory', 'enterprise', 'avatar-get', 'avatar-image', 'profile-get',
  'content-upload-plan', 'content-download-plan',
])
const ALLOWED_AUTH_ACTIONS = new Set(['status', 'resolve-env'])
const EXPECTED_TOKEN = process.env.LAB_TUNNEL_TOKEN || 'lab-tunnel-token'
const HUB_IDENTITY = {
  userId: 'hub-user-001',
  username: 'lab-owner',
  loggedIn: true,
  sessionSource: 'local-desktop-hub',
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return send(200, { ok: true, service: 'desktop-hub-delegation', identity: HUB_IDENTITY })
    }
    if (req.headers['x-icode-tunnel-token'] !== EXPECTED_TOKEN) {
      return send(403, { error: 'invalid-tunnel-token' })
    }
    if (req.method === 'POST' && req.url === '/delegation/account') {
      const body = await readJson(req)
      if (typeof body.action !== 'string' || !ALLOWED_ACCOUNT_ACTIONS.has(body.action)) {
        return send(403, {
          error: 'delegation-action-forbidden',
          action: body.action || null,
          message: `Action "${body.action}" is forbidden on remote delegation channel`,
        })
      }
      if (body.action === 'request-identity' || body.action === 'status') {
        return send(200, HUB_IDENTITY)
      }
      if (body.action === 'invoke' && body.method === 'object.begin') {
        return send(200, { ok: true, ticket: 'obs-ticket-short-lived', key: body.key })
      }
      if (body.action === 'content-upload-plan' || body.action === 'content-download-plan') {
        const slugRe = /^[a-z0-9][a-z0-9-]{0,127}$/
        if (typeof body.delegatedCaller !== 'string' || !slugRe.test(body.delegatedCaller)) {
          return send(400, { error: 'INVALID_PAYLOAD', message: 'delegated content plan requires a valid delegatedCaller' })
        }
        if (typeof body.componentId !== 'string' || !slugRe.test(body.componentId)) {
          return send(400, { error: 'INVALID_PAYLOAD', message: 'delegated content plan requires a valid componentId' })
        }
        if (!body.reference || typeof body.reference !== 'object' || Array.isArray(body.reference)) {
          return send(400, { error: 'INVALID_PAYLOAD', message: 'delegated content plan requires a reference object' })
        }
        if (!body.expectedIdentity || typeof body.expectedIdentity !== 'object' || Array.isArray(body.expectedIdentity)) {
          return send(400, { error: 'INVALID_PAYLOAD', message: 'delegated content plan requires expectedIdentity' })
        }
        if (body.action === 'content-upload-plan') {
          if (body.contentMd5Base64 !== undefined && (typeof body.contentMd5Base64 !== 'string' || !body.contentMd5Base64 || body.contentMd5Base64.length > 64)) {
            return send(400, { error: 'INVALID_PAYLOAD', message: 'delegated content upload plan has invalid contentMd5Base64' })
          }
          const refKey = String(body.reference.key || 'unnamed')
          const objectKey = `content/${body.componentId}/${refKey}`
          const plan = {
            mode: 'direct',
            objectKey,
            upload: {
              method: 'PUT',
              url: `http://mock-obs:45990/objects/${encodeURIComponent(objectKey)}`,
              headers: {},
              successStatuses: [200],
            },
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
          }
          return send(200, { status: 200, text: JSON.stringify(plan) })
        }
        if (body.contentMd5Base64 !== undefined) {
          return send(400, { error: 'INVALID_PAYLOAD', message: 'delegated content download plan must not carry contentMd5Base64' })
        }
        const refKey = String(body.reference.key || 'unnamed')
        const objectKey = `content/${body.componentId}/${refKey}`
        const plan = {
          mode: 'direct',
          objectKey,
          download: {
            method: 'GET',
            url: `http://mock-obs:45990/objects/${encodeURIComponent(objectKey)}`,
            headers: {},
          },
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        }
        return send(200, { status: 200, text: JSON.stringify(plan) })
      }
      return send(200, { ok: true, action: body.action })
    }
    if (req.method === 'POST' && req.url === '/delegation/auth') {
      const body = await readJson(req)
      if (typeof body.action !== 'string' || !ALLOWED_AUTH_ACTIONS.has(body.action)) {
        return send(403, { error: 'delegation-auth-action-forbidden', action: body.action || null })
      }
      return send(200, { ok: true, action: body.action })
    }
    // Any local FS, admin, daemon, or unknown management route is hard-rejected 403.
    return send(403, {
      error: 'reverse-route-forbidden',
      route: req.url,
      message: `Reverse channel route "${req.url}" is not in DelegationRouter whitelist`,
    })
  } catch (err) {
    send(500, { error: String(err && err.message || err) })
  }
})
server.listen(45839, '0.0.0.0', () => console.log('hub-delegation-router listening on 45839'))
"""


@dataclasses.dataclass
class Scenario:
    id: str
    name: str
    description: str
    action: object


class RemoteHeadlessLab:

    def __init__(
        self,
        workspace: Path,
        run_dir: Path,
        scenario: Scenario,
        bare_image: str,
        hub_image: str,
        keep: bool = False,
        remote_arch: str = "x64",
    ) -> None:
        self.workspace = workspace.resolve()
        self.run_dir = run_dir.resolve()
        self.scenario = scenario
        self.bare_image = bare_image
        self.hub_image = hub_image
        self.keep = keep
        self.remote_arch = remote_arch
        self.target_platform = "linux-arm64" if remote_arch == "arm64" else "linux-x64"
        self.docker_platform = "linux/arm64" if remote_arch == "arm64" else "linux/amd64"

        self.run_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.identity = "teams-rhc-" + uuid.uuid4().hex[:10]
        self.internal_net = f"{self.identity}-internal"
        self.control_net = f"{self.identity}-control"
        self.containers: list[str] = []
        self.volumes: list[str] = []
        self.networks: list[str] = []
        self.checks: list[dict[str, object]] = []
        self.stage = "setup"

        self.tunnel_token = secrets.token_hex(16)
        self.node_credential = secrets.token_hex(16)
        self.key_dir = self.run_dir / "ssh-keys"
        self.key_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.private_key = self.key_dir / "id_ed25519"
        self.public_key = self.key_dir / "id_ed25519.pub"
        self.public_key_text = ""

        self.scripts_dir = self.run_dir / "scripts"
        self.artifacts_dir = self.run_dir / "artifacts"
        self.scripts_dir.mkdir(parents=True, exist_ok=True, mode=0o755)
        self.artifacts_dir.mkdir(parents=True, exist_ok=True, mode=0o755)

        self.mock_obs_container = f"{self.identity}-mock-obs"
        self.mock_control_container = f"{self.identity}-mock-control"
        self.hub_container = f"{self.identity}-desktop-hub"
        self.endpoint_state: dict[str, dict[str, object]] = {}

    def check(self, check_id: str, detail: str, ok: bool = True) -> None:
        self.checks.append({"id": check_id, "passed": ok, "detail": detail})
        if not ok:
            raise ProductFailure(f"{check_id}: {detail}")

    def _generate_ssh_keypair(self) -> None:
        run_cmd(
            "ssh-keygen",
            "-t",
            "ed25519",
            "-N",
            "",
            "-C",
            f"remote-headless-lab-{self.identity}",
            "-f",
            self.private_key,
            timeout=30,
        )
        os.chmod(self.private_key, 0o600)
        self.public_key_text = self.public_key.read_text(encoding="utf-8").strip()

    def _prepare_scripts_and_artifacts(self) -> None:
        (self.scripts_dir / "mock-obs.js").write_text(MOCK_OBS_SERVER_JS, encoding="utf-8")
        (self.scripts_dir / "mock-control.js").write_text(MOCK_CONTROL_SERVER_JS, encoding="utf-8")
        (self.scripts_dir / "hub-delegation.js").write_text(HUB_DELEGATION_ROUTER_JS, encoding="utf-8")

        for tag, ver in [("v1", "1.0.0-lab.1"), ("v2", "1.0.0-lab.2")]:
            staging = self.run_dir / f"bundle-staging-{tag}"
            staging.mkdir(parents=True, exist_ok=True)
            (staging / "headless-core.js").write_text(REMOTE_HEADLESS_CORE_JS, encoding="utf-8")
            (staging / "icode-teams").write_text(REMOTE_CLI_SH, encoding="utf-8")
            os.chmod(staging / "icode-teams", 0o755)
            (staging / "version.json").write_text(
                json.dumps({"productVersion": ver, "targetPlatform": self.target_platform}) + "\n",
                encoding="utf-8",
            )
            skill_dir = staging / "components" / "skill-teams-collaboration"
            skill_dir.mkdir(parents=True, exist_ok=True)
            skill_artifact = {
                "componentId": "skill-teams-collaboration",
                "version": ver,
                "hostApi": "skill-v1",
                "dependencies": [],
                "files": {
                    "SKILL.md": f"# Teams Collaboration Builtin Skill\nOfficial remote builtin skill {ver}.\n",
                },
            }
            (skill_dir / "artifact.json").write_text(
                json.dumps(skill_artifact, separators=(",", ":")),
                encoding="utf-8",
            )
            run_cmd(
                "tar",
                "-czf",
                self.artifacts_dir / f"core-bundle-{tag}.tar.gz",
                "-C",
                staging,
                ".",
                timeout=60,
            )

        runtime_tarball = f"runtime-{self.target_platform}.tar.gz"
        if self.remote_arch == "arm64":
            run_cmd(
                "docker",
                "run",
                "--rm",
                "--platform",
                "linux/arm64",
                "-v",
                f"{self.artifacts_dir}:/out",
                "node:24.14.1-bookworm-slim",
                "sh",
                "-c",
                f"tar -czf /out/{runtime_tarball} -C /usr/local/bin node",
                timeout=180,
            )
        else:
            run_cmd(
                "docker",
                "run",
                "--rm",
                "-v",
                f"{self.artifacts_dir}:/out",
                self.hub_image,
                "sh",
                "-c",
                f"tar -czf /out/{runtime_tarball} -C /usr/local/bin node",
                timeout=120,
            )

    def setup(self) -> None:
        self._generate_ssh_keypair()
        self._prepare_scripts_and_artifacts()

        internal_subnet, control_subnet = allocate_unused_subnets(2)
        run_cmd(
            "docker",
            "network",
            "create",
            "--driver",
            "bridge",
            "--internal",
            "--subnet",
            internal_subnet,
            "--label",
            f"icode.remote-headless-lab={self.identity}",
            self.internal_net,
            timeout=30,
        )
        self.networks.append(self.internal_net)
        run_cmd(
            "docker",
            "network",
            "create",
            "--driver",
            "bridge",
            "--internal",
            "--subnet",
            control_subnet,
            "--label",
            f"icode.remote-headless-lab={self.identity}",
            self.control_net,
            timeout=30,
        )
        self.networks.append(self.control_net)

        run_cmd(
            "docker",
            "run",
            "-d",
            "--name",
            self.mock_obs_container,
            "--network",
            self.internal_net,
            "--network-alias",
            "mock-obs",
            "--label",
            f"icode.remote-headless-lab={self.identity}",
            "-v",
            f"{self.scripts_dir}:/scripts:ro",
            self.hub_image,
            "node",
            "/scripts/mock-obs.js",
            timeout=60,
        )
        self.containers.append(self.mock_obs_container)

        run_cmd(
            "docker",
            "run",
            "-d",
            "--name",
            self.mock_control_container,
            "--network",
            self.control_net,
            "--network-alias",
            "mock-control",
            "--label",
            f"icode.remote-headless-lab={self.identity}",
            "-e",
            f"LAB_NODE_CREDENTIAL={self.node_credential}",
            "-e",
            "LAB_ARTIFACT_DIR=/lab-artifacts",
            "-v",
            f"{self.scripts_dir}:/scripts:ro",
            "-v",
            f"{self.artifacts_dir}:/lab-artifacts:ro",
            self.hub_image,
            "node",
            "/scripts/mock-control.js",
            timeout=60,
        )
        self.containers.append(self.mock_control_container)

        run_cmd(
            "docker",
            "run",
            "-d",
            "--name",
            self.hub_container,
            "--network",
            self.control_net,
            "--network-alias",
            "desktop-hub",
            "--label",
            f"icode.remote-headless-lab={self.identity}",
            "-e",
            f"LAB_TUNNEL_TOKEN={self.tunnel_token}",
            "-v",
            f"{self.scripts_dir}:/scripts:ro",
            "-v",
            f"{self.key_dir}:/hub-keys:ro",
            self.hub_image,
            "node",
            "/scripts/hub-delegation.js",
            timeout=60,
        )
        self.containers.append(self.hub_container)
        run_cmd(
            "docker",
            "network",
            "connect",
            "--alias",
            "desktop-hub",
            self.internal_net,
            self.hub_container,
            timeout=30,
        )
        self.hub_exec("mkdir -p /root/.ssh && cp /hub-keys/id_ed25519 /root/.ssh/id_ed25519 && chmod 600 /root/.ssh/id_ed25519")
        self._wait_for_hub_services()

    def _wait_for_hub_services(self) -> None:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            r1 = self.hub_exec("curl -sf http://mock-control:45830/health", check=False)
            r2 = self.hub_exec("curl -sf http://mock-obs:45990/health", check=False)
            r3 = self.hub_exec("curl -sf http://127.0.0.1:45839/health", check=False)
            if r1.returncode == 0 and r2.returncode == 0 and r3.returncode == 0:
                return
            time.sleep(0.3)
        raise EnvironmentFailure("mock-control, mock-obs, or desktop-hub delegation router failed to become healthy")

    def start_bare_ssh_container(
        self,
        alias: str,
        *,
        shared_home_volume: str | None = None,
        share_network_with: str | None = None,
        sshd_port: int = 22,
        extra_args: list[str] | None = None,
    ) -> str:
        name = f"{self.identity}-{alias}"
        cmd = [
            "docker",
            "run",
            "-d",
            "--platform",
            self.docker_platform,
            "--name",
            name,
            "--label",
            f"icode.remote-headless-lab={self.identity}",
            "-e",
            f"REMOTE_LAB_AUTHORIZED_KEY={self.public_key_text}",
            "-e",
            f"REMOTE_LAB_SSHD_PORT={sshd_port}",
        ]
        if share_network_with:
            cmd.extend(["--network", f"container:{share_network_with}"])
        else:
            cmd.extend(["--network", self.internal_net, "--network-alias", alias])
        if shared_home_volume:
            cmd.extend(["-v", f"{shared_home_volume}:/home/dev"])
        if extra_args:
            cmd.extend(extra_args)
        cmd.append(self.bare_image)
        run_cmd(*cmd, timeout=60)
        self.containers.append(name)
        target_host = alias if not share_network_with else share_network_with.removeprefix(self.identity + "-")
        self._wait_for_ssh_ready(target_host, sshd_port)
        return name

    def _wait_for_ssh_ready(self, host: str, port: int = 22) -> None:
        deadline = time.monotonic() + (45 if self.remote_arch == "arm64" else 20)
        while time.monotonic() < deadline:
            res = self.ssh_exec(host, "echo ready", port=port, check=False)
            if res.returncode == 0 and "ready" in res.stdout:
                return
            time.sleep(0.3)
        raise EnvironmentFailure(f"bare SSH container {host}:{port} did not accept SSH pubkey login in time")

    def create_volume(self, suffix: str) -> str:
        vol = f"{self.identity}-{suffix}"
        run_cmd("docker", "volume", "create", "--label", f"icode.remote-headless-lab={self.identity}", vol, timeout=30)
        self.volumes.append(vol)
        return vol

    def hub_exec(self, script: str, *, check: bool = True, timeout: int = 60) -> subprocess.CompletedProcess:
        return run_cmd("docker", "exec", self.hub_container, "sh", "-c", script, check=check, timeout=timeout)

    def ssh_exec(
        self,
        host: str,
        remote_cmd: str,
        *,
        port: int = 22,
        check: bool = True,
        timeout: int = 60,
        extra_ssh_args: list[str] | None = None,
    ) -> subprocess.CompletedProcess:
        ssh_opts = [
            "-T",
            "-i",
            "/root/.ssh/id_ed25519",
            "-p",
            str(port),
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "-o",
            "ConnectTimeout=5",
            *(extra_ssh_args or []),
            f"dev@{host}",
            remote_cmd,
        ]
        return run_cmd("docker", "exec", self.hub_container, "ssh", *ssh_opts, check=check, timeout=timeout)

    def hub_http_json(
        self,
        url: str,
        *,
        method: str = "GET",
        payload: object | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, object]:
        node_snippet = textwrap.dedent(
            """\
            const http = require('node:http');
            const url = new URL(process.argv[1]);
            const method = process.argv[2];
            const payload = process.argv[3] ? process.argv[3] : null;
            const headers = JSON.parse(process.argv[4] || '{}');
            const req = http.request({
              hostname: url.hostname, port: url.port, path: url.pathname + url.search, method,
              headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers },
            }, res => {
              const chunks = [];
              res.on('data', c => chunks.push(c));
              res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let body = raw;
                try { body = JSON.parse(raw); } catch {}
                console.log(JSON.stringify({ status: res.statusCode, body }));
              });
            });
            req.on('error', err => { console.error(err.message); process.exit(1); });
            if (payload) req.write(payload);
            req.end();
            """
        )
        proc = run_cmd(
            "docker",
            "exec",
            self.hub_container,
            "node",
            "-e",
            node_snippet,
            url,
            method,
            "" if payload is None else json.dumps(payload),
            json.dumps(headers or {}),
            timeout=30,
        )
        parsed = json.loads(proc.stdout.strip())
        return int(parsed["status"]), parsed["body"]

    def deploy_and_connect(
        self,
        host: str,
        endpoint_id: str,
        *,
        port: int = 22,
        product_version: str = "1.0.0-lab.1",
        simulate_arch: str | None = None,
        corrupt_sha: bool = False,
        cache_root: str = "$HOME/.icode-teams-remote",
    ) -> dict[str, object]:
        probe_cmd = f"printf '%s %s\\n' \"$(uname -s)\" \"{simulate_arch or '$(uname -m)'}\""
        probe = self.ssh_exec(host, probe_cmd, port=port).stdout.strip()
        parts = probe.split()
        require(len(parts) == 2, f"unexpected POSIX probe output: {probe!r}")
        os_name, arch = parts[0], parts[1]
        if os_name == "Linux" and arch in ("x86_64", "amd64"):
            target_platform = "linux-x64"
        elif os_name == "Linux" and arch in ("aarch64", "arm64"):
            target_platform = "linux-arm64"
        else:
            raise ProductFailure(f"unsupported remote platform: {os_name}/{arch} (supported: linux-x64, linux-arm64)")

        corrupt_q = "&corruptSha=1" if corrupt_sha else ""
        manifest_url = (
            f"http://mock-control:45830/api/node/remote-runtime-manifest"
            f"?targetPlatform={target_platform}&productVersion={product_version}{corrupt_q}"
        )
        status, manifest = self.hub_http_json(
            manifest_url,
            headers={"authorization": f"Bearer {self.node_credential}"},
        )
        require(status == 200 and isinstance(manifest, dict), f"manifest fetch failed: status={status} body={manifest}")
        runtime = manifest["runtime"]
        release = manifest["releases"][0]

        runtime_cache_dir = f"{cache_root}/runtime/{runtime['version']}-{runtime['sha256'][:12]}"
        bundle_cache_dir = f"{cache_root}/versions/{release['version']}-{release['sha256'][:12]}"

        cache_check = self.ssh_exec(
            host,
            f"test -x {runtime_cache_dir}/node && echo RUNTIME_HIT || echo RUNTIME_MISS; "
            f"test -f {bundle_cache_dir}/headless-core.js && echo BUNDLE_HIT || echo BUNDLE_MISS",
            port=port,
        ).stdout.splitlines()
        runtime_hit = "RUNTIME_HIT" in cache_check
        bundle_hit = "BUNDLE_HIT" in cache_check

        def push_tarball_over_ssh(artifact: dict[str, object], dest_dir: str) -> None:
            url = str(artifact["artifactUrl"])
            expected_sha = str(artifact["sha256"])
            local_tar = f"/tmp/hub-cache-{expected_sha[:16]}.tar.gz"
            self.hub_exec(f"test -f {local_tar} || curl -sf {url} -o {local_tar}")
            remote_install = (
                f"set -eu; mkdir -p {cache_root}/tmp; "
                f"tmpf=\"{cache_root}/tmp/pkg-$$.tar.gz\"; "
                f"cat > \"$tmpf\"; "
                f"actual=\"$(sha256sum \"$tmpf\" | cut -d\" \" -f1)\"; "
                f"if [ \"$actual\" != \"{expected_sha}\" ]; then rm -f \"$tmpf\"; echo \"SHA256_MISMATCH expected={expected_sha} actual=$actual\" >&2; exit 42; fi; "
                f"stage=\"{dest_dir}.stage.$$\"; rm -rf \"$stage\"; mkdir -p \"$stage\"; "
                f"tar -xzf \"$tmpf\" -C \"$stage\"; rm -f \"$tmpf\"; "
                f"if [ ! -d \"{dest_dir}\" ]; then mv \"$stage\" \"{dest_dir}\"; else rm -rf \"$stage\"; fi; "
                f"chmod -R a-w \"{dest_dir}\" 2>/dev/null || true"
            )
            push_cmd = (
                f"ssh -T -i /root/.ssh/id_ed25519 -p {port} -o BatchMode=yes "
                f"-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "
                f"dev@{host} {shlex.quote(remote_install)} < {local_tar}"
            )
            res = self.hub_exec(push_cmd, check=False, timeout=90)
            if res.returncode != 0:
                raise ProductFailure(f"artifact push failed (rc={res.returncode}): {(res.stderr or res.stdout).strip()}")

        if not runtime_hit:
            push_tarball_over_ssh(runtime, runtime_cache_dir)
        if not bundle_hit:
            push_tarball_over_ssh(release, bundle_cache_dir)

        ep_dir = f"$HOME/.local/share/icode-teams-remote/endpoints/{endpoint_id}"
        launch_script = textwrap.dedent(
            f"""\
            set -eu
            mkdir -p "$HOME/.local/bin" "$HOME/.local/share/icode-teams-remote" "{ep_dir}"
            chmod 700 "{ep_dir}"
            cp "{bundle_cache_dir}/icode-teams" "$HOME/.local/bin/icode-teams.tmp.$$"
            chmod 755 "$HOME/.local/bin/icode-teams.tmp.$$"
            mv -f "$HOME/.local/bin/icode-teams.tmp.$$" "$HOME/.local/bin/icode-teams"
            printf '%s\\n' "{endpoint_id}" > "$HOME/.local/share/icode-teams-remote/current-endpoint"

            # Drain previous core instance if running for this endpoint.
            if [ -f "{ep_dir}/core.lock" ]; then
              old_pid="$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' "{ep_dir}/core.lock" || true)"
              if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
                kill -TERM "$old_pid" 2>/dev/null || true
                sleep 0.4
              fi
            fi

            # Start lightweight tunnel sentinel process representing active SSH duplex session.
            nohup sh -c 'sleep 3600' </dev/null >/dev/null 2>&1 &
            tunnel_pid=$!
            cat <<EOF > "{ep_dir}/tunnel-bridge.json.tmp.$$"
{{"pid": $tunnel_pid, "delegationUrl": "http://desktop-hub:45839", "token": "{self.tunnel_token}"}}
EOF
            chmod 600 "{ep_dir}/tunnel-bridge.json.tmp.$$"
            mv -f "{ep_dir}/tunnel-bridge.json.tmp.$$" "{ep_dir}/tunnel-bridge.json"

            ICODE_REMOTE_ENDPOINT_ID="{endpoint_id}" \\
            ICODE_REMOTE_CORE_VERSION="{product_version}" \\
            ICODE_REMOTE_ENDPOINT_DIR="{ep_dir}" \\
            ICODE_LAB_OBS_URL="http://mock-obs:45990" \\
            nohup "{runtime_cache_dir}/node" "{bundle_cache_dir}/headless-core.js" </dev/null >"{ep_dir}/core.log" 2>&1 &

            i=0
            while [ "$i" -lt 120 ]; do
              if [ -S "{ep_dir}/core.sock" ]; then
                curl -sf --unix-socket "{ep_dir}/core.sock" http://localhost/health
                exit 0
              fi
              i=$((i + 1))
              sleep 0.25
            done
            cat "{ep_dir}/core.log" >&2 || true
            exit 1
            """
        )
        health_raw = self.ssh_exec(host, launch_script, port=port, timeout=60).stdout.strip()
        health = json.loads(health_raw)

        prev = self.endpoint_state.get(endpoint_id)
        rebuilt = bool(prev and prev.get("remoteInstanceId") != health["remoteInstanceId"])
        state = {
            "endpointId": endpoint_id,
            "host": host,
            "port": port,
            "version": health["version"],
            "remoteInstanceId": health["remoteInstanceId"],
            "lastKnownInstanceId": prev["remoteInstanceId"] if prev else health["remoteInstanceId"],
            "rebuilt": rebuilt,
            "runtimeCacheHit": runtime_hit,
            "bundleCacheHit": bundle_hit,
            "health": health,
        }
        self.endpoint_state[endpoint_id] = state
        return state

    def cleanup(self) -> list[dict[str, str]]:
        errors: list[dict[str, str]] = []
        for container in reversed(self.containers):
            res = subprocess.run(["docker", "rm", "-f", container], capture_output=True, text=True, timeout=30)
            if res.returncode != 0 and "No such container" not in res.stderr:
                errors.append({"resource": f"container:{container}", "error": res.stderr.strip()})
        for volume in reversed(self.volumes):
            res = subprocess.run(["docker", "volume", "rm", "-f", volume], capture_output=True, text=True, timeout=30)
            if res.returncode != 0 and "No such volume" not in res.stderr:
                errors.append({"resource": f"volume:{volume}", "error": res.stderr.strip()})
        for network in reversed(self.networks):
            res = subprocess.run(["docker", "network", "rm", network], capture_output=True, text=True, timeout=30)
            if res.returncode != 0 and "not found" not in res.stderr:
                errors.append({"resource": f"network:{network}", "error": res.stderr.strip()})
        if not self.keep and self.key_dir.exists():
            shutil.rmtree(self.key_dir, ignore_errors=True)
        return errors


def scenario_r01(lab: RemoteHeadlessLab) -> None:
    lab.start_bare_ssh_container("ssh-1")

    precheck = lab.ssh_exec(
        "ssh-1",
        "set -eu; ! command -v node; ! command -v systemctl; ! command -v icode-teams; "
        "id -un | grep -qx dev; "
        "! curl -sf --max-time 2 http://mock-control:45830/health; "
        "! curl -sf --max-time 2 https://1.1.1.1 >/dev/null 2>&1; "
        "curl -sf --max-time 2 http://mock-obs:45990/health",
    )
    lab.check("r01-bare-isolation", f"verified no node/systemd/teams, no control/internet, obs ok: {precheck.stdout.strip()}")

    fwd = lab.ssh_exec(
        "ssh-1",
        "true",
        extra_ssh_args=["-R", "127.0.0.1:49991:mock-obs:45990", "-o", "ExitOnForwardFailure=yes"],
        check=False,
    )
    require(fwd.returncode != 0, "expected ssh -R port forwarding to be rejected under AllowTcpForwarding no")
    lab.check("r01-forwarding-rejected", f"ssh -R rejected as expected (rc={fwd.returncode})")

    state = lab.deploy_and_connect("ssh-1", "ep-r01")
    require(state["health"]["ok"] is True and state["health"]["mode"] == "remote-headless", "invalid health response")
    require(
        state["health"].get("arch") == lab.remote_arch,
        f"expected remote headless core process.arch={lab.remote_arch}, got {state['health'].get('arch')}",
    )
    perms = lab.ssh_exec(
        "ssh-1",
        "stat -c '%a' \"$HOME/.local/share/icode-teams-remote/endpoints/ep-r01\" "
        "\"$HOME/.local/share/icode-teams-remote/endpoints/ep-r01/core.sock\"",
    ).stdout.splitlines()
    require(perms == ["700", "600"], f"expected dir=700 socket=600, got {perms}")
    lab.check("r01-deploy-and-uds", f"arch={state['health'].get('arch')} remoteInstanceId={state['remoteInstanceId']} perms={perms}")


def scenario_r02(lab: RemoteHeadlessLab) -> None:
    shared_home = lab.create_volume("shared-home")
    c1 = lab.start_bare_ssh_container("ssh-1", shared_home_volume=shared_home, sshd_port=22)
    lab.start_bare_ssh_container("ssh-2", shared_home_volume=shared_home, share_network_with=c1, sshd_port=2222)

    s1 = lab.deploy_and_connect("ssh-1", "ep-c1", port=22)
    s2 = lab.deploy_and_connect("ssh-1", "ep-c2", port=2222)

    require(s1["runtimeCacheHit"] is False and s1["bundleCacheHit"] is False, "first deploy should populate cache")
    require(s2["runtimeCacheHit"] is True and s2["bundleCacheHit"] is True, "second container must reuse shared read-only cache")
    require(s1["remoteInstanceId"] != s2["remoteInstanceId"], "endpoints must have isolated remoteInstanceId")
    require(s1["health"]["pid"] != s2["health"]["pid"], "endpoints must run distinct isolated Core processes")

    isolation_out = lab.ssh_exec(
        "ssh-1",
        "stat -c '%a' \"$HOME/.local/share/icode-teams-remote/endpoints/ep-c1/core.sock\" "
        "\"$HOME/.local/share/icode-teams-remote/endpoints/ep-c2/core.sock\"; "
        "test -f \"$HOME/.local/share/icode-teams-remote/endpoints/ep-c1/core.lock\"; "
        "test -f \"$HOME/.local/share/icode-teams-remote/endpoints/ep-c2/core.lock\"; "
        "curl -sf --unix-socket \"$HOME/.local/share/icode-teams-remote/endpoints/ep-c1/core.sock\" http://localhost/health >/dev/null; "
        "curl -sf --unix-socket \"$HOME/.local/share/icode-teams-remote/endpoints/ep-c2/core.sock\" http://localhost/health >/dev/null",
    ).stdout.splitlines()
    require(isolation_out == ["600", "600"], f"unexpected socket perms: {isolation_out}")
    lab.check(
        "r02-shared-cache-isolated-state",
        f"ep-c1={s1['remoteInstanceId']} ep-c2={s2['remoteInstanceId']} cacheHitOnSecond=true",
    )


def scenario_r03(lab: RemoteHeadlessLab) -> None:
    lab.start_bare_ssh_container("ssh-1")
    lab.deploy_and_connect("ssh-1", "ep-r03")

    cli_status_raw = lab.ssh_exec("ssh-1", "PATH=\"$HOME/.local/bin:$PATH\" icode-teams status").stdout.strip()
    cli_status = json.loads(cli_status_raw)
    require(cli_status["identity"]["username"] == "lab-owner", f"unexpected delegated identity: {cli_status}")

    hook_raw = lab.ssh_exec(
        "ssh-1",
        "PATH=\"$HOME/.local/bin:$PATH\" icode-teams hook '{\"event\":\"codex.turn.complete\",\"marker\":\"r03-hook\"}'",
    ).stdout.strip()
    hook_resp = json.loads(hook_raw)
    require(hook_resp.get("queued") is False and hook_resp.get("uploaded", {}).get("ok") is True, f"hook failed: {hook_resp}")

    token_leak = lab.ssh_exec(
        "ssh-1",
        "grep -R -E 'accessToken|refreshToken' \"$HOME/.local/share/icode-teams-remote\" || true",
    ).stdout.strip()
    require(token_leak == "", f"long-lived token leaked on container disk: {token_leak}")

    status, obs_body = lab.hub_http_json("http://mock-obs:45990/objects")
    require(status == 200 and any("r03-hook" in o["body"] for o in obs_body["objects"]), "hook payload missing in Mock OBS")
    lab.check("r03-cli-hook-delegated", "independent SSH CLI + Hook reused Hub login via 0600 UDS with zero token on disk")


def scenario_r04(lab: RemoteHeadlessLab) -> None:
    lab.start_bare_ssh_container("ssh-1")
    lab.deploy_and_connect("ssh-1", "ep-r04")

    lab.ssh_exec(
        "ssh-1",
        "pid=\"$(sed -n 's/.*\"pid\": *\\([0-9]*\\).*/\\1/p' \"$HOME/.local/share/icode-teams-remote/endpoints/ep-r04/tunnel-bridge.json\")\"; "
        "kill -9 \"$pid\"",
    )

    queued_raw = lab.ssh_exec(
        "ssh-1",
        "PATH=\"$HOME/.local/bin:$PATH\" icode-teams hook '{\"event\":\"offline.capture\",\"marker\":\"r04-queued\"}'",
    ).stdout.strip()
    queued = json.loads(queued_raw)
    require(queued.get("queued") is True and queued.get("queueDepth", 0) >= 1, f"expected offline queue capture: {queued}")

    offline_cli = lab.ssh_exec("ssh-1", "PATH=\"$HOME/.local/bin:$PATH\" icode-teams status", check=False)
    require(offline_cli.returncode != 0, "expected cloud CLI to fail explicitly when tunnel is killed")
    require("tunnel-disconnected" in offline_cli.stdout or "reconnect" in offline_cli.stdout.lower(), f"missing explicit disconnect message: {offline_cli.stdout}")

    skill_text = lab.ssh_exec("ssh-1", "cat \"$HOME/.local/share/icode-teams-remote/endpoints/ep-r04/data/skills/sample-skill.md\"").stdout
    require("Sample Skill" in skill_text, "installed local skill unavailable while offline")
    lab.check("r04-offline-queue-and-explicit-fail", "offline queue captured event, cloud CLI failed explicitly, local skill intact")

    lab.ssh_exec(
        "ssh-1",
        f"ep=\"$HOME/.local/share/icode-teams-remote/endpoints/ep-r04\"; "
        f"nohup sh -c 'sleep 3600' </dev/null >/dev/null 2>&1 & tpid=$!; "
        f"printf '{{\"pid\": %s, \"delegationUrl\": \"http://desktop-hub:45839\", \"token\": \"%s\"}}\\n' \"$tpid\" \"{lab.tunnel_token}\" > \"$ep/tunnel-bridge.json\"",
    )
    drain_raw = lab.ssh_exec("ssh-1", "PATH=\"$HOME/.local/bin:$PATH\" icode-teams drain").stdout.strip()
    drain = json.loads(drain_raw)
    require(drain.get("drained", 0) >= 1 and drain.get("remaining") == 0, f"queue did not drain cleanly: {drain}")

    status, obs_body = lab.hub_http_json("http://mock-obs:45990/objects")
    require(status == 200 and any("r04-queued" in o["body"] for o in obs_body["objects"]), "drained offline payload missing in Mock OBS")
    lab.check("r04-reconnect-drain", f"drained={drain['drained']} remaining={drain['remaining']} verified in Mock OBS")


def scenario_r05(lab: RemoteHeadlessLab) -> None:
    lab.start_bare_ssh_container("ssh-1")
    lab.deploy_and_connect("ssh-1", "ep-r05")

    probes = [
        ("logout", {"route": "/delegation/account", "body": {"action": "logout"}}),
        ("market-credential", {"route": "/delegation/account", "body": {"action": "market-credential"}}),
        ("local-fs", {"route": "/api/local/fs/read", "body": {"path": "/etc/passwd"}}),
        ("unknown-mgmt", {"route": "/api/daemon/shutdown", "body": {}}),
    ]
    for probe_name, payload in probes:
        raw = lab.ssh_exec(
            "ssh-1",
            f"curl -sS -w '\\n%{{http_code}}' --unix-socket \"$HOME/.local/share/icode-teams-remote/endpoints/ep-r05/core.sock\" "
            f"-X POST -H 'content-type: application/json' -d '{json.dumps(payload)}' http://localhost/reverse-probe",
        ).stdout.strip()
        body_str, code_str = raw.rsplit("\n", 1)
        require(int(code_str) == 403, f"probe {probe_name} expected HTTP 403, got {code_str}: {body_str}")
        lab.check(f"r05-reject-{probe_name}", f"hard-rejected HTTP 403: {body_str}")

    ok_raw = lab.ssh_exec("ssh-1", "PATH=\"$HOME/.local/bin:$PATH\" icode-teams status").stdout.strip()
    require(json.loads(ok_raw)["identity"]["loggedIn"] is True, "Hub identity should remain intact after rejected attacks")
    lab.check("r05-whitelist-intact", "allowed request-identity still succeeds after privilege escalation probes")


def scenario_r06(lab: RemoteHeadlessLab) -> None:
    lab.start_bare_ssh_container("ssh-1")
    s1 = lab.deploy_and_connect("ssh-1", "ep-r06", product_version="1.0.0-lab.1")

    hb_payload = {
        "nodeId": "desktop-hub-1",
        "hostname": "dev-laptop",
        "platform": "darwin-arm64",
        "runtimeMode": "standard",
        "clientUpdateOwner": "daemon",
        "productVersion": "1.0.0-lab.1",
        "attachedEndpoints": [
            {
                "endpointId": "ep-r06",
                "name": "ssh-1",
                "hostname": "ssh-1",
                "platform": "linux-x64",
                "runtimeMode": "remote-headless",
                "clientUpdateOwner": "host-desktop",
                "hostNodeId": "desktop-hub-1",
                "remoteInstanceId": s1["remoteInstanceId"],
                "version": "1.0.0-lab.1",
                "health": "healthy",
                "connected": True,
                "lastSeenAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            }
        ],
    }
    st, _ = lab.hub_http_json("http://mock-control:45830/api/node/heartbeat", method="POST", payload=hb_payload)
    require(st == 200, f"heartbeat failed: {st}")

    st, rollout = lab.hub_http_json(
        "http://mock-control:45830/api/admin/rollout",
        method="POST",
        payload={"productVersion": "1.0.0-lab.2"},
    )
    require(st == 200, f"auto rollout failed: {st} {rollout}")
    require(rollout["targetNodeIds"] == ["desktop-hub-1"], f"unexpected rollout targets: {rollout}")
    require(rollout["denominator"] == 1, f"headless container polluted rollout denominator: {rollout}")
    lab.check("r06-auto-rollout-excludes-headless", f"targets={rollout['targetNodeIds']} denominator={rollout['denominator']}")

    st409, body409 = lab.hub_http_json(
        "http://mock-control:45830/api/admin/rollout",
        method="POST",
        payload={"productVersion": "1.0.0-lab.2", "nodeIds": ["ep-r06"]},
    )
    require(st409 == 409, f"expected HTTP 409 for explicit headless push, got {st409}: {body409}")
    lab.check("r06-explicit-headless-409", f"rejected HTTP 409: {body409}")

    s2 = lab.deploy_and_connect("ssh-1", "ep-r06", product_version="1.0.0-lab.2")
    require(s2["runtimeCacheHit"] is True, "delta sync should reuse cached runtime binary")
    require(s2["bundleCacheHit"] is False, "delta sync should push changed v2 core bundle")
    require(s2["version"] == "1.0.0-lab.2", f"expected v2 running, got {s2['version']}")
    require(s2["remoteInstanceId"] == s1["remoteInstanceId"], "in-place upgrade must preserve remoteInstanceId")
    lab.check("r06-desktop-upgrade-delta-sync", f"upgraded {s1['version']} -> {s2['version']} (runtimeCacheHit=true)")


def scenario_r07(lab: RemoteHeadlessLab) -> None:
    c1 = lab.start_bare_ssh_container("ssh-1")
    first = lab.deploy_and_connect("ssh-1", "ep-r07")
    require(first["rebuilt"] is False, "initial connect must not be marked rebuilt")

    run_cmd("docker", "rm", "-f", c1, timeout=30)
    lab.containers.remove(c1)
    lab.start_bare_ssh_container("ssh-1")

    second = lab.deploy_and_connect("ssh-1", "ep-r07")
    require(second["rebuilt"] is True, f"expected rebuilt=true after recreate: {second}")
    require(second["remoteInstanceId"] != first["remoteInstanceId"], "recreated container must generate new remoteInstanceId")
    require(second["lastKnownInstanceId"] == first["remoteInstanceId"], "lastKnownInstanceId must record previous instance")
    lab.check(
        "r07-recreate-detected",
        f"rebuilt=true old={first['remoteInstanceId']} new={second['remoteInstanceId']}",
    )


def scenario_r08(lab: RemoteHeadlessLab) -> None:
    lab.start_bare_ssh_container("ssh-1", extra_args=["--tmpfs", "/home/dev/tiny-cache:rw,size=512k,uid=1000,gid=1000"])
    baseline = lab.deploy_and_connect("ssh-1", "ep-r08", product_version="1.0.0-lab.1")

    arch_failed = False
    try:
        lab.deploy_and_connect("ssh-1", "ep-r08", product_version="1.0.0-lab.2", simulate_arch="armv7l")
    except ProductFailure as err:
        arch_failed = "unsupported remote platform" in str(err) and "armv7l" in str(err)
    require(arch_failed, "expected explicit unsupported platform failure for armv7l")
    lab.check("r08-unsupported-arch-explicit", "armv7l probe failed explicitly without deployment")

    sha_failed = False
    try:
        lab.deploy_and_connect("ssh-1", "ep-r08", product_version="1.0.0-lab.2", corrupt_sha=True)
    except ProductFailure as err:
        sha_failed = "SHA256_MISMATCH" in str(err)
    require(sha_failed, "expected explicit SHA256_MISMATCH failure on corrupted artifact")
    lab.check("r08-corrupted-sha256-explicit", "corrupted artifact rejected before extraction")

    disk_failed = False
    try:
        lab.deploy_and_connect("ssh-1", "ep-r08", product_version="1.0.0-lab.2", cache_root="/home/dev/tiny-cache")
    except ProductFailure as err:
        disk_failed = "No space left on device" in str(err) or "artifact push failed" in str(err)
    require(disk_failed, "expected explicit ENOSPC failure when target cache filesystem is full")
    lab.check("r08-disk-full-explicit", "tiny tmpfs push failed explicitly without silent downgrade")

    health_raw = lab.ssh_exec(
        "ssh-1",
        "curl -sf --unix-socket \"$HOME/.local/share/icode-teams-remote/endpoints/ep-r08/core.sock\" http://localhost/health",
    ).stdout.strip()
    health = json.loads(health_raw)
    require(health["ok"] is True and health["version"] == "1.0.0-lab.1", f"baseline v1 damaged: {health}")
    require(health["remoteInstanceId"] == baseline["remoteInstanceId"], "baseline remoteInstanceId changed unexpectedly")
    lab.check("r08-existing-version-intact", f"v1 ({health['version']}) remained intact after all 3 failure injections")


def scenario_r09(lab: RemoteHeadlessLab) -> None:
    lab.start_bare_ssh_container("ssh-1")
    state = lab.deploy_and_connect("ssh-1", "ep-r09", product_version="1.0.0-lab.1")
    ep_dir = "$HOME/.local/share/icode-teams-remote/endpoints/ep-r09"
    sock = f"{ep_dir}/core.sock"

    builtin_raw = lab.ssh_exec(
        "ssh-1",
        f"curl -sf --unix-socket \"{sock}\" http://localhost/skills/builtin",
    ).stdout.strip()
    builtin_state = json.loads(builtin_raw)
    loaded = builtin_state.get("loaded") or []
    require(
        any(item.get("componentId") == "skill-teams-collaboration" and item.get("version") == "1.0.0-lab.1" for item in loaded),
        f"remote builtin skill not loaded from componentsDir: {builtin_state}",
    )
    require(builtin_state.get("rejected") == [], f"clean bundle reported rejected skills: {builtin_state}")
    synced_skill = lab.ssh_exec(
        "ssh-1",
        "cat \"$HOME/.agents/skills/teams-collaboration/SKILL.md\"",
    ).stdout
    require(
        "Official remote builtin skill 1.0.0-lab.1." in synced_skill,
        f"builtin skill not synced to ~/.agents/skills/: {synced_skill!r}",
    )
    lab.check("r09-builtin-skill-synced", "official builtin skill loaded from componentsDir and synced to ~/.agents/skills/")

    lab.ssh_exec(
        "ssh-1",
        textwrap.dedent(
            """\
            set -eu
            bad_dir="/tmp/r09-bad-components"
            rm -rf "$bad_dir"
            mkdir -p "$bad_dir/skill-teams-collaboration" "$bad_dir/skill-corrupt"
            cp "$HOME/.icode-teams-remote"/versions/1.0.0-lab.1-*/components/skill-teams-collaboration/artifact.json \
               "$bad_dir/skill-teams-collaboration/artifact.json"
            printf '{corrupt-json' > "$bad_dir/skill-corrupt/artifact.json"
            ln -s /etc "$bad_dir/skill-symlink"
            """
        ),
    )
    sync_bad_raw = lab.ssh_exec(
        "ssh-1",
        f"curl -sf --unix-socket \"{sock}\" -X POST -H 'content-type: application/json' "
        f"-d '{{\"componentsDir\":\"/tmp/r09-bad-components\"}}' http://localhost/skills/sync",
    ).stdout.strip()
    sync_bad = json.loads(sync_bad_raw)
    rejected_ids = {item.get("componentId") for item in (sync_bad.get("rejected") or [])}
    require(
        {"skill-corrupt", "skill-symlink"}.issubset(rejected_ids),
        f"corrupted or symlinked skill artifact was not rejected: {sync_bad}",
    )
    require(
        any(item.get("componentId") == "skill-teams-collaboration" for item in (sync_bad.get("loaded") or [])),
        f"valid builtin skill failed alongside invalid siblings: {sync_bad}",
    )
    after_skill_health = json.loads(
        lab.ssh_exec("ssh-1", f"curl -sf --unix-socket \"{sock}\" http://localhost/health").stdout.strip()
    )
    require(
        after_skill_health.get("ok") is True and after_skill_health.get("pid") == state["health"]["pid"],
        f"remote Core crashed or restarted on corrupted/symlinked skill: {after_skill_health}",
    )
    lab.check("r09-builtin-skill-corrupt-symlink-guarded", f"rejected={sorted(rejected_ids)} while Core remained healthy")

    log_marker = f"r09-remote-diagnostic-{lab.identity}"
    canary_line = json.dumps({
        "at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "process": "client-core",
        "endpointId": "ep-r09",
        "message": f"{log_marker} token={lab.tunnel_token} Authorization: Bearer leaked-bearer-token-r09",
    })
    lab.ssh_exec(
        "ssh-1",
        f"printf '%s\\n' {shlex.quote(canary_line)} >> \"{ep_dir}/logs/client-core/current.jsonl\"",
    )

    hb_payload = {
        "nodeId": "desktop-hub-1",
        "hostname": "dev-laptop",
        "platform": "darwin-arm64",
        "runtimeMode": "standard",
        "clientUpdateOwner": "daemon",
        "productVersion": "1.0.0-lab.1",
        "attachedEndpoints": [
            {
                "endpointId": "ep-r09",
                "name": "ssh-1",
                "hostname": "ssh-1",
                "platform": lab.target_platform,
                "runtimeMode": "remote-headless",
                "clientUpdateOwner": "host-desktop",
                "hostNodeId": "desktop-hub-1",
                "remoteInstanceId": state["remoteInstanceId"],
                "version": "1.0.0-lab.1",
                "health": "healthy",
                "connected": True,
                "lastSeenAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            }
        ],
    }
    st_hb, _ = lab.hub_http_json("http://mock-control:45830/api/node/heartbeat", method="POST", payload=hb_payload)
    require(st_hb == 200, f"initial heartbeat failed: {st_hb}")

    st404, _ = lab.hub_http_json(
        "http://mock-control:45830/api/operations",
        method="POST",
        payload={"nodeId": "desktop-hub-1", "kind": "collect-remote-logs", "endpointId": "no-such-ep"},
    )
    require(st404 == 404, f"expected 404 for unknown endpointId, got {st404}")
    st400, _ = lab.hub_http_json(
        "http://mock-control:45830/api/operations",
        method="POST",
        payload={"nodeId": "desktop-hub-1", "kind": "collect-logs", "endpointId": "ep-r09"},
    )
    require(st400 == 400, f"expected 400 for endpointId on collect-logs, got {st400}")
    st409, _ = lab.hub_http_json(
        "http://mock-control:45830/api/operations",
        method="POST",
        payload={"nodeId": "ep-r09", "kind": "collect-logs"},
    )
    require(st409 == 409, f"expected 409 for direct collect-logs on headless endpoint, got {st409}")

    st_op, created_op = lab.hub_http_json(
        "http://mock-control:45830/api/operations",
        method="POST",
        payload={"nodeId": "desktop-hub-1", "kind": "collect-remote-logs", "endpointId": "ep-r09"},
    )
    require(st_op == 201 and isinstance(created_op, dict) and created_op.get("id"), f"create collect-remote-logs failed: {st_op} {created_op}")
    op_id = str(created_op["id"])

    st_hb2, hb2 = lab.hub_http_json("http://mock-control:45830/api/node/heartbeat", method="POST", payload=hb_payload)
    require(
        st_hb2 == 200 and isinstance(hb2, dict)
        and any(op.get("id") == op_id and op.get("kind") == "collect-remote-logs" and op.get("endpointId") == "ep-r09"
                for op in (hb2.get("operations") or [])),
        f"heartbeat did not deliver collect-remote-logs operation: {hb2}",
    )

    collect_raw = lab.ssh_exec(
        "ssh-1",
        textwrap.dedent(
            f"""\
            set -eu
            hdr="/tmp/r09-log-headers.$$"
            body="/tmp/r09-log-body.$$"
            code="$(curl -sS -D "$hdr" -o "$body" -w '%{{http_code}}' --unix-socket "{sock}" -X POST http://localhost/api/remote/internal/collect-logs)"
            [ "$code" -eq 200 ] || {{ cat "$hdr" >&2; exit 1; }}
            node_bin="$(ls -1 "$HOME/.icode-teams-remote"/runtime/*/node | head -n 1)"
            "$node_bin" -e '
              const fs = require("node:fs");
              const hdrs = Object.fromEntries(
                fs.readFileSync(process.argv[1], "utf8").split(/\\r?\\n/).slice(1).filter(Boolean)
                  .map(line => {{ const i = line.indexOf(":"); return [line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]; }})
              );
              const gz = fs.readFileSync(process.argv[2]);
              console.log(JSON.stringify({{ headers: hdrs, sizeBytes: gz.length, gzipBase64: gz.toString("base64") }}));
            ' "$hdr" "$body"
            rm -f "$hdr" "$body"
            """
        ),
    ).stdout.strip()
    collected = json.loads(collect_raw)
    log_headers = collected["headers"]
    require(
        log_headers.get("content-type") == "application/gzip"
        and "client-core" in str(log_headers.get("x-icode-log-sources", ""))
        and re.fullmatch(r"[a-f0-9]{64}", str(log_headers.get("x-icode-log-sha256", ""))) is not None,
        f"invalid /api/remote/internal/collect-logs response headers: {log_headers}",
    )

    hub_upload_script = textwrap.dedent(
        """\
        const http = require('node:http');
        const crypto = require('node:crypto');
        const zlib = require('node:zlib');
        const payload = JSON.parse(process.argv[1]);
        const nodeCred = process.argv[2];
        const gz = Buffer.from(payload.gzipBase64, 'base64');
        const actualSha = crypto.createHash('sha256').update(gz).digest('hex');
        if (actualSha !== payload.sha256) throw new Error('collected archive sha256 mismatch');
        const reqJson = (urlStr, method, body, headers = {}) => new Promise((resolve, reject) => {
          const u = new URL(urlStr);
          const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
          const req = http.request({
            hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
            headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers },
          }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
          });
          req.on('error', reject);
          if (data) req.write(data);
          req.end();
        });
        const reqRaw = (urlStr, method, buf, headers = {}) => new Promise((resolve, reject) => {
          const u = new URL(urlStr);
          const req = http.request({
            hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
            headers: { ...(buf ? { 'content-length': buf.length } : {}), ...headers },
          }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks) }));
          });
          req.on('error', reject);
          if (buf) req.write(buf);
          req.end();
        });
        (async () => {
          const ticketRes = await reqJson(
            `http://mock-control:45830/api/node/operations/${payload.opId}/log-upload-ticket`,
            'POST',
            { sizeBytes: gz.length, sha256: actualSha },
            { authorization: `Bearer ${nodeCred}` },
          );
          if (ticketRes.status !== 200) throw new Error('ticket rejected: ' + JSON.stringify(ticketRes));
          const putRes = await reqRaw(ticketRes.body.url, ticketRes.body.method, gz, ticketRes.body.headers);
          if (!ticketRes.body.successStatuses.includes(putRes.status)) throw new Error('OBS upload failed: ' + putRes.status);
          const reportRes = await reqJson(
            `http://mock-control:45830/api/node/operations/${payload.opId}/result`,
            'POST',
            {
              status: 'succeeded',
              result: {
                objectKey: ticketRes.body.key,
                sizeBytes: gz.length,
                uncompressedBytes: Number(payload.uncompressedBytes),
                sha256: actualSha,
                truncated: payload.truncated === '1',
                sources: payload.sources,
              },
            },
            { authorization: `Bearer ${nodeCred}` },
          );
          if (reportRes.status !== 200) throw new Error('result report failed: ' + JSON.stringify(reportRes));
          const dlUrlRes = await reqJson(
            `http://mock-control:45830/api/operations/${payload.opId}/log-download-url`,
            'POST',
            {},
          );
          if (dlUrlRes.status !== 200) throw new Error('download url failed: ' + JSON.stringify(dlUrlRes));
          const dlRes = await reqRaw(dlUrlRes.body.downloadUrl, 'GET', null);
          if (dlRes.status !== 200) throw new Error('OBS download failed: ' + dlRes.status);
          const dlSha = crypto.createHash('sha256').update(dlRes.raw).digest('hex');
          if (dlSha !== actualSha) throw new Error('downloaded sha256 mismatch');
          const text = zlib.gunzipSync(dlRes.raw).toString('utf8');
          console.log(JSON.stringify({ ok: true, objectKey: ticketRes.body.key, sha256: dlSha, text }));
        })().catch(err => { console.error(err.message); process.exit(1); });
        """
    )
    upload_arg = json.dumps({
        "opId": op_id,
        "gzipBase64": collected["gzipBase64"],
        "sha256": log_headers["x-icode-log-sha256"],
        "uncompressedBytes": log_headers.get("x-icode-log-uncompressed-bytes", "0"),
        "truncated": log_headers.get("x-icode-log-truncated", "0"),
        "sources": log_headers.get("x-icode-log-sources", ""),
    })
    upload_out = run_cmd(
        "docker", "exec", lab.hub_container, "node", "-e", hub_upload_script, upload_arg, lab.node_credential, timeout=30
    ).stdout.strip()
    downloaded_logs = json.loads(upload_out)
    log_text = str(downloaded_logs.get("text", ""))
    require(log_marker in log_text, f"downloaded remote logs missing diagnostic marker {log_marker}: {log_text}")
    require("[REDACTED]" in log_text, f"expected redacted marker in remote logs: {log_text}")
    require(lab.tunnel_token not in log_text, "tunnel token leaked in plaintext into collected remote logs")
    require("leaked-bearer-token-r09" not in log_text, "bearer token leaked in plaintext into collected remote logs")
    lab.check("r09-collect-remote-logs-obs", f"collected, redacted, uploaded to OBS and verified sha256={downloaded_logs['sha256'][:12]}")

    content_payload = f"remote-direct-obs-content-{lab.identity}"
    expected_identity = {"subject": "hub-user-001", "serviceBindingId": "binding-lab-1"}
    upload_req = {
        "sourceKind": "teams",
        "delegatedCaller": "team-collaboration",
        "componentId": "team-collaboration-server",
        "expectedIdentity": expected_identity,
        "reference": {"key": "r09/material-1.txt"},
        "payloadUtf8": content_payload,
    }
    up_raw = lab.ssh_exec(
        "ssh-1",
        f"curl -sf --unix-socket \"{sock}\" -X POST -H 'content-type: application/json' "
        f"-d {shlex.quote(json.dumps(upload_req))} http://localhost/content/transfer-upload",
    ).stdout.strip()
    up_res = json.loads(up_raw)
    expected_content_sha = hashlib.sha256(content_payload.encode("utf-8")).hexdigest()
    require(
        up_res.get("ok") is True and up_res.get("sha256") == expected_content_sha,
        f"delegated direct content upload failed: {up_res}",
    )

    dl_req = {
        "sourceKind": "teams",
        "delegatedCaller": "team-collaboration",
        "componentId": "team-collaboration-server",
        "expectedIdentity": expected_identity,
        "reference": {"key": "r09/material-1.txt"},
        "expectedSha256": expected_content_sha,
    }
    dl_raw = lab.ssh_exec(
        "ssh-1",
        f"curl -sf --unix-socket \"{sock}\" -X POST -H 'content-type: application/json' "
        f"-d {shlex.quote(json.dumps(dl_req))} http://localhost/content/transfer-download",
    ).stdout.strip()
    dl_res = json.loads(dl_raw)
    require(
        dl_res.get("ok") is True and dl_res.get("sha256") == expected_content_sha and dl_res.get("payloadUtf8") == content_payload,
        f"delegated direct content download round-trip mismatch: {dl_res}",
    )

    bad_sha_raw = lab.ssh_exec(
        "ssh-1",
        f"curl -sS -w '\\n%{{http_code}}' --unix-socket \"{sock}\" -X POST -H 'content-type: application/json' "
        f"-d {shlex.quote(json.dumps({**dl_req, 'expectedSha256': '0' * 64}))} http://localhost/content/transfer-download",
    ).stdout.strip()
    bad_sha_body, bad_sha_code = bad_sha_raw.rsplit("\n", 1)
    require(int(bad_sha_code) == 422 and "sha256-mismatch" in bad_sha_body, f"expected 422 sha256-mismatch, got {bad_sha_code}: {bad_sha_body}")

    tp_raw = lab.ssh_exec(
        "ssh-1",
        f"curl -sS -w '\\n%{{http_code}}' --unix-socket \"{sock}\" -X POST -H 'content-type: application/json' "
        f"-d {shlex.quote(json.dumps({**dl_req, 'sourceKind': 'third-party'}))} http://localhost/content/transfer-download",
    ).stdout.strip()
    _, tp_code = tp_raw.rsplit("\n", 1)
    require(int(tp_code) == 403, f"expected 403 for third-party content transfer caller, got {tp_code}")

    forged_md5_raw = lab.ssh_exec(
        "ssh-1",
        f"curl -sS -w '\\n%{{http_code}}' --unix-socket \"{sock}\" -X POST -H 'content-type: application/json' "
        f"-d {shlex.quote(json.dumps({'route': '/delegation/account', 'body': {'action': 'content-download-plan', 'delegatedCaller': 'team-collaboration', 'componentId': 'team-collaboration-server', 'expectedIdentity': expected_identity, 'reference': {'key': 'r09/material-1.txt'}, 'contentMd5Base64': 'abc='}}))} "
        f"http://localhost/reverse-probe",
    ).stdout.strip()
    _, forged_md5_code = forged_md5_raw.rsplit("\n", 1)
    require(int(forged_md5_code) == 400, f"expected 400 for content-download-plan with contentMd5Base64, got {forged_md5_code}")

    cred_leak = lab.ssh_exec(
        "ssh-1",
        f"grep -R -E 'accessToken|refreshToken|{re.escape(lab.node_credential)}' "
        f"\"$HOME/.local/share/icode-teams-remote\" \"$HOME/.agents\" 2>/dev/null || true",
    ).stdout.strip()
    require(cred_leak == "", f"credentials leaked on remote container disk: {cred_leak}")
    lab.check(
        "r09-direct-content-transfer-obs",
        f"direct OBS upload+download verified sha256={expected_content_sha[:12]}, 422/403/400 guards enforced, zero disk credentials",
    )


SCENARIOS: list[Scenario] = [
    Scenario("R01", "bare-ssh-zero-preinstall", "裸容器零预装首次接入（AllowTcpForwarding no、无 Node、断外网/断 Control）", scenario_r01),
    Scenario("R02", "multi-container-isolation", "1 对 2 多容器隔离（共享网络栈与共享 $HOME 卷、只读缓存共享与按 endpointId 隔离）", scenario_r02),
    Scenario("R03", "independent-ssh-cli-hook", "容器内独立 SSH 终端 CLI 与 Hook 经 0600 UDS 复用本地登录态", scenario_r03),
    Scenario("R04", "tunnel-kill-offline-queue-drain", "强杀 SSH 通道离线入队、云端 CLI 显式失败与重连自动补传", scenario_r04),
    Scenario("R05", "reverse-channel-privilege-escalation", "反向通道越权拦截（logout、market-credential、本地磁盘与未知管理路由均 403）", scenario_r05),
    Scenario("R06", "control-rollout-exclusion-desktop-sync", "Control 推送硬排除无头容器（显式 ID 409）及桌面升级触发差量同步", scenario_r06),
    Scenario("R07", "container-recreate-instance-id", "同名容器销毁重建识别新 remoteInstanceId（rebuilt: true）", scenario_r07),
    Scenario("R08", "explicit-failure-no-downgrade", "不支持架构、摘要篡改与磁盘不足显式失败且旧版本完好不降级", scenario_r08),
    Scenario("R09", "builtin-skills-remote-logs-direct-content", "内置 Skill 同步与坏包防护、collect-remote-logs 经 OBS 脱敏拉取、直传内容计划 SHA-256 校验与零凭据落盘", scenario_r09),
]


def select_scenarios(selector: str, scenarios: list[Scenario]) -> list[Scenario]:
    token = selector.strip()
    if not token:
        raise ValueError("empty --scenario selection")
    if token.lower() == "all":
        return list(scenarios)
    by_id = {s.id.upper(): s for s in scenarios}
    selected: list[Scenario] = []
    seen: set[str] = set()
    for part in [p.strip().upper() for p in token.split(",")]:
        if not part or part not in by_id or part in seen:
            raise ValueError(f"unknown or duplicate scenario selection: {selector!r} (valid: {', '.join(by_id)} or all)")
        seen.add(part)
        selected.append(by_id[part])
    return selected


def write_report(report_path: Path, payload: dict[str, object]) -> None:
    atomic_json(report_path, payload)
    md_path = report_path.with_suffix(".md")
    lines = [
        "# Remote Headless Core Docker Lab Report (R01–R09)",
        "",
        f"- Scope: {payload.get('scope', '')}",
        f"- StartedAt: {payload.get('startedAt', '')}",
        f"- FinishedAt: {payload.get('finishedAt', '')}",
        "",
        "| Scenario | Name | Status | Checks | Error |",
        "| --- | --- | --- | --- | --- |",
    ]
    for row in payload.get("results", []):
        err = str(row.get("error", "")).replace("|", "\\|").replace("\n", " ")[:300]
        checks = row.get("checks", [])
        passed_checks = sum(1 for c in checks if c.get("passed"))
        lines.append(f"| {row['id']} | {row['name']} | {row['status']} | {passed_checks}/{len(checks)} | {err} |")
    atomic_text(md_path, "\n".join(lines) + "\n")


def run_scenario(
    workspace: Path,
    run_root: Path,
    scenario: Scenario,
    bare_image: str,
    hub_image: str,
    timeout: int,
    keep: bool,
    remote_arch: str = "x64",
) -> dict[str, object]:
    lab = RemoteHeadlessLab(workspace, run_root / scenario.id, scenario, bare_image, hub_image, keep=keep, remote_arch=remote_arch)
    started = dt.datetime.now(dt.timezone.utc)
    t0 = time.monotonic()
    result: dict[str, object] = {
        "id": scenario.id,
        "name": scenario.name,
        "description": scenario.description,
        "status": "not-run",
        "startedAt": started.isoformat(),
        "checks": [],
        "containers": [],
        "cleanupErrors": [],
    }
    print(f"START {scenario.id} ({scenario.name})", flush=True)

    def _on_alarm(_signum: int, _frame: object) -> None:
        raise TimeoutError(f"scenario {scenario.id} exceeded {timeout}s timeout")

    prev_handler = signal.signal(signal.SIGALRM, _on_alarm)
    signal.alarm(timeout)
    try:
        lab.stage = "setup"
        lab.setup()
        lab.stage = "scenario"
        scenario.action(lab)
        result["status"] = "passed"
    except EnvironmentFailure as err:
        result["status"] = "environment-error"
        result["error"] = str(err)
        result["stage"] = lab.stage
    except (ProductFailure, TimeoutError, RuntimeError, OSError, ValueError, KeyError) as err:
        result["status"] = "failed" if lab.stage == "scenario" else "environment-error"
        result["error"] = str(err)
        result["stage"] = lab.stage
    except KeyboardInterrupt:
        result["status"] = "interrupted"
        result["stage"] = lab.stage
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, prev_handler)
        result["checks"] = lab.checks
        result["containers"] = list(lab.containers)
        if not keep:
            try:
                cleanup_errors = lab.cleanup()
            except Exception as err:  # pragma: no cover
                cleanup_errors = [{"resource": "cleanup", "error": f"{type(err).__name__}: {err}"}]
            result["cleanupErrors"] = cleanup_errors
            if cleanup_errors and result["status"] == "passed":
                result["status"] = "cleanup-error"
        result["finishedAt"] = dt.datetime.now(dt.timezone.utc).isoformat()
        result["durationMs"] = int((time.monotonic() - t0) * 1000)
        atomic_json(lab.run_dir / "result.json", result)
        print(f"{str(result['status']).upper()} {scenario.id} ({result['durationMs']}ms) {result.get('error', '')}", flush=True)
    return result


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Container-isolated E2E lab controller for Remote Headless Core (R01-R09).",
    )
    parser.add_argument(
        "--scenario",
        default="all",
        help="Scenario selector: R01..R09, comma-separated list (e.g. R01,R05), or 'all' (default: all).",
    )
    parser.add_argument("--list", action="store_true", help="List available R01-R09 scenarios as JSON and exit.")
    parser.add_argument(
        "--build-only",
        action="store_true",
        help="Build the bare SSH image and verify zero-preinstall & sshd_config invariants, then exit.",
    )
    parser.add_argument(
        "--workspace",
        type=Path,
        default=Path(tempfile.gettempdir()) / "icode-remote-headless-lab",
        help="Temporary workspace directory outside the repository.",
    )
    parser.add_argument("--report", type=Path, default=None, help="Explicit output path for structured JSON report.")
    parser.add_argument(
        "--remote-arch",
        choices=("x64", "arm64"),
        default="x64",
        help="Target architecture of bare SSH containers and pushed Node.js runtime (default: x64).",
    )
    parser.add_argument("--image", default=None, help=f"Bare SSH Docker image tag (default: {DEFAULT_BARE_IMAGE} or :arm64).")
    parser.add_argument("--hub-image", default=DEFAULT_HUB_IMAGE, help=f"Hub driver Docker image tag (default: {DEFAULT_HUB_IMAGE}).")
    parser.add_argument("--timeout", type=int, default=240, help="Per-scenario timeout in seconds (default: 240).")
    parser.add_argument("--keep", action="store_true", help="Retain containers/networks after run for debugging.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.list:
        print(
            json.dumps(
                [{"id": s.id, "name": s.name, "description": s.description} for s in SCENARIOS],
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if args.timeout < 1:
        raise SystemExit("--timeout must be positive")

    started_at = dt.datetime.now(dt.timezone.utc).isoformat()
    workspace = args.workspace.resolve()
    workspace.mkdir(parents=True, exist_ok=True)
    run_id = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    run_root = workspace / "runs" / run_id
    run_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    report_path = args.report.resolve() if args.report else (run_root / "report.json")

    bare_image = args.image or (f"{DEFAULT_BARE_IMAGE}-arm64" if args.remote_arch == "arm64" else DEFAULT_BARE_IMAGE)

    if args.build_only:
        build_info = build_images(bare_image, args.hub_image, build_hub=False, remote_arch=args.remote_arch)
        report = {
            "schema": 1,
            "mode": "build-only",
            "scope": f"bare linux-{args.remote_arch} SSH image build and static invariant verification (no Node, no systemd, no Teams, AllowTcpForwarding no)",
            "startedAt": started_at,
            "finishedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            "build": build_info,
            "results": [],
        }
        write_report(report_path, report)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    try:
        selected = select_scenarios(args.scenario, SCENARIOS)
    except ValueError as err:
        raise SystemExit(str(err))

    build_info = build_images(bare_image, args.hub_image, build_hub=True, remote_arch=args.remote_arch)
    results: list[dict[str, object]] = []
    interrupted = False
    for scenario in selected:
        res = run_scenario(workspace, run_root, scenario, bare_image, args.hub_image, args.timeout, args.keep, remote_arch=args.remote_arch)
        results.append(res)
        if res["status"] == "interrupted":
            interrupted = True
            break

    passed = sum(1 for r in results if r["status"] == "passed")
    failed = sum(1 for r in results if r["status"] != "passed")
    not_run = [{"id": s.id, "name": s.name, "status": "not-run"} for s in selected if s.id not in {r["id"] for r in results}]

    report = {
        "schema": 1,
        "mode": "scenarios",
        "scope": "isolated Linux Docker --internal network lab for Remote Headless Core R01-R09 (bare SSH without Node/systemd/Teams, AllowTcpForwarding no, Mock OBS + Mock Control)",
        "startedAt": started_at,
        "finishedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "build": build_info,
        "summary": {
            "total": len(selected),
            "passed": passed,
            "failed": failed,
            "notRun": len(not_run),
        },
        "results": results,
        "notRun": not_run,
    }
    write_report(report_path, report)
    print(f"REPORT {report_path}", flush=True)
    if interrupted:
        return 130
    return 0 if len(results) == len(selected) and failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
