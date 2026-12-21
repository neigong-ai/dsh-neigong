# 瀚海数据（VastDB Tech）全真实系统 POC 工程发现与沉淀报告

本次 POC 坚持「**零自写 Mock 网页，100% 直连真实线上 SaaS（腾讯 TAPD `39701375`）与零改源码官方开源容器（Odoo 17 / Redmine 6）**」，在真实联调过程中暴露并沉淀了 **6 项在纯 Mock 环境中绝对不会遇到的生产级工程经验**，均已直接固化到可复用官方适配器与编排规范中。

---

## 发现 1：真实腾讯 TAPD 写接口强制 `application/x-www-form-urlencoded` 且强依赖 `author` 中文实名

- **现象**：平台通用 OpenAPI 执行器（`platform/server/internal/openapi/openapi.go`）默认只编码 `application/json` 请求体；而真实腾讯 TAPD（`https://api.tapd.cn/comments`、`POST /bugs`）要求写接口必须使用 `application/x-www-form-urlencoded`，且评论必须显式携带 `author=<真实中文姓名>`，否则评论作者会落为 `tapd_my_token`，破坏研发审计归属。
- **解决与沉淀**：新增官方 Go 适配器 [`platform/extensions/official/tapd-adapter`](../../../platform/extensions/official/tapd-adapter)（基于 `sdk-go`），由内功台 `ee_jwt` 完成 Fail-Closed 身份对齐（如 `wujian → 武建明`，未绑定员工 `chenmo` 与离职员工 `zhaogang` 直接 403 拒权），所有写操作严格以 `url.Values.Encode()` 发出 `application/x-www-form-urlencoded` 并强制注入对齐后的真实员工中文姓名。

## 发现 2：真实线上 TAPD 缺陷列表含巨量 Word MSO HTML 导致突破网关 64KB 输出上限

- **现象**：连接真实线上 TAPD 工作区 `39701375` 拉取 `武建明` 名下 10 条真实 Bug 时，TAPD 原生返回的 `description` 字段夹杂大量 Word 复制粘贴产生的 `<style>` 与 MSO 富文本标签，单次 `list_bugs` 响应超过内功台 `connResultLimit = 64KB` 上限并触发截断，既导致 JSON 残缺又白白消耗大模型上下文窗口；此外 `current_owner` 在真实数据中偶发带末尾分号（如 `"武建明;"` 与 `"武建明"` 混存）。
- **解决与沉淀**：在 `tapd-adapter` 中：
  1. 新增 `normalizeOwners()` 统一剥离末尾/冗余分号；
  2. 先提取全部 `/tfl/...` 截图路径留作原图拉取，再对 `list_bugs` 中的 `description` 清洗 `<style>` 与 HTML 标签并压缩至 240 字符摘要，完整清洗文本放在 `get_bug`（4000 字符）与评论（1200 字符）中返回。实测 10 条真实缺陷响应稳定在 ~4KB，完全适配大模型上下文与网关限流。

## 发现 3：官方 Odoo 17 容器的三项生产级安全与会计约束

1. **禁止 `postgres` 超级用户直连**：官方 `odoo:17.0` 检测到 `db_user=postgres` 会直接报错退出（`Using the database user 'postgres' is a security risk, aborting`）。必须在数据库初始化阶段创建独立非超管角色 `odoo` 并赋权 `vast_odoo` 库。
2. **分析会计权限组默认关闭**：即使安装了 `l10n_cn`、`account`、`hr_expense`，Odoo 17 社区版管理员默认也没有 `analytic.group_analytic_accounting` 权限组，直接读写 `account.analytic.plan` 会被 Odoo 权限系统拦截。初始化脚本需通过 `ir.model.data` 显式为管理员开启 `analytic.group_analytic_accounting`、`account.group_account_manager`、`hr_expense.group_hr_expense_manager`。
3. **`hr.expense` 金额字段兼容**：Odoo 17 当费用产品设定了默认单价（如 `550`）时，仅写 `total_amount_currency` 可能触发计算回落；在 [`platform/extensions/official/odoo-erp-adapter`](../../../platform/extensions/official/odoo-erp-adapter) 中通过 `fields_get` 动态探查可写字段并同步写入 `total_amount_currency` 与 `price_unit`，实测写入的 `¥ 6,820.00`（620×11 晚）在 Odoo 17 原生中文界面准确显示。

## 发现 4：Redmine 6 `.json` REST API 与 HTML 页面双轨鉴权差异

