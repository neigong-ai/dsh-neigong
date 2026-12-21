# 腾讯 TAPD 官方服务扩展适配器（tapd-adapter）

基于 [`extensions/sdk-go`](../../sdk-go) 实现的生产级 DSH-Neigong 服务扩展适配器，直连腾讯 TAPD SaaS（`https://api.tapd.cn`），提供严格的 Fail-Closed 员工身份对齐、离职即时拦截、TAPD 数据信封兼容解包及 `application/x-www-form-urlencoded` 写接口支持。

## 两种运行模式

| 模式 | 启动参数 | 适用场景 | 认证与身份链路 |
|---|---|---|---|
| **共享凭据 + 身份对齐（默认）** | `-mode=shared` | 员工零配置，由管理员统一托管 TAPD Token 或 `api_user:api_password` | `ee_jwt` 验签 → `disabled_users` 拦截 → `user_map` 映射（可选 `allow_name_fallback`）→ 缺省 Fail-Closed 拒权 |
| **员工个人凭据** | `-mode=user_secret` | 零管理员凭据托管 | 员工在「我的凭据」填写个人 TAPD Token 或 `api_user:api_password`，单次透传调用 TAPD |

> **自动认证方式识别**：凭据包含 `:` 且不以 `Bearer ` 开头时使用 HTTP Basic Auth（`user:pass`）；否则自动使用 `Authorization: Bearer <token>`。

## 严格 Fail-Closed 身份对齐（`shared` 模式）

1. 拒绝系统令牌（`sys=true`）调用业务工具。
2. 优先核查 `disabled_users`（支持 JSON 数组或逗号分隔的 `username`/`email`/`idp_sub`/`sub`），命中即刻返回 `forbidden` 拒权。
3. 按 `idp_sub → username → email → sub` 顺序（支持大小写不敏感兜底）查询 `user_map`，解析出员工在 TAPD 的真实中文姓名（如 `"武建明"`）。
4. 仅在管理员显式开启 `allow_name_fallback=true` 且内功台姓名非空时允许姓名兜底；默认关闭以防重名串权。
5. 未命中任何规则时严格 **Fail-Closed** 返回 `forbidden`，绝不静默回退为共享 Token 默认身份。

## 配置项（Manifest Config）

| Key | 类型 | 必填 | 说明 |
|---|---|---|---|
| `base_url` | `url` | 是 | TAPD API 地址，默认 `https://api.tapd.cn` |
| `default_workspace_id` | `text` | 是 | 默认 TAPD 项目/工作区 ID，例如 `39701375` |
| `user_map` | `text` | 否 | JSON 映射表，将内功台 `username/idp_sub/email` 映射为 TAPD 真实姓名，如 `{"wujian":"武建明"}` |
| `disabled_users` | `text` | 否 | 已离职或禁用员工列表（JSON 数组或逗号分隔），命中即刻拒权 |
| `allow_name_fallback` | `boolean` | 否 | 默认 `false`，仅在确认姓名唯一对应时开启 |

## MCP 工具列表

| 工具名 | 只读 | 说明 |
|---|---|---|
| `whoami` | 是 | 返回当前员工对齐后的 `workspace_id`、`tapd_name`、`source`、`username`、`email`（绝不泄露凭据） |
| `list_bugs` | 是 | 查询缺陷列表，支持 `assigned_to_me`、`current_owner`、`status`、`severity`、`title`、`limit`（默认 20，最大 200）、`page`；自动清洗 `current_owner` 尾部分号 |
| `get_bug` | 是 | 并行/联合查询单条缺陷详情与评论，自动提取 HTML 中的 `/tfl/...` 图片路径到 `image_paths` |
| `list_stories` | 是 | 查询需求（Story）列表 |
| `list_iterations` | 是 | 查询迭代列表 |
| `add_bug_comment` | **否（写）** | 以 `application/x-www-form-urlencoded` 提交缺陷评论，`author` 自动填入当前员工 TAPD 真实姓名 |
| `update_bug_status` | **否（写）** | 以 `application/x-www-form-urlencoded` 更新缺陷状态及可选 `current_owner` / `comment` |

## 启动与测试

```bash
# 生产启动（shared 模式）
DSH_NEIGONG_URL=http://127.0.0.1:8080 EXTENSION_URL=http://127.0.0.1:9105 \
  go run . -mode=shared -listen=127.0.0.1:9105 -id=official/tapd

# 本机开发模式（跳过 JWKS 验签，严禁用于生产）
go run . -mode=shared -listen=127.0.0.1:9105 -insecure-dev

# 运行单元测试
go test -v ./...
```
