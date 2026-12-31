// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { deliveryPolicy } from '../../../security/delivery-dependencies.js'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { caseTest, checkpoint as assert } from '../../../testing/flow-test.js'
import { platformAcceptanceTestingBundle, checkedTestingBundle, type ImportContext } from '../../../testing/project-testing/adapters.js'
import { exportDfxCatalog, exportRepositoryQuality } from '../../../testing/project-testing/catalog.js'
import {
  assertCatalogBlueprintRefs,
  checkedCatalog,
  validateCatalogBlueprintRefs,
} from '../../../testing/project-testing/contracts/index.js'
import {
  loadUpgradeScenarioSpecs,
  upgradeOutcome,
  upgradeSummary,
  type UpgradeMatrixEntry,
  type UpgradeScenarioSpec,
} from '../../../testing/project-testing/dfx-results.js'
import {
  loadSecretAllowlist,
  parseSecretAllowlist,
  scanTextForSecrets,
  scanWorkspaceSecrets,
  sha256Hex,
} from '../../../security/secret-scan.js'
import {
  loadSastBaseline,
  parseSastBaseline,
  scanSourceForSast,
  scanWorkspaceSast,
} from '../../../security/sast-scan.js'
import {
  dependencyRoots,
  generateCycloneDxSbom,
  generateSbomFromLockfile,
  runSbomCli,
} from '../../../security/sbom.js'
import {
  AuditInfraError,
  combineNpmAudits,
  SECURITY_DFX_CASE_ID,
  buildSecurityDfxSummary,
  parseDependencyAuditReport,
  parseNpmAuditJson,
  parseOsvAuditJson,
  runDependencyAuditCli,
} from '../../../security/dependency-audit.js'

const pemPrivateKey = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ')
const githubClassicToken = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')
const githubFineGrainedPat = ['github_pat', '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz012345'].join('_')
const teamsApiToken = ['ict', 'liveTokenSample0123456789abcdef'].join('_')
const awsAccessKey = ['AKIA', '9876543210FEDCBA'].join('')
const feishuWebhook = ['https://open.feishu.cn/open-apis/bot/v2/hook/', '12345678-1234-1234-1234-123456789abc'].join('')
const dbConnWithSecret = ['postgresql://prod_user:', 'Sup3rS3cretPw', '@db.prod.example.com:5432/teams'].join('')

caseTest('secret scanner detects private keys, tokens, and credential URIs while allowing safe content and exact exemptions', {
  category: 'unit',
  reason: 'Verifies deterministic secret detection accuracy, redaction safety, strict allowlist validation, and git-range scanning.',
}, async () => {
  const sample = [
    `const key = "${pemPrivateKey}"`,
    `const gh = "${githubClassicToken}"`,
    `const pat = "${githubFineGrainedPat}"`,
    `const ict = "${teamsApiToken}"`,
    `const aws = "${awsAccessKey}"`,
    `const hook = "${feishuWebhook}"`,
    `const uri = "${dbConnWithSecret}"`,
  ].join('\n')

  const hits = scanTextForSecrets(sample, 'src/config.ts')
  const ruleIds = new Set(hits.map(h => h.ruleId))
  assert.ok(ruleIds.has('private-key-pem'))
  assert.ok(ruleIds.has('github-token'))
  assert.ok(ruleIds.has('teams-api-token'))
  assert.ok(ruleIds.has('aws-access-key'))
  assert.ok(ruleIds.has('feishu-webhook-secret'))
  assert.ok(ruleIds.has('inline-uri-credential'))
  assert.equal(hits.length, 7)
  for (const hit of hits) {
    assert.equal(hit.exempted, false)
    assert.ok(!hit.redactedPreview.includes('Sup3rS3cretPw'))
    assert.ok(!hit.redactedPreview.includes('A1b2C3d4E5f6G7h8I9j0'))
  }

  const safeText = [
    'const db = "postgresql://icode:icode@127.0.0.1:5432/icode_teams"',
    'const tmpl = "postgresql://teams:replace-with-password@pg.example.org:5432/teams"',
    'const ref = "postgresql://user:${DB_PASSWORD}@db.internal:5432/app"',
    'const note = "normal text without any credentials or secrets"',
  ].join('\n')
  assert.deepEqual(scanTextForSecrets(safeText, 'src/safe.ts'), [])
  assert.equal(scanTextForSecrets(dbConnWithSecret.replace('Sup3rS3cretPw', 'prefix{token}'), 'src/config.ts').length, 1)

  const allowlist = parseSecretAllowlist({
    schemaVersion: 1,
    entries: [
      {
        file: 'src/config.ts',
        ruleId: 'teams-api-token',
        matchSha256: sha256Hex(teamsApiToken),
        reason: 'Unit test exact fixture exemption',
      },
    ],
  })
  const withExemption = scanTextForSecrets(`const t = "${teamsApiToken}"`, 'src/config.ts', allowlist)
  assert.equal(withExemption.length, 1)
  assert.equal(withExemption[0]!.exempted, true)
  assert.equal(withExemption[0]!.exemptionReason, 'Unit test exact fixture exemption')

  const wrongFile = scanTextForSecrets(`const t = "${teamsApiToken}"`, 'src/other.ts', allowlist)
  assert.equal(wrongFile[0]!.exempted, false)

  assert.throws(
    () => parseSecretAllowlist({
      schemaVersion: 1,
      entries: [{ file: 'src/*', ruleId: 'github-token', matchSha256: 'a'.repeat(64), reason: 'wildcard forbidden' }],
    }),
    /no globs/i,
  )
  assert.throws(
    () => parseSecretAllowlist({
      schemaVersion: 1,
      entries: [{ file: '../outside.ts', ruleId: 'github-token', matchSha256: 'a'.repeat(64), reason: 'traversal forbidden' }],
    }),
    /traversal/i,
  )

  const repoDir = await mkdtemp(join(tmpdir(), 'sec-secret-scan-'))
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim()
    git('init', '--quiet')
    await writeFile(join(repoDir, 'clean.ts'), 'export const ok = 1\n')
    git('add', 'clean.ts')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'init')
    const baseSha = git('rev-parse', 'HEAD')

    await writeFile(join(repoDir, 'leaked.ts'), `export const tok = "${teamsApiToken}"\n`)
    git('add', 'leaked.ts')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'add leak')

    const rangeReport = await scanWorkspaceSecrets({ root: repoDir, baseRef: baseSha, headRef: 'HEAD' })
    assert.equal(rangeReport.mode, 'git-range')
    assert.equal(rangeReport.passed, false)
    assert.equal(rangeReport.unexemptedCount, 1)
    assert.equal(rangeReport.findings[0]!.file, 'leaked.ts')
    assert.equal(rangeReport.findings[0]!.ruleId, 'teams-api-token')

    git('rm', '-q', 'leaked.ts')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'remove file')
    const intermediate = await scanWorkspaceSecrets({ root: repoDir, baseRef: baseSha })
    assert.equal(intermediate.unexemptedCount, 1)
    const vendor = join(repoDir, 'business/third-party')
    await mkdir(vendor, { recursive: true })
    await writeFile(join(vendor, 'payload.txt'), ' '.repeat(2 * 1024 * 1024) + teamsApiToken)
    assert.equal((await scanWorkspaceSecrets({ root: repoDir })).unexemptedCount, 1)
    await writeFile(join(repoDir, 'attachment.bin'), Buffer.of(0, 1, 2))
    const partial = await scanWorkspaceSecrets({ root: repoDir, maxFileBytes: 1024 })
    assert.equal(partial.passed, false)
    assert.deepEqual(partial.unscanned, ['attachment.bin', 'business/third-party/payload.txt'])

    await assert.rejects(
      () => scanWorkspaceSecrets({ root: repoDir, baseRef: '--all' }),
      /Invalid base git ref/i,
    )
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})

