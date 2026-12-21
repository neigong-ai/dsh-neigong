package redmineadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

type redmineClient struct {
	baseURL string
	hc      *http.Client
}

func newRedmineClient(baseURL string, hc *http.Client) (*redmineClient, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	u, err := url.Parse(baseURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, sdk.Errorf(sdk.CodeInvalid, "Redmine 地址不合法：%q", baseURL)
	}
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	return &redmineClient{baseURL: baseURL, hc: hc}, nil
}

type redmineUser struct {
	ID        int    `json:"id"`
	Login     string `json:"login"`
	Admin     bool   `json:"admin"`
	FirstName string `json:"firstname"`
	LastName  string `json:"lastname"`
	Mail      string `json:"mail"`
	Status    int    `json:"status"`
}

type redmineRef struct {
	ID   int    `json:"id"`
	Name string `json:"name"`
}

type redmineProject struct {
	ID          int    `json:"id"`
	Name        string `json:"name"`
	Identifier  string `json:"identifier"`
	Description string `json:"description"`
	IsPublic    bool   `json:"is_public"`
}

type redmineIssue struct {
	ID          int         `json:"id"`
	Project     redmineRef  `json:"project"`
	Tracker     redmineRef  `json:"tracker"`
	Status      redmineRef  `json:"status"`
	Priority    redmineRef  `json:"priority"`
	Author      redmineRef  `json:"author"`
	AssignedTo  *redmineRef `json:"assigned_to,omitempty"`
	Subject     string      `json:"subject"`
	Description string      `json:"description,omitempty"`
	IsPrivate   bool        `json:"is_private"`
	CreatedOn   string      `json:"created_on,omitempty"`
	UpdatedOn   string      `json:"updated_on,omitempty"`
}

// do 发往 Redmine REST API。
// 当 switchUser 非空时，通过 X-Redmine-Switch-User 以该员工身份执行（由 Redmine 校验该员工全部权限与私密工单边界）。
func (c *redmineClient) do(ctx context.Context, method, path string, query url.Values, apiKey, switchUser string, body any, out any) error {
	if strings.TrimSpace(apiKey) == "" {
		return sdk.Errorf(sdk.CodeSetup, "缺少 Redmine API Key")
	}
	endpoint := c.baseURL + path
	if len(query) > 0 {
		endpoint += "?" + query.Encode()
	}
	var reqBody io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reqBody = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, reqBody)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Redmine-API-Key", apiKey)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if switchUser != "" {
		req.Header.Set("X-Redmine-Switch-User", switchUser)
	}

	resp, err := c.hc.Do(req)
	if err != nil {
		return sdk.Errorf(sdk.CodeUnavailable, "无法连接 Redmine：%v", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return sdk.Errorf(sdk.CodeUnavailable, "读取 Redmine 响应失败：%v", err)
	}

	if resp.StatusCode >= 300 {
		return mapRedmineError(resp.StatusCode, raw, switchUser)
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return sdk.Errorf(sdk.CodeInternal, "解析 Redmine JSON 失败：%v", err)
		}
	}
	return nil
}

func mapRedmineError(status int, raw []byte, switchUser string) error {
	detail := strings.TrimSpace(string(raw))
	var errResp struct {
		Errors []string `json:"errors"`
	}
	if json.Unmarshal(raw, &errResp) == nil && len(errResp.Errors) > 0 {
		detail = strings.Join(errResp.Errors, "; ")
	}
	if len(detail) > 300 {
		detail = detail[:300]
	}
	switch status {
	case http.StatusUnauthorized:
		return sdk.Errorf(sdk.CodeAuthorize, "Redmine 认证失败（401），请检查个人 API Key 或服务凭据是否有效")
	case http.StatusForbidden:
		if detail != "" {
			return sdk.Errorf(sdk.CodeForbidden, "Redmine 拒绝访问（403）：%s", detail)
		}
		return sdk.Errorf(sdk.CodeForbidden, "你在 Redmine 中没有权限执行该操作（403）")
	case http.StatusPreconditionFailed:
		// Redmine 在 X-Redmine-Switch-User 指向不存在或已锁定的用户时返回 412
		return sdk.Errorf(sdk.CodeForbidden, "Redmine 拒绝切换为账号 %q（412：账号不存在或已被停用）", switchUser)
	case http.StatusNotFound:
		return sdk.Errorf(sdk.CodeNotFound, "Redmine 中找不到对应资源（404，或你无权查看该私有资源）")
	case http.StatusUnprocessableEntity, http.StatusBadRequest:
		if detail == "" {
			detail = fmt.Sprintf("HTTP %d", status)
		}
		return sdk.Errorf(sdk.CodeInvalid, "Redmine 参数校验未通过：%s", detail)
	default:
		if status >= 500 {
			return sdk.Errorf(sdk.CodeUnavailable, "Redmine 服务异常（HTTP %d）", status)
		}
		return sdk.Errorf(sdk.CodeInternal, "Redmine 返回 HTTP %d：%s", status, detail)
	}
}

