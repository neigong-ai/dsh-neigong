# 国内主流 IM 开箱即用接入（飞书 / 钉钉 / 企业微信）

> 面向企业私有化与内网部署场景：无需公网 IP、无需备案域名、无需 HTTPS 回调与加解密配置。管理员在管理后台「**设置 → IM 渠道**」填写 2 个平台凭据，30 秒内即可让全员直接在飞书、钉钉或企业微信中使用内功台企业微应用与写操作二次确认卡。

---

## 1. 为什么采用官方 WebSocket 长连接？

传统企业 IM 对接普遍采用 Webhook 回调模式，要求企业把内网服务器暴露到公网并维护域名、TLS 证书、防火墙入站策略与消息加解密，这与内功台「单 Go 二进制、纯内网交付」的定位背道而驰。

目前国内三大主流企业 IM 均已开放**官方主动出网 WebSocket 长连接模式**，内功台全部采用零重型外部 SDK 的轻量原生协议实现（`server/internal/im/`）：

| 平台 | 长连接协议 | 必填凭据（仅 2 项） | 流式回复 | 写操作二次确认 | 多副本行为 |
| --- | --- | --- | --- | --- | --- |
| **飞书** | 官方长连接（`POST /callback/ws/endpoint` + `pbbp2` Protobuf 二进制帧） | `App ID` + `App Secret` | Markdown 交互卡片实时刷新 | Card 2.0 确认/取消按钮 + 回复短码双轨 | 平台原生集群消费 |
| **钉钉** | 官方 Stream 模式（`POST /v1.0/gateway/connections/open` + JSON 帧） | `Client ID` + `Client Secret` | `sessionWebhook` Markdown 投递 | Markdown 确认卡 + 回复短码确认 | 平台原生集群消费 |
| **企业微信** | 智能机器人长连接（`wss://openws.work.weixin.qq.com` + `aibot_*` JSON 帧） | `BotID` + `Secret` | 原生 `aibot_respond_msg` 流式气泡 | `template_card` 交互按钮 + 回复短码双轨 | PG Advisory Lock 自动选主热备 |

---

## 2. 3 分钟开箱接入指引

进入管理后台 **设置 → IM 渠道**（`/admin/im`），点击对应平台卡片的「**快速接入**」：

### 2.1 飞书（企业自建应用）
1. 在飞书开放平台创建企业自建应用，开启「机器人」能力，复制 `App ID` 与 `App Secret`。
2. 权限管理开通 `im:message`（收发单聊与群聊消息）。
3. 事件与回调中将事件订阅和回调方式均设为「**使用长连接接收**」，订阅 `im.message.receive_v1` 与 `card.action.trigger`。
4. 发布版本后，在内功台填入 `App ID` 与 `App Secret` 并保存即可上线。
   - 若企业已启用飞书 OIDC / 通讯录同步（见 [feishu.md](feishu.md)），员工身份自动识别免绑定，且原有插件/资产审核卡也会自动经由长连接接收回调。

### 2.2 钉钉（企业内部应用）
1. 在钉钉开放平台创建企业内部应用，开启「机器人」能力，复制 `Client ID（AppKey）` 与 `Client Secret（AppSecret）`。
2. 在机器人消息接收模式中选择「**Stream 模式**」并发布版本。
3. 在内功台填入 `Client ID` 与 `Client Secret` 并保存即可上线（如需主动发测试消息，可选填 `Robot Code`，默认同 `Client ID`）。

### 2.3 企业微信（智能机器人）
1. 在企业微信管理后台打开「智能机器人」，在 API 模式中选择「**长连接**」，将可见范围设为**全公司或指定部门**（全公司只需建 **1 个**机器人，员工无需各自申请），获取 `BotID` 与长连接专属 `Secret`。
2. 在内功台填入 `BotID` 与 `Secret` 并保存即可上线。
3. **1 个机器人如何实现全员千人千面实名隔离**：企微长连接推送的每一条消息均自带不可伪造的发言人 `from.userid`；内功台按全员对齐表将其还原为对应内功台员工账号，并在调用下游业务系统时动态签发该员工专属的 5 分钟 `ee_jwt` 身份令牌，严格执行个人 L3 数据隔离与权限边界。
4. **多副本部署说明**：企业微信每个 `BotID` 同一时间仅允许一条在线长连接。多实例部署时，内功台通过 PostgreSQL `pg_try_advisory_lock` 自动选主——仅主节点持连，其余节点保持「热备待命」，主节点宕机后 15 秒内自动接管，不会互相踢线。

---

## 3. 全员个人号自动对齐与零通讯录自绑定

内功台提供四层无缝身份映射机制（按优先级依次生效，兼顾大规模全员零点击上线与小团队零配置试用）：

