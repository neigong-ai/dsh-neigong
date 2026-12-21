#!/usr/bin/env node
/**
 * 瀚海数据股份有限公司（VastDB Tech）全真实企业系统联合 POC 一键编排器（零自写 Mock 网页）。
 *
 * 子命令：
 *   node scenarios/vastdb-corp/cli.mjs up        拉起官方容器 + 灌数 + 启单二进制内功台与子系统 + 完成全量纳管
 *   node scenarios/vastdb-corp/cli.mjs status    检查全部容器、进程、内置适配器与企业连接健康状态
 *   node scenarios/vastdb-corp/cli.mjs seed-apps 发布/更新官方跨系统业务工作台微应用（rd-sla-copilot / finance-guard）
 *   node scenarios/vastdb-corp/cli.mjs bind-im   一键接入真实企业微信智能机器人或飞书机器人
 *   node scenarios/vastdb-corp/cli.mjs sync-wecom 一键执行全员企微个人号自动对齐（花名册 / CSV / 企微通讯录 API）
 *   node scenarios/vastdb-corp/cli.mjs down      优雅停止全部后台进程并清理隔离 Docker 栈
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { COMPANY, DEPARTMENTS, EMPLOYEES, SPOTLIGHT_EMPLOYEES } from './shared/roster.mjs';
import { seedNeigongData } from './seeders/seed-neigong-data.mjs';
import { seedNeigongHr } from './seeders/seed-neigong-hr.mjs';
import { seedOdooErp } from './seeders/seed-odoo-erp.mjs';
import { seedRedmineOa } from './seeders/seed-redmine-oa.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const RUNTIME_DIR = path.join(HERE, '.runtime');
const BIN_DIR = path.join(RUNTIME_DIR, 'bin');
const LOG_DIR = path.join(RUNTIME_DIR, 'logs');
const DSH_DATA_DIR = path.join(RUNTIME_DIR, 'dsh-data');
const DATA_UPLOADS_DIR = path.join(RUNTIME_DIR, 'data-uploads');
const HR_UPLOADS_DIR = path.join(RUNTIME_DIR, 'hr-uploads');
const STATE_FILE = path.join(RUNTIME_DIR, 'state.json');
const PIDS_FILE = path.join(RUNTIME_DIR, 'pids.json');
const COMPOSE_FILE = path.join(HERE, 'docker-compose.yml');

const PORTS = {
  pg: Number(process.env.VAST_PG_PORT || 15439),
  odoo: Number(process.env.VAST_ODOO_PORT || 18069),
  oa: Number(process.env.VAST_OA_PORT || 18083),
  dsh: Number(process.env.VAST_DSH_PORT || 18180),
  data: Number(process.env.VAST_DATA_PORT || 18184),
  hr: Number(process.env.VAST_HR_PORT || 18185),
};

const PG_PASS = process.env.VAST_PG_PASSWORD || 'vastdb_poc_pg';
const TAPD_WORKSPACE_ID = process.env.TAPD_WORKSPACE_ID || '39701375';
const TAPD_BASE_URL = process.env.TAPD_BASE_URL || 'https://api.tapd.cn';

const URLS = {
  dsh: `http://127.0.0.1:${PORTS.dsh}`,
  data: `http://127.0.0.1:${PORTS.data}`,
  hr: `http://127.0.0.1:${PORTS.hr}`,
  odoo: `http://127.0.0.1:${PORTS.odoo}`,
  oa: `http://127.0.0.1:${PORTS.oa}`,
  // 单二进制内嵌官方适配器端点（零独立适配进程）
  tapdAdapter: `http://127.0.0.1:${PORTS.dsh}/builtin-adapters/tapd`,
  odooAdapter: `http://127.0.0.1:${PORTS.dsh}/builtin-adapters/odoo-erp`,
  oaAdapter: `http://127.0.0.1:${PORTS.dsh}/builtin-adapters/redmine`,
};

const DB_URLS = {
  neigong: `postgres://postgres:${PG_PASS}@127.0.0.1:${PORTS.pg}/vast_neigong?sslmode=disable`,
  data: `postgres://postgres:${PG_PASS}@127.0.0.1:${PORTS.pg}/vast_data`,
  hr: `postgres://postgres:${PG_PASS}@127.0.0.1:${PORTS.pg}/vast_hr`,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadLocalEnv() {
  const envPath = path.join(HERE, '.env.local');
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function resolveEnv(key, localEnv) {
  return (process.env[key] || localEnv[key] || '').trim();
}

function resolveTapdToken(localEnv) {
  const direct = resolveEnv('TAPD_TOKEN', localEnv);
  if (direct) return direct;
  const user = resolveEnv('TAPD_API_USER', localEnv);
  const pass = resolveEnv('TAPD_API_PASSWORD', localEnv);
  if (user && pass) return `${user}:${pass}`;
  const fish = spawnSync('fish', ['-c', 'echo $TAPD_TOKEN'], { encoding: 'utf8' });
  if (fish.status === 0 && fish.stdout.trim()) return fish.stdout.trim();
  return '';
}

function runCmd(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}\n${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

async function waitHTTP(url, label, { timeoutMs = 60000, acceptStatuses = [200] } = {}) {
  const start = Date.now();
  let lastErr = '';
  while (Date.now() - start < timeoutMs) {
    try {
      const resp = await fetch(url, { redirect: 'manual' });
      if (acceptStatuses.includes(resp.status)) return resp.status;
      lastErr = `HTTP ${resp.status}`;
    } catch (e) {
      lastErr = e.message;
    }
    await sleep(400);
  }
  throw new Error(`Timeout waiting for ${label} at ${url} (${lastErr})`);
}

class CookieClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.cookies = new Map();
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  storeCookies(resp) {
    const raw = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
    for (const sc of raw) {
      const pair = sc.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (v) this.cookies.set(k, v);
    }
  }
  async req(method, p, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    const ck = this.cookieHeader();
    if (ck) headers.Cookie = ck;
    let payload;
    if (body !== undefined && body !== null) {
      if (body instanceof FormData || body instanceof Uint8Array || Buffer.isBuffer(body)) {
        payload = body;
      } else {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
    }
    const resp = await fetch(`${this.baseUrl}${p}`, { method, headers, body: payload });
    this.storeCookies(resp);
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-json */
    }
    return { status: resp.status, text, json };
  }
}

