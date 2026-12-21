// odoo-erp-adapter 是面向原生 Odoo 17 / 18 ERP 的内功台官方服务扩展适配器（基于 extensions/sdk-go）。
//
// 零代码改造对接未修改的官方 Odoo 实例（POST /jsonrpc）：
//   - 每次调用实时验签 ee_jwt，并带 active_test=false 实时反查 Odoo res.users，离职/停用员工零延迟拦截；
//   - 依据 ee_jwt 中的实时部门（dept）强制执行部门行级隔离（Fail-Closed）：
//     * 未分配部门的非全局人员一律拒绝；
//     * 非全局部门员工跨部门查询立刻拦截（CodeForbidden）；
//     * 员工在内功台调岗后，下一次调用自动切换至新部门视角；
//     * 仅 full_scope_depts（默认：总经办,财务管理部）允许跨部门汇总查询。
package odooadapter

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

const (
	defaultAdminLogin     = "admin"
	defaultFullScopeDepts = "总经办,财务管理部"
	budgetAlertThreshold  = 85.0
)

type adapterApp struct {
	odoo *odooClient
	now  func() time.Time
}

type resolvedCaller struct {
	OdooUserID     int64
	OdooLogin      string
	OdooName       string
	EmployeeID     int64
	OdooDepartment string
	Dept           string // 来自 ee_jwt 的实时所属部门
	IsFullScope    bool
}

type budgetRow struct {
	AccountID         int64   `json:"account_id"`
	Code              string  `json:"code"`
	Name              string  `json:"name"`
	Department        string  `json:"department"`
	Category          string  `json:"category"`
	BudgetYuan        float64 `json:"budget_yuan"`
	UsedYuan          float64 `json:"used_yuan"`
	RemainingYuan     float64 `json:"remaining_yuan"`
	BudgetWan         float64 `json:"budget_wan"`
	UsedWan           float64 `json:"used_wan"`
	UsagePct          float64 `json:"usage_pct"`
	AlertThresholdPct float64 `json:"alert_threshold_pct"`
	RedlineBreached   bool    `json:"redline_breached"`
}

func newAdapterApp(hc *http.Client) *adapterApp {
	return &adapterApp{
		odoo: newOdooClient(hc),
		now:  time.Now,
	}
}

// Build constructs the official Odoo ERP SDK extension for either in-process hosting or standalone execution.
func Build(id string, opts sdk.Options, hc *http.Client) *sdk.Extension {
	if strings.TrimSpace(id) == "" {
		id = "official/odoo-erp"
	}
	ext, _ := buildExtension(id, opts, hc)
	return ext
}

