package tapdadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

const defaultTAPDBaseURL = "https://api.tapd.cn"

// flexString 兼容 TAPD API 中偶尔返回字符串或数字的字段（如 id / workspace_id）。
type flexString string

func (s *flexString) UnmarshalJSON(b []byte) error {
	b = bytes.TrimSpace(b)
	if len(b) == 0 || string(b) == "null" {
		*s = ""
		return nil
	}
	if b[0] == '"' {
		var str string
		if err := json.Unmarshal(b, &str); err != nil {
			return err
		}
		*s = flexString(str)
		return nil
	}
	*s = flexString(string(b))
	return nil
}

type tapdClient struct {
	baseURL string
	hc      *http.Client
}

func newTAPDClient(baseURL string, hc *http.Client) (*tapdClient, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		baseURL = defaultTAPDBaseURL
	}
	u, err := url.Parse(baseURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, sdk.Errorf(sdk.CodeInvalid, "TAPD 服务地址不合法：%q", baseURL)
	}
	if hc == nil {
		hc = &http.Client{Timeout: 20 * time.Second}
	}
	return &tapdClient{baseURL: baseURL, hc: hc}, nil
}

// tapdEnvelope 对应腾讯 TAPD REST API 标准响应信封：
// {"status": 1, "data": ..., "info": "success"}
type tapdEnvelope struct {
	Status int             `json:"status"`
	Data   json.RawMessage `json:"data"`
	Info   string          `json:"info"`
}

type tapdBug struct {
	ID           flexString `json:"id"`
	WorkspaceID  flexString `json:"workspace_id,omitempty"`
	Title        string     `json:"title"`
	Description  string     `json:"description,omitempty"`
	Status       string     `json:"status,omitempty"`
	Severity     string     `json:"severity,omitempty"`
	Priority     string     `json:"priority,omitempty"`
	CurrentOwner string     `json:"current_owner,omitempty"`
	Owners       []string   `json:"owners"`
	Reporter     string     `json:"reporter,omitempty"`
	IterationID  flexString `json:"iteration_id,omitempty"`
	Module       string     `json:"module,omitempty"`
	Created      string     `json:"created,omitempty"`
	Modified     string     `json:"modified,omitempty"`
	Resolved     string     `json:"resolved,omitempty"`
	Closed       string     `json:"closed,omitempty"`
}

func (b *tapdBug) normalize() {
	b.Owners = normalizeOwners(b.CurrentOwner)
	b.CurrentOwner = strings.Join(b.Owners, ";")
}

type tapdComment struct {
	ID          flexString `json:"id"`
	WorkspaceID flexString `json:"workspace_id,omitempty"`
	EntryType   string     `json:"entry_type,omitempty"`
	EntryID     flexString `json:"entry_id,omitempty"`
	Title       string     `json:"title,omitempty"`
	Description string     `json:"description,omitempty"`
	Author      string     `json:"author,omitempty"`
	Created     string     `json:"created,omitempty"`
	Modified    string     `json:"modified,omitempty"`
}

type tapdStory struct {
	ID          flexString `json:"id"`
	WorkspaceID flexString `json:"workspace_id,omitempty"`
	Name        string     `json:"name"`
	Description string     `json:"description,omitempty"`
	Status      string     `json:"status,omitempty"`
	Priority    string     `json:"priority,omitempty"`
	Owner       string     `json:"owner,omitempty"`
	Owners      []string   `json:"owners"`
	Creator     string     `json:"creator,omitempty"`
	IterationID flexString `json:"iteration_id,omitempty"`
	Created     string     `json:"created,omitempty"`
	Modified    string     `json:"modified,omitempty"`
}

func (s *tapdStory) normalize() {
	s.Owners = normalizeOwners(s.Owner)
	s.Owner = strings.Join(s.Owners, ";")
}

