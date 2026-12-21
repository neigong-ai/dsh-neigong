package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/bcrypt"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	consoleDenied             = "管理后台仅限管理员登录，请在 PC 客户端使用员工账号"
	deviceSessionPrefix       = "device."
	employeeAuthSessionPrefix = "emp."
	employeeAuthSessionTTL    = 15 * time.Minute
	maxSessionAgeMin          = 30 * 24 * time.Hour
	sessionCookie             = "dsh_ent_session"
	bcryptCost                = 12
	minPasswordLen            = 10
)

// 用户不存在时也做一次比对，避免靠响应时间判断用户名是否存在。
var dummyHash, _ = bcrypt.GenerateFromPassword([]byte("dsh-neigong-dummy-password"), bcryptCost)

func HashPassword(pw string) (string, error) {
	if utf8.RuneCountInString(pw) < minPasswordLen {
		return "", errWeakPassword
	}
	// bcrypt 只看前 72 字节，更长的密码直接拒绝，免得用户以为后半截有用。
	if len(pw) > 72 {
		return "", errLongPassword
	}
	b, err := bcrypt.GenerateFromPassword([]byte(pw), bcryptCost)
	return string(b), err
}

type validationError string

func (e validationError) Error() string { return string(e) }

const (
	errWeakPassword validationError = "密码至少 10 个字符"
	errLongPassword validationError = "密码不能超过 72 字节"
)

// Bootstrap 在每次启动时调用：同步代码里的权限点目录，
// 用户表为空且给了密码时创建第一个超级管理员。返回是否创建了管理员。
func Bootstrap(ctx context.Context, st *store.Store, username, password string) (created bool, err error) {
	if err := st.SyncPermissions(ctx, rbac.Catalog); err != nil {
		return false, fmt.Errorf("同步权限点: %w", err)
	}
	if err := st.ImportLegacyProviderModels(ctx); err != nil {
		return false, fmt.Errorf("导入旧的模型配置: %w", err)
	}
	st.SetSuperDisabled(loadAdminPolicy(ctx, st).SuperDisabled)
	n, err := st.CountUsers(ctx)
	if err != nil || n > 0 {
		return false, err
	}
	if password == "" {
		return false, nil
	}
	hash, err := HashPassword(password)
	if err != nil {
		return false, err
	}
	super, err := st.GetRoleByCode(ctx, rbac.RoleSuper)
	if err != nil {
		return false, fmt.Errorf("找不到超级管理员角色: %w", err)
	}
	u := &store.User{Username: username, DisplayName: "管理员", PasswordHash: hash}
	if err := st.CreateUser(ctx, u); err != nil {
		return false, err
	}
	if err := st.SetUserRoles(ctx, u.ID, []int64{super.ID}); err != nil {
		return false, err
	}
	return true, nil
}

// ---- 登录限流：按「IP + 用户名」防暴力破解（5 次 / 15m），并按「IP」防密码喷洒（25 次 / 15m） ----

type loginLimiter struct {
	mu    sync.Mutex
	fails map[string]*failState
}

type failState struct {
	count int
	first time.Time
	until time.Time
}

const (
	maxFails    = 5
	maxIPFails  = 25
	failWindow  = 15 * time.Minute
	lockFor     = 15 * time.Minute
)

func newLoginLimiter() *loginLimiter { return &loginLimiter{fails: map[string]*failState{}} }

func (l *loginLimiter) locked(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	f := l.fails[key]
	return f != nil && time.Now().Before(f.until)
}

func (l *loginLimiter) lockedLogin(ip, user string) bool {
	return l.locked("pair:"+ip+":"+user) || l.locked("ip:"+ip)
}

func (l *loginLimiter) failWithLimit(key string, limit int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	t := time.Now()
	f := l.fails[key]
	if f == nil || t.Sub(f.first) > failWindow {
		f = &failState{first: t}
		l.fails[key] = f
	}
	f.count++
	if f.count >= limit {
		f.until = t.Add(lockFor)
	}
	// 顺手清理过期条目，防止表无限增长
	if len(l.fails) > 10000 {
		for k, v := range l.fails {
			if t.Sub(v.first) > failWindow && t.After(v.until) {
				delete(l.fails, k)
			}
		}
	}
}

func (l *loginLimiter) fail(key string) {
	l.failWithLimit(key, maxFails)
}

func (l *loginLimiter) failLogin(ip, user string) {
	l.failWithLimit("pair:"+ip+":"+user, maxFails)
	l.failWithLimit("ip:"+ip, maxIPFails)
}

func (l *loginLimiter) reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.fails, key)
}

