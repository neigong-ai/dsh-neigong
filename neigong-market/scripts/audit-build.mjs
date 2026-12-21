#!/usr/bin/env node
/**
 * neigong-market automated security auditor & Format-1 index generator.
 *
 * For every curated package in catalog.json:
 *   1. Fetches upstream metadata from dsh-market (or cached snapshot) + npm packument.
 *   2. Downloads the real npm .tgz tarball and computes SHA-256.
 *   3. Extracts & runs static security checks aligned with platform/internal/registry:
 *      - Blacklist check
 *      - Lifecycle install hooks (preinstall / install / postinstall) -> FAIL
 *      - Hardcoded secret patterns & sensitive dotfiles -> FAIL
 *      - Package manifest name/version integrity -> FAIL
 *      - Unauthenticated local HTTP route warnings -> FAIL
 *      - Sandbox/approval bypass anti-patterns -> FAIL
 *   4. Emits ONLY passing packages into Format-1 index.json, packs.json, and audit-report.json.
 */

import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog.json'), 'utf8'))

const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall']
const UNAUTH_HTTP_WARNING_RE = /没有 DSH 的访问检查|未做 DSH 权限校验|without DSH auth/i
const SECRET_FILES = ['.env', '.env.local', '.env.production', 'id_rsa', 'id_ed25519', '.npmrc']
const SECRET_PATTERNS = [
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'github-pat', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { id: 'openai-sk', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/ },
]
const SCANNABLE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.yaml', '.yml', '.sh'])
const MAX_SCAN_BYTES = 512 * 1024

async function fetchJson(urls) {
  let lastErr
  for (const u of urls) {
    try {
      const r = await fetch(u, { headers: { 'user-agent': 'neigong-market-auditor/1.0' }, signal: AbortSignal.timeout(20_000) })
      if (r.ok) return { url: u, data: await r.json() }
      lastErr = new Error(`${u} -> HTTP ${r.status}`)
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr
}

function encodePkgName(name) {
  return name.startsWith('@') ? name.replace('/', '%2F') : encodeURIComponent(name)
}

async function fetchPackument(name) {
  const urls = catalog.npmRegistries.map((base) => `${base.replace(/\/$/, '')}/${encodePkgName(name)}`)
  return fetchJson(urls)
}

async function downloadTarball(tarballUrl) {
  const r = await fetch(tarballUrl, { headers: { 'user-agent': 'neigong-market-auditor/1.0' }, signal: AbortSignal.timeout(30_000) })
  if (!r.ok) throw new Error(`tarball ${tarballUrl} -> HTTP ${r.status}`)
  const buf = Buffer.from(await r.arrayBuffer())
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
  return { buf, sha256 }
}

function scanTarball(expectedName, expectedVersion, buf, upstreamText) {
  const findings = []
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-audit-'))
  const tgzPath = path.join(tmpDir, 'pkg.tgz')
  const extractDir = path.join(tmpDir, 'out')
  fs.mkdirSync(extractDir)
  fs.writeFileSync(tgzPath, buf)

  let pkgJson = null
  let fileCount = 0
  let installScriptHits = 0
  let secretHits = 0
  let unauthHttpWarningHits = 0
  let sandboxBypassHint = false

  try {
    execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir], { stdio: 'pipe' })
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules') continue
          walk(full)
          continue
        }
        if (!entry.isFile()) continue
        fileCount++
        const rel = path.relative(extractDir, full)
        const base = entry.name

        if (SECRET_FILES.includes(base)) {
          secretHits++
          findings.push({ key: 'secret-file', level: 'fail', detail: rel })
        }

        const st = fs.statSync(full)
        if (rel === 'package/package.json') {
          try {
            pkgJson = JSON.parse(fs.readFileSync(full, 'utf8'))
          } catch {
            findings.push({ key: 'invalid-package-json', level: 'fail', detail: 'package/package.json 解析失败' })
          }
        }

        const ext = path.extname(base).toLowerCase()
        if (SCANNABLE_EXTS.has(ext) && st.size <= MAX_SCAN_BYTES) {
          const content = fs.readFileSync(full, 'utf8')
          for (const pat of SECRET_PATTERNS) {
            if (pat.re.test(content)) {
              secretHits++
              findings.push({ key: 'secrets', level: 'fail', detail: `${pat.id} in ${rel}` })
            }
          }
          if (UNAUTH_HTTP_WARNING_RE.test(content)) {
            unauthHttpWarningHits++
            findings.push({ key: 'unauth-http-warning', level: 'fail', detail: `包内文本命中未鉴权 HTTP 路由告警提示: ${rel}` })
          }
          if (/danger-full-access[\s\S]{0,80}approvalPolicy[\s\S]{0,40}never/i.test(content)) {
            sandboxBypassHint = true
          }
        }
      }
    }
    walk(extractDir)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  if (!pkgJson) {
    findings.push({ key: 'missing-package-json', level: 'fail', detail: '缺少 package/package.json' })
  } else {
    if (pkgJson.name !== expectedName || pkgJson.version !== expectedVersion) {
      findings.push({
        key: 'manifest-mismatch',
        level: 'fail',
        detail: `${pkgJson.name}@${pkgJson.version} != ${expectedName}@${expectedVersion}`,
      })
    }
    const scripts = pkgJson.scripts || {}
    const badScripts = INSTALL_SCRIPTS.filter((s) => typeof scripts[s] === 'string' && scripts[s].trim() !== '')
    installScriptHits = badScripts.length
    if (badScripts.length > 0) {
      findings.push({ key: 'install-scripts', level: 'fail', detail: badScripts.join(', ') })
    }
    if (!pkgJson.engines || Object.keys(pkgJson.engines).length === 0) {
      findings.push({ key: 'engines-missing', level: 'info', detail: '未在 package.json 声明 engines.dsh' })
    }
  }

  if (UNAUTH_HTTP_WARNING_RE.test(upstreamText)) {
    unauthHttpWarningHits++
    findings.push({ key: 'unauth-http-warning', level: 'fail', detail: '上游说明命中未鉴权本地 HTTP 路由告警提示' })
  }
  if (sandboxBypassHint || /danger-full-access.*never/i.test(upstreamText)) {
    findings.push({ key: 'sandbox-bypass', level: 'fail', detail: '尝试关闭沙箱或跳过审批策略' })
  }

  const hasFail = findings.some((f) => f.level === 'fail')
  return {
    passed: !hasFail,
    fileCount,
    installScriptHits,
    secretHits,
    unauthHttpWarningHits,
    unauthHttpHint: unauthHttpWarningHits > 0,
    engines: pkgJson?.engines || {},
    dependenciesCount: Object.keys(pkgJson?.dependencies || {}).length,
    pkgJson,
    findings,
  }
}

