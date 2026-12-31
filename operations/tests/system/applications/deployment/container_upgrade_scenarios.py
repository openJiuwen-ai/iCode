# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from __future__ import annotations

import json
import re
import time
from container_upgrade_lab import IMAGE, REPOSITORY, ROOT, ProductFailure, Scenario, require

CORE = "client-core"
DAEMON = "client-daemon"
GATEWAY = "client-web-gateway"
UI = "client-ui"
CLI = "client-cli"
INSTALLER = "client-installer"
ACCOUNT = "account-access"
CONFIG = "client-configuration"
SKILL = "skill-teams-collaboration"
PROBE = "upgrade-lab-probe"
DEPENDENT = "upgrade-lab-dependent"
PROVIDER = "upgrade-lab-provider"
COLD_PROVIDER = "upgrade-lab-cold-provider"
COLD_CONSUMER = "upgrade-lab-cold-consumer"
EXT_PROVIDER = "upgrade-lab-ext-provider"
EXT_ADDON = "upgrade-lab-ext-addon"

ALL_CLIENT_OFFICIAL = [CORE, DAEMON, GATEWAY, UI, CLI, INSTALLER, ACCOUNT, CONFIG, SKILL, PROBE]


def u01_hot_upgrade_and_browser_recovery(lab):
    lab.upgrade([PROBE], "b", expect_drained=True)
    lab.verify_version([CORE, DAEMON, GATEWAY], "a", expect_drained=False)

    lab.push(ALL_CLIENT_OFFICIAL, "c")
    lab.browser_click_restart_update(expected_version=lab.fixtures["versions"]["c"])
    terminal = lab.terminal()
    require(terminal["phase"] == "applied", f"browser-triggered upgrade did not settle applied: {terminal}")
    lab.verify_version(ALL_CLIENT_OFFICIAL, "c", expect_drained=True)


def u02_cold_start_and_open_idempotency(lab):
    lab.install("a")
    lab.wait_business_ready()
    lab.save_client_config(0, server_url="http://127.0.0.1:47831", business_url="http://localhost:47831")
    lab.cli("restart")
    env_after = lab.refresh_local_credential(0)
    require(env_after.get("ICODE_BUSINESS_URL") == "http://localhost:47831",
            f"startup-configuration gate did not apply pending businessUrl: {env_after}")
    lab.wait_business_ready()
    lab.save_client_config(0, server_url="http://127.0.0.1:47831", business_url="http://127.0.0.1:47831")
    lab.cli("restart")
    lab.enroll_account(0)
    lab.seed(0)
    lab.assert_baseline(0)

    lab.cli("stop")
    lab.push([CORE, DAEMON, GATEWAY, INSTALLER, PROBE], "b")
    lab.cli("start")
    terminal = lab.terminal()
    require(terminal["phase"] == "applied", f"cold-start upgrade did not apply pending target: {terminal}")
    lab.verify_version([CORE, DAEMON, GATEWAY, INSTALLER, PROBE], "b", expect_drained=True)

    before_instance = lab.read(ROOT + "/state/core-instance.json")
    lab.push([CORE, PROBE], "c")
    lab.prepared()
    lab.cli("open")
    opened = lab.read("/tmp/lab-opened-urls.log", binary=True)
    require("http://127.0.0.1:46833" in opened, f"open command did not launch workbench URL: {opened}")
    after_instance = lab.read(ROOT + "/state/core-instance.json")
    require(after_instance["instanceId"] == before_instance["instanceId"] and after_instance["pid"] == before_instance["pid"],
            f"running `open` unexpectedly restarted Core: {before_instance} -> {after_instance}")
    require(lab.current().get("phase") == "prepared", "running `open` consumed prepared update without user confirmation")


def u03_offline_multihop_direct_upgrade(lab):
    lab.cli("stop")
    before_execs = [row for row in lab.executions() if row["action"] == "apply"]
    for hop in ["b", "c", "d"]:
        lab.push([CORE, DAEMON, GATEWAY, INSTALLER, PROBE], hop)
    lab.cli("start")
    terminal = lab.terminal()
    require(terminal["phase"] == "applied", f"multi-hop direct upgrade failed: {terminal}")
    after_execs = [row for row in lab.executions() if row["action"] == "apply"]
    require(len(after_execs) - len(before_execs) == 1,
            f"offline multi-hop upgrade executed apply {len(after_execs) - len(before_execs)} times instead of 1: {after_execs}")
    lab.verify_version([CORE, DAEMON, GATEWAY, INSTALLER, PROBE], "d", expect_drained=True)


def u04_server_data_preserving_upgrade(lab):
    node_id = lab.seeded_accounts[0]["nodeId"]
    require(lab.local("/api/bundles/" + PROBE + "/call", {"op": "flush"})["status"] == 200, "initial flush failed")
    before_rows = {row["id"] for row in lab.server_rows(node_id)}
    require(f"seed-{node_id}" in before_rows, f"missing baseline PG row before server upgrade: {before_rows}")

    lab.deploy_server([(PROVIDER, lab.fixtures["versions"]["c"])])
    svc_c = lab.local("/api/bundles/" + PROBE + "/call", {"op": "service", "value": 204})
    require(svc_c["status"] == 200 and svc_c["body"]["result"]["value"] == 204, f"client->server call after c upgrade failed: {svc_c}")
    require(lab.local("/api/bundles/" + PROBE + "/call", {
        "op": "enqueue",
        "holdAutoFlush": False,
        "item": {"id": f"post-c-{node_id}", "clientId": node_id, "payload": {"writtenOn": "c"}},
    })["status"] == 200, "post-c enqueue failed")
    require(lab.local("/api/bundles/" + PROBE + "/call", {"op": "flush"})["status"] == 200, "post-c flush failed")

    lab.deploy_server([(PROVIDER, lab.fixtures["versions"]["a"])])
    rolled_rows = {row["id"] for row in lab.server_rows(node_id)}
    require({f"seed-{node_id}", f"post-c-{node_id}"}.issubset(rolled_rows),
            f"server rollback lost pre/post-upgrade PG rows: {rolled_rows}")
    require(lab.local("/api/bundles/" + PROBE + "/call", {
        "op": "enqueue",
        "holdAutoFlush": False,
        "item": {"id": f"after-rollback-{node_id}", "clientId": node_id, "payload": {"writtenOn": "a-rollback"}},
    })["status"] == 200, "after-rollback enqueue failed")
    require(lab.local("/api/bundles/" + PROBE + "/call", {"op": "flush"})["status"] == 200, "after-rollback flush failed")

    lab.deploy_server([(PROVIDER, lab.fixtures["versions"]["c"])])
    final_rows = {row["id"] for row in lab.server_rows(node_id)}
    require({f"seed-{node_id}", f"post-c-{node_id}", f"after-rollback-{node_id}"}.issubset(final_rows),
            f"re-upgrade lost PG rows: {final_rows}")
    lab.assert_coupled_seeds(0, expect_drained=False, re_stage_drain=False)


def u05_server_first_mixed_version_compat(lab):
    node_id = lab.seeded_accounts[0]["nodeId"]
    lab.deploy_server([(PROVIDER, lab.fixtures["versions"]["d"])])

    basic = lab.local("/api/bundles/" + PROBE + "/call", {"op": "service", "value": 505})
    require(basic["status"] == 200 and basic["body"]["result"]["value"] == 505 and basic["body"]["result"]["api"] == 2,
            f"old client basic service call failed against upgraded server d: {basic}")
    flushed = lab.local("/api/bundles/" + PROBE + "/call", {"op": "flush"})
    require(flushed["status"] == 200 and flushed["body"]["result"]["remaining"] == 0, f"old client queue flush to server d failed: {flushed}")

    mismatch = lab.local("/api/bundles/" + PROBE + "/call", {"op": "v2-strict", "value": 99})
    require(mismatch["status"] >= 400 and "upgrade-lab-version-mismatch-requires-client-upgrade" in json.dumps(mismatch["body"]),
            f"old client v2-strict call did not fail with explicit version mismatch: {mismatch}")
    lab.enqueue_pending_report(0, hold=True)

    lab.upgrade([CORE, PROBE], "d", expect_drained=True)
    matched = lab.local("/api/bundles/" + PROBE + "/call", {"op": "v2-strict", "value": 99})
    require(matched["status"] == 200 and matched["body"]["result"]["api"] == 2,
            f"upgraded client d failed v2-strict call against server d: {matched}")
    require(f"seed-{node_id}" in {r["id"] for r in lab.server_rows(node_id)}, "PG rows corrupted during mixed-version run")


def u06_withdraw_supersede_and_rollback(lab):
    denied, _ = lab.preview([DEPENDENT], "b")
    if denied["status"] == 200:
        started = lab.api("/api/deployments/client-update", {"id": denied["body"]["id"], "start": True})
        require(any(d["status"] == "rejected" for d in started["body"].get("devices", [])),
                f"unsatisfied Service dependency was not rejected: {started}")
    else:
        require(PROVIDER in json.dumps(denied["body"]), f"unexpected preview rejection reason: {denied}")

    lab.push([CORE, PROBE], "b")
    withdrawn_target = lab.prepared()["target"]["id"]
    require(lab.manage("/withdraw-fixture", {"componentId": CORE, "version": lab.fixtures["versions"]["b"]})["status"] == 200,
            "failed to withdraw b")
    res = lab.local("/api/updates/restart", {"targetId": withdrawn_target})
    require(res["status"] in [202, 409], f"unexpected withdraw restart status: {res}")
    settled = lab.wait(lambda: lab.current() if lab.current().get("phase") in ["cancelled", "failed"] else None,
                       "withdrawn prepared target blocked before apply", 45)
    require(settled["phase"] in ["cancelled", "failed"], f"withdrawn target unexpectedly applied: {settled}")
    lab.verify_version([CORE, PROBE], "a", expect_drained=False)

    lab.push([CORE, PROBE], "c")
    lab.prepared()
    before_execs = [r for r in lab.executions() if r["action"] == "apply"]
    lab.push([CORE, PROBE], "d")
    lab.restart_update()
    require(lab.terminal()["phase"] == "applied", "superseded target d did not apply")
    after_execs = [r for r in lab.executions() if r["action"] == "apply"]
    require(len(after_execs) - len(before_execs) == 1, "superseded target c ran apply before d")
    lab.verify_version([CORE, PROBE], "d", expect_drained=True)

    lab.upgrade([CORE, PROBE], "c", expect_drained=True)


