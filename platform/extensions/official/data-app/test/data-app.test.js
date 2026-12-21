import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import vm from 'node:vm'

import { discoverDataConnections, invokeConnectionTool } from '../lib/discovery.js'
import {
  inferChartSpec,
  normalizeDocumentsResult,
  normalizeExploreResult,
  normalizeMetricsResult,
  normalizeSearchResult,
  normalizeTablesResult,
} from '../lib/format.js'
import { apply } from '../index.js'

function createMockTools(definitions) {
  const byName = new Map(definitions.map((d) => [d.name, d]))
  return {
    schemas: () => definitions.map(({ name, description, parameters }) => ({ name, description, parameters })),
    get: (name) => byName.get(name),
  }
}

function createMockReqRes(method, url, body = undefined, headers = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers

  let statusCode = 200
  let respHeaders = {}
  let chunks = ''
  let doneResolve
  const done = new Promise((resolve) => { doneResolve = resolve })
  const res = {
    writeHead(status, hdrs = {}) {
      statusCode = status
      respHeaders = hdrs
    },
    end(payload = '') {
      chunks += String(payload)
      doneResolve({ status: statusCode, headers: respHeaders, json: chunks ? JSON.parse(chunks) : null })
    },
  }

  queueMicrotask(() => {
    if (body !== undefined) {
      req.emit('data', typeof body === 'string' ? body : JSON.stringify(body))
    }
    req.emit('end')
  })

  return { req, res, done }
}

test('discoverDataConnections auto-discovers multiple enterprise & direct NeiGong-Data MCP servers and ignores unrelated ones', () => {
  const tools = createMockTools([
    {
      name: 'mcp__ent__finance_data__ask_hybrid',
      description: '在发布组「集团经营分析」授权范围内智能混合问答',
      execute: async () => ({}),
    },
    { name: 'mcp__ent__finance_data__ask_data', description: '只读问数', execute: async () => ({}) },
    { name: 'mcp__ent__finance_data__list_tables', description: '列出表', execute: async () => ({}) },
    { name: 'mcp__ent__finance_data__run_readonly_sql', description: '执行 SQL', execute: async () => ({}) },
    { name: 'mcp__ent__finance_data__search_documents', description: '检索文档', execute: async () => ({}) },
    { name: 'mcp__hr_docs__ask_doc', description: '在发布组「HR制度库」授权范围内问答', execute: async () => ({}) },
    { name: 'mcp__hr_docs__list_documents', description: '列出文档', execute: async () => ({}) },
    { name: 'mcp__ent__gitea__list_issues', description: '无关工具', execute: async () => ({}) },
  ])

  const found = discoverDataConnections(tools)
  assert.equal(found.length, 2)
  assert.equal(found[0].id, 'ent__finance_data')
  assert.equal(found[0].label, '集团经营分析')
  assert.equal(found[0].capabilities.hybrid, true)
  assert.equal(found[0].capabilities.sql, true)
  assert.equal(found[0].capabilities.metrics, false)

  assert.equal(found[1].id, 'hr_docs')
  assert.equal(found[1].label, 'HR制度库')
  assert.equal(found[1].capabilities.doc, true)
  assert.equal(found[1].capabilities.documents, true)
})

test('inferChartSpec chooses line for time series, pie for ratios, and bar for categories', () => {
  const line = inferChartSpec([
    { month: '2026-01', revenue: 120 },
    { month: '2026-02', revenue: 165 },
  ])
  assert.equal(line.type, 'line')
  assert.equal(line.xField, 'month')
  assert.deepEqual(line.yFields, ['revenue'])

  const pie = inferChartSpec([
    { region: '华东', 营收占比: 42 },
    { region: '华北', 营收占比: 33 },
    { region: '华南', 营收占比: 25 },
  ])
  assert.equal(pie.type, 'pie')

  const bar = inferChartSpec([
    { region: '华东', revenue: 420, profit: 95 },
    { region: '华北', revenue: 330, profit: 72 },
  ])
  assert.equal(bar.type, 'bar')
  assert.deepEqual(bar.yFields, ['revenue', 'profit'])
})

