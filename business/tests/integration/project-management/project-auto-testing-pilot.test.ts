// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { build } from 'esbuild'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { measureFrameInterval } from '../../../../engineering/testing/browser.js'
import {
  ContractSchemaError,
  createContractCheckedCallHandler,
  createPluginCliHarness,
} from '../../../../engineering/testing/plugin-cli-harness.js'
import {
  openTriageTestPage,
  readTriageSummary,
  summarizeTriageDirectory,
} from '../../../../engineering/testing/triage-evidence.js'
import {
  assertVisualMatrix,
  auditPageVisuals,
} from '../../../../engineering/testing/ui-visual-audit.js'
import type { ProjectClientCommand } from '../../../foundation/project-management/src/contract.js'
import {
  projectCliContributions,
  projectCliError,
  projectCliInput,
  projectCliResult,
} from '../../../foundation/project-management/src/client/cli.js'
import { layoutIdentity } from './project-layout.fixture.js'

interface StoredProject {
  projectId: string
  teamId: string
  name: string
  description: string
  businessOwnerId: string
  visibility: 'team' | 'public'
  revision: number
  updatedAt: string
  repositories: Array<{ repositoryId: string; identity: string; remoteUrl: string }>
  resources: Array<Record<string, unknown>>
}

function createProjectPilotStore() {
  const projects = new Map<string, StoredProject>()
  const bindings = new Map<string, { bindingId: string; revision: number; root: string }>()
  const uiCalls: string[] = []

  const toRead = (project: StoredProject) => ({
    contractVersion: 1,
    subject: layoutIdentity.subject,
    project: structuredClone(project),
    permissions: { read: true, write: true },
  })

  const dispatchCommand = (cmd: ProjectClientCommand): unknown => {
    switch (cmd.action) {
      case 'project.authority':
        return { contractVersion: 1, subject: layoutIdentity.subject }
      case 'project.list': {
        const list = [...projects.values()]
          .filter(item => !cmd.teamId || item.teamId === cmd.teamId)
          .map(toRead)
        return { contractVersion: 1, projects: list }
      }
      case 'project.get': {
        const found = projects.get(cmd.projectId)
        if (!found) throw Object.assign(new Error(`Project not found: ${cmd.projectId}`), { status: 404 })
        return toRead(found)
      }
      case 'project.create': {
        if (projects.has(cmd.projectId)) {
          throw Object.assign(new Error(`Project already exists: ${cmd.projectId}`), { status: 409 })
        }
        const def = cmd.definition as {
          name: string
          description: string
          businessOwnerId: string
          visibility: 'team' | 'public'
          repositories: Array<{ repositoryId: string; identity: string; remoteUrl: string }>
          resources: Array<Record<string, unknown>>
        }
        const created: StoredProject = {
          projectId: cmd.projectId,
          teamId: cmd.teamId,
          name: def.name,
          description: def.description,
          businessOwnerId: def.businessOwnerId,
          visibility: def.visibility,
          revision: 1,
          updatedAt: '2026-11-22T08:30:00.000Z',
          repositories: structuredClone(def.repositories),
          resources: structuredClone(def.resources),
        }
        projects.set(created.projectId, created)
        return toRead(created)
      }
      case 'project.update': {
        const current = projects.get(cmd.projectId)
        if (!current) throw Object.assign(new Error(`Project not found: ${cmd.projectId}`), { status: 404 })
        if (current.revision !== cmd.expectedRevision) {
          throw Object.assign(new Error(`Revision conflict: expected ${cmd.expectedRevision}, actual ${current.revision}`), { status: 409 })
        }
        const def = cmd.definition as {
          name: string
          description: string
          businessOwnerId: string
          visibility: 'team' | 'public'
          repositories: Array<{ repositoryId: string; identity: string; remoteUrl: string }>
          resources: Array<Record<string, unknown>>
        }
        const updated: StoredProject = {
          ...current,
          name: def.name,
          description: def.description,
          businessOwnerId: def.businessOwnerId,
          visibility: def.visibility,
          revision: current.revision + 1,
          updatedAt: '2026-11-22T08:35:00.000Z',
          repositories: structuredClone(def.repositories),
          resources: structuredClone(def.resources),
        }
        projects.set(updated.projectId, updated)
        return toRead(updated)
      }
      case 'binding.list': {
        const entry = bindings.get(cmd.projectId)
        return {
          contractVersion: 1,
          bindings: entry ? [{ projectId: cmd.projectId, repositoryId: 'primary', ...entry }] : [],
          selection: entry ? { revision: entry.revision, bindingId: entry.bindingId } : { revision: 0, bindingId: null },
        }
      }
      case 'binding.set': {
        const next = { bindingId: cmd.bindingId, revision: cmd.expectedRevision + 1, root: cmd.root }
        bindings.set(cmd.projectId, next)
        return { projectId: cmd.projectId, ...next }
      }
      default:
        throw Object.assign(new Error(`Unsupported pilot action: ${cmd.action}`), { status: 501 })
    }
  }

  const cli = createPluginCliHarness({
    componentId: 'project-management',
    componentVersion: '1.0.7',
    contributions: projectCliContributions,
    validateSchemas: true,
    execute: async request => {
      try {
        const mapped = projectCliInput({ action: request.action, values: request.values })
        return projectCliResult(dispatchCommand(mapped))
      } catch (error) {
        return projectCliError(error)
      }
    },
  })

  const uiReply = (input: Record<string, unknown>): unknown => {
    uiCalls.push(String(input.action))
    if (input.action === 'request-identity') return layoutIdentity
    if (input.action === 'members' || input.action === 'directory') {
      return [{ id: layoutIdentity.subject, username: '项目 Owner' }]
    }
    return dispatchCommand(input as unknown as ProjectClientCommand)
  }

  return { cli, uiReply, uiCalls, projects }
}

