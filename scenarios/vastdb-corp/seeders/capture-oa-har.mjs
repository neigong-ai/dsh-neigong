/**
 * 瀚海数据股份有限公司 — 协同办公平台 (Redmine 6 OA) 真实会话 HAR 抓包与本地脱敏流水线
 *
 * 执行完整真实登录会话（GET /login -> POST /login -> 带真实 _redmine_session Cookie 与 X-Redmine-API-Key
 * 查询合同用印中心及政企 SLA 总台账），生成标准 HAR 1.2 文件，随后调用 @dsh-neigong/legacy-probe
 * 真实脱敏引擎 sanitizeHarFile 完成本地一键凭据脱敏与零泄露审计。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMPANY } from '../shared/roster.mjs'
import { sanitizeHarFile } from '../../../platform/extensions/official/legacy-probe/lib/sanitize.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_RUNTIME_DIR = path.resolve(HERE, '../.runtime')

function parseSetCookieList(resp) {
  if (typeof resp.headers.getSetCookie === 'function') {
    return resp.headers.getSetCookie()
  }
  const single = resp.headers.get('set-cookie')
  return single ? [single] : []
}

function extractCookieMap(setCookies) {
  const map = new Map()
  for (const raw of setCookies) {
    const first = String(raw || '').split(';')[0]
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (name) map.set(name, value)
  }
  return map
}

function extractAuthenticityToken(html) {
  const text = String(html || '')
  const inputTags = text.match(/<input\b[^>]*>/gi) || []
  for (const tag of inputTags) {
    if (!/\bname\s*=\s*["']authenticity_token["']/i.test(tag)) continue
    const valMatch = tag.match(/\bvalue\s*=\s*["']([^"']+)["']/i)
    if (valMatch && valMatch[1]) return valMatch[1]
  }
  const metaTags = text.match(/<meta\b[^>]*>/gi) || []
  for (const tag of metaTags) {
    if (!/\bname\s*=\s*["']csrf-token["']/i.test(tag)) continue
    const valMatch = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i)
    if (valMatch && valMatch[1]) return valMatch[1]
  }
  return ''
}

function parseQueryString(urlStr) {
  const u = new URL(urlStr)
  const out = []
  for (const [name, value] of u.searchParams.entries()) {
    out.push({ name, value })
  }
  return out
}

function parseCookiesFromHeader(cookieHeader) {
  if (!cookieHeader) return []
  return String(cookieHeader)
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const idx = part.indexOf('=')
      if (idx === -1) return { name: part, value: '' }
      return { name: part.slice(0, idx).trim(), value: part.slice(idx + 1).trim() }
    })
}

async function performAndRecord({ method, url, headers = {}, body = null, mimeType = null, formParams = null }) {
  const startedDateTime = new Date().toISOString()
  const t0 = performance.now()

  const reqHeadersObj = {
    'User-Agent': 'VastDB-OA-Browser/1.0 Chrome/131.0.0.0',
    ...headers,
  }
  if (mimeType && !reqHeadersObj['Content-Type']) {
    reqHeadersObj['Content-Type'] = mimeType
  }

  const resp = await fetch(url, {
    method,
    headers: reqHeadersObj,
    body: body ?? undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  })

  const responseText = await resp.text()
  const elapsedMs = Math.max(1, Math.round(performance.now() - t0))

  const reqHeaderList = Object.entries(reqHeadersObj).map(([name, value]) => ({
    name,
    value: String(value),
  }))

  const setCookies = parseSetCookieList(resp)
  const resHeaderList = []
  for (const [name, value] of resp.headers.entries()) {
    if (name.toLowerCase() === 'set-cookie') continue
    resHeaderList.push({ name, value })
  }
  for (const sc of setCookies) {
    resHeaderList.push({ name: 'Set-Cookie', value: sc })
  }

  const resCookies = [...extractCookieMap(setCookies).entries()].map(([name, value]) => ({
    name,
    value,
  }))
  const resMimeType = resp.headers.get('content-type') || 'application/octet-stream'

  const entry = {
    pageref: 'page_oa_workflow',
    startedDateTime,
    time: elapsedMs,
    request: {
      method: method.toUpperCase(),
      url,
      httpVersion: 'HTTP/1.1',
      cookies: parseCookiesFromHeader(reqHeadersObj.Cookie || reqHeadersObj.cookie),
      headers: reqHeaderList,
      queryString: parseQueryString(url),
      headersSize: -1,
      bodySize: body ? Buffer.byteLength(body, 'utf8') : 0,
      ...(body
        ? {
            postData: {
              mimeType: mimeType || 'text/plain',
              text: body,
              ...(formParams ? { params: formParams } : {}),
            },
          }
        : {}),
    },
    response: {
      status: resp.status,
      statusText: resp.statusText || '',
      httpVersion: 'HTTP/1.1',
      cookies: resCookies,
      headers: resHeaderList,
      content: {
        size: Buffer.byteLength(responseText, 'utf8'),
        mimeType: resMimeType,
        text: responseText,
      },
      redirectURL: resp.headers.get('location') || '',
      headersSize: -1,
      bodySize: Buffer.byteLength(responseText, 'utf8'),
    },
    cache: {},
    timings: {
      blocked: 0,
      dns: 0,
      connect: 1,
      send: 1,
      wait: Math.max(0, elapsedMs - 2),
      receive: 0,
      ssl: -1,
    },
  }

  return { resp, responseText, setCookies, entry }
}

async function resolveApiKeyViaSession(oaUrl, sessionCookie) {
  const resp = await fetch(`${oaUrl}/my/api_key`, {
    method: 'GET',
    headers: {
      Cookie: `_redmine_session=${sessionCookie}`,
      Accept: 'text/html,application/xhtml+xml,text/javascript,*/*',
      'X-Requested-With': 'XMLHttpRequest',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  if (resp.status !== 200) return ''
  const text = await resp.text()
  const match = text.match(/([0-9a-f]{40})/i)
  return match ? match[1] : ''
}

