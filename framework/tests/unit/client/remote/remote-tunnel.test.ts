// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { promisify } from 'node:util'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { resolveRemoteCoreSocket } from '../../../../client/cli/src/core-transport.js'
import { checkRemoteRuntimeIntegrity } from '../../../../client/core/src/remote-headless.js'
import { startRemoteBridge } from '../../../../client/core/src/entry/remote-bridge.js'
import { sanitizeWorkerEnv } from '../../../../shared/plugin-isolation/isolated-plugin.js'
import { shouldRouteRequestToRemoteEndpoint } from '../../../../client/ui/src/browser-observation.js'
import { acquireEditor, clearDirtyEditors, hasDirtyEditors } from '../../../../client/ui/src/edit-state.js'
import {
  createStreamMux,
  DELEGATED_ACCOUNT_FORBIDDEN_ACTIONS,
  MuxClosedError,
  MuxProtocolError,
  MuxTimeoutError,
  REMOTE_ENDPOINT_HEADER,
  type MuxGoAwayEvent,
  type RemoteRuntimeManifestResponse,
} from '../../../../shared/remote-tunnel/src/index.js'
import { ClientDownloadCapabilityError, ClientDownloadInterruptedError } from '../../../../client/updates/contracts/client-updates.js'
import { ArtifactIntegrityError } from '../../../../client/updates/src/resumable-download.js'
import {
  ArtifactSyncError,
  buildRemoteArtifactBatchUploadScript,
  buildRemoteBootstrapProbeScript,
  buildRemoteInstallAuthorizedKeyScript,
  buildRemoteInstallScript,
  buildRemoteStartCoreScript,
  buildRemoteTakeoverStandaloneScript,
  buildSshInteractiveCommand,
  buildSshTransportArgs,
  computeArtifactDiff,
  createDelegationRouter,
  createDesktopTerminalBridge,
  createRemoteEndpointManager,
  createRemoteEndpointStore,
  createSshAskpassSession,
  createSshStdioTransport,
  DELEGATION_ROUTES,
  ensureLocalArtifactCache,
  ensureLocalSshKeyPair,
  isSshAuthFailureStderr,
  listLocalSshKeys,
  mapRemotePlatform,
  parseRemoteProbeOutput,
  parseRemoteTakeoverOutput,
  parseSshConfig,
  pushArtifactsOverSsh,
  readDesktopTerminalPreference,
  readSshConfigCandidates,
  RemoteBootstrapError,
  RemoteEndpointManagerError,
  RemoteEndpointStoreError,
  resolveAgentManagementPreferenceDir,
  resolveRemoteProfilePaths,
  resolveSshBinary,
  SshTransportError,
  syncRemoteArtifacts,
  UnsupportedRemotePlatformError,
  writeDesktopTerminalPreference,
  type DesktopTerminalDispatchMeta,
} from '../../../../client/remote/src/index.js'

const execFileAsync = promisify(execFile)

function createDuplexPair(options: { highWaterMark?: number; delayMs?: number; dropWrites?: boolean } = {}): [Duplex, Duplex] {
  const highWaterMark = options.highWaterMark ?? 16 * 1024
  let a: Duplex
  let b: Duplex

  const makeSide = (getPeer: () => Duplex) => {
    const side = new Duplex({
      highWaterMark,
      read() {
      },
      write(chunk, _encoding, callback) {
        if (options.dropWrites) {
          callback()
          return
        }
        const peer = getPeer()
        if (peer.destroyed) {
          callback(new Error('peer transport destroyed'))
          return
        }
        const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk)
        const deliver = () => {
          if (peer.destroyed) {
            callback(new Error('peer transport destroyed'))
            return
          }
          peer.push(buf)
          callback()
        }
        if (options.delayMs && options.delayMs > 0) {
          setTimeout(deliver, options.delayMs)
        } else {
          queueMicrotask(deliver)
        }
      },
      final(callback) {
        const peer = getPeer()
        if (!peer.destroyed) peer.push(null)
        callback()
      },
      destroy(error, callback) {
        callback(error)
      },
    })
    return side
  }

  a = makeSide(() => b)
  b = makeSide(() => a)
  return [a, b]
}

async function readAllBuffer(stream: Duplex): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

async function httpRequestOverMux(
  mux: ReturnType<typeof createStreamMux>,
  options: {
    kind?: 'forward-http' | 'reverse-delegation' | 'reverse-otlp' | 'reverse-desktop'
    method?: string
    path: string
    headers?: Record<string, string>
    body?: string | Buffer
  },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const bodyBuf = options.body === undefined
    ? undefined
    : Buffer.isBuffer(options.body)
      ? options.body
      : Buffer.from(options.body, 'utf8')

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        method: options.method ?? 'POST',
        path: options.path,
        host: '127.0.0.1',
        headers: {
          connection: 'close',
          ...(bodyBuf ? { 'content-length': String(bodyBuf.length) } : {}),
          ...options.headers,
        },
        createConnection: () => mux.openStream(options.kind ?? 'forward-http', 'interactive') as unknown as import('node:net').Socket,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    if (bodyBuf) req.write(bodyBuf)
    req.end()
  })
}

caseTest('StreamMux supports concurrent bidirectional streams and rejects bad handshakes', {
  category: 'unit',
  reason: 'Verifies binary mux handshake validation, role parity isolation, and concurrent bidirectional stream framing.',
}, async () => {
  const [clientTransport, serverTransport] = createDuplexPair()
  const clientMux = createStreamMux(clientTransport, { role: 'client', keepaliveIntervalMs: 0 })
  const serverMux = createStreamMux(serverTransport, { role: 'server', keepaliveIntervalMs: 0 })

  const echoHandler = (stream: Duplex) => {
    void (async () => {
      const received = await readAllBuffer(stream)
      stream.end(Buffer.concat([Buffer.from('echo:'), received]))
    })()
  }
  clientMux.onStream(echoHandler)
  serverMux.onStream(echoHandler)

  const roundTrip = async (mux: ReturnType<typeof createStreamMux>, label: string): Promise<string> => {
    const stream = mux.openStream('forward-http', 'interactive', { 'x-label': label })
    stream.end(Buffer.from(label, 'utf8'))
    const reply = await readAllBuffer(stream)
    return reply.toString('utf8')
  }

  const results = await Promise.all([
    roundTrip(clientMux, 'c1'),
    roundTrip(clientMux, 'c2'),
    roundTrip(clientMux, 'c3'),
    roundTrip(clientMux, 'c4'),
    roundTrip(serverMux, 's1'),
    roundTrip(serverMux, 's2'),
    roundTrip(serverMux, 's3'),
    roundTrip(serverMux, 's4'),
  ])

  assert.deepEqual(results, [
    'echo:c1', 'echo:c2', 'echo:c3', 'echo:c4',
    'echo:s1', 'echo:s2', 'echo:s3', 'echo:s4',
  ])
  assert.equal(clientMux.activeStreamCount, 0)
  assert.equal(serverMux.activeStreamCount, 0)
  await Promise.all([clientMux.close(), serverMux.close()])

  const [badA, badB] = createDuplexPair()
  const dupA = createStreamMux(badA, { role: 'client', keepaliveIntervalMs: 0 })
  const dupB = createStreamMux(badB, { role: 'client', keepaliveIntervalMs: 0 })
  const errA = await new Promise<Error | undefined>((resolve) => dupA.once('close', resolve))
  assert.ok(errA instanceof MuxProtocolError)
  assert.match(errA.message, /role collision/)
  dupB.destroy()
})

caseTest('StreamMux enforces per-stream sliding window backpressure on large bidirectional payloads without deadlock', {
  category: 'unit',
  reason: 'Proves bounded per-stream receive windows and WINDOW_UPDATE control preemption transfer large bidirectional payloads without deadlock.',
}, async () => {
  const [clientTransport, serverTransport] = createDuplexPair({ highWaterMark: 4096 })
  const clientMux = createStreamMux(clientTransport, {
    role: 'client',
    initialWindowBytes: 4096,
    maxFrameSize: 1024,
    keepaliveIntervalMs: 0,
  })
  const serverMux = createStreamMux(serverTransport, {
    role: 'server',
    initialWindowBytes: 4096,
    maxFrameSize: 1024,
    keepaliveIntervalMs: 0,
  })

  const payloadA = randomBytes(196 * 1024)
  const payloadB = randomBytes(196 * 1024)
  const expectedHashA = createHash('sha256').update(payloadA).digest('hex')
  const expectedHashB = createHash('sha256').update(payloadB).digest('hex')

  const serverReceivedPromise = new Promise<Buffer>((resolve, reject) => {
    serverMux.onStream((stream) => {
      const writer = (async () => {
        for (let offset = 0; offset < payloadB.length; offset += 8192) {
          const slice = payloadB.subarray(offset, Math.min(offset + 8192, payloadB.length))
          if (!stream.write(slice)) {
            await new Promise<void>((r) => stream.once('drain', r))
          }
        }
        stream.end()
      })()

      const reader = (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        }
        return Buffer.concat(chunks)
      })()

      Promise.all([writer, reader]).then(([, received]) => resolve(received), reject)
    })
  })

  const clientStream = clientMux.openStream('artifact-push', 'bulk')
  const clientWrite = (async () => {
    for (let offset = 0; offset < payloadA.length; offset += 8192) {
      const slice = payloadA.subarray(offset, Math.min(offset + 8192, payloadA.length))
      if (!clientStream.write(slice)) {
        await new Promise<void>((r) => clientStream.once('drain', r))
      }
    }
    clientStream.end()
  })()
  const clientRead = readAllBuffer(clientStream)

  const [serverReceived, clientReceived] = await Promise.all([
    serverReceivedPromise,
    clientRead,
    clientWrite,
  ])

  assert.equal(serverReceived.length, payloadA.length)
  assert.equal(createHash('sha256').update(serverReceived).digest('hex'), expectedHashA)
  assert.equal(clientReceived.length, payloadB.length)
  assert.equal(createHash('sha256').update(clientReceived).digest('hex'), expectedHashB)

  await Promise.all([clientMux.close(), serverMux.close()])
})

caseTest('StreamMux schedules interactive priority ahead of bulk streams', {
  category: 'unit',
  reason: 'Verifies 3-tier priority scheduling (interactive > stream > bulk) prevents bulk transfers from head-of-line blocking interactive traffic.',
}, async () => {
  const [clientTransport, serverTransport] = createDuplexPair({ highWaterMark: 1024, delayMs: 1 })
  const clientMux = createStreamMux(clientTransport, {
    role: 'client',
    initialWindowBytes: 256 * 1024,
    maxFrameSize: 1024,
    keepaliveIntervalMs: 0,
  })
  const serverMux = createStreamMux(serverTransport, {
    role: 'server',
    initialWindowBytes: 256 * 1024,
    maxFrameSize: 1024,
    keepaliveIntervalMs: 0,
  })

  const completionOrder: string[] = []
  const allDone = new Promise<void>((resolve, reject) => {
    let remaining = 3
    serverMux.onStream((stream, meta) => {
      void readAllBuffer(stream).then((buf) => {
        completionOrder.push(`${meta.priority}:${buf.length}`)
        stream.end()
        remaining -= 1
        if (remaining === 0) resolve()
      }, reject)
    })
  })

  const bulkStream = clientMux.openStream('artifact-push', 'bulk')
  const midStream = clientMux.openStream('reverse-desktop', 'stream')
  const interactiveStream = clientMux.openStream('forward-http', 'interactive')

  bulkStream.end(Buffer.alloc(32 * 1024, 0x62))
  midStream.end(Buffer.alloc(4 * 1024, 0x73))
  interactiveStream.end(Buffer.from('urgent-rpc'))

  await allDone

  assert.equal(completionOrder[0], 'interactive:10', `expected interactive first, got ${completionOrder.join(', ')}`)
  assert.equal(completionOrder[1], 'stream:4096', `expected stream second, got ${completionOrder.join(', ')}`)
  assert.equal(completionOrder[2], 'bulk:32768', `expected bulk last, got ${completionOrder.join(', ')}`)

  await Promise.all([clientMux.close(), serverMux.close()])
})

caseTest('StreamMux detects half-open links via keepalive ping/pong timeout and supports graceful goaway drain', {
  category: 'unit',
  reason: 'Validates keepalive ping/pong RTT, timeout tear-down on half-open drops, and graceful GOAWAY draining.',
}, async () => {
  const [c1, s1] = createDuplexPair()
  const client1 = createStreamMux(c1, { role: 'client', keepaliveIntervalMs: 0 })
  const server1 = createStreamMux(s1, { role: 'server', keepaliveIntervalMs: 0 })

  const rtt = await client1.ping(1_000)
  assert.ok(Number.isFinite(rtt) && rtt >= 0)

  let serverGoAway: MuxGoAwayEvent | null = null
  server1.once('goaway', (event: MuxGoAwayEvent) => {
    serverGoAway = event
  })

  let finishServerStream!: () => void
  const releaseServerStream = new Promise<void>((resolve) => {
    finishServerStream = resolve
  })
  const serverStreamReady = new Promise<void>((resolve) => {
    server1.onStream((stream) => {
      void (async () => {
        const req = await readAllBuffer(stream)
        resolve()
        await releaseServerStream
        stream.end(Buffer.concat([Buffer.from('drained:'), req]))
      })()
    })
  })

  const inflight = client1.openStream('forward-http', 'interactive')
  inflight.end(Buffer.from('before-goaway'))
  await serverStreamReady

  const closePromise = client1.close('planned upgrade')
  assert.throws(() => client1.openStream('forward-http', 'interactive'), MuxClosedError)

  finishServerStream()
  const inflightReply = await readAllBuffer(inflight)
  assert.equal(inflightReply.toString('utf8'), 'drained:before-goaway')
  await closePromise
  assert.ok(serverGoAway !== null)
  assert.equal((serverGoAway as MuxGoAwayEvent).reason, 'planned upgrade')
  await server1.close()

  const [blackholeClient] = createDuplexPair({ dropWrites: true })
  const deadMux = createStreamMux(blackholeClient, {
    role: 'client',
    keepaliveIntervalMs: 30,
    keepaliveTimeoutMs: 40,
  })
  const closeError = await new Promise<Error | undefined>((resolve) => {
    deadMux.once('close', resolve)
  })
  assert.ok(closeError instanceof MuxTimeoutError)
  assert.equal(deadMux.isClosed, true)
})

caseTest('StreamMux virtual Duplex streams carry native HTTP/1.1 requests and responses', {
  category: 'unit',
  reason: 'Verifies MuxStream compatibility with node:http Server.emit(connection) and http.request createConnection without TCP ports.',
}, async () => {
  const [clientTransport, serverTransport] = createDuplexPair()
  const clientMux = createStreamMux(clientTransport, { role: 'client', keepaliveIntervalMs: 0 })
  const serverMux = createStreamMux(serverTransport, { role: 'server', keepaliveIntervalMs: 0 })

  const httpServer = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const payload = JSON.stringify({
        method: req.method,
        url: req.url,
        body: Buffer.concat(chunks).toString('utf8'),
        header: req.headers['x-test-mux'],
      })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) })
      res.end(payload)
    })
  })

  serverMux.onStream((stream) => {
    httpServer.emit('connection', stream)
  })

  const [res1, res2] = await Promise.all([
    httpRequestOverMux(clientMux, {
      method: 'GET',
      path: '/api/health',
      headers: { 'x-test-mux': 'alpha' },
    }),
    httpRequestOverMux(clientMux, {
      method: 'POST',
      path: '/api/bundles/demo',
      headers: { 'content-type': 'application/json', 'x-test-mux': 'beta' },
      body: JSON.stringify({ hello: 'remote-core' }),
    }),
  ])

  assert.equal(res1.status, 200)
  assert.deepEqual(JSON.parse(res1.body.toString('utf8')), {
    method: 'GET',
    url: '/api/health',
    body: '',
    header: 'alpha',
  })
  assert.equal(res2.status, 200)
  assert.deepEqual(JSON.parse(res2.body.toString('utf8')), {
    method: 'POST',
    url: '/api/bundles/demo',
    body: '{"hello":"remote-core"}',
    header: 'beta',
  })

  httpServer.closeAllConnections()
  await Promise.all([clientMux.close(), serverMux.close()])
})