type tapdIteration struct {
	ID          flexString `json:"id"`
	WorkspaceID flexString `json:"workspace_id,omitempty"`
	Name        string     `json:"name"`
	Description string     `json:"description,omitempty"`
	Status      string     `json:"status,omitempty"`
	StartDate   string     `json:"startdate,omitempty"`
	EndDate     string     `json:"enddate,omitempty"`
	Creator     string     `json:"creator,omitempty"`
	Created     string     `json:"created,omitempty"`
	Modified    string     `json:"modified,omitempty"`
}

// normalizeOwners 清理 TAPD 处理人字符串（如 "武建明;" 或 "武建明;张三;"），
// 去掉首尾及多余分号和空白并保序去重。
func normalizeOwners(raw string) []string {
	raw = strings.ReplaceAll(raw, "；", ";")
	parts := strings.Split(raw, ";")
	out := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))
	for _, p := range parts {
		name := strings.TrimSpace(p)
		if name == "" {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	return out
}

var imgSrcRegexp = regexp.MustCompile(`(?i)<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))`)

// extractTAPDImagePaths 从 HTML 描述或评论中提取所有 /tfl/... 图片路径（保序去重）。
func extractTAPDImagePaths(htmlTexts ...string) []string {
	out := []string{}
	seen := map[string]struct{}{}
	for _, text := range htmlTexts {
		if text == "" {
			continue
		}
		matches := imgSrcRegexp.FindAllStringSubmatch(text, -1)
		for _, m := range matches {
			src := ""
			for _, g := range m[1:] {
				if g != "" {
					src = g
					break
				}
			}
			src = strings.TrimSpace(html.UnescapeString(src))
			if src == "" {
				continue
			}
			tflPath := ""
			if strings.HasPrefix(src, "/tfl/") {
				tflPath = src
			} else if idx := strings.Index(src, "/tfl/"); idx >= 0 {
				tflPath = src[idx:]
			}
			if tflPath == "" {
				continue
			}
			if _, dup := seen[tflPath]; dup {
				continue
			}
			seen[tflPath] = struct{}{}
			out = append(out, tflPath)
		}
	}
	return out
}

// applyTAPDAuth 按约定为 TAPD 请求附加认证头：
//   - 若凭据含 ":" 且不以 "Bearer " 开头 -> HTTP Basic Auth (user:pass)
//   - 否则 -> Authorization: Bearer <token>（自动避免重复 "Bearer " 前缀）
func applyTAPDAuth(req *http.Request, rawCred string) error {
	cred := strings.TrimSpace(rawCred)
	if cred == "" {
		return sdk.Errorf(sdk.CodeSetup, "缺少 TAPD 认证凭据")
	}
	if strings.HasPrefix(cred, "Bearer ") || strings.HasPrefix(cred, "bearer ") {
		tok := strings.TrimSpace(cred[len("Bearer "):])
		if tok == "" {
			return sdk.Errorf(sdk.CodeSetup, "TAPD Bearer Token 为空")
		}
		req.Header.Set("Authorization", "Bearer "+tok)
		return nil
	}
	if idx := strings.IndexByte(cred, ':'); idx >= 0 {
		req.SetBasicAuth(cred[:idx], cred[idx+1:])
		return nil
	}
	req.Header.Set("Authorization", "Bearer "+cred)
	return nil
}

func (c *tapdClient) doGET(ctx context.Context, path string, query url.Values, cred string) (json.RawMessage, error) {
	endpoint := c.baseURL + path
	if len(query) > 0 {
		endpoint += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if err := applyTAPDAuth(req, cred); err != nil {
		return nil, err
	}
	return c.execute(req)
}

// doFormPOST 以 application/x-www-form-urlencoded 发送 TAPD 写请求（TAPD 写接口不接受 JSON）。
func (c *tapdClient) doFormPOST(ctx context.Context, path string, form url.Values, cred string) (json.RawMessage, error) {
	endpoint := c.baseURL + path
	body := form.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if err := applyTAPDAuth(req, cred); err != nil {
		return nil, err
	}
	return c.execute(req)
}

func (c *tapdClient) execute(req *http.Request) (json.RawMessage, error) {
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "无法连接 TAPD（%s）：%v", c.baseURL, err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "读取 TAPD 响应失败：%v", err)
	}

	if resp.StatusCode >= 300 {
		return nil, mapTAPDHTTPError(resp.StatusCode, raw)
	}

	var env tapdEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "解析 TAPD 响应 JSON 失败：%v", err)
	}
	if env.Status != 1 {
		return nil, mapTAPDStatusError(env.Status, env.Info)
	}
	return env.Data, nil
}

