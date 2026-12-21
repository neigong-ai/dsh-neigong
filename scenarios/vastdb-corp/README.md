# 瀚海数据股份有限公司（VastDB Tech）— 全真实企业系统联合 POC 实景环境

> **定位**：面向国产基础软件 / 政企数据库原厂（450 人规模，对标国内数据库原厂典型 IT 栈）的**零自写 Mock 网页、100% 现成真实系统与官方开源容器**联合 POC 环境。所有对外业务系统均为**零源码修改的线上真实 SaaS 或官方原版容器**，可直接复用到真实客户现场 POC。

---

## 一、全真实系统全景架构

```mermaid
flowchart TB
    IM["企业微信智能机器人 / 飞书客户端<br/>（一键 cli.mjs bind-im 直连真实客户端）"]
    HUB["内功台 DSH-Neigong 控制面<br/>统一身份 · L3 按人实名保权 · 写前二次确认 · 审计<br/>http://127.0.0.1:18180"]

    IM <--> HUB

    HUB -->|"内置 /builtin-adapters/tapd (单二进制零额外进程)"| TAPD["腾讯 TAPD 线上真实 SaaS<br/>https://api.tapd.cn (工作区 39701375)<br/>只读真实缺陷/评论 · 写操作强制写前确认保护"]
    HUB -->|"内置 /builtin-adapters/odoo-erp (单二进制零额外进程)"| ODOO["官方原版 Odoo 17 ERP 容器<br/>http://127.0.0.1:18069 (简体中文 + l10n_cn)<br/>逾期应收发票 · 86.4% 预算红线 · 差旅报销落库"]
    HUB -->|"内置 /builtin-adapters/redmine (单二进制零额外进程)"| OA["官方原版 Redmine 6 中文 OA 容器<br/>http://127.0.0.1:18083 (协同审批与 SLA)<br/>出差审批 · >72h 用印滞留 · 离职锁号 · HAR 抓包脱敏"]
    HUB -->|"MCP + ee_jwt"| DATA["NeiGong-Data 独立经营数仓与制度中心<br/>http://127.0.0.1:18184<br/>SQL RLS 行级隔离 · 手机号脱敏 · 5 份真 Office 制度"]
    HUB -->|"MCP + ee_jwt"| HR["NeiGong-HR 独立智能人事操作系统<br/>http://127.0.0.1:18185<br/>64 人花名册 · 19 HRBP / 11 自助双视角 Zero-IDOR"]
```

### 真实系统与入口清单

| 业务系统 | 采用的真实产品 / 官方镜像 | 本地 / 线上地址 | 接入方式与保权等级 | 可复用官方资产 |
|---|---|---|---|---|
| **内功台控制面** | `DSH-Neigong`（单二进制内置 3 大官方适配器） | `http://127.0.0.1:18180` | 管理员 `zhanghan` / `Admin@VastDB2026!` | 内置 `/builtin-adapters/*` + `rd-sla-copilot` / `finance-guard` 工作台 |
| **研发缺陷协作** | **腾讯 TAPD 线上真实 SaaS** | `https://www.tapd.cn/39701375` | `L3 按人实名保权`（`ee_jwt` → 真实中文姓名 + `form-urlencoded`） | [`platform/extensions/official/tapd-adapter`](../../platform/extensions/official/tapd-adapter) |
| **财务核算与费控** | **官方 `odoo:17.0` 容器**（`zh_CN` + `l10n_cn`） | `http://127.0.0.1:18069/web` | `L3 按人实名保权`（实时 `active` 核验 + 部门锁权 + 报销实写） | [`platform/extensions/official/odoo-erp-adapter`](../../platform/extensions/official/odoo-erp-adapter) |
| **协同办公老 OA** | **官方 `redmine:6-alpine` 容器**（简体中文 OA） | `http://127.0.0.1:18083/` | `L3 按人实名保权`（工号映射 `vdxxxx` + 离职 `status=3` 熔断） | [`platform/extensions/official/redmine-adapter`](../../platform/extensions/official/redmine-adapter) + [`legacy-probe`](../../platform/extensions/official/legacy-probe) |
| **经营数仓与制度库** | **独立 `NeiGong-Data`** | `http://127.0.0.1:18184/` | `L3 按人实名保权`（SQL RLS + 手机号掩码 + 5 份真 `.docx/.xlsx`） | [`neigong-data`](../../neigong-data) |
| **智能人事系统** | **独立 `NeiGong-HR`** | `http://127.0.0.1:18185/` | `L3 按人实名保权`（HRBP 19 工具 / 员工 11 工具零 IDOR） | [`neigong-hr`](../../neigong-hr) |
| **即时通讯（IM）** | **真实企业微信智能机器人 / 飞书机器人** | 见下方 `bind-im` 一行命令 | 内功台原生 `im/wecom.go` / `im/feishu.go` 长连接直连 | 平台内置 |

