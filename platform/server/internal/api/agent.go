package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/mcp"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

// Agent 工具：Agent 终端里的模型通过 MCP 调 dsh-neigong，等价于这位员工在网页上操作。
//
// 工具按领域合并：一个工具加一个 action 枚举，既省提示词，也方便按权限整体过滤。
// 调用不重写业务逻辑——把入参拼成请求，直接交给路由表里的处理函数，
// 所以校验、审计、通知、额度与网页完全一致。

type effect string

const (
	effRead   effect = "read"
	effWrite  effect = "write"
	effDanger effect = "danger"
)

// agentParam 是一个入参。同名参数在同一个工具的不同 action 里必须同类型。
type agentParam struct {
	Name     string
	Type     string // string / integer / boolean / object / array
	Required bool
	Desc     string
	Enum     []string
	// path：取代路径里的 {Name}；query：放进查询串；body：放进 JSON 请求体；
	// local：只给 Shape 用，不转发。空表示 GET / DELETE 为 query，其余为 body。
	In string
	// 没传时用这个值（目前只给路径参数用，例如 id 默认 current）
	Default string
	// 转发时的字段名，默认同 Name
	As     string
	Items  string         // array 的元素类型，默认 string
	Schema map[string]any // 复杂类型直接给 JSON Schema，覆盖 Type / Enum / Items
}

type agentSpec struct {
	Tool   string
	Action string
	// 给模型看的一句话
	Summary string
	// 审批框里的英文短语（写 / 危险操作才用）
	En     string
	Effect effect
	Params []agentParam
	// 只有管理模式开启期间才可用（令牌带 admin 范围且没到期）
	Admin bool
	// 额外的可见条件（例如只有账号有管理权限的人才看得到「申请管理模式」）
	Show func(p *Principal) bool
	// 自己组装请求体（入参不是请求体的简单子集时用，例如把一组改动合并进完整设置）；返回值取代按参数拼出的 body
	Body func(ctx context.Context, s *Server, p *Principal, args map[string]any) (map[string]any, error)
	// 由 Agent 终端的接入应用在本机完成（要读本机文件）；服务端只声明，不执行
	Local bool
	// 危险操作必填：生成给人看的预览，说明将要发生什么
	Preview func(ctx context.Context, s *Server, p *Principal, args map[string]any) (string, error)
	// 裁剪响应，减少回给模型的字段；nil 时原样返回
	Shape func(p *Principal, args map[string]any, body []byte) any
}

func (sp *agentSpec) key() string { return sp.Tool + "." + sp.Action }

