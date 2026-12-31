#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import posixpath
import re
import secrets
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

VERSION = '6.10.3'
NODE = '22.23.5'
NODE_FILES = {
    'bin/node': '2f822d544601dfff107f57d945b649d15c5bf6302595735a6bd9cdc7ee9669bd',
    'LICENSE': 'c738ae413cf561f174e34f6961f8ca458aae2369a73640dda6234c629b98bcc4',
}
SYSTEMD_UNITS = Path('/etc/systemd/system')

def fail(message):
    raise SystemExit(message)

def run(*args):
    subprocess.run(args, check=True)

def healthy(name, host, port):
    url = f"http://{host}:{port}/-/ping"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(30):
        if subprocess.run(["systemctl","is-active","--quiet", name], check=False).returncode == 0:
            try:
                with opener.open(url, timeout=1) as ping:
                    if ping.status != 200: continue
                with opener.open(f"http://{host}:{port}/-/teams-publication-contract", timeout=1) as response:
                    if json.load(response) == {'schemaVersion': 1, 'samePackageWrite': 'exclusive', 'storageOwners': 1, 'catalogCommit': 'compare-and-set', 'releaseFormat': 2, 'environmentAdmission': 'workflow-separated-v1', 'catalogStorage': 'batches-v1', 'deploymentMaterials': 'trusted-publication-v1', 'installationPlans': 'trusted-publication-v1', 'catalogDiscovery': 'batches-v1'}: return
                    fail('registry publication guard contract mismatch')
            except (urllib.error.URLError, TimeoutError, ConnectionError): pass
        time.sleep(1)
    fail("Verdaccio did not become HTTP healthy")

def verify_node_files(runtime):
    if runtime.is_symlink() or (runtime/'bin').is_symlink(): fail('invalid Node runtime path')
    for path, expected in NODE_FILES.items():
        file = runtime/path
        if file.is_symlink() or not file.is_file(): fail('invalid Node runtime file')
        with file.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != expected: fail('Node runtime file checksum mismatch')

def verify_runtime(release):
    runtime = release / f'node-v{NODE}-linux-x64'
    verify_node_files(runtime)
    if {p.name for p in runtime.iterdir()} != {'bin', 'LICENSE'} or {p.name for p in (runtime/'bin').iterdir()} != {'node'}:
        fail('unexpected Node runtime contents')
    for name in ('LICENSE', 'NOTICE', 'sbom.cdx.json'):
        file = release/name
        if file.is_symlink() or not file.is_file() or not file.stat().st_size: fail('missing registry distribution notices')
    if (runtime/'LICENSE').read_bytes() not in (release/'NOTICE').read_bytes(): fail('incomplete Node license in registry NOTICE')
    sbom = json.loads((release/'sbom.cdx.json').read_text())
    if sbom.get('bomFormat') != 'CycloneDX': fail('invalid registry SBOM')
    for name, path in [('node', 'bin/node'), ('Node.js LICENSE', 'LICENSE')]:
        entries = [item for item in sbom['components'] if item['name'] == name]
        if len(entries) != 1 or entries[0]['hashes'] != [{'alg': 'SHA-256', 'content': NODE_FILES[path]}]:
            fail('Node runtime SBOM checksum mismatch')
        if name == 'node' and entries[0]['version'] != NODE: fail('Node runtime SBOM version mismatch')
    actual_node = subprocess.check_output([str(runtime/'bin/node'),'--version'], text=True).strip()
    if actual_node != 'v' + NODE: fail('Node bundle version mismatch')

def verify_existing_config(program, config, specification):
    node = program/f'current/node-v{NODE}-linux-x64/bin/node'
    parser = program/'current/node_modules/js-yaml'
    script = "const fs=require('fs');const yaml=require(process.argv[1]);process.stdout.write(JSON.stringify(yaml.load(fs.readFileSync(process.argv[2],'utf8'))))"
    parsed = json.loads(subprocess.check_output([str(node),'-e',script,str(parser),str(config)],text=True))
    if parsed != json.loads(render_config(specification)): fail('existing configuration conflicts with deployment specification; use update')