caseTest('ssh-config parses host aliases, ports, ProxyJump and skips wildcards without silent FS fallback', {
  category: 'unit',
  reason: 'Verifies cross-platform ~/.ssh/config parsing, wildcard filtering, and explicit error propagation on non-ENOENT reads.',
}, async () => {
  const sample = `
# Global defaults must be skipped as candidates
Host *
  ServerAliveInterval 60
  User fallback-user

Host dev-container dev-container-alias
  HostName 198.51.100.40
  User coder # inline comment
  Port 2222
  IdentityFile "~/.ssh/my key"
  ProxyJump bastion.internal:22

Host *.corp.internal !excluded prod-?
  HostName ignored.corp.internal

Host linux-box
  HostName=203.0.113.50
  User=alice
  Port=2200
  ProxyJump=none
  IdentityFile ~/.ssh/id_ed25519
  User=ignored-second-user

Match host linux-box exec "test -f /tmp/x"
  Port 9999
`
  const candidates = parseSshConfig(sample)
  assert.deepEqual(candidates, [
    {
      alias: 'dev-container',
      hostName: '198.51.100.40',
      user: 'coder',
      port: 2222,
      identityFile: '~/.ssh/my key',
      proxyJump: 'bastion.internal:22',
    },
    {
      alias: 'dev-container-alias',
      hostName: '198.51.100.40',
      user: 'coder',
      port: 2222,
      identityFile: '~/.ssh/my key',
      proxyJump: 'bastion.internal:22',
    },
    {
      alias: 'linux-box',
      hostName: '203.0.113.50',
      user: 'alice',
      port: 2200,
      identityFile: '~/.ssh/id_ed25519',
    },
  ])

  const dir = await mkdtemp(join(tmpdir(), 'icode-ssh-config-'))
  try {
    assert.deepEqual(await readSshConfigCandidates(join(dir, 'missing-config')), [])
    await assert.rejects(() => readSshConfigCandidates(dir))
    const cfgPath = join(dir, 'config')
    await writeFile(cfgPath, sample, 'utf8')
    assert.equal((await readSshConfigCandidates(cfgPath)).length, 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('ssh-transport builds cross-platform argv, interactive terminal commands, and manages stdio child lifecycle', {
  category: 'unit',
  reason: 'Verifies ssh binary selection, BatchMode/askpass flags, interactive ssh -t quoting, and real stdio Duplex wrapping with stderr capture.',
}, async () => {
  assert.equal(resolveSshBinary('win32'), 'ssh.exe')
  assert.equal(resolveSshBinary('darwin'), 'ssh')
  assert.equal(resolveSshBinary('linux'), 'ssh')

  const args = buildSshTransportArgs(
    { host: '192.0.2.5', port: 2222, user: 'dev', identityFile: '~/.ssh/id_ed25519', proxyJump: 'jump.corp' },
    'sh -s',
  )
  assert.deepEqual(args, [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ServerAliveInterval=10',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-p', '2222',
    '-i', '~/.ssh/id_ed25519',
    '-J', 'jump.corp',
    '--',
    'dev@192.0.2.5',
    'sh -s',
  ])

  const askpassArgs = buildSshTransportArgs(
    { host: '192.0.2.5', sshConfigHost: 'dev-box', user: 'dev' },
    'sh -s',
    { askpass: { program: '/usr/bin/askpass' } },
  )
  assert.ok(!askpassArgs.includes('BatchMode=yes'))
  assert.ok(askpassArgs.includes('-l'))
  assert.ok(askpassArgs.includes('--'))
  assert.ok(askpassArgs.includes('dev-box'))

  assert.throws(
    () => buildSshTransportArgs({ host: '-oProxyCommand=evil' }, 'sh'),
    SshTransportError,
  )
  assert.throws(
    () => buildSshTransportArgs({ host: '192.0.2.5;id' }, 'sh'),
    SshTransportError,
  )
  assert.throws(
    () => buildSshTransportArgs({ host: '192.0.2.5', proxyJump: 'jump1,-oProxyCommand=evil' }, 'sh'),
    SshTransportError,
  )
  assert.throws(
    () => buildSshTransportArgs({ host: '192.0.2.5', identityFile: '   ' }, 'sh'),
    SshTransportError,
  )

  const interactive = buildSshInteractiveCommand(
    { host: '192.0.2.9', port: 2201, user: 'dev', identityFile: '~/.ssh/id_ed25519' },
    'codex --resume',
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      cwd: "/workspace/my'repo;calc.exe",
      env: { ICODE_TOKEN: 'abc', ICODE_TEAMS_AUTH_TOKEN: 'secret-leak' },
    },
  )
  assert.equal(interactive.command, 'ssh.exe')
  assert.equal(interactive.args[0], '-t')
  assert.ok(interactive.args.includes('-p'))
  assert.ok(interactive.args.includes('2201'))
  assert.ok(interactive.args.includes('-i'))
  assert.equal(interactive.args[interactive.args.indexOf('-i') + 1], 'C:\\Users\\alice\\.ssh\\id_ed25519')
  assert.ok(interactive.args.includes('--'))
  const remoteArg = interactive.args.at(-1) ?? ''
  assert.ok(remoteArg.startsWith("sh -c '"), 'interactive remote command must invoke POSIX login shell via sh -c')
  assert.ok(remoteArg.includes('-lc'), 'interactive remote command must launch remote login shell (-lc)')
  assert.ok(remoteArg.includes('/workspace/my'), 'remote command must include target cwd')
  assert.ok(remoteArg.includes('ICODE_TOKEN='), 'remote command must include non-sensitive env var')
  assert.ok(!remoteArg.includes('secret-leak'), 'sensitive ICODE_TEAMS_*_TOKEN must be stripped')
  assert.ok(interactive.commandLine.startsWith('& '))
  assert.ok(!interactive.commandLine.includes('secret-leak'))
  assert.ok(interactive.commandLine.includes("''"))

  const posixInteractive = buildSshInteractiveCommand(
    { host: '192.0.2.9', user: 'dev', identityFile: '~/.ssh/my key' },
    'icode',
    { platform: 'darwin', homeDir: '/Users/alice' },
  )
  assert.equal(posixInteractive.args[posixInteractive.args.indexOf('-i') + 1], '/Users/alice/.ssh/my key')
  assert.ok(!posixInteractive.commandLine.includes('~/.ssh/my key'))
  assert.ok(posixInteractive.commandLine.includes("'/Users/alice/.ssh/my key'"))

  if (process.platform !== 'win32') {
    const execWork = await mkdtemp(join(tmpdir(), 'icode-ssh-login-'))
    try {
      const trickyDir = join(execWork, "my'repo;echo PWNED")
      await mkdir(trickyDir, { recursive: true })
      const probeCmd = buildSshInteractiveCommand(
        { host: '192.0.2.9', user: 'dev' },
        `'printf' '%s|%s|%s' "$(pwd)" "$ICODE_TOKEN" "$ICODE_TEAMS_AUTH_TOKEN"`,
        {
          platform: 'darwin',
          cwd: trickyDir,
          env: { ICODE_TOKEN: "val'with;semi", ICODE_TEAMS_AUTH_TOKEN: 'must-not-leak' },
        },
      )
      const { stdout } = await execFileAsync('/bin/sh', ['-c', probeCmd.args.at(-1)!], {
        env: { ...process.env, SHELL: '/bin/sh', ICODE_TEAMS_AUTH_TOKEN: '' },
      })
      assert.equal(stdout, `${trickyDir}|val'with;semi|`)
    } finally {
      await rm(execWork, { recursive: true, force: true })
    }
  }

  const dir = await mkdtemp(join(tmpdir(), 'icode-ssh-transport-'))
  try {
    const mockSsh = join(dir, 'mock-ssh.sh')
    await writeFile(
      mockSsh,
      `#!/bin/sh\necho "ssh-stderr-banner" >&2\ncat\n`,
      { mode: 0o755 },
    )
    const transport = createSshStdioTransport(
      { host: '127.0.0.1' },
      'noop',
      { sshBinary: mockSsh },
    )
    transport.stream.write(Buffer.from('hello-stdio'))
    transport.stream.end()
    const echoed = await readAllBuffer(transport.stream)
    await transport.close()
    assert.equal(echoed.toString('utf8'), 'hello-stdio')
    assert.match(transport.stderr, /ssh-stderr-banner/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('endpoint-store persists atomically with 0600 mode, tracks instance rebuilds, and rejects corrupted JSON explicitly', {
  category: 'unit',
  reason: 'Ensures remote-endpoints.json follows atomic flush+rename persistence, returns empty on ENOENT, and hard-fails on corruption.',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'icode-endpoint-store-'))
  try {
    const store = createRemoteEndpointStore(dir)
    assert.deepEqual(await store.list(), [])

    await assert.rejects(
      () => store.upsert({ id: 'local', name: 'Local', kind: 'container', color: 'indigo', ssh: { host: '192.0.2.1' } }),
      RemoteEndpointStoreError,
    )
    await assert.rejects(
      () => store.upsert({ id: '../escape', name: 'Bad', kind: 'container', color: 'indigo', ssh: { host: '192.0.2.1' } }),
      RemoteEndpointStoreError,
    )

    const created = await store.upsert({
      id: 'dev-box-1',
      name: 'Dev Container 1',
      kind: 'container',
      color: 'indigo',
      ssh: { host: '192.0.2.10', port: 2222, user: 'dev' },
      allowAuthResolveEnv: false,
    })
    assert.equal(created.id, 'dev-box-1')
    assert.equal(created.allowAuthResolveEnv, false)

    if (process.platform !== 'win32') {
      const fileStat = await stat(store.filePath)
      assert.equal(fileStat.mode & 0o777, 0o600)
    }

    const files = await readdir(dir)
    assert.deepEqual(files, ['remote-endpoints.json'])

    assert.deepEqual(await store.detectRebuilt('dev-box-1', 'inst-a'), { rebuilt: false })
    await store.setLastKnownInstanceId('dev-box-1', 'inst-a')
    assert.equal(await store.getLastKnownInstanceId('dev-box-1'), 'inst-a')
    assert.deepEqual(await store.detectRebuilt('dev-box-1', 'inst-a'), { rebuilt: false, previousInstanceId: 'inst-a' })
    assert.deepEqual(await store.detectRebuilt('dev-box-1', 'inst-b'), { rebuilt: true, previousInstanceId: 'inst-a' })

    await writeFile(store.filePath, '{not-valid-json', 'utf8')
    await assert.rejects(() => store.list(), (error: unknown) => {
      assert.ok(error instanceof RemoteEndpointStoreError)
      assert.equal(error.code, 'CORRUPTED_STORE')
      return true
    })

    await writeFile(store.filePath, JSON.stringify({ version: 99, endpoints: [] }), 'utf8')
    await assert.rejects(() => store.list(), RemoteEndpointStoreError)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

caseTest('bootstrap scripts isolate per-endpoint state under shared $HOME, inspect sha256 cache, and reject unsupported arch', {
  category: 'unit',
  reason: 'Verifies POSIX bootstrap probe/install/start scripts, atomic mkdir lock, shared-$HOME endpoint isolation, and explicit unsupported arch rejection.',
}, async () => {
  assert.equal(mapRemotePlatform('Linux', 'x86_64'), 'linux-x64')
  assert.equal(mapRemotePlatform('Linux', 'amd64'), 'linux-x64')
  assert.equal(mapRemotePlatform('Linux', 'aarch64'), 'linux-arm64')
  assert.equal(mapRemotePlatform('Linux', 'arm64'), 'linux-arm64')
  assert.throws(() => mapRemotePlatform('Linux', 'armv7l'), UnsupportedRemotePlatformError)
  assert.throws(() => mapRemotePlatform('Darwin', 'arm64'), UnsupportedRemotePlatformError)
  assert.throws(() => buildRemoteBootstrapProbeScript({ endpointId: 'local' }), RemoteBootstrapError)

  const sha1 = 'a'.repeat(64)
  const sha2 = 'b'.repeat(64)

  const installScript = buildRemoteInstallScript({
    endpointId: 'ctr-alpha',
    productVersion: '1.2.3',
    artifacts: [
      { componentId: 'client-runtime', version: '1.2.3', sha256: sha1, isRuntime: true },
      { componentId: 'client-core', version: '1.2.3', sha256: sha2 },
    ],
  })
  assert.match(installScript, /mkdir "\$LOCK_DIR"/)
  assert.match(installScript, /CACHE_ROOT="\$HOME\/\.icode-teams-remote"/)
  assert.match(installScript, /RELEASES_DIR="\$CACHE_ROOT\/releases"/)
  assert.match(installScript, /ENDPOINT_DIR="\$CACHE_ROOT\/endpoints\/\$ENDPOINT_ID"/)
  assert.match(installScript, /verify_sha256/)
  assert.match(installScript, /\$HOME\/\.local\/bin/)
  assert.match(installScript, /core\.sock/)

  const startScript = buildRemoteStartCoreScript({
    endpointId: 'ctr-alpha',
    productVersion: '1.2.3',
    connectionToken: 'tok-secret',
    mode: 'stdio-bridge',
  })
  assert.match(startScript, /umask 0077/)
  assert.match(startScript, /chmod 600 "\$TOKEN_TMP"/)
  assert.match(startScript, /--headless-remote --stdio-mux/)

  if (process.platform === 'linux' && process.arch === 'x64') {
    const fakeHome = await mkdtemp(join(tmpdir(), 'icode-bootstrap-home-'))
    try {
      const releasesDir = join(fakeHome, '.icode-teams-remote', 'releases')
      await mkdir(releasesDir, { recursive: true })
      await writeFile(join(releasesDir, sha1), 'cached-artifact', 'utf8')
      await writeFile(join(releasesDir, `${sha2}.partial`), 'incomplete-ignored', 'utf8')

      const probeA = buildRemoteBootstrapProbeScript({ endpointId: 'ctr-1' })
      const probeB = buildRemoteBootstrapProbeScript({ endpointId: 'ctr-2' })

      const resA = await execFileAsync('/bin/sh', ['-c', probeA], {
        env: { ...process.env, HOME: fakeHome },
      })
      const resB = await execFileAsync('/bin/sh', ['-c', probeB], {
        env: { ...process.env, HOME: fakeHome },
      })

      const parsedA = parseRemoteProbeOutput(resA.stdout)
      const parsedB = parseRemoteProbeOutput(resB.stdout)

      assert.equal(parsedA.platform, 'linux-x64')
      assert.equal(parsedA.endpointId, 'ctr-1')
      assert.equal(parsedB.endpointId, 'ctr-2')
      assert.notEqual(parsedA.endpointDir, parsedB.endpointDir)
      assert.notEqual(parsedA.socketPath, parsedB.socketPath)
      assert.notEqual(parsedA.dataDir, parsedB.dataDir)
      assert.equal(parsedA.releasesDir, parsedB.releasesDir)
      assert.deepEqual(parsedA.cachedSha256s, [sha1])

      const fakeBin = join(fakeHome, 'fake-bin')
      await mkdir(fakeBin, { recursive: true })
      const fakeUname = join(fakeBin, 'uname')
      await writeFile(
        fakeUname,
        '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; else echo aarch64; fi\n',
        'utf8',
      )
      await chmod(fakeUname, 0o755)

      const resArm64 = await execFileAsync('/bin/sh', ['-c', probeA], {
        env: { ...process.env, HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      })
      const parsedArm64 = parseRemoteProbeOutput(resArm64.stdout)
      assert.equal(parsedArm64.platform, 'linux-arm64')
      assert.equal(parsedArm64.osName, 'Linux')
      assert.equal(parsedArm64.arch, 'aarch64')
      assert.equal(parsedArm64.endpointId, 'ctr-1')

      await writeFile(
        fakeUname,
        '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; else echo armv7l; fi\n',
        'utf8',
      )
      await chmod(fakeUname, 0o755)

      await assert.rejects(
        () => execFileAsync('/bin/sh', ['-c', probeA], {
          env: { ...process.env, HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
        }),
        (error: unknown) => {
          const err = error as { code?: number; stderr?: string }
          assert.equal(err.code, 22)
          assert.match(err.stderr ?? '', /UNSUPPORTED_REMOTE_PLATFORM:Linux:armv7l/)
          return true
        },
      )
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
    }
  }
})

caseTest('artifact-sync fetches Control manifest, caches via resumable-download, diffs and pushes over bulk stream', {
  category: 'unit',
  reason: 'Verifies Control manifest fetch, sha256 cache diff, bulk stream push, and explicit ENOSPC/SHA256_MISMATCH rejection.',
}, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'icode-artifact-sync-'))
  const cachedPayload = Buffer.from('already-on-remote-artifact')
  const cachedSha = createHash('sha256').update(cachedPayload).digest('hex')
  const missingPayload = randomBytes(40 * 1024)
  const missingSha = createHash('sha256').update(missingPayload).digest('hex')

  let observedAuth = ''
  let observedUrl = ''
  let manifest!: RemoteRuntimeManifestResponse

  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/node/remote-runtime-manifest')) {
      observedAuth = String(req.headers.authorization ?? '')
      observedUrl = req.url
      const body = Buffer.from(JSON.stringify(manifest), 'utf8')
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) })
      res.end(body)
      return
    }
    if (req.url === `/artifacts/${missingSha}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(missingPayload.length) })
      res.end(missingPayload)
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  manifest = {
    productVersion: '2.0.0',
    targetPlatform: 'linux-x64',
    runtime: {
      componentId: 'client-runtime',
      version: '2.0.0',
      sha256: cachedSha,
      size: cachedPayload.length,
      artifactUrl: `${baseUrl}/artifacts/${cachedSha}`,
    },
    releases: [
      {
        componentId: 'client-core',
        version: '2.0.0',
        sha256: missingSha,
        size: missingPayload.length,
        artifactUrl: `${baseUrl}/artifacts/${missingSha}`,
      },
    ],
  }

  try {
    const diff = computeArtifactDiff(manifest, new Set([cachedSha]))
    assert.equal(diff.length, 1)
    assert.equal(diff[0]!.sha256, missingSha)

    const [clientTransport, serverTransport] = createDuplexPair()
    const clientMux = createStreamMux(clientTransport, { role: 'client', keepaliveIntervalMs: 0 })
    const serverMux = createStreamMux(serverTransport, { role: 'server', keepaliveIntervalMs: 0 })

    let receivedKind = ''
    let receivedPriority = ''
    let remoteMode: 'ok' | 'enospc' | 'sha-mismatch' = 'ok'

    serverMux.onStream((stream, meta) => {
      receivedKind = meta.kind
      receivedPriority = meta.priority
      void (async () => {
        const raw = await readAllBuffer(stream)
        const nlIndex = raw.indexOf(0x0a)
        const header = JSON.parse(raw.subarray(0, nlIndex).toString('utf8')) as { sha256: string; size: number }
        const body = raw.subarray(nlIndex + 1)
        const actualSha = createHash('sha256').update(body).digest('hex')
        if (remoteMode === 'enospc') {
          stream.end(JSON.stringify({ ok: false, code: 'ENOSPC', error: 'no space left on device' }))
        } else if (remoteMode === 'sha-mismatch') {
          stream.end(JSON.stringify({ ok: false, code: 'SHA256_MISMATCH', error: 'remote sha mismatch' }))
        } else {
          assert.equal(actualSha, header.sha256)
          assert.equal(body.length, header.size)
          stream.end(JSON.stringify({ ok: true, sha256: actualSha, bytesReceived: body.length }))
        }
      })()
    })

    const result = await syncRemoteArtifacts({
      dataDir: workDir,
      mux: clientMux,
      remoteCachedSha256s: new Set([cachedSha]),
      manifestRequest: {
        controlBaseUrl: baseUrl,
        nodeCredential: 'node-secret-token',
        targetPlatform: 'linux-x64',
        productVersion: '2.0.0',
      },
    })

    assert.equal(observedAuth, 'Bearer node-secret-token')
    assert.equal(observedUrl, '/api/node/remote-runtime-manifest?targetPlatform=linux-x64&productVersion=2.0.0')
    assert.equal(receivedKind, 'artifact-push')
    assert.equal(receivedPriority, 'bulk')
    assert.equal(result.totalArtifacts, 2)
    assert.equal(result.cachedCount, 1)
    assert.equal(result.pushedArtifacts.length, 1)
    assert.equal(result.pushedArtifacts[0]!.sha256, missingSha)

    remoteMode = 'enospc'
    await assert.rejects(
      () => syncRemoteArtifacts({
        dataDir: workDir,
        mux: clientMux,
        remoteCachedSha256s: new Set([cachedSha]),
        manifest,
      }),
      (error: unknown) => {
        assert.ok(error instanceof ArtifactSyncError)
        assert.equal(error.code, 'ENOSPC')
        return true
      },
    )

    remoteMode = 'sha-mismatch'
    await assert.rejects(
      () => syncRemoteArtifacts({
        dataDir: workDir,
        mux: clientMux,
        remoteCachedSha256s: new Set([cachedSha]),
        manifest,
      }),
      (error: unknown) => {
        assert.ok(error instanceof ArtifactSyncError)
        assert.equal(error.code, 'SHA256_MISMATCH')
        return true
      },
    )

    await Promise.all([clientMux.close(), serverMux.close()])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('ensureLocalArtifactCache resumes only ClientDownloadInterruptedError within retry budget and fails fast on integrity, capability, and abort errors', {
  category: 'unit',
  reason: 'Verifies bounded HTTP Range resumption on transient ClientDownloadInterruptedError while ensuring ArtifactIntegrityError, ClientDownloadCapabilityError, generic errors, AbortSignal, and exhausted retries fail explicitly.',
}, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'icode-artifact-cache-resume-'))
  const payload = randomBytes(48 * 1024)
  const sha256 = createHash('sha256').update(payload).digest('hex')
  const observedRanges: Array<string | undefined> = []
  let requestCount = 0

  const prefixBytes = 16 * 1024
  const server = createServer((req, res) => {
    if (req.url !== `/artifacts/${sha256}`) {
      res.writeHead(404)
      res.end()
      return
    }
    requestCount += 1
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined
    observedRanges.push(rangeHeader)

    if (requestCount === 1) {
      req.socket.destroy()
      return
    }
    if (requestCount === 2) {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'transfer-encoding': 'chunked',
      })
      res.end(payload.subarray(0, prefixBytes))
      return
    }

    assert.equal(rangeHeader, `bytes=${prefixBytes}-`)
    const remainder = payload.subarray(prefixBytes)
    res.writeHead(206, {
      'content-type': 'application/octet-stream',
      'content-range': `bytes ${prefixBytes}-${payload.length - 1}/${payload.length}`,
      'content-length': String(remainder.length),
    })
    res.end(remainder)
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const entry = {
    componentId: 'client-core',
    version: '2.0.0',
    sha256,
    size: payload.length,
    artifactUrl: `http://127.0.0.1:${port}/artifacts/${sha256}`,
  }

  try {
    const cached = await ensureLocalArtifactCache(workDir, [entry], { retryDelayMs: 0 })
    assert.equal(requestCount, 3)
    assert.deepEqual(observedRanges, [undefined, undefined, `bytes=${prefixBytes}-`])
    const cachedPath = cached.get(sha256)
    assert.ok(cachedPath)
    assert.deepEqual(await readFile(cachedPath), payload)

    let retryAttempts = 0
    const resumed = await ensureLocalArtifactCache(workDir, [entry], {
      retryDelayMs: 0,
      downloadFile: async () => {
        retryAttempts += 1
        if (retryAttempts < 3) {
          throw new ClientDownloadInterruptedError(`update artifact transfer interrupted: terminated (#${retryAttempts})`)
        }
        return '/tmp/resumed-artifact'
      },
    })
    assert.equal(retryAttempts, 3)
    assert.equal(resumed.get(sha256), '/tmp/resumed-artifact')

    let integrityAttempts = 0
    await assert.rejects(
      () => ensureLocalArtifactCache(workDir, [entry], {
        retryDelayMs: 0,
        downloadFile: async () => {
          integrityAttempts += 1
          throw new ArtifactIntegrityError('update artifact identity mismatch')
        },
      }),
      ArtifactIntegrityError,
    )
    assert.equal(integrityAttempts, 1)

    let capabilityAttempts = 0
    await assert.rejects(
      () => ensureLocalArtifactCache(workDir, [entry], {
        retryDelayMs: 0,
        downloadFile: async () => {
          capabilityAttempts += 1
          throw new ClientDownloadCapabilityError('update artifact download failed (403)')
        },
      }),
      ClientDownloadCapabilityError,
    )
    assert.equal(capabilityAttempts, 1)

    let genericAttempts = 0
    await assert.rejects(
      () => ensureLocalArtifactCache(workDir, [entry], {
        retryDelayMs: 0,
        downloadFile: async () => {
          genericAttempts += 1
          throw new Error('update artifact download failed (500)')
        },
      }),
      /update artifact download failed \(500\)/,
    )
    assert.equal(genericAttempts, 1)

    const preAborted = new AbortController()
    preAborted.abort(new Error('caller cancelled'))
    let preAbortedAttempts = 0
    await assert.rejects(
      () => ensureLocalArtifactCache(workDir, [entry], {
        signal: preAborted.signal,
        retryDelayMs: 0,
        downloadFile: async () => {
          preAbortedAttempts += 1
          return '/tmp/unreachable'
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ArtifactSyncError)
        assert.equal(error.code, 'ABORTED')
        return true
      },
    )
    assert.equal(preAbortedAttempts, 0)

    const midAttemptAbort = new AbortController()
    let midAttemptCalls = 0
    await assert.rejects(
      () => ensureLocalArtifactCache(workDir, [entry], {
        signal: midAttemptAbort.signal,
        retryDelayMs: 0,
        downloadFile: async () => {
          midAttemptCalls += 1
          midAttemptAbort.abort(new Error('cancelled in flight'))
          throw new ClientDownloadInterruptedError('update artifact transfer aborted')
        },
      }),
      ClientDownloadInterruptedError,
    )
    assert.equal(midAttemptCalls, 1)

    const delayAbort = new AbortController()
    let delayAbortCalls = 0
    const abortTimer = setTimeout(() => delayAbort.abort(new Error('cancelled during backoff')), 20)
    try {
      await assert.rejects(
        () => ensureLocalArtifactCache(workDir, [entry], {
          signal: delayAbort.signal,
          retryDelayMs: 5_000,
          downloadFile: async () => {
            delayAbortCalls += 1
            throw new ClientDownloadInterruptedError('update artifact transfer interrupted: terminated')
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof ArtifactSyncError)
          assert.equal(error.code, 'ABORTED')
          return true
        },
      )
    } finally {
      clearTimeout(abortTimer)
    }
    assert.equal(delayAbortCalls, 1)

    let exhaustedAttempts = 0
    await assert.rejects(
      () => ensureLocalArtifactCache(workDir, [entry], {
        retryDelayMs: 0,
        downloadFile: async () => {
          exhaustedAttempts += 1
          throw new ClientDownloadInterruptedError(`interrupted attempt ${exhaustedAttempts}`)
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ClientDownloadInterruptedError)
        assert.match(error.message, /interrupted attempt 3/)
        return true
      },
    )
    assert.equal(exhaustedAttempts, 3)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('delegation-router enforces strict whitelist, blocks forbidden account/auth actions and unknown routes with 403', {
  category: 'unit',
  reason: 'Verifies reverse-channel security boundary: allowed account/auth/OTLP/desktop routes pass; logout, login, market-credential, disabled resolve-env, and non-whitelisted routes return 403.',
}, async () => {
  const [desktopTransport, remoteTransport] = createDuplexPair()
  const desktopMux = createStreamMux(desktopTransport, { role: 'client', keepaliveIntervalMs: 0 })
  const remoteMux = createStreamMux(remoteTransport, { role: 'server', keepaliveIntervalMs: 0 })

  let allowAuthResolveEnv = false
  const accountCalls: Array<{ action: unknown; endpointId: string; traceparent?: string }> = []
  const authCalls: Array<{ action: unknown; endpointId: string }> = []
  const otlpCalls: Array<{ signal: string; endpointHeader: string; traceparent?: string; bytes: number }> = []
  const desktopLaunches: Array<{ cwd: string; command: string; args: string[]; terminal?: string }> = []
  let selectedDesktopTerminal = 'terminal'

  const router = createDelegationRouter({
    endpointId: 'remote-dev-1',
    isAuthResolveEnvAllowed: () => allowAuthResolveEnv,
    callAccount: async (input, ctx) => {
      accountCalls.push({ action: input.action, endpointId: ctx.endpointId, traceparent: ctx.traceparent })
      return { handledAction: input.action, user: 'alice' }
    },
    callAuth: async (input, ctx) => {
      authCalls.push({ action: input.action, endpointId: ctx.endpointId })
      return input.action === 'resolve-env' ? { env: { ICODE_TEAMS_X_AUTH_TOKEN: 'ephemeral-token' } } : { configured: true }
    },
    forwardOtlp: async (signal, body, headers, ctx) => {
      otlpCalls.push({
        signal,
        endpointHeader: headers[REMOTE_ENDPOINT_HEADER] ?? '',
        traceparent: ctx.traceparent,
        bytes: body.length,
      })
      return { status: 202, body: JSON.stringify({ accepted: true }) }
    },
    desktop: {
      listTerminals: async () => ({
        platform: 'darwin',
        terminals: [
          { id: 'terminal', name: 'Terminal' },
          { id: 'ghostty', name: 'Ghostty' },
        ],
        selectedTerminal: selectedDesktopTerminal,
      }),
      selectTerminal: async (terminalId) => {
        selectedDesktopTerminal = terminalId
      },
      launchTerminal: async (req) => {
        desktopLaunches.push({ cwd: req.cwd, command: req.command, args: req.args, ...(req.terminal ? { terminal: req.terminal } : {}) })
        return { launched: true, message: `已在本地终端（${req.terminal ?? selectedDesktopTerminal}）启动远端 SSH 会话。` }
      },
      chooseDirectory: async (initialPath) => `${initialPath ?? '/workspace'}/selected`,
    },
  })

  const detach = router.attachToMux(desktopMux)

  for (const action of ['status', 'request-identity', 'invoke', 'invoke-bound', 'profile-get']) {
    const res = await httpRequestOverMux(remoteMux, {
      kind: 'reverse-delegation',
      path: DELEGATION_ROUTES.account,
      headers: {
        'content-type': 'application/json',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
      body: JSON.stringify({ action }),
    })
    assert.equal(res.status, 200, `expected 200 for allowed account action ${action}`)
    const parsed = JSON.parse(res.body.toString('utf8')) as { ok: boolean; result: { handledAction: string } }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.result.handledAction, action)
  }
  assert.equal(accountCalls.length, 5)
  assert.equal(accountCalls[0]!.endpointId, 'remote-dev-1')
  assert.equal(accountCalls[0]!.traceparent, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')

  for (const forbidden of [...DELEGATED_ACCOUNT_FORBIDDEN_ACTIONS, 'unknown-action', '']) {
    const res = await httpRequestOverMux(remoteMux, {
      kind: 'reverse-delegation',
      path: DELEGATION_ROUTES.account,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: forbidden }),
    })
    assert.equal(res.status, 403, `expected 403 for forbidden account action ${forbidden}`)
  }
  assert.equal(accountCalls.length, 5)

  const authStatusRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-delegation',
    path: DELEGATION_ROUTES.auth,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  })
  assert.equal(authStatusRes.status, 200)

  const resolveDisabledRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-delegation',
    path: DELEGATION_ROUTES.auth,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'resolve-env' }),
  })
  assert.equal(resolveDisabledRes.status, 403)
  assert.equal(authCalls.length, 1)

  allowAuthResolveEnv = true
  const resolveEnabledRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-delegation',
    path: DELEGATION_ROUTES.auth,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'resolve-env' }),
  })
  assert.equal(resolveEnabledRes.status, 200)
  assert.equal(authCalls.length, 2)

  const forbiddenAuthRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-delegation',
    path: DELEGATION_ROUTES.auth,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'delete-secret' }),
  })
  assert.equal(forbiddenAuthRes.status, 403)

  const traceRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-otlp',
    path: DELEGATION_ROUTES.otlpTraces,
    headers: {
      'content-type': 'application/json',
      [REMOTE_ENDPOINT_HEADER]: 'spoofed-other-endpoint',
      traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
    },
    body: JSON.stringify({ resourceSpans: [] }),
  })
  assert.equal(traceRes.status, 202)
  const logsRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-otlp',
    path: DELEGATION_ROUTES.otlpLogs,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resourceLogs: [] }),
  })
  assert.equal(logsRes.status, 202)
  assert.equal(otlpCalls.length, 2)
  assert.equal(otlpCalls[0]!.signal, 'traces')
  assert.equal(otlpCalls[0]!.endpointHeader, 'remote-dev-1')
  assert.equal(otlpCalls[1]!.signal, 'logs')
  assert.equal(otlpCalls[1]!.endpointHeader, 'remote-dev-1')

  const listTermRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopListTerminals,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(listTermRes.status, 200)
  assert.deepEqual(JSON.parse(listTermRes.body.toString('utf8')), {
    ok: true,
    result: {
      platform: 'darwin',
      terminals: [
        { id: 'terminal', name: 'Terminal' },
        { id: 'ghostty', name: 'Ghostty' },
      ],
      selectedTerminal: 'terminal',
    },
  })

  const selectTermRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopSelectTerminal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ terminal: 'ghostty' }),
  })
  assert.equal(selectTermRes.status, 200)
  assert.equal(selectedDesktopTerminal, 'ghostty')

  const badSelectTermRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopSelectTerminal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ terminal: 'ghostty;id' }),
  })
  assert.equal(badSelectTermRes.status, 400)

  const launchRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopLaunchTerminal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: '/workspace/app', command: 'icode', args: ['--session', 's1'], terminal: 'ghostty' }),
  })
  assert.equal(launchRes.status, 200)
  assert.equal(desktopLaunches.length, 1)
  assert.equal(desktopLaunches[0]!.cwd, '/workspace/app')
  assert.equal(desktopLaunches[0]!.terminal, 'ghostty')

  const badLaunchTermRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopLaunchTerminal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: '/workspace/app', command: 'icode', args: [], terminal: '../evil' }),
  })
  assert.equal(badLaunchTermRes.status, 400)

  const chooseRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopChooseDirectory,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ initialPath: '/workspace' }),
  })
  assert.equal(chooseRes.status, 200)
  assert.deepEqual(JSON.parse(chooseRes.body.toString('utf8')), { ok: true, result: { path: '/workspace/selected' } })

  for (const [method, path] of [
    ['POST', '/api/fs/read'],
    ['POST', '/api/bundles/agent-management'],
    ['POST', '/api/nodes/heartbeat'],
    ['POST', '/delegation/account/extra'],
    ['POST', '/delegation/../api/status'],
    ['GET', DELEGATION_ROUTES.account],
    ['DELETE', DELEGATION_ROUTES.auth],
  ] as const) {
    const res = await httpRequestOverMux(remoteMux, {
      kind: 'reverse-delegation',
      method,
      path,
      headers: { 'content-type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    })
    assert.equal(res.status, 403, `expected 403 for ${method} ${path}`)
  }

  const forwardStream = remoteMux.openStream('forward-http', 'interactive')
  const rejectedErr = await new Promise<Error>((resolve) => {
    forwardStream.once('error', resolve)
  })
  assert.match(rejectedErr.message, /forbidden|reset/i)

  const enterpriseSaveRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-delegation',
    path: DELEGATION_ROUTES.account,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enterprise', input: { action: 'save', config: {} } }),
  })
  assert.equal(enterpriseSaveRes.status, 403)

  const authListRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-delegation',
    path: DELEGATION_ROUTES.auth,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  })
  assert.equal(authListRes.status, 200)

  const badLaunchRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopLaunchTerminal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: '/tmp;calc.exe\n', command: 'icode', args: [] }),
  })
  assert.equal(badLaunchRes.status, 400)

  const badCmdRes = await httpRequestOverMux(remoteMux, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopLaunchTerminal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: '/tmp', command: 'icode; calc.exe', args: [] }),
  })
  assert.equal(badCmdRes.status, 400)

  const conflictRouter = createDelegationRouter({
    endpointId: 'remote-dev-conflict',
    isAuthResolveEnvAllowed: () => false,
    callAccount: async () => {
      throw Object.assign(new Error('account-request-identity-changed'), { status: 409, code: 'IDENTITY_CHANGED' })
    },
    callAuth: async () => ({}),
  })
  const [cClient, cServer] = createDuplexPair()
  const cRemoteMux = createStreamMux(cClient, { role: 'server', keepaliveIntervalMs: 0 })
  const cDesktopMux = createStreamMux(cServer, { role: 'client', keepaliveIntervalMs: 0 })
  conflictRouter.attachToMux(cDesktopMux)
  const conflictRes = await httpRequestOverMux(cRemoteMux, {
    kind: 'reverse-delegation',
    path: DELEGATION_ROUTES.account,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'invoke-bound', componentId: 'project-management-server', input: {} }),
  })
  assert.equal(conflictRes.status, 409)
  assert.equal(JSON.parse(conflictRes.body.toString('utf8')).code, 'IDENTITY_CHANGED')
  await Promise.all([cRemoteMux.close(), cDesktopMux.close()])
  await conflictRouter.close()

  detach()
  await router.close()
  await Promise.all([desktopMux.close(), remoteMux.close()])
})