// agentExcluded 是永久不开放给 Agent 的路由，必须写清原因。
var agentExcluded = map[string]string{
	"GET /api/admin/org/collaboration":                    "组织管理页维护项目、汇报与代理",
	"POST /api/admin/org/projects":                        "组织管理页维护项目及其成员",
	"PUT /api/admin/org/projects/{id}":                    "组织管理页维护项目及其成员",
	"PUT /api/admin/org/users/{id}/reporting":             "组织管理页维护汇报关系",
	"POST /api/admin/org/review-delegations":              "组织管理页授予限期代理",
	"DELETE /api/admin/org/review-delegations/{id}":       "组织管理页收回限期代理",
	"POST /api/admin/org/departments/{id}/change-preview": "后台预览正式组织变动",
	"POST /api/admin/org/departments/{id}/change":         "后台确认部门交接和归档",
	"GET /api/admin/org/department-changes":               "后台部门交接记录",
	"GET /healthz":                                        "探活接口",
	"GET /demo/travel/summary":                            "示例差旅系统，模型经企业连接调用",
	"GET /demo/travel/claims":                             "示例差旅系统，模型经企业连接调用",
	"POST /demo/travel/claims":                            "示例差旅系统，模型经企业连接调用",
	"GET /demo/travel/monthly":                            "示例业务系统，模型经企业连接调用",
	"GET /demo/crm/summary":                               "示例业务系统，模型经企业连接调用",
	"GET /demo/crm/customers":                             "示例业务系统，模型经企业连接调用",
	"GET /demo/crm/customers/{id}":                        "示例业务系统，模型经企业连接调用",
	"GET /demo/crm/renewals":                              "示例业务系统，模型经企业连接调用",
	"POST /demo/crm/visits":                               "示例业务系统，模型经企业连接调用",
	"GET /demo/itsm/summary":                              "示例业务系统，模型经企业连接调用",
	"GET /demo/itsm/tickets":                              "示例业务系统，模型经企业连接调用",
	"POST /demo/itsm/tickets":                             "示例业务系统，模型经企业连接调用",
	"GET /demo/itsm/categories":                           "示例业务系统，模型经企业连接调用",
	"DELETE /api/admin/demo":                              "清除示例数据会删账号和内容，由超级管理员在网页上确认",
	"GET /api/admin/demo":                                 "管理员在网页上导入示例内容",
	"POST /api/admin/demo":                                "导入示例会建账号并把应用推给全员，由管理员在网页上操作，演示账号的密码不进模型上下文",
	"GET /api/admin/signing":                              "发布签名的密钥由管理员在网页上管理；Agent 只从目录里拿公钥验签",
	"POST /api/admin/signing/rotate":                      "换签名密钥是管理员的决定，不让模型代做",
	"POST /api/admin/signing/resign":                      "给版本补签是管理员的决定，不让模型代做",
	"DELETE /api/admin/signing/keys/{kid}":                "吊销签名密钥是管理员的决定，不让模型代做",
	"GET /api/auth/methods":                               "登录页用",
	"GET /api/auth/oidc/start":                            "企业统一登录由人在浏览器完成",
	"GET /api/auth/oidc/callback":                         "企业统一登录由人在浏览器完成",
	"GET /api/auth/handoff":                               "浏览器打开一次性登录链接用，链接只经接入应用交给浏览器",
	"POST /api/agent/web-link":                              "接入应用打开网页时自己调用；链接能直接登录网页，不进模型上下文",
	"POST /api/agent/feedback":                              "接入应用的 👍👎 按钮自己调用；员工自己打分，不让模型替人评价",
	"POST /api/agent/feedback-note":                         "接入应用用户菜单的「意见反馈」自己调用；员工自己的意见，不让模型代写",
	"GET /api/admin/feedback-notes":                       "管理端网页查看员工自由文本反馈；反馈内容不进模型上下文",
	"GET /api/admin/audit/assistant-sessions":             "AI 对话审计列表仅限审计员在管理后台网页只读查看，不进模型上下文",
	"GET /api/admin/audit/assistant-sessions/{id}":        "AI 对话审计详情回放仅限审计员在管理后台网页只读查看，不进模型上下文",
	"GET /api/admin/assistant/status":                     "管理后台 AI 助手状态仅限网页会话，禁止模型递归调用",
	"PUT /api/admin/assistant/config":                     "管理后台 AI 助手配置与受控 dsh server 绑定仅限管理员在网页修改",
	"POST /api/admin/assistant/dsh-test":                  "受控 dsh server 连通性检测由管理员在网页触发",
	"GET /api/admin/assistant/sessions":                   "管理员个人 AI 会话列表仅限网页会话本人访问",
	"POST /api/admin/assistant/sessions":                  "管理员个人 AI 会话仅限网页会话创建",
	"GET /api/admin/assistant/sessions/{id}":              "管理员个人 AI 会话历史仅限网页会话本人读取",
	"PATCH /api/admin/assistant/sessions/{id}":            "管理员个人 AI 会话重命名仅限网页会话本人操作",
	"DELETE /api/admin/assistant/sessions/{id}":           "管理员个人 AI 会话删除仅限网页会话本人操作",
	"POST /api/admin/assistant/sessions/{id}/messages":    "管理后台 AI 对话仅限网页会话本人发起，防止模型递归自调",
	"POST /api/admin/assistant/confirmations/{id}":        "写操作人工确认必须由管理员本人在网页点击按钮完成，严禁任何 Agent 自批",
	"GET /api/apps/{slug}/data":                           "应用数据给网页用；模型经 /mcp 的 app__rows / app__write",
	"GET /api/apps/{slug}/data/{table}":                   "应用数据给网页用；模型经 /mcp 的 app__rows",
	"POST /api/apps/{slug}/data/{table}":                  "应用数据给网页用；模型经 /mcp 的 app__write",
	"PATCH /api/apps/{slug}/data/{table}/{id}":            "应用数据给网页用；模型经 /mcp 的 app__write",
	"DELETE /api/apps/{slug}/data/{table}/{id}":           "应用数据给网页用；模型经 /mcp 的 app__write（删除要确认）",
	"GET /api/apps/{slug}/data/{table}/export":            "导出 CSV 是给人下载的文件",
	"GET /api/me/apps/{slug}/web":                         "网页版应用给浏览器用；Agent 终端的工作台走接入应用",
	"GET /api/hub/{id}/export":                            "导出的应用文件是给人下载的",
	"GET /api/admin/org/quota-models":                     "员工额度编辑器的模型选项",
	"PUT /api/hub/{id}/ownership":                         "移交归属与改维护人影响谁有权改这份资产，由 owner 和管理员在网页上确认",
	"POST /api/me/workbench-preview":                      "编辑器预览取数给网页用；模型直接调对应的连接或 app__ 工具",
	"POST /api/me/app-drafts":                             "网页编辑器的临时草稿；Agent 通过 ent_hub create 保存部门应用草稿",
	"GET /api/me/access-target":                           "申请页显示对象名称用；模型用 ent_connections.requests",
	"POST /api/me/access-requests/{id}":                   "审批会改别人的权限，由审批人在网页「我的工作台」里确认；连接申请另有 ent_connections_admin.resolve",
	"POST /api/me/apps/{slug}/source":                     "网页版应用取数；模型直接调对应的连接或 app__ 工具",
	"GET /api/admin/auth/oidc":                            "统一登录配置含 client secret 的设置，由管理员在网页上改",
	"PUT /api/admin/auth/oidc":                            "统一登录配置含 client secret，由管理员在网页上改",
	"POST /api/admin/auth/oidc/test":                      "统一登录配置由管理员在网页上试连",
	"GET /api/admin/auth/feishu/sync":                     "飞书最近一次组织同步状态只在网页上看",
	"GET /api/admin/auth/directory/matches":               "管理员在通讯录页面核对目录与本地组织",
	"POST /api/admin/auth/directory/matches":              "目录匹配会调整成员范围，由管理员在通讯录页面确认",
	"POST /api/admin/auth/feishu/sync":                    "组织同步会批量开通、改权和禁用账号，只能由管理员在网页执行",
	"GET /api/admin/auth/wecom":                           "企业微信通讯录同步配置与状态只在管理后台查看",
	"PUT /api/admin/auth/wecom":                           "企业微信通讯录同步配置包含 CorpSecret，只能由管理员在网页填写",
	"POST /api/admin/auth/wecom/test":                     "企业微信通讯录连通测试由管理员在网页触发",
	"POST /api/admin/auth/wecom/sync":                     "企业微信组织同步会批量对齐全员账号与离职状态，只能由管理员在网页执行",
	"POST /api/auth/feishu/card":                          "飞书卡片回调有自己的 action id、过期和权限校验，不走 Agent 工具",
	"GET /api/admin/auth/feishu/workspace-url":            "工作台入口由管理员在登录设置页生成和复制，不给 Agent 代配或代替人审批",
	"GET /api/admin/im/channels":                          "IM 渠道配置与长连接状态由管理员在「IM 渠道」页面查看与维护",
	"POST /api/admin/im/channels":                         "IM 渠道配置包含平台密钥（AppSecret / Secret），只能由管理员在网页填写",
	"PATCH /api/admin/im/channels/{id}":                   "IM 渠道配置包含平台密钥，只能由管理员在网页修改",
	"DELETE /api/admin/im/channels/{id}":                  "删除 IM 渠道会立即断开全员机器人长连接，由管理员在网页操作",
	"POST /api/admin/im/channels/{id}/test":               "IM 渠道连通测试由管理员在网页触发",
	"POST /api/admin/im/channels/{id}/reconnect":          "IM 渠道手动重连由管理员在网页触发",
	"GET /api/admin/im/bindings":                          "IM 外部身份绑定列表由管理员在网页核对",
	"POST /api/admin/im/bindings":                         "IM 外部身份绑定决定聊天身份归属，由管理员在网页操作",
	"POST /api/admin/im/bindings/align":                   "全员 IM 身份花名册批量对齐涉及全公司身份归属，只能由管理员在网页操作",
	"DELETE /api/admin/im/bindings/{id}":                  "解除 IM 身份绑定由管理员在网页操作",
	"GET /api/me/im/bind/{code}":                          "IM 自助绑定确认页由员工本人在浏览器打开",
	"POST /api/me/im/bind/{code}":                         "IM 自助绑定必须由员工本人在浏览器登录确认，Agent 不能代绑",
	"GET /api/admin/onboarding":                           "管理台首页引导进度体检由网页渲染展示",
	"GET /api/admin/report/monthly":                       "月度报告是给人看的可打印网页；同样的数据 Agent 用 ent_stats 读",
	"PUT /api/admin/report/params":                        "报告的估算参数由管理员在报告页上调",
	"POST /api/admin/login":                               "管理后台登录由人完成",
	"POST /api/auth/login":                                "登录由人完成",
	"POST /api/auth/authorize-login":                      "员工浏览器设备与高风险操作确认登录由人完成",
	"POST /api/auth/register":                             "注册由受邀的人在网页完成，凭据不进模型上下文",
	"POST /api/auth/demo-login":                           "演示站访客在登录页上点选身份",
	"POST /api/auth/trial-login":                          "体验站桌面端由用户输入体验码或群口令登录，不经过模型",
	"GET /demo/intro/{lang}":                              "演示站首页的介绍视频",
	"GET /demo/wechat-qr.png":                             "体验站微信二维码静态图片",
	"GET /demo/feishu-qr.png":                             "体验站飞书开源交流群二维码静态图片",
	"GET /api/demo/trial-codes":                           "体验站体验码运维查询，使用私密运维令牌鉴权，不开放给 Agent",
	"POST /api/demo/trial-codes":                          "体验站体验码签发，使用私密运维令牌鉴权，不开放给 Agent",
	"PATCH /api/demo/trial-codes/{code}":                  "体验站体验码调额与吊销，使用私密运维令牌鉴权，不开放给 Agent",
	"POST /api/auth/logout":                               "会话由网页管理",
	"POST /api/auth/password":                             "凭据只在网页上由本人操作",
	"POST /api/device/code":                               "设备登录协议入口",
	"POST /api/device/token":                              "设备登录协议入口",
	"GET /api/device/{user_code}":                         "授权必须由人在浏览器完成",
	"POST /api/device/{user_code}":                        "授权必须由人在浏览器完成，Agent 不能替自己授权",
	"POST /api/agent/logout":                                "接入应用的退出登录",
	"POST /api/agent/apps/{name}/subscription":              "员工在接入应用界面上亲手启用微应用，不让模型被提示注入诱导去改员工的配置",
	"DELETE /api/agent/apps/{name}/subscription":            "员工在接入应用界面上亲手停用微应用，不让模型被提示注入诱导去改员工的配置",
	"GET /api/me/menus":                                   "网页菜单",
	"GET /api/me/agent-clients":                           "下载页轮询 Desktop 接入状态",
	"GET /api/me/keys":                                    "旧版 key 由网页管理",
	"POST /api/me/keys":                                   "旧版 key 由网页管理，明文不进模型上下文",
	"DELETE /api/me/keys/{id}":                            "旧版 key 由网页管理",
	"POST /api/me/tokens":                                 "新令牌的明文不进模型上下文，在网页上生成",
	"GET /api/me/npm-tokens":                              "旧版 npm 令牌由网页管理",
	"POST /api/me/npm-tokens":                             "旧版 npm 令牌由网页管理，明文不进模型上下文",
	"DELETE /api/me/npm-tokens/{id}":                      "旧版 npm 令牌由网页管理",
	"GET /api/settings":                                   "网页读取站点设置",
	"GET /api/connect":                                    "网页上的接入指南",
	"POST /api/auth/refresh":                              "接入应用自己的协议入口；刷新令牌的明文不进模型上下文",
	"POST /api/auth/token":                                "第三方系统用客户端凭据换令牌的协议入口，凭据与令牌明文不进模型上下文",
	"POST /api/auth/introspect":                           "接入应用与网关自己的协议入口；Agent 查自己用 ent_me.whoami",
	"GET /api/admin/clients":                              "API 客户端由管理员在网页上管理",
	"POST /api/admin/clients":                             "客户端凭据只在创建时出现一次，明文不进模型上下文",
	"DELETE /api/admin/clients/{id}":                      "API 客户端由管理员在网页上管理",
	"POST /api/admin/clients/{id}/rotate":                 "新的客户端凭据只在这一次响应里出现，明文不进模型上下文",
	"GET /api/agent/whoami":                                 "接入应用自己的协议入口，Agent 用 ent_me.whoami",
	"GET /api/agent/catalog":                                "接入应用自己的协议入口",
	"GET /api/agent/brand/logo":                             "企业 logo 图片，不适合给模型",
	"GET /api/agent/skills/{name}":                          "接入应用自己的协议入口",
	"POST /api/agent/skills/{name}/subscription":            "员工在接入应用界面上亲手启用技能",
	"DELETE /api/agent/skills/{name}/subscription":          "员工在接入应用界面上亲手停用技能",
	"GET /api/agent/apps/{name}/session":                    "接入应用加载和检查专属会话",
	"GET /api/agent/experts/{name}":                         "接入应用绑定和检查专属会话",
	"GET /api/agent/connections":                            "接入应用读取员工自己的连接状态",
	"POST /api/agent/access-requests":                       "员工在应用任务中申请使用技能或连接器",
	"POST /api/agent/connection-requests":                   "员工在接入应用界面上亲手发起权限申请",
	"GET /api/agent/releases":                               "员工下载页读取版本",
	"GET /dl/{target}/{file}":                             "安装包二进制下载，不适合给模型",
	"GET /dl/connect/{file}":                              "接入应用 tarball 下载，不适合给模型",
	"/mcp":                                                "MCP 协议入口",
	"/npm/":                                               "npm 协议入口",
	"GET /index/dsh-index.json":                           "Agent 应用索引协议入口",
	"GET /setup.sh":                                       "安装脚本",
	"GET /setup.ps1":                                      "安装脚本",
	"GET /v1/models":                                      "模型网关协议入口",
	"POST /v1/chat/completions":                           "模型网关协议入口",
	"POST /api/me/packages":                               "网页上传；Agent 用 ent_plugins.upload（经 /api/agent/packages）",
	"POST /api/me/packages/check":                         "网页发布前预检；Agent 的 upload 会直接发布，暂不单独暴露检查工具",
	"GET /api/admin/features":                             "管理后台功能权限策略配置只在网页维护",
	"PUT /api/admin/features/{feature}/policy":            "功能权限全员策略只能由总部管理员在网页修改",
	"GET /api/admin/features/grants":                      "管理后台功能授权列表只在网页查看",
	"POST /api/admin/features/grants":                     "管理后台功能授权只由管理员在网页提交",
	"DELETE /api/admin/features/grants/{id}":              "管理后台收回功能授权由管理员在网页确认",
	"GET /api/admin/scoped-admins":                        "一级权限下放名单由总部管理员在网页维护",
	"POST /api/admin/scoped-admins":                       "下放团队权限由总部管理员在网页确认，严禁模型代理",
	"DELETE /api/admin/scoped-admins/{id}":                "收回团队权限下放由总部管理员在网页确认",
	"GET /api/admin/feature-requests":                     "功能权限申请列表由管理员查看",
	"POST /api/admin/feature-requests/{id}":               "功能权限审批必须由人在管理台手动确认，严禁模型自批",
	"GET /api/me/feature-requests":                        "员工查看自己的功能申请进度由客户端界面直接请求",
	"POST /api/me/feature-requests":                       "员工在客户端申请功能权限由用户主动发起",
	"DELETE /api/me/feature-requests/{id}":                "撤回功能权限申请由员工本人操作",
	"GET /api/me/notifications":                           "员工站内实时提醒列表由客户端浮层与工作台直接加载",
	"POST /api/me/notifications/read":                     "员工标记站内提醒已读由本人在客户端界面点击确认",
	"GET /api/scoped/my-scopes":                           "应用内团队权限管理台入口信息，仅供界面加载",
	"GET /api/scoped/members":                             "应用内团队成员功能权限列表，仅供团队管理界面展示",
	"POST /api/scoped/grants":                             "团队功能授权必须由受托人在界面点击确认，严禁模型代理",
	"DELETE /api/scoped/grants/{id}":                      "团队功能撤权必须由受托人在界面点击确认，严禁模型代理",
	"GET /api/scoped/requests":                            "团队待审批功能申请队列，仅供团队管理界面加载",
	"POST /api/scoped/requests/{id}":                      "团队功能申请审批必须由受托人本人在界面点击确认，严禁模型自批",

	"GET /api/me/welcome":            "网页登录后的落点判断",
	"PUT /api/me/welcome":            "网页「开始使用」页的「以后再说」",
	"POST /api/me/get-started":       "接入码用来把 Agent 终端的设备登录与网页对上，Agent 不能替自己发起授权",
	"GET /api/me/get-started/{code}": "网页「开始使用」页轮询接入进度",

	"GET /api/admin/upstream/export":  "离线包导出必须在网页上做",
	"POST /api/admin/upstream/import": "离线包导入必须在网页上做",

	// 按员工本人的身份调用（user_identity.go）：凭据和签名密钥都不经过模型
	"GET /.well-known/jwks.json":                            "ee_jwt 的验签公钥，给企业系统读",
	"PUT /api/me/connections/{id}/credential":               "员工自己的凭据只在网页上填，不经过模型",
	"DELETE /api/me/connections/{id}/credential":            "员工自己的凭据只在网页上管，不经过模型",
	"GET /api/admin/connections/{id}/credentials":           "谁填了凭据只在网页上看",
	"DELETE /api/admin/connections/{id}/credentials/{user}": "收回员工凭据只在网页上做",
	"GET /api/admin/ee-jwt":                                 "签名密钥只在网页上看",
	"POST /api/admin/ee-jwt/rotate":                         "轮换签名密钥只在网页上做",

	// 声明式扩展（extensions.go）：装之前要管理员看清楚会发往哪些地址、哪些是写操作，再由人确认
	"POST /api/admin/extensions/check":   "检查扩展包在网页上做；Agent 用 `dsh-neigong extension check --json`",
	"POST /api/admin/extensions/install": "装扩展要管理员在网页上看过安装计划再确认，不交给模型",

	// 多份命名共享凭据（shared_credentials.go）：密钥不进入模型上下文
	"GET /api/admin/connections/{id}/shared-credentials":           "命名共享凭据只在管理员页面查看，不把授权清单交给 Agent 批量枚举",
	"PUT /api/admin/connections/{id}/shared-credentials/{name}":    "共享凭据只能由管理员写入或替换，密钥不进入模型上下文",
	"DELETE /api/admin/connections/{id}/shared-credentials/{name}": "删除或收回命名共享凭据由管理员在网页上做",

	// 服务扩展、oauth、回调地址（service_ext.go、ext_oauth.go）
	"GET /api/admin/connections/{id}/extension":          "扩展的配置和回调地址只在管理页面看",
	"POST /api/admin/connections/{id}/extension/health":  "健康检查在管理页面点；后台每小时自动查一次",
	"POST /api/admin/connections/{id}/extension/options": "安装扩展时填配置用的选项，只在网页上用",
	"POST /api/me/connections/{id}/oauth/start":          "授权要员工本人在浏览器里跳去对方系统完成，不经过模型",
	"GET /api/oauth/callback":                            "OAuth 回调，浏览器跳转用",
	"/x/{token}/{rest...}":                               "第三方系统打给扩展的回调地址，不是给 Agent 用的",

	// 扩展字段和访问规则（fields.go）：用于访问控制的设置只在网页上改；Agent 改配置走 dsh-neigong config（配置令牌 + 变更请求）
	"GET /api/admin/fields":               "字段和规则在管理页面看；Agent 用 dsh-neigong config export",
	"POST /api/admin/fields":              "加字段在管理页面做，或用 dsh-neigong config 提交变更请求",
	"PATCH /api/admin/fields/{id}":        "改字段在管理页面做，或用 dsh-neigong config 提交变更请求",
	"DELETE /api/admin/fields/{id}":       "删字段在管理页面做",
	"POST /api/admin/access-rules":        "访问规则在管理页面改，或用 dsh-neigong config 提交变更请求",
	"PUT /api/admin/access-rules/{id}":    "访问规则在管理页面改，或用 dsh-neigong config 提交变更请求",
	"DELETE /api/admin/access-rules/{id}": "访问规则在管理页面改",
	"GET /api/fields/{object}/{oid}":      "字段值在用户页面上看",
	"GET /api/admin/field-sync":           "组织同步带的字段映射在管理页面看",
	"PUT /api/admin/field-sync":           "组织同步带的字段映射决定用户的访问控制属性，只在网页上改",
	"PUT /api/fields/{object}/{oid}":      "用于访问控制的字段值不交给模型改",
	"POST /api/admin/access/explain":      "用 dsh-neigong config explain（配置令牌）",
	"POST /api/admin/access/simulate":     "用 dsh-neigong config simulate（配置令牌）",

	// 管理约束和配置即代码（admin_policy.go、config_code.go）：Agent 只能用配置令牌导出、试算、提交，批准永远是人
	"GET /api/admin/policy":                        "管理约束在管理页面看",
	"PUT /api/admin/policy":                        "关掉超级管理员这类管理约束只在网页上改",
	"POST /api/admin/policy/preset":                "预设只在网页上选",
	"GET /api/admin/config":                        "用 dsh-neigong config export（配置令牌）",
	"POST /api/admin/config/plan":                  "用 dsh-neigong config plan（配置令牌）",
	"POST /api/admin/config/test":                  "用 dsh-neigong config test（配置令牌）",
	"POST /api/admin/config/changes":               "用 dsh-neigong config apply（配置令牌）提交变更请求",
	"GET /api/admin/config/changes":                "用 dsh-neigong config status（配置令牌）",
	"POST /api/admin/config/changes/{id}":          "批准配置变更必须由人在网页上做",
	"POST /api/admin/config/changes/{id}/rollback": "回滚在管理页面上点",

	// 端侧扩展（local_ext.go）：给本机 SDK 用的，不是给模型的工具
	"POST /api/local/confirm": "端侧扩展 SDK 写操作前自己调；确认由员工在网页上点",
	"POST /api/local/audit":   "端侧扩展 SDK 回报调用摘要，不是给模型用的",

	// 写操作的服务端确认（write_confirm.go）：确认就是为了让人看一眼，不能让 Agent 替人点
	"GET /api/me/confirmations":       "待确认的写操作只在网页上看",
	"GET /api/me/confirmations/{id}":  "待确认的写操作只在网页上看",
	"POST /api/me/confirmations/{id}": "同意或拒绝写操作必须由员工本人在网页上点，不能由 Agent 代劳",
	"GET /api/admin/write-confirm":    "服务端确认的开关只在管理页面看",
	"PUT /api/admin/write-confirm":    "关掉服务端确认是安全设置，只能由管理员在网页上改",

	// 平台级跨系统外部账号映射、多源身份绑定、转岗收权与 SCIM 2.0 推流接口（安全边界接口，不开放给端侧模型直接修改）
	"GET /api/admin/connections/{id}/identities":          "连接外部账号映射表在管理台查看与维护",
	"PUT /api/admin/connections/{id}/identities/{user}":   "绑定员工与外部系统账号涉及越权边界，只能由管理员操作",
	"POST /api/admin/connections/{id}/identities/bulk":    "批量导入外部账号映射涉及大范围身份绑定，只能由管理员操作",
	"DELETE /api/admin/connections/{id}/identities/{user}": "解绑外部账号映射由管理员在网页操作",
	"GET /api/admin/users/{id}/identities":                "多外部身份源绑定在管理台查看",
	"POST /api/admin/users/{id}/identities":               "为账号绑定额外外部身份源涉及登录鉴权边界，只能由管理员操作",
	"DELETE /api/admin/users/{id}/identities/{identId}":   "解除外部身份源绑定只能由管理员操作",
	"GET /api/admin/users/{id}/transfer-audit":            "转岗权限残留核查在管理台查看",
	"POST /api/admin/users/{id}/transfer-cleanup":         "一键收回转岗遗留权限与凭据由管理员在网页确认执行",
	"GET /scim/v2/ServiceProviderConfig":                  "标准 SCIM 2.0 服务端能力声明，供企业 HR/IDaaS 调用",
	"GET /scim/v2/Users":                                  "标准 SCIM 2.0 用户同步接口，供企业 HR/IDaaS 调用",
	"POST /scim/v2/Users":                                 "标准 SCIM 2.0 入职推流接口，供企业 HR/IDaaS 调用",
	"GET /scim/v2/Users/{id}":                             "标准 SCIM 2.0 用户详情接口，供企业 HR/IDaaS 调用",
	"PUT /scim/v2/Users/{id}":                             "标准 SCIM 2.0 用户全量更新接口，供企业 HR/IDaaS 调用",
	"PATCH /scim/v2/Users/{id}":                           "标准 SCIM 2.0 调岗与离职停用接口，供企业 HR/IDaaS 调用",
	"DELETE /scim/v2/Users/{id}":                          "标准 SCIM 2.0 离职停用接口，供企业 HR/IDaaS 调用",
	"GET /scim/v2/Groups":                                 "标准 SCIM 2.0 部门目录接口，供企业 HR/IDaaS 调用",

	// 外部市场可选绑定与模板/技能引入（market_binding.go）：含企业绑定令牌与外部网络策略，只在管理后台操作
	"GET /api/admin/market-binding":                  "外部市场绑定配置与令牌状态在管理后台查看",
	"PUT /api/admin/market-binding":                  "绑定或解绑外部市场与企业令牌只能由管理员在网页修改",
	"POST /api/admin/market-binding/test":            "外部市场连通性测试在管理后台发起",
	"GET /api/admin/market-binding/catalog":          "外部市场统一目录在管理后台浏览",
	"POST /api/admin/market-binding/import-template": "从绑定市场导入微应用模板由管理员在管理后台操作",
	"POST /api/admin/market-binding/import-skill":    "从绑定市场导入技能由管理员在管理后台操作",
}

