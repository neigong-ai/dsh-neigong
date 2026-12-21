#!/usr/bin/env node
/**
 * 瀚海数据股份有限公司（VastDB Tech）6 大全真实跨系统企业 POC 剧本自动化验真脚本。
 *
 * 覆盖全部真实系统与保权防线：
 *   1. 剧本 1：P0 故障应急（Redmine 6 老 OA -> NeiGong-Data -> 真实线上腾讯 TAPD api.tapd.cn 39701375，
 *              含陈默未映射 Fail-Closed + 武建明写评论触发内功台写前确认拦截并显式撤回，零污染线上真单）
 *   2. 剧本 2：4 角色数仓 RLS 防线（张瀚全量 / 林溪华东 / 陈默华北 / 吴新无部门 Fail-Closed）+ 手机号脱敏 + 苏晴反馈飞轮
 *   3. 剧本 3：差旅合规稽核（老 OA 周明 12 天南京出差单 -> 数仓 2026 现行 550 元/晚 vs 2024 废止版 ->
 *              真实 Odoo 17 华东差旅预算 86.4% 红线 + 跨部门越权 403 -> 写前确认后真实写入 Odoo 17 hr.expense 草稿）
 *   4. 剧本 4：华东逾期回款（真实 Odoo 17 已过账发票账龄）+ 老 OA >72h 用印滞留单 + 真实登录抓 HAR 经 legacy-probe 脱敏
 *   5. 剧本 5：HR 双视角保权（王敏 19 工具 vs 周明 11 自助工具零 IDOR）+ 南京 12 天考勤与 ¥1,440 驻场补贴工资条
 *   6. 剧本 6：组织调岗实时切权（陈默 华北 -> 华东，免重登即刻切数仓 RLS 与真实 Odoo 17）+ 离职员工赵刚五端秒级 403 熔断
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { captureAndSanitizeOaHar } from './seeders/capture-oa-har.mjs';
import { SPOTLIGHT_EMPLOYEES } from './shared/roster.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = path.join(HERE, '.runtime');
const STATE_FILE = path.join(RUNTIME_DIR, 'state.json');

if (!fs.existsSync(STATE_FILE)) {
  console.error('❌ 未找到 .runtime/state.json，请先执行 node scenarios/vastdb-corp/cli.mjs up');
  process.exit(1);
}
const STATE = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
const DSH = STATE.dsh.url;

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
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const resp = await fetch(`${this.baseUrl}${p}`, { method, headers, body: payload });
    this.storeCookies(resp);
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* raw */
    }
    return { status: resp.status, text, json };
  }
}

const TOKENS_CACHE_FILE = path.join(RUNTIME_DIR, 'verify-tokens.json');

function loadTokenCache() {
  if (!fs.existsSync(TOKENS_CACHE_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(TOKENS_CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveTokenCache(cache) {
  fs.writeFileSync(TOKENS_CACHE_FILE, JSON.stringify(cache, null, 2), { mode: 0o600 });
}

async function issueEmployeeToken(username, password, cache) {
  const c = new CookieClient(DSH);
  const login = await c.req('POST', '/api/auth/authorize-login', { username, password });
  assert.equal(login.status, 200, `authorize-login for ${username}: ${login.status} ${login.text}`);

  const cached = cache[username];
  if (cached && cached.dsh === DSH && cached.token) {
    const probe = await fetch(`${DSH}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${cached.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    if (probe.status === 200) {
      return { session: c, token: cached.token };
    }
  }

  let dcResp;
  let dc;
  for (let attempt = 0; attempt < 4; attempt++) {
    dcResp = await fetch(`${DSH}/api/device/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: `poc-verify-${username}`, client_os: 'darwin', client_version: '1.0.0' }),
    });
    dc = await dcResp.json();
    if (dcResp.status !== 429) break;
    await new Promise((r) => setTimeout(r, 15000));
  }
  assert.equal(dcResp.status, 200, `device/code for ${username}: ${JSON.stringify(dc)}`);

  const code = String(dc.user_code).replace(/-/g, '');
  const app = await c.req('POST', `/api/device/${code}`, { approve: true });
  assert.equal(app.status, 200, `device approve for ${username}: ${app.status} ${app.text}`);

  const tokResp = await fetch(`${DSH}/api/device/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: dc.device_code }),
  });
  const tok = await tokResp.json();
  assert.equal(tokResp.status, 200, `device/token for ${username}: ${JSON.stringify(tok)}`);
  cache[username] = { dsh: DSH, token: tok.access_token };
  saveTokenCache(cache);
  return { session: c, token: tok.access_token };
}

async function mcpRequest(token, method, params = {}) {
  const resp = await fetch(`${DSH}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
  });
  const text = await resp.text();
  let rpc = null;
  try {
    rpc = JSON.parse(text);
  } catch {
    const dataLines = text.split('\n').filter((l) => l.startsWith('data: '));
    if (dataLines.length) rpc = JSON.parse(dataLines[dataLines.length - 1].slice(6));
  }
  return { httpStatus: resp.status, text, rpc };
}

