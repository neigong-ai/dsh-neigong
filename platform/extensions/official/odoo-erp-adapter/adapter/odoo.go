package odooadapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

// odooConnConfig 保存一次调用所需的 Odoo 连接参数（来自 X-Ent-Config 与 X-DshEnt-Shared-Credential）。
type odooConnConfig struct {
	BaseURL    string
	Database   string
	AdminLogin string
	Password   string
}

type expenseWriteCaps struct {
	hasTotalAmountCurrency bool
	hasPriceUnit           bool
	hasTotalAmount         bool
}

// odooClient 封装原生 Odoo 17 / 18 JSON-RPC 2.0 客户端（POST {base_url}/jsonrpc）。
// 支持按 (base_url, db, admin_login, credHash) 缓存服务账号 uid，并在错误时自动失效重登。
type odooClient struct {
	hc    *http.Client
	reqID atomic.Int64

	uidMu    sync.Mutex
	uidCache map[string]int64

	schemaMu       sync.Mutex
	expenseSchemas map[string]expenseWriteCaps
}

func newOdooClient(hc *http.Client) *odooClient {
	if hc == nil {
		hc = &http.Client{Timeout: 20 * time.Second}
	}
	return &odooClient{
		hc:             hc,
		uidCache:       make(map[string]int64),
		expenseSchemas: make(map[string]expenseWriteCaps),
	}
}

func normalizeOdooBaseURL(raw string) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(raw), "/")
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", sdk.Errorf(sdk.CodeInvalid, "Odoo 服务地址（base_url）不合法：%q", raw)
	}
	return base, nil
}

func uidCacheKey(baseURL, db, login, password string) string {
	sum := sha256.Sum256([]byte(password))
	return baseURL + "|" + db + "|" + login + "|" + hex.EncodeToString(sum[:])
}

type odooRPCRequest struct {
	JSONRPC string        `json:"jsonrpc"`
	Method  string        `json:"method"`
	Params  odooRPCParams `json:"params"`
	ID      int64         `json:"id"`
}

type odooRPCParams struct {
	Service string `json:"service"`
	Method  string `json:"method"`
	Args    []any  `json:"args"`
}

type odooRPCErrorData struct {
	Name      string `json:"name"`
	Message   string `json:"message"`
	Debug     string `json:"debug"`
	Arguments []any  `json:"arguments"`
}

type odooRPCError struct {
	Code    int              `json:"code"`
	Message string           `json:"message"`
	Data    odooRPCErrorData `json:"data"`
}

type odooRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *odooRPCError   `json:"error"`
}

func (c *odooClient) callJSONRPC(ctx context.Context, baseURL, service, method string, args []any) (json.RawMessage, error) {
	endpoint := strings.TrimRight(baseURL, "/") + "/jsonrpc"
	payload := odooRPCRequest{
		JSONRPC: "2.0",
		Method:  "call",
		Params: odooRPCParams{
			Service: service,
			Method:  method,
			Args:    args,
		},
		ID: c.reqID.Add(1),
	}
	rawReq, err := json.Marshal(payload)
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeInternal, "构造 Odoo JSON-RPC 请求失败：%v", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawReq))
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeInvalid, "创建 Odoo 请求失败：%v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "无法连接 Odoo ERP（%s）：%v", baseURL, err)
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "读取 Odoo 响应失败：%v", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail := strings.TrimSpace(string(rawResp))
		if len(detail) > 240 {
			detail = detail[:240]
		}
		return nil, sdk.Errorf(sdk.CodeUnavailable, "Odoo HTTP 异常（%d）：%s", resp.StatusCode, detail)
	}

	var rpcResp odooRPCResponse
	if err := json.Unmarshal(rawResp, &rpcResp); err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "解析 Odoo JSON-RPC 响应失败：%v", err)
	}
	if rpcResp.Error != nil {
		return nil, mapOdooRPCError(rpcResp.Error)
	}
	return rpcResp.Result, nil
}

func mapOdooRPCError(e *odooRPCError) error {
	name := strings.TrimSpace(e.Data.Name)
	msg := strings.TrimSpace(e.Data.Message)
	if msg == "" {
		msg = strings.TrimSpace(e.Message)
	}
	if len(msg) > 300 {
		msg = msg[:300]
	}
	lowerName := strings.ToLower(name)
	switch {
	case strings.Contains(lowerName, "accessdenied"):
		return sdk.Errorf(sdk.CodeSetup, "Odoo 服务账号认证失败（AccessDenied）：%s", msg)
	case strings.Contains(lowerName, "accesserror"):
		return sdk.Errorf(sdk.CodeForbidden, "Odoo 权限拒绝（AccessError）：%s", msg)
	case strings.Contains(lowerName, "validationerror") || strings.Contains(lowerName, "usererror"):
		return sdk.Errorf(sdk.CodeInvalid, "Odoo 业务校验未通过：%s", msg)
	case strings.Contains(lowerName, "missingerror"):
		return sdk.Errorf(sdk.CodeNotFound, "Odoo 中找不到对应记录：%s", msg)
	default:
		if name != "" {
			return sdk.Errorf(sdk.CodeUnavailable, "Odoo RPC 错误（%s）：%s", name, msg)
		}
		return sdk.Errorf(sdk.CodeUnavailable, "Odoo RPC 错误：%s", msg)
	}
}

