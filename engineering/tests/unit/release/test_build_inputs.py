# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import importlib.util
import contextlib
from concurrent.futures import ThreadPoolExecutor
import io
import json
import os
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[4]
spec = importlib.util.spec_from_file_location('build_inputs', ROOT / 'engineering/release/build_inputs.py')
build_inputs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_inputs)


class PluginOutputComparison(unittest.TestCase):
    def setUp(self):
        with patch.dict(sys.modules, {'build_inputs': build_inputs}):
            comparison = runpy.run_path(str(ROOT / 'engineering/release/compare_plugin_outputs.py'))
        self.output_files = comparison['output_files']
        self.compare = comparison['compare']
        self.install_key = comparison['install_key']
        self.installed = comparison['installed_dependencies']
        self.prune = comparison['prune_installs']
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.cache = self.root / 'cache'
        self.cache.mkdir()
        self.source = self.root / 'source'
        self.source.mkdir()
        (self.source / 'package.json').write_text('{}')
        (self.source / 'package-lock.json').write_text('{"lockfileVersion":3,"packages":{}}')

    def test_plugin_proof_includes_tool_bytes_modes_membership_and_manifest_identity(self):
        targets = {'sample-server': '1.0.0'}
        with tempfile.TemporaryDirectory() as directory:
            dist = Path(directory)
            artifact = dist / 'server-artifact.json'
            artifact.write_text('{"componentId":"sample-server","version":"1.0.0"}')
            tool = dist / 'tools/tool'
            tool.parent.mkdir()
            tool.write_bytes(b'initial')
            original = self.output_files(dist, targets)
            self.assertEqual(self.output_files(dist, targets), original)
            tool.write_bytes(b'changed')
            self.assertNotEqual(self.output_files(dist, targets), original)
            tool.write_bytes(b'initial')
            if os.name != 'nt':
                tool.chmod(tool.stat().st_mode ^ 0o100)
                self.assertNotEqual(self.output_files(dist, targets), original)
            tool.unlink()
            self.assertNotEqual(self.output_files(dist, targets), original)
            with self.assertRaisesRegex(ValueError, 'identity'):
                self.output_files(dist, {'sample-server': '1.0.1'})
            artifact.unlink()
            with self.assertRaisesRegex(ValueError, 'did not produce'):
                self.output_files(dist, targets)

    def test_batch_separates_sibling_manifests_and_rejects_unowned_files(self):
        with tempfile.TemporaryDirectory() as directory:
            dist = Path(directory)
            shared = dist / 'plugins/sample'
            shared.mkdir(parents=True)
            client = shared / 'artifact.json'
            client.write_text('{"manifest":{"id":"sample","version":"1.0.0"}}')
            server = shared / 'server-artifact.json'
            server.write_text('{"componentId":"service","version":"2.0.0"}')
            targets = {'sample': '1.0.0', 'service': '2.0.0'}
            before = self.output_files(dist, targets)
            server.write_text('{"componentId":"service","version":"2.0.0","changed":true}')
            after = self.output_files(dist, targets)
            self.assertEqual(before['sample'], after['sample'])
            self.assertNotEqual(before['service'], after['service'])
            with self.assertRaisesRegex(ValueError, 'identity'):
                self.output_files(dist, {'sample': '1.0.0'})
            for extra in [shared / 'ambiguous', dist / 'unowned']:
                extra.write_bytes(b'unknown')
                with self.assertRaisesRegex(ValueError, 'unique owner'):
                    self.output_files(dist, targets)
                extra.unlink()
            server.write_bytes(client.read_bytes())
            with self.assertRaisesRegex(ValueError, 'identity'):
                self.output_files(dist, targets)

    def test_one_build_per_commit_preserves_independent_baselines_and_versions(self):
        source, first, second = ('a' * 40, 'b' * 40, 'c' * 40)
        targets = [
            {'componentId': 'one', 'version': '1.0.0', 'baselineCommit': first},
            {'componentId': 'two', 'version': '2.0.0', 'baselineCommit': first},
            {'componentId': 'three', 'version': '3.0.0', 'baselineCommit': second},
        ]
        builds = []
        installs = []

        def archive(commit, root):
            (root / 'engineering/release').mkdir(parents=True)
            (root / 'engineering/release/versions.json').write_text('{"deliveryVersion":"4.0.0"}')
            (root / 'commit').write_text(commit)

        def run(args, *, cwd, check, stdout, env=None):
            self.assertTrue(check)
            if args[0] in ('npm', 'npm.cmd'):
                installs.append((cwd / 'commit').read_text())
                (cwd / 'node_modules').mkdir()
                return
            self.assertEqual(args[:4], ['node', '--import', 'tsx', 'engineering/release/build/package.ts'])
            vendor_cache = Path(env['ICODE_LARK_CLI_TOOLS_CACHE'])
            self.assertEqual(vendor_cache.parent, cwd.parent)
            vendor_cache.mkdir(exist_ok=True)
            (vendor_cache / 'tool').write_bytes(b'tool')
            commit = (cwd / 'commit').read_text()
            plan = json.loads(Path(env['ICODE_RELEASE_PLAN_FILE']).read_text())
            builds.append((commit, plan['new']))
            for item in plan['new']:
                path = cwd / 'dist/server-plugins' / item['componentId']
                path.mkdir(parents=True)
                changed = item['componentId'] == 'two' and commit == source
                (path / 'artifact.json').write_text(json.dumps({**item, 'changed': changed}))

        cache_env = 'LOCALAPPDATA' if os.name == 'nt' else 'XDG_CACHE_HOME'
        with patch.dict(os.environ, {cache_env: str(self.cache)}), patch.object(subprocess, 'run', run), \
                patch.dict(self.compare.__globals__, {'archive': archive, 'install_key': lambda _: 'a' * 64}):
            os.environ.pop('ICODE_LARK_CLI_TOOLS_CACHE', None)
            result = self.compare(source, targets)
        self.assertEqual(installs, [source])
        planned = [{'componentId': item['componentId'], 'version': item['version']} for item in targets]
        self.assertEqual(builds, [(source, planned), (first, planned[:2]), (second, planned[2:])])
        self.assertEqual(result, {'one': True, 'two': False, 'three': True})

    def test_install_key_tracks_locked_dependencies_and_effective_install_environment(self):
        def key(runtime=b'node-a', config=b'{}', npm=b'11'):
            with patch.object(subprocess, 'check_output', side_effect=[runtime, config, npm]):
                return self.install_key(self.source)

        with patch.dict(os.environ, {'ESBUILD_BINARY_PATH': ''}):
            initial = key()
            self.assertNotEqual(initial, key(runtime=b'node-b'))
            self.assertNotEqual(initial, key(config=b'{"ignore-scripts":true}'))
            self.assertNotEqual(initial, key(npm=b'12'))
            (self.source / 'package-lock.json').write_text('{"lockfileVersion":3,"packages":{"node_modules/x":{"integrity":"a"}}}')
            locked = key()
            self.assertNotEqual(initial, locked)
            (self.source / 'package.json').write_text('{"dependencies":{"x":"1.0.0"}}')
            self.assertNotEqual(locked, key())
            (self.source / 'package-lock.json').write_text('{"lockfileVersion":3,"packages":{"node_modules/x":{"link":true}}}')
            self.assertIsNone(key())
            (self.source / 'package-lock.json').write_text('{"lockfileVersion":3,"packages":{}}')
            (self.source / 'package.json').write_text('{"scripts":{"prepare":"node build.js"}}')
            self.assertIsNone(key())

    def test_cached_install_is_exclusive_and_rejects_corruption_before_build(self):
        key = 'a' * 64
        entry = self.cache / key
        def install(*args, **kwargs):
            modules = self.source / 'node_modules'
            modules.mkdir()
            (modules / 'file').write_bytes(b'original')

        with patch.dict(self.compare.__globals__, {'install_key': lambda _: key}), \
                patch.object(subprocess, 'run', side_effect=install) as npm:
            for _ in range(2):
                with self.installed(self.source, self.cache):
                    self.assertFalse(entry.exists())
                    self.assertEqual((self.source / 'node_modules/file').read_bytes(), b'original')
                self.assertFalse((self.source / 'node_modules').exists())
            (entry / 'node_modules/file').write_bytes(b'modified')
            with self.assertRaisesRegex(ValueError, 'corrupt cached'):
                with self.installed(self.source, self.cache):
                    self.fail('invalid tree was used')
            npm.assert_called_once()
            self.assertFalse(entry.exists())

    def test_failed_install_and_build_mutations_cannot_publish_cache_entries(self):
        with patch.dict(self.compare.__globals__, {'install_key': lambda _: 'b' * 64}):
            with patch.object(subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'npm')):
                with self.assertRaises(subprocess.CalledProcessError), self.installed(self.source, self.cache):
                    self.fail('failed install was used')
            modules = self.source / 'node_modules'
            with patch.object(subprocess, 'run', side_effect=lambda *a, **kw: modules.mkdir()):
                with self.assertRaisesRegex(ValueError, 'modified installed'), self.installed(self.source, self.cache):
                    (modules / 'unexpected').write_bytes(b'data')
            self.assertEqual(list(self.cache.iterdir()), [])

    def test_concurrent_scans_use_separate_trees_for_the_same_install(self):
        other = self.root / 'parallel/source'
        other.mkdir(parents=True)
        key = 'c' * 64

        def install(*args, cwd, **kwargs):
            (cwd / 'node_modules').mkdir()
            (cwd / 'node_modules/file').write_bytes(b'installed')

        with patch.dict(self.compare.__globals__, {'install_key': lambda _: key}), \
                patch.object(subprocess, 'run', side_effect=install) as npm:
            with self.installed(self.source, self.cache):
                with self.installed(other, self.cache):
                    self.assertFalse((other / 'node_modules/file').samefile(self.source / 'node_modules/file'))
            with self.installed(self.source, self.cache):
                self.assertEqual((self.source / 'node_modules/file').read_bytes(), b'installed')
            self.assertEqual(npm.call_count, 2)
            self.assertEqual(list(self.cache.iterdir()), [self.cache / key])

    def test_pruning_keeps_recent_installs_and_ignores_active_builds(self):
        active = self.cache / 'teams-plugin-output-active'
        active.mkdir()
        for i in range(6):
            entry = self.cache / (str(i) * 64)
            entry.mkdir()
            os.utime(entry, (i + 1, i + 1))
        self.prune(self.cache, self.root)
        self.assertEqual({p.name for p in self.cache.iterdir()}, {active.name, *(str(i) * 64 for i in range(2, 6))})