let cachedPilotBundle: Promise<string> | undefined
function getPilotLayoutBundle(): Promise<string> {
  if (!cachedPilotBundle) {
    cachedPilotBundle = build({
      stdin: {
        contents: 'import { mountProjectLayoutFixture } from "./business/tests/integration/project-management/project-layout.fixture.tsx"; mountProjectLayoutFixture(null);',
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      define: { 'process.env.NODE_ENV': '"test"' },
    }).then(result => result.outputFiles[0]!.text)
  }
  return cachedPilotBundle
}

async function startPilotUiServer(uiReply: (input: Record<string, unknown>) => unknown) {
  const bundleText = await getPilotLayoutBundle()
  const unexpected: string[] = []
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    if (url.pathname === '/fixture.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(bundleText)
      return
    }
    if (url.pathname.startsWith('/api/otlp/')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return
    }
    if (url.pathname.startsWith('/api/bundles/')) {
      let body = ''
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        try {
          const input = JSON.parse(body) as Record<string, unknown>
          const result = uiReply(input)
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }))
        } catch (error) {
          unexpected.push(String(error))
          response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) }))
        }
      })
      return
    }
    response
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script type="module" src="/fixture.js"></script></html>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return {
    origin,
    unexpected,
    async close() {
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
      server.closeAllConnections()
    },
  }
}

