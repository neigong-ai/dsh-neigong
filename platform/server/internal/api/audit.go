package api

import (
	"context"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

// 审计动作。前端按动作名翻译（audit.actions.*），新增动作时两边一起加。
const (
	auditLogin          = "auth.login"
	auditLoginFailed    = "auth.login_failed"
	auditLogout         = "auth.logout"
	auditPasswordChange = "auth.password_change"

	auditUserCreate = "user.create"
	auditUserUpdate = "user.update"
	auditUserRoles  = "user.roles"
	auditUserQuota  = "user.quota"

	auditInviteCreate = "invite.create"
	auditInviteRedeem = "invite.redeem"
	auditInviteRevoke = "invite.revoke"

	auditRoleCreate       = "role.create"
	auditRoleUpdate       = "role.update"
	auditRoleDelete       = "role.delete"
	auditPermissionCreate = "permission.create"
	auditPermissionDelete = "permission.delete"
	auditMenuChange       = "menu.change"

	auditProviderCreate = "provider.create"
	auditProviderUpdate = "provider.update"
	auditProviderDelete = "provider.delete"
	auditModelChange    = "model.change"
	auditKeyCreate      = "key.create"
	auditKeyRevoke      = "key.revoke"

	auditSettingsUpdate = "settings.update"
	auditBrandUpdate    = "brand.update"
	auditLDAPUpdate     = "ldap.update"
	auditLDAPSync       = "ldap.sync"
	auditOIDCUpdate     = "oidc.update"
	auditFeishuSync     = "oidc.feishu_sync"

	auditPackagePublish           = "package.publish"
	auditPackageStatus            = "package.status"
	auditPackageEdit              = "package.edit"
	auditReviewApprove            = "review.approve"
	auditReviewReject             = "review.reject"
	auditImportRequest            = "package.import_request"
	auditUpstreamSync             = "upstream.sync"
	auditUpstreamImport           = "upstream.import"
	auditUpstreamExport           = "upstream.export"
	auditAssetCreate              = "asset.create"
	auditAssetVersion             = "asset.version"
	auditAssetEdit                = "asset.edit"
	auditAssetDelete              = "asset.delete"
	auditAssetOwnership           = "asset.ownership"
	auditScopeRequest             = "asset.scope_request"
	auditConnTool                 = "connection.tool"
	auditSharedCredentialSet      = "connection.shared_credential_set"
	auditSharedCredentialDelete   = "connection.shared_credential_delete"
	auditCredentialSet            = "connection.credential_set"
	auditCredentialDelete         = "connection.credential_delete"
	auditCredentialRevoke         = "connection.credential_revoke"
	auditEEJWTRotate              = "connection.ent_jwt_rotate"
	auditAppDataInsert            = "app_data.insert"
	auditAppDataUpdate            = "app_data.update"
	auditAppDataDelete            = "app_data.delete"
	auditAppDataExport            = "app_data.export"
	auditConnRequest              = "connection.request"
	auditAccessRequest            = "access.request"
	auditAppExport                = "app.export"
	auditAppImport                = "app.import"
	auditConnectPublish           = "connect.publish"
	auditAgentReleaseMirrorFailed = "agent_release.mirror_failed"
	auditAgentReleaseCheck        = "agent_release.check"
	auditAgentReleaseMirror       = "agent_release.mirror"
	auditAgentReleaseRecommend    = "agent_release.recommend"
	auditAgentReleasePush         = "agent_release.push"
	auditAgentReleaseImport       = "agent_release.import"
	auditAgentReleaseDelete       = "agent_release.delete"

	auditNpmTokenCreate = "npm_token.create"
	auditNpmTokenRevoke = "npm_token.revoke"

	auditTokenRefresh      = "token.refresh"
	auditTokenRefreshReuse = "token.refresh_reuse"
	auditClientCreate      = "client.create"
	auditClientRevoke      = "client.revoke"
	auditClientRotate      = "client.rotate"
	auditClientToken       = "client.token"

	auditAssistantSessionCreate  = "assistant.session_create"
	auditAssistantSessionUpdate  = "assistant.session_update"
	auditAssistantSessionDelete  = "assistant.session_delete"
	auditAssistantChat           = "assistant.chat"
	auditAssistantConfirmQueue   = "assistant.confirm_queue"
	auditAssistantConfirmApprove = "assistant.confirm_approve"
	auditAssistantConfirmReject  = "assistant.confirm_reject"
)

type auditTrackerKey struct{}

type auditTracker struct {
	recorded atomic.Bool
}

func markAuditRecorded(ctx context.Context) {
	if tr, ok := ctx.Value(auditTrackerKey{}).(*auditTracker); ok && tr != nil {
		tr.recorded.Store(true)
	}
}

type auditStatusWriter struct {
	http.ResponseWriter
	status int
}

func (w *auditStatusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *auditStatusWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(p)
}

func (w *auditStatusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// adminRouteAuditActions 为管理后台全部变更/操作类接口提供规范化审计动作映射：
// 当业务处理函数已显式调用 s.audit(...) 时不重复记录；若未显式记录，中间件会在 2xx 成功后自动补录，
// 机械保证管理后台所有功能零遗漏留痕。
var adminRouteAuditActions = map[string]string{
	"POST /api/admin/demo":                                         "demo.import",
	"DELETE /api/admin/demo":                                       "demo.clear",
	"POST /api/admin/invites":                                      "invite.create",
	"DELETE /api/admin/invites/{id}":                               "invite.revoke",
	"POST /api/admin/org/projects":                                 "organization.project.save",
	"PUT /api/admin/org/projects/{id}":                             "organization.project.save",
	"PUT /api/admin/org/users/{id}/reporting":                      "organization.reporting.save",
	"POST /api/admin/org/review-delegations":                       "organization.review_delegate.create",
	"DELETE /api/admin/org/review-delegations/{id}":                "organization.review_delegate.revoke",
	"POST /api/admin/org/departments":                              "department.save",
	"PATCH /api/admin/org/departments/{id}":                        "department.save",
	"POST /api/admin/org/departments/{id}/change-preview":          "department.preview",
	"POST /api/admin/org/departments/{id}/change":                  "department.move",
	"PUT /api/admin/org/users/{id}/appointments":                   "user.appointments",
	"POST /api/admin/users":                                        "user.create",
	"PATCH /api/admin/users/{id}":                                  "user.update",
	"PUT /api/admin/users/{id}/roles":                              "user.roles",
	"PATCH /api/admin/users/{id}/quota":                            "user.quota",
	"POST /api/admin/users/{id}/identities":                        "user.identity_bind",
	"DELETE /api/admin/users/{id}/identities/{identId}":            "user.identity_unbind",
	"POST /api/admin/users/{id}/transfer-cleanup":                  "user.transfer_cleanup",
	"PUT /api/admin/connections/{id}/identities/{user}":            "connection.identity_set",
	"POST /api/admin/connections/{id}/identities/bulk":             "connection.identity_bulk",
	"DELETE /api/admin/connections/{id}/identities/{user}":         "connection.identity_delete",
	"POST /api/admin/permissions":                                  "permission.create",
	"DELETE /api/admin/permissions/{code}":                         "permission.delete",
	"POST /api/admin/roles":                                        "role.create",
	"PATCH /api/admin/roles/{id}":                                  "role.update",
	"DELETE /api/admin/roles/{id}":                                 "role.delete",
	"PUT /api/admin/features/{feature}/policy":                     "feature_policy.update",
	"POST /api/admin/features/grants":                              "feature_grant.create",
	"DELETE /api/admin/features/grants/{id}":                       "feature_grant.revoke",
	"POST /api/admin/scoped-admins":                                "scoped_admin.grant",
	"DELETE /api/admin/scoped-admins/{id}":                         "scoped_admin.revoke",
	"POST /api/admin/feature-requests/{id}":                        "feature_request.decide",
	"POST /api/admin/providers":                                    "provider.create",
	"PUT /api/admin/models/default":                                "model.change",
	"PATCH /api/admin/providers/{id}":                              "provider.update",
	"DELETE /api/admin/providers/{id}":                             "provider.delete",
	"POST /api/admin/providers/{id}/check":                         "provider.check",
	"POST /api/admin/models":                                       "model.change",
	"PATCH /api/admin/models/{id}":                                 "model.change",
	"DELETE /api/admin/models/{id}":                                "model.change",
	"POST /api/admin/keys":                                         "key.create",
	"DELETE /api/admin/keys/{id}":                                  "key.revoke",
	"POST /api/admin/tokens":                                       "token.issue",
	"POST /api/admin/tokens/revoke":                                "token.revoke_bulk",
	"POST /api/admin/clients":                                      "client.create",
	"DELETE /api/admin/clients/{id}":                               "client.revoke",
	"POST /api/admin/clients/{id}/rotate":                          "client.rotate",
	"PUT /api/admin/settings":                                      "settings.update",
	"PUT /api/admin/write-confirm":                                 "settings.update",
	"PUT /api/admin/auth/ldap":                                     "ldap.update",
	"POST /api/admin/auth/ldap/test":                               "ldap.test",
	"POST /api/admin/auth/ldap/sync":                               "ldap.sync",
	"POST /api/admin/auth/directory/matches":                       "directory.match",
	"PUT /api/admin/report/params":                                 "settings.update",
	"PUT /api/admin/auth/oidc":                                     "oidc.update",
	"POST /api/admin/auth/oidc/test":                               "oidc.test",
	"POST /api/admin/auth/feishu/sync":                             "oidc.feishu_sync",
	"POST /api/admin/hub/review":                                   "review.approve",
	"POST /api/admin/hub/scope-review":                             "review.approve",
	"PUT /api/admin/plugin-policies/{name...}":                     "settings.update",
	"PUT /api/admin/connections/{id}/shared-credentials/{name}":    "connection.shared_credential_set",
	"DELETE /api/admin/connections/{id}/shared-credentials/{name}": "connection.shared_credential_delete",
	"POST /api/admin/connections/test":                             "connection.test",
	"POST /api/admin/extensions/check":                             "extension.check",
	"POST /api/admin/extensions/install":                           "extension.install",
	"POST /api/admin/fields":                                       "field.create",
	"PATCH /api/admin/fields/{id}":                                 "field.update",
	"DELETE /api/admin/fields/{id}":                                "field.delete",
	"POST /api/admin/access-rules":                                 "access_rule.create",
	"PUT /api/admin/access-rules/{id}":                             "access_rule.update",
	"DELETE /api/admin/access-rules/{id}":                          "access_rule.delete",
	"PUT /api/admin/field-sync":                                    "settings.update",
	"PUT /api/admin/policy":                                        "admin_policy.update",
	"POST /api/admin/policy/preset":                                "admin_policy.preset",
	"POST /api/admin/config/plan":                                  "config.plan",
	"POST /api/admin/config/test":                                  "config.test",
	"POST /api/admin/config/changes":                               "change_request.create",
	"POST /api/admin/config/changes/{id}":                          "change_request.apply",
	"POST /api/admin/config/changes/{id}/rollback":                 "change_request.create",
	"POST /api/admin/access/explain":                               "access.explain",
	"POST /api/admin/access/simulate":                              "access.simulate",
	"POST /api/admin/connections/{id}/extension/health":            "extension.health",
	"POST /api/admin/connections/{id}/extension/options":           "extension.options",
	"POST /api/admin/connections/{id}/sync":                        "connection.sync",
	"PATCH /api/admin/connections/{id}/tools/{name}":               "connection.tool",
	"DELETE /api/admin/connections/{id}/credentials/{user}":        "connection.credential_revoke",
	"POST /api/admin/ee-jwt/rotate":                                "connection.ent_jwt_rotate",
	"POST /api/admin/connect/publish":                              "connect.publish",
	"PUT /api/admin/brand/logo":                                    "brand.update",
	"POST /api/admin/agent-releases/check":                         "agent_release.check",
	"POST /api/admin/agent-releases/import":                        "agent_release.import",
	"PUT /api/admin/agent-releases/push":                           "agent_release.push",
	"POST /api/admin/agent-releases/{id}/mirror":                   "agent_release.mirror",
	"POST /api/admin/agent-releases/{id}/recommend":                "agent_release.recommend",
	"DELETE /api/admin/agent-releases/{id}":                        "agent_release.delete",
	"POST /api/admin/connection-requests/{id}":                     "connection.request_resolve",
	"PUT /api/admin/assistant/config":                              "settings.update",
	"POST /api/admin/assistant/dsh-test":                           "assistant.dsh_test",
	"POST /api/admin/assistant/sessions":                           "assistant.session_create",
	"PATCH /api/admin/assistant/sessions/{id}":                     "assistant.session_update",
	"DELETE /api/admin/assistant/sessions/{id}":                    "assistant.session_delete",
	"POST /api/admin/assistant/sessions/{id}/messages":             "assistant.chat",
	"POST /api/admin/assistant/confirmations/{id}":                 "assistant.confirm_approve",
	"PATCH /api/admin/packages/{name...}":                          "package.edit",
	"POST /api/admin/review":                                       "review.approve",
	"POST /api/admin/registry/check":                               "registry.check",
	"DELETE /api/admin/npm-tokens/{id}":                            "npm_token.revoke",
	"POST /api/admin/signing/rotate":                               "signing.rotate",
	"POST /api/admin/signing/resign":                               "signing.resign",
	"DELETE /api/admin/signing/keys/{kid}":                         "signing.revoke",
	"POST /api/admin/upstream/sync":                                "upstream.sync",
	"POST /api/admin/upstream/check-updates":                       "upstream.check_updates",
	"POST /api/admin/upstream/import":                              "upstream.import",
	"PUT /api/admin/market-binding":                                "market_binding.update",
	"POST /api/admin/market-binding/test":                          "market_binding.test",
	"POST /api/admin/market-binding/import-template":               "app.import",
	"POST /api/admin/market-binding/import-skill":                  "market_binding.import_skill",
	"POST /api/org/app-reviews/{id}":                               "review.approve",
	"POST /api/org/app-reviews/{id}/preview":                       "app.audience_preview",
	"POST /api/org/app-reviews/{id}/availability":                  "app.availability",
	"POST /api/hub":                                                "asset.create",
	"POST /api/hub/validate":                                       "asset.validate",
	"PATCH /api/hub/{id}":                                          "asset.edit",
	"PUT /api/hub/{id}/ownership":                                  "asset.ownership",
	"DELETE /api/hub/{id}":                                         "asset.delete",
	"POST /api/hub/{id}/versions":                                  "asset.version",
	"DELETE /api/hub/{id}/versions/{version}":                      "asset.draft_discard",
	"POST /api/hub/import/check":                                   "app.import_check",
	"POST /api/hub/import":                                         "app.import",
	"POST /api/hub/{id}/submit":                                    "asset.version",
	"POST /api/hub/{id}/subscription":                              "asset.subscribe",
	"DELETE /api/hub/{id}/subscription":                            "asset.unsubscribe",
	"PUT /api/fields/{object}/{oid}":                               "field.value",
	"POST /api/admin/im/channels":                                  "im.channel.create",
	"PATCH /api/admin/im/channels/{id}":                            "im.channel.update",
	"DELETE /api/admin/im/channels/{id}":                           "im.channel.delete",
	"POST /api/admin/im/channels/{id}/test":                        "im.channel.test",
	"POST /api/admin/im/channels/{id}/reconnect":                   "im.channel.reconnect",
	"POST /api/admin/im/bindings":                                  "im.bind.create",
	"POST /api/admin/im/bindings/align":                            "im.bind.align",
	"DELETE /api/admin/im/bindings/{id}":                           "im.bind.delete",
	"PUT /api/admin/auth/wecom":                                    "wecom.config.update",
	"POST /api/admin/auth/wecom/test":                              "wecom.config.test",
	"POST /api/admin/auth/wecom/sync":                              "wecom.directory.sync",
}

func isAuditedAdminMutation(pattern string) bool {
	method, path, ok := strings.Cut(pattern, " ")
	if !ok {
		return false
	}
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return false
	}
	if path == "/api/admin/login" {
		return false // 登录由 handleLogin 显式审计（含成功/失败）
	}
	return strings.HasPrefix(path, "/api/admin/") ||
		strings.HasPrefix(path, "/api/org/") ||
		strings.HasPrefix(path, "/api/hub") ||
		strings.HasPrefix(path, "/api/fields/")
}

func auditTargetFromRequest(r *http.Request) string {
	for _, key := range []string{"id", "name", "code", "kid", "user", "oid"} {
		if v := strings.TrimSpace(r.PathValue(key)); v != "" {
			return v
		}
	}
	return r.URL.Path
}

// withAdminAuditGuarantee 包装全部管理后台变更接口：若处理函数成功返回 2xx 但未显式写入审计日志，自动按路由表补录。
func (s *Server) withAdminAuditGuarantee(pattern string, next http.Handler) http.Handler {
	if !isAuditedAdminMutation(pattern) {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tr := &auditTracker{}
		req := r.WithContext(context.WithValue(r.Context(), auditTrackerKey{}, tr))
		rec := &auditStatusWriter{ResponseWriter: w}
		next.ServeHTTP(rec, req)
		status := rec.status
		if status == 0 {
			status = http.StatusOK
		}
		if status >= 200 && status < 400 && !tr.recorded.Load() {
			action := adminRouteAuditActions[pattern]
			if action == "" {
				action = "admin.action"
			}
			s.audit(req, action, auditTargetFromRequest(req), map[string]any{
				"method": req.Method,
				"path":   req.URL.Path,
				"status": status,
			})
		}
	})
}

