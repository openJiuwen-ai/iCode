# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[4]))
from engineering.architecture.source_comments import violations


class SourceCommentsTest(unittest.TestCase):
    def check(self, files, expected, exceptions=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for path, source in files.items():
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_text(source, encoding='utf-8')
            self.assertCountEqual(violations(root, files, exceptions or {}), expected)

    def test_javascript_syntax_and_directives(self):
        self.check({
            'ui.tsx': """const text = 'https://example.org/#path'
const sample = `// fixture /* payload */`
const re = /[/][/]/g
const title = <p>// text{/* docs/spec.md */}</p>
/** summary */
const n = 1 /* note */ + 2
// @ts-expect-error
accept(null)
// @ts-expect-error stale reason
// eslint-disable-next-line no-control-regex
const mod = import(/* @vite-ignore */ text)
// eslint-disable-next-line no-control-regex -- more text
""",
            'index.mjs': '#!/usr/bin/env node\n// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.\n// see README\n',
            'styles.ts': 'const themeCss = `p {color: red} /* note */`\nstyle.textContent = `/* note */`',
            'ui.css': 'p::before { content: "/* text */"; }\n/* explanation */',
            'business/third-party/tool.js': '// upstream',
        }, [('ui.tsx', i) for i in (4, 5, 6, 9, 12)] + [('index.mjs', 3), ('ui.css', 2), ('styles.ts', 1), ('styles.ts', 2)])

    def test_review_markers_are_scoped(self):
        self.check({
            'a.ts': '// fallback-reviewed: known\n// fallback-reviewed: missing\n// fallback-reviewed: known extra',
            'b.ts': '/* fallback-reviewed: known */',
        }, [('a.ts', 2), ('a.ts', 3), ('b.ts', 1)], {'known': {'file': 'a.ts'}})

    def test_apache_header_requires_exact_notice(self):
        license_text = (Path(__file__).resolve().parents[4] / 'LICENSE').read_text(encoding='utf-8')
        template = license_text.split('Copyright [yyyy] [name of copyright owner]')[-1].strip()
        block = 'Copyright (C) 2026 Example Contributors\n' + template
        self.check({
            'valid.ts': '/* ' + block + ' */\nconst n = 1',
            'valid.sh': '#!/bin/sh\n' + '\n'.join('# ' + line for line in block.splitlines()),
            'truncated.css': '/* ' + block[:-20] + ' */',
            'extra.ts': '/* ' + block + '\n * other text */',
            'late.ts': 'export const n = 1\n\n/* ' + block + ' */',
        }, [('truncated.css', 1), ('extra.ts', 1), ('late.ts', 3)])

    def test_workflow_input_preserves_script_metadata_and_raw_module_text(self):
        path = 'business/tests/support/workflow-designer/scripts/example.py'
        metadata = '# /// script\n# requires-python = ">=3.9"\n# ///\n'
        self.check({path: metadata + '"""Original workflow text"""\n# note\n',
                    'bad.py': '# /// script\n# explanation\n# ///\n'},
                   [(path, 5), ('bad.py', 1), ('bad.py', 2), ('bad.py', 3)])

    def test_scripts_and_runtime_strings(self):
        self.check({
            'a.py': '#!/usr/bin/env python3\n"""Summary"""\nvalue = "# text"  # noqa: E402\n# note\n',
            'b.py': '"""Help"""\nprint(__doc__)\nprint("""# value""")  # note',
            'task.sh': '#!/bin/sh\necho "$# ${var#x} # value"\ncat <<EOF\n# data\nEOF\nrun  # note\n',
            'task.ps1': "#Requires -Version 7.0\nWrite-Host '# text' # note\n<# note #>\n",
            'source.ps1': "Add-Type -TypeDefinition @'\n// comment\n'@\n",
            'native.go': '//go:build windows\npackage main\nvar url = "https://example.org"\n/* docs */',
            'init.sql': "SELECT '-- data'; -- note\n/* note */",
            'Dockerfile': '# syntax=docker/dockerfile:1\nFROM base\n# note',
            'setup.cmd': '@echo off\nREM note',
        }, [('a.py', 2), ('a.py', 4), ('b.py', 3), ('task.sh', 6), ('task.ps1', 2), ('task.ps1', 3),
            ('source.ps1', 2), ('native.go', 4), ('init.sql', 1), ('init.sql', 2), ('Dockerfile', 3), ('setup.cmd', 2)])


if __name__ == '__main__':
    unittest.main()