func buildExtension(id string, opts sdk.Options, hc *http.Client) (*sdk.Extension, *adapterApp) {
	app := newAdapterApp(hc)

	ext := sdk.NewWith(sdk.Manifest{
		ID:         id,
		Version:    "1.0.0",
		MinVersion: "0.2.0",
		Name:       sdk.T("Odoo ERP 官方适配器（财务与报销）", "Odoo ERP Official Adapter (Finance & Expense)"),
		Description: sdk.T(
			"零改造对接官方 Odoo 17/18 ERP（/jsonrpc）：实时在职核验 + ee_jwt 动态部门行级隔离 + 预算/应收/合同查询 + 合规报销草稿提交",
			"Zero-code official Odoo 17/18 ERP integration via native JSON-RPC with live active-user checks and department-scoped isolation",
		),
		Config: []sdk.ConfigField{
			{
				Key:      "base_url",
				Type:     "url",
				Label:    sdk.T("Odoo 服务地址", "Odoo Base URL"),
				Help:     sdk.T("例如 http://127.0.0.1:18069", "e.g. http://127.0.0.1:18069"),
				Required: true,
			},
			{
				Key:      "database",
				Type:     "text",
				Label:    sdk.T("Odoo 数据库名", "Odoo Database"),
				Help:     sdk.T("例如 vast_odoo", "e.g. vast_odoo"),
				Required: true,
			},
			{
				Key:      "admin_login",
				Type:     "text",
				Label:    sdk.T("Odoo 服务账号登录名", "Odoo Service Login"),
				Help:     sdk.T("具备查询财务与员工权限的服务账号，默认 admin", "Service account login used for JSON-RPC calls, default admin"),
				Default:  defaultAdminLogin,
				Required: true,
			},
			{
				Key:   "user_map",
				Type:  "text",
				Label: sdk.T("异名身份映射表（JSON）", "Identity Map (JSON)"),
				Help:  sdk.T("可选，将内功台 username / idp_sub / email 映射为 Odoo res.users.login，例如 {\"linxi\":\"linxi@vast.local\"}", "Optional JSON map from DSH username/idp_sub/email to Odoo res.users.login"),
			},
			{
				Key:     "full_scope_depts",
				Type:    "text",
				Label:   sdk.T("跨部门全局可见部门", "Full-Scope Departments"),
				Help:    sdk.T("逗号分隔，允许跨部门查看财务数据的部门列表，默认：总经办,财务管理部", "Comma-separated departments permitted cross-department finance visibility"),
				Default: defaultFullScopeDepts,
			},
		},
		Credential: &sdk.Credential{
			Mode:   "shared",
			Hint:   sdk.T("填写 Odoo 服务账号（admin_login）对应的密码或 API Key", "Password or API Key for the configured Odoo service account"),
			Claims: []string{"dept", "roles", "idp_sub"},
		},
	}, opts)

	ext.Validate(app.validate)

	ext.Tool(sdk.Tool{
		Name:        "whoami",
		Description: sdk.T("查看当前员工实时核验后的 Odoo ERP 身份、员工档案编号及强约束部门范围", "Inspect the live-verified Odoo ERP identity and enforced department scope for the current caller"),
		ReadOnly:    true,
		Handler:     app.whoami,
	})

	ext.Tool(sdk.Tool{
		Name:        "query_budgets",
		Description: sdk.T("查询部门预算额度、已用金额、使用率及 85% 预警红线状态（自动按当前员工实时部门隔离）", "Query department analytic budgets, spend, usage rate, and 85% redline alert status"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "department", Type: "string", Description: sdk.T("可选，部门名称；非全局部门员工只能查询本部门，跨部门请求会被拦截", "Optional department name; non-full-scope users are strictly restricted to their own department")},
		},
		Handler: app.queryBudgets,
	})

	ext.Tool(sdk.Tool{
		Name:        "query_receivables",
		Description: sdk.T("查询 Odoo 应收账款/未结客户发票，支持按逾期、最小逾期天数和客户关键字筛选（自动按部门隔离）", "Query posted unpaid Odoo customer invoices (receivables) with overdue and customer filters"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "department", Type: "string", Description: sdk.T("可选，部门名称", "Optional department name")},
			{Name: "overdue_only", Type: "boolean", Description: sdk.T("是否仅返回已逾期应收发票", "Return only overdue invoices")},
			{Name: "min_overdue_days", Type: "integer", Description: sdk.T("最小逾期天数筛选（如 90 表示逾期 90 天及以上）", "Minimum overdue days threshold")},
			{Name: "customer_keyword", Type: "string", Description: sdk.T("可选，客户名称、简称或合同号关键字", "Optional customer name, alias, or contract keyword")},
		},
		Handler: app.queryReceivables,
	})

	ext.Tool(sdk.Tool{
		Name:        "query_contracts",
		Description: sdk.T("查询 Odoo 销售合同/订单列表，支持按部门与客户关键字筛选（自动按部门隔离）", "Query Odoo sales orders / contracts scoped by caller department"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "department", Type: "string", Description: sdk.T("可选，部门名称", "Optional department name")},
			{Name: "customer_keyword", Type: "string", Description: sdk.T("可选，客户名称、简称或合同号关键字", "Optional customer name, alias, or contract keyword")},
		},
		Handler: app.queryContracts,
	})

	ext.Tool(sdk.Tool{
		Name:        "list_expenses",
		Description: sdk.T("查询 Odoo 员工费用报销单（自动按部门隔离，可筛选仅看本人提交）", "List Odoo hr.expense records scoped by department or current employee"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "department", Type: "string", Description: sdk.T("可选，部门名称", "Optional department name")},
			{Name: "mine_only", Type: "boolean", Description: sdk.T("是否仅查询当前员工本人的报销单", "Only return expenses belonging to the current employee")},
		},
		Handler: app.listExpenses,
	})

	// 写工具：不标 ReadOnly，交由内功台服务端二次确认保护
	ext.Tool(sdk.Tool{
		Name:        "submit_expense_draft",
		Description: sdk.T("在 Odoo ERP 中以当前员工本人身份创建差旅费用报销草稿（hr.expense），并自动执行 2026 差旅住宿标准与部门 85% 预算红线合规检查", "Create a real Odoo hr.expense draft for the current employee with hotel cap and 85% budget redline checks"),
		ReadOnly:    false,
		Params: []sdk.Param{
			{Name: "city", Type: "string", Required: true, Description: sdk.T("出差城市（如 南京、北京、苏州）", "Travel destination city")},
			{Name: "nights", Type: "integer", Required: true, Description: sdk.T("住宿晚数（正整数）", "Number of hotel nights (positive integer)")},
			{Name: "hotel_nightly_yuan", Type: "number", Required: true, Description: sdk.T("每晚住宿金额（元）", "Hotel cost per night in CNY")},
			{Name: "other_amount_yuan", Type: "number", Description: sdk.T("可选，其他差旅费用如交通/补贴（元，默认 0）", "Optional other travel expenses in CNY (default 0)")},
			{Name: "oa_travel_no", Type: "string", Description: sdk.T("可选，关联 OA 出差申请单号", "Optional OA travel request number")},
			{Name: "reason", Type: "string", Description: sdk.T("可选，出差事由说明", "Optional travel business reason")},
		},
		Handler: app.submitExpenseDraft,
	})

	return ext, app
}

// ---------- 配置解析与预检 ----------

func (a *adapterApp) connFromCall(c *sdk.Call) (odooConnConfig, error) {
	rawBase, _ := c.Config["base_url"].(string)
	if strings.TrimSpace(rawBase) == "" {
		return odooConnConfig{}, sdk.Errorf(sdk.CodeSetup, "管理员尚未配置 Odoo 服务地址（base_url）")
	}
	baseURL, err := normalizeOdooBaseURL(rawBase)
	if err != nil {
		return odooConnConfig{}, err
	}
	db, _ := c.Config["database"].(string)
	db = strings.TrimSpace(db)
	if db == "" {
		return odooConnConfig{}, sdk.Errorf(sdk.CodeSetup, "管理员尚未配置 Odoo 数据库名（database）")
	}
	adminLogin, _ := c.Config["admin_login"].(string)
	adminLogin = strings.TrimSpace(adminLogin)
	if adminLogin == "" {
		adminLogin = defaultAdminLogin
	}
	password := strings.TrimSpace(c.Shared)
	if password == "" {
		return odooConnConfig{}, sdk.Errorf(sdk.CodeSetup, "管理员尚未配置 Odoo 服务账号凭据（密码或 API Key）")
	}
	return odooConnConfig{
		BaseURL:    baseURL,
		Database:   db,
		AdminLogin: adminLogin,
		Password:   password,
	}, nil
}