- **现象**：开启 `login_required=1` 后，Redmine 6 的 HTML 页面（如 `/projects/oa-sla/issues`）认浏览器 `_redmine_session` Cookie，而 `.json` 接口（如 `/issues.json`）默认要求 `X-Redmine-API-Key`（纯 Cookie 访问返回 401）。
- **解决与沉淀**：在 `capture-oa-har.mjs` 真实抓包链路中，先完成 `GET /login`（取 CSRF `authenticity_token`）→ `POST /login`（获取真实 `_redmine_session` Cookie），随后分别以「Cookie + `X-Redmine-API-Key`」请求 JSON 接口、以「纯 Cookie」请求 HTML 台账页面，再交由官方 `@dsh-neigong/legacy-probe` 的 `sanitizeHarFile` 脱敏，实测 `_redmine_session`、`X-Redmine-API-Key` 与登录密码 0 泄露，同时完整保留接口结构供实施人员生成扩展。

## 发现 5：双权限域 MCP 服务（`NeiGong-HR`）的工具目录同步与运行时动态裁权

- **现象**：`NeiGong-HR` 根据调用方 `ee_jwt` 动态暴露 19 项 HR 管理工具或 11 项员工自助工具。若由非 HR 管理员（如高管 `zhanghan`）首次同步 `neigong-hr-core` 连接，内功台工具注册表只会同步到 11 项自助工具，导致 HRBP `wangmin` 也无法在统一网关中看到管理端工具。
- **解决与沉淀**：遵循最小权限原则，在内功台创建专属角色 `hr_conn_manager`（仅含 `connections.manage`）并授予 HRBP `wangmin`，由业务系统负责人 `wangmin` 执行连接同步以完整注册 19 项工具；运行时 `NeiGong-HR` 仍严格按每次请求的 `ee_jwt` 实时裁权——实测 `wangmin` 可调全员花名册，普通员工 `zhouming` 尝试调用即刻被 403 拦截（Zero-IDOR），离职员工 `zhaogang` 零延迟熔断。

## 发现 6：组织调岗免重登秒级生效与离职员工五端同时熔断

- **验证结论**：内功台对每次 MCP/扩展调用现签短期 `ee_jwt`（实时读取用户当前主部门 `dept` Claim）。实测管理员将 `chenmo` 从 `华北事业部` 调入 `华东事业部` 后，**不重新签发设备码令牌**，下一次调用即刻在 `NeiGong-Data`（PostgreSQL SQL RLS）与官方 `Odoo 17`（`odoo-erp-adapter` 部门锁权）两套真实系统中同步切换为华东数据；而离职员工 `zhaogang` 在 TAPD 适配器、Odoo 17（`active=false`）、Redmine 6（`status=3`）、NeiGong-Data（`is_active=false`）、NeiGong-HR（`离职`）五端实现 **5/5 零延迟 403 阻断**。

---

## 自动化验证汇总（实测记录）

| 剧本编号 | 场景名称 | 涉及真实系统 | 实测结果 |
|---|---|---|---|
| **PB1** | P0 故障跨系统应急 + 真实 TAPD `39701375` 读单与写保护 | Redmine 6 OA + NeiGong-Data + 真实线上 `api.tapd.cn` + DSH-Neigong | ✅ PASS（线上零脏写入） |
| **PB2** | 4 角色数仓 SQL RLS + 手机号脱敏 + 口径反馈飞轮 | NeiGong-Data + DSH-Neigong | ✅ PASS（0 明文手机号） |
| **PB3** | 差旅合规稽核 + 2026/2024 制度裁决 + Odoo 17 报销落库 | Redmine 6 OA + NeiGong-Data + 官方 Odoo 17 + DSH-Neigong | ✅ PASS（真实 `hr.expense` 入库） |
| **PB4** | 华东逾期回款 + 老 OA >72h 滞留用印 + `legacy-probe` 真抓包脱敏 | 官方 Odoo 17 + Redmine 6 OA + `@dsh-neigong/legacy-probe` | ✅ PASS（0 凭据泄露） |
| **PB5** | HR 19 vs 11 双视角保权（Zero-IDOR）+ 南京驻场补贴核验 | NeiGong-HR + DSH-Neigong | ✅ PASS（19 工具同步 + 越权拦截） |
| **PB6** | 陈默调岗免重登秒切权 + 赵刚五端零延迟熔断 | 全 5 套真实系统 + DSH-Neigong | ✅ PASS（5/5 离职 403） |