// agentPending 是还没开放、等后续阶段的路由（管理侧工具）。
// 开放一条就把它从这里删掉、在 agentSpecs 里加上；测试会卡住漏掉的。
var agentPending = map[string]string{}

func init() {
	for _, p := range []string{
		"GET /api/admin/users", "POST /api/admin/users", "PATCH /api/admin/users/{id}", "PUT /api/admin/users/{id}/roles", "PATCH /api/admin/users/{id}/quota",
		"GET /api/admin/permissions", "POST /api/admin/permissions", "DELETE /api/admin/permissions/{code}",
		"GET /api/admin/roles", "POST /api/admin/roles", "PATCH /api/admin/roles/{id}", "DELETE /api/admin/roles/{id}",
		"GET /api/admin/providers", "POST /api/admin/providers", "PATCH /api/admin/providers/{id}", "DELETE /api/admin/providers/{id}", "POST /api/admin/providers/{id}/check",
		"GET /api/admin/models", "POST /api/admin/models", "PATCH /api/admin/models/{id}", "DELETE /api/admin/models/{id}",
		"GET /api/admin/keys", "POST /api/admin/keys", "DELETE /api/admin/keys/{id}",
		"GET /api/admin/tokens", "POST /api/admin/tokens", "POST /api/admin/tokens/revoke",
		"PUT /api/admin/settings",
		"GET /api/admin/auth/ldap", "PUT /api/admin/auth/ldap", "POST /api/admin/auth/ldap/test", "POST /api/admin/auth/ldap/sync",
		"PATCH /api/hub/{id}", "DELETE /api/hub/{id}",
		"GET /api/admin/hub/review", "POST /api/admin/hub/review", "POST /api/admin/hub/scope-review", "PUT /api/admin/plugin-policies/{name...}",
		"POST /api/admin/connections/test", "POST /api/admin/connections/{id}/sync", "PATCH /api/admin/connections/{id}/tools/{name}",
		"GET /api/admin/connect", "POST /api/admin/connect/publish", "PUT /api/admin/brand/logo",
		"GET /api/admin/agent-releases", "POST /api/admin/agent-releases/check", "POST /api/admin/agent-releases/import", "PUT /api/admin/agent-releases/push", "GET /api/admin/agent-releases/clients", "POST /api/admin/agent-releases/{id}/mirror", "POST /api/admin/agent-releases/{id}/recommend", "DELETE /api/admin/agent-releases/{id}",
		"GET /api/admin/stats", "GET /api/admin/audit",
		"GET /api/admin/packages", "GET /api/admin/packages/{name...}", "PATCH /api/admin/packages/{name...}",
		"GET /api/admin/review", "POST /api/admin/review", "GET /api/admin/tarball",
		"GET /api/admin/registry", "POST /api/admin/registry/check", "GET /api/admin/npm-tokens", "DELETE /api/admin/npm-tokens/{id}",
		"GET /api/admin/upstream/feed", "POST /api/admin/upstream/sync", "GET /api/admin/upstream/jobs", "GET /api/admin/upstream/jobs/{id}", "POST /api/admin/upstream/check-updates",
		"GET /api/admin/invites", "POST /api/admin/invites", "DELETE /api/admin/invites/{id}",
	} {
		agentPending[p] = "管理侧工具，阶段 C 开放"
	}
}

