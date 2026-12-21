/**
 * @dsh-neigong/data-app 浏览器端原生 UI（DSH 原生对话深度融合版）：
 * - 不另起割裂的独立聊天页，直接使用 DSH 原生聊天页（底部输入框、左侧会话历史、多轮上下文）
 * - conversation.chat.commandview (key='data') + conversation.chat.turnTail：
 *     在原生对话回复流内直接渲染交互式 SVG 图表（柱/折/饼/明细表）、脱敏护栏徽章、原地改 SQL 重跑与制度引用卡片
 * - conversation.input.left + conversation.hero.options + conversation.session.header.utilities：
 *     在原生底部输入框与空会话首屏提供一键唤起「智能问数台」右侧栏与精选问数快捷入口
 * - sidebar.right.pane.tab：
 *     官方右侧栏承载「智能问数台」（问数画布 / 数据地图 / 制度速查），点击表、指标或制度直接发送到左侧原生对话
 */
window.__ModuleLoader__.load({
  id: '@dsh-neigong/data-app',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const Primitives = (() => {
      try { return require('@deepseek-ai/dsh-client-ui-primitives') } catch { return null }
    })()

    const hostWriteClipboard = Primitives && typeof Primitives.writeClipboard === 'function'
      ? Primitives.writeClipboard
      : null

    const STUDIO_TAB_ID = '@dsh-neigong/data-app/studio'
    const STUDIO_KIND = 'ent-data-studio'

    const API = {
      status: '/ent-data/status',
      artifact: '/ent-data/artifact',
      turnArtifacts: '/ent-data/turn-artifacts',
      ask: '/ent-data/ask',
      sql: '/ent-data/sql',
      tables: '/ent-data/tables',
      metrics: '/ent-data/metrics',
      documents: '/ent-data/documents',
      search: '/ent-data/search',
      pinned: '/ent-data/pinned',
      feedback: '/ent-data/feedback',
    }

    const CHART_COLORS = [
      'var(--nd-accent)',
      'var(--nd-blue)',
      'var(--nd-amber)',
      'var(--nd-violet)',
      'var(--nd-rose)',
      '#06b6d4',
    ]

    const MASK_LABELS = {
      phone: { label: '手机号脱敏', tone: 'amber' },
      id_card: { label: '证件号脱敏', tone: 'rose' },
      name: { label: '姓名脱敏', tone: 'amber' },
      email: { label: '邮箱脱敏', tone: 'blue' },
      hide_detail: { label: '仅聚合禁明细', tone: 'rose' },
      aggregate_only: { label: '仅聚合禁明细', tone: 'rose' },
    }

    // 跨聊天消息卡片、输入框胶囊与右侧栏共享实时状态
    const shared = (globalThis[Symbol.for('dsh-neigong.data-app.v2')] ??= {
      status: null,
      statusPromise: null,
      metaByConn: new Map(),
      pinned: [],
      activeCanvasId: '',
      activeTab: 'canvas', // canvas | atlas | knowledge
      lastCommandError: '',
      selectedCitation: null,
      inputDraftSetter: null,
      listeners: new Set(),
    })

    const notify = () => {
      for (const fn of [...shared.listeners]) {
        try { fn() } catch { /* ignore */ }
      }
    }

    const CSS = [
      // ── Design Tokens (100% aligned with Neigong Light & Dark themes) ──
      ':root{',
      '--nd-canvas:#f7f7f8;--nd-surface:#ffffff;--nd-surface-soft:#f3f4f6;--nd-surface-hover:#fbfcfd;',
      '--nd-ink:#0d0d0d;--nd-ink-2:#374151;--nd-muted:#5e5e5e;--nd-faint:#8a8a8a;',
      '--nd-edge:rgba(0,0,0,0.08);--nd-edge-strong:rgba(0,0,0,0.14);--nd-edge-hover:rgba(16,163,127,0.38);',
      '--nd-accent:#10a37f;--nd-accent-hover:#0d8a6a;--nd-accent-soft:rgba(16,163,127,0.10);--nd-accent-border:rgba(16,163,127,0.28);',
      '--nd-blue:#2563eb;--nd-blue-soft:rgba(37,99,235,0.10);',
      '--nd-amber:#d97706;--nd-amber-soft:rgba(217,119,6,0.11);',
      '--nd-rose:#e11d48;--nd-rose-soft:rgba(225,29,72,0.10);',
      '--nd-violet:#7c3aed;--nd-violet-soft:rgba(124,58,237,0.10);',
      '--nd-code-bg:#141619;--nd-code-fg:#e6edf3;--nd-code-muted:#8b949e;',
      '--nd-shadow:0 1px 2px rgba(0,0,0,0.03),0 8px 24px -16px rgba(0,0,0,0.10);',
      '--nd-ease:cubic-bezier(0.2,0.8,0.2,1)}',

      'body[data-ds-dark-theme]{',
      '--nd-canvas:#1f1f1f;--nd-surface:#282828;--nd-surface-soft:#222222;--nd-surface-hover:#2e2e2e;',
      '--nd-ink:#f0f2f1;--nd-ink-2:#d1d5db;--nd-muted:#a3a8a5;--nd-faint:#757a77;',
      '--nd-edge:rgba(255,255,255,0.08);--nd-edge-strong:rgba(255,255,255,0.16);--nd-edge-hover:rgba(52,211,153,0.42);',
      '--nd-accent:#34d399;--nd-accent-hover:#10b981;--nd-accent-soft:rgba(52,211,153,0.13);--nd-accent-border:rgba(52,211,153,0.32);',
      '--nd-blue:#60a5fa;--nd-blue-soft:rgba(96,165,250,0.15);',
      '--nd-amber:#fbbf24;--nd-amber-soft:rgba(251,191,36,0.14);',
      '--nd-rose:#fb7185;--nd-rose-soft:rgba(251,113,133,0.14);',
      '--nd-violet:#a78bfa;--nd-violet-soft:rgba(167,139,250,0.15);',
      '--nd-code-bg:#16171a;--nd-code-fg:#e6edf3;--nd-code-muted:#8b949e;',
      '--nd-shadow:inset 0 1px 0 rgba(255,255,255,0.05),0 6px 20px -10px rgba(0,0,0,0.45)}',

      '.nd-num{font-variant-numeric:tabular-nums}',

      // ── Composer Pill & Header Button ──
      '.nd-chip-btn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:999px;',
      'border:1px solid var(--nd-edge);background:transparent;color:var(--nd-muted);font-size:12px;font-weight:550;cursor:pointer;',
      'transition:all .15s var(--nd-ease);white-space:nowrap}',
      '.nd-chip-btn:hover{border-color:var(--nd-accent-border);color:var(--nd-ink);background:var(--nd-accent-soft)}',
      '.nd-chip-btn[data-connected="true"]{border-color:var(--nd-accent-border);color:var(--nd-ink);background:color-mix(in srgb,var(--nd-accent) 9%,transparent)}',
      '.nd-dot{width:6.5px;height:6.5px;border-radius:999px;flex-shrink:0}',
      '.nd-dot-ok{background:var(--nd-accent);box-shadow:0 0 0 2.5px var(--nd-accent-soft)}',
      '.nd-dot-off{background:var(--nd-amber)}',

      // ── Hero Quick Chips (Right under DSH native empty-chat bottom composer) ──
      '.nd-hero-strip{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;max-width:100%;overflow:hidden}',
      '.nd-hero-pill{display:inline-flex;align-items:center;gap:5px;padding:4.5px 10px;border-radius:999px;max-width:176px;min-width:0;',
      'border:1px solid var(--nd-edge);background:var(--nd-surface);color:var(--nd-ink-2);font-size:11.5px;font-weight:500;',
      'cursor:pointer;transition:all .15s var(--nd-ease);box-shadow:0 1px 2px rgba(0,0,0,0.03);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.nd-hero-pill:hover{border-color:var(--nd-accent-border);color:var(--nd-ink);background:var(--nd-accent-soft);transform:translateY(-1px)}',

      // ── Inline Chat Message Card (commandview & turnTail) ──
      '.nd-msg-card{width:100%;margin:6px 0;background:var(--nd-surface);border:1px solid var(--nd-edge);border-radius:15px;',
      'box-shadow:var(--nd-shadow);overflow:hidden;color:var(--nd-ink);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Inter",sans-serif}',
      '.nd-msg-card *{box-sizing:border-box}',
      '.nd-msg-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;',
      'padding:11px 15px;border-bottom:1px solid var(--nd-edge);background:color-mix(in srgb,var(--nd-surface) 92%,var(--nd-accent-soft))}',
      '.nd-msg-head-left{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}',
      '.nd-emblem{width:24px;height:24px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;',
      'background:linear-gradient(135deg,var(--nd-accent),#0d9488);color:#fff;flex-shrink:0}',
      '.nd-msg-title{font-size:13.5px;font-weight:640;color:var(--nd-ink);line-height:1.35}',
      '.nd-msg-body{padding:14px 16px;display:flex;flex-direction:column;gap:14px}',

      // ── Prose & Badges ──
      '.nd-prose{font-size:13.5px;line-height:1.7;color:var(--nd-ink)}',
      '.nd-prose p{margin:0 0 7px}.nd-prose p:last-child{margin-bottom:0}',
      '.nd-prose h3,.nd-prose h4{margin:9px 0 5px;font-size:13.5px;font-weight:650}',
      '.nd-prose ul{margin:5px 0;padding-left:18px}.nd-prose li{margin:2.5px 0}',

      '.nd-tag{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:550;white-space:nowrap}',
      '.nd-tag-accent{background:var(--nd-accent-soft);color:var(--nd-accent)}',
      '.nd-tag-blue{background:var(--nd-blue-soft);color:var(--nd-blue)}',
      '.nd-tag-amber{background:var(--nd-amber-soft);color:var(--nd-amber)}',
      '.nd-tag-rose{background:var(--nd-rose-soft);color:var(--nd-rose)}',
      '.nd-tag-violet{background:var(--nd-violet-soft);color:var(--nd-violet)}',
      '.nd-tag-neutral{background:var(--nd-surface-soft);color:var(--nd-muted);border:1px solid var(--nd-edge)}',

      // ── Buttons & Pills ──
      '.nd-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:27px;padding:0 10px;border-radius:8px;',
      'border:1px solid var(--nd-edge);background:var(--nd-surface);color:var(--nd-ink-2);font-size:11.5px;font-weight:550;cursor:pointer;',
      'transition:all .14s var(--nd-ease);white-space:nowrap}',
      '.nd-btn:hover:not(:disabled){border-color:var(--nd-edge-strong);color:var(--nd-ink);background:var(--nd-surface-hover)}',
      '.nd-btn:active:not(:disabled){transform:scale(0.985)}',
      '.nd-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.nd-btn-primary{background:var(--nd-accent);border-color:var(--nd-accent);color:#fff}',
      '.nd-btn-primary:hover:not(:disabled){background:var(--nd-accent-hover);border-color:var(--nd-accent-hover);color:#fff}',
      '.nd-btn-ghost{background:transparent;border-color:transparent;color:var(--nd-muted);padding:0 7px}',
      '.nd-btn-ghost:hover:not(:disabled){background:var(--nd-surface-soft);color:var(--nd-ink)}',

      '.nd-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.nd-pill{border:1px solid var(--nd-edge);background:transparent;color:var(--nd-muted);font-size:11.5px;font-weight:500;',
      'padding:3px 9px;border-radius:999px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:all .14s var(--nd-ease)}',
      '.nd-pill:hover{color:var(--nd-ink);border-color:var(--nd-edge-strong)}',
      '.nd-pill[data-active="true"]{background:var(--nd-accent-soft);border-color:var(--nd-accent-border);color:var(--nd-accent);font-weight:600}',

      // ── Visualization Panel ──
      '.nd-viz{border:1px solid var(--nd-edge);border-radius:12px;background:var(--nd-canvas);overflow:hidden}',
      '.nd-viz-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 11px;',
      'background:var(--nd-surface);border-bottom:1px solid var(--nd-edge)}',
      '.nd-viz-body{padding:12px 14px;background:var(--nd-surface)}',
      '.nd-chart-wrap{width:100%;position:relative}',
      '.nd-chart-legend{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;font-size:11.5px;color:var(--nd-muted)}',
      '.nd-legend-item{display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;color:inherit;padding:2px 5px;border-radius:6px;font:inherit}',
      '.nd-legend-swatch{width:8.5px;height:8.5px;border-radius:2.5px;flex-shrink:0}',
      '.nd-chart-tooltip{position:absolute;top:2px;right:4px;padding:4px 9px;border-radius:8px;font-size:11px;',
      'background:var(--nd-surface-soft);border:1px solid var(--nd-edge);color:var(--nd-ink);pointer-events:none}',

      // ── Hairline Table ──
      '.nd-table-wrap{overflow:auto;max-height:320px}',
      '.nd-table{width:100%;border-collapse:collapse;font-size:12px}',
      '.nd-table th{text-align:left;padding:8px 10px;font-size:11px;font-weight:600;color:var(--nd-muted);',
      'background:var(--nd-surface-soft);border-bottom:1px solid var(--nd-edge);position:sticky;top:0;white-space:nowrap}',
      '.nd-table td{padding:7px 10px;border-bottom:1px solid var(--nd-edge);color:var(--nd-ink);white-space:nowrap;max-width:240px;overflow:hidden;text-overflow:ellipsis}',
      '.nd-table tbody tr:hover td{background:var(--nd-surface-hover)}',
      '.nd-table tbody tr:last-child td{border-bottom:0}',
      '.nd-masked-val{display:inline-flex;align-items:center;padding:1px 6px;border-radius:5px;font-size:10.5px;font-weight:550;background:var(--nd-rose-soft);color:var(--nd-rose)}',

      // ── SQL Box ──
      '.nd-sql-box{border-radius:10px;overflow:hidden;border:1px solid var(--nd-edge);background:var(--nd-code-bg);color:var(--nd-code-fg)}',
      '.nd-sql-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 11px;border-bottom:1px solid rgba(255,255,255,0.08);font-size:11px;color:var(--nd-code-muted)}',
      '.nd-sql-pre{margin:0;padding:10px 12px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,monospace;font-size:11.5px;line-height:1.58;overflow:auto;max-height:200px;white-space:pre-wrap}',
      '.nd-sql-editor{width:100%;min-height:86px;padding:10px 12px;border:0;outline:none;resize:vertical;background:transparent;color:var(--nd-code-fg);font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,monospace;font-size:11.5px;line-height:1.58}',

      // ── Citations & Followups ──
      '.nd-cite-chip{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:8px;border:1px solid var(--nd-edge);',
      'background:var(--nd-surface-soft);color:var(--nd-ink-2);font-size:11.5px;cursor:pointer;transition:all .14s var(--nd-ease)}',
      '.nd-cite-chip:hover{border-color:var(--nd-accent-border);color:var(--nd-ink);background:var(--nd-accent-soft)}',
      '.nd-cite-idx{width:16px;height:16px;border-radius:4.5px;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;background:var(--nd-accent);color:#fff}',
      '.nd-followup-btn{border:1px dashed var(--nd-edge-strong);background:transparent;color:var(--nd-muted);font-size:11.5px;',
      'padding:3.5px 9px;border-radius:999px;cursor:pointer;transition:all .14s var(--nd-ease)}',
      '.nd-followup-btn:hover{border-style:solid;border-color:var(--nd-accent-border);color:var(--nd-accent);background:var(--nd-accent-soft)}',

      // ── Right Sidebar Studio Panel ──
      '.nd-side{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--nd-canvas);color:var(--nd-ink);',
      'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Inter",sans-serif;-webkit-font-smoothing:antialiased}',
      '.nd-side *{box-sizing:border-box}',
      '.nd-side-head{padding:12px 14px 10px;border-bottom:1px solid var(--nd-edge);background:var(--nd-surface);display:flex;flex-direction:column;gap:10px;flex-shrink:0}',
      '.nd-side-body{flex:1;min-height:0;overflow:auto;padding:12px 14px 28px;display:flex;flex-direction:column;gap:12px}',
      '.nd-seg{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:3px;padding:3px;border-radius:10px;background:var(--nd-surface-soft);border:1px solid var(--nd-edge)}',
      '.nd-seg-btn{border:0;background:transparent;color:var(--nd-muted);font-size:12px;font-weight:550;padding:5px 8px;border-radius:7px;',
      'cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;transition:all .14s var(--nd-ease)}',
      '.nd-seg-btn[data-active="true"]{background:var(--nd-surface);color:var(--nd-ink);box-shadow:0 1px 3px rgba(0,0,0,0.08)}',
      '.nd-side-card{background:var(--nd-surface);border:1px solid var(--nd-edge);border-radius:12px;padding:12px 13px;display:flex;flex-direction:column;gap:8px;box-shadow:var(--nd-shadow)}',
      '.nd-input{width:100%;height:32px;padding:0 10px;border-radius:9px;border:1px solid var(--nd-edge);background:var(--nd-surface);color:var(--nd-ink);font:inherit;font-size:12.5px;outline:none}',
      '.nd-input:focus{border-color:var(--nd-accent-border);box-shadow:0 0 0 2.5px var(--nd-accent-soft)}',
      '.nd-score-bar{height:4.5px;border-radius:999px;background:var(--nd-surface-soft);overflow:hidden;width:72px}',
      '.nd-score-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,var(--nd-accent),var(--nd-blue))}',
      '@keyframes nd-pulse{0%,100%{opacity:.4}50%{opacity:1}}',
      '.nd-running{display:flex;align-items:center;gap:9px;padding:11px 14px;border-radius:12px;background:var(--nd-surface);border:1px solid var(--nd-edge);font-size:12.5px;color:var(--nd-muted)}',
      '.nd-running-dot{width:7px;height:7px;border-radius:999px;background:var(--nd-accent);animation:nd-pulse 1.1s ease-in-out infinite}',
      '.nd-err{padding:10px 13px;border-radius:10px;background:var(--nd-rose-soft);color:var(--nd-rose);font-size:12px;border:1px solid color-mix(in srgb,var(--nd-rose) 24%,transparent)}',
      '.nd-guard-box{padding:12px 14px;border-radius:12px;background:color-mix(in srgb,var(--nd-amber-soft) 72%,var(--nd-surface));border:1px solid color-mix(in srgb,var(--nd-amber) 32%,transparent);color:var(--nd-ink);display:flex;flex-direction:column;gap:6px;margin:6px 0}',
      '.nd-guard-head{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:650;color:var(--nd-amber)}',
      '.nd-guard-body{font-size:12px;line-height:1.65;color:var(--nd-ink-2)}',
      '.nd-fb-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:10px;border-top:1px solid var(--nd-edge)}',
      '.nd-fb-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--nd-edge);background:transparent;color:var(--nd-muted);font-size:11.5px;font-weight:500;cursor:pointer;transition:all .14s var(--nd-ease)}',
      '.nd-fb-btn:hover:not(:disabled){border-color:var(--nd-accent-border);color:var(--nd-ink);background:var(--nd-accent-soft)}',
      '.nd-fb-btn[data-active="like"]{border-color:var(--nd-accent-border);background:var(--nd-accent-soft);color:var(--nd-accent);font-weight:600}',
      '.nd-fb-btn[data-active="dislike"]{border-color:color-mix(in srgb,var(--nd-amber) 38%,transparent);background:var(--nd-amber-soft);color:var(--nd-amber);font-weight:600}',
      '.nd-fb-form{display:flex;gap:6px;align-items:center;width:100%;margin-top:6px}',
    ].join('')

    async function callApi(url, body) {
      const res = await fetch(
        url,
        body === undefined
          ? { credentials: 'same-origin', headers: { accept: 'application/json' } }
          : {
              method: 'POST',
              credentials: 'same-origin',
              headers: { accept: 'application/json', 'content-type': 'application/json' },
              body: JSON.stringify(body),
            },
      )
      return res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
    }

    async function ensureStatus(force = false) {
      if (!force && shared.status) return shared.status
      if (!force && shared.statusPromise) return shared.statusPromise
      shared.statusPromise = callApi(API.status)
        .then((res) => {
          if (res?.ok) {
            shared.status = res
            if (res.latestPinned && !shared.pinned.some((p) => p.id === res.latestPinned.id)) {
              shared.pinned = [res.latestPinned, ...shared.pinned]
            }
            notify()
          }
          return shared.status
        })
        .finally(() => { shared.statusPromise = null })
      return shared.statusPromise
    }

    async function refreshPinned() {
      const res = await callApi(API.pinned)
      if (res?.ok && Array.isArray(res.items)) {
        shared.pinned = res.items
        if (!shared.activeCanvasId && res.items[0]?.id) {
          shared.activeCanvasId = res.items[0].id
        }
        notify()
      }
      return res
    }

    async function ensureMetadata(conn, force = false) {
      if (!conn?.id) return null
      if (!force && shared.metaByConn.has(conn.id)) return shared.metaByConn.get(conn.id)
      const [tblRes, metRes, docRes] = await Promise.all([
        conn.capabilities.tables ? callApi(API.tables, { connectionId: conn.id }) : Promise.resolve(null),
        conn.capabilities.metrics ? callApi(API.metrics, { connectionId: conn.id }) : Promise.resolve(null),
        conn.capabilities.documents ? callApi(API.documents, { connectionId: conn.id }) : Promise.resolve(null),
      ])
      const meta = {
        datasources: tblRes?.ok ? (tblRes.datasources || []) : [],
        tables: tblRes?.ok ? (tblRes.tables || []) : [],
        metrics: metRes?.ok ? (metRes.metrics || []) : [],
        examples: metRes?.ok ? (metRes.examples || []) : [],
        presetQuestions: metRes?.ok ? (metRes.presetQuestions || []) : [],
        knowledgeBases: docRes?.ok ? (docRes.knowledgeBases || []) : [],
        documents: docRes?.ok ? (docRes.documents || []) : [],
      }
      shared.metaByConn.set(conn.id, meta)
      notify()
      return meta
    }

    function copyText(text) {
      if (hostWriteClipboard) {
        try { hostWriteClipboard(String(text || '')); return true } catch { /* fallback */ }
      }
      try {
        if (navigator?.clipboard?.writeText) {
          void navigator.clipboard.writeText(String(text || ''))
          return true
        }
      } catch { /* ignore */ }
      return false
    }

    function downloadCsv(filename, columns, rows) {
      if (!Array.isArray(columns) || !columns.length || !Array.isArray(rows)) return
      const esc = (v) => {
        const s = v === null || v === undefined ? '' : String(v)
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
      }
      const lines = [columns.map(esc).join(','), ...rows.map((r) => columns.map((c) => esc(r?.[c])).join(','))]
      const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }

    function formatCompact(n) {
      const v = Number(n)
      if (!Number.isFinite(v)) return '0'
      const abs = Math.abs(v)
      if (abs >= 1e8) return `${(v / 1e8).toFixed(2)}亿`
      if (abs >= 1e4) return `${(v / 1e4).toFixed(1)}万`
      if (Number.isInteger(v)) return v.toLocaleString('zh-CN')
      return v.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
    }

    function formatCell(v) {
      if (v === null || v === undefined) return '—'
      if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('zh-CN') : v.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
      if (typeof v === 'object') return JSON.stringify(v)
      return String(v)
    }

    function renderInlineMarkdown(text) {
      const tokens = []
      const re = /(\*\*[^*]+\*\*|`[^`]+`|\[\d+\])/g
      let last = 0
      let m
      let idx = 0
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) tokens.push(text.slice(last, m.index))
        const raw = m[0]
        if (raw.startsWith('**') && raw.endsWith('**')) {
          tokens.push(h('strong', { key: `b-${idx++}`, style: { fontWeight: 650, color: 'var(--nd-ink)' } }, raw.slice(2, -2)))
        } else if (raw.startsWith('`') && raw.endsWith('`')) {
          tokens.push(h('code', {
            key: `c-${idx++}`,
            style: {
              padding: '1px 5px', borderRadius: 5, fontSize: '0.9em',
              background: 'var(--nd-surface-soft)', border: '1px solid var(--nd-edge)',
              fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
            },
          }, raw.slice(1, -1)))
        } else {
          tokens.push(h('span', {
            key: `r-${idx++}`,
            className: 'nd-num',
            style: {
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              margin: '0 2px', padding: '0 5px', borderRadius: 5, fontSize: 11, fontWeight: 650,
              background: 'var(--nd-accent-soft)', color: 'var(--nd-accent)',
            },
          }, raw))
        }
        last = m.index + raw.length
      }
      if (last < text.length) tokens.push(text.slice(last))
      return tokens
    }

    function renderSimpleMarkdown(text) {
      const cleaned = String(text || '').replace(/^\[ngd:[^\]]+\]\s*/i, '')
      const lines = cleaned.split(/\r?\n/)
      const blocks = []
      let listItems = []
      const flushList = () => {
        if (!listItems.length) return
        blocks.push(h('ul', { key: `ul-${blocks.length}` }, listItems))
        listItems = []
      }
      lines.forEach((raw, idx) => {
        const line = raw.trim()
        if (!line) { flushList(); return }
        if (line.startsWith('### ')) {
          flushList()
          blocks.push(h('h3', { key: idx }, renderInlineMarkdown(line.slice(4))))
        } else if (line.startsWith('#### ')) {
          flushList()
          blocks.push(h('h4', { key: idx }, renderInlineMarkdown(line.slice(5))))
        } else if (line.startsWith('- ') || line.startsWith('* ')) {
          listItems.push(h('li', { key: idx }, renderInlineMarkdown(line.slice(2))))
        } else {
          flushList()
          blocks.push(h('p', { key: idx }, renderInlineMarkdown(line)))
        }
      })
      flushList()
      return h('div', { className: 'nd-prose' }, blocks)
    }

    function DataBarsIcon({ size = 14 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('rect', { x: 3, y: 12, width: 4, height: 8, rx: 1.2 }),
        h('rect', { x: 10, y: 7, width: 4, height: 13, rx: 1.2 }),
        h('rect', { x: 17, y: 4, width: 4, height: 16, rx: 1.2 }),
      )
    }

    // ── Hand-Crafted Interactive SVG Chart (Bar / Line / Donut Pie) ──
    function InteractiveSvgChart({ chart, mode }) {
      const [hovered, setHovered] = useState(null)
      const [hiddenSeries, setHiddenSeries] = useState(() => new Set())
      if (!chart || !Array.isArray(chart.points) || chart.points.length === 0) return null

      const chartType = mode || chart.type || 'bar'
      const allYFields = chart.yFields || []
      const yFields = allYFields.filter((f) => !hiddenSeries.has(f))
      const activeYFields = yFields.length > 0 ? yFields : allYFields.slice(0, 1)
      const points = chart.points
      const width = 640
      const height = 224

      const toggleSeries = (yf) => {
        if (allYFields.length <= 1) return
        setHiddenSeries((prev) => {
          const next = new Set(prev)
          if (next.has(yf)) next.delete(yf)
          else if (allYFields.length - next.size > 1) next.add(yf)
          return next
        })
      }

      if (chartType === 'pie') {
        const yf = activeYFields[0]
        const slices = points
          .map((p, idx) => ({ label: p.label, value: Math.max(0, Number(p.values?.[yf] ?? 0)), color: CHART_COLORS[idx % CHART_COLORS.length] }))
          .filter((s) => s.value > 0)
        const total = slices.reduce((sum, s) => sum + s.value, 0) || 1
        let angle = -Math.PI / 2
        const cx = 110
        const cy = 104
        const rOuter = 80
        const rInner = 46

        const arcs = slices.map((s, idx) => {
          const sweep = (s.value / total) * Math.PI * 2
          const end = angle + sweep
          const large = sweep > Math.PI ? 1 : 0
          const x1 = cx + rOuter * Math.cos(angle)
          const y1 = cy + rOuter * Math.sin(angle)
          const x2 = cx + rOuter * Math.cos(end)
          const y2 = cy + rOuter * Math.sin(end)
          const ix1 = cx + rInner * Math.cos(end)
          const iy1 = cy + rInner * Math.sin(end)
          const ix2 = cx + rInner * Math.cos(angle)
          const iy2 = cy + rInner * Math.sin(angle)
          const d = `M ${x1} ${y1} A ${rOuter} ${rOuter} 0 ${large} 1 ${x2} ${y2} L ${ix1} ${iy1} A ${rInner} ${rInner} 0 ${large} 0 ${ix2} ${iy2} Z`
          angle = end
          return { ...s, d, pct: ((s.value / total) * 100).toFixed(1), idx }
        })

        const active = hovered !== null ? arcs[hovered] : null
        return h('div', { className: 'nd-chart-wrap', style: { display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' } },
          h('svg', { viewBox: '0 0 220 208', style: { width: 204, height: 192, flexShrink: 0 } },
            arcs.map((a) =>
              h('path', {
                key: a.idx,
                d: a.d,
                fill: a.color,
                opacity: hovered === null || hovered === a.idx ? 0.92 : 0.35,
                style: { cursor: 'pointer', transition: 'opacity .14s' },
                onMouseEnter: () => setHovered(a.idx),
                onMouseLeave: () => setHovered(null),
              }),
            ),
            h('text', { x: cx, y: cy - 3, textAnchor: 'middle', fill: 'var(--nd-muted)', fontSize: 10.5 }, active ? active.label.slice(0, 9) : '总计'),
            h('text', { x: cx, y: cy + 15, textAnchor: 'middle', fill: 'var(--nd-ink)', fontSize: 14, fontWeight: 700, className: 'nd-num' }, active ? `${active.pct}%` : formatCompact(total)),
          ),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, flex: 1, minWidth: 160 } },
            arcs.slice(0, 8).map((a) =>
              h('div', {
                key: a.idx,
                onMouseEnter: () => setHovered(a.idx),
                onMouseLeave: () => setHovered(null),
                style: {
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                  padding: '4px 8px', borderRadius: 7, fontSize: 11.5, cursor: 'pointer',
                  background: hovered === a.idx ? 'var(--nd-surface-soft)' : 'transparent',
                },
              },
                h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                  h('span', { className: 'nd-legend-swatch', style: { background: a.color } }),
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, a.label),
                ),
                h('span', { className: 'nd-num', style: { color: 'var(--nd-muted)', fontWeight: 550 } }, `${formatCompact(a.value)} (${a.pct}%)`),
              ),
            ),
          ),
        )
      }

      const pad = { top: 16, right: 16, bottom: 34, left: 54 }
      const plotW = width - pad.left - pad.right
      const plotH = height - pad.top - pad.bottom

      let maxVal = 0
      for (const p of points) {
        for (const yf of activeYFields) {
          const v = Number(p.values?.[yf] ?? 0)
          if (v > maxVal) maxVal = v
        }
      }
      if (maxVal <= 0) maxVal = 1
      const yTicks = [0, 0.25, 0.5, 0.75, 1].map((r) => maxVal * r)
      const stepX = plotW / Math.max(points.length, 1)
      const activePt = hovered !== null ? points[hovered] : null

      return h('div', { className: 'nd-chart-wrap' },
        h('div', { className: 'nd-chart-legend' },
          allYFields.map((yf, idx) => {
            const off = hiddenSeries.has(yf)
            return h('button', {
              key: yf,
              type: 'button',
              className: 'nd-legend-item',
              onClick: () => toggleSeries(yf),
              title: allYFields.length > 1 ? '点击切换显示/隐藏该指标序列' : yf,
              style: { cursor: allYFields.length > 1 ? 'pointer' : 'default', opacity: off ? 0.35 : 1, textDecoration: off ? 'line-through' : 'none' },
            },
              h('span', { className: 'nd-legend-swatch', style: { background: CHART_COLORS[idx % CHART_COLORS.length] } }),
              yf,
            )
          }),
        ),
        activePt && h('div', { className: 'nd-chart-tooltip nd-num' },
          h('strong', null, activePt.label),
          ' · ',
          activeYFields.map((yf) => `${yf}: ${formatCompact(activePt.values?.[yf])}`).join(' | '),
        ),
        h('svg', { viewBox: `0 0 ${width} ${height}`, style: { width: '100%', height: 'auto', display: 'block', maxHeight: 236 } },
          yTicks.map((tv, i) => {
            const y = pad.top + plotH - (tv / maxVal) * plotH
            return h('g', { key: i },
              h('line', { x1: pad.left, x2: width - pad.right, y1: y, y2: y, stroke: 'var(--nd-edge)', strokeDasharray: i === 0 ? '' : '3 3' }),
              h('text', { x: pad.left - 7, y: y + 3.5, textAnchor: 'end', fill: 'var(--nd-faint)', fontSize: 10, className: 'nd-num' }, formatCompact(tv)),
            )
          }),
          chartType === 'line'
            ? activeYFields.map((yf) => {
                const sIdx = allYFields.indexOf(yf)
                const coords = points.map((p, idx) => {
                  const x = pad.left + (points.length === 1 ? plotW / 2 : (idx / (points.length - 1)) * plotW)
                  const y = pad.top + plotH - (Math.max(0, Number(p.values?.[yf] ?? 0)) / maxVal) * plotH
                  return { x, y, idx }
                })
                const pathD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x} ${c.y}`).join(' ')
                const areaD = `${pathD} L ${coords[coords.length - 1].x} ${pad.top + plotH} L ${coords[0].x} ${pad.top + plotH} Z`
                const color = CHART_COLORS[sIdx % CHART_COLORS.length]
                return h('g', { key: yf },
                  yf === activeYFields[0] && h('path', { d: areaD, fill: color, opacity: 0.11 }),
                  h('path', { d: pathD, fill: 'none', stroke: color, strokeWidth: 2.2, strokeLinejoin: 'round', strokeLinecap: 'round' }),
                  coords.map((c) =>
                    h('circle', {
                      key: c.idx,
                      cx: c.x,
                      cy: c.y,
                      r: hovered === c.idx ? 4.8 : 3.2,
                      fill: 'var(--nd-surface)',
                      stroke: color,
                      strokeWidth: 2,
                      style: { cursor: 'pointer' },
                      onMouseEnter: () => setHovered(c.idx),
                      onMouseLeave: () => setHovered(null),
                    }),
                  ),
                )
              })
            : points.map((p, pIdx) => {
                const groupW = Math.min(48, stepX * 0.66)
                const barW = Math.max(6, (groupW - (activeYFields.length - 1) * 3) / Math.max(activeYFields.length, 1))
                const groupX = pad.left + pIdx * stepX + (stepX - groupW) / 2
                return h('g', {
                  key: pIdx,
                  onMouseEnter: () => setHovered(pIdx),
                  onMouseLeave: () => setHovered(null),
                  style: { cursor: 'pointer' },
                },
                  h('rect', {
                    x: pad.left + pIdx * stepX,
                    y: pad.top,
                    width: stepX,
                    height: plotH,
                    fill: hovered === pIdx ? 'var(--nd-accent-soft)' : 'transparent',
                    rx: 5,
                  }),
                  activeYFields.map((yf, posIdx) => {
                    const sIdx = allYFields.indexOf(yf)
                    const val = Math.max(0, Number(p.values?.[yf] ?? 0))
                    const bh = Math.max(2, (val / maxVal) * plotH)
                    const x = groupX + posIdx * (barW + 3)
                    const y = pad.top + plotH - bh
                    return h('rect', {
                      key: yf,
                      x,
                      y,
                      width: barW,
                      height: bh,
                      rx: 3.5,
                      fill: CHART_COLORS[sIdx % CHART_COLORS.length],
                      opacity: hovered === null || hovered === pIdx ? 0.92 : 0.52,
                    })
                  }),
                )
              }),
          points.map((p, idx) => {
            const skip = points.length > 10 ? Math.ceil(points.length / 8) : 1
            if (idx % skip !== 0 && idx !== points.length - 1) return null
            const x = chartType === 'line'
              ? pad.left + (points.length === 1 ? plotW / 2 : (idx / (points.length - 1)) * plotW)
              : pad.left + idx * stepX + stepX / 2
            const label = p.label.length > 10 ? `${p.label.slice(0, 9)}…` : p.label
            return h('text', {
              key: idx,
              x,
              y: height - 10,
              textAnchor: 'middle',
              fill: hovered === idx ? 'var(--nd-ink)' : 'var(--nd-muted)',
              fontSize: 10.5,
              fontWeight: hovered === idx ? 600 : 450,
            }, label)
          }),
        ),
      )
    }

    // ── Shared Rich Data Card (used BOTH inside native DSH chat messages & Right Sidebar) ──
    function DataArtifactCard({ item, onSendChat, onOpenSide, showNarrative = true, compact = false }) {
      const [card, setCard] = useState(item)
      const hasChart = Boolean(card?.chart && card.chart.points?.length >= 2)
      const [view, setView] = useState(hasChart ? (card.chart.type || 'bar') : 'table')
      const [showSql, setShowSql] = useState(false)
      const [editingSql, setEditingSql] = useState(false)
      const [sqlDraft, setSqlDraft] = useState(card?.sql || '')
      const [rerunning, setRerunning] = useState(false)
      const [sqlErr, setSqlErr] = useState('')
      const [expandedCite, setExpandedCite] = useState(null)
      const [fbOpen, setFbOpen] = useState(false)
      const [fbNote, setFbNote] = useState('')
      const [fbBusy, setFbBusy] = useState(false)
      const [fbErr, setFbErr] = useState('')
      const [fbConfirm, setFbConfirm] = useState(null)

      useEffect(() => {
        setCard(item)
        setSqlDraft(item?.sql || '')
        setFbOpen(false)
        setFbNote('')
        setFbErr('')
        setFbConfirm(null)
      }, [item])

      if (!card) return null
      const maskedSet = new Set(card.maskedColumns || [])
      const rlsList = Array.isArray(card.rlsApplied) ? card.rlsApplied : []
      const rlsFiltered = rlsList.filter((r) => !r.bypassed)
      const rlsBypassed = rlsList.filter((r) => r.bypassed)
      const activeConnObj = (shared.status?.connections || []).find((c) => c.id === card.connectionId) || (shared.status?.connections || [])[0]
      const canFeedback = Boolean(card.question && (activeConnObj?.capabilities?.feedback ?? true))

      const submitCardFeedback = async (kind, noteText = '') => {
        if (fbBusy) return
        setFbBusy(true)
        setFbErr('')
        try {
          const res = await callApi(API.feedback, {
            connectionId: card.connectionId || undefined,
            datasourceId: card.datasourceId || undefined,
            artifactId: card.id,
            question: card.question,
            feedback: kind,
            note: noteText,
            sql: card.sql || '',
            content: card.content || '',
            mode: card.mode || 'hybrid',
          })
          if (!res?.ok) {
            if (res?.needsConfirm && res?.confirmUrl) {
              setFbConfirm({ url: res.confirmUrl, kind, noteText })
            } else {
              setFbErr(res?.error || '反馈提交失败')
            }
          } else {
            const nextCard = { ...card, feedbackState: res.feedbackState }
            setCard(nextCard)
            setFbOpen(false)
            setFbConfirm(null)
            const pIdx = shared.pinned.findIndex((p) => p.id === card.id)
            if (pIdx >= 0) {
              shared.pinned[pIdx] = nextCard
              notify()
            }
          }
        } finally {
          setFbBusy(false)
        }
      }

      const rerunSql = async () => {
        if (!sqlDraft.trim() || rerunning) return
        setRerunning(true)
        setSqlErr('')
        try {
          const res = await callApi(API.sql, {
            connectionId: card.connectionId || undefined,
            datasourceId: card.datasourceId || undefined,
            artifactId: card.id,
            sql: sqlDraft,
          })
          if (!res?.ok) {
            setSqlErr(res?.error || '只读 SQL 执行失败')
          } else {
            const next = {
              ...card,
              sql: res.sql,
              columns: res.columns,
              rows: res.rows,
              totalRows: res.totalRows,
              truncated: res.truncated,
              maskedColumns: res.maskedColumns,
              rlsApplied: res.rlsApplied || card.rlsApplied || [],
              caller: res.caller || card.caller || null,
              chart: res.chart,
              latencyMs: res.latencyMs,
            }
            setCard(next)
            setEditingSql(false)
          }
        } finally {
          setRerunning(false)
        }
      }

      const modeLabel = card.mode === 'hybrid'
        ? '数据 + 制度'
        : (card.mode === 'ask_doc' ? '制度溯源' : (card.mode === 'sql' ? '只读 SQL' : '只读问数'))

      return h('article', { className: 'nd-msg-card' },
        h('div', { className: 'nd-msg-head' },
          h('div', { className: 'nd-msg-head-left' },
            h('span', { className: 'nd-emblem' }, h(DataBarsIcon, { size: 13 })),
            h('span', { className: 'nd-tag nd-tag-accent' }, modeLabel),
            rlsFiltered.map((r, idx) =>
              h('span', {
                key: `rls-${idx}`,
                className: 'nd-tag nd-tag-blue',
                title: `SQL 子查询级行级安全隔离已生效：表 ${r.table} 按 ${r.column}=${r.value}（来源 ee_jwt.${r.claim || 'dept'}）强制过滤`,
              }, `行级安全 · ${r.column}=${r.value}`),
            ),
            rlsFiltered.length === 0 && rlsBypassed.length > 0 && h('span', {
              className: 'nd-tag nd-tag-violet',
              title: `管理员角色全量视图（已豁免表：${rlsBypassed.map((r) => r.table).join(', ')}）`,
            }, '管理员全量视图'),
            card.caller?.auth_type === 'ee_jwt_user' && h('span', {
              className: 'nd-tag nd-tag-neutral',
              title: `内功台实名保权调用（ee_jwt · 角色 ${card.caller.role || 'member'}）`,
            }, `实名 · ${card.caller.username}${card.caller.dept ? ` / ${card.caller.dept}` : ''}`),
            card.connectionLabel && h('span', { style: { fontSize: 12, color: 'var(--nd-muted)', fontWeight: 500 } }, card.connectionLabel),
            card.latencyMs != null && h('span', { className: 'nd-num', style: { fontSize: 11, color: 'var(--nd-faint)' } }, `${(card.latencyMs / 1000).toFixed(2)}s`),
          ),
          h('div', { className: 'nd-row' },
            !compact && onOpenSide && h('button', {
              type: 'button',
              className: 'nd-btn',
              onClick: () => {
                shared.activeCanvasId = card.id
                shared.activeTab = 'canvas'
                if (!shared.pinned.some((p) => p.id === card.id)) {
                  shared.pinned = [card, ...shared.pinned]
                }
                notify()
                onOpenSide('canvas')
              },
            }, '在右侧栏打开'),
            card.content && h('button', {
              type: 'button',
              className: 'nd-btn nd-btn-ghost',
              onClick: () => copyText(card.content),
            }, '复制'),
          ),
        ),

        h('div', { className: 'nd-msg-body' },
          showNarrative && card.content && renderSimpleMarkdown(card.content),

          // Visualization + Table
          card.rows?.length > 0 && h('div', { className: 'nd-viz' },
            h('div', { className: 'nd-viz-bar' },
              h('div', { className: 'nd-row' },
                hasChart && h('button', { type: 'button', className: 'nd-pill', 'data-active': String(view === 'bar'), onClick: () => setView('bar') }, '柱状图'),
                hasChart && h('button', { type: 'button', className: 'nd-pill', 'data-active': String(view === 'line'), onClick: () => setView('line') }, '折线图'),
                hasChart && h('button', { type: 'button', className: 'nd-pill', 'data-active': String(view === 'pie'), onClick: () => setView('pie') }, '饼图'),
                h('button', { type: 'button', className: 'nd-pill', 'data-active': String(view === 'table'), onClick: () => setView('table') }, `明细表 (${card.rows.length})`),
              ),
              h('div', { className: 'nd-row' },
                card.maskedColumns?.length > 0 && h('span', { className: 'nd-tag nd-tag-rose', title: `已自动脱敏：${card.maskedColumns.join(', ')}` }, `脱敏保护 · ${card.maskedColumns.length} 列`),
                card.truncated && h('span', { className: 'nd-tag nd-tag-neutral nd-num' }, `${card.rows.length}/${card.totalRows} 行`),
                h('button', {
                  type: 'button',
                  className: 'nd-btn',
                  onClick: () => downloadCsv(`neigong-data-${Date.now()}.csv`, card.columns, card.rows),
                }, '导出 CSV'),
              ),
            ),
            h('div', { className: 'nd-viz-body' },
              view !== 'table' && hasChart
                ? h(InteractiveSvgChart, { chart: card.chart, mode: view })
                : h('div', { className: 'nd-table-wrap' },
                    h('table', { className: 'nd-table' },
                      h('thead', null,
                        h('tr', null,
                          (card.columns || []).map((col) =>
                            h('th', { key: col },
                              col,
                              maskedSet.has(col) && h('span', { style: { marginLeft: 4, color: 'var(--nd-rose)', fontSize: 9 } }, '●'),
                            ),
                          ),
                        ),
                      ),
                      h('tbody', null,
                        (card.rows || []).map((row, rIdx) =>
                          h('tr', { key: rIdx },
                            (card.columns || []).map((col) => {
                              const val = row?.[col]
                              const text = formatCell(val)
                              const isMasked = maskedSet.has(col) || /^\[受控字段/.test(text)
                              return h('td', { key: col, className: typeof val === 'number' ? 'nd-num' : '', title: text },
                                isMasked ? h('span', { className: 'nd-masked-val' }, text) : text,
                              )
                            }),
                          ),
                        ),
                      ),
                    ),
                  ),
            ),
          ),

          // Verifiable SQL Box
          card.sql && h('div', null,
            h('div', { className: 'nd-row', style: { marginBottom: showSql ? 7 : 0 } },
              h('button', { type: 'button', className: 'nd-btn', onClick: () => setShowSql((s) => !s) }, showSql ? '收起只读 SQL' : '查看可复核 SQL'),
              showSql && h('button', { type: 'button', className: 'nd-btn', onClick: () => setEditingSql((e) => !e) }, editingSql ? '取消编辑' : '原地改 SQL 重跑'),
              showSql && h('button', { type: 'button', className: 'nd-btn nd-btn-ghost', onClick: () => copyText(sqlDraft) }, '复制 SQL'),
            ),
            showSql && h('div', { className: 'nd-sql-box' },
              h('div', { className: 'nd-sql-head' },
                h('span', null, 'READ-ONLY SQL · 经内功台 MCP 网关执行'),
                editingSql && h('button', {
                  type: 'button',
                  className: 'nd-btn nd-btn-primary',
                  disabled: rerunning || !sqlDraft.trim(),
                  onClick: () => void rerunSql(),
                }, rerunning ? '执行中…' : '运行只读 SQL'),
              ),
              editingSql
                ? h('textarea', {
                    className: 'nd-sql-editor',
                    value: sqlDraft,
                    onChange: (e) => setSqlDraft(e.target.value),
                    spellCheck: false,
                  })
                : h('pre', { className: 'nd-sql-pre' }, card.sql),
            ),
            sqlErr && h('div', { className: 'nd-err', style: { marginTop: 7 } }, sqlErr),
          ),

          // Citations
          card.citations?.length > 0 && h('div', null,
            h('div', { style: { fontSize: 11.5, fontWeight: 600, color: 'var(--nd-muted)', marginBottom: 6 } }, `制度与文档依据 (${card.citations.length})`),
            h('div', { className: 'nd-row' },
              card.citations.map((c) => {
                const isOpen = expandedCite && expandedCite.index === c.index && expandedCite.document_id === c.document_id
                return h('button', {
                  key: `${c.document_id}-${c.page_no}-${c.index}`,
                  type: 'button',
                  className: 'nd-cite-chip',
                  style: isOpen ? { borderColor: 'var(--nd-accent-border)', background: 'var(--nd-accent-soft)' } : undefined,
                  onClick: () => setExpandedCite(isOpen ? null : c),
                },
                  h('span', { className: 'nd-cite-idx nd-num' }, c.index),
                  h('span', null, `《${c.filename}》第 ${c.page_no} 页`),
                  c.score != null && h('span', { className: 'nd-num', style: { color: 'var(--nd-faint)', fontSize: 10.5 } }, c.score),
                )
              }),
            ),
            expandedCite && h('div', {
              style: {
                marginTop: 8, padding: '11px 13px', borderRadius: 10,
                background: 'var(--nd-surface-soft)', border: '1px solid var(--nd-edge)',
                fontSize: 12.5, lineHeight: 1.68, whiteSpace: 'pre-wrap',
              },
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
                h('strong', { style: { fontSize: 12 } }, `《${expandedCite.filename}》第 ${expandedCite.page_no} 页${expandedCite.heading ? ` · ${expandedCite.heading}` : ''}`),
                h('button', { type: 'button', className: 'nd-btn nd-btn-ghost', onClick: () => setExpandedCite(null) }, '收起'),
              ),
              expandedCite.snippet,
            ),
          ),

          // Followups -> directly send into native DSH chat!
          !compact && onSendChat && card.followups?.length > 0 && h('div', { className: 'nd-row' },
            h('span', { style: { fontSize: 11.5, color: 'var(--nd-faint)' } }, '继续追问：'),
            card.followups.map((fq, idx) =>
              h('button', {
                key: idx,
                type: 'button',
                className: 'nd-followup-btn',
                onClick: () => onSendChat(`/data ${fq}`),
              }, fq),
            ),
          ),

          // Feedback-to-Semantics Flywheel Bar
          canFeedback && h('div', { className: 'nd-fb-bar' },
            h('div', { className: 'nd-row' },
              h('button', {
                type: 'button',
                className: 'nd-fb-btn',
                'data-active': card.feedbackState?.feedback === 'like' ? 'like' : '',
                disabled: fbBusy,
                onClick: () => void submitCardFeedback('like', ''),
              }, card.feedbackState?.feedback === 'like' ? '✓ 口径准确' : '口径准确'),
              h('button', {
                type: 'button',
                className: 'nd-fb-btn',
                'data-active': card.feedbackState?.feedback === 'dislike' ? 'dislike' : '',
                disabled: fbBusy,
                onClick: () => setFbOpen((v) => !v),
              }, card.feedbackState?.feedback === 'dislike' ? '✓ 已反馈纠偏' : '反馈纠偏'),
            ),
            card.feedbackState && h('span', { style: { fontSize: 11, color: 'var(--nd-accent)' } },
              card.feedbackState.feedback === 'like'
                ? '已回流至 NeiGong-Data 语义层飞轮'
                : `已记录纠偏${card.feedbackState.note ? `：${card.feedbackState.note.slice(0, 28)}` : ''}`,
            ),
            fbOpen && h('div', { className: 'nd-fb-form' },
              h('input', {
                className: 'nd-input',
                style: { height: 28, fontSize: 12 },
                placeholder: '说明口径偏差或期望统计规则（如：剔除待验收订单、按季度汇总）…',
                value: fbNote,
                onChange: (e) => setFbNote(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Enter' && !fbBusy) {
                    e.preventDefault()
                    void submitCardFeedback('dislike', fbNote)
                  }
                },
              }),
              h('button', {
                type: 'button',
                className: 'nd-btn nd-btn-primary',
                disabled: fbBusy,
                onClick: () => void submitCardFeedback('dislike', fbNote),
              }, fbBusy ? '提交中…' : '提交纠偏'),
            ),
            fbConfirm && h('div', { className: 'nd-guard-box', style: { width: '100%', marginTop: 4 } },
              h('div', { className: 'nd-guard-head' }, '需要本人写前确认'),
              h('div', { className: 'nd-guard-body' }, '内功台安全策略要求提交反馈前由本人在网页核对并点击「同意」，完成后点击下方按钮即可自动提交。'),
              h('div', { className: 'nd-row' },
                h('a', {
                  href: fbConfirm.url,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  className: 'nd-btn nd-btn-primary',
                  style: { textDecoration: 'none' },
                }, '打开确认页 ↗'),
                h('button', {
                  type: 'button',
                  className: 'nd-btn',
                  disabled: fbBusy,
                  onClick: () => void submitCardFeedback(fbConfirm.kind, fbConfirm.noteText),
                }, fbBusy ? '提交中…' : '我已同意，重试提交'),
                h('button', {
                  type: 'button',
                  className: 'nd-btn nd-btn-ghost',
                  onClick: () => setFbConfirm(null),
                }, '取消'),
              ),
            ),
            fbErr && h('div', { className: 'nd-err', style: { width: '100%', marginTop: 4 } }, fbErr),
          ),
        ),
      )
    }

    // ── 1. Inline Native Chat Renderer for `/data` Command (`conversation.chat.commandview`, key='data') ──
    function DataCommandCard({ node, onSendChat, onOpenSide }) {
      const [artifact, setArtifact] = useState(null)
      const [loading, setLoading] = useState(false)

      const outcome = node?.outcome
      const rawText = typeof outcome?.text === 'string' ? outcome.text : ''
      const idMatch = /^\[ngd:([^\]]+)\]/i.exec(rawText)
      const artifactId = idMatch ? idMatch[1] : ''

      useEffect(() => {
        if (!artifactId) return
        let live = true
        setLoading(true)
        void callApi(`${API.artifact}?id=${encodeURIComponent(artifactId)}`).then((res) => {
          if (live && res?.ok && res.item) setArtifact(res.item)
        }).finally(() => { if (live) setLoading(false) })
        return () => { live = false }
      }, [artifactId])

      if (!outcome) {
        return h('div', { className: 'nd-running' },
          h('span', { className: 'nd-running-dot' }),
          `正在经由内功台 MCP 网关查询 NeiGong-Data：${String(node?.args || '').trim() || '连接检测'}…`,
        )
      }

      if (outcome.kind === 'error') {
        const isSecurityGuard = /(Fail-Closed|行级安全|RLS|身份保权|权限拦截|-32003|未授权工具)/i.test(rawText)
        if (isSecurityGuard) {
          return h('div', { className: 'nd-guard-box', role: 'alert' },
            h('div', { className: 'nd-guard-head' }, '行级安全 / 身份保权拦截（Fail-Closed）'),
            h('div', { className: 'nd-guard-body' }, rawText),
          )
        }
        return h('div', { className: 'nd-err', role: 'alert' }, rawText || '问数查询失败')
      }

      if (artifact) {
        return h(DataArtifactCard, { item: artifact, onSendChat, onOpenSide, showNarrative: true })
      }

      if (loading) {
        return h('div', { className: 'nd-running' },
          h('span', { className: 'nd-running-dot' }),
          '正在加载交互图表与溯源数据…',
        )
      }

      // Status / plain fallback (e.g. `/data status` or history after host restart)
      return h('article', { className: 'nd-msg-card' },
        h('div', { className: 'nd-msg-head' },
          h('div', { className: 'nd-msg-head-left' },
            h('span', { className: 'nd-emblem' }, h(DataBarsIcon, { size: 13 })),
            h('span', { className: 'nd-msg-title' }, '智能问数台'),
          ),
          onOpenSide && h('button', { type: 'button', className: 'nd-btn', onClick: () => onOpenSide('atlas') }, '打开数据地图'),
        ),
        h('div', { className: 'nd-msg-body' }, renderSimpleMarkdown(rawText)),
      )
    }

    // ── 2. Inline Native Chat Renderer for LLM Tool Calls (`conversation.chat.turnTail`) ──
    function DataTurnTail({ sessionId, turn, onSendChat, onOpenSide }) {
      const from = Number(turn?.start?.time)
      const to = Number(turn?.end?.time)
      const ready = Boolean(sessionId) && Number.isFinite(from) && Number.isFinite(to)
      const [items, setItems] = useState([])

      useEffect(() => {
        if (!ready) return
        let live = true
        void callApi(`${API.turnArtifacts}?sessionId=${encodeURIComponent(sessionId)}&from=${from}&to=${to}`).then((res) => {
          if (live && res?.ok && Array.isArray(res.items)) {
            setItems(res.items.filter((it) => (it.rows?.length > 0 || it.citations?.length > 0)))
          }
        }).catch(() => undefined)
        return () => { live = false }
      }, [ready, sessionId, from, to])

      if (!items.length) return null
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 } },
        items.map((it) =>
          h(DataArtifactCard, { key: it.id, item: it, onSendChat, onOpenSide, showNarrative: false }),
        ),
      )
    }

    // ── 3. Native Bottom Composer Pill (`conversation.input.left`) ──
    function ComposerDataPill({ inputActions, onOpenSide }) {
      const [, setTick] = useState(0)

      useEffect(() => {
        const sync = () => setTick((t) => t + 1)
        shared.listeners.add(sync)
        if (inputActions?.setDraft) shared.inputDraftSetter = inputActions.setDraft
        void ensureStatus()
        return () => { shared.listeners.delete(sync) }
      }, [inputActions])

      const conns = shared.status?.connections || []
      const active = conns[0]

      return h('button', {
        type: 'button',
        className: 'nd-chip-btn',
        'data-connected': String(Boolean(active)),
        title: active
          ? `已连入 ${active.label}（点击打开右侧「智能问数台」查看数据地图、制度与图表画布；也可直接输入 /data 提问）`
          : '打开右侧「智能问数台」查看 NeiGong-Data MCP 接入指引',
        onClick: () => onOpenSide('atlas'),
      },
        h('span', { className: `nd-dot ${active ? 'nd-dot-ok' : 'nd-dot-off'}` }),
        h(DataBarsIcon, { size: 13 }),
        active ? '智能问数' : '问数未接入',
      )
    }

    // ── 4. Empty-Chat Hero Quick Chips (`conversation.hero.options`) ──
    function HeroDataStarters({ onSendChat, onOpenSide }) {
      const [, setTick] = useState(0)

      useEffect(() => {
        const sync = () => setTick((t) => t + 1)
        shared.listeners.add(sync)
        void ensureStatus().then((st) => {
          const first = st?.connections?.[0]
          if (first) void ensureMetadata(first)
        })
        return () => { shared.listeners.delete(sync) }
      }, [])

      const active = shared.status?.connections?.[0]
      if (!active) return null
      const meta = shared.metaByConn.get(active.id)

      const prompts = []
      for (const q of meta?.presetQuestions || []) {
        const t = typeof q === 'string' ? q : (q?.question || q?.title || '')
        if (t) prompts.push(t)
      }
      for (const ex of meta?.examples || []) {
        if (ex?.question && !prompts.includes(ex.question)) prompts.push(ex.question)
      }
      if (!prompts.length) {
        prompts.push('华东大区已确认营收排名如何？公司规定的预算预警红线是多少？')
      }

      return h('div', { className: 'nd-hero-strip' },
        prompts.slice(0, 1).map((q, idx) =>
          h('button', {
            key: idx,
            type: 'button',
            className: 'nd-hero-pill',
            title: `点击立即在对话中执行：/data ${q}`,
            onClick: () => {
              onOpenSide('canvas')
              onSendChat(`/data ${q}`)
            },
          },
            h('span', { className: 'nd-dot nd-dot-ok' }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, q.length > 10 ? `问数：${q.slice(0, 10)}…` : `问数：${q}`),
          ),
        ),
        h('button', {
          type: 'button',
          className: 'nd-hero-pill',
          onClick: () => onOpenSide('atlas'),
        },
          h(DataBarsIcon, { size: 12 }),
          h('span', null, `数据地图 (${meta?.tables?.length ?? 0})`),
        ),
      )
    }

    // ── 5. Official Right Sidebar Studio (`sidebar.right.pane.tab`) ──
    function RightDataStudioPane({ onSendChat }) {
      const [, setTick] = useState(0)
      const [connId, setConnId] = useState('')
      const [atlasFilter, setAtlasFilter] = useState('')
      const [expandedTable, setExpandedTable] = useState('')
      const [previewByTable, setPreviewByTable] = useState({})
      const [docQuery, setDocQuery] = useState('')
      const [searchingDocs, setSearchingDocs] = useState(false)
      const [searchResult, setSearchResult] = useState(null)

      useEffect(() => {
        const sync = () => setTick((t) => t + 1)
        shared.listeners.add(sync)
        void ensureStatus().then((st) => {
          const conns = st?.connections || []
          if (conns.length && !connId) setConnId(st.defaultConnectionId || conns[0].id)
          if (conns[0]) void ensureMetadata(conns[0])
        })
        void callApi(API.pinned).then((res) => {
          if (res?.ok && Array.isArray(res.items)) {
            shared.pinned = res.items
            notify()
          }
        })
        return () => { shared.listeners.delete(sync) }
      }, [])

      const conns = shared.status?.connections || []
      const activeConn = conns.find((c) => c.id === connId) || conns[0] || null
      const meta = activeConn ? (shared.metaByConn.get(activeConn.id) || { datasources: [], tables: [], metrics: [], documents: [], presetQuestions: [] }) : null

      useEffect(() => {
        if (activeConn && !shared.metaByConn.has(activeConn.id)) {
          void ensureMetadata(activeConn)
        }
      }, [activeConn?.id])

      const tab = shared.activeTab || 'canvas'
      const setTab = (next) => {
        shared.activeTab = next
        notify()
      }

      const activeCanvas = shared.pinned.find((p) => p.id === shared.activeCanvasId) || shared.pinned[0] || null

      const previewTable = async (tbl) => {
        if (!activeConn?.capabilities?.sql) return
        const key = `${tbl.datasource_id}:${tbl.table_name}`
        setPreviewByTable((prev) => ({ ...prev, [key]: { loading: true } }))
        const qualified = tbl.schema_name && tbl.schema_name !== 'main' ? `${tbl.schema_name}.${tbl.table_name}` : tbl.table_name
        const res = await callApi(API.sql, {
          connectionId: activeConn.id,
          datasourceId: tbl.datasource_id,
          sql: `SELECT * FROM ${qualified} LIMIT 20`,
        })
        setPreviewByTable((prev) => ({ ...prev, [key]: res?.ok ? { loading: false, card: res } : { loading: false, error: res?.error || '预览失败' } }))
      }

      const runSearch = async () => {
        const q = docQuery.trim()
        if (!q || !activeConn) return
        setSearchingDocs(true)
        try {
          const res = await callApi(API.search, { connectionId: activeConn.id, query: q, topK: 8 })
          if (res?.ok) setSearchResult({ query: q, ...res })
        } finally {
          setSearchingDocs(false)
        }
      }

      const filteredTables = (meta?.tables || []).filter((t) => {
        const needle = atlasFilter.trim().toLowerCase()
        if (!needle) return true
        return `${t.table_name} ${t.display_name || ''} ${t.description || ''}`.toLowerCase().includes(needle)
      })

      return h('div', { className: 'nd-side' },
        h('div', { className: 'nd-side-head' },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
              h('span', { className: 'nd-emblem' }, h(DataBarsIcon, { size: 13 })),
              h('strong', { style: { fontSize: 13.5, whiteSpace: 'nowrap' } }, '智能问数台'),
              activeConn && h('span', { className: 'nd-tag nd-tag-accent', style: { maxWidth: 188, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block' } }, activeConn.label),
            ),
            h('button', {
              type: 'button',
              className: 'nd-btn nd-btn-ghost',
              onClick: async () => {
                const st = await ensureStatus(true)
                const c = st?.connections?.[0]
                if (c) await ensureMetadata(c, true)
              },
            }, '刷新'),
          ),

          conns.length > 1 && h('select', {
            className: 'nd-input',
            value: activeConn?.id || '',
            onChange: (e) => setConnId(e.target.value),
          }, conns.map((c) => h('option', { key: c.id, value: c.id }, c.label))),

          h('div', { className: 'nd-seg', role: 'tablist' },
            h('button', { type: 'button', role: 'tab', className: 'nd-seg-btn', 'data-active': String(tab === 'canvas'), onClick: () => setTab('canvas') },
              '问数画布', shared.pinned.length > 0 && h('span', { className: 'nd-num', style: { fontSize: 10.5, opacity: 0.75 } }, shared.pinned.length)),
            h('button', { type: 'button', role: 'tab', className: 'nd-seg-btn', 'data-active': String(tab === 'atlas'), onClick: () => setTab('atlas') },
              '数据地图', (meta?.tables?.length || 0) > 0 && h('span', { className: 'nd-num', style: { fontSize: 10.5, opacity: 0.75 } }, meta.tables.length)),
            h('button', { type: 'button', role: 'tab', className: 'nd-seg-btn', 'data-active': String(tab === 'knowledge'), onClick: () => setTab('knowledge') },
              '制度速查', (meta?.documents?.length || 0) > 0 && h('span', { className: 'nd-num', style: { fontSize: 10.5, opacity: 0.75 } }, meta.documents.length)),
          ),
        ),

        h('div', { className: 'nd-side-body' },
          !activeConn
            ? h('div', { className: 'nd-side-card' },
                h('strong', { style: { fontSize: 13 } }, '尚未检测到 NeiGong-Data MCP 连接'),
                h('p', { style: { margin: 0, fontSize: 12, color: 'var(--nd-muted)', lineHeight: 1.65 } },
                  '独立部署 NeiGong-Data 后，在管理后台「企业连接」添加其 Streamable HTTP MCP 端点并授权，本侧栏与原生对话将零配置自动点亮。',
                ),
              )
            : h(React.Fragment, null,
                // ── TAB A: CANVAS ──
                tab === 'canvas' && h(React.Fragment, null,
                  shared.lastCommandError && (
                    /(Fail-Closed|行级安全|RLS|身份保权|权限拦截|-32003|未授权工具)/i.test(shared.lastCommandError)
                      ? h('div', { className: 'nd-guard-box', role: 'alert' },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 } },
                            h('div', { className: 'nd-guard-head' }, '行级安全 / 身份保权拦截（Fail-Closed）'),
                            h('button', { type: 'button', className: 'nd-btn nd-btn-ghost', onClick: () => { shared.lastCommandError = ''; notify() } }, '关闭'),
                          ),
                          h('div', { className: 'nd-guard-body' }, shared.lastCommandError),
                        )
                      : h('div', { className: 'nd-err', role: 'alert' }, shared.lastCommandError)
                  ),
                  shared.pinned.length > 1 && h('select', {
                    className: 'nd-input',
                    value: activeCanvas?.id || '',
                    onChange: (e) => { shared.activeCanvasId = e.target.value; notify() },
                  }, shared.pinned.map((p, idx) => h('option', { key: p.id, value: p.id }, p.question?.slice(0, 28) || `画布 #${idx + 1}`))),
                  activeCanvas
                    ? h(DataArtifactCard, { item: activeCanvas, onSendChat, showNarrative: true, compact: true })
                    : h('div', { className: 'nd-side-card' },
                        h('strong', { style: { fontSize: 13 } }, '在左侧原生对话直接提问'),
                        h('p', { style: { margin: 0, fontSize: 12, color: 'var(--nd-muted)', lineHeight: 1.6 } },
                          '在左侧底部输入框输入 `/data 问题` 或直接让 AI 查数查制度，图表、可复核 SQL 与原件引用会自动呈现在对话流和本画布中。',
                        ),
                        (meta?.presetQuestions || []).slice(0, 3).map((q, idx) => {
                          const text = typeof q === 'string' ? q : (q?.question || '')
                          if (!text) return null
                          return h('button', {
                            key: idx,
                            type: 'button',
                            className: 'nd-btn',
                            style: { justifyContent: 'space-between', height: 'auto', padding: '8px 10px', textAlign: 'left', whiteSpace: 'normal' },
                            onClick: () => onSendChat(`/data ${text}`),
                          }, h('span', null, text), h('span', { style: { color: 'var(--nd-accent)' } }, '发送 →'))
                        }),
                      ),
                ),

                // ── TAB B: DATA ATLAS ──
                tab === 'atlas' && h(React.Fragment, null,
                  h('input', {
                    className: 'nd-input',
                    placeholder: '搜索授权物理表或业务指标…',
                    value: atlasFilter,
                    onChange: (e) => setAtlasFilter(e.target.value),
                  }),
                  filteredTables.map((tbl) => {
                    const key = `${tbl.datasource_id}:${tbl.table_name}`
                    const cols = Array.isArray(tbl.columns_json) ? tbl.columns_json : []
                    const maskedCount = cols.filter((c) => c?.mask_rule && c.mask_rule !== 'none').length
                    const isOpen = expandedTable === key
                    const preview = previewByTable[key]
                    return h('div', { key, className: 'nd-side-card' },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 } },
                        h('div', { style: { minWidth: 0 } },
                          h('div', { style: { fontSize: 13.5, fontWeight: 640 } }, tbl.display_name || tbl.table_name),
                          h('div', { style: { fontSize: 11, fontFamily: 'ui-monospace,Menlo,monospace', color: 'var(--nd-muted)', marginTop: 2 } }, `${tbl.schema_name}.${tbl.table_name}`),
                        ),
                        h('div', { className: 'nd-row' },
                          tbl.rls_column && h('span', {
                            className: 'nd-tag nd-tag-blue',
                            title: `行级安全隔离：物理列 ${tbl.rls_column} 绑定 ee_jwt.${tbl.rls_claim || 'dept'}${tbl.rls_bypass_admin ? '（管理员可看全量）' : ''}`,
                          }, `RLS · ${tbl.rls_column}←${tbl.rls_claim || 'dept'}`),
                          maskedCount > 0 && h('span', { className: 'nd-tag nd-tag-rose nd-num' }, `${maskedCount} 脱敏`),
                          h('span', { className: 'nd-tag nd-tag-neutral nd-num' }, `${cols.length} 列`),
                        ),
                      ),
                      tbl.description && h('div', { style: { fontSize: 12, color: 'var(--nd-muted)', lineHeight: 1.5 } }, tbl.description),
                      h('div', { className: 'nd-row' },
                        h('button', {
                          type: 'button',
                          className: 'nd-btn nd-btn-primary',
                          onClick: () => onSendChat(`/data 请分析「${tbl.display_name || tbl.table_name}」的核心业务指标分布与趋势`),
                        }, '发到左侧对话'),
                        h('button', {
                          type: 'button',
                          className: 'nd-btn',
                          onClick: () => setExpandedTable(isOpen ? '' : key),
                        }, isOpen ? '收起字段' : '字段与脱敏'),
                        activeConn.capabilities.sql && h('button', {
                          type: 'button',
                          className: 'nd-btn',
                          disabled: preview?.loading,
                          onClick: () => void previewTable(tbl),
                        }, preview?.loading ? '读取中…' : '预览 20 行'),
                      ),
                      isOpen && h('div', { className: 'nd-table-wrap', style: { border: '1px solid var(--nd-edge)', borderRadius: 9 } },
                        h('table', { className: 'nd-table' },
                          h('thead', null, h('tr', null, h('th', null, '字段'), h('th', null, '说明 / 脱敏'))),
                          h('tbody', null,
                            cols.map((col) => {
                              const mask = MASK_LABELS[col?.mask_rule]
                              return h('tr', { key: col.name },
                                h('td', { style: { fontFamily: 'ui-monospace,Menlo,monospace', fontSize: 11 } }, col.name),
                                h('td', null,
                                  col.comment || col.description || col.type || '—',
                                  tbl.rls_column && col.name === tbl.rls_column && h('span', {
                                    className: 'nd-tag nd-tag-blue',
                                    style: { marginLeft: 5 },
                                  }, `RLS ← ${tbl.rls_claim || 'dept'}`),
                                  mask && h('span', { className: `nd-tag nd-tag-${mask.tone}`, style: { marginLeft: 5 } }, mask.label),
                                ),
                              )
                            }),
                          ),
                        ),
                      ),
                      preview?.error && h('div', { className: 'nd-err' }, preview.error),
                      preview?.card && h(DataArtifactCard, { item: preview.card, showNarrative: false, compact: true }),
                    )
                  }),
                  (meta?.metrics || []).length > 0 && h('div', { style: { fontSize: 11.5, fontWeight: 600, color: 'var(--nd-muted)', marginTop: 4 } }, `已核验业务指标 (${meta.metrics.length})`),
                  (meta?.metrics || []).map((m) =>
                    h('div', { key: m.id, className: 'nd-side-card' },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 } },
                        h('strong', { style: { fontSize: 13 } }, m.name),
                        h('button', {
                          type: 'button',
                          className: 'nd-btn',
                          onClick: () => onSendChat(`/data 按业务口径统计「${m.name}」并给出排名对比`),
                        }, '用此指标问数'),
                      ),
                      m.description && h('div', { style: { fontSize: 11.5, color: 'var(--nd-muted)' } }, m.description),
                    ),
                  ),
                ),

                // ── TAB C: KNOWLEDGE SEARCH ──
                tab === 'knowledge' && h(React.Fragment, null,
                  h('div', { style: { display: 'flex', gap: 6 } },
                    h('input', {
                      className: 'nd-input',
                      placeholder: '输入制度关键词（三路 RRF 混合检索）…',
                      value: docQuery,
                      onChange: (e) => setDocQuery(e.target.value),
                      onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); void runSearch() } },
                    }),
                    h('button', {
                      type: 'button',
                      className: 'nd-btn nd-btn-primary',
                      disabled: searchingDocs || !docQuery.trim(),
                      onClick: () => void runSearch(),
                    }, searchingDocs ? '检索…' : '检索'),
                  ),
                  searchResult && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, color: 'var(--nd-muted)' } },
                      h('span', null, `命中 ${searchResult.hits.length} 条原件段落`),
                      h('span', { className: 'nd-tag nd-tag-accent' }, searchResult.usedVector ? '三路 RRF' : 'BM25 + 目录'),
                    ),
                    searchResult.hits.map((hit) =>
                      h('div', { key: `${hit.document_id}-${hit.page_no}-${hit.rank}`, className: 'nd-side-card' },
                        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 } },
                          h('span', { style: { fontSize: 12, fontWeight: 600 } }, `《${hit.filename}》P${hit.page_no}`),
                          h('div', { className: 'nd-row' },
                            h('div', { className: 'nd-score-bar' }, h('div', { className: 'nd-score-fill', style: { width: `${Math.min(100, Math.max(15, hit.score * 6))}%` } })),
                            h('span', { className: 'nd-num', style: { fontSize: 11, color: 'var(--nd-accent)', fontWeight: 600 } }, hit.score),
                          ),
                        ),
                        h('div', { style: { fontSize: 12, lineHeight: 1.6, color: 'var(--nd-ink-2)', whiteSpace: 'pre-wrap' } }, hit.content.slice(0, 220)),
                        h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
                          h('button', {
                            type: 'button',
                            className: 'nd-btn',
                            onClick: () => onSendChat(`/data doc:结合《${hit.filename}》第 ${hit.page_no} 页解读：${searchResult.query}`),
                          }, '发到左侧对话追问'),
                        ),
                      ),
                    ),
                  ),
                  h('div', { style: { fontSize: 11.5, fontWeight: 600, color: 'var(--nd-muted)' } }, `已授权制度文档 (${meta?.documents?.length ?? 0})`),
                  (meta?.documents || []).map((doc) =>
                    h('div', { key: doc.id, className: 'nd-side-card' },
                      h('div', { style: { fontSize: 12.5, fontWeight: 600, wordBreak: 'break-word' } }, doc.filename),
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: 'var(--nd-muted)' } },
                        h('span', { className: 'nd-num' }, `${doc.page_count} 页 · ${doc.status === 'ready' ? '已索引' : doc.status}`),
                        h('button', {
                          type: 'button',
                          className: 'nd-btn',
                          onClick: () => onSendChat(`/data doc:总结《${doc.filename}》的核心规定与预警红线`),
                        }, '发到对话总结'),
                      ),
                    ),
                  ),
                ),
              ),
        ),
      )
    }

    // ── Helper: Send directly into current native DSH Chat session ──
    // Slash commands (`/data ...`) MUST go through `remote.commands.execute(sessionId, line, [])`
    // so the host logs durable `command/run` -> `command/done` without consuming LLM tokens or requiring a model.
    function createChatSender(getSessionCtx) {
      return async (text) => {
        const msg = String(text || '').trim()
        if (!msg) return
        try {
          const sc = getSessionCtx()
          const sessions = sc?.sessions
          const conversation = sc?.conversation
          const remote = sc?.remote
          const snap = sessions?.list?.getSnapshot?.()
          let currentId = typeof snap?.current === 'string'
            ? snap.current
            : (Object.values(snap?.byId ?? {}).find((r) => (r?.retainedBy?.mainView ?? 0) > 0)?.id ?? '')

          if (!currentId && typeof sessions?.create === 'function') {
            const wsList = sc?.workspaces?.list?.getSnapshot?.()?.items
            const wsId = Array.isArray(wsList) && wsList[0]?.workspaceId ? wsList[0].workspaceId : undefined
            currentId = await sessions.create(wsId ? { workspaceId: wsId } : {})
            if (currentId && typeof sessions?.open === 'function') {
              await sessions.open(currentId)
            }
          }

          if (currentId && msg.startsWith('/') && typeof remote?.commands?.execute === 'function') {
            shared.lastCommandError = ''
            notify()
            const res = await remote.commands.execute(currentId, msg, [])
            if (res?.ok && res.value !== undefined) {
              if (res.value?.result?.kind === 'error') {
                shared.lastCommandError = String(res.value.result.text || '查询被拦截或执行失败')
                notify()
              } else {
                const latest = await refreshPinned()
                if (latest?.items?.[0]?.id) {
                  shared.activeCanvasId = latest.items[0].id
                  notify()
                }
              }
              return
            }
          }

          if (currentId && typeof sessions?.using === 'function') {
            await sessions.using(currentId, { source: 'dshDataApp' }, async (ref) => {
              const binding = await ref.ready
              if (binding?.session && typeof conversation?.sendSession === 'function') {
                await conversation.sendSession(binding.session, msg, [], 'queue')
                return
              }
              if (binding?.session && typeof binding.session.prompt === 'function') {
                await binding.session.prompt([{ type: 'text', text: msg }], 'queue')
              }
            })
            return
          }
        } catch {
          // 降级到填入输入框
        }
        if (typeof shared.inputDraftSetter === 'function') {
          shared.inputDraftSetter(msg)
        }
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.dataset.plugin = '@dsh-neigong/data-app'
        style.textContent = CSS
        ctx.effect(() => {
          document.head.append(style)
          return () => style.remove()
        }, 'data-app: styles')

        let sidebarRightSvc = null
        let sessionSvcCtx = null
        let remoteSvc = null

        const sendChat = createChatSender(() => ({
          sessions: sessionSvcCtx?.sessions || (typeof ctx.get === 'function' ? ctx.get('sessions') : null),
          conversation: sessionSvcCtx?.conversation || (typeof ctx.get === 'function' ? ctx.get('conversation') : null),
          workspaces: typeof ctx.get === 'function' ? ctx.get('workspaces') : null,
          remote: remoteSvc || (typeof ctx.get === 'function' ? ctx.get('remote') : null),
        }))

        const openSide = (targetTab = 'canvas') => {
          if (targetTab) {
            shared.activeTab = targetTab
            notify()
          }
          try {
            const sr = sidebarRightSvc || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null)
            sr?.openTab?.(STUDIO_KIND)
          } catch { /* ignore */ }
        }

        // 绑定可选宿主服务（Cordis 必须在 inject 声明后才能读到服务实例）
        if (typeof ctx.inject === 'function') {
          ctx.inject(['sessions', 'conversation'], (sc) => {
            sessionSvcCtx = sc
            return () => { if (sessionSvcCtx === sc) sessionSvcCtx = null }
          })
          ctx.inject(['remote', 'remote.commands'], (rc) => {
            remoteSvc = rc.remote
            return () => { if (remoteSvc === rc.remote) remoteSvc = null }
          })
          ctx.inject(['sidebarRight', 'sidebarRightTabs'], (srCtx) => {
            sidebarRightSvc = srCtx.sidebarRight
            const disposeTab = typeof srCtx.sidebarRightTabs?.register === 'function'
              ? srCtx.sidebarRightTabs.register({
                  id: STUDIO_TAB_ID,
                  kind: STUDIO_KIND,
                  title: () => '智能问数台',
                  guide: [{
                    id: 'open',
                    order: 20,
                    title: () => '智能问数台',
                    description: () => '在原生对话旁浏览数据地图、制度速查与放大交互图表画布',
                  }],
                })
              : () => {}
            return () => {
              try { disposeTab() } catch { /* ignore */ }
              if (sidebarRightSvc === srCtx.sidebarRight) sidebarRightSvc = null
            }
          })
        } else {
          // 兼容单测最小 mock ctx
          ctx.effect(() => {
            const tabs = ctx.get('sidebarRightTabs')
            if (!tabs || typeof tabs.register !== 'function') return () => {}
            return tabs.register({
              id: STUDIO_TAB_ID,
              kind: STUDIO_KIND,
              title: () => '智能问数台',
              guide: [{
                id: 'open',
                order: 20,
                title: () => '智能问数台',
                description: () => '在原生对话旁浏览数据地图、制度速查与放大交互图表画布',
              }],
            })
          }, 'data-app: right-sidebar-tab')
        }

        // 1. 原生聊天流：自定义 `/data` 回复消息格式（交互图表 + 明细表 + SQL 核验 + 制度溯源）
        ctx.get('slots').inject('conversation.chat.commandview', () => ctx.get('slots').register(
          { name: 'conversation.chat.commandview', key: 'data', priority: 50 },
          (props) => h(DataCommandCard, { ...props, onSendChat: sendChat, onOpenSide: openSide }),
        ))

        // 2. 原生聊天流：模型自然对话调用 NeiGong-Data MCP 工具后，回合末尾自动附带富图表与引用卡
        ctx.get('slots').inject('conversation.chat.turnTail', () => ctx.get('slots').register(
          { name: 'conversation.chat.turnTail', id: 'ent-data-turn-viz', order: 220, label: '智能问数' },
          (props) => h(DataTurnTail, { ...props, onSendChat: sendChat, onOpenSide: openSide }),
        ))

        // 3. 原生底部输入框左侧胶囊：一键唤起右侧「智能问数台」
        ctx.get('slots').inject('conversation.input.left', () => ctx.get('slots').register(
          { name: 'conversation.input.left', id: 'ent-data-composer-pill', order: 22 },
          (props) => h(ComposerDataPill, { ...props, onOpenSide: openSide }),
        ))

        // 4. 空会话首屏底部推荐问数胶囊（直接挂在 DSH 原生底部输入框下方）
        ctx.get('slots').inject('conversation.hero.options', () => ctx.get('slots').register(
          { name: 'conversation.hero.options', id: 'ent-data-hero-starters', order: 25 },
          () => h(HeroDataStarters, { onSendChat: sendChat, onOpenSide: openSide }),
        ))

        // 5. 会话右上角工具栏快捷入口
        ctx.get('slots').inject('conversation.session.header.utilities', () => ctx.get('slots').register(
          { name: 'conversation.session.header.utilities', id: 'ent-data-header-btn', order: 80, label: '智能问数台' },
          () => h('button', {
            type: 'button',
            className: 'nd-chip-btn',
            'data-connected': 'true',
            title: '打开右侧「智能问数台」（画布 / 数据地图 / 制度速查）',
            onClick: () => openSide('canvas'),
          }, h(DataBarsIcon, { size: 13 }), '问数台'),
        ))

        // 6. 官方右侧栏「智能问数台」内容面板
        ctx.get('slots').inject('sidebar.right.pane.tab', () => ctx.get('slots').register(
          { name: 'sidebar.right.pane.tab', key: STUDIO_TAB_ID },
          () => h(RightDataStudioPane, { onSendChat: sendChat }),
        ))
      },
    }
  },
})
