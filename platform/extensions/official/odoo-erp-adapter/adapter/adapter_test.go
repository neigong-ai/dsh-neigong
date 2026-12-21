package odooadapter

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

// mockOdooServer 完整模拟原生 Odoo 17 /jsonrpc（common.authenticate + object.execute_kw）。
type mockOdooServer struct {
	mu              sync.Mutex
	db              string
	adminLogin      string
	adminPassword   string
	users           []map[string]any
	employees       []map[string]any
	analyticAccs    []map[string]any
	analyticLines   []map[string]any
	invoices        []map[string]any
	salesOrders     []map[string]any
	products        []map[string]any
	expenses        []map[string]any
	createdExpenses []map[string]any
	nextExpenseID   int64
	authCalls       int
}

func newMockOdooServer(t *testing.T) (*httptest.Server, *mockOdooServer) {
	t.Helper()
	m := &mockOdooServer{
		db:            "vast_odoo",
		adminLogin:    "admin",
		adminPassword: "odoo-admin-secret",
		nextExpenseID: 500,
		users: []map[string]any{
			{"id": 10, "name": "林溪", "login": "linxi@vast.local", "email": "linxi@vast.local", "active": true, "partner_id": []any{100, "林溪"}, "employee_ids": []any{101}},
			{"id": 11, "name": "陈默", "login": "chenmo@vast.local", "email": "chenmo@vast.local", "active": true, "partner_id": []any{101, "陈默"}, "employee_ids": []any{102}},
			{"id": 12, "name": "赵刚", "login": "zhaogang@vast.local", "email": "zhaogang@vast.local", "active": false, "partner_id": []any{102, "赵刚"}, "employee_ids": []any{103}},
			{"id": 13, "name": "吴新", "login": "wuxin@vast.local", "email": "wuxin@vast.local", "active": true, "partner_id": []any{103, "吴新"}, "employee_ids": []any{104}},
			{"id": 14, "name": "周明", "login": "zhouming@vast.local", "email": "zhouming@vast.local", "active": true, "partner_id": []any{104, "周明"}, "employee_ids": []any{105}},
		},
		employees: []map[string]any{
			{"id": 101, "name": "林溪", "user_id": []any{10, "林溪"}, "work_email": "linxi@vast.local", "department_id": []any{1, "华东事业部"}},
			{"id": 102, "name": "陈默", "user_id": []any{11, "陈默"}, "work_email": "chenmo@vast.local", "department_id": []any{2, "华北事业部"}},
			{"id": 103, "name": "赵刚", "user_id": []any{12, "赵刚"}, "work_email": "zhaogang@vast.local", "department_id": []any{1, "华东事业部"}},
			{"id": 104, "name": "吴新", "user_id": []any{13, "吴新"}, "work_email": "wuxin@vast.local", "department_id": false},
			{"id": 105, "name": "周明", "user_id": []any{14, "周明"}, "work_email": "zhouming@vast.local", "department_id": []any{9, "财务管理部"}},
		},
		analyticAccs: []map[string]any{
			{"id": 201, "name": "华东事业部 - 差旅费预算", "code": "DEPT_EAST_TRAVEL"},
			{"id": 202, "name": "华北事业部 - 差旅费预算", "code": "DEPT_NORTH_TRAVEL"},
		},
		analyticLines: []map[string]any{
			// 华东事业部：预算 50 万，已用 43.2 万 -> 86.4%（触发 85% 红线）
			{"id": 301, "name": "[预算额度] 2026年度华东差旅预算", "account_id": []any{201, "华东事业部 - 差旅费预算"}, "amount": 500000.0, "date": "2026-01-01"},
			{"id": 302, "name": "Q1-Q3 差旅报销累计", "account_id": []any{201, "华东事业部 - 差旅费预算"}, "amount": -432000.0, "date": "2026-03-20"},
			// 华北事业部：预算 40 万，已用 16 万 -> 40.0%
			{"id": 303, "name": "[预算额度] 2026年度华北差旅预算", "account_id": []any{202, "华北事业部 - 差旅费预算"}, "amount": 400000.0, "date": "2026-01-01"},
			{"id": 304, "name": "Q1 差旅报销累计", "account_id": []any{202, "华北事业部 - 差旅费预算"}, "amount": -160000.0, "date": "2026-03-10"},
		},
		invoices: []map[string]any{
			{
				"id": 401, "name": "INV/2026/0001", "partner_id": []any{501, "江苏移动通信有限公司"},
				"invoice_origin": "SO-HD-001", "ref": "[华东事业部] HT-2026-HD-001 | 苏移",
				"invoice_date": "2025-11-01", "invoice_date_due": "2025-12-01",
				"amount_total": 1800000.0, "amount_residual": 1200000.0,
				"payment_state": "partial", "narration": false,
			},
			{
				"id": 402, "name": "INV/2026/0002", "partner_id": []any{502, "浙江政务云科技有限公司"},
				"invoice_origin": "SO-HD-002", "ref": "[华东事业部] HT-2026-HD-002 | 浙政云",
				"invoice_date": "2026-03-01", "invoice_date_due": "2026-04-30",
				"amount_total": 600000.0, "amount_residual": 600000.0,
				"payment_state": "not_paid", "narration": false,
			},
			{
				"id": 403, "name": "INV/2026/0003", "partner_id": []any{503, "北京国网信通有限公司"},
				"invoice_origin": "SO-HB-001", "ref": "[华北事业部] HT-2026-HB-001 | 京国网",
				"invoice_date": "2025-10-15", "invoice_date_due": "2025-11-15",
				"amount_total": 950000.0, "amount_residual": 950000.0,
				"payment_state": "not_paid", "narration": false,
			},
		},
		salesOrders: []map[string]any{
			{
				"id": 601, "name": "SO-HD-001", "partner_id": []any{501, "江苏移动通信有限公司"},
				"client_order_ref": "[华东事业部] HT-2026-HD-001 | 苏移",
				"date_order": "2025-10-20 09:00:00", "amount_total": 1800000.0,
				"state": "sale", "invoice_status": "invoiced",
			},
			{
				"id": 602, "name": "SO-HB-001", "partner_id": []any{503, "北京国网信通有限公司"},
				"client_order_ref": "[华北事业部] HT-2026-HB-001 | 京国网",
				"date_order": "2025-10-01 09:00:00", "amount_total": 950000.0,
				"state": "sale", "invoice_status": "invoiced",
			},
		},
		products: []map[string]any{
			{"id": 701, "name": "办公用品", "can_be_expensed": true},
			{"id": 702, "name": "差旅住宿费", "can_be_expensed": true},
		},
		expenses: []map[string]any{
			{
				"id": 499, "name": "[华东事业部] 上海客户拜访（1晚）",
				"employee_id": []any{101, "林溪"}, "product_id": []any{702, "差旅住宿费"},
				"total_amount_currency": 620.0, "total_amount": 620.0,
				"date": "2026-03-15", "state": "draft", "description": false,
			},
			{
				"id": 498, "name": "[华北事业部] 北京驻场（2晚）",
				"employee_id": []any{102, "陈默"}, "product_id": []any{702, "差旅住宿费"},
				"total_amount_currency": 1200.0, "total_amount": 1200.0,
				"date": "2026-03-16", "state": "draft", "description": false,
			},
		},
	}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/jsonrpc" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var req odooRPCRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")

		m.mu.Lock()
		defer m.mu.Unlock()

		if req.Params.Service == "common" && req.Params.Method == "authenticate" {
			m.authCalls++
			db, _ := req.Params.Args[0].(string)
			login, _ := req.Params.Args[1].(string)
			pwd, _ := req.Params.Args[2].(string)
			if db == m.db && login == m.adminLogin && pwd == m.adminPassword {
				_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": 2})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": false})
			return
		}

		if req.Params.Service == "object" && req.Params.Method == "execute_kw" {
			db, _ := req.Params.Args[0].(string)
			uid := odooInt(req.Params.Args[1])
			pwd, _ := req.Params.Args[2].(string)
			model, _ := req.Params.Args[3].(string)
			method, _ := req.Params.Args[4].(string)
			callArgs, _ := req.Params.Args[5].([]any)
			kwargs, _ := req.Params.Args[6].(map[string]any)

			if db != m.db || uid != 2 || pwd != m.adminPassword {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0", "id": req.ID,
					"error": map[string]any{
						"code": 200, "message": "Odoo Server Error",
						"data": map[string]any{"name": "odoo.exceptions.AccessDenied", "message": "Access Denied"},
					},
				})
				return
			}

			res := m.handleExecuteKw(model, method, callArgs, kwargs)
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": res})
			return
		}

		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0", "id": req.ID,
			"error": map[string]any{"code": 200, "message": "unsupported method"},
		})
	}))
	t.Cleanup(ts.Close)
	return ts, m
}