caseTest('SAST AST scanner catches dangerous anti-patterns and allows safe constructs and strict baselines', {
  category: 'unit',
  reason: 'Verifies AST-based static security rules catch eval/new Function/child_process exec/shell:true/dangerouslySetInnerHTML/insecure TLS without false positives on safe APIs.',
}, () => {
  const vulnerable = [
    "import { exec, execFile, spawn } from 'node:child_process'",
    "import * as vm from 'node:vm'",
    'export function run(input: string) {',
    '  eval(input)',
    '  const fn = new Function("a", input)',
    '  exec(`ls ${input}`)',
    '  spawn("sh", ["-c", input], { shell: true })',
    '  vm.runInNewContext(input)',
    '  document.write(input)',
    '  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"',
    '  const tlsOpts = { rejectUnauthorized: false }',
    '  return { fn, tlsOpts, el: <div dangerouslySetInnerHTML={{ __html: input }} /> }',
    '}',
  ].join('\n')

  const findings = scanSourceForSast('src/bad.tsx', vulnerable)
  const rules = new Set(findings.map(f => f.ruleId))
  assert.ok(rules.has('no-eval'))
  assert.ok(rules.has('no-new-function'))
  assert.ok(rules.has('no-child-process-exec'))
  assert.ok(rules.has('no-child-process-shell-true'))
  assert.ok(rules.has('no-vm-code-execution'))
  assert.ok(rules.has('no-document-write'))
  assert.ok(rules.has('no-insecure-tls'))
  assert.ok(rules.has('no-dangerously-set-inner-html'))
  assert.equal(findings.filter(f => f.ruleId === 'no-insecure-tls').length, 2)

  const safeCode = [
    "import { execFile, spawn } from 'node:child_process'",
    'export function safe(arg: string) {',
    '  const match = /hello/.exec(arg)',
    '  execFile("git", ["status", arg])',
    '  spawn("node", ["-v"], { shell: false })',
    '  const tlsOpts = { rejectUnauthorized: true }',
    '  const doc = "eval(1) new Function() dangerouslySetInnerHTML rejectUnauthorized: false"',
    '  return { match, tlsOpts, doc }',
    '}',
  ].join('\n')
  assert.deepEqual(scanSourceForSast('src/safe.ts', safeCode), [])

  const singleEval = scanSourceForSast('src/legacy.ts', 'eval("1")')
  assert.equal(singleEval.length, 1)
  const baseline = parseSastBaseline({
    schemaVersion: 1,
    entries: [
      {
        file: 'src/legacy.ts',
        ruleId: 'no-eval',
        fingerprint: singleEval[0]!.fingerprint,
        reason: 'Reviewed synthetic baseline entry',
      },
    ],
  })
  const baselinedFindings = scanSourceForSast('src/legacy.ts', 'eval("1")', baseline)
  assert.equal(baselinedFindings[0]!.baselined, true)
  assert.equal(baselinedFindings[0]!.baselineReason, 'Reviewed synthetic baseline entry')

  assert.throws(
    () => parseSastBaseline({
      schemaVersion: 1,
      entries: [{ file: 'src/**', ruleId: 'no-eval', fingerprint: 'a'.repeat(64), reason: 'bad glob' }],
    }),
    /no globs/i,
  )
})