// ---- 请求上下文：这次操作经由 Agent ----

type agentCtxKey struct{}

type agentInfo struct {
	Principal *Principal
	Tool      string
	Via       string
	SessionID int64
	ConfirmID string
}

func withAgent(ctx context.Context, p *Principal, tool string) context.Context {
	return context.WithValue(ctx, agentCtxKey{}, &agentInfo{Principal: p, Tool: tool})
}

func withAdminAssistant(ctx context.Context, p *Principal, tool string, sessionID int64, confirmID string) context.Context {
	return context.WithValue(ctx, agentCtxKey{}, &agentInfo{
		Principal: p,
		Tool:      tool,
		Via:       "admin_ai",
		SessionID: sessionID,
		ConfirmID: confirmID,
	})
}

func agentFrom(ctx context.Context) (*agentInfo, bool) {
	i, ok := ctx.Value(agentCtxKey{}).(*agentInfo)
	return i, ok
}

// agentOn 判断这个主体能不能用 Agent：令牌带 agent 范围，且系统设置没关总开关。
func (s *Server) agentOn(ctx context.Context, p *Principal) bool {
	if p == nil || !p.Scopes.Has(rbac.ScopeAgent) {
		return false
	}
	set, err := s.appSettings(ctx)
	return err == nil && set.Connect.AgentEnabled
}