def validate_spec(s):
    name = s['name']
    if not name.startswith('icode-') or not all(c.islower() or c.isdigit() or c == '-' for c in name): fail('invalid service name')
    if s['version'] != VERSION or s['node_version'] != NODE: fail('unsupported version; prepare and validate a new pinned bundle')
    cfg, data, program = [Path(s[k]) for k in ('config_dir','data_dir','program_dir')]
    if any(not x.is_absolute() or str(x) in ('/', '/var', '/etc', '/opt') for x in (cfg,data,program)): fail('unsafe path')
    paths = (cfg, data, program)
    if any(posixpath.normpath(s[key]) != s[key] for key in ('config_dir', 'data_dir', 'program_dir')): fail('paths must be canonical')
    if any(left == right or left.is_relative_to(right) for i, left in enumerate(paths) for j, right in enumerate(paths) if i != j): fail('paths must be separate and not nested')
    if any(not re.fullmatch(r'[A-Za-z0-9_./-]+', str(x)) for x in (cfg,data,program)): fail('unsupported path characters')
    listen = s['listen_host']; port = s['listen_port']; public = s['public_url']
    if not isinstance(port, int) or isinstance(port, bool): fail('listen_port must be an integer')
    try: address = ipaddress.ip_address(listen)
    except ValueError: fail('invalid listen address')
    if not isinstance(address, ipaddress.IPv4Address) or not address.is_loopback or not 1024 <= port <= 65535:
        fail('IPv4 loopback listen and unprivileged port required')
    parsed = urlparse(public)
    if (parsed.scheme not in ('http','https') or not parsed.hostname or parsed.username or parsed.password
            or parsed.query or parsed.fragment or any(c.isspace() for c in public)
            or public.endswith('/') or (parsed.scheme == 'http' and (parsed.hostname != listen or parsed.port != port))): fail('invalid public_url')
    if not isinstance(s.get('max_body_size_mb'), int) or isinstance(s['max_body_size_mb'], bool) or not 1 <= s['max_body_size_mb'] <= 8192: fail('max_body_size_mb must be between 1 and 8192')
    promotion_ids = s.get('promotion_github_ids')
    if not isinstance(promotion_ids, list) or any(not isinstance(value, str) or not re.fullmatch(r'[1-9]\d*', value) for value in promotion_ids) or len(set(promotion_ids)) != len(promotion_ids):
        fail('promotion_github_ids must be explicit unique numeric IDs; empty disables promotion')
    if 'publication_test_executor' in s: fail('obsolete TEST executor binding; configure publication_environment')
    environment = s.get('publication_environment', 'main')
    if environment not in ('main', 'test'): fail('invalid publication environment')
    if environment == 'test' and promotion_ids: fail('TEST publication registry must disable production promotion')
    github_ids = s.get('trusted_github_ids', [] if environment == 'test' else None)
    if (not isinstance(github_ids, list) or not github_ids and environment != 'test'
            or any(not isinstance(value, str) or not re.fullmatch(r'[1-9]\d*', value) for value in github_ids)
            or len(github_ids) != len(set(github_ids))):
        fail('trusted_github_ids must contain unique numeric GitHub IDs (nonempty outside TEST)')
    publishers = s.get('private_plugin_publishers', {})
    if not isinstance(publishers, dict):
        fail('invalid private plugin publishers')
    roles = {'publisher', 'reader', 'promoter'} if environment == 'main' else {'publisher', 'reader'}
    registry_publishers = s.get('registry_publishers')
    if publishers or 'registry_publishers' in s:
        if (not isinstance(registry_publishers, list)
                or any(not isinstance(user, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}', user) for user in registry_publishers)
                or len(set(registry_publishers)) != len(registry_publishers)):
            fail('private plugin publishers require explicit registry_publishers')
    assigned = set(registry_publishers or [])
    for scope, accounts in publishers.items():
        if (not re.fullmatch(r'teams-private-[a-z0-9][a-z0-9-]{0,63}', scope)
                or not isinstance(accounts, dict) or set(accounts) != roles
                or any(not isinstance(user, str) or not re.fullmatch(r'[a-z][a-z0-9-]{1,63}', user) for user in accounts.values())
                or len(set(accounts.values())) != len(roles) or assigned.intersection(accounts.values())):
            fail('invalid private plugin publisher or reader')
        assigned.update(accounts.values())
    if s.get('plugin_market_control_url') is not None:
        control = urlparse(s['plugin_market_control_url'])
        if (control.scheme not in ('http', 'https') or not control.hostname or control.username or control.password
                or control.query or control.fragment or s['plugin_market_control_url'].endswith('/')
                or (control.scheme == 'http' and control.hostname not in ('127.0.0.1', 'localhost'))): fail('invalid plugin_market_control_url')
        if s['max_body_size_mb'] < 512: fail('npm publication request limit must accommodate a 200 MiB base64 attachment and metadata')
    return s

def verdaccio_public_url(s):
    validate_spec(s)
    return s['public_url'] + '/'

def render_config(s):
    validate_spec(s)
    data = Path(s['data_dir'])
    return json.dumps({
        'storage': str(data / 'storage'),
        'store': {'teams-local-storage': {}},
        'auth': {'htpasswd': {'file': str(data / 'htpasswd'), 'max_users': -1}},
        'uplinks': {},
        'plugins': str(Path(s['program_dir']) / 'current/plugins'),
        'middlewares': {'teams-publish-guard': {'enabled': True}},
        'teams_trusted_github_ids': s.get('trusted_github_ids', []),
        'teams_publication_environment': s.get('publication_environment', 'main'),
        'teams_promotion_github_ids': s['promotion_github_ids'],
        **({'teams_control_url': s['plugin_market_control_url']} if s.get('plugin_market_control_url') else {}),
        'packages': {
            **{f'@{scope}/plugins': {'access': [accounts['reader'], accounts['publisher']] + ([accounts['promoter']] if 'promoter' in accounts else []), 'publish': [accounts['publisher']], 'unpublish': []}
               for scope, accounts in s.get('private_plugin_publishers', {}).items()},
            **{f'@{scope}/promotions': {'access': [accounts['reader'], accounts['promoter']], 'publish': [accounts['promoter']], 'unpublish': []}
               for scope, accounts in s.get('private_plugin_publishers', {}).items() if 'promoter' in accounts},
            '@teams-private-*/*': {'access': [], 'publish': [], 'unpublish': []},
            '@teams-user-*/*': {'access': '$all', 'publish': '$all', 'unpublish': []},
            '@teams-group-*/*': {'access': '$all', 'publish': '$all', 'unpublish': []},
            **{pattern: {'access': '$all', 'publish': s.get('registry_publishers', '$authenticated'), 'unpublish': []} for pattern in ('@*/*', '**')},
        },
        'server': {'keepAliveTimeout': 60},
        'max_body_size': str(s['max_body_size_mb']) + 'mb',
        'listen': str(s['listen_host']) + ':' + str(s['listen_port']),
        'log': {'type': 'stdout', 'format': 'json', 'level': 'http'},
    }, indent=2) + '\n'

def account(name):
    import pwd
    return pwd.getpwnam(name)

def main():
    p = argparse.ArgumentParser()
    p.add_argument('action', choices=['install', 'update', 'restart', 'backup', 'restore'])
    p.add_argument('--spec', required=True)
    p.add_argument('--bundle')
    p.add_argument('--sha256')
    p.add_argument('--backup-file')
    a = p.parse_args()
    if platform.system() != 'Linux' or platform.machine() not in ('x86_64', 'amd64'): fail('Linux x86_64 required')
    if os.geteuid() != 0: fail('root required')
    s = validate_spec(json.loads(Path(a.spec).read_text()))
    name = s['name']
    cfg, data, program = [Path(s[k]) for k in ('config_dir','data_dir','program_dir')]
    listen, port = s['listen_host'], s['listen_port']
    if any(path != path.resolve() for path in (cfg, data, program)): fail('deployment paths must not contain symlinks')
    unit = SYSTEMD_UNITS / (name + '.service')
    config = cfg / 'config.yaml'
    username = name
    if a.action in ('install','update'):
        if not a.bundle or not a.sha256: fail('bundle and sha256 required')
        with Path(a.bundle).open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        if digest != a.sha256: fail('bundle sha256 mismatch')
        if a.action == 'install' and (config.exists() or unit.exists()):
            if not (config.is_file() and unit.is_file()): fail('partial installation; inspect before retry')
            if not (data/'htpasswd').is_file() or (data/'htpasswd').is_symlink(): fail('installed authentication file missing or invalid')
            old = json.loads((cfg/'deployment.json').read_text())
            if old != s: fail('existing configuration differs; use update')
            if not (program/'current/node_modules/verdaccio/package.json').is_file(): fail('program missing')
            if (program/'current/.bundle-sha256').read_text().strip() != digest: fail('installed bundle differs; use update')
            verify_node_files(program/f'current/node-v{NODE}-linux-x64')
            verify_existing_config(program,config,s)
            run('systemctl','enable','--now',name)
            healthy(name,listen,port)
            return
        if a.action == 'update':
            if not config.is_file(): fail('update requires existing installation')
            if not (data/'htpasswd').is_file() or (data/'htpasswd').is_symlink(): fail('installed authentication file missing or invalid')
        try: pw = account(username)
        except KeyError:
            run('useradd','--system','--home-dir',str(data),'--shell','/usr/sbin/nologin',username)
            pw = account(username)
        uid = pw.pw_uid; gid = pw.pw_gid
        for path in (cfg,data,program):
            path.mkdir(parents=True,exist_ok=True)
        os.chown(cfg,uid,gid); cfg.chmod(0o750)
        os.chown(data,uid,gid); data.chmod(0o750)
        os.chown(program,0,0); program.chmod(0o755)
        if not (data/'htpasswd').exists():
            (data/'htpasswd').touch(mode=0o600)
            os.chown(data/'htpasswd',uid,gid)
        release = program / ('verdaccio-' + VERSION + '-node-' + NODE + '-' + digest[:16])
        if not release.exists():
            tmp = Path(tempfile.mkdtemp(prefix='.verdaccio-',dir=program))
            try:
                with tarfile.open(a.bundle,'r:gz') as tar:
                    for member in tar.getmembers():
                        target = (tmp/member.name).resolve()
                        if not target.is_relative_to(tmp.resolve()) or not (member.isfile() or member.isdir() or member.issym()): fail('unsafe bundle member')
                        if member.issym() and not (target.parent/member.linkname).resolve().is_relative_to(tmp.resolve()): fail('unsafe bundle symlink')
                    tar.extractall(tmp, filter='data')
                package = json.loads((tmp/'node_modules/verdaccio/package.json').read_text())
                if package['version'] != VERSION: fail('Verdaccio bundle version mismatch')
                if not (tmp/'plugins/verdaccio-teams-publish-guard/index.cjs').is_file(): fail('publication guard missing from bundle')
                if not (tmp/'plugins/verdaccio-teams-local-storage/index.cjs').is_file(): fail('bounded package index missing from bundle')
                verify_runtime(tmp)
                (tmp/'.bundle-sha256').write_text(digest + '\n')
                run('chown','-R','0:0',str(tmp))
                tmp.chmod(0o755)
                tmp.rename(release)
            finally:
                if tmp.exists(): shutil.rmtree(tmp)
        else:
            verify_runtime(release)
        if (release/'.bundle-sha256').read_text().strip() != digest: fail('existing program bundle identity mismatch')
        current = program/'current'
        if current.exists() and not current.is_symlink(): fail('current is not a symlink')
        pending = program / ('.current-' + secrets.token_hex(8))
        pending.symlink_to(release)
        os.replace(pending, current)
        yaml = render_config(s)
        if a.action == 'install' and config.exists(): fail('unexpected existing config')
        config.write_text(yaml); os.chown(config,uid,gid); config.chmod(0o640)
        (cfg/'deployment.json').write_text(json.dumps(s,sort_keys=True,indent=2)+'\n')
        os.chown(cfg/'deployment.json',uid,gid); (cfg/'deployment.json').chmod(0o640)
        unit.write_text(f'''[Unit]\nDescription=Independent Verdaccio registry ({name})\nAfter=network.target\n[Service]\nType=simple\nUser={username}\nGroup={username}\nUMask=0077\nEnvironment=VERDACCIO_PUBLIC_URL={verdaccio_public_url(s)}\nExecStart={program}/current/node-v{NODE}-linux-x64/bin/node {program}/current/node_modules/verdaccio/bin/verdaccio --config {config}\nRestart=on-failure\nRestartSec=3\nNoNewPrivileges=true\nProtectSystem=strict\nReadWritePaths={data}\n[Install]\nWantedBy=multi-user.target\n''')
        run('systemctl','daemon-reload')
        run('systemctl','enable','--now',name)
        if a.action == 'update': run('systemctl','restart',name)
        healthy(name,listen,port)
    elif a.action == 'restart':
        run('systemctl','restart',name)
        healthy(name,listen,port)
    elif a.action == 'backup':
        if not a.backup_file: fail('backup-file required')
        if not config.is_file(): fail('installation missing')
        if Path(a.backup_file).exists(): fail('backup file already exists')
        run('systemctl','stop',name)
        try:
            fd = os.open(a.backup_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as output, tarfile.open(fileobj=output,mode='w:gz') as tar:
                tar.add(cfg,arcname='config',recursive=True)
                tar.add(data,arcname='data',recursive=True)
        except BaseException:
            Path(a.backup_file).unlink(missing_ok=True)
            raise
        finally: run('systemctl','start',name)
        healthy(name,listen,port)
    elif a.action == 'restore':
        if not a.backup_file or cfg.exists() or data.exists(): fail('restore requires unused config/data paths and backup-file')
        try: pw = account(name)
        except KeyError: fail('restore requires precreated isolated service account')
        with tarfile.open(a.backup_file,'r:gz') as tar:
            members=tar.getmembers()
            if any(not (m.isfile() or m.isdir()) or not (m.name in ('config','data') or m.name.startswith('config/') or m.name.startswith('data/')) for m in members): fail('unsafe backup')
            tmp=Path(tempfile.mkdtemp())
            try:
                for member in members:
                    if not (tmp/member.name).resolve().is_relative_to(tmp.resolve()): fail('unsafe backup path')
                tar.extractall(tmp)
                shutil.move(tmp/'config',cfg); shutil.move(tmp/'data',data)
                run('chown','-R',f'{pw.pw_uid}:{pw.pw_gid}',str(cfg),str(data))
            finally: shutil.rmtree(tmp)
        print('restore copied to isolated paths; update deployment specification before starting')

if __name__ == '__main__': main()
