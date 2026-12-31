// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { businessCertificateCheckArgs, verifyBusinessCertificate } from '../../../applications/deployment/install/business/remote.js'

caseTest('DNS hostnames verify TLS certificates with openssl -checkhost for matching and non-matching responses', {
  category: 'unit',
  reason: 'Verifies DNS SAN certificate check flag selection and mismatch rejection without depending on host OpenSSL/LibreSSL differences.',
}, async () => {
  const calls: Array<{ file: string; args: string[] }> = []
  await verifyBusinessCertificate('/certs/fullchain.pem', 'teams.example.com', async (file, args) => {
    calls.push({ file, args })
    return { stdout: 'Hostname teams.example.com does match certificate\n' }
  })
  checkpoint.deepEqual(calls, [{
    file: 'openssl',
    args: ['x509', '-in', '/certs/fullchain.pem', '-noout', '-checkhost', 'teams.example.com'],
  }])

  await checkpoint.rejects(
    verifyBusinessCertificate('/certs/fullchain.pem', 'other.example.com', async (file, args) => {
      calls.push({ file, args })
      return { stdout: 'Hostname other.example.com does NOT match certificate\n' }
    }),
    /provided TLS certificate does not match the business domain/,
  )
  checkpoint.deepEqual(calls[1], {
    file: 'openssl',
    args: ['x509', '-in', '/certs/fullchain.pem', '-noout', '-checkhost', 'other.example.com'],
  })
})

caseTest('IPv4 and IPv6 hostnames verify TLS certificates with openssl -checkip and strip IPv6 brackets', {
  category: 'unit',
  reason: 'Regression for IP-addressed ingress deployments: OpenSSL -checkhost rejects IP SANs, so IPv4/IPv6 targets (including bracketed URL hostnames) must use -checkip.',
}, async () => {
  checkpoint.deepEqual(
    businessCertificateCheckArgs('/certs/fullchain.pem', '192.0.2.134'),
    ['x509', '-in', '/certs/fullchain.pem', '-noout', '-checkip', '192.0.2.134'],
  )
  checkpoint.deepEqual(
    businessCertificateCheckArgs('/certs/fullchain.pem', '::1'),
    ['x509', '-in', '/certs/fullchain.pem', '-noout', '-checkip', '::1'],
  )
  checkpoint.deepEqual(
    businessCertificateCheckArgs('/certs/fullchain.pem', '[::1]'),
    ['x509', '-in', '/certs/fullchain.pem', '-noout', '-checkip', '::1'],
  )
  checkpoint.deepEqual(
    businessCertificateCheckArgs('/certs/fullchain.pem', '[2001:db8::1]'),
    ['x509', '-in', '/certs/fullchain.pem', '-noout', '-checkip', '2001:db8::1'],
  )

  const calls: Array<{ file: string; args: string[] }> = []
  await verifyBusinessCertificate('/certs/ip.pem', '192.0.2.134', async (file, args) => {
    calls.push({ file, args })
    return { stdout: 'IP 192.0.2.134 does match certificate\n' }
  })
  await verifyBusinessCertificate('/certs/ip.pem', '[::1]', async (file, args) => {
    calls.push({ file, args })
    return { stdout: 'IP ::1 does match certificate\n' }
  })
  checkpoint.deepEqual(calls, [
    { file: 'openssl', args: ['x509', '-in', '/certs/ip.pem', '-noout', '-checkip', '192.0.2.134'] },
    { file: 'openssl', args: ['x509', '-in', '/certs/ip.pem', '-noout', '-checkip', '::1'] },
  ])

  await checkpoint.rejects(
    verifyBusinessCertificate('/certs/ip.pem', '192.0.2.135', async () => ({
      stdout: 'IP 192.0.2.135 does NOT match certificate\n',
    })),
    /provided TLS certificate does not match the business domain/,
  )
  await checkpoint.rejects(
    verifyBusinessCertificate('/certs/ip.pem', '[::2]', async () => ({
      stdout: 'IP ::2 does NOT match certificate\n',
    })),
    /provided TLS certificate does not match the business domain/,
  )
})
