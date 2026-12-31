#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Repeatable, container-isolated upgrade experiments across all registered upgrade scenarios. Product failures remain failures.

The registered upgrade test calls this isolated laboratory controller through the repository test runner.
No operation addresses an existing installation, external Control or shared PostgreSQL.
"""
from __future__ import annotations

import argparse
import base64
import dataclasses
import datetime as dt
import hashlib
import ipaddress
import json
import multiprocessing
import os
import queue
import re
from pathlib import Path
import secrets
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

NETWORK_ALLOCATION_LOCK = multiprocessing.Lock()
REPOSITORY = Path(__file__).resolve().parents[5]
SUPPORT = "operations/tests/support/applications/deployment"
IMAGE = "icode-teams-upgrade-lab:local"
LEGACY_IMAGE = "icode-teams-upgrade-lab:legacy"
ROOT = "/opt/teams"
CLIENT_COMMAND = "/home/lab/.local/bin/icode-teams-test"
HISTORICAL_REF = "234779f2ada607f7003110155839e87918b3208a"
HISTORICAL_CLIENT_PLATFORM_COMPONENTS = (
    "client-daemon",
    "client-core",
    "client-web-gateway",
    "client-ui",
    "client-cli",
    "client-installer",
)
RELAYS = {
    "proxy": ("TCP-LISTEN:47831,bind=127.0.0.1,reuseaddr,fork", "TCP:server:47831"),
    "ui-bridge": ("TCP-LISTEN:16833,bind=0.0.0.0,reuseaddr,fork", "TCP:127.0.0.1:46833"),
}


def command(*args, timeout=120, check=True, env=None, stdin=None, cwd=REPOSITORY):
    result = subprocess.run([str(a) for a in args], cwd=cwd, capture_output=True, text=True, timeout=timeout, env=env, input=stdin)
    if check and result.returncode:
        raise RuntimeError(f"{args[0]} {args[1] if len(args) > 1 else ''} exited {result.returncode}: {result.stderr[-3000:] or result.stdout[-3000:]}")
    return result


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w") as stream:
        os.chmod(temporary, 0o600)
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)


def http(url, value=None, token=None, method=None, timeout=15):
    headers = {"content-type": "application/json"}
    if token:
        headers["authorization"] = "Bearer " + token
    request = urllib.request.Request(url, data=None if value is None else json.dumps(value).encode(), headers=headers, method=method)
    try:
        response = urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        raw = response.read()
        try:
            body = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            body = raw.decode(errors="replace")
        return {"status": response.status, "body": body}


class ProductFailure(AssertionError):
    pass


class UnsupportedScenario(RuntimeError):
    pass


class EnvironmentFailure(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise ProductFailure(message)


def write_report(directory, results, selected, provenance):
    actual = {r["id"]: r for r in results}
    pending = [{"id": s.id, "group": s.group, "name": s.name, "status": "not-run"} for s in selected if s.id not in actual]
    scope = (
        "local Linux containers; real source-built client/Service mechanism artifacts; "
        "coupled seeds (account-access device binding + client-configuration, builtin-skills + optional/disabled plugins, "
        "local pending queue + PostgreSQL schema_migrations); no external npm publication or Windows/macOS claim"
    )
    atomic_json(directory / "report.json", {"schema": 1, "scope": scope, "provenance": provenance, "results": results, "notRun": pending})
    range_label = f"（{selected[0].id.split('-')[0]}–{selected[-1].id.split('-')[0]}）" if selected else ""
    lines = [f"# 容器升级场景结果{range_label}", "", scope, "", "| 场景 | 组 | 结果 | 说明 |", "| --- | --- | --- | --- |"]
    for row in results + pending:
        error = row.get("error", "").replace("|", "\\|").replace("\n", " ")[:320]
        lines.append(f"| {row['id']} · {row['name']} | {row['group']} | {row['status']} | {error} |")
    path = directory / "report.md"
    temporary = directory / "report.md.tmp"
    with temporary.open("w") as stream:
        os.chmod(temporary, 0o600)
        stream.write("\n".join(lines) + "\n")
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)


def schedule_cases(selected, jobs, timing_file):
    measured = {}
    if timing_file.is_file():
        receipt = json.loads(timing_file.read_text())
        for row in receipt.get("results", []):
            if row.get("startedAt") and row.get("finishedAt"):
                seconds = (dt.datetime.fromisoformat(row["finishedAt"]) - dt.datetime.fromisoformat(row["startedAt"])).total_seconds()
                if seconds > 0:
                    measured[row["id"]] = seconds
    group_seconds = {1: 95, 2: 135, 3: 155, 4: 165, 5: 150, 6: 160, 7: 150, 8: 170, 9: 160}
    estimate = lambda scenario: measured.get(scenario.id, group_seconds.get(scenario.group, 50))
    lanes = [{"lane": index + 1, "estimatedSeconds": 0, "cases": []} for index in range(min(jobs, len(selected)))]
    for scenario in sorted(selected, key=lambda s: (-estimate(s), s.id)):
        lane = min(lanes, key=lambda item: (item["estimatedSeconds"], item["lane"]))
        seconds = estimate(scenario)
        lane["cases"].append({"id": scenario.id, "estimatedSeconds": seconds, "measured": scenario.id in measured})
        lane["estimatedSeconds"] += seconds
    return lanes


def available_subnet(networks, routes):
    occupied = [ipaddress.ip_network(row['Subnet']) for network in networks
                for row in (network['IPAM']['Config'] or []) if row.get('Subnet')]
    occupied += [ipaddress.ip_network(route['dst'], strict=False) for route in routes
                 if route.get('dst') and route['dst'] != 'default']
    for subnet in ipaddress.ip_network('172.16.0.0/12').subnets(new_prefix=24):
        if not any(subnet.overlaps(other) for other in occupied if other.version == 4):
            return str(subnet)
    raise EnvironmentFailure('no unused private subnet for the upgrade laboratory')


def client_address(subnet, lane, index):
    network = ipaddress.ip_network(subnet)
    if network.version != 4 or not 1 <= lane <= 8 or not 0 <= index < 4 or network.num_addresses < 64:
        raise EnvironmentFailure('client network requires IPv4 space for eight stable laboratory lanes')
    return str(network.network_address + 16 + (lane - 1) * 4 + index)


def run_case(workspace, run, scenario, keep, timeout, lane, backend=None, client_budget=None):
    lab = Lab(workspace, run / scenario.id, scenario, keep)
    lab.lane = lane
    lab.backend = None if scenario.exclusive_server else backend
    result = {"id": scenario.id, "group": scenario.group, "name": scenario.name, "lane": lane, "status": "not-run", "queuedAt": dt.datetime.now(dt.timezone.utc).isoformat()}
    print(f"START lane={lane} {scenario.id} {scenario.name}", flush=True)
    reserved = 0
    try:
        if client_budget:
            semaphore, reservation = client_budget
            with reservation:
                for _ in range(scenario.clients):
                    semaphore.acquire()
                    reserved += 1
        result['startedAt'] = dt.datetime.now(dt.timezone.utc).isoformat()
        def timeout_case(_signum, _frame):
            raise TimeoutError("laboratory case deadline exceeded")
        signal.signal(signal.SIGALRM, timeout_case)
        signal.alarm(timeout)
        lab.setup()
        scenario.action(lab)
        result["status"] = "passed"
    except UnsupportedScenario as error:
        result.update(status="unsupported", error=str(error), stage=lab.stage)
    except EnvironmentFailure as error:
        result.update(status="environment-error", error=str(error), stage=lab.stage)
    except (ProductFailure, subprocess.TimeoutExpired, RuntimeError, OSError, KeyError, ValueError) as error:
        result.update(status="failed" if lab.stage in ["scenario", "baseline"] else "environment-error", error=str(error), stage=lab.stage)
    except Exception as error:
        result.update(status="harness-error", error=f"{type(error).__name__}: {error}", stage=lab.stage)
    except KeyboardInterrupt:
        result.update(status="interrupted", stage=lab.stage)
    finally:
        signal.alarm(0)
        try:
            lab.capture()
        except Exception as error:
            result["captureError"] = str(error)
            if result["status"] == "passed":
                result["status"] = "evidence-error"
        if not keep:
            try:
                errors = lab.cleanup()
            except Exception as error:
                errors = [{"error": f"{type(error).__name__}: {error}"}]
            if errors:
                result["cleanupErrors"] = errors
                if result["status"] == "passed":
                    result["status"] = "cleanup-error"
        result["finishedAt"] = dt.datetime.now(dt.timezone.utc).isoformat()
        result["containers"] = lab.containers
        result["resourceIdentity"] = getattr(lab, "identity", None)
        result["sharedServer"] = bool(getattr(lab, "backend", None))
        try:
            atomic_json(lab.directory / "result.json", result)
            print(f"{result['status'].upper()} lane={lane} {scenario.id} {result.get('error', '')}", flush=True)
        finally:
            if client_budget:
                for _ in range(reserved):
                    client_budget[0].release()
    return result


def run_lane(workspace, run, scenarios, keep, timeout, lane, events, backend, client_budget):
    for scenario in scenarios:
        result = run_case(workspace, run, scenario, keep, timeout, lane, backend, client_budget)
        events.put(result)
        if result["status"] == "interrupted":
            break


@dataclasses.dataclass
class Scenario:
    id: str
    group: int
    name: str
    action: object
    baseline: bool = True
    clients: int = 1
    exclusive_server: bool = False
    summary: str = ""
    domain_key: str = ""
    related_domain_keys: tuple[str, ...] = ()
    flow_refs: tuple[tuple[str, str], ...] = ()
    actors: tuple[str, ...] = ()
    steps: tuple[str, ...] = ()


class Lab:
    def __init__(self, workspace, directory, scenario, keep=False):
        self.workspace, self.directory, self.scenario = Path(workspace).resolve(), Path(directory).resolve(), scenario
        self.keep = keep
        self.lane = 1
        self.backend = None
        self.source_ips = []
        self.legacy_host = None
        self.directory.mkdir(parents=True, mode=0o700)
        self.identity = "teams-ul-" + uuid.uuid4().hex[:12]
        self.network = self.identity + "-net"
        self.extra_networks = []
        self.containers = []
        self.clients = []
        self.events = []
        self.armed_faults = {}
        self.seeded_accounts = {}
        self.drain_seq = {}
        self.stage = "environment"
        self.token = None
        self.fixtures = json.loads((self.workspace / "inputs/fixtures.json").read_text())
        self.password = secrets.token_urlsafe(24)
        self.expected_data = {"record": "retain-me", "value": 137, "case": scenario.id}

    def record(self, event, **values):
        self.events.append({"at": dt.datetime.now(dt.timezone.utc).isoformat(), "event": event, **values})
        atomic_json(self.directory / "timeline.json", self.events)

    def docker(self, *args, **kwargs):
        return command("docker", *args, **kwargs)

    def endpoint(self, container, port):
        binding = self.docker("port", container, f"{port}/tcp").stdout.strip()
        if not binding.startswith("127.0.0.1:"):
            raise EnvironmentFailure("laboratory ports must bind loopback only")
        return "http://" + binding

    def setup(self):
        self.record("environment.creating", identity=self.identity, source=self.fixtures["source"])
        workspace_label = "icode.upgrade-lab.workspace=" + hashlib.sha256(str(self.workspace).encode()).hexdigest()
        if self.backend:
            for key in ['network', 'manager', 'control', 'proxy', 'password', 'server']:
                setattr(self, key, self.backend[key])
            self.record('environment.shared-server', identity=self.backend['identity'])
        else:
            with NETWORK_ALLOCATION_LOCK:
                network_ids = self.docker('network', 'ls', '-q').stdout.split()
                networks = json.loads(self.docker('network', 'inspect', *network_ids).stdout)
                routes = json.loads(command('ip', '-json', '-4', 'route', 'show').stdout)
                self.docker("network", "create", "--subnet", available_subnet(networks, routes),
                            "--label", "icode.upgrade-lab=" + self.identity, self.network)
            pg = self.identity + "-pg"
            app_password = secrets.token_hex(32)
            self.pg = pg
            self.containers.append(pg)
            self.docker("run", "-d", "--name", pg, "--label", "icode.upgrade-lab=" + self.identity, "--label", workspace_label, "--network", self.network,
                        "--network-alias", "pg", "-e", "POSTGRES_PASSWORD", "-e", "POSTGRES_DB=upgrade_lab", "postgres:17.12",
                        env={**os.environ, "POSTGRES_PASSWORD": secrets.token_hex(32)})
            self.wait(lambda: self.docker("exec", pg, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "upgrade_lab", "-c", "SELECT 1", check=False).returncode == 0, "private PostgreSQL", 40)
            self.docker("exec", "-i", pg, "psql", "-U", "postgres", "-d", "upgrade_lab", "-v", "ON_ERROR_STOP=1",
                        stdin=f"CREATE ROLE lab_app LOGIN PASSWORD '{app_password}'; GRANT CONNECT, CREATE ON DATABASE upgrade_lab TO lab_app;")
            server = self.identity + "-server"
            self.server = server
            self.containers.append(server)
            self.docker("run", "-d", "--name", server, "--init", "--user", f"{os.getuid()}:{os.getgid()}", "--label", "icode.upgrade-lab=" + self.identity,
                        "--label", workspace_label,
                        "--network", self.network, "--network-alias", "server",
                        "-p", "127.0.0.1::47830", "-p", "127.0.0.1::47831", "-p", "127.0.0.1::47832",
                        "-v", f"{self.workspace / 'source'}:/workspace:ro",
                        "-v", f"{REPOSITORY / 'node_modules'}:/workspace/node_modules:ro",
                        "-v", f"{self.workspace / 'inputs'}:/input:ro", "-v", f"{self.directory}:/lab",
                        "-e", "LAB_ROOT=/lab", "-e", "LAB_INPUT=/input", "-e", "LAB_PASSWORD", "-e", "ICODE_TEST_PG_URL",
                        "-w", "/workspace", IMAGE, "node", "--import", "tsx", SUPPORT + "/container-upgrade-lab-server.ts",
                        env={**os.environ, "LAB_PASSWORD": self.password, "ICODE_TEST_PG_URL": f"postgres://lab_app:{app_password}@pg:5432/upgrade_lab"})
            self.manager, self.control, self.proxy = [self.endpoint(server, port) for port in [47832, 47830, 47831]]
            self.wait(lambda: self.manage("/health")["status"] == 200, "Control/Business/proxy startup", 60)
        login = http(self.control + "/api/auth/login", {"username": "lab-admin", "password": self.password})
        require(login["status"] == 200, f"administrator fixture login failed: {login}")
        self.token = login["body"]["accessToken"]
        self.refresh_token = login["body"]["refreshToken"]
        self.session_renew_at = time.monotonic() + 300
        if not self.backend:
            self.deploy_server([
                ("account-access-server", self.fixtures["accountServerVersion"]),
                ("upgrade-lab-provider", self.fixtures["versions"]["a"]),
            ])
        network = json.loads(self.docker('network', 'inspect', self.network).stdout)[0]
        subnet = next(row['Subnet'] for row in network['IPAM']['Config'] if ':' not in row['Subnet'])
        for index in range(self.scenario.clients):
            name = self.identity + f"-client{index + 1}"
            self.containers.append(name)
            legacy = self.scenario.id.startswith("U12-") and index == 0
            if legacy:
                self.legacy_host = name
                runtime = ["--privileged", "--cgroupns=private", "--tmpfs", "/run", "--tmpfs", "/run/lock"]
                entry = [LEGACY_IMAGE]
            else:
                runtime = ["--init", "--user", "lab", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                           "-e", "HOME=/home/lab", "-e", "ICODE_HEARTBEAT_MS=250", "-e", "ICODE_TELEMETRY_FLUSH_MS=250"]
                if self.scenario.id.startswith("U08-"):
                    runtime += ["--mount", f"type=volume,destination={ROOT}",
                                "--tmpfs", ROOT + "/quota-cache/artifacts:size=64k,mode=0700,uid=1001,gid=1001"]
                entry = [IMAGE, "sh", "-ec", "socat " + " ".join(RELAYS["proxy"]) + " &\nexec socat " + " ".join(RELAYS["ui-bridge"])]
            self.docker("create", "--name", name, "--hostname", f"upgrade-client-{index + 1}", "--label", "icode.upgrade-lab=" + self.identity,
                        "--label", workspace_label,
                        *runtime, "--network", self.network,
                        "--ip", client_address(subnet, self.lane, index),
                        "--sysctl", "net.ipv4.ip_local_reserved_ports=46831,46832,46833,47831,16833",
                        "--tmpfs", "/tmp:mode=1777",
                        "-p", "127.0.0.1::46831", "-p", "127.0.0.1::46832", "-p", "127.0.0.1::46833", "-p", "127.0.0.1::16833",
                        "-v", f"{self.workspace / 'client-scripts'}:/input:ro", *entry)
            self.docker("start", name)
            address = json.loads(self.docker("inspect", name).stdout)[0]['NetworkSettings']['Networks'][self.network]['IPAddress']
            require(address == client_address(subnet, self.lane, index), 'client address does not match its stable lane binding')
            self.source_ips.append(address)
            if legacy:
                self.prepare_legacy_host(name)
            elif self.scenario.id.startswith("U08-"):
                self.client_exec(name, "sh", "-ec", "grep -q '^CapEff:[[:space:]]*0000000000000000$' /proc/self/status")
            self.wait_relays(name)
            self.clients.append({
                "name": name,
                "core": self.endpoint(name, 46831),
                "daemon": self.endpoint(name, 46832),
                "ui_bridge": self.endpoint(name, 16833),
            })
        self.record("environment.ready", clients=len(self.clients))
        if self.source_ips:
            require(self.manage('/sessions', {'id': self.identity, 'sourceIps': self.source_ips})['status'] == 200, 'cannot bind isolated fault session')
        if self.scenario.baseline:
            self.stage = "baseline"
            for index in range(len(self.clients)):
                self.install(index=index)
                self.enroll_account(index)
                self.seed(index)
                self.assert_baseline(index)
            self.record("baseline.verified")
        self.stage = "scenario"

    def node(self, name, source, check=True):
        return self.client_exec(name, "node", "--input-type=module", "-e", source, check=check)

    def client_exec(self, name, *args, check=True, timeout=120):
        bus = ["-e", "XDG_RUNTIME_DIR=/run/user/1001", "-e", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus"] if name == self.legacy_host else []
        return self.docker("exec", "--user", "lab", "-e", "HOME=/home/lab", "-e", "USER=lab",
                           *bus,
                           "-e", "ICODE_HEARTBEAT_MS=250", "-e", "ICODE_TELEMETRY_FLUSH_MS=250",
                           name, *args, check=check, timeout=timeout)

    def wait_relays(self, name):
        self.wait(lambda: self.client_exec(name, "curl", "-sS", "-o", "/dev/null", "http://127.0.0.1:47831/", check=False).returncode == 0,
                  "container Control relay", 25)

    def prepare_legacy_host(self, name):
        self.wait(lambda: self.docker("exec", name, "test", "-S", "/run/systemd/private", check=False).returncode == 0,
                  "historical fixture systemd", 20)
        self.docker("exec", name, "systemctl", "start", "dbus.service", "systemd-logind.service", timeout=30)
        self.docker("exec", name, "loginctl", "enable-linger", "lab")
        self.wait(lambda: self.docker("exec", name, "test", "-S", "/run/user/1001/bus", check=False).returncode == 0,
                  "historical fixture user bus", 20)
        for service, addresses in RELAYS.items():
            unit = "upgrade-lab-" + service
            definition = "[Unit]\nAfter=network.target\n[Service]\nExecStart=/usr/bin/socat " + " ".join(addresses) + "\n[Install]\nWantedBy=multi-user.target\n"
            self.docker("exec", name, "sh", "-c", 'printf "%s" "$1" > "$2"', "sh", definition, f"/etc/systemd/system/{unit}.service")
            self.docker("exec", name, "systemctl", "enable", "--now", unit + ".service")
        self.client_exec(name, "systemctl", "--user", "set-environment", "ICODE_HEARTBEAT_MS=250", "ICODE_TELEMETRY_FLUSH_MS=250")

    def manage(self, path, value=None):
        if value is not None and (path == '/faults' or path == '/bootstrap' and self.backend):
            value = {**value, 'sourceIps': self.source_ips, 'sessionId': self.identity}
        return http(self.manager + path, value)

    def api(self, path, value=None, token=True):
        if token and time.monotonic() >= self.session_renew_at:
            refreshed = http(self.control + '/api/auth/refresh', {'refreshToken': self.refresh_token})
            require(refreshed['status'] == 200, 'administrator fixture session refresh failed')
            self.token = refreshed['body']['accessToken']
            self.refresh_token = refreshed['body']['refreshToken']
            self.session_renew_at = time.monotonic() + 300
        return http(self.control + path, value, self.token if token else None)

    def pg_exec(self, sql):
        require(hasattr(self, "pg"), "pg_exec requires an exclusive server scenario with private PostgreSQL")
        result = self.docker("exec", self.pg, "psql", "-h", "127.0.0.1", "-U", "lab_app", "-d", "upgrade_lab",
                             "-v", "ON_ERROR_STOP=1", "-At", "-c", sql)
        return result.stdout.strip()

    def deploy_server(self, component_versions, expect_rolled_back=False):
        targets = [{"componentId": cid, "version": ver} for cid, ver in component_versions]
        preview = self.api("/api/deployments/preview", {"scope": "server", "nodeIds": [], "targets": targets})
        require(preview["status"] == 201, f"server deployment preview failed: {preview}")
        deployment_id = preview["body"]["id"]
        started = self.api(f"/api/deployments/{deployment_id}/start", {})
        require(started["status"] in [200, 202], f"server deployment start failed: {started}")
        def finished():
            record = self.api(f"/api/deployments/{deployment_id}/record")
            if record["status"] != 200:
                return None
            execution = record["body"].get("execution") or {}
            phases = [host.get("phase") for host in execution.get("hosts") or []]
            if expect_rolled_back:
                if phases and all(phase == "rolled-back" for phase in phases):
                    return record["body"]
                if any(phase in ["completed", "failed", "revoked", "superseded"] for phase in phases):
                    raise ProductFailure(f"expected server deployment rollback, got: {record['body']}")
                return None
            if any(phase in ["failed", "rolled-back", "revoked", "superseded"] for phase in phases):
                raise ProductFailure(f"server deployment failed: {record['body']}")
            return record["body"] if phases and all(phase == "completed" for phase in phases) else None
        result = self.wait(finished, f"server deployment {targets}", 60)
        self.record("server.deployed", targets=targets, deploymentId=deployment_id, expectRolledBack=expect_rolled_back)
        return result

    def refresh_local_credential(self, index=0):
        environment = self.read(ROOT + "/state/client.env", index, binary=True)
        parsed = dict(line.split("=", 1) for line in environment.splitlines() if "=" in line)
        self.clients[index]["credential"] = parsed["ICODE_LOCAL_CREDENTIAL"]
        if "ICODE_NODE_ID" in parsed:
            self.clients[index]["nodeId"] = parsed["ICODE_NODE_ID"]
        return parsed

    def local(self, path, value=None, index=0, daemon=False, timeout=15):
        client = self.clients[index]
        if "credential" not in client:
            self.refresh_local_credential(index)
        options = {"headers": {"content-type": "application/json", "authorization": "Bearer " + client.get("credential", "")}}
        if value is not None:
            options.update(method="POST", body=json.dumps(value))
        url = f"http://127.0.0.1:{46832 if daemon else 46831}" + path
        source = "try { const r=await fetch(" + json.dumps(url) + ",{..." + json.dumps(options) + ",signal:AbortSignal.timeout(" + str(timeout * 1000) + ")}); const raw=await r.text(); let body; try{body=JSON.parse(raw)}catch{body=raw}; console.log(JSON.stringify({status:r.status,body})); }catch(e){console.log(JSON.stringify({transportError:e.message}));}"
        result = self.node(client["name"], source)
        response = json.loads(result.stdout)
        if "transportError" in response:
            raise urllib.error.URLError(response["transportError"])
        return response

    def gateway_call(self, component, payload, index=0):
        client = self.clients[index]
        source = f"""
