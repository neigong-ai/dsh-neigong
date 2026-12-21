package api

import (
	"net/http"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
)

// authKind 是一条路由的认证方式。
type authKind int

const (
	// authNone：公开接口，或自带认证（令牌、npm 协议、网关）。
	authNone authKind = iota
	// authUser：管理后台网页会话。
	authUser
	// authMe：/api/auth/me（允许管理后台会话或普通员工短期授权会话）。
	authMe
	// authEmployeeAction：员工浏览器个人授权动作（/confirm/:id、/credentials/:id、/api/oauth/callback）。
	authEmployeeAction
	// authEmployeeSelf：员工个人只读接口（允许网页管理台会话、emp. 短期会话，或员工自己的 Bearer 令牌）。
	authEmployeeSelf
	// authDeviceApproval：设备授权（允许管理后台会话、emp. 授权会话或客户端一次性 device. 会话）。
	authDeviceApproval
	authReleaseReader
	// authConnectReader：接入插件版本查询（允许网页管理台会话，或已登录员工的设备/接入 Bearer 令牌）。
	authConnectReader
	// authAgent：Agent 终端的接入应用带 agent 范围的令牌，等价于代这位员工操作。
	authAgent
	// authConfig：网页会话，或带 config 范围的令牌（命令行 dsh-neigong config …、Agent 改权限配置时用）
	authConfig
	// authScopedAdmin：应用内一级管理下放台（仅网页完整会话或 DSH 桌面端交互签发的接入令牌，禁止 API Client 令牌）
	authScopedAdmin
)

// route 是路由表的一行。网页接口与 Agent 工具同源：处理函数只有一份，
// 校验、审计、通知、额度等副作用在两边完全一致。
type route struct {
	pattern string
	h       http.HandlerFunc
	auth    authKind
	// 任一即可；空表示只需登录
	perms []string
	// 对应的 Agent 工具；nil 时必须出现在 agentExcluded 或 agentPending 里（有测试卡住）
	agent *agentSpec
}

// handler 是注册到 mux 的完整处理链（含认证）。
func (r route) handler(s *Server) http.Handler {
	switch r.auth {
	case authReleaseReader:
		return s.requireReleaseReader(r.inner(s))
	case authConnectReader:
		return s.requireConnectReader(r.inner(s))
	case authDeviceApproval:
		return s.requireSessionScope(r.inner(s), sessionDeviceApproval)
	case authEmployeeAction:
		return s.requireSessionScope(r.inner(s), sessionEmployeeAction)
	case authEmployeeSelf:
		return s.requireEmployeeSelf(r.inner(s))
	case authMe:
		return s.requireSessionScope(r.inner(s), sessionMe)
	case authUser:
		return s.requireUser(r.inner(s))
	case authAgent:
		return s.requireAgent(r.inner(s))
	case authConfig:
		return s.requireConfig(r.inner(s))
	case authScopedAdmin:
		return s.requireScopedAdmin(r.inner(s))
	}
	return r.inner(s)
}

// inner 是认证之后的处理链：权限点校验加处理函数（以及管理后台变更接口零遗漏审计兜底）。Agent 工具调用直接走这里。
func (r route) inner(s *Server) http.Handler {
	if s.opts.DemoSite != nil && demoSiteBlocked[r.pattern] {
		return http.HandlerFunc(demoSiteRefuse)
	}
	var h http.Handler = r.h
	h = s.withAdminAuditGuarantee(r.pattern, h)
	if len(r.perms) > 0 {
		return s.requirePerm(r.perms...)(h)
	}
	return h
}