function readPids() {
  if (!fs.existsSync(PIDS_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(PIDS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writePids(pids) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  fs.writeFileSync(PIDS_FILE, JSON.stringify(pids, null, 2), { mode: 0o600 });
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopDaemons() {
  const pids = readPids();
  for (const [name, pid] of Object.entries(pids)) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGTERM');
        console.log(`  - 已发送停止信号: ${name} (pid=${pid})`);
      } catch {
        /* already gone */
      }
    }
  }
  if (fs.existsSync(PIDS_FILE)) fs.unlinkSync(PIDS_FILE);
}

function spawnDaemon(name, cmd, args, env, pids) {
  if (pids[name] && isPidAlive(pids[name])) {
    try {
      process.kill(pids[name], 'SIGTERM');
    } catch {
      /* ignore */
    }
  }
  const logPath = path.join(LOG_DIR, `${name}.log`);
  const fd = fs.openSync(logPath, 'w');
  const child = spawn(cmd, args, {
    env: { ...process.env, ...env },
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);
  pids[name] = child.pid;
  writePids(pids);
  return child.pid;
}

function resolveDshBinary() {
  const runtimeBin = path.join(BIN_DIR, 'dsh-neigong');
  if (fs.existsSync(runtimeBin)) return runtimeBin;
  const distBin = path.join(ROOT, 'platform/dist/dsh-neigong');
  if (fs.existsSync(distBin)) return distBin;
  throw new Error(`未找到 dsh-neigong 单二进制（${runtimeBin} 或 ${distBin}），请先在 platform/ 目录执行 make build`);
}

function packHrApp() {
  const hrAppDir = path.join(ROOT, 'neigong-hr/neigong-app');
  const out = runCmd('npm', ['pack', '--pack-destination', RUNTIME_DIR], { cwd: hrAppDir }).trim();
  const filename = out.split(/\r?\n/).pop().trim();
  return path.join(RUNTIME_DIR, filename);
}

async function ensureDepartments(admin) {
  const existingRes = await admin.req('GET', '/api/org/directory');
  const existingList = Array.isArray(existingRes.json?.departments)
    ? existingRes.json.departments
    : Array.isArray(existingRes.json)
      ? existingRes.json
      : [];
  const byName = new Map(existingList.map((d) => [d.name, d]));
  const map = {};
  for (const d of DEPARTMENTS) {
    if (byName.has(d.name)) {
      map[d.name] = byName.get(d.name).id;
      continue;
    }
    const r = await admin.req('POST', '/api/admin/org/departments', { name: d.name });
    if (r.status === 201 || r.status === 200) {
      map[d.name] = r.json?.id ?? r.json?.department?.id;
    } else if (r.status === 409) {
      // already exists
    } else {
      throw new Error(`创建部门 ${d.name} 失败: HTTP ${r.status} ${r.text}`);
    }
  }
  const after = await admin.req('GET', '/api/org/directory');
  const afterList = Array.isArray(after.json?.departments)
    ? after.json.departments
    : Array.isArray(after.json)
      ? after.json
      : [];
  for (const d of afterList) {
    map[d.name] = d.id;
  }
  return map;
}

async function ensureUsers(admin, deptMap) {
  const listRes = await admin.req('GET', '/api/admin/users');
  const existingList = Array.isArray(listRes.json?.users)
    ? listRes.json.users
    : Array.isArray(listRes.json)
      ? listRes.json
      : [];
  const byUsername = new Map(existingList.map((u) => [u.username, u]));

  for (const emp of EMPLOYEES) {
    if (byUsername.has(emp.username)) {
      const existing = byUsername.get(emp.username);
      if (emp.username === 'zhanghan') {
        // Ensure bootstrap admin has full enterprise profile & primary department
        await admin.req('PATCH', `/api/admin/users/${existing.id}`, {
          display_name: emp.fullName,
          email: emp.email,
          department: emp.department,
        });
        if (deptMap[emp.department]) {
          await admin.req('PUT', `/api/admin/org/users/${existing.id}/appointments`, {
            appointments: [{ department_id: deptMap[emp.department], is_primary: true, is_lead: true, can_review: true, title: emp.title }],
          });
        }
      }
      continue;
    }
    const r = await admin.req('POST', '/api/admin/users', {
      username: emp.username,
      password: emp.isAdmin ? COMPANY.adminPassword : COMPANY.staffPassword,
      display_name: emp.fullName,
      email: emp.email,
      department: emp.department || '',
    });
    if (r.status !== 201 && r.status !== 200) {
      throw new Error(`创建员工 ${emp.username} 失败: HTTP ${r.status} ${r.text}`);
    }
    const createdId = r.json?.id ?? r.json?.user?.id;
    if (createdId && emp.department && deptMap[emp.department]) {
      await admin.req('PUT', `/api/admin/org/users/${createdId}/appointments`, {
        appointments: [
          {
            department_id: deptMap[emp.department],
            is_primary: true,
            is_lead: Boolean(emp.canReview),
            can_review: Boolean(emp.canReview),
            title: emp.title,
          },
        ],
      });
    }
  }

  const finalRes = await admin.req('GET', '/api/admin/users');
  const finalList = Array.isArray(finalRes.json?.users)
    ? finalRes.json.users
    : Array.isArray(finalRes.json)
      ? finalRes.json
      : [];
  return new Map(finalList.map((u) => [u.username, u]));
}

async function listHubConnections(admin) {
  const r = await admin.req('GET', '/api/hub?kind=connection');
  const list = Array.isArray(r.json?.items)
    ? r.json.items
    : Array.isArray(r.json?.assets)
      ? r.json.assets
      : Array.isArray(r.json)
        ? r.json
        : [];
  return new Map(list.map((a) => [a.slug, a]));
}

async function ensureExtensionConn(admin, { slug, serviceUrl, secret, config, enableWriteTools = [] }) {
  const existing = await listHubConnections(admin);
  const prev = existing.get(slug);
  let assetId = prev?.id;
  const currentServiceUrl = prev?.spec?.extension?.service_url || '';
  if (!assetId || currentServiceUrl !== serviceUrl) {
    const r = await admin.req('POST', '/api/admin/extensions/install', {
      service_url: serviceUrl,
      slug,
      secret,
      config,
      confirm: Boolean(assetId),
    });
    if (r.status !== 201 && r.status !== 200) {
      throw new Error(`安装/升级扩展连接 ${slug} 失败: HTTP ${r.status} ${r.text}`);
    }
    assetId = r.json?.asset?.id ?? r.json?.id ?? assetId;
  }
  const p = await admin.req('PATCH', `/api/hub/${assetId}`, { delivery: 'auto', scope: { all: true } });
  if (p.status !== 200) {
    throw new Error(`配置连接 ${slug} delivery=auto 失败: HTTP ${p.status} ${p.text}`);
  }
  for (const toolName of enableWriteTools) {
    const t = await admin.req('PATCH', `/api/admin/connections/${assetId}/tools/${toolName}`, { enabled: true });
    if (t.status !== 204 && t.status !== 200) {
      throw new Error(`启用连接 ${slug} 写工具 ${toolName} 失败: HTTP ${t.status} ${t.text}`);
    }
  }
  return assetId;
}

async function seedOfficialWorkstationApps(admin) {
  const listRes = await admin.req('GET', '/api/hub?kind=app');
  const existingApps = Array.isArray(listRes.json?.assets)
    ? listRes.json.assets
    : Array.isArray(listRes.json?.items)
      ? listRes.json.items
      : Array.isArray(listRes.json)
        ? listRes.json
        : [];
  const bySlug = new Map(existingApps.map((a) => [a.slug, a]));

  const apps = [
    {
      slug: 'rd-sla-copilot',
      spec: {
        title: '研发缺陷与客户 SLA 联合工作台',
        description:
          '跨腾讯 TAPD 与 Redmine 协同 OA 的研运联动工作台：实名对齐员工双系统身份，实时聚合本人名下缺陷与白金客户 SLA 工单，支持一键 AI 溯源排障与四段式回写。',
        icon: '🛠️',
        launch: 'dedicated',
        web: true,
        connections: ['tapd-prod', 'legacy-oa'],
        persona:
          '你是瀚海数据研发与客户 SLA 协同专家。你同时连接真实腾讯 TAPD（tapd-prod）与 Redmine 客户工单系统（legacy-oa），所有操作均以当前员工实名身份运行。请优先调用只读工具核查缺陷详情、评论与关联客户工单，按客户 SLA 等级与严重程度排出处理优先级；需要回写 TAPD 评论或更新状态前必须先给出草稿并等待写前二次确认。',
        starters: [
          '梳理我当前在 TAPD 名下的高优缺陷，并对照 Redmine 客户 SLA 工单给出今日修复优先级排序',
          '排查江苏移动与银行客户白金 SLA 工单对应的内核缺陷与当前阻塞点',
          '总结本周研发缺陷处置进度与待跨部门协同的客户工单，更新到右侧 AI 看板',
        ],
        workbench: {
          panes: [
            {
              id: 'rd-sla-main',
              type: 'panel',
              title: '研发与 SLA 联合指挥台',
              widgets: [
                {
                  type: 'metric',
                  width: 'half',
                  title: '我的 TAPD 待处理缺陷',
                  source: { connection: 'tapd-prod', tool: 'list_bugs', args: { assigned_to_me: true, limit: 50 } },
                  field: 'count',
                  format: 'number',
                },
                {
                  type: 'metric',
                  width: 'half',
                  title: '可见 OA / 客户 SLA 工单',
                  source: { connection: 'legacy-oa', tool: 'list_issues', args: { status_id: 'open', limit: 50 } },
                  field: 'total_count',
                  format: 'number',
                },
                {
                  type: 'table',
                  width: 'full',
                  title: 'TAPD 实时缺陷列表（本人名下）',
                  source: { connection: 'tapd-prod', tool: 'list_bugs', args: { assigned_to_me: true, limit: 20 } },
                  rows: 'bugs',
                  columns: [
                    { field: 'id', title: '缺陷 ID' },
                    { field: 'title', title: '缺陷标题' },
                    { field: 'severity', title: '严重程度', format: 'status' },
                    { field: 'status', title: '状态', format: 'status' },
                    { field: 'current_owner', title: '当前处理人' },
                    { field: 'modified', title: '更新时间' },
                  ],
                  detail: [
                    { field: 'module', title: '所属模块' },
                    { field: 'priority', title: '优先级' },
                    { field: 'reporter', title: '创建人' },
                    { field: 'description', title: '缺陷摘要' },
                  ],
                  row_actions: [
                    {
                      label: 'AI 溯源排障',
                      prompt:
                        '请调用 tapd-prod.get_bug 查看缺陷 {{row.id}}（{{row.title}}）完整上下文，并核对 legacy-oa 是否存在关联客户 SLA 工单，给出根因分析与处置建议。',
                    },
                    {
                      label: '草拟四段式回复',
                      prompt:
                        '针对 TAPD 缺陷 {{row.id}}（{{row.title}}），请先读取详情并按【问题原因 / 解决思路 / 影响模块 / 回归注意】起草评论，待我确认后再回写 TAPD。',
                    },
                  ],
                },
                {
                  type: 'table',
                  width: 'full',
                  title: 'Redmine 客户 SLA 与协作工单',
                  source: { connection: 'legacy-oa', tool: 'list_issues', args: { status_id: 'open', limit: 20 } },
                  rows: 'issues',
                  columns: [
                    { field: 'id', title: '工单 #' },
                    { field: 'project.name', title: '所属项目' },
                    { field: 'subject', title: '工单主题' },
                    { field: 'priority.name', title: '优先级', format: 'status' },
                    { field: 'status.name', title: '状态', format: 'status' },
                    { field: 'updated_on', title: '更新时间' },
                  ],
                  detail: [
                    { field: 'author.name', title: '发起人' },
                    { field: 'assigned_to.name', title: '负责人' },
                    { field: 'description', title: '工单说明' },
                  ],
                  row_actions: [
                    {
                      label: '关联研发缺陷',
                      prompt:
                        '请分析 Redmine 工单 #{{row.id}}（{{row.subject}}），在 TAPD 中检索关联缺陷并给出客户侧响应与研发排期建议。',
                    },
                  ],
                },
                {
                  type: 'actions',
                  width: 'half',
                  title: '高频研运联动',
                  actions: [
                    {
                      label: '生成今日排障优先级',
                      prompt:
                        '综合我在 TAPD 名下的缺陷和 Redmine 打开的客户 SLA 工单，按客户 SLA 等级与严重程度排出今日 TOP5 处理顺序并写入 AI 看板。',
                    },
                    {
                      label: '核验双系统身份对齐',
                      prompt: '分别调用 tapd-prod.whoami 和 legacy-oa.whoami 核验我当前的实名身份对齐状态。',
                    },
                  ],
                },
                { type: 'board', width: 'half', title: 'AI 协同处置看板' },
              ],
            },
          ],
        },
      },
    },
    {
      slug: 'finance-guard',
      spec: {
        title: '业财风控与预算预警工作台',
        description:
          '基于官方内置 Odoo ERP 连接器与经营数仓的业财协同驾驶舱：按员工实时部门自动执行行级数据隔离，实时监控 85% 预算预警红线、逾期应收账款与差旅报销合规预审。',
        icon: '📊',
        launch: 'dedicated',
        web: true,
        connections: ['odoo-finance-erp', 'neigong-data-bi'],
        persona:
          '你是瀚海数据业财风控与预算合规助手。所有查询严格遵循当前员工所属部门的行级权限隔离，绝不越权窥探其他部门财务数据。分析预算时重点标注触达 85% 预警红线的科目；受理差旅报销前必须核对 2026 差旅住宿上限标准与部门预算水位，再在员工确认后提交 Odoo 草稿。',
        starters: [
          '汇总我所在部门当前所有未结应收账款与逾期风险，并列出催收优先级',
          '检查本部门各项预算执行率，哪些科目已经触发 85% 预警红线？',
          '我要提交一笔南京出差 3 晚、每晚 680 元住宿的报销单，请先按公司制度与部门预算做合规预审',
        ],
        workbench: {
          panes: [
            {
              id: 'finance-main',
              type: 'panel',
              title: '业财风控与预算驾驶舱',
              widgets: [
                {
                  type: 'metric',
                  width: 'third',
                  title: '本部门未结应收总额（万元）',
                  source: { connection: 'odoo-finance-erp', tool: 'query_receivables', args: { overdue_only: false } },
                  field: 'total_residual_wan',
                  format: 'number',
                },
                {
                  type: 'metric',
                  width: 'third',
                  title: '逾期 90 天+ 风险单数',
                  source: {
                    connection: 'odoo-finance-erp',
                    tool: 'query_receivables',
                    args: { overdue_only: true, min_overdue_days: 90 },
                  },
                  field: 'count',
                  format: 'number',
                },
                {
                  type: 'metric',
                  width: 'third',
                  title: '纳管预算科目数',
                  source: { connection: 'odoo-finance-erp', tool: 'query_budgets', args: {} },
                  field: 'count',
                  format: 'number',
                },
                {
                  type: 'chart',
                  width: 'full',
                  title: '部门预算额度 vs 已执行（万元）',
                  chart: 'bar',
                  source: { connection: 'odoo-finance-erp', tool: 'query_budgets', args: {} },
                  rows: 'budgets',
                  x: 'category',
                  y: [
                    { field: 'budget_wan', title: '年度预算(万)', format: 'number' },
                    { field: 'used_wan', title: '已执行(万)', format: 'number' },
                  ],
                },
                {
                  type: 'table',
                  width: 'full',
                  title: '部门预算执行与 85% 红线监控',
                  source: { connection: 'odoo-finance-erp', tool: 'query_budgets', args: {} },
                  rows: 'budgets',
                  columns: [
                    { field: 'code', title: '预算编码' },
                    { field: 'name', title: '预算科目' },
                    { field: 'department', title: '所属部门' },
                    { field: 'budget_wan', title: '年度预算(万)', format: 'number' },
                    { field: 'used_wan', title: '已执行(万)', format: 'number' },
                    { field: 'usage_pct', title: '执行率(%)', format: 'number' },
                  ],
                  row_actions: [
                    {
                      label: '红线合规诊断',
                      prompt:
                        '请分析预算科目 {{row.name}}（编码 {{row.code}}，执行率 {{row.usage_pct}}%）的支出风险，对照 85% 预算预警红线给出审批加签与控费建议。',
                    },
                  ],
                },
                {
                  type: 'table',
                  width: 'full',
                  title: '应收账款与逾期催收台账（部门隔离）',
                  source: { connection: 'odoo-finance-erp', tool: 'query_receivables', args: { overdue_only: true } },
                  rows: 'rows',
                  columns: [
                    { field: 'invoice_no', title: '发票号' },
                    { field: 'customer_name', title: '客户名称' },
                    { field: 'contract_no', title: '合同编号' },
                    { field: 'amount_residual_wan', title: '未收金额(万)', format: 'number' },
                    { field: 'overdue_days', title: '逾期天数', format: 'number' },
                    { field: 'invoice_date_due', title: '到期日' },
                  ],
                  detail: [
                    { field: 'department', title: '归属部门' },
                    { field: 'customer_short', title: '客户简称' },
                    { field: 'payment_state', title: '收款状态' },
                  ],
                  row_actions: [
                    {
                      label: '生成催收方案',
                      prompt:
                        '针对客户 {{row.customer_name}} 逾期 {{row.overdue_days}} 天的未结应收 {{row.invoice_no}}（合同 {{row.contract_no}}，未收 {{row.amount_residual_wan}} 万元），请结合合同履约情况起草分级催收函与内部预警摘要。',
                    },
                  ],
                },
                {
                  type: 'form',
                  width: 'half',
                  title: '差旅报销合规预审与草稿提报',
                  fields: [
                    {
                      name: 'city',
                      label: '出差城市',
                      kind: 'select',
                      required: true,
                      options: ['北京', '上海', '深圳', '南京', '杭州', '苏州', '成都', '武汉'],
                    },
                    { name: 'nights', label: '住宿晚数', kind: 'number', required: true },
                    { name: 'hotel_nightly_yuan', label: '每晚住宿费（元）', kind: 'number', required: true },
                    { name: 'oa_travel_no', label: 'OA 出差单号', kind: 'text' },
                    { name: 'reason', label: '出差事由', kind: 'text' },
                  ],
                  submit: {
                    label: 'AI 合规预审提报',
                    prompt:
                      '请为我合规预审并在我确认后提交 Odoo 差旅报销草稿：出差城市 {{form.city}}，住宿 {{form.nights}} 晚，每晚 {{form.hotel_nightly_yuan}} 元，OA单号 {{form.oa_travel_no}}，事由 {{form.reason}}。请先核对 2026 差旅住宿上限与本部门 85% 预算红线，再触发写操作二次确认。',
                  },
                },
                { type: 'board', width: 'half', title: '业财合规分析看板' },
              ],
            },
          ],
        },
      },
    },
  ];

  const dirRes = await admin.req('GET', '/api/org/directory');
  const deptList = Array.isArray(dirRes.json?.departments)
    ? dirRes.json.departments
    : Array.isArray(dirRes.json)
      ? dirRes.json
      : [];
  const allDeptRules = deptList
    .filter((d) => d && typeof d.id === 'number')
    .map((d) => ({ department_id: d.id, include_descendants: true }));

  const out = {};
  for (const item of apps) {
    const prev = bySlug.get(item.slug);
    let assetId;
    let version = 1;
    if (!prev) {
      const r = await admin.req('POST', '/api/hub', {
        kind: 'app',
        slug: item.slug,
        delivery: 'auto',
        scope: { all: true },
        spec: item.spec,
      });
      if (r.status !== 201 && r.status !== 200) {
        throw new Error(`创建业务工作台微应用 ${item.slug} 失败: HTTP ${r.status} ${r.text}`);
      }
      assetId = r.json?.asset?.id ?? r.json?.id;
      version = 1;
    } else {
      assetId = prev.id;
      const v = await admin.req('POST', `/api/hub/${prev.id}/versions`, {
        spec: item.spec,
        reuse_draft: true,
      });
      if (v.status !== 201 && v.status !== 200) {
        throw new Error(`更新业务工作台微应用 ${item.slug} 版本失败: HTTP ${v.status} ${v.text}`);
      }
      version = v.json?.version ?? (prev.live_version ? prev.live_version + 1 : 2);
    }
    const sub = await admin.req('POST', `/api/hub/${assetId}/submit`, { version });
    if (sub.status !== 200) {
      throw new Error(`提交微应用 ${item.slug} v${version} 审核失败: HTTP ${sub.status} ${sub.text}`);
    }
    const rev = await admin.req('POST', `/api/org/app-reviews/${assetId}`, {
      version,
      approve: true,
      note: '官方跨系统业务工作台审核通过，面向全公司部门上线',
      department_rules: allDeptRules,
    });
    if (rev.status !== 200) {
      throw new Error(`审核发布微应用 ${item.slug} v${version} 失败: HTTP ${rev.status} ${rev.text}`);
    }
    out[item.slug] = assetId;
  }
  return out;
}

async function ensureMcpConn(admin, { slug, title, description, url, audience, enableWriteTools = [] }) {
  const existing = await listHubConnections(admin);
  let assetId = existing.get(slug)?.id;
  if (!assetId) {
    const r = await admin.req('POST', '/api/hub', {
      kind: 'connection',
      slug,
      delivery: 'auto',
      scope: { all: true },
      spec: {
        title,
        description,
        type: 'mcp',
        url,
        auth: { type: 'none' },
        user_auth: { mode: 'ee_jwt', audience, claims: ['dept', 'roles', 'idp_sub'] },
      },
    });
    if (r.status !== 201 && r.status !== 200) {
      throw new Error(`创建 MCP 连接 ${slug} 失败: HTTP ${r.status} ${r.text}`);
    }
    assetId = r.json?.id ?? r.json?.asset?.id;
  }
  // Sync tool list from upstream MCP
  await admin.req('POST', `/api/admin/connections/${assetId}/sync`);
  for (const toolName of enableWriteTools) {
    await admin.req('PATCH', `/api/admin/connections/${assetId}/tools/${toolName}`, { enabled: true });
  }
  return assetId;
}

async function ensureHrConnSyncedByHrAdmin(admin, userMap, hrConnId) {
  const wangmin = userMap.get('wangmin');
  if (!wangmin?.id) throw new Error('未找到 HRBP 账号 wangmin');

  const rolesRes = await admin.req('GET', '/api/admin/roles');
  const roles = Array.isArray(rolesRes.json?.roles) ? rolesRes.json.roles : [];
  let hrRole = roles.find((r) => r.code === 'hr_conn_manager');
  if (!hrRole) {
    const cr = await admin.req('POST', '/api/admin/roles', {
      code: 'hr_conn_manager',
      name: 'HR系统连接管理员',
      description: '由 HRBP 负责 NeiGong-HR 连接同步以发现全量管理与自助工具',
      permissions: ['connections.manage'],
    });
    if (cr.status !== 201 && cr.status !== 200) {
      throw new Error(`创建 HR 连接管理员角色失败: HTTP ${cr.status} ${cr.text}`);
    }
    hrRole = cr.json?.role || cr.json;
  }
  const memberRole = roles.find((r) => r.code === 'member');
  const roleIds = memberRole ? [memberRole.id, hrRole.id] : [hrRole.id];
  const assignRes = await admin.req('PUT', `/api/admin/users/${wangmin.id}/roles`, { role_ids: roleIds });
  if (assignRes.status !== 200 && assignRes.status !== 204) {
    throw new Error(`给 wangmin 授予 HR 连接管理员角色失败: HTTP ${assignRes.status} ${assignRes.text}`);
  }

  const hrAdminClient = new CookieClient(URLS.dsh);
  const loginRes = await hrAdminClient.req('POST', '/api/auth/login', {
    username: 'wangmin',
    password: COMPANY.staffPassword,
  });
  if (loginRes.status !== 200) {
    throw new Error(`HRBP wangmin 登录管理台同步连接失败: HTTP ${loginRes.status} ${loginRes.text}`);
  }
  const syncRes = await hrAdminClient.req('POST', `/api/admin/connections/${hrConnId}/sync`);
  if (syncRes.status !== 200) {
    throw new Error(`wangmin 同步 NeiGong-HR 工具列表失败: HTTP ${syncRes.status} ${syncRes.text}`);
  }
  await hrAdminClient.req('PATCH', `/api/admin/connections/${hrConnId}/tools/hr_propose_change`, { enabled: true });
}

async function uploadHrAppPackage(admin, tgzPath) {
  const buf = fs.readFileSync(tgzPath);
  const r = await admin.req('POST', '/api/me/packages?publish=1&allow_external=1', buf, {
    'Content-Type': 'application/octet-stream',
  });
  if (r.status === 200 || r.status === 201 || r.status === 409) return true;
  console.warn(`  ! 上传 @dsh-neigong/hr-app 返回 HTTP ${r.status}: ${r.text.slice(0, 200)}`);
  return false;
}

async function configureRealIMChannel(admin, { platform, botId, secret, appId, appSecret, name, userMap }) {
  const listRes = await admin.req('GET', '/api/admin/im/channels');
  const channels = Array.isArray(listRes.json?.channels)
    ? listRes.json.channels
    : Array.isArray(listRes.json)
      ? listRes.json
      : [];
  const existing = channels.find((c) => c.platform === platform);

  const payload =
    platform === 'wecom'
      ? {
          platform: 'wecom',
          name: name || '瀚海数据企业微信智能机器人',
          enabled: true,
          bot_id: botId,
          secret,
          config: { allow_group: true, group_readonly_only: true, allow_self_bind: true, stream_reply: true },
        }
      : {
          platform: 'feishu',
          name: name || '瀚海数据飞书企业机器人',
          enabled: true,
          app_id: appId,
          app_secret: appSecret,
          config: { allow_group: true, group_readonly_only: true, allow_self_bind: true, stream_reply: true },
        };

  let channelId;
  if (existing) {
    const upd = await admin.req('PATCH', `/api/admin/im/channels/${existing.id}`, payload);
    if (upd.status !== 200) throw new Error(`更新 IM 渠道 ${platform} 失败: HTTP ${upd.status} ${upd.text}`);
    channelId = existing.id;
  } else {
    const crt = await admin.req('POST', '/api/admin/im/channels', payload);
    if (crt.status !== 201 && crt.status !== 200) {
      throw new Error(`创建 IM 渠道 ${platform} 失败: HTTP ${crt.status} ${crt.text}`);
    }
    channelId = crt.json?.id ?? crt.json?.channel?.id;
  }

  const testRes = await admin.req('POST', `/api/admin/im/channels/${channelId}/test`);
  if (platform === 'wecom') {
    await admin.req('POST', '/api/admin/im/bindings/align', {
      platform: 'wecom',
      corp_id: 'ww_vastdb_corp',
      auto_create: false,
      sync_disable: false,
      sync_departments: false,
      entries: EMPLOYEES.filter((emp) => emp.wecomId).map((emp) => ({
        userid: emp.wecomId,
        name: emp.fullName,
        department: emp.department || '',
        email: emp.email || '',
        workcode: emp.workcode || '',
        status: emp.status === 'active' ? '已激活' : '退出企业',
      })),
    });
  }
  return { channelId, platform, testOk: testRes.status === 200 && Boolean(testRes.json?.ok), detail: testRes.json || testRes.text };
}

async function cmdUp() {
  const localEnv = loadLocalEnv();
  const tapdToken = resolveTapdToken(localEnv);
  if (!tapdToken) {
    throw new Error('未检测到 TAPD_TOKEN（或 TAPD_API_USER + TAPD_API_PASSWORD），请先配置真实腾讯 TAPD 凭据');
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(DSH_DATA_DIR, { recursive: true });
  fs.mkdirSync(DATA_UPLOADS_DIR, { recursive: true });
  fs.mkdirSync(HR_UPLOADS_DIR, { recursive: true });

  console.log('\n=== [1/6] 启动官方 Docker 栈（Postgres 17 + Odoo 17 + Redmine 6）===');
  runCmd('docker', ['compose', '-f', COMPOSE_FILE, 'up', '-d'], { cwd: HERE });

  console.log('=== [2/6] 校验单二进制内功台并打包 @dsh-neigong/hr-app ===');
  const dshBin = resolveDshBinary();
  const hrTgzPath = packHrApp();
  console.log(`  - 单二进制内功台（内置 TAPD / Odoo / Redmine 适配器）: ${dshBin}`);
  console.log(`  - 已打包 HR 微应用: ${path.basename(hrTgzPath)}`);

  console.log('=== [3/6] 等待官方容器就绪并执行 4 套真实系统幂等灌数 ===');
  await waitHTTP(`${URLS.oa}/login`, 'Redmine 6 中文 OA', { timeoutMs: 120000, acceptStatuses: [200, 302] });

  const [dataSeed, hrSeed, oaSeed, odooSeed] = await Promise.all([
    seedNeigongData({
      databaseUrl: DB_URLS.data,
      baseUrl: URLS.data,
      storageDir: DATA_UPLOADS_DIR,
    }),
    seedNeigongHr({
      databaseUrl: DB_URLS.hr,
      baseUrl: URLS.hr,
      storageDir: HR_UPLOADS_DIR,
      eeIssuer: URLS.dsh,
    }),
    seedRedmineOa({
      oaUrl: URLS.oa,
      containerName: 'dsh-poc-vastdb-oa',
    }),
    seedOdooErp({
      odooUrl: URLS.odoo,
      db: 'vast_odoo',
      containerName: 'dsh-poc-vastdb-odoo',
      pgPassword: PG_PASS,
    }),
  ]);
  console.log(`  ✔ NeiGong-Data: ${dataSeed.counts.sales_contracts} 合同 / ${dataSeed.counts.documents} 份真 Office 制度文档`);
  console.log(`  ✔ NeiGong-HR  : ${hrSeed.counts.employees} 员工 / 4 知识库（HR管理=wangmin）`);
  console.log(`  ✔ Redmine OA  : ${oaSeed.issues.length} 条真实中文 OA 审批与 SLA 单据`);
  console.log(`  ✔ Odoo 17 ERP : ${odooSeed.invoices.length} 张已过账客户发票 / ${Object.keys(odooSeed.departments).length} 个部门核算预算`);

  console.log('=== [4/6] 启动单二进制内功台（内置 3 大官方适配器）、NeiGong-Data 与 NeiGong-HR ===');
  stopDaemons();
  const pids = {};

  const demoSystems = JSON.stringify([
    {
      name: 'Odoo 17 财务核算与差旅费控 ERP',
      tag: '官方原版 ERP · 中文会计',
      url: `${URLS.odoo}/web`,
      desc: '零改源码官方 Odoo 17（l10n_cn 会计科目表、已过账逾期应收发票、部门预算 86.4% 红线、员工差旅报销）',
    },
    {
      name: '瀚海数据协同办公平台 (Redmine 6 中文 OA)',
      tag: '官方原版 OA · 审批流',
      url: `${URLS.oa}/`,
      desc: '零改源码官方 Redmine 6 简体中文 OA（周明南京 12 天出差单、>72h 合同用印滞留单、24 客户 SLA 台账、离职锁号）',
    },
    {
      name: `腾讯 TAPD 研发工作区 (${TAPD_WORKSPACE_ID})`,
      tag: '真实线上 SaaS',
      url: `https://www.tapd.cn/${TAPD_WORKSPACE_ID}`,
      desc: '直连真实 api.tapd.cn 读取线上缺陷与评论；写操作经内功台强制写前二次确认保护',
    },
    {
      name: 'NeiGong-Data 经营数仓与制度中心',
      tag: '独立部署 · SQL RLS + 脱敏',
      url: `${URLS.data}/`,
      desc: '4 张经营实表行级隔离 + 手机号脱敏 + 5 份真 .docx/.xlsx 制度知识库',
    },
    {
      name: 'NeiGong-HR 智能人事操作系统',
      tag: '独立部署 · 19/11 双视角',
      url: `${URLS.hr}/`,
      desc: '64 人花名册、南京驻场考勤、工资单与 HRBP/员工双权限视图',
    },
  ]);

  let secretKeyPath = path.join(DSH_DATA_DIR, 'master.key');
  let masterKey;
  if (fs.existsSync(secretKeyPath)) {
    masterKey = fs.readFileSync(secretKeyPath, 'utf8').trim();
  } else {
    masterKey = crypto.randomBytes(32).toString('base64');
    fs.writeFileSync(secretKeyPath, masterKey, { mode: 0o600 });
  }

  spawnDaemon(
    'dsh-neigong',
    dshBin,
    [],
    {
      DSH_NEIGONG_ADDR: `127.0.0.1:${PORTS.dsh}`,
      DSH_NEIGONG_DSN: DB_URLS.neigong,
      DSH_NEIGONG_SECRET_KEY: masterKey,
      DSH_NEIGONG_PUBLIC_URL: URLS.dsh,
      DSH_NEIGONG_COOKIE_SECURE: 'false',
      DSH_NEIGONG_BOOTSTRAP_ADMIN: 'zhanghan',
      DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD: COMPANY.adminPassword,
      DSH_NEIGONG_DATA_DIR: DSH_DATA_DIR,
      DSH_NEIGONG_DEMO_SYSTEMS: demoSystems,
    },
    pids,
  );
  await waitHTTP(`${URLS.dsh}/api/auth/methods`, 'DSH-Neigong', { timeoutMs: 45000 });

  spawnDaemon(
    'neigong-data',
    process.execPath,
    [path.join(ROOT, 'neigong-data/src/server/cli.js')],
    {
      NEIGONG_HOST: '127.0.0.1',
      NEIGONG_PORT: String(PORTS.data),
      NEIGONG_DATABASE_URL: DB_URLS.data,
      NEIGONG_STORAGE_DIR: DATA_UPLOADS_DIR,
      NEIGONG_EE_ISSUER: URLS.dsh,
      NEIGONG_EE_AUDIENCE: 'neigong-data',
    },
    pids,
  );

  spawnDaemon(
    'neigong-hr',
    process.execPath,
    [path.join(ROOT, 'neigong-hr/src/server/cli.js')],
    {
      NEIGONG_HR_HOST: '127.0.0.1',
      NEIGONG_HR_PORT: String(PORTS.hr),
      NEIGONG_HR_DATABASE_URL: DB_URLS.hr,
      NEIGONG_HR_STORAGE_DIR: HR_UPLOADS_DIR,
      NEIGONG_EE_ISSUER: URLS.dsh,
      NEIGONG_EE_AUDIENCE: 'neigong-hr',
    },
    pids,
  );

  await Promise.all([
    waitHTTP(`${URLS.data}/api/health`, 'NeiGong-Data', { timeoutMs: 45000 }),
    waitHTTP(`${URLS.hr}/api/health`, 'NeiGong-HR', { timeoutMs: 45000 }),
    waitHTTP(`${URLS.tapdAdapter}/.well-known/dsh-extension.json`, 'builtin tapd', { timeoutMs: 30000 }),
    waitHTTP(`${URLS.odooAdapter}/.well-known/dsh-extension.json`, 'builtin odoo-erp', { timeoutMs: 30000 }),
    waitHTTP(`${URLS.oaAdapter}/.well-known/dsh-extension.json`, 'builtin redmine', { timeoutMs: 30000 }),
  ]);

  console.log('=== [5/6] 通过 DSH-Neigong 真实管理接口纳管组织、员工、5 大企业连接与微应用 ===');
  const admin = new CookieClient(URLS.dsh);
  const loginRes = await admin.req('POST', '/api/auth/login', {
    username: 'zhanghan',
    password: COMPANY.adminPassword,
  });
  if (loginRes.status !== 200) {
    throw new Error(`DSH-Neigong 管理员登录失败: HTTP ${loginRes.status} ${loginRes.text}`);
  }

  const settingsRes = await admin.req('GET', '/api/settings');
  await admin.req('PUT', '/api/admin/settings', {
    ...(settingsRes.json || {}),
    baseUrl: URLS.dsh,
    companyName: COMPANY.name,
  });
  // Enforce server-side write confirmation globally so ALL write calls (including real TAPD & Odoo) require explicit user approval!
  const wcRes = await admin.req('PUT', '/api/admin/write-confirm', { mode: 'always' });
  if (wcRes.status !== 200) {
    throw new Error(`设置写前确认 always 失败: HTTP ${wcRes.status} ${wcRes.text}`);
  }

  const deptMap = await ensureDepartments(admin);
  const userMap = await ensureUsers(admin, deptMap);
  await uploadHrAppPackage(admin, hrTgzPath);

  const tapdUserMap = {};
  for (const emp of EMPLOYEES) {
    if (emp.tapdUid && emp.status === 'active') {
      tapdUserMap[emp.username] = emp.tapdName || emp.fullName;
    }
  }
  const oaUserMap = {};
  for (const emp of SPOTLIGHT_EMPLOYEES) {
    if (emp.username === 'wuxin') continue; // Intentionally unmapped in OA for Fail-Closed test
    oaUserMap[emp.username] = emp.workcode.toLowerCase();
  }

  const connIds = {};
  connIds.tapd = await ensureExtensionConn(admin, {
    slug: 'tapd-prod',
    serviceUrl: URLS.tapdAdapter,
    secret: tapdToken,
    config: {
      base_url: TAPD_BASE_URL,
      default_workspace_id: TAPD_WORKSPACE_ID,
      user_map: JSON.stringify(tapdUserMap),
      disabled_users: JSON.stringify(['zhaogang']),
      allow_name_fallback: false,
    },
    enableWriteTools: ['add_bug_comment', 'update_bug_status'],
  });

  connIds.odoo = await ensureExtensionConn(admin, {
    slug: 'odoo-finance-erp',
    serviceUrl: URLS.odooAdapter,
    secret: odooSeed.adminPassword,
    config: {
      base_url: URLS.odoo,
      database: odooSeed.db,
      admin_login: odooSeed.adminLogin,
      full_scope_depts: '总经办,财务管理部',
    },
    enableWriteTools: ['submit_expense_draft'],
  });

  connIds.oa = await ensureExtensionConn(admin, {
    slug: 'legacy-oa',
    serviceUrl: URLS.oaAdapter,
    secret: oaSeed.admin_api_key,
    config: {
      base_url: URLS.oa,
      user_map: JSON.stringify(oaUserMap),
      allow_username_match: false,
    },
    enableWriteTools: ['create_issue'],
  });

  connIds.data = await ensureMcpConn(admin, {
    slug: 'neigong-data-bi',
    title: 'NeiGong-Data 经营数仓与制度知识库',
    description: '瀚海数据经营合同、交付项目、部门预算、SLA 故障（SQL RLS + 手机号脱敏）及 2026 现行制度库',
    url: `${URLS.data}/api/mcp/v1/projects/${dataSeed.projectId}`,
    audience: 'neigong-data',
    enableWriteTools: ['submit_feedback'],
  });

  connIds.hr = await ensureMcpConn(admin, {
    slug: 'neigong-hr-core',
    title: 'NeiGong-HR 智能人事与薪酬考勤',
    description: '64 人花名册、驻场考勤、工资单与 HR 制度（HRBP 19 工具 / 普通员工 11 自助工具零 IDOR）',
    url: `${URLS.hr}/api/hr/mcp/v1`,
    audience: 'neigong-hr',
    enableWriteTools: ['hr_propose_change'],
  });
  await ensureHrConnSyncedByHrAdmin(admin, userMap, connIds.hr);

  const appIds = await seedOfficialWorkstationApps(admin);
  console.log(`  ✔ 业务工作台微应用已上线: rd-sla-copilot (#${appIds['rd-sla-copilot']}), finance-guard (#${appIds['finance-guard']})`);

  const imStatus = {};
  const wecomBotId = resolveEnv('WECOM_BOT_ID', localEnv);
  const wecomSecret = resolveEnv('WECOM_BOT_SECRET', localEnv);
  if (wecomBotId && wecomSecret) {
    imStatus.wecom = await configureRealIMChannel(admin, {
      platform: 'wecom',
      botId: wecomBotId,
      secret: wecomSecret,
      userMap,
    });
    console.log(`  ✔ 真实企业微信渠道已自动接入: testOk=${imStatus.wecom.testOk}`);
  }
  const feishuAppId = resolveEnv('FEISHU_APP_ID', localEnv);
  const feishuAppSecret = resolveEnv('FEISHU_APP_SECRET', localEnv);
  if (feishuAppId && feishuAppSecret) {
    imStatus.feishu = await configureRealIMChannel(admin, {
      platform: 'feishu',
      appId: feishuAppId,
      appSecret: feishuAppSecret,
      userMap,
    });
    console.log(`  ✔ 真实飞书渠道已自动接入: testOk=${imStatus.feishu.testOk}`);
  }

  console.log('=== [6/6] 写入运行态拓扑 state.json（零真实外部密钥落盘）===');
  const state = {
    updatedAt: new Date().toISOString(),
    company: COMPANY.name,
    urls: URLS,
    ports: PORTS,
    tapd: { baseUrl: TAPD_BASE_URL, workspaceId: TAPD_WORKSPACE_ID, mode: 'real-saas' },
    odoo: { url: URLS.odoo, db: odooSeed.db, adminLogin: odooSeed.adminLogin, adminPassword: odooSeed.adminPassword },
    oa: { url: URLS.oa, adminApiKey: oaSeed.admin_api_key, staffPassword: COMPANY.staffPassword },
    data: { url: URLS.data, projectId: dataSeed.projectId, mcpUrl: dataSeed.mcpUrl },
    hr: { url: URLS.hr, mcpUrl: hrSeed.mcpUrl },
    dsh: { url: URLS.dsh, adminUser: 'zhanghan', adminPassword: COMPANY.adminPassword, staffPassword: COMPANY.staffPassword },
    connections: connIds,
    apps: appIds,
    deptMap,
    im: imStatus,
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });

  console.log('\n✅ 瀚海数据股份有限公司（VastDB Tech）全真实企业系统 POC 环境已就绪！');
  console.log(`   - 内功台控制面 (DSH-Neigong) : ${URLS.dsh}  (管理员: zhanghan / ${COMPANY.adminPassword})`);
  console.log(`   - Odoo 17 中文财务费控 ERP   : ${URLS.odoo}/web  (库: vast_odoo, 账号: admin / ${odooSeed.adminPassword})`);
  console.log(`   - Redmine 6 中文协同老 OA    : ${URLS.oa}/  (林溪: vd0108 / ${COMPANY.staffPassword})`);
  console.log(`   - 真实腾讯 TAPD 工作区       : https://www.tapd.cn/${TAPD_WORKSPACE_ID}  (实时接入 api.tapd.cn)`);
  console.log(`   - NeiGong-Data 数仓与制度库  : ${URLS.data}/`);
  console.log(`   - NeiGong-HR 智能人事系统    : ${URLS.hr}/`);
  if (!imStatus.wecom && !imStatus.feishu) {
    console.log('\n💡 接入你的真实企业微信智能机器人 / 飞书机器人（一行命令）：');
    console.log('   node scenarios/vastdb-corp/cli.mjs bind-im --platform wecom --bot-id <你的BOT_ID> --secret <你的SECRET>');
    console.log('   node scenarios/vastdb-corp/cli.mjs bind-im --platform feishu --app-id <你的APP_ID> --app-secret <你的APP_SECRET>\n');
  }
}

async function cmdStatus() {
  const pids = readPids();
  const checks = [
    ['dsh-neigong', `${URLS.dsh}/api/auth/methods`, [200], null],
    ['odoo-17', `${URLS.odoo}/web/login`, [200, 303], 'docker'],
    ['redmine-oa', `${URLS.oa}/login`, [200, 302], 'docker'],
    ['neigong-data', `${URLS.data}/api/health`, [200], null],
    ['neigong-hr', `${URLS.hr}/api/health`, [200], null],
    ['builtin:tapd', `${URLS.tapdAdapter}/.well-known/dsh-extension.json`, [200], 'in-process'],
    ['builtin:odoo', `${URLS.odooAdapter}/.well-known/dsh-extension.json`, [200], 'in-process'],
    ['builtin:redmine', `${URLS.oaAdapter}/.well-known/dsh-extension.json`, [200], 'in-process'],
  ];
  console.log('\n=== 瀚海数据（VastDB Tech）全真实系统运行状态（单二进制内置适配器模式）===');
  for (const [name, url, okCodes, kindTag] of checks) {
    let statusStr = 'DOWN';
    try {
      const r = await fetch(url, { redirect: 'manual' });
      statusStr = okCodes.includes(r.status) ? `UP (HTTP ${r.status})` : `WARN (HTTP ${r.status})`;
    } catch (e) {
      statusStr = `DOWN (${e.code || e.message})`;
    }
    const pid = kindTag || (pids[name] ? `pid=${pids[name]}` : 'docker');
    console.log(`  ${name.padEnd(18)} ${pid.padEnd(12)} ${statusStr.padEnd(18)} ${url}`);
  }
  console.log('');
}

async function cmdBindIm(args) {
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] || '' : '';
  };
  const platform = (getArg('--platform') || 'wecom').toLowerCase();
  const botId = getArg('--bot-id') || process.env.WECOM_BOT_ID || '';
  const secret = getArg('--secret') || process.env.WECOM_BOT_SECRET || '';
  const appId = getArg('--app-id') || process.env.FEISHU_APP_ID || '';
  const appSecret = getArg('--app-secret') || process.env.FEISHU_APP_SECRET || '';

  if (platform === 'wecom' && (!botId || !secret)) {
    throw new Error('用法: node scenarios/vastdb-corp/cli.mjs bind-im --platform wecom --bot-id <ID> --secret <SECRET>');
  }
  if (platform === 'feishu' && (!appId || !appSecret)) {
    throw new Error('用法: node scenarios/vastdb-corp/cli.mjs bind-im --platform feishu --app-id <ID> --app-secret <SECRET>');
  }

  const admin = new CookieClient(URLS.dsh);
  const loginRes = await admin.req('POST', '/api/auth/login', {
    username: 'zhanghan',
    password: COMPANY.adminPassword,
  });
  if (loginRes.status !== 200) {
    throw new Error(`无法登录内功台 (${URLS.dsh})，请先运行 cli.mjs up`);
  }
  const usersRes = await admin.req('GET', '/api/admin/users');
  const usersList = Array.isArray(usersRes.json?.users) ? usersRes.json.users : Array.isArray(usersRes.json) ? usersRes.json : [];
  const userMap = new Map(usersList.map((u) => [u.username, u]));

  const res = await configureRealIMChannel(admin, { platform, botId, secret, appId, appSecret, userMap });
  console.log(`✅ 真实 IM 渠道（${platform}）绑定完成：channelId=${res.channelId}, testOk=${res.testOk}`);
  console.log('   测试结果:', JSON.stringify(res.detail));
}