func (l *loginLimiter) resetLogin(ip, user string) {
	l.reset("pair:" + ip + ":" + user)
}

// isEmployeeAuthNext 判断回跳地址是否属于普通员工在浏览器内需要完成的个人授权动作
// （CLI/SSO 设备授权、写操作服务端二次确认、企业连接个人凭据填写与 OAuth 授权/回调）。
func isEmployeeAuthNext(next string) bool {
	path := next
	if i := strings.IndexAny(path, "?#"); i >= 0 {
		path = path[:i]
	}
	return path == "/device" || strings.HasPrefix(path, "/confirm/") ||
		path == "/credentials" || strings.HasPrefix(path, "/credentials/") ||
		(strings.HasPrefix(path, "/a/") && slugRe.MatchString(strings.TrimPrefix(path, "/a/"))) ||
		path == "/api/oauth/callback"
}

// ---- 处理函数 ----

type loginReq struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req loginReq
	if !readJSON(w, r, &req) {
		return
	}
	username := strings.ToLower(strings.TrimSpace(req.Username))
	ip := clientIP(r)
	if s.limiter.lockedLogin(ip, username) {
		writeErr(w, http.StatusTooManyRequests, "失败次数过多，请 15 分钟后再试")
		return
	}
	native := r.URL.Path == "/api/auth/login" && !browserRequest(r)
	if s.opts.DemoSite != nil && s.opts.DemoSite.TrialCodeRequired && native && username == strings.ToLower(strings.TrimSpace(s.opts.DemoSite.Username)) {
		writeErr(w, http.StatusForbidden, "体验站桌面端请使用飞书交流群体验口令登录（扫码进群获取）")
		return
	}
	via := "web"
	if native {
		via = "client"
	}
	u, ok := s.login(w, r, username, req.Password, via)
	if !ok {
		return
	}
	s.startPasswordSession(w, r, u, native)
}

// POST /api/auth/authorize-login：员工或管理员在浏览器内完成设备授权（/device）或写操作确认（/confirm/:id）时的登录入口。
// 管理员照常建完整后台会话；普通员工建 15 分钟短期授权会话（emp.），仅允许访问个人确认/授权接口，不可进入管理后台。
func (s *Server) handleAuthorizeLogin(w http.ResponseWriter, r *http.Request) {
	var req loginReq
	if !readJSON(w, r, &req) {
		return
	}
	username := strings.ToLower(strings.TrimSpace(req.Username))
	ip := clientIP(r)
	if s.limiter.lockedLogin(ip, username) {
		writeErr(w, http.StatusTooManyRequests, "失败次数过多，请 15 分钟后再试")
		return
	}
	u, ok := s.login(w, r, username, req.Password, "authorize")
	if !ok {
		return
	}
	a, err := s.store.UserAccess(r.Context(), u.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if consoleAdmin(a) {
		s.startConsoleSession(w, r, u, a)
		return
	}
	s.startEmployeeAuthSession(w, r, u, a)
}

func browserRequest(r *http.Request) bool {
	return r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != ""
}

func departmentReviewer(a *rbac.Access) bool {
	if a != nil {
		if len(a.DelegatedReviewDepartments) > 0 {
			return true
		}
		for _, job := range a.Appointments {
			if job.CanReview {
				return true
			}
		}
	}
	return false
}

// 部门审核人可以进入自己的审核队列，部门授权不增加企业级管理权限。
func consoleAdmin(a *rbac.Access) bool {
	return departmentReviewer(a) || enterpriseAdmin(a)
}

func enterpriseAdmin(a *rbac.Access) bool {
	if a.Super {
		return true
	}
	for _, p := range rbac.Catalog {
		if p.Code == rbac.ConnectionsManage {
			continue // 员工可以单独获准对接企业系统。
		}
		if rbac.IsAdminPerm(p.Code) && a.Has(p.Code) {
			return true
		}
	}
	return false
}

func (s *Server) setSessionCookie(w http.ResponseWriter, token string, ttl time.Duration, sameSite http.SameSite) {
	maxAge := int(ttl.Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    token,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   s.opts.CookieSecure,
		SameSite: sameSite,
	})
}

func (s *Server) clearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   s.opts.CookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
}

