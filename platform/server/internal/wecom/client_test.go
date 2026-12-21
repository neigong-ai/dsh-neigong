package wecom

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestDirectoryFullAndSimpleFallback(t *testing.T) {
	simpleMode := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cgi-bin/gettoken":
			if r.URL.Query().Get("corpid") != "ww_corp_1" || r.URL.Query().Get("corpsecret") != "sec_top_secret" {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40001, "errmsg": "invalid credential"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "errmsg": "ok", "access_token": "tok_123", "expires_in": 7200})
		case "/cgi-bin/department/list":
			if r.URL.Query().Get("access_token") != "tok_123" {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40014, "errmsg": "invalid access_token"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"department": []map[string]any{
					{"id": 1, "name": "瀚海数据", "parentid": 0},
					{"id": 2, "name": "研发中心", "parentid": 1},
					{"id": 3, "name": "数据库内核部", "parentid": 2},
				},
			})
		case "/cgi-bin/user/list":
			if simpleMode {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": CodeNoAPIAuth, "errmsg": "api forbidden"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"userlist": []map[string]any{
					{"userid": "WuJianMing", "name": "武建明", "biz_mail": "wujian@vastdb.cn", "department": []int{3}, "main_department": 3, "status": 1, "enable": 1},
					{"userid": "ZhaoGang", "name": "赵刚", "email": "zhaogang@vastdb.cn", "department": []int{3}, "status": 5, "enable": 0},
					{"userid": "wujianming", "name": "重复大小写", "department": []int{3}, "status": 1},
				},
			})
		case "/cgi-bin/user/simplelist":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"userlist": []map[string]any{
					{"userid": "LinXi", "name": "林溪", "department": []int{2}},
				},
			})
		case "/cgi-bin/user/get":
			uid := r.URL.Query().Get("userid")
			switch uid {
			case "WuJianMing":
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "userid": "WuJianMing", "status": 1, "enable": 1})
			case "GoneUser":
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": CodeUserIDNotFound, "errmsg": "userid not found"})
			case "OutOfScopeUser":
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": CodeNoDeptAuth, "errmsg": "no privilege"})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "userid": uid, "status": 2, "enable": 0})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cl := NewClient(srv.URL, "ww_corp_1", "sec_top_secret", srv.Client())
	dir, err := cl.Directory(context.Background(), 0)
	if err != nil {
		t.Fatalf("Directory failed: %v", err)
	}
	if len(dir.Users) != 2 {
		t.Fatalf("expected 2 deduplicated users, got %d: %+v", len(dir.Users), dir.Users)
	}
	if got := dir.DepartmentPath(3); got != "研发中心 / 数据库内核部" {
		t.Fatalf("unexpected department path: %q", got)
	}
	if dir.Users[0].Disabled() || !dir.Users[1].Disabled() {
		t.Fatalf("unexpected Disabled() flags: %+v", dir.Users)
	}
	if dir.Users[0].PrimaryEmail() != "wujian@vastdb.cn" {
		t.Fatalf("expected biz_mail wujian@vastdb.cn, got %q", dir.Users[0].PrimaryEmail())
	}

	// 验证 48002 时自动回退 user/simplelist
	simpleMode = true
	dir2, err := cl.Directory(context.Background(), 0)
	if err != nil {
		t.Fatalf("Directory simplelist fallback failed: %v", err)
	}
	if len(dir2.Users) != 1 || dir2.Users[0].UserID != "LinXi" || dir2.Users[0].Disabled() {
		t.Fatalf("unexpected simplelist fallback users: %+v", dir2.Users)
	}

	// 验证 UserState
	st, err := cl.UserState(context.Background(), "WuJianMing")
	if err != nil || st != UserActive {
		t.Fatalf("expected UserActive, got %v err=%v", st, err)
	}
	st, err = cl.UserState(context.Background(), "GoneUser")
	if err != nil || st != UserGone {
		t.Fatalf("expected UserGone, got %v err=%v", st, err)
	}
	st, err = cl.UserState(context.Background(), "OutOfScopeUser")
	if err != nil || st != UserOutOfScope {
		t.Fatalf("expected UserOutOfScope, got %v err=%v", st, err)
	}

	// 验证传输错误绝不泄露 corpsecret
	bad := NewClient("http://127.0.0.1:1", "ww_corp_1", "SUPER_SECRET_SHOULD_NOT_LEAK", &http.Client{})
	_, err = bad.AccessToken(context.Background())
	if err == nil {
		t.Fatalf("expected connection error")
	}
	if strings.Contains(err.Error(), "SUPER_SECRET_SHOULD_NOT_LEAK") {
		t.Fatalf("corpsecret leaked in error: %v", err)
	}
}

func TestAccessTokenCachedAcrossUserStateCalls(t *testing.T) {
	var tokenFetches atomic.Int32
	var forceExpired atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cgi-bin/gettoken":
			n := tokenFetches.Add(1)
			tok := "tok_v1"
			if n > 1 {
				tok = "tok_v2"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "errmsg": "ok", "access_token": tok, "expires_in": 7200})
		case "/cgi-bin/department/list":
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "department": []map[string]any{{"id": 1, "name": "研发部", "parentid": 0}}})
		case "/cgi-bin/user/list":
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "userlist": []map[string]any{{"userid": "u1", "name": "张三", "department": []int{1}, "status": 1}}})
		case "/cgi-bin/user/get":
			if forceExpired.Load() && r.URL.Query().Get("access_token") == "tok_v1" {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": CodeExpiredToken, "errmsg": "access_token expired"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "userid": r.URL.Query().Get("userid"), "status": 1, "enable": 1})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cl := NewClient(srv.URL, "ww_corp_1", "sec_1", srv.Client())
	if _, err := cl.Directory(context.Background(), 0); err != nil {
		t.Fatalf("Directory failed: %v", err)
	}
	for i := 0; i < 10; i++ {
		st, err := cl.UserState(context.Background(), "u1")
		if err != nil || st != UserActive {
			t.Fatalf("UserState[%d] failed: st=%v err=%v", i, st, err)
		}
	}
	if got := tokenFetches.Load(); got != 1 {
		t.Fatalf("expected exactly 1 /cgi-bin/gettoken call across Directory + 10 UserState calls, got %d", got)
	}

	// Simulate WeCom returning 42001 expired token -> must auto-invalidate and refresh once
	forceExpired.Store(true)
	st, err := cl.UserState(context.Background(), "u1")
	if err != nil || st != UserActive {
		t.Fatalf("UserState after 42001 refresh failed: st=%v err=%v", st, err)
	}
	if got := tokenFetches.Load(); got != 2 {
		t.Fatalf("expected token refresh count=2 after 42001, got %d", got)
	}
}