test('normalizers unwrap structuredContent cleanly for hybrid ask, tables, metrics, documents, and search', () => {
  const explore = normalizeExploreResult({
    content: [{ type: 'text', text: '华东大区营收排名第一' }],
    structuredContent: {
      mode: 'hybrid',
      content: '华东大区已确认营收排名第一，预警红线为 85%。',
      sql_query: 'SELECT region, SUM(amount) AS revenue FROM sales GROUP BY region',
      result: {
        columns: ['region', 'revenue'],
        rows: [
          { region: '华东', revenue: 920000 },
          { region: '华北', revenue: 640000 },
        ],
        masked_columns: ['customer_tier'],
        rls_applied: [{ table: 'sales', column: 'region', claim: 'dept', value: '华东', bypassed: false }],
      },
      caller: { auth_type: 'ee_jwt_user', username: 'viewer', full_name: '华东分析师', role: 'viewer', dept: '华东', is_admin: false },
      citations: [{ index: 1, filename: '预算管理办法.pdf', page_no: 12, heading: '预警红线', snippet: '超 85% 触发预警', score: 9.42 }],
      followups: ['按月拆解华东趋势'],
    },
    isError: false,
  })
  assert.equal(explore.ok, true)
  assert.equal(explore.rows.length, 2)
  assert.deepEqual(explore.maskedColumns, ['customer_tier'])
  assert.equal(explore.rlsApplied.length, 1)
  assert.equal(explore.rlsApplied[0].column, 'region')
  assert.equal(explore.rlsApplied[0].value, '华东')
  assert.equal(explore.caller.dept, '华东')
  assert.equal(explore.chart.type, 'bar')
  assert.equal(explore.citations.length, 1)
  assert.equal(explore.followups[0], '按月拆解华东趋势')

  assert.equal(normalizeTablesResult({ structuredContent: { datasources: [{ id: 'ds1' }], tables: [{ table_name: 'orders' }] } }).tables.length, 1)
  assert.equal(normalizeMetricsResult({ structuredContent: { metrics: [{ id: 'm1', name: '毛利率' }] } }).metrics.length, 1)
  assert.equal(normalizeDocumentsResult({ structuredContent: { knowledge_bases: [{ id: 'kb1' }], documents: [{ id: 'd1' }] } }).documents.length, 1)
  assert.equal(normalizeSearchResult({ structuredContent: { used_vector: true, hits: [{ filename: '制度.pdf', page_no: 3, score: 8.5, content: '条款' }] } }).hits[0].rank, 1)
})