func (s *Server) startConsoleSession(w http.ResponseWriter, r *http.Request, u *store.User, a *rbac.Access) {
	token := secret.Token()
	if err := s.store.CreateSession(r.Context(), secret.Hash(token), u.ID, s.opts.SessionTTL); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.setSessionCookie(w, token, s.opts.SessionTTL, http.SameSiteLaxMode)
	// 登录响应与 /api/auth/me 保持一致（带角色与权限），前端登录后可以直接按权限渲染。
	payload, err := s.mePayload(r.Context(), u, a)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

// startEmployeeAuthSession 为普通员工签发 15 分钟短期浏览器授权会话（emp.），仅可用于 /device、/confirm/:id、OAuth 回调。
func (s *Server) startEmployeeAuthSession(w http.ResponseWriter, r *http.Request, u *store.User, a *rbac.Access) {
	token := employeeAuthSessionPrefix + secret.Token()
	if err := s.store.CreateSession(r.Context(), secret.Hash(token), u.ID, employeeAuthSessionTTL); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.setSessionCookie(w, token, employeeAuthSessionTTL, http.SameSiteLaxMode)
	payload, err := s.mePayload(r.Context(), u, a)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	payload.AuthOnly = true
	payload.Permissions = []string{}
	payload.IsSuper = false
	payload.CanReviewDepartmentApps = false
	payload.ScopedAdminGrants = nil
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) startPasswordSession(w http.ResponseWriter, r *http.Request, u *store.User, native bool) {
	a, err := s.store.UserAccess(r.Context(), u.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !consoleAdmin(a) {
		if native {
			s.startDeviceSession(w, r, u)
			return
		}
		writeErr(w, http.StatusForbidden, consoleDenied)
		return
	}
	s.startConsoleSession(w, r, u, a)
}

// 现有 PC 客户端使用同名 cookie 确认设备。前缀也参与哈希，改写前缀会使凭据失效。
func (s *Server) startDeviceSession(w http.ResponseWriter, r *http.Request, u *store.User) {
	const ttl = 2 * time.Minute
	token := deviceSessionPrefix + secret.Token()
	if err := s.store.CreateSession(r.Context(), secret.Hash(token), u.ID, ttl); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.setSessionCookie(w, token, ttl, http.SameSiteStrictMode)
	writeJSON(w, http.StatusOK, map[string]string{"username": u.Username})
}

// login 验证密码并处理限流、审计与错误响应；失败时已写好响应，返回 false。via 是 web / client / authorize / npm。
func (s *Server) login(w http.ResponseWriter, r *http.Request, username, password, via string) (*store.User, bool) {
	ip := clientIP(r)
	u, err := s.authenticate(r.Context(), username, password)
	switch {
	case errors.Is(err, errBadCredentials):
		s.limiter.failLogin(ip, username)
		s.auditAs(r, nil, auditLoginFailed, username, map[string]any{"via": via})
		writeErr(w, http.StatusUnauthorized, err.Error())
		return nil, false
	case errors.Is(err, errNotProvisioned):
		s.auditAs(r, nil, auditLoginFailed, username, map[string]any{"via": via, "reason": "not_provisioned"})
		writeErr(w, http.StatusForbidden, err.Error())
		return nil, false
	case errors.Is(err, errDirectory):
		writeErr(w, http.StatusBadGateway, err.Error())
		return nil, false
	case err != nil:
		s.internalErr(w, r, err)
		return nil, false
	}
	s.limiter.resetLogin(ip, username)
	if via == "web" {
		a, err := s.store.UserAccess(r.Context(), u.ID)
		if err != nil {
			s.internalErr(w, r, err)
			return nil, false
		}
		if !consoleAdmin(a) {
			s.auditAs(r, u, auditLoginFailed, u.Username, map[string]any{"via": via, "reason": "admin_required"})
			writeErr(w, http.StatusForbidden, consoleDenied)
			return nil, false
		}
	}
	if err := s.store.TouchLogin(r.Context(), u.ID); err != nil {
		s.log.Warn("记录登录时间失败", "err", err)
	}
	s.auditAs(r, u, auditLogin, u.Username, map[string]any{"via": via, "source": u.AuthSource})
	return u, true
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookie); err == nil {
		hash := secret.Hash(c.Value)
		u, _, _ := s.store.SessionInfo(r.Context(), hash)
		if err := s.store.DeleteSession(r.Context(), hash); err != nil {
			s.internalErr(w, r, err)
			return
		}
		if u != nil {
			s.auditAs(r, u, auditLogout, u.Username, nil)
		}
	}
	s.clearSessionCookie(w)
	w.WriteHeader(http.StatusNoContent)
}

// meResponse 是当前用户、角色与有效权限；前端据此决定显示什么，后端每个接口仍会自行校验。
type meResponse struct {
	*store.User
	IsSuper                 bool                     `json:"is_super"`
	CanReviewDepartmentApps bool                     `json:"can_review_department_apps"`
	Permissions             []string                 `json:"permissions"`
	ScopedAdminGrants       []store.ScopedAdminGrant `json:"scoped_admin_grants,omitempty"`
	// Limited：从 Agent 终端直接打开的网页会话，只带员工权限；Reauth：账号本身有管理权限，输入密码登录后可用
	Limited bool `json:"limited,omitempty"`
	Reauth  bool `json:"reauth,omitempty"`
	// AuthOnly：普通员工短期浏览器授权会话（仅限 /device、/confirm/:id 等个人确认，不可进入管理后台）
	AuthOnly bool `json:"auth_only,omitempty"`
}

// mePayload 组装「当前用户 + 角色 + 有效权限」，登录与 /api/auth/me 共用。
func (s *Server) mePayload(ctx context.Context, u *store.User, a *rbac.Access) (*meResponse, error) {
	refs, err := s.store.UserRoleRefs(ctx)
	if err != nil {
		return nil, err
	}
	u.Roles = nonNil(refs[u.ID])
	perms := []string{}
	if a.Super {
		all, err := s.store.ListPermissions(ctx)
		if err != nil {
			return nil, err
		}
		for _, p := range all {
			perms = append(perms, p.Code)
		}
	} else {
		for c := range a.Perms {
			perms = append(perms, c)
		}
		slices.Sort(perms)
	}
	scopedGrants, _ := s.store.LoadScopedAdminGrants(ctx, u.ID)
	return &meResponse{
		User: u, IsSuper: a.Super, Permissions: perms,
		CanReviewDepartmentApps: departmentReviewer(a),
		ScopedAdminGrants:       scopedGrants,
	}, nil
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	payload, err := s.mePayload(r.Context(), currentUser(r), currentAccess(r))
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if c, err := r.Cookie(sessionCookie); err == nil && strings.HasPrefix(c.Value, employeeAuthSessionPrefix) {
		payload.AuthOnly = true
		payload.Permissions = []string{}
		payload.IsSuper = false
		payload.CanReviewDepartmentApps = false
		payload.ScopedAdminGrants = nil
		writeJSON(w, http.StatusOK, payload)
		return
	}
	if sessionLimited(r) {
		payload.Limited = true
		full, err := s.store.UserAccess(r.Context(), currentUser(r).ID)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		payload.Reauth = rbac.HasAdminPerms(full)
	}
	writeJSON(w, http.StatusOK, payload)
}

type changePasswordReq struct {
	OldPassword string `json:"old_password"`
	NewPassword string `json:"new_password"`
}

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	var req changePasswordReq
	if !readJSON(w, r, &req) {
		return
	}
	u := currentUser(r)
	if u.AuthSource == store.AuthLDAP || u.AuthSource == store.AuthOIDC {
		writeErr(w, http.StatusBadRequest, "这个账号的密码由企业目录或统一登录管理，请在公司的账号系统里修改")
		return
	}
	if bcrypt.CompareHashAndPassword([]byte(u.PasswordHash), []byte(req.OldPassword)) != nil {
		writeErr(w, http.StatusBadRequest, "原密码不正确")
		return
	}
	hash, err := HashPassword(req.NewPassword)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.store.UpdateUser(r.Context(), u.ID, store.UserPatch{PasswordHash: &hash}); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditPasswordChange, u.Username, nil)
	s.clearSessionCookie(w)
	w.WriteHeader(http.StatusNoContent)
}

