#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import base64
import hashlib
import importlib.util
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import sys
import shlex
import threading
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[5]
spec = importlib.util.spec_from_file_location('verdaccio_remote', ROOT / 'engineering/release/registry/remote.py')
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


def specification(root, suffix='registry'):
    return {'name': 'icode-' + suffix, 'version': remote.VERSION, 'node_version': remote.NODE,
            'config_dir': str(root / suffix / 'config'), 'data_dir': str(root / suffix / 'data'),
            'program_dir': str(root / suffix / 'program'), 'listen_host': '127.0.0.1',
            'listen_port': 14873, 'public_url': 'http://127.0.0.1:14873', 'max_body_size_mb': 512,
            'trusted_github_ids': ['990000001', '990000002'], 'promotion_github_ids': ['990000002']}


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='verdaccio-script-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.config = specification(self.root)
        self.spec_file = self.root / 'spec.json'
        self.spec_file.write_text(json.dumps(self.config))
        self.bundle = self.root / 'bundle.tar.gz'
        self.enterContext(patch.object(remote, 'NODE_FILES', {
            'bin/node': hashlib.sha256(b'controlled-runtime-fixture').hexdigest(),
            'LICENSE': hashlib.sha256(b'Node license fixture').hexdigest(),
        }))
        self.write_bundle()
        self.units = self.root / 'units'
        self.units.mkdir()
        self.commands = []
        self.node_version = 'v' + remote.NODE
        for target, value in [('SYSTEMD_UNITS', self.units), ('account', lambda _: SimpleNamespace(pw_uid=1000, pw_gid=1000)),
                              ('healthy', lambda *_: None), ('run', lambda *args: self.commands.append(args))]:
            self.enterContext(patch.object(remote, target, value))
        self.enterContext(patch.object(remote.os, 'geteuid', return_value=0, create=True))
        self.enterContext(patch.object(remote.os, 'chown'))
        self.enterContext(patch.object(remote.platform, 'system', return_value='Linux'))
        self.enterContext(patch.object(remote.platform, 'machine', return_value='x86_64'))
        self.enterContext(patch.object(remote.subprocess, 'check_output', side_effect=self.check_output))

    def write_bundle(self, include_storage=True, extra=None):
        sbom = {'bomFormat': 'CycloneDX', 'components': [
            {'name': 'node', 'version': remote.NODE, 'hashes': [{'alg': 'SHA-256', 'content': remote.NODE_FILES['bin/node']}]},
            {'name': 'Node.js LICENSE', 'hashes': [{'alg': 'SHA-256', 'content': remote.NODE_FILES['LICENSE']}]},
        ]}
        entries = [('LICENSE', b'project license'), ('NOTICE', b'Node license fixture'), ('sbom.cdx.json', json.dumps(sbom).encode()),
                   (f'node-v{remote.NODE}-linux-x64/LICENSE', b'Node license fixture'),
                   ('node_modules/verdaccio/package.json', json.dumps({'version': remote.VERSION}).encode()),
                   ('plugins/verdaccio-teams-publish-guard/index.cjs', (ROOT / 'engineering/release/registry/plugins/verdaccio-teams-publish-guard/index.cjs').read_bytes()),
                   (f'node-v{remote.NODE}-linux-x64/bin/node', b'controlled-runtime-fixture')]
        if extra:
            entries.append((f'node-v{remote.NODE}-linux-x64/{extra}', b'unexpected'))
        if include_storage:
            path = 'plugins/verdaccio-teams-local-storage/index.cjs'
            entries.append((path, (ROOT / 'engineering/release/registry' / path).read_bytes()))
        with tarfile.open(self.bundle, 'w:gz') as archive:
            for name, data in entries:
                item = tarfile.TarInfo(name)
                item.size = len(data)
                archive.addfile(item, io.BytesIO(data))
        self.digest = hashlib.sha256(self.bundle.read_bytes()).hexdigest()

    def check_output(self, args, **_):
        if args[-1] == '--version':
            return self.node_version + '\n'
        return Path(args[-1]).read_text()

    def execute(self, action, *args):
        command = ['remote.py', action, '--spec', str(self.spec_file), *args]
        if action in ('install', 'update'):
            command += ['--bundle', str(self.bundle), '--sha256', self.digest]
        with patch.object(sys, 'argv', command):
            remote.main()

    def test_specification_rejects_invalid_boundaries(self):
        for change in [{'data_dir': self.config['config_dir'] + '/nested'}, {'config_dir': '/'},
                       {'listen_host': '0.0.0.0'}, {'listen_port': '14873'}, {'version': 'latest'},
                       {'public_url': 'https://user:password@example.com'}, {'max_body_size_mb': 0},
                       {'max_body_size_mb': True}, {'public_url': 'https://registry.example.test/npm/'}]:
            with self.subTest(change=change), self.assertRaises(SystemExit):
                remote.validate_spec({**self.config, **change})
        for github_ids in (None, [], ['not-an-id'], ['990000001', '990000001']):
            with self.subTest(trusted_github_ids=github_ids), self.assertRaises(SystemExit):
                remote.validate_spec({**self.config, 'trusted_github_ids': github_ids})

    def test_test_registry_selects_environment_and_disables_promotion(self):
        configured = {**self.config, 'publication_environment': 'test', 'promotion_github_ids': []}
        self.assertEqual(remote.validate_spec(configured), configured)
        rendered = json.loads(remote.render_config(configured))
        self.assertEqual(rendered['teams_publication_environment'], 'test')
        self.assertEqual(json.loads(remote.render_config(self.config))['teams_publication_environment'], 'main')
        for github_ids in ([], ['990000001']):
            test_config = {**configured, 'trusted_github_ids': github_ids}
            self.assertEqual(remote.validate_spec(test_config), test_config)
            self.assertEqual(json.loads(remote.render_config(test_config))['teams_trusted_github_ids'], github_ids)
        omitted_ids = {key: value for key, value in configured.items() if key != 'trusted_github_ids'}
        self.assertEqual(json.loads(remote.render_config(omitted_ids))['teams_trusted_github_ids'], [])
        for github_ids in (None, ['not-an-id'], ['990000001', '990000001'], [{}]):
            with self.subTest(test_trusted_github_ids=github_ids), self.assertRaises(SystemExit):
                remote.validate_spec({**configured, 'trusted_github_ids': github_ids})
        with self.assertRaisesRegex(SystemExit, 'disable production promotion'):
            remote.validate_spec({**configured, 'promotion_github_ids': ['990000002']})
        for invalid in [None, {}, 'prod', 'latest', True]:
            with self.subTest(environment=invalid), self.assertRaisesRegex(SystemExit, 'publication environment'):
                remote.validate_spec({**configured, 'publication_environment': invalid})
        with self.assertRaisesRegex(SystemExit, 'obsolete TEST'):
            remote.validate_spec({**configured, 'publication_test_executor': {'ref': 'refs/heads/main', 'sha': 'a' * 40}})

    def test_private_scope_has_disjoint_publication_and_read_accounts(self):
        private = {'teams-private-lab': {'publisher': 'lab-publisher', 'reader': 'lab-reader'}}
        configured = {**self.config, 'publication_environment': 'test', 'promotion_github_ids': [],
                      'registry_publishers': ['product-ci'], 'private_plugin_publishers': private}
        packages = json.loads(remote.render_config(configured))['packages']
        self.assertEqual(packages['@teams-private-lab/plugins'],
                         {'access': ['lab-reader', 'lab-publisher'], 'publish': ['lab-publisher'], 'unpublish': []})
        self.assertEqual(packages['@teams-private-*/*'], {'access': [], 'publish': [], 'unpublish': []})
        for pattern in ('@*/*', '**'):
            self.assertEqual(packages[pattern]['publish'], ['product-ci'])
        for change in [{'publication_environment': 'main'}, {'registry_publishers': None},
                       {'registry_publishers': ['lab-publisher']}, {'registry_publishers': ['lab-reader']},
                       {'private_plugin_publishers': {'teams-private-other': private['teams-private-lab'], **private}},
                       {'private_plugin_publishers': {'teams-private-lab': {'publisher': 'same', 'reader': 'same'}}}]:
            with self.subTest(change=change), self.assertRaises(SystemExit):
                remote.validate_spec({**configured, **change})

    def test_main_private_scope_separates_promotion_from_publication(self):
        roles = {'publisher': 'lab-publisher', 'reader': 'lab-reader', 'promoter': 'lab-promoter'}
        config = {**self.config, 'publication_environment': 'main', 'registry_publishers': ['product-ci'],
                  'private_plugin_publishers': {'teams-private-lab': roles}}
        packages = json.loads(remote.render_config(config))['packages']
        self.assertEqual(packages['@teams-private-lab/plugins'],
                         {'access': ['lab-reader', 'lab-publisher', 'lab-promoter'], 'publish': ['lab-publisher'], 'unpublish': []})
        self.assertEqual(packages['@teams-private-lab/promotions'],
                         {'access': ['lab-reader', 'lab-promoter'], 'publish': ['lab-promoter'], 'unpublish': []})
        for change in [{'publication_environment': 'test', 'promotion_github_ids': []}, {'registry_publishers': ['lab-promoter']},
                       {'private_plugin_publishers': {'teams-private-lab': {**roles, 'promoter': 'lab-publisher'}}}]:
            with self.subTest(change=change), self.assertRaises(SystemExit):
                remote.validate_spec({**config, **change})

    def test_blank_install_repeat_update_preserves_auth_and_storage(self):
        self.execute('install')
        self.assertIn('Environment=VERDACCIO_PUBLIC_URL=http://127.0.0.1:14873/\n', (self.units / 'icode-registry.service').read_text())
        config = Path(self.config['config_dir']) / 'config.yaml'
        rendered = json.loads(config.read_text())
        self.assertEqual(rendered['uplinks'], {})
        self.assertEqual(rendered['store'], {'teams-local-storage': {}})
        self.assertEqual(rendered['auth']['htpasswd']['max_users'], -1)
        self.assertEqual(rendered['packages']['@*/*']['publish'], '$authenticated')
        self.assertEqual(rendered['packages']['@*/*']['unpublish'], [])
        self.assertEqual(rendered['max_body_size'], '512mb')
        data = Path(self.config['data_dir'])
        (data / 'htpasswd').write_text('persistent-test-credential')
        (data / 'storage').mkdir()
        (data / 'storage' / 'package').write_bytes(b'immutable package bytes')
        self.execute('install')
        self.config['public_url'] = 'https://registry.example.test/npm'
        self.config['max_body_size_mb'] = 1024
        self.spec_file.write_text(json.dumps(self.config))
        with self.assertRaisesRegex(SystemExit, 'use update'):
            self.execute('install')
        self.execute('update')
        self.assertEqual((data / 'htpasswd').read_text(), 'persistent-test-credential')
        self.assertEqual((data / 'storage' / 'package').read_bytes(), b'immutable package bytes')
        self.assertEqual(json.loads(config.read_text())['max_body_size'], '1024mb')
        self.assertIn('Environment=VERDACCIO_PUBLIC_URL=https://registry.example.test/npm/\n', (self.units / 'icode-registry.service').read_text())
        self.assertIn(('systemctl', 'restart', 'icode-registry'), self.commands)

    def test_update_refuses_missing_authentication_instead_of_recreating_it(self):
        self.execute('install')
        authentication = Path(self.config['data_dir']) / 'htpasswd'
        authentication.unlink()
        for action in ('install', 'update'):
            with self.assertRaisesRegex(SystemExit, 'authentication file missing'):
                self.execute(action)
        self.assertFalse(authentication.exists())

    def test_bundled_tools_and_modified_license_never_activate(self):
        for member in ('lib/node_modules/npm/index.js', 'bin/npx', 'include/node/node.h', 'LICENSE'):
            with self.subTest(member=member):
                self.write_bundle(extra=member)
                with self.assertRaisesRegex(SystemExit, 'unexpected Node|Node runtime file checksum'):
                    self.execute('install')
                self.assertFalse((Path(self.config['program_dir']) / 'current').exists())

    def test_reused_program_checks_sbom_and_installed_binary(self):
        self.execute('install')
        current = Path(self.config['program_dir']) / 'current'
        (current/'sbom.cdx.json').write_text('{"bomFormat":"CycloneDX","components":[]}')
        with self.assertRaisesRegex(SystemExit, 'SBOM checksum mismatch'):
            self.execute('update')
        (current/f'node-v{remote.NODE}-linux-x64/bin/node').write_bytes(b'wrong executable')
        with self.assertRaisesRegex(SystemExit, 'Node runtime file checksum mismatch'):
            self.execute('install')

    def test_wrong_node_and_bundle_digest_never_activate(self):
        self.node_version = 'v20.0.0'
        with self.assertRaisesRegex(SystemExit, 'Node bundle version mismatch'):
            self.execute('install')
        self.assertFalse((Path(self.config['program_dir']) / 'current').exists())
        self.digest = '0' * 64
        with self.assertRaisesRegex(SystemExit, 'bundle sha256 mismatch'):
            self.execute('install')
        self.assertFalse((self.units / 'icode-registry.service').exists())

    def test_missing_bounded_package_storage_never_activates(self):
        self.write_bundle(include_storage=False)
        with self.assertRaisesRegex(SystemExit, 'bounded package index missing from bundle'):
            self.execute('install')
        self.assertFalse((Path(self.config['program_dir']) / 'current').exists())
        self.assertFalse((self.units / 'icode-registry.service').exists())
        self.assertFalse(any(command[:2] == ('systemctl', 'restart') for command in self.commands))

    def test_backup_restore_into_unused_paths_preserves_credentials_and_refuses_overwrite(self):
        self.execute('install')
        data = Path(self.config['data_dir'])
        (data / 'htpasswd').write_text('persistent-test-credential')
        (data / 'storage').mkdir()
        (data / 'storage' / 'immutable.tgz').write_bytes(b'published bytes')
        backup = self.root / 'backup.tar.gz'
        self.execute('backup', '--backup-file', str(backup))
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
        self.assertIn(('systemctl', 'stop', 'icode-registry'), self.commands)
        self.assertIn(('systemctl', 'start', 'icode-registry'), self.commands)
        self.config = specification(self.root, 'restored')
        (self.root / 'restored').mkdir()
        self.spec_file.write_text(json.dumps(self.config))
        self.execute('restore', '--backup-file', str(backup))
        restored = Path(self.config['data_dir'])
        self.assertEqual((restored / 'htpasswd').read_text(), 'persistent-test-credential')
        self.assertEqual((restored / 'storage' / 'immutable.tgz').read_bytes(), b'published bytes')
        with self.assertRaisesRegex(SystemExit, 'unused config/data'):
            self.execute('restore', '--backup-file', str(backup))