caseTest('security hardening: worker env strips remote tokens, CLI socket resolution fails explicitly, mux bounds concurrent streams & guards unhandled RST', {
  category: 'unit',
  reason: 'Regression coverage for P0-1/P0-3/P0-9/P1-10 security and stability fixes.',
}, async () => {
  const sanitized = sanitizeWorkerEnv({
    PATH: '/usr/bin',
    ICODE_REMOTE_CONNECTION_TOKEN: 'secret-tok',
    ICODE_REMOTE_CONNECTION_TOKEN_FILE: '/tmp/connection.token',
    ICODE_REMOTE_SOCKET: '/tmp/core.sock',
    ICODE_REMOTE_CORE_SOCKET: '/tmp/core.sock',
  })
  assert.equal(sanitized.ICODE_REMOTE_CONNECTION_TOKEN, undefined)
  assert.equal(sanitized.ICODE_REMOTE_CONNECTION_TOKEN_FILE, undefined)
  assert.equal(sanitized.ICODE_REMOTE_SOCKET, undefined)
  assert.equal(sanitized.ICODE_REMOTE_CORE_SOCKET, undefined)
  assert.equal(sanitized.PATH, '/usr/bin')

  assert.equal(resolveRemoteCoreSocket({ ICODE_REMOTE_CORE_SOCKET: '/tmp/a.sock' }), '/tmp/a.sock')
  assert.equal(resolveRemoteCoreSocket({ ICODE_REMOTE_SOCKET: '/tmp/b.sock' }), '/tmp/b.sock')
  assert.throws(
    () => resolveRemoteCoreSocket({ ICODE_CLIENT_MODE: 'remote-headless' }),
    /ICODE_REMOTE_CORE_SOCKET is required in remote-headless mode/,
  )

  const startScript = buildRemoteStartCoreScript({
    endpointId: 'ep-safe',
    productVersion: '2.0.0',
    useExistingConnectionTokenFile: true,
    mode: 'stdio-bridge',
  })
  assert.ok(startScript.includes('ICODE_REMOTE_CORE_SOCKET="$SOCKET_PATH"'))
  assert.ok(startScript.includes('ICODE_REMOTE_CONNECTION_TOKEN_FILE="$ENDPOINT_DIR/connection.token"'))
  assert.ok(!startScript.includes('TOKEN_TMP='))

  const [tA, tB] = createDuplexPair()
  const clientMux = createStreamMux(tA, { role: 'client', keepaliveIntervalMs: 0, maxConcurrentStreams: 2 })
  const serverMux = createStreamMux(tB, { role: 'server', keepaliveIntervalMs: 0, maxConcurrentStreams: 2 })
  const s1 = clientMux.openStream('forward-http', 'interactive')
  s1.on('error', () => {})
  s1.reset('abort-before-server-accept')
  const s2 = clientMux.openStream('forward-http', 'interactive')
  const s3 = clientMux.openStream('forward-http', 'interactive')
  s2.on('error', () => {})
  s3.on('error', () => {})
  assert.throws(() => clientMux.openStream('forward-http', 'interactive'), MuxProtocolError)
  await new Promise(resolve => setTimeout(resolve, 30))
  await Promise.all([clientMux.close(), serverMux.close()])
})

