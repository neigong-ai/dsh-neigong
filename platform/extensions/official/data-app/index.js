/**
 * @dsh-neigong/data-app 宿主入口（原生 DSH 对话融合版）：
 * - 直接复用 DSH 原生聊天页（底部输入框、左侧会话历史、多轮上下文）
 * - 自动发现经内功台企业 MCP 网关获批的独立 NeiGong-Data 服务（零 URL、零密钥）
 * - 监听 tools/execute 自动捕获所有 NeiGong-Data MCP 工具返回的结构化结果，供原生对话 turnTail 渲染图表与引用卡
 * - 注册 /data 斜杠命令：在原生底部输入框直接 /data <问题> 即可触发只读问数/混合问答并在对话流内渲染富卡片
 * - 提供带 auth: 'required' 的同源 JSON 通道支撑右侧栏「智能问数台」（画布 / 数据地图 / 制度速查）
 */
import { discoverDataConnections, invokeConnectionTool, NEIGONG_DATA_TOOLS } from './lib/discovery.js'
import {
  normalizeDocumentsResult,
  normalizeExploreResult,
  normalizeMetricsResult,
  normalizeSearchResult,
  normalizeTablesResult,
} from './lib/format.js'

export const name = '@dsh-neigong/data-app'

const MAX_HTTP_BODY = 64 * 1024
const MAX_PINNED_CARDS = 20
const MAX_ARTIFACTS = 120

const TOOL_SUFFIX_RE = new RegExp(`^mcp__(.+?)__(${NEIGONG_DATA_TOOLS.join('|')})$`)