const origin = 'http://127.0.0.1:46833';
const s = await fetch(origin + '/api/browser-session', {{ method: 'POST', headers: {{ origin }} }});
if (!s.ok) throw new Error('browser-session failed: ' + s.status);
const cookie = (s.headers.get('set-cookie') || '').split(';')[0];
const {{ csrfToken }} = await s.json();
const r = await fetch(origin + '/api/bundles/{component}/call', {{
  method: 'POST',
  headers: {{ origin, cookie, 'x-icode-csrf': csrfToken, 'content-type': 'application/json' }},
  body: JSON.stringify({json.dumps(payload)}),
  signal: AbortSignal.timeout(15000),
}});
const raw = await r.text();
let body; try {{ body = JSON.parse(raw); }} catch {{ body = raw; }}
console.log(JSON.stringify({{ status: r.status, body }}));
"""
        return json.loads(self.node(client["name"], source).stdout)

    def save_client_config(self, index=0, server_url="http://127.0.0.1:47831", business_url="http://127.0.0.1:47831"):
        current = self.gateway_call("client-configuration", {"action": "read"}, index)
        require(current["status"] == 200 and "revision" in current["body"].get("result", {}), f"client-configuration read failed: {current}")
        saved = self.gateway_call("client-configuration", {
            "action": "save",
            "revision": current["body"]["result"]["revision"],
            "serverUrl": server_url,
            "businessUrl": business_url,
        }, index)
        require(saved["status"] == 200 and saved["body"].get("result", {}).get("saved") == {
            "serverUrl": server_url,
            "businessUrl": business_url,
        }, f"client-configuration save failed: {saved}")
        return saved["body"]["result"]

    def enroll_account(self, index=0):
        self.wait_business_ready(index)
        env = self.refresh_local_credential(index)
        pending_node = env.get("ICODE_PENDING_NODE_ID") or env.get("ICODE_NODE_ID")
        require(bool(pending_node), f"missing pending/bound nodeId in client.env: {env}")
        self.save_client_config(index)
        previous_core_pid = self.local("/health", index=index)["body"]["pid"]
        username = f"lab_{self.identity[-6:]}_{index + 1}"
        password = secrets.token_urlsafe(24)
        reg = self.local("/api/bundles/account-access/call", {
            "action": "register",
            "username": username,
            "password": password,
        }, index, timeout=20)
        require(reg["status"] == 200, f"account-access register & device bind failed: {reg}")
        result = reg["body"].get("result", {})
        require(result.get("device", {}).get("bound") is True and result["device"].get("nodeId") == pending_node,
                f"account-access did not bind expected nodeId {pending_node}: {reg}")
        def activated():
            current_env = self.refresh_local_credential(index)
            if current_env.get("ICODE_NODE_ID") != pending_node:
                return False
            health = self.local("/health", index=index)
            return (health["status"] == 200 and health["body"]["pid"] != previous_core_pid
                    and health["body"].get("businessReady") is True)
        self.wait(activated, "device activation restart and business readiness", 45)
        self.wait(lambda: any(node.get("id") == pending_node and node.get("clientUpdateProtocol") == 1 for node in self.nodes()),
                  "bound device protocol heartbeat", 30)
        confirm = self.local("/api/bundles/account-access/call", {
            "action": "profile-confirm",
            "displayName": username,
        }, index, timeout=20)
        require(confirm["status"] == 200 and confirm["body"].get("result", {}).get("confirmationRequired") is False,
                f"account-access profile-confirm failed: {confirm}")
        self.seeded_accounts[index] = {
            "username": username,
            "password": password,
            "userId": result["account"]["userId"],
            "nodeId": pending_node,
        }
        self.record("seed.account-bound", client=index, username=username, nodeId=pending_node)

    def enroll_fixture(self, index=0):
        client = self.clients[index]
        node = self.api("/api/nodes/register", {"hostname": client["name"], "platform": "linux"})
        require(node["status"] == 201, f"fixture device registration failed: {node}")
        client["nodeId"] = node["body"]["nodeId"]
        self.legacy_services("stop", index)
        self.node(client["name"], """const fs=await import('node:fs/promises');