// routes 是全部 HTTP 路由。前端静态资源与 404 兜底不在表里，见 Handler。
func (s *Server) routes() []route {
	pub := func(pattern string, h http.HandlerFunc) route { return route{pattern: pattern, h: h} }
	// 登录即可；每个接口按权限点校验，菜单只是前端的展示配置
	usr := func(pattern string, h http.HandlerFunc) route { return route{pattern: pattern, h: h, auth: authUser} }
	prm := func(pattern string, h http.HandlerFunc, codes ...string) route {
		return route{pattern: pattern, h: h, auth: authUser, perms: codes}
	}
	cfg := func(pattern string, h http.HandlerFunc, codes ...string) route {
		return route{pattern: pattern, h: h, auth: authConfig, perms: codes}
	}
	agt := func(pattern string, h http.HandlerFunc, codes ...string) route {
		return route{pattern: pattern, h: h, auth: authAgent, perms: codes}
	}

	rs := []route{
		pub("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, 200, map[string]string{"status": "ok", "version": s.opts.Version})
		}),

		// 示例内容里的演示差旅系统，只认示例连接带的密钥
		pub("GET /demo/travel/summary", s.handleDemoSummary),
		pub("GET /demo/travel/claims", s.handleDemoClaims),
		pub("POST /demo/travel/claims", s.handleDemoCreateClaim),
		pub("GET /demo/travel/monthly", s.handleDemoMonthly),
		pub("GET /demo/crm/summary", s.handleDemoCRMSummary),
		pub("GET /demo/crm/customers", s.handleDemoCRMCustomers),
		pub("GET /demo/crm/customers/{id}", s.handleDemoCRMCustomer),
		pub("GET /demo/crm/renewals", s.handleDemoCRMRenewals),
		pub("POST /demo/crm/visits", s.handleDemoCRMVisit),
		pub("GET /demo/itsm/summary", s.handleDemoTicketSummary),
		pub("GET /demo/itsm/tickets", s.handleDemoTickets),
		pub("POST /demo/itsm/tickets", s.handleDemoCreateTicket),
		pub("GET /demo/itsm/categories", s.handleDemoTicketCategories),

		pub("GET /api/auth/methods", s.handleAuthMethods),
		pub("GET /api/auth/oidc/start", s.handleOIDCStart),
		pub("GET /api/auth/oidc/callback", s.handleOIDCCallback),
		pub("POST /api/auth/feishu/card", s.handleFeishuCard),
		pub("GET /api/auth/handoff", s.handleAuthHandoff),
		pub("POST /api/admin/login", s.handleLogin),
		pub("POST /api/auth/login", s.handleLogin),
		pub("POST /api/auth/authorize-login", s.handleAuthorizeLogin),
		pub("POST /api/auth/register", s.handleRegister),
		pub("POST /api/auth/demo-login", s.handleDemoLogin),
		pub("POST /api/auth/trial-login", s.handleTrialLogin),
		pub("GET /demo/wechat-qr.png", s.handleDemoWechatQR),
		pub("GET /demo/feishu-qr.png", s.handleDemoFeishuQR),
		pub("GET /api/demo/trial-codes", s.handleListDemoTrialCodes),
		pub("POST /api/demo/trial-codes", s.handleCreateDemoTrialCodes),
		pub("PATCH /api/demo/trial-codes/{code}", s.handleUpdateDemoTrialCode),
		pub("GET /demo/intro/{lang}", s.handleDemoVideo),
		pub("POST /api/auth/logout", s.handleLogout),
		{pattern: "GET /api/auth/me", h: s.handleMe, auth: authMe},
		{pattern: "POST /api/auth/password", h: s.handleChangePassword, auth: authDeviceApproval},
		pub("POST /api/device/code", s.handleDeviceCode),
		pub("POST /api/device/token", s.handleDeviceToken),
		{pattern: "GET /api/device/{user_code}", h: s.handleDeviceInfo, auth: authDeviceApproval},
		{pattern: "POST /api/device/{user_code}", h: s.handleDeviceApprove, auth: authDeviceApproval},
		pub("POST /api/agent/logout", s.handleAgentLogout),
		// 令牌生命周期：刷新（接入应用自己调）、凭据交换（第三方系统调）、自省
		pub("POST /api/auth/refresh", s.handleRefreshToken),
		pub("POST /api/auth/token", s.handleClientToken),
		pub("POST /api/auth/introspect", s.handleIntrospect),
		usr("GET /api/me/menus", s.handleMyMenus),

		// 员工：额度、查看并自助创建 / 吊销自己的 key
		prm("GET /api/me/keys", s.handleMyKeys, rbac.KeysSelf),
		prm("POST /api/me/keys", s.handleCreateMyKey, rbac.KeysSelf),
		prm("DELETE /api/me/keys/{id}", s.handleRevokeMyKey, rbac.KeysSelf),
		prm("GET /api/me/tokens", s.handleMyTokens, rbac.KeysSelf, rbac.RegistryUse),
		prm("POST /api/me/tokens", s.handleCreateMyToken, rbac.KeysSelf, rbac.RegistryUse),
		prm("DELETE /api/me/tokens/{id}", s.handleRevokeMyToken, rbac.KeysSelf, rbac.RegistryUse),
		usr("POST /api/me/tokens/{id}/elevate", s.handleElevate),
		usr("DELETE /api/me/tokens/{id}/elevate", s.handleEndElevate),
		usr("GET /api/me/admin-link", s.handleAdminLink),
		{pattern: "GET /api/me/usage", h: s.handleMyUsage, auth: authEmployeeSelf, perms: []string{rbac.PortalView}},
		{pattern: "GET /api/me/calls/model", h: s.handleMyModelCalls, auth: authEmployeeSelf, perms: []string{rbac.LLMUse}},
		{pattern: "GET /api/me/calls/connection", h: s.handleMyConnectionCalls, auth: authEmployeeSelf, perms: []string{rbac.PortalView}},
		{pattern: "GET /api/me/connections", h: s.handleMyConnections, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "PUT /api/me/connections/{id}/credential", h: s.handleSetMyCredential, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "DELETE /api/me/connections/{id}/credential", h: s.handleDeleteMyCredential, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "POST /api/me/connections/{id}/oauth/start", h: s.handleOAuthStart, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "GET /api/me/confirmations", h: s.handleMyConfirmations, auth: authEmployeeAction},
		{pattern: "GET /api/me/confirmations/{id}", h: s.handleGetConfirmation, auth: authEmployeeAction},
		{pattern: "POST /api/me/confirmations/{id}", h: s.handleDecideConfirmation, auth: authEmployeeAction},
		prm("GET /api/admin/write-confirm", s.handleGetWriteConfirm, rbac.SettingsManage),
		prm("PUT /api/admin/write-confirm", s.handlePutWriteConfirm, rbac.SettingsManage),
		{pattern: "GET /api/oauth/callback", h: s.handleOAuthCallback, auth: authEmployeeAction},
		prm("POST /api/me/connection-requests", s.handleCreateConnectionRequest, rbac.PortalView),
		{pattern: "GET /api/me/access-target", h: s.handleAccessTarget, auth: authEmployeeSelf, perms: []string{rbac.PortalView}},
		{pattern: "GET /api/me/access-requests", h: s.handleMyAccessRequests, auth: authEmployeeSelf, perms: []string{rbac.PortalView}},
		{pattern: "POST /api/me/access-requests", h: s.handleCreateAccessRequest, auth: authEmployeeSelf, perms: []string{rbac.PortalView}},
		prm("POST /api/me/access-requests/{id}", s.handleResolveAccessRequest, rbac.PortalView),
		prm("GET /api/me/doctor", s.handleMyDoctor, rbac.PortalView),
		prm("GET /api/me/agent-clients", s.handleMyAgentClients, rbac.PortalView),
		usr("GET /api/me/welcome", s.handleWelcome),
		usr("PUT /api/me/welcome", s.handlePutWelcome),
		usr("POST /api/me/get-started", s.handleCreateSetupCode),
		usr("GET /api/me/get-started/{code}", s.handleSetupCodeStatus),

		// 用户（分配额度、分发 key、分配角色的页面也需要列出用户）
		prm("GET /api/admin/demo", s.handleDemoStatus, rbac.SettingsManage),
		prm("POST /api/admin/demo", s.handleDemoImport, rbac.SettingsManage),
		prm("DELETE /api/admin/demo", s.handleDemoClear, rbac.SettingsManage),
		prm("GET /api/admin/invites", s.handleListInvites, rbac.UsersManage),
		prm("POST /api/admin/invites", s.handleCreateInvite, rbac.UsersManage),
		prm("DELETE /api/admin/invites/{id}", s.handleRevokeInvite, rbac.UsersManage),
		prm("GET /api/admin/org/collaboration", s.handleCollaboration, rbac.UsersManage, rbac.RolesManage),
		prm("POST /api/admin/org/projects", s.handleSaveProject, rbac.RolesManage),
		prm("PUT /api/admin/org/projects/{id}", s.handleSaveProject, rbac.RolesManage),
		prm("PUT /api/admin/org/users/{id}/reporting", s.handleSetReporting, rbac.UsersManage),
		prm("POST /api/admin/org/review-delegations", s.handleCreateDelegation, rbac.RolesManage),
		prm("DELETE /api/admin/org/review-delegations/{id}", s.handleDeleteDelegation, rbac.RolesManage),
		usr("GET /api/org/directory", s.handleOrgDirectory),
		prm("POST /api/admin/org/departments", s.handleOrgCreateDepartment, rbac.UsersManage),
		prm("GET /api/admin/org/departments/{id}", s.handleDepartmentOverview, rbac.UsersView, rbac.UsersManage, rbac.RolesManage),
		prm("GET /api/admin/org/quota-models", s.handleQuotaModelNames, rbac.QuotasManage, rbac.UsersView, rbac.UsersManage, rbac.RolesManage),
		prm("PATCH /api/admin/org/departments/{id}", s.handleOrgUpdateDepartment, rbac.UsersManage),
		prm("POST /api/admin/org/departments/{id}/change-preview", s.handleDepartmentChangePreview, rbac.UsersManage),
		prm("POST /api/admin/org/departments/{id}/change", s.handleDepartmentChange, rbac.UsersManage),
		prm("GET /api/admin/org/department-changes", s.handleDepartmentChangeHistory, rbac.UsersManage),
		prm("GET /api/admin/org/users/{id}/appointments", s.handleOrgUserAppointments, rbac.UsersView, rbac.UsersManage, rbac.RolesManage),
		prm("PUT /api/admin/org/users/{id}/appointments", s.handleOrgSetAppointments, rbac.UsersManage, rbac.RolesManage),
		prm("GET /api/admin/users", s.handleListUsers, rbac.UsersView, rbac.UsersManage, rbac.QuotasManage, rbac.KeysManage, rbac.RolesManage),
		prm("POST /api/admin/users", s.handleCreateUser, rbac.UsersManage),
		prm("PATCH /api/admin/users/{id}", s.handleUpdateUser, rbac.UsersManage),
		prm("PUT /api/admin/users/{id}/roles", s.handleSetUserRoles, rbac.RolesManage),
		prm("PATCH /api/admin/users/{id}/quota", s.handleUpdateUserQuota, rbac.QuotasManage),
		// 一人多外部身份源绑定 & 转岗遗留权限复核与一键收权（identity_federation.go）
		prm("GET /api/admin/users/{id}/identities", s.handleListUserIdentities, rbac.UsersView, rbac.UsersManage),
		prm("POST /api/admin/users/{id}/identities", s.handleAddUserIdentity, rbac.UsersManage),
		prm("DELETE /api/admin/users/{id}/identities/{identId}", s.handleDeleteUserIdentity, rbac.UsersManage),
		prm("GET /api/admin/users/{id}/transfer-audit", s.handleUserTransferAudit, rbac.UsersView, rbac.UsersManage, rbac.RolesManage),
		prm("POST /api/admin/users/{id}/transfer-cleanup", s.handleUserTransferCleanup, rbac.UsersManage, rbac.PluginsManage, rbac.ConnectionsManage),

		// 标准 SCIM 2.0 企业 HR / IDaaS 入转调离推流接口（自带 Bearer + users.manage 鉴权）
		pub("GET /scim/v2/ServiceProviderConfig", s.handleSCIMConfig),
		pub("GET /scim/v2/Users", s.handleSCIMListUsers),
		pub("POST /scim/v2/Users", s.handleSCIMCreateUser),
		pub("GET /scim/v2/Users/{id}", s.handleSCIMGetUser),
		pub("PUT /scim/v2/Users/{id}", s.handleSCIMReplaceUser),
		pub("PATCH /scim/v2/Users/{id}", s.handleSCIMPatchUser),
		pub("DELETE /scim/v2/Users/{id}", s.handleSCIMDeleteUser),
		pub("GET /scim/v2/Groups", s.handleSCIMListGroups),

		// 角色与权限点
		prm("GET /api/admin/permissions", s.handleListPermissions, rbac.RolesManage),
		prm("POST /api/admin/permissions", s.handleCreatePermission, rbac.RolesManage),
		prm("DELETE /api/admin/permissions/{code}", s.handleDeletePermission, rbac.RolesManage),
		prm("GET /api/admin/roles", s.handleListRoles, rbac.RolesManage, rbac.UsersManage),
		prm("POST /api/admin/roles", s.handleCreateRole, rbac.RolesManage),
		prm("PATCH /api/admin/roles/{id}", s.handleUpdateRole, rbac.RolesManage),
		prm("DELETE /api/admin/roles/{id}", s.handleDeleteRole, rbac.RolesManage),
		// 可控功能权限策略、多维度授权与一级管理下放
		prm("GET /api/admin/features", s.handleAdminListFeatures, rbac.RolesManage),
		prm("PUT /api/admin/features/{feature}/policy", s.handleAdminUpdateFeaturePolicy, rbac.RolesManage),
		prm("GET /api/admin/features/grants", s.handleAdminListFeatureGrants, rbac.RolesManage),
		prm("POST /api/admin/features/grants", s.handleAdminCreateFeatureGrant, rbac.RolesManage),
		prm("DELETE /api/admin/features/grants/{id}", s.handleAdminRevokeFeatureGrant, rbac.RolesManage),
		prm("GET /api/admin/scoped-admins", s.handleAdminListScopedAdmins, rbac.RolesManage),
		prm("POST /api/admin/scoped-admins", s.handleAdminCreateScopedAdmin, rbac.RolesManage),
		prm("DELETE /api/admin/scoped-admins/{id}", s.handleAdminRevokeScopedAdmin, rbac.RolesManage),
		prm("GET /api/admin/feature-requests", s.handleAdminListFeatureRequests, rbac.RolesManage),
		prm("POST /api/admin/feature-requests/{id}", s.handleAdminDecideFeatureRequest, rbac.RolesManage),
		// 员工功能权限自助申请、站内提醒与应用内团队下放管理台
		{pattern: "GET /api/me/notifications", h: s.handleMyNotifications, auth: authEmployeeSelf},
		{pattern: "POST /api/me/notifications/read", h: s.handleMarkMyNotificationsRead, auth: authEmployeeSelf},
		{pattern: "GET /api/me/feature-requests", h: s.handleMyFeatureRequests, auth: authEmployeeSelf},
		{pattern: "POST /api/me/feature-requests", h: s.handleCreateMyFeatureRequest, auth: authEmployeeSelf},
		{pattern: "DELETE /api/me/feature-requests/{id}", h: s.handleCancelMyFeatureRequest, auth: authEmployeeSelf},
		{pattern: "GET /api/scoped/my-scopes", h: s.handleScopedMyScopes, auth: authScopedAdmin},
		{pattern: "GET /api/scoped/members", h: s.handleScopedMembers, auth: authScopedAdmin},
		{pattern: "POST /api/scoped/grants", h: s.handleScopedCreateGrant, auth: authScopedAdmin},
		{pattern: "DELETE /api/scoped/grants/{id}", h: s.handleScopedRevokeGrant, auth: authScopedAdmin},
		{pattern: "GET /api/scoped/requests", h: s.handleScopedListRequests, auth: authScopedAdmin},
		{pattern: "POST /api/scoped/requests/{id}", h: s.handleScopedDecideRequest, auth: authScopedAdmin},

		// 模型接入与 key
		prm("GET /api/admin/providers", s.handleListProviders, rbac.ProvidersManage),
		prm("POST /api/admin/providers", s.handleCreateProvider, rbac.ProvidersManage),
		prm("PUT /api/admin/models/default", s.handleSetDefaultModel, rbac.ProvidersManage),
		prm("PATCH /api/admin/providers/{id}", s.handleUpdateProvider, rbac.ProvidersManage),
		prm("DELETE /api/admin/providers/{id}", s.handleDeleteProvider, rbac.ProvidersManage),
		prm("POST /api/admin/providers/{id}/check", s.handleCheckProvider, rbac.ProvidersManage),
		prm("GET /api/admin/models", s.handleListModels, rbac.ProvidersManage),
		prm("POST /api/admin/models", s.handleCreateModels, rbac.ProvidersManage),
		prm("PATCH /api/admin/models/{id}", s.handleUpdateModel, rbac.ProvidersManage),
		prm("DELETE /api/admin/models/{id}", s.handleDeleteModel, rbac.ProvidersManage),
		prm("GET /api/admin/keys", s.handleListKeys, rbac.KeysManage),
		prm("POST /api/admin/keys", s.handleIssueKey, rbac.KeysManage),
		prm("DELETE /api/admin/keys/{id}", s.handleRevokeKey, rbac.KeysManage),
		usr("GET /api/admin/tokens", s.handleAdminTokens),
		usr("POST /api/admin/tokens", s.handleIssueToken),
		usr("POST /api/admin/tokens/revoke", s.handleRevokeTokens),
		// API 客户端：企业系统、CI 用凭据换令牌
		prm("GET /api/admin/clients", s.handleListClients, rbac.KeysManage),
		prm("POST /api/admin/clients", s.handleCreateClient, rbac.KeysManage),
		prm("DELETE /api/admin/clients/{id}", s.handleRevokeClient, rbac.KeysManage),
		prm("POST /api/admin/clients/{id}/rotate", s.handleRotateClient, rbac.KeysManage),

		// 系统设置：登录即可读（前端要用组织名、作用域、评分开关），按段落校验写权限
		usr("GET /api/settings", s.handleGetSettings),
		prm("PUT /api/admin/settings", s.handlePutSettings, rbac.SettingsManage, rbac.RegistryManage, rbac.UpstreamManage, rbac.DistributionManage),

		// LDAP / AD 登录：配置里有服务账号，单独存、单独授权
		prm("GET /api/admin/auth/ldap", s.handleGetLDAP, rbac.SettingsManage),
		prm("PUT /api/admin/auth/ldap", s.handlePutLDAP, rbac.SettingsManage),
		prm("POST /api/admin/auth/ldap/test", s.handleTestLDAP, rbac.SettingsManage),
		prm("POST /api/admin/auth/ldap/sync", s.handleSyncLDAP, rbac.SettingsManage),
		prm("GET /api/admin/auth/directory/matches", s.handleDirectoryMatches, rbac.SettingsManage),
		prm("POST /api/admin/auth/directory/matches", s.handleDirectoryMatch, rbac.SettingsManage),
		prm("GET /api/admin/report/monthly", s.handleMonthlyReport, rbac.DashboardView),
		prm("PUT /api/admin/report/params", s.handlePutReportParams, rbac.DashboardView),
		prm("GET /api/admin/auth/oidc", s.handleGetOIDC, rbac.SettingsManage),
		prm("PUT /api/admin/auth/oidc", s.handlePutOIDC, rbac.SettingsManage),
		prm("POST /api/admin/auth/oidc/test", s.handleTestOIDC, rbac.SettingsManage),
		prm("GET /api/admin/auth/feishu/sync", s.handleFeishuSyncStatus, rbac.SettingsManage),
		prm("POST /api/admin/auth/feishu/sync", s.handleSyncFeishu, rbac.SettingsManage),
		prm("GET /api/admin/auth/feishu/workspace-url", s.handleFeishuWorkspaceURL, rbac.SettingsManage),
		prm("GET /api/admin/auth/wecom", s.handleGetWeComDirectory, rbac.SettingsManage),
		prm("PUT /api/admin/auth/wecom", s.handlePutWeComDirectory, rbac.SettingsManage),
		prm("POST /api/admin/auth/wecom/test", s.handleTestWeComDirectory, rbac.SettingsManage),
		prm("POST /api/admin/auth/wecom/sync", s.handleSyncWeComDirectory, rbac.SettingsManage),

		// 国内主流 IM 开箱即用长连接渠道（飞书 / 钉钉 Stream / 企业微信智能机器人）与员工自绑定
		prm("GET /api/admin/im/channels", s.handleListIMChannels, rbac.SettingsManage),
		prm("POST /api/admin/im/channels", s.handleCreateIMChannel, rbac.SettingsManage),
		prm("PATCH /api/admin/im/channels/{id}", s.handleUpdateIMChannel, rbac.SettingsManage),
		prm("DELETE /api/admin/im/channels/{id}", s.handleDeleteIMChannel, rbac.SettingsManage),
		prm("POST /api/admin/im/channels/{id}/test", s.handleTestIMChannel, rbac.SettingsManage),
		prm("POST /api/admin/im/channels/{id}/reconnect", s.handleReconnectIMChannel, rbac.SettingsManage),
		prm("GET /api/admin/im/bindings", s.handleListIMBindings, rbac.SettingsManage),
		prm("POST /api/admin/im/bindings", s.handleCreateIMBinding, rbac.SettingsManage),
		prm("POST /api/admin/im/bindings/align", s.handleAlignIMBindings, rbac.SettingsManage),
		prm("DELETE /api/admin/im/bindings/{id}", s.handleDeleteIMBinding, rbac.SettingsManage),
		{pattern: "GET /api/me/im/bind/{code}", h: s.handleGetIMBindCode, auth: authDeviceApproval},
		{pattern: "POST /api/me/im/bind/{code}", h: s.handleConfirmIMBindCode, auth: authDeviceApproval},

		// 能力中心：技能、提示词、微应用、企业连接，应用的可用范围与下发方式
		prm("GET /api/hub", s.handleHub, rbac.PortalView),
		prm("POST /api/hub/validate", s.handleHubValidate, rbac.RegistryPublish, rbac.ConnectionsManage, rbac.CreativeUse),
		prm("POST /api/hub", s.handleHubCreate, rbac.RegistryPublish, rbac.ConnectionsManage, rbac.CreativeUse),
		prm("GET /api/hub/{id}", s.handleHubDetail, rbac.PortalView),
		prm("PATCH /api/hub/{id}", s.handleHubPatch, rbac.PortalView),
		prm("PUT /api/hub/{id}/ownership", s.handleHubOwnership, rbac.PortalView),
		prm("DELETE /api/hub/{id}", s.handleHubDelete, rbac.PluginsManage, rbac.ConnectionsManage),
		prm("POST /api/hub/{id}/versions", s.handleHubNewVersion, rbac.RegistryPublish, rbac.CreativeUse, rbac.PluginsManage, rbac.ConnectionsManage),
		prm("DELETE /api/hub/{id}/versions/{version}", s.handleHubDiscardDraft, rbac.RegistryPublish, rbac.CreativeUse, rbac.PluginsManage, rbac.ConnectionsManage),
		prm("GET /api/hub/{id}/export", s.handleAppFileExport, rbac.PortalView),
		prm("POST /api/hub/import/check", s.handleAppImportCheck, rbac.RegistryPublish, rbac.PluginsManage),
		prm("POST /api/hub/import", s.handleAppImport, rbac.RegistryPublish, rbac.PluginsManage),
		prm("POST /api/hub/{id}/submit", s.handleDepartmentAppSubmit, rbac.RegistryPublish),
		usr("GET /api/org/app-reviews", s.handleDepartmentAppQueue),
		usr("POST /api/org/app-reviews/{id}", s.handleDepartmentAppReview),
		usr("GET /api/admin/app-market", s.handleAppMarket),
		usr("POST /api/org/app-reviews/{id}/preview", s.handleDepartmentAudiencePreview),
		usr("POST /api/org/app-reviews/{id}/availability", s.handleDepartmentAvailability),
		usr("GET /api/org/app-reviews/{id}/history", s.handleDepartmentAppHistory),
		prm("POST /api/me/workbench-preview", s.handleWorkbenchPreview, rbac.PortalView),
		prm("POST /api/me/app-drafts", s.handleAppDraft, rbac.RegistryPublish, rbac.CreativeUse),
		prm("POST /api/hub/{id}/subscription", s.handleHubSubscribe, rbac.PortalView),
		prm("DELETE /api/hub/{id}/subscription", s.handleHubSubscribe, rbac.PortalView),
		prm("GET /api/admin/hub/review", s.handleHubReviewQueue, rbac.PluginsManage),
		prm("POST /api/admin/hub/review", s.handleHubReview, rbac.PluginsManage),
		prm("POST /api/admin/hub/scope-review", s.handleHubScopeReview, rbac.PluginsManage),
		prm("PUT /api/admin/plugin-policies/{name...}", s.handlePutPluginPolicy, rbac.PluginsManage),
		prm("GET /api/admin/connections/{id}/shared-credentials", s.handleListSharedCredentials, rbac.ConnectionsManage),
		prm("PUT /api/admin/connections/{id}/shared-credentials/{name}", s.handlePutSharedCredential, rbac.ConnectionsManage),
		prm("DELETE /api/admin/connections/{id}/shared-credentials/{name}", s.handleDeleteSharedCredential, rbac.ConnectionsManage),
		prm("POST /api/admin/connections/test", s.handleConnTest, rbac.ConnectionsManage),
		// 开发者或创造模式经 Agent 对接外部系统（ent_connect 工具的路由，角色权限=ConnectionsManage 或 CreativeUse）
		prm("POST /api/me/connections/replay", s.handleConnectReplay, rbac.ConnectionsManage, rbac.CreativeUse),
		prm("POST /api/me/connections", s.handleConnectCreate, rbac.ConnectionsManage, rbac.CreativeUse),
		prm("POST /api/me/connections/{id}/sync", s.handleConnectSync, rbac.ConnectionsManage, rbac.CreativeUse),
		prm("POST /api/admin/extensions/check", s.handleExtCheck, rbac.ConnectionsManage),
		prm("POST /api/admin/extensions/install", s.handleExtInstall, rbac.ConnectionsManage),
		prm("GET /api/admin/fields", s.handleListFields, rbac.FieldsManage, rbac.UsersView),
		prm("POST /api/admin/fields", s.handleCreateField, rbac.FieldsManage),
		prm("PATCH /api/admin/fields/{id}", s.handlePatchField, rbac.FieldsManage),
		prm("DELETE /api/admin/fields/{id}", s.handleDeleteField, rbac.FieldsManage),
		prm("POST /api/admin/access-rules", s.handleCreateRule, rbac.FieldsManage),
		prm("PUT /api/admin/access-rules/{id}", s.handleUpdateRule, rbac.FieldsManage),
		prm("DELETE /api/admin/access-rules/{id}", s.handleDeleteRule, rbac.FieldsManage),
		prm("GET /api/admin/field-sync", s.handleGetFieldSync, rbac.FieldsManage),
		prm("PUT /api/admin/field-sync", s.handlePutFieldSync, rbac.FieldsManage),
		prm("GET /api/fields/{object}/{oid}", s.handleObjectFields, rbac.PortalView),
		prm("PUT /api/fields/{object}/{oid}", s.handleSetObjectFields, rbac.PortalView),
		prm("GET /api/admin/policy", s.handleGetPolicy, rbac.RolesManage),
		prm("PUT /api/admin/policy", s.handlePutPolicy, rbac.RolesManage),
		prm("POST /api/admin/policy/preset", s.handleApplyPreset, rbac.RolesManage),
		cfg("GET /api/admin/config", s.handleConfigExport, rbac.FieldsManage, rbac.RolesManage),
		cfg("POST /api/admin/config/plan", s.handleConfigPlan, rbac.FieldsManage, rbac.RolesManage),
		cfg("POST /api/admin/config/test", s.handleConfigTest, rbac.FieldsManage, rbac.RolesManage),
		cfg("POST /api/admin/config/changes", s.handleConfigSubmit, rbac.FieldsManage, rbac.RolesManage),
		cfg("GET /api/admin/config/changes", s.handleConfigChanges, rbac.FieldsManage, rbac.RolesManage),
		prm("POST /api/admin/config/changes/{id}", s.handleConfigDecide, rbac.FieldsManage, rbac.RolesManage),
		prm("POST /api/admin/config/changes/{id}/rollback", s.handleConfigRollback, rbac.FieldsManage, rbac.RolesManage),
		cfg("POST /api/admin/access/explain", s.handleExplain, rbac.FieldsManage, rbac.RolesManage),
		cfg("POST /api/admin/access/simulate", s.handleSimulate, rbac.FieldsManage, rbac.RolesManage),
		prm("GET /api/admin/connections/{id}/extension", s.handleExtInfo, rbac.ConnectionsManage),
		prm("POST /api/admin/connections/{id}/extension/health", s.handleExtHealth, rbac.ConnectionsManage),
		prm("POST /api/admin/connections/{id}/extension/options", s.handleExtOptions, rbac.ConnectionsManage),
		prm("POST /api/admin/connections/{id}/sync", s.handleConnSync, rbac.ConnectionsManage),
		prm("PATCH /api/admin/connections/{id}/tools/{name}", s.handleConnTool, rbac.ConnectionsManage),
		// 按员工本人的身份调用（user_identity.go）与平台级外部账号映射（identity_federation.go）
		prm("GET /api/admin/connections/{id}/credentials", s.handleConnCredentials, rbac.ConnectionsManage),
		prm("DELETE /api/admin/connections/{id}/credentials/{user}", s.handleRevokeConnCredential, rbac.ConnectionsManage),
		prm("GET /api/admin/connections/{id}/identities", s.handleListConnIdentities, rbac.ConnectionsManage),
		prm("PUT /api/admin/connections/{id}/identities/{user}", s.handlePutConnIdentity, rbac.ConnectionsManage),
		prm("POST /api/admin/connections/{id}/identities/bulk", s.handleBulkConnIdentities, rbac.ConnectionsManage),
		prm("DELETE /api/admin/connections/{id}/identities/{user}", s.handleDeleteConnIdentity, rbac.ConnectionsManage),
		prm("GET /api/admin/ee-jwt", s.handleEEJWTInfo, rbac.ConnectionsManage),
		prm("POST /api/admin/ee-jwt/rotate", s.handleEEJWTRotate, rbac.ConnectionsManage),
		pub("GET /.well-known/jwks.json", s.handleJWKS),
		pub("/x/{token}/{rest...}", s.handleExtEndpoint),
		// 端侧扩展（local_ext.go）：本机 SDK 用员工的接入令牌，写操作前要确认、调用后回报
		pub("POST /api/local/confirm", s.requireToken(s.handleLocalConfirm)),
		pub("POST /api/local/audit", s.requireToken(s.handleLocalAudit)),

		// Agent 接入：接入应用的发布，以及员工本机 Agent 调用的目录与 MCP 网关（令牌认证）
		{pattern: "GET /api/connect", h: s.handleConnectInfo, auth: authConnectReader, perms: []string{rbac.PortalView}},
		prm("GET /api/admin/connect", s.handleAdminConnect, rbac.SettingsManage),
		prm("POST /api/admin/connect/publish", s.handlePublishConnect, rbac.SettingsManage),
		pub("GET /api/agent/whoami", s.handleAgentWhoami),
		pub("POST /api/agent/web-link", s.handleAgentWebLink),
		pub("POST /api/agent/feedback", s.handleAgentFeedback),
		pub("POST /api/agent/feedback-note", s.handleAgentFeedbackNote),

		// 应用自带数据（M13）：网页用；Agent 终端的模型走 /mcp 上的 app__ 工具
		{pattern: "GET /api/apps/{slug}/data", h: s.handleAppTables, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "GET /api/apps/{slug}/data/{table}", h: s.handleAppRows, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "POST /api/apps/{slug}/data/{table}", h: s.handleAppInsert, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "PATCH /api/apps/{slug}/data/{table}/{id}", h: s.handleAppUpdate, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "DELETE /api/apps/{slug}/data/{table}/{id}", h: s.handleAppDelete, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "GET /api/apps/{slug}/data/{table}/export", h: s.handleAppExport, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		// 网页版应用（M14）
		{pattern: "GET /api/me/apps/{slug}/web", h: s.handleWebApp, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		{pattern: "POST /api/me/apps/{slug}/source", h: s.handleWebAppSource, auth: authEmployeeAction, perms: []string{rbac.PortalView}},
		pub("GET /api/agent/catalog", s.handleAgentCatalog),
		pub("GET /api/agent/brand/logo", s.handleBrandLogo),
		prm("PUT /api/admin/brand/logo", s.handleUploadBrandLogo, rbac.SettingsManage),
		pub("GET /api/agent/skills/{name}", s.handleAgentSkill),
		pub("POST /api/agent/skills/{name}/subscription", s.handleAgentSkillSubscription),
		pub("DELETE /api/agent/skills/{name}/subscription", s.handleAgentSkillSubscription),
		pub("GET /api/agent/apps/{name}/session", s.handleAppSession),
		pub("GET /api/agent/experts/{name}", s.handleAppSession),
		pub("GET /api/agent/connections", s.handleAgentConnections),
		pub("POST /api/agent/connection-requests", s.handleAgentConnectionRequest),
		pub("POST /api/agent/access-requests", s.handleAgentAccessRequest),
		pub("POST /api/agent/apps/{name}/subscription", s.handleAgentAppSubscription),
		pub("DELETE /api/agent/apps/{name}/subscription", s.handleAgentAppSubscription),
		{pattern: "GET /api/agent/releases", h: s.handleAgentReleases, auth: authReleaseReader},
		{pattern: "GET /dl/{target}/{file}", h: s.handleDownloadAgentRelease, auth: authReleaseReader},
		pub("GET /dl/connect/{file}", s.handleConnectTarball),
		prm("GET /api/admin/agent-releases", s.handleAdminAgentReleases, rbac.DistributionManage),
		prm("POST /api/admin/agent-releases/check", s.handleCheckAgentReleases, rbac.DistributionManage),
		prm("POST /api/admin/agent-releases/import", s.handleImportAgentRelease, rbac.DistributionManage),
		prm("PUT /api/admin/agent-releases/push", s.handleUpdateAgentReleasePush, rbac.DistributionManage),
		prm("GET /api/admin/agent-releases/clients", s.handleAdminAgentReleaseClients, rbac.DistributionManage),
		prm("POST /api/admin/agent-releases/{id}/mirror", s.handleMirrorAgentRelease, rbac.DistributionManage),
		prm("POST /api/admin/agent-releases/{id}/recommend", s.handleRecommendAgentRelease, rbac.DistributionManage),
		prm("DELETE /api/admin/agent-releases/{id}", s.handleDeleteAgentRelease, rbac.DistributionManage),
		pub("/mcp", s.handleMCP),

		// 管理员向导：首次部署清单、Day-1 实时就绪体检、日常巡检、审核时读内容、连接申请
		prm("GET /api/admin/setup-status", s.handleSetupStatus, rbac.SettingsManage),
		prm("GET /api/admin/onboarding", s.handleAdminOnboarding, rbac.DashboardView, rbac.SettingsManage, rbac.ConnectionsManage, rbac.UsersManage, rbac.UsersView, rbac.PluginsManage, rbac.ProvidersManage, rbac.UpstreamManage),
		prm("GET /api/admin/attention", s.handleAttention, rbac.DashboardView, rbac.PluginsManage, rbac.ConnectionsManage, rbac.QuotasManage, rbac.UsersManage, rbac.UsersView, rbac.UpstreamManage, rbac.ProvidersManage),
		prm("GET /api/admin/review/inspect", s.handleInspectPackage, rbac.PluginsManage),
		prm("GET /api/admin/hub/inspect", s.handleInspectAsset, rbac.PluginsManage, rbac.ConnectionsManage),
		prm("GET /api/admin/connection-requests", s.handleListConnectionRequests, rbac.ConnectionsManage),
		prm("POST /api/admin/connection-requests/{id}", s.handleResolveConnectionRequest, rbac.ConnectionsManage),

		// 统计与审计
		prm("GET /api/admin/stats", s.handleStats, rbac.DashboardView),
		prm("GET /api/admin/audit", s.handleListAudit, rbac.AuditView),
		prm("GET /api/admin/audit/assistant-sessions", s.handleListAuditAssistantSessions, rbac.AuditView),
		prm("GET /api/admin/audit/assistant-sessions/{id}", s.handleGetAuditAssistantSession, rbac.AuditView),
		prm("GET /api/admin/feedback-notes", s.handleAdminFeedbackNotes, rbac.DashboardView, rbac.PluginsManage, rbac.ConnectionsManage, rbac.UsersManage),

		// 管理后台内置 AI 助手（仅管理后台网页会话可访问，禁止 MCP 递归调用；所有写操作均需人工确认）
		usr("GET /api/admin/assistant/status", s.handleAdminAssistantStatus),
		prm("PUT /api/admin/assistant/config", s.handleAdminAssistantConfig, rbac.SettingsManage),
		prm("POST /api/admin/assistant/dsh-test", s.handleAdminAssistantDshTest, rbac.SettingsManage),
		usr("GET /api/admin/assistant/sessions", s.handleAdminAssistantListSessions),
		usr("POST /api/admin/assistant/sessions", s.handleAdminAssistantCreateSession),
		usr("GET /api/admin/assistant/sessions/{id}", s.handleAdminAssistantGetSession),
		usr("PATCH /api/admin/assistant/sessions/{id}", s.handleAdminAssistantUpdateSession),
		usr("DELETE /api/admin/assistant/sessions/{id}", s.handleAdminAssistantDeleteSession),
		usr("POST /api/admin/assistant/sessions/{id}/messages", s.handleAdminAssistantSendMessage),
		usr("POST /api/admin/assistant/confirmations/{id}", s.handleAdminAssistantDecideConfirmation),

		prm("GET /api/me/overview", s.handleMyOverview, rbac.PortalView),

		// 能力市场与发布（员工）
		prm("GET /api/catalog", s.handleCatalog, rbac.PortalView),
		prm("GET /api/catalog/{name...}", s.handleCatalogDetail, rbac.PortalView),
		prm("GET /api/me/packages", s.handleMyPackages, rbac.RegistryPublish),
		prm("POST /api/me/packages", s.handleUploadPackage, rbac.RegistryPublish),
		prm("POST /api/me/packages/check", s.handleCheckPackage, rbac.RegistryPublish),
		agt("POST /api/agent/packages", s.handleUploadPackage, rbac.RegistryPublish),
		prm("POST /api/me/import-requests", s.handleImportRequest, rbac.RegistryPublish),
		prm("GET /api/me/npm-tokens", s.handleMyNpmTokens, rbac.RegistryUse, rbac.RegistryPublish),
		prm("POST /api/me/npm-tokens", s.handleCreateMyNpmToken, rbac.RegistryUse, rbac.RegistryPublish),
		prm("DELETE /api/me/npm-tokens/{id}", s.handleRevokeMyNpmToken, rbac.RegistryUse, rbac.RegistryPublish),

		// 能力管理与审核
		prm("GET /api/admin/packages", s.handleAdminPackages, rbac.PluginsManage, rbac.RegistryManage, rbac.DashboardView),
		prm("GET /api/admin/packages/{name...}", s.handleAdminPackageDetail, rbac.PluginsManage, rbac.RegistryManage),
		prm("PATCH /api/admin/packages/{name...}", s.handlePatchPackage, rbac.PluginsManage),
		prm("GET /api/admin/review", s.handleReviewQueue, rbac.PluginsManage),
		prm("POST /api/admin/review", s.handleReview, rbac.PluginsManage),
		prm("GET /api/admin/tarball", s.handleAdminTarball, rbac.PluginsManage),

		// npm 源与上游预载
		prm("GET /api/admin/registry", s.handleRegistryOverview, rbac.RegistryManage, rbac.UpstreamManage, rbac.DashboardView),
		prm("POST /api/admin/registry/check", s.handleRegistryCheck, rbac.RegistryManage),
		prm("GET /api/admin/npm-tokens", s.handleAllNpmTokens, rbac.RegistryManage),
		prm("DELETE /api/admin/npm-tokens/{id}", s.handleRevokeNpmToken, rbac.RegistryManage),
		// 发布签名：企业托管的版本上架时签名，Agent 安装前验签
		prm("GET /api/admin/signing", s.handleSigningKeys, rbac.RegistryManage, rbac.PluginsManage),
		prm("POST /api/admin/signing/rotate", s.handleSigningRotate, rbac.RegistryManage),
		prm("POST /api/admin/signing/resign", s.handleSigningResign, rbac.RegistryManage),
		prm("DELETE /api/admin/signing/keys/{kid}", s.handleSigningRevoke, rbac.RegistryManage),
		prm("GET /api/admin/upstream/feed", s.handleUpstreamFeed, rbac.UpstreamManage),
		prm("POST /api/admin/upstream/sync", s.handleUpstreamSync, rbac.UpstreamManage),
		prm("GET /api/admin/upstream/jobs", s.handleListJobs, rbac.UpstreamManage),
		prm("GET /api/admin/upstream/jobs/{id}", s.handleGetJob, rbac.UpstreamManage),
		prm("POST /api/admin/upstream/check-updates", s.handleCheckUpdates, rbac.UpstreamManage),
		prm("GET /api/admin/upstream/export", s.handleExportBundle, rbac.UpstreamManage),
		prm("POST /api/admin/upstream/import", s.handleImportBundle, rbac.UpstreamManage),
		prm("GET /api/admin/market-binding", s.handleGetMarketBinding, rbac.SettingsManage, rbac.UpstreamManage, rbac.RegistryManage),
		prm("PUT /api/admin/market-binding", s.handlePutMarketBinding, rbac.SettingsManage, rbac.UpstreamManage, rbac.RegistryManage),
		prm("POST /api/admin/market-binding/test", s.handleTestMarketBinding, rbac.SettingsManage, rbac.UpstreamManage, rbac.RegistryManage),
		prm("GET /api/admin/market-binding/catalog", s.handleMarketBindingCatalog, rbac.UpstreamManage, rbac.PluginsManage, rbac.RegistryPublish),
		prm("POST /api/admin/market-binding/import-template", s.handleMarketImportTemplate, rbac.RegistryPublish, rbac.PluginsManage),
		prm("POST /api/admin/market-binding/import-skill", s.handleMarketImportSkill, rbac.RegistryPublish, rbac.PluginsManage),

		// npm 协议与 Agent 应用索引
		pub("/npm/", s.handleNpm),
		pub("GET /index/dsh-index.json", s.handleAgentIndex),
		pub("GET /setup.sh", s.handleSetupSh),
		pub("GET /setup.ps1", s.handleSetupPs1),

		// OpenAI 兼容网关，用个人 key 鉴权
		pub("GET /v1/models", s.handleModels),
		pub("POST /v1/chat/completions", s.handleChatCompletions),
	}
	for i := range rs {
		rs[i].agent = agentSpecs[rs[i].pattern]
	}
	return rs
}