function headerOf(req, key) {
  const value = req.headers?.[key]
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

function mediaType(req) {
  return headerOf(req, 'content-type').split(';')[0].trim().toLowerCase()
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function readJsonBody(req, limit = MAX_HTTP_BODY) {
  return new Promise((resolve) => {
    const chunks = []
    let totalBytes = 0
    let overflow = false
    req.on('data', (chunk) => {
      if (overflow) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      totalBytes += buf.byteLength
      if (totalBytes > limit) {
        overflow = true
        chunks.length = 0
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (overflow) return resolve({ __invalid: '请求体过大' })
      try {
        const raw = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : ''
        resolve(JSON.parse(raw === '' ? '{}' : raw))
      } catch {
        resolve({ __invalid: 'JSON 格式错误' })
      }
    })
    req.on('error', () => resolve({ __invalid: '读取请求流失败' }))
  })
}

function formatError(err) {
  const status = Number.isInteger(err?.status) ? err.status : 500
  const message = err instanceof Error ? err.message : String(err || '未知错误')
  return { status, payload: { ok: false, code: err?.code || 'INTERNAL_ERROR', error: message } }
}

function parseQueryParams(reqUrl) {
  try {
    return new URL(reqUrl, 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

export function apply(ctx, config = {}) {
  let toolsService = null
  let directInvokeDepth = 0
  const pinnedCards = []
  const artifactsById = new Map()
  const artifactOrder = []
  const activatedSessions = new Set()

  const callToolDirect = async (connectionId, action, args) => {
    directInvokeDepth += 1
    try {
      return await invokeConnectionTool(toolsService, connectionId, action, args)
    } finally {
      directInvokeDepth -= 1
    }
  }

  // DSH 原生会话页在未出现过 turn/start 前会停留在空会话 Hero 屏；
  // 首次在空白会话中执行 /data 斜杠命令时写入一个零 Token 的空回合锚点，
  // 立即退出 Hero 屏并把底部输入框与富图表卡片展现在左侧原生对话流中。
  const ensureSessionActive = (agent) => {
    const session = agent?.session
    if (!session || typeof session.append !== 'function') return
    const sid = String(session.id || '')
    if (sid && activatedSessions.has(sid)) return
    try {
      let hasTurn = false
      if (typeof session.query === 'function') {
        const found = session.query({ type: 'turn/start' })
        if (Array.isArray(found) && found.length > 0) hasTurn = true
      } else if (Array.isArray(session.events)) {
        hasTurn = session.events.some((e) => e?.type === 'turn/start')
      }
      if (!hasTurn) {
        session.append('turn/start', { turn: 1 })
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      }
      if (sid) activatedSessions.add(sid)
    } catch {
      // 宿主 session 未开放 append 时静默忽略
    }
  }

  const recordArtifact = (card) => {
    if (!card || typeof card !== 'object') return null
    const id = String(card.id || `ngd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
    const item = {
      id,
      at: Number(card.at || Date.now()),
      origin: String(card.origin || 'command'),
      sessionId: String(card.sessionId || ''),
      connectionId: String(card.connectionId || ''),
      connectionLabel: String(card.connectionLabel || ''),
      question: String(card.question || ''),
      mode: String(card.mode || 'hybrid'),
      toolUsed: String(card.toolUsed || ''),
      content: String(card.content || ''),
      sql: String(card.sql || ''),
      columns: Array.isArray(card.columns) ? card.columns.slice(0, 40) : [],
      rows: Array.isArray(card.rows) ? card.rows.slice(0, 100) : [],
      totalRows: Number(card.totalRows ?? (Array.isArray(card.rows) ? card.rows.length : 0)),
      truncated: Boolean(card.truncated),
      maskedColumns: Array.isArray(card.maskedColumns) ? card.maskedColumns : [],
      rlsApplied: Array.isArray(card.rlsApplied) ? card.rlsApplied : [],
      caller: card.caller && typeof card.caller === 'object' ? card.caller : null,
      feedbackState: card.feedbackState && typeof card.feedbackState === 'object' ? card.feedbackState : null,
      chart: card.chart && typeof card.chart === 'object' ? card.chart : null,
      citations: Array.isArray(card.citations) ? card.citations.slice(0, 12) : [],
      followups: Array.isArray(card.followups) ? card.followups.slice(0, 6) : [],
      trace: Array.isArray(card.trace) ? card.trace.slice(0, 12) : [],
      datasourceId: card.datasourceId || null,
      kbId: card.kbId || null,
      latencyMs: typeof card.latencyMs === 'number' ? card.latencyMs : null,
    }
    artifactsById.set(id, item)
    artifactOrder.push(id)
    while (artifactOrder.length > MAX_ARTIFACTS) {
      const oldest = artifactOrder.shift()
      if (oldest && oldest !== id) artifactsById.delete(oldest)
    }
    return item
  }

  const pushPinned = (card) => {
    const saved = recordArtifact(card)
    if (!saved) return null
    const existingIdx = pinnedCards.findIndex((p) => p.id === saved.id)
    if (existingIdx >= 0) pinnedCards.splice(existingIdx, 1)
    pinnedCards.unshift(saved)
    if (pinnedCards.length > MAX_PINNED_CARDS) pinnedCards.length = MAX_PINNED_CARDS
    return saved
  }

  const runDirectAsk = async ({ connectionId, question, mode = 'hybrid', datasourceId, kbId, sessionId = '' }) => {
    const connections = discoverDataConnections(toolsService)
    const conn = connectionId
      ? connections.find((c) => c.id === connectionId || c.connectionSlug === connectionId)
      : connections[0]

    if (!conn) {
      throw Object.assign(
        new Error('未检测到已授权的 NeiGong-Data MCP 连接，请先在内功台管理后台「企业连接」中添加独立部署的 NeiGong-Data Streamable HTTP MCP 服务。'),
        { code: 'NO_CONNECTION', status: 404 },
      )
    }

    let action = 'ask_hybrid'
    if (mode === 'ask_data') action = conn.tools.ask_data ? 'ask_data' : 'ask_hybrid'
    else if (mode === 'ask_doc') action = conn.tools.ask_doc ? 'ask_doc' : 'ask_hybrid'
    else action = conn.tools.ask_hybrid ? 'ask_hybrid' : (conn.tools.ask_data ? 'ask_data' : 'ask_doc')

    const toolArgs = { question }
    if (datasourceId && (action === 'ask_hybrid' || action === 'ask_data')) {
      toolArgs.datasource_id = String(datasourceId)
    }
    if (kbId && (action === 'ask_hybrid' || action === 'ask_doc')) {
      toolArgs.kb_id = String(kbId)
    }

    const started = Date.now()
    const { connection, raw } = await callToolDirect(conn.id, action, toolArgs)
    const normalized = normalizeExploreResult(raw, mode)
    if (!normalized.ok) {
      throw Object.assign(new Error(normalized.error || '查询失败'), { code: 'QUERY_FAILED', status: 400 })
    }
    const item = recordArtifact({
      ...normalized,
      origin: 'command',
      question,
      sessionId,
      connectionId: connection.id,
      connectionLabel: connection.label,
      toolUsed: action,
      latencyMs: Date.now() - started,
    })
    pushPinned(item)
    return item
  }

  // 1. 订阅 DSH 宿主工具表
  ctx.inject(['tools'], (scope) => {
    toolsService = scope.tools
    return () => {
      if (toolsService === scope.tools) toolsService = null
    }
  })

  // 2. 监听宿主 tools/execute：凡是在原生 DSH 对话中由模型触发的 NeiGong-Data MCP 调用，
  //    自动记录结构化结果（图表、明细表、SQL、脱敏标注、制度引用），供 conversation.chat.turnTail 在消息流中原生渲染！
  if (typeof ctx.on === 'function') {
    ctx.on('tools/execute', async (exec, next) => {
      const started = Date.now()
      const result = await next()
      if (directInvokeDepth > 0) return result
      try {
        const fullName = String(exec?.name || '')
        const match = TOOL_SUFFIX_RE.exec(fullName)
        if (match) {
          const prefix = match[1]
          const action = match[2]
          if (['ask_hybrid', 'ask_data', 'run_readonly_sql', 'ask_doc', 'search_documents'].includes(action)) {
            const sessionId = String(exec?.agent?.session?.id || exec?.sessionId || '')
            const args = exec?.args || exec?.input || {}
            const conns = discoverDataConnections(toolsService)
            const matchedConn = conns.find((c) => c.id === prefix)
            const question = String(args?.question || args?.query || (action === 'run_readonly_sql' ? '只读 SQL 查询' : ''))
            let normalized
            if (action === 'search_documents') {
              const sr = normalizeSearchResult(result)
              if (sr.ok && sr.hits.length > 0) {
                normalized = {
                  ok: true,
                  mode: 'ask_doc',
                  content: sr.summary,
                  citations: sr.hits.map((h) => ({
                    index: h.rank,
                    document_id: h.document_id,
                    kb_id: h.kb_id,
                    filename: h.filename,
                    page_no: h.page_no,
                    heading: h.heading,
                    snippet: h.content,
                    score: h.score,
                  })),
                }
              }
            } else {
              normalized = normalizeExploreResult(result, action === 'run_readonly_sql' ? 'sql' : action)
            }
            if (normalized?.ok) {
              const saved = recordArtifact({
                ...normalized,
                origin: 'tool',
                at: Date.now(),
                sessionId,
                question,
                connectionId: matchedConn?.id || prefix,
                connectionLabel: matchedConn?.label || prefix,
                toolUsed: action,
                latencyMs: Date.now() - started,
              })
              if (saved && (saved.rows.length > 0 || saved.citations.length > 0)) {
                pushPinned(saved)
              }
            }
          }
        }
      } catch {
        // 捕获展示记录失败绝不影响主对话工具返回
      }
      return result
    })
  }

  // 3. 注册 /data 斜杠命令：在原生 DSH 底部输入框直接发 /data <问题>，
  //    直接走企业 MCP 连接并返回富卡片引用（零额外大模型 Token，秒级出交互图表与制度溯源）
  ctx.inject(['commands'], (scope) => {
    if (!scope.commands || typeof scope.commands.register !== 'function') return () => {}
    return scope.commands.register({
      name: 'data',
      description: '通过企业 NeiGong-Data MCP 直接问数与查制度，并在对话中渲染交互图表与原件引用',
      input: { hint: '[status | data:问题 | doc:问题 | sql:SELECT ... | 任意业务问题]' },
      recordInput: true,
      async handler(invocation) {
        const rawInput = String(invocation?.rawInput ?? invocation?.args ?? '').trim()
        const agent = invocation?.agent
        const sessionId = String(agent?.session?.id || agent?.sessionId || invocation?.session?.id || '')
        ensureSessionActive(agent)
        const connections = discoverDataConnections(toolsService)

        if (!rawInput || rawInput === 'status') {
          if (connections.length === 0) {
            return {
              kind: 'error',
              text: '当前未检测到已授权的 NeiGong-Data MCP 连接。请管理员在内功台后台「企业连接」中接入独立部署的 NeiGong-Data Streamable HTTP MCP 端点并授权。',
            }
          }
          const lines = connections.map((c) => {
            const caps = [
              c.capabilities.hybrid && '智能混合',
              c.capabilities.data && '问数',
              c.capabilities.sql && '只读SQL',
              c.capabilities.doc && '制度问答',
              c.capabilities.search && '混合检索',
            ].filter(Boolean).join(' · ')
            return `- **${c.label}**（\`${c.connectionSlug}\`，${c.toolCount} 个只读 MCP 工具：${caps}）`
          })
          return {
            kind: 'success',
            text: `已连接 ${connections.length} 个 NeiGong-Data MCP 服务（直接输入 \`/data 问题\` 或在右侧「智能问数台」查看数据地图与制度）：\n${lines.join('\n')}`,
          }
        }

        // 支持前缀模式：sql: / data: / doc:
        try {
          let item
          if (/^sql\s*[:：]/i.test(rawInput)) {
            const sql = rawInput.replace(/^sql\s*[:：]\s*/i, '').trim()
            const started = Date.now()
            const { connection, raw } = await callToolDirect(undefined, 'run_readonly_sql', { sql })
            const normalized = normalizeExploreResult(raw, 'sql')
            if (!normalized.ok) return { kind: 'error', text: normalized.error || '只读 SQL 执行失败' }
            item = pushPinned({
              ...normalized,
              origin: 'command',
              sql: normalized.sql || sql,
              question: sql,
              sessionId,
              connectionId: connection.id,
              connectionLabel: connection.label,
              toolUsed: 'run_readonly_sql',
              latencyMs: Date.now() - started,
            })
          } else {
            let mode = 'hybrid'
            let question = rawInput
            if (/^data\s*[:：]/i.test(rawInput)) {
              mode = 'ask_data'
              question = rawInput.replace(/^data\s*[:：]\s*/i, '').trim()
            } else if (/^doc\s*[:：]/i.test(rawInput)) {
              mode = 'ask_doc'
              question = rawInput.replace(/^doc\s*[:：]\s*/i, '').trim()
            }
            item = await runDirectAsk({ question, mode, sessionId })
          }

          return {
            kind: 'success',
            text: `[ngd:${item.id}]\n${item.content || '查询已完成'}`,
          }
        } catch (err) {
          return {
            kind: 'error',
            text: err instanceof Error ? err.message : String(err || '问数查询失败'),
          }
        }
      },
    })
  })

  // 4. 注册带 auth: 'required' 鉴权围栏的同源 JSON 通道
  ctx.inject(['webServer'], (scope) => {
    const requirePostJson = async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
        return null
      }
      if (mediaType(req) !== 'application/json') {
        sendJson(res, 415, { ok: false, error: '仅接受 application/json 请求' })
        return null
      }
      const body = await readJsonBody(req)
      if (body.__invalid) {
        sendJson(res, 400, { ok: false, error: body.__invalid })
        return null
      }
      return body
    }

    const handleStatus = async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      const connections = discoverDataConnections(toolsService)
      sendJson(res, 200, {
        ok: true,
        plugin: name,
        version: '0.2.0',
        defaultConnectionId: config.defaultConnection || connections[0]?.id || '',
        connections,
        pinnedCount: pinnedCards.length,
        latestPinned: pinnedCards[0] || null,
      })
    }

    const handleArtifact = async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      const params = parseQueryParams(req.url)
      const id = String(params.get('id') || '').trim()
      if (!id) return sendJson(res, 400, { ok: false, error: '缺少 artifact id' })
      const item = artifactsById.get(id)
      if (!item) return sendJson(res, 404, { ok: false, error: '记录已过期或不存在' })
      return sendJson(res, 200, { ok: true, item })
    }

    const handleTurnArtifacts = async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      const params = parseQueryParams(req.url)
      const sessionId = String(params.get('sessionId') || '').trim()
      const from = Number(params.get('from') || 0)
      const to = Number(params.get('to') || Date.now() + 60_000)
      const items = []
      for (const id of artifactOrder) {
        const it = artifactsById.get(id)
        if (!it || it.origin !== 'tool') continue
        if (sessionId && it.sessionId && it.sessionId !== sessionId) continue
        if (Number.isFinite(from) && from > 0 && it.at < from - 1500) continue
        if (Number.isFinite(to) && to > 0 && it.at > to + 5000) continue
        items.push(it)
      }
      return sendJson(res, 200, { ok: true, items })
    }

    const handleAsk = async (req, res) => {
      const body = await requirePostJson(req, res)
      if (!body) return
      const question = String(body.question || '').trim()
      if (!question) return sendJson(res, 400, { ok: false, error: '请输入要查询的问题' })
      const mode = ['hybrid', 'ask_data', 'ask_doc'].includes(body.mode) ? body.mode : 'hybrid'
      try {
        const item = await runDirectAsk({
          connectionId: body.connectionId,
          question,
          mode,
          datasourceId: body.datasourceId,
          kbId: body.kbId,
          sessionId: String(body.sessionId || ''),
        })
        sendJson(res, 200, { ok: true, ...item })
      } catch (err) {
        const { status, payload } = formatError(err)
        sendJson(res, status, payload)
      }
    }

    const handleSql = async (req, res) => {
      const body = await requirePostJson(req, res)
      if (!body) return
      const sql = String(body.sql || '').trim()
      if (!sql) return sendJson(res, 400, { ok: false, error: 'SQL 语句不能为空' })

      const args = { sql }
      if (body.datasourceId) args.datasource_id = String(body.datasourceId)

      const started = Date.now()
      try {
        const { connection, raw } = await callToolDirect(body.connectionId, 'run_readonly_sql', args)
        const normalized = normalizeExploreResult(raw, 'sql')
        if (!normalized.ok) return sendJson(res, 400, normalized)
        const payload = {
          ...normalized,
          sql: normalized.sql || sql,
          connectionId: connection.id,
          connectionLabel: connection.label,
          latencyMs: Date.now() - started,
        }
        if (body.artifactId && artifactsById.has(body.artifactId)) {
          const prev = artifactsById.get(body.artifactId)
          artifactsById.set(body.artifactId, { ...prev, ...payload, id: body.artifactId })
        }
        sendJson(res, 200, payload)
      } catch (err) {
        const { status, payload } = formatError(err)
        sendJson(res, status, payload)
      }
    }

    const handleTables = async (req, res) => {
      const body = await requirePostJson(req, res)
      if (!body) return
      const args = body.datasourceId ? { datasource_id: String(body.datasourceId) } : {}
      try {
        const { connection, raw } = await invokeConnectionTool(toolsService, body.connectionId, 'list_tables', args)
        const normalized = normalizeTablesResult(raw)
        sendJson(res, normalized.ok ? 200 : 400, {
          ...normalized,
          connectionId: connection.id,
          connectionLabel: connection.label,
        })
      } catch (err) {
        const { status, payload } = formatError(err)
        sendJson(res, status, payload)
      }
    }

    const handleMetrics = async (req, res) => {
      const body = await requirePostJson(req, res)
      if (!body) return
      const args = body.datasourceId ? { datasource_id: String(body.datasourceId) } : {}
      try {
        const { connection, raw } = await invokeConnectionTool(toolsService, body.connectionId, 'list_metrics', args)
        const normalized = normalizeMetricsResult(raw)
        sendJson(res, normalized.ok ? 200 : 400, {
          ...normalized,
          connectionId: connection.id,
          connectionLabel: connection.label,
        })
      } catch (err) {
        if (err?.code === 'TOOL_NOT_AVAILABLE') {
          return sendJson(res, 200, {
            ok: true,
            supported: false,
            metrics: [],
            examples: [],
            glossary: [],
            presetQuestions: [],
          })
        }
        const { status, payload } = formatError(err)
        sendJson(res, status, payload)
      }
    }

    const handleDocuments = async (req, res) => {
      const body = await requirePostJson(req, res)
      if (!body) return
      const args = body.kbId ? { kb_id: String(body.kbId) } : {}
      try {
        const { connection, raw } = await invokeConnectionTool(toolsService, body.connectionId, 'list_documents', args)
        const normalized = normalizeDocumentsResult(raw)
        sendJson(res, normalized.ok ? 200 : 400, {
          ...normalized,
          connectionId: connection.id,
          connectionLabel: connection.label,
        })
      } catch (err) {
        if (err?.code === 'TOOL_NOT_AVAILABLE') {
          return sendJson(res, 200, {
            ok: true,
            supported: false,
            knowledgeBases: [],
            documents: [],
          })
        }
        const { status, payload } = formatError(err)
        sendJson(res, status, payload)
      }
    }

    const handleSearch = async (req, res) => {
      const body = await requirePostJson(req, res)
      if (!body) return
      const query = String(body.query || '').trim()
      if (!query) return sendJson(res, 400, { ok: false, error: '请输入检索关键词' })
      const args = {
        query,
        top_k: Math.min(10, Math.max(1, Number(body.topK || 6))),
      }
      if (body.kbId) args.kb_id = String(body.kbId)
      const started = Date.now()
      try {
        const { connection, raw } = await invokeConnectionTool(toolsService, body.connectionId, 'search_documents', args)
        const normalized = normalizeSearchResult(raw)
        sendJson(res, normalized.ok ? 200 : 400, {
          ...normalized,
          connectionId: connection.id,
          connectionLabel: connection.label,
          latencyMs: Date.now() - started,
        })
      } catch (err) {
        const { status, payload } = formatError(err)
        sendJson(res, status, payload)
      }
    }

    const handlePinned = async (req, res) => {
      if (req.method === 'GET') {
        return sendJson(res, 200, { ok: true, items: pinnedCards })
      }
      const body = await requirePostJson(req, res)
      if (!body) return
      if (body.action === 'delete' && body.id) {
        const idx = pinnedCards.findIndex((p) => p.id === body.id)
        if (idx >= 0) pinnedCards.splice(idx, 1)
        return sendJson(res, 200, { ok: true, items: pinnedCards })
      }
      const saved = pushPinned(body.card || body)
      return sendJson(res, 200, { ok: true, item: saved, items: pinnedCards })
    }

    const handleFeedback = async (req, res) => {
      const body = await requirePostJson(req, res)
      if (!body) return
      const feedback = String(body.feedback || '').trim()
      if (!['like', 'dislike'].includes(feedback)) {
        return sendJson(res, 400, { ok: false, error: 'feedback 仅支持 like 或 dislike' })
      }
      const artifact = body.artifactId ? artifactsById.get(String(body.artifactId)) : null
      const question = String(body.question || artifact?.question || '').trim()
      if (!question) {
        return sendJson(res, 400, { ok: false, error: '缺少原始问题 question' })
      }
      const args = {
        question,
        feedback,
        note: String(body.note || '').trim().slice(0, 1000),
        sql_query: String(body.sql || artifact?.sql || '').trim().slice(0, 4000),
        content: String(body.content || artifact?.content || '').trim().slice(0, 4000),
        mode: String(body.mode || artifact?.mode || 'hybrid'),
      }
      if (body.datasourceId || artifact?.datasourceId) {
        args.datasource_id = String(body.datasourceId || artifact.datasourceId)
      }
      try {
        const { connection, raw } = await callToolDirect(
          body.connectionId || artifact?.connectionId,
          'submit_feedback',
          args,
        )
        const parsed = normalizeExploreResult(raw, 'feedback')
        if (!parsed.ok) {
          const confirmMatch = /https?:\/\/[^\s"'<>]+\/confirm\/\d+/i.exec(String(parsed.error || ''))
          if (confirmMatch) {
            return sendJson(res, 202, {
              ok: false,
              needsConfirm: true,
              confirmUrl: confirmMatch[0],
              error: parsed.error,
            })
          }
          return sendJson(res, 400, parsed)
        }
        const sc = raw?.structuredContent && typeof raw.structuredContent === 'object' ? raw.structuredContent : {}
        const feedbackState = {
          feedback,
          note: args.note,
          feedbackId: String(sc.feedback_id || ''),
          recordedBy: String(sc.recorded_by || ''),
          recordedAt: Date.now(),
        }
        if (artifact) {
          artifactsById.set(artifact.id, { ...artifact, feedbackState })
          const pIdx = pinnedCards.findIndex((p) => p.id === artifact.id)
          if (pIdx >= 0) pinnedCards[pIdx] = { ...pinnedCards[pIdx], feedbackState }
        }
        sendJson(res, 200, {
          ok: true,
          connectionId: connection.id,
          connectionLabel: connection.label,
          feedbackState,
          message: parsed.content || '反馈已同步至 NeiGong-Data 语义层调优飞轮',
        })
      } catch (err) {
        const { status, payload } = formatError(err)
        sendJson(res, status, payload)
      }
    }

    const disposers = [
      scope.webServer.register({ kind: 'exact', path: '/ent-data/status', auth: 'required', handler: handleStatus }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/artifact', auth: 'required', handler: handleArtifact }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/turn-artifacts', auth: 'required', handler: handleTurnArtifacts }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/ask', auth: 'required', handler: handleAsk }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/sql', auth: 'required', handler: handleSql }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/tables', auth: 'required', handler: handleTables }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/metrics', auth: 'required', handler: handleMetrics }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/documents', auth: 'required', handler: handleDocuments }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/search', auth: 'required', handler: handleSearch }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/pinned', auth: 'required', handler: handlePinned }),
      scope.webServer.register({ kind: 'exact', path: '/ent-data/feedback', auth: 'required', handler: handleFeedback }),
    ]
    return () => {
      for (const remove of disposers) {
        try { remove() } catch { /* ignore */ }
      }
    }
  })
}