async function cmdSyncWeCom(args) {
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] || '' : '';
  };
  const hasFlag = (flag) => args.includes(flag);

  const csvPath = getArg('--csv');
  const corpId = getArg('--corp-id') || process.env.WECOM_CORP_ID || '';
  const corpSecret = getArg('--corp-secret') || process.env.WECOM_CORP_SECRET || '';
  const apiBase = getArg('--api-base') || process.env.WECOM_API_BASE || '';

  const admin = new CookieClient(URLS.dsh);
  const loginRes = await admin.req('POST', '/api/auth/login', {
    username: 'zhanghan',
    password: COMPANY.adminPassword,
  });
  if (loginRes.status !== 200) {
    throw new Error(`无法登录内功台 (${URLS.dsh})，请先运行 cli.mjs up`);
  }

  if (corpId && corpSecret) {
    const putRes = await admin.req('PUT', '/api/admin/auth/wecom', {
      enabled: true,
      corp_id: corpId,
      corp_secret: corpSecret,
      ...(apiBase ? { api_base: apiBase } : {}),
      auto_create: hasFlag('--auto-create'),
      sync_disable: hasFlag('--sync-disable'),
      sync_departments: hasFlag('--sync-departments'),
    });
    if (putRes.status !== 200) {
      throw new Error(`保存企微通讯录同步配置失败: HTTP ${putRes.status} ${putRes.text}`);
    }
    const syncRes = await admin.req('POST', '/api/admin/auth/wecom/sync', {});
    if (syncRes.status !== 200) {
      throw new Error(`执行企微通讯录 API 同步失败: HTTP ${syncRes.status} ${syncRes.text}`);
    }
    console.log('✅ 企业微信官方通讯录 API 全员自动对齐完成：');
    console.log('  ', JSON.stringify(syncRes.json));
    return;
  }

  const payload = csvPath
    ? {
        platform: 'wecom',
        csv: fs.readFileSync(path.resolve(csvPath), 'utf8'),
        auto_create: hasFlag('--auto-create'),
        sync_disable: hasFlag('--sync-disable'),
        sync_departments: hasFlag('--sync-departments'),
      }
    : {
        platform: 'wecom',
        corp_id: 'ww_vastdb_corp',
        auto_create: hasFlag('--auto-create'),
        sync_disable: hasFlag('--sync-disable'),
        sync_departments: hasFlag('--sync-departments'),
        entries: EMPLOYEES.filter((e) => e.wecomId).map((e) => ({
          userid: e.wecomId,
          name: e.fullName,
          department: e.department || '',
          email: e.email || '',
          workcode: e.workcode || '',
          status: e.status === 'active' ? '已激活' : '退出企业',
        })),
      };

  const res = await admin.req('POST', '/api/admin/im/bindings/align', payload);
  if (res.status !== 200) {
    throw new Error(`执行企微花名册全员对齐失败: HTTP ${res.status} ${res.text}`);
  }
  console.log('✅ 企业微信全员个人号自动对齐完成：');
  console.log('  ', JSON.stringify(res.json));
}