func (a *adapterApp) validate(ctx context.Context, c *sdk.Call) error {
	rawBase, _ := c.Config["base_url"].(string)
	if strings.TrimSpace(rawBase) == "" {
		return sdk.Errorf(sdk.CodeInvalid, "base_url 不能为空")
	}
	baseURL, err := normalizeOdooBaseURL(rawBase)
	if err != nil {
		return err
	}
	db, _ := c.Config["database"].(string)
	db = strings.TrimSpace(db)
	if db == "" {
		return sdk.Errorf(sdk.CodeInvalid, "database 不能为空")
	}
	if rawMap, _ := c.Config["user_map"].(string); strings.TrimSpace(rawMap) != "" {
		if _, err := parseUserMap(rawMap); err != nil {
			return sdk.Errorf(sdk.CodeInvalid, "%v", err)
		}
	}
	adminLogin, _ := c.Config["admin_login"].(string)
	adminLogin = strings.TrimSpace(adminLogin)
	if adminLogin == "" {
		adminLogin = defaultAdminLogin
	}
	if pwd := strings.TrimSpace(c.Shared); pwd != "" {
		if _, err := a.odoo.Authenticate(ctx, baseURL, db, adminLogin, pwd); err != nil {
			return sdk.Errorf(sdk.CodeInvalid, "连接 Odoo 认证失败：%v", err)
		}
	}
	return nil
}

func parseUserMap(raw string) (map[string]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return map[string]string{}, nil
	}
	var m map[string]string
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil, fmt.Errorf("user_map 必须是合法 JSON 对象（如 {\"linxi\":\"linxi@vast.local\"}）：%w", err)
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

func parseFullScopeDepts(raw string) map[string]bool {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		raw = defaultFullScopeDepts
	}
	out := make(map[string]bool)
	for _, part := range strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '，' || r == ';' || r == '；'
	}) {
		if d := strings.TrimSpace(part); d != "" {
			out[d] = true
		}
	}
	return out
}

func callerLabel(u sdk.User) string {
	if s := strings.TrimSpace(u.Username); s != "" {
		return s
	}
	if s := strings.TrimSpace(u.Email); s != "" {
		return s
	}
	if s := strings.TrimSpace(u.ID); s != "" {
		return s
	}
	return "unknown"
}

// ---------- Fail-Closed 实时身份核验 + 动态部门锁 ----------

func (a *adapterApp) resolveCaller(ctx context.Context, cfg odooConnConfig, c *sdk.Call) (*resolvedCaller, error) {
	if c.User.System {
		return nil, sdk.Errorf(sdk.CodeForbidden, "系统令牌不能执行需要员工身份的 Odoo 业务操作")
	}

	rawMap, _ := c.Config["user_map"].(string)
	userMap, err := parseUserMap(rawMap)
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeSetup, "%v", err)
	}

	// 1. 优先从 user_map（按 idp_sub -> username -> email -> id）确定目标 Odoo login，否则回退至 email / username
	var mappedTarget string
	for _, key := range []string{c.User.IDPSub, c.User.Username, c.User.Email, c.User.ID} {
		nk := strings.ToLower(strings.TrimSpace(key))
		if nk == "" {
			continue
		}
		if target, ok := userMap[nk]; ok {
			mappedTarget = target
			break
		}
	}

	email := strings.TrimSpace(c.User.Email)
	username := strings.TrimSpace(c.User.Username)

	target := mappedTarget
	if target == "" {
		if email != "" {
			target = email
		} else {
			target = username
		}
	}
	if target == "" && email == "" {
		return nil, sdk.Errorf(sdk.CodeForbidden, "当前员工身份缺少用户名和邮箱信息，拒绝访问")
	}

	// 2. 带 active_test=false 实时查询 Odoo res.users，确保停用/离职账号同样能被查出并零延迟拦截
	var domain []any
	switch {
	case mappedTarget != "":
		if email != "" && !strings.EqualFold(mappedTarget, email) {
			domain = []any{"|", []any{"login", "=", mappedTarget}, []any{"email", "=", email}}
		} else {
			domain = []any{[]any{"login", "=", mappedTarget}}
		}
	case email != "" && username != "" && !strings.EqualFold(email, username):
		domain = []any{"|", "|", []any{"login", "=", email}, []any{"email", "=", email}, []any{"login", "=", username}}
	case email != "":
		domain = []any{"|", []any{"login", "=", email}, []any{"email", "=", email}}
	default:
		domain = []any{"|", []any{"login", "=", username}, []any{"email", "=", username}}
	}

	users, err := a.odoo.searchRead(
		ctx,
		cfg,
		"res.users",
		domain,
		[]string{"id", "name", "login", "email", "active", "partner_id", "employee_ids"},
		map[string]any{"context": map[string]any{"active_test": false}},
	)
	if err != nil {
		return nil, err
	}

	matchedUser, err := pickMatchedOdooUser(users, mappedTarget, email, username)
	if err != nil {
		return nil, err
	}
	if matchedUser == nil {
		return nil, sdk.Errorf(sdk.CodeForbidden, "当前员工（%s）未在 Odoo ERP 中建档，拒绝访问", callerLabel(c.User))
	}

	// 3. 实时核验 active 状态（离职/停用零延迟拒绝）
	if !odooBool(matchedUser["active"]) {
		return nil, sdk.Errorf(sdk.CodeForbidden, "员工（%s）在 Odoo ERP 中已停用/离职，零延迟拒绝访问", callerLabel(c.User))
	}

	// 4. 实时核验 ee_jwt 部门与跨部门全局范围（Fail-Closed）
	callerDept := strings.TrimSpace(c.User.Dept)
	rawFullScope, _ := c.Config["full_scope_depts"].(string)
	fullScopeSet := parseFullScopeDepts(rawFullScope)
	isFullScope := callerDept != "" && fullScopeSet[callerDept]

	if !isFullScope && callerDept == "" {
		return nil, sdk.Errorf(sdk.CodeForbidden, "当前员工（%s）未分配所属业务部门，禁止访问财务数据", callerLabel(c.User))
	}

	// 5. 解析对应的 hr.employee 记录
	odooUID := odooInt(matchedUser["id"])
	odooLogin := odooString(matchedUser["login"])
	odooName := odooString(matchedUser["name"])
	odooEmail := odooString(matchedUser["email"])
	if odooEmail == "" {
		odooEmail = email
	}

	empID, odooDept := a.resolveEmployee(ctx, cfg, odooUID, odooEmail, odooIntSlice(matchedUser["employee_ids"]))

	return &resolvedCaller{
		OdooUserID:     odooUID,
		OdooLogin:      odooLogin,
		OdooName:       odooName,
		EmployeeID:     empID,
		OdooDepartment: odooDept,
		Dept:           callerDept,
		IsFullScope:    isFullScope,
	}, nil
}