// requireAgent 认证接入应用的请求（令牌带 agent 范围），用于应用在本机代员工完成的操作，例如上传应用包。
func (s *Server) requireAgent(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			writeErr(w, http.StatusUnauthorized, "请先登录")
			return
		}
		p, err := s.resolveBearer(r.Context(), token, clientIP(r), r.Header.Get("X-Ent-Client"), r.Header.Get("X-Ent-Host"))
		if err != nil {
			if be, ok := err.(bearerError); ok {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "登录已失效，请重新登录", "code": string(be)})
			} else {
				s.internalErr(w, r, err)
			}
			return
		}
		if !s.agentOn(r.Context(), p) {
			writeErr(w, http.StatusForbidden, "Agent 功能未开启，或这个令牌没有 agent 范围")
			return
		}
		s.recordTokenUse(r, p)
		ctx := withAgent(withUser(r.Context(), p.User, p.Access), p, "ent_plugins.upload")
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// ---- 工具目录 ----

type agentAction struct {
	spec  *agentSpec
	route *route
}

type agentTool struct {
	name    string
	doc     string
	actions []*agentAction
}

// agentToolDocs 是每个工具的总述，也决定工具的出现顺序。
var agentToolDocs = []struct{ name, doc string }{
	{"ent_me", "我的账号、额度与用量。"},
	{"ent_tokens", "我的接入令牌。新令牌的明文不经过这里，请到网页「我的令牌」生成。"},
	{"ent_hub", "能力中心：技能、提示词、微应用与企业连接。分享给同事用 create；写好的内容会进入审核。"},
	{"ent_plugins", "应用：浏览应用市场、我发布的应用、上传本地应用包、申请引入社区应用。"},
	{"ent_connections", "企业连接：我能用哪些内部系统及其工具，没权限时提交使用申请。"},
	{"ent_connect", "对接外部系统（需「管理企业连接」权限）：拿到开发人员跑通的成功样例后，组装配置、replay 验证、创建连接、同步工具。create 前必须 replay 通过。"},
	{"ent_records", "我的使用记录：模型调用与企业连接调用。"},
	{"ent_doctor", "服务端接入诊断。本机检查用 ent_local_doctor（接入应用提供）。"},
	{"ent_users", "【管理模式】用户与机器人账号：查询、新建（LDAP 账号或机器人；本地员工建议用 ent_invites 生成邀请码）、停用、设角色、设额度。"},
	{"ent_org", "【管理模式】组织与部门：查看部门成员/负责人/所属应用、新建或重命名部门、查看与调整员工部门任职。查完整部门树请用 ent_hub.directory。"},
	{"ent_invites", "【管理模式】员工入职邀请码：查询、生成（可预设部门与角色，员工自助设密码，避免明文密码经过模型）、作废。"},
	{"ent_roles", "【管理模式】角色与权限点：查看、新建、改权限、删除。"},
	{"ent_models", "【管理模式】模型接入：上游供应商（接入新供应商要 API key，请在网页上做）与对外模型的查看、启停、检测、上架、删除。"},
	{"ent_admin_tokens", "【管理模式】全员令牌：查看、吊销。下发新令牌明文不经过这里，请在网页「令牌管理」做。"},
	{"ent_review", "【管理模式】审核：技能 / 提示词 / 微应用与应用的待审队列、通过或驳回。"},
	{"ent_hub_admin", "【管理模式】能力中心与应用商城管理：查看应用商城目录、部门应用上下架/恢复、查上架记录、预览受众、改能力范围/下发方式/上下架、删除、设插件策略。企业连接的调用日志在 ent_hub 的 detail 里。"},
	{"ent_connections_admin", "【管理模式】企业连接：试连、同步工具、开关工具与按角色授权。"},
	{"ent_registry", "【管理模式】npm 源与上游：源状态、应用库、同步上游、检查更新、任务进度。"},
	{"ent_settings", "【管理模式】系统设置、品牌（企业名称与网页 logo）、Agent 接入应用发布、LDAP 配置（绑定密码不经过这里）。"},
	{"ent_audit", "【管理模式】审计日志查询。"},
	{"ent_stats", "【管理模式】运营统计：用量、活跃、安装。"},
}