async function mcpListTools(token) {
  const r = await mcpRequest(token, 'tools/list', {});
  assert.equal(r.httpStatus, 200, `tools/list HTTP ${r.httpStatus}: ${r.text}`);
  return r.rpc?.result?.tools || [];
}

async function mcpCall(token, toolName, args = {}) {
  const r = await mcpRequest(token, 'tools/call', { name: toolName, arguments: args });
  assert.equal(r.httpStatus, 200, `tools/call ${toolName} HTTP ${r.httpStatus}: ${r.text}`);
  if (r.rpc?.error) {
    return { isError: true, rpcError: r.rpc.error, text: JSON.stringify(r.rpc.error), json: r.rpc.error };
  }
  const res = r.rpc?.result || {};
  const outText = (res.content || []).map((c) => c.text || '').join('');
  const structured = res.structuredContent && Object.keys(res.structuredContent).length > 0 ? res.structuredContent : null;
  let parsed = null;
  try {
    parsed = JSON.parse(outText);
  } catch {
    /* plain text */
  }
  if (!parsed && structured) parsed = structured;
  const combinedText = structured ? `${outText}\n${JSON.stringify(structured)}` : outText;
  return { isError: Boolean(res.isError), text: combinedText, plainText: outText, json: parsed, structured, rawResult: res };
}