caseTest('delivery checks follow the contributing lock path and preserve shared runtime packages', {
  category: 'unit', reason: 'Hoisting and workspace links can give a tool and an application the same package or separate installations of one version.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-lock-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const packages = {
    '': { name: 'app', version: '1.0.0', devDependencies: { c8: '1' }, dependencies: { runtime: '1' } },
    'node_modules/c8': { version: '1.0.0', dependencies: { glob: '1', shared: '1' } },
    'node_modules/runtime': { version: '1.0.0', dependencies: { glob: '1' }, peerDependenciesMeta: { color: { optional: true } } },
    'node_modules/shared': { version: '1.0.0' },
    'node_modules/glob': { version: '1.0.0', dependencies: { color: '1' } },
    'node_modules/color': { version: '1.0.0' },
    'node_modules/runtime/node_modules/glob': { version: '1.0.0' },
    'node_modules/client': { link: true, resolved: 'packages/client' },
    'packages/client': { name: 'client', version: '1.0.0', dependencies: { shared: '1' } },
  }
  const save = async () => {
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
    return deliveryPolicy(root)
  }
  const policy = await save()
  const glob = { name: 'glob', version: '1.0.0' }
  assert.throws(() => policy.checkSource(join(root, 'node_modules/glob'), glob), /Development dependency.*glob@1/)
  policy.checkSource(join(root, 'node_modules/runtime/node_modules/glob'), glob)
  assert.throws(() => policy.checkSource(join(root, 'node_modules/runtime/node_modules/glob'), { ...glob, version: '2.0.0' }), /differs from lock/)
  policy.checkSource(join(root, 'node_modules/color'), { name: 'color', version: '1.0.0' })
  policy.checkSource(join(root, 'node_modules/shared'), { name: 'shared', version: '1.0.0' })
  const linked = join(root, 'checkout')
  await mkdir(linked)
  await mkdir(join(root, 'node_modules'))
  await symlink(join(root, 'node_modules'), join(linked, 'node_modules'), 'junction')
  await writeFile(join(linked, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
  const checkout = deliveryPolicy(linked)
  checkout.checkSource(join(root, 'node_modules/runtime/node_modules/glob'), glob)
  assert.throws(() => checkout.checkSource(join(root, 'node_modules/glob'), glob), /Development dependency/)
  assert.throws(() => checkout.checkSource(join(root, 'node_modules-copy/runtime/node_modules/glob'), glob), /Development dependency/)
  assert.throws(() => checkout.checkSource(join(root, 'node_modules/runtime/node_modules/glob'), { ...glob, version: '2.0.0' }), /differs from lock/)
  const developmentOnly = { ...packages, 'packages/client': { name: 'client', version: '1.0.0' } }
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: developmentOnly }))
  assert.throws(() => deliveryPolicy(root).checkSource(join(root, 'node_modules/shared'), { name: 'shared', version: '1.0.0' }), /Development dependency/)
})