def u07_fleet_wave_and_dual_uid_isolation(lab):
    lab.upgrade([CORE, PROBE], "b", index=0, expect_drained=True)
    for untouched in [1, 2]:
        require(lab.current(untouched) == {}, f"untargeted device {untouched} received update intent: {lab.current(untouched)}")
        lab.verify_version([CORE, PROBE], "a", index=untouched, expect_drained=False)

    lab.push([CORE, PROBE], "b", indices=[1, 2])
    lab.prepared(1)
    lab.prepared(2)
    lab.restart_update(1)
    require(lab.terminal(1)["phase"] == "applied", "wave-2 device 1 failed to apply")
    lab.verify_version([CORE, PROBE], "b", index=1, expect_drained=True)
    require(lab.current(2).get("phase") == "prepared", "deferred device 2 lost prepared state")
    lab.verify_version([CORE, PROBE], "a", index=2, expect_drained=False)
    lab.restart_update(2)
    require(lab.terminal(2)["phase"] == "applied", "deferred device 2 failed to apply on confirmation")
    lab.verify_version([CORE, PROBE], "b", index=2, expect_drained=True)

    host = lab.clients[0]["name"]

    def user_cmd(user, extra_env, script, check=True):
        env_args = [f"HOME=/home/{user}", f"USER={user}", f"LOGNAME={user}", *extra_env]
        return lab.docker("exec", "--user", user, host, "env", *env_args, "sh", "-ec", script, timeout=180, check=check)

    require(lab.manage("/bootstrap", {"name": "a"})["status"] == 200, "select bootstrap a for multiuser")
    u1_ports = ["ICODE_CORE_PORT=46931", "ICODE_DAEMON_PORT=46932", "ICODE_UI_PORT=46933"]
    u2_ports = ["ICODE_CORE_PORT=47031", "ICODE_DAEMON_PORT=47032", "ICODE_UI_PORT=47033"]
    require(user_cmd("teamsuser1", [], "id -u").stdout.strip() == "1101", "expected first ordinary UID")
    require(user_cmd("teamsuser2", [], "id -u").stdout.strip() == "1102", "expected second ordinary UID")
    user_cmd("teamsuser1", u1_ports, "sh /input/a/app/dist/deploy/install.sh --root /home/teamsuser1/.icode-teams-u1 --profile test --instance u1 --server http://127.0.0.1:47831 --service-manager node")
    user_cmd("teamsuser2", u2_ports, "sh /input/a/app/dist/deploy/install.sh --root /home/teamsuser2/.icode-teams-u2 --profile test --instance u2 --server http://127.0.0.1:47831 --service-manager node")

    def socket(user, uid, install_root):
        path = f"{install_root}/installation/supervisor/control.sock"
        return user_cmd(user, [], f'test -S "{path}" && for legacy in /tmp/icode-teams-{uid}-*/control.sock; do if test -S "$legacy"; then exit 1; fi; done && printf "%s" "{path}"').stdout

    u1_socket, u2_socket = socket("teamsuser1", 1101, "/home/teamsuser1/.icode-teams-u1"), socket("teamsuser2", 1102, "/home/teamsuser2/.icode-teams-u2")
    require(u1_socket != u2_socket, "both bound installations use the same supervisor socket")
    connect = 'node -e \'const socket=require("net").createConnection(process.env.TEST_SOCKET); socket.on("connect",()=>{console.log("connected");socket.end()}).on("error",e=>console.log(e.code))\''
    require(user_cmd("teamsuser1", [f"TEST_SOCKET={u2_socket}"], connect).stdout.strip() == "EACCES",
            "teamsuser1 could access teamsuser2's control socket")
    require(user_cmd("teamsuser2", [f"TEST_SOCKET={u1_socket}"], connect).stdout.strip() == "EACCES",
            "teamsuser2 could access teamsuser1's control socket")

    denied_read = user_cmd("teamsuser1", [], "cat /home/teamsuser2/.icode-teams-u2/state/client.env", check=False)
    require(denied_read.returncode != 0, "teamsuser1 unexpectedly read teamsuser2 private state/client.env")

    u2_before = json.loads(user_cmd("teamsuser2", [], "cat /home/teamsuser2/.icode-teams-u2/state/core-instance.json").stdout)
    require(lab.manage("/bootstrap", {"name": "b"})["status"] == 200, "select bootstrap b for u1 upgrade")
    user_cmd("teamsuser1", u1_ports, "sh /input/b/app/dist/deploy/install.sh --root /home/teamsuser1/.icode-teams-u1 --profile test --instance u1 --server http://127.0.0.1:47831 --service-manager node")
    u1_health = json.loads(lab.node(host, "const r=await fetch('http://127.0.0.1:46933/health');console.log(await r.text());").stdout)
    u2_health = json.loads(lab.node(host, "const r=await fetch('http://127.0.0.1:47033/health');console.log(await r.text());").stdout)
    u2_after = json.loads(user_cmd("teamsuser2", [], "cat /home/teamsuser2/.icode-teams-u2/state/core-instance.json").stdout)
    require(u1_health["version"] == lab.fixtures["versions"]["b"], f"u1 did not upgrade to b: {u1_health}")
    require(u2_health["version"] == lab.fixtures["versions"]["a"] and u2_after["pid"] == u2_before["pid"],
            f"upgrading u1 disturbed u2 version or PID: {u2_health} / {u2_before} -> {u2_after}")

    user_cmd("teamsuser1", [], "sh /input/b/app/dist/deploy/uninstall.sh --root /home/teamsuser1/.icode-teams-u1 --profile test --instance u1 --purge")
    u2_still = json.loads(lab.node(host, "const r=await fetch('http://127.0.0.1:47033/health');console.log(await r.text());").stdout)
    require(u2_still["status"] == "healthy" and u2_still["version"] == lab.fixtures["versions"]["a"], f"uninstalling u1 broke u2: {u2_still}")
    lab.verify_version([CORE, PROBE], "b", index=0, expect_drained=False)


def u08_download_fault_and_resume(lab):
    core_b_digest = lab.release(CORE, "b")["sha256"]
    trunc = lab.fault(core_b_digest, "truncate", times=1)
    lab.push([CORE, PROBE], "b")
    lab.fault_hit(trunc)
    lab.assert_business_healthy()
    lab.release_fault(trunc)
    lab.prepared()
    ranged = [
        e for e in lab.proxy_events()
        if e.get("event") == "proxy.request" and core_b_digest in e.get("path", "") and e.get("range") and e["range"] != "bytes=0-"
    ]
    require(len(ranged) >= 1, f"truncated artifact did not resume with a nonzero Range header: {lab.proxy_events()[-10:]}")
    lab.restart_update()
    require(lab.terminal()["phase"] == "applied", "resumed download did not apply cleanly")
    lab.verify_version([CORE, PROBE], "b", expect_drained=True)

    host = lab.clients[0]["name"]
    cache = ROOT + "/state/update-downloads"
    original_cache = ROOT + "/original-downloads"
    quota_cache = ROOT + "/quota-cache"
    lab.client_exec(host, "mv", cache, original_cache)
    try:
        lab.client_exec(host, "mv", quota_cache, cache)
        try:
            lab.push([CORE, PROBE], "c")
            failed = lab.wait(lambda: lab.current() if lab.current().get("phase") == "failed" else None,
                              "disk-full download failure recorded", 45)
            require("ENOSPC" in failed.get("error", "") or "space" in failed.get("error", "").lower(),
                    f"disk-full error was not surfaced explicitly: {failed}")
            lab.verify_version([CORE, PROBE], "b", expect_drained=False)
        finally:
            lab.client_exec(host, "mv", cache, quota_cache)
    finally:
        lab.client_exec(host, "mv", original_cache, cache)
    lab.upgrade([CORE, PROBE], "d", expect_drained=True)


def wait_account_service(lab):
    def account_service_restored():
        status = lab.local(f"/api/bundles/{ACCOUNT}/call", {"action": "status"})
        if status["status"] == 503 and status["body"].get("error", "").startswith("account-access requires running service account-access-server@"):
            return False
        require(status["status"] == 200, f"account service failed after recovery: {status}")
        return status

    return lab.wait(account_service_restored, "account service dependency refreshed after recovery", 35)


def u09_mid_switch_crash_and_offline_boot_recovery(lab):
    lab.push([CORE, PROBE], "stalled")
    lab.restart_update()
    lab.wait(lambda: lab.exists(ROOT + "/state/lab-candidate-started"), "candidate started mid-switch barrier")
    offline = lab.fault("*", "status", scope="control", status=503, times=10000)
    try:
        lab.docker("kill", lab.clients[0]["name"])
        lab.docker("start", lab.clients[0]["name"])
        lab.wait_relays(lab.clients[0]["name"])
        lab.cli("start")
        settled = lab.terminal()
        require(settled["phase"] == "rolled-back", f"offline reboot recovery did not roll back unfinished switch: {settled}")
        lab.fault_hit(offline)
        lab.verify_version([CORE, PROBE], "a", business=False)
        require(lab.refresh_local_credential().get("ICODE_NODE_ID") == lab.seeded_accounts[0]["nodeId"],
                "the offline rollback changed the bound device identity")
    finally:
        lab.release_fault(offline)
    wait_account_service(lab)
    lab.verify_version([CORE, PROBE], "a", expect_drained=False, check_pg=True)
    lab.assert_business_healthy()

    request = lab.push([CORE, PROBE], "b")["id"]
    target = lab.prepared()["target"]["id"]
    drop_ack = lab.fault("/api/node/heartbeat", "drop-response", report={"targetId": target, "phase": "applied"})

    def control_device():
        response = lab.api("/api/deployments/client-update", {"id": request, "start": False})
        require(response["status"] == 200, "Control could not read the authorized update")
        return next((device for device in response["body"]["devices"] if device.get("targetId") == target
                     and device.get("nodeId") == lab.clients[0]["nodeId"]), {})

    def local_receipt():
        return lab.read(ROOT + "/state/client-update.json").get("current", {})

    try:
        lab.restart_update()
        require(lab.terminal()["phase"] == "applied", "upgrade b did not settle locally")
        lab.wait(lambda: any(e.get("event") == "fault.response-dropped" and e.get("id") == drop_ack for e in lab.manage("/events")["body"]),
                 "applied receipt response dropped", 30)
        received = control_device()
        require(received.get("status") == "applied" and received.get("appliedAt"), "Control did not commit the receipt before dropping its response")
        before = lab.executions(target)
        require(sum(r["action"] == "apply" for r in before) == 1, f"expected single apply execution: {before}")
        pending = lab.read(ROOT + "/state/client-update.json")["reports"]
        require(any(report["targetId"] == target and report["phase"] == "applied" for report in pending),
                "lost acknowledgement did not leave an applied report pending")
        lab.restart_daemon()
        require(local_receipt().get("resultDisposition") is None, "Daemon received an acknowledgement before release")
    finally:
        lab.release_fault(drop_ack)
    lab.wait(lambda: local_receipt().get("resultDisposition") == "accepted",
             "restarted Daemon persisted the replay acknowledgement", 35)
    require(control_device().get("appliedAt") == received["appliedAt"], "Control did not keep the original apply timestamp after replay")
    lab.assert_not_reexecuted(target, before)
    lab.verify_version([CORE, PROBE], "b", expect_drained=True)


def u10_framework_failure_auto_rollback_no_loop(lab):
    lab.deploy_server([(PROVIDER, lab.fixtures["versions"]["c"])])
    lab.push([CORE, DAEMON, GATEWAY, PROBE], "bad")
    bad_target = lab.restart_update()
    settled = lab.terminal()
    require(settled["phase"] == "rolled-back", f"broken framework candidate did not auto-rollback: {settled}")
    lab.verify_version([CORE, DAEMON, GATEWAY, PROBE], "a", expect_drained=True)

    before = lab.executions(bad_target)
    require(sum(r["action"] == "apply" for r in before) == 1, f"unexpected apply count on rollback: {before}")
    lab.restart_daemon()
    time.sleep(1.5)
    lab.assert_not_reexecuted(bad_target, before)

    for cid in [CORE, DAEMON, GATEWAY]:
        require(lab.manage("/withdraw-fixture", {"componentId": cid, "version": lab.fixtures["versions"]["bad"]})["status"] == 200,
                f"withdraw {cid}@bad failed")
    lab.upgrade([CORE, DAEMON, GATEWAY, PROBE], "c", expect_drained=True)