func (c *redmineClient) myAccount(ctx context.Context, apiKey, switchUser string) (*redmineUser, error) {
	var resp struct {
		User redmineUser `json:"user"`
	}
	if err := c.do(ctx, http.MethodGet, "/my/account.json", nil, apiKey, switchUser, nil, &resp); err != nil {
		return nil, err
	}
	return &resp.User, nil
}

// searchUsers 查 Redmine 全部状态（status=*）的用户列表，供身份对齐与在职状态核验使用。
func (c *redmineClient) searchUsers(ctx context.Context, adminKey, query string) ([]redmineUser, error) {
	q := url.Values{"name": {query}, "status": {"*"}, "limit": {"50"}}
	var resp struct {
		Users []redmineUser `json:"users"`
	}
	if err := c.do(ctx, http.MethodGet, "/users.json", q, adminKey, "", nil, &resp); err != nil {
		return nil, err
	}
	return resp.Users, nil
}

func (c *redmineClient) listProjects(ctx context.Context, apiKey, switchUser string, limit int) ([]redmineProject, int, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	q := url.Values{"limit": {strconv.Itoa(limit)}}
	var resp struct {
		Projects   []redmineProject `json:"projects"`
		TotalCount int              `json:"total_count"`
	}
	if err := c.do(ctx, http.MethodGet, "/projects.json", q, apiKey, switchUser, nil, &resp); err != nil {
		return nil, 0, err
	}
	return resp.Projects, resp.TotalCount, nil
}

func (c *redmineClient) listIssues(ctx context.Context, apiKey, switchUser, projectID, statusID string, assignedToMe bool, limit int) ([]redmineIssue, int, error) {
	if limit <= 0 || limit > 100 {
		limit = 25
	}
	q := url.Values{"limit": {strconv.Itoa(limit)}}
	if strings.TrimSpace(projectID) != "" {
		q.Set("project_id", strings.TrimSpace(projectID))
	}
	if strings.TrimSpace(statusID) != "" {
		q.Set("status_id", strings.TrimSpace(statusID))
	} else {
		q.Set("status_id", "*")
	}
	if assignedToMe {
		q.Set("assigned_to_id", "me")
	}
	var resp struct {
		Issues     []redmineIssue `json:"issues"`
		TotalCount int            `json:"total_count"`
	}
	if err := c.do(ctx, http.MethodGet, "/issues.json", q, apiKey, switchUser, nil, &resp); err != nil {
		return nil, 0, err
	}
	return resp.Issues, resp.TotalCount, nil
}

func (c *redmineClient) getIssue(ctx context.Context, apiKey, switchUser string, issueID int) (*redmineIssue, error) {
	var resp struct {
		Issue redmineIssue `json:"issue"`
	}
	if err := c.do(ctx, http.MethodGet, fmt.Sprintf("/issues/%d.json", issueID), nil, apiKey, switchUser, nil, &resp); err != nil {
		return nil, err
	}
	return &resp.Issue, nil
}

func (c *redmineClient) createIssue(ctx context.Context, apiKey, switchUser, projectID, subject, description string, isPrivate bool) (*redmineIssue, error) {
	payload := map[string]any{
		"issue": map[string]any{
			"project_id":  projectID,
			"subject":     subject,
			"description": description,
			"is_private":  isPrivate,
		},
	}
	var resp struct {
		Issue redmineIssue `json:"issue"`
	}
	if err := c.do(ctx, http.MethodPost, "/issues.json", nil, apiKey, switchUser, payload, &resp); err != nil {
		// Redmine 特性：当用户对目标项目无 add_issues 权限时，不会绑定 project_id 而是返回 422 "Project cannot be blank"。
		// 显式转为 CodeForbidden，避免模型误判为参数格式错误而反复重试。
		if strings.TrimSpace(projectID) != "" && strings.Contains(err.Error(), "Project cannot be blank") {
			return nil, sdk.Errorf(sdk.CodeForbidden, "你在 Redmine 项目 %q 中没有新建工单的权限（或该项目对你不可见）", projectID)
		}
		return nil, err
	}
	return &resp.Issue, nil
}
