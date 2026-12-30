#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[4]))
from engineering.architecture.docs import check, governance


class DocumentationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        self.write('package.json', json.dumps({'scripts': {'dev': 'unused'}}))

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding='utf-8')
        return path

    def test_links_and_anchors(self):
        self.write('README.md', '[中文](docs/guide.md#启动与测试)\n[重复](docs/guide.md#启动与测试-1)\n'
                   '[编码](docs/file%20name.md)\n[资源](docs/view.html#diagram)\n[ref]: docs/guide.md#custom\n')
        self.write('docs/guide.md', '# 启动与测试\n# 启动与测试\n<a id="custom"></a>\n')
        self.write('docs/file name.md', '# Title\n')
        self.write('docs/view.html', '<svg id="diagram"></svg>')
        self.assertEqual(check(self.root)[1], [])
        self.write('docs/guide.md', '# Changed\n')
        errors = check(self.root)[1]
        self.assertEqual(len(errors), 3)
        self.assertTrue(all('missing anchor' in error for error in errors))

    def test_missing_target_and_command_fail_cli(self):
        self.write('README.md', '[missing](docs/gone.md)\n```sh\nnpm run typo\n```\n')
        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[3] / 'architecture/docs.py'), '--root', str(self.root)],
                                text=True, capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('missing link target', result.stderr)
        self.assertIn('unknown repository npm script: typo', result.stderr)

    def test_secondary_root_documents_use_public_references(self):
        self.write('README.md', '# Public')
        self.write('SECURITY.md', '[private](https://github.com/example/teams-addons/blob/main/x.md)')
        self.write('README.zh.md', '[typo](docs/missing.md)')
        errors = check(self.root)[1]
        self.assertTrue(any('private repository link' in issue for issue in errors))
        self.assertTrue(any('README.zh.md:1: missing link' in issue for issue in errors))

    def test_all_document_directories_check_commands_and_links(self):
        self.write('README.md', 'npm run dev\n')
        self.write('docs/development/evidence/old.md', 'npm run removed\n[missing](gone.md)\n')
        errors = check(self.root)[1]
        self.assertEqual(len(errors), 2)
        self.assertTrue(any('missing link target' in error for error in errors))
        self.assertTrue(any('unknown repository npm script: removed' in error for error in errors))

    def test_examples_comments_external_urls_and_setext(self):
        self.write('README.md', 'Title\n=====\n[title](#title)\n'
                   '```md\n[example](absent.md)\n# Fake\n```\n'
                   '<!-- [hidden](absent.md) -->\n`[syntax](absent.md)`\n'
                   '[web](https://example.invalid/no-network)\n')
        self.assertEqual(check(self.root)[1], [])
        self.write('docs/check.md', '[not a heading](../README.md#fake)\n')
        self.assertIn('missing anchor', check(self.root)[1][0])

    def test_missing_readme_and_outside_target(self):
        with self.assertRaises(FileNotFoundError):
            check(self.root)
        self.write('README.md', '[outside](../outside.md)\n')
        self.assertIn('link leaves repository', check(self.root)[1][0])

    def test_corrupt_package_or_document_is_not_ignored(self):
        self.write('README.md', '# OK\n')
        self.write('package.json', '{broken')
        with self.assertRaises(json.JSONDecodeError):
            check(self.root)
        self.write('package.json', '{"scripts":{}}')
        (self.root / 'README.md').write_bytes(b'\xff')
        with self.assertRaises(UnicodeDecodeError):
            check(self.root)

    def test_formal_docs_and_agents_check_inline_repository_paths(self):
        self.write('packages/plugin-sdk/src/index.ts', 'export {}\n')
        self.write('framework/shared/contract.ts', 'export {}\n')
        self.write('README.md', 'See `packages/plugin-sdk/src/index.ts` and `framework/shared/contract.ts#top`.\n'
                   'Wildcards `business/shared/*`, templates `business/domain/<plugin>`, and external `.agents/teams/domain.yaml` stay ignored.\n'
                   '```text\nbusiness/shared/example-only.ts\n```\n')
        self.write('AGENTS.md', 'Guide: [README](README.md), SDK `packages/plugin-sdk`.\n')
        self.write('docs/specs/planned.md', 'Planned path `business/domain/not-created-yet/src/index.ts`.\n')
        self.assertEqual(check(self.root)[1], [])

        self.write('docs/architecture/guide.md', 'Stale [`business/domain/gone/src/contract.ts`](../../framework/shared/contract.ts) and `business/shared`.\n')
        self.write('AGENTS.md', 'Broken [Link](docs/missing.md) and `packages/removed-pkg/index.ts`.\n')
        errors = check(self.root)[1]
        self.assertTrue(any('docs/architecture/guide.md:1: missing inline repository path: business/domain/gone/src/contract.ts' in e for e in errors), errors)
        self.assertTrue(any('docs/architecture/guide.md:1: missing inline repository path: business/shared' in e for e in errors), errors)
        self.assertTrue(any('AGENTS.md:1: missing link target: docs/missing.md' in e for e in errors), errors)
        self.assertTrue(any('AGENTS.md:1: missing inline repository path: packages/removed-pkg/index.ts' in e for e in errors), errors)

    def test_inline_repo_paths_and_links_require_exact_case_and_exclude_gitignored(self):
        self.write('.gitignore', 'packages/plugin-sdk/dist/\n')
        self.write('packages/plugin-sdk/src/index.ts', 'export {}\n')
        self.write('packages/plugin-sdk/dist/index.js', 'export {}\n')
        self.write('README.md', 'Valid [SDK](packages/plugin-sdk/src/index.ts), [Root](./), `packages/plugin-sdk/src/index.ts` and `packages/plugin-sdk`.\n')
        self.assertEqual(check(self.root)[1], [])

        self.write('docs/architecture/case-and-ignored.md',
                   'Wrong case [link](../../packages/Plugin-SDK/src/index.ts), `packages/Plugin-SDK/src/index.ts` and `packages/Plugin-SDK`.\n'
                   'Ignored [link](../../packages/plugin-sdk/dist/index.js), `packages/plugin-sdk/dist/index.js` and `packages/plugin-sdk/dist`.\n')
        errors = check(self.root)[1]
        self.assertTrue(any('case-and-ignored.md:1: missing link target: ../../packages/Plugin-SDK/src/index.ts' in e for e in errors), errors)
        self.assertTrue(any('case-and-ignored.md:1: missing inline repository path: packages/Plugin-SDK/src/index.ts' in e for e in errors), errors)
        self.assertTrue(any('case-and-ignored.md:1: missing inline repository path: packages/Plugin-SDK' in e for e in errors), errors)
        self.assertTrue(any('case-and-ignored.md:2: missing link target: ../../packages/plugin-sdk/dist/index.js' in e for e in errors), errors)
        self.assertTrue(any('case-and-ignored.md:2: missing inline repository path: packages/plugin-sdk/dist/index.js' in e for e in errors), errors)
        self.assertTrue(any('case-and-ignored.md:2: missing inline repository path: packages/plugin-sdk/dist' in e for e in errors), errors)

        self.write('business/domain/agent-tool-management/docs/retired.md', '# Retired\n')
        self.assertTrue(any('business/domain/agent-tool-management/docs/retired.md: document outside docs has no recognized colocated owner' in e for e in governance(self.root)))