func pickMatchedOdooUser(rows []map[string]any, mappedTarget, email, username string) (map[string]any, error) {
	if len(rows) == 0 {
		return nil, nil
	}
	if len(rows) == 1 {
		return rows[0], nil
	}
	matchBy := func(pred func(map[string]any) bool) (map[string]any, int) {
		var found map[string]any
		cnt := 0
		for _, r := range rows {
			if pred(r) {
				found = r
				cnt++
			}
		}
		return found, cnt
	}
	checks := []func(map[string]any) bool{}
	if mappedTarget != "" {
		checks = append(checks, func(r map[string]any) bool {
			return strings.EqualFold(strings.TrimSpace(odooString(r["login"])), mappedTarget)
		})
	}
	if email != "" {
		checks = append(checks,
			func(r map[string]any) bool {
				return strings.EqualFold(strings.TrimSpace(odooString(r["login"])), email)
			},
			func(r map[string]any) bool {
				return strings.EqualFold(strings.TrimSpace(odooString(r["email"])), email)
			},
		)
	}
	if username != "" {
		checks = append(checks, func(r map[string]any) bool {
			return strings.EqualFold(strings.TrimSpace(odooString(r["login"])), username)
		})
	}
	for _, fn := range checks {
		found, cnt := matchBy(fn)
		if cnt == 1 {
			return found, nil
		}
		if cnt > 1 {
			return nil, sdk.Errorf(sdk.CodeForbidden, "Odoo 中存在多个同名/同邮箱账号，为防串权已拒绝访问，请联系管理员在 user_map 中显式绑定")
		}
	}
	return nil, sdk.Errorf(sdk.CodeForbidden, "Odoo 中存在多条候选账号且无法唯一确定身份，已拒绝访问")
}

func (a *adapterApp) resolveEmployee(ctx context.Context, cfg odooConnConfig, odooUserID int64, email string, fallbackEmpIDs []int64) (int64, string) {
	var domain []any
	if email != "" {
		domain = []any{"|", []any{"user_id", "=", odooUserID}, []any{"work_email", "=", email}}
	} else {
		domain = []any{[]any{"user_id", "=", odooUserID}}
	}
	rows, err := a.odoo.searchRead(ctx, cfg, "hr.employee", domain, []string{"id", "name", "user_id", "work_email", "department_id"}, nil)
	if err == nil && len(rows) > 0 {
		// 优先选择 user_id 精确绑定的员工档案
		for _, r := range rows {
			if odooMany2OneID(r["user_id"]) == odooUserID {
				return odooInt(r["id"]), odooMany2OneName(r["department_id"])
			}
		}
		return odooInt(rows[0]["id"]), odooMany2OneName(rows[0]["department_id"])
	}
	if len(fallbackEmpIDs) > 0 {
		return fallbackEmpIDs[0], ""
	}
	return 0, ""
}

// resolveTargetDept 强约束目标查询部门：
//   - full_scope 部门：允许任意 requestedDept（空表示跨全部门）；
//   - 普通业务部门：若 requestedDept 非空且不等于自身实时部门，立刻 CodeForbidden 拦截；否则强行限定为自身实时部门。
func resolveTargetDept(caller *resolvedCaller, requestedDept string) (string, error) {
	req := strings.TrimSpace(requestedDept)
	if caller.IsFullScope {
		return req, nil
	}
	if req != "" && req != caller.Dept {
		return "", sdk.Errorf(sdk.CodeForbidden, "越权访问拦截：仅允许查询本部门（%s）财务数据，禁止跨部门查询（%s）", caller.Dept, req)
	}
	return caller.Dept, nil
}

// ---------- MCP 工具实现 ----------

func (a *adapterApp) whoami(ctx context.Context, c *sdk.Call) (any, error) {
	cfg, err := a.connFromCall(c)
	if err != nil {
		return nil, err
	}
	caller, err := a.resolveCaller(ctx, cfg, c)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"database":            cfg.Database,
		"odoo_user_id":        caller.OdooUserID,
		"odoo_login":          caller.OdooLogin,
		"odoo_name":           caller.OdooName,
		"employee_id":         caller.EmployeeID,
		"odoo_department":     caller.OdooDepartment,
		"enforced_department": caller.Dept,
		"full_scope":          caller.IsFullScope,
	}, nil
}

func (a *adapterApp) queryBudgets(ctx context.Context, c *sdk.Call) (any, error) {
	cfg, err := a.connFromCall(c)
	if err != nil {
		return nil, err
	}
	caller, err := a.resolveCaller(ctx, cfg, c)
	if err != nil {
		return nil, err
	}
	targetDept, err := resolveTargetDept(caller, c.String("department"))
	if err != nil {
		return nil, err
	}
	rows, err := a.queryBudgetsForDept(ctx, cfg, targetDept)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"enforced_department": targetDept,
		"count":               len(rows),
		"budgets":             rows,
	}, nil
}