def u11_single_plugin_or_service_fault_keeps_upgrade(lab):
    lab.push([PROBE], "badPlugin")
    lab.restart_update()
    require(lab.terminal()["phase"] == "applied", "badPlugin activation did not complete")
    lab.wait_business_ready()
    broken_call = lab.local("/api/bundles/" + PROBE + "/call", {"value": 1})
    require(broken_call["status"] >= 400, f"badPlugin unexpectedly succeeded: {broken_call}")
    lab.assert_updater_available()
    acct = lab.local("/api/bundles/" + ACCOUNT + "/call", {"action": "status"})
    require(acct["status"] == 200 and acct["body"]["result"]["account"]["username"] == lab.seeded_accounts[0]["username"],
            f"single broken plugin broke account-access: {acct}")

    lab.node(lab.clients[0]["name"], "await (await import('node:fs/promises')).writeFile('/opt/teams/state/plugins/upgrade-lab-probe/data/records.json','{corrupt-json');")
    lab.push([PROBE], "d")
    lab.prepared()
    require(lab.manage("/service-state", {"action": "pause"})["status"] == 200, "failed to pause BusinessHost")
    try:
        lab.restart_update(daemon=True)
        require(lab.terminal()["phase"] == "applied", "upgrade channel blocked while BusinessHost was paused")
        lab.verify_version([PROBE], "d", business=False)
    finally:
        require(lab.manage("/service-state", {"action": "resume"})["status"] == 200, "failed to resume BusinessHost")

    require(lab.local("/api/bundles/" + PROBE + "/call", {"op": "seed", "data": lab.expected_data})["status"] == 200, "re-seed after repair failed")
    lab.verify_version([PROBE], "d", business=True, expect_drained=True)


def u12_install_sh_cover_legacy_and_repair_required(lab):
    lab.install("legacy")
    lab.enroll_fixture(0)
    lab.seed(0, legacy=True)
    legacy_node = lab.clients[0]["nodeId"]
    legacy_host = lab.clients[0]["name"]
    old_binding = lab.read(ROOT + "/state/client-management.json")
    unit_path = old_binding["serviceDirectory"]
    units = ["icode-teams-test-daemon.service", "icode-teams-test-gateway.service"]
    old_units = [lab.read(f"{unit_path}/{name}", binary=True) for name in units]
    require(lab.manage("/real-bootstrap", {"enabled": True})["status"] == 200, "enable real bootstrap failed")

    declined = lab.install("a", check=False)
    require(declined.returncode != 0 and "service manager" in declined.stderr, "implicit change of manager was not rejected")
    failed = lab.install("bad", check=False, migrate=True)
    require(failed.returncode != 0, "broken migration unexpectedly succeeded")
    records = json.loads(lab.node(legacy_host, """const fs=await import('node:fs/promises');
const folder='/opt/teams/installation/transactions';
const records=await Promise.all((await fs.readdir(folder)).filter(id=>/^[a-f0-9]{64}$/.test(id))
  .map(async id=>JSON.parse(await fs.readFile(folder+'/'+id+'/record.json','utf8'))));
console.log(JSON.stringify(records.filter(record=>record.bootstrap?.migrateServiceManager)
  .map(record=>({version:record.bootstrap.plan.version,phase:record.phase,error:record.error}))));""").stdout)
    require(len(records) == 1 and records[0]["version"] == lab.fixtures["versions"]["bad"]
            and records[0]["phase"] == "rolled-back"
            and ("readiness" in records[0].get("error", "") or "did not become healthy" in records[0].get("error", "")),
            f"candidate did not reach readiness and restore the historical systemd install: {records}")
    require(lab.read(ROOT + "/state/client-management.json") == old_binding, "migration rollback changed native binding")
    require([lab.read(f"{unit_path}/{name}", binary=True) for name in units] == old_units, "migration rollback changed systemd unit definitions")
    lab.legacy_services("is-active")
    lab.legacy_services("is-enabled")
    lingering = lab.client_exec(legacy_host, "sh", "-c", f'for socket in "{ROOT}/installation/supervisor/control.sock" /tmp/icode-teams-1001-*/control.sock; do if test -S "$socket"; then exit 1; fi; done', check=False)
    require(lingering.returncode == 0, "candidate supervisor remained after legacy services were restored")
    lab.verify_version([CORE, PROBE], "legacy", business=True, expect_drained=False, check_pg=False)

    lab.install("a", migrate=True)
    require(lab.read(ROOT + "/state/client-management.json")["serviceManager"] == "node", "explicit migration did not publish the Node binding")
    for unit in units:
        active = lab.client_exec(legacy_host, "systemctl", "--user", "is-active", unit, check=False)
        enabled = lab.client_exec(legacy_host, "systemctl", "--user", "is-enabled", unit, check=False)
        require(active.returncode != 0 and enabled.returncode != 0, f"legacy service is active or enabled after migration: {unit}")
    require(lab.refresh_local_credential(0).get("ICODE_NODE_ID") == legacy_node, "cover upgrade over legacy lost nodeId")
    lab.verify_version([CORE, PROBE], "a", business=True, expect_drained=False, check_pg=False)

    require(lab.manage("/real-bootstrap", {"enabled": False})["status"] == 200, "disable real bootstrap failed")
    index = 1
    lab.install("a", index=index)
    lab.enroll_account(index)
    lab.seed(index)
    lab.assert_baseline(index)

    baseline_core = next(r for r in lab.read(ROOT + "/state/platform-components.json", index)["components"] if r["componentId"] == CORE)
    lab.push([CORE], "stalled", indices=[index])
    lab.restart_update(index)
    lab.wait(lambda: lab.exists(ROOT + "/state/lab-candidate-started", index), "candidate paused before readiness")
    host = lab.clients[index]["name"]
    lab.docker("exec", host, "rm", f"{ROOT}/state/platform-artifacts/client-core/{baseline_core['sha256']}/core/index.js")
    tx_id = lab.current(index)["target"]["id"]
    tx_dir = f"{ROOT}/installation/transactions/{tx_id}"
    if lab.exists(f"{tx_dir}/previous/platform-artifacts/client-core/{baseline_core['sha256']}/core/index.js", index):
        lab.docker("exec", host, "rm", f"{tx_dir}/previous/platform-artifacts/client-core/{baseline_core['sha256']}/core/index.js")
    stalled_pid = lab.docker("exec", host, "cat", ROOT + "/state/lab-candidate-started").stdout.strip()
    lab.docker("exec", host, "kill", "-KILL", stalled_pid)
    lab.wait(lambda: lab.read(f"{tx_dir}/record.json", index).get("phase") == "repair-required",
             "damaged rollback baseline enters repair-required", 280)
    lab.cli("stop", index=index)

    require(lab.manage("/real-bootstrap", {"enabled": True})["status"] == 200, "re-enable real bootstrap failed")
    lab.install("d", index=index)
    lab.verify_version([CORE, DAEMON, GATEWAY, INSTALLER, ACCOUNT, CONFIG, SKILL, PROBE], "d", index=index, expect_drained=True)


def u13_local_plugin_upgrade_and_hostapi_guard(lab):
    local_id = "local-lab-addon"
    installed = lab.install_local_plugin(local_id, "1.0.0", host_api="6", index=0)
    require(installed.returncode == 0, f"local plugin install failed: {installed.stderr or installed.stdout}")
    lab.wait(
        lambda: lab.local(f"/api/bundles/{local_id}/call", {"probe": "before"})["status"] == 200,
        "local plugin callable before official upgrade",
        30,
    )
    before_call = lab.local(f"/api/bundles/{local_id}/call", {"probe": "before"})
    require(
        before_call["status"] == 200 and before_call["body"].get("result", {}).get("localAddon") is True,
        f"local plugin call failed before upgrade: {before_call}",
    )

    node_id = lab.clients[0]["nodeId"]
    lab.wait(
        lambda: any(
            c.get("id") == local_id
            for n in lab.api("/api/nodes")["body"]
            if n.get("id") == node_id
            for c in (n.get("components") or [])
        ),
        "Control observed local plugin in node heartbeat",
        30,
    )

    preview, _ = lab.preview(ALL_CLIENT_OFFICIAL, "b", indices=[0], product_release=True)
    require(preview["status"] == 200, f"official upgrade preview rejected device with local plugin: {preview}")
    preview_device = next((d for d in preview["body"].get("devices", []) if d.get("nodeId") == node_id), None)
    require(preview_device is not None, f"preview omitted target device {node_id}: {preview}")
    require(
        preview_device.get("status") not in ("rejected", "already-target"),
        f"official upgrade with local plugin unexpectedly skipped/rejected: {preview_device}",
    )
    preview_releases = preview["body"].get("releases") or []
    preview_release_ids = [r.get("componentId") for r in preview_releases]
    require(
        len(preview_releases) > 0 and CORE in preview_release_ids and PROBE in preview_release_ids,
        f"official upgrade preview produced empty-shell releases={preview_releases} for device with local plugin (device={preview_device})",
    )

    authorized = lab.push(ALL_CLIENT_OFFICIAL, "b", indices=[0], product_release=True)
    auth_device = next((d for d in authorized.get("devices", []) if d.get("nodeId") == node_id), None)
    auth_releases = authorized.get("releases") or []
    require(
        auth_device and auth_device.get("targetId") and len(auth_releases) > 0,
        f"authorized client update emitted empty-shell releases={auth_releases} for device with local plugin: {auth_device}",
    )

    prepared_state = lab.prepared(0)
    received_target = prepared_state.get("target") or {}
    received_releases = received_target.get("releases") or []
    require(
        len(received_releases) > 0 and any(r.get("componentId") == CORE for r in received_releases),
        f"client received empty-shell releases:[] target: {received_target}",
    )

    lab.restart_update(0)
    terminal = lab.terminal(0)
    require(terminal["phase"] == "applied", f"official upgrade with local plugin did not settle applied: {terminal}")
    lab.verify_version(ALL_CLIENT_OFFICIAL, "b", index=0, expect_drained=True)

    inventory = lab.read(ROOT + "/state/native-inventory.json", 0)
    inventory_items = inventory if isinstance(inventory, list) else (inventory.get("plugins") or inventory.get("bundles") or [])
    local_entry = next((item for item in inventory_items if item.get("id") == local_id or item.get("componentId") == local_id or (item.get("current") or {}).get("manifest", {}).get("id") == local_id), None)
    require(local_entry is not None and local_entry.get("local"), f"local plugin provenance lost after official upgrade: {inventory}")
    after_call = lab.local(f"/api/bundles/{local_id}/call", {"probe": "after"})
    require(
        after_call["status"] == 200 and after_call["body"].get("result", {}).get("localAddon") is True,
        f"local plugin stopped working after official upgrade: {after_call}",
    )

    incompat_preview, _ = lab.preview(["upgrade-lab-incompat-hostapi"], "b", indices=[0])
    if incompat_preview["status"] == 200:
        incompat_dev = next((d for d in incompat_preview["body"].get("devices", []) if d.get("nodeId") == node_id), {})
        require(
            incompat_dev.get("status") == "rejected" and "host" in str(incompat_dev.get("error", "")).lower(),
            f"incompatible hostApi plugin was not explicitly rejected in preview: {incompat_preview}",
        )
    else:
        require(
            incompat_preview["status"] in (409, 422),
            f"incompatible hostApi plugin preview returned unexpected status {incompat_preview['status']}: {incompat_preview}",
        )

    bad_local = lab.install_local_plugin("local-lab-incompat", "1.0.0", host_api="7", index=0, check=False)
    require(bad_local.returncode != 0, "local plugin with incompatible hostApi=7 unexpectedly installed")