class SourceCommitFetch(unittest.TestCase):
    def test_concurrent_historical_fetches_preserve_shallow_boundary_and_fetch_head(self):
        with tempfile.TemporaryDirectory(prefix='release-source-fetch-') as directory:
            root = Path(directory)
            origin, checkout = root / 'origin', root / 'checkout'
            def git(repo, *args):
                return subprocess.check_output(['git', '-C', str(repo), *args], text=True, stderr=subprocess.PIPE).strip()
            origin.mkdir()
            git(origin, 'init', '-b', 'main')
            git(origin, 'config', 'user.name', 'Release fixture')
            git(origin, 'config', 'user.email', 'fixture@example.invalid')
            git(origin, 'commit', '--allow-empty', '-m', 'baseline')
            baseline = git(origin, 'rev-parse', 'HEAD')
            commits = []
            for index in range(4):
                git(origin, 'checkout', '-b', f'history-{index}', baseline)
                git(origin, 'commit', '--allow-empty', '-m', f'history {index}')
                commits.append(git(origin, 'rev-parse', 'HEAD'))
            git(origin, 'checkout', 'main')
            subprocess.run(['git', 'clone', '--depth=1', '--single-branch', origin.as_uri(), str(checkout)], check=True, capture_output=True)
            shallow = checkout / '.git/shallow'
            boundary = shallow.read_bytes()
            fetch_head = checkout / '.git/FETCH_HEAD'
            fetch_head.write_bytes(b'original fetch receipt\n')
            with ThreadPoolExecutor(max_workers=4) as workers:
                list(workers.map(lambda commit: build_inputs.ensure_source_commit(checkout, commit, True), commits))
            for commit in commits:
                self.assertEqual(git(checkout, 'cat-file', '-t', commit), 'commit')
            self.assertEqual(shallow.read_bytes(), boundary)
            self.assertEqual(fetch_head.read_bytes(), b'original fetch receipt\n')
            git(checkout, 'remote', 'set-url', 'origin', str(root / 'absent-remote'))
            with self.assertRaisesRegex(ValueError, 'build source commit is unavailable'):
                build_inputs.ensure_source_commit(checkout, 'f' * 40, False)
            with self.assertRaisesRegex(ValueError, 'build source commit fetch failed'):
                build_inputs.ensure_source_commit(checkout, 'f' * 40, True)


class InventoryPrewarm(unittest.TestCase):
    def invoke(self, inventory=None, historical=False):
        def archive(commit, source):
            if inventory is not None:
                target = source / 'engineering/release/release-components.json'
                target.parent.mkdir(parents=True)
                target.write_text(inventory)

        arguments = ['build_inputs.py', '--commit', 'a' * 40,
                     '--component', 'account-access', '--all-components']
        if historical:
            arguments.append('--allow-missing-inputs')
        output = io.StringIO()
        with patch.object(sys, 'argv', arguments), patch.object(build_inputs, 'archive', side_effect=archive), \
                patch.object(build_inputs.scope, 'source_graph', return_value={}), contextlib.redirect_stdout(output):
            build_inputs.main()
        return json.loads(output.getvalue())

    def test_missing_historical_inventory_cannot_prove_reuse(self):
        self.assertEqual(self.invoke(historical=True), {'account-access': None})

    def test_missing_current_inventory_remains_a_strict_error(self):
        with self.assertRaisesRegex(build_inputs.MissingBuildInput, 'missing build input: engineering/release/release-components.json'):
            self.invoke()

    def test_corrupt_historical_inventory_is_not_treated_as_missing(self):
        with self.assertRaises(json.JSONDecodeError):
            self.invoke(inventory='{', historical=True)


class PackageInputScanning(unittest.TestCase):
    def test_runtime_bare_imports_ignore_type_only_comments_and_strings_while_keeping_runtime_packages(self):
        with tempfile.TemporaryDirectory(prefix='icode-bare-imports-') as directory:
            source = Path(directory)
            (source / 'sample.ts').write_text("""
// import { fake } from 'comment-pkg'
import type { Context } from '@deepseek-ai/cordis'
import { type TableColumnsType } from 'antd'
export type { Foo } from 'type-reexport-pkg'
import { sql, type Row } from 'postgres'
import 'side-effect-pkg'
export * from 'runtime-reexport-pkg'
type Inline = import('inline-type-pkg').Thing
const text = "import x from 'string-pkg'"
const build = require('esbuild')
const resolved = require.resolve('@scope/resolved-pkg/subpath')
const dynamic = () => import('dynamic-pkg/entry')
const commandField = requiredText(command.from, 'from', 64)
""")
            extracted = build_inputs.extract_bare_imports(source, ['sample.ts'])
            self.assertEqual(
                extracted['sample.ts'],
                {'postgres', 'side-effect-pkg', 'runtime-reexport-pkg', 'esbuild', '@scope/resolved-pkg', 'dynamic-pkg'},
            )

    def test_package_inputs_ignores_command_fields_and_tracks_real_packages(self):
        with tempfile.TemporaryDirectory(prefix='icode-package-inputs-') as directory:
            source = Path(directory)
            (source / 'package.json').write_text('{"dependencies":{"postgres":"1","esbuild":"1","antd":"1"}}')
            (source / 'package-lock.json').write_text('{"lockfileVersion":3,"packages":{'
                '"node_modules/postgres":{"version":"1"},'
                '"node_modules/esbuild":{"version":"1"},'
                '"node_modules/antd":{"version":"1"}}}')
            (source / 'contract.ts').write_text(
                "import type { TableColumnsType } from 'antd'\n"
                "const x = requiredText(command.from, 'from', 64)\n")
            (source / 'sql.ts').write_text("import { sql } from 'postgres'")
            (source / 'client-pack.ts').write_text("const build = require('esbuild')")
            result = build_inputs.package_inputs(source, ['contract.ts', 'sql.ts', 'client-pack.ts'])
            self.assertEqual(set(result['packages']), {'node_modules/postgres', 'node_modules/esbuild'})
            cache = {}
            self.assertEqual(build_inputs.package_inputs(source, ['contract.ts', 'sql.ts', 'client-pack.ts'], cache=cache), result)
            self.assertEqual(build_inputs.package_inputs(source, ['contract.ts', 'sql.ts', 'client-pack.ts'], cache=cache), result)


_ROOT_SOURCE_GRAPH = None


def root_source_graph():
    global _ROOT_SOURCE_GRAPH
    if _ROOT_SOURCE_GRAPH is None:
        _ROOT_SOURCE_GRAPH = build_inputs.scope.source_graph(ROOT)
    return _ROOT_SOURCE_GRAPH