async function cmdSeedApps() {
  const admin = new CookieClient(URLS.dsh);
  const loginRes = await admin.req('POST', '/api/auth/login', {
    username: 'zhanghan',
    password: COMPANY.adminPassword,
  });
  if (loginRes.status !== 200) {
    throw new Error(`无法登录内功台 (${URLS.dsh})，请先启动服务`);
  }
  const appIds = await seedOfficialWorkstationApps(admin);
  console.log(`✅ 官方业务工作台微应用已上线：rd-sla-copilot (#${appIds['rd-sla-copilot']}), finance-guard (#${appIds['finance-guard']})`);
}

async function cmdDown() {
  console.log('\n=== 停止全部后台进程并清理隔离 Docker 栈 ===');
  stopDaemons();
  runCmd('docker', ['compose', '-f', COMPOSE_FILE, 'down', '-v'], { cwd: HERE });
  console.log('✅ 已清理完毕（宿主机 ~/.dsh、~/.dsh-neigong 及其他容器均未受影响）。\n');
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'up') {
    await cmdUp();
  } else if (cmd === 'status') {
    await cmdStatus();
  } else if (cmd === 'seed-apps') {
    await cmdSeedApps();
  } else if (cmd === 'bind-im') {
    await cmdBindIm(rest);
  } else if (cmd === 'sync-wecom') {
    await cmdSyncWeCom(rest);
  } else if (cmd === 'down') {
    await cmdDown();
  } else {
    console.log('用法: node scenarios/vastdb-corp/cli.mjs <up | status | seed-apps | bind-im | sync-wecom | down>');
    process.exitCode = 1;
  }
} catch (err) {
  console.error('❌ 执行失败:', err.message || err);
  process.exitCode = 1;
}
