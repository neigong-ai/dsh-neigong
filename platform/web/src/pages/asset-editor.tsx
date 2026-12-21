import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Eye, Upload, X } from "lucide-react";
import { api, type AssetKind, type AssetSpec, type ConnTestResult, type Delivery, type Scope } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useStore } from "../lib/store";
import { useAction, useApi } from "../lib/use-api";
import { allScope, appLaunch, assetPath, KIND_ICONS, selfScope } from "../lib/hub";
import { ErrorNote, LoadState } from "../components/api-ui";
import { ScopeEditor } from "../components/scope-editor";
import { useScopeOptions } from "../components/scope-dialog";
import { Combobox } from "../components/pickers";
import { Badge, Button, Card, cx, Field, inputBase, inputCls, PageHeader, PasswordInput, Segmented, ToggleRow, Notice, backLinkCls } from "../components/ui";
import { AssetAdminLink } from "../components/asset-admin-link";
import { ImportAppButton } from "../components/app-import";
import { parseWorkbench, WorkbenchField, workbenchText } from "../components/workbench-editor";
import { parseTables, TablesField, tablesText as tablesToText } from "../components/app-data";
import { LivePreview } from "../components/live-preview";
import { AppLaunchField } from "../components/app-launch-field";
import { AppAgentGuide } from "../components/app-agent-guide";
import { OwnershipBar, OwnershipDialog } from "../components/ownership-dialog";
import { Drawer } from "../components/drawer";
import { org } from "../lib/organization";
import { ownerDepartment, OwnerDepartmentField } from "../components/department-fields";
import { UserAuthFields } from "../components/connection-identity";
import { NamedSharedCredentials } from "../components/named-shared-credentials";

const KINDS: AssetKind[] = ["skill", "prompt", "app", "connection"];
const textareaCls = "w-full rounded-md border border-neutral-300 bg-card px-3 py-2 text-sm outline-none placeholder:text-neutral-500 focus:border-brand-500 focus:ring-2 focus:ring-brand-100";

const CONNECTION_PRESETS: Record<string, { slug: string; spec: Partial<AssetSpec> }> = {
  "neigong-hr": {
    slug: "neigong-hr",
    spec: {
      title: "NeiGong-HR 智能人事系统",
      description: "开源企业级 AI 人事操作系统（员工自助、招聘入职、制度问答、考勤与电子证明开具），默认通过内功台 ee_jwt 实名保权并执行写前人工二次确认。",
      type: "mcp",
      url: "http://127.0.0.1:8095/api/mcp/v1/hr",
      auth: { type: "none" },
      user_auth: { mode: "ee_jwt", audience: "neigong-hr", claims: ["dept", "roles"] },
      instructions: "优先使用只读工具核对员工档期、假期与制度条款；发起请假、开具证明、录用入职或转正等变更时必须触发写前二次确认。",
      timeout_seconds: 30,
    },
  },
  "neigong-data": {
    slug: "neigong-data",
    spec: {
      title: "NeiGong-Data 智能问数与知识库",
      description: "开源企业级只读问数（MDL/Vanna NL2SQL）与 PageIndex 文档检索平台，默认通过内功台 ee_jwt 实名保权，自动执行字段脱敏与表级行级安全（RLS）。",
      type: "mcp",
      url: "http://127.0.0.1:8094/api/mcp/v1/projects/proj_default",
      auth: { type: "none" },
      user_auth: { mode: "ee_jwt", audience: "neigong-data", claims: ["dept"] },
      instructions: "所有工具均为严格只读；调用前可先通过 list_tables / list_metrics 确认语义口径与行级隔离范围。",
      timeout_seconds: 30,
    },
  },
};