func buildAgentTools(routes []route) []*agentTool {
	byTool := map[string]*agentTool{}
	var out []*agentTool
	for _, d := range agentToolDocs {
		t := &agentTool{name: d.name, doc: d.doc}
		byTool[d.name] = t
		out = append(out, t)
	}
	for i := range routes {
		sp := routes[i].agent
		if sp == nil {
			continue
		}
		t := byTool[sp.Tool]
		if t == nil {
			panic("agentSpec 的工具没有登记在 agentToolDocs：" + sp.Tool)
		}
		t.actions = append(t.actions, &agentAction{spec: sp, route: &routes[i]})
	}
	return out
}

// usable 判断主体能否执行这个动作：令牌范围与账号权限求交之后，满足路由要求的任一权限点。
func (a *agentAction) usable(p *Principal) bool {
	if a.spec.Admin && !p.AdminLive {
		return false
	}
	if a.spec.Show != nil && !a.spec.Show(p) {
		return false
	}
	if len(a.route.perms) == 0 {
		return true
	}
	return p.Access.Has(a.route.perms...)
}

func (t *agentTool) visible(p *Principal) []*agentAction {
	var out []*agentAction
	for _, a := range t.actions {
		if a.usable(p) {
			out = append(out, a)
		}
	}
	return out
}