func (m *mockOdooServer) handleExecuteKw(model, method string, args []any, kwargs map[string]any) any {
	switch model + "." + method {
	case "res.users.search_read":
		activeTest := true
		if ctxMap, ok := kwargs["context"].(map[string]any); ok {
			if at, has := ctxMap["active_test"].(bool); has {
				activeTest = at
			}
		}
		domain, _ := args[0].([]any)
		var out []map[string]any
		for _, u := range m.users {
			if activeTest && !odooBool(u["active"]) {
				continue
			}
			if evalDomain(u, domain) {
				out = append(out, u)
			}
		}
		return out

	case "hr.employee.search_read":
		domain, _ := args[0].([]any)
		var out []map[string]any
		for _, e := range m.employees {
			if evalDomain(e, domain) {
				out = append(out, e)
			}
		}
		return out

	case "account.analytic.account.search_read":
		return m.analyticAccs

	case "account.analytic.line.search_read":
		domain, _ := args[0].([]any)
		var out []map[string]any
		for _, ln := range m.analyticLines {
			if evalDomain(ln, domain) {
				out = append(out, ln)
			}
		}
		return out

	case "account.move.search_read":
		return m.invoices

	case "sale.order.search_read":
		return m.salesOrders

	case "product.product.search_read":
		return m.products

	case "hr.expense.fields_get":
		return map[string]any{
			"total_amount_currency": map[string]any{"type": "monetary", "readonly": false},
			"price_unit":            map[string]any{"type": "float", "readonly": false},
			"total_amount":          map[string]any{"type": "monetary", "readonly": true},
		}

	case "hr.expense.search_read":
		domain, _ := args[0].([]any)
		var out []map[string]any
		for _, exp := range m.expenses {
			if evalDomain(exp, domain) {
				out = append(out, exp)
			}
		}
		return out

	case "hr.expense.create":
		vals, _ := args[0].(map[string]any)
		m.nextExpenseID++
		cp := make(map[string]any, len(vals)+1)
		for k, v := range vals {
			cp[k] = v
		}
		cp["id"] = m.nextExpenseID
		m.createdExpenses = append(m.createdExpenses, cp)
		m.expenses = append(m.expenses, map[string]any{
			"id":                    m.nextExpenseID,
			"name":                  vals["name"],
			"employee_id":           []any{vals["employee_id"], "员工"},
			"product_id":            []any{vals["product_id"], "差旅住宿费"},
			"total_amount_currency": vals["total_amount_currency"],
			"total_amount":          vals["total_amount_currency"],
			"date":                  vals["date"],
			"state":                 "draft",
			"description":           vals["description"],
		})
		return m.nextExpenseID
	}
	return []any{}
}