class AcceptanceTests(unittest.TestCase):
    def test_exact_versions_origin_and_integrity(self):
        helper_spec = importlib.util.spec_from_file_location('verdaccio_acceptance', Path(__file__).with_name('verdaccio-acceptance.py'))
        helper = importlib.util.module_from_spec(helper_spec)
        helper_spec.loader.exec_module(helper)
        archives = {}
        for version in ('1.0.0', '1.1.0'):
            stream = io.BytesIO()
            content = f'# Probe {version}\n'.encode()
            with tarfile.open(fileobj=stream, mode='w:gz') as archive:
                item = tarfile.TarInfo('package/SKILL.md')
                item.size = len(content)
                archive.addfile(item, io.BytesIO(content))
            archives[version] = stream.getvalue()
        class Handler(BaseHTTPRequestHandler):
            defect = None
            def log_message(self, *_): pass
            def do_GET(self):
                base = f'http://127.0.0.1:{self.server.server_port}'
                if self.path.endswith('skill-probe'):
                    versions = {version: {'dist': {'tarball': base + '/' + version + '.tgz',
                                'integrity': 'sha512-' + base64.b64encode(hashlib.sha512(content).digest()).decode()}}
                                for version, content in archives.items()}
                    if self.defect == 'origin': versions['1.1.0']['dist']['tarball'] = 'http://wrong.example/1.1.0.tgz'
                    if self.defect == 'integrity': versions['1.1.0']['dist']['integrity'] = 'sha512-invalid'
                    content = json.dumps({'versions': versions}).encode()
                else:
                    content = archives[self.path[1:-4]]
                self.send_response(200)
                self.end_headers()
                self.wfile.write(content)
        with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}'
                helper.accept(url, '@icode-verdaccio-acceptance/skill-probe')
                for defect in ('origin', 'integrity'):
                    Handler.defect = defect
                    with self.assertRaisesRegex(ValueError, 'explicit registry|integrity mismatch'):
                        helper.accept(url, '@icode-verdaccio-acceptance/skill-probe')
            finally:
                server.shutdown()
                thread.join()

    def test_ssh_staging_and_remote_arguments_are_isolated_and_quoted(self):
        sys.path.insert(0, str(ROOT / 'engineering/release/registry'))
        self.addCleanup(lambda: sys.path.remove(str(ROOT / 'engineering/release/registry')))
        module_spec = importlib.util.spec_from_file_location('verdaccio_deploy', ROOT / 'engineering/release/registry/deploy.py')
        deploy = importlib.util.module_from_spec(module_spec)
        module_spec.loader.exec_module(deploy)
        with tempfile.TemporaryDirectory(prefix='verdaccio-ssh-') as tmp:
            root = Path(tmp).resolve()
            spec_file = root / 'spec with spaces.json'
            spec_file.write_text(json.dumps(specification(root)))
            args = ['deploy.py', 'backup', '--host', 'registry.example.test', '--spec', str(spec_file),
                    '--backup-file', '/secure/backup with spaces;literal.tar.gz']
            with patch.object(sys, 'argv', args), patch.object(deploy.subprocess, 'check_output', return_value='/tmp/icode-verdaccio.12345678\n'), patch.object(deploy.subprocess, 'run') as run:
                deploy.main()
            commands = [call.args[0] for call in run.call_args_list]
            remote_command = shlex.split(commands[-2][-1])
            self.assertEqual(remote_command[-1], '/secure/backup with spaces;literal.tar.gz')
            self.assertEqual(remote_command[1], '/tmp/icode-verdaccio.12345678/remote.py')
            self.assertEqual(shlex.split(commands[-1][-1]), ['rm', '-rf', '--', '/tmp/icode-verdaccio.12345678'])