---

## 二、真实系统实景截图

### 1. 内功台管理后台 — 5 大真实企业系统连接全部 `L3 按人实名保权` 在线

![内功台 5 大真实企业连接矩阵](./docs/screenshots/04-dsh-neigong-connections.png)

### 2. 官方 Odoo 17 中文财务 — 7 张已过账客户逾期应收发票（合计 ¥8,255,000）

![Odoo 17 中文客户逾期应收发票](./docs/screenshots/01-odoo17-invoices.png)

### 3. 官方 Odoo 17 中文费控 — 周明经内功台写前确认真实落库的南京差旅报销草稿（¥6,820）

![Odoo 17 中文员工差旅费用报销](./docs/screenshots/02-odoo17-expenses.png)

### 4. 官方 Redmine 6 中文协同老 OA — 出差审批单、>72h 合同用印滞留与白金 SLA 总台账

![Redmine 6 中文协同办公平台 OA](./docs/screenshots/03-redmine6-oa.png)

### 5. NeiGong-Data 独立经营数仓 — 5 份真实 `.docx`/`.xlsx` 制度与台账解析就绪

![NeiGong-Data 制度知识库](./docs/screenshots/05-neigong-data-live.png)

### 6. 真实企业微信桌面端 — 智能机器人长连接直连线上 TAPD 39701375 与跨系统协同对话

![企业微信智能机器人实名直连线上 TAPD](./docs/screenshots/06-wecom-live-bot-chat.png)

### 7. 内功台管理后台 — 企业微信全员个人号自动对齐（64 人花名册 61 名在职全员自动识别、0 冲突）

![内功台企业微信全员个人号自动对齐](./docs/screenshots/07-dsh-neigong-wecom-auto-align.png)

### 8. 内功台管理后台 — 企业微信实名对话与全员对齐统一审计日志

![内功台企业微信实名审计日志](./docs/screenshots/08-dsh-neigong-audit-logs.png)

### 9. 内功台管理后台 — 官方内置企业系统连接器目录（单二进制零额外进程）

管理后台「企业连接」顶部内置 5 张官方连接器卡片（腾讯 TAPD、Odoo 财务与费控 ERP、Redmine / 传统协同 OA、NeiGong-Data 智能问数、NeiGong-HR 智能人事），其中 3 个核心企业系统适配器已直接内嵌于 `dsh-neigong` 单二进制的 `/builtin-adapters/*` 端点并运行完整 RS256 `ee_jwt` 验签，零额外适配进程即可一键配置或升级：

![内功台官方内置企业系统连接器目录](./docs/screenshots/09-dsh-neigong-connector-catalog.png)

### 10. 跨系统业务工作台 — 研发缺陷与客户 SLA 联合工作台（`/a/rd-sla-copilot` · 武建明视角）

跨真实线上腾讯 TAPD（工作区 `39701375`）与 Redmine 6 中文 OA 的研运联合工作台：自动实名对齐员工双系统身份，实时拉取本人名下 27 条线上缺陷与 5 条可见客户白金 SLA 工单，支持一键 AI 溯源排障与四段式评论起草：

![研发缺陷与客户 SLA 联合工作台](./docs/screenshots/10-dsh-neigong-rd-sla-workbench.png)

### 11. 跨系统业务工作台 — 业财风控与预算预警工作台（`/a/finance-guard` · 林溪华东视角）

基于官方内置 Odoo ERP 连接器的业财协同驾驶舱：按当前员工实时所属部门（华东事业部）强制执行行级数据隔离，实时呈现 375.5 万元未结应收、预算执行率对比柱状图、86.4% 预算红线预警，以及华东 3 笔逾期催收台账与差旅报销合规预审表单：

![业财风控与预算预警工作台-预算与红线驾驶舱](./docs/screenshots/11-dsh-neigong-finance-workbench.png)