// ---- 中间件 ----

type sessionScope int

const (
	sessionAdmin sessionScope = iota
	sessionMe
	sessionEmployeeAction
	sessionDeviceApproval
)

func (s *Server) requireUser(next http.Handler) http.Handler {
	return s.requireSessionScope(next, sessionAdmin)
}

// requireEmployeeSelf 允许管理后台会话、员工 emp. 短期会话，或员工本人的 Bearer 令牌访问个人只读数据（/api/me/calls/*、/api/me/usage）。
func (s *Server) requireEmployeeSelf(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			p, ok := s.entPrincipal(w, r)
			if !ok {
				return
			}
			s.recordTokenUse(r, p)
			next.ServeHTTP(w, r.WithContext(withUser(r.Context(), p.User, p.Access)))
			return
		}
		s.requireSessionScope(next, sessionEmployeeAction).ServeHTTP(w, r)
	})
}

func (s *Server) maybeRenewSession(w http.ResponseWriter, r *http.Request, rawToken string, rec *store.SessionRecord) {
	ttl := s.opts.SessionTTL
	if ttl <= 0 {
		return
	}
	now := time.Now().UTC()
	// 剩余时间大于一半 TTL 时不写库，避免每个请求刷写数据库
	if rec.ExpiresAt.Sub(now) >= ttl/2 {
		return
	}
	maxAge := ttl * 4
	if maxAge < maxSessionAgeMin {
		maxAge = maxSessionAgeMin
	}
	capAt := rec.CreatedAt.Add(maxAge)
	if !capAt.After(rec.ExpiresAt) {
		return
	}
	nextExp := now.Add(ttl)
	if nextExp.After(capAt) {
		nextExp = capAt
	}
	if nextExp.Sub(rec.ExpiresAt) < time.Minute {
		return
	}
	if err := s.store.RenewSession(r.Context(), secret.Hash(rawToken), nextExp); err != nil {
		s.log.Warn("滑动续期网页会话失败", "err", err)
		return
	}
	s.setSessionCookie(w, rawToken, time.Until(nextExp), http.SameSiteLaxMode)
}