func (a *adapterApp) queryBudgetsForDept(ctx context.Context, cfg odooConnConfig, targetDept string) ([]budgetRow, error) {
	accounts, err := a.odoo.searchRead(ctx, cfg, "account.analytic.account", []any{}, []string{"id", "name", "code"}, nil)
	if err != nil {
		return nil, err
	}

	type accMeta struct {
		id       int64
		code     string
		name     string
		dept     string
		category string
	}
	var matched []accMeta
	var accountIDs []int64

	for _, acc := range accounts {
		id := odooInt(acc["id"])
		code := strings.TrimSpace(odooString(acc["code"]))
		name := strings.TrimSpace(odooString(acc["name"]))
		dept, category := parseAnalyticAccountDept(name, code)

		isDeptAccount := strings.HasPrefix(strings.ToUpper(code), "DEPT_") || (targetDept != "" && dept == targetDept)
		if !isDeptAccount || dept == "" {
			continue
		}
		if targetDept != "" && dept != targetDept {
			continue
		}
		matched = append(matched, accMeta{
			id:       id,
			code:     code,
			name:     name,
			dept:     dept,
			category: category,
		})
		accountIDs = append(accountIDs, id)
	}

	if len(matched) == 0 {
		return []budgetRow{}, nil
	}

	lines, err := a.odoo.searchRead(
		ctx,
		cfg,
		"account.analytic.line",
		[]any{[]any{"account_id", "in", accountIDs}},
		[]string{"id", "name", "account_id", "amount", "date"},
		nil,
	)
	if err != nil {
		return nil, err
	}

	budgetByAcc := make(map[int64]float64, len(matched))
	usedByAcc := make(map[int64]float64, len(matched))
	for _, ln := range lines {
		accID := odooMany2OneID(ln["account_id"])
		if accID == 0 {
			accID = odooInt(ln["account_id"])
		}
		amt := odooFloat(ln["amount"])
		if amt > 0 {
			budgetByAcc[accID] += amt
		} else if amt < 0 {
			usedByAcc[accID] += -amt
		}
	}

	out := make([]budgetRow, 0, len(matched))
	for _, m := range matched {
		budgetYuan := round2(budgetByAcc[m.id])
		usedYuan := round2(usedByAcc[m.id])
		remainingYuan := round2(budgetYuan - usedYuan)
		usagePct := 0.0
		if budgetYuan > 0 {
			usagePct = round2((usedYuan / budgetYuan) * 100.0)
		}
		out = append(out, budgetRow{
			AccountID:         m.id,
			Code:              m.code,
			Name:              m.name,
			Department:        m.dept,
			Category:          m.category,
			BudgetYuan:        budgetYuan,
			UsedYuan:          usedYuan,
			RemainingYuan:     remainingYuan,
			BudgetWan:         round2(budgetYuan / 10000.0),
			UsedWan:           round2(usedYuan / 10000.0),
			UsagePct:          usagePct,
			AlertThresholdPct: budgetAlertThreshold,
			RedlineBreached:   usagePct >= budgetAlertThreshold,
		})
	}
	return out, nil
}

func (a *adapterApp) queryReceivables(ctx context.Context, c *sdk.Call) (any, error) {
	cfg, err := a.connFromCall(c)
	if err != nil {
		return nil, err
	}
	caller, err := a.resolveCaller(ctx, cfg, c)
	if err != nil {
		return nil, err
	}
	targetDept, err := resolveTargetDept(caller, c.String("department"))
	if err != nil {
		return nil, err
	}

	overdueOnly := boolArg(c.Args["overdue_only"])
	minOverdueDays := intArg(c.Args["min_overdue_days"], 0)
	keyword := strings.ToLower(strings.TrimSpace(c.String("customer_keyword")))

	moves, err := a.odoo.searchRead(
		ctx,
		cfg,
		"account.move",
		[]any{
			[]any{"move_type", "=", "out_invoice"},
			[]any{"state", "=", "posted"},
			[]any{"payment_state", "!=", "paid"},
		},
		[]string{
			"id", "name", "partner_id", "invoice_origin", "ref",
			"invoice_date", "invoice_date_due", "amount_total", "amount_residual",
			"payment_state", "narration",
		},
		nil,
	)
	if err != nil {
		return nil, err
	}

	today := dateOnly(a.now())
	rows := make([]map[string]any, 0, len(moves))
	totalResidual := 0.0

	for _, mv := range moves {
		ref := strings.TrimSpace(odooString(mv["ref"]))
		origin := strings.TrimSpace(odooString(mv["invoice_origin"]))
		narration := strings.TrimSpace(odooString(mv["narration"]))
		partnerName := odooMany2OneName(mv["partner_id"])
		invoiceNo := strings.TrimSpace(odooString(mv["name"]))

		dept, contractNo, customerShort := extractAttribution(ref, origin, narration)
		if targetDept != "" && dept != targetDept {
			continue
		}

		dueStr := strings.TrimSpace(odooString(mv["invoice_date_due"]))
		overdueDays := calcOverdueDays(dueStr, today)
		if overdueOnly && overdueDays <= 0 {
			continue
		}
		if minOverdueDays > 0 && overdueDays < minOverdueDays {
			continue
		}
		if keyword != "" && !matchesKeyword(keyword, partnerName, ref, origin, customerShort, contractNo, invoiceNo) {
			continue
		}

		amountTotal := round2(odooFloat(mv["amount_total"]))
		amountResidual := round2(odooFloat(mv["amount_residual"]))
		totalResidual += amountResidual

		rows = append(rows, map[string]any{
			"id":                  odooInt(mv["id"]),
			"invoice_no":          invoiceNo,
			"department":          dept,
			"customer_name":       partnerName,
			"customer_short":      customerShort,
			"contract_no":         contractNo,
			"ref":                 ref,
			"invoice_origin":      origin,
			"invoice_date":        odooString(mv["invoice_date"]),
			"invoice_date_due":    dueStr,
			"overdue_days":        overdueDays,
			"amount_total_yuan":   amountTotal,
			"amount_residual_yuan": amountResidual,
			"amount_residual_wan": round2(amountResidual / 10000.0),
			"payment_state":       odooString(mv["payment_state"]),
		})
	}

	totalResidual = round2(totalResidual)
	return map[string]any{
		"enforced_department": targetDept,
		"count":               len(rows),
		"total_residual_yuan": totalResidual,
		"total_residual_wan":  round2(totalResidual / 10000.0),
		"rows":                rows,
	}, nil
}