![业财风控与预算预警工作台-逾期应收与报销预审](./docs/screenshots/12-dsh-neigong-finance-receivables.png)

---

## 三、快速启动、验真与绑定真实企微/飞书机器人

### 1. 一键拉起整套全真实 POC 环境

前提：本机已配置 Docker、Go、Node.js >= 22，并已在环境（或 `fish`）中设置真实 `TAPD_TOKEN`（或 `TAPD_API_USER` + `TAPD_API_PASSWORD`）。

```bash
# 1. 拉起官方容器 + 4 套真实系统幂等灌数 + 单二进制内功台全量纳管（含内置适配器与双业务工作台）
node scenarios/vastdb-corp/cli.mjs up

# 2. 单独更新或发布两个跨系统业务工作台微应用（rd-sla-copilot / finance-guard）
node scenarios/vastdb-corp/cli.mjs seed-apps

# 3. 运行全部 6 大跨系统真实 POC 剧本自动化验真（含真实 TAPD 39701375 读取与写前确认零污染保护）
node scenarios/vastdb-corp/verify-poc.mjs

# 4. 查看全部容器、子系统与单二进制内置适配器在线状态
node scenarios/vastdb-corp/cli.mjs status
```

### 2. 一行命令绑定你的真实企业微信智能机器人 / 飞书机器人

无需修改任何代码或重启容器，随时绑定真实客户端机器人（凭据仅加密托管在内功台服务端，不落盘明文）：

```bash
# 绑定真实企业微信智能机器人（wss://openws.work.weixin.qq.com）
node scenarios/vastdb-corp/cli.mjs bind-im \
  --platform wecom \
  --bot-id "<你的企微智能机器人_BOT_ID>" \
  --secret "<你的企微智能机器人_SECRET>"

# 或绑定真实飞书企业机器人
node scenarios/vastdb-corp/cli.mjs bind-im \
  --platform feishu \
  --app-id "<你的飞书_APP_ID>" \
  --app-secret "<你的飞书_APP_SECRET>"
```

### 3. 一键彻底清理（宿主机零残留）

```bash
node scenarios/vastdb-corp/cli.mjs down
```

所有运行日志、临时二进制与 Docker 数据卷完全隔离在 `scenarios/vastdb-corp/.runtime/` 及独立项目 `vastdb-corp-poc` 下，**绝不触碰宿主机 `~/.dsh`、`~/.dsh-neigong`、`~/.npmrc` 或任何其他容器**。

---

## 四、10 位核心演示角色矩阵

所有角色均可在内功台与各业务系统真实登录（管理员初始密码 `Admin@VastDB2026!`，普通员工初始密码 `Staff@VastDB2026!`）：

| 员工 | 账号 | OA 工号 | 所属部门 | 核心演示验证点 |
|---|---|---|---|---|
| **张瀚** | `zhanghan` | `vd0002` | 总经办 | 高管全量视角（数仓 RLS 豁免、Odoo 全部门财务视角） |
| **林溪** | `linxi` | `vd0108` | 华东事业部 | 华东大区总（仅见华东合同与 Odoo 华东逾期应收、OA 用印滞留催办、代批他人确认单被拒 404） |
| **林曦** | `linxi02` | `vd0233` | 工具与生态部 | 同音重名防串权对照样本（`linxi` vs `linxi02`） |
| **陈默** | `chenmo` | `vd0142` | 华北事业部 | 仅见华北数据；**无 TAPD 绑定 Fail-Closed**；**调岗至华东免重登秒切数仓与 Odoo 边界** |
| **周明** | `zhouming` | `vd0215` | 华东事业部 | 华东驻场 DBA；OA 12 天南京出差单 `LC-CC-20261203-018`、Odoo 报销双预警落库、HR 11 自助工具零 IDOR |
| **武建明** | `wujian` | `vd0056` | 数据库内核部 | 直连真实线上 TAPD `39701375` 读取名下真实缺陷；写评论触发写前确认并安全撤回 |
| **苏晴** | `suqing` | `vd0031` | 财务管理部 | 全公司财务视角 + 数仓口径反馈飞轮（`submit_feedback` 写确认入库） |
| **王敏** | `wangmin` | `vd0019` | 人力行政部 | HRBP 管理视角（解锁全部 **19 项** NeiGong-HR 工具，负责同步 HR 连接全量工具目录） |
| **赵刚** | `zhaogang` | `vd0177` | 华南事业部（已离职） | **五端零延迟熔断样本**：TAPD / Odoo(`active=false`) / 老 OA(`status=3`) / 数仓 / HR 5/5 即刻 403 |
| **吴新** | `wuxin` | *(未分配部门)* | 待定岗 | **无部门 Fail-Closed 样本**：数仓、Odoo 财务与未映射 OA 全部拒绝访问 |

