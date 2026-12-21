/**
 * 纯标准 MCP 连接自动发现与调用层：
 * 从 DSH 宿主的 ctx.tools 中识别所有已授权的 NeiGong-Data MCP 连接
 * （无论是经由内功台企业连接网关 mcp__ent__<slug>__<tool>，还是直连 mcp__<server>__<tool>），
 * 零硬编码 URL、零凭据落地，100% 复用内功台企业连接鉴权与审计链路。
 */

export const NEIGONG_DATA_TOOLS = Object.freeze([
  'ask_hybrid',
  'ask_data',
  'list_tables',
  'list_metrics',
  'run_readonly_sql',
  'ask_doc',
  'list_documents',
  'search_documents',
  'submit_feedback',
])

const TOOL_REGEX = new RegExp(
  `^mcp__(.+?)__(${NEIGONG_DATA_TOOLS.join('|')})$`,
)

function prettifySlug(slug) {
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .trim() || 'NeiGong-Data'
}

function extractPublishGroupLabel(description) {
  const m = /发布组[「『"']([^」』"']+)[」』"']/.exec(String(description || ''))
  const candidate = m ? m[1].trim() : ''
  if (!candidate || /(实名保权|系统发现通道|ee_jwt)/i.test(candidate)) return ''
  return candidate
}

/**
 * 扫描 DSH ctx.tools，按 MCP 连接前缀聚类出所有 NeiGong-Data 连接实例。
 */
export function discoverDataConnections(toolsService) {
  if (!toolsService || typeof toolsService.schemas !== 'function') return []
  let schemas = []
  try {
    schemas = toolsService.schemas() || []
  } catch {
    return []
  }

  const groups = new Map()
  for (const schema of schemas) {
    const fullName = String(schema?.name || '')
    const match = TOOL_REGEX.exec(fullName)
    if (!match) continue
    const prefix = match[1]
    const action = match[2]
    let entry = groups.get(prefix)
    if (!entry) {
      const parts = prefix.split('__').filter(Boolean)
      const slug = parts[parts.length - 1] || prefix
      entry = {
        id: prefix,
        connectionSlug: slug,
        serverNamespace: parts.length > 1 ? parts[0] : 'mcp',
        label: '',
        tools: {},
        descriptions: {},
      }
      groups.set(prefix, entry)
    }
    entry.tools[action] = fullName
    if (typeof schema?.description === 'string' && schema.description) {
      entry.descriptions[action] = schema.description
      if (!entry.label) {
        const extracted = extractPublishGroupLabel(schema.description)
        if (extracted) entry.label = extracted
      }
    }
  }

  const connections = []
  for (const entry of groups.values()) {
    const t = entry.tools
    // 至少具备问数或查文档的核心特征工具，避免误识别无关 MCP 服务
    const hasSignature = Boolean(
      t.ask_hybrid ||
      t.ask_data ||
      t.run_readonly_sql ||
      t.ask_doc ||
      (t.list_tables && t.search_documents),
    )
    if (!hasSignature) continue

    const capabilities = {
      hybrid: Boolean(t.ask_hybrid),
      data: Boolean(t.ask_data),
      sql: Boolean(t.run_readonly_sql),
      tables: Boolean(t.list_tables),
      metrics: Boolean(t.list_metrics),
      doc: Boolean(t.ask_doc),
      documents: Boolean(t.list_documents),
      search: Boolean(t.search_documents),
      feedback: Boolean(t.submit_feedback),
    }

    connections.push({
      id: entry.id,
      connectionSlug: entry.connectionSlug,
      serverNamespace: entry.serverNamespace,
      label: entry.label || prettifySlug(entry.connectionSlug),
      toolCount: Object.keys(t).length,
      capabilities,
      tools: t,
    })
  }

  connections.sort((a, b) => {
    if (b.toolCount !== a.toolCount) return b.toolCount - a.toolCount
    return a.label.localeCompare(b.label, 'zh-CN')
  })
  return connections
}

/**
 * 通过 DSH 宿主 ctx.tools 调用指定连接的 MCP 工具。
 */
export async function invokeConnectionTool(toolsService, connectionId, action, args = {}) {
  const connections = discoverDataConnections(toolsService)
  if (connections.length === 0) {
    throw Object.assign(
      new Error('当前账号尚未发现已授权的 NeiGong-Data MCP 连接。请在管理后台「企业连接」中接入独立部署的 NeiGong-Data MCP 服务并授权给当前部门/角色。'),
      { code: 'NO_CONNECTION', status: 404 },
    )
  }

  const target = connectionId
    ? connections.find((c) => c.id === connectionId || c.connectionSlug === connectionId)
    : connections[0]

  if (!target) {
    throw Object.assign(new Error(`未找到数据连接：${connectionId}`), { code: 'CONNECTION_NOT_FOUND', status: 404 })
  }

  const fullName = target.tools[action]
  if (!fullName) {
    throw Object.assign(
      new Error(`连接「${target.label}」未授权工具 ${action}`),
      { code: 'TOOL_NOT_AVAILABLE', status: 403 },
    )
  }

  const tool = typeof toolsService.get === 'function' ? toolsService.get(fullName) : null
  if (!tool || typeof tool.execute !== 'function') {
    throw Object.assign(
      new Error(`工具 ${fullName} 暂不可用，请稍后刷新连接状态`),
      { code: 'TOOL_UNAVAILABLE', status: 503 },
    )
  }

  const raw = await tool.execute(args)
  return { connection: target, fullName, raw }
}