const APP_PRESETS: Record<string, { slug: string; spec: Partial<AssetSpec> }> = {
  "rd-sla-copilot": {
    slug: "rd-sla-copilot",
    spec: {
      title: "研发缺陷与客户 SLA 联合工作台",
      description: "跨腾讯 TAPD 与 Redmine 协同 OA 的研运联动工作台：实名对齐员工双系统身份，实时聚合本人名下缺陷与白金客户 SLA 工单，支持一键 AI 溯源排障与四段式回写。",
      icon: "🛠️",
      launch: "dedicated",
      web: true,
      connections: ["tapd-prod", "legacy-oa"],
      persona:
        "你是研发与客户 SLA 协同专家。你同时连接腾讯 TAPD（tapd-prod）与 Redmine 客户工单系统（legacy-oa），所有操作均以当前员工实名身份运行。请优先调用只读工具核查缺陷详情、评论与关联客户工单，按客户 SLA 等级与严重程度排出处理优先级；需要回写 TAPD 评论或更新状态前必须先给出草稿并等待写前二次确认。",
      starters: [
        "梳理我当前在 TAPD 名下的高优缺陷，并对照 Redmine 客户 SLA 工单给出今日修复优先级排序",
        "排查当前打开的客户白金 SLA 工单与 TAPD 内核缺陷的关联关系及阻塞点",
        "总结本周研发缺陷处置进度与待跨部门协同的客户工单，更新到右侧 AI 看板",
      ],
      workbench: {
        panes: [
          {
            id: "rd-sla-main",
            type: "panel",
            title: "研发与 SLA 联合指挥台",
            widgets: [
              {
                type: "metric",
                width: "half",
                title: "我的 TAPD 待处理缺陷",
                source: { connection: "tapd-prod", tool: "list_bugs", args: { assigned_to_me: true, limit: 50 } },
                field: "count",
                format: "number",
              },
              {
                type: "metric",
                width: "half",
                title: "可见 OA / 客户 SLA 工单",
                source: { connection: "legacy-oa", tool: "list_issues", args: { status_id: "open", limit: 50 } },
                field: "total_count",
                format: "number",
              },
              {
                type: "table",
                width: "full",
                title: "TAPD 实时缺陷列表（本人名下）",
                source: { connection: "tapd-prod", tool: "list_bugs", args: { assigned_to_me: true, limit: 20 } },
                rows: "bugs",
                columns: [
                  { field: "id", title: "缺陷 ID" },
                  { field: "title", title: "缺陷标题" },
                  { field: "severity", title: "严重程度", format: "status" },
                  { field: "status", title: "状态", format: "status" },
                  { field: "current_owner", title: "当前处理人" },
                  { field: "modified", title: "更新时间" },
                ],
                detail: [
                  { field: "module", title: "所属模块" },
                  { field: "priority", title: "优先级" },
                  { field: "reporter", title: "创建人" },
                  { field: "description", title: "缺陷摘要" },
                ],
                row_actions: [
                  {
                    label: "AI 溯源排障",
                    prompt: "请调用 tapd-prod.get_bug 查看缺陷 {{row.id}}（{{row.title}}）完整上下文，并核对 legacy-oa 是否存在关联客户 SLA 工单，给出根因分析与处置建议。",
                  },
                  {
                    label: "草拟四段式回复",
                    prompt: "针对 TAPD 缺陷 {{row.id}}（{{row.title}}），请先读取详情并按【问题原因 / 解决思路 / 影响模块 / 回归注意】起草评论，待我确认后再回写 TAPD。",
                  },
                ],
              },
              {
                type: "table",
                width: "full",
                title: "Redmine 客户 SLA 与协作工单",
                source: { connection: "legacy-oa", tool: "list_issues", args: { status_id: "open", limit: 20 } },
                rows: "issues",
                columns: [
                  { field: "id", title: "工单 #" },
                  { field: "project.name", title: "所属项目" },
                  { field: "subject", title: "工单主题" },
                  { field: "priority.name", title: "优先级", format: "status" },
                  { field: "status.name", title: "状态", format: "status" },
                  { field: "updated_on", title: "更新时间" },
                ],
                detail: [
                  { field: "author.name", title: "发起人" },
                  { field: "assigned_to.name", title: "负责人" },
                  { field: "description", title: "工单说明" },
                ],
                row_actions: [
                  {
                    label: "关联研发缺陷",
                    prompt: "请分析 Redmine 工单 #{{row.id}}（{{row.subject}}），在 TAPD 中检索关联缺陷并给出客户侧响应与研发排期建议。",
                  },
                ],
              },
              {
                type: "actions",
                width: "half",
                title: "高频研运联动",
                actions: [
                  {
                    label: "生成今日排障优先级",
                    prompt: "综合我在 TAPD 名下的缺陷和 Redmine 打开的客户 SLA 工单，按客户 SLA 等级与严重程度排出今日 TOP5 处理顺序并写入 AI 看板。",
                  },
                  {
                    label: "核验双系统身份对齐",
                    prompt: "分别调用 tapd-prod.whoami 和 legacy-oa.whoami 核验我当前的实名身份对齐状态。",
                  },
                ],
              },
              { type: "board", width: "half", title: "AI 协同处置看板" },
            ],
          },
        ],
      },
    },
  },
  "finance-guard": {
    slug: "finance-guard",
    spec: {
      title: "业财风控与预算预警工作台",
      description: "基于官方内置 Odoo ERP 连接器的业财协同驾驶舱：按员工实时部门自动执行行级数据隔离，实时监控 85% 预算预警红线、逾期应收账款与差旅报销合规预审。",
      icon: "📊",
      launch: "dedicated",
      web: true,
      connections: ["odoo-finance-erp"],
      persona:
        "你是企业业财风控与预算合规助手。所有查询严格遵循当前员工所属部门的行级权限隔离，绝不越权窥探其他部门财务数据。分析预算时重点标注触达 85% 预警红线的科目；受理差旅报销前必须核对 2026 差旅住宿上限标准与部门预算水位，再在员工确认后提交 Odoo 草稿。",
      starters: [
        "汇总我所在部门当前所有未结应收账款与逾期风险，并列出催收优先级",
        "检查本部门各项预算执行率，哪些科目已经触发 85% 预警红线？",
        "我要提交一笔南京出差 3 晚、每晚 680 元住宿的报销单，请先按公司制度与部门预算做合规预审",
      ],
      workbench: {
        panes: [
          {
            id: "finance-main",
            type: "panel",
            title: "业财风控与预算驾驶舱",
            widgets: [
              {
                type: "metric",
                width: "third",
                title: "本部门未结应收总额（万元）",
                source: { connection: "odoo-finance-erp", tool: "query_receivables", args: { overdue_only: false } },
                field: "total_residual_wan",
                format: "number",
              },
              {
                type: "metric",
                width: "third",
                title: "逾期 90 天+ 风险单数",
                source: { connection: "odoo-finance-erp", tool: "query_receivables", args: { overdue_only: true, min_overdue_days: 90 } },
                field: "count",
                format: "number",
              },
              {
                type: "metric",
                width: "third",
                title: "纳管预算科目数",
                source: { connection: "odoo-finance-erp", tool: "query_budgets", args: {} },
                field: "count",
                format: "number",
              },
              {
                type: "chart",
                width: "full",
                title: "部门预算额度 vs 已执行（万元）",
                chart: "bar",
                source: { connection: "odoo-finance-erp", tool: "query_budgets", args: {} },
                rows: "budgets",
                x: "category",
                y: [
                  { field: "budget_wan", title: "年度预算(万)", format: "number" },
                  { field: "used_wan", title: "已执行(万)", format: "number" },
                ],
              },
              {
                type: "table",
                width: "full",
                title: "部门预算执行与 85% 红线监控",
                source: { connection: "odoo-finance-erp", tool: "query_budgets", args: {} },
                rows: "budgets",
                columns: [
                  { field: "code", title: "预算编码" },
                  { field: "name", title: "预算科目" },
                  { field: "department", title: "所属部门" },
                  { field: "budget_wan", title: "年度预算(万)", format: "number" },
                  { field: "used_wan", title: "已执行(万)", format: "number" },
                  { field: "usage_pct", title: "执行率(%)", format: "number" },
                ],
                row_actions: [
                  {
                    label: "红线合规诊断",
                    prompt: "请分析预算科目 {{row.name}}（编码 {{row.code}}，执行率 {{row.usage_pct}}%）的支出风险，对照 85% 预算预警红线给出审批加签与控费建议。",
                  },
                ],
              },
              {
                type: "table",
                width: "full",
                title: "应收账款与逾期催收台账（部门隔离）",
                source: { connection: "odoo-finance-erp", tool: "query_receivables", args: { overdue_only: true } },
                rows: "rows",
                columns: [
                  { field: "invoice_no", title: "发票号" },
                  { field: "customer_name", title: "客户名称" },
                  { field: "contract_no", title: "合同编号" },
                  { field: "amount_residual_wan", title: "未收金额(万)", format: "number" },
                  { field: "overdue_days", title: "逾期天数", format: "number" },
                  { field: "invoice_date_due", title: "到期日" },
                ],
                detail: [
                  { field: "department", title: "归属部门" },
                  { field: "customer_short", title: "客户简称" },
                  { field: "payment_state", title: "收款状态" },
                ],
                row_actions: [
                  {
                    label: "生成催收方案",
                    prompt: "针对客户 {{row.customer_name}} 逾期 {{row.overdue_days}} 天的未结应收 {{row.invoice_no}}（合同 {{row.contract_no}}，未收 {{row.amount_residual_wan}} 万元），请结合合同履约情况起草分级催收函与内部预警摘要。",
                  },
                ],
              },
              {
                type: "form",
                width: "half",
                title: "差旅报销合规预审与草稿提报",
                fields: [
                  { name: "city", label: "出差城市", kind: "select", required: true, options: ["北京", "上海", "深圳", "南京", "杭州", "苏州", "成都", "武汉"] },
                  { name: "nights", label: "住宿晚数", kind: "number", required: true },
                  { name: "hotel_nightly_yuan", label: "每晚住宿费（元）", kind: "number", required: true },
                  { name: "oa_travel_no", label: "OA 出差单号", kind: "text" },
                  { name: "reason", label: "出差事由", kind: "text" },
                ],
                submit: {
                  label: "AI 合规预审提报",
                  prompt: "请为我合规预审并在我确认后提交 Odoo 差旅报销草稿：出差城市 {{form.city}}，住宿 {{form.nights}} 晚，每晚 {{form.hotel_nightly_yuan}} 元，OA单号 {{form.oa_travel_no}}，事由 {{form.reason}}。请先核对 2026 差旅住宿上限与本部门 85% 预算红线，再触发写操作二次确认。",
                },
              },
              { type: "board", width: "half", title: "业财合规分析看板" },
            ],
          },
        ],
      },
    },
  },
};