caseTest(
  'project-management pilot seeds via real dual-mode CLI, renders in UI with segmented timing, and verifies CLI/UI parity',
  {
    category: 'unit',
    reason: 'Pilot combines createPluginCliHarness (PR #806 dual-mode CLI), shared backing store, and real project-management UI in Chromium to verify CLI seeding, human/JSON/fields output, UI parity, and segmented CLI vs two-frame UI timing.',
    timeout: 60_000,
  },
  async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'pm-pilot-cli-ui-'))
    const store = createProjectPilotStore()
    const uiServer = await startPilotUiServer(store.uiReply)
    const handle = await openTriageTestPage({ contextOptions: { viewport: { width: 1440, height: 1000 } } })
    try {
      const defPath = join(workDir, 'project-def.json')
      const baseDefinition = {
        name: '自动化测试样板项目',
        description: '由新版双模 CLI 造数并交由真实 UI 渲染验证',
        businessOwnerId: layoutIdentity.subject,
        visibility: 'team' as const,
        repositories: [{
          repositoryId: 'primary',
          remoteUrl: 'https://github.com/example/pm-pilot.git',
          identity: 'github.com/example/pm-pilot',
        }],
        resources: [],
      }
      await writeFile(defPath, JSON.stringify(baseDefinition), 'utf8')

      const created = await store.cli.run<{ status: string; value: { project: StoredProject } }>([
        'projects', 'create',
        '--project', 'layout-project',
        '--team', 'layout-team',
        '--input-file', defPath,
        '--operation-id', 'pilot-create-1',
        '--json',
      ])
      assert.equal(created.exitCode, 0, created.stderr)
      assert.equal(created.parsed?.status, 'ok')
      assert.equal(created.parsed?.value.project.revision, 1)
      assert.ok(created.durationMs >= 0)
      assert.ok(created.commandLine.includes('projects create'))

      const humanList = await store.cli.run(['projects', 'list', '--team', 'layout-team'])
      assert.equal(humanList.exitCode, 0, humanList.stderr)
      assert.ok(humanList.stdout.includes('layout-project'))
      assert.ok(humanList.stdout.includes('自动化测试样板项目'))

      const projected = await store.cli.run<{ status: string; value: { projects: Array<Record<string, unknown>> } }>([
        'projects', 'list',
        '--fields', 'project.projectId,project.name',
        '--json',
      ])
      assert.equal(projected.exitCode, 0, projected.stderr)
      assert.equal(projected.parsed?.value.projects.length, 1)
      assert.equal(projected.parsed?.value.projects[0]?.['project.projectId'], 'layout-project')
      assert.equal(projected.parsed?.value.projects[0]?.['project.name'], '自动化测试样板项目')
      assert.equal(projected.parsed?.value.projects[0]?.['project.description'], undefined)

      const uiStart = performance.now()
      await handle.page.goto(`${uiServer.origin}/?view=list`)
      await handle.page.getByText('自动化测试样板项目', { exact: false }).first().waitFor({ timeout: 10_000 })
      const frameInterval = await measureFrameInterval(handle.page)
      assert.ok(frameInterval > 0)
      const uiTwoFrameReadyMs = performance.now() - uiStart
      assert.ok(uiTwoFrameReadyMs > 0)
      assert.ok(store.uiCalls.includes('project.list'))

      const updated = await store.cli.run<{ status: string; value: { project: StoredProject } }>([
        'projects', 'update',
        '--project', 'layout-project',
        '--expected-revision', '1',
        '--definition', JSON.stringify({ ...baseDefinition, name: '自动化测试样板项目-已更新' }),
        '--operation-id', 'pilot-update-1',
        '--json',
      ])
      assert.equal(updated.exitCode, 0, updated.stderr)
      assert.equal(updated.parsed?.value.project.revision, 2)

      await handle.page.goto(`${uiServer.origin}/?view=settings`)
      await handle.page.getByRole('heading', { name: '自动化测试样板项目-已更新', exact: true }).waitFor({ timeout: 10_000 })
      assert.deepEqual(uiServer.unexpected, [])
    } finally {
      await handle.close()
      await uiServer.close()
      await rm(workDir, { recursive: true, force: true })
    }
  },
)

caseTest(
  'project-management shared CLI schemas guard mock handlers against contract drift',
  {
    category: 'unit',
    reason: 'Verifies createContractCheckedCallHandler compiles all 14 project-management CLI schemas and rejects drifted mock inputs and outputs.',
    timeout: 30_000,
  },
  async () => {
    const checkedCall = createContractCheckedCallHandler(projectCliContributions, {
      'project.list': () => ({
        status: 'ok',
        value: { contractVersion: 1, projects: [] },
      }),
      'project.get': () => ({
        status: 'invalid-envelope-status',
      }),
    })

    assert.ok(checkedCall.validator.actions().length >= projectCliContributions.length)
    assert.equal(checkedCall.validator.hasAction('project.list'), true)
    assert.equal(checkedCall.validator.hasAction('project.create'), true)
    assert.equal(checkedCall.validator.hasAction('project.update'), true)
    assert.equal(checkedCall.validator.hasAction('binding.set'), true)
    const valid = await checkedCall('project.list', { team: 'team-alpha' }) as { status: string }
    assert.equal(valid.status, 'ok')

    await assert.rejects(
      () => checkedCall('project.list', { unexpectedField: true }),
      (error: unknown) => error instanceof ContractSchemaError && error.phase === 'input' && error.action === 'project.list',
    )

    await assert.rejects(
      () => checkedCall('project.get', { project: 'layout-project' }),
      (error: unknown) => error instanceof ContractSchemaError && error.phase === 'output' && error.action === 'project.get',
    )
  },
)

