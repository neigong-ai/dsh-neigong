package tapdadapter

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

type recordedRequest struct {
	Method      string
	Path        string
	Query       url.Values
	AuthHeader  string
	ContentType string
	RawBody     string
	Form        url.Values
}

func makeDevJWT(t *testing.T, claims map[string]any) string {
	t.Helper()
	head, _ := json.Marshal(map[string]string{"alg": "none"})
	body, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(head) + "." + base64.RawURLEncoding.EncodeToString(body) + ".sig"
}

func callMCPTool(t *testing.T, handler http.Handler, claims map[string]any, cfg map[string]any, sharedCred, personalCred, toolName string, args map[string]any) (text string, isError bool, errCode string) {
	t.Helper()
	payload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": args,
		},
	}
	rawReq, _ := json.Marshal(payload)
	req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(rawReq))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+makeDevJWT(t, claims))
	if sharedCred != "" {
		req.Header.Set(sdk.HeaderShared, sharedCred)
	}
	if personalCred != "" {
		req.Header.Set(sdk.HeaderCredential, personalCred)
	}
	if cfg != nil {
		rawCfg, _ := json.Marshal(cfg)
		req.Header.Set(sdk.HeaderConfig, base64.StdEncoding.EncodeToString(rawCfg))
	}

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected HTTP 200 from /mcp, got %d: %s", rr.Code, rr.Body.String())
	}

	var rpcResp struct {
		Result struct {
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
			Meta    map[string]struct {
				Code string `json:"code"`
			} `json:"_meta"`
		} `json:"result"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &rpcResp); err != nil {
		t.Fatalf("unmarshal rpc response: %v (body=%s)", err, rr.Body.String())
	}
	if rpcResp.Error != nil {
		t.Fatalf("unexpected JSON-RPC error: %+v", rpcResp.Error)
	}
	if len(rpcResp.Result.Content) > 0 {
		text = rpcResp.Result.Content[0].Text
	}
	isError = rpcResp.Result.IsError
	if meta, ok := rpcResp.Result.Meta[sdk.MetaError]; ok {
		errCode = meta.Code
	}
	return text, isError, errCode
}

func newMockTAPDServer(t *testing.T, expectedAuth string) (*httptest.Server, *[]recordedRequest, *sync.Mutex) {
	t.Helper()
	var mu sync.Mutex
	var recorded []recordedRequest

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(r.Body)
		form, _ := url.ParseQuery(string(rawBody))
		mu.Lock()
		recorded = append(recorded, recordedRequest{
			Method:      r.Method,
			Path:        r.URL.Path,
			Query:       r.URL.Query(),
			AuthHeader:  r.Header.Get("Authorization"),
			ContentType: r.Header.Get("Content-Type"),
			RawBody:     string(rawBody),
			Form:        form,
		})
		mu.Unlock()

		if expectedAuth != "" && r.Header.Get("Authorization") != expectedAuth {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": 0, "info": "unauthorized"})
			return
		}

		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/bugs":
			if r.URL.Query().Get("id") == "1139701375001001" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": 1,
					"info":   "success",
					"data": map[string]any{
						"Bug": map[string]any{
							"id":            "1139701375001001",
							"workspace_id":  "39701375",
							"title":         "登录页偶发 502",
							"status":        "in_progress",
							"severity":      "serious",
							"current_owner": "武建明;张三;",
							"description":   `<p>复现截图：<img src="/tfl/captures/2026-12/screen1.png" alt="s1" /><img src='/tfl/captures/2026-12/screen2.jpg?v=1&amp;w=800'></p>`,
						},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 1,
				"info":   "success",
				"data": []map[string]any{
					{
						"Bug": map[string]any{
							"id":            "1139701375001001",
							"workspace_id":  "39701375",
							"title":         "登录页偶发 502",
							"status":        "in_progress",
							"severity":      "serious",
							"current_owner": "武建明;",
						},
					},
					{
						"Bug": map[string]any{
							"id":            "1139701375001002",
							"workspace_id":  "39701375",
							"title":         "导出 CSV 乱码",
							"status":        "new",
							"severity":      "normal",
							"current_owner": "武建明; 李四 ;",
						},
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/comments":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 1,
				"info":   "success",
				"data": []map[string]any{
					{
						"Comment": map[string]any{
							"id":          "9001",
							"entry_type":  "bug",
							"entry_id":    "1139701375001001",
							"author":      "测试同学",
							"description": `<p>补充日志截图 <img src="/tfl/captures/2026-12/comment_log.png"></p>`,
						},
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/stories":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 1,
				"info":   "success",
				"data": []map[string]any{
					{
						"Story": map[string]any{
							"id":     "2001",
							"name":   "支持 SSO 单点登录",
							"owner":  "武建明;",
							"status": "planning",
						},
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/iterations":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 1,
				"info":   "success",
				"data": []map[string]any{
					{
						"Iteration": map[string]any{
							"id":        "3001",
							"name":      "2026-Q4-Sprint2",
							"status":    "open",
							"startdate": "2026-12-01",
							"enddate":   "2026-12-31",
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/comments":
			if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"status": 0, "info": "must be form-urlencoded"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 1,
				"info":   "success",
				"data": map[string]any{
					"Comment": map[string]any{
						"id":           "9002",
						"workspace_id": form.Get("workspace_id"),
						"entry_type":   form.Get("entry_type"),
						"entry_id":     form.Get("entry_id"),
						"author":       form.Get("author"),
						"description":  form.Get("description"),
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bugs":
			if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"status": 0, "info": "must be form-urlencoded"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 1,
				"info":   "success",
				"data": map[string]any{
					"Bug": map[string]any{
						"id":            form.Get("id"),
						"workspace_id":  form.Get("workspace_id"),
						"status":        form.Get("status"),
						"current_owner": form.Get("current_owner") + ";",
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(ts.Close)
	return ts, &recorded, &mu
}

func TestSharedModeIdentityAndTools(t *testing.T) {
	ts, recorded, mu := newMockTAPDServer(t, "Bearer secret-tapd-token")
	ext := buildExtension("official/tapd", "shared", sdk.Options{
		Insecure: true,
		HTTP:     ts.Client(),
	})
	h := ext.Handler()

	cfg := map[string]any{
		"base_url":             ts.URL,
		"default_workspace_id": "39701375",
		"user_map":             `{"wujian":"武建明","zhaogang":"赵刚"}`,
		"disabled_users":       `["zhaogang","resigned@acme.local"]`,
		"allow_name_fallback":  false,
	}

	wujianClaims := map[string]any{
		"sub":                "u-1001",
		"preferred_username": "wujian",
		"name":               "武建明",
		"email":              "wujian@acme.local",
		"idp_sub":            "idp-wujian",
	}

	// 1. whoami: wujian maps to 武建明, never leaks token
	t.Run("whoami_mapped_user", func(t *testing.T) {
		text, isErr, code := callMCPTool(t, h, wujianClaims, cfg, "secret-tapd-token", "", "whoami", map[string]any{})
		if isErr || code != "" {
			t.Fatalf("unexpected error: isErr=%v code=%s text=%s", isErr, code, text)
		}
		if strings.Contains(text, "secret-tapd-token") {
			t.Fatalf("whoami must never leak token: %s", text)
		}
		var out map[string]any
		if err := json.Unmarshal([]byte(text), &out); err != nil {
			t.Fatal(err)
		}
		if out["tapd_name"] != "武建明" || out["source"] != "explicit_map" || out["workspace_id"] != "39701375" {
			t.Fatalf("unexpected whoami output: %+v", out)
		}
	})

	// 2. list_bugs: unwraps Bug envelope, normalizes "武建明;" and "武建明; 李四 ;", passes current_owner=武建明 on assigned_to_me
	t.Run("list_bugs_unwraps_and_normalizes_owners", func(t *testing.T) {
		text, isErr, code := callMCPTool(t, h, wujianClaims, cfg, "secret-tapd-token", "", "list_bugs", map[string]any{
			"assigned_to_me": true,
			"limit":          20,
		})
		if isErr || code != "" {
			t.Fatalf("unexpected error: isErr=%v code=%s text=%s", isErr, code, text)
		}
		var out struct {
			WorkspaceID string    `json:"workspace_id"`
			Actor       string    `json:"actor"`
			Count       int       `json:"count"`
			Bugs        []tapdBug `json:"bugs"`
		}
		if err := json.Unmarshal([]byte(text), &out); err != nil {
			t.Fatal(err)
		}
		if out.Actor != "武建明" || out.Count != 2 || len(out.Bugs) != 2 {
			t.Fatalf("unexpected list_bugs result: %+v", out)
		}
		if out.Bugs[0].CurrentOwner != "武建明" || !reflect.DeepEqual(out.Bugs[0].Owners, []string{"武建明"}) {
			t.Fatalf("bug[0] owner not normalized: current_owner=%q owners=%v", out.Bugs[0].CurrentOwner, out.Bugs[0].Owners)
		}
		if out.Bugs[1].CurrentOwner != "武建明;李四" || !reflect.DeepEqual(out.Bugs[1].Owners, []string{"武建明", "李四"}) {
			t.Fatalf("bug[1] owner not normalized: current_owner=%q owners=%v", out.Bugs[1].CurrentOwner, out.Bugs[1].Owners)
		}

		mu.Lock()
		last := (*recorded)[len(*recorded)-1]
		mu.Unlock()
		if last.Query.Get("current_owner") != "武建明" || last.Query.Get("workspace_id") != "39701375" {
			t.Fatalf("expected current_owner=武建明 & workspace_id=39701375, got %v", last.Query)
		}
	})

	// 3. chenmo (unmapped) -> Fail-Closed with sdk.CodeForbidden
	t.Run("unmapped_user_fails_closed", func(t *testing.T) {
		chenmoClaims := map[string]any{
			"sub":                "u-1002",
			"preferred_username": "chenmo",
			"name":               "陈默",
			"email":              "chenmo@acme.local",
		}
		text, isErr, code := callMCPTool(t, h, chenmoClaims, cfg, "secret-tapd-token", "", "list_bugs", map[string]any{})
		if !isErr || code != sdk.CodeForbidden {
			t.Fatalf("expected CodeForbidden for unmapped user chenmo, got isErr=%v code=%q text=%s", isErr, code, text)
		}
		if !strings.Contains(text, "Fail-Closed") {
			t.Fatalf("expected Fail-Closed message, got: %s", text)
		}
	})

	// 4. zhaogang (in disabled_users, even though also present in user_map!) -> Fail-Closed with sdk.CodeForbidden
	t.Run("disabled_user_fails_closed", func(t *testing.T) {
		zhaogangClaims := map[string]any{
			"sub":                "u-1003",
			"preferred_username": "zhaogang",
			"name":               "赵刚",
			"email":              "zhaogang@acme.local",
		}
		text, isErr, code := callMCPTool(t, h, zhaogangClaims, cfg, "secret-tapd-token", "", "list_bugs", map[string]any{})
		if !isErr || code != sdk.CodeForbidden {
			t.Fatalf("expected CodeForbidden for disabled user zhaogang, got isErr=%v code=%q text=%s", isErr, code, text)
		}
		if !strings.Contains(text, "已停用/离职") {
			t.Fatalf("expected disabled/resigned message, got: %s", text)
		}
	})

	// 5. get_bug fetches bug detail + comments and extracts /tfl/... image paths
	t.Run("get_bug_detail_comments_and_images", func(t *testing.T) {
		text, isErr, code := callMCPTool(t, h, wujianClaims, cfg, "secret-tapd-token", "", "get_bug", map[string]any{
			"bug_id": "1139701375001001",
		})
		if isErr || code != "" {
			t.Fatalf("unexpected error: isErr=%v code=%s text=%s", isErr, code, text)
		}
		var out struct {
			WorkspaceID string        `json:"workspace_id"`
			Actor       string        `json:"actor"`
			Bug         tapdBug       `json:"bug"`
			Comments    []tapdComment `json:"comments"`
			ImagePaths  []string      `json:"image_paths"`
		}
		if err := json.Unmarshal([]byte(text), &out); err != nil {
			t.Fatal(err)
		}
		if out.Bug.ID != "1139701375001001" || out.Bug.CurrentOwner != "武建明;张三" {
			t.Fatalf("unexpected bug detail: %+v", out.Bug)
		}
		if len(out.Comments) != 1 || out.Comments[0].Author != "测试同学" {
			t.Fatalf("unexpected comments: %+v", out.Comments)
		}
		wantImages := []string{
			"/tfl/captures/2026-12/screen1.png",
			"/tfl/captures/2026-12/screen2.jpg?v=1&w=800",
			"/tfl/captures/2026-12/comment_log.png",
		}
		if !reflect.DeepEqual(out.ImagePaths, wantImages) {
			t.Fatalf("image_paths mismatch: got=%v want=%v", out.ImagePaths, wantImages)
		}
	})

	// 6. add_bug_comment sends application/x-www-form-urlencoded (NOT JSON) and author=武建明
	t.Run("add_bug_comment_form_urlencoded_with_author", func(t *testing.T) {
		text, isErr, code := callMCPTool(t, h, wujianClaims, cfg, "secret-tapd-token", "", "add_bug_comment", map[string]any{
			"bug_id":      "1139701375001001",
			"description": "已完成修复并通过回归测试",
		})
		if isErr || code != "" {
			t.Fatalf("unexpected error: isErr=%v code=%s text=%s", isErr, code, text)
		}

		mu.Lock()
		last := (*recorded)[len(*recorded)-1]
		mu.Unlock()
		if last.Method != http.MethodPost || last.Path != "/comments" {
			t.Fatalf("expected POST /comments, got %s %s", last.Method, last.Path)
		}
		if !strings.HasPrefix(last.ContentType, "application/x-www-form-urlencoded") {
			t.Fatalf("expected application/x-www-form-urlencoded, got %q", last.ContentType)
		}
		if strings.HasPrefix(strings.TrimSpace(last.RawBody), "{") {
			t.Fatalf("body must NOT be JSON, got %q", last.RawBody)
		}
		if last.Form.Get("workspace_id") != "39701375" ||
			last.Form.Get("entry_type") != "bug" ||
			last.Form.Get("entry_id") != "1139701375001001" ||
			last.Form.Get("author") != "武建明" ||
			last.Form.Get("description") != "已完成修复并通过回归测试" {
			t.Fatalf("unexpected form fields: %v", last.Form)
		}
	})

	// 7. update_bug_status sends application/x-www-form-urlencoded
	t.Run("update_bug_status_form_urlencoded", func(t *testing.T) {
		text, isErr, code := callMCPTool(t, h, wujianClaims, cfg, "secret-tapd-token", "", "update_bug_status", map[string]any{
			"bug_id":        "1139701375001001",
			"status":        "resolved",
			"current_owner": "测试同学",
			"comment":       "修复上线",
		})
		if isErr || code != "" {
			t.Fatalf("unexpected error: isErr=%v code=%s text=%s", isErr, code, text)
		}
		mu.Lock()
		last := (*recorded)[len(*recorded)-1]
		mu.Unlock()
		if last.Method != http.MethodPost || last.Path != "/bugs" {
			t.Fatalf("expected POST /bugs, got %s %s", last.Method, last.Path)
		}
		if !strings.HasPrefix(last.ContentType, "application/x-www-form-urlencoded") {
			t.Fatalf("expected form-urlencoded, got %q", last.ContentType)
		}
		if last.Form.Get("id") != "1139701375001001" || last.Form.Get("status") != "resolved" ||
			last.Form.Get("current_owner") != "测试同学" || last.Form.Get("comment") != "修复上线" {
			t.Fatalf("unexpected form fields: %v", last.Form)
		}
	})

	// 8. list_stories & list_iterations
	t.Run("list_stories_and_iterations", func(t *testing.T) {
		text, isErr, code := callMCPTool(t, h, wujianClaims, cfg, "secret-tapd-token", "", "list_stories", map[string]any{"owner": "武建明"})
		if isErr || code != "" || !strings.Contains(text, "支持 SSO 单点登录") {
			t.Fatalf("list_stories failed: isErr=%v code=%s text=%s", isErr, code, text)
		}
		text, isErr, code = callMCPTool(t, h, wujianClaims, cfg, "secret-tapd-token", "", "list_iterations", map[string]any{"status": "open"})
		if isErr || code != "" || !strings.Contains(text, "2026-Q4-Sprint2") {
			t.Fatalf("list_iterations failed: isErr=%v code=%s text=%s", isErr, code, text)
		}
	})
}

func TestBasicAuthAndUserSecretMode(t *testing.T) {
	wantBasic := "Basic " + base64.StdEncoding.EncodeToString([]byte("api_user:api_pass"))
	ts, _, _ := newMockTAPDServer(t, wantBasic)

	ext := buildExtension("official/tapd-personal", "user_secret", sdk.Options{
		Insecure: true,
		HTTP:     ts.Client(),
	})
	h := ext.Handler()
	cfg := map[string]any{
		"base_url":             ts.URL,
		"default_workspace_id": "39701375",
	}
	claims := map[string]any{
		"sub":                "u-2001",
		"preferred_username": "wujian",
		"name":               "武建明",
	}

	// Missing personal credential -> CodeAuthorize
	text, isErr, code := callMCPTool(t, h, claims, cfg, "", "", "list_bugs", map[string]any{})
	if !isErr || code != sdk.CodeAuthorize {
		t.Fatalf("expected CodeAuthorize when personal credential missing, got isErr=%v code=%q text=%s", isErr, code, text)
	}

	// Basic auth user:pass succeeds
	text, isErr, code = callMCPTool(t, h, claims, cfg, "", "api_user:api_pass", "list_bugs", map[string]any{"assigned_to_me": true})
	if isErr || code != "" {
		t.Fatalf("expected Basic Auth to succeed, got isErr=%v code=%q text=%s", isErr, code, text)
	}
	if !strings.Contains(text, "登录页偶发 502") {
		t.Fatalf("unexpected response: %s", text)
	}
}

func TestValidateHook(t *testing.T) {
	ts, _, _ := newMockTAPDServer(t, "Bearer valid-tok")
	ext := buildExtension("official/tapd", "shared", sdk.Options{
		Insecure: true,
		HTTP:     ts.Client(),
	})
	h := ext.Handler()

	sendValidate := func(cred string, cfg map[string]any) map[string]any {
		body, _ := json.Marshal(map[string]any{"config": cfg})
		req := httptest.NewRequest(http.MethodPost, "/ee/validate", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+makeDevJWT(t, map[string]any{"sub": "sys", "sys": true}))
		if cred != "" {
			req.Header.Set(sdk.HeaderShared, cred)
		}
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		var out map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
		return out
	}

	okRes := sendValidate("valid-tok", map[string]any{
		"base_url":             ts.URL,
		"default_workspace_id": "39701375",
		"user_map":             `{"wujian":"武建明"}`,
	})
	if okRes["ok"] != true {
		t.Fatalf("expected validate ok=true, got %+v", okRes)
	}

	badTokRes := sendValidate("wrong-tok", map[string]any{
		"base_url":             ts.URL,
		"default_workspace_id": "39701375",
	})
	if badTokRes["ok"] != false {
		t.Fatalf("expected validate ok=false for bad token, got %+v", badTokRes)
	}
}

func TestTAPDHelpers(t *testing.T) {
	if got := normalizeOwners(" 武建明 ; 张三 ; 武建明 ; ; "); !reflect.DeepEqual(got, []string{"武建明", "张三"}) {
		t.Fatalf("normalizeOwners failed: got=%v", got)
	}
	if got := normalizeOwners(""); len(got) != 0 {
		t.Fatalf("normalizeOwners empty failed: got=%v", got)
	}

	// Null and empty envelopes
	for _, raw := range []string{`null`, `[]`, `{}`, `""`, `false`} {
		list, err := unwrapTAPDList[tapdBug](json.RawMessage(raw), "Bug")
		if err != nil || len(list) != 0 {
			t.Fatalf("unwrapTAPDList(%s) failed: list=%v err=%v", raw, list, err)
		}
	}

	// Comma-separated disabled_users & name fallback when explicitly enabled
	disabled, err := ParseDisabledUsers("zhaogang, lisi@acme.local")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := disabled["zhaogang"]; !ok {
		t.Fatalf("expected zhaogang in disabled set: %v", disabled)
	}
	um, err := ParseUserMap(`{}`)
	if err != nil {
		t.Fatal(err)
	}
	res, err := ResolveTAPDIdentity("shared", sdk.User{Username: "newbie", Name: "新人"}, um, disabled, true)
	if err != nil || res.TAPDName != "新人" || res.Source != "name_fallback" {
		t.Fatalf("expected name_fallback to succeed when enabled, got res=%+v err=%v", res, err)
	}
}