func mapTAPDHTTPError(status int, raw []byte) error {
	detail := strings.TrimSpace(string(raw))
	var env tapdEnvelope
	if json.Unmarshal(raw, &env) == nil && strings.TrimSpace(env.Info) != "" {
		detail = strings.TrimSpace(env.Info)
	}
	if len(detail) > 300 {
		detail = detail[:300]
	}
	switch status {
	case http.StatusUnauthorized:
		return sdk.Errorf(sdk.CodeAuthorize, "TAPD 认证失败（401），请检查 Token 或 API 账号密码是否有效：%s", detail)
	case http.StatusForbidden:
		return sdk.Errorf(sdk.CodeForbidden, "TAPD 拒绝访问（403）：%s", detail)
	case http.StatusNotFound:
		return sdk.Errorf(sdk.CodeNotFound, "TAPD 中找不到对应资源（404）：%s", detail)
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		return sdk.Errorf(sdk.CodeInvalid, "TAPD 参数校验失败（%d）：%s", status, detail)
	default:
		if status >= 500 {
			return sdk.Errorf(sdk.CodeUnavailable, "TAPD 服务异常（HTTP %d）：%s", status, detail)
		}
		return sdk.Errorf(sdk.CodeUnavailable, "TAPD 返回 HTTP %d：%s", status, detail)
	}
}

func mapTAPDStatusError(status int, info string) error {
	msg := strings.TrimSpace(info)
	lower := strings.ToLower(msg)
	switch {
	case strings.Contains(lower, "unauthorized") || strings.Contains(lower, "invalid token") ||
		strings.Contains(lower, "auth") || strings.Contains(msg, "认证") || strings.Contains(msg, "鉴权"):
		return sdk.Errorf(sdk.CodeAuthorize, "TAPD 认证失败（status=%d）：%s", status, msg)
	case strings.Contains(lower, "forbidden") || strings.Contains(lower, "permission") ||
		strings.Contains(msg, "无权限") || strings.Contains(msg, "拒绝"):
		return sdk.Errorf(sdk.CodeForbidden, "TAPD 拒绝访问（status=%d）：%s", status, msg)
	case strings.Contains(lower, "not found") || strings.Contains(msg, "不存在"):
		return sdk.Errorf(sdk.CodeNotFound, "TAPD 资源不存在（status=%d）：%s", status, msg)
	default:
		if msg == "" {
			msg = "unknown error"
		}
		return sdk.Errorf(sdk.CodeUnavailable, "TAPD 接口返回失败（status=%d）：%s", status, msg)
	}
}

// unwrapTAPDList 兼容解包 TAPD data 多种形态：
//   - [] / null / {} / ""
//   - [{"Bug": {...}}, ...]
//   - [{"id": ...}, ...]
//   - {"Bug": {...}}
//   - {"id": ...}
func unwrapTAPDList[T any](raw json.RawMessage, wrapperKey string) ([]T, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) ||
		bytes.Equal(trimmed, []byte(`""`)) || bytes.Equal(trimmed, []byte("false")) ||
		bytes.Equal(trimmed, []byte("[]")) || bytes.Equal(trimmed, []byte("{}")) {
		return []T{}, nil
	}

	if trimmed[0] == '[' {
		var elems []json.RawMessage
		if err := json.Unmarshal(trimmed, &elems); err != nil {
			return nil, fmt.Errorf("解析 TAPD %s 列表失败：%w", wrapperKey, err)
		}
		out := make([]T, 0, len(elems))
		for _, el := range elems {
			item, ok, err := decodeWrappedItem[T](el, wrapperKey)
			if err != nil {
				return nil, err
			}
			if ok {
				out = append(out, item)
			}
		}
		return out, nil
	}

	if trimmed[0] == '{' {
		item, ok, err := decodeWrappedItem[T](trimmed, wrapperKey)
		if err != nil {
			return nil, err
		}
		if !ok {
			return []T{}, nil
		}
		return []T{item}, nil
	}

	return nil, fmt.Errorf("无法识别的 TAPD %s data 格式：%s", wrapperKey, string(trimmed))
}