// evalDomain 简化实现 Odoo 波兰表达式 domain 求值（支持 '|', '=', '!=', 'in'）。
func evalDomain(rec map[string]any, domain []any) bool {
	if len(domain) == 0 {
		return true
	}
	res, _ := evalDomainAt(rec, domain, 0)
	return res
}

func evalDomainAt(rec map[string]any, domain []any, idx int) (bool, int) {
	if idx >= len(domain) {
		return true, idx
	}
	if op, ok := domain[idx].(string); ok {
		if op == "|" {
			left, next1 := evalDomainAt(rec, domain, idx+1)
			right, next2 := evalDomainAt(rec, domain, next1)
			return left || right, next2
		}
		if op == "&" {
			left, next1 := evalDomainAt(rec, domain, idx+1)
			right, next2 := evalDomainAt(rec, domain, next1)
			return left && right, next2
		}
	}
	// 默认多条件隐式 AND
	cond, ok := domain[idx].([]any)
	if !ok || len(cond) != 3 {
		return true, idx + 1
	}
	okCur := matchLeaf(rec, cond)
	next := idx + 1
	if idx == 0 && next < len(domain) {
		for next < len(domain) {
			var sub bool
			sub, next = evalDomainAt(rec, domain, next)
			okCur = okCur && sub
		}
	}
	return okCur, next
}