1. **企业微信全员个人号自动对齐（支持双模式，见「登录与通讯录」或「IM 渠道 → 员工身份绑定」）**：
   - **模式 A · 企微官方通讯录 API 定时同步**：填写 `CorpID` 与通讯录/自建应用 `Secret`（`AES-GCM` 加密存库、永不回显），内功台每小时后台自动拉取 `department/list` 与 `user/list`（权限受限时自动回退 `simplelist`），同步组织树、自动对齐全员 `userid` 到 `user_identities(provider=wecom)` 与 `im_user_bindings(source=auto)`，并在员工退出企业/被禁用时经 `user/get` 二次复核（区分 `60111` 离职与 `60011` 超出可见范围防误封）自动停用内功台账号并吊销下游访问。
   - **模式 B · 免 CorpSecret 花名册 CSV 一键对齐**：直接粘贴企微后台导出的通讯录 CSV/TSV（`帐号,姓名,部门,邮箱,状态`），按「已有绑定 → 唯一邮箱 → 唯一账号/别名/工号 → 唯一（姓名+部门）」确定性瀑布自动对齐；遇到同部门重名自动进入 `conflicts` 列表绝不盲猜（Fail-Closed）。
   - **运行时零点击晋升**：`resolveIMUser` 统一复用 `user_identities(provider=wecom|feishu|dingtalk)`（企微 `userid` 大小写不敏感唯一匹配），员工首次发消息即刻实名直连，无需点击绑定链接。
2. **飞书 OIDC / 通讯录自动识别**：若员工已通过飞书 OIDC/通讯录同步绑定了 `feishu:<open_id>`，发消息直接命中。
3. **员工一次性自助绑定（默认开启）**：未在通讯录对齐名单里的员工首次在 IM 里给机器人发消息，机器人自动回复一条 15 分钟有效的一次性链接（`/im/bind/<code>`）。员工登录内功台点击「确认绑定」即可建立 `im_user_bindings` 映射，机器人随后立即推送绑定成功欢迎消息。
4. **管理员手动绑定/解绑**：在「IM 渠道 → 员工身份绑定」页可直接按平台、外部用户 ID 手动绑定或解绑单个员工。

---

## 4. 对话能力、微应用路由与安全治理

IM 渠道完全复用了内功台服务端的权限、模型网关、企业连接（MCP / OpenAPI）与审计底座，**不绕过任何一条企业安全红线**：

- **快捷指令**：
  - `/apps`：查看本人当前有权限使用的企业微应用列表；
  - `/<应用标识>`：切换到指定微应用（自动加载其岗位人设 `Persona`、业务技能 `Skills` 与绑定连接）；
  - `/clear`：清空当前会话上下文；
  - `确认 <短码>` / `取消 <短码>`：在任何平台上以文本指令确认或取消待执行的写操作。
- **一微应用一机器人**：创建渠道时若指定「绑定微应用」，该机器人将固定以该岗位微应用人设和受控连接对外服务（例如把「差旅报销机器人」「CRM 拜访助手」分别接入对应部门）。
- **额度与模型隔离**：严格校验员工本人的 `portal.view`、`llm.use` 权限、模型白名单、额度有效期与月度 Token 上限，消耗实时记入员工个人用量统计。
- **老系统凭据与数据锁权**：通过 `callConnectionTool` 执行企业连接工具，所有老系统凭据永不出服务端，原生执行 `body_lock` 组织隔离、国密 SM3/SHA256 签名与 `ee_jwt` 员工身份透传。
- **写操作强制二次确认**：IM 端任何非只读工具均不会直接执行，服务端会落库 `im_pending_actions`（10 分钟有效、参数 SHA-256 完整性防篡改），发出确认卡片并附带 6 位确认短码；只有发起人本人点击确认按钮或回复短码后，服务端实时复核当前权限并原子抢占执行，防止转发越权与并发重放。
- **群聊安全护栏（默认开启）**：群聊中 `@机器人` 严格按**触发提问者本人**权限运行，且默认开启 `group_readonly_only` 禁止在群聊暴露和调用任何写操作工具，防止高权限员工在群里误改业务数据或泄露明细。
- **全链路审计**：渠道变更（`im.channel.*`）、身份绑定（`im.bind.*`）、IM 对话（`im.chat`）与写操作确认（`im.write_confirm`）均以 `via=im` / `via=web` 写入不可篡改审计日志。

---

## 5. 数据表与接口清单

- **数据库迁移**：[0053_im_channels.sql](../server/internal/store/migrations/0053_im_channels.sql)（`im_channels`、`im_user_bindings`、`im_bind_codes`、`im_sessions`、`im_messages`、`im_pending_actions`）
- **管理接口**（均要求 `settings.manage` 权限，凭据经 `secret.Box` 加密存库且永不回显）：
  - `GET /api/admin/im/channels`
  - `POST /api/admin/im/channels`
  - `PATCH /api/admin/im/channels/{id}`
  - `DELETE /api/admin/im/channels/{id}`
  - `POST /api/admin/im/channels/{id}/test`
  - `POST /api/admin/im/channels/{id}/reconnect`
  - `GET /api/admin/im/bindings`
  - `POST /api/admin/im/bindings`
  - `POST /api/admin/im/bindings/align`（免 CorpSecret 企微通讯录 CSV / 花名册全员自动对齐）
  - `DELETE /api/admin/im/bindings/{id}`
  - `GET /api/admin/auth/wecom`（查看企业微信通讯录同步配置与最近一次同步报告）
  - `PUT /api/admin/auth/wecom`（保存加密托管的 CorpID / CorpSecret 与定时同步策略）
  - `POST /api/admin/auth/wecom/test`（测试企微通讯录 API 连通性与成员读取范围）
  - `POST /api/admin/auth/wecom/sync`（立即执行企微官方通讯录全员对齐与离职熔断）
- **员工自助绑定接口**（`authDeviceApproval` 会话保护）：
  - `GET /api/me/im/bind/{code}`
  - `POST /api/me/im/bind/{code}`