function emptySpec(kind: AssetKind): AssetSpec {
  switch (kind) {
    case "skill":
      return { title: "", description: "", when_to_use: "", body: "", model_invocable: true };
    case "prompt":
      return { title: "", description: "", body: "" };
    case "app":
      return { title: "", description: "", persona: "", starters: [], icon: "", launch: "new", skills: [], connections: [], plugins: [] };
    case "connection":
      return { title: "", description: "", type: "mcp", url: "", auth: { type: "none" }, instructions: "", openapi: "", timeout_seconds: 30 };
  }
}

/** 已选项以小标签列出，下拉里挑新的。 */
function MultiPick({ label, values, options, onChange }: { label: string; values: string[]; options: { value: string; label: string; hint?: string }[]; onChange: (v: string[]) => void }) {
  const { t } = useTranslation();
  const name = (v: string) => options.find((o) => o.value === v)?.label ?? v;
  return (
    <Field label={label}>
      <div className="flex flex-wrap items-center gap-1.5">
        {values.map((v) => (
          <span key={v} className="inline-flex items-center gap-1 rounded bg-neutral-100 px-2 py-0.5 text-sm text-neutral-800">
            {name(v)}
            <button type="button" aria-label={t("scopeEditor.remove", { name: name(v) })} onClick={() => onChange(values.filter((x) => x !== v))} className="text-neutral-500 hover:text-neutral-900">
              <X size={12} />
            </button>
          </span>
        ))}
        <Combobox
          className="w-64"
          value=""
          aria-label={label}
          placeholder={t("editor.pick")}
          options={options.filter((o) => !values.includes(o.value))}
          onChange={(v) => v && onChange([...values, v])}
        />
      </div>
    </Field>
  );
}

function Section({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <Card className="space-y-5 p-6">
      {title && <h2 className="text-neutral-900 text-[15px] leading-6 font-semibold">{title}</h2>}
      {children}
    </Card>
  );
}