func matchLeaf(rec map[string]any, cond []any) bool {
	field, _ := cond[0].(string)
	op, _ := cond[1].(string)
	target := cond[2]
	val := rec[field]

	// 支持 Many2One 字段用 ID 匹配
	if arr, ok := val.([]any); ok && len(arr) >= 1 {
		val = arr[0]
	}

	switch op {
	case "=":
		return strings.EqualFold(odooString(val), odooString(target))
	case "!=":
		return !strings.EqualFold(odooString(val), odooString(target))
	case "in":
		list, _ := target.([]any)
		for _, item := range list {
			if strings.EqualFold(odooString(val), odooString(item)) {
				return true
			}
		}
		return false
	}
	return true
}

// makeFakeJWT 生成供 sdk.Options{Insecure: true} 解析的测试 ee_jwt。
func makeFakeJWT(claims map[string]any) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","kid":"test"}`))
	raw, _ := json.Marshal(claims)
	body := base64.RawURLEncoding.EncodeToString(raw)
	return hdr + "." + body + ".sig"
}

type mcpCallResp struct {
	Result struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Meta map[string]map[string]string `json:"_meta"`
	} `json:"result"`
}

func invokeMCPTool(t *testing.T, handler http.Handler, cfg map[string]any, sharedSecret string, claims map[string]any, toolName string, args map[string]any) (map[string]any, bool, string, string) {
	t.Helper()
	rpc := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": args,
		},
	}
	rawBody, _ := json.Marshal(rpc)
	req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(rawBody))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+makeFakeJWT(claims))
	req.Header.Set(sdk.HeaderShared, sharedSecret)
	rawCfg, _ := json.Marshal(cfg)
	req.Header.Set(sdk.HeaderConfig, base64.StdEncoding.EncodeToString(rawCfg))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("MCP HTTP status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp mcpCallResp
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode MCP response: %v body=%s", err, rec.Body.String())
	}
	text := ""
	if len(resp.Result.Content) > 0 {
		text = resp.Result.Content[0].Text
	}
	errCode := ""
	if errMeta, ok := resp.Result.Meta[sdk.MetaError]; ok {
		errCode = errMeta["code"]
	}
	var data map[string]any
	if !resp.Result.IsError && text != "" {
		if err := json.Unmarshal([]byte(text), &data); err != nil {
			t.Fatalf("decode tool JSON payload: %v text=%s", err, text)
		}
	}
	return data, resp.Result.IsError, errCode, text
}