class TargetBuilderIsolation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.graph = root_source_graph()
        cls.inventory = json.loads((ROOT / 'engineering/release/release-components.json').read_text())
        cls.all_components = [*cls.inventory['components'], 'bootstrap']

    def copy_snapshot(self, directory, components):
        source = Path(directory)
        originals = component_identities(ROOT, self.graph, components)
        paths = {name for item in originals.values() for name in item['files']} | {
            'engineering/release/release-components.json',
            'engineering/release/build/plugin-targets.json',
            'engineering/release/build/targets/dev-samples.ts',
        }
        for name in paths:
            target = source / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, target)
        return source, originals

    def test_every_non_runtime_component_is_isolated_to_its_own_target_builder(self):
        plugin_targets = json.loads((ROOT / 'engineering/release/build/plugin-targets.json').read_text())['plugins']
        expected = {
            'client-daemon': {'engineering/release/build/targets/client-daemon.ts'},
            'client-core': {'engineering/release/build/targets/client-core.ts'},
            'client-web-gateway': {'engineering/release/build/targets/client-web-gateway.ts'},
            'client-ui': {'engineering/release/build/targets/client-ui.ts'},
            'client-cli': {'engineering/release/build/targets/client-cli.ts'},
            'client-installer': {'engineering/release/build/targets/client-installer.ts'},
            'control-host': {'engineering/release/build/targets/control-host.ts'},
            'control-cli': {'engineering/release/build/targets/control-cli.ts'},
            'business-host': {'engineering/release/build/targets/business-host.ts'},
            'server-deployment': {'engineering/release/build/targets/server-deployment.ts'},
            'server-install': {
                'engineering/release/build/targets/server-install.ts',
                'engineering/release/build/targets/archive-worker.ts',
            },
            'bootstrap': {
                'engineering/release/build/targets/client-platform-bom.ts',
                'engineering/release/build/targets/archive-worker.ts',
            },
            'skill-teams-collaboration': {'engineering/release/build/targets/builtin-skills.ts'},
            'skill-teams-configuration': {'engineering/release/build/targets/builtin-skills.ts'},
            'skill-teams-domain-sharing': {'engineering/release/build/targets/builtin-skills.ts'},
            **{plugin_id: {'engineering/release/build/targets/plugins.ts'} for plugin_id in plugin_targets},
        }
        identities = component_identities(ROOT, self.graph, self.all_components)
        for component in self.all_components:
            if component == 'server-runtime':
                continue
            target_files = {path for path in identities[component]['files'] if path.startswith('engineering/release/build/targets/')}
            self.assertEqual(target_files, expected[component], component)
            self.assertNotIn('engineering/release/build/context.ts', identities[component]['files'], component)

    def test_local_target_builder_edits_only_invalidate_owning_components(self):
        sample = [
            'client-daemon', 'client-core', 'client-web-gateway', 'client-ui', 'client-cli', 'client-installer',
            'control-host', 'control-cli', 'business-host', 'server-deployment', 'server-install', 'bootstrap',
            'skill-teams-collaboration', 'skill-teams-configuration',
            'account-access', 'agent-management',
        ]
        with tempfile.TemporaryDirectory(prefix='target-builder-isolation-') as directory:
            source, _ = self.copy_snapshot(directory, sample)
            baseline = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            cases = [
                ('engineering/release/build/targets/client-core.ts', {'client-core'}),
                ('engineering/release/build/licenses/Go.txt', {'client-core', 'client-installer'}),
                ('engineering/release/build/targets/client-installer.ts', {'client-installer'}),
                ('engineering/release/build/targets/control-host.ts', {'control-host'}),
                ('engineering/release/build/targets/client-cli.ts', {'client-cli'}),
                ('engineering/release/build/targets/client-ui.ts', {'client-ui'}),
                ('engineering/release/build/targets/archive-worker.ts', {'bootstrap', 'server-install'}),
                ('engineering/release/build/targets/client-platform-bom.ts', {'bootstrap'}),
                ('engineering/release/build/targets/builtin-skills.ts', {'skill-teams-collaboration', 'skill-teams-configuration'}),
                ('engineering/release/build/targets/dev-samples.ts', set()),
            ]
            for rel_path, affected in cases:
                with self.subTest(path=rel_path):
                    file = source / rel_path
                    original = file.read_text()
                    file.write_text(original + '\n// local builder change\n')
                    after = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
                    changed = {c for c in sample if after[c] != baseline[c]}
                    self.assertEqual(changed, affected, rel_path)
                    file.write_text(original)

    def test_plugin_targets_table_isolates_individual_plugins_and_rejects_corruption(self):
        sample = ['account-access', 'agent-management', 'client-core', 'control-host']
        with tempfile.TemporaryDirectory(prefix='plugin-target-isolation-') as directory:
            source, _ = self.copy_snapshot(directory, sample)
            baseline = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            targets_file = source / 'engineering/release/build/plugin-targets.json'
            original = targets_file.read_text()
            data = json.loads(original)
            data['plugins']['brand-new-plugin'] = {
                'source': 'domain/brand-new-plugin',
                'directory': 'dist/plugins/brand-new-plugin',
                'output': 'artifact.json',
                'exportName': 'packBrandNewPlugin',
                'defaultVersion': '0.1.0',
            }
            targets_file.write_text(json.dumps(data))
            self.assertEqual({c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}, baseline)
            data['plugins']['agent-management']['output'] = 'custom-artifact.json'
            targets_file.write_text(json.dumps(data))
            after = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            self.assertEqual({c for c in sample if after[c] != baseline[c]}, {'agent-management'})
            del data['plugins']['account-access']
            targets_file.write_text(json.dumps(data))
            with self.assertRaisesRegex(build_inputs.MissingBuildInput, 'missing plugin build target: account-access'):
                build_inputs.identity(source, self.graph, 'account-access', {})
            targets_file.write_text(json.dumps({'schemaVersion': 1, 'plugins': {}, 'extra': True}))
            with self.assertRaisesRegex(ValueError, 'invalid plugin build targets declaration'):
                build_inputs.identity(source, self.graph, 'account-access', {})
            targets_file.write_text('{')
            with self.assertRaises(json.JSONDecodeError):
                build_inputs.identity(source, self.graph, 'account-access', {})

    def test_shared_primitives_invalidate_all_dependent_components_soundly(self):
        artifact_owners = [
            'client-daemon', 'client-core', 'client-web-gateway', 'client-ui', 'client-cli', 'client-installer',
            'control-host', 'control-cli', 'business-host',
        ]
        node_artifact_owners = [
            'client-daemon', 'client-core', 'client-web-gateway', 'client-cli', 'client-installer',
            'control-host', 'control-cli', 'business-host', 'server-deployment', 'server-install', 'bootstrap',
        ]
        plugins = ['account-access', 'agent-management']
        other = ['server-deployment', 'server-install', 'bootstrap', 'skill-teams-collaboration']
        sample = artifact_owners + plugins + other
        with tempfile.TemporaryDirectory(prefix='shared-primitive-soundness-') as directory:
            source, _ = self.copy_snapshot(directory, sample)
            for extra in ['engineering/release/build/context.ts', 'engineering/release/build/plugin.ts']:
                target = source / extra
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / extra, target)
            baseline = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            for rel_path, expected_changed in [
                ('engineering/release/build/package.ts', set(sample)),
                ('engineering/release/build/context.ts', set()),
                ('engineering/release/build/plugin.ts', set()),
                ('engineering/release/build/node-artifact.ts', set(node_artifact_owners)),
                ('engineering/release/build/component-artifact.ts', set(artifact_owners)),
                ('engineering/release/build/targets/plugins.ts', set(plugins)),
                ('engineering/release/build/plugin-pack-runner.ts', set(plugins)),
            ]:
                with self.subTest(path=rel_path):
                    file = source / rel_path
                    original = file.read_text()
                    file.write_text(original + '\n// shared primitive change\n')
                    after = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
                    self.assertEqual({c for c in sample if after[c] != baseline[c]}, expected_changed, rel_path)
                    file.write_text(original)

    def test_historical_pre_split_tree_remains_hashable_without_new_target_modules(self):
        with tempfile.TemporaryDirectory(prefix='historical-pre-split-') as directory:
            source = Path(directory)
            for rel, content in {
                'package.json': '{"name":"fixture","scripts":{"package":"tsx engineering/release/build/package.ts","publish:release":"tsx engineering/release/publish-release.ts"}}',
                'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
                'tsconfig.json': '{}',
                'engineering/release/build/package.ts': '// legacy monolithic dispatcher\n',
                'engineering/release/build/node-artifact.ts': '// node artifact\n',
                'engineering/release/assemble-bootstrap.ts': '// bootstrap\n',
                'engineering/release/publish-bootstrap.sh': '#!/bin/sh\n',
                'engineering/release/bootstrap-manifest.ts': '// manifest\n',
                'client.ts': 'export const c = 1\n',
                'engineering/release/release-components.json': json.dumps({
                    'schemaVersion': 1,
                    'components': {'client-daemon': {'buildInputs': ['client.ts']}},
                }),
            }.items():
                target = source / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content)
            for component in ['client-daemon', 'bootstrap']:
                result = build_inputs.identity(source, {}, component, {})
                self.assertEqual(len(result['sha256']), 64)
            inv = source / 'engineering/release/release-components.json'
            inv.write_text(json.dumps({
                'schemaVersion': 1,
                'components': {'client-daemon': {'buildInputs': ['client.ts']}},
                'derivedBuildInputs': {'bootstrap': 'not-a-list'},
            }))
            with self.assertRaisesRegex(ValueError, 'invalid derivedBuildInputs entry: bootstrap'):
                build_inputs.identity(source, {}, 'bootstrap', {})


class ServerRuntimeInputs(unittest.TestCase):
    def test_runtime_closed_context_excludes_application_and_tracks_build_rules(self):
        graph = build_inputs.scope.graph(ROOT)
        original = build_inputs.identity(ROOT, graph, 'server-runtime', {})
        self.assertTrue({'engineering/release/build/server-runtime-image.sh',
            'engineering/release/src/server-runtime-archive.ts',
            'operations/applications/deployment/install/server/Dockerfile.prebuilt'}.issubset(original['files']))
        self.assertFalse(any(path.startswith(('business/', 'framework/client/')) for path in original['files']))
        self.assertNotIn('engineering/release/versions.json', original['files'])
        with tempfile.TemporaryDirectory(prefix='runtime-inputs-') as temporary:
            source = Path(temporary)
            paths = [*original['files'], 'engineering/release/release-components.json']
            for path in paths:
                target = source / path
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / path, target)
            initial = build_inputs.identity(source, graph, 'server-runtime', {})['sha256']
            lock = json.loads((source / 'package-lock.json').read_text())
            lock['packages']['node_modules/unrelated-application'] = {'version': '99.0.0'}
            (source / 'package-lock.json').write_text(json.dumps(lock))
            self.assertEqual(build_inputs.identity(source, graph, 'server-runtime', {})['sha256'], initial)
            for path in ['engineering/release/build/server-runtime-image.sh', 'engineering/release/src/server-runtime-archive.ts', 'operations/applications/deployment/install/server/Dockerfile.prebuilt']:
                target = source / path
                content = target.read_text()
                target.write_text(content + '\n# changed input\n')
                self.assertNotEqual(build_inputs.identity(source, graph, 'server-runtime', {})['sha256'], initial)
                target.write_text(content)