func (a *adapterApp) queryContracts(ctx context.Context, c *sdk.Call) (any, error) {
	cfg, err := a.connFromCall(c)
	if err != nil {
		return nil, err
	}
	caller, err := a.resolveCaller(ctx, cfg, c)
	if err != nil {
		return nil, err
	}
	targetDept, err := resolveTargetDept(caller, c.String("department"))
	if err != nil {
		return nil, err
	}
	keyword := strings.ToLower(strings.TrimSpace(c.String("customer_keyword")))

	orders, err := a.odoo.searchRead(
		ctx,
		cfg,
		"sale.order",
		[]any{},
		[]string{"id", "name", "partner_id", "client_order_ref", "date_order", "amount_total", "state", "invoice_status"},
		nil,
	)
	if err != nil {
		return nil, err
	}

	rows := make([]map[string]any, 0, len(orders))
	totalAmount := 0.0

	for _, so := range orders {
		orderNo := strings.TrimSpace(odooString(so["name"]))
		partnerName := odooMany2OneName(so["partner_id"])
		clientRef := strings.TrimSpace(odooString(so["client_order_ref"]))

		dept, contractNo, customerShort := parseTaggedRef(clientRef)
		if targetDept != "" && dept != targetDept {
			continue
		}
		if keyword != "" && !matchesKeyword(keyword, partnerName, clientRef, customerShort, contractNo, orderNo) {
			continue
		}

		amt := round2(odooFloat(so["amount_total"]))
		totalAmount += amt
		rows = append(rows, map[string]any{
			"id":                odooInt(so["id"]),
			"order_no":          orderNo,
			"department":        dept,
			"customer_name":     partnerName,
			"customer_short":    customerShort,
			"contract_no":       contractNo,
			"client_order_ref":  clientRef,
			"date_order":        odooString(so["date_order"]),
			"amount_total_yuan": amt,
			"amount_total_wan":  round2(amt / 10000.0),
			"state":             odooString(so["state"]),
			"invoice_status":    odooString(so["invoice_status"]),
		})
	}

	totalAmount = round2(totalAmount)
	return map[string]any{
		"enforced_department": targetDept,
		"count":               len(rows),
		"total_amount_yuan":   totalAmount,
		"total_amount_wan":    round2(totalAmount / 10000.0),
		"rows":                rows,
	}, nil
}

func (a *adapterApp) listExpenses(ctx context.Context, c *sdk.Call) (any, error) {
	cfg, err := a.connFromCall(c)
	if err != nil {
		return nil, err
	}
	caller, err := a.resolveCaller(ctx, cfg, c)
	if err != nil {
		return nil, err
	}
	targetDept, err := resolveTargetDept(caller, c.String("department"))
	if err != nil {
		return nil, err
	}
	mineOnly := boolArg(c.Args["mine_only"])

	if mineOnly && caller.EmployeeID <= 0 {
		return map[string]any{
			"enforced_department": targetDept,
			"mine_only":           true,
			"count":               0,
			"total_amount_yuan":   0.0,
			"rows":                []map[string]any{},
		}, nil
	}

	var domain []any
	if mineOnly {
		domain = []any{[]any{"employee_id", "=", caller.EmployeeID}}
	}

	expenses, err := a.odoo.searchRead(
		ctx,
		cfg,
		"hr.expense",
		domain,
		[]string{"id", "name", "employee_id", "product_id", "total_amount_currency", "total_amount", "date", "state", "description"},
		nil,
	)
	if err != nil {
		return nil, err
	}

	// 建立 employee_id -> department_name 索引，结合标题/描述中的 [部门] 标签实现准确部门过滤
	empDeptMap := make(map[int64]string)
	if !mineOnly {
		if emps, empErr := a.odoo.searchRead(ctx, cfg, "hr.employee", []any{}, []string{"id", "department_id"}, nil); empErr == nil {
			for _, emp := range emps {
				if id := odooInt(emp["id"]); id > 0 {
					empDeptMap[id] = odooMany2OneName(emp["department_id"])
				}
			}
		}
	}

	rows := make([]map[string]any, 0, len(expenses))
	totalAmount := 0.0

	for _, exp := range expenses {
		empID := odooMany2OneID(exp["employee_id"])
		empName := odooMany2OneName(exp["employee_id"])
		expName := strings.TrimSpace(odooString(exp["name"]))
		desc := strings.TrimSpace(odooString(exp["description"]))

		taggedDept, _, _ := extractAttribution(expName, desc)
		dept := taggedDept
		if dept == "" {
			dept = empDeptMap[empID]
		}
		if mineOnly && empID != caller.EmployeeID {
			continue
		}
		if !mineOnly && targetDept != "" {
			if taggedDept != targetDept && empDeptMap[empID] != targetDept {
				continue
			}
		}

		amt := odooFloat(exp["total_amount_currency"])
		if amt == 0 {
			amt = odooFloat(exp["total_amount"])
		}
		amt = round2(amt)
		totalAmount += amt

		rows = append(rows, map[string]any{
			"id":                odooInt(exp["id"]),
			"name":              expName,
			"department":        dept,
			"employee_id":       empID,
			"employee_name":     empName,
			"product_name":      odooMany2OneName(exp["product_id"]),
			"total_amount_yuan": amt,
			"date":              odooString(exp["date"]),
			"state":             odooString(exp["state"]),
			"description":       desc,
		})
	}

	return map[string]any{
		"enforced_department": targetDept,
		"mine_only":           mineOnly,
		"count":               len(rows),
		"total_amount_yuan":   round2(totalAmount),
		"rows":                rows,
	}, nil
}