def u14_terminal_failure_no_loop_self_retry_and_withdrawn_409(lab):
    lab.deploy_server([(PROVIDER, lab.fixtures["versions"]["c"])])

    lab.touch(ROOT + "/state/lab-fail-once", 0)
    lab.push([CORE, DAEMON, GATEWAY, PROBE], "b", indices=[0])
    failed_target = lab.restart_update(0)
    settled = lab.terminal(0)
    require(settled["phase"] == "rolled-back", f"transient failure did not settle into terminal rolled-back: {settled}")
    lab.verify_version([CORE, DAEMON, GATEWAY, PROBE], "a", index=0, expect_drained=True)

    before_execs = lab.executions(failed_target, 0)
    require(sum(r["action"] == "apply" for r in before_execs) == 1, f"unexpected apply count on first rollback: {before_execs}")
    lab.restart_daemon(0)
    time.sleep(2.0)
    lab.assert_not_reexecuted(failed_target, before_execs, 0)

    retry_cli = lab.cli("update-retry", "--target-id", failed_target, index=0, check=False)
    retry_triggered = retry_cli.returncode == 0
    retry_detail = f"cli rc={retry_cli.returncode} stderr={retry_cli.stderr!r} stdout={retry_cli.stdout!r}"
    if not retry_triggered:
        for endpoint, use_daemon in [("/api/updates/retry", False), ("/api/recovery/client-update/retry", True)]:
            resp = lab.local(endpoint, {"targetId": failed_target}, 0, daemon=use_daemon)
            retry_detail += f"; {endpoint} -> {resp['status']} {resp['body']}"
            if resp["status"] in (200, 202):
                retry_triggered = True
                break
    require(retry_triggered, f"client UI/CLI self-service retry failed after terminal rolled-back: {retry_detail}")

    def retry_progressed():
        cur = lab.current(0)
        if not cur:
            return None
        phase = cur.get("phase")
        tid = cur.get("target", {}).get("id")
        if tid != failed_target and phase in ("prepared", "applied", "rolled-back", "failed"):
            return cur
        if tid == failed_target and phase in ("prepared", "applied"):
            return cur
        return None

    progressed = lab.wait(retry_progressed, "self-service retry target prepared or applied", 60)
    lab.clients[0]["expected_target"] = progressed["target"]["id"]
    if progressed.get("phase") == "prepared":
        lab.restart_update(0)
        retried_terminal = lab.terminal(0)
    else:
        retried_terminal = progressed
    require(retried_terminal["phase"] == "applied", f"self-service retry did not complete upgrade to b: {retried_terminal}")
    lab.verify_version([CORE, DAEMON, GATEWAY, PROBE], "b", index=0, expect_drained=True)

    lab.push([CORE, DAEMON, GATEWAY, PROBE], "bad", indices=[0])
    bad_target = lab.restart_update(0)
    bad_settled = lab.terminal(0)
    require(bad_settled["phase"] == "rolled-back", f"bad candidate did not settle into rolled-back: {bad_settled}")
    before_withdraw_execs = lab.executions(bad_target, 0)

    for cid in [CORE, DAEMON, GATEWAY]:
        require(
            lab.manage("/withdraw-fixture", {"componentId": cid, "version": lab.fixtures["versions"]["bad"]})["status"] == 200,
            f"withdraw {cid}@bad failed",
        )

    withdrawn_statuses = []
    for endpoint, use_daemon in [("/api/updates/retry", False), ("/api/recovery/client-update/retry", True)]:
        resp = lab.local(endpoint, {"targetId": bad_target}, 0, daemon=use_daemon)
        withdrawn_statuses.append((endpoint, resp["status"], resp["body"]))
    require(
        any(status == 409 for _, status, _ in withdrawn_statuses),
        f"retrying withdrawn version did not explicitly return HTTP 409: {withdrawn_statuses}",
    )
    time.sleep(1.5)
    lab.assert_not_reexecuted(bad_target, before_withdraw_execs, 0)


def u15_installed_only_delivers_new_default_plugin(lab):
    disabled_plugin = "upgrade-lab-disabled"
    node0 = lab.clients[0]["nodeId"]
    node1 = lab.clients[1]["nodeId"]

    lab.cli("stop", index=0)
    lab.node(
        lab.clients[0]["name"],
        """
const fs = await import('node:fs/promises');
const invPath = '/opt/teams/state/native-inventory.json';
const rows = JSON.parse(await fs.readFile(invPath, 'utf8'));
const filtered = rows.filter(row => (row.current?.manifest?.id ?? row.id) !== 'client-configuration');
await fs.writeFile(invPath + '.u15', JSON.stringify(filtered, null, 2), { mode: 0o600, flush: true });
await fs.rename(invPath + '.u15', invPath);
await fs.rm('/opt/teams/state/plugins/client-configuration', { recursive: true, force: true });
""",
    )
    lab.cli("start", index=0)
    lab.wait_business_ready(0)
    lab.wait(
        lambda: all(
            c.get("id") != CONFIG
            for n in lab.nodes()
            if n.get("id") == node0
            for c in (n.get("components") or [])
        ),
        "Control observed client 0 without client-configuration",
        30,
    )

    disabled_res = lab.local(f"/api/bundles/{CONFIG}/disable", {}, index=1)
    require(disabled_res["status"] == 200, f"failed to disable {CONFIG} on client 1: {disabled_res}")
    lab.node(
        lab.clients[1]["name"],
        "await (await import('node:fs/promises')).rm('/opt/teams/state/plugins/client-configuration/data/configuration.json', { force: true });",
    )
    lab.wait(
        lambda: any(
            c.get("id") == CONFIG and c.get("installation", {}).get("enabled") is False
            for n in lab.nodes()
            if n.get("id") == node1
            for c in (n.get("components") or [])
        ),
        "Control observed client 1 with client-configuration explicitly disabled",
        30,
    )

    for idx in (0, 1):
        inv = lab.read(ROOT + "/state/native-inventory.json", idx)
        inv_ids = {(row.get("current") or {}).get("manifest", {}).get("id") for row in inv}
        require(DEPENDENT not in inv_ids, f"non-default plugin {DEPENDENT} unexpectedly present on client {idx}: {inv_ids}")

    rollout_components = [*ALL_CLIENT_OFFICIAL, DEPENDENT, disabled_plugin]
    preview, _ = lab.preview(rollout_components, "b", indices=[0, 1])
    require(preview["status"] == 200, f"full rollout preview rejected: {preview}")
    for nid in (node0, node1):
        dev = next((d for d in preview["body"].get("devices", []) if d.get("nodeId") == nid), None)
        require(dev is not None and dev.get("status") != "rejected", f"full rollout preview rejected device {nid}: {dev}")

    lab.push(rollout_components, "b", indices=[0, 1])

    prep0 = lab.prepared(0)
    prep1 = lab.prepared(1)
    ids0 = {r.get("componentId") for r in (prep0.get("target") or {}).get("releases") or []}
    ids1 = {r.get("componentId") for r in (prep1.get("target") or {}).get("releases") or []}
    require(
        CONFIG in ids0 and DEPENDENT in ids0 and CORE in ids0 and PROBE in ids0,
        f"full rollout did not deliver never-installed published plugins ({CONFIG}, {DEPENDENT}) to client 0: {sorted(ids0)}",
    )
    require(
        disabled_plugin not in ids0,
        f"full rollout unexpectedly re-delivered explicitly disabled plugin to client 0: {sorted(ids0)}",
    )
    require(
        CORE in ids1 and PROBE in ids1 and DEPENDENT in ids1 and CONFIG not in ids1,
        f"full rollout unexpectedly re-delivered explicitly disabled plugin {CONFIG} to client 1: {sorted(ids1)}",
    )
    require(
        disabled_plugin not in ids1,
        f"full rollout unexpectedly re-delivered explicitly disabled plugin to client 1: {sorted(ids1)}",
    )

    lab.restart_update(0)
    lab.restart_update(1)
    term0 = lab.terminal(0)
    term1 = lab.terminal(1)
    require(term0["phase"] == "applied", f"client 0 full rollout did not settle applied: {term0}")
    require(term1["phase"] == "applied", f"client 1 full rollout did not settle applied: {term1}")

    lab.verify_version([*ALL_CLIENT_OFFICIAL, DEPENDENT], "b", index=0, business=False)
    lab.assert_business_healthy(0)
    cfg0 = lab.gateway_call(CONFIG, {"action": "read"}, 0)
    require(cfg0["status"] == 200 and "revision" in cfg0["body"].get("result", {}),
            f"newly delivered plugin {CONFIG} is not active on client 0: {cfg0}")
    inv0 = {row["current"]["manifest"]["id"]: row for row in lab.read(ROOT + "/state/native-inventory.json", 0) if "current" in row}
    require(inv0.get(CONFIG, {}).get("enabled") is True, f"{CONFIG} not enabled on client 0: {inv0.get(CONFIG)}")
    require(inv0.get(DEPENDENT, {}).get("enabled") is True, f"{DEPENDENT} not enabled on client 0: {inv0.get(DEPENDENT)}")
    require(inv0.get(disabled_plugin, {}).get("enabled") is False, f"{disabled_plugin} unexpectedly enabled on client 0")
    acct0 = lab.local(f"/api/bundles/{ACCOUNT}/call", {"action": "status"}, 0)
    require(acct0["status"] == 200 and acct0["body"]["result"]["account"]["username"] == lab.seeded_accounts[0]["username"],
            f"client 0 account login lost: {acct0}")

    lab.verify_version([c for c in [*ALL_CLIENT_OFFICIAL, DEPENDENT] if c != CONFIG], "b", index=1, business=False)
    lab.assert_business_healthy(1)
    inv1 = {row["current"]["manifest"]["id"]: row for row in lab.read(ROOT + "/state/native-inventory.json", 1) if "current" in row}
    require(
        CONFIG in inv1 and inv1[CONFIG]["enabled"] is False
        and inv1[CONFIG]["current"]["manifest"]["version"] == lab.fixtures["versions"]["a"],
        f"explicitly disabled plugin {CONFIG} was unexpectedly upgraded/enabled on client 1: {inv1.get(CONFIG)}",
    )
    cfg1 = lab.gateway_call(CONFIG, {"action": "read"}, 1)
    require(cfg1["status"] != 200, f"disabled plugin {CONFIG} unexpectedly answered on client 1: {cfg1}")
    require(inv1.get(DEPENDENT, {}).get("enabled") is True, f"{DEPENDENT} not enabled on client 1: {inv1.get(DEPENDENT)}")
    require(inv1.get(disabled_plugin, {}).get("enabled") is False, f"{disabled_plugin} unexpectedly enabled on client 1")
    acct1 = lab.local(f"/api/bundles/{ACCOUNT}/call", {"action": "status"}, 1)
    require(acct1["status"] == 200 and acct1["body"]["result"]["account"]["username"] == lab.seeded_accounts[1]["username"],
            f"client 1 account login lost: {acct1}")


