# Odoo ERP 官方服务扩展适配器（`odoo-erp-adapter`）

基于 [`platform/extensions/sdk-go`](../../sdk-go) 实现的生产级 DSH-Neigong 官方服务扩展适配器，通过原生 **Odoo 17 / 18 JSON-RPC（`POST /jsonrpc`）** 零代码改造对接未修改的官方 Odoo ERP 实例。

## 核心安全机制（Fail-Closed）

1. **实时在职核验**：每次调用携带 `context: {"active_test": false}` 实时查询 Odoo `res.users`，未建档员工或已停用/离职员工（`active == false`）零延迟返回 `forbidden`。
2. **动态部门行级隔离**：
   - 实时读取已验签 `ee_jwt` 中的 `dept` 声明；
   - 非 `full_scope_depts`（默认 `总经办,财务管理部`）员工若未分配部门，直接 `forbidden`（Fail-Closed）；
   - 普通业务部门员工仅允许访问本部门数据，显式请求其他部门时返回 `forbidden` 拦截；
   - 员工在内功台发生调岗（如 `华北事业部 → 华东事业部`）后，下一次请求自动切换到新部门视角，无需重启或清缓存。
3. **写操作保护**：`submit_expense_draft` 标记为写工具（`ReadOnly: false`），由内功台默认关闭并在启用后触发服务端二次确认，真实写入当前员工的 `hr.expense` 草稿。

## 数据归属约定（与初始化脚本对齐）

- **部门预算（`account.analytic.account` + `account.analytic.line`）**：
  - 账户 `code` 以 `DEPT_` 开头（如 `DEPT_EAST_TRAVEL`），`name` 格式为 `"<部门名> - <类别>"`（如 `"华东事业部 - 差旅费预算"`）；
  - 正数 `amount` 流水累加为年度预算额度（`budget_yuan`），负数 `amount` 流水按 Odoo 标准累加为已用金额（`used_yuan`）；
  - 预警红线固定为 `85.0%`（`usage_pct >= 85.0` 时 `redline_breached = true`）。
- **应收发票（`account.move`）与销售合同（`sale.order`）**：
  - 发票 `ref`（或 `invoice_origin`）及销售订单 `client_order_ref` 采用统一前缀标签：`"[<部门名>] <合同编号> | <客户简称>"`，例如 `"[华东事业部] HT-2026-HD-001 | 苏移"`。

## 提供的 MCP 工具

| 工具名 | 只读 | 说明 |
|---|---|---|
| `whoami` | 是 | 查看实时核验后的 Odoo 身份、员工 ID 与强约束部门范围 |
| `query_budgets` | 是 | 查询部门预算额度、已用金额、使用率及 85% 预警红线 |
| `query_receivables` | 是 | 查询未结已过账客户发票，支持逾期筛选、最小逾期天数与客户关键字 |
| `query_contracts` | 是 | 查询 Odoo 销售合同/订单，按部门与客户关键字过滤 |
| `list_expenses` | 是 | 查询费用报销单（支持 `mine_only` 仅看本人） |
| `submit_expense_draft` | **否** | 提交真实 `hr.expense` 草稿，并自动校验 2026 城市住宿上限与 85% 部门预算红线 |

## 快速运行

```bash
# 生产模式（通过 DSH-Neigong JWKS 验签 ee_jwt）
DSH_NEIGONG_URL=http://127.0.0.1:8080 EXTENSION_URL=http://127.0.0.1:9105 \
  go run . -listen 127.0.0.1:9105 -id official/odoo-erp

# 本机开发模式（跳过 JWKS 验签，禁止用于生产）
go run . -listen 127.0.0.1:9105 -insecure-dev
```

## 单元测试

```bash
go test -v ./...
```