// audit 以当前登录用户的身份记一条操作。写失败只记日志，不影响请求本身。
func (s *Server) audit(r *http.Request, action, target string, detail map[string]any) {
	s.auditAs(r, currentUser(r), action, target, detail)
}

// auditAs 指定操作人（npm 令牌、登录这类没有会话的请求）；u 为 nil 表示匿名。
func (s *Server) auditAs(r *http.Request, u *store.User, action, target string, detail map[string]any) {
	s.insertAudit(r, s.auditRecord(r, u, action, target, detail))
}

// auditAssistant 记录管理后台 AI 助手的会话、对话与人工确认决策，统一标记 via="admin_ai"。
func (s *Server) auditAssistant(r *http.Request, action, target string, detail map[string]any) {
	a := s.auditRecord(r, currentUser(r), action, target, detail)
	a.Via = "admin_ai"
	s.insertAudit(r, a)
}

func (s *Server) auditRecord(r *http.Request, u *store.User, action, target string, detail map[string]any) *store.AuditLog {
	markAuditRecorded(r.Context())
	a := &store.AuditLog{Action: action, Target: target, Detail: detail, IP: clientIP(r)}
	if info, ok := agentFrom(r.Context()); ok {
		// 经 Agent 或后台 AI 助手的操作：记录来源，并带上是哪个工具与会话/确认单调的
		via := info.Via
		if via == "" {
			via = "agent"
		}
		a.Via, a.Client = via, info.Principal.Client
		if info.Principal.TokenID > 0 {
			a.TokenID = &info.Principal.TokenID
		}
		a.Detail = map[string]any{"tool": info.Tool}
		if info.SessionID > 0 {
			a.Detail["chat_session_id"] = info.SessionID
		}
		if info.ConfirmID != "" {
			a.Detail["confirmation_id"] = info.ConfirmID
		}
		for k, v := range detail {
			a.Detail[k] = v
		}
	} else if token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
		if p, err := s.resolveBearer(r.Context(), token, clientIP(r), r.Header.Get("X-Ent-Client"), r.Header.Get("X-Ent-Host")); err == nil {
			a.Via = "token"
			a.Client = p.Client
			if p.TokenID > 0 {
				a.TokenID = &p.TokenID
			}
		}
	}
	if u != nil {
		id := u.ID
		a.ActorID, a.ActorName = &id, u.Username
	}
	return a
}

