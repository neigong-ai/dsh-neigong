/**
 * 瀚海数据股份有限公司 — Redmine 6 协同办公平台 (OA) 幂等初始化器
 *
 * 通过 `docker exec -i <containerName> bundle exec rails runner -` 执行 seed-redmine-oa.rb，
 * 配置简体中文界面、部门私密项目、OA 自定义字段、工号账号（含离职锁定账号 vd0177）与审批流程单据。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMPANY } from '../shared/roster.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RUBY_SCRIPT_PATH = path.join(HERE, 'seed-redmine-oa.rb')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForRedmineReady(oaUrl, timeoutMs = 120_000) {
  const base = oaUrl.replace(/\/+$/, '')
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${base}/login`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      })
      if (resp.status >= 200 && resp.status < 400) {
        return
      }
      lastErr = new Error(`HTTP ${resp.status}`)
    } catch (err) {
      lastErr = err
    }
    await sleep(1500)
  }
  throw new Error(`等待 Redmine OA (${base}/login) 就绪超时：${lastErr?.message || '未知错误'}`)
}

export async function seedRedmineOa(options = {}) {
  const oaUrl = (options.oaUrl || process.env.VAST_OA_URL || `http://127.0.0.1:${process.env.VAST_OA_PORT || 18083}`).replace(/\/+$/, '')
  const containerName = options.containerName || process.env.VAST_OA_CONTAINER || 'dsh-poc-vastdb-oa'
  const staffPassword = options.staffPassword || process.env.VAST_STAFF_PASSWORD || COMPANY.staffPassword
  const waitTimeoutMs = Number(options.waitTimeoutMs || 120_000)

  await waitForRedmineReady(oaUrl, waitTimeoutMs)

  const rubyCode = fs.readFileSync(RUBY_SCRIPT_PATH, 'utf8')
  const proc = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      '-e',
      `VAST_STAFF_PASSWORD=${staffPassword}`,
      containerName,
      'bundle',
      'exec',
      'rails',
      'runner',
      '-',
    ],
    {
      input: rubyCode,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      timeout: 180_000,
    },
  )

  if (proc.error) {
    throw new Error(`执行 Redmine OA 初始化失败：${proc.error.message}`)
  }
  if (proc.status !== 0) {
    throw new Error(
      `Redmine OA 初始化脚本退出码 ${proc.status}\nSTDOUT:\n${proc.stdout || ''}\nSTDERR:\n${proc.stderr || ''}`,
    )
  }

  const lines = String(proc.stdout || '').split(/\r?\n/)
  const jsonLine = [...lines].reverse().find((line) => line.startsWith('RESULT_JSON='))
  if (!jsonLine) {
    throw new Error(`Redmine OA 初始化未返回 RESULT_JSON 输出\nSTDOUT:\n${proc.stdout || ''}\nSTDERR:\n${proc.stderr || ''}`)
  }

  const parsed = JSON.parse(jsonLine.slice('RESULT_JSON='.length))
  return {
    ok: true,
    service: 'redmine-oa',
    oaUrl,
    containerName,
    staffPassword,
    ...parsed,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  seedRedmineOa()
    .then((res) => {
      console.log(
        JSON.stringify(
          {
            ok: res.ok,
            oaUrl: res.oaUrl,
            app_title: res.app_title,
            default_language: res.default_language,
            admin_api_key: res.admin_api_key,
            userCount: Object.keys(res.users || {}).length,
            projectCount: Object.keys(res.projects || {}).length,
            issueCount: (res.issues || []).length,
          },
          null,
          2,
        ),
      )
    })
    .catch((err) => {
      console.error('[seed-redmine-oa] FAILED:', err.message)
      process.exit(1)
    })
}