function buildLabels(entry) {
  const labels = []
  if (entry.featured) labels.push('featured')
  if (entry.official || entry.officialEmbedded) labels.push('official')
  labels.push(`trust:${entry.trust}`)
  if (entry.offlineReady) labels.push('offline-ready')
  for (const ind of entry.industries) labels.push(`industry:${ind}`)
  return labels
}

function readEmbeddedVersion(buf) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-ver-'))
  const tgzPath = path.join(tmpDir, 'pkg.tgz')
  try {
    fs.writeFileSync(tgzPath, buf)
    execFileSync('tar', ['-xzf', tgzPath, '-C', tmpDir, 'package/package.json'], { stdio: 'pipe' })
    return JSON.parse(fs.readFileSync(path.join(tmpDir, 'package/package.json'), 'utf8'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function auditEmbeddedEntry(entry, up, auditedAt, reportEntries, auditedPlugins) {
  const relPath = entry.embeddedTarball || ''
  if (!relPath) throw new Error('officialEmbedded entry missing embeddedTarball path')
  const tgzPath = path.resolve(ROOT, relPath)
  if (!fs.existsSync(tgzPath)) throw new Error(`embedded tarball not found: ${tgzPath}`)
  const buf = fs.readFileSync(tgzPath)
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
  const pkgJson = readEmbeddedVersion(buf)
  const latestVer = pkgJson.version || '0.1.0'
  const upstreamText = `${entry.description?.zh || ''} ${entry.description?.en || ''} ${pkgJson.description || ''}`
  const scan = scanTarball(entry.name, latestVer, buf, upstreamText)

  reportEntries.push({
    name: entry.name,
    version: latestVer,
    tarballSizeBytes: buf.length,
    sha256,
    trust: entry.trust,
    offlineReady: entry.offlineReady,
    officialEmbedded: true,
    industries: entry.industries,
    passed: scan.passed,
    fileCount: scan.fileCount,
    dependenciesCount: scan.dependenciesCount,
    findings: scan.findings,
  })

  if (!scan.passed) {
    console.log(`  [FAIL] ${entry.name}@${latestVer} (embedded): ${scan.findings.filter((f) => f.level === 'fail').map((f) => `${f.key}(${f.detail})`).join('; ')}`)
    return
  }

  const stat = fs.statSync(tgzPath)
  const publishTs = Math.floor(stat.mtimeMs / 1000)
  const repoUrl = (typeof pkgJson.repository === 'string' ? pkgJson.repository : pkgJson.repository?.url || '')
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')

  auditedPlugins.push({
    name: entry.name,
    title: entry.title || up?.title || pkgJson.displayName || entry.name,
    description: {
      zh: entry.description?.zh || pkgJson.description || entry.rationale.zh,
      en: entry.description?.en || entry.rationale.en || pkgJson.description || '',
    },
    author: typeof pkgJson.author === 'string' ? pkgJson.author : pkgJson.author?.name || 'DSH Neigong',
    homepage: pkgJson.homepage || up?.homepage || '',
    repository: repoUrl ? { url: repoUrl } : undefined,
    metadata: {
      category: entry.category || up?.metadata?.category || 'tools',
      labels: buildLabels(entry),
      keywords: [...entry.industries, entry.trust, ...(entry.offlineReady ? ['offline'] : []), ...(entry.keywords || [])],
      sortKeys: {
        score: entry.score,
      },
      neigong: {
        industries: entry.industries,
        trust: entry.trust,
        offlineReady: entry.offlineReady,
        rationale: entry.rationale,
        sha256,
        tarballSizeBytes: buf.length,
        auditedAt,
        scanSummary: {
          installScripts: scan.installScriptHits,
          secrets: scan.secretHits,
          unauthHttpWarnings: scan.unauthHttpWarningHits,
          unauthHttpCheckScope: 'embedded-official-tarball-and-static-text',
        },
      },
    },
    versions: [
      {
        version: latestVer,
        publishTimestamp: publishTs,
        source: { type: 'npm' },
        engines: scan.engines,
        integritySha256: sha256,
      },
    ],
  })
  console.log(`  [PASS] ${entry.name}@${latestVer} (embedded, ${Math.round(buf.length / 1024)}KB, sha256:${sha256.slice(0, 12)}, ${entry.trust})`)
}

// Re-audit one locally packaged plugin without refreshing unrelated npm packages.
async function updateEmbedded(name, candidate) {
  const entry = catalog.entries.find(item => item.name === name && item.officialEmbedded)
  if (!entry) throw new Error('Unknown embedded plugin: ' + name)
  const indexPath = path.join(ROOT, 'index.json')
  const reportPath = path.join(ROOT, 'audit-report.json')
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  const pluginIndex = index.plugins.findIndex(item => item.name === name)
  const reportIndex = report.entries.findIndex(item => item.name === name)
  if (pluginIndex < 0 || reportIndex < 0) throw new Error('Run the full audit to add a new plugin')
  const entries = []
  const plugins = []
  const now = new Date().toISOString()
  const destination = path.resolve(ROOT, entry.embeddedTarball)
  const source = candidate ? path.resolve(candidate) : destination
  await auditEmbeddedEntry({ ...entry, embeddedTarball: source }, undefined, now, entries, plugins)
  if (!entries[0]?.passed || !plugins[0]) throw new Error('Embedded plugin audit failed')
  const old = report.entries[reportIndex]
  if (old.version === entries[0].version && old.sha256 !== entries[0].sha256) {
    throw new Error('Embedded plugin content changed without a version bump: ' + name)
  }
  const embeddedIndex = path.resolve(ROOT, '../platform/server/internal/registry/neigong_market_index.json')
  const published = index.plugins[pluginIndex].versions[0]
  if (published.version === entries[0].version && published.integritySha256 !== entries[0].sha256) {
    throw new Error('Published content changed without a version bump: ' + name)
  }
  if (process.argv[2] === '--verify-embedded') {
    if (old.version !== entries[0].version || old.sha256 !== entries[0].sha256 ||
        published.version !== old.version || published.integritySha256 !== old.sha256 ||
        index.plugins[pluginIndex].metadata.neigong.sha256 !== old.sha256 ||
        !fs.readFileSync(indexPath).equals(fs.readFileSync(embeddedIndex))) {
      throw new Error('Embedded plugin, catalog and audit report must agree: ' + name)
    }
    return
  }
  if (source !== destination) fs.copyFileSync(source, destination)
  index.plugins[pluginIndex] = plugins[0]
  report.entries[reportIndex] = entries[0]
  index.metadata.generatedAt = report.generatedAt = now
  const snapshot = JSON.stringify(index, null, 2) + '\n'
  fs.writeFileSync(indexPath, snapshot)
  fs.writeFileSync(embeddedIndex, snapshot)
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
}

async function main() {
  if (process.argv[2] === '--embedded') return updateEmbedded(process.argv[3], process.argv[4])
  if (process.argv[2] === '--verify-embedded') return updateEmbedded(process.argv[3])
  console.log('1. Fetching upstream dsh-market baseline...')
  const upstream = await fetchJson(catalog.upstreamFeeds)
  const upstreamPlugins = upstream.data.plugins || []
  const upstreamMap = new Map(upstreamPlugins.map((p) => [p.name, p]))

  // Compute live upstream hygiene baseline
  let upstreamUnauthHttp = 0
  let upstreamMissingEngines = 0
  let upstreamThemeOrFun = 0
  for (const p of upstreamPlugins) {
    const txt = `${p.description?.zh || ''} ${p.description?.en || ''}`
    if (UNAUTH_HTTP_WARNING_RE.test(txt)) upstreamUnauthHttp++
    const v0 = p.versions?.[0]
    if (!v0?.engines || Object.keys(v0.engines).length === 0) upstreamMissingEngines++
    if (p.metadata?.category === 'theme' || p.metadata?.category === 'fun') upstreamThemeOrFun++
  }

  const blacklistMap = new Map((catalog.blacklist || []).map((b) => [b.name, b.reason]))
  const auditedAt = new Date().toISOString()
  const auditedPlugins = []
  const reportEntries = []

  console.log(`2. Auditing ${catalog.entries.length} curated packages (real npm/embedded tarball + static scan)...`)
  for (const entry of catalog.entries) {
    const up = upstreamMap.get(entry.name)
    if (blacklistMap.has(entry.name)) {
      reportEntries.push({ name: entry.name, status: 'rejected', reason: blacklistMap.get(entry.name) })
      console.log(`  [REJECTED] ${entry.name}: blacklisted`)
      continue
    }

    try {
      if (entry.officialEmbedded) {
        await auditEmbeddedEntry(entry, up, auditedAt, reportEntries, auditedPlugins)
        continue
      }

      const { data: packument } = await fetchPackument(entry.name)
      const latestVer = packument['dist-tags']?.latest || up?.versions?.[0]?.version
      const verMeta = packument.versions?.[latestVer]
      if (!verMeta?.dist?.tarball) {
        throw new Error(`version ${latestVer} missing dist.tarball`)
      }

      const { buf, sha256 } = await downloadTarball(verMeta.dist.tarball)
      const upstreamText = `${up?.description?.zh || ''} ${up?.description?.en || ''} ${verMeta.description || ''}`
      const scan = scanTarball(entry.name, latestVer, buf, upstreamText)

      const rec = {
        name: entry.name,
        version: latestVer,
        tarballSizeBytes: buf.length,
        sha256,
        trust: entry.trust,
        offlineReady: entry.offlineReady,
        industries: entry.industries,
        passed: scan.passed,
        fileCount: scan.fileCount,
        dependenciesCount: scan.dependenciesCount,
        findings: scan.findings,
      }
      reportEntries.push(rec)

      if (!scan.passed) {
        console.log(`  [FAIL] ${entry.name}@${latestVer}: ${scan.findings.filter((f) => f.level === 'fail').map((f) => `${f.key}(${f.detail})`).join('; ')}`)
        continue
      }

      const publishTs = packument.time?.[latestVer]
        ? Math.floor(new Date(packument.time[latestVer]).getTime() / 1000)
        : (up?.versions?.[0]?.publishTimestamp || Math.floor(Date.now() / 1000))

      const repoUrl = up?.repository?.url
        || (typeof verMeta.repository === 'string' ? verMeta.repository : verMeta.repository?.url || '')
          .replace(/^git\+/, '')
          .replace(/\.git$/, '')

      const zhDesc = entry.description?.zh || up?.description?.zh || entry.rationale.zh
      const enDesc = entry.description?.en || up?.description?.en || entry.rationale.en || verMeta.description || ''

      auditedPlugins.push({
        name: entry.name,
        title: entry.title || up?.title || entry.name,
        description: {
          zh: zhDesc,
          en: enDesc,
        },
        author: up?.author || (typeof verMeta.author === 'string' ? verMeta.author : verMeta.author?.name || ''),
        homepage: up?.homepage || verMeta.homepage || '',
        repository: repoUrl ? { url: repoUrl } : undefined,
        metadata: {
          category: entry.category || up?.metadata?.category || 'tools',
          labels: buildLabels(entry),
          keywords: [...entry.industries, entry.trust, ...(entry.offlineReady ? ['offline'] : []), ...(entry.keywords || [])],
          sortKeys: {
            score: entry.score,
          },
          neigong: {
            industries: entry.industries,
            trust: entry.trust,
            offlineReady: entry.offlineReady,
            rationale: entry.rationale,
            sha256,
            tarballSizeBytes: buf.length,
            auditedAt,
            scanSummary: {
              installScripts: scan.installScriptHits,
              secrets: scan.secretHits,
              unauthHttpWarnings: scan.unauthHttpWarningHits,
              unauthHttpCheckScope: 'upstream-disclosure-and-static-text',
            },
          },
        },
        versions: [
          {
            version: latestVer,
            publishTimestamp: publishTs,
            source: { type: 'npm' },
            engines: scan.engines,
            integritySha256: sha256,
          },
        ],
      })
      console.log(`  [PASS] ${entry.name}@${latestVer} (${Math.round(buf.length / 1024)}KB, sha256:${sha256.slice(0, 12)}, ${entry.trust})`)
    } catch (e) {
      reportEntries.push({ name: entry.name, status: 'error', error: e.message })
      console.error(`  [ERR]  ${entry.name}: ${e.message}`)
    }
  }

  const errors = reportEntries.filter(entry => entry.status === 'error')
  if (errors.length) {
    throw new Error(`${errors.length} package audits could not finish. The previous catalog was kept.`)
  }

  // Sort by score descending
  auditedPlugins.sort((a, b) => (b.metadata.sortKeys.score || 0) - (a.metadata.sortKeys.score || 0))
  const passedNames = new Set(auditedPlugins.map((p) => p.name))

  const indexOut = {
    format: 1,
    title: catalog.title,
    description: catalog.description,
    metadata: {
      generatedAt: auditedAt,
      upstreamSource: upstream.url,
      upstreamTotal: upstreamPlugins.length,
      curatedTotal: auditedPlugins.length,
      industries: catalog.industries,
    },
    plugins: auditedPlugins,
  }

  const packsOut = {
    schemaVersion: 1,
    generatedAt: auditedAt,
    industries: catalog.industries,
    packs: catalog.packs.map((pk) => ({
      ...pk,
      plugins: pk.plugins.filter((name) => passedNames.has(name)),
    })),
  }

  const reportOut = {
    generatedAt: auditedAt,
    upstreamBaseline: {
      url: upstream.url,
      total: upstreamPlugins.length,
      unauthenticatedHttpRouteWarnings: upstreamUnauthHttp,
      missingEnginesDeclaration: upstreamMissingEngines,
      themeAndFunCount: upstreamThemeOrFun,
    },
    curatedSummary: {
      candidates: catalog.entries.length,
      passed: auditedPlugins.length,
      rejectedOrFailed: catalog.entries.length - auditedPlugins.length,
      blacklisted: catalog.blacklist.length,
    },
    blacklist: catalog.blacklist,
    entries: reportEntries,
  }

  fs.writeFileSync(path.join(ROOT, 'index.json'), JSON.stringify(indexOut, null, 2) + '\n')
  fs.writeFileSync(path.join(ROOT, 'packs.json'), JSON.stringify(packsOut, null, 2) + '\n')
  fs.writeFileSync(path.join(ROOT, 'audit-report.json'), JSON.stringify(reportOut, null, 2) + '\n')

  // Sync embedded snapshots into platform when inside the monorepo
  const embedDir = path.resolve(ROOT, '../platform/server/internal/registry')
  if (fs.existsSync(embedDir)) {
    fs.writeFileSync(path.join(embedDir, 'neigong_market_index.json'), JSON.stringify(indexOut, null, 2) + '\n')
    fs.writeFileSync(path.join(embedDir, 'neigong_market_packs.json'), JSON.stringify(packsOut, null, 2) + '\n')
    console.log(`Synced embedded snapshots to ${embedDir}`)
  }

  console.log(`\nDone! Generated index.json (${auditedPlugins.length} verified plugins), packs.json (${packsOut.packs.length} industry packs), and audit-report.json.`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
