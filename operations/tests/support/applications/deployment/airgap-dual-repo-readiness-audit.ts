// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { load as parseYaml } from 'js-yaml'
import { checkedArtifactDownloadUrl } from '../../../../../engineering/release/src/artifact-archive.js'
import { exportOfflineReleaseBundle, importOfflineReleaseBundle } from '../../../../../engineering/release/src/offline-release-bundle.js'
import { createPluginFeed } from '../../../../../engineering/release/src/plugin-feed.js'
import { isSkippedUpstreamPackage, syncMirrorRegistry } from '../../../../../engineering/release/src/registry-mirror-sync.js'
import {
  basicAuthHeader,
  buildSignedExtensionFeedArtifact,
  publishDirectPackageToVerdaccio,
  seedRealMainComponentAndCatalog,
  startRealEnterpriseVerdaccio,
  startRealOfflineVerdaccio,
  startSelfSignedTlsReverseProxy,
} from './real-registry-harness.js'

const execFileAsync = promisify(execFile)

export type AirgapAuditCheckId = 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'P7'

export interface AirgapAuditFlowRef {
  flowKey: string
  stepKey: string
}

export interface AirgapAuditCheckDefinition {
  id: AirgapAuditCheckId
  contract: string
  title: string
  summary: string
  domainKey: string
  relatedDomainKeys: readonly string[]
  flowRefs: readonly AirgapAuditFlowRef[]
}