caseTest('round-2 regression: tar symlink/hardlink depth validation, PowerShell Unicode quote defense, mux ping abort, and UI local-pinned routes', {
  category: 'unit',
  reason: 'Regression tests for P0-1 (Node-like internal relative symlink allowed vs escaping symlink/hardlink blocked with exit 29), P0-3/P1-6 (PowerShell Unicode single-quote breakout & ,/@/-- quoting), P1-2 (mux ping AbortSignal), P1-4 (settings/auth/client-config local pinning), and P1-8 (clearDirtyEditors).',
}, async () => {
  if (process.platform === 'linux') {
    const work = await mkdtemp(join(tmpdir(), 'icode-tar-safe-'))
    try {
      const fakeHome = join(work, 'home')
      const releasesDir = join(fakeHome, '.icode-teams-remote', 'releases')
      await mkdir(releasesDir, { recursive: true })

      const goodSrc = join(work, 'good-src')
      await mkdir(join(goodSrc, 'node-v24', 'bin'), { recursive: true })
      await mkdir(join(goodSrc, 'node-v24', 'lib', 'node_modules', 'npm', 'bin'), { recursive: true })
      await writeFile(join(goodSrc, 'node-v24', 'bin', 'node'), '#!/bin/sh\necho v24\n', 'utf8')
      await chmod(join(goodSrc, 'node-v24', 'bin', 'node'), 0o755)
      await writeFile(join(goodSrc, 'node-v24', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), 'console.log("npm")\n', 'utf8')
      await symlink('../lib/node_modules/npm/bin/npm-cli.js', join(goodSrc, 'node-v24', 'bin', 'npm'))
      const goodTar = join(work, 'good.tar.gz')
      await execFileAsync('tar', ['-czf', goodTar, '-C', goodSrc, 'node-v24'])
      const goodBytes = await (await import('node:fs/promises')).readFile(goodTar)
      const goodSha = createHash('sha256').update(goodBytes).digest('hex')
      await writeFile(join(releasesDir, goodSha), goodBytes)

      const goodScript = buildRemoteInstallScript({
        endpointId: 'ep-tar-good',
        productVersion: '2.0.0',
        artifacts: [{ componentId: 'node-runtime', version: '24.0.0', sha256: goodSha, isRuntime: true }],
      })
      await execFileAsync('/bin/sh', ['-c', goodScript], { env: { ...process.env, HOME: fakeHome } })
      const installedNode = await stat(join(fakeHome, '.icode-teams-remote', 'releases', 'versions', '2.0.0', 'runtime', 'bin', 'node'))
      assert.ok(installedNode.isFile(), 'valid Node-like tarball with internal relative ../ symlink must install cleanly')

      const badSymSrc = join(work, 'bad-sym-src')
      await mkdir(join(badSymSrc, 'sub'), { recursive: true })
      await symlink('../../etc/passwd', join(badSymSrc, 'sub', 'escape'))
      const badSymTar = join(work, 'bad-sym.tar.gz')
      await execFileAsync('tar', ['-czf', badSymTar, '-C', badSymSrc, 'sub'])
      const badSymBytes = await (await import('node:fs/promises')).readFile(badSymTar)
      const badSymSha = createHash('sha256').update(badSymBytes).digest('hex')
      await writeFile(join(releasesDir, badSymSha), badSymBytes)

      const badSymScript = buildRemoteInstallScript({
        endpointId: 'ep-tar-badsym',
        productVersion: '2.0.1',
        artifacts: [{ componentId: 'node-runtime', version: '24.0.0', sha256: badSymSha, isRuntime: true }],
      })
      await assert.rejects(
        () => execFileAsync('/bin/sh', ['-c', badSymScript], { env: { ...process.env, HOME: fakeHome } }),
        (error: unknown) => {
          const err = error as { code?: number; stderr?: string }
          assert.equal(err.code, 29)
          assert.match(err.stderr ?? '', /UNSAFE_TAR_LINK/)
          return true
        },
      )

      const goodHardSrc = join(work, 'good-hard-src')
      await mkdir(join(goodHardSrc, 'pkg'), { recursive: true })
      await writeFile(join(goodHardSrc, 'pkg', 'a.txt'), 'hello', 'utf8')
      await link(join(goodHardSrc, 'pkg', 'a.txt'), join(goodHardSrc, 'pkg', 'b.txt'))
      const goodHardTar = join(work, 'good-hard.tar.gz')
      await execFileAsync('tar', ['-czf', goodHardTar, '-C', goodHardSrc, 'pkg'])
      const goodHardBytes = await (await import('node:fs/promises')).readFile(goodHardTar)
      const goodHardSha = createHash('sha256').update(goodHardBytes).digest('hex')
      await writeFile(join(releasesDir, goodHardSha), goodHardBytes)
      const goodHardScript = buildRemoteInstallScript({
        endpointId: 'ep-tar-goodhard',
        productVersion: '2.0.2',
        artifacts: [{ componentId: 'demo-plugin', version: '1.0.0', sha256: goodHardSha, isRuntime: false }],
      })
      await execFileAsync('/bin/sh', ['-c', goodHardScript], { env: { ...process.env, HOME: fakeHome } })
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  }

  for (const ch of ['\u2018', '\u2019', '\u201a', '\u201b', '\u201c', '\u201d']) {
    assert.throws(
      () => buildSshInteractiveCommand({ host: 'dev.internal', user: 'alice' }, `echo hi${ch}pwn`, { platform: 'win32' }),
      SshTransportError,
    )
    assert.throws(
      () => buildSshInteractiveCommand({ host: 'dev.internal', user: 'alice' }, 'icode', { platform: 'win32', cwd: `/tmp/dir${ch}x` }),
      SshTransportError,
    )
    assert.throws(
      () => buildSshInteractiveCommand({ host: 'dev.internal', user: 'alice' }, 'icode', { platform: 'win32', env: { FOO: `bar${ch}baz` } }),
      SshTransportError,
    )
    assert.throws(
      () => buildSshInteractiveCommand({ host: 'dev.internal', user: 'alice', identityFile: `~/.ssh/key${ch}bad` }, 'icode', { platform: 'win32' }),
      SshTransportError,
    )
  }
  const winCmd = buildSshInteractiveCommand(
    { host: 'dev.internal', user: 'alice', proxyJump: 'bastion1,bastion2' },
    'icode',
    { platform: 'win32' },
  )
  assert.ok(winCmd.commandLine.includes("'alice@dev.internal'"), 'user@host must be quoted for PowerShell')
  assert.ok(winCmd.commandLine.includes("'bastion1,bastion2'"), 'comma-containing arg must be quoted for PowerShell')
  assert.ok(winCmd.commandLine.includes("'--'"), '-- must be quoted for PowerShell')

  const [dA, dB] = createDuplexPair()
  const dDesktop = createStreamMux(dA, { role: 'client', keepaliveIntervalMs: 0 })
  const dRemote = createStreamMux(dB, { role: 'server', keepaliveIntervalMs: 0 })
  const dRouter = createDelegationRouter({
    endpointId: 'ep-unicode',
    isAuthResolveEnvAllowed: () => false,
    callAccount: async () => ({}),
    callAuth: async () => ({}),
    desktop: { launchTerminal: async () => ({ launched: true }), chooseDirectory: async () => undefined },
  })
  const detachD = dRouter.attachToMux(dDesktop)
  const unicodeLaunchRes = await httpRequestOverMux(dRemote, {
    kind: 'reverse-desktop',
    path: DELEGATION_ROUTES.desktopLaunchTerminal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: '/tmp', command: 'icode', args: ['hello\u2019;calc.exe'] }),
  })
  assert.equal(unicodeLaunchRes.status, 400)
  detachD()
  await dRouter.close()
  await Promise.all([dDesktop.close(), dRemote.close()])

  const [pA, pB] = createDuplexPair({ dropWrites: true })
  const pMux = createStreamMux(pA, { role: 'client', keepaliveIntervalMs: 0 })
  const pingAbort = new AbortController()
  const pingPromise = pMux.ping(30_000, pingAbort.signal)
  pingAbort.abort(new Error('cancelled-by-disconnect'))
  await assert.rejects(() => pingPromise, /cancelled-by-disconnect/)
  await pMux.close()
  pB.destroy()

  const prevLocation = (globalThis as { location?: unknown }).location
  try {
    for (const hashRoute of ['#agent', '#projects', '#account', '#settings', '#preferences', '#extension/auth-management/auth-management-settings', '#extension/client-configuration/client-configuration-settings']) {
      ;(globalThis as { location: unknown }).location = { origin: 'http://127.0.0.1:45833', href: `http://127.0.0.1:45833/${hashRoute}`, hash: hashRoute }
      assert.equal(shouldRouteRequestToRemoteEndpoint('/api/bundles/probe-plugin/call'), true)
      assert.equal(shouldRouteRequestToRemoteEndpoint('/api/bundles/auth-management/call'), false)
      assert.equal(shouldRouteRequestToRemoteEndpoint('/api/bundles/client-configuration/call'), false)
      assert.equal(shouldRouteRequestToRemoteEndpoint('/api/bundles/account-access/call'), false, `account-access must pin local on ${hashRoute}`)
      assert.equal(shouldRouteRequestToRemoteEndpoint('/api/business/account-access-server/content'), false, `account content must pin local on ${hashRoute}`)
      assert.equal(shouldRouteRequestToRemoteEndpoint('/api/business/team-collaboration-server/content-upload'), false, `task material upload must pin local on ${hashRoute}`)
      assert.equal(shouldRouteRequestToRemoteEndpoint('/api/business/team-collaboration-server/content'), false, `task material download must pin local on ${hashRoute}`)
    }
  } finally {
    if (prevLocation === undefined) delete (globalThis as { location?: unknown }).location
    else (globalThis as { location?: unknown }).location = prevLocation
  }

  const lease = acquireEditor('test-bundle', 'editor-1')
  try {
    lease.setDirty(true)
    assert.equal(hasDirtyEditors(), true)
    clearDirtyEditors()
    assert.equal(hasDirtyEditors(), false)
  } finally {
    lease.release()
  }
})