caseTest('full lock SBOM keeps tooling while delivery rejects nested tooling and unreachable data packages', {
  category: 'unit', reason: 'A development inventory, a copied installation and the base64 component payload have different scopes.',
}, async test => {
  const { bom } = await generateSbomFromLockfile('package-lock.json')
  const policy = deliveryPolicy('.')
  for (const name of ['eslint', 'typescript-eslint', 'eslint-plugin-react-hooks', 'c8', 'glob', 'minimatch', '@isaacs/nonrecursive-glob-match', 'minipass', 'path-scurry', 'lru-cache', 'caniuse-lite']) {
    const component = bom.components.find(item => (item.group ? item.group + '/' : '') + item.name === name)
    assert.ok(component, name)
    assert.throws(() => policy.checkSource(join('node_modules/stray/node_modules', name), { name, version: component.version }), /Development dependency/, name)
  }
  const root = await mkdtemp(join(tmpdir(), 'delivery-tree-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const nested = 'node_modules/@example/eslint/node_modules/lru-cache'
  await mkdir(join(root, nested), { recursive: true })
  const files: Record<string, string> = {}
  const add = async (path: string, pkg: object) => {
    const text = JSON.stringify(pkg)
    await writeFile(join(root, path), text)
    files['app/' + path] = Buffer.from(text).toString('base64')
  }
  await add('package.json', { dependencies: { '@example/eslint': '1' }, devDependencies: { c8: '1' } })
  await add('node_modules/@example/eslint/package.json', { name: '@example/eslint', version: '1.0.0', dependencies: { 'lru-cache': '7' } })
  await add(nested + '/package.json', { name: 'lru-cache', version: '7.18.3' })
  files['app/NOTICE'] = Buffer.from('eslint@10 node_modules/c8/package.json').toString('base64')
  policy.checkInstalled(root)
  policy.checkArtifact(files)
  await add('node_modules/@example/eslint/package.json', { name: '@example/eslint', version: '1.0.0' })
  assert.throws(() => policy.checkInstalled(root), /Development dependency.*lru-cache@7/)
  assert.throws(() => policy.checkArtifact(files), /Development dependency.*lru-cache@7/)
  await add(nested + '/package.json', { name: 'c8', version: '12.0.0' })
  assert.throws(() => policy.checkInstalled(root), /Development dependency.*c8@12/)
  assert.throws(() => policy.checkArtifact(files), /Development dependency.*c8@12/)
})

caseTest('CycloneDX 1.5 SBOM generator deterministically builds complete components, hashes, and dependency graph', {
  category: 'unit',
  reason: 'Verifies offline CycloneDX 1.5 SBOM structure, deterministic serialNumber/SHA-256, omitDev filtering, and atomic file output.',
}, async () => {
  const sampleLockfile = {
    name: 'sample-app',
    version: '1.2.3',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'sample-app',
        version: '1.2.3',
        dependencies: { '@scope/alpha': '^1.0.0' },
        devDependencies: { beta: '^2.0.0' },
      },
      'node_modules/@scope/alpha': {
        version: '1.0.4',
        resolved: 'https://registry.npmjs.org/@scope/alpha/-/alpha-1.0.4.tgz',
        integrity: `sha512-${Buffer.from('alpha-digest-bytes').toString('base64')}`,
        license: 'MIT',
        dependencies: { gamma: '^3.0.0' },
      },
      'node_modules/gamma': {
        version: '3.1.0',
        integrity: `sha256-${Buffer.from('gamma-digest-bytes').toString('base64')}`,
        license: '(Apache-2.0 OR MIT)',
      },
      'node_modules/beta': {
        version: '2.0.1',
        dev: true,
        license: 'ISC',
      },
    },
  }

  const fixedTime = '2026-12-22T00:00:00.000Z'
  const first = generateCycloneDxSbom(sampleLockfile, { timestamp: fixedTime })
  const second = generateCycloneDxSbom(sampleLockfile, { timestamp: fixedTime })
  assert.equal(first.bom.bomFormat, 'CycloneDX')
  assert.equal(first.bom.specVersion, '1.5')
  assert.match(first.bom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/)
  assert.equal(first.summary.sbomSha256, second.summary.sbomSha256)
  assert.equal(first.bom.serialNumber, second.bom.serialNumber)
  assert.equal(first.summary.componentCount, 3)
  assert.equal(first.summary.prodComponentCount, 2)
  assert.equal(first.summary.devComponentCount, 1)

  const alpha = first.bom.components.find(c => c.group === '@scope' && c.name === 'alpha')
  assert.ok(alpha)
  assert.equal(alpha!.purl, 'pkg:npm/%40scope/alpha@1.0.4')
  assert.equal(alpha!.hashes?.[0]?.alg, 'SHA-512')
  assert.deepEqual(alpha!.licenses, [{ license: { id: 'MIT' } }])
  assert.deepEqual(first.bom.components.find(item => item.name === 'gamma')?.licenses, [{ expression: '(Apache-2.0 OR MIT)' }])
  const privateUrl = structuredClone(sampleLockfile)
  privateUrl.packages['node_modules/@scope/alpha'].resolved += '?token=forbidden'
  assert.throws(() => generateCycloneDxSbom(privateUrl), /Distribution URL/)

  const rootDeps = first.bom.dependencies.find(d => d.ref === 'pkg:npm/sample-app@1.2.3')
  assert.deepEqual(rootDeps?.dependsOn, ['pkg:npm/%40scope/alpha@1.0.4', 'pkg:npm/beta@2.0.1'])
  const alphaDeps = first.bom.dependencies.find(d => d.ref === 'pkg:npm/%40scope/alpha@1.0.4')
  assert.deepEqual(alphaDeps?.dependsOn, ['pkg:npm/gamma@3.1.0'])

  const prodOnly = generateCycloneDxSbom(sampleLockfile, { omitDev: true, timestamp: fixedTime })
  assert.equal(prodOnly.summary.componentCount, 2)
  assert.equal(prodOnly.summary.devComponentCount, 0)

  const workDir = await mkdtemp(join(tmpdir(), 'sec-sbom-cli-'))
  try {
    const lockPath = join(workDir, 'package-lock.json')
    const outPath = join(workDir, 'out', 'sbom.cdx.json')
    const sumPath = join(workDir, 'out', 'sbom-summary.json')
    await mkdir(join(workDir, 'out'), { recursive: true })
    await writeFile(lockPath, JSON.stringify(sampleLockfile))
    const cliSummary = await runSbomCli([
      '--lockfile', lockPath,
      '--output', outPath,
      '--summary-output', sumPath,
      '--timestamp', fixedTime,
    ])
    assert.ok(!Array.isArray(cliSummary))
    assert.equal(cliSummary.componentCount, 3)
    const writtenBom = JSON.parse(await readFile(outPath, 'utf8')) as { bomFormat: string; components: unknown[] }
    assert.equal(writtenBom.bomFormat, 'CycloneDX')
    assert.equal(writtenBom.components.length, 3)
    await runSbomCli(['--all-locks', workDir, '--timestamp', fixedTime])
    const summaries = JSON.parse(await readFile(join(workDir, 'index.json'), 'utf8'))
    assert.deepEqual(Object.keys(dependencyRoots).sort(), ['main', 'registry'])
    assert.equal(summaries.length, 2)
    for (const [key, path] of Object.entries(dependencyRoots)) {
      const output = await readFile(join(workDir, `${key}.cdx.json`), 'utf8')
      assert.deepEqual(JSON.parse(output).metadata.component.licenses, [{ license: { id: 'Apache-2.0' } }])
      const digest = sha256Hex(await readFile(join(path, 'package-lock.json'), 'utf8'))
      assert.ok(summaries.some((row: { lockfileSha256: string; sbomSha256: string }) =>
        row.lockfileSha256 === digest && row.sbomSha256 === sha256Hex(output)))
    }
    const index = join(workDir, 'index.json')
    const verify = () => runDependencyAuditCli(['--sbom-json', index, '--json'])
    assert.ok((await verify()).summary)
    await writeFile(index, JSON.stringify(summaries.slice(1)))
    await assert.rejects(verify(), /Incomplete SBOM index/)
    await writeFile(index, JSON.stringify(summaries))
    await writeFile(join(workDir, 'registry.cdx.json'), '{}')
    await assert.rejects(verify(), /SBOM mismatch: registry/)
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('dependency audit parser and Security DFX summary integrate with platformAcceptanceTestingBundle', {
  category: 'unit',
  reason: 'Verifies npm audit and OSV JSON parsing, INFRA error handling, and schema-valid DFX PlatformAcceptanceSummary generation.',
}, async () => {
  const cleanNpm = parseNpmAuditJson({
    auditReportVersion: 2,
    vulnerabilities: {},
    metadata: { vulnerabilities: { info: 0, low: 1, moderate: 2, high: 0, critical: 0, total: 3 } },
  })
  assert.equal(cleanNpm.status, 'ok')
  assert.equal(cleanNpm.counts?.criticalHigh, 0)
  assert.equal(cleanNpm.counts?.moderate, 2)
  assert.equal(cleanNpm.counts?.low, 1)

  const vulnNpm = parseNpmAuditJson({
    auditReportVersion: 2,
    vulnerabilities: {
      'bad-pkg': {
        severity: 'high',
        via: [{ title: 'Prototype Pollution', url: 'https://github.com/advisories/GHSA-0000' }],
      },
    },
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 1, total: 2 } },
  })
  assert.equal(vulnNpm.counts?.criticalHigh, 2)
  assert.equal(vulnNpm.vulnerabilities[0]?.packageName, 'bad-pkg')
  const aggregate = combineNpmAudits({ main: cleanNpm, registry: vulnNpm })
  assert.equal(aggregate.counts?.criticalHigh, 2)
  assert.equal(aggregate.counts?.total, 5)
  assert.equal(aggregate.vulnerabilities[0]?.packageName, 'registry/bad-pkg')
  assert.equal(combineNpmAudits({ main: { ...cleanNpm, status: 'infra' }, registry: vulnNpm }).status, 'infra')

  assert.throws(
    () => parseNpmAuditJson({ error: { code: 'ENOTFOUND', summary: 'registry unreachable' } }),
    AuditInfraError,
  )

  const osvReport = parseOsvAuditJson({
    results: [
      {
        packages: [
          {
            package: { name: 'osv-lib' },
            vulnerabilities: [
              { id: 'GHSA-1', summary: 'Critical RCE', database_specific: { severity: 'CRITICAL' } },
              { id: 'GHSA-2', summary: 'Medium DoS', database_specific: { severity: 'MODERATE' } },
            ],
          },
        ],
      },
    ],
  })
  assert.equal(osvReport.counts?.critical, 1)
  assert.equal(osvReport.counts?.moderate, 1)
  assert.equal(osvReport.counts?.criticalHigh, 1)
  assert.equal(parseDependencyAuditReport(osvReport).source, 'osv')

  const passingSummary = await buildSecurityDfxSummary(
    {
      audit: cleanNpm,
      secrets: {
        schemaVersion: 1,
        scannedAt: '2026-12-22T00:00:00.000Z',
        mode: 'workspace',
        scannedFiles: 100,
        totalMatches: 1,
        exemptedCount: 1,
        unexemptedCount: 0,
        passed: true,
        findings: [],
        exemptedFindings: [],
      },
      sast: {
        schemaVersion: 1,
        scannedAt: '2026-12-22T00:00:00.000Z',
        scannedFiles: 80,
        totalFindings: 0,
        baselinedCount: 0,
        highFindingsCount: 0,
        passed: true,
        findings: [],
        baselinedFindings: [],
      },
      sbom: {
        schemaVersion: 1,
        bomFormat: 'CycloneDX',
        specVersion: '1.5',
        serialNumber: 'urn:uuid:00000000-0000-5000-8000-000000000000',
        generatedAt: '2026-12-22T00:00:00.000Z',
        rootName: 'icode-teams',
        rootVersion: '0.2.0',
        componentCount: 850,
        prodComponentCount: 400,
        devComponentCount: 450,
        omitDev: false,
        lockfileSha256: 'a'.repeat(64),
        sbomSha256: 'b'.repeat(64),
      },
    },
    {
      runId: 'security-dfx-test-1',
      startedAt: '2026-12-22T00:00:00.000Z',
      finishedAt: '2026-12-22T00:01:00.000Z',
      reportUrl: 'https://github.com/example/teams/actions/runs/1',
    },
  )

  assert.equal(passingSummary.cases[0]?.id, SECURITY_DFX_CASE_ID)
  assert.equal(passingSummary.cases[0]?.status, 'PASS')
  assert.equal(passingSummary.cases[0]?.dfxMetrics?.length, 4)

  const ctx: ImportContext = {
    sourceId: 'repository',
    profile: 'dfx',
    target: {
      kind: 'source',
      identity: `source:${'a'.repeat(40)}`,
      label: 'MAIN',
      repository: 'https://github.com/example/teams',
      revision: 'a'.repeat(40),
    },
    environment: { name: 'github-actions', dimensions: { platform: 'linux' } },
    reportUrl: 'https://github.com/example/teams/actions/runs/1',
  }
  const bundle = checkedTestingBundle(platformAcceptanceTestingBundle(undefined, passingSummary, ctx))
  assert.equal(bundle.runs[0]?.outcome, 'passed')
  assert.equal(bundle.runs[0]?.profile, 'dfx')

  const infraSummary = await buildSecurityDfxSummary(
    {
      audit: {
        schemaVersion: 1,
        source: 'npm-audit',
        status: 'infra',
        auditedAt: '2026-12-22T00:00:00.000Z',
        vulnerabilities: [],
        infraError: 'ENOTFOUND: registry unreachable',
      },
    },
    {
      runId: 'security-dfx-infra-1',
      startedAt: '2026-12-22T00:00:00.000Z',
      finishedAt: '2026-12-22T00:01:00.000Z',
    },
  )
  assert.equal(infraSummary.cases[0]?.status, 'INFRA')
  assert.equal(infraSummary.cases[0]?.dfxMetrics?.[0]?.status, 'failed')
  const infraBundle = checkedTestingBundle(platformAcceptanceTestingBundle(undefined, infraSummary, ctx))
  assert.equal(infraBundle.runs[0]?.outcome, 'error')

  const failingSummary = await buildSecurityDfxSummary(
    { audit: vulnNpm },
    {
      runId: 'security-dfx-fail-1',
      startedAt: '2026-12-22T00:00:00.000Z',
      finishedAt: '2026-12-22T00:01:00.000Z',
    },
  )
  assert.equal(failingSummary.cases[0]?.status, 'FAIL')
  assert.ok((failingSummary.cases[0]?.violations?.length ?? 0) >= 1)

  const badSbomDir = await mkdtemp(join(tmpdir(), 'sec-bad-sbom-'))
  try {
    const rawCdxPath = join(badSbomDir, 'sbom.cdx.json')
    await writeFile(rawCdxPath, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [] }))
    let stderr = ''
    try {
      execFileSync(process.execPath, ['--import', 'tsx', 'engineering/security/dependency-audit.ts', '--sbom-json', rawCdxPath], {
        cwd: process.cwd(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      assert.fail('Expected dependency-audit CLI to reject raw CycloneDX file passed to --sbom-json')
    } catch (error) {
      stderr = String((error as { stderr?: string }).stderr ?? '')
    }
    assert.match(stderr, /--sbom-json expects an SbomSummary file/)
  } finally {
    await rm(badSbomDir, { recursive: true, force: true })
  }
})

caseTest('repository workspace passes secret-scan, sast-scan, and offline SBOM generation with zero unexempted violations', {
  category: 'unit',
  reason: 'Guards the live repository against unexempted secrets, SAST high-severity regressions, and broken package-lock.json SBOM generation.',
}, async () => {
  const root = process.cwd()
  const allowlist = await loadSecretAllowlist(join(root, 'engineering/security/secret-allowlist.json'))
  const secretReport = await scanWorkspaceSecrets({ root, allowlist })
  assert.equal(
    secretReport.unexemptedCount,
    0,
    `Unexpected secret findings: ${JSON.stringify(secretReport.findings, null, 2)}`,
  )
  assert.equal(secretReport.passed, true)

  const baseline = await loadSastBaseline(join(root, 'engineering/security/sast-baseline.json'))
  const sastReport = await scanWorkspaceSast({ root, baseline })
  assert.equal(
    sastReport.highFindingsCount,
    0,
    `Unexpected SAST findings: ${JSON.stringify(sastReport.findings, null, 2)}`,
  )
  assert.equal(sastReport.passed, true)

  const { bom, summary } = await generateSbomFromLockfile(join(root, 'package-lock.json'))
  assert.equal(bom.bomFormat, 'CycloneDX')
  assert.equal(bom.specVersion, '1.5')
  assert.ok(summary.componentCount >= 1)
  assert.match(summary.sbomSha256, /^[a-f0-9]{64}$/)
})

caseTest('repository quality catalog exports live DFX definitions when caseRoot is null while rejecting missing DFX assets', {
  category: 'unit',
  reason: 'Prevents Main checks project-testing catalog export from failing on retired DFX asset references or external business use case links when caseRoot is null.',
}, async () => {
  const root = process.cwd()
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const { catalog, map } = await exportRepositoryQuality({
    root,
    sourceId: 'repository',
    repository: 'https://github.com/example/teams',
    revision,
  })
  const dfxCaseIds = catalog.capabilities
    .filter(cap => cap.key.startsWith('dfx-'))
    .flatMap(cap => (cap.useCases ?? []).map(uc => uc.id))
  assert.ok(dfxCaseIds.includes(SECURITY_DFX_CASE_ID))
  assert.ok(dfxCaseIds.includes('dfx-perf-06-business-pg-query-baseline'))
  assert.ok(!dfxCaseIds.includes('dfx-perf-04-icode-launch-overhead'))
  assert.ok(!dfxCaseIds.includes('dfx-perf-05-packaged-client-baseline'))
  assert.ok(!dfxCaseIds.includes('dfx-perf-07-windows-client-baseline'))
  assert.ok(catalog.capabilities.length > 0)
  assert.deepEqual(map.concerns, [])
  await assert.rejects(
    exportRepositoryQuality({
      root,
      sourceId: 'repository',
      repository: 'https://github.com/example/teams',
      revision,
      blueprintPath: '.agents/teams/blueprint.yaml',
    }),
    /ENOENT/,
  )

  const missingAssetDir = await mkdtemp(join(tmpdir(), 'dfx-missing-asset-'))
  try {
    await mkdir(join(missingAssetDir, 'engineering/testing/project-testing'), { recursive: true })
    await writeFile(
      join(missingAssetDir, 'engineering/testing/project-testing/dfx-catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        dimensions: [{
          key: 'perf',
          title: '性能',
          concernKey: 'mod-framework-client',
          method: 'performance',
          stages: ['reliability-perf'],
          scope: 'perf',
          conditions: ['cond'],
          limits: ['limit'],
        }],
        cases: [{
          id: 'dfx-perf-99-missing-asset',
          dimension: 'perf',
          group: '性能',
          title: 'Missing asset fixture',
          summary: 'Missing asset fixture summary',
          actors: ['system'],
          sourcePath: 'does/not/exist.ts',
          assets: ['does/not/exist.ts'],
          rerunCommand: 'npm run test:focus -- does/not/exist.ts',
          measurement: [{ label: 'm', value: 'v' }],
          budgets: [{ key: 'ms', label: 'ms', budget: { operator: '≤', value: 10 }, unit: 'ms' }],
          stages: [{
            id: 's1',
            title: 'stage',
            goal: 'goal',
            mode: 'automated',
            steps: [{ id: 'st1', action: 'run', expect: 'ok' }],
          }],
        }],
      }),
    )
    await assert.rejects(
      () => exportDfxCatalog({
        root: missingAssetDir,
        sourceId: 'repository',
        repository: 'https://github.com/example/teams',
        revision,
        dfx: { catalog: 'engineering/testing/project-testing/dfx-catalog.json', maxAgeMinutes: 1440 },
      }),
      /references missing asset: does\/not\/exist\.ts/,
    )
  } finally {
    await rm(missingAssetDir, { recursive: true, force: true })
  }
})

