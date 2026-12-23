package api

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

type rateWindow struct {
	start time.Time
	count int
}

// ipRate 是按 IP 的固定窗口限流（每分钟 limit 次）。
type ipRate struct {
	mu    sync.Mutex
	limit int
	items map[string]*rateWindow
}

func newIPRate(limit int) *ipRate { return &ipRate{limit: limit, items: map[string]*rateWindow{}} }

// 发起登录与轮询分开限流。轮询的单设备速度由 slow_down 约束，这里只防滥用：
// 公司内网常常多人共用一个出口 IP，额度要够几十台设备同时按 5 秒间隔轮询。
const (
	deviceCodePerMinute  = 30
	deviceTokenPerMinute = 600
)

func (l *ipRate) allow(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	w := l.items[ip]
	if w == nil || now.Sub(w.start) >= time.Minute {
		if len(l.items) > 10000 {
			// 顺手清掉过期窗口，防止 map 无限增长
			for k, v := range l.items {
				if now.Sub(v.start) >= time.Minute {
					delete(l.items, k)
				}
			}
		}
		l.items[ip] = &rateWindow{start: now, count: 1}
		return true
	}
	if w.count >= l.limit {
		return false
	}
	w.count++
	return true
}

func writeDeviceErr(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

type deviceCodeReq struct {
	ClientName     string   `json:"client_name"`
	ClientOS       string   `json:"client_os"`
	ClientVersion  string   `json:"client_version"`
	Scopes         []string `json:"scopes"`
	ConnectionLink bool     `json:"connection_link"`
	// 「开始使用」页的接入码：带上后这次登录会出现在那个页面上
	SetupCode string `json:"setup_code"`
	// 客户端声明自己会刷新令牌。只有声明了、并且管理员开了「令牌刷新」，才签短令牌 + 刷新令牌；
	// 旧版本的接入应用不认识刷新令牌，不声明就照旧拿一枚长期滑动令牌
	Refresh bool `json:"refresh"`
}

func cleanClientField(v string, max int) string {
	v = strings.TrimSpace(v)
	v = strings.Map(func(r rune) rune {
		if r < 32 || r == 127 {
			return -1
		}
		return r
	}, v)
	r := []rune(v)
	if len(r) > max {
		r = r[:max]
	}
	return string(r)
}

func validDeviceScopes(scopes []string) bool {
	seen := map[string]bool{}
	for _, scope := range scopes {
		if seen[scope] {
			return false
		}
		seen[scope] = true
		switch scope {
		case rbac.ScopeModels, rbac.ScopeRegistryRead, rbac.ScopeRegistryPublish, rbac.ScopeHub, rbac.ScopeConnections, rbac.ScopeAgent:
		default:
			return false
		}
	}
	return true
}

func (s *Server) handleDeviceCode(w http.ResponseWriter, r *http.Request) {
	if !s.deviceCodeRate.allow(clientIP(r)) {
		writeDeviceErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	var req deviceCodeReq
	if !readJSON(w, r, &req) {
		return
	}
	if len(req.Scopes) == 0 {
		req.Scopes = []string{rbac.ScopeModels, rbac.ScopeRegistryRead, rbac.ScopeHub, rbac.ScopeConnections, rbac.ScopeAgent}
	}
	if !validDeviceScopes(req.Scopes) {
		writeErr(w, http.StatusBadRequest, "scope 不受支持")
		return
	}
	if !s.validSetupCode(req.SetupCode) {
		writeErr(w, http.StatusBadRequest, setupCodeExpired)
		return
	}
	plain := secret.Token()
	d := &store.DeviceCode{
		UserCode: store.NewUserCode(), ClientName: cleanClientField(req.ClientName, 128),
		ClientOS: cleanClientField(req.ClientOS, 64), ClientVersion: cleanClientField(req.ClientVersion, 64),
		ClientIP: clientIP(r), Scopes: strings.Join(req.Scopes, ","), Status: "pending", ExpiresAt: time.Now().UTC().Add(10 * time.Minute).Truncate(time.Millisecond),
		ConnectionLink: req.ConnectionLink && req.SetupCode == "", Refresh: req.Refresh,
	}
	if err := s.store.CreateDeviceCode(r.Context(), d, secret.Hash(plain)); err != nil {
		s.internalErr(w, r, err)
		return
	}
	if req.SetupCode != "" {
		s.setupCodes.attach(req.SetupCode, d.UserCode)
	}
	uri := s.publicBase(r) + "/device"
	writeJSON(w, http.StatusOK, map[string]any{
		"device_code": plain, "user_code": store.FormatUserCode(d.UserCode), "verification_uri": uri,
		"verification_uri_complete": uri + "?code=" + store.FormatUserCode(d.UserCode),
		"interval":                  d.IntervalSeconds, "expires_in": 600,
		"connection_link": d.ConnectionLink,
	})
}

// deviceGrant 是批准设备登录时封存起来、客户端领取时交出的一对令牌。不刷新的登录只有访问令牌。
type deviceGrant struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token,omitempty"`
}

// openDeviceGrant 解开批准时封存的令牌。这次升级之前批准的登录里封的是裸的访问令牌，照旧认。
func openDeviceGrant(sealed []byte) deviceGrant {
	var g deviceGrant
	if err := json.Unmarshal(sealed, &g); err == nil && g.AccessToken != "" {
		return g
	}
	return deviceGrant{AccessToken: string(sealed)}
}

// deviceTokenResponse 是设备登录的最终响应。后四个字段只在签了刷新令牌时才有。
type deviceTokenResponse struct {
	AccessToken      string          `json:"access_token"`
	Scopes           []string        `json:"scopes"`
	User             deviceTokenUser `json:"user"`
	ExpiresAt        *time.Time      `json:"expires_at"`
	TokenType        string          `json:"token_type,omitempty"`
	ExpiresIn        int64           `json:"expires_in,omitempty"`
	RefreshToken     string          `json:"refresh_token,omitempty"`
	RefreshExpiresIn int64           `json:"refresh_expires_in,omitempty"`
}

type deviceTokenUser struct {
	Username   string `json:"username"`
	Department string `json:"department"`
}

func (s *Server) handleDeviceToken(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.deviceTokenRate.allow(clientIP(r)) {
		writeDeviceErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	var req struct {
		DeviceCode     string `json:"device_code"`
		ConnectionCode string `json:"connection_code"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if req.DeviceCode == "" && req.ConnectionCode == "" {
		writeDeviceErr(w, http.StatusBadRequest, "invalid_request")
		return
	}
	var d *store.DeviceCode
	var err error
	if req.ConnectionCode != "" {
		d, err = s.store.DeviceByConnectionHash(r.Context(), secret.Hash(req.ConnectionCode))
	} else {
		d, err = s.store.DeviceByHash(r.Context(), secret.Hash(req.DeviceCode))
	}
	if err != nil {
		writeDeviceErr(w, http.StatusBadRequest, "expired_token")
		return
	}
	if req.ConnectionCode != "" && req.DeviceCode != "" && d.DeviceHash != secret.Hash(req.DeviceCode) {
		writeDeviceErr(w, http.StatusBadRequest, "expired_token")
		return
	}
	if d.ExpiresAt.Before(time.Now()) {
		writeDeviceErr(w, http.StatusBadRequest, "expired_token")
		return
	}
	if d.ConnectionLink && req.ConnectionCode == "" {
		writeDeviceErr(w, http.StatusBadRequest, "connection_link_required")
		return
	}
	switch d.Status {
	case "denied":
		writeDeviceErr(w, http.StatusBadRequest, "access_denied")
		return
	case "consumed":
		writeDeviceErr(w, http.StatusBadRequest, "expired_token")
		return
	case "pending":
		slow, err := s.store.PollDevice(r.Context(), d.UserCode, time.Duration(d.IntervalSeconds)*time.Second)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if slow {
			writeDeviceErr(w, http.StatusBadRequest, "slow_down")
		} else {
			writeDeviceErr(w, http.StatusBadRequest, "authorization_pending")
		}
		return
	}
	sealed, err := s.store.ConsumeDevice(r.Context(), d.UserCode)
	if err != nil {
		writeDeviceErr(w, http.StatusBadRequest, "expired_token")
		return
	}
	opened, err := s.box.Open(sealed)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	grant := openDeviceGrant(opened)
	t, err := s.store.ActiveAccessToken(r.Context(), secret.Hash(grant.AccessToken))
	if notFound(err) {
		writeDeviceErr(w, http.StatusBadRequest, "expired_token")
		return
	}
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.demoStat("ent_connect", t.Username)
	resp := deviceTokenResponse{
		AccessToken: grant.AccessToken, Scopes: strings.Split(d.Scopes, ","),
		User: deviceTokenUser{Username: t.Username, Department: t.Department}, ExpiresAt: t.ExpiresAt,
	}
	if grant.RefreshToken != "" {
		resp.TokenType = "Bearer"
		if t.ExpiresAt != nil {
			resp.ExpiresIn = secondsUntil(*t.ExpiresAt)
		}
		resp.RefreshToken = grant.RefreshToken
		if t.RefreshExpiresAt != nil {
			resp.RefreshExpiresIn = secondsUntil(*t.RefreshExpiresAt)
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleDeviceInfo(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	d, err := s.store.DeviceByUserCode(r.Context(), r.PathValue("user_code"))
	if err != nil || d.ExpiresAt.Before(time.Now()) {
		writeErr(w, http.StatusNotFound, "确认码不存在或已过期")
		return
	}
	status := d.Status
	if status == "approved" || status == "consumed" {
		if d.UserID == nil || *d.UserID != currentUser(r).ID {
			writeErr(w, http.StatusNotFound, "确认码不存在或已过期")
			return
		}
		status = "approved"
	}
	link := ""
	if d.Status == "approved" && len(d.ConnectionSealed) > 0 && !sessionLimited(r) {
		plain, err := s.box.Open(d.ConnectionSealed)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		link = s.deviceConnectionLink(r, d.UserCode, string(plain))
	}
	replace := false
	if status == "pending" && d.ClientName != "" {
		tokens, err := s.store.ListUserTokens(r.Context(), currentUser(r).ID)
		if err == nil {
			for _, t := range tokens {
				if t.Source == "device" && t.ClientName == d.ClientName && t.RevokedAt == nil {
					replace = true
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"user_code": store.FormatUserCode(d.UserCode), "client_name": d.ClientName, "client_os": d.ClientOS,
		"client_version": d.ClientVersion, "client_ip": d.ClientIP, "scopes": strings.Split(d.Scopes, ","),
		"expires_at": d.ExpiresAt, "replace_existing": replace, "status": status, "connection_link": link,
	})
}

func (s *Server) handleDeviceApprove(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.requireFullSession(w, r) {
		return
	}
	if s.opts.DemoSite != nil && s.opts.DemoSite.TrialCodeRequired {
		if u := currentUser(r); u != nil && strings.EqualFold(u.Username, strings.TrimSpace(s.opts.DemoSite.Username)) {
			writeErr(w, http.StatusForbidden, "体验站桌面端请使用体验口令登录（微信扫码获取）")
			return
		}
	}
	d, err := s.store.DeviceByUserCode(r.Context(), r.PathValue("user_code"))
	if err != nil || d.Status != "pending" || d.ExpiresAt.Before(time.Now()) {
		writeErr(w, http.StatusBadRequest, "确认码不存在、已处理或已过期")
		return
	}
	var req struct {
		Approve bool `json:"approve"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if !req.Approve {
		if err := s.store.DenyDevice(r.Context(), d.UserCode); err != nil {
			s.internalErr(w, r, err)
			return
		}
		s.audit(r, "device.deny", store.FormatUserCode(d.UserCode), map[string]any{"client_name": d.ClientName})
		writeJSON(w, http.StatusOK, map[string]any{"status": "denied"})
		return
	}
	plain := accessTokenPrefix + secret.Token()
	settings, err := s.appSettings(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	days := settings.Connect.DeviceTokenDays
	now := time.Now().UTC()
	t := &store.AccessToken{Name: d.ClientName, Prefix: plain[:12], MonthlyTokenLimit: nil}
	grant := deviceGrant{AccessToken: plain}
	approval := store.DeviceApproval{}
	withRefresh := d.Refresh && settings.Connect.RefreshTokens
	if withRefresh {
		// 短访问令牌 + 刷新令牌，不再滑动续期。刷新令牌每轮换一次重新计时，但这次登录最多续 180 天，
		// 到期要重新在浏览器里确认。
		accessExpires := now.Add(time.Duration(settings.Connect.RefreshAccessMinutes) * time.Minute).Truncate(time.Millisecond)
		familyExpiry := now.Add(refreshFamilyTTL).Truncate(time.Millisecond)
		refreshExpiry := now.AddDate(0, 0, days).Truncate(time.Millisecond)
		if refreshExpiry.After(familyExpiry) {
			refreshExpiry = familyExpiry
		}
		grant.RefreshToken = refreshTokenPrefix + secret.Token()
		t.ExpiresAt, t.RefreshExpiresAt = &accessExpires, &refreshExpiry
		approval.Refresh = &store.RefreshToken{
			SecretHash: secret.Hash(grant.RefreshToken), ExpiresAt: refreshExpiry, FamilyExpiresAt: familyExpiry,
		}
	} else {
		expires := now.AddDate(0, 0, days).Truncate(time.Millisecond)
		t.ExpiresAt, t.SlidingDays = &expires, &days
	}
	payload, err := json.Marshal(grant)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	sealed, err := s.box.Seal(payload)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	session, err := r.Cookie(sessionCookie)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, "请重新登录")
		return
	}
	approval.SessionHash = secret.Hash(session.Value)
	link := ""
	if d.ConnectionLink {
		code := secret.Token()
		approval.ConnectionHash = secret.Hash(code)
		approval.ConnectionSealed, err = s.box.Seal([]byte(code))
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		link = s.deviceConnectionLink(r, d.UserCode, code)
	}
	if err := s.store.ApproveDevice(r.Context(), d.UserCode, currentUser(r).ID, t, secret.Hash(plain), sealed, approval); err != nil {
		if notFound(err) {
			writeErr(w, http.StatusConflict, "登录或设备授权状态已改变，请刷新后重试")
			return
		}
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, "device.approve", store.FormatUserCode(d.UserCode), map[string]any{"client_name": d.ClientName, "token_id": t.ID, "refresh": withRefresh})
	writeJSON(w, http.StatusOK, map[string]any{"status": "approved", "connection_link": link})
}

func (s *Server) deviceConnectionLink(r *http.Request, device, code string) string {
	params := url.Values{"server": {s.publicBase(r)}, "device": {store.FormatUserCode(device)}, "code": {code}}
	return "dsh://connect?" + params.Encode()
}

func (s *Server) handleAgentLogout(w http.ResponseWriter, r *http.Request) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "缺少接入令牌", "code": tokenInvalid})
		return
	}
	p, err := s.resolveBearer(r.Context(), token, clientIP(r), r.Header.Get("X-Ent-Client"), r.Header.Get("X-Ent-Host"))
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "接入令牌无效", "code": tokenInvalid})
		return
	}
	if p.TokenID > 0 {
		if err := s.store.RevokeToken(r.Context(), p.TokenID); err != nil {
			s.internalErr(w, r, err)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}