// insertAudit 写一条已经拼好的审计记录。用于既没有网页会话、也没有 Bearer 的请求
// （刷新令牌、凭据交换），这类请求的来源由调用方自己填。写失败只记日志，不影响请求本身。
func (s *Server) insertAudit(r *http.Request, a *store.AuditLog) {
	markAuditRecorded(r.Context())
	// 请求可能已经结束（客户端断开），记录不随之取消
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	if err := s.store.InsertAudit(ctx, a); err != nil {
		s.log.Warn("写审计日志失败", "action", a.Action, "err", err)
	}
}

// auditSystem 记录后台任务（如目录同步）的操作，没有请求。
func (s *Server) auditSystem(ctx context.Context, action, target string, detail map[string]any) {
	markAuditRecorded(ctx)
	if err := s.store.InsertAudit(context.WithoutCancel(ctx), &store.AuditLog{Action: action, Target: target, Detail: detail, Via: "system"}); err != nil {
		s.log.Warn("写审计日志失败", "action", action, "err", err)
	}
}

// clientIP 取对端地址。对端是本机或内网地址（即经过反向代理）时，取 X-Forwarded-For 的最后一跳：
// 那是代理自己追加的、它看到的客户端地址；前面几跳客户端可以随便伪造。
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	if ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
		if xff := r.Header.Values("X-Forwarded-For"); len(xff) > 0 {
			hops := strings.Split(xff[len(xff)-1], ",")
			if last := strings.TrimSpace(hops[len(hops)-1]); net.ParseIP(last) != nil {
				return last
			}
		}
	}
	return host
}