class GovernanceTests(unittest.TestCase):
    write = DocumentationTests.write
    def setUp(self):
        DocumentationTests.setUp(self)
        self.write('README.md', '[Docs](docs/README.md)\n')
        self.write('docs/README.md', '[Specs](specs/README.md)\n')
        self.write('docs/specs/README.md', '# 活跃设计\n')

    def test_allowed_docs_and_owned_markdown(self):
        for name in ['src/foo/README.md', '.agents/skills/example/SKILL.md',
                     '.agents/skills/example/references/reference.md',
                     'tests/fixtures/project/description.md', 'tests/prompts/example.md',
                     'tests/templates/example.md']:
            self.write(name, '# Owned material\n')
        self.assertEqual(governance(self.root), [])

    def test_localized_guides_require_parity_numbering_and_navigation(self):
        self.write('docs/zh/tutorial/01-start.md', '# 入门')
        self.assertTrue(any('missing translation' in e for e in governance(self.root)))
        self.write('docs/en/tutorial/01-start.md', '# Start')
        self.assertTrue(any('unreachable' in e for e in governance(self.root)))
        self.write('docs/README.md', '[S](specs/README.md) [中](zh/tutorial/01-start.md) [EN](en/tutorial/01-start.md)')
        self.assertEqual(governance(self.root), [])
        for name in ('tutorial/unordered', 'misc/topic', 'reference/02-config'):
            self.write('docs/zh/' + name + '.md', '# Invalid')
        self.assertEqual(sum('invalid guide' in e for e in governance(self.root)), 3)

    def test_client_documentation_has_explicit_owner_and_requires_index_link(self):
        self.write('framework/client/docs/installation.md', '# Client installation\n')
        self.assertTrue(any('unreachable' in issue for issue in governance(self.root)))
        self.write('docs/README.md', '[Specs](specs/README.md)\n[Client](../framework/client/docs/installation.md)\n')
        self.assertEqual(governance(self.root), [])
        self.write('framework/unowned/docs/example.md', '# Unowned\n')
        self.assertTrue(any('no recognized colocated owner' in issue for issue in governance(self.root)))

    def test_untracked_staged_and_moved_process_files_fail_cli(self):
        self.write('docs/history/result.json', '{}')
        self.write('docs/development/evidence/report.md', '# Result')
        subprocess.run(['git', '-C', str(self.root), 'add', '.'], check=True)
        self.write('summary.md', '# Outside approved root entries')
        self.write('reports/progress.md', '# No owner')
        errors = governance(self.root)
        for name in ['docs/history/result.json', 'docs/development/evidence/report.md', 'summary.md', 'reports/progress.md']:
            self.assertTrue(any(error.startswith(name + ':') for error in errors), errors)
        result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[3] / 'architecture/docs.py'), '--root', str(self.root)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('process artifacts belong', result.stderr)
        (self.root / 'docs/development/evidence/report.md').unlink()
        self.assertFalse(any(error.startswith('docs/development/evidence/report.md:') for error in governance(self.root)), 'tracked deletion is permitted')

    def test_orphan_cycle_and_removed_index_link(self):
        self.write('docs/development/a.md', '[B](b.md)')
        self.write('docs/development/b.md', '[A](a.md)')
        self.assertEqual(len(governance(self.root)), 2)
        self.write('docs/README.md', '[A](development/a.md)\n[Specs](specs/README.md)')
        self.assertEqual(governance(self.root), [])
        self.write('README.md', '# Root without docs entry')
        self.assertTrue(any('unreachable' in error for error in governance(self.root)))

    def test_specs_require_index_and_real_fields_outside_examples(self):
        name = 'docs/specs/change.md'
        self.write(name, '# Design\n```md\n- 状态：讨论中\n- 范围：Example\n- 负责角色：Example\n```')
        errors = governance(self.root)
        self.assertTrue(any('spec must be reachable' in error for error in errors))
        self.assertEqual(sum('requires exactly one' in error for error in errors), 3)
        self.write('docs/specs/README.md', '[Design](change.md)')
        valid = '# Design\n- 状态：讨论中\n- 范围：A bounded change\n- 负责角色：Plugin maintainer\n'
        self.write(name, valid)
        self.assertEqual(governance(self.root), [])
        self.write(name, valid.replace('讨论中', '已完成'))
        self.assertTrue(any('close completed designs' in error for error in governance(self.root)))
        self.write(name, valid + '- 范围：duplicate\n')
        self.assertTrue(any('exactly one' in error for error in governance(self.root)))
        self.write(name, valid.replace('A bounded change', ''))
        self.assertTrue(any('范围' in error for error in governance(self.root)))
        self.write(name, valid.replace('Plugin maintainer', ''))
        self.assertTrue(any('负责角色' in error for error in governance(self.root)))

    def test_unused_definitions_and_images_do_not_replace_index_entries(self):
        self.write('docs/development/guide.md', '# Guide')
        index = '[Specs](specs/README.md)\n[guide]: development/guide.md\n'
        self.write('docs/README.md', index + '![Guide](development/guide.md)')
        self.assertTrue(any('unreachable' in error for error in governance(self.root)))
        self.write('docs/README.md', index + '[Guide]')
        self.assertEqual(governance(self.root), [])

    def test_invalid_topic_and_indexed_html(self):
        self.write('docs/random.md', '# Misplaced')
        self.assertTrue(any('approved docs topic' in error for error in governance(self.root)))
        (self.root / 'docs/random.md').unlink()
        self.write('docs/architecture/map.html', '<html></html>')
        self.assertTrue(any('unreachable' in error for error in governance(self.root)))
        self.write('docs/README.md', '[Map](architecture/map.html)\n[Specs](specs/README.md)')
        self.assertEqual(governance(self.root), [])

    def test_git_discovery_error_is_not_an_empty_inventory(self):
        from unittest.mock import patch
        with patch('engineering.architecture.docs.subprocess.check_output', side_effect=subprocess.CalledProcessError(1, 'git')):
            with self.assertRaises(subprocess.CalledProcessError):
                governance(self.root)

    def test_registered_module_docs_keep_links_reachability_and_spec_fields(self):
        self.write('docs/README.md', '[Specs](specs/README.md)\n[Data Access](../business/domain/data-access/docs/README.md)\n')
        self.write('business/domain/data-access/docs/README.md', '[Guide](guide.md)\n[Spec](specs/README.md)\n')
        self.write('business/domain/data-access/docs/guide.md', '# Guide\n[Spec](specs/change.md#change)\n')
        self.write('business/domain/data-access/docs/specs/README.md', '[Change](change.md)\n')
        spec = 'business/domain/data-access/docs/specs/change.md'
        self.write(spec, '# Change\n- 状态：讨论中\n- 范围：Data access\n- 负责角色：Maintainer\n')
        self.assertEqual(check(self.root)[1], [])
        self.assertEqual(governance(self.root), [])
        self.write(spec, '# Change\n- 状态：讨论中\n')
        self.assertTrue(any('requires exactly one' in error for error in governance(self.root)))
        self.write(spec, '# Change\n- 状态：讨论中\n- 范围：Data access\n- 负责角色：Maintainer\n')
        self.write('business/domain/data-access/docs/guide.md', '# Guide\n[Lost](missing.md)\n')
        self.assertTrue(any('missing link target' in error for error in check(self.root)[1]))

    def test_unregistered_module_docs_and_orphans_fail(self):
        self.write('business/domain/unknown/docs/guide.md', '# No registered owner\n')
        self.assertTrue(any('no recognized colocated owner' in error for error in governance(self.root)))
        self.write('business/domain/data-access/docs/guide.md', '# Orphan\n')
        self.assertTrue(any('unreachable' in error for error in governance(self.root)))
        self.write('business/domain/data-access/docs/history/progress.md', '# Process output\n')
        self.assertTrue(any('process artifacts belong' in error for error in governance(self.root)))


if __name__ == '__main__':
    unittest.main()