---

## 五、6 大全真实跨系统 POC 剧本（实测 6/6 全通）

1. **剧本 1（P0 故障跨系统应急 + 真实 TAPD 39701375 写保护）**：老 OA 查苏移白金 SLA 关联缺陷 `1139701375001077299` → 数仓查生产 SLA 故障 → `tapd-adapter` 直连线上 `https://api.tapd.cn` 拉取武建明名下 10 条真实缺陷与单条详情 → 陈默未绑定 Fail-Closed 拦截 → 写评论触发内功台写前确认（林溪代批 404），本人撤回确保线上 TAPD 零脏数据。
2. **剧本 2（4 角色数仓 SQL RLS + 手机号脱敏 + 反馈飞轮）**：同一营收排名问数在 4 人视角下严格呈现全量 / 仅华东 / 仅华北 / 无部门 Fail-Closed；客户手机号 100% 掩码（0 条 11 位明文泄露）；苏晴经写前确认提交口径纠偏入库。
3. **剧本 3（差旅合规稽核 + 2026/2024 制度裁决 + 真实 Odoo 17 报销写入）**：老 OA 查周明 12 天南京出差单 → 数仓命中 2026 现行 `550 元/晚` 与 `85%` 预算红线（排除 2024 废止版）→ 真实 Odoo 17 拦截越权查华北并确认华东预算达 `86.4%` → 写前确认后真实写入 Odoo `hr.expense` 草稿并附带双重合规预警。
4. **剧本 4（华东逾期回款 + 老 OA >72h 用印滞留 + `legacy-probe` 真抓包脱敏）**：Odoo 17 查华东逾期应收（苏移 168 万 / 浙银 92.5 万 / 沪数 115 万，隔离华北京银）→ 老 OA 定位滞留 96h 的 `LC-YY-20261209-004` → 真实登录老 OA 抓 HAR 经 `@dsh-neigong/legacy-probe` 脱敏断言 `_redmine_session` / `X-Redmine-API-Key` / 密码 0 泄露。
5. **剧本 5（HR 19 vs 11 双视角保权 + 驻场补贴核验）**：王敏访问全部 19 项 HR 管理工具（花名册成功）；周明越权调全员花名册被拦截（Zero-IDOR），自查 2026-12 工资条准确命中南京驻场补贴。
6. **剧本 6（组织调岗免重登秒切权 + 离职员工五端秒级熔断）**：管理员将陈默从华北调入华东，使用原设备令牌立即请求数仓与 Odoo 17 即刻切换为华东视图；离职员工赵刚在 TAPD / Odoo 17 / 老 OA / NeiGong-Data / NeiGong-HR 五端全部零延迟 403 拒权。

---

## 六、切换至真实客户现场 POC 清单

交付给真实客户时，**无需修改 `dsh-neigong` 核心一行代码**，仅在管理后台「企业连接」替换以下配置项：
1. **腾讯 TAPD**：使用已沉淀的官方 `platform/extensions/official/tapd-adapter`，替换为客户 `default_workspace_id`、`TAPD_TOKEN`（或 `api_user:api_password`）及客户花名册 `user_map`。
2. **Odoo 财务 ERP**：使用已沉淀的官方 `platform/extensions/official/odoo-erp-adapter`，替换 `base_url`、`database`、`admin_login` 与服务 API Key。
3. **传统老 OA / 工单**：无 API 老系统先用 `@dsh-neigong/legacy-probe` 抓包脱敏勘测，再选用 `redmine-adapter`、`legacy-http-proxy` 或 `legacy-local` 端侧 Cookie 复用。
4. **企业微信 / 飞书**：执行 `cli.mjs bind-im` 或在内功台管理后台「IM 渠道」填入客户机器人凭据即可直连员工手机端。

> 详细一线联调踩坑与产品沉淀见：[真实系统联合 POC 工程发现与沉淀报告](./docs/poc-findings-report.md)。
