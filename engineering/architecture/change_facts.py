# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import re
import os
import subprocess

FRAMEWORK = ('src/runtime/', 'src/protocol/', 'src/client/', 'src/control/', 'src/service/',
             'framework/', 'operations/', 'observability/', 'console/', 'engineering/release/src/')
DEPENDENCY = re.compile(r'\b(?:import|require|dependencies|devDependencies|peerDependencies|optionalDependencies)\b')
SIGNALS = {
    'assertion': r'\b(?:assert|expect)\b',
    'skip-or-focus': r'\b(?:skip|todo|only)\b',
    'filter': r'test.name.pattern|testNamePattern|ICODE_TEST_NAME|ICODE_TEST_FILES',
    'timeout': r'\b(?:timeout|setTimeout)\b',
}
UPGRADE_SIGNALS = {
    'upgrade-manifest-range': r'"(?:hostApi|uiApi|dependencies|service|client)"\s*:|"(?:>=|\^|~)\d+\.\d+',
    'upgrade-schema-constraint': r'(?i)\b(?:CREATE\s+UNIQUE\s+INDEX|ADD\s+CONSTRAINT\b[^\n]{0,80}\bUNIQUE|ALTER\s+TABLE\b[^\n]{0,120}\bNOT\s+NULL)\b',
    'upgrade-deploy-env': r'\$\{[A-Z][A-Z0-9_]*:-[^}]+\}|\bhttp://(?!(?:localhost|127\.0\.0\.1|\[::1\]|business|control)\b)',
}
LIMITS = {'hunks': 80, 'charactersPerSide': 1500}


def summarize_hunk(file, old_line, new_line, before, after):
    text = '\n'.join(before + after)
    categories = []
    if file.startswith(FRAMEWORK):
        categories.append('framework-behavior-or-contract')
    if DEPENDENCY.search(text) or file.endswith(('package.json', 'manifest.json', 'server-manifest.json')):
        categories.append('dependency-or-manifest')
    if (file.startswith(('tests/', 'tools/checks/', '.github/workflows/', 'engineering/testing/',
                         'engineering/architecture/', 'engineering/ci/'))
            or any(file.startswith(owner + '/tests/') for owner in
                   ('business', 'framework', 'operations', 'observability', 'engineering', 'console'))):
        categories.append('test-protection-or-trigger')
    if 'fallback' in file or file.startswith(('.agents/', 'tools/review/')) or file == 'AGENTS.md':
        categories.append('governance')
    if not categories:
        return None
    signals = []
    if 'test-protection-or-trigger' in categories:
        signals.extend(name for name, pattern in SIGNALS.items() if re.search(pattern, text))
    else:
        if 'dependency-or-manifest' in categories and file.endswith(('package.json', 'manifest.json', 'server-manifest.json')):
            if re.search(UPGRADE_SIGNALS['upgrade-manifest-range'], text):
                signals.append('upgrade-manifest-range')
        if 'framework-behavior-or-contract' in categories and file.startswith(('operations/', 'framework/')):
            for name in ('upgrade-schema-constraint', 'upgrade-deploy-env'):
                if re.search(UPGRADE_SIGNALS[name], text):
                    signals.append(name)
    values = ['\n'.join(before), '\n'.join(after)]
    limit = LIMITS['charactersPerSide']
    return {'file': file, 'beforeLine': old_line, 'afterLine': new_line,
            'categories': categories,
            'signals': signals,
            'before': values[0][:limit], 'after': values[1][:limit],
            'truncated': any(len(value) > limit for value in values)}


def collect_change_facts(root, base, head, files):
    result = {'status': 'complete', 'facts': [], 'gaps': [], 'limits': LIMITS,
              'coverage': 'Textual diff excerpts, including context; categories/signals are review candidates, not semantic changes or defects. Aliases, computed calls and complete contract/test mapping are not resolved.'}
    def git(*args):
        return subprocess.check_output(['git', *args], cwd=root, text=True, encoding='utf-8', errors='strict', stderr=subprocess.PIPE, env=dict(os.environ))
    untracked = set(git('ls-files', '--others', '--exclude-standard', '-z').split('\0')) if head is None else set()
    for file in files:
        try:
            if file in untracked:
                path = root / file
                if path.is_symlink() or not path.is_file() or path.stat().st_size > 2_097_152:
                    raise ValueError('untracked input is not a regular file or exceeds 2 MiB')
                source = path.read_text(encoding='utf-8')
                diff = '@@ -0,0 +1 @@\n' + '\n'.join('+' + line for line in source.splitlines())
            else:
                diff = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', base,
                           *([head] if head is not None else []), '--', file)
            if '\x00' in diff or re.search(r'^Binary files .* differ$', diff, re.M):
                raise ValueError('binary diff is not summarized')
            for chunk in re.split(r'^@@ ', diff, flags=re.M)[1:]:
                header, _, body = chunk.partition('\n')
                match = re.match(r'-(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@', header)
                if not match:
                    raise ValueError('unrecognized diff hunk')
                before, after = [], []
                for line in body.splitlines():
                    if line.startswith((' ', '-')):
                        before.append(line[1:])
                    if line.startswith((' ', '+')):
                        after.append(line[1:])
                fact = summarize_hunk(file, int(match[1]), int(match[2]), before, after)
                if fact:
                    if len(result['facts']) >= LIMITS['hunks']:
                        raise ValueError('hunk limit reached; inspect remaining diff')
                    result['facts'].append(fact)
                    if fact['truncated']:
                        result['gaps'].append(file + ': excerpt truncated; inspect full diff')
        except (OSError, UnicodeError, ValueError, subprocess.CalledProcessError) as error:
            result['gaps'].append(f'{file}: {error}')
    if result['gaps']:
        result['status'] = 'partial'
    return result
