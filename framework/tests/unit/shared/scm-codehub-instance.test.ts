// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { codehubHostAllowed, normalizeCodehubApiBase, parseCodehubAllowedHosts, type CodehubInstanceResolution } from '../../../shared/scm/contract.js'

const hostWildcard = ['*.corp.example']
const exact = ['codehub-dev.corp.example']

caseTest('parseCodehubAllowedHosts normalizes entries and rejects every malformed whitelist entry', {
  category: 'unit',
  reason: 'Locks the shared CodeHub whitelist parser (spec §3.2.1) before host startup consumes it; pure functions, no database or network.',
}, () => {
  checkpoint.deepEqual(parseCodehubAllowedHosts(undefined), [], 'an unset variable parses to no entries')
  checkpoint.deepEqual(parseCodehubAllowedHosts(''), [], 'an empty variable parses to no entries')
  checkpoint.deepEqual(parseCodehubAllowedHosts('   '), [], 'a blank variable parses to no entries')
  checkpoint.deepEqual(parseCodehubAllowedHosts(' ,, ,'), [], 'only empty pieces parse to no entries')
  checkpoint.deepEqual(parseCodehubAllowedHosts(' *.Corp.Example , codehub-DEV.corp.example,  *.corp.example ,,open.codehub.corp.example '),
    ['*.corp.example', 'codehub-dev.corp.example', 'open.codehub.corp.example'],
    'entries are trimmed, lowercased, de-duplicated and keep their order')

  const invalid: Array<[string, string]> = [
    ['*', 'bare wildcard'],
    ['*.', 'wildcard without a suffix'],
    ['*.192.0.2.1', 'wildcard over an IP literal'],
    ['192.0.2.0/24', 'CIDR range'],
    ['169.254.169.254', 'IP literal'],
    ['[::1]', 'IPv6 literal'],
    ['localhost', 'localhost'],
    ['https://codehub-dev.corp.example', 'entry with a protocol'],
    ['codehub-dev.corp.example:8443', 'entry with a port'],
    ['codehub-dev.corp.example/api', 'entry with a path'],
    ['codehub -dev.corp.example', 'entry with inner whitespace'],
    ['-bad.example', 'entry with an invalid label'],
    ['a..example', 'entry with an empty label'],
  ]
  for (const [entry, label] of invalid) {
    checkpoint.throws(() => parseCodehubAllowedHosts(`*.corp.example,${entry}`),
      (error: Error) => error instanceof Error && error.message.includes('ICODE_CODEHUB_ALLOWED_HOSTS: invalid entry'),
      `rejects ${label}: ${entry}`)
  }
})

caseTest('codehubHostAllowed suffix wildcards span multiple subdomain levels and exact entries match one host', {
  category: 'unit',
  reason: 'Locks the whitelist match semantics (spec §1.2 decision 12) that gate every user-filled CodeHub instance; pure function.',
}, () => {
  checkpoint.equal(codehubHostAllowed('codehub-dev.corp.example', hostWildcard), true)
  checkpoint.equal(codehubHostAllowed('open.codehub.corp.example', hostWildcard), true, 'the wildcard covers multiple subdomain levels')
  checkpoint.equal(codehubHostAllowed('a.b.c.corp.example', hostWildcard), true)
  checkpoint.equal(codehubHostAllowed('corp.example', hostWildcard), false, 'the wildcard never matches the suffix domain itself')
  checkpoint.equal(codehubHostAllowed('xcorp.example', hostWildcard), false, 'the suffix must align on a label boundary')
  checkpoint.equal(codehubHostAllowed('evil-corp.example', hostWildcard), false)
  checkpoint.equal(codehubHostAllowed('codehub-dev.example.com', exact), false, 'an exact entry does not match other hosts')
  checkpoint.equal(codehubHostAllowed('codehub-dev.corp.example', exact), true)
  checkpoint.equal(codehubHostAllowed('CODEHUB-DEV.CORP.EXAMPLE', exact), true, 'host names are matched case-insensitively')
  checkpoint.equal(codehubHostAllowed('codehub-dev.corp.example', []), false, 'an empty whitelist rejects every host')
})