// Authenticate 调用 Odoo common.authenticate 获取数字 uid。
// Odoo 认证失败时返回 JSON false 或 0。
func (c *odooClient) Authenticate(ctx context.Context, baseURL, db, login, password string) (int64, error) {
	raw, err := c.callJSONRPC(ctx, baseURL, "common", "authenticate", []any{
		db, login, password, map[string]any{},
	})
	if err != nil {
		return 0, err
	}
	var result any
	if err := json.Unmarshal(raw, &result); err != nil {
		return 0, sdk.Errorf(sdk.CodeUnavailable, "解析 Odoo authenticate 返回失败：%v", err)
	}
	uid := odooInt(result)
	if uid <= 0 {
		return 0, sdk.Errorf(sdk.CodeSetup, "Odoo 服务账号认证失败（db=%s, login=%s），请核对管理员密码或 API Key", db, login)
	}
	return uid, nil
}

// getAdminUID 从缓存获取服务账号 uid，未命中则实时登录并缓存。
func (c *odooClient) getAdminUID(ctx context.Context, cfg odooConnConfig) (uid int64, fromCache bool, err error) {
	key := uidCacheKey(cfg.BaseURL, cfg.Database, cfg.AdminLogin, cfg.Password)
	c.uidMu.Lock()
	if cached, ok := c.uidCache[key]; ok && cached > 0 {
		c.uidMu.Unlock()
		return cached, true, nil
	}
	c.uidMu.Unlock()

	uid, err = c.Authenticate(ctx, cfg.BaseURL, cfg.Database, cfg.AdminLogin, cfg.Password)
	if err != nil {
		return 0, false, err
	}
	c.uidMu.Lock()
	c.uidCache[key] = uid
	c.uidMu.Unlock()
	return uid, false, nil
}

// invalidateAdminUID 清理指定凭据对应的 uid 缓存。
func (c *odooClient) invalidateAdminUID(cfg odooConnConfig) {
	key := uidCacheKey(cfg.BaseURL, cfg.Database, cfg.AdminLogin, cfg.Password)
	c.uidMu.Lock()
	delete(c.uidCache, key)
	c.uidMu.Unlock()
}

// ExecuteKw 调用 Odoo object.execute_kw。
func (c *odooClient) ExecuteKw(ctx context.Context, baseURL, db string, uid int64, password, model, method string, args []any, kwargs map[string]any, out any) error {
	if args == nil {
		args = []any{}
	}
	if kwargs == nil {
		kwargs = map[string]any{}
	}
	raw, err := c.callJSONRPC(ctx, baseURL, "object", "execute_kw", []any{
		db, uid, password, model, method, args, kwargs,
	})
	if err != nil {
		return err
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return sdk.Errorf(sdk.CodeUnavailable, "解析 Odoo %s.%s 响应失败：%v", model, method, err)
		}
	}
	return nil
}

// executeAsAdmin 使用缓存的服务账号 uid 执行 execute_kw；发生错误时立即失效缓存，若来自缓存则重登一次重试。
func (c *odooClient) executeAsAdmin(ctx context.Context, cfg odooConnConfig, model, method string, args []any, kwargs map[string]any, out any) error {
	uid, fromCache, err := c.getAdminUID(ctx, cfg)
	if err != nil {
		return err
	}
	err = c.ExecuteKw(ctx, cfg.BaseURL, cfg.Database, uid, cfg.Password, model, method, args, kwargs, out)
	if err != nil {
		c.invalidateAdminUID(cfg)
		if fromCache {
			uid, _, authErr := c.getAdminUID(ctx, cfg)
			if authErr != nil {
				return authErr
			}
			err = c.ExecuteKw(ctx, cfg.BaseURL, cfg.Database, uid, cfg.Password, model, method, args, kwargs, out)
			if err != nil {
				c.invalidateAdminUID(cfg)
				return err
			}
			return nil
		}
		return err
	}
	return nil
}