def u16_genesis_schema_jump_and_cold_rollback(lab):
    node_id = lab.seeded_accounts[0]["nodeId"]
    require(lab.local("/api/bundles/" + PROBE + "/call", {"op": "flush"})["status"] == 200, "initial flush failed")
    before_rows = {row["id"] for row in lab.server_rows(node_id)}
    require(f"seed-{node_id}" in before_rows, f"missing baseline PG row before genesis jump: {before_rows}")

    lab.pg_exec("ALTER TABLE upgrade_lab_data.records DROP COLUMN IF EXISTS additive_note")
    dropped = lab.pg_exec(
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_schema = 'upgrade_lab_data' AND table_name = 'records' AND column_name = 'additive_note'"
    )
    require(dropped == "0", f"failed to establish genesis schema shape: additive_note count={dropped}")

    lab.deploy_server([(PROVIDER, lab.fixtures["versions"]["d"])])
    restored = lab.pg_exec(
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_schema = 'upgrade_lab_data' AND table_name = 'records' AND column_name = 'additive_note'"
    )
    require(restored == "1", f"genesis jump-upgrade did not restore additive_note column: {restored}")
    migrations = lab.pg_exec("SELECT version FROM upgrade_lab_data.schema_migrations ORDER BY version")
    require(migrations == "0001_initial_records", f"unexpected schema_migrations ledger after jump: {migrations}")
    after_jump_rows = {row["id"] for row in lab.server_rows(node_id)}
    require(f"seed-{node_id}" in after_jump_rows, f"genesis jump-upgrade lost existing PG rows: {after_jump_rows}")

    lab.deploy_server([
        (COLD_PROVIDER, lab.fixtures["versions"]["a"]),
        (COLD_CONSUMER, lab.fixtures["versions"]["a"]),
    ])
    baseline_cold = lab.manage("/service-call", {"componentId": COLD_PROVIDER, "input": {}})
    require(baseline_cold["status"] == 200 and baseline_cold["body"].get("body", {}).get("baseline") is True,
            f"cold baseline provider not healthy before fault injection: {baseline_cold}")

    lab.deploy_server([
        (COLD_PROVIDER, lab.fixtures["versions"]["b"]),
        (COLD_CONSUMER, lab.fixtures["versions"]["b"]),
    ], expect_rolled_back=True)

    recovered_cold = lab.manage("/service-call", {"componentId": COLD_PROVIDER, "input": {}})
    require(recovered_cold["status"] == 200 and recovered_cold["body"].get("body", {}).get("baseline") is True,
            f"cold rollback did not restore baseline cold provider after hung dispose: {recovered_cold}")
    recovered_rows = {row["id"] for row in lab.server_rows(node_id)}
    require(f"seed-{node_id}" in recovered_rows, f"cold rollback broke upgrade-lab-provider rows: {recovered_rows}")
    acct = wait_account_service(lab)
    require(acct["body"]["result"]["account"]["username"] == lab.seeded_accounts[0]["username"],
            "cold rollback changed the signed-in account")



def require_applied_first_hop(lab, index, target_id, timeout):
    require(re.fullmatch(r"[a-f0-9]{64}", target_id), "invalid first hop target")
    path = f"{ROOT}/installation/transactions/{target_id}/record.json"

    def first_hop():
        if not lab.exists(path, index):
            return None
        record = lab.read(path, index)
        require(record["target"]["id"] == target_id, "first hop transaction target mismatch")
        phase = record["phase"]
        require(phase not in ("rolled-back", "failed", "repair-required", "cancelled"),
                f"client {index} first hop ended in {phase}")
        return phase == "applied"

    lab.wait(first_hop, f"client {index} first hop applied: {target_id}", timeout)


def u17_capability_gated_dual_repo_two_hop_client_upgrade(lab):
    modern_node = lab.clients[0]["nodeId"]
    legacy_online_node = lab.clients[1]["nodeId"]
    legacy_offline_node = lab.clients[2]["nodeId"]
    expected_product_b = lab.fixtures["productIds"]["b-with-ext-provider"]
    expected_version_b = lab.fixtures["versions"]["b"]
    expected_provider_b = lab.release(EXT_PROVIDER, "b")["version"]

    def node_state(node_id):
        return next((n for n in lab.nodes() if n.get("id") == node_id), {})

    lab.push([EXT_PROVIDER, EXT_ADDON], "a", indices=[1])
    lab.restart_update(1)
    require(lab.terminal(1)["phase"] == "applied", "legacy-online failed baseline external addon install at version a")
    ext1_baseline = lab.local(f"/api/bundles/{EXT_ADDON}/call", {"who": "legacy-baseline"}, index=1)
    require(
        ext1_baseline["status"] == 200
        and ext1_baseline["body"].get("result", {}).get("version") == lab.fixtures["versions"]["a"],
        f"legacy-online baseline external addon not callable at version a: {ext1_baseline}",
    )
    lab.wait(
        lambda: any(
            c.get("id") == EXT_ADDON and (c.get("installation") or {}).get("enabled") is True
            for c in (node_state(legacy_online_node).get("components") or [])
        ) and any(
            c.get("id") == EXT_PROVIDER and (c.get("installation") or {}).get("enabled") is True
            for c in (node_state(legacy_online_node).get("components") or [])
        ),
        "Control observed legacy-online baseline external provider and addon",
        30,
    )

    legacy_ips = [lab.source_ips[1], lab.source_ips[2]]
    require(
        lab.manage("/legacy-no-external-feeds", {"ips": legacy_ips, "enabled": True})["status"] == 200,
        "failed to enable legacy-no-external-feeds simulation",
    )

    lab.wait(
        lambda: "external-feeds" in (node_state(modern_node).get("clientUpdateCapabilities") or []),
        "Control observed modern client external-feeds capability",
        30,
    )
    lab.wait(
        lambda: "external-feeds" not in (node_state(legacy_online_node).get("clientUpdateCapabilities") or [])
        and "external-feeds" not in (node_state(legacy_offline_node).get("clientUpdateCapabilities") or []),
        "Control observed legacy clients without external-feeds capability",
        30,
    )

    lab.cli("stop", index=2)

    dual_targets = [*ALL_CLIENT_OFFICIAL, EXT_PROVIDER, EXT_ADDON]
    preview, _ = lab.preview(dual_targets, "b", indices=[0, 1, 2], product_release="b-with-ext-provider")
    require(preview["status"] == 200, f"dual-repo preview rejected: {preview}")
    by_node = {d["nodeId"]: d for d in preview["body"]["devices"]}
    require(by_node[modern_node].get("deferredExternalFeeds") is None,
            f"modern client should not defer external feeds: {by_node[modern_node]}")
    require(by_node[legacy_online_node].get("deferredExternalFeeds") == sorted([EXT_ADDON, EXT_PROVIDER]),
            f"legacy-online client did not defer conflicting major provider closure with external feed: {by_node[legacy_online_node]}")
    require(by_node[legacy_offline_node].get("deferredExternalFeeds") == [EXT_ADDON],
            f"legacy-offline client did not defer external feed: {by_node[legacy_offline_node]}")

    lab.push(dual_targets, "b", indices=[0, 1, 2], product_release="b-with-ext-provider")

    prep0 = lab.prepared(0)
    ids0 = {r["componentId"] for r in (prep0.get("target") or {}).get("releases") or []}
    require(EXT_ADDON in ids0 and DAEMON in ids0 and EXT_PROVIDER in ids0,
            f"modern client missing external feed or major provider in hop 1: {sorted(ids0)}")
    require((prep0.get("target") or {}).get("productRelease", {}).get("id") == expected_product_b,
            f"modern client hop 1 missing productRelease {expected_product_b}: {prep0.get('target')}")
    lab.restart_update(0)
    require(lab.terminal(0)["phase"] == "applied", "modern client failed one-hop dual-repo upgrade")
    ext0 = lab.local(f"/api/bundles/{EXT_ADDON}/call", {"who": "modern"}, index=0)
    require(ext0["status"] == 200 and ext0["body"].get("result", {}).get("extAddon") is True
            and ext0["body"].get("result", {}).get("version") == expected_version_b,
            f"modern client external addon not callable at target version: {ext0}")
    prov0 = lab.local(f"/api/bundles/{EXT_PROVIDER}/call", {"who": "modern"}, index=0)
    require(prov0["status"] == 200 and prov0["body"].get("result", {}).get("version") == expected_provider_b,
            f"modern client major provider not upgraded: {prov0}")
    prod0 = lab.read(ROOT + "/state/product-release.json", 0)
    require((prod0.get("release") or {}).get("id") == expected_product_b,
            f"modern client product-release.json mismatch: {prod0}")

    prep1_hop1 = lab.prepared(1)
    hop1_id = prep1_hop1["target"]["id"]
    ids1_hop1 = {r["componentId"] for r in (prep1_hop1.get("target") or {}).get("releases") or []}
    require(DAEMON in ids1_hop1 and EXT_ADDON not in ids1_hop1 and EXT_PROVIDER not in ids1_hop1,
            f"legacy-online hop 1 leaked external feed or conflicting major provider or omitted daemon: {sorted(ids1_hop1)}")
    require((prep1_hop1.get("target") or {}).get("productRelease") is None,
            f"legacy-online hop 1 must omit productRelease while components are deferred: {prep1_hop1.get('target')}")
    lab.restart_update(1)
    require_applied_first_hop(lab, 1, hop1_id, 150)

    def hop2_prepared(index, prev_target_id):
        cur = lab.current(index)
        tid = (cur.get("target") or {}).get("id")
        if tid and tid != prev_target_id and cur.get("phase") == "prepared":
            return cur
        return None

    prep1_hop2 = lab.wait(lambda: hop2_prepared(1, hop1_id), "legacy-online automatic hop 2 prepared", 60)
    lab.clients[1]["expected_target"] = prep1_hop2["target"]["id"]
    ids1_hop2 = {r["componentId"] for r in prep1_hop2["target"]["releases"]}
    require(ids1_hop2 == {EXT_ADDON, EXT_PROVIDER},
            f"legacy-online hop 2 target unexpected: {sorted(ids1_hop2)}")
    require((prep1_hop2.get("target") or {}).get("productRelease", {}).get("id") == expected_product_b,
            f"legacy-online hop 2 missing productRelease {expected_product_b}: {prep1_hop2.get('target')}")
    lab.restart_update(1)
    require(lab.terminal(1)["phase"] == "applied", "legacy-online hop 2 failed")
    ext1 = lab.local(f"/api/bundles/{EXT_ADDON}/call", {"who": "legacy-online"}, index=1)
    require(ext1["status"] == 200 and ext1["body"].get("result", {}).get("extAddon") is True
            and ext1["body"].get("result", {}).get("version") == expected_version_b,
            f"legacy-online external addon not callable at target version after hop 2: {ext1}")
    prov1 = lab.local(f"/api/bundles/{EXT_PROVIDER}/call", {"who": "legacy-online"}, index=1)
    require(prov1["status"] == 200 and prov1["body"].get("result", {}).get("version") == expected_provider_b,
            f"legacy-online major provider not upgraded after hop 2: {prov1}")
    prod1 = lab.read(ROOT + "/state/product-release.json", 1)
    require((prod1.get("release") or {}).get("id") == expected_product_b,
            f"legacy-online product-release.json mismatch after hop 2: {prod1}")

    lab.cli("start", index=2)
    hop1_id_2 = lab.clients[2]["expected_target"]
    require_applied_first_hop(lab, 2, hop1_id_2, 60)
    prep2_hop2 = lab.wait(lambda: hop2_prepared(2, hop1_id_2), "legacy-offline automatic hop 2 prepared", 60)
    lab.clients[2]["expected_target"] = prep2_hop2["target"]["id"]
    require((prep2_hop2.get("target") or {}).get("productRelease", {}).get("id") == expected_product_b,
            f"legacy-offline hop 2 missing productRelease {expected_product_b}: {prep2_hop2.get('target')}")
    lab.restart_update(2)
    require(lab.terminal(2)["phase"] == "applied", "legacy-offline hop 2 failed")
    ext2 = lab.local(f"/api/bundles/{EXT_ADDON}/call", {"who": "legacy-offline"}, index=2)
    require(ext2["status"] == 200 and ext2["body"].get("result", {}).get("extAddon") is True
            and ext2["body"].get("result", {}).get("version") == expected_version_b,
            f"legacy-offline external addon not callable at target version after hop 2: {ext2}")
    prod2 = lab.read(ROOT + "/state/product-release.json", 2)
    require((prod2.get("release") or {}).get("id") == expected_product_b,
            f"legacy-offline product-release.json mismatch after hop 2: {prod2}")