// GET /api/admin/audit?before=&limit=&action=&actor=&q=&since=&until=
func (s *Server) handleListAudit(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := store.AuditFilter{
		Action: strings.TrimSpace(q.Get("action")),
		Query:  strings.TrimSpace(q.Get("q")),
		Via:    strings.TrimSpace(q.Get("via")),
	}
	f.Before, _ = strconv.ParseInt(q.Get("before"), 10, 64)
	f.ActorID, _ = strconv.ParseInt(q.Get("actor"), 10, 64)
	f.Limit, _ = strconv.Atoi(q.Get("limit"))
	for key, dst := range map[string]*time.Time{"since": &f.Since, "until": &f.Until} {
		if v := q.Get(key); v != "" {
			t, err := time.Parse(time.RFC3339, v)
			if err != nil {
				writeErr(w, http.StatusBadRequest, key+" 必须是 RFC 3339 时间")
				return
			}
			*dst = t.UTC()
		}
	}
	if q := []rune(f.Query); len(q) > 100 {
		f.Query = string(q[:100])
	}
	logs, err := s.store.ListAudit(r.Context(), f)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"logs": logs})
}

// GET /api/admin/audit/assistant-sessions?q=&actor=&before=&limit=
func (s *Server) handleListAuditAssistantSessions(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := store.AdminChatAuditFilter{
		Query: strings.TrimSpace(q.Get("q")),
	}
	f.ActorID, _ = strconv.ParseInt(q.Get("actor"), 10, 64)
	f.Before, _ = strconv.ParseInt(q.Get("before"), 10, 64)
	f.Limit, _ = strconv.Atoi(q.Get("limit"))
	if runed := []rune(f.Query); len(runed) > 100 {
		f.Query = string(runed[:100])
	}
	sessions, err := s.store.ListAuditAdminChatSessions(r.Context(), f)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": sessions})
}

// GET /api/admin/audit/assistant-sessions/{id}
func (s *Server) handleGetAuditAssistantSession(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	sess, err := s.store.GetAuditAdminChatSession(r.Context(), id)
	if notFound(err) {
		writeErr(w, http.StatusNotFound, "对话审计记录不存在")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	msgs, err := s.store.ListAuditAdminChatMessages(r.Context(), id)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	confs, err := s.store.ListAuditAdminChatConfirmations(r.Context(), id)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session":       sess,
		"messages":      msgs,
		"confirmations": sanitizeConfirmationsForClient(confs),
	})
}