caseTest('dynamic upgradeOutcome derives denominator and client-container rules from authoritative scenario metadata', {
  category: 'unit',
  reason: 'Verifies upgradeOutcome dynamically supports 18/18 (including client-less U18), 17/18 failures, partial runs, historical 15/15 reports, and future U19 additions without hardcoding counts or scenario IDs.',
}, () => {
  const specs = loadUpgradeScenarioSpecs()
  const total = specs.length
  const ratio = (passed: number) => `${Number((passed * 100 / total).toFixed(2))}%（${passed}/${total}）`
  const original = specs.filter(spec => Number(spec.code.slice(1)) <= 18)
  assert.deepEqual(original.map(spec => spec.code), Array.from({ length: 18 }, (_, i) => 'U' + String(i + 1).padStart(2, '0')))
  const u18Spec = specs.find(spec => spec.code === 'U18')
  assert.ok(u18Spec)
  assert.equal(u18Spec!.requiresClientContainers, false)
  assert.equal(original.filter(spec => spec.requiresClientContainers).length, 17)

  const makeEntry = (spec: UpgradeScenarioSpec, status = 'passed', withClient = spec.requiresClientContainers): UpgradeMatrixEntry => ({
    id: spec.id,
    status,
    containers: (withClient ? ['pg', 'server', 'client1'] : ['pg', 'server', 'exporter', 'airgap-importer'])
      .map(role => `teams-ul-${spec.code.slice(1).padStart(12, '0')}-${role}`),
    startedAt: '2026-12-30T00:00:00.000Z',
    finishedAt: '2026-12-30T00:01:00.000Z',
  })

  const fullMatrix = upgradeOutcome(specs.map(spec => makeEntry(spec)), { notRun: 0 })!
  assert.equal(fullMatrix.status, 'PASS')
  assert.equal(fullMatrix.dfxMetrics.find(m => m.key === 'matrixPassRate')?.actual, ratio(total))
  assert.equal(fullMatrix.dfxMetrics.find(m => m.key === 'matrixPassRate')?.status, 'passed')
  assert.equal(fullMatrix.dfxMetrics.find(m => m.key === 'rollbackDataLoss')?.actual, '0 项')
  assert.equal(fullMatrix.dfxMetrics.find(m => m.key === 'convergenceFailedNodes')?.actual, '0 台')

  const missingClientEvidence = upgradeOutcome(
    specs.map(spec => makeEntry(spec, 'passed', spec.code === 'U01' ? false : spec.requiresClientContainers)),
    { notRun: 0 },
  )!
  assert.equal(missingClientEvidence.status, 'FAIL')
  assert.equal(missingClientEvidence.dfxMetrics.find(m => m.key === 'matrixPassRate')?.actual, ratio(total - 1))
  assert.equal(missingClientEvidence.dfxMetrics.find(m => m.key === 'rollbackDataLoss'), undefined)
  assert.equal(missingClientEvidence.dfxMetrics.find(m => m.key === 'convergenceFailedNodes'), undefined)

  const oneFailed = upgradeOutcome(
    specs.map(spec => makeEntry(spec, spec.code === 'U18' ? 'failed' : 'passed')),
    { notRun: 0 },
  )!
  assert.equal(oneFailed.status, 'FAIL')
  assert.equal(oneFailed.dfxMetrics.find(m => m.key === 'matrixPassRate')?.actual, ratio(total - 1))
  assert.equal(oneFailed.dfxMetrics.find(m => m.key === 'rollbackDataLoss'), undefined)
  assert.equal(oneFailed.dfxMetrics.find(m => m.key === 'convergenceFailedNodes'), undefined)

  const u17Spec = specs.find(spec => spec.code === 'U17')!
  const partialU17 = upgradeOutcome([makeEntry(u17Spec)], { notRun: total - 1 })!
  assert.equal(partialU17.status, 'FAIL')
  assert.equal(partialU17.dfxMetrics.find(m => m.key === 'matrixPassRate')?.actual, ratio(1))
  assert.equal(partialU17.dfxMetrics.find(m => m.key === 'rollbackDataLoss'), undefined)
  assert.equal(partialU17.dfxMetrics.find(m => m.key === 'convergenceFailedNodes'), undefined)

  const historical15Entries = specs.slice(0, 15).map(spec => makeEntry(spec, 'passed', true))
  const historical15 = upgradeOutcome(historical15Entries, { notRun: 0 }, { expectedCount: 15 })!
  assert.equal(historical15.status, 'PASS')
  assert.equal(historical15.dfxMetrics.find(m => m.key === 'matrixPassRate')?.actual, '100%（15/15）')
  assert.equal(historical15.dfxMetrics.find(m => m.key === 'rollbackDataLoss')?.actual, '0 项')
  assert.equal(historical15.dfxMetrics.find(m => m.key === 'convergenceFailedNodes')?.actual, '0 台')

  const simulated19Specs: UpgradeScenarioSpec[] = [
    ...original,
    { id: 'U19-simulated-future-upgrade', code: 'U19', name: 'Simulated U19', requiresClientContainers: true },
  ]
  const simulated19Summary = upgradeSummary(
    {
      schema: 1,
      results: simulated19Specs.map(spec => makeEntry(spec)),
      notRun: [],
    },
    undefined,
    { expectedScenarios: simulated19Specs },
  )
  assert.equal(simulated19Summary.cases[0]?.status, 'PASS')
  assert.equal(simulated19Summary.cases[0]?.dfxMetrics.find(m => m.key === 'matrixPassRate')?.actual, '100%（19/19）')
  assert.equal(simulated19Summary.cases[0]?.dfxMetrics.find(m => m.key === 'rollbackDataLoss')?.actual, '0 项')

  assert.throws(
    () => upgradeOutcome([makeEntry(specs[0]!), makeEntry(specs[0]!)]),
    /Invalid upgrade matrix entry/,
  )
  assert.throws(
    () => upgradeOutcome([{ id: `U${total + 1}-unknown`, status: 'passed' }]),
    /Unexpected upgrade matrix scenario/,
  )
})