caseTest('remote headless profile path isolation separates prod, test, and main paths and CLI wrappers', {
  category: 'unit',
  reason: 'Verifies test and prod remote headless installations use isolated cache directories and CLI commands matching standalone conventions so test never overwrites prod.',
}, async () => {
  const prod = resolveRemoteProfilePaths({ profile: 'prod' })
  assert.equal(prod.cacheRootExpr, '$HOME/.icode-teams-remote')
  assert.equal(prod.legacyCacheRootExpr, '$HOME/.cache/icode-teams-remote')
  assert.equal(prod.cliName, 'icode-teams')
  assert.equal(prod.cliPathExpr, '$HOME/.local/bin/icode-teams')
  assert.equal(prod.defaultStandaloneRootExpr, '$HOME/.icode-teams')

  const test = resolveRemoteProfilePaths({ profile: 'test' })
  assert.equal(test.cacheRootExpr, '$HOME/.icode-teams-remote-test')
  assert.equal(test.legacyCacheRootExpr, '$HOME/.cache/icode-teams-remote-test')
  assert.equal(test.cliName, 'icode-teams-test')
  assert.equal(test.cliPathExpr, '$HOME/.local/bin/icode-teams-test')
  assert.equal(test.defaultStandaloneRootExpr, '$HOME/.icode-teams-test')

  const main = resolveRemoteProfilePaths({ profile: 'test', instance: 'main' })
  assert.equal(main.cacheRootExpr, '$HOME/.icode-teams-remote-main')
  assert.equal(main.legacyCacheRootExpr, '$HOME/.cache/icode-teams-remote-main')
  assert.equal(main.cliName, 'icode-teams-main')
  assert.equal(main.cliPathExpr, '$HOME/.local/bin/icode-teams-main')
  assert.equal(main.defaultStandaloneRootExpr, '$HOME/.local/share/icode-teams-main')
  assert.equal(main.systemdUnitPrefix, 'icode-teams-test-main')

  assert.throws(() => resolveRemoteProfilePaths({ profile: 'test', instance: '../bad' }), RemoteBootstrapError)

  const sha = 'c'.repeat(64)
  const testInstall = buildRemoteInstallScript({
    endpointId: 'ctr-test',
    productVersion: '1.1.45-test.123',
    profile: 'test',
    artifacts: [{ componentId: 'client-core', version: '1.0.72-test.123', sha256: sha }],
  })
  assert.match(testInstall, /CACHE_ROOT="\$HOME\/\.icode-teams-remote-test"/)
  assert.match(testInstall, /CLI_NAME='icode-teams-test'/)
  assert.match(testInstall, /# icode-teams-remote-headless:test/)
  assert.match(testInstall, /export ICODE_PROFILE='test'/)

  const testStart = buildRemoteStartCoreScript({
    endpointId: 'ctr-test',
    productVersion: '1.1.45-test.123',
    profile: 'test',
    useExistingConnectionTokenFile: true,
  })
  assert.match(testStart, /CACHE_ROOT="\$HOME\/\.icode-teams-remote-test"/)
  assert.match(testStart, /export ICODE_PROFILE='test'/)
})

caseTest('remote standalone detection, lossless plugin migration, credential exclusion, and backup preservation', {
  category: 'unit',
  reason: 'Executes POSIX probe and takeover scripts against a realistic standalone Linux layout to verify same-profile detection, cross-profile non-interference, business plugin migration without credentials or lock files, original directory backup, and manager takeover-required pause.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-remote-takeover-'))
  try {
    const fakeHome = join(work, 'home')
    const fakeBin = join(work, 'fake-bin')
    await mkdir(fakeHome, { recursive: true })
    await mkdir(fakeBin, { recursive: true })

    const fakeUname = join(fakeBin, 'uname')
    await writeFile(fakeUname, '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; elif [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi\n', 'utf8')
    await chmod(fakeUname, 0o755)
    const testEnv = { ...process.env, HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` }

    const standaloneRoot = join(fakeHome, '.icode-teams')
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'project-management', 'data', 'bindings'), { recursive: true })
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'agent-management', 'data'), { recursive: true })
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'data-platform', 'data', 'queue'), { recursive: true })
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'account-access', 'data'), { recursive: true })
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'auth-management', 'data'), { recursive: true })
    await writeFile(join(standaloneRoot, 'state', 'client.env'), 'ICODE_PROFILE=prod\n', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'client-management.json'), JSON.stringify({ root: standaloneRoot, profile: 'prod' }), 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'product-release.json'), JSON.stringify({ release: { version: '1.1.45' } }), 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'project-management', 'data', 'bindings', 'repo.json'), '{"path":"/workspace/app"}', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'agent-management', 'data', 'agent-instances.json'), '{"instances":["codex"]}', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'agent-management', 'data', 'instances.lock'), 'stale-lock', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'data-platform', 'data', 'queue', 'item1.json'), '{"queued":true}', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'account-access', 'data', 'session.json'), '{"refreshToken":"secret-rt"}', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'auth-management', 'data', 'credentials.json'), '{"token":"secret-auth"}', 'utf8')

    const localBin = join(fakeHome, '.local', 'bin')
    await mkdir(localBin, { recursive: true })
    const marker = Buffer.from(JSON.stringify({ root: standaloneRoot, profile: 'prod' }), 'utf8').toString('base64')
    const prodCli = join(localBin, 'icode-teams')
    await writeFile(prodCli, `#!/bin/sh\n# icode-teams-management:${marker}\nexec echo standalone\n`, 'utf8')
    await chmod(prodCli, 0o755)

    const excludedCredentialPlugins = ['account-access', 'auth-management'] as const
    const testProbeScript = buildRemoteBootstrapProbeScript({ endpointId: 'ep-test-iso', profile: 'test', excludedPlugins: excludedCredentialPlugins })
    const testProbeOut = await execFileAsync('/bin/sh', ['-c', testProbeScript], { env: testEnv })
    const testProbe = parseRemoteProbeOutput(testProbeOut.stdout, { excludedPlugins: excludedCredentialPlugins })
    assert.equal(testProbe.standalone, undefined, 'test profile probe must not detect prod standalone installation')
    assert.match(testProbe.endpointDir, /\.icode-teams-remote-test\/endpoints\/ep-test-iso$/)

    const prodProbeScript = buildRemoteBootstrapProbeScript({ endpointId: 'ep-prod-takeover', profile: 'prod', excludedPlugins: excludedCredentialPlugins })
    const prodProbeOut = await execFileAsync('/bin/sh', ['-c', prodProbeScript], { env: testEnv })
    const prodProbe = parseRemoteProbeOutput(prodProbeOut.stdout, { excludedPlugins: excludedCredentialPlugins })
    assert.ok(prodProbe.standalone, 'prod probe must detect existing prod standalone installation')
    assert.equal(prodProbe.standalone.profile, 'prod')
    assert.equal(prodProbe.standalone.version, '1.1.45')
    assert.equal(prodProbe.standalone.running, false)
    assert.equal(prodProbe.standalone.cliPath, prodCli)
    assert.deepEqual(
      [...prodProbe.standalone.migratablePlugins].sort(),
      ['agent-management', 'data-platform', 'project-management'],
    )

    const fakeSsh = join(fakeBin, 'fake-ssh')
    await writeFile(
      fakeSsh,
      [
        '#!/bin/sh',
        '# Fake ssh transport: execute the final argument locally via /bin/sh with fakeHome env',
        'CMD=""',
        'for ARG in "$@"; do CMD="$ARG"; done',
        `HOME=${JSON.stringify(fakeHome)} PATH=${JSON.stringify(`${fakeBin}:${process.env.PATH ?? ''}`)} exec /bin/sh -c "$CMD"`,
      ].join('\n') + '\n',
      'utf8',
    )
    await chmod(fakeSsh, 0o755)
    const managerDir = join(work, 'manager-data')
    await mkdir(managerDir, { recursive: true })
    const manager = createRemoteEndpointManager({
      dataDir: managerDir,
      profile: 'prod',
      excludedMigrationPlugins: excludedCredentialPlugins,
      sshTransportOptions: { sshBinary: fakeSsh },
    })
    await manager.create({
      id: 'ep-prod-takeover',
      name: 'Prod Linux Box',
      kind: 'linux-host',
      color: 'teal',
      ssh: { host: 'fake-linux.local', user: 'dev' },
    })
    const paused = await manager.connect('ep-prod-takeover')
    assert.equal(paused.state, 'takeover-required')
    assert.equal(paused.standaloneDetected?.version, '1.1.45')
    assert.equal((await stat(standaloneRoot)).isDirectory(), true, 'standalone root must remain untouched before user confirms takeover')
    assert.equal((await stat(prodCli)).isFile(), true, 'standalone CLI must remain untouched before user confirms takeover')
    await assert.rejects(() => manager.connect('ep-prod-takeover', { takeoverStandalone: true }), /no installed runtime version/i)
    assert.equal((await stat(standaloneRoot)).isDirectory(), true, 'standalone root must remain intact when runtime sync/resolution fails before takeover')
    assert.equal((await stat(prodCli)).isFile(), true, 'standalone CLI must remain intact when runtime sync/resolution fails before takeover')
    await manager.close()

    const takeoverScript = buildRemoteTakeoverStandaloneScript({
      endpointId: 'ep-prod-takeover',
      profile: 'prod',
      standaloneRoot: prodProbe.standalone.root,
      excludedPlugins: excludedCredentialPlugins,
    })
    const takeoverOut = await execFileAsync('/bin/sh', ['-c', takeoverScript], { env: testEnv })
    const takeoverResult = parseRemoteTakeoverOutput(takeoverOut.stdout, { excludedPlugins: excludedCredentialPlugins })
    assert.equal(takeoverResult.previousRoot, prodProbe.standalone.root)
    assert.match(takeoverResult.backupRoot, /\.icode-teams\.standalone-backup-/)
    assert.deepEqual(
      [...takeoverResult.migratedPlugins].sort(),
      ['agent-management', 'data-platform', 'project-management'],
    )

    const headlessData = prodProbe.dataDir
    assert.equal(
      await readFile(join(headlessData, 'plugins', 'project-management', 'data', 'bindings', 'repo.json'), 'utf8'),
      '{"path":"/workspace/app"}',
    )
    assert.equal(
      await readFile(join(headlessData, 'plugins', 'agent-management', 'data', 'agent-instances.json'), 'utf8'),
      '{"instances":["codex"]}',
    )
    assert.equal(
      await readFile(join(headlessData, 'plugins', 'data-platform', 'data', 'queue', 'item1.json'), 'utf8'),
      '{"queued":true}',
    )
    await assert.rejects(() => stat(join(headlessData, 'plugins', 'agent-management', 'data', 'instances.lock')))
    await assert.rejects(() => stat(join(headlessData, 'plugins', 'account-access')))
    await assert.rejects(() => stat(join(headlessData, 'plugins', 'auth-management')))
    await assert.rejects(() => stat(prodCli))
    await assert.rejects(() => stat(standaloneRoot))
    assert.equal(
      await readFile(join(takeoverResult.backupRoot, 'state', 'plugins', 'project-management', 'data', 'bindings', 'repo.json'), 'utf8'),
      '{"path":"/workspace/app"}',
    )
    const migrationReceipt = JSON.parse(await readFile(join(headlessData, 'standalone-migration.json'), 'utf8')) as Record<string, string>
    assert.equal(migrationReceipt.backupRoot, takeoverResult.backupRoot)

    const afterProbeOut = await execFileAsync('/bin/sh', ['-c', prodProbeScript], { env: testEnv })
    const afterProbe = parseRemoteProbeOutput(afterProbeOut.stdout)
    assert.equal(afterProbe.standalone, undefined)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

caseTest('pushArtifactsOverSsh streams multiple artifacts over a single SSH channel with integrity verification, atomic commit, and abort/failure cleanup', {
  category: 'unit',
  reason: 'Verifies single-channel batched ustar SSH upload, umask 077 and tmp.$$->mv atomicity, local/remote sha256 & byte-length enforcement, and AbortSignal/timeout cleanup without fallback.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-ssh-batch-upload-'))
  try {
    const fakeHome = join(work, 'home')
    const localCache = join(work, 'local-cache')
    const fakeBin = join(work, 'fake-bin')
    const invocationsLog = join(work, 'ssh-invocations.log')
    await mkdir(fakeHome, { recursive: true })
    await mkdir(localCache, { recursive: true })
    await mkdir(fakeBin, { recursive: true })

    const fakeSsh = join(fakeBin, 'fake-ssh')
    await writeFile(
      fakeSsh,
      [
        '#!/bin/sh',
        `printf 'invoke\\n' >> ${JSON.stringify(invocationsLog)}`,
        'CMD=""',
        'for ARG in "$@"; do CMD="$ARG"; done',
        `HOME=${JSON.stringify(fakeHome)} exec /bin/sh -c "$CMD"`,
      ].join('\n') + '\n',
      'utf8',
    )
    await chmod(fakeSsh, 0o755)

    const payloads = [
      Buffer.from([0x00]),
      Buffer.from('small-artifact-payload-'.repeat(6).slice(0, 137), 'utf8'),
      randomBytes(512),
      randomBytes(1025),
      randomBytes(96 * 1024),
    ]
    const inputs = await Promise.all(payloads.map(async (buf, idx) => {
      const sha256 = createHash('sha256').update(buf).digest('hex')
      const localPath = join(localCache, `artifact-${idx}.bin`)
      await writeFile(localPath, buf)
      return {
        componentId: `comp-${idx}`,
        version: '1.2.3',
        localPath,
        sha256,
        size: buf.length,
        bytes: buf,
      }
    }))

    await pushArtifactsOverSsh(
      { host: 'fake-linux.local', user: 'dev' },
      inputs.map(({ componentId, version, localPath, sha256, size }) => ({ componentId, version, localPath, sha256, size })),
      { profile: 'test' },
      { sshBinary: fakeSsh },
      30_000,
    )

    const invocationCountAfterBatch = (await readFile(invocationsLog, 'utf8')).trim().split('\n').filter(Boolean).length
    assert.equal(invocationCountAfterBatch, 1, 'all missing artifacts in a batch must share a single ssh -T channel')

    const releasesDir = join(fakeHome, '.icode-teams-remote-test', 'releases')
    const releaseEntries = await readdir(releasesDir)
    assert.deepEqual(
      releaseEntries.sort(),
      inputs.map((item) => item.sha256).sort(),
      'releases directory must contain only committed sha256 artifacts with zero leftover temp files or staging dirs',
    )
    for (const item of inputs) {
      const destPath = join(releasesDir, item.sha256)
      const destBytes = await readFile(destPath)
      assert.equal(Buffer.compare(destBytes, item.bytes), 0, `uploaded bytes must match exactly for ${item.componentId}`)
      if (process.platform !== 'win32') {
        const fileStat = await stat(destPath)
        assert.equal(fileStat.mode & 0o777, 0o600, `uploaded artifact must enforce 0600 permissions (${item.componentId})`)
      }
    }

    const badSizePayload = Buffer.from('wrong-size-artifact', 'utf8')
    const badSizeSha = createHash('sha256').update(badSizePayload).digest('hex')
    const badSizePath = join(localCache, 'bad-size.bin')
    await writeFile(badSizePath, badSizePayload)
    await assert.rejects(
      () => pushArtifactsOverSsh(
        { host: 'fake-linux.local', user: 'dev' },
        [{ componentId: 'bad-size', localPath: badSizePath, sha256: badSizeSha, size: badSizePayload.length + 10 }],
        { profile: 'test' },
        { sshBinary: fakeSsh },
        30_000,
      ),
      (error: unknown) => {
        assert.ok(error instanceof RemoteEndpointManagerError)
        assert.equal(error.code, 'ARTIFACT_SIZE_MISMATCH')
        return true
      },
    )
    const invocationCountAfterBadSize = (await readFile(invocationsLog, 'utf8')).trim().split('\n').filter(Boolean).length
    assert.equal(invocationCountAfterBadSize, 1, 'local size mismatch must reject before spawning SSH')

    const tamperedPayload = Buffer.from('tampered-local-bytes', 'utf8')
    const expectedOtherSha = createHash('sha256').update('original-expected-bytes').digest('hex')
    const tamperedPath = join(localCache, 'tampered.bin')
    await writeFile(tamperedPath, tamperedPayload)
    await assert.rejects(
      () => pushArtifactsOverSsh(
        { host: 'fake-linux.local', user: 'dev' },
        [{ componentId: 'tampered', localPath: tamperedPath, sha256: expectedOtherSha, size: tamperedPayload.length }],
        { profile: 'test' },
        { sshBinary: fakeSsh },
        30_000,
      ),
      (error: unknown) => {
        assert.ok(error instanceof RemoteEndpointManagerError)
        assert.equal(error.code, 'ARTIFACT_SHA256_MISMATCH')
        return true
      },
    )
    const entriesAfterTamper = await readdir(releasesDir)
    assert.equal(entriesAfterTamper.includes(expectedOtherSha), false, 'tampered artifact must never be committed')
    assert.equal(entriesAfterTamper.some((name) => name.includes('.tmp.')), false, 'failed batch upload must leave no temp files')

    const transitDir = join(work, 'transit-src')
    const transitHome = join(work, 'transit-home')
    await mkdir(transitDir, { recursive: true })
    await mkdir(transitHome, { recursive: true })
    const transitSha = 'd'.repeat(64)
    const transitWrongBody = Buffer.from('corrupted-in-transit', 'utf8')
    await writeFile(join(transitDir, transitSha), transitWrongBody)
    const transitTarPath = join(work, 'transit.tar')
    await execFileAsync('tar', ['-cf', transitTarPath, '-C', transitDir, transitSha])
    const transitScript = buildRemoteArtifactBatchUploadScript({
      profile: 'prod',
      artifacts: [{ sha256: transitSha, size: transitWrongBody.length }],
    })
    assert.match(transitScript, /umask 077/)
    assert.match(transitScript, /verify_sha256/)
    assert.match(transitScript, /TMP="\$DIR\/\$EXPECTED_SHA\.tmp\.\$\$"/ )
    await assert.rejects(
      () => new Promise<void>((resolve, reject) => {
        const proc = execFile('/bin/sh', ['-c', transitScript], {
          env: { ...process.env, HOME: transitHome },
        }, (err, _stdout, stderr) => {
          if (err) reject(Object.assign(err, { stderr }))
          else resolve()
        })
        void readFile(transitTarPath).then((tarBytes) => {
          proc.stdin?.end(tarBytes)
        })
      }),
      (error: unknown) => {
        const err = error as { code?: number; stderr?: string }
        assert.equal(err.code, 25)
        assert.match(err.stderr ?? '', /SHA256_MISMATCH/)
        return true
      },
    )
    const transitReleases = await readdir(join(transitHome, '.icode-teams-remote', 'releases'))
    assert.deepEqual(transitReleases, [], 'remote sha256 failure must commit nothing and remove staging dir')

    const wrongLenScript = buildRemoteArtifactBatchUploadScript({
      profile: 'prod',
      artifacts: [{ sha256: transitSha, size: transitWrongBody.length + 5 }],
    })
    await assert.rejects(
      () => new Promise<void>((resolve, reject) => {
        const proc = execFile('/bin/sh', ['-c', wrongLenScript], {
          env: { ...process.env, HOME: transitHome },
        }, (err, _stdout, stderr) => {
          if (err) reject(Object.assign(err, { stderr }))
          else resolve()
        })
        void readFile(transitTarPath).then((tarBytes) => {
          proc.stdin?.end(tarBytes)
        })
      }),
      (error: unknown) => {
        const err = error as { code?: number; stderr?: string }
        assert.equal(err.code, 32)
        assert.match(err.stderr ?? '', /UPLOAD_SIZE_MISMATCH/)
        return true
      },
    )
    assert.deepEqual(await readdir(join(transitHome, '.icode-teams-remote', 'releases')), [])

    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(
      () => pushArtifactsOverSsh(
        { host: 'fake-linux.local', user: 'dev' },
        [{ localPath: inputs[0]!.localPath, sha256: inputs[0]!.sha256, size: inputs[0]!.size }],
        { profile: 'test' },
        { sshBinary: fakeSsh },
        30_000,
        preAborted.signal,
      ),
      (error: unknown) => {
        assert.ok(error instanceof RemoteEndpointManagerError)
        assert.equal(error.code, 'ABORTED')
        return true
      },
    )

    const slowSsh = join(fakeBin, 'slow-ssh')
    await writeFile(slowSsh, '#!/bin/sh\nsleep 10\n', 'utf8')
    await chmod(slowSsh, 0o755)

    const inflightAbort = new AbortController()
    setTimeout(() => inflightAbort.abort(), 80)
    await assert.rejects(
      () => pushArtifactsOverSsh(
        { host: 'fake-linux.local', user: 'dev' },
        [{ localPath: inputs[0]!.localPath, sha256: inputs[0]!.sha256, size: inputs[0]!.size }],
        { profile: 'test' },
        { sshBinary: slowSsh, gracefulCloseTimeoutMs: 200 },
        30_000,
        inflightAbort.signal,
      ),
      (error: unknown) => {
        assert.ok(error instanceof RemoteEndpointManagerError)
        assert.equal(error.code, 'ABORTED')
        return true
      },
    )

    await assert.rejects(
      () => pushArtifactsOverSsh(
        { host: 'fake-linux.local', user: 'dev' },
        [{ localPath: inputs[0]!.localPath, sha256: inputs[0]!.sha256, size: inputs[0]!.size }],
        { profile: 'test' },
        { sshBinary: slowSsh, gracefulCloseTimeoutMs: 200 },
        120,
      ),
      (error: unknown) => {
        assert.ok(error instanceof RemoteEndpointManagerError)
        assert.equal(error.code, 'SSH_TIMEOUT')
        return true
      },
    )

    assert.throws(() => buildRemoteArtifactBatchUploadScript({ artifacts: [] }), RemoteBootstrapError)
    assert.throws(
      () => buildRemoteArtifactBatchUploadScript({
        artifacts: [
          { sha256: inputs[0]!.sha256, size: inputs[0]!.size },
          { sha256: inputs[0]!.sha256, size: inputs[0]!.size },
        ],
      }),
      RemoteBootstrapError,
    )
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

caseTest('desktop-terminal bridge shares agent-management terminal preference, launches macOS/Windows SSH terminals without instructions, and fails explicitly', {
  category: 'unit',
  reason: 'Verifies shared terminal-preference.json atomic persistence, macOS .command + osascript and Windows .ps1/.cmd launch construction, tilde identityFile expansion, and explicit error reporting without silent fallbacks.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-desktop-terminal-'))
  try {
    const prefDir = resolveAgentManagementPreferenceDir(work)
    assert.equal(prefDir, join(work, 'plugins', 'agent-management', 'data'))

    const macApps = join(work, 'mac-apps')
    await mkdir(join(macApps, 'Terminal.app'), { recursive: true })
    await mkdir(join(macApps, 'iTerm.app'), { recursive: true })
    await mkdir(join(macApps, 'Ghostty.app'), { recursive: true })
    const macDispatched: Array<{ command: string; args: string[]; meta: DesktopTerminalDispatchMeta }> = []

    const macBridge = createDesktopTerminalBridge({
      dataDir: work,
      platform: 'darwin',
      homeDir: '/Users/tester',
      macApplicationDirectories: [macApps],
      buildSshCommand: async (_endpointId, request, sshOptions) => buildSshInteractiveCommand(
        { host: '198.51.100.40', port: 2222, user: 'devops', identityFile: '~/.ssh/id_ed25519' },
        [request.command, ...request.args].map((p) => `'${p.replaceAll("'", "'\\''")}'`).join(' '),
        { platform: sshOptions?.platform ?? 'darwin', homeDir: sshOptions?.homeDir, cwd: request.cwd, env: request.env },
      ),
      dispatch: async (command, args, meta) => {
        macDispatched.push({ command, args, meta })
      },
    })

    const initialList = await macBridge.listTerminals!({ endpointId: 'ep-mac' })
    assert.equal(initialList.platform, 'darwin')
    assert.deepEqual(initialList.terminals, [
      { id: 'terminal', name: 'Terminal' },
      { id: 'iterm2', name: 'iTerm2' },
      { id: 'ghostty', name: 'Ghostty' },
    ])
    assert.equal(initialList.selectedTerminal, 'terminal')
    assert.equal(initialList.terminalError, undefined)

    await macBridge.selectTerminal!('ghostty', { endpointId: 'ep-mac' })
    const prefFile = join(prefDir, 'terminal-preference.json')
    assert.deepEqual(JSON.parse(await readFile(prefFile, 'utf8')), { terminal: 'ghostty' })
    if (process.platform !== 'win32') {
      assert.equal((await stat(prefFile)).mode & 0o777, 0o600)
    }
    assert.equal(await readDesktopTerminalPreference(prefDir, 'terminal', ['terminal', 'iterm2', 'ghostty']), 'ghostty')

    const afterSelect = await macBridge.listTerminals!({ endpointId: 'ep-mac' })
    assert.equal(afterSelect.selectedTerminal, 'ghostty')

    const macLaunch = await macBridge.launchTerminal(
      { cwd: '/workspace/app', command: 'icode', args: ['--session', 's1'], env: { FOO: 'bar' } },
      { endpointId: 'ep-mac' },
    )
    assert.deepEqual(macLaunch, {
      launched: true,
      message: '已在本地终端（Ghostty）启动远端 SSH 会话。',
    })
    assert.equal('commandLine' in macLaunch, false, 'successful real launch must not return copyable commandLine')
    assert.equal(macDispatched.length, 1)
    assert.equal(macDispatched[0]!.command, '/usr/bin/osascript')
    assert.ok(macDispatched[0]!.args[1]!.includes('Ghostty.app'))
    assert.ok(macDispatched[0]!.args[1]!.includes('\nactivate\n'), 'Ghostty AppleScript must activate app to bring window to foreground')
    assert.ok(macDispatched[0]!.args[1]!.includes('activate window (front window)'), 'Ghostty AppleScript must raise front window after opening a new tab')
    assert.ok(macDispatched[0]!.args[1]!.includes('"/Users/tester"'), 'Ghostty local cwd must be local homeDir, not remote path')
    const macScriptContent = await readFile(macDispatched[0]!.meta.scriptPath, 'utf8')
    if (process.platform !== 'win32') {
      assert.equal((await stat(macDispatched[0]!.meta.scriptPath)).mode & 0o777, 0o700)
    }
    assert.ok(macScriptContent.startsWith('#!/bin/sh\n'))
    assert.ok(macScriptContent.includes('xterm-ghostty'), 'POSIX SSH launcher must normalize xterm-ghostty TERM for remote Linux terminfo compatibility')
    assert.ok(macScriptContent.includes('export TERM=xterm-256color'))
    assert.ok(macScriptContent.includes("exec 'ssh' '-t'"))
    assert.ok(macScriptContent.includes("'/Users/tester/.ssh/id_ed25519'"), 'tilde identityFile must be expanded before single-quoting')
    assert.ok(!macScriptContent.includes('~/.ssh/id_ed25519'))
    assert.ok(macDispatched[0]!.meta.sshCommand.commandLine.includes('COLORTERM'), 'Ghostty remote SSH launch must propagate COLORTERM=truecolor')
    assert.ok(macDispatched[0]!.meta.sshCommand.commandLine.includes('truecolor'))

    await macBridge.launchTerminal(
      { cwd: '/workspace/app', command: 'icode', args: [], terminal: 'terminal' },
      { endpointId: 'ep-mac' },
    )
    assert.equal(macDispatched.length, 2)
    assert.ok(!macDispatched[1]!.meta.sshCommand.commandLine.includes('COLORTERM'), 'Terminal.app must not force COLORTERM=truecolor')

    await writeFile(prefFile, '{broken-json', 'utf8')
    const corruptedList = await macBridge.listTerminals!({ endpointId: 'ep-mac' })
    assert.match(corruptedList.terminalError ?? '', /终端偏好读取失败/)

    await assert.rejects(
      () => macBridge.selectTerminal!('nonexistent-term', { endpointId: 'ep-mac' }),
      (error: unknown) => (error as { code?: string; status?: number }).code === 'TERMINAL_UNAVAILABLE'
        && (error as { status?: number }).status === 400,
    )

    await writeDesktopTerminalPreference(prefDir, 'iterm2')
    assert.equal((await macBridge.listTerminals!({ endpointId: 'ep-mac' })).selectedTerminal, 'iterm2')

    const failingMacBridge = createDesktopTerminalBridge({
      dataDir: work,
      platform: 'darwin',
      homeDir: '/Users/tester',
      macApplicationDirectories: [macApps],
      buildSshCommand: async (_endpointId, request, sshOptions) => buildSshInteractiveCommand(
        { host: '198.51.100.40', user: 'devops' },
        request.command,
        { platform: sshOptions?.platform ?? 'darwin', homeDir: sshOptions?.homeDir, cwd: request.cwd },
      ),
      dispatch: async () => {
        throw new Error('osascript permission denied (-1743)')
      },
    })
    await assert.rejects(
      () => failingMacBridge.launchTerminal({ cwd: '/workspace/app', command: 'icode', args: [], terminal: 'iterm2' }, { endpointId: 'ep-mac' }),
      /osascript permission denied/,
    )

    const winWork = join(work, 'win-data')
    const winDispatched: Array<{ command: string; args: string[]; meta: DesktopTerminalDispatchMeta }> = []
    const winBridge = createDesktopTerminalBridge({
      dataDir: winWork,
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      desktopTerminals: async () => [
        {
          id: 'windows-terminal-pwsh',
          name: 'Windows Terminal · PowerShell 7（新标签页）',
          path: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
          shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        },
      ],
      buildSshCommand: async (_endpointId, request, sshOptions) => buildSshInteractiveCommand(
        { host: '198.51.100.40', port: 2222, user: 'devops', identityFile: '~/.ssh/id_ed25519' },
        [request.command, ...request.args].map((p) => `'${p.replaceAll("'", "'\\''")}'`).join(' '),
        { platform: sshOptions?.platform ?? 'win32', homeDir: sshOptions?.homeDir, cwd: request.cwd, env: request.env },
      ),
      dispatch: async (command, args, meta) => {
        winDispatched.push({ command, args, meta })
      },
    })

    const winList = await winBridge.listTerminals!({ endpointId: 'ep-win' })
    assert.equal(winList.platform, 'win32')
    assert.equal(winList.selectedTerminal, 'windows-terminal-pwsh')

    const winLaunch = await winBridge.launchTerminal(
      { cwd: '/workspace/app', command: 'codex', args: ['--resume', 's1'] },
      { endpointId: 'ep-win' },
    )
    assert.deepEqual(winLaunch, {
      launched: true,
      message: '已在本地终端（Windows Terminal · PowerShell 7（新标签页））启动远端 SSH 会话。',
    })
    assert.equal('commandLine' in winLaunch, false)
    assert.equal(winDispatched.length, 1)
    assert.equal(winDispatched[0]!.command, 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe')
    assert.deepEqual(winDispatched[0]!.args.slice(0, 3), ['-w', '0', 'new-tab'])
    assert.ok(winDispatched[0]!.meta.windowsLauncherPath?.endsWith('.cmd'))
    const winPs1 = await readFile(winDispatched[0]!.meta.scriptPath, 'utf8')
    assert.ok(winPs1.startsWith('\uFEFF& '), 'Windows .ps1 script must carry UTF-8 BOM')
    assert.ok(winPs1.includes("'C:\\Users\\alice\\.ssh\\id_ed25519'"))
    assert.ok(winDispatched[0]!.meta.sshCommand.commandLine.includes('COLORTERM'), 'Windows Terminal remote SSH launch must propagate COLORTERM=truecolor')
    const winCmdLauncher = await readFile(winDispatched[0]!.meta.windowsLauncherPath!, 'utf8')
    assert.ok(winCmdLauncher.includes('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoExit -ExecutionPolicy Bypass -EncodedCommand '))

    const emptyBridge = createDesktopTerminalBridge({
      dataDir: join(work, 'empty-data'),
      platform: 'linux',
      desktopTerminals: async () => [],
      buildSshCommand: async () => {
        throw new Error('must not build command when no graphical terminal exists')
      },
    })
    const emptyList = await emptyBridge.listTerminals!({ endpointId: 'ep-headless' })
    assert.deepEqual(emptyList.terminals, [])
    await assert.rejects(
      () => emptyBridge.launchTerminal({ cwd: '/workspace/app', command: 'icode', args: [] }, { endpointId: 'ep-headless' }),
      /未检测到可用图形终端/,
    )
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

caseTest('SSH password askpass helper, local key discovery/generation, and authorized_keys installer enforce strict security boundaries', {
  category: 'unit',
  reason: 'Verifies loopback SSH_ASKPASS never writes password to disk, refuses host-key prompts, rejects invalid tokens, discovers local SSH keys in priority order, generates ed25519 keys when missing, and installs authorized_keys idempotently.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-ssh-auth-'))
  try {
    const missingSshDir = join(work, 'missing-ssh')
    assert.deepEqual(await listLocalSshKeys({ sshDir: missingSshDir }), [])
    const notDirPath = join(work, 'not-a-dir')
    await writeFile(notDirPath, 'plain-file', 'utf8')
    await assert.rejects(() => listLocalSshKeys({ sshDir: notDirPath }))

    const sshDir = join(work, 'ssh-dir')
    await mkdir(sshDir, { recursive: true, mode: 0o700 })
    await writeFile(join(sshDir, 'work_key'), 'PRIVATE-WORK\n', 'utf8')
    await writeFile(join(sshDir, 'work_key.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWorkKey work@host\n', 'utf8')
    await writeFile(join(sshDir, 'id_rsa'), 'PRIVATE-RSA\n', 'utf8')
    await writeFile(join(sshDir, 'id_rsa.pub'), 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQRsaKey rsa@host\n', 'utf8')
    await writeFile(join(sshDir, 'id_ed25519'), 'PRIVATE-ED\n', 'utf8')
    await writeFile(join(sshDir, 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEdKey ed@host\n', 'utf8')
    await writeFile(join(sshDir, 'broken_key'), 'PRIVATE-BROKEN\n', 'utf8')
    await writeFile(join(sshDir, 'broken_key.pub'), 'not-a-valid-pubkey\n', 'utf8')

    const discovered = await listLocalSshKeys({ sshDir })
    assert.deepEqual(discovered.map((k) => k.name), ['id_ed25519', 'id_rsa', 'work_key'])
    assert.equal(discovered[0]!.publicKey, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEdKey ed@host')

    const reused = await ensureLocalSshKeyPair({ sshDir })
    assert.equal(reused.name, 'id_ed25519')

    const emptySshDir = join(work, 'empty-ssh')
    const fakeKeygen = join(work, 'fake-keygen')
    await writeFile(
      fakeKeygen,
      [
        '#!/bin/sh',
        'TARGET=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-f" ]; then shift; TARGET="$1"; fi',
        '  shift || true',
        'done',
        'printf "FAKE-PRIVATE\\n" > "$TARGET"',
        'printf "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeneratedKey icode-teams-desktop\\n" > "${TARGET}.pub"',
      ].join('\n') + '\n',
      'utf8',
    )
    await chmod(fakeKeygen, 0o755)
    const generated = await ensureLocalSshKeyPair({ sshDir: emptySshDir, sshKeygenBinary: fakeKeygen })
    assert.equal(generated.name, 'id_ed25519')
    assert.equal(generated.publicKey, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeneratedKey icode-teams-desktop')

    const secretPassword = 'S3cr3t!Pass#2026'
    const askpassDataDir = join(work, 'askpass-data')
    const askpassSession = await createSshAskpassSession(askpassDataDir, secretPassword)
    try {
      const helperDir = join(askpassDataDir, 'ssh-askpass')
      for (const file of await readdir(helperDir)) {
        const content = await readFile(join(helperDir, file), 'utf8')
        assert.equal(content.includes(secretPassword), false, `askpass file ${file} must never contain password`)
      }

      const pwdResult = await execFileAsync(askpassSession.askpass.program, ["dev@192.0.2.1's password:"], {
        env: { ...process.env, ...askpassSession.askpass.env },
      })
      assert.equal(pwdResult.stdout.trim(), secretPassword)

      await assert.rejects(() => execFileAsync(
        askpassSession.askpass.program,
        ['Are you sure you want to continue connecting (yes/no/[fingerprint])?'],
        { env: { ...process.env, ...askpassSession.askpass.env } },
      ))

      await assert.rejects(() => execFileAsync(
        askpassSession.askpass.program,
        ["dev@192.0.2.1's password:"],
        { env: { ...process.env, ...askpassSession.askpass.env, ICODE_SSH_ASKPASS_TOKEN: 'wrong-token' } },
      ))
    } finally {
      await askpassSession.close()
    }
    await assert.rejects(() => execFileAsync(
      askpassSession.askpass.program,
      ["dev@192.0.2.1's password:"],
      { env: { ...process.env, ...askpassSession.askpass.env } },
    ))

    const remoteHome = join(work, 'remote-home')
    await mkdir(remoteHome, { recursive: true })
    const script = buildRemoteInstallAuthorizedKeyScript()
    const pubKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIdempotentTestKey test@local'
    const runInstall = async () => new Promise<string>((resolve, reject) => {
      const child = execFile('/bin/sh', ['-c', script], { env: { ...process.env, HOME: remoteHome } }, (err, stdout) => {
        if (err) reject(err)
        else resolve(stdout)
      })
      child.stdin?.end(`${pubKey}\n`)
    })
    assert.equal((await runInstall()).trim(), 'OK')
    assert.equal((await runInstall()).trim(), 'OK')
    const authKeysPath = join(remoteHome, '.ssh', 'authorized_keys')
    const lines = (await readFile(authKeysPath, 'utf8')).trim().split('\n')
    assert.deepEqual(lines, [pubKey], 'repeated authorized_keys installs must remain idempotent')
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(remoteHome, '.ssh'))).mode & 0o777, 0o700)
      assert.equal((await stat(authKeysPath)).mode & 0o777, 0o600)
    }

    assert.equal(isSshAuthFailureStderr('Permission denied, please try again.'), true)
    assert.equal(isSshAuthFailureStderr('Connection timed out'), false)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

caseTest('RemoteEndpointManager password auth caches credentials in memory, clears on auth failure, and upgrades to passwordless key auth on opt-in', {
  category: 'unit',
  reason: 'Verifies SSH_PASSWORD_REQUIRED before SSH spawn, SSH_AUTH_FAILED cache eviction, clearPassword, and automatic authorized_keys setup with both verified success and explicit failure reporting.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-remote-pwd-mgr-'))
  try {
    const managerDir = join(work, 'manager-data')
    const localSshDir = join(work, 'local-ssh')
    const remoteHome = join(work, 'remote-home')
    await mkdir(managerDir, { recursive: true })
    await mkdir(localSshDir, { recursive: true, mode: 0o700 })
    await mkdir(remoteHome, { recursive: true })
    await writeFile(join(localSshDir, 'id_ed25519'), 'LOCAL-PRIVATE\n', 'utf8')
    await writeFile(join(localSshDir, 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMgrTestKey mgr@local\n', 'utf8')

    const remoteBin = join(remoteHome, 'bin')
    await mkdir(remoteBin)
    await writeFile(join(remoteBin, 'uname'), [
      '#!/bin/sh',
      'case "$1" in',
      '  -s) echo Linux ;;',
      '  -m) echo x86_64 ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join('\n') + '\n', { mode: 0o755 })

    const fakeSsh = join(work, 'fake-ssh-auth')
    await writeFile(
      fakeSsh,
      [
        '#!/bin/sh',
        'set -eu',
        'BATCH=0',
        'IDENTITY=""',
        'PREV=""',
        'CMD=""',
        'for ARG in "$@"; do',
        '  if [ "$ARG" = "BatchMode=yes" ]; then BATCH=1; fi',
        '  if [ "$PREV" = "-i" ]; then IDENTITY="$ARG"; fi',
        '  PREV="$ARG"',
        '  CMD="$ARG"',
        'done',
        'if [ "$BATCH" = "1" ]; then',
        '  if [ -n "$IDENTITY" ] && [ -f "$REMOTE_HOME/.ssh/authorized_keys" ] && grep -q "AAAAIMgrTestKey" "$REMOTE_HOME/.ssh/authorized_keys"; then',
        '    HOME="$REMOTE_HOME" PATH="$REMOTE_HOME/bin:$PATH" exec /bin/sh -c "$CMD"',
        '  fi',
        '  echo "Permission denied (publickey,password)." >&2',
        '  exit 255',
        'fi',
        'if [ -z "${SSH_ASKPASS:-}" ]; then',
        '  echo "Permission denied (password)." >&2',
        '  exit 255',
        'fi',
        `PWD_OUT="$("$SSH_ASKPASS" "dev@fake.local's password:")"`,
        'if [ "$PWD_OUT" != "good-pass-123" ]; then',
        '  echo "Permission denied, please try again." >&2',
        '  exit 255',
        'fi',
        'HOME="$REMOTE_HOME" PATH="$REMOTE_HOME/bin:$PATH" exec /bin/sh -c "$CMD"',
      ].join('\n') + '\n',
      'utf8',
    )
    await chmod(fakeSsh, 0o755)

    const manager = createRemoteEndpointManager({
      dataDir: managerDir,
      sshDir: localSshDir,
      sshTransportOptions: {
        sshBinary: fakeSsh,
        extraEnv: { REMOTE_HOME: remoteHome },
      },
    })
    try {
      const created = await manager.create({
        id: 'pwd-box',
        name: 'Password Box',
        kind: 'container',
        color: 'teal',
        ssh: { host: 'fake.local', user: 'dev', authMode: 'password' },
      })
      assert.equal(created.config.ssh.authMode, 'password')
      assert.equal(created.passwordCached, undefined)

      await assert.rejects(
        () => manager.connect('pwd-box'),
        (error: unknown) => {
          assert.ok(error instanceof RemoteEndpointManagerError)
          assert.equal(error.code, 'SSH_PASSWORD_REQUIRED')
          assert.equal(error.status, 401)
          return true
        },
      )

      await assert.rejects(
        () => manager.connect('pwd-box', { password: 'wrong-password' }),
        (error: unknown) => {
          assert.ok(error instanceof RemoteEndpointManagerError)
          assert.equal(error.code, 'SSH_AUTH_FAILED')
          assert.equal(error.status, 401)
          return true
        },
      )
      const listAfterBadPwd = await manager.list()
      assert.equal(listAfterBadPwd[0]!.passwordCached, undefined, 'failed password must be evicted from memory')

      await assert.rejects(
        () => manager.connect('pwd-box', { password: 'good-pass-123' }),
        (error: unknown) => {
          assert.ok(error instanceof RemoteEndpointManagerError)
          assert.equal(error.code, 'REMOTE_VERSION_UNAVAILABLE')
          return true
        },
      )
      const listAfterGoodPwd = await manager.list()
      assert.equal(listAfterGoodPwd[0]!.passwordCached, true)

      const cleared = await manager.clearPassword('pwd-box')
      assert.equal(cleared.passwordCached, undefined)
      await assert.rejects(
        () => manager.connect('pwd-box'),
        (error: unknown) => error instanceof RemoteEndpointManagerError && error.code === 'SSH_PASSWORD_REQUIRED',
      )

      const persisted = await readFile(join(managerDir, 'remote-endpoints.json'), 'utf8')
      assert.equal(persisted.includes('good-pass-123'), false, 'password must never be written to remote-endpoints.json')
    } finally {
      await manager.close()
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

caseTest('DelegationRouter extracts and forwards x-icode-operation-id alongside W3C traceparent', {
  category: 'unit',
  reason: 'Verifies remote-to-local delegation preserves valid x-icode-operation-id in DelegationRequestContext and OTLP forwardedHeaders while rejecting malformed headers.',
}, async () => {
  const seenAccount: Array<{ operationId?: string; traceparent?: string }> = []
  const seenOtlp: Array<{ headers: Record<string, string>; operationId?: string }> = []
  const router = createDelegationRouter({
    endpointId: 'dev-box',
    isAuthResolveEnvAllowed: () => false,
    callAccount: async (_input, ctx) => { seenAccount.push({ operationId: ctx.operationId, traceparent: ctx.traceparent }); return { ok: true } },
    callAuth: async () => ({ ok: true }),
    forwardOtlp: async (_signal, _body, headers, ctx) => { seenOtlp.push({ headers, operationId: ctx.operationId }); return { status: 200, body: '{}' } },
  })
  const [clientTransport, serverTransport] = createDuplexPair()
  const clientMux = createStreamMux(clientTransport, { role: 'client', keepaliveIntervalMs: 0 })
  const serverMux = createStreamMux(serverTransport, { role: 'server', keepaliveIntervalMs: 0 })
  const detach = router.attachToMux(serverMux)
  const post = (kind: 'reverse-delegation' | 'reverse-otlp', path: string, body: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    const req = httpRequest({
      method: 'POST', path, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers },
      createConnection: () => clientMux.openStream(kind, 'interactive') as unknown as import('node:net').Socket,
    }, res => { res.resume(); res.once('end', () => resolve(res.statusCode ?? 0)) })
    req.on('error', reject)
    req.end(body)
  })
  try {
    const tp = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`
    assert.equal(await post('reverse-delegation', DELEGATION_ROUTES.account, JSON.stringify({ action: 'status' }), { traceparent: tp, 'x-icode-operation-id': 'op-remote-7' }), 200)
    assert.equal(await post('reverse-delegation', DELEGATION_ROUTES.account, JSON.stringify({ action: 'status' }), { 'x-icode-operation-id': 'bad value!' }), 200)
    assert.equal(await post('reverse-otlp', DELEGATION_ROUTES.otlpTraces, '{"resourceSpans":[]}', { traceparent: tp, 'x-icode-operation-id': 'op-otlp-9' }), 200)
    assert.deepEqual(seenAccount, [
      { operationId: 'op-remote-7', traceparent: tp },
      { operationId: undefined, traceparent: undefined },
    ])
    assert.equal(seenOtlp[0]?.operationId, 'op-otlp-9')
    assert.equal(seenOtlp[0]?.headers['x-icode-operation-id'], 'op-otlp-9')
    assert.equal(seenOtlp[0]?.headers.traceparent, tp)
  } finally {
    detach()
    await Promise.all([router.close(), clientMux.close(), serverMux.close()])
  }
})

caseTest('RemoteEndpointManager blocks missing-credential sync before standalone takeover, reads dynamic nodeCredential, and surfaces start stderr', {
  category: 'unit',
  reason: 'Prevents silent skip of remote runtime sync and premature standalone takeover when nodeCredential is unavailable, verifies dynamic nodeCredential callback resolution, and ensures remote start stderr is preserved on tunnel exit.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-remote-sync-guard-'))
  let mockControl: ReturnType<typeof createServer> | undefined
  try {
    const fakeHome = join(work, 'remote-home')
    const fakeBin = join(work, 'fake-bin')
    const managerDir = join(work, 'manager-data')
    const standaloneRoot = join(fakeHome, '.icode-teams')
    const prodCli = join(fakeHome, '.local', 'bin', 'icode-teams')
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'project-management', 'data'), { recursive: true })
    await mkdir(join(fakeHome, '.local', 'bin'), { recursive: true })
    await mkdir(fakeBin, { recursive: true })
    await mkdir(managerDir, { recursive: true })
    await writeFile(join(standaloneRoot, 'state', 'client.env'), 'ICODE_PROFILE=prod\n', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'product-release.json'), JSON.stringify({ release: { version: '1.1.48' } }), 'utf8')
    await writeFile(prodCli, '#!/bin/sh\necho standalone\n', 'utf8')
    await chmod(prodCli, 0o755)

    await writeFile(
      join(fakeBin, 'uname'),
      '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; elif [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi\n',
      'utf8',
    )
    await chmod(join(fakeBin, 'uname'), 0o755)

    const fakeSsh = join(fakeBin, 'fake-ssh')
    await writeFile(
      fakeSsh,
      [
        '#!/bin/sh',
        'CMD=""',
        'for ARG in "$@"; do CMD="$ARG"; done',
        `HOME=${JSON.stringify(fakeHome)} PATH=${JSON.stringify(`${fakeBin}:${process.env.PATH ?? ''}`)} exec /bin/sh -c "$CMD"`,
      ].join('\n') + '\n',
      'utf8',
    )
    await chmod(fakeSsh, 0o755)

    const seenAuthHeaders: string[] = []
    mockControl = createServer((req, res) => {
      if (req.url?.startsWith('/api/node/remote-runtime-manifest')) {
        seenAuthHeaders.push(String(req.headers.authorization ?? ''))
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('simulated control manifest rejection')
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => mockControl!.listen(0, '127.0.0.1', () => resolve()))
    const controlPort = (mockControl.address() as AddressInfo).port
    const controlBaseUrl = `http://127.0.0.1:${controlPort}`

    let dynamicNodeCredential: string | undefined
    const manager = createRemoteEndpointManager({
      dataDir: managerDir,
      profile: 'prod',
      desiredVersion: () => '1.1.48',
      controlBaseUrl,
      nodeCredential: () => dynamicNodeCredential,
      excludedMigrationPlugins: ['account-access', 'auth-management'],
      sshTransportOptions: { sshBinary: fakeSsh },
    })

    try {
      await manager.create({
        id: 'ep-sync-guard',
        name: 'Sync Guard Host',
        kind: 'container',
        color: 'teal',
        ssh: { host: 'fake-linux.local', user: 'root' },
      })

      await assert.rejects(
        () => manager.connect('ep-sync-guard', { takeoverStandalone: true }),
        (error: unknown) => {
          assert.ok(error instanceof RemoteEndpointManagerError)
          assert.equal(error.code, 'SYNC_NOT_CONFIGURED')
          assert.equal(error.status, 503)
          assert.match(error.message, /nodeCredential/)
          return true
        },
      )
      assert.equal((await stat(standaloneRoot)).isDirectory(), true, 'standalone root must not be taken over when sync credentials are missing')
      assert.equal((await stat(prodCli)).isFile(), true, 'standalone CLI must not be removed when sync credentials are missing')
      const [statusAfterMissingCred] = await manager.list()
      assert.equal(statusAfterMissingCred?.state, 'error')
      assert.match(statusAfterMissingCred?.lastError ?? '', /nodeCredential/)

      dynamicNodeCredential = 'bound-dynamic-node-cred'
      await assert.rejects(
        () => manager.connect('ep-sync-guard', { takeoverStandalone: true }),
        /simulated control manifest rejection/,
      )
      assert.deepEqual(seenAuthHeaders, ['Bearer bound-dynamic-node-cred'])
      assert.equal((await stat(standaloneRoot)).isDirectory(), true, 'standalone root must still remain intact when manifest fetch fails')

      await rm(standaloneRoot, { recursive: true, force: true })
      await rm(prodCli, { force: true })
      const endpointDir = join(fakeHome, '.icode-teams-remote', 'endpoints', 'ep-sync-guard')
      await mkdir(endpointDir, { recursive: true })
      await writeFile(join(endpointDir, 'current-version'), '1.1.48\n', 'utf8')

      await assert.rejects(
        () => manager.connect('ep-sync-guard'),
        (error: unknown) => {
          assert.ok(error instanceof RemoteEndpointManagerError)
          assert.equal(error.code, 'REMOTE_TUNNEL_FAILED')
          assert.equal(error.status, 502)
          assert.match(error.message, /underlying transport ended|SSH process exited unexpectedly|SSH stdin/)
          assert.match(error.message, /REMOTE_RUNTIME_NOT_INSTALLED/)
          return true
        },
      )
      const [statusAfterStartFail] = await manager.list()
      assert.equal(statusAfterStartFail?.state, 'error')
      assert.match(statusAfterStartFail?.lastError ?? '', /REMOTE_RUNTIME_NOT_INSTALLED/)

      const verDir = join(fakeHome, '.icode-teams-remote', 'releases', 'versions', '1.1.48')
      await mkdir(join(verDir, 'runtime', 'bin'), { recursive: true })
      await mkdir(join(verDir, 'components', 'client-core', 'core'), { recursive: true })
      const fakeNode = join(verDir, 'runtime', 'bin', 'node')
      await writeFile(
        fakeNode,
        [
          '#!/bin/sh',
          'echo "file:///remote/core/index.js:265" >&2',
          `printf '%s\\n' "${'x'.repeat(800)}" >&2`,
          'echo "Error: simulated remote core startup failure" >&2',
          'exit 1',
        ].join('\n') + '\n',
        'utf8',
      )
      await chmod(fakeNode, 0o755)
      await writeFile(join(verDir, 'components', 'client-core', 'core', 'index.js'), '// stub\n', 'utf8')

      await assert.rejects(
        () => manager.connect('ep-sync-guard'),
        (error: unknown) => {
          assert.ok(error instanceof RemoteEndpointManagerError)
          assert.equal(error.code, 'REMOTE_TUNNEL_FAILED')
          assert.equal(error.status, 502)
          assert.match(error.message, /simulated remote core startup failure/)
          return true
        },
      )

      await writeFile(
        fakeNode,
        [
          '#!/bin/sh',
          'trap \'echo "REMOTE_STDERR_AFTER_STDOUT_CLOSE" >&2; exit 1\' TERM',
          'exec 1>&-',
          'sleep 0.05 >/dev/null 2>/dev/null',
          'echo "REMOTE_STDERR_AFTER_STDOUT_CLOSE" >&2',
          'exit 1',
        ].join('\n') + '\n',
        'utf8',
      )
      await chmod(fakeNode, 0o755)

      await assert.rejects(
        () => manager.connect('ep-sync-guard'),
        (error: unknown) => {
          assert.ok(error instanceof RemoteEndpointManagerError)
          assert.equal(error.code, 'REMOTE_TUNNEL_FAILED')
          assert.equal(error.status, 502)
          assert.match(error.message, /REMOTE_STDERR_AFTER_STDOUT_CLOSE/)
          return true
        },
      )
    } finally {
      await manager.close()
    }
  } finally {
    if (mockControl) {
      await new Promise<void>((resolve) => mockControl!.close(() => resolve()))
    }
    await rm(work, { recursive: true, force: true })
  }
})

caseTest('remote bootstrap probe migrates legacy ~/.cache/icode-teams-remote state once without touching sibling endpoints', {
  category: 'unit',
  reason: 'Verifies one-time atomic migration from legacy ~/.cache/icode-teams-remote to ~/.icode-teams-remote stops old legacy core PID, preserves plugin data and remote-instance-id.json, reuses sha256 artifacts, keeps sibling endpoints intact, and never overwrites an already-initialized new dataDir.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-remote-legacy-mig-'))
  let sleeper: ReturnType<typeof spawn> | undefined
  try {
    const fakeHome = join(work, 'home')
    const fakeBin = join(work, 'fake-bin')
    await mkdir(fakeHome, { recursive: true })
    await mkdir(fakeBin, { recursive: true })
    const fakeUname = join(fakeBin, 'uname')
    await writeFile(
      fakeUname,
      '#!/bin/sh\nif [ "${1:-}" = "-s" ]; then echo Linux; elif [ "${1:-}" = "-m" ]; then echo x86_64; else echo "Linux x86_64"; fi\n',
      'utf8',
    )
    await chmod(fakeUname, 0o755)

    const legacyRoot = join(fakeHome, '.cache', 'icode-teams-remote')
    const legacyReleases = join(legacyRoot, 'releases')
    const legacyVersions = join(legacyReleases, 'versions', '1.1.48')
    const legacyEp = join(legacyRoot, 'endpoints', 'ep-mig')
    const legacyData = join(legacyEp, 'data')
    const legacySiblingData = join(legacyRoot, 'endpoints', 'ep-other', 'data')
    await mkdir(legacyVersions, { recursive: true })
    await mkdir(join(legacyData, 'plugins', 'project-management', 'data'), { recursive: true })
    await mkdir(legacySiblingData, { recursive: true })

    const sha = 'a'.repeat(64)
    await writeFile(join(legacyReleases, sha), 'cached-release-bytes', 'utf8')
    await writeFile(join(legacyVersions, 'marker.txt'), 'still-used-by-sibling', 'utf8')
    await writeFile(
      join(legacyData, 'remote-instance-id.json'),
      JSON.stringify({ remoteInstanceId: '11111111-2222-4333-8444-555555555555' }) + '\n',
      'utf8',
    )
    await writeFile(
      join(legacyData, 'plugins', 'project-management', 'data', 'bindings.json'),
      JSON.stringify({ project: 'demo' }),
      'utf8',
    )
    await writeFile(join(legacyEp, 'current-version'), '1.1.48\n', 'utf8')
    await writeFile(join(legacyEp, 'connection.token'), 'old-token', 'utf8')
    await writeFile(join(legacySiblingData, 'keep.txt'), 'sibling-data', 'utf8')

    sleeper = spawn('/bin/sh', ['-c', 'sleep 30'], { stdio: 'ignore' })
    assert.ok(sleeper.pid && sleeper.pid > 0)
    await writeFile(join(legacyEp, 'core.pid'), `${sleeper.pid}\n`, 'utf8')

    const env = { ...process.env, HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` }
    const probeScript = buildRemoteBootstrapProbeScript({ endpointId: 'ep-mig', profile: 'prod' })
    const out = await execFileAsync('/bin/sh', ['-c', probeScript], { env })
    const parsed = parseRemoteProbeOutput(out.stdout)

    assert.match(parsed.endpointDir, /\.icode-teams-remote\/endpoints\/ep-mig$/)
    assert.equal(parsed.currentVersion, undefined, 'current-version must stay unset so install refreshes versions/ and CLI wrapper')
    assert.deepEqual(parsed.cachedSha256s, [sha], 'legacy sha256 artifacts must be migrated and immediately reusable')

    const migratedId = JSON.parse(await readFile(join(parsed.dataDir, 'remote-instance-id.json'), 'utf8')) as { remoteInstanceId: string }
    assert.equal(migratedId.remoteInstanceId, '11111111-2222-4333-8444-555555555555')
    const migratedBindings = JSON.parse(
      await readFile(join(parsed.dataDir, 'plugins', 'project-management', 'data', 'bindings.json'), 'utf8'),
    ) as { project: string }
    assert.equal(migratedBindings.project, 'demo')

    assert.throws(() => process.kill(sleeper!.pid!, 0))
    sleeper = undefined

    assert.equal(await readFile(join(legacySiblingData, 'keep.txt'), 'utf8'), 'sibling-data')
    assert.equal(await readFile(join(legacyVersions, 'marker.txt'), 'utf8'), 'still-used-by-sibling')

    await mkdir(legacyData, { recursive: true })
    await writeFile(
      join(legacyData, 'remote-instance-id.json'),
      JSON.stringify({ remoteInstanceId: '99999999-9999-4999-8999-999999999999' }) + '\n',
      'utf8',
    )
    await execFileAsync('/bin/sh', ['-c', probeScript], { env })
    const preservedId = JSON.parse(await readFile(join(parsed.dataDir, 'remote-instance-id.json'), 'utf8')) as { remoteInstanceId: string }
    assert.equal(preservedId.remoteInstanceId, '11111111-2222-4333-8444-555555555555')
  } finally {
    if (sleeper?.pid) {
      try { process.kill(sleeper.pid, 'SIGKILL') } catch { }
    }
    await rm(work, { recursive: true, force: true })
  }
})

caseTest('remote Core discovers portable plugins and excludes cached plugins for another architecture', {
  category: 'unit', reason: 'The cached component directory can outlive the remote installation plan that selected it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-remote-platform-'))
  const dataDir = join(root, 'data'), componentsDir = join(root, 'components')
  const [client, server] = createDuplexPair()
  const mux = createStreamMux(client, { role: 'client', keepaliveIntervalMs: 0 })
  let bridge: Awaited<ReturnType<typeof startRemoteBridge>> | undefined
  try {
    const other = process.arch === 'x64' ? 'linux-arm64' : 'linux-x64'
    for (const [id, restriction] of [['portable', {}], ['restricted', { platforms: [other] }]] as const) {
      const directory = join(componentsDir, id)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'manifest.json'), JSON.stringify({
        id, version: '1.0.0', hostApi: '4', business: 'business.js', contract: 'contract.js',
        clientInstall: { default: true, capabilities: [], ...restriction },
      }))
      await writeFile(join(directory, 'business.js'), `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:()=>({})})`)
      await writeFile(join(directory, 'contract.js'), 'export const contract={}')
    }
    bridge = await startRemoteBridge({
      endpointId: 'ep-platform', dataDir, socketPath: join(root, 'core.sock'), credential: 'tok-platform',
      transport: server, env: { ...process.env, ICODE_REMOTE_COMPONENTS_DIR: componentsDir }, integrityCheckIntervalMs: 0,
    })
    const inventory = JSON.parse(await readFile(join(dataDir, 'native-inventory.json'), 'utf8'))
    assert.deepEqual(inventory.map((entry: { current: { manifest: { id: string } } }) => entry.current.manifest.id), ['portable'])
  } finally {
    await mux.close('done')
    await bridge?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('remote headless runtime integrity check reports missing files on /health and closes bridge mux on external deletion', {
  category: 'unit',
  reason: 'Regression for silent fake-healthy remote core when the remote deployment directory is deleted externally: /health returns HTTP 503 remote-runtime-missing and remote-bridge closes mux so desktop reflects disconnect.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-rhc-integrity-'))
  let bridge1: Awaited<ReturnType<typeof startRemoteBridge>> | undefined
  let bridge2: Awaited<ReturnType<typeof startRemoteBridge>> | undefined
  let clientMux1: ReturnType<typeof createStreamMux> | undefined
  let clientMux2: ReturnType<typeof createStreamMux> | undefined
  try {
    const endpointDir = join(work, 'ep-1')
    const dataDir = join(endpointDir, 'data')
    const socketPath = join(endpointDir, 'core.sock')
    const componentsDir = join(work, 'components')
    await mkdir(dataDir, { recursive: true })
    await mkdir(componentsDir, { recursive: true })

    const [clientStream1, serverStream1] = createDuplexPair()
    clientMux1 = createStreamMux(clientStream1, { role: 'client', keepaliveIntervalMs: 0 })
    bridge1 = await startRemoteBridge({
      endpointId: 'ep-integrity-1',
      dataDir,
      socketPath,
      credential: 'tok-integrity',
      transport: serverStream1,
      env: { ...process.env, ICODE_REMOTE_COMPONENTS_DIR: componentsDir },
      integrityCheckIntervalMs: 0,
    })

    const initialIntegrity = await checkRemoteRuntimeIntegrity({
      dataDir,
      socketPath,
      socketBound: true,
      componentsDir,
    })
    assert.equal(initialIntegrity.ok, true)

    const requestHealth = (mux: ReturnType<typeof createStreamMux>) => new Promise<{ status: number; body: Record<string, unknown> }>((resolveReq, rejectReq) => {
      const stream = mux.openStream('forward-http', 'interactive')
      const req = httpRequest(
        {
          host: 'remote-core.local',
          method: 'GET',
          path: '/health',
          headers: { accept: 'application/json', connection: 'close' },
          createConnection: () => stream as unknown as import('node:net').Socket,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.once('end', () => {
            try {
              resolveReq({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> })
            } catch (error) {
              rejectReq(error)
            }
          })
          res.once('error', rejectReq)
        },
      )
      req.once('error', rejectReq)
      req.end()
    })

    const healthyResp = await requestHealth(clientMux1)
    assert.equal(healthyResp.status, 200)
    assert.equal(healthyResp.body.status, 'healthy')

    await rm(join(dataDir, 'remote-instance-id.json'), { force: true })
    await rm(componentsDir, { recursive: true, force: true })

    const brokenIntegrity = await checkRemoteRuntimeIntegrity({
      dataDir,
      socketPath,
      socketBound: true,
      componentsDir,
    })
    assert.equal(brokenIntegrity.ok, false)
    assert.ok(brokenIntegrity.missing.some((entry) => entry.startsWith('remoteInstanceId:')))
    assert.ok(brokenIntegrity.missing.some((entry) => entry.startsWith('componentsDir:')))

    const unhealthyResp = await requestHealth(clientMux1)
    assert.equal(unhealthyResp.status, 503)
    assert.equal(unhealthyResp.body.status, 'unhealthy')
    assert.equal(unhealthyResp.body.reason, 'remote-runtime-missing')
    assert.ok(Array.isArray(unhealthyResp.body.missing) && unhealthyResp.body.missing.length >= 2)

    await clientMux1.close('done')
    await bridge1.close()
    clientMux1 = undefined
    bridge1 = undefined

    const endpointDir2 = join(work, 'ep-2')
    const dataDir2 = join(endpointDir2, 'data')
    const socketPath2 = join(endpointDir2, 'core.sock')
    const componentsDir2 = join(work, 'components-2')
    await mkdir(dataDir2, { recursive: true })
    await mkdir(componentsDir2, { recursive: true })

    const [clientStream2, serverStream2] = createDuplexPair()
    clientMux2 = createStreamMux(clientStream2, { role: 'client', keepaliveIntervalMs: 0 })
    bridge2 = await startRemoteBridge({
      endpointId: 'ep-integrity-2',
      dataDir: dataDir2,
      socketPath: socketPath2,
      credential: 'tok-integrity-2',
      transport: serverStream2,
      env: { ...process.env, ICODE_REMOTE_COMPONENTS_DIR: componentsDir2 },
      integrityCheckIntervalMs: 40,
    })

    const goAwayReceived = new Promise<string>((resolveGoAway, rejectGoAway) => {
      const timer = setTimeout(() => rejectGoAway(new Error('timed out waiting for GOAWAY after directory deletion')), 3_000)
      clientMux2!.once('goaway', (event) => {
        clearTimeout(timer)
        resolveGoAway(event.reason)
      })
    })
    const serverMuxClosed = new Promise<void>((resolveClosed, rejectClosed) => {
      const timer = setTimeout(() => rejectClosed(new Error('timed out waiting for bridge mux to close after directory deletion')), 3_000)
      bridge2!.mux.once('close', () => {
        clearTimeout(timer)
        resolveClosed()
      })
    })
    await rm(join(dataDir2, 'remote-instance-id.json'), { force: true })
    const [goAwayReason] = await Promise.all([goAwayReceived, serverMuxClosed])
    assert.match(goAwayReason, /remote runtime files missing:.*remoteInstanceId:ENOENT/)
  } finally {
    await clientMux1?.close('cleanup').catch(() => {})
    await bridge1?.close().catch(() => {})
    await clientMux2?.close('cleanup').catch(() => {})
    await bridge2?.close().catch(() => {})
    await rm(work, { recursive: true, force: true })
  }
})

caseTest('remote bootstrap exports CLI launcher path and delegation router allows direct content plan actions', {
  category: 'unit',
  reason: 'Verifies buildRemoteStartCoreScript exports ICODE_REMOTE_CLI_PATH / ICODE_REMOTE_ENDPOINT_DIR and DelegationRouter validates content-upload-plan / content-download-plan payloads.',
}, async () => {
  const script = buildRemoteStartCoreScript({
    endpointId: 'dev-box-1',
    productVersion: '0.2.0',
    mode: 'stdio-bridge',
    connectionToken: 'tok-test',
  })
  assert.match(script, /export ICODE_REMOTE_CLI_PATH="\$HOME\/\.local\/bin\/"'icode-teams'/)
  assert.match(script, /export ICODE_REMOTE_ENDPOINT_DIR="\$ENDPOINT_DIR"/)

  const seen: Array<Record<string, unknown>> = []
  const [desktopTransport, remoteTransport] = createDuplexPair()
  const desktopMux = createStreamMux(desktopTransport, { role: 'client', keepaliveIntervalMs: 0 })
  const remoteMux = createStreamMux(remoteTransport, { role: 'server', keepaliveIntervalMs: 0 })
  const router = createDelegationRouter({
    endpointId: 'dev-box-1',
    isAuthResolveEnvAllowed: () => false,
    callAccount: async (input) => {
      seen.push(input)
      return { status: 200, text: JSON.stringify({ mode: 'direct' }) }
    },
    callAuth: async () => ({}),
  })
  const detach = router.attachToMux(desktopMux)
  try {
    const post = (body: unknown) => httpRequestOverMux(remoteMux, {
      kind: 'reverse-delegation',
      path: DELEGATION_ROUTES.account,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const okUp = await post({
      action: 'content-upload-plan',
      delegatedCaller: 'team-collaboration',
      componentId: 'team-collaboration-server',
      expectedIdentity: { contractVersion: 1, subject: 'u1', serviceBindingId: 'sha256:abc' },
      reference: { kind: 'task-material', materialId: 'm1', version: 1 },
      contentMd5Base64: '1B2M2Y8AsgTpgAmY7PhCfg==',
    })
    assert.equal(okUp.status, 200)
    const okDown = await post({
      action: 'content-download-plan',
      delegatedCaller: 'team-collaboration',
      componentId: 'team-collaboration-server',
      expectedIdentity: { contractVersion: 1, subject: 'u1', serviceBindingId: 'sha256:abc' },
      reference: { kind: 'task-material', materialId: 'm1', version: 1 },
    })
    assert.equal(okDown.status, 200)
    assert.equal(seen.length, 2)
    const badMissingCaller = await post({
      action: 'content-download-plan',
      componentId: 'team-collaboration-server',
      expectedIdentity: { contractVersion: 1, subject: 'u1', serviceBindingId: 'sha256:abc' },
      reference: { kind: 'task-material', materialId: 'm1', version: 1 },
    })
    assert.equal(badMissingCaller.status, 400)
    const badMissingRef = await post({
      action: 'content-upload-plan',
      delegatedCaller: 'team-collaboration',
      componentId: 'team-collaboration-server',
      expectedIdentity: { contractVersion: 1, subject: 'u1', serviceBindingId: 'sha256:abc' },
    })
    assert.equal(badMissingRef.status, 400)
    const badUploadMd5 = await post({
      action: 'content-upload-plan',
      delegatedCaller: 'team-collaboration',
      componentId: 'team-collaboration-server',
      expectedIdentity: { contractVersion: 1, subject: 'u1', serviceBindingId: 'sha256:abc' },
      reference: { kind: 'task-material', materialId: 'm1', version: 1 },
      contentMd5Base64: '',
    })
    assert.equal(badUploadMd5.status, 400)
    const badDownloadMd5 = await post({
      action: 'content-download-plan',
      delegatedCaller: 'team-collaboration',
      componentId: 'team-collaboration-server',
      expectedIdentity: { contractVersion: 1, subject: 'u1', serviceBindingId: 'sha256:abc' },
      reference: { kind: 'task-material', materialId: 'm1', version: 1 },
      contentMd5Base64: '1B2M2Y8AsgTpgAmY7PhCfg==',
    })
    assert.equal(badDownloadMd5.status, 400)
  } finally {
    detach()
    await router.close()
    await remoteMux.close('done')
    await desktopMux.close('done')
  }
})

caseTest('remote bootstrap standalone exclusion honors arbitrary manifest-derived plugin IDs and takeover fails closed without exclusion policy', {
  category: 'unit',
  reason: 'Verifies bootstrap.ts has zero hardcoded credential plugin IDs and RemoteEndpointManager rejects standalone takeover when excluded plugins cannot be resolved.',
}, async () => {
  const work = await mkdtemp(join(tmpdir(), 'icode-remote-synth-excl-'))
  try {
    const fakeHome = join(work, 'home')
    const fakeBin = join(work, 'fake-bin')
    await mkdir(fakeHome, { recursive: true })
    await mkdir(fakeBin, { recursive: true })
    const fakeUname = join(fakeBin, 'uname')
    await writeFile(fakeUname, '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; elif [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi\n', 'utf8')
    await chmod(fakeUname, 0o755)
    const testEnv = { ...process.env, HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` }

    const standaloneRoot = join(fakeHome, '.icode-teams')
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'synth-id-provider', 'data'), { recursive: true })
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'synth-auth-provider', 'data'), { recursive: true })
    await mkdir(join(standaloneRoot, 'state', 'plugins', 'synth-domain-plugin', 'data'), { recursive: true })
    await writeFile(join(standaloneRoot, 'state', 'client.env'), 'ICODE_PROFILE=prod\n', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'synth-id-provider', 'data', 'token.json'), '{"secret":"no-copy"}', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'synth-auth-provider', 'data', 'auth.json'), '{"secret":"no-copy"}', 'utf8')
    await writeFile(join(standaloneRoot, 'state', 'plugins', 'synth-domain-plugin', 'data', 'state.json'), '{"ok":true}', 'utf8')

    const syntheticExcluded = ['synth-id-provider', 'synth-auth-provider'] as const
    const probeScript = buildRemoteBootstrapProbeScript({ endpointId: 'ep-synth-excl', profile: 'prod', excludedPlugins: syntheticExcluded })
    const probeOut = await execFileAsync('/bin/sh', ['-c', probeScript], { env: testEnv })
    const probe = parseRemoteProbeOutput(probeOut.stdout, { excludedPlugins: syntheticExcluded })
    assert.deepEqual(probe.standalone?.migratablePlugins, ['synth-domain-plugin'])

    assert.throws(
      () => buildRemoteTakeoverStandaloneScript({ endpointId: 'ep-synth-excl', profile: 'prod', standaloneRoot, excludedPlugins: ['bad;id'] }),
      /invalid excluded migration plugin id/,
    )
    assert.throws(
      () => buildRemoteTakeoverStandaloneScript({ endpointId: 'ep-synth-excl', profile: 'prod', standaloneRoot, excludedPlugins: [] }),
      /at least one excluded credential plugin/,
    )

    const manager = createRemoteEndpointManager({
      dataDir: join(work, 'manager-data'),
      profile: 'prod',
    })
    const emptyHookManager = createRemoteEndpointManager({
      dataDir: join(work, 'manager-empty-hook-data'),
      profile: 'prod',
      delegation: {
        callAccount: async () => ({}),
        callAuth: async () => ({}),
        resolveExcludedMigrationPlugins: async () => [],
      },
    })
    try {
      await manager.create({
        id: 'ep-no-policy',
        name: 'No Policy Box',
        kind: 'linux-host',
        color: 'slate',
        ssh: { host: 'fake-linux.local', user: 'dev' },
      })
      await assert.rejects(
        () => manager.connect('ep-no-policy', { takeoverStandalone: true }),
        (error: unknown) => (error as { code?: string }).code === 'MIGRATION_POLICY_UNAVAILABLE',
      )
      await emptyHookManager.create({
        id: 'ep-empty-policy',
        name: 'Empty Policy Box',
        kind: 'linux-host',
        color: 'slate',
        ssh: { host: 'fake-linux.local', user: 'dev' },
      })
      await assert.rejects(
        () => emptyHookManager.connect('ep-empty-policy', { takeoverStandalone: true }),
        (error: unknown) => (error as { code?: string }).code === 'MIGRATION_POLICY_UNAVAILABLE',
      )
    } finally {
      await manager.close()
      await emptyHookManager.close()
    }

    const takeoverScript = buildRemoteTakeoverStandaloneScript({
      endpointId: 'ep-synth-excl',
      profile: 'prod',
      standaloneRoot: probe.standalone!.root,
      excludedPlugins: syntheticExcluded,
    })
    const takeoverOut = await execFileAsync('/bin/sh', ['-c', takeoverScript], { env: testEnv })
    const takeover = parseRemoteTakeoverOutput(takeoverOut.stdout, { excludedPlugins: syntheticExcluded })
    assert.deepEqual(takeover.migratedPlugins, ['synth-domain-plugin'])
    await assert.rejects(() => stat(join(probe.dataDir, 'plugins', 'synth-id-provider')))
    await assert.rejects(() => stat(join(probe.dataDir, 'plugins', 'synth-auth-provider')))
    assert.equal(await readFile(join(probe.dataDir, 'plugins', 'synth-domain-plugin', 'data', 'state.json'), 'utf8'), '{"ok":true}')
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})