/** 连接的配置：方式、地址、接口文档、认证与凭据、说明。 */
function ConnectionFields({ spec, set, secret, setSecret, secretHint, slug, assetId, onJsonError }: { spec: AssetSpec; set: (p: Partial<AssetSpec>) => void; secret: string; setSecret: (v: string) => void; secretHint?: string; slug: string; assetId?: number; onJsonError?: (bad: boolean) => void }) {
  const { t } = useTranslation();
  const file = useRef<HTMLInputElement>(null);
  const auth = spec.auth ?? { type: "none" };
  // 扩展装的连接：接口文档和用谁的身份由清单决定，只能改根地址、共享凭据、说明和超时
  const ext = spec.extension;
  const [bodyLockDraft, setBodyLockDraft] = useState<string | null>(null);
  const [queryLockDraft, setQueryLockDraft] = useState<string | null>(null);
  const [signHeadersDraft, setSignHeadersDraft] = useState<string | null>(null);
  const [sqlTablesDraft, setSqlTablesDraft] = useState<string | null>(null);
  const isSql = spec.type === "sql";
  const sqlCfg = spec.sql ?? { dialect: "postgres" as const, schema: "public", max_rows: 100 };
  const patchSql = (p: Partial<NonNullable<AssetSpec["sql"]>>) => set({ sql: { dialect: "postgres", schema: sqlCfg.schema || "public", ...sqlCfg, ...p } });
  const sqlTablesValue = sqlTablesDraft ?? (sqlCfg.allowed_tables ?? []).join(", ");
  const patchInject = (key: "body_lock" | "query_lock", val: unknown) => {
    const next: { body_lock?: unknown; query_lock?: unknown } = { ...(spec.inject ?? {}) };
    if (val === undefined) delete next[key];
    else next[key] = val;
    set({ inject: next.body_lock !== undefined || next.query_lock !== undefined ? next : undefined });
  };
  const bodyLockValue = bodyLockDraft ?? (spec.inject?.body_lock !== undefined ? JSON.stringify(spec.inject.body_lock, null, 2) : "");
  const queryLockValue = queryLockDraft ?? (spec.inject?.query_lock !== undefined ? JSON.stringify(spec.inject.query_lock, null, 2) : "");
  const signHeadersValue = signHeadersDraft ?? JSON.stringify(auth.sign?.headers ?? {}, null, 1);
  const isInvalidJsonObject = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    try {
      const parsed = JSON.parse(trimmed);
      return !parsed || typeof parsed !== "object" || Array.isArray(parsed);
    } catch {
      return true;
    }
  };
  const bodyLockInvalid = !isSql && isInvalidJsonObject(bodyLockValue);
  const queryLockInvalid = !isSql && isInvalidJsonObject(queryLockValue);
  const signHeadersInvalid = !isSql && auth.type === "signature" && !ext && isInvalidJsonObject(signHeadersValue);
  useEffect(() => {
    onJsonError?.(bodyLockInvalid || queryLockInvalid || signHeadersInvalid);
  }, [bodyLockInvalid, queryLockInvalid, signHeadersInvalid, onJsonError]);
  if (isSql) {
    return (
      <>
        <Notice>{t("connections.sqlSafetyNote")}</Notice>
        <Field label={t("connections.sqlDsn")} hint={t("connections.sqlDsnHint")}>
          <PasswordInput
            label={t("connections.sqlDsn")}
            className={cx(inputCls, "font-mono")}
            autoComplete="new-password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={secretHint ? t("connections.secretSet", { hint: secretHint }) : "postgres://readonly:***@10.0.0.10:5432/erp?sslmode=disable"}
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("connections.sqlSchema")}>
            <input className={cx(inputCls, "font-mono")} value={sqlCfg.schema ?? "public"} onChange={(e) => patchSql({ schema: e.target.value })} placeholder="public" />
          </Field>
          <Field label={t("connections.sqlMaxRows")}>
            <input className={cx(inputBase, "w-28")} type="number" min={1} max={500} value={sqlCfg.max_rows ?? 100} onChange={(e) => patchSql({ max_rows: Number(e.target.value) })} />
          </Field>
        </div>
        <Field label={t("connections.sqlAllowedTables")}>
          <input
            className={cx(inputCls, "font-mono")}
            value={sqlTablesValue}
            onChange={(e) => {
              const raw = e.target.value;
              setSqlTablesDraft(raw);
              patchSql({ allowed_tables: raw.split(",").map((s) => s.trim()).filter(Boolean) });
            }}
            onBlur={() => setSqlTablesDraft(null)}
            placeholder="legacy_po_view, v_supplier_summary"
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("connections.sqlRowScopeCol")} hint={t("connections.sqlRowScopeHint")}>
            <input className={cx(inputCls, "font-mono")} value={sqlCfg.row_scope_column ?? ""} onChange={(e) => patchSql({ row_scope_column: e.target.value })} placeholder="department" />
          </Field>
          <Field label={t("connections.sqlRowScopeVar")}>
            <input className={cx(inputCls, "font-mono")} value={sqlCfg.row_scope_var ?? ""} onChange={(e) => patchSql({ row_scope_var: e.target.value })} placeholder="{{user.department}}" />
          </Field>
        </div>
        <Field label={t("connections.instructions")} hint={t("connections.instructionsHint")}>
          <textarea className={cx(textareaCls, "h-20")} value={spec.instructions ?? ""} onChange={(e) => set({ instructions: e.target.value })} />
        </Field>
        <Field label={t("connections.timeout")}>
          <input className={cx(inputBase, "w-24")} type="number" min={1} max={120} value={spec.timeout_seconds ?? 30} onChange={(e) => set({ timeout_seconds: Number(e.target.value) })} />
        </Field>
      </>
    );
  }
  return (
    <>
      {ext && (
        <Notice>
          {t("extensions.fromNote", { identity: `${ext.id}@${ext.version}` })}
        </Notice>
      )}
      {ext ? (
        <Field label={t("connections.apiBase")} hint={t("connections.apiBaseHint")}>
          <input className={cx(inputCls, "font-mono")} value={spec.url ?? ""} disabled={ext.kind === "service"} onChange={(e) => set({ url: e.target.value })} placeholder="https://oa.acme.internal/api" />
        </Field>
      ) : (
      <>
      {spec.type === "openapi" ? (
        <>
          <Field label={t("connections.openapi")} hint={t("connections.writeOff")}>
            <textarea className={cx(textareaCls, "h-48 font-mono text-xs")} value={spec.openapi ?? ""} onChange={(e) => set({ openapi: e.target.value })} placeholder='openapi: 3.0.0' />
          </Field>
          <div>
            <input
              ref={file}
              type="file"
              accept=".json,.yaml,.yml"
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) set({ openapi: await f.text() });
                e.target.value = "";
              }}
            />
            <Button type="button" size="sm" variant="secondary" onClick={() => file.current?.click()}>
              <Upload size={14} /> {t("connections.openapiUpload")}
            </Button>
          </div>
          <Field label={t("connections.apiBase")} hint={t("connections.apiBaseHint")}>
            <input className={cx(inputCls, "font-mono")} value={spec.url ?? ""} onChange={(e) => set({ url: e.target.value })} placeholder="https://oa.acme.internal/api" />
          </Field>
        </>
      ) : (
        <Field label={t("connections.url")} hint={t("connections.urlHint")}>
          <input className={cx(inputCls, "font-mono")} value={spec.url ?? ""} onChange={(e) => set({ url: e.target.value })} placeholder="https://crm.acme.internal/mcp" />
        </Field>
      )}
      </>
      )}
      {/* 扩展装的、带员工身份的连接：共享凭据放在哪个请求头由清单定 */}
      {!(ext && spec.user_auth) && (
        <Field label={t("connections.auth")}>
          <Segmented
            value={auth.type}
            onChange={(v) =>
              set({
                auth:
                  v === "signature"
                    ? { ...auth, type: v, sign: auth.sign ?? { signature: "", digest: "sm3", headers: {} } }
                    : { ...auth, type: v, header: v === "header" ? auth.header || "X-API-Key" : undefined },
              })
            }
            options={[
              { value: "none", label: t("connections.authNone") },
              { value: "bearer", label: t("connections.authBearer") },
              { value: "header", label: t("connections.authHeader") },
              ...(!ext ? [{ value: "signature" as const, label: t("connections.authSignature") }] : []),
            ]}
          />
        </Field>
      )}
      {auth.type !== "none" && (
        <div className="grid gap-4 sm:grid-cols-2">
          {auth.type === "header" && (
            <Field label={t("connections.authHeaderName")}>
              <input className={cx(inputCls, "font-mono")} value={auth.header ?? ""} onChange={(e) => set({ auth: { ...auth, type: "header", header: e.target.value } })} />
            </Field>
          )}
          <Field label={t("connections.secret")} hint={t("connections.secretHint")}>
            <PasswordInput
              label={t("connections.secret")}
              className={inputCls}
              autoComplete="new-password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={secretHint ? t("connections.secretSet", { hint: secretHint }) : ""}
            />
          </Field>
        </div>
      )}
      {auth.type === "signature" && !ext && (
        <>
          <Field label={t("connections.signSignature")} hint={t("connections.signSignatureHint")}>
            <textarea
              className={cx(textareaCls, "h-20 font-mono text-xs")}
              value={auth.sign?.signature ?? ""}
              onChange={(e) => set({ auth: { ...auth, type: "signature", sign: { ...(auth.sign ?? { digest: "sm3", headers: {} }), signature: e.target.value } } })}
              placeholder="rawBody={{sm3hex(body)}}&secretKey={{secret}}&x-app-id={{x-app-id}}…"
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("connections.signDigest")} hint={t("connections.signDigestHint")}>
              <select
                className={inputCls}
                value={auth.sign?.digest ?? "sm3"}
                onChange={(e) => set({ auth: { ...auth, type: "signature", sign: { ...(auth.sign ?? { signature: "", digest: "sm3", headers: {} }), digest: e.target.value } } })}
              >
                {["sm3", "sha256", "hmac-sm3", "hmac-sha256", "none"].map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </Field>
            <Field label={t("connections.signHeaderName")} hint={t("connections.signHeaderHint")}>
              <input
                className={cx(inputCls, "font-mono")}
                value={auth.sign?.sign_header ?? ""}
                onChange={(e) => set({ auth: { ...auth, type: "signature", sign: { ...(auth.sign ?? { signature: "", digest: "sm3", headers: {} }), sign_header: e.target.value } } })}
                placeholder="x-auth-code"
              />
            </Field>
          </div>
          <Field label={t("connections.signHeaders")} hint={t("connections.signHeadersHint")}>
            <textarea
              className={cx(textareaCls, "h-28 font-mono text-xs", signHeadersInvalid && "border-red-400 focus:border-red-500 focus:ring-red-100")}
              value={signHeadersValue}
              onChange={(e) => {
                const raw = e.target.value;
                setSignHeadersDraft(raw);
                if (!raw.trim()) {
                  set({ auth: { ...auth, type: "signature", sign: { ...(auth.sign ?? { signature: "", digest: "sm3", headers: {} }), headers: {} } } });
                  return;
                }
                try {
                  const headers = JSON.parse(raw);
                  if (headers && typeof headers === "object" && !Array.isArray(headers)) {
                    set({ auth: { ...auth, type: "signature", sign: { ...(auth.sign ?? { signature: "", digest: "sm3", headers: {} }), headers: headers as Record<string, string> } } });
                  }
                } catch {
                  // JSON 没写完时先保留草稿，提交前校验拦截
                }
              }}
              onBlur={() => {
                if (!signHeadersInvalid) setSignHeadersDraft(null);
              }}
              placeholder={'{\n "x-app-id": "my-app",\n "x-uid": "{{user.username}}",\n "x-timestamp": "{{ts_ms}}",\n "x-nonce": "{{nonce32}}"\n}'}
            />
            {signHeadersInvalid && <p className="mt-1 text-xs text-red-600">{t("connections.invalidJsonObject")}</p>}
          </Field>
        </>
      )}
      {spec.type === "openapi" && !ext && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("connections.bodyLock")} hint={t("connections.bodyLockHint")}>
            <textarea
              className={cx(textareaCls, "h-24 font-mono text-xs", bodyLockInvalid && "border-red-400 focus:border-red-500 focus:ring-red-100")}
              value={bodyLockValue}
              onChange={(e) => {
                const raw = e.target.value;
                setBodyLockDraft(raw);
                if (!raw.trim()) {
                  patchInject("body_lock", undefined);
                  return;
                }
                try {
                  const parsed = JSON.parse(raw);
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    patchInject("body_lock", parsed);
                  }
                } catch {
                  // 编辑中的不完整 JSON 保留草稿文本，提示语法错误而不吞键入
                }
              }}
              onBlur={() => {
                if (!bodyLockInvalid) setBodyLockDraft(null);
              }}
              placeholder={'{\n  "operator": "{{user.ext_id}}",\n  "auth": { "dept": "{{user.primary_dept}}" }\n}'}
            />
            {bodyLockInvalid && <p className="mt-1 text-xs text-red-600">{t("connections.invalidJsonObject")}</p>}
          </Field>
          <Field label={t("connections.queryLock")} hint={t("connections.queryLockHint")}>
            <textarea
              className={cx(textareaCls, "h-24 font-mono text-xs", queryLockInvalid && "border-red-400 focus:border-red-500 focus:ring-red-100")}
              value={queryLockValue}
              onChange={(e) => {
                const raw = e.target.value;
                setQueryLockDraft(raw);
                if (!raw.trim()) {
                  patchInject("query_lock", undefined);
                  return;
                }
                try {
                  const parsed = JSON.parse(raw);
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    patchInject("query_lock", parsed);
                  }
                } catch {
                  // 同上
                }
              }}
              onBlur={() => {
                if (!queryLockInvalid) setQueryLockDraft(null);
              }}
              placeholder={'{\n  "dept": "{{user.primary_dept}}"\n}'}
            />
            {queryLockInvalid && <p className="mt-1 text-xs text-red-600">{t("connections.invalidJsonObject")}</p>}
          </Field>
        </div>
      )}
      <NamedSharedCredentials assetId={assetId} spec={spec} set={set} />
      {!ext && <UserAuthFields spec={spec} set={set} slug={slug} />}
      <Field label={t("connections.instructions")} hint={t("connections.instructionsHint")}>
        <textarea className={cx(textareaCls, "h-20")} value={spec.instructions ?? ""} onChange={(e) => set({ instructions: e.target.value })} />
      </Field>
      <Field label={t("connections.timeout")}>
        <input className={cx(inputBase, "w-24")} type="number" min={1} max={120} value={spec.timeout_seconds ?? 30} onChange={(e) => set({ timeout_seconds: Number(e.target.value) })} />
      </Field>
    </>
  );
}