func paramSchema(pr agentParam) map[string]any {
	if pr.Schema != nil {
		return pr.Schema
	}
	m := map[string]any{"type": pr.Type}
	if pr.Desc != "" {
		m["description"] = pr.Desc
	}
	if len(pr.Enum) > 0 {
		m["enum"] = pr.Enum
	}
	if pr.Type == "array" {
		item := pr.Items
		if item == "" {
			item = "string"
		}
		m["items"] = map[string]any{"type": item}
	}
	return m
}

// toolDef 生成 tools/list 里的一项；没有可用 action 时返回 nil。
func (t *agentTool) toolDef(p *Principal) map[string]any {
	acts := t.visible(p)
	if len(acts) == 0 {
		return nil
	}
	var desc strings.Builder
	desc.WriteString(t.doc)
	desc.WriteString("\n用 action 选择操作：")
	names := make([]string, 0, len(acts))
	props := map[string]any{}
	meta := map[string]any{}
	readOnly, danger := true, false
	for _, a := range acts {
		sp := a.spec
		names = append(names, sp.Action)
		var req, opt []string
		for _, pr := range sp.Params {
			if _, ok := props[pr.Name]; !ok {
				props[pr.Name] = paramSchema(pr)
			}
			if pr.Required {
				req = append(req, pr.Name)
			} else {
				opt = append(opt, pr.Name)
			}
		}
		fmt.Fprintf(&desc, "\n- %s：%s", sp.Action, sp.Summary)
		if len(req) > 0 {
			desc.WriteString("；必填 " + strings.Join(req, ","))
		}
		if len(opt) > 0 {
			desc.WriteString("；可选 " + strings.Join(opt, ","))
		}
		if sp.Effect != effRead {
			readOnly = false
			meta[sp.Action] = map[string]string{"e": string(sp.Effect), "zh": sp.Summary, "en": sp.En}
		}
		if sp.Effect == effDanger {
			danger = true
		}
	}
	if danger {
		props["confirm"] = map[string]any{"type": "string", "description": "危险操作的确认码。先不带它调用得到预览，把预览原样告诉用户并得到同意后，带上返回的 confirm 再调用一次"}
		desc.WriteString("\n危险操作（标注为 danger）要两步：先调用拿到 preview，原样展示给用户并得到同意，再带 confirm 调用。")
	}
	props["action"] = map[string]any{"type": "string", "enum": names}
	def := map[string]any{
		"name":        t.name,
		"description": desc.String(),
		"inputSchema": map[string]any{"type": "object", "properties": props, "required": []string{"action"}},
		"annotations": map[string]any{"readOnlyHint": readOnly},
	}
	if len(meta) > 0 {
		def["_meta"] = map[string]any{"ent": map[string]any{"actions": meta}}
	}
	return def
}

// agentToolList 是这个主体在 tools/list 里能看到的 ent_* 工具。Agent 关闭或令牌没有 agent 范围时为空。
func (s *Server) agentToolList(ctx context.Context, p *Principal) []map[string]any {
	if !s.agentOn(ctx, p) {
		return nil
	}
	var out []map[string]any
	for _, t := range s.agentTools {
		if def := t.toolDef(p); def != nil {
			out = append(out, def)
		}
	}
	return out
}

func (s *Server) findAgentTool(name string) *agentTool {
	for _, t := range s.agentTools {
		if t.name == name {
			return t
		}
	}
	return nil
}

// ---- 调用 ----

const (
	agentConfirmTTL = 5 * time.Minute
	// 回给模型的文本上限，超出截断，避免一次响应撑爆上下文
	agentMaxText = 24000
)

func agentError(msg string) json.RawMessage { return mcp.TextResult(msg, true) }

// argsHash 是入参（去掉 confirm）规范化后的哈希；encoding/json 对 map 按键排序，所以结果稳定。
func argsHash(tool string, args map[string]any) string {
	clean := make(map[string]any, len(args))
	for k, v := range args {
		if k != "confirm" {
			clean[k] = v
		}
	}
	b, _ := json.Marshal(clean)
	sum := sha256.Sum256(append([]byte(tool+"\n"), b...))
	return hex.EncodeToString(sum[:])
}

// agentCall 执行一次 ent_* 工具调用，返回 MCP 工具结果。
func (s *Server) agentCall(r *http.Request, p *Principal, name string, raw json.RawMessage) json.RawMessage {
	ctx := r.Context()
	if !s.agentOn(ctx, p) {
		return agentError("Agent 功能未开启，或当前登录没有 agent 范围。可以在 PC 客户端工作台重新登录。")
	}
	tool := s.findAgentTool(name)
	if tool == nil {
		return agentError("没有这个工具：" + name)
	}
	args := map[string]any{}
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &args); err != nil {
			return agentError("参数必须是 JSON 对象")
		}
	}
	visible := tool.visible(p)
	if len(visible) == 0 {
		return agentError("你的账号没有权限使用 " + name)
	}
	action, _ := args["action"].(string)
	var act *agentAction
	for _, a := range tool.actions {
		if a.spec.Action == action {
			act = a
		}
	}
	if act == nil {
		names := make([]string, 0, len(visible))
		for _, a := range visible {
			names = append(names, a.spec.Action)
		}
		return agentError(fmt.Sprintf("action 必须是 %s 之一", strings.Join(names, " / ")))
	}
	if !act.usable(p) {
		return agentError(fmt.Sprintf("你的账号没有权限执行 %s.%s", name, action))
	}
	sp := act.spec
	if msg := checkArgs(sp, args); msg != "" {
		return agentError(fmt.Sprintf("%s.%s 的参数不对：%s", name, action, msg))
	}
	if sp.Local {
		return agentError(fmt.Sprintf("%s.%s 要读本机文件，由 Agent 终端的 dsh-neigong 接入应用在本机完成；当前客户端没有处理它，请把接入应用升级到最新版本。", name, action))
	}

	if sp.Effect == effDanger {
		hash := argsHash(name, args)
		confirm, _ := args["confirm"].(string)
		if confirm == "" {
			preview, err := sp.Preview(ctx, s, p, args)
			if err != nil {
				return agentError(err.Error())
			}
			nonce := secret.Token()
			if err := s.store.CreateAgentConfirm(ctx, p.User.ID, p.TokenID, name, action, hash, secret.Hash(nonce), agentConfirmTTL); err != nil {
				s.log.Error("写入确认码失败", "err", err)
				return agentError("服务器内部错误")
			}
			return jsonText(map[string]any{
				"confirm_required": true,
				"confirm":          nonce,
				"preview":          preview,
				"expires_in":       int(agentConfirmTTL.Seconds()),
				"next":             "把 preview 原样告诉用户，得到同意后，用相同参数再调用一次并带上 confirm。",
			}, false)
		}
		ok, err := s.store.ConsumeAgentConfirm(ctx, p.User.ID, p.TokenID, name, action, hash, secret.Hash(confirm))
		if err != nil {
			s.log.Error("校验确认码失败", "err", err)
			return agentError("服务器内部错误")
		}
		if !ok {
			return agentError("确认码无效、已经用过、已过期，或与这次的参数不一致。请不带 confirm 重新调用，拿到新的预览。")
		}
	}
	return s.agentForward(r, p, act, args)
}

