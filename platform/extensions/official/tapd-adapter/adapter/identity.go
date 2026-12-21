package tapdadapter

import (
	"encoding/json"
	"fmt"
	"strings"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

// ResolvedIdentity 记录一次「内功台员工 → TAPD 真实姓名」的对齐结果，供审计与工具返回使用。
type ResolvedIdentity struct {
	TAPDName string `json:"tapd_name"`
	Source   string `json:"source"` // explicit_map | name_fallback | personal_token
}

// UserMap 保存从内功台标识（idp_sub / username / email / sub）到 TAPD 真实姓名的映射，
// 同时支持精确匹配与小写不敏感兜底。
type UserMap struct {
	exact map[string]string
	lower map[string]string
}

// ParseUserMap 解析管理员配置的 JSON 映射表（如 {"wujian":"武建明"}）。
// 支持 string（JSON 文本）或 map[string]any（直接解码后的配置对象）。
func ParseUserMap(raw any) (*UserMap, error) {
	um := &UserMap{
		exact: map[string]string{},
		lower: map[string]string{},
	}
	if raw == nil {
		return um, nil
	}

	var entries map[string]string
	switch v := raw.(type) {
	case string:
		s := strings.TrimSpace(v)
		if s == "" {
			return um, nil
		}
		if err := json.Unmarshal([]byte(s), &entries); err != nil {
			return nil, fmt.Errorf("user_map 必须是合法 JSON 对象（如 {\"wujian\":\"武建明\"}）：%w", err)
		}
	case map[string]string:
		entries = v
	case map[string]any:
		entries = make(map[string]string, len(v))
		for k, val := range v {
			if str, ok := val.(string); ok {
				entries[k] = str
			} else if val != nil {
				return nil, fmt.Errorf("user_map[%q] 的值必须是字符串", k)
			}
		}
	default:
		return nil, fmt.Errorf("user_map 类型不支持：%T", raw)
	}

	for k, v := range entries {
		tk := strings.TrimSpace(k)
		tv := strings.TrimSpace(v)
		if tk == "" || tv == "" {
			continue
		}
		um.exact[tk] = tv
		um.lower[strings.ToLower(tk)] = tv
	}
	return um, nil
}

// Lookup 按顺序查找候选键（先精确匹配，再忽略大小写兜底）。
func (m *UserMap) Lookup(keys ...string) (string, bool) {
	if m == nil {
		return "", false
	}
	for _, k := range keys {
		tk := strings.TrimSpace(k)
		if tk == "" {
			continue
		}
		if val, ok := m.exact[tk]; ok && val != "" {
			return val, true
		}
		if val, ok := m.lower[strings.ToLower(tk)]; ok && val != "" {
			return val, true
		}
	}
	return "", false
}

// ParseDisabledUsers 解析已离职或禁用员工列表，支持 JSON 字符串数组或逗号/分号/换行分隔文本。
func ParseDisabledUsers(raw any) (map[string]struct{}, error) {
	out := map[string]struct{}{}
	if raw == nil {
		return out, nil
	}

	addItem := func(s string) {
		ns := strings.ToLower(strings.TrimSpace(s))
		if ns != "" {
			out[ns] = struct{}{}
		}
	}

	switch v := raw.(type) {
	case string:
		s := strings.TrimSpace(v)
		if s == "" {
			return out, nil
		}
		if strings.HasPrefix(s, "[") {
			var arr []string
			if err := json.Unmarshal([]byte(s), &arr); err != nil {
				return nil, fmt.Errorf("disabled_users JSON 数组解析失败：%w", err)
			}
			for _, item := range arr {
				addItem(item)
			}
			return out, nil
		}
		fields := strings.FieldsFunc(s, func(r rune) bool {
			return r == ',' || r == ';' || r == '，' || r == '；' || r == '\n' || r == '\r'
		})
		for _, item := range fields {
			addItem(item)
		}
		return out, nil
	case []string:
		for _, item := range v {
			addItem(item)
		}
		return out, nil
	case []any:
		for _, item := range v {
			if str, ok := item.(string); ok {
				addItem(str)
			}
		}
		return out, nil
	default:
		return nil, fmt.Errorf("disabled_users 类型不支持：%T", raw)
	}
}

func isUserDisabled(user sdk.User, disabled map[string]struct{}) bool {
	if len(disabled) == 0 {
		return false
	}
	for _, cand := range []string{user.Username, user.Email, user.IDPSub, user.ID} {
		nk := strings.ToLower(strings.TrimSpace(cand))
		if nk == "" {
			continue
		}
		if _, blocked := disabled[nk]; blocked {
			return true
		}
	}
	return false
}

// ResolveTAPDIdentity 执行严格的 Fail-Closed 身份对齐：
//  1. 拒绝系统令牌（System=true）；
//  2. 检查 disabled_users（命中 username / email / idp_sub / sub 即刻返回 CodeForbidden）；
//  3. 检查 user_map（按 idp_sub -> username -> email -> sub 顺序查找，支持大小写不敏感兜底）；
//  4. shared 模式下：仅当 allow_name_fallback==true 且 user.Name 非空时才回退到姓名，否则 Fail-Closed 返回 CodeForbidden；
//  5. user_secret 模式下：凭据属于员工个人，优先 user_map，未命中时使用 user.Name（或 username）作为显示名。
func ResolveTAPDIdentity(mode string, user sdk.User, userMap *UserMap, disabled map[string]struct{}, allowNameFallback bool) (*ResolvedIdentity, error) {
	if user.System {
		return nil, sdk.Errorf(sdk.CodeForbidden, "系统令牌不能执行需要员工身份的 TAPD 业务操作")
	}

	if isUserDisabled(user, disabled) {
		return nil, sdk.Errorf(sdk.CodeForbidden, "该员工在 TAPD 中已停用/离职，拒绝访问")
	}

	// 按 idp_sub -> username -> email -> sub(ID) 顺序查显式映射表
	if mapped, ok := userMap.Lookup(user.IDPSub, user.Username, user.Email, user.ID); ok {
		return &ResolvedIdentity{
			TAPDName: mapped,
			Source:   "explicit_map",
		}, nil
	}

	if mode == "user_secret" {
		if name := strings.TrimSpace(user.Name); name != "" {
			return &ResolvedIdentity{
				TAPDName: name,
				Source:   "personal_token",
			}, nil
		}
		if uname := strings.TrimSpace(user.Username); uname != "" {
			return &ResolvedIdentity{
				TAPDName: uname,
				Source:   "personal_token",
			}, nil
		}
		return &ResolvedIdentity{
			TAPDName: "",
			Source:   "personal_token",
		}, nil
	}

	// shared 模式：仅在显式开启 allow_name_fallback 且内功台姓名非空时兜底
	if allowNameFallback {
		if name := strings.TrimSpace(user.Name); name != "" {
			return &ResolvedIdentity{
				TAPDName: name,
				Source:   "name_fallback",
			}, nil
		}
	}

	displayUser := strings.TrimSpace(user.Username)
	if displayUser == "" {
		displayUser = strings.TrimSpace(user.Email)
	}
	if displayUser == "" {
		displayUser = strings.TrimSpace(user.ID)
	}
	return nil, sdk.Errorf(sdk.CodeForbidden, "当前员工（%s）尚未绑定 TAPD 账号，已按 Fail-Closed 策略拒绝访问", displayUser)
}