class ServerRuntimeDockerVersion(unittest.TestCase):
    def invoke(self, client, daemon, version_status=0, machine='x86_64'):
        with tempfile.TemporaryDirectory(prefix='runtime-docker-version-') as directory:
            temporary = Path(directory)
            uname = temporary / 'uname'
            uname.write_text('#!/bin/sh\n[ "$1" = -m ] || exit 99\nprintf "%s\\n" "$FIXTURE_MACHINE"\n')
            uname.chmod(0o755)
            docker = temporary / 'docker'
            docker.write_text('''#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FIXTURE_DOCKER_CALLS"
case "$1 $2" in
  'version --format')
    [[ "$FIXTURE_VERSION_STATUS" = 0 ]] || exit "$FIXTURE_VERSION_STATUS"
    printf '%s/%s\\n' "$FIXTURE_CLIENT" "$FIXTURE_DAEMON" ;;
  'buildx version') echo 'github.com/docker/buildx v0.37.1 fixture' ;;
  'buildx imagetools') printf 'sha256:%064d\\n' 0 ;;
  'image inspect') echo "$IMAGE_PLATFORM" ;;
  'image save') : > "$4" ;;
  'create --pull=never'|'rm -v') ;;
  'cp '*) mkdir "$3" ;;
  'build --platform'|'push '*|'tag '*) ;;
  *) exit 99 ;;
esac
''')
            docker.chmod(0o755)
            calls = temporary / 'calls'
            env = {**os.environ, 'PATH': f'{temporary}{os.pathsep}{os.environ["PATH"]}',
                   'FIXTURE_DOCKER_CALLS': str(calls), 'FIXTURE_CLIENT': client,
                   'FIXTURE_DAEMON': daemon, 'FIXTURE_VERSION_STATUS': str(version_status), 'FIXTURE_MACHINE': machine,
                   'VERSION': '1.0.0', 'ARCHITECTURE': 'x64', 'IMAGE_PLATFORM': 'linux/amd64',
                   'RUNNER_TEMP': str(temporary), 'GITHUB_REPOSITORY': 'owner/repo',
                   'GITHUB_SERVER_URL': 'https://github.com'}
            result = subprocess.run(['bash', str(ROOT / 'engineering/release/build/server-runtime-image.sh')],
                                    cwd=ROOT, env=env, capture_output=True, text=True)
            if result.returncode == 0:
                self.assertTrue((temporary / 'image.tar').is_file())
                self.assertEqual((temporary / 'reference.txt').read_text(),
                                 'ghcr.io/owner/repo-runtime-v1@sha256:' + '0' * 64 + '\n')
            return result, calls.read_text().splitlines()

    def test_official_and_distribution_build_metadata_follow_qualified_version_policy(self):
        for client, daemon in [('20.10.24', '20.10.24'),
                               ('20.10.24+dfsg1', '20.10.24+dfsg1'),
                               ('20.10.24+dfsg1', '20.10.24'), ('20.10.24', '20.10.24+dfsg1')]:
            with self.subTest(client=client, daemon=daemon):
                result, calls = self.invoke(client, daemon)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertTrue(any(call.startswith('build --platform ') for call in calls))
                inspection = next(i for i, call in enumerate(calls) if ':/usr/local ' in call)
                self.assertLess(inspection, next(i for i, call in enumerate(calls) if call.startswith('push ')))

    def test_wrong_client_or_engine_stops_before_image_build(self):
        for client, daemon in [('20.10.25+dfsg1', '20.10.24'), ('20.10.24', '20.10.23'),
                               ('20.10.24-rc1', '20.10.24'), ('', '20.10.24')]:
            with self.subTest(client=client, daemon=daemon):
                result, calls = self.invoke(client, daemon)
                self.assertEqual(result.returncode, 2)
                self.assertIn('runtime build requires Docker 20.10.24', result.stdout)
                self.assertFalse(any(call.startswith('build ') for call in calls))

    def test_failed_version_observation_remains_an_error(self):
        result, calls = self.invoke('20.10.24', '20.10.24', version_status=17)
        self.assertEqual(result.returncode, 17)
        self.assertEqual(len(calls), 1)

    def test_wrong_native_architecture_stops_before_image_build(self):
        result, calls = self.invoke('20.10.24', '20.10.24', machine='aarch64')
        self.assertEqual(result.returncode, 2)
        self.assertIn('runtime image requires its planned native architecture', result.stdout)
        self.assertFalse(any(call.startswith('build ') for call in calls))


def component_identities(source, graph, components):
    file_hashes = {}
    return {component: build_inputs.identity(source, graph, component, file_hashes)
            for component in components}