func jsonText(v any, isErr bool) json.RawMessage {
	b, _ := json.Marshal(v)
	return mcp.TextResult(string(b), isErr)
}

// checkArgs 校验入参：必填、类型、枚举，并拒绝未声明的参数（模型多半是拼错了名字，早点告诉它）。
func checkArgs(sp *agentSpec, args map[string]any) string {
	known := map[string]*agentParam{}
	for i := range sp.Params {
		known[sp.Params[i].Name] = &sp.Params[i]
	}
	for k := range args {
		if k == "action" {
			continue
		}
		if k == "confirm" && sp.Effect == effDanger {
			continue
		}
		if known[k] == nil {
			names := make([]string, 0, len(known))
			for n := range known {
				names = append(names, n)
			}
			sort.Strings(names)
			return fmt.Sprintf("没有参数 %q，可用参数：%s", k, strings.Join(names, ", "))
		}
	}
	for _, pr := range sp.Params {
		v, present := args[pr.Name]
		if !present || v == nil {
			if pr.Required {
				return "缺少必填参数 " + pr.Name
			}
			continue
		}
		if msg := checkType(pr, v); msg != "" {
			return msg
		}
	}
	return ""
}

func checkType(pr agentParam, v any) string {
	typ := pr.Type
	if pr.Schema != nil {
		typ, _ = pr.Schema["type"].(string)
	}
	switch typ {
	case "string":
		s, ok := v.(string)
		if !ok {
			return pr.Name + " 必须是字符串"
		}
		if pr.Required && strings.TrimSpace(s) == "" {
			return pr.Name + " 不能为空"
		}
		if len(pr.Enum) > 0 && !slices.Contains(pr.Enum, s) {
			return fmt.Sprintf("%s 必须是 %s 之一", pr.Name, strings.Join(pr.Enum, " / "))
		}
	case "integer":
		f, ok := v.(float64)
		if !ok || f != float64(int64(f)) {
			return pr.Name + " 必须是整数"
		}
	case "boolean":
		if _, ok := v.(bool); !ok {
			return pr.Name + " 必须是布尔值"
		}
	case "object":
		if _, ok := v.(map[string]any); !ok {
			return pr.Name + " 必须是对象"
		}
	case "array":
		if _, ok := v.([]any); !ok {
			return pr.Name + " 必须是数组"
		}
	}
	return ""
}

// recorder 收集处理函数的响应。
type recorder struct {
	header http.Header
	status int
	body   []byte
}

func (r *recorder) Header() http.Header { return r.header }
func (r *recorder) WriteHeader(code int) {
	if r.status == 0 {
		r.status = code
	}
}
func (r *recorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	r.body = append(r.body, b...)
	return len(b), nil
}

// agentForward 把入参拼成请求，交给路由表里的处理函数。
func (s *Server) agentForward(orig *http.Request, p *Principal, act *agentAction, args map[string]any) json.RawMessage {
	sp, rt := act.spec, act.route
	method, path, _ := strings.Cut(rt.pattern, " ")
	pathValues := map[string]string{}
	query := url.Values{}
	body := map[string]any{}
	for _, pr := range sp.Params {
		v, ok := args[pr.Name]
		if (!ok || v == nil) && pr.Default != "" {
			v, ok = pr.Default, true
		}
		if !ok || v == nil {
			continue
		}
		in := pr.In
		if in == "" {
			if method == http.MethodGet || method == http.MethodDelete {
				in = "query"
			} else {
				in = "body"
			}
		}
		field := pr.As
		if field == "" {
			field = pr.Name
		}
		switch in {
		case "path":
			pathValues[field] = fmt.Sprint(v)
		case "query":
			query.Set(field, fmt.Sprint(v))
		case "body":
			body[field] = v
		}
	}
	if sp.Body != nil {
		b, err := sp.Body(orig.Context(), s, p, args)
		if err != nil {
			return agentError(err.Error())
		}
		body = b
	}
	for k, v := range pathValues {
		path = strings.NewReplacer("{"+k+"...}", url.PathEscape(v), "{"+k+"}", url.PathEscape(v)).Replace(path)
	}
	target := path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	rd := strings.NewReader("")
	if method != http.MethodGet && method != http.MethodDelete {
		b, _ := json.Marshal(body)
		rd = strings.NewReader(string(b))
	}
	ctx := withUser(orig.Context(), p.User, p.Access)
	if prev, ok := agentFrom(orig.Context()); ok && prev.Via != "" {
		ctx = withAdminAssistant(ctx, p, sp.key(), prev.SessionID, prev.ConfirmID)
	} else {
		ctx = withAgent(ctx, p, sp.key())
	}
	req, err := http.NewRequestWithContext(ctx, method, target, rd)
	if err != nil {
		return agentError("内部错误：" + err.Error())
	}
	req.RemoteAddr = orig.RemoteAddr
	// 内部转发仍是一次 HTTP 请求：保留 Host/TLS 与代理头，
	// 否则 publicBase 会生成 "http://" 这种没有 host 的绝对链接。
	req.Host = orig.Host
	req.TLS = orig.TLS
	for _, h := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
		if v := orig.Header.Values(h); len(v) > 0 {
			req.Header[h] = v
		}
	}
	if rd.Len() > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range pathValues {
		req.SetPathValue(k, v)
	}
	rec := &recorder{header: http.Header{}}
	rt.inner(s).ServeHTTP(rec, req)
	if rec.status == 0 {
		rec.status = http.StatusOK
	}
	switch {
	case rec.status >= 500:
		return agentError("服务器内部错误，请稍后再试")
	case rec.status >= 400:
		return agentError(errorText(rec.body, rec.status))
	}
	if len(rec.body) == 0 {
		return mcp.TextResult("已完成", false)
	}
	var out any = json.RawMessage(rec.body)
	if sp.Shape != nil {
		out = sp.Shape(p, args, rec.body)
	}
	b, _ := json.Marshal(out)
	text := string(b)
	if r := []rune(text); len(r) > agentMaxText {
		text = string(r[:agentMaxText]) + "…（内容过长已截断，请缩小范围或加筛选条件）"
	}
	return mcp.TextResult(text, false)
}

// errorText 取处理函数写的错误提示（网页上也是这句中文）。
func errorText(body []byte, status int) string {
	var e struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &e) == nil && e.Error != "" {
		return e.Error
	}
	if t := strings.TrimSpace(string(body)); t != "" {
		if r := []rune(t); len(r) > 300 {
			t = string(r[:300])
		}
		return t
	}
	return fmt.Sprintf("请求失败（%d）", status)
}