test('host plugin mounts auth-required HTTP routes, calls enterprise MCP tools, and handles pinned canvas + /data command', async () => {
  const routes = new Map()
  let registeredCommand = null

  const tools = createMockTools([
    {
      name: 'mcp__ent__biz_data__ask_hybrid',
      description: '在发布组「企业经营与制度」授权范围内混合问答',
      execute: async (args) => ({
        isError: false,
        content: [{ type: 'text', text: `回答：${args.question}` }],
        structuredContent: {
          mode: 'hybrid',
          content: `回答：${args.question}`,
          sql_query: 'SELECT region, revenue FROM biz_summary',
          result: {
            columns: ['region', 'revenue'],
            rows: [
              { region: '华东', revenue: 500 },
              { region: '华南', revenue: 320 },
            ],
          },
          citations: [{ index: 1, filename: '预算制度.pdf', page_no: 4, snippet: '预算红线 85%', score: 8.8 }],
        },
      }),
    },
    {
      name: 'mcp__ent__biz_data__run_readonly_sql',
      description: '只读 SQL',
      execute: async (args) => ({
        isError: false,
        structuredContent: {
          sql: args.sql,
          columns: ['region', 'revenue'],
          rows: [{ region: '华东', revenue: 500 }],
          masked_columns: ['phone'],
        },
      }),
    },
    {
      name: 'mcp__ent__biz_data__list_tables',
      description: '表列表',
      execute: async () => ({
        isError: false,
        structuredContent: {
          datasources: [{ id: 'ds1', name: '经营库', db_type: 'postgresql' }],
          tables: [{ datasource_id: 'ds1', schema_name: 'public', table_name: 'biz_summary', display_name: '经营汇总表', row_count: 120, columns_json: [], rls_column: 'region', rls_claim: 'dept', rls_bypass_admin: true }],
        },
      }),
    },
    {
      name: 'mcp__ent__biz_data__submit_feedback',
      description: '反馈飞轮',
      execute: async (args) => {
        if (args.note === '__NEED_CONFIRM__') {
          return {
            isError: true,
            content: [{ type: 'text', text: '请打开 http://127.0.0.1:8080/confirm/42 核对参数并点「同意」' }],
          }
        }
        return {
          isError: false,
          content: [{ type: 'text', text: `已记录 ${args.feedback} 反馈` }],
          structuredContent: {
            status: 'recorded',
            feedback_id: 'fb_001',
            feedback: args.feedback,
            note: args.note || '',
            recorded_by: 'viewer',
          },
        }
      },
    },
  ])

  const mockCtx = {
    inject(deps, fn) {
      if (deps.includes('tools')) fn({ tools })
      if (deps.includes('commands')) {
        fn({
          commands: {
            register(cmd) {
              registeredCommand = cmd
              return () => {}
            },
          },
        })
      }
      if (deps.includes('webServer')) {
        fn({
          webServer: {
            register(def) {
              routes.set(def.path, def)
              return () => routes.delete(def.path)
            },
          },
        })
      }
    },
  }

  apply(mockCtx, {})

  // Every route MUST enforce auth: 'required'
  assert.ok(routes.size >= 8)
  for (const [path, def] of routes.entries()) {
    assert.equal(def.auth, 'required', `Route ${path} must declare auth:'required'`)
  }

  // 1. GET /ent-data/status
  const s1 = createMockReqRes('GET', '/ent-data/status')
  await routes.get('/ent-data/status').handler(s1.req, s1.res)
  const statusRes = await s1.done
  assert.equal(statusRes.status, 200)
  assert.equal(statusRes.json.connections.length, 1)
  assert.equal(statusRes.json.connections[0].label, '企业经营与制度')

  // 2. POST /ent-data/ask
  const s2 = createMockReqRes('POST', '/ent-data/ask', { question: '华东营收怎么样？' }, { 'content-type': 'application/json' })
  await routes.get('/ent-data/ask').handler(s2.req, s2.res)
  const askRes = await s2.done
  assert.equal(askRes.status, 200)
  assert.equal(askRes.json.ok, true)
  assert.equal(askRes.json.chart.type, 'bar')
  assert.equal(askRes.json.citations.length, 1)

  // 3. POST /ent-data/sql
  const s3 = createMockReqRes('POST', '/ent-data/sql', { sql: 'SELECT * FROM biz_summary LIMIT 1' }, { 'content-type': 'application/json' })
  await routes.get('/ent-data/sql').handler(s3.req, s3.res)
  const sqlRes = await s3.done
  assert.equal(sqlRes.status, 200)
  assert.deepEqual(sqlRes.json.maskedColumns, ['phone'])

  // 4. POST /ent-data/metrics degrades gracefully when list_metrics is not exposed by older servers
  const s4 = createMockReqRes('POST', '/ent-data/metrics', {}, { 'content-type': 'application/json' })
  await routes.get('/ent-data/metrics').handler(s4.req, s4.res)
  const metricsRes = await s4.done
  assert.equal(metricsRes.status, 200)
  assert.equal(metricsRes.json.supported, false)

  // 5. POST /ent-data/pinned + GET /ent-data/pinned
  const s5 = createMockReqRes('POST', '/ent-data/pinned', { card: askRes.json }, { 'content-type': 'application/json' })
  await routes.get('/ent-data/pinned').handler(s5.req, s5.res)
  const pinRes = await s5.done
  assert.equal(pinRes.status, 200)
  assert.equal(pinRes.json.items.length, 1)

  // 6. /data slash command returns [ngd:<id>] artifact for inline commandview rendering
  assert.ok(registeredCommand)
  const cmdOut = await registeredCommand.handler({ rawInput: 'status' })
  assert.equal(cmdOut.kind, 'success')
  assert.match(cmdOut.text, /企业经营与制度/)

  const appended = []
  const cmdAsk = await registeredCommand.handler({
    rawInput: '华东营收怎么样？',
    agent: {
      session: {
        id: 'sess_1',
        events: [],
        append(type, data) { appended.push({ type, data }) },
      },
    },
  })
  assert.equal(cmdAsk.kind, 'success')
  assert.deepEqual(appended.map((e) => e.type), ['turn/start', 'turn/end'])
  const match = /^\[ngd:([^\]]+)\]/.exec(cmdAsk.text)
  assert.ok(match, 'Expected /data command output to include [ngd:<id>] artifact pointer')

  const sArt = createMockReqRes('GET', `/ent-data/artifact?id=${encodeURIComponent(match[1])}`)
  await routes.get('/ent-data/artifact').handler(sArt.req, sArt.res)
  const artRes = await sArt.done
  assert.equal(artRes.status, 200)
  assert.equal(artRes.json.item.chart.type, 'bar')
  assert.equal(artRes.json.item.citations.length, 1)

  // /data command artifacts MUST NOT appear in /ent-data/turn-artifacts (prevents duplicate cards with DataTurnTail)
  const sTurn = createMockReqRes('GET', `/ent-data/turn-artifacts?sessionId=sess_1&from=0&to=${Date.now() + 5000}`)
  await routes.get('/ent-data/turn-artifacts').handler(sTurn.req, sTurn.res)
  const turnRes = await sTurn.done
  assert.equal(turnRes.status, 200)
  assert.equal(turnRes.json.items.length, 0)

  // 6b. POST /ent-data/feedback surfaces DSH write-confirmation URL cleanly (HTTP 202) and writes after approval
  const sFbConfirm = createMockReqRes(
    'POST',
    '/ent-data/feedback',
    { artifactId: match[1], feedback: 'dislike', note: '__NEED_CONFIRM__' },
    { 'content-type': 'application/json' },
  )
  await routes.get('/ent-data/feedback').handler(sFbConfirm.req, sFbConfirm.res)
  const fbConfirmRes = await sFbConfirm.done
  assert.equal(fbConfirmRes.status, 202)
  assert.equal(fbConfirmRes.json.needsConfirm, true)
  assert.equal(fbConfirmRes.json.confirmUrl, 'http://127.0.0.1:8080/confirm/42')

  const sFb = createMockReqRes(
    'POST',
    '/ent-data/feedback',
    { artifactId: match[1], feedback: 'dislike', note: '按季度口径汇总' },
    { 'content-type': 'application/json' },
  )
  await routes.get('/ent-data/feedback').handler(sFb.req, sFb.res)
  const fbRes = await sFb.done
  assert.equal(fbRes.status, 200)
  assert.equal(fbRes.json.ok, true)
  assert.equal(fbRes.json.feedbackState.feedback, 'dislike')
  assert.equal(fbRes.json.feedbackState.feedbackId, 'fb_001')

  const sArtAfterFb = createMockReqRes('GET', `/ent-data/artifact?id=${encodeURIComponent(match[1])}`)
  await routes.get('/ent-data/artifact').handler(sArtAfterFb.req, sArtAfterFb.res)
  const artAfterFb = await sArtAfterFb.done
  assert.equal(artAfterFb.json.item.feedbackState.feedback, 'dislike')

  // 7. invokeConnectionTool rejects missing tool cleanly
  await assert.rejects(() => invokeConnectionTool(tools, 'ent__biz_data', 'ask_doc', {}), /未授权工具/)
})