export default function AssetEditorRoute({ forceKind, tabs }: { forceKind?: AssetKind; tabs?: ReactNode }) {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const requestedKind = forceKind ?? (params.has("from") || params.has("connection") ? "app" : params.get("kind"));
  // 管理后台不提供从零新建应用，仅允许通过导出的应用文件导入
  if (!id && requestedKind === "app") {
    return (
      <div className="max-w-2xl">
        <AssetAdminLink kind="app" className={backLinkCls}>
          <ArrowLeft size={14} /> {t("asset.back")}
        </AssetAdminLink>
        <PageHeader
          title={t("organization.market.importOnlyTitle")}
          desc={t("organization.market.importOnlyDesc")}
        />
        <Card className="flex flex-wrap items-center justify-between gap-4 p-6">
          <div className="space-y-1">
            <div className="text-sm font-medium text-foreground">{t("studio.import")}</div>
            <p className="text-xs text-muted-foreground">{t("organization.importDraft")}</p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => navigate("/admin/apps")}>
              {t("organization.market.directoryTitle")}
            </Button>
            <ImportAppButton variant="primary" onDone={() => navigate("/admin/apps")} />
          </div>
        </Card>
      </div>
    );
  }
  return <AssetEditor key={`${id ?? "new"}:${forceKind ?? params.get("kind") ?? ""}:${params.get("from") ?? ""}:${params.get("connection") ?? ""}:${params.get("entry") ?? ""}:${params.get("preset") ?? ""}:${params.get("type") ?? ""}`} forceKind={forceKind} tabs={tabs} />;
}

/**
 * 「造 → 新建应用」提供 AI 创建指引和两种应用形态共用的配置表单。
 * ?from=<id> 从样板复制、?connection=<连接> 先生成一份草稿——这两种是复制既有内容，直接进编辑器。
 */
export function AppNew() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const seeded = params.has("from") || params.has("connection");
  if (seeded) return <AssetEditorRoute forceKind="app" />;
  return (
    <div className="max-w-[1400px]">
      <AssetAdminLink className={backLinkCls}>
        <ArrowLeft size={14} /> {t("asset.back")}
      </AssetAdminLink>
      <PageHeader title={t("editor.newApp")} desc={t("hub.tabHints.app")} actions={<Button variant="secondary" onClick={() => navigate("/assets/new?kind=app")}>{t("editor.configureApp")}</Button>} />
      <AppAgentGuide />
    </div>
  );
}