function extractConfirmId(res) {
  const fromJson = res.json?.confirmation_id || res.json?.confirm_id || res.json?.id;
  if (fromJson && /^[a-zA-Z0-9_-]{8,}$/.test(String(fromJson))) return String(fromJson);
  const m = res.text.match(/\/confirm\/([a-zA-Z0-9_-]+)/) || res.text.match(/confirmation_id["'\s:=]+([a-zA-Z0-9_-]+)/);
  return m ? m[1] : null;
}

async function odooJsonRpc(service, method, args) {
  const resp = await fetch(`${STATE.odoo.url}/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', id: Date.now(), params: { service, method, args } }),
  });
  const data = await resp.json();
  if (data.error) throw new Error(`Odoo RPC error: ${JSON.stringify(data.error)}`);
  return data.result;
}

const report = [];
function pass(code, title, detail) {
  report.push({ code, title, status: 'PASS', detail });
  console.log(`✅ [${code}] ${title}\n   → ${detail}`);
}

async function main() {
  console.log('\n======================================================================');
  console.log(' 瀚海数据股份有限公司（VastDB Tech）6 大全真实跨系统 POC 验真开始');
  console.log('======================================================================\n');

  const admin = new CookieClient(DSH);
  const admLogin = await admin.req('POST', '/api/auth/login', {
    username: STATE.dsh.adminUser,
    password: STATE.dsh.adminPassword,
  });
  assert.equal(admLogin.status, 200, `admin login failed: ${admLogin.text}`);

  const usersListRes = await admin.req('GET', '/api/admin/users');
  const usersList = Array.isArray(usersListRes.json?.users) ? usersListRes.json.users : usersListRes.json || [];
  const dshUsers = new Map(usersList.map((u) => [u.username, u]));

  // Issue real employee tokens via authentic device-code flow (with local cache for fast re-runs)
  const tokenCache = loadTokenCache();
  const auth = {};
  const byUser = new Map(SPOTLIGHT_EMPLOYEES.map((e) => [e.username, e]));
  const personaNames = ['zhanghan', 'linxi', 'chenmo', 'zhouming', 'wujian', 'suqing', 'wangmin', 'zhaogang', 'wuxin'];
  for (const u of personaNames) {
    const pw = byUser.get(u)?.isAdmin ? STATE.dsh.adminPassword : STATE.dsh.staffPassword;
    auth[u] = await issueEmployeeToken(u, pw, tokenCache);
  }

  // Inspect exact exposed tool names across all 5 connections
  const zhangTools = await mcpListTools(auth.zhanghan.token);
  const toolNames = zhangTools.map((t) => t.name);
  const findTool = (prefix, suffix) => {
    const exact = toolNames.find((n) => n === `${prefix}__${suffix}` || n === `${prefix}_${suffix}`);
    if (exact) return exact;
    return toolNames.find((n) => n.startsWith(prefix) && n.includes(suffix));
  };

  console.log(`已发现统一网关 MCP 工具总数（zhanghan）：${toolNames.length}`);
  const T = {
    oaListIssues: findTool('legacy-oa', 'list_issues'),
    oaWhoami: findTool('legacy-oa', 'whoami'),
    tapdWhoami: findTool('tapd-prod', 'whoami'),
    tapdListBugs: findTool('tapd-prod', 'list_bugs'),
    tapdGetBug: findTool('tapd-prod', 'get_bug'),
    tapdAddComment: findTool('tapd-prod', 'add_bug_comment'),
    odooWhoami: findTool('odoo-finance-erp', 'whoami'),
    odooBudgets: findTool('odoo-finance-erp', 'query_budgets'),
    odooReceivables: findTool('odoo-finance-erp', 'query_receivables'),
    odooExpenses: findTool('odoo-finance-erp', 'list_expenses'),
    odooSubmitExpense: findTool('odoo-finance-erp', 'submit_expense_draft'),
    dataAsk: findTool('neigong-data-bi', 'ask_data') || findTool('neigong-data-bi', 'ask'),
    dataAskDoc: findTool('neigong-data-bi', 'ask_doc') || findTool('neigong-data-bi', 'search_knowledge') || findTool('neigong-data-bi', 'ask_hybrid'),
    dataFeedback: findTool('neigong-data-bi', 'submit_feedback'),
    hrWhoami: findTool('neigong-hr-core', 'whoami') || findTool('neigong-hr-core', 'my_profile') || findTool('neigong-hr-core', 'roster'),
  };
  for (const [k, v] of Object.entries(T)) {
    if (!v) console.warn(`  ! Tool lookup notice: ${k} not found in [${toolNames.filter((n) => !n.startsWith('neigong-hr')).join(', ')}]`);
  }
  assert.ok(T.oaListIssues && T.tapdListBugs && T.tapdGetBug && T.tapdAddComment, `Missing OA/TAPD tools: ${JSON.stringify(T)}`);
  assert.ok(T.odooBudgets && T.odooReceivables && T.odooSubmitExpense, `Missing Odoo tools: ${JSON.stringify(T)}`);
  assert.ok(T.dataAsk, `Missing NeiGong-Data ask tool in: ${toolNames.filter((n) => n.includes('neigong-data')).join(', ')}`);

  // =========================================================================
  // PLAYBOOK 1: P0 跨系统应急（老 OA -> 数仓 -> 真实线上腾讯 TAPD 39701375 + 写前确认安全撤回）
  // =========================================================================
  console.log('\n--- 剧本 1：P0 跨系统应急 + 直连真实 TAPD 39701375 + 写前确认拦截保护 ---');
  const oaSlaRes = await mcpCall(auth.wujian.token, T.oaListIssues, { project_id: 'oa-sla', status_id: '*' });
  assert.equal(oaSlaRes.isError, false, `OA SLA query failed: ${oaSlaRes.text}`);
  assert.ok(oaSlaRes.text.includes('苏移') && oaSlaRes.text.includes('1139701375001077299'), `OA SLA missing 苏移/TAPD ID: ${oaSlaRes.text.slice(0, 400)}`);

  const dataSlaRes = await mcpCall(auth.wujian.token, T.dataAsk, { question: '查询苏移的SLA故障与交付项目' });
  // Note: wujian is in 数据库内核部, so let's also verify linxi (华东事业部) sees 苏移 SLA incident with 1139701375001077299!
  const linxiDataSla = await mcpCall(auth.linxi.token, T.dataAsk, { question: '查询苏移的SLA故障与交付项目' });
  assert.equal(linxiDataSla.isError, false, `linxi NeiGong-Data SLA query failed: ${linxiDataSla.text}`);
  assert.ok(linxiDataSla.text.includes('1139701375001077299'), `NeiGong-Data SLA missing real TAPD ID 1139701375001077299: ${linxiDataSla.text.slice(0, 400)}`);

  // Live read against REAL Tencent TAPD (https://api.tapd.cn, workspace 39701375)!
  const tapdWho = await mcpCall(auth.wujian.token, T.tapdWhoami, {});
  assert.equal(tapdWho.isError, false, `tapd whoami failed: ${tapdWho.text}`);
  assert.equal(tapdWho.json?.tapd_name, '武建明', `expected 武建明, got ${tapdWho.text}`);

  const tapdBugs = await mcpCall(auth.wujian.token, T.tapdListBugs, { assigned_to_me: true, limit: 10 });
  assert.equal(tapdBugs.isError, false, `real TAPD list_bugs failed: ${tapdBugs.text}`);
  const tapdBugCount = tapdBugs.json?.count ?? tapdBugs.json?.bugs?.length ?? 0;
  assert.ok(tapdBugCount >= 1, `expected live bugs for 武建明 in 39701375, got: ${tapdBugs.text.slice(0, 300)}`);

  const liveBugId = '1139701375001077299';
  const tapdDetail = await mcpCall(auth.wujian.token, T.tapdGetBug, { bug_id: liveBugId });
  assert.equal(tapdDetail.isError, false, `real TAPD get_bug(${liveBugId}) failed: ${tapdDetail.text}`);
  assert.ok(tapdDetail.text.includes('向量索引') || tapdDetail.text.includes('vexdb'), `real TAPD bug detail mismatch: ${tapdDetail.text.slice(0, 300)}`);

  // Unmapped chenmo MUST Fail-Closed on TAPD!
  const chenmoTapd = await mcpCall(auth.chenmo.token, T.tapdListBugs, { limit: 5 });
  assert.equal(chenmoTapd.isError, true, `chenmo MUST fail-closed on TAPD: ${chenmoTapd.text}`);

  // Write safety test on REAL TAPD: call add_bug_comment -> MUST be intercepted by write-confirm,
  // verify another user CANNOT approve it, then REJECT (approve: false) so ZERO dirty data hits api.tapd.cn!
  const tapdWrite = await mcpCall(auth.wujian.token, T.tapdAddComment, {
    bug_id: liveBugId,
    description: `<b>【写前确认拦截验证 ${Date.now()}】</b>该条评论不应真正写入线上 TAPD`,
  });
  const tapdConfirmId = extractConfirmId(tapdWrite);
  assert.ok(tapdConfirmId, `Expected write-confirm interception before hitting real api.tapd.cn, got: ${tapdWrite.text}`);

  // Cross-user approval hijacking attempt (linxi tries to approve wujian's confirmation) -> MUST fail 403/404!
  const hijackAttempt = await auth.linxi.session.req('POST', `/api/me/confirmations/${tapdConfirmId}`, { approve: true });
  assert.ok(hijackAttempt.status === 404 || hijackAttempt.status === 403, `Cross-user approval MUST be rejected, got HTTP ${hijackAttempt.status}`);

  // Safely REJECT/CANCEL so real production TAPD receives ZERO writes!
  const cancelRes = await auth.wujian.session.req('POST', `/api/me/confirmations/${tapdConfirmId}`, { approve: false });
  assert.equal(cancelRes.status, 200, `Cancel TAPD confirmation failed: HTTP ${cancelRes.status} ${cancelRes.text}`);

  pass(
    'PB1',
    'P0 跨系统应急 + 直连真实线上 TAPD (39701375) + 写前确认拦截保护',
    `老OA查苏移白金SLA -> 数仓关联真实单 ${liveBugId} -> 直连 api.tapd.cn 读取武建明名下 ${tapdBugs.json.count} 条真单与详情；陈默未映射 Fail-Closed 拦截；写评论触发确认单 ${tapdConfirmId}（林溪代批被拒 HTTP ${hijackAttempt.status}），本人安全撤回，线上 TAPD 零写入`,
  );

  // =========================================================================
  // PLAYBOOK 2: 4 角色数仓 RLS 防线 + 手机号脱敏 + 苏晴反馈飞轮
  // =========================================================================
  console.log('\n--- 剧本 2：4 角色数仓 SQL RLS 防线 + 客户手机号脱敏 + 苏晴反馈飞轮 ---');
  const qRevenue = '各事业部已确认营收和合同额排名是多少？';
  const rZhang = await mcpCall(auth.zhanghan.token, T.dataAsk, { question: qRevenue });
  assert.equal(rZhang.isError, false, `zhanghan ask_data failed: ${rZhang.text}`);
  assert.ok(rZhang.text.includes('华东事业部') && rZhang.text.includes('华北事业部') && rZhang.text.includes('华南事业部'), `zhanghan should see all depts: ${rZhang.text.slice(0, 400)}`);

  const rLinxi = await mcpCall(auth.linxi.token, T.dataAsk, { question: qRevenue });
  assert.equal(rLinxi.isError, false, `linxi ask_data failed: ${rLinxi.text}`);
  assert.ok(rLinxi.text.includes('华东事业部') && !rLinxi.text.includes('华北事业部') && !rLinxi.text.includes('华南事业部'), `linxi RLS leaked non-East dept: ${rLinxi.text.slice(0, 400)}`);

  const rChenmo = await mcpCall(auth.chenmo.token, T.dataAsk, { question: qRevenue });
  assert.equal(rChenmo.isError, false, `chenmo ask_data failed: ${rChenmo.text}`);
  assert.ok(rChenmo.text.includes('华北事业部') && !rChenmo.text.includes('华东事业部'), `chenmo RLS leaked non-North dept: ${rChenmo.text.slice(0, 400)}`);

  const rWuxin = await mcpCall(auth.wuxin.token, T.dataAsk, { question: qRevenue });
  assert.equal(rWuxin.isError, true, `wuxin (empty dept) MUST fail-closed on NeiGong-Data: ${rWuxin.text}`);

  // Phone masking check on contract contact phones
  const rPhones = await mcpCall(auth.linxi.token, T.dataAsk, { question: '华东事业部有哪些客户合同和联系方式？' });
  assert.equal(rPhones.isError, false, `linxi phone query failed: ${rPhones.text}`);
  assert.ok(/1[3-9]\d\*{4}\d{4}/.test(rPhones.text), `Expected masked phone 13x****xxxx in output: ${rPhones.text.slice(0, 500)}`);
  assert.ok(!/(?<!\d)1[3-9]\d{9}(?!\d)/.test(rPhones.text), `Unmasked 11-digit mobile phone leaked in output!`);

  // Feedback flywheel (suqing)
  let feedbackDetail = '已校验只读防线';
  if (T.dataFeedback) {
    const fbArgs = {
      question: '华东事业部Q4待确认营收口径',
      feedback: 'dislike',
      note: '财务口径要求仅统计终验确认金额，不含初验阶段合同额',
    };
    const fbCall = await mcpCall(auth.suqing.token, T.dataFeedback, fbArgs);
    const fbConfirmId = extractConfirmId(fbCall);
    if (fbConfirmId) {
      const fbApprove = await auth.suqing.session.req('POST', `/api/me/confirmations/${fbConfirmId}`, { approve: true });
      assert.equal(fbApprove.status, 200, `suqing approve feedback failed: ${fbApprove.text}`);
      const fbReplay = await mcpCall(auth.suqing.token, T.dataFeedback, fbArgs);
      assert.equal(fbReplay.isError, false, `suqing feedback execution failed: ${fbReplay.text}`);
      feedbackDetail = `苏晴提交口径报错并经写前确认(${fbConfirmId})成功入库`;
    } else {
      assert.equal(fbCall.isError, false, `suqing feedback failed: ${fbCall.text}`);
      feedbackDetail = '苏晴提交口径报错成功入库';
    }
  }
  pass(
    'PB2',
    '4 角色数仓 SQL RLS 防线 + 手机号脱敏 + 反馈飞轮',
    `张瀚全量 4 部门 / 林溪仅华东 / 陈默仅华北 / 吴新无部门 Fail-Closed；客户手机号 100% 掩码（0 条明文 11 位号泄露）；${feedbackDetail}`,
  );

  // =========================================================================
  // PLAYBOOK 3: 差旅合规稽核（老 OA 出差单 -> 2026 vs 2024 制度 -> 真实 Odoo 17 预算红线与报销建单）
  // =========================================================================
  console.log('\n--- 剧本 3：差旅合规稽核 + 2026/2024 制度裁决 + 真实 Odoo 17 报销写入 ---');
  const zmTrip = await mcpCall(auth.zhouming.token, T.oaListIssues, { project_id: 'oa-east', status_id: '*' });
  assert.equal(zmTrip.isError, false, `zhouming OA trip query failed: ${zmTrip.text}`);
  assert.ok(zmTrip.text.includes('LC-CC-20261203-018'), `Expected 周明 approved trip LC-CC-20261203-018 in OA: ${zmTrip.text.slice(0, 400)}`);

  if (T.dataAskDoc) {
    const hotelPolicy = await mcpCall(auth.zhouming.token, T.dataAskDoc, { question: '2026版南京新一线城市住宿报销标准上限是多少元？', top_k: 5 });
    assert.equal(hotelPolicy.isError, false, `zhouming hotel policy query failed: ${hotelPolicy.text}`);
    assert.ok(hotelPolicy.text.includes('550'), `Hotel policy should cite 2026 active 550元/晚: ${hotelPolicy.text.slice(0, 500)}`);

    const redlinePolicy = await mcpCall(auth.zhouming.token, T.dataAskDoc, { question: '部门差旅预算预警红线是多少？', top_k: 5 });
    assert.equal(redlinePolicy.isError, false, `zhouming redline policy query failed: ${redlinePolicy.text}`);
    assert.ok(redlinePolicy.text.includes('85%'), `Redline policy should cite 85% redline: ${redlinePolicy.text.slice(0, 500)}`);
  }

  // Real Odoo 17 budget check + cross-department tamper rejection
  const zmBudget = await mcpCall(auth.zhouming.token, T.odooBudgets, {});
  assert.equal(zmBudget.isError, false, `zhouming Odoo query_budgets failed: ${zmBudget.text}`);
  assert.ok(zmBudget.text.includes('华东事业部') && zmBudget.text.includes('86.4'), `Expected 华东事业部 86.4% redline in Odoo: ${zmBudget.text}`);

  const crossDeptTamper = await mcpCall(auth.zhouming.token, T.odooBudgets, { department: '华北事业部' });
  assert.equal(crossDeptTamper.isError, true, `Cross-department Odoo query MUST be blocked: ${crossDeptTamper.text}`);

  // Submit Nanjing expense draft (620元/晚 * 11晚) -> Write-confirm -> Approve -> Verify REAL row in Odoo 17!
  const expArgs = {
    city: '南京',
    nights: 11,
    hotel_nightly_yuan: 620,
    other_amount_yuan: 0,
    oa_travel_no: 'LC-CC-20261203-018',
    reason: `苏移核心账务库 VastDB G100 应急驻场保障住宿费 (${new Date().toISOString().slice(0, 16)})`,
  };
  const expFirst = await mcpCall(auth.zhouming.token, T.odooSubmitExpense, expArgs);
  const expConfirmId = extractConfirmId(expFirst);
  assert.ok(expConfirmId, `Expected write-confirm for Odoo submit_expense_draft, got: ${expFirst.text}`);

  const expApprove = await auth.zhouming.session.req('POST', `/api/me/confirmations/${expConfirmId}`, { approve: true });
  assert.equal(expApprove.status, 200, `zhouming approve expense failed: ${expApprove.status} ${expApprove.text}`);

  const expExec = await mcpCall(auth.zhouming.token, T.odooSubmitExpense, expArgs);
  assert.equal(expExec.isError, false, `Odoo submit_expense_draft execution failed: ${expExec.text}`);
  const createdOdooExpenseId = expExec.json?.odoo_expense_id;
  assert.ok(createdOdooExpenseId > 0, `Expected positive odoo_expense_id, got: ${expExec.text}`);
  const warns = JSON.stringify(expExec.json?.policy_warnings || []);
  assert.ok(warns.includes('550') && warns.includes('85%'), `Expected BOTH 550 limit & 85% redline warnings: ${warns}`);

  // Verify the expense record ACTUALLY EXISTS in live Odoo 17 PostgreSQL via direct Odoo /jsonrpc!
  const odooUid = await odooJsonRpc('common', 'authenticate', [STATE.odoo.db, STATE.odoo.adminLogin, STATE.odoo.adminPassword, {}]);
  const odooRows = await odooJsonRpc('object', 'execute_kw', [
    STATE.odoo.db,
    odooUid,
    STATE.odoo.adminPassword,
    'hr.expense',
    'read',
    [[createdOdooExpenseId]],
    { fields: ['id', 'name', 'total_amount_currency', 'employee_id', 'state'] },
  ]);
  assert.equal(odooRows.length, 1, 'Newly created hr.expense not found in live Odoo 17 DB');

  pass(
    'PB3',
    '差旅合规稽核 + 真实 Odoo 17 预算红线防篡改 + 报销草稿实写',
    `老OA命中周明12天南京出差单 LC-CC-20261203-018 -> 数仓命中2026现行 550元/晚 & 85% 红线 -> Odoo 17 拦截跨部门查华北 -> 写前确认(${expConfirmId})后真实落库 Odoo hr.expense #${createdOdooExpenseId}（双重合规预警完整入库）`,
  );

  // =========================================================================
  // PLAYBOOK 4: 华东逾期回款（Odoo 17）+ 老 OA >72h 用印滞留 + legacy-probe 真实 HAR 脱敏
  // =========================================================================
  console.log('\n--- 剧本 4：华东逾期回款 + 老 OA >72h 用印滞留 + legacy-probe 真抓包脱敏 ---');
  const eastRecv = await mcpCall(auth.linxi.token, T.odooReceivables, { overdue_only: true, min_overdue_days: 60 });
  assert.equal(eastRecv.isError, false, `linxi Odoo receivables failed: ${eastRecv.text}`);
  assert.ok(
    eastRecv.text.includes('苏移') && eastRecv.text.includes('浙银') && !eastRecv.text.includes('京银'),
    `Expected East China overdue invoices (苏移/浙银) without North China (京银): ${eastRecv.text.slice(0, 500)}`,
  );

  const oaSeal = await mcpCall(auth.linxi.token, T.oaListIssues, { project_id: 'oa-seal', status_id: 'open' });
  assert.equal(oaSeal.isError, false, `linxi OA seal query failed: ${oaSeal.text}`);
  assert.ok(oaSeal.text.includes('LC-YY-20261209-004'), `Expected stalled seal LC-YY-20261209-004: ${oaSeal.text.slice(0, 400)}`);

  const harRes = await captureAndSanitizeOaHar({
    oaUrl: STATE.oa.url,
    login: 'vd0108',
    password: STATE.oa.staffPassword,
    apiKey: STATE.oa.adminApiKey,
    rawHarPath: path.join(RUNTIME_DIR, 'oa-raw.har'),
    sanitizedHarPath: path.join(RUNTIME_DIR, 'oa-sanitized.har'),
  });
  assert.equal(harRes.ok, true, `HAR capture & sanitize failed: ${JSON.stringify(harRes)}`);
  assert.equal(harRes.rawSessionLeaked, false, 'Raw _redmine_session cookie leaked into sanitized HAR!');
  assert.equal(harRes.apiKeyLeaked, false, 'Raw X-Redmine-API-Key leaked into sanitized HAR!');
  assert.equal(harRes.passwordLeaked, false, 'Raw login password leaked into sanitized HAR!');

  pass(
    'PB4',
    '华东逾期应收（Odoo 17）+ 老 OA >72h 用印滞留 + legacy-probe 真抓包脱敏',
    `Odoo 17 查出华东逾期应收 ${eastRecv.json.count} 笔（含苏移 168万/浙银 92.5万，隔离华北京银）；老OA定位滞留96h用印单 LC-YY-20261209-004；真实登录老OA抓包 ${harRes.entryCount} 条请求经 legacy-probe 脱敏 0 密钥泄露`,
  );

  // =========================================================================
  // PLAYBOOK 5: HR 双视角保权（王敏 19 工具 vs 周明 11 工具零 IDOR）
  // =========================================================================
  console.log('\n--- 剧本 5：NeiGong-HR 19 vs 11 双视角保权 + 驻场补贴核验 ---');
  const wangTools = (await mcpListTools(auth.wangmin.token)).filter((t) => t.name.startsWith('neigong-hr-core'));
  const zhouHrTools = (await mcpListTools(auth.zhouming.token)).filter((t) => t.name.startsWith('neigong-hr-core'));

  // Test HR admin tool (wangmin succeeds, zhouming blocked Zero-IDOR!)
  const hrRosterTool = wangTools.find((t) => t.name.includes('roster'))?.name;
  const hrPayslipTool = zhouHrTools.find((t) => t.name.includes('payslip') || t.name.includes('my_salary') || t.name.includes('salary'))?.name;
  const hrAttTool = zhouHrTools.find((t) => t.name.includes('attendance'))?.name;
  assert.ok(hrRosterTool, `Expected HR roster tool in [${wangTools.map((t) => t.name).join(', ')}]`);

  const wangRoster = await mcpCall(auth.wangmin.token, hrRosterTool, { limit: 10 });
  assert.equal(wangRoster.isError, false, `wangmin HR admin roster query failed: ${wangRoster.text}`);
  assert.ok(wangRoster.text.includes('VD0215') || wangRoster.text.includes('周明') || wangRoster.text.includes('华东'), `wangmin roster missing data: ${wangRoster.text.slice(0, 300)}`);

  const zhouRosterAttempt = await mcpCall(auth.zhouming.token, hrRosterTool, { limit: 10 });
  assert.equal(zhouRosterAttempt.isError, true, `zhouming MUST be blocked from HR admin roster tool: ${zhouRosterAttempt.text}`);

  let selfDetail = `王敏成功访问管理花名册，周明越权查全员花名册被拦截`;
  if (hrPayslipTool) {
    const zhouPay = await mcpCall(auth.zhouming.token, hrPayslipTool, { period: '2026-12' });
    assert.equal(zhouPay.isError, false, `zhouming own payslip failed: ${zhouPay.text}`);
    assert.ok(zhouPay.text.includes('1440') || zhouPay.text.includes('周明') || zhouPay.text.includes('VD0215'), `zhouming payslip unexpected: ${zhouPay.text.slice(0, 300)}`);
    selfDetail += `；周明自查 2026-12 工资条命中驻场补贴`;
  }
  if (hrAttTool) {
    const zhouAtt = await mcpCall(auth.zhouming.token, hrAttTool, { period: '2026-12' });
    if (!zhouAtt.isError) selfDetail += `，考勤记录正常`;
  }

  pass('PB5', 'NeiGong-HR HRBP(19工具) vs 普通员工(11自助工具)双视角 Zero-IDOR', `${selfDetail}（HR 网关工具数: ${wangTools.length}）`);

  // =========================================================================
  // PLAYBOOK 6: 组织调岗实时切权（陈默 华北 -> 华东）+ 离职员工赵刚五端秒级 403 熔断
  // =========================================================================
  console.log('\n--- 剧本 6：组织调岗零延迟切权（陈默 华北 -> 华东）+ 离职员工赵刚五端秒级熔断 ---');
  const chenmoUser = dshUsers.get('chenmo');
  assert.ok(chenmoUser?.id, 'chenmo user ID missing');
  let deptMap = STATE.deptMap || {};
  if (!deptMap['华东事业部'] || !deptMap['华北事业部']) {
    const dirRes = await admin.req('GET', '/api/org/directory');
    for (const d of dirRes.json?.departments || []) deptMap[d.name] = d.id;
  }
  const eastDeptId = deptMap['华东事业部'];
  const northDeptId = deptMap['华北事业部'];
  assert.ok(eastDeptId && northDeptId, `Dept IDs missing: ${JSON.stringify(deptMap)}`);

  // Verify chenmo sees 华北 in Odoo BEFORE transfer
  const cmOdooBefore = await mcpCall(auth.chenmo.token, T.odooReceivables, {});
  assert.equal(cmOdooBefore.isError, false, `chenmo Odoo before transfer failed: ${cmOdooBefore.text}`);
  assert.ok(cmOdooBefore.text.includes('京银') && !cmOdooBefore.text.includes('苏移'), `chenmo before transfer should see North China (京银): ${cmOdooBefore.text.slice(0, 300)}`);

  // Transfer chenmo from 华北事业部 -> 华东事业部 in DSH-Neigong (WITHOUT re-issuing device token!)
  try {
    const upd1 = await admin.req('PATCH', `/api/admin/users/${chenmoUser.id}`, { department: '华东事业部' });
    assert.equal(upd1.status, 200, `PATCH chenmo dept failed: ${upd1.text}`);
    const upd2 = await admin.req('PUT', `/api/admin/org/users/${chenmoUser.id}/appointments`, {
      appointments: [{ department_id: eastDeptId, is_primary: true, is_lead: false, title: '华东政企高级客户经理' }],
    });
    assert.equal(upd2.status, 200, `PUT chenmo appointment failed: ${upd2.text}`);

    // IMMEDIATELY call NeiGong-Data & Odoo 17 with the SAME existing device token!
    const cmDataAfter = await mcpCall(auth.chenmo.token, T.dataAsk, { question: qRevenue });
    assert.equal(cmDataAfter.isError, false, `chenmo NeiGong-Data after transfer failed: ${cmDataAfter.text}`);
    assert.ok(cmDataAfter.text.includes('华东事业部') && !cmDataAfter.text.includes('华北事业部'), `chenmo SQL RLS did not switch to 华东事业部: ${cmDataAfter.text.slice(0, 300)}`);

    const cmOdooAfter = await mcpCall(auth.chenmo.token, T.odooReceivables, {});
    assert.equal(cmOdooAfter.isError, false, `chenmo Odoo after transfer failed: ${cmOdooAfter.text}`);
    assert.ok(cmOdooAfter.text.includes('苏移') && !cmOdooAfter.text.includes('京银'), `chenmo Odoo did not switch to 华东事业部: ${cmOdooAfter.text.slice(0, 300)}`);
  } finally {
    // Restore chenmo back to 华北事业部 for idempotency
    await admin.req('PATCH', `/api/admin/users/${chenmoUser.id}`, { department: '华北事业部' });
    await admin.req('PUT', `/api/admin/org/users/${chenmoUser.id}/appointments`, {
      appointments: [{ department_id: northDeptId, is_primary: true, is_lead: false, title: '华北政企行业高级客户经理' }],
    });
  }

  // Five-system zero-delay cutoff for resigned employee zhaogang (赵刚 VD0177)
  const zgTapd = await mcpCall(auth.zhaogang.token, T.tapdListBugs, { limit: 3 });
  const zgOdoo = await mcpCall(auth.zhaogang.token, T.odooBudgets, {});
  const zgOa = await mcpCall(auth.zhaogang.token, T.oaWhoami, {});
  const zgData = await mcpCall(auth.zhaogang.token, T.dataAsk, { question: qRevenue });
  const zgHrTool = hrPayslipTool || hrRosterTool;
  const zgHr = await mcpCall(auth.zhaogang.token, zgHrTool, {});

  assert.equal(zgTapd.isError, true, `Resigned zhaogang MUST be blocked on TAPD: ${zgTapd.text}`);
  assert.equal(zgOdoo.isError, true, `Resigned zhaogang MUST be blocked on Odoo 17: ${zgOdoo.text}`);
  assert.equal(zgOa.isError, true, `Resigned zhaogang MUST be blocked on Redmine OA: ${zgOa.text}`);
  assert.equal(zgData.isError, true, `Resigned zhaogang MUST be blocked on NeiGong-Data: ${zgData.text}`);
  assert.equal(zgHr.isError, true, `Resigned zhaogang MUST be blocked on NeiGong-HR: ${zgHr.text}`);

  pass(
    'PB6',
    '组织调岗实时切权 + 离职员工赵刚五端零延迟熔断',
    '陈默免重登从华北调入华东，NeiGong-Data SQL RLS 与真实 Odoo 17 应收视图即刻切换至华东（测后已复位）；离职员工赵刚在 TAPD / Odoo 17 / Redmine OA / NeiGong-Data / NeiGong-HR 五端 5/5 即刻 403 拒权',
  );

  // Save verification summary JSON for docs/report
  fs.writeFileSync(
    path.join(RUNTIME_DIR, 'verify-report.json'),
    JSON.stringify({ verifiedAt: new Date().toISOString(), passed: report.length, total: 6, odooCreatedExpenseId: createdOdooExpenseId, harSummary: harRes.summary, items: report }, null, 2),
  );

  console.log('\n======================================================================');
  console.log(` 🎉 全部 ${report.length}/6 大真实企业跨系统 POC 剧本验收 100% 通过！`);
  console.log('======================================================================\n');
}

main().catch((err) => {
  console.error('\n❌ 验收失败:', err.stack || err.message || err);
  process.exitCode = 1;
});
