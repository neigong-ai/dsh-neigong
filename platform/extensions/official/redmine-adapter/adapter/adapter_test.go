package redmineadapter

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

func newMockRedmine(t *testing.T, users []redmineUser) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Redmine-API-Key") != "admin-key" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/users.json" {
			if r.URL.Query().Get("status") != "*" {
				http.Error(w, `{"errors":["Status cannot be blank"]}`, http.StatusUnprocessableEntity)
				return
			}
			q := strings.ToLower(r.URL.Query().Get("name"))
			var out []redmineUser
			for _, u := range users {
				if strings.Contains(strings.ToLower(u.Login), q) || strings.Contains(strings.ToLower(u.Mail), q) {
					out = append(out, u)
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"users": out, "total_count": len(out)})
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(ts.Close)
	return ts
}

func TestIdentityResolver(t *testing.T) {
	ts := newMockRedmine(t, []redmineUser{
		{ID: 1, Login: "legacy_emp_001", Mail: "alice@acme.local", Status: redmineStatusActive},
		{ID: 2, Login: "legacy_emp_002", Mail: "bob@acme.local", Status: redmineStatusActive},
		{ID: 3, Login: "legacy_resigned_005", Mail: "eve@acme.local", Status: redmineStatusLocked},
		{ID: 4, Login: "dup_a", Mail: "shared@acme.local", Status: redmineStatusActive},
		{ID: 5, Login: "dup_b", Mail: "shared@acme.local", Status: redmineStatusActive},
	})
	rm, err := newRedmineClient(ts.URL, ts.Client())
	if err != nil {
		t.Fatal(err)
	}
	res := NewIdentityResolver(0)
	umap, err := ParseUserMap(`{"alice":"legacy_emp_001","eve":"legacy_resigned_005","ghost":"missing_login"}`)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// 1. 显式映射命中在职账号
	got, err := res.Resolve(ctx, rm, "admin-key", sdk.User{ID: "10", Username: "alice", Email: "alice@acme.local"}, umap, false)
	if err != nil || got.Login != "legacy_emp_001" || got.Source != "explicit_map" {
		t.Fatalf("explicit map: got=%+v err=%v", got, err)
	}

	// 2. 未在映射表，但企业邮箱唯一命中在职账号
	got, err = res.Resolve(ctx, rm, "admin-key", sdk.User{ID: "11", Username: "bob", Email: "bob@acme.local"}, umap, false)
	if err != nil || got.Login != "legacy_emp_002" || got.Source != "email_lookup" {
		t.Fatalf("email lookup: got=%+v err=%v", got, err)
	}

	// 3. 即使在显式映射表里，但 Redmine 里已锁定/离职 -> 必须拒绝，绝不放行
	if got, err := res.Resolve(ctx, rm, "admin-key", sdk.User{ID: "12", Username: "eve", Email: "eve@acme.local"}, umap, false); err == nil {
		t.Fatalf("locked user must be rejected, got=%+v", got)
	}

	// 4. 邮箱匹配到多个账号 -> 防串权必须拒绝
	if got, err := res.Resolve(ctx, rm, "admin-key", sdk.User{ID: "13", Username: "dup", Email: "shared@acme.local"}, umap, false); err == nil {
		t.Fatalf("ambiguous email must be rejected, got=%+v", got)
	}

	// 5. 未映射且邮箱无匹配 -> Fail-Closed 拒绝
	if got, err := res.Resolve(ctx, rm, "admin-key", sdk.User{ID: "14", Username: "frank", Email: "frank@acme.local"}, umap, false); err == nil {
		t.Fatalf("unmapped user must be rejected, got=%+v", got)
	}

	// 6. 映射到不存在的 Redmine 账号 -> 拒绝
	if got, err := res.Resolve(ctx, rm, "admin-key", sdk.User{ID: "15", Username: "ghost"}, umap, false); err == nil {
		t.Fatalf("missing target login must be rejected, got=%+v", got)
	}

	// 7. 系统令牌禁止冒充业务员工调用
	if got, err := res.Resolve(ctx, rm, "admin-key", sdk.User{ID: "system", System: true}, umap, true); err == nil {
		t.Fatalf("system token must be rejected, got=%+v", got)
	}
}