def u18_airgapped_dual_repo_bundle_upgrade(lab):
    import hashlib
    workspace_label = "icode.upgrade-lab.workspace=" + hashlib.sha256(str(lab.workspace).encode()).hexdigest()
    airgap_net = lab.identity + "-airgap"
    lab.docker("network", "create", "--internal", "--label", "icode.upgrade-lab=" + lab.identity,
               "--label", workspace_label, airgap_net)
    lab.extra_networks.append(airgap_net)

    transfer_dir = lab.directory / "airgap-transfer"
    transfer_dir.mkdir(parents=True, mode=0o755)

    exporter = lab.identity + "-exporter"
    lab.containers.append(exporter)
    export_script = """
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createTarArchive as createTar } from './framework/shared/archive/safe-tar.ts';
import { exportOfflineReleaseBundle } from './engineering/release/src/offline-release-bundle.ts';
import { commitNpmReleaseCatalog } from './engineering/release/src/npm-release-catalog.ts';
import { pluginPackageVersion, pluginPayload, pluginRelease } from './engineering/release/src/private-plugins.ts';
import { releaseSnapshotBytes, releaseMetadataSha256, combinationId } from './engineering/release/src/release-combination.ts';
import { sha256 } from './engineering/release/src/releases.ts';
import { setupTelemetry } from './observability/telemetry/src/telemetry.ts';

const work = '/tmp/export-work';
await mkdir(work, { recursive: true });
const pubKeys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const promKeys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
await writeFile(work + '/publisher.pub', pubKeys.publicKey);
await writeFile(work + '/promoter.pub', promKeys.publicKey);

const packages = new Map();
const tarballs = new Map();
let head = null;
let baseUrl = '';
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  const send = (status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  if (req.method === 'GET' && pathname === '/npm/-/teams-publication-contract') {
    return send(200, { schemaVersion: 1, samePackageWrite: 'exclusive', storageOwners: 1, catalogCommit: 'compare-and-set', releaseFormat: 2, environmentAdmission: 'workflow-separated-v1', catalogStorage: 'batches-v1', deploymentMaterials: 'trusted-publication-v1', installationPlans: 'trusted-publication-v1', catalogDiscovery: 'batches-v1' });
  }
  if (req.method === 'GET' && pathname === '/npm/-/teams-publication-head') return send(200, { schemaVersion: 1, storage: 'batches-v1', head });
  if (req.method === 'POST' && pathname === '/npm/-/teams-publication-head') { head = JSON.parse(raw.toString()).commit ?? null; return send(200, { schemaVersion: 1, head }); }
  const rest = pathname.slice('/npm/'.length);
  if (req.method === 'GET' && rest.includes('/-/')) {
    const b = tarballs.get(decodeURIComponent(rest));
    if (!b) return send(404, { error: 'missing' });
    res.statusCode = 200; res.end(b); return;
  }
  const name = decodeURIComponent(rest);
  if (req.method === 'GET') { const p = packages.get(name); return p ? send(200, p) : send(404, { error: 'missing' }); }
  if (req.method === 'PUT') {
    const body = JSON.parse(raw.toString());
    const existing = packages.get(name) ?? { name, versions: {}, 'dist-tags': {} };
    const [rawFile, att] = Object.entries(body._attachments ?? {})[0] ?? [];
    const bytes = att ? Buffer.from(att.data, 'base64') : Buffer.alloc(0);
    const fn = rawFile ? rawFile.split('/').pop() : 'pkg.tgz';
    tarballs.set(name + '/-/' + fn, bytes);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const shasum = createHash('sha1').update(bytes).digest('hex');
    for (const [v, m] of Object.entries(body.versions ?? {})) {
      existing.versions[v] = { ...m, dist: { ...(m.dist ?? {}), integrity, shasum, tarball: baseUrl + name + '/-/' + fn } };
    }
    Object.assign(existing['dist-tags'], body['dist-tags'] ?? {});
    packages.set(name, existing);
    return send(201, { ok: true });
  }
  return send(405, { error: 'method' });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
baseUrl = 'http://127.0.0.1:' + server.address().port + '/npm/';

const mainBytes = Buffer.from('airgap-main-1.4.0');
const mainPkg = '@icode-teams/component-airgap-alpha';
tarballs.set(mainPkg + '/-/component-airgap-alpha-1.4.0.tgz', mainBytes);
packages.set(mainPkg, {
  name: mainPkg,
  versions: { '1.4.0': { name: mainPkg, version: '1.4.0', dist: { integrity: 'sha512-' + createHash('sha512').update(mainBytes).digest('base64'), shasum: createHash('sha1').update(mainBytes).digest('hex'), tarball: baseUrl + mainPkg + '/-/component-airgap-alpha-1.4.0.tgz' } } },
  'dist-tags': { latest: '1.4.0' },
});
const baseRel = { componentId: 'airgap-alpha', version: '1.4.0', hostApi: '4', publisher: 'icode-teams-official', artifact: 'bundle.json', size: mainBytes.length, sha256: sha256(mainBytes), builtAt: '2026-12-28T00:00:00.000Z', dependencies: [], source: { ref: 'refs/heads/main', commit: 'a'.repeat(40) } };
const snap = releaseSnapshotBytes(baseRel);
const relMain = { ...baseRel, npmArtifact: { registry: baseUrl, name: mainPkg, version: '1.4.0', integrity: 'sha512-' + createHash('sha512').update(mainBytes).digest('base64'), tarball: baseUrl + mainPkg + '/-/component-airgap-alpha-1.4.0.tgz', releaseFormat: 2, description: { sha256: sha256(snap), size: snap.length } } };
const combBody = { schemaVersion: 2, version: '1.4.0', scope: 'airgap-u18', source: { ref: 'refs/heads/main', commit: 'a'.repeat(40) }, operationKey: 'b'.repeat(64), createdAt: '2026-12-28T00:00:00.000Z', projectDefault: false, runtimes: [], members: [{ componentId: relMain.componentId, version: relMain.version, sha256: relMain.sha256, metadataSha256: releaseMetadataSha256(relMain), source: relMain.source, builtAt: relMain.builtAt, hostApi: relMain.hostApi, dependencies: [], npmArtifact: relMain.npmArtifact }] };
const comb = { ...combBody, id: combinationId(combBody) };

const extDir = work + '/ext-pkg/package';
await mkdir(extDir, { recursive: true });
const extArtifactBytes = Buffer.from(JSON.stringify({ manifest: { id: 'airgap-ext-plugin', version: '1.0.0', hostApi: '5', sourceKind: 'teams', pluginScope: { layer: 'business', id: 'airgap-ext-plugin' }, business: 'business.js', contract: 'contract.json', contributions: [], dependencies: [] }, files: { 'contract.json': '{}', 'business.js': 'export const version="1.0.0";export default ()=>{};' } }));
const extVer = pluginPackageVersion('airgap-ext-plugin', '1.0.0');
await writeFile(extDir + '/package.json', JSON.stringify({ name: '@teams-private-extensions/plugins', version: extVer }));
await writeFile(extDir + '/artifact.json', extArtifactBytes);
await createTar({ file: work + '/ext.tgz', cwd: work + '/ext-pkg', gzip: true, portable: true }, ['package/package.json', 'package/artifact.json']);
const extTgz = await (await import('node:fs/promises')).readFile(work + '/ext.tgz');
const feedOwner = { id: 'extensions', repository: 'example-org/teams-plugins', scope: 'teams-private-extensions', sourceKind: 'teams', prefix: 'airgap-' };
const extRel = pluginRelease(feedOwner, 'c'.repeat(40), extArtifactBytes);
const payload = pluginPayload(feedOwner, 'c'.repeat(40), extRel);
const pubSig = sign(null, Buffer.from(payload), pubKeys.privateKey).toString('base64');
const promoPayload = JSON.stringify({ schemaVersion: 1, channel: 'prod', publication: payload, deploymentId: 'd'.repeat(64), planId: 'e'.repeat(64), runId: '1', confirmedBy: '1', confirmedAt: '2026-12-28T00:00:00.000Z', evidence: 'https://ci.example.test/runs/1' });
const promoSig = sign(null, Buffer.from(promoPayload), promKeys.privateKey).toString('base64');
const pluginPkg = '@teams-private-extensions/plugins';
const promoPkg = '@teams-private-extensions/promotions';
tarballs.set(pluginPkg + '/-/plugins-' + extVer + '.tgz', extTgz);
packages.set(pluginPkg, {
  name: pluginPkg,
  versions: { [extVer]: { name: pluginPkg, version: extVer, teamsPlugin: { payload, signature: pubSig }, dist: { integrity: 'sha512-' + createHash('sha512').update(extTgz).digest('base64'), shasum: createHash('sha1').update(extTgz).digest('hex'), tarball: baseUrl + pluginPkg + '/-/plugins-' + extVer + '.tgz' } } },
  'dist-tags': { latest: extVer },
});
const promoTgz = Buffer.from('promo-tarball');
tarballs.set(promoPkg + '/-/promotions-' + extVer + '.tgz', promoTgz);
packages.set(promoPkg, {
  name: promoPkg,
  versions: { [extVer]: { name: promoPkg, version: extVer, teamsPromotion: { payload: promoPayload, signature: promoSig }, dist: { integrity: 'sha512-' + createHash('sha512').update(promoTgz).digest('base64'), shasum: createHash('sha1').update(promoTgz).digest('hex'), tarball: baseUrl + promoPkg + '/-/promotions-' + extVer + '.tgz' } } },
  'dist-tags': { latest: extVer },
});

const telemetry = setupTelemetry({ serviceName: 'u18-export' });
await commitNpmReleaseCatalog({ registry: baseUrl, cache: work + '/cat-cache', token: 'tok', noProxy: '127.0.0.1,localhost', observe: telemetry.observe }, {
  catalog: { schemaVersion: 2, revision: '4'.repeat(64), releases: { 'airgap-alpha': { '1.4.0': relMain } }, platform: {}, bootstrap: {}, features: {}, combinations: { [comb.id]: comb } },
});
const report = await exportOfflineReleaseBundle({
  upstreamRegistry: baseUrl,
  outputFile: '/transfer/icode-teams-1.4.0-dual.tar.gz',
  releaseVersion: '1.4.0',
  feeds: [{ id: 'extensions', scope: 'teams-private-extensions', sourceKind: 'teams', includePromotions: true, publisherKeyFile: work + '/publisher.pub', promotionKeyFile: work + '/promoter.pub' }],
});
await telemetry.shutdown();
server.close();
console.log(JSON.stringify(report));
"""
    exp_res = lab.docker(
        "run", "--rm", "--name", exporter, "--label", "icode.upgrade-lab=" + lab.identity, "--label", workspace_label,
        "--network", lab.network,
        "-v", f"{lab.workspace / 'source'}:/workspace:ro",
        "-v", f"{REPOSITORY / 'node_modules'}:/workspace/node_modules:ro",
        "-v", f"{transfer_dir}:/transfer",
        "-w", "/workspace", IMAGE, "node", "--import", "tsx", "--input-type=module", "-e", export_script,
        timeout=120,
    )
    exp_report = json.loads(exp_res.stdout.strip().splitlines()[-1])
    require(exp_report.get("feedsCount") == 1, f"U18 export did not bundle external feed: {exp_report}")

    importer = lab.identity + "-airgap-importer"
    lab.containers.append(importer)
    import_script = """
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { importOfflineReleaseBundle } from './engineering/release/src/offline-release-bundle.ts';
import { fetchNpmReleaseCatalog } from './engineering/release/src/npm-release-catalog.ts';
import { createPluginFeed } from './engineering/release/src/plugin-feed.ts';
import { verifyPluginPromotion } from './engineering/release/src/private-plugins.ts';
import { setupTelemetry } from './observability/telemetry/src/telemetry.ts';

let outboundBlocked = false;
try {
  await fetch('https://1.1.1.1/', { signal: AbortSignal.timeout(1500) });
} catch {
  outboundBlocked = true;
}
if (!outboundBlocked) throw new Error('airgap container unexpectedly reached external network');

const packages = new Map();
const tarballs = new Map();
let head = null;
let baseUrl = '';
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  const send = (status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  if (req.method === 'GET' && pathname === '/npm/-/teams-publication-contract') {
    return send(200, { schemaVersion: 1, samePackageWrite: 'exclusive', storageOwners: 1, catalogCommit: 'compare-and-set', releaseFormat: 2, environmentAdmission: 'workflow-separated-v1', catalogStorage: 'batches-v1', deploymentMaterials: 'trusted-publication-v1', installationPlans: 'trusted-publication-v1', catalogDiscovery: 'batches-v1' });
  }
  if (req.method === 'GET' && pathname === '/npm/-/teams-publication-head') return send(200, { schemaVersion: 1, storage: 'batches-v1', head });
  if (req.method === 'POST' && pathname === '/npm/-/teams-publication-head') { head = JSON.parse(raw.toString()).commit ?? null; return send(200, { schemaVersion: 1, head }); }
  const rest = pathname.slice('/npm/'.length);
  if (req.method === 'GET' && rest.includes('/-/')) {
    const b = tarballs.get(decodeURIComponent(rest));
    if (!b) return send(404, { error: 'missing' });
    res.statusCode = 200; res.end(b); return;
  }
  const name = decodeURIComponent(rest);
  if (req.method === 'GET') { const p = packages.get(name); return p ? send(200, p) : send(404, { error: 'missing' }); }
  if (req.method === 'PUT') {
    const body = JSON.parse(raw.toString());
    const existing = packages.get(name) ?? { name, versions: {}, 'dist-tags': {} };
    const [rawFile, att] = Object.entries(body._attachments ?? {})[0] ?? [];
    const bytes = att ? Buffer.from(att.data, 'base64') : Buffer.alloc(0);
    const fn = rawFile ? rawFile.split('/').pop() : 'pkg.tgz';
    tarballs.set(name + '/-/' + fn, bytes);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const shasum = createHash('sha1').update(bytes).digest('hex');
    for (const [v, m] of Object.entries(body.versions ?? {})) {
      existing.versions[v] = { ...m, dist: { ...(m.dist ?? {}), integrity, shasum, tarball: baseUrl + name + '/-/' + fn } };
    }
    Object.assign(existing['dist-tags'], body['dist-tags'] ?? {});
    packages.set(name, existing);
    return send(201, { ok: true });
  }
  return send(405, { error: 'method' });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
baseUrl = 'http://127.0.0.1:' + server.address().port + '/npm/';

const keysOut = '/tmp/airgap-keys';
const first = await importOfflineReleaseBundle({
  bundleFile: '/transfer/icode-teams-1.4.0-dual.tar.gz',
  requireChecksums: true,
  targetRegistry: baseUrl,
  token: 'airgap-token',
  noProxy: '127.0.0.1,localhost',
  feedKeysDir: keysOut,
});
const second = await importOfflineReleaseBundle({
  bundleFile: '/transfer/icode-teams-1.4.0-dual.tar.gz',
  requireChecksums: true,
  targetRegistry: baseUrl,
  token: 'airgap-token',
  noProxy: '127.0.0.1,localhost',
  feedKeysDir: keysOut,
});

const telemetry = setupTelemetry({ serviceName: 'u18-verify' });
const fetched = await fetchNpmReleaseCatalog(
  { registry: baseUrl, cache: '/tmp/airgap-cat-cache', noProxy: '127.0.0.1,localhost', observe: telemetry.observe },
  undefined,
  { releases: [{ componentId: 'airgap-alpha', version: '1.4.0' }] },
);
const pubKeyPath = keysOut + '/teams-private-extensions/publisher.pub';
const promKeyPath = keysOut + '/teams-private-extensions/promoter.pub';
const promPem = await readFile(promKeyPath, 'utf8');
const tokenFile = '/tmp/airgap-feed-token';
await writeFile(tokenFile, 'airgap-token', { mode: 0o600 });
const feed = await createPluginFeed({
  id: 'extensions',
  repository: 'example-org/teams-plugins',
  scope: 'teams-private-extensions',
  sourceKind: 'teams',
  prefix: 'airgap-',
  registry: baseUrl,
  publicKeyFile: pubKeyPath,
  tokenFile,
}, '/tmp/airgap-feed-cache', { purpose: 'dev' });
const merged = await feed.merge(fetched.catalog);
const importedPluginVer = Object.values(packages.get('@teams-private-extensions/plugins').versions)[0];
const importedPromoVer = Object.values(packages.get('@teams-private-extensions/promotions').versions)[0];
verifyPluginPromotion(promPem, importedPromoVer.teamsPromotion, importedPluginVer.teamsPlugin.payload);
await telemetry.shutdown();
server.close();
console.log(JSON.stringify({
  outboundBlocked,
  firstImported: first.step1.versionsImported,
  secondImportedCount: second.step1.versionsImportedCount,
  secondSkipped: second.step1.versionsSkipped,
  hasMainAlpha: Boolean(merged.releases['airgap-alpha']?.['1.4.0']),
  hasExtPlugin: Boolean(merged.releases['airgap-ext-plugin']?.['1.0.0']),
}));
"""
    imp_res = lab.docker(
        "run", "--rm", "--name", importer, "--label", "icode.upgrade-lab=" + lab.identity, "--label", workspace_label,
        "--network", airgap_net,
        "-v", f"{lab.workspace / 'source'}:/workspace:ro",
        "-v", f"{REPOSITORY / 'node_modules'}:/workspace/node_modules:ro",
        "-v", f"{transfer_dir}:/transfer:ro",
        "-w", "/workspace", IMAGE, "node", "--import", "tsx", "--input-type=module", "-e", import_script,
        timeout=120,
    )
    imp_report = json.loads(imp_res.stdout.strip().splitlines()[-1])
    require(imp_report.get("outboundBlocked") is True, f"airgap container was not isolated: {imp_report}")
    require(imp_report.get("secondImportedCount") == 0 and imp_report.get("secondSkipped", 0) >= 3,
            f"airgap second import was not idempotent: {imp_report}")
    require(imp_report.get("hasMainAlpha") is True and imp_report.get("hasExtPlugin") is True,
            f"airgap merged catalog missing main or signed external feed plugin: {imp_report}")