// searchRead 是 executeAsAdmin(..., "search_read", [domain], kwargs) 的便捷封装。
func (c *odooClient) searchRead(ctx context.Context, cfg odooConnConfig, model string, domain []any, fields []string, extraKwargs map[string]any) ([]map[string]any, error) {
	if domain == nil {
		domain = []any{}
	}
	kwargs := map[string]any{}
	for k, v := range extraKwargs {
		kwargs[k] = v
	}
	if len(fields) > 0 {
		kwargs["fields"] = fields
	}
	var rows []map[string]any
	if err := c.executeAsAdmin(ctx, cfg, model, "search_read", []any{domain}, kwargs, &rows); err != nil {
		return nil, err
	}
	return rows, nil
}

// getExpenseWriteCaps 查询一次 hr.expense 的字段元数据，自动兼容 Odoo 17 / 18 金额字段可写性差异。
func (c *odooClient) getExpenseWriteCaps(ctx context.Context, cfg odooConnConfig) expenseWriteCaps {
	key := cfg.BaseURL + "|" + cfg.Database
	c.schemaMu.Lock()
	if caps, ok := c.expenseSchemas[key]; ok {
		c.schemaMu.Unlock()
		return caps
	}
	c.schemaMu.Unlock()

	defaults := expenseWriteCaps{
		hasTotalAmountCurrency: true,
		hasPriceUnit:           true,
		hasTotalAmount:         false,
	}

	var meta map[string]map[string]any
	err := c.executeAsAdmin(ctx, cfg, "hr.expense", "fields_get",
		[]any{[]string{"total_amount_currency", "price_unit", "total_amount"}},
		map[string]any{"attributes": []string{"type", "readonly"}},
		&meta,
	)
	if err != nil || len(meta) == 0 {
		return defaults
	}

	writable := func(field string) bool {
		info, ok := meta[field]
		if !ok {
			return false
		}
		return !odooBool(info["readonly"])
	}
	caps := expenseWriteCaps{
		hasTotalAmountCurrency: writable("total_amount_currency"),
		hasPriceUnit:           writable("price_unit"),
		hasTotalAmount:         writable("total_amount"),
	}
	if !caps.hasTotalAmountCurrency && !caps.hasPriceUnit && !caps.hasTotalAmount {
		caps = defaults
	}

	c.schemaMu.Lock()
	c.expenseSchemas[key] = caps
	c.schemaMu.Unlock()
	return caps
}

// ---------- Odoo JSON-RPC 特色类型转换（处理 false 代替 null/"" 与 [id, "Name"] Many2One） ----------

func odooString(v any) string {
	if v == nil {
		return ""
	}
	switch x := v.(type) {
	case bool:
		// Odoo 中空字符串/空日期/空关联字段均序列化为 JSON false
		return ""
	case string:
		return x
	case json.Number:
		return x.String()
	case float64:
		if x == float64(int64(x)) {
			return strconv.FormatInt(int64(x), 10)
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	default:
		return fmt.Sprint(x)
	}
}

func odooFloat(v any) float64 {
	if v == nil {
		return 0
	}
	switch x := v.(type) {
	case bool:
		return 0
	case float64:
		return x
	case float32:
		return float64(x)
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case json.Number:
		if f, err := x.Float64(); err == nil {
			return f
		}
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(x), 64); err == nil {
			return f
		}
	}
	return 0
}

func odooInt(v any) int64 {
	if v == nil {
		return 0
	}
	switch x := v.(type) {
	case bool:
		return 0
	case float64:
		return int64(x)
	case float32:
		return int64(x)
	case int:
		return int64(x)
	case int64:
		return x
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return n
		}
		if f, err := x.Float64(); err == nil {
			return int64(f)
		}
	case string:
		if n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64); err == nil {
			return n
		}
	}
	return 0
}

func odooBool(v any) bool {
	b, _ := v.(bool)
	return b
}

// odooMany2OneName 解析 Odoo Many2One 字段（[id, "Display Name"] 或 false）。
func odooMany2OneName(v any) string {
	arr, ok := v.([]any)
	if !ok || len(arr) < 2 {
		return ""
	}
	return odooString(arr[1])
}

// odooMany2OneID 解析 Odoo Many2One 字段的数字 ID（[id, "Display Name"] 或 false）。
func odooMany2OneID(v any) int64 {
	arr, ok := v.([]any)
	if !ok || len(arr) < 1 {
		return 0
	}
	return odooInt(arr[0])
}

func odooIntSlice(v any) []int64 {
	arr, ok := v.([]any)
	if !ok || len(arr) == 0 {
		return nil
	}
	out := make([]int64, 0, len(arr))
	for _, item := range arr {
		if n := odooInt(item); n > 0 {
			out = append(out, n)
		}
	}
	return out
}