func (a *adapterApp) submitExpenseDraft(ctx context.Context, c *sdk.Call) (any, error) {
	cfg, err := a.connFromCall(c)
	if err != nil {
		return nil, err
	}
	caller, err := a.resolveCaller(ctx, cfg, c)
	if err != nil {
		return nil, err
	}
	if caller.EmployeeID <= 0 {
		return nil, sdk.Errorf(sdk.CodeForbidden, "当前员工（%s）未在 Odoo HR 中建立员工档案（hr.employee），无法提交报销草稿", callerLabel(c.User))
	}

	city := strings.TrimSpace(c.String("city"))
	if city == "" {
		return nil, sdk.Errorf(sdk.CodeInvalid, "city（出差城市）不能为空")
	}
	nights := intArg(c.Args["nights"], 0)
	if nights <= 0 {
		return nil, sdk.Errorf(sdk.CodeInvalid, "nights（住宿晚数）必须为正整数")
	}
	hotelNightly, ok := floatArg(c.Args["hotel_nightly_yuan"])
	if !ok || hotelNightly < 0 {
		return nil, sdk.Errorf(sdk.CodeInvalid, "hotel_nightly_yuan（每晚住宿金额）必须为非负数字")
	}
	otherYuan := 0.0
	if _, has := c.Args["other_amount_yuan"]; has {
		v, ok := floatArg(c.Args["other_amount_yuan"])
		if !ok || v < 0 {
			return nil, sdk.Errorf(sdk.CodeInvalid, "other_amount_yuan（其他费用）必须为非负数字")
		}
		otherYuan = v
	}
	oaTravelNo := strings.TrimSpace(c.String("oa_travel_no"))
	reason := strings.TrimSpace(c.String("reason"))

	// 1. 制度合规检查：2026 差旅住宿上限 + 部门差旅预算 85% 红线
	cityLimit := cityHotelLimit(city)
	warnings := make([]string, 0, 2)
	if hotelNightly > cityLimit {
		warnings = append(warnings, fmt.Sprintf("住宿超标：%s 2026版标准上限 %.0f元/晚，当前申报 %.0f元/晚", city, cityLimit, hotelNightly))
	}

	budgetUsagePct := 0.0
	if caller.Dept != "" {
		if budgets, bErr := a.queryBudgetsForDept(ctx, cfg, caller.Dept); bErr == nil && len(budgets) > 0 {
			picked := pickTravelBudget(budgets)
			budgetUsagePct = picked.UsagePct
			if picked.UsagePct >= budgetAlertThreshold {
				warnings = append(warnings, fmt.Sprintf("部门差旅预算预警：%s 差旅预算使用率已达 %.1f%%，触发 85%% 预警红线，需大区总加签", caller.Dept, picked.UsagePct))
			}
		}
	}

	// 2. 查找可报销费用类型 product.product（优先匹配「差旅」「住宿」）
	products, err := a.odoo.searchRead(
		ctx,
		cfg,
		"product.product",
		[]any{[]any{"can_be_expensed", "=", true}},
		[]string{"id", "name"},
		nil,
	)
	if err != nil {
		return nil, err
	}
	productID := pickExpenseProduct(products)
	if productID <= 0 {
		return nil, sdk.Errorf(sdk.CodeSetup, "Odoo 中未找到可报销的费用科目（product.product where can_be_expensed=true）")
	}

	// 3. 计算报销总额并写入真实 Odoo hr.expense 草稿
	totalYuan := round2(hotelNightly*float64(nights) + otherYuan)
	todayStr := a.now().Format("2006-01-02")

	expName := fmt.Sprintf("[%s] %s出差报销（%d晚）", caller.Dept, city, nights)
	if oaTravelNo != "" {
		expName = fmt.Sprintf("%s %s", expName, oaTravelNo)
	}

	var descParts []string
	descParts = append(descParts, fmt.Sprintf("出差城市：%s，住宿：%d晚 × %.2f元/晚，其他费用：%.2f元，合计：%.2f元", city, nights, hotelNightly, otherYuan, totalYuan))
	if oaTravelNo != "" {
		descParts = append(descParts, "OA出差单号："+oaTravelNo)
	}
	if reason != "" {
		descParts = append(descParts, "出差事由："+reason)
	}
	if len(warnings) > 0 {
		descParts = append(descParts, "合规预警："+strings.Join(warnings, "；"))
	}

	caps := a.odoo.getExpenseWriteCaps(ctx, cfg)
	vals := map[string]any{
		"name":        expName,
		"employee_id": caller.EmployeeID,
		"product_id":  productID,
		"quantity":    1,
		"date":        todayStr,
		"description": strings.Join(descParts, "\n"),
	}
	if caps.hasTotalAmountCurrency {
		vals["total_amount_currency"] = totalYuan
	}
	if caps.hasPriceUnit {
		vals["price_unit"] = totalYuan
	}
	if !caps.hasTotalAmountCurrency && caps.hasTotalAmount {
		vals["total_amount"] = totalYuan
	}

	var rawCreated json.RawMessage
	if err := a.odoo.executeAsAdmin(ctx, cfg, "hr.expense", "create", []any{vals}, nil, &rawCreated); err != nil {
		return nil, err
	}
	expenseID := parseCreatedID(rawCreated)
	if expenseID <= 0 {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "Odoo 创建 hr.expense 返回了异常记录 ID：%s", strings.TrimSpace(string(rawCreated)))
	}

	return map[string]any{
		"ok":                  true,
		"odoo_expense_id":     expenseID,
		"enforced_department": caller.Dept,
		"employee_id":         caller.EmployeeID,
		"city":                city,
		"nights":              nights,
		"hotel_nightly_yuan":  round2(hotelNightly),
		"other_amount_yuan":   round2(otherYuan),
		"total_amount_yuan":   totalYuan,
		"city_limit_yuan":     cityLimit,
		"budget_usage_pct":    budgetUsagePct,
		"policy_warnings":     warnings,
	}, nil
}

// ---------- 约定解析与业务辅助函数 ----------

// parseAnalyticAccountDept 解析预算核算账户名称，约定格式："<部门名> - <类别>"（如 "华东事业部 - 差旅费预算"）或 "<部门名>"。
func parseAnalyticAccountDept(name, code string) (dept, category string) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", ""
	}
	for _, sep := range []string{" - ", " — ", "－", "-"} {
		if idx := strings.Index(name, sep); idx > 0 {
			dept = strings.TrimSpace(name[:idx])
			category = strings.TrimSpace(name[idx+len(sep):])
			return dept, category
		}
	}
	if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(code)), "DEPT_") {
		return name, "综合预算"
	}
	return "", ""
}

