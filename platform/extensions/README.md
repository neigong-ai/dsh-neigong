# 扩展

dsh-neigong 的扩展把企业自己的系统接进来（设计见 [docs/plugins.md](../docs/plugins.md)）。SDK、示例、规格和技能都在这个目录下，和服务端一起改、一起测。

| 目录 | 内容 |
|---|---|
| [examples/demo-declarative](./examples/demo-declarative) | 声明式扩展的示例：清单 + OpenAPI 文档，不写代码。复制它就能开始 |
| [examples/demo-extension](./examples/demo-extension) | 服务扩展的示例（Go）：用假数据把所有能力做一遍（工具、动态选项、validate、回调、错误码、扩展字段） |
| [sdk-go](./sdk-go) | 服务扩展的 Go SDK：MCP 服务端、验 ee_jwt、约定接口、清单自动生成 |
| [sdk-local](./sdk-local) | 端侧扩展的 TypeScript SDK：本机 MCP 服务、写操作确认、审计回报、webSignIn |
| [official/ee-jwt-adapter](./official/ee-jwt-adapter) | 企业系统一侧验 ee_jwt 的适配层样例 |
| [official/redmine-adapter](./official/redmine-adapter) | 开源老系统 Redmine 服务扩展适配器（三级身份对齐切人 `X-Redmine-Switch-User` + 员工个人 API Key 双模式） |
| [official/tapd-adapter](./official/tapd-adapter) | 腾讯 TAPD 官方服务扩展适配器（`ee_jwt` → 中文真实姓名身份映射、线上缺陷只读检索防超长压缩、写评论强制二次确认） |
| [official/odoo-erp-adapter](./official/odoo-erp-adapter) | 官方原版 Odoo 17 ERP 财务与费控服务扩展适配器（JSON-RPC 实时在职核验、部门锁权、85% 预算红线与差旅报销实写） |
| [official/data-app](./official/data-app) | 智能问数与制度速查原生微应用插件（`@dsh-neigong/data-app`），通过受控 MCP 接入独立部署的 `NeiGong-Data` |
| [official/legacy-http-proxy](./official/legacy-http-proxy) | 通用老系统 OpenAPI 透明鉴权代理（验 `ee_jwt` → 身份对齐与在职校验 → 洗头注入老系统切换头） |
| [official/legacy-local](./official/legacy-local) | 端侧老系统模板：员工登录一次，带着他的 cookie 取数和提交 |
| [official/legacy-probe](./official/legacy-probe) | 老系统勘测工作台（`@dsh-neigong/legacy-probe`）：面向研发/实施角色的按需 REA 定制插件，提供本地 HAR 脱敏、安全工具族隔离、输入框胶囊与 4 大对接向导 |
| [official/claude-code](./official/claude-code) | Claude Code 适配器：一条命令写好 `.mcp.json` 和技能 |
| [schemas](./schemas) | 机器能读的规格：清单的 JSON Schema |
| [skills/ent-extension-dev](./skills/ent-extension-dev/SKILL.md) | 给 Agent 的技能：写扩展（声明式、服务、端侧） |
| [skills/ent-legacy-probe](./skills/ent-legacy-probe/SKILL.md) | 给 Agent 的技能：无文档老系统黑盒勘测（脱敏 HAR / CDP / C/S 客户端）并衔接生成扩展 |
| [skills/ent-access-config](./skills/ent-access-config/SKILL.md) | 给 Agent 的技能：配字段、访问规则和管理约束 |

写完用 `dsh-neigong extension check <目录>` 检查，`--json` 给程序和 Agent 看。规格用 `dsh-neigong schema list` / `dsh-neigong schema get <名字>` 查，离线可用。

检查通过后，在管理后台「企业连接 → 安装扩展」里选扩展的 zip 包（或同时选中清单和接口文档），看过安装计划（请求会发往哪些地址、用谁的身份、哪些是写操作、要设置的参数）再装成企业连接。装过的同一个扩展（按 `id`）再装就是升级。

服务扩展装的时候填服务地址（dsh-neigong 去取 `/.well-known/dsh-extension.json`），装之前用 `dsh-neigong extension test --run "go run ." <目录>` 按协议逐项测。端侧扩展是员工本机上的 npm 包，经企业 npm 源下发。协议见 [docs/extension-protocol.md](../docs/extension-protocol.md)。

> **单二进制免额外部署**：3 个核心企业系统官方 Go 适配器（`tapd-adapter`、`odoo-erp-adapter`、`redmine-adapter`）均已内嵌至 `dsh-neigong` 单二进制的 `/builtin-adapters/{tapd|tapd-personal|odoo-erp|redmine|redmine-personal}` 端点，可在管理后台「企业连接 → 官方内置企业系统连接器」一键配置接入（仍走完整 RS256 `ee_jwt` 验签与行级权限隔离）；跨网段/DMZ 隔离部署时也可直接运行 `dsh-neigong adapter <tapd|odoo-erp|redmine>` 或通过 `make adapters` 编译独立二进制。

改 `skills/` 下的技能时，同步改 [../server/internal/extension/skills/](../server/internal/extension/skills) 下的副本（Agent 里作为系统技能下发，测试会核对两边一致）。