class PublicationHealthTests(unittest.TestCase):
    def test_health_requires_persistent_catalog_compare_and_set_contract(self):
        class Handler(BaseHTTPRequestHandler):
            contract = {'schemaVersion': 1, 'releaseFormat': 2, 'samePackageWrite': 'exclusive', 'storageOwners': 1,
                        'catalogCommit': 'compare-and-set', 'environmentAdmission': 'workflow-separated-v1', 'catalogStorage': 'batches-v1',
                        'deploymentMaterials': 'trusted-publication-v1', 'installationPlans': 'trusted-publication-v1', 'catalogDiscovery': 'batches-v1'}

            def log_message(self, *_):
                pass

            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(self.contract if self.path.endswith('teams-publication-contract') else {}).encode())

        with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with patch.object(remote.subprocess, 'run', return_value=SimpleNamespace(returncode=0)):
                    remote.healthy('isolated-fixture', '127.0.0.1', server.server_port)
                    for field in ('environmentAdmission', 'releaseFormat', 'catalogCommit', 'deploymentMaterials', 'installationPlans', 'catalogDiscovery'):
                        value = Handler.contract.pop(field)
                        with self.subTest(field=field), self.assertRaisesRegex(SystemExit, 'publication guard contract mismatch'):
                            remote.healthy('isolated-fixture', '127.0.0.1', server.server_port)
                        Handler.contract[field] = value
            finally:
                server.shutdown()
                thread.join()


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--render-config':
        print(remote.render_config(json.loads(Path(sys.argv[2]).read_text())))
    elif len(sys.argv) == 3 and sys.argv[1] == '--render-public-url':
        print(remote.verdaccio_public_url(json.loads(Path(sys.argv[2]).read_text())))
    else:
        unittest.main()