test('client.js registers native DSH chat commandview, turnTail, composer pill, hero starters, header utility, and right sidebar studio', () => {
  const clientPath = fileURLToPath(new URL('../client.js', import.meta.url))
  const source = readFileSync(clientPath, 'utf8')

  let loadedModule = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) {
          loadedModule = mod
        },
      },
    },
    globalThis: {},
    document: {
      createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
      head: { append() {} },
    },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox)
  assert.ok(loadedModule)
  assert.equal(loadedModule.id, '@dsh-neigong/data-app')

  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
  }
  const plugin = loadedModule.factory((id) => {
    if (id === 'react') return fakeReact
    throw new Error(`Optional module ${id} not installed in unit test`)
  })
  assert.deepEqual([...plugin.inject], ['slots'])

  const registeredSlots = []
  const registeredRightTabs = []
  const fakeCtx = {
    effect(fn) { fn() },
    get(service) {
      if (service === 'slots') {
        return {
          inject(_name, fn) { fn() },
          register(opts, comp) {
            registeredSlots.push({ opts, comp })
            return () => {}
          },
        }
      }
      if (service === 'sidebarRightTabs') {
        return {
          register(tabDef) {
            registeredRightTabs.push(tabDef)
            return () => {}
          },
        }
      }
      return null
    },
  }

  plugin.apply(fakeCtx)
  assert.ok(registeredSlots.some((s) => s.opts.name === 'conversation.chat.commandview' && s.opts.key === 'data'))
  assert.ok(registeredSlots.some((s) => s.opts.name === 'conversation.chat.turnTail' && s.opts.id === 'ent-data-turn-viz'))
  assert.ok(registeredSlots.some((s) => s.opts.name === 'conversation.input.left' && s.opts.id === 'ent-data-composer-pill'))
  assert.ok(registeredSlots.some((s) => s.opts.name === 'conversation.hero.options' && s.opts.id === 'ent-data-hero-starters'))
  assert.ok(registeredSlots.some((s) => s.opts.name === 'conversation.session.header.utilities' && s.opts.id === 'ent-data-header-btn'))
  assert.ok(registeredSlots.some((s) => s.opts.name === 'sidebar.right.pane.tab' && s.opts.key === '@dsh-neigong/data-app/studio'))
  assert.equal(registeredRightTabs.length, 1)
  assert.equal(registeredRightTabs[0].kind, 'ent-data-studio')
})

