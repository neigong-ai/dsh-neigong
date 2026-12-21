/**
 * MCP 结果规范化与轻量图表推断（纯函数，无宿主依赖）。
 * 兼容独立部署的 NeiGong-Data Streamable HTTP MCP Server 返回的
 * structuredContent（优先）与文本 JSON 降级结构。
 */

export function extractMcpPayload(raw) {
  if (!raw || typeof raw !== 'object') {
    return { isError: false, text: raw == null ? '' : String(raw), structured: null }
  }
  const text = Array.isArray(raw.content)
    ? raw.content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
    : (typeof raw.text === 'string' ? raw.text : '')

  if (raw.isError) {
    return { isError: true, text: text || '远端 MCP 工具执行失败', structured: raw.structuredContent ?? null }
  }

  if (raw.structuredContent && typeof raw.structuredContent === 'object') {
    return { isError: false, text, structured: raw.structuredContent }
  }

  // 降级：尝试将 JSON 文本直接解析为结构化对象
  const trimmed = text.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') {
        return { isError: false, text, structured: parsed }
      }
    } catch {
      // 保留纯文本
    }
  }
  return { isError: false, text, structured: null }
}

function toFiniteNumber(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/[,¥$%]/g, '')
    if (!cleaned) return null
    const n = Number(cleaned)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function isTimeLikeName(name) {
  return /(date|time|month|year|day|quarter|week|dt|period|日期|月份|季度|年份|时间)/i.test(String(name || ''))
}

function isIdLikeName(name) {
  return /(^id$|_id$|^code$|_code$|编号|单号|序号|phone|mobile|email)/i.test(String(name || ''))
}

/**
 * 从查询结果行中推断交互图表规格；优先采用 NeiGong-Data 返回的 chart 定义，
 * 若未返回或结构不完整则按维度/指标列自动推导。
 */
export function inferChartSpec(rows, columns = [], serverChart = null) {
  if (!Array.isArray(rows) || rows.length < 2) return null
  const cols = Array.isArray(columns) && columns.length > 0
    ? columns.map(String)
    : Object.keys(rows[0] || {})
  if (cols.length < 2) return null

  const numericCols = []
  const labelCols = []

  for (const col of cols) {
    let numCount = 0
    let nonNull = 0
    for (const row of rows.slice(0, 30)) {
      const v = row?.[col]
      if (v === null || v === undefined || v === '') continue
      nonNull++
      if (toFiniteNumber(v) !== null) numCount++
    }
    if (nonNull > 0 && numCount / nonNull >= 0.8 && !isIdLikeName(col)) {
      numericCols.push(col)
    } else {
      labelCols.push(col)
    }
  }

  if (numericCols.length === 0) return null

  let xField = typeof serverChart?.xField === 'string' && cols.includes(serverChart.xField)
    ? serverChart.xField
    : (typeof serverChart?.x === 'string' && cols.includes(serverChart.x)
        ? serverChart.x
        : (labelCols[0] || cols[0]))

  let yFields = []
  if (Array.isArray(serverChart?.yFields) && serverChart.yFields.length) {
    yFields = serverChart.yFields.filter((f) => cols.includes(f))
  } else if (typeof serverChart?.yField === 'string' && cols.includes(serverChart.yField)) {
    yFields = [serverChart.yField]
  } else if (typeof serverChart?.y === 'string' && cols.includes(serverChart.y)) {
    yFields = [serverChart.y]
  }
  if (yFields.length === 0) {
    yFields = numericCols.filter((c) => c !== xField).slice(0, 3)
  }
  if (yFields.length === 0) return null

  const rawType = String(serverChart?.type || serverChart?.chartType || '').toLowerCase()
  let type = ['bar', 'line', 'pie'].includes(rawType) ? rawType : ''
  if (!type) {
    if (isTimeLikeName(xField)) type = 'line'
    else if (rows.length <= 6 && yFields.length === 1 && /占比|比例|构成|份额|分布|rate|ratio|share/i.test(yFields[0])) type = 'pie'
    else type = 'bar'
  }

  const points = rows.slice(0, 24).map((row, idx) => {
    const labelRaw = row?.[xField]
    const label = labelRaw === null || labelRaw === undefined || labelRaw === '' ? `#${idx + 1}` : String(labelRaw)
    const values = {}
    for (const yf of yFields) {
      values[yf] = toFiniteNumber(row?.[yf]) ?? 0
    }
    return { label, values }
  })

  return {
    type,
    title: typeof serverChart?.title === 'string' ? serverChart.title : '',
    xField,
    yFields,
    points,
  }
}