// parseTaggedRef 解析部门归属标签约定："[华东事业部] HT-2026-HD-001 | 苏移"（兼容全角【】）。
func parseTaggedRef(raw string) (dept, contractNo, customerShort string) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", ""
	}
	var rest string
	switch {
	case strings.HasPrefix(s, "["):
		if idx := strings.Index(s, "]"); idx > 1 {
			dept = strings.TrimSpace(s[1:idx])
			rest = strings.TrimSpace(s[idx+1:])
		}
	case strings.HasPrefix(s, "【"):
		if idx := strings.Index(s, "】"); idx > len("【") {
			dept = strings.TrimSpace(s[len("【"):idx])
			rest = strings.TrimSpace(s[idx+len("】"):])
		}
	default:
		rest = s
	}
	if rest == "" {
		return dept, "", ""
	}
	if bar := strings.Index(rest, "|"); bar >= 0 {
		contractNo = strings.TrimSpace(rest[:bar])
		customerShort = strings.TrimSpace(rest[bar+1:])
	} else {
		contractNo = rest
	}
	return dept, contractNo, customerShort
}

func extractAttribution(candidates ...string) (dept, contractNo, customerShort string) {
	for _, cand := range candidates {
		d, c, s := parseTaggedRef(cand)
		if d != "" {
			return d, c, s
		}
	}
	for _, cand := range candidates {
		if strings.TrimSpace(cand) != "" {
			_, c, s := parseTaggedRef(cand)
			return "", c, s
		}
	}
	return "", "", ""
}

func cityHotelLimit(city string) float64 {
	c := strings.TrimSpace(city)
	c = strings.TrimSuffix(c, "市")
	switch c {
	case "北京", "上海", "广州", "深圳":
		return 650
	case "南京", "杭州", "苏州", "成都", "武汉", "重庆", "西安", "天津":
		return 550
	default:
		return 420
	}
}

func pickTravelBudget(budgets []budgetRow) budgetRow {
	for _, b := range budgets {
		if strings.Contains(b.Name, "差旅") || strings.Contains(b.Category, "差旅") || strings.Contains(strings.ToUpper(b.Code), "TRAVEL") {
			return b
		}
	}
	return budgets[0]
}

func pickExpenseProduct(products []map[string]any) int64 {
	var first int64
	for _, p := range products {
		id := odooInt(p["id"])
		if id <= 0 {
			continue
		}
		if first == 0 {
			first = id
		}
		name := strings.ToLower(odooString(p["name"]))
		if strings.Contains(name, "差旅") || strings.Contains(name, "住宿") || strings.Contains(name, "travel") || strings.Contains(name, "hotel") {
			return id
		}
	}
	return first
}

func parseCreatedID(raw json.RawMessage) int64 {
	var single any
	if err := json.Unmarshal(raw, &single); err != nil {
		return 0
	}
	if arr, ok := single.([]any); ok && len(arr) > 0 {
		return odooInt(arr[0])
	}
	return odooInt(single)
}

func dateOnly(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

func calcOverdueDays(dueStr string, today time.Time) int {
	dueStr = strings.TrimSpace(dueStr)
	if len(dueStr) >= 10 {
		dueStr = dueStr[:10]
	}
	if dueStr == "" {
		return 0
	}
	due, err := time.Parse("2006-01-02", dueStr)
	if err != nil {
		return 0
	}
	due = dateOnly(due)
	if !today.After(due) {
		return 0
	}
	return int(today.Sub(due).Hours() / 24)
}

func matchesKeyword(kw string, fields ...string) bool {
	for _, f := range fields {
		if strings.Contains(strings.ToLower(f), kw) {
			return true
		}
	}
	return false
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func intArg(v any, fallback int) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case int64:
		return int(x)
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return int(n)
		}
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return n
		}
	}
	return fallback
}

func floatArg(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case json.Number:
		if f, err := x.Float64(); err == nil {
			return f, true
		}
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(x), 64); err == nil {
			return f, true
		}
	}
	return 0, false
}

func boolArg(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		b, _ := strconv.ParseBool(strings.TrimSpace(x))
		return b
	}
	return false
}

func envOr(k, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return fallback
}

// RunCLI runs the standalone Odoo ERP adapter HTTP server with CLI flags.
func RunCLI(args []string) error {
	fs := flag.NewFlagSet("odoo-erp", flag.ContinueOnError)
	listen := fs.String("listen", envOr("EXTENSION_ADDR", ":9105"), "HTTP 监听地址（例如 127.0.0.1:9105）")
	issuer := fs.String("issuer", envOr("DSH_NEIGONG_ISSUER", ""), "dsh-neigong 签发方地址（iss），为空时自动取 DSH_NEIGONG_ISSUER")
	audience := fs.String("audience", envOr("DSH_NEIGONG_AUDIENCE", ""), "ee_jwt 目标受众（aud），为空时默认取 -id")
	insecureDev := fs.Bool("insecure-dev", os.Getenv("DSH_NEIGONG_INSECURE") == "1", "仅本机开发使用：跳过 ee_jwt 签名校验（禁止在生产开启）")
	id := fs.String("id", envOr("ODOO_EXT_ID", "official/odoo-erp"), "扩展唯一标识（Manifest ID）")
	if err := fs.Parse(args); err != nil {
		return err
	}

	extID := strings.TrimSpace(*id)
	if extID == "" {
		extID = "official/odoo-erp"
	}

	entEEURL := strings.TrimSpace(os.Getenv("DSH_NEIGONG_URL"))
	if entEEURL == "" && strings.TrimSpace(*issuer) != "" {
		entEEURL = strings.TrimSpace(*issuer)
	}

	opts := sdk.Options{
		EntEEURL: entEEURL,
		Issuer:   strings.TrimSpace(*issuer),
		Audience: strings.TrimSpace(*audience),
		Insecure: *insecureDev,
	}

	ext := Build(extID, opts, nil)
	log.Printf("odoo-erp-adapter (%s) listening on %s (insecure_dev=%v)", extID, *listen, *insecureDev)
	return ext.ListenAndServe(*listen)
}