const file='/opt/teams/state/client.env';
const env=Object.fromEntries((await fs.readFile(file,'utf8')).trim().split('\\n').map(s=>[s.slice(0,s.indexOf('=')),s.slice(s.indexOf('=')+1)]));
delete env.ICODE_PENDING_NODE_ID; delete env.ICODE_PENDING_NODE_CREDENTIAL;
Object.assign(env,""" + json.dumps({"ICODE_NODE_ID": client["nodeId"], "ICODE_NODE_CREDENTIAL": node["body"]["credential"]}) + """);
await fs.writeFile(file+'.lab',Object.entries(env).map(([k,v])=>k+'='+v).join('\\n')+'\\n',{mode:384,flush:true}); await fs.rename(file+'.lab',file);""")
        self.refresh_local_credential(index)
        self.legacy_services("start", index)
        self.wait(lambda: self.local("/health", index=index)["body"].get("status") == "healthy", "enrolled legacy Core healthy", 45)
        self.wait(lambda: any(node.get("id") == client["nodeId"] and node.get("clientUpdateProtocol") == 1 for node in self.nodes()), "legacy protocol heartbeat", 25)

    def wait(self, action, description, timeout=45):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            try:
                value = action()
                if value:
                    self.record("condition.reached", condition=description)
                    return value
            except (OSError, urllib.error.URLError, TimeoutError, ConnectionError) as error:
                last = str(error)
            time.sleep(.2)
        error = f"deadline exceeded: {description}; last transport error: {last}"
        if self.stage == "environment":
            raise EnvironmentFailure(error)
        raise ProductFailure(error)

    def install(self, version="a", index=0, check=True, server_url="http://127.0.0.1:47831", migrate=False):
        require(self.manage("/bootstrap", {"name": version})["status"] == 200, "bootstrap fixture selection failed")
        name = self.clients[index]["name"]
        self.record("install.started", fixture=version, client=index)
        flags = [] if version == "legacy" else ["--service-manager", "node"]
        if migrate:
            flags.append("--migrate-service-manager")
        result = self.client_exec(name, "sh", f"/input/{version}/app/dist/deploy/install.sh", "--root", ROOT,
                                  "--profile", "test", "--server", server_url, *flags, timeout=180, check=False)
        (self.directory / f"install-{index}-{version}-{len(self.events)}.log").write_text(result.stdout + result.stderr)
        self.record("install.finished", fixture=version, client=index, exitCode=result.returncode)
        if check:
            require(result.returncode == 0, f"real installer failed: {result.stderr[-1600:] or result.stdout[-1600:]}")
            self.refresh_local_credential(index)
        return result

    def cli(self, *args, index=0, check=True, timeout=90):
        result = self.client_exec(self.clients[index]["name"], CLIENT_COMMAND, *args, timeout=timeout, check=False)
        if check:
            require(result.returncode == 0, f"icode-teams-test {' '.join(args)} failed ({result.returncode}): {result.stderr[-1600:] or result.stdout[-1600:]}")
        return result

    def read(self, path, index=0, binary=False):
        result = self.client_exec(self.clients[index]["name"], "cat", path)
        return result.stdout if binary else json.loads(result.stdout)

    def nodes(self):
        response = self.api("/api/nodes")
        require(response["status"] == 200, "fleet query failed")
        value = response["body"]
        require(isinstance(value, list), "fleet response is not an array")
        return value

    def legacy_services(self, action, index=0):
        return self.client_exec(self.clients[index]["name"], "systemctl", "--user", action,
                                "icode-teams-test-daemon.service", "icode-teams-test-gateway.service", timeout=40)

    def restart_daemon(self, index=0):
        name = self.clients[index]["name"]
        path = ROOT + "/installation/supervisor/daemon.json"
        before = self.read(path, index)
        self.client_exec(name, "kill", "-TERM", str(before["pid"]))
        self.wait(lambda: (current := self.read(path, index))["pid"] != before["pid"] and not current["drained"],
                  "Node supervisor restarted the Teams Daemon", 45)

    def enqueue_pending_report(self, index=0, hold=True):
        account = self.seeded_accounts[index]
        seq = self.drain_seq.get(index, 0) + 1
        self.drain_seq[index] = seq
        item_id = f"drain-{account['nodeId']}-{seq}"
        enqueued = self.local("/api/bundles/upgrade-lab-probe/call", {
            "op": "enqueue",
            "holdAutoFlush": hold,
            "item": {"id": item_id, "clientId": account["nodeId"], "payload": {"seq": seq, "case": self.scenario.id}},
        }, index)
        require(enqueued["status"] == 200 and enqueued["body"].get("result", {}).get("pending", 0) >= 1, f"failed to enqueue pending report: {enqueued}")
        account["pendingDrainId"] = item_id
        return item_id

    def seed(self, index=0, legacy=False):
        self.wait_business_ready(index)
        self.node(self.clients[index]["name"], "await (await import('node:fs/promises')).writeFile('/opt/teams/state/lab-user-data.json'," + json.dumps(json.dumps(self.expected_data)) + ");")
        response = self.local("/api/bundles/upgrade-lab-probe/call", {"op": "seed", "data": self.expected_data}, index)
        require(response["status"] == 200, f"business record fixture could not be created: {response}")
        if legacy or index not in getattr(self, "seeded_accounts", {}):
            return
        disabled = self.local("/api/bundles/upgrade-lab-disabled/disable", {}, index)
        require(disabled["status"] == 200, f"could not disable upgrade-lab-disabled: {disabled}")
        account = self.seeded_accounts[index]
        seed_id = f"seed-{account['nodeId']}"
        require(self.local("/api/bundles/upgrade-lab-probe/call", {
            "op": "enqueue",
            "holdAutoFlush": False,
            "item": {"id": seed_id, "clientId": account["nodeId"], "payload": {"baseline": True, "case": self.scenario.id}},
        }, index)["status"] == 200, "failed to stage baseline PG seed")
        flushed = self.local("/api/bundles/upgrade-lab-probe/call", {"op": "flush"}, index)
        require(flushed["status"] == 200 and flushed["body"].get("result", {}).get("remaining") == 0, f"baseline PG flush failed: {flushed}")
        self.enqueue_pending_report(index, hold=True)

    def server_rows(self, client_id=None):
        payload = {"action": "list", **({"clientId": client_id} if client_id else {})}
        res = self.manage("/service-call", payload)
        require(res["status"] == 200 and res["body"].get("status") == 200, f"server PG query failed: {res}")
        return res["body"]["body"]["rows"]

    def assert_data_retained(self, index=0):
        require(self.read(ROOT + "/state/lab-user-data.json", index) == self.expected_data, "user data changed")

    def assert_business_healthy(self, index=0):
        self.wait_business_ready(index)
        result = self.local("/api/bundles/upgrade-lab-probe/call", {"value": 137}, index)
        require(result["status"] == 200 and result["body"].get("result", {}).get("value") == 137, f"real Worker probe failed: {result}")
        require(result["body"]["result"].get("data") == self.expected_data, "real plugin data changed or disappeared")

    def assert_coupled_seeds(self, index=0, expect_drained=False, re_stage_drain=True, check_pg=True):
        accounts = getattr(self, "seeded_accounts", {})
        if index not in accounts:
            return
        account = accounts[index]
        env = self.refresh_local_credential(index)
        require(env.get("ICODE_NODE_ID") == account["nodeId"], f"device nodeId changed across upgrade: {env.get('ICODE_NODE_ID')} != {account['nodeId']}")
        status = self.local("/api/bundles/account-access/call", {"action": "status"}, index)
        require(status["status"] == 200 and status["body"].get("result", {}).get("account") == {
            "userId": account["userId"],
            "username": account["username"],
        }, f"account-access login lost across upgrade: {status}")
        cfg = self.gateway_call("client-configuration", {"action": "read"}, index)
        require(cfg["status"] == 200 and cfg["body"].get("result", {}).get("saved") == {
            "serverUrl": "http://127.0.0.1:47831",
            "businessUrl": "http://127.0.0.1:47831",
        }, f"client-configuration saved state lost: {cfg}")
        native = self.read(ROOT + "/state/native-inventory.json", index)
        by_id = {row["current"]["manifest"]["id"]: row for row in native if "current" in row}
        require("owner-delivery-client" in by_id and by_id["owner-delivery-client"]["enabled"] is True, "optional owner-delivery-client lost or disabled")
        require("upgrade-lab-disabled" in by_id and by_id["upgrade-lab-disabled"]["enabled"] is False, f"disabled plugin was unexpectedly re-enabled: {by_id.get('upgrade-lab-disabled')}")
        owner_call = self.local("/api/bundles/owner-delivery-client/call", {"value": "seed"}, index)
        require(owner_call["status"] == 200 and owner_call["body"].get("result", {}).get("value") == "seed",
                f"retained optional plugin call failed: {owner_call}")
        disabled_call = self.local("/api/bundles/upgrade-lab-disabled/call", {}, index)
        require(disabled_call["status"] != 200, f"disabled plugin unexpectedly answered call: {disabled_call}")
        skills = self.local("/api/bundles/upgrade-lab-probe/call", {"op": "skills"}, index)
        require(skills["status"] == 200 and any(s["componentId"] == "skill-teams-collaboration" for s in skills["body"].get("result", {}).get("skills", [])),
                f"builtin skill-teams-collaboration missing after upgrade: {skills}")
        if check_pg:
            rows = self.server_rows(account["nodeId"])
            row_ids = {r["id"] for r in rows}
            require(f"seed-{account['nodeId']}" in row_ids, f"baseline PG row missing: {rows}")
            if expect_drained and account.get("pendingDrainId"):
                expected_drain = account["pendingDrainId"]
                if expected_drain not in row_ids:
                    self.wait(lambda: expected_drain in {r["id"] for r in self.server_rows(account["nodeId"])},
                              f"pending queue item {expected_drain} drained to PostgreSQL", 10)
                qstate = self.local("/api/bundles/upgrade-lab-probe/call", {"op": "queue-state"}, index)
                require(qstate["status"] == 200 and qstate["body"]["result"]["pending"] == [], f"queue.json not empty after drain: {qstate}")
                if re_stage_drain:
                    self.enqueue_pending_report(index, hold=True)

    def wait_business_ready(self, index=0):
        self.wait(lambda: self.local('/health', index=index)['body'].get('businessReady') is True,
                  'Core completed business startup', 45)

    def assert_baseline(self, index=0):
        self.assert_data_retained(index)
        self.assert_business_healthy(index)
        self.assert_coupled_seeds(index, expect_drained=False)

    def assert_updater_available(self, index=0):
        result = self.local('/api/state', index=index, daemon=True)
        require(result['status'] == 200, f'independent Daemon is unavailable: {result}')

    def executions(self, target=None, index=0):
        path = ROOT + '/installation/lab-executions.ndjson'
        if not self.exists(path, index):
            return []
        rows = [json.loads(line) for line in self.read(path, index, binary=True).splitlines() if line]
        return [row for row in rows if target is None or row.get('targetId') == target]

    def assert_not_reexecuted(self, target, before, index=0):
        after = self.executions(target, index)
        require([r for r in after if r['action'] == 'apply'] == [r for r in before if r['action'] == 'apply'], 'terminal target launched another installation')
        self.record('execution.no-repeat', targetId=target, applyCount=sum(r['action'] == 'apply' for r in after))

    def proxy_events(self):
        return [e for e in self.manage('/events')['body'] if e.get('sourceIp') in self.source_ips]

    def release(self, component, version):
        return next(item for item in self.fixtures["artifacts"][version] if item["componentId"] == component)

    def install_local_plugin(self, plugin_id="local-lab-addon", version="1.0.0", host_api="6", index=0, check=True):
        host = self.clients[index]["name"]
        plugin_dir = f"/tmp/{plugin_id}-{version}"
        manifest = {
            "id": plugin_id,
            "version": version,
            "hostApi": host_api,
            "sourceKind": "third-party",
            "business": "business.js",
            "contract": "contract.json",
            "contributions": [],
            "dependencies": [],
        }
        business_js = (
            f"export const version = {json.dumps(version)};\n"
            f"export default ctx => ctx.provide({json.dumps(plugin_id)}, {{\n"
            f"  version,\n"
            f"  health: () => true,\n"
            f"  call: input => ({{ localAddon: true, pluginId: {json.dumps(plugin_id)}, version, echo: input ?? null }}),\n"
            f"}});\n"
        )
        setup_script = (
            "const fs=await import('node:fs/promises');"
            f"await fs.mkdir({json.dumps(plugin_dir)}, {{recursive:true}});"
            f"await fs.writeFile({json.dumps(plugin_dir + '/manifest.json')}, {json.dumps(json.dumps(manifest))});"
            f"await fs.writeFile({json.dumps(plugin_dir + '/contract.json')}, '{{}}');"
            f"await fs.writeFile({json.dumps(plugin_dir + '/business.js')}, {json.dumps(business_js)});"
        )
        self.node(host, setup_script)
        return self.cli("plugin-install-local", plugin_dir, index=index, check=check)

    def preview(self, components, version="b", indices=None, key=None, token=True, product_release=False):
        targets = [{"componentId": component, "version": self.release(component, version)["version"]} for component in components]
        selection = {"requestKey": key or secrets.token_hex(32), "requestExpiresAt": (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1)).isoformat(),
                     "nodeIds": [self.clients[i]["nodeId"] for i in (indices if indices is not None else range(len(self.clients)))], "targets": targets}
        if product_release:
            product_key = product_release if isinstance(product_release, str) else version
            product_id = (self.fixtures.get("productIds") or {}).get(product_key)
            require(bool(product_id), f"fixture productIds missing for version {product_key}")
            selection["productReleaseId"] = product_id
        return self.api("/api/deployments/client-update-preview", selection, token), selection

    def push(self, components, version="b", indices=None, product_release=False):
        preview, _ = self.preview(components, version, indices, product_release=product_release)
        require(preview["status"] == 200, f"client preview rejected: {preview}")
        result = self.api("/api/deployments/client-update", {"id": preview["body"]["id"], "start": True})
        require(result["status"] == 200, f"client authorization failed: {result}")
        require(not any(d["status"] == "rejected" for d in result["body"]["devices"]), f"client target rejected: {result}")
        for device in result["body"]["devices"]:
            if device.get("targetId"):
                for client in self.clients:
                    if client["nodeId"] == device["nodeId"]:
                        client["expected_target"] = device["targetId"]
        self.record("target.authorized", request=result["body"]["id"], components=components, fixture=version, productRelease=product_release)
        return result["body"]

    def current(self, index=0):
        result = self.node(self.clients[index]["name"], "try { console.log(await (await import('node:fs/promises')).readFile('/opt/teams/state/client-update.json','utf8')) } catch(e) { if(e.code!=='ENOENT') throw e; console.log('{}') }")
        saved = json.loads(result.stdout)
        current = saved.get("current", {})
        if saved.get("schema") == 2 and current:
            identity = current["target"]["id"]
            path = ROOT + "/installation/transactions/" + identity + "/record.json"
            if not self.exists(path, index):
                failure = current.get('bootstrapFailure')
                return {**current, "phase": "cancelled" if current.get('cancelled') else "failed" if failure else "preparing", **({'error': failure} if failure else {})}
            record = self.read(path, index)
            return {**current, 'phase': record['phase'], 'transaction': record, **({"error": record["error"]} if record.get("error") else {})}
        return current

    def exists(self, path, index=0):
        return self.docker("exec", self.clients[index]["name"], "test", "-f", path, check=False).returncode == 0

    def touch(self, path, index=0):
        self.docker("exec", self.clients[index]["name"], "touch", path)

    def prepared(self, index=0):
        def ready():
            current = self.current(index)
            expected = self.clients[index].get("expected_target")
            if expected and current.get("target", {}).get("id") != expected:
                return None
            if current.get("phase") in ["failed", "repair-required", "cancelled"]:
                raise ProductFailure("preparation failed: " + current.get("error", "unknown error"))
            return current if current.get("phase") == "prepared" else None
        return self.wait(ready, "prepared persisted", 45)

    def restart_update(self, index=0, daemon=False):
        target = self.prepared(index)["target"]["id"]
        response = self.local('/api/recovery/client-update/restart' if daemon else '/api/updates/restart', {"targetId": target}, index, daemon=daemon)
        require(response["status"] == 202, f"restart rejected: {response}")
        return target

    def browser_click_restart_update(self, expected_version, index=0):
        self.prepared(index)
        bridge = self.clients[index]["ui_bridge"]
        username = self.seeded_accounts[index]["username"]
        script = f"""