func decodeWrappedItem[T any](raw json.RawMessage, wrapperKey string) (T, bool, error) {
	var zero T
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("{}")) {
		return zero, false, nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return zero, false, fmt.Errorf("解析 TAPD %s 对象失败：%w", wrapperKey, err)
	}
	if len(obj) == 0 {
		return zero, false, nil
	}
	payload := trimmed
	if inner, hasWrapper := obj[wrapperKey]; hasWrapper {
		innerTrim := bytes.TrimSpace(inner)
		if len(innerTrim) == 0 || bytes.Equal(innerTrim, []byte("null")) || bytes.Equal(innerTrim, []byte("{}")) {
			return zero, false, nil
		}
		payload = innerTrim
	}
	var item T
	if err := json.Unmarshal(payload, &item); err != nil {
		return zero, false, fmt.Errorf("解析 TAPD %s 内容失败：%w", wrapperKey, err)
	}
	return item, true, nil
}

// checkConnectivity 调用轻量化只读接口验证 TAPD 连通性与凭据有效性。
func (c *tapdClient) checkConnectivity(ctx context.Context, workspaceID, cred string) error {
	q := url.Values{
		"workspace_id": {workspaceID},
		"limit":        {"1"},
	}
	_, err := c.doGET(ctx, "/bugs", q, cred)
	return err
}

type listBugsParams struct {
	WorkspaceID  string
	CurrentOwner string
	Status       string
	Severity     string
	Title        string
	Limit        int
	Page         int
}

func (c *tapdClient) listBugs(ctx context.Context, cred string, p listBugsParams) ([]tapdBug, error) {
	limit := p.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 200 {
		limit = 200
	}
	q := url.Values{
		"workspace_id": {p.WorkspaceID},
		"limit":        {strconv.Itoa(limit)},
	}
	if p.Page > 0 {
		q.Set("page", strconv.Itoa(p.Page))
	}
	if v := strings.TrimSpace(p.CurrentOwner); v != "" {
		q.Set("current_owner", v)
	}
	if v := strings.TrimSpace(p.Status); v != "" {
		q.Set("status", v)
	}
	if v := strings.TrimSpace(p.Severity); v != "" {
		q.Set("severity", v)
	}
	if v := strings.TrimSpace(p.Title); v != "" {
		q.Set("title", v)
	}
	data, err := c.doGET(ctx, "/bugs", q, cred)
	if err != nil {
		return nil, err
	}
	bugs, err := unwrapTAPDList[tapdBug](data, "Bug")
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "%v", err)
	}
	for i := range bugs {
		bugs[i].normalize()
	}
	return bugs, nil
}

func (c *tapdClient) getBug(ctx context.Context, cred, workspaceID, bugID string) (*tapdBug, error) {
	q := url.Values{
		"workspace_id": {workspaceID},
		"id":           {bugID},
	}
	data, err := c.doGET(ctx, "/bugs", q, cred)
	if err != nil {
		return nil, err
	}
	bugs, err := unwrapTAPDList[tapdBug](data, "Bug")
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "%v", err)
	}
	if len(bugs) == 0 {
		return nil, sdk.Errorf(sdk.CodeNotFound, "在 TAPD 工作区 %s 中找不到缺陷 %s", workspaceID, bugID)
	}
	bugs[0].normalize()
	return &bugs[0], nil
}

