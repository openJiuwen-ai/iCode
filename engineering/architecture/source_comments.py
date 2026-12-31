# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import ast
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tokenize

ROOT = Path(__file__).resolve().parents[2]
APACHE_NOTICE = (
    'Licensed under the Apache License, Version 2.0 (the "License"); '
    'you may not use this file except in compliance with the License. '
    'You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0 '
    'Unless required by applicable law or agreed to in writing, software '
    'distributed under the License is distributed on an "AS IS" BASIS, '
    'WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. '
    'See the License for the specific language governing permissions and limitations under the License.'
)
JS = {'.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'}
COPYRIGHT = re.compile(r'(?:Copyright (?:\(c\) |© )?\d{4}[-–\d]* .+|Copyright \(c\) .+ \d{4}\. All rights reserved\.|SPDX-License-Identifier: [\w.+-]+)', re.I)
DIRECTIVES = {
    'js': r'@ts-(?:expect-error|ignore|check|nocheck)|@vite-ignore|eslint-disable-next-line [\w@/-]+(?:,\s*[\w@/-]+)*|[#@]__PURE__',
    '.py': r'noqa: [A-Z]+\d+(?:, [A-Z]+\d+)*|pragma: no cover|type: ignore(?:\[[\w,-]+\])?',
    '.go': r'go:(?:build [\w!&|(). ]+|uintptrescapes|noinline|embed \S+)',
    '.sh': r'shellcheck (?:disable|enable)=SC\d+(?:,SC\d+)*',
    '.ps1': r'(?i:requires -Version [\d.]+)',
    'docker': r'(?:syntax|escape|check)=\S+',
}


def python_comments(source, *, workflow_input=False):
    metadata = re.match(r'\A# /// script\n# requires-python = "[^"\n]+"\n# ///\n', source)
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type == tokenize.COMMENT:
            if token.start[0] <= 2 and re.fullmatch(r'#\s*(?:-\*-\s*)?coding[:=]\s*[-\w.]+(?:\s*-\*-)?', token.string):
                continue
            if metadata and token.start[0] <= metadata[0].count('\n'):
                continue
            yield token.start[0], token.string[1:].strip()
    tree = ast.parse(source)
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and ast.get_docstring(node):
            if isinstance(node, ast.Module) and (workflow_input or any(isinstance(item, ast.Name) and item.id == '__doc__' for item in ast.walk(tree))):
                continue
            yield node.body[0].lineno, 'docstring'


QUOTED = r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*' '''
C_COMMENTS = re.compile(QUOTED + r'|\x60[^\x60]*\x60|(?P<comment>//[^\n]*|/\*[\s\S]*?\*/)', re.X)
SQL_COMMENTS = re.compile(r"""'(?:''|[^'])*'|"(?:""|[^"])*"|(?P<comment>--[^\n]*|/\*[\s\S]*?\*/)""")
SHELL = re.compile(QUOTED + r'''|\\.|(?P<comment>(?<!\S)\#[^\n]*)|<<-?\s*['"]?(?P<end>\w+)['"]?''', re.X)
POWERSHELL = re.compile(r'''(?P<cs>Add-Type\s+-TypeDefinition\s+)?@(?P<quote>['"])[ \t]*\n[\s\S]*?^(?P=quote)@|''' +
                        r'''"(?:\x60.|[^"\x60])*"|'(?:''|[^'])*'|\x60.|(?P<comment><\#[\s\S]*?\#>|\#[^\n]*)''', re.M | re.I)


