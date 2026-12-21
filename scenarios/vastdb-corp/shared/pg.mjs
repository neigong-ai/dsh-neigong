import crypto from 'node:crypto'
import { createRequire } from 'node:module'

const req = createRequire('/Users/Four/JobProjects/DSH-NEIGONG/neigong-data/package.json')
const pgMod = req('pg')

export const Pool = pgMod.Pool
export const Client = pgMod.Client

export function sm3Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')
  return crypto.createHash('sm3').update(buf).digest('hex')
}

export function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export function hmacSha256Hex(secret, input) {
  return crypto.createHmac('sha256', String(secret ?? '')).update(Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')).digest('hex')
}

export function parseCookies(req) {
  const out = {}
  const raw = String(req.headers?.cookie || '')
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  }
  return out
}

export function readRawBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (c) => {
      total += c.length
      if (total > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export async function readJsonBody(req, limit = 1024 * 1024) {
  const raw = await readRawBody(req, limit)
  const text = raw.toString('utf8').trim()
  if (!text) return { raw, body: {} }
  try {
    return { raw, body: JSON.parse(text) }
  } catch {
    throw Object.assign(new Error('JSON 请求体格式错误'), { status: 400 })
  }
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

export function sendHtml(res, html, status = 200, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(html)
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