func (c *tapdClient) listBugComments(ctx context.Context, cred, workspaceID, bugID string) ([]tapdComment, error) {
	q := url.Values{
		"workspace_id": {workspaceID},
		"entry_type":   {"bug"},
		"entry_id":     {bugID},
	}
	data, err := c.doGET(ctx, "/comments", q, cred)
	if err != nil {
		return nil, err
	}
	comments, err := unwrapTAPDList[tapdComment](data, "Comment")
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "%v", err)
	}
	return comments, nil
}

func (c *tapdClient) listStories(ctx context.Context, cred, workspaceID, owner, status string, limit int) ([]tapdStory, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 200 {
		limit = 200
	}
	q := url.Values{
		"workspace_id": {workspaceID},
		"limit":        {strconv.Itoa(limit)},
	}
	if v := strings.TrimSpace(owner); v != "" {
		q.Set("owner", v)
	}
	if v := strings.TrimSpace(status); v != "" {
		q.Set("status", v)
	}
	data, err := c.doGET(ctx, "/stories", q, cred)
	if err != nil {
		return nil, err
	}
	stories, err := unwrapTAPDList[tapdStory](data, "Story")
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "%v", err)
	}
	for i := range stories {
		stories[i].normalize()
	}
	return stories, nil
}

func (c *tapdClient) listIterations(ctx context.Context, cred, workspaceID, status string, limit int) ([]tapdIteration, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 200 {
		limit = 200
	}
	q := url.Values{
		"workspace_id": {workspaceID},
		"limit":        {strconv.Itoa(limit)},
	}
	if v := strings.TrimSpace(status); v != "" {
		q.Set("status", v)
	}
	data, err := c.doGET(ctx, "/iterations", q, cred)
	if err != nil {
		return nil, err
	}
	iters, err := unwrapTAPDList[tapdIteration](data, "Iteration")
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "%v", err)
	}
	return iters, nil
}

func (c *tapdClient) addBugComment(ctx context.Context, cred, workspaceID, bugID, author, description string) (*tapdComment, error) {
	form := url.Values{
		"workspace_id": {workspaceID},
		"entry_type":   {"bug"},
		"entry_id":     {bugID},
		"author":       {author},
		"description":  {description},
	}
	data, err := c.doFormPOST(ctx, "/comments", form, cred)
	if err != nil {
		return nil, err
	}
	comments, err := unwrapTAPDList[tapdComment](data, "Comment")
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "%v", err)
	}
	if len(comments) > 0 {
		return &comments[0], nil
	}
	return &tapdComment{
		WorkspaceID: flexString(workspaceID),
		EntryType:   "bug",
		EntryID:     flexString(bugID),
		Author:      author,
		Description: description,
	}, nil
}

func (c *tapdClient) updateBugStatus(ctx context.Context, cred, workspaceID, bugID, status, currentOwner, comment string) (*tapdBug, error) {
	form := url.Values{
		"workspace_id": {workspaceID},
		"id":           {bugID},
		"status":       {status},
	}
	if v := strings.TrimSpace(currentOwner); v != "" {
		form.Set("current_owner", v)
	}
	if v := strings.TrimSpace(comment); v != "" {
		form.Set("comment", v)
	}
	data, err := c.doFormPOST(ctx, "/bugs", form, cred)
	if err != nil {
		return nil, err
	}
	bugs, err := unwrapTAPDList[tapdBug](data, "Bug")
	if err != nil {
		return nil, sdk.Errorf(sdk.CodeUnavailable, "%v", err)
	}
	if len(bugs) > 0 {
		bugs[0].normalize()
		return &bugs[0], nil
	}
	fallback := &tapdBug{
		ID:           flexString(bugID),
		WorkspaceID:  flexString(workspaceID),
		Status:       status,
		CurrentOwner: currentOwner,
	}
	fallback.normalize()
	return fallback, nil
}