def script_comments(kind, source):
    if kind in {'docker', '.cmd'}:
        marker = r'^\s*#(.*)' if kind == 'docker' else r'^\s*@?(?:rem\s+|::)(.*)'
        for number, line in enumerate(source.splitlines(), 1):
            if match := re.match(marker, line, re.I):
                yield number, match[1].strip()
        return
    pattern = {'.sh': SHELL, '.ps1': POWERSHELL, '.sql': SQL_COMMENTS}.get(kind, C_COMMENTS)
    pos = 0
    while match := pattern.search(source, pos):
        pos = match.end()
        if kind == '.sh' and match['end']:
            end = re.search(r'(?m)^\t*' + re.escape(match['end']) + r'$', source[pos:])
            if end:
                pos += end.end()
        elif kind == '.ps1' and match['cs']:
            offset = source.count('\n', 0, match.start()) + 1
            body = match[0].split('\n', 1)[1].rsplit('\n', 1)[0]
            for line, value in script_comments('.cs', body):
                yield offset + line, value
        elif match['comment']:
            value = re.sub(r'^(?://|--|/\*|<#|#)|(?:\*/|#>)$', '', match[0])
            yield source.count('\n', 0, match.start()) + 1, value.strip()


def source_kind(path):
    if path.startswith('business/third-party/'):
        return None
    file = Path(path)
    if file.suffix in JS:
        return 'js'
    if file.name == 'teams-deploy':
        return '.sh'
    if file.name.startswith('Dockerfile') and file.suffix != '.dockerignore':
        return 'docker'
    if file.name.startswith('Jenkinsfile'):
        return '.groovy'
    if file.suffix in {'.py', '.go', '.sh', '.ps1', '.sql', '.cmd', '.css'}:
        return file.suffix


def apache_header(value):
    lines = [re.sub(r'^\s*\*?\s*', '', line) for line in value.splitlines()]
    return bool(lines and COPYRIGHT.fullmatch(lines[0]) and lines[0].lower().startswith('copyright ')
                and ' '.join(' '.join(lines[1:]).split()) == APACHE_NOTICE)


def violations(root, paths, exceptions):
    scripts = []
    for path in paths:
        kind = source_kind(path)
        if not kind or not (root / path).is_file() or (root / path).is_symlink():
            continue
        if kind in {'js', '.css'}:
            scripts.append(path)
            continue
        source = (root / path).read_text(encoding='utf-8-sig')
        if kind == '.py':
            comments = python_comments(source, workflow_input=path.startswith('business/tests/support/workflow-designer/scripts/'))
        else:
            comments = script_comments(kind, source)
        header = set()
        if kind in {'.py', '.sh', '.ps1', 'docker'}:
            lines = source.splitlines()
            start = int(source.startswith('#!'))
            for end in range(start, min(len(lines), start + 20)):
                if not lines[end].startswith('#'):
                    break
                if apache_header('\n'.join(text[1:] for text in lines[start:end+1])):
                    header.update(range(start + 1, end + 2))
                    break
        for line, value in comments:
            if line in header or (line <= 2 and apache_header(value)):
                continue
            if line == 1 and kind in {'.py', '.sh', '.ps1'} and source.startswith('#!'):
                continue
            if not COPYRIGHT.fullmatch(value) and not re.fullmatch(DIRECTIVES.get(kind, r'(?!)'), value):
                yield path, line
    if scripts:
        output = subprocess.check_output(['node', str(Path(__file__).with_name('source-comments.mjs'))],
                                         cwd=root, text=True, input=json.dumps(scripts))
        for record in output.splitlines():
            path, line, value = json.loads(record)
            if COPYRIGHT.fullmatch(value) or (line <= 2 and apache_header(value)):
                continue
            if source_kind(path) == 'js':
                if re.fullmatch(DIRECTIVES['js'], value):
                    continue
                marker = re.fullmatch(r'fallback-reviewed: ([\w-]+)', value)
                if marker and exceptions.get(marker[1], {}).get('file') == path:
                    continue
            yield path, line


def main():
    paths = subprocess.check_output(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
                                    cwd=ROOT, text=True).split('\0')
    exceptions = json.loads((ROOT / 'engineering/architecture/fallback-exceptions.json').read_text(encoding='utf-8'))
    errors = list(violations(ROOT, paths, exceptions))
    for path, line in errors:
        print(f'{path}:{line}: 源码只保留机器指令和必要版权声明', file=sys.stderr)
    print(f'[source-comments] {len(errors)} violations')
    return bool(errors)


if __name__ == '__main__':
    sys.exit(main())