func TestOdooERPAdapterEndToEnd(t *testing.T) {
	odooTS, mock := newMockOdooServer(t)
	ext, app := buildExtension("official/odoo-erp", sdk.Options{Insecure: true}, odooTS.Client())
	// 固定测试日期为 2026-04-01，便于精确断言逾期天数
	app.now = func() time.Time { return time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC) }

	handler := ext.Handler()
	cfg := map[string]any{
		"base_url":         odooTS.URL,
		"database":         "vast_odoo",
		"admin_login":      "admin",
		"full_scope_depts": "总经办,财务管理部",
	}
	shared := "odoo-admin-secret"

	linxiClaims := map[string]any{
		"sub": "u-linxi", "preferred_username": "linxi", "name": "林溪",
		"email": "linxi@vast.local", "dept": "华东事业部",
	}
	zhaogangClaims := map[string]any{
		"sub": "u-zhaogang", "preferred_username": "zhaogang", "name": "赵刚",
		"email": "zhaogang@vast.local", "dept": "华东事业部",
	}
	wuxinClaims := map[string]any{
		"sub": "u-wuxin", "preferred_username": "wuxin", "name": "吴新",
		"email": "wuxin@vast.local", "dept": "",
	}
	zhoumingClaims := map[string]any{
		"sub": "u-zhouming", "preferred_username": "zhouming", "name": "周明",
		"email": "zhouming@vast.local", "dept": "财务管理部",
	}

	// 1. whoami：林溪正常返回 Odoo 身份与华东事业部强约束
	t.Run("whoami_active_user", func(t *testing.T) {
		data, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, linxiClaims, "whoami", nil)
		if isErr {
			t.Fatalf("unexpected error: code=%s text=%s", code, text)
		}
		if data["database"] != "vast_odoo" || odooInt(data["odoo_user_id"]) != 10 || odooInt(data["employee_id"]) != 101 {
			t.Fatalf("unexpected whoami identity: %+v", data)
		}
		if data["enforced_department"] != "华东事业部" || data["full_scope"] != false {
			t.Fatalf("unexpected department scope: %+v", data)
		}
	})

	// 2. 离职/停用账号（zhaogang, active=false）-> 零延迟 CodeForbidden
	t.Run("resigned_user_forbidden", func(t *testing.T) {
		_, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, zhaogangClaims, "whoami", nil)
		if !isErr || code != sdk.CodeForbidden {
			t.Fatalf("expected CodeForbidden for resigned user, got isErr=%v code=%s text=%s", isErr, code, text)
		}
		if !strings.Contains(text, "已停用/离职") {
			t.Fatalf("expected resigned hint in message, got %q", text)
		}
	})

	// 3. 未分配部门（wuxin, dept=""）-> Fail-Closed CodeForbidden
	t.Run("unassigned_dept_fail_closed", func(t *testing.T) {
		_, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, wuxinClaims, "query_budgets", nil)
		if !isErr || code != sdk.CodeForbidden {
			t.Fatalf("expected CodeForbidden for unassigned dept, got isErr=%v code=%s text=%s", isErr, code, text)
		}
		if !strings.Contains(text, "未分配所属业务部门") {
			t.Fatalf("unexpected error text: %q", text)
		}
	})

	// 4. 跨部门越权请求（林溪请求华北事业部）-> CodeForbidden
	t.Run("cross_department_blocked", func(t *testing.T) {
		_, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, linxiClaims, "query_budgets", map[string]any{
			"department": "华北事业部",
		})
		if !isErr || code != sdk.CodeForbidden {
			t.Fatalf("expected CodeForbidden for cross-dept query, got isErr=%v code=%s text=%s", isErr, code, text)
		}
		if !strings.Contains(text, "越权访问拦截") {
			t.Fatalf("unexpected error text: %q", text)
		}
	})

	// 5. 动态调岗：陈默 ee_jwt.dept 从 华北事业部 -> 华东事业部，下一次调用立刻切换数据视角
	t.Run("dynamic_department_transfer", func(t *testing.T) {
		chenmoNorth := map[string]any{
			"sub": "u-chenmo", "preferred_username": "chenmo", "name": "陈默",
			"email": "chenmo@vast.local", "dept": "华北事业部",
		}
		data1, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, chenmoNorth, "query_budgets", nil)
		if isErr {
			t.Fatalf("chenmo north failed: %s %s", code, text)
		}
		if data1["enforced_department"] != "华北事业部" {
			t.Fatalf("expected 华北事业部, got %+v", data1)
		}

		// 模拟调岗后新签 ee_jwt：dept 已变为 华东事业部
		chenmoEast := map[string]any{
			"sub": "u-chenmo", "preferred_username": "chenmo", "name": "陈默",
			"email": "chenmo@vast.local", "dept": "华东事业部",
		}
		data2, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, chenmoEast, "query_budgets", nil)
		if isErr {
			t.Fatalf("chenmo east failed: %s %s", code, text)
		}
		if data2["enforced_department"] != "华东事业部" {
			t.Fatalf("expected 华东事业部 after transfer, got %+v", data2)
		}
		budgets := data2["budgets"].([]any)
		if len(budgets) != 1 || budgets[0].(map[string]any)["department"] != "华东事业部" {
			t.Fatalf("expected only 华东事业部 budgets, got %+v", budgets)
		}
		// 调岗后再试图查询原部门华北事业部 -> 立刻拦截
		_, isErr, code, _ = invokeMCPTool(t, handler, cfg, shared, chenmoEast, "query_budgets", map[string]any{"department": "华北事业部"})
		if !isErr || code != sdk.CodeForbidden {
			t.Fatalf("expected old dept query blocked after transfer, got isErr=%v code=%s", isErr, code)
		}
	})

	// 6. query_budgets：华东事业部 86.4% 触发红线
	t.Run("query_budgets_redline_86_4", func(t *testing.T) {
		data, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, linxiClaims, "query_budgets", nil)
		if isErr {
			t.Fatalf("query_budgets error: %s %s", code, text)
		}
		budgets := data["budgets"].([]any)
		if len(budgets) != 1 {
			t.Fatalf("expected 1 budget row, got %d", len(budgets))
		}
		b := budgets[0].(map[string]any)
		if b["usage_pct"] != 86.4 || b["redline_breached"] != true || b["budget_wan"] != 50.0 || b["used_wan"] != 43.2 {
			t.Fatalf("unexpected budget calculation: %+v", b)
		}
	})

	// 7. query_receivables：逾期天数计算 + 部门隔离 + 全局部门汇总
	t.Run("query_receivables_overdue_and_scope", func(t *testing.T) {
		// 林溪仅查本部门逾期 >= 90 天（2025-12-01 -> 2026-04-01 = 121 天）
		data, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, linxiClaims, "query_receivables", map[string]any{
			"overdue_only":     true,
			"min_overdue_days": 90,
			"customer_keyword": "苏移",
		})
		if isErr {
			t.Fatalf("query_receivables error: %s %s", code, text)
		}
		if odooInt(data["count"]) != 1 || data["total_residual_wan"] != 120.0 {
			t.Fatalf("unexpected receivables summary: %+v", data)
		}
		row := data["rows"].([]any)[0].(map[string]any)
		if odooInt(row["overdue_days"]) != 121 || row["customer_short"] != "苏移" || row["department"] != "华东事业部" {
			t.Fatalf("unexpected receivable row: %+v", row)
		}

		// 财务管理部（full_scope）不传 department 可看到全部门 3 条应收
		allData, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, zhoumingClaims, "query_receivables", nil)
		if isErr {
			t.Fatalf("full_scope query_receivables error: %s %s", code, text)
		}
		if odooInt(allData["count"]) != 3 {
			t.Fatalf("expected 3 receivables for full_scope finance dept, got %+v", allData)
		}
	})

	// 8. query_contracts & list_expenses 部门隔离验证
	t.Run("query_contracts_and_list_expenses", func(t *testing.T) {
		cdata, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, linxiClaims, "query_contracts", nil)
		if isErr {
			t.Fatalf("query_contracts error: %s %s", code, text)
		}
		if odooInt(cdata["count"]) != 1 {
			t.Fatalf("expected 1 east contract, got %+v", cdata)
		}
		edata, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, linxiClaims, "list_expenses", nil)
		if isErr {
			t.Fatalf("list_expenses error: %s %s", code, text)
		}
		if odooInt(edata["count"]) != 1 {
			t.Fatalf("expected 1 east expense, got %+v", edata)
		}
	})

	// 9. submit_expense_draft：创建真实 hr.expense + 南京 550 住宿超标预警 + 华东 86.4% 预算红线预警
	t.Run("submit_expense_draft_with_warnings", func(t *testing.T) {
		data, isErr, code, text := invokeMCPTool(t, handler, cfg, shared, linxiClaims, "submit_expense_draft", map[string]any{
			"city":               "南京",
			"nights":             2,
			"hotel_nightly_yuan": 680,
			"other_amount_yuan":  200,
			"oa_travel_no":       "OA-TRV-2026-088",
			"reason":             "江苏移动回款催收及项目验收",
		})
		if isErr {
			t.Fatalf("submit_expense_draft error: %s %s", code, text)
		}
		if data["ok"] != true || odooInt(data["odoo_expense_id"]) != 501 {
			t.Fatalf("unexpected create response: %+v", data)
		}
		if data["total_amount_yuan"] != 1560.0 || data["city_limit_yuan"] != 550.0 || data["budget_usage_pct"] != 86.4 {
			t.Fatalf("unexpected totals/limits: %+v", data)
		}
		warnings := data["policy_warnings"].([]any)
		if len(warnings) != 2 {
			t.Fatalf("expected 2 policy warnings, got %+v", warnings)
		}
		w0, _ := warnings[0].(string)
		w1, _ := warnings[1].(string)
		if !strings.Contains(w0, "550元/晚") || !strings.Contains(w0, "680元/晚") {
			t.Fatalf("expected Nanjing 550 limit warning, got %q", w0)
		}
		if !strings.Contains(w1, "86.4%") || !strings.Contains(w1, "85%") {
			t.Fatalf("expected 86.4%% redline warning, got %q", w1)
		}

		// 验证真实写入到 mock Odoo 的 hr.expense 记录字段
		mock.mu.Lock()
		defer mock.mu.Unlock()
		if len(mock.createdExpenses) != 1 {
			t.Fatalf("expected 1 created hr.expense in Odoo, got %d", len(mock.createdExpenses))
		}
		created := mock.createdExpenses[0]
		if odooInt(created["employee_id"]) != 101 || odooInt(created["product_id"]) != 702 || odooFloat(created["total_amount_currency"]) != 1560.0 {
			t.Fatalf("unexpected Odoo hr.expense payload: %+v", created)
		}
		// 确认服务账号 uid 缓存生效（整个测试套件期间 authenticate 仅调用 1 次）
		if mock.authCalls != 1 {
			t.Fatalf("expected cached admin uid (authCalls=1), got authCalls=%d", mock.authCalls)
		}
	})
}

