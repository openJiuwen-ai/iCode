# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import hashlib
import io
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import tarfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True

ARCHIVE_STORAGE = Path(__file__).resolve().parents[3] / 'release/archive/archive_storage.py'
spec = importlib.util.spec_from_file_location('archive_storage', ARCHIVE_STORAGE)
storage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(storage)


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / 'archive'
        (self.root / 'releases').mkdir(parents=True)
        (self.root / 'sha256').mkdir()
        self.now = time.time()
        self.snapshot = {'schema': 1, 'observed_at': self.now, 'environments': {'prod': 0, 'test': 0}, 'versions': [], 'hashes': []}
        self.state = {'schema': 1, 'candidates': {}}

    def release(self, component, version, days=60, extra=None):
        directory = self.root / 'releases' / component / version
        directory.mkdir(parents=True)
        payload = f'{component}/{version}'.encode()
        digest = hashlib.sha256(payload).hexdigest()
        blob = self.root / 'sha256' / digest
        blob.write_bytes(payload)
        os.link(blob, directory / 'artifact.bin')
        metadata = {'componentId': component, 'version': version, 'sha256': digest, 'artifact': 'artifact.bin'}
        metadata.update(extra or {})
        (directory / 'manifest.json').write_text(json.dumps(metadata))
        for path in [directory, *directory.iterdir(), blob]:
            os.utime(path, (self.now - days * storage.DAY,) * 2)
        return digest

    def run_plan(self, elapsed=0):
        snapshot = {**self.snapshot, 'observed_at': self.now + elapsed * storage.DAY}
        return storage.plan(self.root, snapshot, self.state, self.now + elapsed * storage.DAY)

    def apply(self, report, elapsed=0):
        storage.execute(self.root, report, self.now + elapsed * storage.DAY)
        self.state = storage.read_json(self.root / '.storage/state.json')

    def test_batch_retirement_withdraws_and_restores_the_complete_marker(self):
        version = '1.0.0-test.1'
        for component in ['one', 'two']:
            self.release(component, version)
        marker = {'schemaVersion': 1, 'scope': 'components', 'version': version,
                  'sourceCommit': 'a' * 40, 'components': ['one', 'two'], 'files': []}
        content = json.dumps(marker).encode()
        name = hashlib.sha256(content).hexdigest() + '.json'
        (self.root / 'batches').mkdir()
        (self.root / 'batches' / name).write_bytes(content)
        self.apply(self.run_plan())
        self.apply(self.run_plan(8), 8)
        self.assertFalse((self.root / 'batches' / name).exists())
        self.assertTrue((self.root / '.storage/retired-batches' / name).exists())
        self.snapshot['versions'] = [version]
        self.apply(self.run_plan(9), 9)
        self.assertTrue((self.root / 'batches' / name).exists())
        (self.root / 'batches' / name).rename(self.root / '.storage/retired-batches' / name)
        self.apply(self.run_plan(10), 10)
        self.assertTrue((self.root / 'batches' / name).exists())
        for component in ['one', 'two']:
            self.assertTrue((self.root / 'releases' / component / version).exists())

    def test_stable_minimum_and_recent_versions_and_registered_old_clients(self):
        for version in ['1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0']:
            self.release('core', version)
        self.release('core', '0.9.0', days=10)
        self.release('core', '0.8.0-test.1', days=10)
        self.release('core', '0.8.0-test.2', days=2)
        self.snapshot['versions'] = ['1.0.0']
        report = self.run_plan()
        self.assertEqual(report['candidate_releases'], ['core/0.8.0-test.1', 'core/2.0.0'])
        self.assertEqual(report['delete_releases'], [])

    def test_live_combination_pins_reused_release_through_gc(self):
        digest = self.release('core', '1.0.0-test.1')
        self.release('other', '1.0.0-test.2')
        marker = {'schemaVersion': 1, 'scope': 'core', 'version': '2.0.0-test.1',
                  'sourceCommit': 'a' * 40, 'components': [], 'files': [],
                  'combination': {'members': [{'componentId': 'core', 'version': '1.0.0-test.1'}]}}
        content = json.dumps(marker).encode()
        (self.root / 'batches').mkdir()
        (self.root / 'batches' / (hashlib.sha256(content).hexdigest() + '.json')).write_bytes(content)
        first = self.run_plan()
        self.assertNotIn('core/1.0.0-test.1', first['candidate_releases'])
        self.assertIn('other/1.0.0-test.2', first['candidate_releases'])
        self.apply(first)
        second = self.run_plan(8)
        self.assertNotIn('core/1.0.0-test.1', second['retire_releases'])
        self.assertNotIn(digest, second['delete_blobs'])

    def test_retirement_grace_and_new_reference_restore_then_blob_grace(self):
        digest = self.release('core', '1.0.0-test.1')
        self.apply(self.run_plan())
        report = self.run_plan(8)
        self.assertEqual(report['retire_releases'], ['core/1.0.0-test.1'])
        self.assertEqual(report['delete_blobs'], [])
        self.apply(report, 8)
        self.snapshot['versions'] = ['1.0.0-test.1']
        report = self.run_plan(9)
        self.assertEqual(report['restore_releases'], ['core/1.0.0-test.1'])
        self.apply(report, 9)
        self.assertTrue((self.root / 'releases/core/1.0.0-test.1').exists())
        self.snapshot['versions'] = []
        self.apply(self.run_plan(10), 10)
        self.apply(self.run_plan(18), 18)
        self.apply(self.run_plan(26), 26)
        self.assertFalse((self.root / 'releases/core/1.0.0-test.1').exists())
        self.assertTrue((self.root / 'sha256' / digest).exists())
        self.apply(self.run_plan(27), 27)
        self.assertEqual(self.run_plan(35)['delete_blobs'], [digest])
        self.assertTrue((self.root / '.storage/tombstones/core/1.0.0-test.1/deleted.json').exists())

    def test_bootstrap_bom_dependencies_and_hash_pins(self):
        digest = self.release('core', '1.0.0-test.1')
        self.release('platform', '2.0.0', extra={'components': [{'componentId': 'core', 'version': '1.0.0-test.1'}]})
        self.release('plugin', '1.0.0', extra={'dependencies': [{'componentId': 'dependency', 'version': '1.0.0-test.1'}]})
        self.release('dependency', '1.0.0-test.1')
        self.release('dependency', '1.0.0-test.2')
        self.release('bootstrap', '3.0.0', extra={'platforms': {'linux': {'sha256': digest}}})
        self.assertEqual(self.run_plan()['candidate_releases'], [])
        external = self.release('external', '9.0.0-test.1')
        self.snapshot['hashes'] = [external]
        self.assertIn('external/9.0.0-test.1', self.run_plan()['kept_releases'])

    def test_orphans_wait_and_references_cancel_observation(self):
        blob = self.root / 'sha256' / ('a' * 64)
        blob.write_bytes(b'orphan')
        os.utime(blob, (self.now - 30 * storage.DAY,) * 2)
        self.apply(self.run_plan())
        self.assertEqual(self.run_plan(8)['delete_blobs'], ['a' * 64])
        self.snapshot['hashes'] = ['a' * 64]
        self.apply(self.run_plan(8), 8)
        self.snapshot['hashes'] = []
        self.assertEqual(self.run_plan(9)['delete_blobs'], [])

    def test_broken_missing_stale_inputs_and_symlinks_fail_closed(self):
        self.release('core', '1.0.0-test.1')
        for snapshot in [{**self.snapshot, 'observed_at': self.now - 301}, {**self.snapshot, 'environments': {'prod': 0}}]:
            with self.assertRaises(ValueError): storage.plan(self.root, snapshot, self.state, self.now)
        path = self.root / 'releases/core/1.0.0-test.1/manifest.json'
        path.write_text('{broken')
        with self.assertRaises(json.JSONDecodeError): self.run_plan()
        path.unlink(); path.symlink_to('/etc/passwd')
        with self.assertRaisesRegex(ValueError, 'Unsupported archive entry'): self.run_plan()

    def test_publish_lock_is_exclusive(self):
        with storage.archive_lock(self.root):
            with self.assertRaises(BlockingIOError):
                with storage.archive_lock(self.root): pass

    def test_staging_requires_terminal_marker_and_age(self):
        parent = Path(self.temporary.name)
        unfinished = parent / 'icode-artifacts-100-1'; unfinished.mkdir()
        finished = parent / 'icode-artifacts-101-1'; finished.mkdir()
        marker = finished / '.finished'; marker.touch()
        self.assertEqual(storage.staging_plan(parent, self.now)['delete_staging'], [])
        os.utime(marker, (self.now - 2 * storage.DAY,) * 2)
        report = storage.staging_plan(parent, self.now)
        self.assertEqual(report['delete_staging'], [str(finished)])
        self.assertEqual(report['unfinished_staging'], [str(unfinished)])

    def test_collection_includes_both_environments_offline_clients_business_and_local_catalog(self):
        deploy = Path(self.temporary.name) / 'deploy'
        state = Path(self.temporary.name) / 'state'
        catalog = Path(self.temporary.name) / 'catalog'; catalog.mkdir()
        (catalog / 'manifest.json').write_text('{"version":"4.0.0-test.1"}')
        for env in ['prod', 'test']:
            current = deploy / env / 'deployments/2.0.0'; current.mkdir(parents=True)
            (current / 'server-install.json').write_text('{"version":"2.0.0"}')
            (deploy / env / 'current').symlink_to(current)
            (deploy / env / 'stack.env').write_text(f'ICODE_RELEASE_ROOT={catalog}\nSECRET=do-not-export\n')
            control = state / env / 'control'; control.mkdir(parents=True)
            (control / 'server.json').write_text(json.dumps({'nodes': [{'health': 'offline', 'credentialHash': 'b' * 64, 'components': [{'version': '1.0.0'}]}],
                'rollouts': [], 'featureRollouts': [], 'serverDeployments': [], 'hostDeployments': [], 'users': [{'password': 'do-not-export'}]}))
            business = state / env / 'business/server-components'; business.mkdir(parents=True)
            (business / 'active.json').write_text('[{"version":"3.0.0","previousVersion":"2.1.0"}]')
        result = storage.collect(deploy, state)
        self.assertEqual(result['versions'], ['1.0.0', '2.0.0', '2.1.0', '3.0.0', '4.0.0-test.1'])
        self.assertNotIn('do-not-export', json.dumps(result))
        self.assertNotIn('b' * 64, json.dumps(result))
        (state / 'test/control/server.json').unlink()
        with self.assertRaises(FileNotFoundError): storage.collect(deploy, state)

    def test_backup_failure_prevents_gc_and_state_changes(self):
        self.release('core', '1.0.0-test.1')
        config = {'root': str(self.root), 'peer': {}, 'writers_use_lock': True,
                  'chrys_root': '/unused', 'staging_root': self.temporary.name}
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps(self.snapshot).encode())
        with patch.object(storage, 'ssh_args', return_value=['ssh']), patch.object(storage.subprocess, 'run', return_value=result), \
                patch.object(storage, 'backup', side_effect=RuntimeError('backup failed')):
            with self.assertRaisesRegex(RuntimeError, 'backup failed'): storage.maintain(config, True)
        self.assertFalse((self.root / '.storage/state.json').exists())

    @patch.object(storage.shutil, 'disk_usage', return_value=SimpleNamespace(free=10 * 1024 ** 3))
    def test_backup_receiver_validates_stream_preserves_old_backups_on_failure_and_rotates(self, disk_usage):
        destination = Path(self.temporary.name) / 'backups'; destination.mkdir()
        for i in range(7): (destination / f'{1000000000000000000 + i}-{"a" * 64}.tar.gz').write_bytes(b'old-backup')
        with patch.object(storage.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(b'bad-gzip'))):
            with self.assertRaises(subprocess.CalledProcessError): storage.receive_backup(destination)
        self.assertEqual(len(list(destination.glob('*.tar.gz'))), 7)
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode='w:gz') as tar:
            entry = tarfile.TarInfo('icode-artifacts/example'); entry.size = 4
            tar.addfile(entry, io.BytesIO(b'data'))
        raw = stream.getvalue()
        with patch.object(storage.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(raw))):
            receipt = storage.receive_backup(destination)
        self.assertEqual(receipt['sha256'], hashlib.sha256(raw).hexdigest())
        self.assertEqual(receipt['bytes'], len(raw))
        self.assertEqual(len(list(destination.glob('*.tar.gz'))), 7)
        with patch.object(storage.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(raw))), \
                patch.object(storage.shutil, 'disk_usage', return_value=SimpleNamespace(free=5 * 1024 ** 3)):
            with self.assertRaisesRegex(ValueError, '5 GiB'): storage.receive_backup(destination)
        self.assertEqual(len(list(destination.glob('*.tar.gz'))), 7)
        self.assertEqual(list(destination.glob('.upload-*')), [])

    def test_peer_rejects_arbitrary_ssh_commands(self):
        result = subprocess.run([sys.executable, str(ARCHIVE_STORAGE), 'peer'],
                                env={**os.environ, 'SSH_ORIGINAL_COMMAND': 'id'}, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsupported Archive peer command', result.stderr)
        self.assertEqual(result.stdout, '')

    @patch.object(storage.shutil, 'disk_usage', return_value=SimpleNamespace(free=10 * 1024 ** 3))
    def test_backup_releases_publish_and_chrys_locks_before_network_transfer(self, disk_usage):
        self.release('core', '1.0.0')
        chrys = Path(self.temporary.name) / 'chrys'; chrys.mkdir()
        actual_run = subprocess.run
        def run(command, **kwargs):
            if command[0] == 'tar': return actual_run(command, **kwargs)
            self.assertEqual(command, ['ssh', 'backup'])
            with storage.archive_lock(self.root):
                self.assertFalse((chrys / 'releases' / '.sync.lock').exists())
            data = kwargs['stdin'].read()
            return subprocess.CompletedProcess(command, 0, stdout=json.dumps({
                'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}).encode())
        with patch.object(storage, 'ssh_args', return_value=['ssh']), patch.object(storage.subprocess, 'run', side_effect=run):
            receipt = storage.backup(self.root, chrys, {})
        self.assertEqual(receipt['archive_signature'], storage.archive_signature(self.root))
        disk_usage.return_value = SimpleNamespace(free=5 * 1024 ** 3)
        with patch.object(storage.subprocess, 'run') as transfer:
            with self.assertRaisesRegex(ValueError, 'Insufficient local backup headroom'):
                storage.backup(self.root, chrys, {})
            transfer.assert_not_called()
        self.assertFalse((chrys / 'releases' / '.sync.lock').exists())

    def test_backup_reclaims_a_sync_lock_left_by_a_killed_holder(self):
        self.release('core', '1.0.0')
        chrys = Path(self.temporary.name) / 'chrys'; chrys.mkdir()
        finished = subprocess.Popen([sys.executable, '-c', 'pass']); finished.wait()
        lock = chrys / 'releases' / '.sync.lock'
        lock.mkdir(parents=True)
        (lock / 'owner.json').write_text(json.dumps({'pid': finished.pid}), encoding='utf-8')
        actual_run = subprocess.run
        def run(command, **kwargs):
            if command[0] == 'tar': return actual_run(command, **kwargs)
            data = kwargs['stdin'].read()
            return subprocess.CompletedProcess(command, 0, stdout=json.dumps({
                'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}).encode())
        with patch.object(storage, 'ssh_args', return_value=['ssh']), patch.object(storage.subprocess, 'run', side_effect=run):
            receipt = storage.backup(self.root, chrys, {})
        self.assertEqual(receipt['archive_signature'], storage.archive_signature(self.root))
        self.assertFalse(lock.exists())

    def test_backup_refuses_a_sync_lock_that_still_has_a_holder(self):
        self.release('core', '1.0.0')
        chrys = Path(self.temporary.name) / 'chrys'; chrys.mkdir()
        lock = chrys / 'releases' / '.sync.lock'
        lock.mkdir(parents=True)
        (lock / 'owner.json').write_text(json.dumps({'pid': os.getpid()}), encoding='utf-8')
        with patch.object(storage.subprocess, 'run') as transfer:
            with self.assertRaises(FileExistsError): storage.backup(self.root, chrys, {})
            transfer.assert_not_called()
        (lock / 'owner.json').unlink()
        with patch.object(storage.subprocess, 'run') as transfer:
            with self.assertRaises(FileExistsError): storage.backup(self.root, chrys, {})
            transfer.assert_not_called()
        storage.shutil.rmtree(lock)

    def test_backup_creates_the_release_root_of_a_chrys_archive_host_that_never_synced(self):
        self.release('core', '1.0.0')
        chrys = Path(self.temporary.name) / 'chrys'
        actual_run = subprocess.run
        def run(command, **kwargs):
            if command[0] == 'tar': return actual_run(command, **kwargs)
            data = kwargs['stdin'].read()
            return subprocess.CompletedProcess(command, 0, stdout=json.dumps({
                'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}).encode())
        with patch.object(storage, 'ssh_args', return_value=['ssh']), patch.object(storage.subprocess, 'run', side_effect=run):
            receipt = storage.backup(self.root, chrys, {})
        self.assertEqual(receipt['archive_signature'], storage.archive_signature(self.root))
        self.assertTrue((chrys / 'releases').is_dir())
        self.assertFalse((chrys / 'releases' / '.sync.lock').exists())

    def test_maintain_requires_the_chrys_root_its_releases_are_published_into(self):
        self.release('core', '1.0.0')
        config = {'root': str(self.root), 'peer': {}, 'writers_use_lock': True, 'staging_root': self.temporary.name}
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps(self.snapshot).encode())
        with patch.object(storage, 'ssh_args', return_value=['ssh']), patch.object(storage.subprocess, 'run', return_value=result), \
                patch.object(storage, 'backup') as backup:
            with self.assertRaisesRegex(ValueError, 'requires chrys_root'): storage.maintain(config, True)
            backup.assert_not_called()
        self.assertFalse((self.root / '.storage/state.json').exists())

    def test_publication_during_backup_aborts_deletion(self):
        self.release('core', '1.0.0-test.1')
        config = {'root': str(self.root), 'peer': {}, 'writers_use_lock': True,
                  'chrys_root': '/unused', 'staging_root': self.temporary.name}
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps(self.snapshot).encode())
        with patch.object(storage, 'ssh_args', return_value=['ssh']), patch.object(storage.subprocess, 'run', return_value=result), \
                patch.object(storage, 'backup', return_value={'archive_signature': 'old-inventory'}):
            with self.assertRaisesRegex(ValueError, 'Archive changed during backup transfer'): storage.maintain(config, True)
        self.assertFalse((self.root / '.storage/state.json').exists())


if __name__ == '__main__':
    unittest.main()