export const AIRGAP_AUDIT_CHECKS: readonly AirgapAuditCheckDefinition[] = [
  {
    id: 'P1',
    contract: 'Authenticated upstream feed export',
    title: 'P1 · 上游受保护扩展源认证导出',
    summary: '验证无认证导出上游企业 Verdaccio 扩展源被 401 拒绝，配置 Basic 凭据后成功打包主仓与签名外部插件及推广包。',
    domainKey: 'eng-release',
    relatedDomainKeys: ['ops-deployment-devices', 'plat-control'],
    flowRefs: [{ flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' }],
  },
  {
    id: 'P2',
    contract: 'Offline Verdaccio authenticated feed import',
    title: 'P2 · 离线 Verdaccio 认证导入与幂等复导',
    summary: '验证离线单角色 Verdaccio 首次校验 SHA256SUMS 导入双仓包与 Ed25519 公钥并提交目录，二次重导零重复写入。',
    domainKey: 'ops-deployment-devices',
    relatedDomainKeys: ['eng-release', 'mod-ops-deployment'],
    flowRefs: [{ flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' }],
  },
  {
    id: 'P3',
    contract: 'Enterprise multi-role Verdaccio feed import',
    title: 'P3 · 企业多角色 ACL Verdaccio 扩展源导入',
    summary: '验证企业多角色 Verdaccio 拒绝主仓单令牌直写扩展包（403），配置分角色 plugins/promotions 凭据后幂等导入。',
    domainKey: 'ops-deployment-devices',
    relatedDomainKeys: ['eng-release', 'mod-ops-deployment', 'plat-control'],
    flowRefs: [{ flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' }],
  },
  {
    id: 'P4',
    contract: 'Cross-origin main-signed feed verification in intranet dev and prod Control',
    title: 'P4 · 内网 dev/prod Control 跨源主签扩展验签',
    summary: '验证内网镜像地址配合 signedRegistry 在 dev 与 prod 模式下通过 Ed25519 验签合并目录，错误签名源显式拒收。',
    domainKey: 'plat-control',
    relatedDomainKeys: ['eng-release', 'ops-deployment-devices'],
    flowRefs: [
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' },
      { flowKey: 'product-release-delivery', stepKey: 'publish-sign' },
    ],
  },
  {
    id: 'P5',
    contract: 'Enterprise delivery.ts dual-repo feed merge, push deploymentFile forwarding, and cross-repo commit isolation',
    title: 'P5 · delivery.ts 双仓合并、推送配置透传与跨仓提交隔离',
    summary: '验证企业交付编排解析站点扩展源、push 阶段透传 production.yaml 并将外部源与主仓 Git 祖先校验隔离。',
    domainKey: 'ops-deployment-devices',
    relatedDomainKeys: ['mod-ops-deployment', 'eng-release', 'plat-control'],
    flowRefs: [
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' },
      { flowKey: 'product-release-delivery', stepKey: 'install-deploy' },
    ],
  },
  {
    id: 'P6',
    contract: 'Offline compose.offline.yaml feed/CA mounts and strict HTTPS feed verification alongside internal registry',
    title: 'P6 · 离线 Compose 密钥/CA 挂载与严格 HTTPS 扩展源验签',
    summary: '验证 compose.offline.yaml 只读挂载实例配置、公钥与 CA 而不暴露私钥，阻断明文内部地址外泄并在自签 TLS 下仅信任显式 CA。',
    domainKey: 'ops-deployment-devices',
    relatedDomainKeys: ['mod-ops-deployment', 'plat-service', 'plat-client'],
    flowRefs: [
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'offline-bootstrap' },
      { flowKey: 'enterprise-airgap-delivery', stepKey: 'airgap-isolation' },
    ],
  },
  {
    id: 'P7',
    contract: 'Online mirror sync includes signed external plugin feeds with multi-role auth',
    title: 'P7 · 在线镜像同步含多角色签名外部扩展源',
    summary: '验证主仓扫描跳过私有扩展作用域，在线镜像同步按多角色凭据增量同步扩展源与推广记录并可在目标侧 prod 验签合并。',
    domainKey: 'eng-release',
    relatedDomainKeys: ['ops-deployment-devices', 'plat-control'],
    flowRefs: [{ flowKey: 'enterprise-airgap-delivery', stepKey: 'dual-repo-bundle' }],
  },
] as const

const AIRGAP_AUDIT_CHECK_MAP = new Map<AirgapAuditCheckId, AirgapAuditCheckDefinition>(
  AIRGAP_AUDIT_CHECKS.map(item => [item.id, item]),
)

function buildAuditCheck(id: AirgapAuditCheckId, status: 'passed' | 'failed', evidence: string): AirgapAuditCheck {
  const def = AIRGAP_AUDIT_CHECK_MAP.get(id)
  if (!def) throw new Error(`Unknown airgap audit check: ${id}`)
  return { id: def.id, contract: def.contract, status, evidence }
}

export interface AirgapAuditCheck {
  id: AirgapAuditCheckId
  contract: string
  status: 'passed' | 'failed'
  evidence: string
}

export interface AirgapReadinessAuditReport {
  total: number
  passedCount: number
  failedCount: number
  checks: AirgapAuditCheck[]
}

export async function runAirgapDualRepoReadinessAudit(repoRoot = resolve('.')): Promise<AirgapReadinessAuditReport> {
  const work = await mkdtemp(join(tmpdir(), 'airgap-dual-repo-audit-'))
  const closers: Array<() => Promise<void>> = []
  const checks: AirgapAuditCheck[] = []

  try {
    const upstreamPublicUrl = 'https://teams-registry-upstream.example/npm-v2/'
    const signed = await buildSignedExtensionFeedArtifact(join(work, 'signed'), { signingRegistry: upstreamPublicUrl })

    const upstream = await startRealEnterpriseVerdaccio(join(work, 'upstream-ent'), { repoRoot, serviceName: 'icode-upstream' })
    closers.push(() => upstream.close())
    await seedRealMainComponentAndCatalog(upstream.baseUrl, upstream.mainToken, join(work, 'seed-upstream'))
    await publishDirectPackageToVerdaccio(
      upstream.baseUrl,
      basicAuthHeader(upstream.credentials.extPublisher.username, upstream.credentials.extPublisher.password),
      signed.pluginsPkgName,
      signed.extVer,
      signed.extTgz,
      { teamsPlugin: signed.teamsPlugin },
    )
    await publishDirectPackageToVerdaccio(
      upstream.baseUrl,
      basicAuthHeader(upstream.credentials.extPromoter.username, upstream.credentials.extPromoter.password),
      signed.promotionsPkgName,
      signed.extVer,
      signed.promoTgz,
      { teamsPromotion: signed.teamsPromotion },
    )

    const unauthStatus = (await fetch(`${upstream.baseUrl}${encodeURIComponent(signed.pluginsPkgName)}`)).status
    const readerStatus = (await fetch(`${upstream.baseUrl}${encodeURIComponent(signed.pluginsPkgName)}`, {
      headers: { authorization: basicAuthHeader(upstream.credentials.extReader.username, upstream.credentials.extReader.password) },
    })).status
    if (unauthStatus !== 401 || readerStatus !== 200) {
      throw new Error(`upstream enterprise Verdaccio ACL did not enforce Basic Auth (unauth=${unauthStatus}, reader=${readerStatus})`)
    }

    const readerBasicTokenFile = join(work, 'upstream-reader.basic')
    await writeFile(
      readerBasicTokenFile,
      Buffer.from(`${upstream.credentials.extReader.username}:${upstream.credentials.extReader.password}`).toString('base64'),
      { mode: 0o600 },
    )

    let unauthExportRejected = false
    try {
      await exportOfflineReleaseBundle({
        upstreamRegistry: upstream.baseUrl,
        outputFile: join(work, 'p1-unauth.tar.gz'),
        releaseVersion: '1.5.0',
        feeds: [{
          id: 'extensions',
          scope: 'teams-private-extensions',
          sourceKind: 'teams',
          includePromotions: true,
          publisherKeyFile: signed.pubKeyFile,
          promotionKeyFile: signed.promKeyFile,
        }],
      })
    } catch {
      unauthExportRejected = true
    }

    const validBundle = join(work, 'dual-repo-bundle.tar.gz')
    try {
      const exported = await exportOfflineReleaseBundle({
        upstreamRegistry: upstream.baseUrl,
        outputFile: validBundle,
        releaseVersion: '1.5.0',
        feeds: [{
          id: 'extensions',
          scope: 'teams-private-extensions',
          sourceKind: 'teams',
          includePromotions: true,
          publisherKeyFile: signed.pubKeyFile,
          promotionKeyFile: signed.promKeyFile,
          tokenFile: readerBasicTokenFile,
          authScheme: 'Basic',
        }],
      })
      const packagesCount = exported.feeds?.[0]?.packagesCount ?? 0
      checks.push(buildAuditCheck(
        'P1',
        unauthExportRejected && exported.feedsCount === 1 && packagesCount === 2 ? 'passed' : 'failed',
        `unauthRejected=${unauthExportRejected}; feedsCount=${exported.feedsCount}; packagesCount=${packagesCount}`,
      ))
    } catch (error) {
      checks.push(buildAuditCheck('P1', 'failed', (error as Error).message))
    }

    const offlineTarget = await startRealOfflineVerdaccio(join(work, 'offline-target'), { repoRoot })
    closers.push(() => offlineTarget.close())
    try {
      const firstOffline = await importOfflineReleaseBundle({
        bundleFile: validBundle,
        requireChecksums: true,
        targetRegistry: offlineTarget.baseUrl,
        token: offlineTarget.token,
        noProxy: '127.0.0.1,localhost',
        feedKeysDir: join(work, 'offline-keys'),
      })
      const secondOffline = await importOfflineReleaseBundle({
        bundleFile: validBundle,
        requireChecksums: true,
        targetRegistry: offlineTarget.baseUrl,
        token: offlineTarget.token,
        noProxy: '127.0.0.1,localhost',
        feedKeysDir: join(work, 'offline-keys'),
      })
      const keysWritten = firstOffline.feedsImported?.[0]?.keysWritten.length ?? 0
      const p2Passed = firstOffline.step1.failuresCount === 0
        && firstOffline.step2.committed
        && (firstOffline.feedsImported?.[0]?.packagesImported ?? 0) === 2
        && keysWritten === 2
        && secondOffline.step1.failuresCount === 0
        && secondOffline.step1.versionsImportedCount === 0
        && secondOffline.step1.versionsSkipped >= 3
        && !secondOffline.step2.committed
      checks.push(buildAuditCheck(
        'P2',
        p2Passed ? 'passed' : 'failed',
        `imported=${firstOffline.step1.versionsImportedCount}; feedImported=${firstOffline.feedsImported?.[0]?.packagesImported ?? 0}; keysWritten=${keysWritten}; repeatSkipped=${secondOffline.step1.versionsSkipped}`,
      ))
    } catch (error) {
      checks.push(buildAuditCheck('P2', 'failed', (error as Error).message))
    }

    const enterpriseTarget = await startRealEnterpriseVerdaccio(join(work, 'enterprise-target'), { repoRoot, serviceName: 'icode-intranet' })
    closers.push(() => enterpriseTarget.close())
    const putCheck = async (pkgName: string, tgz: Buffer, extra: Record<string, unknown>) => {
      const filename = `${pkgName.split('/')[1]}-${signed.extVer}.tgz`
      const resp = await fetch(`${enterpriseTarget.baseUrl}${encodeURIComponent(pkgName)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${enterpriseTarget.mainToken}` },
        body: JSON.stringify({
          _id: pkgName,
          name: pkgName,
          'dist-tags': { latest: signed.extVer },
          versions: {
            [signed.extVer]: {
              name: pkgName,
              version: signed.extVer,
              ...extra,
              dist: {
                integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}`,
                shasum: createHash('sha1').update(tgz).digest('hex'),
                tarball: `${enterpriseTarget.baseUrl}${pkgName}/-/${filename}`,
              },
            },
          },
          _attachments: { [filename]: { content_type: 'application/octet-stream', data: tgz.toString('base64'), length: tgz.length } },
        }),
      })
      return resp.status
    }
    const putPluginsStatus = await putCheck(signed.pluginsPkgName, signed.extTgz, { teamsPlugin: signed.teamsPlugin })
    const putPromosStatus = await putCheck(signed.promotionsPkgName, signed.promoTgz, { teamsPromotion: signed.teamsPromotion })

    let singleRoleRejected = false
    try {
      await importOfflineReleaseBundle({
        bundleFile: validBundle,
        requireChecksums: true,
        targetRegistry: enterpriseTarget.baseUrl,
        token: enterpriseTarget.mainToken,
        noProxy: '127.0.0.1,localhost',
        feedKeysDir: join(work, 'enterprise-keys-denied'),
      })
    } catch {
      singleRoleRejected = true
    }

    const entPubTokenFile = join(work, 'enterprise-ext-publisher.basic')
    const entPromTokenFile = join(work, 'enterprise-ext-promoter.basic')
    await writeFile(
      entPubTokenFile,
      Buffer.from(`${enterpriseTarget.credentials.extPublisher.username}:${enterpriseTarget.credentials.extPublisher.password}`).toString('base64'),
      { mode: 0o600 },
    )
    await writeFile(
      entPromTokenFile,
      Buffer.from(`${enterpriseTarget.credentials.extPromoter.username}:${enterpriseTarget.credentials.extPromoter.password}`).toString('base64'),
      { mode: 0o600 },
    )

    try {
      const feedAuth = [{
        scope: 'teams-private-extensions',
        pluginsTokenFile: entPubTokenFile,
        pluginsAuthScheme: 'Basic' as const,
        promotionsTokenFile: entPromTokenFile,
        promotionsAuthScheme: 'Basic' as const,
      }]
      const firstEnt = await importOfflineReleaseBundle({
        bundleFile: validBundle,
        requireChecksums: true,
        targetRegistry: enterpriseTarget.baseUrl,
        token: enterpriseTarget.mainToken,
        feedAuth,
        noProxy: '127.0.0.1,localhost',
        feedKeysDir: join(work, 'enterprise-keys'),
      })
      const secondEnt = await importOfflineReleaseBundle({
        bundleFile: validBundle,
        requireChecksums: true,
        targetRegistry: enterpriseTarget.baseUrl,
        token: enterpriseTarget.mainToken,
        feedAuth,
        noProxy: '127.0.0.1,localhost',
        feedKeysDir: join(work, 'enterprise-keys'),
      })
      const p3Passed = putPluginsStatus === 403
        && putPromosStatus === 403
        && singleRoleRejected
        && firstEnt.step1.failuresCount === 0
        && (firstEnt.feedsImported?.[0]?.packagesImported ?? 0) === 2
        && firstEnt.step2.committed
        && secondEnt.step1.failuresCount === 0
        && secondEnt.step1.versionsImportedCount === 0
        && secondEnt.step1.versionsSkipped >= 3
      checks.push(buildAuditCheck(
        'P3',
        p3Passed ? 'passed' : 'failed',
        `mainPut=${putPluginsStatus}/${putPromosStatus}; singleRoleRejected=${singleRoleRejected}; feedImported=${firstEnt.feedsImported?.[0]?.packagesImported ?? 0}; repeatSkipped=${secondEnt.step1.versionsSkipped}`,
      ))
    } catch (error) {
      checks.push(buildAuditCheck('P3', 'failed', `${(error as Error).message}; mainPut=${putPluginsStatus}/${putPromosStatus}`))
    }

    const confirmationId = 'f'.repeat(64)
    const emptyCatalog = {
      schemaVersion: 2 as const,
      revision: '4'.repeat(64),
      releases: {},
      platform: {},
      bootstrap: {},
      features: {},
      combinations: {},
      productionConfirmation: {
        id: confirmationId,
        confirmedAt: '2026-12-28T00:00:00.000Z',
        confirmedBy: '1001',
        main: { runId: 1, attempt: 1, selectionId: '1'.repeat(64), deploymentId: '2'.repeat(64) },
        versions: {},
      },
    }
    const intranetFeedConfig = {
      ...signed.feedOwner,
      registry: offlineTarget.baseUrl,
      signedRegistry: upstreamPublicUrl,
      publicKeyFile: signed.pubKeyFile,
      promotionPublicKeyFile: signed.promKeyFile,
      tokenFile: offlineTarget.tokenFile,
      authScheme: 'Bearer' as const,
    }
    let devError: string | undefined
    try {
      const devFeed = await createPluginFeed(intranetFeedConfig, join(work, 'feed-dev'), { purpose: 'dev', registry: offlineTarget.baseUrl })
      const merged = await devFeed.merge(emptyCatalog)
      if (!merged.releases['code-attribution-server']?.['1.2.0']) devError = 'missing merged dev release'
    } catch (error) {
      devError = (error as Error).message
    }
    let prodError: string | undefined
    try {
      const prodFeed = await createPluginFeed(intranetFeedConfig, join(work, 'feed-prod'), {
        purpose: 'prod',
        registry: offlineTarget.baseUrl,
        productionArchive: `https://intranet-archive.corp.example/releases/${confirmationId}/confirmation.json`,
      })
      const merged = await prodFeed.merge(emptyCatalog)
      if (!merged.releases['code-attribution-server']?.['1.2.0']) prodError = 'missing merged prod release'
    } catch (error) {
      prodError = (error as Error).message
    }
    let wrongSignedRegistryRejected = false
    try {
      const wrongFeed = await createPluginFeed(
        { ...intranetFeedConfig, signedRegistry: 'https://wrong-upstream.example/npm-v2/' },
        join(work, 'feed-wrong'),
        {
          purpose: 'prod',
          registry: offlineTarget.baseUrl,
          productionArchive: `https://intranet-archive.corp.example/releases/${confirmationId}/confirmation.json`,
        },
      )
      await wrongFeed.merge(emptyCatalog)
    } catch {
      wrongSignedRegistryRejected = true
    }
    checks.push(buildAuditCheck(
      'P4',
      !devError && !prodError && wrongSignedRegistryRejected ? 'passed' : 'failed',
      `dev=${devError ?? 'ok'}; prod=${prodError ?? 'ok'}; wrongSignedRegistryRejected=${wrongSignedRegistryRejected}`,
    ))

    const deliverySrc = await readFile(join(repoRoot, 'operations/applications/deployment/delivery.ts'), 'utf8')
    const resolvesSiteFeeds = deliverySrc.includes('resolveSiteReleases(') && deliverySrc.includes('createPluginFeeds(site.artifacts.feeds')
    const passesValidationFeeds = deliverySrc.includes('testFeeds: site.artifacts.feeds')
    const pushBlockMatch = /else if \(phase === 'push'\) \{[\s\S]*?\} else \{/.exec(deliverySrc)?.[0] ?? ''
    const pushPassesDeployment = pushBlockMatch.includes("'production.yaml'")
      && /pushConfirmedProductionClients\([^\n]*,\s*file\)/.test(pushBlockMatch)
    const isolatesFeedsFromGitAncestry = deliverySrc.includes('verifiedSiteReleases(')
      && !deliverySrc.slice(0, deliverySrc.indexOf('async function resolveSiteReleases')).includes('createPluginFeeds(')
    const p5Passed = resolvesSiteFeeds && passesValidationFeeds && pushPassesDeployment && isolatesFeedsFromGitAncestry
    checks.push(buildAuditCheck(
      'P5',
      p5Passed ? 'passed' : 'failed',
      `resolvesSiteFeeds=${resolvesSiteFeeds}; passesValidationFeeds=${passesValidationFeeds}; pushPassesDeployment=${pushPassesDeployment}; isolatesFeedsFromGitAncestry=${isolatesFeedsFromGitAncestry}`,
    ))

    const offlineDir = join(repoRoot, 'operations/applications/deployment/install/server/offline')
    const composeRaw = await readFile(join(offlineDir, 'compose.offline.yaml'), 'utf8')
    const nginxRaw = await readFile(join(offlineDir, 'nginx.conf.template'), 'utf8')
    const bootstrapRaw = await readFile(join(offlineDir, 'bootstrap-offline-stack.sh'), 'utf8')
    const compose = parseYaml(composeRaw) as {
      services: { control: { volumes?: string[] }; business: { volumes?: string[] } }
    }
    const controlVolumes = compose.services.control.volumes ?? []
    const businessVolumes = compose.services.business.volumes ?? []
    const mountsInstanceConfig = controlVolumes.some(volume => volume.includes(':/run/icode-instance:ro'))
    const mountsFeedKeys = controlVolumes.some(volume => volume.includes('/feed-keys:/run/icode-feed-keys:ro'))
    const mountsControlCa = controlVolumes.some(volume => volume.includes(':/run/icode-tls/tls.crt:ro'))
      && controlVolumes.some(volume => volume.includes('/ca:/run/icode-ca:ro'))
    const mountsBusinessCa = businessVolumes.some(volume => volume.includes(':/run/icode-tls/tls.crt:ro'))
      && businessVolumes.some(volume => volume.includes('/ca:/run/icode-ca:ro'))
    const noTlsKeyInApp = !controlVolumes.some(volume => volume.includes('tls.key') || volume.includes('/tls:'))
      && !businessVolumes.some(volume => volume.includes('tls.key') || volume.includes('/tls:'))
    const nginxForwardsHost = /location \^~ \/npm\/ \{[\s\S]*?proxy_set_header X-Forwarded-Host \$http_host;/.test(nginxRaw)
    const bootstrapWiresCa = bootstrapRaw.includes('ICODE_CONTROL_EXTRA_CA_CERTS=${control_extra_ca_certs}')
      && bootstrapRaw.includes('ICODE_BUSINESS_EXTRA_CA_CERTS=${business_extra_ca_certs}')
      && bootstrapRaw.includes('"$deployment_root/feed-keys"')
    let plaintextDockerHttpBlocked = false
    try {
      checkedArtifactDownloadUrl('http://registry:4873/')
    } catch {
      plaintextDockerHttpBlocked = true
    }

    let tlsUntrustedRejected = false
    let tlsTrustedProdVersion: string | null = null
    let p6RuntimeError: string | undefined
    const tlsProxy = await startSelfSignedTlsReverseProxy(join(work, 'p6-tls'), offlineTarget.baseUrl)
    closers.push(() => tlsProxy.close())
    try {
      const probeScript = join(work, 'p6-probe-feed.mjs')
      const pluginFeedModule = join(repoRoot, 'engineering/release/src/plugin-feed.ts')
      await writeFile(probeScript, `
import { createPluginFeed } from ${JSON.stringify(pluginFeedModule)};
const [registryUrl, signedRegistry, pubKeyFile, promKeyFile, tokenFile, cacheDir, confId] = process.argv.slice(2);
const feed = await createPluginFeed({
  id: 'extensions',
  repository: 'example-org/teams-plugins',
  scope: 'teams-private-extensions',
  sourceKind: 'teams',
  ownershipHandoff: ['code-attribution', 'code-attribution-server'],
  registry: registryUrl,
  signedRegistry,
  publicKeyFile: pubKeyFile,
  promotionPublicKeyFile: promKeyFile,
  tokenFile,
  authScheme: 'Bearer',
}, cacheDir, {
  purpose: 'prod',
  registry: 'http://registry:4873/',
  productionArchive: 'https://intranet-archive.corp.example/releases/' + confId + '/confirmation.json',
});
const merged = await feed.merge({
  schemaVersion: 2,
  revision: '4'.repeat(64),
  releases: {},
  platform: {},
  bootstrap: {},
  features: {},
  combinations: {},
  productionConfirmation: {
    id: confId,
    confirmedAt: '2026-12-28T00:00:00.000Z',
    confirmedBy: '1001',
    main: { runId: 1, attempt: 1, selectionId: '1'.repeat(64), deploymentId: '2'.repeat(64) },
    versions: {},
  },
});
console.log(JSON.stringify({ version: merged.releases['code-attribution-server']?.['1.2.0']?.version ?? null }));
`, { mode: 0o600 })

      const runProbe = async (extraCa?: string) => {
        const env: NodeJS.ProcessEnv = { ...process.env }
        delete env.NODE_EXTRA_CA_CERTS
        delete env.SSL_CERT_FILE
        delete env.NODE_TLS_REJECT_UNAUTHORIZED
        if (extraCa) env.NODE_EXTRA_CA_CERTS = extraCa
        return execFileAsync(
          process.execPath,
          [
            '--import',
            'tsx',
            probeScript,
            tlsProxy.baseUrl,
            upstreamPublicUrl,
            signed.pubKeyFile,
            signed.promKeyFile,
            offlineTarget.tokenFile,
            join(work, `p6-cache-${randomUUID()}`),
            confirmationId,
          ],
          { env, timeout: 30_000 },
        )
      }

      try {
        await runProbe(undefined)
      } catch {
        tlsUntrustedRejected = true
      }
      const trustedOut = await runProbe(tlsProxy.caFile)
      const parsed = JSON.parse(trustedOut.stdout.trim().split('\n').pop()!) as { version: string | null }
      tlsTrustedProdVersion = parsed.version
    } catch (error) {
      p6RuntimeError = (error as Error).message
    }

    const p6Passed = mountsInstanceConfig
      && mountsFeedKeys
      && mountsControlCa
      && mountsBusinessCa
      && noTlsKeyInApp
      && nginxForwardsHost
      && bootstrapWiresCa
      && plaintextDockerHttpBlocked
      && tlsUntrustedRejected
      && tlsTrustedProdVersion === '1.2.0'
      && !p6RuntimeError
    checks.push(buildAuditCheck(
      'P6',
      p6Passed ? 'passed' : 'failed',
      `mounts=${mountsInstanceConfig}/${mountsFeedKeys}/${mountsControlCa}/${mountsBusinessCa}; noTlsKey=${noTlsKeyInApp}; nginxHost=${nginxForwardsHost}; bootstrapCa=${bootstrapWiresCa}; plainHttpBlocked=${plaintextDockerHttpBlocked}; tlsUntrustedRejected=${tlsUntrustedRejected}; prodTlsVersion=${tlsTrustedProdVersion ?? p6RuntimeError ?? 'none'}`,
    ))

    const skipsMainScanPrivate = isSkippedUpstreamPackage('@teams-private-extensions/plugins')
      && isSkippedUpstreamPackage('@teams-private-extensions/promotions')
    const mirrorTarget = await startRealEnterpriseVerdaccio(join(work, 'mirror-target'), { repoRoot, serviceName: 'icode-mirror' })
    closers.push(() => mirrorTarget.close())
    const mirrorPubTokenFile = join(work, 'mirror-ext-publisher.basic')
    const mirrorPromTokenFile = join(work, 'mirror-ext-promoter.basic')
    const mirrorReaderTokenFile = join(work, 'mirror-ext-reader.basic')
    await writeFile(
      mirrorPubTokenFile,
      Buffer.from(`${mirrorTarget.credentials.extPublisher.username}:${mirrorTarget.credentials.extPublisher.password}`).toString('base64'),
      { mode: 0o600 },
    )
    await writeFile(
      mirrorPromTokenFile,
      Buffer.from(`${mirrorTarget.credentials.extPromoter.username}:${mirrorTarget.credentials.extPromoter.password}`).toString('base64'),
      { mode: 0o600 },
    )
    await writeFile(
      mirrorReaderTokenFile,
      Buffer.from(`${mirrorTarget.credentials.extReader.username}:${mirrorTarget.credentials.extReader.password}`).toString('base64'),
      { mode: 0o600 },
    )

    try {
      const mirrorFeeds = [{
        scope: 'teams-private-extensions',
        upstreamTokenFile: readerBasicTokenFile,
        upstreamAuthScheme: 'Basic' as const,
        includePromotions: true,
        targetPluginsTokenFile: mirrorPubTokenFile,
        targetPluginsAuthScheme: 'Basic' as const,
        targetPromotionsTokenFile: mirrorPromTokenFile,
        targetPromotionsAuthScheme: 'Basic' as const,
      }]
      const firstMirror = await syncMirrorRegistry({
        upstreamRegistry: upstream.baseUrl,
        targetRegistry: mirrorTarget.baseUrl,
        token: mirrorTarget.mainToken,
        incremental: true,
        feeds: mirrorFeeds,
        cacheDir: join(work, 'mirror-cache'),
        noProxy: '127.0.0.1,localhost',
      })
      const secondMirror = await syncMirrorRegistry({
        upstreamRegistry: upstream.baseUrl,
        targetRegistry: mirrorTarget.baseUrl,
        token: mirrorTarget.mainToken,
        incremental: true,
        feeds: mirrorFeeds,
        cacheDir: join(work, 'mirror-cache'),
        noProxy: '127.0.0.1,localhost',
      })
      const mirrorFeed = await createPluginFeed(
        {
          ...signed.feedOwner,
          registry: mirrorTarget.baseUrl,
          signedRegistry: upstreamPublicUrl,
          publicKeyFile: signed.pubKeyFile,
          promotionPublicKeyFile: signed.promKeyFile,
          tokenFile: mirrorReaderTokenFile,
          authScheme: 'Basic',
        },
        join(work, 'mirror-feed-verify'),
        {
          purpose: 'prod',
          registry: mirrorTarget.baseUrl,
          productionArchive: `https://intranet-archive.corp.example/releases/${confirmationId}/confirmation.json`,
        },
      )
      const mirrorMerged = await mirrorFeed.merge(emptyCatalog)
      const p7Passed = skipsMainScanPrivate
        && firstMirror.step1.failuresCount === 0
        && firstMirror.step2.committed
        && firstMirror.feedsSynced?.[0]?.versionsSyncedCount === 2
        && secondMirror.step1.failuresCount === 0
        && secondMirror.step1.versionsSyncedCount === 0
        && secondMirror.feedsSynced?.[0]?.versionsSkipped === 2
        && Boolean(mirrorMerged.releases['code-attribution-server']?.['1.2.0'])
      checks.push(buildAuditCheck(
        'P7',
        p7Passed ? 'passed' : 'failed',
        `skipsMainScanPrivate=${skipsMainScanPrivate}; synced=${firstMirror.feedsSynced?.[0]?.versionsSyncedCount ?? 0}; repeatSkipped=${secondMirror.feedsSynced?.[0]?.versionsSkipped ?? 0}; prodMerged=${Boolean(mirrorMerged.releases['code-attribution-server']?.['1.2.0'])}`,
      ))
    } catch (error) {
      checks.push(buildAuditCheck('P7', 'failed', (error as Error).message))
    }

    const passedCount = checks.filter(item => item.status === 'passed').length
    return {
      total: checks.length,
      passedCount,
      failedCount: checks.length - passedCount,
      checks,
    }
  } finally {
    for (const close of closers) await close()
    await rm(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const strict = process.argv.includes('--strict')
  const report = await runAirgapDualRepoReadinessAudit()
  console.log(JSON.stringify(report, null, 2))
  if (strict && report.failedCount > 0) {
    process.exitCode = 1
  }
}