export function normalizeExploreResult(raw, fallbackMode = 'hybrid') {
  const { isError, text, structured } = extractMcpPayload(raw)
  if (isError) {
    return { ok: false, error: text || 'MCP 工具执行失败' }
  }
  const s = structured && typeof structured === 'object' ? structured : {}
  const nestedResult = s.result && typeof s.result === 'object' ? s.result : null
  const rows = Array.isArray(s.rows)
    ? s.rows
    : (Array.isArray(nestedResult?.rows) ? nestedResult.rows : [])
  const rawColumns = Array.isArray(s.columns)
    ? s.columns
    : (Array.isArray(nestedResult?.columns)
        ? nestedResult.columns
        : (rows[0] ? Object.keys(rows[0]) : []))
  const columns = rawColumns.map((c) => (typeof c === 'string' ? c : String(c?.name ?? c?.field ?? '')))
    .filter(Boolean)

  const maskedColumns = Array.isArray(s.masked_columns)
    ? s.masked_columns
    : (Array.isArray(nestedResult?.masked_columns) ? nestedResult.masked_columns : [])

  const rawRls = Array.isArray(s.rls_applied)
    ? s.rls_applied
    : (Array.isArray(nestedResult?.rls_applied) ? nestedResult.rls_applied : [])
  const rlsApplied = rawRls
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      table: String(r.table || ''),
      column: String(r.column || ''),
      claim: String(r.claim || ''),
      value: r.value == null ? '' : String(r.value),
      bypassed: Boolean(r.bypassed),
    }))

  const rawCaller = s.caller && typeof s.caller === 'object' ? s.caller : null
  const caller = rawCaller
    ? {
        auth_type: String(rawCaller.auth_type || ''),
        username: String(rawCaller.username || ''),
        full_name: String(rawCaller.full_name || rawCaller.username || ''),
        role: String(rawCaller.role || ''),
        dept: String(rawCaller.dept || ''),
        is_admin: Boolean(rawCaller.is_admin),
      }
    : null

  const totalRows = Number(
    s.total_rows ?? nestedResult?.total_rows ?? nestedResult?.row_count ?? s.row_count ?? rows.length,
  )
  const truncated = Boolean(s.truncated ?? nestedResult?.truncated ?? (totalRows > rows.length))
  const sql = String(s.sql_query || s.sql || '').trim()
  const content = String(s.content || text || '').trim()
  const citations = Array.isArray(s.citations)
    ? s.citations.map((c, idx) => ({
        index: Number(c?.index ?? idx + 1),
        document_id: String(c?.document_id || ''),
        kb_id: String(c?.kb_id || ''),
        filename: String(c?.filename || '未命名文档'),
        page_no: Number(c?.page_no ?? c?.page ?? 1),
        heading: String(c?.heading || c?.section_path || ''),
        snippet: String(c?.snippet || c?.content || ''),
        score: typeof c?.score === 'number' ? Number(c.score.toFixed(2)) : null,
        has_page_image: Boolean(c?.has_page_image),
      }))
    : []

  const followups = Array.isArray(s.followups)
    ? s.followups.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 6)
    : []

  const trace = Array.isArray(s.trace)
    ? s.trace.map((t, idx) => ({
        step: Number(t?.step ?? idx + 1),
        tool: String(t?.tool || ''),
        duration_ms: typeof t?.duration_ms === 'number' ? t.duration_ms : null,
        summary: String(t?.summary || ''),
      }))
    : []

  const chart = inferChartSpec(rows, columns, s.chart)
  const mode = String(s.routed_mode || s.mode || fallbackMode)

  return {
    ok: true,
    mode,
    content,
    sql,
    columns,
    rows,
    totalRows,
    truncated,
    maskedColumns,
    rlsApplied,
    caller,
    chart,
    citations,
    followups,
    trace,
    datasourceId: s.datasource_id || null,
    kbId: s.kb_id || null,
  }
}

export function normalizeTablesResult(raw) {
  const { isError, text, structured } = extractMcpPayload(raw)
  if (isError) return { ok: false, error: text || '读取数据地图失败' }
  const s = structured && typeof structured === 'object' ? structured : {}
  return {
    ok: true,
    datasources: Array.isArray(s.datasources) ? s.datasources : [],
    tables: Array.isArray(s.tables) ? s.tables : [],
    summary: text,
  }
}

export function normalizeMetricsResult(raw) {
  const { isError, text, structured } = extractMcpPayload(raw)
  if (isError) return { ok: false, error: text || '读取指标与样例失败' }
  const s = structured && typeof structured === 'object' ? structured : {}
  return {
    ok: true,
    publishGroup: String(s.publish_group || ''),
    metrics: Array.isArray(s.metrics) ? s.metrics : [],
    examples: Array.isArray(s.examples) ? s.examples : [],
    glossary: Array.isArray(s.glossary) ? s.glossary : [],
    presetQuestions: Array.isArray(s.preset_questions) ? s.preset_questions : [],
    summary: text,
  }
}

export function normalizeDocumentsResult(raw) {
  const { isError, text, structured } = extractMcpPayload(raw)
  if (isError) return { ok: false, error: text || '读取知识库目录失败' }
  const s = structured && typeof structured === 'object' ? structured : {}
  return {
    ok: true,
    publishGroup: String(s.publish_group || ''),
    knowledgeBases: Array.isArray(s.knowledge_bases) ? s.knowledge_bases : [],
    documents: Array.isArray(s.documents) ? s.documents : [],
    summary: text,
  }
}

export function normalizeSearchResult(raw) {
  const { isError, text, structured } = extractMcpPayload(raw)
  if (isError) return { ok: false, error: text || '文档检索失败' }
  const s = structured && typeof structured === 'object' ? structured : {}
  const hits = Array.isArray(s.hits)
    ? s.hits.map((h, idx) => ({
        rank: idx + 1,
        document_id: String(h?.document_id || ''),
        kb_id: String(h?.kb_id || ''),
        filename: String(h?.filename || '未命名文档'),
        page_no: Number(h?.page_no ?? h?.page ?? 1),
        heading: String(h?.section_path || h?.heading || ''),
        content: String(h?.content || ''),
        score: typeof h?.score === 'number' ? Number(h.score.toFixed(2)) : 0,
        bm25_score: typeof h?.bm25_score === 'number' ? Number(h.bm25_score.toFixed(2)) : null,
        vector_score: typeof h?.vector_score === 'number' ? Number(h.vector_score.toFixed(2)) : null,
        tree_score: typeof h?.tree_score === 'number' ? Number(h.tree_score.toFixed(2)) : null,
      }))
    : []
  return {
    ok: true,
    usedVector: Boolean(s.used_vector),
    treeHits: Array.isArray(s.tree_hits) ? s.tree_hits : [],
    hits,
    summary: text,
  }
}