class BuildInputOwnership(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.graph = root_source_graph()

    def test_installer_update_cli_is_a_real_input_without_invalidating_unrelated_artifacts(self):
        components = ['client-installer', 'client-core', 'account-access']
        with tempfile.TemporaryDirectory(prefix='installer-entry-inputs-') as directory:
            source = Path(directory)
            originals = component_identities(ROOT, self.graph, components)
            entry = 'framework/client/installation/src/client-update-cli.ts'
            self.assertIn(entry, originals['client-installer']['files'])
            for component in components[1:]:
                self.assertNotIn(entry, originals[component]['files'])
            for name in {name for item in originals.values() for name in item['files']}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)
            before = {component: value['sha256'] for component, value in component_identities(source, self.graph, components).items()}
            path = source / entry
            path.write_text(path.read_text() + '\n// update CLI source identity regression\n')
            for component in components:
                after = build_inputs.identity(source, self.graph, component, {})['sha256']
                self.assertEqual(after != before[component], component == 'client-installer', component)
            path.unlink()
            with self.assertRaises(build_inputs.MissingBuildInput):
                build_inputs.identity(source, self.graph, 'client-installer', {})

    def test_installer_builder_script_and_entry_edits_invalidate_only_client_installer(self):
        components = ['account-access', 'client-core', 'control-cli', 'client-cli', 'client-installer', 'control-host']
        with tempfile.TemporaryDirectory(prefix='installer-builder-inputs-') as directory:
            source = Path(directory)
            originals = component_identities(ROOT, self.graph, components)
            for name in {name for item in originals.values() for name in item['files']}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)
            installer_builder = source / 'engineering/release/build/targets/client-installer.ts'
            current = installer_builder.read_text()
            self.assertIn("'windows-managed-service.ps1'", current)
            installer_builder.write_text(current.replace("'windows-managed-service.ps1', ", ''))
            for component in components:
                with self.subTest(component=component):
                    after = build_inputs.identity(source, self.graph, component, {})
                    self.assertEqual(after['sha256'] != originals[component]['sha256'], component == 'client-installer')

    def test_guidance_consumers_do_not_track_skill_versions_but_skill_artifacts_track_their_bytes(self):
        consumers = ['team-collaboration-server', 'collaboration-workflow']
        skills = ['skill-teams-collaboration', 'skill-teams-configuration']
        components = consumers + skills
        with tempfile.TemporaryDirectory(prefix='skill-guidance-inputs-') as directory:
            source = Path(directory)
            originals = component_identities(ROOT, self.graph, components)
            for component in consumers:
                self.assertNotIn('engineering/release/versions.json', originals[component]['files'])
            for name in {name for item in originals.values() for name in item['files']} | {'engineering/release/versions.json'}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)
            def hashes():
                return {component: value['sha256'] for component, value in component_identities(source, self.graph, components).items()}
            initial = hashes()
            versions = source / 'engineering/release/versions.json'
            declarations = json.loads(versions.read_text())
            for component in skills:
                declarations['components'][component] = '9.9.9'
            versions.write_text(json.dumps(declarations))
            self.assertEqual(hashes(), initial)
            for component in skills:
                path = source / f'.agents/skills/{component.removeprefix("skill-")}/SKILL.md'
                original = path.read_text()
                path.write_text(original + '\nOfficial Skill content regression.\n')
                changed = hashes()
                for candidate in components:
                    self.assertEqual(changed[candidate] != initial[candidate], candidate == component, candidate)
                path.write_text(original)

    def test_explicit_version_reader_tracks_consumed_keys_and_unknown_reader_keeps_whole_table(self):
        component = 'collaboration-workflow'
        reader_name = 'business/domain/collaboration-workflow/src/client/pack.ts'
        versions_name = 'engineering/release/versions.json'
        with tempfile.TemporaryDirectory(prefix='explicit-version-inputs-') as directory:
            source = Path(directory)
            original = build_inputs.identity(ROOT, self.graph, component, {})
            for name in set(original['files']) | {versions_name}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)
            reader = source / reader_name
            text = """async function builtinSkillGuidance(name: string) {
  const declared = JSON.parse(await readFile(new URL('../../../../../engineering/release/versions.json', import.meta.url), 'utf8')) as { components: Record<string, string> }
  const selected = process.env.ICODE_BUILTIN_SKILL_VERSIONS ? JSON.parse(process.env.ICODE_BUILTIN_SKILL_VERSIONS) as Record<string, string> : declared.components
  const text = await readFile(new URL('../../../../../.agents/skills/teams-configuration/SKILL.md', import.meta.url), 'utf8')
  return builtinSkillReference(name, selected[`skill-${name}`]!, createHash('sha256').update(text).digest('hex'))
}
await builtinSkillGuidance('teams-configuration')
"""
            reader.write_text(text)
            graph = dict(self.graph.behavioral)
            graph[reader_name] = {*graph[reader_name], versions_name}
            versions = source / versions_name
            declarations = json.loads(versions.read_text())
            def digest():
                return build_inputs.identity(source, graph, component, {})['sha256']
            initial = digest()
            declarations['deliveryVersion'] = '9.9.9'
            declarations['components']['client-core'] = '9.9.9'
            versions.write_text(json.dumps(declarations))
            self.assertEqual(digest(), initial)
            declarations['components']['skill-teams-configuration'] = '9.9.9'
            versions.write_text(json.dumps(declarations))
            self.assertNotEqual(digest(), initial)
            reader.write_text(text.replace('return builtinSkillReference(', 'const extra = declared.deliveryVersion; return builtinSkillReference('))
            unknown = digest()
            declarations['components']['client-core'] = '9.9.10'
            versions.write_text(json.dumps(declarations))
            self.assertNotEqual(digest(), unknown)
            reader.write_text(text)
            versions.write_text('{')
            with self.assertRaises(json.JSONDecodeError):
                digest()
            del declarations['components']['skill-teams-configuration']
            versions.write_text(json.dumps(declarations))
            with self.assertRaisesRegex(build_inputs.MissingBuildInput, 'missing build version input: skill-teams-configuration'):
                digest()

    def test_release_graph_keeps_complete_inputs_and_identities_without_ci_type_classification(self):
        run = build_inputs.scope.subprocess.run

        def without_type_emit(command, *args, **kwargs):
            self.assertFalse(any(Path(str(part)).name == 'type-inputs.mjs' for part in command),
                             'Release hashing must not run test-selection compiler emit')
            return run(command, *args, **kwargs)

        with patch.object(build_inputs.scope.subprocess, 'run', side_effect=without_type_emit):
            release_graph = build_inputs.scope.source_graph(ROOT)
        self.assertEqual(dict(release_graph), dict(self.graph))
        self.assertEqual(release_graph.behavioral, self.graph.behavioral)
        self.assertEqual(release_graph.scopes, self.graph.scopes)
        ci_graph = build_inputs.scope.graph(ROOT)
        self.assertIn('framework/shared/plugin-contracts/object-storage-deployment.ts', ci_graph.type_only,
                      'the CI graph must still run compiler-backed type classification')
        for source, inputs in release_graph.items():
            self.assertLessEqual(set(inputs), set(ci_graph[source]), source)
            self.assertLessEqual(set(release_graph.behavioral[source]), set(ci_graph.behavioral[source]), source)
        self.assertEqual(release_graph.scopes, ci_graph.scopes)
        self.assertNotEqual(dict(release_graph), dict(ci_graph))
        self.assertEqual(release_graph.type_only, set())
        components = build_inputs.json.loads((ROOT / 'engineering/release/release-components.json').read_text())['components']
        release_inputs = component_identities(ROOT, release_graph, components)
        ci_inputs = component_identities(ROOT, self.graph, components)
        for component in components:
            with self.subTest(component=component):
                self.assertEqual(release_inputs[component], ci_inputs[component])

    def test_targeted_graph_preserves_import_types_pack_assets_and_component_identity(self):
        for component in ['account-access', 'client-core', 'client-ui', 'control-cli', 'server-runtime', 'skill-teams-collaboration']:
            with self.subTest(component=component):
                roots = [path for path in build_inputs.component_seeds(ROOT, component)
                         if Path(path).suffix in build_inputs.scope.SOURCE_SUFFIXES
                         and path != 'engineering/release/build/package.ts']
                targeted = build_inputs.scope.source_graph(ROOT, entry_points=roots)
                self.assertEqual(build_inputs.identity(ROOT, targeted, component, {}),
                                 build_inputs.identity(ROOT, self.graph, component, {}))
                self.assertLess(len(targeted), len(self.graph))

    def test_reviewed_nonbuild_commands_do_not_invalidate_but_build_commands_and_rules_do(self):
        with tempfile.TemporaryDirectory(prefix='release-command-inputs-') as directory:
            source = Path(directory)
            originals = component_identities(ROOT, self.graph, ['account-access', 'control-cli', 'client-core'])
            for name in {name for item in originals.values() for name in item['files']}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)
            def hashes():
                return {key: value['sha256'] for key, value in component_identities(source, self.graph, originals).items()}
            initial = hashes()
            package = source / 'package.json'
            raw = json.loads(package.read_text())
            raw['scripts']['dev'] += ' --debug'
            raw['scripts']['test:focus'] += ' --verbose'
            raw['scripts']['build:plugin-cli'] += ' --minify'
            package.write_text(json.dumps(raw))
            self.assertEqual(hashes(), initial)
            for name in ['package', 'prepackage', 'postinstall', 'new-unclassified-command']:
                previous = dict(raw['scripts'])
                raw['scripts'][name] = raw['scripts'].get(name, '') + ' changed'
                package.write_text(json.dumps(raw))
                self.assertTrue(all(value != initial[key] for key, value in hashes().items()), name)
                raw['scripts'] = previous
                package.write_text(json.dumps(raw))
            encoder = source / 'engineering/release/build/component-artifact.ts'
            encoder_text = encoder.read_text()
            self.assertIn(".toString('base64')", encoder_text)
            encoder.write_text(encoder_text.replace(".toString('base64')", ".toString('hex')"))
            encoded = hashes()
            self.assertEqual(encoded['account-access'], initial['account-access'])
            self.assertNotEqual(encoded['control-cli'], initial['control-cli'])
            self.assertNotEqual(encoded['client-core'], initial['client-core'])
            encoder.write_text(encoder_text)
            builder = source / 'engineering/release/build/package.ts'
            builder.write_text(builder.read_text() + '\n// shared dispatcher changed\n')
            self.assertTrue(all(value != initial[key] for key, value in hashes().items()))

    def test_every_package_json_script_is_explicitly_classified(self):
        package = json.loads((ROOT / 'package.json').read_text())
        scripts = set(package.get('scripts', {}))
        classified = build_inputs.NON_BUILD_COMMANDS | build_inputs.RELEASE_COMMANDS
        unclassified = sorted(scripts - classified)
        self.assertEqual(
            unclassified,
            [],
            f'package.json scripts must be classified in NON_BUILD_COMMANDS or RELEASE_COMMANDS to avoid accidental full-repo rebuilds: {unclassified}',
        )

    def test_tsconfig_discovery_fields_do_not_invalidate_while_compiler_options_and_corruption_do(self):
        sample = ['account-access', 'control-cli', 'client-core', 'server-runtime']
        with tempfile.TemporaryDirectory(prefix='tsconfig-projection-') as directory:
            source = Path(directory)
            originals = component_identities(ROOT, self.graph, sample)
            for name in {name for item in originals.values() for name in item['files']}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)

            def hashes():
                return {key: value['sha256'] for key, value in component_identities(source, self.graph, sample).items()}

            initial = hashes()
            tsconfig_path = source / 'tsconfig.json'
            raw = json.loads(tsconfig_path.read_text())
            discovery_only = json.loads(json.dumps(raw))
            discovery_only['exclude'] = [*discovery_only.get('exclude', []), '**/unrelated-cache/**']
            discovery_only['include'] = [*discovery_only.get('include', []), 'unrelated/**/*.ts']
            discovery_only['files'] = ['unrelated.ts']
            discovery_only['references'] = [{'path': './other'}]
            tsconfig_path.write_text(json.dumps(discovery_only))
            self.assertEqual(hashes(), initial)

            emit_changed = json.loads(json.dumps(raw))
            emit_changed['compilerOptions']['jsx'] = 'react'
            tsconfig_path.write_text(json.dumps(emit_changed))
            after_emit = hashes()
            self.assertEqual(after_emit['server-runtime'], initial['server-runtime'])
            for component in ['account-access', 'control-cli', 'client-core']:
                self.assertNotEqual(after_emit[component], initial[component], component)

            unknown_key = json.loads(json.dumps(raw))
            unknown_key['unexpectedOption'] = True
            tsconfig_path.write_text(json.dumps(unknown_key))
            with self.assertRaisesRegex(ValueError, 'unsupported tsconfig.json top-level fields'):
                build_inputs.identity(source, self.graph, 'account-access', {})
            tsconfig_path.write_text('{')
            with self.assertRaises(json.JSONDecodeError):
                build_inputs.identity(source, self.graph, 'account-access', {})

    def test_control_host_excludes_builtin_skill_packer_and_js_yaml(self):
        sample = ['control-host', 'skill-teams-collaboration', 'skill-teams-configuration']
        originals = component_identities(ROOT, self.graph, sample)
        self.assertNotIn('engineering/release/build/builtin-skills.ts', originals['control-host']['files'])
        self.assertNotIn('framework/shared/plugin-validation/builtin-skills.ts', originals['control-host']['files'])
        control_pkgs = build_inputs.package_inputs(ROOT, originals['control-host']['files'], cache={})['declarations']
        self.assertNotIn('js-yaml', control_pkgs)
        with tempfile.TemporaryDirectory(prefix='control-host-skill-isolation-') as directory:
            source = Path(directory)
            for name in {name for item in originals.values() for name in item['files']}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)
            before = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            packer = source / 'engineering/release/build/builtin-skills.ts'
            packer.write_text(packer.read_text() + '\n// skill packer edit\n')
            after = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            self.assertEqual({c for c in sample if after[c] != before[c]},
                             {'skill-teams-collaboration', 'skill-teams-configuration'})

    def test_high_fanout_build_inputs_are_explicitly_classified_and_projected(self):
        inventory = json.loads((ROOT / 'engineering/release/release-components.json').read_text())
        all_components = sorted(set(inventory['components']) | {'bootstrap'})
        identities = component_identities(ROOT, self.graph, all_components)

        for component in all_components:
            if component == 'server-runtime':
                continue
            digests = identities[component].get('projectedDigests', {})
            self.assertIn('package.json', digests, component)
            self.assertIn('tsconfig.json', digests, component)
            self.assertIn('package-lock.json', digests, component)

        fanout = {}
        for component, info in identities.items():
            for path in info['files']:
                if path in {'package-lock.json', 'engineering/release/release-components.json'}:
                    continue
                fanout.setdefault(path, set()).add(component)

        allowed_projected = {
            'package.json',
            'tsconfig.json',
            'engineering/release/build/plugin-targets.json',
        }
        allowed_shared_builders = {
            'engineering/release/build/package.ts',
            'engineering/release/build/plugin-pack-runner.ts',
            'engineering/release/build/plugin-source.ts',
            'engineering/release/build/targets/plugins.ts',
            'engineering/release/build/node-artifact.ts',
        }
        allowed_shared_runtime_prefixes = (
            'framework/shared/',
            'framework/client/ui/src/contracts/',
            'observability/telemetry/src/',
            'engineering/release/contracts/',
            'engineering/release/src/',
            'engineering/release/registry/plugins/verdaccio-teams-publish-guard/contracts/',
            'packages/plugin-sdk/src/host/',
            'packages/plugin-sdk/src/ui/',
            'packages/plugin-sdk/src/node/',
            'packages/plugin-sdk/src/foundation/',
        )
        allowed_shared_contracts = {
            'business/foundation/account-access/src/contract.ts',
            'business/foundation/account-access/src/contract/service-call.ts',
            'business/foundation/team-groups/src/contract.ts',
            'business/foundation/agent-execution/contracts/native-session.ts',
            'business/foundation/agent-execution/contracts/session-snapshot.ts',
            'business/foundation/agent-execution/contracts/work-invocation.ts',
            'business/foundation/agent-management/contracts/configuration-contract.ts',
            'business/foundation/agent-management/contracts/mcp-distribution.ts',
            'business/foundation/agent-management/contracts/skill-document.ts',
            'business/foundation/agent-management/contracts/skill-path.ts',
            'packages/plugin-sdk/src/foundation/agent-runtime/work-invocation.ts',
            'packages/plugin-sdk/src/foundation/agent-runtime/cli-scope.ts',
            'packages/plugin-sdk/src/foundation/agent-runtime/linux-guidance.ts',
            'packages/plugin-sdk/src/foundation/agent-runtime/native-session.ts',
            'packages/plugin-sdk/src/foundation/agent-runtime/session-snapshot.ts',
            'packages/plugin-sdk/src/foundation/agent-runtime/configuration-contract.ts',
        }
        project_contract_consumers = {
            'enterprise-connections-server',
            'project-management', 'project-management-server',
            'team-collaboration', 'team-collaboration-server',
        }
        project_ui_consumers = {
            'collaboration-workflow', 'enterprise-connections',
            'project-management', 'session-management',
            'team-collaboration', 'teams-assistant',
        }
        shared_skill_consumers = {
            'agent-adapter-agy', 'agent-adapter-claude-code', 'agent-adapter-codex',
            'agent-adapter-dsh', 'agent-adapter-icode', 'agent-adapter-opencode', 'agent-adapter-pi',
            'agent-management', 'agent-resources', 'agent-resources-server',
        }
        javascript_distributions = {
            'client-daemon', 'client-core', 'client-web-gateway', 'client-ui', 'client-cli', 'client-installer',
            'business-host', 'control-host', 'control-cli', 'server-deployment', 'server-install', 'bootstrap',
        }
        reviewed_shared_runtime = {
            'LICENSE': javascript_distributions,
            'engineering/release/build/delivery-check.ts': javascript_distributions,
            'engineering/release/build/package-licenses.ts': javascript_distributions,
            'engineering/security/atomic-io.ts': javascript_distributions,
            'engineering/security/delivery-dependencies.ts': javascript_distributions,
            'packages/plugin-sdk/src/foundation/workspace.ts': project_contract_consumers,
            'packages/plugin-sdk/src/foundation/workspace-overview.ts': project_contract_consumers,
            'packages/plugin-sdk/src/foundation/workspace-repository.ts': project_contract_consumers,
            'packages/plugin-sdk/src/ui/workspace/components.tsx': project_ui_consumers,
            'packages/plugin-sdk/src/ui/workspace/contract.ts': project_ui_consumers,
            'packages/plugin-sdk/src/ui/workspace/pending-writes.ts': project_ui_consumers,
            'packages/plugin-sdk/src/ui/workspace/remote.tsx': project_ui_consumers,
            'packages/plugin-sdk/src/ui/workspace/styles.ts': project_ui_consumers,
            'framework/shared/configuration-files/native-files.ts': {
                'agent-management', 'hook-management', 'hook-writer-git',
                'agent-adapter-icode', 'agent-adapter-codex', 'agent-adapter-opencode',
                'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code',
                'agent-adapter-agy',
            },
        }
        for path, expected_owners in reviewed_shared_runtime.items():
            self.assertEqual(fanout[path], expected_owners, path)
        invocation_owners = fanout['packages/plugin-sdk/src/foundation/agent-runtime/work-invocation.ts']
        self.assertIn('project-management', invocation_owners)
        self.assertNotIn('project-management-server', invocation_owners)
        team_contract_owners = fanout['business/foundation/team-groups/src/contract.ts']
        self.assertIn('team-collaboration', team_contract_owners)
        self.assertNotIn('team-collaboration-server', team_contract_owners)
        unreviewed_high_fanout = {}
        for path, owners in sorted(fanout.items()):
            if len(owners) < 10:
                continue
            if (path in allowed_projected
                    or path in allowed_shared_builders
                    or path in allowed_shared_contracts
                    or path in reviewed_shared_runtime
                    or path.startswith(allowed_shared_runtime_prefixes)):
                continue
            unreviewed_high_fanout[path] = len(owners)
        self.assertEqual(
            unreviewed_high_fanout,
            {},
            f'Unreviewed high-fanout build inputs (>=10 components) risk mass rebuilds: {unreviewed_high_fanout}',
        )

    def test_diff_commits_reports_exact_causes_without_projected_noise_and_enforces_max_components(self):
        base_inputs = {
            'account-access': {
                'sha256': '1' * 64,
                'files': ['a.ts', 'package.json', 'tsconfig.json', 'package-lock.json', 'engineering/release/release-components.json'],
                'projectedDigests': {'package.json': 'a' * 64, 'tsconfig.json': 'b' * 64, 'package-lock.json': 'c' * 64},
            },
            'team-groups': {
                'sha256': '2' * 64,
                'files': ['t.ts', 'package.json', 'tsconfig.json', 'package-lock.json', 'engineering/release/release-components.json'],
                'projectedDigests': {'package.json': 'a' * 64, 'tsconfig.json': 'b' * 64, 'package-lock.json': 'c' * 64},
            },
        }
        head_inputs = {
            'account-access': {
                'sha256': '9' * 64,
                'files': ['a.ts', 'package.json', 'tsconfig.json', 'package-lock.json', 'engineering/release/release-components.json'],
                'projectedDigests': {'package.json': 'a' * 64, 'tsconfig.json': 'b' * 64, 'package-lock.json': 'c' * 64},
            },
            'team-groups': {
                'sha256': '2' * 64,
                'files': ['t.ts', 'package.json', 'tsconfig.json', 'package-lock.json', 'engineering/release/release-components.json'],
                'projectedDigests': {'package.json': 'a' * 64, 'tsconfig.json': 'b' * 64, 'package-lock.json': 'c' * 64},
            },
        }
        raw_git_diff = 'a.ts\0package.json\0tsconfig.json\0package-lock.json\0engineering/release/release-components.json\0'
        with patch.object(build_inputs, 'analyze_commit', side_effect=[base_inputs, head_inputs]), \
                patch.object(build_inputs.subprocess, 'check_output', return_value=raw_git_diff):
            report = build_inputs.diff_commits('0' * 40, 'f' * 40, [], all_components=True)
        self.assertEqual(report['changedCount'], 1)
        self.assertEqual(report['changedComponents'], ['account-access'])
        self.assertEqual(report['components'], {'account-access': ['a.ts']})
        self.assertEqual(report['causes'], {'a.ts': 1})

        output = io.StringIO()
        with patch.object(sys, 'argv', ['build_inputs.py', '--diff-base', '0' * 40, '--commit', 'f' * 40, '--all-components', '--max-components', '0']), \
                patch.object(build_inputs, 'resolve_commit', side_effect=['0' * 40, 'f' * 40]), \
                patch.object(build_inputs, 'diff_commits', return_value=report), \
                contextlib.redirect_stdout(output):
            with self.assertRaises(SystemExit) as exited:
                build_inputs.main()
        self.assertEqual(exited.exception.code, 2)
        self.assertEqual(json.loads(output.getvalue())['changedCount'], 1)

    def test_project_directory_types_are_not_server_runtime_inputs(self):
        servers = ['project-management-server', 'enterprise-connections-server']
        inputs = component_identities(ROOT, self.graph, servers)
        for component in servers:
            self.assertIn('packages/plugin-sdk/src/foundation/workspace.ts', inputs[component]['files'])
            self.assertNotIn('packages/plugin-sdk/src/foundation/workspace-types.ts', inputs[component]['files'])

    def test_provider_implementation_contract_and_common_packer_have_distinct_impact(self):
        components = ['account-access', 'team-groups', 'auth-management', 'agent-adapter-icode']
        with tempfile.TemporaryDirectory(prefix='icode-build-inputs-') as directory:
            source = Path(directory)
            originals = component_identities(ROOT, self.graph, components)
            for name in {name for item in originals.values() for name in item['files']}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)

            def hashes():
                return {component: value['sha256'] for component, value in component_identities(source, self.graph, components).items()}

            baseline = hashes()
            provider = source / 'business/foundation/account-access/src/client/index.ts'
            provider.write_text(provider.read_text() + '\n// compatible provider implementation update\n')
            changed = hashes()
            self.assertNotEqual(changed['account-access'], baseline['account-access'])
            for consumer in components[1:]:
                self.assertEqual(changed[consumer], baseline[consumer], consumer)

            contract = source / 'business/foundation/account-access/src/contract.ts'
            contract.write_text(contract.read_text() + '\nexport type NewPublicContract = string\n')
            contract_changed = hashes()
            self.assertNotEqual(contract_changed['team-groups'], changed['team-groups'])
            for consumer in ['auth-management', 'agent-adapter-icode']:
                self.assertEqual(contract_changed[consumer], changed[consumer], consumer)

            transport = source / 'business/foundation/account-access/src/contract/service-call.ts'
            transport.write_text(transport.read_text() + '\n// public transport change\n')
            transport_changed = hashes()
            for consumer in components:
                self.assertNotEqual(transport_changed[consumer], contract_changed[consumer], consumer)

            common = source / 'engineering/release/build/plugin-pack-runner.ts'
            common.write_text(common.read_text() + '\n// builtin plugin packer changed\n')
            common_changed = hashes()
            for component in components:
                self.assertNotEqual(common_changed[component], transport_changed[component], component)

            manifest = source / 'business/foundation/team-groups/manifest.json'
            declaration = json.loads(manifest.read_text())
            dependency = declaration['client']['dependencies'][0]
            original_range = dependency['range']
            minimum = original_range.split()[0][2:].split('-')[0]
            major, minor, patch = map(int, minimum.split('.'))
            dependency['range'] = f'>={major}.{minor}.{patch + 1}-0 ' + original_range.split(' ', 1)[1]
            self.assertNotEqual(dependency['range'], original_range, 'the fixture must change a real dependency')
            manifest.write_text(json.dumps(declaration))
            self.assertNotEqual(hashes()['team-groups'], common_changed['team-groups'])

            common.unlink()
            with self.assertRaises(build_inputs.MissingBuildInput):
                build_inputs.identity(source, self.graph, 'account-access', {})

    def test_data_access_client_and_server_inputs_are_independent(self):
        client = build_inputs.identity(ROOT, self.graph, 'data-access', {})
        server = build_inputs.identity(ROOT, self.graph, 'data-access-server', {})
        self.assertIn('business/domain/data-access/src/client/ui/index.ts', client['files'])
        self.assertNotIn('business/domain/data-access/src/service/index.ts', client['files'])
        self.assertNotIn('business/domain/data-access/src/service/store.ts', client['files'])
        self.assertIn('business/domain/data-access/src/service/index.ts', server['files'])
        self.assertIn('business/domain/data-access/src/service/store.ts', server['files'])
        self.assertNotIn('business/domain/data-access/src/client/ui/index.ts', server['files'])
        self.assertNotEqual(client['sha256'], server['sha256'])

    def test_paired_plugin_client_server_and_shared_contract_inputs_are_isolated(self):
        scenarios = [
            ('account-access', 'account-access-server',
             'business/foundation/account-access/src/client/ui/index.ts',
             'business/foundation/account-access/src/service/index.ts',
             'business/foundation/account-access/src/contract.ts'),
            ('team-groups', 'team-groups-server',
             'business/foundation/team-groups/src/client/ui/index.ts',
             'business/foundation/team-groups/src/service/index.ts',
             'business/foundation/team-groups/src/contract.ts'),
            ('auth-management', 'auth-management-server',
             'business/foundation/auth-management/src/client/ui/index.ts',
             'business/foundation/auth-management/src/service/index.ts',
             'business/foundation/auth-management/src/contract.ts'),
            ('data-access', 'data-access-server',
             'business/domain/data-access/src/client/ui/index.ts',
             'business/domain/data-access/src/service/index.ts',
             'business/domain/data-access/src/contract.ts'),
        ]
        components = [component for scenario in scenarios for component in scenario[:2]]
        with tempfile.TemporaryDirectory(prefix='icode-paired-build-inputs-') as directory:
            source = Path(directory)
            originals = component_identities(ROOT, self.graph, components)
            for name in {name for item in originals.values() for name in item['files']}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)

            def identity(component):
                return build_inputs.identity(source, self.graph, component, {})['sha256']

            for client, server, client_input, server_input, contract_input in scenarios:
                with self.subTest(client=client, change='client-only'):
                    client_before, server_before = identity(client), identity(server)
                    path = source / client_input
                    original = path.read_text()
                    path.write_text(original + '\n// client-only implementation change\n')
                    self.assertNotEqual(identity(client), client_before)
                    self.assertEqual(identity(server), server_before)
                    path.write_text(original)

                with self.subTest(client=client, change='server-only'):
                    client_before, server_before = identity(client), identity(server)
                    path = source / server_input
                    original = path.read_text()
                    path.write_text(original + '\n// server-only implementation change\n')
                    self.assertEqual(identity(client), client_before)
                    self.assertNotEqual(identity(server), server_before)
                    path.write_text(original)

                with self.subTest(client=client, change='shared-contract'):
                    client_before, server_before = identity(client), identity(server)
                    path = source / contract_input
                    original = path.read_text()
                    path.write_text(original + '\nexport type BuildInputContractProbe = string\n')
                    self.assertNotEqual(identity(client), client_before)
                    self.assertNotEqual(identity(server), server_before)
                    path.write_text(original)

    def test_type_only_and_inline_type_imports_do_not_invalidate_unrelated_components(self):
        type_only_cases = [
            ('framework/shared/plugin-contracts/object-storage.ts', [
                'account-access-server', 'agent-resources', 'auth-management-server', 'team-groups-server',
                'scm-platform-server',
                'hook-writer-git', 'auth-management', 'data-access',
            ]),
            ('framework/shared/plugin-contracts/content-stream.ts', [
                'account-access-server', 'auth-management', 'auth-management-server',
                'data-access', 'hook-writer-git', 'team-groups-server',
            ]),
            ('framework/shared/plugin-validation/object-storage.ts', [
                'account-access-server', 'auth-management', 'auth-management-server',
                'data-access', 'hook-writer-git', 'team-groups-server',
            ]),
            ('framework/shared/file-lock/file-lock.ts', [
                'client-ui',
            ]),
            ('framework/client/ui/src/contracts/ui.ts', [
                'agent-resources-server',
            ]),
            ('packages/plugin-sdk/src/foundation/agent-runtime/native-session.ts', [
                'mcp-market', 'skill-teams-configuration', 'bootstrap', 'server-install',
                'team-collaboration', 'collaboration-workflow', 'project-management',
            ]),
            ('packages/plugin-sdk/src/foundation/agent-runtime/adapter.ts', [
                'agent-adapter-agy', 'agent-adapter-claude-code', 'agent-adapter-codex', 'agent-adapter-dsh', 'agent-adapter-icode', 'agent-adapter-opencode',
                'agent-adapter-pi', 'mcp-market', 'skill-teams-configuration',
            ]),
            ('framework/client/ui/src/contracts/browser-observation.ts', [
                'account-access-server', 'project-management-server', 'agent-resources-server',
            ]),
            ('framework/client/ui/src/contracts/ui-state.ts', [
                'account-access-server', 'agent-adapter-icode',
            ]),
        ]
        all_checked = sorted({comp for _, comps in type_only_cases for comp in comps})
        identities = component_identities(ROOT, self.graph, all_checked)
        for target_file, excluded_components in type_only_cases:
            for component in excluded_components:
                with self.subTest(file=target_file, component=component):
                    self.assertNotIn(target_file, identities[component]['files'])
        runtime_cases = [
            ('framework/shared/plugin-contracts/object-storage.ts', ['business-host', 'data-platform-server', 'account-access']),
            ('framework/shared/plugin-contracts/content-stream.ts', ['business-host', 'client-core', 'client-web-gateway']),
            ('packages/plugin-sdk/src/foundation/agent-runtime/native-session.ts', ['agent-adapter-icode', 'agent-execution', 'agent-management']),
            ('packages/plugin-sdk/src/foundation/agent-runtime/adapter.ts', ['agent-execution', 'agent-management']),
            ('framework/shared/file-lock/file-lock.ts', ['client-core', 'client-daemon', 'agent-adapter-icode']),
            ('framework/client/ui/src/contracts/browser-observation.ts', ['account-access', 'agent-adapter-icode', 'agent-resources']),
            ('framework/client/ui/src/contracts/ui-state.ts', ['agent-resources']),
        ]
        runtime_ids = component_identities(ROOT, self.graph, sorted({c for _, cs in runtime_cases for c in cs}))
        for target_file, required_components in runtime_cases:
            for component in required_components:
                with self.subTest(runtime_file=target_file, component=component):
                    self.assertIn(target_file, runtime_ids[component]['files'])

    def test_client_ui_excludes_gateway_runtime_closure(self):
        client_ui = build_inputs.identity(ROOT, self.graph, 'client-ui', {})
        for excluded in [
            'framework/client/gateway/src/server.ts',
            'framework/client/shared/core-instance/core-instance.ts',
            'framework/shared/file-lock/file-lock.ts',
            'framework/shared/plugin-contracts/object-storage.ts',
            'framework/shared/plugin-contracts/content-stream.ts',
        ]:
            self.assertNotIn(excluded, client_ui['files'])
        self.assertIn('framework/client/ui/src/app.tsx', client_ui['files'])
        self.assertIn('framework/client/ui/src/styles.ts', client_ui['files'])
        self.assertIn('framework/client/ui/src/design-system.ts', client_ui['files'])

    def test_shared_plugin_manifest_isolates_client_and_server_sections_and_rejects_corruption(self):
        sample = ['collaboration-workflow', 'collaboration-workflow-server', 'control-host']
        manifest_path = 'business/domain/collaboration-workflow/manifest.json'
        with tempfile.TemporaryDirectory(prefix='manifest-slice-isolation-') as directory:
            source = Path(directory)
            originals = component_identities(ROOT, self.graph, sample)
            for name in {name for item in originals.values() for name in item['files']}:
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, target)
            baseline = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            manifest = source / manifest_path
            raw = json.loads(manifest.read_text())

            client_only = json.loads(json.dumps(raw))
            client_only['client']['hostDispatch'] = not bool(client_only['client'].get('hostDispatch'))
            manifest.write_text(json.dumps(client_only))
            after_client = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            self.assertEqual({c for c in sample if after_client[c] != baseline[c]}, {'collaboration-workflow', 'control-host'})

            service_only = json.loads(json.dumps(raw))
            service_only['service']['hostDispatch'] = not bool(service_only['service'].get('hostDispatch'))
            manifest.write_text(json.dumps(service_only))
            after_service = {c: v['sha256'] for c, v in component_identities(source, self.graph, sample).items()}
            self.assertEqual({c for c in sample if after_service[c] != baseline[c]}, {'collaboration-workflow-server', 'control-host'})

            extra_key = json.loads(json.dumps(raw))
            extra_key['unexpected'] = True
            manifest.write_text(json.dumps(extra_key))
            with self.assertRaisesRegex(ValueError, 'invalid plugin manifest declaration'):
                build_inputs.identity(source, self.graph, 'collaboration-workflow', {})

            missing_service = {'id': raw['id'], 'client': raw['client']}
            manifest.write_text(json.dumps(missing_service))
            with self.assertRaisesRegex(build_inputs.MissingBuildInput, 'missing plugin manifest section for collaboration-workflow-server'):
                build_inputs.identity(source, self.graph, 'collaboration-workflow-server', {})

            manifest.write_text('{')
            with self.assertRaises(json.JSONDecodeError):
                build_inputs.identity(source, self.graph, 'collaboration-workflow', {})

    def test_esbuild_metafile_soundness_and_compiler_emit_guardrails(self):
        tsconfig = json.loads((ROOT / 'tsconfig.json').read_text())
        options = tsconfig.get('compilerOptions', {})
        self.assertTrue(options.get('noEmit'), 'tsconfig.json must keep noEmit: true')
        self.assertFalse(options.get('emitDecoratorMetadata'), 'emitDecoratorMetadata would make type-only imports affect emitted JS')
        self.assertFalse(options.get('declaration'), 'declaration emit would make type-only imports affect outputs')

        grep = subprocess.run(
            ['git', '-C', str(ROOT), 'grep', '-n', r'\bconst enum\b', '--',
             'business/', 'framework/', 'console/', 'engineering/', 'operations/', 'observability/'],
            capture_output=True, text=True,
        )
        violations = [line for line in grep.stdout.splitlines() if '.test.' not in line and '/tests/' not in line]
        self.assertEqual(violations, [], f'const enum is forbidden because it inlines across modules: {violations}')

        metafile_script = r"""
import { readFileSync } from 'node:fs'
import { resolve, dirname, relative } from 'node:path'
import ts from 'typescript'
import { build } from 'esbuild'

const root = process.cwd()
const inventory = JSON.parse(readFileSync(resolve(root, 'engineering/release/release-components.json'), 'utf8'))
const pluginTargets = JSON.parse(readFileSync(resolve(root, 'engineering/release/build/plugin-targets.json'), 'utf8')).plugins

function extractBuildCalls(filePath, targetExportName = null) {
  const abs = resolve(root, filePath)
  const sf = ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true)
  const directories = new Set(), constMaps = new Map()
  const visitTop = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (/^dirname\(fileURLToPath\(import\.meta\.url\)\)$/.test(node.initializer.getText(sf))) directories.add(node.name.text)
      const val = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer
      if (ts.isObjectLiteralExpression(val)) {
        const entries = []
        if (val.properties.every(p => ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer) && (entries.push(p.initializer.text), true)) && entries.length) {
          constMaps.set(node.name.text, entries)
        }
      }
    }
    ts.forEachChild(node, visitTop)
  }
  visitTop(sf)
  const resolveExpr = (node) => {
    if (ts.isStringLiteral(node)) return resolve(root, node.text)
    if (ts.isTemplateExpression(node) && node.head.text === '' && node.templateSpans.length === 1) {
      const span = node.templateSpans[0]
      if (ts.isIdentifier(span.expression) && directories.has(span.expression.text)) return resolve(dirname(abs), '.' + span.literal.text)
    }
    return null
  }
  let searchRoot = sf
  if (targetExportName) {
    for (const stmt of sf.statements) if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === targetExportName) { searchRoot = stmt; break }
  }
  const calls = []
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf)
      if (callee === 'build' || callee === 'esbuild.build') {
        const arg = node.arguments[0]
        if (arg && ts.isObjectLiteralExpression(arg)) {
          let entryPoints = [], platform = 'node', loader = undefined
          for (const prop of arg.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const k = prop.name.getText(sf)
            if (k === 'entryPoints') {
              const init = prop.initializer
              if (ts.isObjectLiteralExpression(init)) {
                for (const p of init.properties) if (ts.isPropertyAssignment(p)) { const r = resolveExpr(p.initializer); if (r) entryPoints.push(relative(root, r).replaceAll('\\', '/')) }
              } else if (ts.isArrayLiteralExpression(init)) {
                for (const e of init.elements) { const r = resolveExpr(e); if (r) entryPoints.push(relative(root, r).replaceAll('\\', '/')) }
              } else if (ts.isIdentifier(init) && constMaps.has(init.text)) entryPoints.push(...constMaps.get(init.text))
            } else if (k === 'platform' && ts.isStringLiteral(prop.initializer)) platform = prop.initializer.text
            else if (k === 'loader' && ts.isObjectLiteralExpression(prop.initializer)) {
              loader = {}
              for (const p of prop.initializer.properties) {
                if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.name) && ts.isStringLiteral(p.initializer)) loader[p.name.text] = p.initializer.text
              }
            }
          }
          if (entryPoints.length) calls.push({ entryPoints, platform, loader })
        }
      } else if (callee === 'buildNodeArtifact') {
        const arg = node.arguments[0]
        let entryPoints = []
        if (arg && ts.isIdentifier(arg) && constMaps.has(arg.text)) entryPoints = constMaps.get(arg.text)
        else if (arg && ts.isObjectLiteralExpression(arg)) {
          for (const p of arg.properties) if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer)) entryPoints.push(p.initializer.text)
        }
        if (entryPoints.length) calls.push({ entryPoints, platform: 'node' })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(searchRoot)
  return calls
}

function pkgName(spec) {
  const parts = spec.split('/')
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

const results = {}
for (const [comp, spec] of Object.entries(inventory.components)) {
  if (comp === 'server-runtime' || comp.startsWith('skill-')) continue
  let calls = []
  if (pluginTargets[comp]) {
    const packFile = spec.buildInputs.find(p => p.endsWith('/pack.ts')) ?? `business/${pluginTargets[comp].source}/pack.ts`
    calls = extractBuildCalls(packFile, pluginTargets[comp].exportName)
    if (!calls.length) calls = extractBuildCalls(packFile, null)
  } else {
    const targetFile = spec.buildInputs.find(p => p.startsWith('engineering/release/build/targets/'))
    if (targetFile) calls.push(...extractBuildCalls(targetFile))
    if (comp === 'control-host') {
      calls.push({ entryPoints: ['console/src/ui/app.tsx', 'console/src/ui/production-clients-page.tsx', 'console/src/ui/production-server-page.tsx', 'console/src/ui/shell/app.tsx'], platform: 'browser', external: [] })
    }
    if (comp === 'client-installer') {
      const existing = new Set(calls.flatMap(c => c.entryPoints))
      if (!existing.has('framework/client/ui/src/startup-app.tsx')) calls.push({ entryPoints: ['framework/client/ui/src/startup-app.tsx'], platform: 'browser', external: [] })
    }
  }
  if (!calls.length) throw new Error(`no esbuild entry calls discovered for ${comp}`)
  const inputs = new Set()
  const runtimePkgs = new Set()
  for (const call of calls) {
    const res = await build({
      entryPoints: call.entryPoints.map(p => resolve(root, p)),
      bundle: true, write: false, metafile: true, outdir: 'virtual-out',
      platform: call.platform, format: 'esm', target: call.platform === 'node' ? 'node22' : 'es2022',
      packages: 'external', ...(call.loader ? { loader: call.loader } : {}), logLevel: 'silent',
    })
    for (const [inp, meta] of Object.entries(res.metafile.inputs)) {
      if (!inp.startsWith('node_modules/') && !inp.startsWith('../')) inputs.add(inp)
      for (const imp of meta.imports || []) {
        if (imp.external && !imp.path.startsWith('node:') && !imp.path.startsWith('.') && !imp.path.startsWith('#')) {
          runtimePkgs.add(pkgName(imp.path))
        }
      }
    }
  }
  results[comp] = {
    kind: (pluginTargets[comp] || comp === 'user-guide') ? 'plugin' : 'platform',
    entryPoints: [...new Set(calls.flatMap(c => c.entryPoints))].sort(),
    inputs: [...inputs].sort(),
    runtimePkgs: [...runtimePkgs].sort(),
  }
}
process.stdout.write(JSON.stringify(results))
"""
        raw = subprocess.check_output(
            ['node', '--input-type=module', '-e', metafile_script],
            cwd=ROOT, text=True,
        )
        metafiles = json.loads(raw)
        self.assertGreaterEqual(len(metafiles), 48)
        identities = component_identities(ROOT, self.graph, sorted(metafiles))
        explicit_server_client_paths = {
            'team-collaboration-server': {
                'business/domain/team-collaboration/src/client/releases/control-preparer.ts',
                'business/domain/team-collaboration/src/client/releases/control-tool-entry.ts',
                'business/domain/team-collaboration/src/client/releases/control.ts',
            },
        }
        pkg_cache = {}
        for component, info in sorted(metafiles.items()):
            bundled_files = set(info['inputs'])
            tracked = set(identities[component]['files'])
            with self.subTest(component=component):
                missed = sorted(bundled_files - tracked)
                self.assertEqual(missed, [], f'{component} missed real esbuild inputs: {missed}')

                ep_closure, pending = set(), list(info['entryPoints'])
                while pending:
                    node = pending.pop()
                    if node in ep_closure:
                        continue
                    ep_closure.add(node)
                    pending.extend(self.graph.behavioral.get(node, []))
                dropped = sorted(
                    path for path in (ep_closure - bundled_files)
                    if Path(path).suffix in {'.ts', '.tsx', '.js', '.jsx', '.mjs'}
                )
                self.assertEqual(dropped, [], f'{component} has behavioral entry edges dropped by esbuild: {dropped}')

                is_client_plugin = info['kind'] == 'plugin' and not component.endswith('-server')
                is_server = component.endswith('-server') or component in {
                    'business-host', 'control-cli', 'server-deployment', 'server-install',
                }
                if is_client_plugin:
                    leaked_service = sorted(path for path in tracked if '/src/service/' in path)
                    self.assertEqual(leaked_service, [], f'client plugin {component} pulled service files: {leaked_service}')
                if is_server:
                    allowed = explicit_server_client_paths.get(component, set())
                    leaked_client = sorted(
                        path for path in tracked
                        if (path.startswith('framework/client/ui/') or '/src/client/' in path)
                        and path not in allowed
                    )
                    self.assertEqual(leaked_client, [], f'server component {component} pulled client files: {leaked_client}')

                runtime_pkgs = set(info['runtimePkgs'])
                non_bundle_closure = set()
                pending_scripts = [
                    path for path in tracked
                    if path not in bundled_files
                    and (path.startswith('engineering/release/')
                         or path.startswith('engineering/user-guide/')
                         or path.endswith('/pack.ts')
                         or path.startswith('operations/applications/deployment/'))
                ]
                while pending_scripts:
                    script = pending_scripts.pop()
                    if script in non_bundle_closure or script in bundled_files:
                        continue
                    non_bundle_closure.add(script)
                    pending_scripts.extend(self.graph.behavioral.get(script, []))
                build_pkgs = set(build_inputs.package_inputs(ROOT, sorted(non_bundle_closure), cache=pkg_cache)['declarations'])
                tracked_pkgs = set(build_inputs.package_inputs(ROOT, tracked, cache=pkg_cache)['declarations'])
                phantom_pkgs = sorted(tracked_pkgs - runtime_pkgs - build_pkgs)
                self.assertEqual(
                    phantom_pkgs,
                    [],
                    f'{component} locked phantom npm packages not imported at runtime or build time: {phantom_pkgs}',
                )


if __name__ == '__main__':
    unittest.main()