caseTest(
  'project-management real UI passes dual-theme wide/narrow visual and layout matrix audit',
  {
    category: 'unit',
    reason: 'Runs shared ui-visual-audit assertVisualMatrix across light/dark themes and desktop/narrow viewports on real project-management UI views.',
    timeout: 60_000,
  },
  async () => {
    const store = createProjectPilotStore()
    const seed = await store.cli.run([
      'projects', 'create',
      '--project', 'layout-project',
      '--team', 'layout-team',
      '--definition', JSON.stringify({
        name: '视觉门禁校验项目',
        description: '验证双主题与宽窄屏下的对比度与横向溢出',
        businessOwnerId: layoutIdentity.subject,
        visibility: 'team',
        repositories: [{
          repositoryId: 'primary',
          remoteUrl: 'https://github.com/example/visual-gate.git',
          identity: 'github.com/example/visual-gate',
        }],
        resources: [],
      }),
      '--operation-id', 'visual-seed-1',
      '--json',
    ])
    assert.equal(seed.exitCode, 0, seed.stderr)

    const uiServer = await startPilotUiServer(store.uiReply)
    const handle = await openTriageTestPage({ contextOptions: { viewport: { width: 1440, height: 1000 } } })
    try {
      await handle.page.goto(`${uiServer.origin}/?view=list`)
      await handle.page.getByText('视觉门禁校验项目', { exact: false }).first().waitFor({ timeout: 10_000 })

      const listMatrix = await assertVisualMatrix(handle.page, {
        themes: ['light', 'dark'],
        themeMode: 'data-theme',
        viewports: [
          { width: 1440, height: 1000, label: 'desktop' },
          { width: 640, height: 852, label: 'narrow' },
        ],
        layout: {
          checkHorizontalOverflow: true,
        },
        contrast: {
          selectors: [
            { selector: 'h1, h2, h3', label: 'heading' },
            { selector: '.ant-btn:not(.ant-btn-disabled):not([disabled])', label: 'button' },
            { selector: '.ant-tag', label: 'tag' },
            { selector: '.application-bar', label: 'app-bar' },
          ],
          checkPlaceholders: false,
          checkActiveFocus: false,
          requireSamples: true,
        },
      })
      assert.equal(listMatrix.ok, true)
      assert.equal(listMatrix.runs.length, 4)

      await handle.page.goto(`${uiServer.origin}/?view=settings`)
      await handle.page.getByRole('heading', { name: '视觉门禁校验项目', exact: true }).waitFor({ timeout: 10_000 })

      const settingsMatrix = await assertVisualMatrix(handle.page, {
        themes: ['light', 'dark'],
        themeMode: 'data-theme',
        viewports: [
          { width: 1440, height: 1000, label: 'desktop' },
          { width: 640, height: 852, label: 'narrow' },
        ],
        layout: {
          checkHorizontalOverflow: true,
        },
        contrast: {
          selectors: [
            { selector: 'h1, h2, h3', label: 'heading' },
            { selector: '.ant-btn:not(.ant-btn-disabled):not([disabled])', label: 'button' },
            { selector: '.application-bar', label: 'app-bar' },
          ],
          checkPlaceholders: false,
          checkActiveFocus: false,
          requireSamples: true,
        },
      }).catch(async error => {
        const first = (error as { violations?: Array<{ boundingBox?: { x: number; y: number; width: number; height: number }; message: string; measured?: number; threshold?: number; theme: string; viewport: { width: number; height: number } }> }).violations?.[0]
        if (first) {
          await handle.page.setViewportSize(first.viewport)
          await handle.page.evaluate(theme => { document.documentElement.dataset.theme = theme }, first.theme)
          await handle.triage.captureFailure({
            scenario: 'project-management settings visual matrix',
            error,
            expected: `contrast >= ${first.threshold ?? 4.5}:1`,
            actual: first.measured !== undefined ? `contrast ${first.measured.toFixed(2)}:1` : first.message,
            ...(first.boundingBox ? { highlight: { rect: first.boundingBox } } : {}),
            reproduction: { cliCommand: seed.commandLine, notes: 'Opened /?view=settings in Chromium after CLI seeding.' },
          })
        }
        throw error
      })
      assert.equal(settingsMatrix.ok, true)
      assert.equal(settingsMatrix.runs.length, 4)
    } finally {
      await handle.close()
      await uiServer.close()
    }
  },
)