export async function captureAndSanitizeOaHar(options = {}) {
  const oaUrl = (options.oaUrl || process.env.VAST_OA_URL || `http://127.0.0.1:${process.env.VAST_OA_PORT || 18083}`).replace(/\/+$/, '')
  const login = options.login || process.env.VAST_OA_CAPTURE_LOGIN || 'vd0108'
  const password = options.password || process.env.VAST_STAFF_PASSWORD || COMPANY.staffPassword
  const rawHarPath = path.resolve(
    options.rawHarPath || process.env.VAST_OA_RAW_HAR || path.join(DEFAULT_RUNTIME_DIR, 'oa-capture.raw.har'),
  )
  const sanitizedHarPath = path.resolve(
    options.sanitizedHarPath ||
      process.env.VAST_OA_SANITIZED_HAR ||
      path.join(DEFAULT_RUNTIME_DIR, 'oa-capture.sanitized.har'),
  )

  const entries = []

  // Step 1: GET /login — 获取真实 CSRF authenticity_token 与初始 _redmine_session Cookie
  const step1 = await performAndRecord({
    method: 'GET',
    url: `${oaUrl}/login`,
    headers: { Accept: 'text/html,application/xhtml+xml' },
  })
  if (step1.resp.status !== 200) {
    throw new Error(`GET ${oaUrl}/login 失败，状态码：${step1.resp.status}`)
  }
  entries.push(step1.entry)

  const authenticityToken = extractAuthenticityToken(step1.responseText)
  if (!authenticityToken) {
    throw new Error('未能从 Redmine OA 登录页提取 authenticity_token')
  }
  const initCookies = extractCookieMap(step1.setCookies)
  const initialSession = initCookies.get('_redmine_session') || ''
  if (!initialSession) {
    throw new Error('未能从 Redmine OA 登录页 Set-Cookie 提取 _redmine_session')
  }

  // Step 2: POST /login — 真实表单登录换取已认证的 _redmine_session Cookie
  const formPairs = [
    { name: 'authenticity_token', value: authenticityToken },
    { name: 'username', value: login },
    { name: 'password', value: password },
    { name: 'login', value: '登录' },
  ]
  const formBody = new URLSearchParams(formPairs.map((p) => [p.name, p.value])).toString()
  const step2 = await performAndRecord({
    method: 'POST',
    url: `${oaUrl}/login`,
    headers: {
      Cookie: `_redmine_session=${initialSession}`,
      Accept: 'text/html,application/xhtml+xml',
      Origin: oaUrl,
      Referer: `${oaUrl}/login`,
    },
    mimeType: 'application/x-www-form-urlencoded',
    body: formBody,
    formParams: formPairs,
  })
  if (step2.resp.status !== 302) {
    throw new Error(`POST ${oaUrl}/login 登录未重定向成功（期望 302，实际 ${step2.resp.status}）`)
  }
  entries.push(step2.entry)

  const authedCookies = extractCookieMap(step2.setCookies)
  const authedSession = authedCookies.get('_redmine_session') || initialSession

  let effectiveApiKey = options.apiKey || process.env.VAST_OA_API_KEY || ''
  if (!effectiveApiKey) {
    effectiveApiKey = await resolveApiKeyViaSession(oaUrl, authedSession)
  }

  // Step 3: GET /projects/oa-seal/issues.json?limit=10 — 同时携带真实 Cookie 与 X-Redmine-API-Key
  const step3Headers = {
    Cookie: `_redmine_session=${authedSession}`,
    Accept: 'application/json',
  }
  if (effectiveApiKey) {
    step3Headers['X-Redmine-API-Key'] = effectiveApiKey
  }
  const step3 = await performAndRecord({
    method: 'GET',
    url: `${oaUrl}/projects/oa-seal/issues.json?limit=10`,
    headers: step3Headers,
  })
  if (step3.resp.status !== 200) {
    throw new Error(`GET /projects/oa-seal/issues.json 失败，状态码：${step3.resp.status}`)
  }
  entries.push(step3.entry)

  // Step 4: GET /projects/oa-sla/issues — 纯浏览器 Cookie 会话访问政企 SLA 总台账网页
  const step4 = await performAndRecord({
    method: 'GET',
    url: `${oaUrl}/projects/oa-sla/issues`,
    headers: {
      Cookie: `_redmine_session=${authedSession}`,
      Accept: 'text/html,application/xhtml+xml',
    },
  })
  if (step4.resp.status !== 200) {
    throw new Error(`GET /projects/oa-sla/issues 失败，状态码：${step4.resp.status}`)
  }
  entries.push(step4.entry)

  // 组装标准 HAR 1.2 文档并写入 rawHarPath
  const harDoc = {
    log: {
      version: '1.2',
      creator: {
        name: '瀚海数据协同办公平台协议勘测采集器',
        version: '1.0.0',
      },
      pages: [
        {
          startedDateTime: entries[0].startedDateTime,
          id: 'page_oa_workflow',
          title: '瀚海数据协同办公平台 (OA) — 合同用印与客户SLA采集会话',
          pageTimings: { onContentLoad: 120, onLoad: 240 },
        },
      ],
      entries,
    },
  }

  fs.mkdirSync(path.dirname(rawHarPath), { recursive: true })
  fs.writeFileSync(rawHarPath, `${JSON.stringify(harDoc, null, 2)}\n`, 'utf8')

  // 调用真实的 @dsh-neigong/legacy-probe 脱敏引擎
  const sanitizeRes = sanitizeHarFile(rawHarPath, {
    outputPath: sanitizedHarPath,
  })

  const sanitizedText = fs.readFileSync(sanitizedHarPath, 'utf8')
  const rawSessionLeaked = Boolean(
    (authedSession && sanitizedText.includes(authedSession)) ||
      (initialSession && sanitizedText.includes(initialSession)),
  )
  const apiKeyLeaked = Boolean(effectiveApiKey && sanitizedText.includes(effectiveApiKey))
  const passwordLeaked = Boolean(password && sanitizedText.includes(password))

  if (rawSessionLeaked || apiKeyLeaked || passwordLeaked) {
    throw new Error(
      `HAR 脱敏审计未通过：rawSessionLeaked=${rawSessionLeaked}, apiKeyLeaked=${apiKeyLeaked}, passwordLeaked=${passwordLeaked}`,
    )
  }

  return {
    ok: true,
    oaUrl,
    login,
    rawHarPath,
    sanitizedHarPath: sanitizeRes.outputPath,
    rawSessionLeaked,
    apiKeyLeaked,
    passwordLeaked,
    entryCount: entries.length,
    summary: sanitizeRes.summary,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  captureAndSanitizeOaHar()
    .then((res) => {
      console.log(JSON.stringify(res, null, 2))
    })
    .catch((err) => {
      console.error('[capture-oa-har] FAILED:', err.message)
      process.exit(1)
    })
}