func (s *Server) requireSessionScope(next http.Handler, scope sessionScope) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie(sessionCookie)
		if err != nil || c.Value == "" {
			writeErr(w, http.StatusUnauthorized, "请先登录")
			return
		}
		rec, err := s.store.SessionDetails(r.Context(), secret.Hash(c.Value))
		if notFound(err) {
			writeErr(w, http.StatusUnauthorized, "登录已过期，请重新登录")
			return
		}
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		// 每个请求现查权限，角色或权限改动立即生效
		a, err := s.store.UserAccess(r.Context(), rec.User.ID)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		device := strings.HasPrefix(c.Value, deviceSessionPrefix)
		empAuth := strings.HasPrefix(c.Value, employeeAuthSessionPrefix)
		allowed := false
		switch scope {
		case sessionDeviceApproval:
			allowed = !rec.Limited && (device || empAuth || consoleAdmin(a))
		case sessionEmployeeAction, sessionMe:
			allowed = !rec.Limited && !device && (empAuth || consoleAdmin(a))
		default: // sessionAdmin
			allowed = !rec.Limited && !device && !empAuth && consoleAdmin(a)
		}
		if !allowed {
			writeErr(w, http.StatusForbidden, consoleDenied)
			return
		}
		if !device && !empAuth && !rec.Limited {
			s.maybeRenewSession(w, r, c.Value, rec)
		}
		next.ServeHTTP(w, r.WithContext(withUser(r.Context(), rec.User, a)))
	})
}

// requireScopedAdmin 仅允许网页完整管理会话（非受限、非 emp./device. 短期会话）
// 或 DSH 桌面端交互签发的接入令牌（client_kind == "dsh" && APIClientID == 0 && Legacy == "" && agent scope），
// 禁止第三方 API Client 令牌与 Legacy npm/key 令牌访问下放授权接口。
func (s *Server) requireScopedAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			p, ok := s.entPrincipal(w, r)
			if !ok {
				return
			}
			if p.ClientKind != store.ClientKindDSH || p.APIClientID > 0 || p.Legacy != "" || !p.Scopes.Has(rbac.ScopeAgent) {
				writeErr(w, http.StatusForbidden, "团队权限管理台仅限 DSH 桌面端交互令牌或网页控制台会话访问")
				return
			}
			s.recordTokenUse(r, p)
			next.ServeHTTP(w, r.WithContext(withUser(r.Context(), p.User, p.Access)))
			return
		}
		c, err := r.Cookie(sessionCookie)
		if err != nil || c.Value == "" {
			writeErr(w, http.StatusUnauthorized, "请先登录")
			return
		}
		rec, err := s.store.SessionDetails(r.Context(), secret.Hash(c.Value))
		if notFound(err) {
			writeErr(w, http.StatusUnauthorized, "登录已过期，请重新登录")
			return
		}
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		device := strings.HasPrefix(c.Value, deviceSessionPrefix)
		empAuth := strings.HasPrefix(c.Value, employeeAuthSessionPrefix)
		if rec.Limited || device || empAuth {
			writeErr(w, http.StatusForbidden, consoleDenied)
			return
		}
		a, err := s.store.UserAccess(r.Context(), rec.User.ID)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if !consoleAdmin(a) {
			grants, gerr := s.store.LoadScopedAdminGrants(r.Context(), rec.User.ID)
			if gerr != nil || len(grants) == 0 {
				writeErr(w, http.StatusForbidden, consoleDenied)
				return
			}
		}
		s.maybeRenewSession(w, r, c.Value, rec)
		next.ServeHTTP(w, r.WithContext(withUser(r.Context(), rec.User, a)))
	})
}

// requirePerm 要求拥有任一权限点（超级管理员总是通过）。须套在 requireUser 里面。
func (s *Server) requirePerm(codes ...string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !currentAccess(r).Has(codes...) {
				writeErr(w, http.StatusForbidden, "没有权限执行这个操作")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