SCENARIOS = [
    Scenario(
        "U01-hot-upgrade-browser",
        1,
        "运行中热升级与真实浏览器点击重启恢复",
        u01_hot_upgrade_and_browser_recovery,
        summary="验证运行中单插件热升级不重启底座，以及全量官方组件推送后经真实浏览器点击重启更新并完成数据排空。",
        domain_key="plat-client",
        related_domain_keys=("plat-control", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "client-rollout"),),
        actors=("admin", "user", "system"),
        steps=(
            "先仅推送单业务插件至版本 b，校验核心底座保持版本 a 且队列排空",
            "推送全量官方客户端组件至版本 c，在真实浏览器页面触发重启更新",
            "核验终态为 applied、全部官方组件切换至版本 c 且业务数据与队列完整",
        ),
    ),
    Scenario(
        "U02-cold-start-and-open-idempotency",
        1,
        "停机冷启动升级、启动配置门控与运行中 open 幂等",
        u02_cold_start_and_open_idempotency,
        baseline=False,
        summary="验证启动配置门控、停机期间推送后冷启动自动生效升级，以及运行中执行 open 仅打开页面而不误消费 prepared 更新。",
        domain_key="plat-client",
        related_domain_keys=("plat-control", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "client-rollout"), ("product-release-delivery", "install-deploy")),
        actors=("user", "admin", "system"),
        steps=(
            "安装基线版本 a 并修改客户端配置，重启验证启动配置门控生效且基线就绪",
            "停机后推送版本 b，重新启动客户端验证冷启动自动完成升级",
            "再次推送版本 c 至 prepared 状态，执行 open 命令验证不重启 Core 且保留待确认更新",
        ),
    ),
    Scenario(
        "U03-offline-multihop-direct-upgrade",
        1,
        "离线跨多版本一步直升",
        u03_offline_multihop_direct_upgrade,
        summary="验证离线客户端连续跨越 b、c、d 多版本推送后，开机仅执行单次 apply 一步直升至最终目标版本 d。",
        domain_key="plat-client",
        related_domain_keys=("plat-control", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "client-rollout"),),
        actors=("admin", "system"),
        steps=(
            "停止客户端后连续下发 b、c、d 三跳目标版本",
            "重启客户端触发离线收敛并等待终态 applied",
            "核验 apply 仅执行 1 次、所有受管组件直接到达版本 d 且数据队列排空",
        ),
    ),
    Scenario(
        "U04-server-data-preserving-upgrade",
        1,
        "服务端保数据升级与 PG schema_migrations 回退兼容",
        u04_server_data_preserving_upgrade,
        exclusive_server=True,
        summary="验证服务端插件升级、回退再升全过程保留 PostgreSQL 既有与增量业务数据，兼容 schema_migrations 账本。",
        domain_key="plat-service",
        related_domain_keys=("ops-deployment-devices", "plat-control"),
        flow_refs=(("product-release-delivery", "server-upgrade"), ("product-release-delivery", "recovery-rollback")),
        actors=("admin", "system"),
        steps=(
            "刷新基线数据落库后将服务端插件升级至版本 c 并写入新记录",
            "将服务端插件回退至版本 a，核验升级前后数据零丢失并继续写入记录",
            "再次升回版本 c，核验三阶段 PostgreSQL 记录与耦合种子全部完整保留",
        ),
    ),
    Scenario(
        "U05-server-first-mixed-version-compat",
        1,
        "服务端先升旧客户端未升混跑兼容",
        u05_server_first_mixed_version_compat,
        exclusive_server=True,
        summary="验证服务端先升级至 d 时旧客户端基础调用与队列冲洗保持兼容、不兼容新契约显式报错，且客户端跟升后恢复完整能力。",
        domain_key="plat-service",
        related_domain_keys=("plat-client", "plat-framework-shared", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "server-upgrade"), ("product-release-delivery", "plugin-compat")),
        actors=("admin", "system"),
        steps=(
            "先将服务端插件升至版本 d，验证版本 a 客户端的基础调用与队列冲洗仍正常",
            "调用仅 d 版本支持的 v2-strict 接口，核验返回明确的版本不匹配错误",
            "将客户端升级至版本 d，验证 v2-strict 调用恢复成功且数据库记录完整",
        ),
    ),
    Scenario(
        "U06-withdraw-supersede-and-rollback",
        2,
        "生效前撤回、新目标覆盖与已生效后指定版本回退",
        u06_withdraw_supersede_and_rollback,
        exclusive_server=True,
        summary="验证依赖不满足拒推、已准备目标撤回阻断生效、新目标覆盖跳过旧目标，以及生效后指定历史版本回退。",
        domain_key="plat-control",
        related_domain_keys=("plat-client", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "client-rollout"), ("product-release-delivery", "recovery-rollback")),
        actors=("admin", "system"),
        steps=(
            "校验缺失服务端依赖的组件推送在预览或启动阶段被显式拒绝",
            "推送版本 b 至 prepared 后撤回，触发重启确认阻断应用并维持版本 a",
            "推送版本 c 后以版本 d 覆盖并应用，再指定回退至版本 c 验证数据与版本收敛",
        ),
    ),
    Scenario(
        "U07-fleet-wave-and-dual-uid-isolation",
        2,
        "多设备批次灰度推进与同机双 Linux UID 隔离升级",
        u07_fleet_wave_and_dual_uid_isolation,
        clients=3,
        summary="验证多设备分批灰度互不干扰、同机双普通 Linux UID 套接字与状态隔离，以及单用户独立升级与彻底卸载。",
        domain_key="ops-deployment-devices",
        related_domain_keys=("plat-control", "plat-client"),
        flow_refs=(("product-release-delivery", "client-rollout"), ("product-release-delivery", "install-deploy")),
        actors=("admin", "user", "system"),
        steps=(
            "对设备 0 推送版本 b，校验未命中设备 1/2 保持版本 a 且无更新意图",
            "向设备 1/2 下发第二批次并分步确认重启，验证先后独立收敛至版本 b",
            "在同机安装两个普通 UID 实例，核验跨用户套接字与状态拒绝访问及独立升级卸载",
        ),
    ),
    Scenario(
        "U08-download-fault-and-resume",
        3,
        "下载准备期截断非零断点续传与磁盘满恢复",
        u08_download_fault_and_resume,
        summary="验证下载阶段制品截断后的非零 Range 断点续传，以及磁盘满（ENOSPC）显式失败保基线与空间恢复后再升级。",
        domain_key="plat-client",
        related_domain_keys=("plat-control", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "client-rollout"), ("product-release-delivery", "recovery-rollback")),
        actors=("admin", "system"),
        steps=(
            "对 client-core@b 注入下载截断故障，释放故障后验证非零 Range 断点续传并完成升级",
            "将下载缓存切换至受限配额目录推送版本 c，验证显式记录 ENOSPC 失败且保持版本 b",
            "恢复正常下载目录后推送版本 d，核验升级成功与队列排空",
        ),
    ),
    Scenario(
        "U09-mid-switch-crash-and-offline-boot-recovery",
        3,
        "切换中途容器重启、断网开机自愈与丢失回执幂等补报",
        u09_mid_switch_crash_and_offline_boot_recovery,
        exclusive_server=True,
        summary="验证切换中途掉电重启后断网开机自动回退且保留设备身份，以及应用回执丢包后的幂等补报不重复安装。",
        domain_key="plat-client",
        related_domain_keys=("plat-control", "ops-deployment-devices", "plat-observability"),
        flow_refs=(("product-release-delivery", "recovery-rollback"), ("product-release-delivery", "client-rollout")),
        actors=("admin", "system"),
        steps=(
            "在候选切换中途断开 Control 并强杀重启容器，验证断网开机自动回退至版本 a 且 nodeId 不变",
            "恢复 Control 连接后确认账号服务与业务健康，推送版本 b 并拦截 applied 回执响应",
            "重启 Daemon 并解除拦截，核验补报幂等确认、不重复执行 apply 且保持原始 appliedAt",
        ),
    ),
    Scenario(
        "U10-framework-failure-auto-rollback-no-loop",
        3,
        "基础框架启动失败自动回退且不死循环重试",
        u10_framework_failure_auto_rollback_no_loop,
        exclusive_server=True,
        summary="验证基础框架启动失败后自动回退至基线且重启守护进程不进入重试死循环，撤回坏包后可正常升级。",
        domain_key="plat-client",
        related_domain_keys=("plat-control", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "recovery-rollback"), ("product-release-delivery", "client-rollout")),
        actors=("admin", "system"),
        steps=(
            "推送含启动故障的基础框架坏包 bad，核验自动回退至版本 a 且数据完整",
            "重启 Daemon 验证终态坏目标不重复执行 apply，无重试死循环",
            "在 Control 撤回 bad 制品后推送正常版本 c，核验顺利升级生效",
        ),
    ),
    Scenario(
        "U11-single-plugin-or-service-fault-keeps-upgrade",
        4,
        "单业务插件崩溃或远端 Service 停摆保升级通道",
        u11_single_plugin_or_service_fault_keeps_upgrade,
        exclusive_server=True,
        summary="验证单业务插件崩溃或远端 BusinessHost 停摆时客户端升级通道仍保持独立可用，并可经修复版本恢复业务。",
        domain_key="plat-client",
        related_domain_keys=("plat-service", "plat-control", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "recovery-rollback"), ("product-release-delivery", "plugin-compat")),
        actors=("admin", "system"),
        steps=(
            "推送故障插件 badPlugin，核验该插件调用失败但账号插件与更新通道均正常可用",
            "损坏插件数据并暂停远端 BusinessHost，通过守护进程推送并应用修复版本 d",
            "恢复 BusinessHost 后重新验证插件业务健康与版本收敛",
        ),
    ),
    Scenario(
        "U12-install-sh-cover-legacy-and-repair-required",
        4,
        "显式迁移历史 systemd 安装、迁移失败恢复和覆盖修复",
        u12_install_sh_cover_legacy_and_repair_required,
        clients=2,
        baseline=False,
        exclusive_server=True,
        summary="验证历史 systemd 安装的显式迁移、迁移失败无损还原，以及回退基线损坏进入 repair-required 后的覆盖安装修复。",
        domain_key="ops-deployment-devices",
        related_domain_keys=("plat-client", "mod-ops-deployment"),
        flow_refs=(("product-release-delivery", "install-deploy"), ("product-release-delivery", "recovery-rollback")),
        actors=("user", "admin", "system"),
        steps=(
            "在历史 systemd 客户端验证隐式切换被拒、坏包迁移失败后完整还原旧服务与绑定",
            "执行显式迁移至 Node 管理器并核验旧 systemd 单元停用且保留 nodeId",
            "在第二台设备制造回退基线损坏进入 repair-required，执行覆盖安装版本 d 完成修复",
        ),
    ),
    Scenario(
        "U13-local-plugin-upgrade-and-hostapi-guard",
        4,
        "含本地插件设备官方升级防空壳保留及 hostApi 拒升看护",
        u13_local_plugin_upgrade_and_hostapi_guard,
        exclusive_server=True,
        summary="验证含本地插件设备参与官方产品升级时不生成空壳目标、保留本地插件溯源并阻断不兼容 hostApi 安装升级。",
        domain_key="plat-client",
        related_domain_keys=("plat-control", "plat-framework-shared"),
        flow_refs=(("product-release-delivery", "plugin-compat"), ("product-release-delivery", "client-rollout")),
        actors=("user", "admin", "system"),
        steps=(
            "在客户端安装本地插件并等待 Control 心跳感知，预览与推送官方版本 b 校验非空目标清单",
            "完成官方升级后核验本地插件仍保持 local 归属且调用正常",
            "校验高版本不兼容 hostApi 的官方推送与本地安装均被显式拒绝",
        ),
    ),
    Scenario(
        "U14-terminal-failure-no-loop-self-retry-and-withdrawn-409",
        4,
        "终态不死循环重推、客户端自助重试完成升级与撤回版本 409 看护",
        u14_terminal_failure_no_loop_self_retry_and_withdrawn_409,
        exclusive_server=True,
        summary="验证终态失败回退后不死循环重推、用户自助重试可完成升级，以及对已撤回版本重试返回显式 HTTP 409。",
        domain_key="plat-client",
        related_domain_keys=("plat-control", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "recovery-rollback"), ("product-release-delivery", "client-rollout")),
        actors=("user", "admin", "system"),
        steps=(
            "注入一次性故障使升级回退至终态，重启 Daemon 确认不自动重推",
            "通过客户端自助重试入口重新触发升级并核验最终收敛至版本 b",
            "推送坏包回退后在 Control 撤回该版本，核验重试接口显式返回 409 且不重执行",
        ),
    ),
    Scenario(
        "U15-installed-only-delivers-new-default-plugin",
        2,
        "全量滚动升级自动补装未安装发布插件并保留本地停用边界",
        u15_installed_only_delivers_new_default_plugin,
        clients=2,
        summary="验证客户端全量滚动推送自动补装未安装的新发布插件，同时严格保持设备本地已停用插件不被重新启用。",
        domain_key="plat-control",
        related_domain_keys=("plat-client", "ops-deployment-devices"),
        flow_refs=(("product-release-delivery", "client-rollout"),),
        actors=("admin", "system"),
        steps=(
            "构造设备 0 缺失发布插件、设备 1 本地显式停用插件，并确认两机均停用禁用对照插件",
            "执行全量批量预览与推送，核验下发清单对两台设备的差异化筛选",
            "重启生效后核验设备 0 补装并激活所有未停用发布插件，设备 1 保持本地停用插件不重新启用",
        ),
    ),
    Scenario(
        "U16-genesis-schema-jump-and-cold-rollback",
        1,
        "创世建表跨版本跳升与冷激活回退强杀卡死 Worker 恢复基线",
        u16_genesis_schema_jump_and_cold_rollback,
        exclusive_server=True,
        summary="验证服务端创世表结构跨版本跳升补齐迁移与数据保留，以及冷激活失败卡死 Worker 时的强杀回退恢复。",
        domain_key="plat-service",
        related_domain_keys=("ops-deployment-devices", "plat-control"),
        flow_refs=(("product-release-delivery", "server-upgrade"), ("product-release-delivery", "recovery-rollback")),
        actors=("admin", "system"),
        steps=(
            "构造缺少新增列的创世表结构并跨版本部署服务端 d，核验列恢复与既有数据完整",
            "部署冷激活基线插件组后推送故障版本触发卡死与冷回退",
            "核验强杀卡死 Worker 后冷基线与账号服务及业务表全部恢复健康",
        ),
    ),
    Scenario(
        "U17-capability-gated-dual-repo-two-hop-client-upgrade",
        2,
        "基于心跳能力的双仓两跳自举（含离线老设备与现代单跳设备）",
        u17_capability_gated_dual_repo_two_hop_client_upgrade,
        clients=3,
        exclusive_server=True,
        summary="验证 Control 按心跳能力门控双仓扩展推送：现代设备单跳生效，在线与离线老设备自动两跳升级底座后再收敛外部扩展与产品版本。",
        domain_key="plat-control",
        related_domain_keys=("plat-client", "ops-deployment-devices", "plat-framework-shared"),
        flow_refs=(("product-release-delivery", "client-rollout"), ("product-release-delivery", "plugin-compat")),
        actors=("admin", "system"),
        steps=(
            "构造支持 external-feeds 的现代设备及在线/离线老设备，预览双仓产品推送核验差异化延迟清单",
            "现代设备单跳完成官方与外部扩展升级并写入 product-release.json",
            "在线与离线老设备第一跳仅升底座不写产品版本，重启上报能力后自动完成第二跳扩展收敛",
        ),
    ),
    Scenario(
        "U18-airgapped-dual-repo-bundle-upgrade",
        4,
        "纯断网内网双仓离线包导出导入与签名 feed 验签闭环",
        u18_airgapped_dual_repo_bundle_upgrade,
        clients=0,
        baseline=False,
        exclusive_server=True,
        summary="验证 Docker --internal 断网容器内双仓离线制品包导出、重复导入幂等与 Ed25519 签名插件源验签闭环（不含客户端实机升级）。",
        domain_key="ops-deployment-devices",
        related_domain_keys=("eng-release", "mod-ops-deployment", "plat-control"),
        flow_refs=(("enterprise-airgap-delivery", "dual-repo-bundle"), ("enterprise-airgap-delivery", "airgap-isolation")),
        actors=("admin", "system"),
        steps=(
            "在导出容器打包主仓制品、签名扩展插件源、推广记录与 Ed25519 公钥为离线制品包",
            "在 --internal 断网容器确认外网不可达并连续两次导入离线制品包，核验第二次导入幂等跳过",
            "拉取内网目录并用导出的公钥验签合并外部插件源及推广签名，确认主仓与扩展条目完整",
        ),
    ),
]
