package redmineadapter

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

// Redmine 用户状态常量（Redmine 源码 User::STATUS_*）。
const (
	redmineStatusActive     = 1
	redmineStatusRegistered = 2
	redmineStatusLocked     = 3
)

// ResolvedIdentity 记录一次「内功台用户 → 老系统 Redmine 用户」的对齐结果，方便审计与排障。
type ResolvedIdentity struct {
	Login  string `json:"redmine_login"`
	UserID int    `json:"redmine_user_id,omitempty"`
	Mail   string `json:"redmine_mail,omitempty"`
	Source string `json:"matched_by"` // explicit_map / email_lookup / username_match / personal_key
}

// IdentityResolver 实现面向老系统的三级 Fail-Closed 身份对齐：
//  1. 显式映射表（user_map）：按 idp_sub → sub → preferred_username → email 查表，解决“一人多号 / 用户名不一致”；
//  2. 唯一邮箱反查：查 Redmine /users.json，仅在精确匹配唯一账号时采信，多匹配直接拒权；
//  3. 可选同名兜底：默认关闭，仅在管理员显式开启 allow_username_match 时启用；
//
// 安全底线（Fail-Closed）：
//   - 无论走哪一级解析，最终都必须核验目标账号在 Redmine 中真实存在且 status == 1（活跃）；
//   - 若目标账号在老系统已被锁定/离职（status == 3），立刻返回 CodeForbidden，绝不回退为管理员身份执行。
type IdentityResolver struct {
	ttl time.Duration

	mu    sync.Mutex
	cache map[string]cachedUser
}

type cachedUser struct {
	user    *redmineUser
	expires time.Time
}

func NewIdentityResolver(ttl time.Duration) *IdentityResolver {
	return &IdentityResolver{ttl: ttl, cache: map[string]cachedUser{}}
}

// ParseUserMap 解析管理员配置的 JSON 异名映射表（如 {"alice":"legacy_emp_001"}），键统一小写去空格。
func ParseUserMap(raw string) (map[string]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return map[string]string{}, nil
	}
	var m map[string]string
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil, fmt.Errorf("user_map 必须是合法 JSON 对象（如 {\"alice\":\"legacy_emp_001\"}）：%w", err)
	}
	norm := make(map[string]string, len(m))
	for k, v := range m {
		nk := strings.ToLower(strings.TrimSpace(k))
		nv := strings.TrimSpace(v)
		if nk == "" || nv == "" {
			return nil, fmt.Errorf("user_map 中存在空的键或目标账号：%q -> %q", k, v)
		}
		norm[nk] = nv
	}
	return norm, nil
}

// Resolve 将内功台已验签的 ee_jwt 员工身份解析为 Redmine 中活跃的真实 login。
func (r *IdentityResolver) Resolve(ctx context.Context, rm *redmineClient, adminKey string, user sdk.User, userMap map[string]string, allowUsernameMatch bool) (*ResolvedIdentity, error) {
	if user.System {
		return nil, sdk.Errorf(sdk.CodeForbidden, "系统令牌不能执行需要员工身份的业务操作")
	}

	// Tier 1：显式映射表（优先级：idp_sub > sub > preferred_username > email）
	candidates := []string{user.IDPSub, user.ID, user.Username, user.Email}
	for _, key := range candidates {
		nk := strings.ToLower(strings.TrimSpace(key))
		if nk == "" {
			continue
		}
		if target, ok := userMap[nk]; ok {
			u, err := r.verifyActiveByLogin(ctx, rm, adminKey, target)
			if err != nil {
				return nil, err
			}
			return &ResolvedIdentity{Login: u.Login, UserID: u.ID, Mail: u.Mail, Source: "explicit_map"}, nil
		}
	}

	// Tier 2：企业邮箱精确反查（避免用户名不同，同时严防模糊匹配与重名邮箱）
	if email := strings.ToLower(strings.TrimSpace(user.Email)); email != "" {
		u, err := r.lookupByEmail(ctx, rm, adminKey, email)
		if err != nil {
			return nil, err
		}
		if u != nil {
			if err := ensureActiveRedmineUser(u); err != nil {
				return nil, err
			}
			return &ResolvedIdentity{Login: u.Login, UserID: u.ID, Mail: u.Mail, Source: "email_lookup"}, nil
		}
	}

	// Tier 3：可选同名兜底（默认关闭，防重名或回收账号串权）
	if allowUsernameMatch {
		if uname := strings.TrimSpace(user.Username); uname != "" {
			u, err := r.verifyActiveByLogin(ctx, rm, adminKey, uname)
			if err != nil {
				return nil, err
			}
			return &ResolvedIdentity{Login: u.Login, UserID: u.ID, Mail: u.Mail, Source: "username_match"}, nil
		}
	}

	return nil, sdk.Errorf(sdk.CodeForbidden,
		"当前账号（%s）未在 Redmine 中找到匹配用户，已拒绝访问；请联系管理员补充 user_map 映射或在 Redmine 中对齐企业邮箱",
		user.Username)
}