caseTest('normalizeCodehubApiBase enforces the anti-SSRF address rules and the whitelist, with loopback only for tests', {
  category: 'unit',
  reason: 'Locks the shared instance normalization (spec §3.2.2 and §4 same-network isolation row) reused by host startup and scm-platform; pure function, no network.',
}, () => {
  const ok = normalizeCodehubApiBase('https://codehub-dev.corp.example', hostWildcard)
  checkpoint.deepEqual(ok, { ok: true, apiBase: 'https://codehub-dev.corp.example/api/v4', host: 'codehub-dev.corp.example' })
  checkpoint.deepEqual(normalizeCodehubApiBase('https://open.codehub.corp.example/api/v4/', hostWildcard),
    { ok: true, apiBase: 'https://open.codehub.corp.example/api/v4', host: 'open.codehub.corp.example' },
    'an explicit /api/v4 (with trailing slash) normalizes to the same origin-anchored base')

  const rejected = (raw: string, allowed: readonly string[] = hostWildcard, options?: { allowLoopback?: boolean }): Extract<CodehubInstanceResolution, { ok: false }> => {
    const resolution = normalizeCodehubApiBase(raw, allowed, options)
    if (resolution.ok) throw new Error(`expected ${raw} to be rejected, got ${resolution.apiBase}`)
    return resolution
  }

  checkpoint.deepEqual(rejected('https://198.51.100.40'),
    { ok: false, code: 'connection-instance-invalid', status: 400, message: 'instance address must not be an IP literal or localhost' },
    'a bare IPv4 literal is rejected before the whitelist')
  checkpoint.equal(rejected('https://[::1]/api/v4').code, 'connection-instance-invalid')
  checkpoint.equal(rejected('https://localhost').code, 'connection-instance-invalid')
  checkpoint.equal(rejected('http://codehub-dev.corp.example').code, 'connection-instance-invalid', 'plain http is rejected')
  checkpoint.equal(rejected('https://u:p@codehub-dev.corp.example').code, 'connection-instance-invalid', 'credentials are rejected')
  checkpoint.equal(rejected('https://codehub-dev.corp.example/?team=x').code, 'connection-instance-invalid', 'a query is rejected')
  checkpoint.equal(rejected('https://codehub-dev.corp.example/#fragment').code, 'connection-instance-invalid', 'a fragment is rejected')
  checkpoint.equal(rejected('https://codehub-dev.corp.example/api/v3').code, 'connection-instance-invalid', 'a non-/api/v4 path is rejected')
  checkpoint.equal(rejected('https://codehub-dev.corp.example/admin').code, 'connection-instance-invalid')
  checkpoint.equal(rejected(' https://codehub-dev.corp.example').code, 'connection-instance-invalid', 'surrounding whitespace is rejected')
  checkpoint.equal(rejected('https://codehub-dev.cor p.example').code, 'connection-instance-invalid', 'inner whitespace is rejected')
  checkpoint.equal(rejected('not a url').code, 'connection-instance-invalid')
  checkpoint.equal(rejected('ftp://codehub-dev.corp.example').code, 'connection-instance-invalid')

  checkpoint.deepEqual(rejected('https://codehub.internal.example'),
    { ok: false, code: 'connection-instance-not-allowed', status: 403, message: 'instance host is not in the allowed hosts' },
    'a syntactically valid host outside the whitelist is explicitly not-allowed')
  checkpoint.equal(rejected('https://corp.example').code, 'connection-instance-not-allowed',
    'the whitelist wildcard does not admit the suffix domain itself')
  checkpoint.deepEqual(normalizeCodehubApiBase('https://codehub-dev.corp.example', exact), { ok: true, apiBase: 'https://codehub-dev.corp.example/api/v4', host: 'codehub-dev.corp.example' },
    'an exact whitelist entry admits exactly that host')
  checkpoint.equal(rejected('https://codehub-dev.corp.example', []).code, 'connection-instance-not-allowed', 'an empty whitelist rejects every user-filled instance')

  const loopback = ['127.0.0.1']
  checkpoint.deepEqual(normalizeCodehubApiBase('http://127.0.0.1:8080', loopback, { allowLoopback: true }),
    { ok: true, apiBase: 'http://127.0.0.1:8080/api/v4', host: '127.0.0.1' },
    'allowLoopback admits exactly the http loopback stand-in')
  checkpoint.deepEqual(normalizeCodehubApiBase('http://127.0.0.1:8080/api/v4/', loopback, { allowLoopback: true }),
    { ok: true, apiBase: 'http://127.0.0.1:8080/api/v4', host: '127.0.0.1' })
  checkpoint.equal(rejected('http://127.0.0.1:8080', loopback).code, 'connection-instance-invalid',
    'without allowLoopback the same address stays invalid')
  checkpoint.equal(rejected('http://127.0.0.1:8080', hostWildcard, { allowLoopback: true }).code, 'connection-instance-not-allowed',
    'allowLoopback does not bypass the whitelist')
  checkpoint.equal(rejected('https://198.51.100.40', ['198.51.100.40'], { allowLoopback: true }).code, 'connection-instance-invalid',
    'allowLoopback never widens the IP-literal rule beyond 127.0.0.1')
  checkpoint.equal(rejected('http://localhost:8080', loopback, { allowLoopback: true }).code, 'connection-instance-invalid',
    'allowLoopback never admits localhost')
  checkpoint.equal(rejected('http://[::1]:8080', loopback, { allowLoopback: true }).code, 'connection-instance-invalid',
    'allowLoopback never admits IPv6 loopback')
  checkpoint.equal(rejected('https://other-host.example:8080', loopback, { allowLoopback: true }).code, 'connection-instance-not-allowed',
    'allowLoopback keeps the whitelist gating: a non-loopback host still fails on the whitelist')
})