import http from 'node:http';
import net from 'node:net';
import {{ chromium }} from 'playwright';

const bridge = new URL({json.dumps(bridge)});
const tunnels = [];
const proxy = http.createServer((req, res) => {{
  const target = new URL(req.url, 'http://127.0.0.1:46833');
  const upstream = http.request({{
    hostname: bridge.hostname,
    port: Number(bridge.port),
    method: req.method,
    path: target.pathname + target.search,
    headers: req.headers,
  }}, remote => {{
    res.writeHead(remote.statusCode || 502, remote.headers);
    remote.pipe(res);
  }});
  upstream.on('error', () => res.destroy());
  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
}});
function connectTunnel(kind, clientSocket, connected) {{
  const upstream = net.connect(Number(bridge.port), bridge.hostname, () => {{
    tunnels.push(kind + ':connected');
    connected(upstream);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  }});
  upstream.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => upstream.destroy());
  upstream.on('close', () => {{ tunnels.push(kind + ':upstream-closed'); clientSocket.destroy(); }});
  clientSocket.on('close', () => {{ tunnels.push(kind + ':browser-closed'); upstream.destroy(); }});
}}
proxy.on('connect', (_req, clientSocket, head) => {{
  connectTunnel('connect', clientSocket, upstream => {{
    clientSocket.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
    if (head.length) upstream.write(head);
  }});
}});
proxy.on('upgrade', (req, clientSocket, head) => {{
  const target = new URL(req.url, 'http://127.0.0.1:46833');
  connectTunnel('upgrade', clientSocket, upstream => {{
    const headerLines = [`${{req.method}} ${{target.pathname}}${{target.search}} HTTP/${{req.httpVersion}}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {{
      headerLines.push(`${{req.rawHeaders[i]}}: ${{req.rawHeaders[i + 1]}}`);
    }}
    upstream.write(headerLines.join('\\r\\n') + '\\r\\n\\r\\n');
    if (head.length) upstream.write(head);
  }});
}});
await new Promise(r => proxy.listen(0, '127.0.0.1', r));
const proxyPort = proxy.address().port;
const browser = await chromium.launch({{
  headless: true,
  args: [`--proxy-server=http://127.0.0.1:${{proxyPort}}`, '--proxy-bypass-list=<-loopback>'],
}});
try {{
  const page = await browser.newPage();
  const updateResponses = [];
  page.on('response', response => {{
    const path = new URL(response.url()).pathname;
    if (!['/api/updates/restart', '/api/local-state', '/api/daemon-state'].includes(path)) return;
    void response.json().then(body => updateResponses.push({{
      path, status: response.status(), accepted: body.accepted, error: body.error, target: body.updates?.restartTarget,
    }}), error => updateResponses.push({{ path, status: response.status(), error: error.message }}));
  }});
  await page.addInitScript(() => {{
    const state = window;
    state.__wsFrames = [];
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {{
      constructor(url, protocols) {{
        super(url, protocols);
        if (String(url).includes('/api/client-events')) {{
          this.addEventListener('message', event => {{
            if (typeof event.data === 'string') state.__wsFrames.push(JSON.parse(event.data));
          }});
        }}
      }}
    }};
  }});
  await page.goto('http://127.0.0.1:46833/#account', {{ waitUntil: 'domcontentloaded', timeout: 30000 }});
  await page.locator('[data-account-card] [data-account-status]').waitFor({{ timeout: 25000 }});
  await page.locator('[data-account-card] [data-account-nickname]', {{ hasText: {json.dumps(username)} }}).waitFor({{ timeout: 25000 }});
  await page.waitForFunction(() => (window.__wsFrames || []).some(f => f?.event?.core === 'ready' && f?.event?.daemon === 'ready'), null, {{ timeout: 15000 }});
  const preUpgradeWsFrames = await page.evaluate(() => (window.__wsFrames || []).length);
  await page.evaluate(() => {{ window.__preUpgradeSession = true; }});
  const btn = page.locator('.framework-attentions .ant-alert-actions button');
  await btn.waitFor({{ state: 'visible', timeout: 25000 }});
  await btn.click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('button.ant-btn-primary').click();
  const deadline = Date.now() + 90000;
  let upgraded = false;
  while (Date.now() < deadline) {{
    try {{
      const h = await fetch(`http://${{bridge.host}}/health`, {{ signal: AbortSignal.timeout(2000) }});
      if (h.ok) {{
        const body = await h.json();
        if (body.version === {json.dumps(expected_version)} && body.status === 'healthy') {{ upgraded = true; break; }}
      }}
    }} catch (err) {{
      if (!(err instanceof TypeError) && !(err instanceof DOMException)) throw err;
    }}
    await new Promise(r => setTimeout(r, 300));
  }}
  if (!upgraded) throw new Error('Gateway did not reach upgraded version ' + {json.dumps(expected_version)});
  const reloadDeadline = Date.now() + 35000;
  let selfReloaded = false;
  while (Date.now() < reloadDeadline) {{
    try {{
      if (await page.evaluate(() => window.__preUpgradeSession !== true)) {{ selfReloaded = true; break; }}
    }} catch {{
      // Execution context destruction during production location.reload() is expected; verify fresh session on next tick.
    }}
    await new Promise(r => setTimeout(r, 350));
  }}
  if (!selfReloaded) {{
    const frames = await page.evaluate(() => (window.__wsFrames || []).slice(-8).map(frame => frame.event));
    const alerts = await page.getByRole('alert').allTextContents();
    throw new Error('UI did not execute production location.reload() after update settled: ' + JSON.stringify({{ tunnels: tunnels.slice(-15), frames, responses: updateResponses.slice(-8), alerts }}));
  }}
  await page.waitForFunction(() => (window.__wsFrames || []).some(f => f?.event?.core === 'ready' && f?.event?.daemon === 'ready'), null, {{ timeout: 25000 }});
  await page.locator('[data-account-card] [data-account-status]').waitFor({{ timeout: 25000 }});
  await page.locator('[data-account-card] [data-account-nickname]', {{ hasText: {json.dumps(username)} }}).waitFor({{ timeout: 25000 }});
  const remaining = await page.locator('.framework-attentions .ant-alert-actions button').count();
  if (remaining !== 0) throw new Error('restart update button remained visible after upgrade');
  const postUpgradeWsFrames = await page.evaluate(() => (window.__wsFrames || []).length);
  console.log(JSON.stringify({{ ok: true, preUpgradeWsFrames, postUpgradeWsFrames }}));
}} finally {{
  await browser.close();
  proxy.closeAllConnections();
  proxy.close();
}}
"""
        run = command("node", "--input-type=module", "-e", script, timeout=150)
        self.record("browser.restart-verified", output=json.loads(run.stdout.strip().splitlines()[-1]))

    def terminal(self, index=0):
        def settled():
            current = self.current(index)
            expected = self.clients[index].get("expected_target")
            if expected and current.get("target", {}).get("id") != expected:
                return None
            return current if current.get("phase") in ["applied", "rolled-back", "failed", "repair-required", "cancelled"] else None
        return self.wait(settled, "durable terminal result", 150)

    def verify_version(self, components, version, index=0, business=True, expect_drained=False, check_pg=True):
        expected = self.fixtures["versions"][version]
        actual = self.read(ROOT + "/state/platform-components.json", index)["components"]
        native = self.read(ROOT + "/state/native-inventory.json", index)
        skills = self.read(ROOT + "/state/builtin-skills/inventory.json", index) if any(c.startswith("skill-") for c in components) and self.exists(ROOT + "/state/builtin-skills/inventory.json", index) else []
        for component in components:
            release = self.release(component, version)
            if component.startswith("client-") and component != "client-configuration":
                row = next(item for item in actual if item["componentId"] == component)
                require(row["version"] == expected and row["sha256"] == release["sha256"], f"actual {component} differs from {version}: {row}")
            elif component.startswith("skill-"):
                row = next(item for item in skills if item.get("release", {}).get("componentId") == component)
                require(row["release"]["version"] == expected and row["release"]["sha256"] == release["sha256"], f"skill {component} differs from {version}: {row}")
            else:
                row = next(item for item in native if item.get("current", {}).get("manifest", {}).get("id") == component)
                require(row["current"]["manifest"]["version"] == expected and row["current"].get("sourceSha256") == release["sha256"], f"native {component} differs from {version}")
        self.assert_data_retained(index)
        self.assert_updater_available(index)
        if business:
            self.assert_business_healthy(index)
            self.assert_coupled_seeds(index, expect_drained=expect_drained, check_pg=check_pg)
        if business and "upgrade-lab-probe" in components:
            response = self.local("/api/bundles/upgrade-lab-probe/call", {"value": 137}, index)
            require(response["body"]["result"]["version"] == expected, "selected plugin and running Worker versions differ")
        if "client-core" in components:
            instance = self.read(ROOT + "/state/core-instance.json", index)
            require(instance["version"] == expected, "running Core identity differs from selected version")
            observed = self.node(self.clients[index]["name"], "const fs=await import('node:fs/promises'), crypto=await import('node:crypto'); const args=(await fs.readFile('/proc/" + str(instance["pid"]) + "/cmdline','utf8')).split('\\0'); const entry=args.find(a=>a.endsWith('.js')||a.endsWith('.mjs')); if(!entry)throw Error('Core process has no executable script'); console.log(JSON.stringify({entry,sha256:crypto.createHash('sha256').update(await fs.readFile(entry)).digest('hex')}));")
            actual_proc = json.loads(observed.stdout)
            artifact = json.loads((self.workspace / "inputs/blobs" / self.release("client-core", version)["sha256"]).read_text())
            expected_script = hashlib.sha256(base64.b64decode(artifact["files"]["core/index.js"])).hexdigest()
            require(actual_proc["sha256"] == expected_script, f"running Core script differs from selected artifact: {actual_proc}")
            health = self.local("/health", index=index)
            require(health["body"].get("pid") == instance["pid"], "health endpoint belongs to another process")
            self.record("runtime.verified", component="client-core", version=expected, pid=instance["pid"], **actual_proc)

    def upgrade(self, components, version="b", index=0, business=True, daemon=False, expect_drained=True):
        self.push(components, version, [index])
        self.restart_update(index, daemon=daemon)
        terminal = self.terminal(index)
        require(terminal["phase"] == "applied", f"upgrade did not apply: {terminal.get('phase')} {terminal.get('error')}")
        self.verify_version(components, version, index, business=business, expect_drained=expect_drained)

    def fault(self, match, kind, **values):
        identity = uuid.uuid4().hex
        response = self.manage("/faults", {"id": identity, "match": match, "kind": kind, **values})
        require(response["status"] == 200, f"cannot arm fault: {response}")
        self.armed_faults[identity] = kind
        self.record("fault.armed", id=identity, kind=kind, match=match)
        return identity

    def fault_hit(self, identity):
        expected = "fault.paused" if getattr(self, "armed_faults", {}).get(identity) == "hold" else "fault.hit"
        result = self.wait(lambda: any(e.get("event") == expected and e.get("id") == identity for e in self.manage("/events")["body"]), "fault actually reached", 30)
        self.record("fault.observed", id=identity)
        return result

    def release_fault(self, identity):
        require(self.manage("/release/" + identity, {})["status"] == 200, "fault release failed")
        self.record("fault.released", id=identity)

    def kill_core(self, index=0):
        state = self.read(ROOT + "/state/core-instance.json", index)
        self.docker("exec", self.clients[index]["name"], "kill", "-KILL", str(state["pid"]))
        self.record("process.killed", component="client-core", pid=state["pid"])

    def capture(self):
        errors = []
        if hasattr(self, "manager"):
            try:
                flushed = self.manage("/traces", {})
                if flushed["status"] != 200:
                    raise EnvironmentFailure("production trace flush failed")
                atomic_json(self.directory / "proxy-events.json", self.manage("/events")["body"])
                atomic_json(self.directory / "fleet.json", self.nodes())
            except (OSError, ValueError, RuntimeError) as error:
                self.record("capture.failed", message=str(error))
                errors.append(str(error))
        for client in self.clients:
            destination = self.directory / client["name"].split("-")[-1]
            destination.mkdir(exist_ok=True)
            for relative in [
                "state/core-instance.json",
                "state/client-update.json",
                "state/platform-updates.json",
                "state/platform.json",
                "state/platform-components.json",
                "state/native-inventory.json",
                "state/builtin-skills/inventory.json",
                "state/plugins/upgrade-lab-probe/data/records.json",
                "state/plugins/upgrade-lab-probe/data/queue.json",
                "state/plugins/client-configuration/data/configuration.json",
                "installation/lab-executions.ndjson",
                "installation/jobs",
                "installation/supervisor",
                "logs",
                "state/logs",
            ]:
                result = self.docker("cp", client["name"] + ":" + ROOT + "/" + relative, str(destination / relative.replace("/", "-")), check=False)
                if result.returncode:
                    self.record("capture.file-unavailable", path=relative, client=client["name"])
            for user_root, prefix in [
                ("/home/teamsuser1/.icode-teams-u1", "teamsuser1-u1"),
                ("/home/teamsuser2/.icode-teams-u2", "teamsuser2-u2"),
            ]:
                if self.docker("exec", client["name"], "test", "-d", user_root, check=False).returncode == 0:
                    for relative in ["installation/supervisor", "logs", "state/logs", "state/core-instance.json"]:
                        self.docker("cp", client["name"] + ":" + user_root + "/" + relative, str(destination / f"{prefix}-{relative.replace('/', '-')}"), check=False)
            records = self.node(client["name"], "const fs=await import('node:fs/promises'); const root='/opt/teams/installation/transactions'; let names;try{names=await fs.readdir(root)}catch(e){if(e.code!=='ENOENT')throw e;names=[]} const records={};for(const id of names){if(!/^[a-f0-9]{64}$/.test(id))throw Error('invalid transaction identity');for(const name of ['record.json','target.json']){try{records[id+'/'+name]=await fs.readFile(root+'/'+id+'/'+name,'utf8')}catch(e){if(e.code!=='ENOENT')throw e;}}}console.log(JSON.stringify(records));")
            atomic_json(destination / "installation-records.json", json.loads(records.stdout))
            relay_logs = self.docker("logs", client["name"], check=False)
            (destination / "container.log").write_text(relay_logs.stdout + relay_logs.stderr)
            if relay_logs.returncode:
                errors.append(f"container log capture failed for {client['name']}: {relay_logs.stderr}")
        if hasattr(self, "server"):
            logs = self.docker("logs", self.server, check=False)
            (self.directory / "server.log").write_text(logs.stdout + logs.stderr)
            if logs.returncode:
                errors.append(f"server log capture failed: {logs.stderr}")
        if errors:
            raise EnvironmentFailure("; ".join(errors))

    def owns(self, kind, name):
        result = self.docker(kind, "inspect", name, "--format", '{{index .Config.Labels "icode.upgrade-lab"}}' if kind == "container" else '{{index .Labels "icode.upgrade-lab"}}', check=False)
        absent = ("No such container: " + name) in result.stderr if kind == "container" else ("network " + name + " not found") in result.stderr
        if result.returncode and absent:
            return None
        if result.returncode:
            raise EnvironmentFailure(f"cannot inspect owned {kind}: {name}: {result.stderr}")
        return result.stdout.strip() == self.identity

    def cleanup(self):
        errors = []
        for name in reversed(self.containers):
            try:
                owned = self.owns("container", name)
                if owned is None:
                    continue
                if not owned:
                    errors.append({"container": name, "error": "ownership label differs; untouched"})
                    continue
            except EnvironmentFailure as error:
                errors.append({"container": name, "error": str(error)})
                continue
            result = self.docker("rm", "-f", "-v", name, check=False)
            if result.returncode:
                errors.append({"container": name, "error": result.stderr})
        for net in reversed(getattr(self, "extra_networks", [])):
            try:
                owned = self.owns("network", net)
                if owned:
                    result = self.docker("network", "rm", net, check=False)
                    if result.returncode:
                        errors.append({"network": net, "error": result.stderr})
                elif owned is False:
                    errors.append({"network": net, "error": "ownership label differs; untouched"})
            except EnvironmentFailure as error:
                errors.append({"network": net, "error": str(error)})
        if getattr(self, "backend", None):
            self.record("environment.cleaned", errors=errors)
            return errors
        try:
            owned = self.owns("network", self.network)
            if owned:
                result = self.docker("network", "rm", self.network, check=False)
                if result.returncode:
                    errors.append({"network": self.network, "error": result.stderr})
            elif owned is False:
                errors.append({"network": self.network, "error": "ownership label differs; untouched"})
        except EnvironmentFailure as error:
            errors.append({"network": self.network, "error": str(error)})
        self.record("environment.cleaned", errors=errors)
        return errors


def artifact_input_path(component):
    if component == "account-access":
        return REPOSITORY / "dist/plugins/account-access/artifact.json"
    if component == "account-access-server":
        return REPOSITORY / "dist/plugins/account-access/server-artifact.json"
    if component == "client-configuration":
        return REPOSITORY / "dist/plugins/client-configuration/artifact.json"
    if component == "skill-teams-collaboration":
        return REPOSITORY / "dist/skills/skill-teams-collaboration/artifact.json"
    return REPOSITORY / "dist/components" / component / "artifact.json"


def stage_source(workspace):
    destination = workspace / "source"
    if destination.exists():
        shutil.rmtree(destination)
    destination.mkdir()
    paths = command("git", "-C", REPOSITORY, "ls-files", "--cached", "--others", "--exclude-standard", "-z").stdout.split("\0")
    proof = {}
    for relative in set(paths):
        source = REPOSITORY / relative
        if not relative or not source.is_file():
            continue
        if source.is_symlink():
            raise EnvironmentFailure("source snapshot must not follow repository symlinks: " + relative)
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        proof[relative] = hashlib.sha256(source.read_bytes()).hexdigest()
    (destination / "node_modules").mkdir()
    atomic_json(workspace / "source-inputs.json", proof)


def verify_source_snapshot(workspace):
    proof = json.loads((workspace / "source-inputs.json").read_text())
    for relative, digest in proof.items():
        source = REPOSITORY / relative
        if not source.is_file() or hashlib.sha256(source.read_bytes()).hexdigest() != digest:
            raise EnvironmentFailure("source changed while preparing laboratory inputs: " + relative)


def stage_client_scripts(workspace):
    destination = workspace / "client-scripts"
    if destination.exists():
        shutil.rmtree(destination)
    inputs = workspace / "inputs"
    for version in json.loads((inputs / "fixtures.json").read_text())["versions"]:
        relative = Path(version) / "app/dist/deploy"
        directory = destination / relative
        directory.mkdir(parents=True, exist_ok=True, mode=0o755)
        for name in ["install.sh", "uninstall.sh"]:
            shutil.copyfile(inputs / relative / name, directory / name)
            (directory / name).chmod(0o644)


def main():
    from container_upgrade_scenarios import SCENARIOS
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["prepare", "list", "run", "cleanup"])
    parser.add_argument("--workspace", type=Path, default=Path("/tmp/teams-upgrade-lab"))
    parser.add_argument("--cases", default="all", help="comma separated case IDs or all")
    parser.add_argument("--keep", action="store_true", help="retain named containers after collecting evidence")
    parser.add_argument("--case-timeout", type=int, default=600)
    parser.add_argument("--server-mode", choices=["shared", "isolated"], default="shared", help="ordinary cases share Control; server mutations always use a dedicated backend")
    parser.add_argument("--jobs", type=int, default=4, help="parallel scenario lanes (default 4)")
    parser.add_argument("--timings", type=Path, help="prior report or assessment used for duration-balanced scheduling")
    parser.add_argument("--report", type=Path, help="cleanup only resources recorded by this laboratory report")
    parser.add_argument("--rebuild-fixtures", action="store_true", help="archive old inputs and rebuild immutable fixtures")
    args = parser.parse_args()
    workspace = args.workspace.resolve()
    workspace.mkdir(parents=True, exist_ok=True, mode=0o700)
    if args.action in ["prepare", "run"]:
        if sys.platform != "linux":
            raise EnvironmentFailure("the container upgrade laboratory currently requires a Linux host")
        import fcntl
        with (workspace / "lab.lock").open("a+") as lock:
            try:
                fcntl.flock(lock.fileno(), (fcntl.LOCK_EX if args.action == "prepare" else fcntl.LOCK_SH) | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise EnvironmentFailure("workspace is in use; preparation cannot replace inputs of a running experiment") from error
            return execute(args, workspace, parser, SCENARIOS)
    return execute(args, workspace, parser, SCENARIOS)


def select_scenarios(cases_arg, scenarios):
    if not isinstance(cases_arg, str) or not cases_arg.strip():
        raise ValueError("unknown or duplicate case selection")
    if cases_arg.strip() == "all":
        return list(scenarios)
    tokens = [part.strip() for part in cases_arg.split(",")]
    if not tokens or any(not token for token in tokens):
        raise ValueError("unknown or duplicate case selection")
    selected_ids = set()
    for token in tokens:
        exact = [scenario for scenario in scenarios if scenario.id == token]
        if len(exact) == 1:
            match = exact[0]
        elif re.fullmatch(r"U[0-9]{2}", token, re.IGNORECASE):
            prefix = token.upper() + "-"
            prefixed = [scenario for scenario in scenarios if scenario.id.upper().startswith(prefix)]
            if len(prefixed) != 1:
                raise ValueError("unknown or duplicate case selection")
            match = prefixed[0]
        else:
            raise ValueError("unknown or duplicate case selection")
        if match.id in selected_ids:
            raise ValueError("unknown or duplicate case selection")
        selected_ids.add(match.id)
    return [scenario for scenario in scenarios if scenario.id in selected_ids]


def build_historical_client_platform(workspace: Path) -> Path:
    historical = workspace / ("historical-" + HISTORICAL_REF)
    expected_outputs = (
        "dist/platform/bom.json",
        *(f"dist/components/{cid}/artifact.json" for cid in HISTORICAL_CLIENT_PLATFORM_COMPONENTS),
    )
    if all((historical / rel).is_file() for rel in expected_outputs):
        return historical
    if historical.exists():
        shutil.rmtree(historical)
    historical.mkdir(mode=0o700)
    archive = workspace / "historical-source.tar"
    command("git", "archive", "--format=tar", "--output=" + str(archive), HISTORICAL_REF)
    command("tar", "-xf", archive, "-C", historical)
    env = {key: os.environ[key] for key in ("PATH", "npm_config_cache", "ICODE_GO_TOOLCHAIN_CACHE", "GOMAXPROCS") if key in os.environ}
    env.update(HOME=str(workspace), TMPDIR=str(workspace))
    install = command("npm", "ci", "--include=dev", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", cwd=historical, env=env, check=False)
    if install.returncode:
        raise EnvironmentFailure("historical client dependency installation failed: " + install.stderr[-2000:])
    plan_file = workspace / "historical-client-plan.json"
    plan = {
        "schemaVersion": 1,
        "deliveryVersion": "2.0.0",
        "request": {"scope": "components"},
        "new": [
            {"componentId": cid, "version": "2.0.0"}
            for cid in (*HISTORICAL_CLIENT_PLATFORM_COMPONENTS, "platform")
        ],
        "reuse": [],
    }
    plan_file.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
    env["ICODE_RELEASE_PLAN_FILE"] = str(plan_file)
    result = subprocess.run(
        ["npm", "run", "package", "--", "--quiet"],
        cwd=historical,
        env=env,
        capture_output=True,
        text=True,
        timeout=600,
    )
    (workspace / "historical-build.log").write_text(result.stdout + result.stderr)
    if result.returncode:
        raise EnvironmentFailure("pinned historical build failed: " + result.stderr[-2000:])
    missing = [rel for rel in expected_outputs if not (historical / rel).is_file()]
    if missing:
        raise EnvironmentFailure("pinned historical build missing expected client platform artifacts: " + ", ".join(missing))
    return historical


def execute(args, workspace, parser, SCENARIOS):
    if args.case_timeout < 1:
        parser.error("case timeout must be positive")
    if args.jobs < 1 or args.jobs > 8:
        parser.error("jobs must be between 1 and 8")
    if args.action == "cleanup":
        if not args.report:
            parser.error("cleanup requires --report")
        report = json.loads(args.report.read_text())
        errors = []
        for result in report["results"]:
            names = result.get("containers", [])
            if not names:
                continue
            identity = result.get("resourceIdentity") or names[0].removesuffix("-pg")
            if not re.fullmatch(r"teams-ul-[0-9a-f]{12}", identity) or not all(name.startswith(identity + "-") for name in names) or not re.fullmatch(r"[A-Za-z0-9_-]+", result["id"]):
                raise EnvironmentFailure("invalid laboratory resource identity in report")
            lab = object.__new__(Lab)
            lab.identity, lab.network, lab.containers = identity, identity + "-net", names
            lab.backend = result.get("sharedServer")
            lab.directory = args.report.parent / result["id"]
            timeline = lab.directory / "timeline.json"
            lab.events = json.loads(timeline.read_text()) if timeline.is_file() else []
            errors.extend(lab.cleanup())
        backend_file = args.report.parent / 'shared-server.json'
        if backend_file.is_file():
            backend = json.loads(backend_file.read_text())
            lab = object.__new__(Lab)
            lab.identity, lab.network, lab.containers = backend['identity'], backend['network'], backend['containers']
            lab.backend = None; lab.directory = args.report.parent / 'shared-server'; lab.events = []
            if not re.fullmatch(r'teams-ul-[0-9a-f]{12}', lab.identity) or lab.network != lab.identity + '-net' or not all(name.startswith(lab.identity + '-') for name in lab.containers):
                raise EnvironmentFailure('invalid shared laboratory resource identity')
            errors.extend(lab.cleanup())
        print(json.dumps({"cleanupErrors": errors}))
        return 1 if errors else 0
    if args.action == "list":
        print(json.dumps([
            {
                "id": s.id,
                "group": s.group,
                "name": s.name,
                "clients": s.clients,
                "baseline": s.baseline,
                "exclusiveServer": s.exclusive_server,
                "summary": s.summary,
                "domainKey": s.domain_key,
                "relatedDomainKeys": list(s.related_domain_keys),
                "flowRefs": [{"flowKey": fk, "stepKey": sk} for fk, sk in s.flow_refs],
                "actors": list(s.actors),
                "steps": list(s.steps),
            }
            for s in SCENARIOS
        ], ensure_ascii=False, indent=2))
        return 0
    if args.action == "prepare":
        if command("node", "--version").stdout.strip() != "v24.14.1":
            raise EnvironmentFailure("prepare requires Node 24.14.1 on PATH")
        retained = command("docker", "ps", "-a", "--filter", "label=icode.upgrade-lab.workspace=" + hashlib.sha256(str(workspace).encode()).hexdigest(), "--format", "{{.Names}}").stdout.strip()
        if retained:
            raise EnvironmentFailure("retained laboratory containers still use this workspace; clean their report before preparing again: " + retained)
        stage_source(workspace)
        command("npm", "run", "package", "--", "--quiet", timeout=600)
        verify_source_snapshot(workspace)
        historical = build_historical_client_platform(workspace)
        fixture = REPOSITORY / "operations/tests/fixtures/applications/deployment/upgrade-lab"
        for target, image in [("laboratory", IMAGE), ("legacy", LEGACY_IMAGE)]:
            command("docker", "build", "--target", target, "-t", image, str(fixture), timeout=600)
        previous = workspace / "inputs/fixtures.json"
        rebuild = args.rebuild_fixtures
        if previous.is_file():
            fixture = json.loads(previous.read_text())
            recipe = hashlib.sha256((REPOSITORY / SUPPORT / "container-upgrade-lab-artifacts.ts").read_bytes()).hexdigest()
            rebuild = rebuild or fixture.get("recipeSha256") != recipe or any(
                not artifact_input_path(component).is_file() or hashlib.sha256(artifact_input_path(component).read_bytes()).hexdigest() != expected
                for component, expected in fixture["inputs"].items()
            )
        elif (workspace / "inputs").exists() and not args.rebuild_fixtures:
            raise EnvironmentFailure("incomplete inputs directory; use --rebuild-fixtures to archive it")
        if rebuild and (workspace / "inputs").exists():
            (workspace / "inputs").rename(workspace / ("inputs-archived-" + uuid.uuid4().hex[:8]))
        if not (workspace / "inputs/fixtures.json").is_file():
            building = workspace / ("inputs-building-" + uuid.uuid4().hex[:8])
            command("node", "--import", "tsx", REPOSITORY / (SUPPORT + "/container-upgrade-lab-artifacts.ts"), building, historical / 'dist', timeout=600)
            verify_source_snapshot(workspace)
            building.rename(workspace / "inputs")
        stage_client_scripts(workspace)
        print(json.dumps({"prepared": str(workspace), "image": command("docker", "image", "inspect", IMAGE, "--format", "{{.Id}}").stdout.strip()}))
        return 0
    if not (workspace / "source").is_dir() or not (workspace / "inputs/fixtures.json").is_file():
        raise EnvironmentFailure("run prepare first")
    try:
        selected = select_scenarios(args.cases, SCENARIOS)
    except ValueError as error:
        parser.error(str(error))
    run = workspace / "runs" / (dt.datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6])
    run.mkdir(parents=True, mode=0o700)
    shutil.copy2(workspace / "inputs/fixtures.json", run / "fixtures.json")
    shutil.copy2(workspace / "source-inputs.json", run / "source-inputs.json")
    provenance = {"fixturesSha256": hashlib.sha256((run / "fixtures.json").read_bytes()).hexdigest(),
                  "sourceInputsSha256": hashlib.sha256((run / "source-inputs.json").read_bytes()).hexdigest(),
                  "controllerSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                  "scenariosSha256": hashlib.sha256(Path(__file__).with_name("container_upgrade_scenarios.py").read_bytes()).hexdigest()}
    results = []
    write_report(run, results, selected, provenance)
    timing_file = args.timings or (workspace / 'timings.json' if (workspace / 'timings.json').is_file() else workspace / 'assessment.json')
    if args.timings and not args.timings.is_file():
        parser.error('timing receipt does not exist')
    lanes = schedule_cases(selected, args.jobs, timing_file)
    atomic_json(run / "schedule.json", {"jobs": len(lanes), "assignment": "longest-first", "lanes": lanes})
    interrupted = False
    by_id = {scenario.id: scenario for scenario in selected}
    shared = None
    backend = None
    if args.server_mode == 'shared' and any(not scenario.exclusive_server for scenario in selected):
        shared = Lab(workspace, run / 'shared-server', Scenario('shared-server', 0, 'shared Control and Service', None, baseline=False, clients=0), args.keep)
        try:
            shared.setup()
        except BaseException:
            try:
                shared.capture()
            finally:
                if not args.keep:
                    shared.cleanup()
            raise
        backend = {key: getattr(shared, key) for key in ['identity', 'network', 'manager', 'control', 'proxy', 'token', 'password', 'server']}
        atomic_json(run / 'shared-server.json', {key: getattr(shared, key) for key in ['identity', 'network', 'containers']})
    if args.jobs == 1:
        for item in lanes[0]["cases"]:
            result = run_case(workspace, run, by_id[item["id"]], args.keep, args.case_timeout, 1, backend)
            results.append(result)
            write_report(run, results, selected, provenance)
            if result["status"] == "interrupted":
                interrupted = True
                break
    else:
        context = multiprocessing.get_context("fork")
        events = context.Queue()
        client_budget = (context.Semaphore(max(args.jobs, max(scenario.clients for scenario in selected))), context.Lock())
        workers = [context.Process(target=run_lane, args=(workspace, run, [by_id[item["id"]] for item in lane["cases"]], args.keep, args.case_timeout, lane["lane"], events, backend, client_budget)) for lane in lanes]
        for worker in workers:
            worker.start()
        while any(worker.is_alive() for worker in workers) or len(results) < len(selected):
            try:
                result = events.get(timeout=.5)
                results.append(result)
                write_report(run, results, selected, provenance)
            except queue.Empty:
                if not any(worker.is_alive() for worker in workers):
                    break
            except KeyboardInterrupt:
                interrupted = True
                for worker in workers:
                    if worker.is_alive():
                        os.kill(worker.pid, signal.SIGINT)
        for worker in workers:
            worker.join()
        events.close()
        observed = {result["id"] for result in results}
        for scenario in selected:
            receipt = run / scenario.id / "result.json"
            if scenario.id not in observed and receipt.is_file():
                results.append(json.loads(receipt.read_text()))
        write_report(run, results, selected, provenance)
    cleanup_failed = False
    if shared:
        try:
            shared.capture()
        finally:
            if not args.keep:
                cleanup_errors = shared.cleanup()
                if cleanup_errors:
                    atomic_json(run / 'shared-cleanup-errors.json', cleanup_errors)
                    cleanup_failed = True
    if cleanup_failed:
        return 1
    import fcntl
    with (workspace / 'timings.lock').open('a+') as timing_lock:
        fcntl.flock(timing_lock.fileno(), fcntl.LOCK_EX)
        prior = json.loads((workspace / 'timings.json').read_text()) if (workspace / 'timings.json').is_file() else {'results': []}
        measured = {row['id']: row for row in prior['results']}
        measured.update({row['id']: row for row in results if row['status'] in ['passed', 'failed']})
        atomic_json(workspace / 'timings.json', {'results': list(measured.values())})
    print("REPORT " + str(run / "report.json"), flush=True)
    return 130 if interrupted else 1 if len(results) != len(selected) or any(r["status"] != "passed" for r in results) else 0


if __name__ == "__main__":
    sys.modules["container_upgrade_lab"] = sys.modules[__name__]
    raise SystemExit(main())