func (r *IdentityResolver) verifyActiveByLogin(ctx context.Context, rm *redmineClient, adminKey, login string) (*redmineUser, error) {
	login = strings.TrimSpace(login)
	if login == "" {
		return nil, sdk.Errorf(sdk.CodeForbidden, "映射目标 Redmine 账号为空")
	}
	u, err := r.findUser(ctx, rm, adminKey, "login:"+strings.ToLower(login), login, func(cand redmineUser) bool {
		return strings.EqualFold(strings.TrimSpace(cand.Login), login)
	})
	if err != nil {
		return nil, err
	}
	if u == nil {
		return nil, sdk.Errorf(sdk.CodeForbidden, "映射的 Redmine 账号（%s）不存在，已拒绝访问", login)
	}
	if err := ensureActiveRedmineUser(u); err != nil {
		return nil, err
	}
	return u, nil
}

func (r *IdentityResolver) lookupByEmail(ctx context.Context, rm *redmineClient, adminKey, email string) (*redmineUser, error) {
	return r.findUser(ctx, rm, adminKey, "email:"+email, email, func(cand redmineUser) bool {
		return strings.EqualFold(strings.TrimSpace(cand.Mail), email)
	})
}

func (r *IdentityResolver) findUser(ctx context.Context, rm *redmineClient, adminKey, cacheKey, query string, match func(redmineUser) bool) (*redmineUser, error) {
	fullKey := rm.baseURL + "|" + cacheKey
	if r.ttl > 0 {
		r.mu.Lock()
		if item, ok := r.cache[fullKey]; ok && time.Now().Before(item.expires) {
			r.mu.Unlock()
			return item.user, nil
		}
		r.mu.Unlock()
	}

	users, err := rm.searchUsers(ctx, adminKey, query)
	if err != nil {
		return nil, err
	}
	var matched []redmineUser
	for _, cand := range users {
		if match(cand) {
			matched = append(matched, cand)
		}
	}
	if len(matched) > 1 {
		return nil, sdk.Errorf(sdk.CodeForbidden, "Redmine 中存在多个匹配账号（查询：%s），为防串权已拒绝访问；请管理员在 user_map 中显式绑定", query)
	}
	var found *redmineUser
	if len(matched) == 1 {
		cp := matched[0]
		found = &cp
	}
	if r.ttl > 0 && found != nil {
		r.mu.Lock()
		r.cache[fullKey] = cachedUser{user: found, expires: time.Now().Add(r.ttl)}
		r.mu.Unlock()
	}
	return found, nil
}

func ensureActiveRedmineUser(u *redmineUser) error {
	if u == nil || strings.TrimSpace(u.Login) == "" {
		return sdk.Errorf(sdk.CodeForbidden, "未找到有效的 Redmine 账号")
	}
	if u.Status != redmineStatusActive {
		return sdk.Errorf(sdk.CodeForbidden, "你在 Redmine 中的账号（%s）已被锁定或未激活（status=%d），已拒绝访问", u.Login, u.Status)
	}
	return nil
}