caseTest(
  'project-management visual failure produces unified highlighted screenshot, keyframes, CLI repro, OTLP link, and deduplicated triage report',
  {
    category: 'unit',
    reason: 'Connects ui-visual-audit violation boundingBox, plugin-cli-harness commandLine, and triage-evidence capture + deduplication on the real project-management UI.',
    timeout: 60_000,
  },
  async () => {
    const evidenceDir = await mkdtemp(join(tmpdir(), 'pm-pilot-triage-'))
    const store = createProjectPilotStore()
    const seed = await store.cli.run([
      'projects', 'create',
      '--project', 'layout-project',
      '--team', 'layout-team',
      '--definition', JSON.stringify({
        name: '分诊证据闭环项目',
        description: '验证红框截图、关键帧、CLI复现命令与根因去重',
        businessOwnerId: layoutIdentity.subject,
        visibility: 'team',
        repositories: [{
          repositoryId: 'primary',
          remoteUrl: 'https://github.com/example/triage-demo.git',
          identity: 'github.com/example/triage-demo',
        }],
        resources: [],
      }),
      '--operation-id', 'triage-seed-1',
      '--json',
    ])
    assert.equal(seed.exitCode, 0, seed.stderr)

    const uiServer = await startPilotUiServer(store.uiReply)
    const handle = await openTriageTestPage({
      outputDir: evidenceDir,
      contextOptions: { viewport: { width: 1280, height: 800 } },
    })
    try {
      await handle.page.goto(`${uiServer.origin}/?view=list`)
      await handle.page.getByText('分诊证据闭环项目', { exact: false }).first().waitFor({ timeout: 10_000 })
      await handle.triage.captureKeyframe('before')

      await handle.page.evaluate(() => {
        const badge = document.createElement('span')
        badge.setAttribute('data-pilot-regression', 'low-contrast-tag')
        badge.className = 'ant-tag'
        badge.textContent = '低对比度回归样例'
        badge.style.color = 'rgb(200, 200, 200)'
        badge.style.backgroundColor = 'rgb(245, 245, 245)'
        badge.style.padding = '4px 10px'
        badge.style.marginLeft = '12px'
        document.querySelector('.application-bar')?.append(badge)
      })
      await handle.triage.captureKeyframe('after-regression')

      const audit = await auditPageVisuals(handle.page, {
        theme: 'light',
        contrast: {
          selectors: [{ selector: '[data-pilot-regression="low-contrast-tag"]', label: 'pilot-badge', minContrast: 4.5 }],
          checkPlaceholders: false,
          checkActiveFocus: false,
          requireSamples: true,
        },
        layout: { checkHorizontalOverflow: false },
      })
      assert.equal(audit.ok, false)
      const violation = audit.violations[0]!
      assert.equal(violation.type, 'contrast')
      assert.ok(violation.boundingBox)

      const sharedError = new Error(violation.message)
      const captured = await handle.triage.captureFailure({
        scenario: 'project-management visual contrast regression',
        error: sharedError,
        expected: 'contrast >= 4.5:1',
        actual: `contrast ${violation.measured?.toFixed(2)}:1`,
        highlight: {
          rect: violation.boundingBox!,
          label: `contrast ${violation.measured?.toFixed(2)}:1 (< 4.5:1)`,
        },
        reproduction: {
          cliCommand: seed.commandLine,
          notes: 'Seeded via dual-mode CLI, then audited in Chromium.',
        },
        telemetry: {
          traceIds: ['0123456789abcdef0123456789abcdef'],
          operationIds: ['triage-seed-1'],
          records: [{
            kind: 'span',
            name: 'projects.project.create',
            componentId: 'project-management',
            version: '1.0.7',
            nodeId: 'local-pilot',
            traceId: '0123456789abcdef0123456789abcdef',
            spanId: '0123456789abcdef',
            operationId: 'triage-seed-1',
            startedAt: '2026-11-22T08:30:00.000Z',
            endedAt: '2026-11-22T08:30:00.050Z',
            status: 'ok',
          }],
        },
      })
      assert.ok(captured)
      const summary = await readTriageSummary(captured!.summaryPath)
      assert.equal(summary.reproduction?.cliCommand, seed.commandLine)
      assert.ok(summary.browser?.screenshots.fullPage)
      assert.ok(summary.browser?.screenshots.highlighted)
      assert.equal(summary.browser?.screenshots.keyframes.length, 2)
      assert.ok(summary.telemetry?.evidencePath)
      assert.ok((await stat(summary.browser!.screenshots.highlighted!)).size > 1000)

      await handle.triage.captureFailure({
        scenario: 'project-management visual contrast regression (narrow)',
        error: sharedError,
        reproduction: { cliCommand: seed.commandLine },
      })

      const report = await summarizeTriageDirectory(evidenceDir)
      assert.equal(report.totalFailures, 2)
      assert.equal(report.groups.length, 1)
      assert.equal(report.groups[0]?.count, 2)
      assert.equal(report.invalidFiles.length, 0)
      assert.ok((await readFile(captured!.summaryPath, 'utf8')).includes('triage-seed-1'))
    } finally {
      await handle.close()
      await uiServer.close()
      await rm(evidenceDir, { recursive: true, force: true })
    }
  },
)
