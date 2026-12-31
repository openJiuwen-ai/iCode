#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Check repository Markdown links, local anchors, npm commands and inline repo paths.

Uses only the Python standard library. Checks README.md, AGENTS.md, docs/ and
registered module docs for inline/reference links, ATX/Setext/HTML anchors,
repository npm scripts, and exact non-spec inline repository paths against the
git file inventory. Fenced code is excluded from link and inline-path parsing;
commands in examples are inspected, never executed. External URLs and generated
HTML contents are not checked.
"""
import argparse
from html import unescape
from html.parser import HTMLParser
import json
from pathlib import Path
import posixpath
import re
import sys
import subprocess
import unicodedata
from urllib.parse import unquote, urlsplit

sys.dont_write_bytecode = True
LINK = re.compile(r'!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+["\'][^\n]*?["\'])?\s*\)')
REFERENCE = re.compile(r'^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)')
NPM = re.compile(r'\bnpm(?:\.cmd)?\s+run\s+([\w:-]+)')
INLINE_CODE = re.compile(r'(`+)([^`\n]+?)\1')
INLINE_REPO_PATH = re.compile(
    r'^(?:\./)?((?:business|framework|console|observability|engineering|operations|packages)/[A-Za-z0-9_.\-/]+)$'
)


def prose(source):
    source = re.sub(r'<!--.*?-->', lambda m: '\n' * m[0].count('\n'), source, flags=re.S)
    fence = None
    for line in source.splitlines():
        marker = re.match(r'^\s{0,3}(`{3,}|~{3,})', line)
        if fence:
            if re.match(r'^\s{0,3}' + re.escape(fence[0]) + '{' + str(len(fence)) + r',}\s*$', line):
                fence = None
            yield ''
        elif marker:
            fence = marker[1]
            yield ''
        else:
            yield line


class Anchors(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()

    def handle_starttag(self, tag, attrs):
        self.ids.update(value for key, value in attrs if value and (key == 'id' or tag == 'a' and key == 'name'))


def anchors(path):
    source = path.read_text(encoding='utf-8')
    parser = Anchors()
    lines = list(prose(source)) if path.suffix.lower() == '.md' else source.splitlines()
    parser.feed('\n'.join(lines))
    found = parser.ids
    if path.suffix.lower() != '.md':
        return found
    for index, line in enumerate(lines):
        match = re.match(r'^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+\s*)?$', line)
        heading = match[1] if match else None
        if index and re.fullmatch(r'\s{0,3}(?:=+|-+)\s*', line) and lines[index - 1].strip():
            heading = lines[index - 1].strip()
        if heading is None:
            continue
        heading = re.sub(r'!?\[([^\]]+)\]\([^)]*\)', r'\1', heading)
        heading = unescape(re.sub(r'<[^>]*>', '', heading)).lower()
        slug = ''.join(c for c in heading if c in '-_' or not unicodedata.category(c).startswith(('P', 'S', 'C'))).replace(' ', '-')
        candidate = slug
        suffix = 0
        while candidate in found:
            suffix += 1
            candidate = f'{slug}-{suffix}'
        found.add(candidate)
    return found


def documents(root):
    modules = [path for prefix in sorted(MODULE_DOC_ROOTS)
               if (directory := root / prefix).exists()
               for path in directory.rglob('*.md')]
    roots = [root / name for name in sorted(ROOT_DOCUMENTS)
             if name == 'README.md' or (root / name).is_file()]
    return [*roots, *sorted((root / 'docs').rglob('*.md')), *sorted(modules)]


def inline_repo_paths(source):
    for number, line in enumerate(prose(source), 1):
        for match in INLINE_CODE.finditer(line):
            span = match[2].strip().split('#', 1)[0]
            path_match = INLINE_REPO_PATH.match(span)
            if not path_match:
                continue
            candidate = path_match[1].rstrip('/')
            if candidate and '..' not in Path(candidate).parts:
                yield number, candidate


def link_targets(source):
    for number, line in enumerate(prose(source), 1):
        line = re.sub(r'(`+).*?\1', '', line)
        targets = [m[1] for m in LINK.finditer(line)]
        reference = REFERENCE.match(line)
        if reference:
            targets.append(reference[1])
        for target in targets:
            yield number, target.strip('<>')


def navigation_targets(source):
    lines = [re.sub(r'(`+).*?\1', '', line) for line in prose(source)]
    definitions = {}
    for line in lines:
        match = re.match(r'^\s{0,3}\[([^\]]+)\]:\s*(<[^>]+>|\S+)', line)
        if match:
            definitions[' '.join(match[1].lower().split())] = match[2].strip('<>')
    for line in lines:
        if REFERENCE.match(line):
            continue
        for match in LINK.finditer(line):
            if not match[0].startswith('!'):
                yield match[1].strip('<>')
        remaining = LINK.sub('', line)
        for match in re.finditer(r'(!?)\[([^\]]+)\](?:\[([^\]]*)\])?', remaining):
            if match[1]:
                continue
            label = ' '.join((match[3] or match[2]).lower().split())
            if label in definitions:
                yield definitions[label]


ROOT_DOCUMENTS = {'README.md', 'README.zh.md', 'AGENTS.md', 'CONTRIBUTING.md', 'CHANGELOG.md',
                  'SECURITY.md', 'LICENSE.md'}
LANGUAGES = {'zh', 'en'}
GUIDES = {'tutorial', 'how-to', 'reference', 'explanation'}
TOPICS = {'architecture', 'development', 'deployment', 'product', 'specs'}
DOCUMENT_SUFFIXES = {'.md', '.rst', '.txt', '.html'}
FORBIDDEN = ('docs/history/', 'docs/development/evidence/')
MODULE_DOC_ROOTS = {
    'business/foundation/account-access/docs',
    'business/foundation/auth-management/docs',
    'business/foundation/scm-platform/docs',
    'business/foundation/team-groups/docs',
    'business/foundation/agent-management/docs',
    'business/foundation/agent-execution/docs',
    'business/foundation/hook-management/docs',
    'business/foundation/project-management/docs',
    'business/domain/data-access/docs',
    'framework/docs',
    'framework/client/docs',
    'framework/client/ui/docs',
    'framework/service/business-host/docs',
    'operations/devices/docs',
    'operations/applications/docs',
    'operations/applications/deployment/docs',
    'observability/docs',
    'engineering/docs',
    'engineering/release/docs',
    'console/docs',
}


def module_doc_root(name):
    return next((prefix for prefix in sorted(MODULE_DOC_ROOTS, key=len, reverse=True)
                 if name.startswith(prefix + '/')), None)


def repository_files(root):
    output = subprocess.check_output(['git', '-C', str(root), 'ls-files', '-z',
                                      '--cached', '--others', '--exclude-standard'],
                                     text=True, encoding='utf-8')
    return {name for name in output.split('\0') if name and ((root / name).exists() or (root / name).is_symlink())}


def repository_entries(root, inventory=None):
    entries = set(repository_files(root) if inventory is None else inventory)
    for name in list(entries):
        parts = name.split('/')
        for depth in range(1, len(parts)):
            entries.add('/'.join(parts[:depth]))
    return entries


def colocated(path):
    parts = path.parts
    return (path.name in {'README.md', 'AGENTS.md'}
            or path.as_posix() == '.github/PULL_REQUEST_TEMPLATE.md'
            or parts[:2] == ('.agents', 'skills')
            or len(parts) > 2 and parts[0] in {'tests', 'business', 'framework', 'operations',
                                                'observability', 'engineering', 'console'}
            and 'tests' in parts[:-1] and any(part in {'fixtures', 'prompts', 'templates'} for part in parts[1:-1]))


def governance(root, inventory=None):
    root = root.resolve()
    inventory = repository_files(root) if inventory is None else inventory
    errors = []
    project_docs = set()
    for name in sorted(inventory):
        path = Path(name)
        doc_root = module_doc_root(name)
        if name.startswith(FORBIDDEN) or doc_root and ('/history/' in name or '/evidence/' in name):
            errors.append(f'{name}: process artifacts belong in replies/PR/CI, not this directory')
            continue
        if path.parts[0] == 'docs' or doc_root:
            if path.suffix.lower() not in DOCUMENT_SUFFIXES:
                continue
            if not doc_root and path.parts[1] in LANGUAGES:
                if (len(path.parts) != 4 or path.parts[2] not in GUIDES or path.suffix != '.md'
                        or not re.fullmatch(r'[a-z0-9]+(-[a-z0-9]+)*', path.stem)
                        or (path.parts[2] == 'tutorial') != bool(re.match(r'^\d+-', path.stem))):
                    errors.append(f'{name}: invalid guide category, name or tutorial number')
                for lang in sorted(LANGUAGES - {path.parts[1]}):
                    counterpart = Path('docs', lang, *path.parts[2:]).as_posix()
                    if counterpart not in inventory:
                        errors.append(f'{name}: missing translation {counterpart}')
            elif not doc_root and name != 'docs/README.md' and (len(path.parts) < 3 or path.parts[1] not in TOPICS):
                errors.append(f'{name}: place project documents under an approved docs topic')
            project_docs.add(name)
        elif path.suffix.lower() in {'.md', '.rst'} or len(path.parts) == 1 and path.suffix.lower() in DOCUMENT_SUFFIXES:
            if len(path.parts) == 1:
                if name not in ROOT_DOCUMENTS:
                    errors.append(f'{name}: root document is not an approved entry; use docs or external output')
            elif not colocated(path):
                errors.append(f'{name}: document outside docs has no recognized colocated owner')

    for required in ('README.md', 'docs/README.md'):
        if required not in inventory:
            errors.append(f'{required}: required documentation entry is missing')
    nodes = project_docs | ROOT_DOCUMENTS
    edges = {}
    for name in sorted(nodes & inventory):
        path = root / name
        edges[name] = set()
        if path.suffix.lower() != '.md':
            continue
        for target in navigation_targets(path.read_text(encoding='utf-8')):
            url = urlsplit(target)
            if url.scheme or url.netloc or not url.path or url.path.startswith('/'):
                continue
            destination = (path.parent / unquote(url.path)).resolve()
            if destination.is_relative_to(root):
                linked = destination.relative_to(root).as_posix()
                if linked in nodes:
                    edges[name].add(linked)

    def reachable(start):
        seen, pending = set(), [start]
        while pending:
            node = pending.pop()
            if node not in seen:
                seen.add(node)
                pending.extend(edges.get(node, ()))
        return seen

    indexed = reachable('README.md') & reachable('docs/README.md')
    for name in sorted(project_docs - indexed):
        errors.append(f'{name}: document is unreachable from README.md and docs/README.md')
    for name in sorted(project_docs):
        if not (name.startswith('docs/specs/') or '/docs/specs/' in name) or Path(name).name == 'README.md':
            continue
        index = (module_doc_root(name) + '/specs/README.md') if module_doc_root(name) else 'docs/specs/README.md'
        if name not in reachable(index) or index not in inventory:
            errors.append(f'{name}: spec must be reachable from docs/specs/README.md')
        if Path(name).suffix != '.md':
            errors.append(f'{name}: active specs must use Markdown with lifecycle fields')
            continue
        source = '\n'.join(prose((root / name).read_text(encoding='utf-8')))
        for field in ('状态', '范围', '负责角色'):
            values = re.findall(r'^- ' + field + r'[：:][ \t]*(.*?)[ \t]*$', source, flags=re.M)
            if len(values) != 1 or not values[0].strip():
                errors.append(f'{name}: spec requires exactly one nonempty "- {field}：" field')
            elif field == '状态' and values[0] not in {'讨论中', '实现中', '待核实'}:
                errors.append(f'{name}: active spec status must be 讨论中/实现中/待核实; close completed designs')
    return errors


def check(root, inventory=None):
    root = root.resolve()
    scripts = json.loads((root / 'package.json').read_text(encoding='utf-8'))['scripts']
    entries = repository_entries(root, inventory)
    errors = []
    cache = {}
    files = documents(root)
    for path in files:
        relative = path.relative_to(root).as_posix()
        source = path.read_text(encoding='utf-8')
        for number, target in link_targets(source):
            url = urlsplit(target)
            if url.hostname == 'github.com' and re.match(r'^/example/teams(?:-addons)?(?:/|$)', unquote(url.path), re.I):
                errors.append(f'{relative}:{number}: private repository link requires a public reference')
            if url.scheme or url.netloc:
                continue
            if url.path.startswith('/'):
                errors.append(f'{relative}:{number}: use a repository-relative link: {target}')
                continue
            if url.path:
                unquoted = unquote(url.path)
                lexical = posixpath.normpath(posixpath.join(posixpath.dirname(relative), unquoted))
                destination = (path.parent / unquoted).resolve()
            else:
                lexical = relative
                destination = path
            if not destination.is_relative_to(root):
                errors.append(f'{relative}:{number}: link leaves repository: {target}')
            elif (lexical != '.' and lexical not in entries) or not destination.exists():
                errors.append(f'{relative}:{number}: missing link target: {target}')
            elif url.fragment and destination.suffix.lower() in ('.md', '.html'):
                if destination not in cache:
                    cache[destination] = anchors(destination)
                if unquote(url.fragment) not in cache[destination]:
                    errors.append(f'{relative}:{number}: missing anchor: {target}')
        for number, line in enumerate(source.splitlines(), 1):
            for match in NPM.finditer(line):
                if match[1] not in scripts:
                    errors.append(f'{relative}:{number}: unknown repository npm script: {match[1]}')
        if not (relative.startswith('docs/specs/') or '/docs/specs/' in relative):
            for number, candidate in inline_repo_paths(source):
                destination = (root / candidate).resolve()
                if not destination.is_relative_to(root) or candidate not in entries or not destination.exists():
                    errors.append(f'{relative}:{number}: missing inline repository path: {candidate}')
    return files, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[2])
    args = parser.parse_args()
    root = args.root.resolve()
    inventory = repository_files(root)
    files, errors = check(root, inventory=inventory)
    errors.extend(governance(root, inventory=inventory))
    for error in errors:
        print(error, file=sys.stderr)
    print(f'Documentation: {len(files)} Markdown files, {len(errors)} issues')
    return 1 if errors else 0


if __name__ == '__main__':
    raise SystemExit(main())