test('readJsonBody decodes multi-byte UTF-8 Chinese JSON across 1-byte TCP chunks without corruption', async () => {
  const routes = new Map()
  const tools = createMockTools([
    {
      name: 'mcp__ent__biz_data__ask_hybrid',
      description: '混合问答',
      execute: async (args) => ({
        isError: false,
        content: [{ type: 'text', text: `回答：${args.question}` }],
        structuredContent: { mode: 'hybrid', content: `回答：${args.question}` },
      }),
    },
  ])
  apply({
    inject(deps, fn) {
      if (deps.includes('tools')) fn({ tools })
      if (deps.includes('webServer')) {
        fn({
          webServer: {
            register(def) {
              routes.set(def.path, def)
              return () => routes.delete(def.path)
            },
          },
        })
      }
    },
  }, {})

  const question = '华东大区已确认营收排名如何？预算红线是多少？'
  const payload = Buffer.from(JSON.stringify({ question }), 'utf8')
  const listeners = {}
  const req = {
    method: 'POST',
    url: '/ent-data/ask',
    headers: { 'content-type': 'application/json' },
    on(ev, fn) { listeners[ev] = fn },
  }
  let doneResolve
  const done = new Promise((r) => { doneResolve = r })
  let status = 200
  const res = {
    writeHead(code) { status = code },
    end(body) { doneResolve({ status, json: JSON.parse(String(body || '{}')) }) },
  }
  const pending = routes.get('/ent-data/ask').handler(req, res)
  for (let i = 0; i < payload.length; i += 1) {
    listeners.data(payload.subarray(i, i + 1))
  }
  listeners.end()
  await pending
  const splitRes = await done
  assert.equal(splitRes.status, 200)
  assert.equal(splitRes.json.question, question)
  assert.equal(splitRes.json.content, `回答：${question}`)
})