function AssetEditor({ forceKind, tabs }: { forceKind?: AssetKind; tabs?: ReactNode }) {
  const { t } = useTranslation();
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { can, user } = useAuth();
  const { plugins, notify } = useStore();
  const editing = id !== undefined;
  const fromId = !editing ? Number(params.get("from")) || 0 : 0;
  const connSlug = params.get("connection");
  const existing = useApi(() => (editing ? api.hubAsset(Number(id)) : Promise.resolve(null)));
  const source = useApi(() => (fromId ? api.hubAsset(fromId) : Promise.resolve(null)));
  // 原料一键生成草稿（M5）：失败时退回到空白编辑器
  const draft = useApi(() =>
    !editing && !fromId && connSlug
      ? api.appDraft("connection", connSlug).catch(() => null)
      : Promise.resolve(null),
  );
  const hub = useApi(api.hub);
  const opts = useScopeOptions();
  const queryKind = (forceKind ?? (fromId || connSlug ? "app" : params.get("kind"))) as AssetKind;
  const kind: AssetKind = existing.data?.asset.kind ?? (KINDS.includes(queryKind) ? queryKind : "skill");
  const directory = useApi(() => !editing && kind === "app" ? org.directory() : Promise.resolve(null));
  const [department, setDepartment] = useState(0);
  const owner = ownerDepartment(directory.data, department);
  const dedicatedLink = !editing && kind === "app" && params.get("entry") === "expert";
  const canManage = kind === "connection" ? can("connections.manage") : can("plugins.manage");
  const initialConnType = !editing && kind === "connection" ? params.get("type") : null;
  const presetKey = !editing ? (params.get("preset") ?? "") : "";
  const presetCfg = presetKey ? (kind === "connection" ? CONNECTION_PRESETS[presetKey] : kind === "app" ? APP_PRESETS[presetKey] : undefined) : undefined;
  const buildNewSpec = (): AssetSpec => ({
    ...emptySpec(kind),
    ...(dedicatedLink ? { launch: "dedicated" as const } : {}),
    ...(initialConnType === "openapi" || initialConnType === "sql" || initialConnType === "mcp"
      ? { type: initialConnType, ...(initialConnType === "sql" ? { sql: { dialect: "postgres", schema: "public", max_rows: 100 } } : {}) }
      : {}),
    ...(presetCfg ? presetCfg.spec : {}),
  });
  const [spec, setSpec] = useState<AssetSpec>(buildNewSpec);
  // 工作台在编辑框里是 JSON 文字，提交时再解析
  const [wbText, setWbText] = useState(() => workbenchText(presetCfg?.spec.workbench));
  const [tablesText, setTablesText] = useState("");
  const [slug, setSlug] = useState(() => presetCfg?.slug ?? "");
  // 员工新建默认「自己用」：保存就能在自己的 Agent 终端里打开，想分享再改范围
  const [scope, setScope] = useState<Scope>(() => (!canManage && user && kind !== "connection" ? selfScope(user.id) : allScope()));
  const [delivery, setDelivery] = useState<Delivery>("optional");
  const [secret, setSecret] = useState("");
  const [preview, setPreview] = useState(false);
  const [ownerOpen, setOwnerOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connJsonError, setConnJsonError] = useState(false);
  const [test, setTest] = useState<ConnTestResult | null>(null);
  const { busy, run } = useAction();

  // 新建时按类型给空白内容；编辑时用线上（或最新提交的）版本填好；从样板复制时用样板的内容
  useEffect(() => {
    if (existing.data) {
      const a = existing.data.asset;
      const latest = a.owner_department_id ? existing.data.versions?.[0]?.spec ?? a.spec : a.spec;
      setSpec({ ...emptySpec(a.kind), ...latest, ...(a.kind === "app" ? { launch: appLaunch(latest) } : {}) });
      setWbText(workbenchText(latest.workbench));
      setTablesText(tablesToText(latest.tables));
      setSlug(a.slug);
    } else if (source.data) {
      const a = source.data.asset;
      setSpec({ ...emptySpec("app"), ...a.spec, ...(a.kind === "app" ? { launch: appLaunch(a.spec) } : {}), title: t("selfScope.copyOf", { title: a.spec.title }).slice(0, 64), template: false });
      setWbText(workbenchText(a.spec.workbench));
      setTablesText(tablesToText(a.spec.tables));
      setSlug(`${a.slug}-copy`.slice(0, 48));
    } else if (draft.data) {
      setSpec({ ...emptySpec("app"), ...draft.data.spec });
      setWbText(workbenchText(draft.data.spec.workbench));
      setTablesText("");
      setSlug(draft.data.slug);
    } else if (!editing && !fromId) {
      setSpec(buildNewSpec());
      setWbText(workbenchText(presetCfg?.spec.workbench));
      setTablesText("");
      if (presetCfg?.slug) setSlug(presetCfg.slug);
    }
  }, [existing.data, source.data, draft.data, editing, fromId, kind, dedicatedLink, initialConnType, presetKey, t]);

  const set = (p: Partial<AssetSpec>) => setSpec((s) => ({ ...s, ...p }));
  const assets = hub.data?.assets ?? [];
  const skillOptions = useMemo(() => assets.filter((a) => a.kind === "skill").map((a) => ({ value: a.slug, label: a.spec.title, hint: a.slug })), [assets]);
  const connOptions = useMemo(() => assets.filter((a) => a.kind === "connection" && a.spec.type !== "desktop").map((a) => ({ value: a.slug, label: a.spec.title, hint: a.slug })), [assets]);
  const pluginOptions = useMemo(() => plugins.map((p) => ({ value: p.name, label: p.title, hint: p.name })), [plugins]);

  if (editing && !existing.data) {
    return <LoadState loading={existing.loading} error={existing.error} onRetry={existing.reload}>{null}</LoadState>;
  }
  if (fromId && !source.data) {
    return <LoadState loading={source.loading} error={source.error} onRetry={source.reload}>{null}</LoadState>;
  }
  if (connSlug && !editing && !fromId && draft.loading) {
    return <LoadState loading error={null} onRetry={draft.reload}>{null}</LoadState>;
  }
  const Icon = KIND_ICONS[kind];
  const title = editing
    ? kind === "connection"
      ? t("editor.editConnection", { title: existing.data!.asset.spec.title })
      : t("editor.newVersion", { title: existing.data!.asset.spec.title })
    : t(({ skill: "editor.newSkill", prompt: "editor.newPrompt", app: "editor.newApp", connection: "editor.newConnection" } as const)[kind]);

  // 只提交这一类用得到的字段，后端会拒绝其它字段混进来
  const cleanSpec = (): AssetSpec => {
    const base = { title: spec.title, description: spec.description };
    switch (kind) {
      case "skill":
        return { ...base, when_to_use: spec.when_to_use, body: spec.body, model_invocable: spec.model_invocable };
      case "prompt":
        return { ...base, body: spec.body };
      case "app":
        return {
          ...base,
          ...(spec.launch === "dedicated" ? { meeting_sources: spec.meeting_sources } : {}),
          document_sources: spec.document_sources,
          persona: spec.persona,
          starters: (spec.starters ?? []).filter(Boolean),
          highlights: (spec.highlights ?? []).map((x) => x.trim()).filter(Boolean),
          icon: spec.icon,
          launch: spec.launch,
          workbench: parseWorkbench(wbText).value,
          tables: parseTables(tablesText).value,
          web: !!spec.web,
          ...(can("plugins.manage") ? { template: !!spec.template } : {}),
          skills: spec.skills,
          connections: spec.connections,
          plugins: spec.plugins,
        };
      case "connection":
        if (spec.type === "desktop") return { ...base, type: "desktop" };
        if (spec.type === "sql") {
          const col = spec.sql?.row_scope_column?.trim();
          const tables = (spec.sql?.allowed_tables ?? []).map((x) => x.trim()).filter(Boolean);
          return {
            ...base,
            type: "sql",
            sql: {
              dialect: "postgres",
              schema: spec.sql?.schema?.trim() || "public",
              ...(tables.length > 0 ? { allowed_tables: tables } : {}),
              ...(spec.sql?.max_rows ? { max_rows: spec.sql.max_rows } : {}),
              ...(col ? { row_scope_column: col, row_scope_var: spec.sql?.row_scope_var?.trim() || "{{user.department}}" } : {}),
            },
            instructions: spec.instructions,
            timeout_seconds: spec.timeout_seconds,
          };
        }
        return {
          ...base,
          type: spec.type,
          url: spec.url,
          auth: spec.auth,
          user_auth: spec.user_auth,
          instructions: spec.instructions,
          timeout_seconds: spec.timeout_seconds,
          ...(spec.inject ? { inject: spec.inject } : {}),
          ...(spec.identity_map ? { identity_map: spec.identity_map } : {}),
          ...(spec.type === "openapi" ? { openapi: spec.openapi } : {}),
          ...(spec.extension ? { extension: spec.extension } : {}),
        };
    }
  };

  const submit = async () => {
    setError(null);
    if (kind === "app" && parseWorkbench(wbText).error) return setError(t("appWorkbench.badJson", { error: parseWorkbench(wbText).error }));
    if (kind === "app" && parseTables(tablesText).error) return setError(t("appWorkbench.badJson", { error: parseTables(tablesText).error }));
    if (kind === "connection" && connJsonError) return setError(t("connections.invalidJsonObject"));
    const s = cleanSpec();
    const r = await run(async () => {
      if (editing) {
        const res = await api.newAssetVersion(Number(id), s, kind === "connection" && s.type !== "desktop" && secret ? secret : undefined);
        return { id: Number(id), status: res.status, tools: res.tools, sync_error: res.sync_error };
      }
      const res = await api.createAsset({ kind, slug: slug.trim(), spec: s, ...(kind === "app" ? { owner_department_id: owner } : {scope, delivery}), ...(kind === "connection" && s.type !== "desktop" && secret ? { secret } : {}) });
      return { id: res.asset.id, status: res.status, tools: res.tools, sync_error: res.sync_error };
    });
    if (!r.ok) return setError(r.error);
    if (kind === "connection") {
      if (s.type === "desktop") notify(t("editor.submittedPublished"));
      else notify(r.value.sync_error ? t("connections.savedSyncFail", { error: r.value.sync_error }) : t("connections.saved", { title: s.title, count: r.value.tools ?? 0 }));
    } else {
      notify(r.value.status === "draft" ? t("organization.draftSaved") : r.value.status === "pending" ? t("editor.submittedPending") : t("editor.submittedPublished"));
    }
    navigate(assetPath(r.value.id));
  };

  const runTest = async () => {
    setError(null);
    setTest(null);
    if (kind === "connection" && connJsonError) return setError(t("connections.invalidJsonObject"));
    const r = await run(() => api.testConnection(cleanSpec(), secret || undefined, editing ? Number(id) : undefined, editing ? undefined : slug.trim()));
    if (r.ok) setTest(r.value);
    else setError(r.error);
  };

  const bodyField = (hint: string) => (
    <Field label={t("editor.body")} hint={hint}>
      <div className="mb-2">
        <Segmented
          value={preview ? "preview" : "edit"}
          onChange={(v) => setPreview(v === "preview")}
          options={[
            { value: "edit", label: t("editor.edit") },
            { value: "preview", label: t("editor.preview") },
          ]}
        />
      </div>
      {preview ? (
        <pre className="min-h-64 rounded-md bg-neutral-50 p-4 text-sm whitespace-pre-wrap text-neutral-800">{spec.body}</pre>
      ) : (
        <textarea className={cx(textareaCls, "h-64 font-mono")} value={spec.body ?? ""} onChange={(e) => set({ body: e.target.value })} />
      )}
    </Field>
  );

  return (
    <div className="max-w-3xl">
      <AssetAdminLink kind={kind} className={backLinkCls}>
        <ArrowLeft size={14} /> {t("asset.back")}
      </AssetAdminLink>
      <PageHeader
        title={title}
        desc={t(`hub.tabHints.${kind}`)}
        actions={
          kind === "app" ? (
            <div className="flex items-center gap-2">
              <Icon size={28} strokeWidth={1.4} className="text-neutral-400" />
              <Button variant="secondary" onClick={() => setPreview(true)}>
                <Eye size={15} /> {t("editor.openPreview")}
              </Button>
            </div>
          ) : (
            <Icon size={28} strokeWidth={1.4} className="text-neutral-400" />
          )
        }
      />
      {!editing && tabs}
      {/* 编辑已有资产时显示归属与维护人（改内容、发版本的人）；个人资产可自愿移交部门 */}
      {editing && existing.data?.asset.can_maintain && (
        <div className="mb-4">
          <OwnershipBar a={existing.data.asset} onEdit={existing.data.asset.owner_department_id ? undefined : () => setOwnerOpen(true)} />
        </div>
      )}
      {(draft.data?.notes.length ?? 0) > 0 && (
        <Notice tone="warn" className="mb-4">
          <div className="font-medium">{t("studio.draftNotes")}</div>
          <ul className="mt-1 list-disc pl-5">{draft.data!.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </Notice>
      )}

      <div>
      <div className="space-y-4">
        <Section>
          {!editing && kind === "app" && <LoadState loading={directory.loading} error={directory.error} onRetry={directory.reload}>
            {directory.data && <OwnerDepartmentField directory={directory.data} value={owner} onChange={setDepartment} />}
          </LoadState>}
          <Field label={t("editor.slug")} hint={kind === "connection" ? t("editor.connSlugHint") : t("editor.slugHint")}>
            <input
              className={cx(inputCls, "font-mono")}
              value={slug}
              disabled={editing || spec.type === "desktop"}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              placeholder={kind === "connection" ? "crm" : "expense-policy"}
            />
          </Field>
          <Field label={t("editor.title")}>
            <input className={inputCls} value={spec.title} onChange={(e) => set({ title: e.target.value })} />
          </Field>
          <Field label={t("editor.description")} hint={kind === "skill" ? t("editor.skillDescriptionHint") : t("editor.descriptionHint")}>
            <textarea className={cx(textareaCls, "h-20")} value={spec.description} onChange={(e) => set({ description: e.target.value })} />
          </Field>
        </Section>

        {kind === "skill" && (
          <Section>
            <Field label={t("editor.whenToUse")} hint={t("editor.whenToUseHint")}>
              <input className={inputCls} value={spec.when_to_use ?? ""} onChange={(e) => set({ when_to_use: e.target.value })} />
            </Field>
            <ToggleRow label={t("editor.modelInvocable")} desc={t("editor.modelInvocableDesc")} checked={spec.model_invocable !== false} onChange={(v) => set({ model_invocable: v })} />
            {bodyField(t("editor.skillBodyHint"))}
          </Section>
        )}
        {kind === "prompt" && <Section>{bodyField(t("editor.promptBodyHint"))}</Section>}
        {kind === "app" && (
          <Section>
            <AppLaunchField value={spec.launch ?? "new"} onChange={(launch) => set({ launch })} />
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t("editor.icon")} hint={t("editor.iconHint")}>
                <input className={inputCls} value={spec.icon ?? ""} onChange={(e) => set({ icon: e.target.value })} placeholder="🧾" />
              </Field>
            </div>
            <Field label={t("editor.persona")} hint={t("editor.personaHint")}>
              <textarea className={cx(textareaCls, "h-48")} value={spec.persona ?? ""} onChange={(e) => set({ persona: e.target.value })} />
            </Field>
            <Field label={t("editor.starters")}>
              <textarea className={cx(textareaCls, "h-24")} value={(spec.starters ?? []).join("\n")} onChange={(e) => set({ starters: e.target.value.split("\n") })} />
            </Field>
            <Field label={t("editor.highlights")} hint={t("editor.highlightsHint")}>
              <textarea className={cx(textareaCls, "h-20")} value={(spec.highlights ?? []).join("\n")} onChange={(e) => set({ highlights: e.target.value.split("\n").slice(0, 3) })} />
            </Field>
            <MultiPick label={t("editor.skills")} values={spec.skills ?? []} options={skillOptions} onChange={(v) => set({ skills: v })} />
            <MultiPick label={t("editor.connections")} values={spec.connections ?? []} options={connOptions} onChange={(v) => set({ connections: v })} />
            {spec.launch === "dedicated" && <MultiPick label={t("editor.meetingSources")} values={spec.meeting_sources ?? []}
              options={[{ value: "feishu", label: t("editor.feishuMinutes") }, { value: "tencent", label: t("editor.tencentRecording") }]}
              onChange={(v) => set({ meeting_sources: v })} />}
            <MultiPick label={t("editor.documentSources")} values={spec.document_sources ?? []}
              options={assets.filter(a => a.kind === "connection" && a.spec.type === "desktop" && a.live_version > 0).map(a => ({ value: a.slug, label: a.spec.title }))}
              onChange={(v) => set({ document_sources: v })} />
            {/* 插件需要写代码，只有已经用到插件的应用或管理员才看到这一项 */}
            {(can("plugins.manage") || (spec.plugins?.length ?? 0) > 0) && (
              <MultiPick label={t("editor.plugins")} values={spec.plugins ?? []} options={pluginOptions} onChange={(v) => set({ plugins: v })} />
            )}
            {can("plugins.manage") && (
              <ToggleRow label={t("selfScope.template")} desc={t("selfScope.templateDesc")} checked={!!spec.template} onChange={(v) => set({ template: v })} />
            )}
            <TablesField text={tablesText} onText={setTablesText} />
            <ToggleRow
              label={t("appWeb.toggle")}
              desc={t("appWeb.toggleDesc", { url: editing && slug ? `/a/${slug}` : `/a/${t("appWeb.urlSlugPlaceholder")}` })}
              checked={!!spec.web}
              onChange={(v) => set({ web: v })}
            />
            {spec.web && editing && slug && (
              <a href={`/a/${slug}`} target="_blank" rel="noreferrer" className="-mt-2 inline-block text-sm text-brand-600 hover:underline dark:text-brand-300">
                {t("appWeb.open")} /a/{slug} ↗
              </a>
            )}
            <WorkbenchField
              text={wbText}
              onText={setWbText}
              connections={spec.connections ?? []}
              connectionIds={(spec.connections ?? []).flatMap((slug) => assets.filter((a) => a.kind === "connection" && a.slug === slug).map((a) => ({ slug, id: a.id })))}
            />
          </Section>
        )}
        {kind === "connection" && (
          <Section>
            {!spec.extension && <Field label={t("connections.type")}>
              <Segmented value={spec.type ?? "mcp"} onChange={(type) => {
                setTest(null);
                if (type === "desktop" && !editing) {
                  setSlug("feishu-docs");
                  set({ type, title: t("editor.feishuDocs") });
                } else if (type === "sql") {
                  set({ type, sql: spec.sql ?? { dialect: "postgres", schema: "public", max_rows: 100 } });
                } else set({ type });
              }} options={[
                { value: "mcp", label: t("connections.typeMcp") }, { value: "openapi", label: t("connections.typeOpenapi") }, { value: "sql", label: t("connections.typeSql") },
                ...(!editing || ["feishu-docs", "tencent-docs"].includes(slug) ? [{ value: "desktop" as const, label: t("connections.typeDesktop") }] : []),
              ]} />
            </Field>}
            {spec.type === "desktop" ? <Field label={t("connections.documentProvider")} hint={t("connections.desktopHint")}>
              <select className={inputCls} value={slug} disabled={editing} onChange={e => {
                setSlug(e.target.value);
                set({ title: t(e.target.value === "feishu-docs" ? "editor.feishuDocs" : "editor.tencentDocs") });
              }}>
                <option value="feishu-docs">{t("editor.feishuDocs")}</option><option value="tencent-docs">{t("editor.tencentDocs")}</option>
              </select>
            </Field> : <>
            <ConnectionFields spec={spec} set={set} secret={secret} setSecret={setSecret} secretHint={existing.data?.asset.secret_hint} slug={slug} assetId={editing ? Number(id) : undefined} onJsonError={setConnJsonError} />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" variant="secondary" disabled={busy} onClick={runTest}>
                {busy ? t("connections.testing") : t("connections.test")}
              </Button>
              {test && (
                <span className={cx("text-sm", test.ok ? "text-emerald-700" : "text-red-700")}>
                  {test.ok ? t("connections.testOk", { count: test.tools?.length ?? 0, ms: test.latency_ms }) : t("connections.testFail", { error: test.error })}
                </span>
              )}
            </div>
            {test?.ok && (test.tools?.length ?? 0) > 0 && (
              <ul className="max-h-64 space-y-1 overflow-auto rounded-md border border-neutral-100 p-3 text-sm">
                {test.tools!.map((tool) => (
                  <li key={tool.name} className="flex items-center gap-2">
                    <span className="font-mono text-neutral-900">{tool.name}</span>
                    <Badge tone={tool.read_only ? "slate" : "amber"}>{tool.read_only ? t("asset.toolReadOnly") : t("asset.toolWrite")}</Badge>
                    <span className="truncate text-neutral-600">{tool.description}</span>
                  </li>
                ))}
              </ul>
            )}
            </>}
          </Section>
        )}

        {!editing && kind !== "app" && (
          <Section>
            <Field label={t("editor.scope")}>
              <ScopeEditor
                value={scope}
                onChange={setScope}
                roles={opts.roles}
                users={opts.users}
                departments={opts.departments}
                selfId={kind !== "connection" ? user?.id : undefined}
              />
            </Field>
            <Field
              label={t("editor.delivery")}
              hint={canManage ? (delivery === "auto" ? t("editor.deliveryAutoHint") : t("editor.deliveryOptionalHint")) : t("editor.deliveryAutoNeedsAdmin")}
            >
              <div className={canManage ? "" : "pointer-events-none opacity-50"}>
                <Segmented
                  value={delivery}
                  onChange={setDelivery}
                  options={[
                    { value: "optional", label: t("asset.deliveryOptional") },
                    { value: "auto", label: t("asset.deliveryAuto") },
                  ]}
                />
              </div>
            </Field>
          </Section>
        )}

        <ErrorNote>{error}</ErrorNote>
        <div className="flex gap-2">
          <Button disabled={busy || !spec.title.trim() || (!editing && !slug.trim()) || (!editing && kind === "app" && !owner)} onClick={submit}>
            {t(kind === "app" && (!editing || existing.data?.asset.owner_department_id) ? "organization.saveDraft" : "editor.submit")}
          </Button>
          <Button variant="ghost" onClick={() => navigate(-1)}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
      </div>
      {kind === "app" && (
        <Drawer open={preview} onOpenChange={setPreview} title={t("editor.previewDrawer")} wide>
          <LivePreview text={wbText} app={editing ? slug : ""} title={spec.title} icon={spec.icon} />
        </Drawer>
      )}
      {editing && existing.data?.asset.can_maintain && (
        <OwnershipDialog
          a={existing.data.asset}
          open={ownerOpen}
          onOpenChange={setOwnerOpen}
          departments={opts.departments}
          users={opts.users}
          onSave={async (o) => {
            const r = await run(() => api.updateOwnership(existing.data!.asset.id, o));
            notify(r.ok ? t("ownership.saved") : r.error);
            if (r.ok) existing.reload();
            return r.ok;
          }}
        />
      )}
    </div>
  );
}