caseTest('project-testing Phase 1 contracts validate catalog provenance and blueprint domain/flow references', {
  category: 'unit',
  reason: 'Verifies synced contract validation rejects unknown domains, unknown flow steps, and domain-mismatched flowRefs while accepting aligned multi-repo catalogs.',
}, () => {
  const blueprint = {
    domains: [
      { key: 'eng-release' },
      { key: 'ops-deployment-devices' },
      { key: 'plat-client' },
    ],
    flows: [
      {
        key: 'enterprise-airgap-delivery',
        title: 'Airgap delivery',
        steps: [
          { key: 'dual-repo-bundle', title: 'Dual repo bundle', domainKeys: ['eng-release', 'ops-deployment-devices'] },
        ],
      },
    ],
  }
  const catalog = checkedCatalog({
    schemaVersion: 2,
    sourceId: 'repository',
    repository: 'https://github.com/example/teams',
    revision: 'a'.repeat(40),
    provenance: {
      sources: [
        { repository: 'https://github.com/example/teams', revision: 'a'.repeat(40), role: 'main' },
      ],
      blueprintRevision: 'b'.repeat(40),
    },
    capabilities: [
      {
        key: 'airgap-delivery',
        title: 'Airgap delivery',
        method: 'unit',
        owners: ['release'],
        scope: 'airgap',
        conditions: ['none'],
        limits: ['none'],
        assets: ['engineering/tests/unit/release/offline-release-bundle.test.ts'],
        entry: { command: 'npm run test:focus -- engineering/tests/unit/release/offline-release-bundle.test.ts' },
        maintenance: [],
        useCases: [
          {
            id: 'dlv-airgap-sample',
            group: 'airgap',
            title: 'Airgap roundtrip',
            actors: ['admin'],
            steps: ['export and import'],
            source: { title: 'offline-release-bundle.test.ts', path: 'engineering/tests/unit/release/offline-release-bundle.test.ts' },
            domainKey: 'eng-release',
            relatedDomainKeys: ['ops-deployment-devices'],
            flowRefs: [{ flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' }],
          },
        ],
      },
    ],
  })
  assert.deepEqual(validateCatalogBlueprintRefs(catalog, blueprint), [])
  assertCatalogBlueprintRefs(catalog, blueprint)

  const mismatched = structuredClone(catalog)
  mismatched.capabilities[0]!.useCases![0]!.domainKey = 'plat-client'
  mismatched.capabilities[0]!.useCases![0]!.relatedDomainKeys = []
  const issues = validateCatalogBlueprintRefs(mismatched, blueprint)
  assert.equal(issues.length, 1)
  assert.equal(issues[0]?.kind, 'flow-step-domain-mismatch')
  assert.throws(() => assertCatalogBlueprintRefs(mismatched, blueprint), /do not intersect/)
})