func TestOdooQuirkHelpers(t *testing.T) {
	if got := odooString(false); got != "" {
		t.Fatalf("odooString(false) = %q, want empty", got)
	}
	if got := odooFloat(false); got != 0 {
		t.Fatalf("odooFloat(false) = %v, want 0", got)
	}
	if got := odooInt(false); got != 0 {
		t.Fatalf("odooInt(false) = %v, want 0", got)
	}
	if got := odooMany2OneName(false); got != "" {
		t.Fatalf("odooMany2OneName(false) = %q, want empty", got)
	}
	if got := odooMany2OneID([]any{float64(42), "华东事业部"}); got != 42 {
		t.Fatalf("odooMany2OneID = %d, want 42", got)
	}
	if got := odooMany2OneName([]any{float64(42), "华东事业部"}); got != "华东事业部" {
		t.Fatalf("odooMany2OneName = %q, want 华东事业部", got)
	}
}

func TestUserMapValidateAndManifest(t *testing.T) {
	odooTS, _ := newMockOdooServer(t)
	ext, _ := buildExtension("official/odoo-erp", sdk.Options{Insecure: true}, odooTS.Client())
	handler := ext.Handler()

	// 1. 验证 /.well-known/dsh-extension.json 清单内容与写工具只读标记
	req := httptest.NewRequest(http.MethodGet, "/.well-known/dsh-extension.json", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("manifest HTTP %d: %s", rec.Code, rec.Body.String())
	}
	var manifest struct {
		ID         string `json:"id"`
		Credential struct {
			Mode   string   `json:"mode"`
			Claims []string `json:"claims"`
		} `json:"credential"`
		Tools []struct {
			Name     string `json:"name"`
			ReadOnly bool   `json:"readOnly"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &manifest); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	if manifest.ID != "official/odoo-erp" || manifest.Credential.Mode != "shared" {
		t.Fatalf("unexpected manifest header: %+v", manifest)
	}
	toolRO := map[string]bool{}
	for _, tl := range manifest.Tools {
		toolRO[tl.Name] = tl.ReadOnly
	}
	if len(toolRO) != 6 || !toolRO["whoami"] || !toolRO["query_budgets"] || toolRO["submit_expense_draft"] {
		t.Fatalf("unexpected tools readOnly flags: %+v", toolRO)
	}

	// 2. 验证 user_map 按 idp_sub/username 映射到 Odoo login，以及未建档员工被拒绝
	cfg := map[string]any{
		"base_url":    odooTS.URL,
		"database":    "vast_odoo",
		"admin_login": "admin",
		"user_map":    `{"emp-idp-001":"linxi@vast.local"}`,
	}
	data, isErr, code, text := invokeMCPTool(t, handler, cfg, "odoo-admin-secret", map[string]any{
		"sub": "u-alias", "idp_sub": "emp-idp-001", "preferred_username": "linxi_alias",
		"email": "alias@other.local", "dept": "华东事业部",
	}, "whoami", nil)
	if isErr {
		t.Fatalf("user_map whoami failed: code=%s text=%s", code, text)
	}
	if data["odoo_login"] != "linxi@vast.local" {
		t.Fatalf("expected mapped login linxi@vast.local, got %+v", data)
	}

	_, isErr, code, _ = invokeMCPTool(t, handler, cfg, "odoo-admin-secret", map[string]any{
		"sub": "u-ghost", "preferred_username": "ghost_user",
		"email": "ghost@vast.local", "dept": "华东事业部",
	}, "whoami", nil)
	if !isErr || code != sdk.CodeForbidden {
		t.Fatalf("expected CodeForbidden for unknown Odoo user, got isErr=%v code=%s", isErr, code)
	}

	// 3. 验证 /ee/validate 正确凭据通过、错误密码拒绝
	callValidate := func(secret string) map[string]any {
		body, _ := json.Marshal(map[string]any{"config": cfg})
		vreq := httptest.NewRequest(http.MethodPost, "/ee/validate", bytes.NewReader(body))
		vreq.Header.Set("Authorization", "Bearer "+makeFakeJWT(map[string]any{"sub": "sys", "sys": true}))
		vreq.Header.Set(sdk.HeaderShared, secret)
		vrec := httptest.NewRecorder()
		handler.ServeHTTP(vrec, vreq)
		if vrec.Code != http.StatusOK {
			t.Fatalf("validate HTTP %d: %s", vrec.Code, vrec.Body.String())
		}
		var out map[string]any
		_ = json.Unmarshal(vrec.Body.Bytes(), &out)
		return out
	}
	if out := callValidate("odoo-admin-secret"); out["ok"] != true {
		t.Fatalf("expected validate ok=true, got %+v", out)
	}
	if out := callValidate("wrong-password"); out["ok"] != false {
		t.Fatalf("expected validate ok=false for bad password, got %+v", out)
	}
}

