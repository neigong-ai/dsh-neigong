// Package wecom 提供企业微信官方通讯录同步所需的最小 HTTP 客户端（纯标准库实现）。
// CorpSecret 与 access_token 仅用于请求本身，绝不进入错误信息或日志。
package wecom

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	DefaultAPIBase = "https://qyapi.weixin.qq.com"
	apiLimit       = 8 << 20 // 8 MiB，支持万人企业通讯录拉取
)

// 企业微信通讯录接口常见错误码。
const (
	CodeInvalidToken   = 40014 // access_token 无效
	CodeExpiredToken   = 42001 // access_token 已过期
	CodeNoAPIAuth      = 48002 // API 接口无权限调用（如仅授权基础列表、未授权成员详情）
	CodeNoDeptAuth     = 60011 // 无部门/成员访问权限（超出应用可见范围）
	CodeUserIDNotFound = 60111 // userid 不存在
)

type Client struct {
	HTTP       *http.Client
	BaseURL    string
	CorpID     string
	CorpSecret string

	mu           sync.Mutex
	cachedToken  string
	tokenExpires time.Time
	now          func() time.Time
}

func NewClient(baseURL, corpID, corpSecret string, hc *http.Client) *Client {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = DefaultAPIBase
	}
	if hc == nil {
		hc = http.DefaultClient
	}
	return &Client{
		HTTP:       hc,
		BaseURL:    base,
		CorpID:     strings.TrimSpace(corpID),
		CorpSecret: strings.TrimSpace(corpSecret),
		now:        time.Now,
	}
}

func (c *Client) clock() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

// InvalidateToken 清空本地缓存的 access_token，促使下次调用重新拉取。
func (c *Client) InvalidateToken() {
	c.mu.Lock()
	c.cachedToken = ""
	c.tokenExpires = time.Time{}
	c.mu.Unlock()
}

func isTokenError(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && (apiErr.Code == CodeInvalidToken || apiErr.Code == CodeExpiredToken)
}

type APIError struct {
	Status int
	Code   int
	Msg    string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("企业微信接口错误 %d：%s", e.Code, e.Msg)
}

type Department struct {
	ID       int    `json:"id"`
	Name     string `json:"name"`
	ParentID int    `json:"parentid"`
	Order    int    `json:"order,omitempty"`
}

type User struct {
	UserID         string `json:"userid"`
	Name           string `json:"name"`
	Alias          string `json:"alias,omitempty"`
	Email          string `json:"email,omitempty"`
	BizMail        string `json:"biz_mail,omitempty"`
	Position       string `json:"position,omitempty"`
	DepartmentIDs  []int  `json:"department"`
	MainDepartment int    `json:"main_department,omitempty"`
	// 1=已激活，2=已禁用，4=未激活，5=退出企业
	Status int  `json:"status,omitempty"`
	Enable *int `json:"enable,omitempty"`
}

func (u User) PrimaryEmail() string {
	if v := strings.TrimSpace(u.BizMail); v != "" {
		return v
	}
	return strings.TrimSpace(u.Email)
}

func (u User) Disabled() bool {
	if u.Status == 2 || u.Status == 5 {
		return true
	}
	if u.Enable != nil && *u.Enable == 0 {
		return true
	}
	return false
}

type Directory struct {
	Departments map[int]string
	Parents     map[int]int
	Users       []User
}

// DepartmentPath 返回从根以下到目标部门的斜杠路径（例如 "研发中心 / 数据库内核部"）。
func (d *Directory) DepartmentPath(deptID int) string {
	if d == nil || deptID <= 0 {
		return ""
	}
	var parts []string
	seen := map[int]bool{}
	cur := deptID
	for cur > 0 && !seen[cur] {
		seen[cur] = true
		parent := d.Parents[cur]
		name := strings.TrimSpace(d.Departments[cur])
		// 跳过企微企业根节点（parentid==0 且还有下级部门时，根通常是公司名）
		if parent == 0 && len(parts) > 0 {
			break
		}
		if name != "" {
			parts = append(parts, name)
		}
		cur = parent
	}
	for i, j := 0, len(parts)-1; i < j; i, j = i+1, j-1 {
		parts[i], parts[j] = parts[j], parts[i]
	}
	return strings.Join(parts, " / ")
}

type UserState int

const (
	UserUnknown UserState = iota
	UserActive
	UserGone
	UserOutOfScope
)

func sanitizeURLError(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		safeURL := ue.URL
		if parsed, perr := url.Parse(ue.URL); perr == nil {
			parsed.RawQuery = ""
			parsed.User = nil
			safeURL = parsed.String()
		}
		return fmt.Errorf("%s %s: %w", ue.Op, safeURL, ue.Err)
	}
	return err
}

func (c *Client) getJSON(ctx context.Context, path string, query url.Values, out any) error {
	fullURL := c.BaseURL + path
	if len(query) > 0 {
		fullURL += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fullURL, nil)
	if err != nil {
		return sanitizeURLError(err)
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return sanitizeURLError(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, apiLimit+1))
	if err != nil {
		return err
	}
	if len(raw) > apiLimit {
		return errors.New("企业微信接口响应超过 8 MB 限制")
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("企业微信接口返回 HTTP %d：%s", resp.StatusCode, clip(string(raw), 200))
	}
	var env struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return fmt.Errorf("解析企业微信响应失败：%w", err)
	}
	if env.ErrCode != 0 {
		return &APIError{Status: resp.StatusCode, Code: env.ErrCode, Msg: env.ErrMsg}
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("解析企业微信响应体失败：%w", err)
		}
	}
	return nil
}

func (c *Client) AccessToken(ctx context.Context) (string, error) {
	if c.CorpID == "" || c.CorpSecret == "" {
		return "", errors.New("企业微信 CorpID 与 Secret 不能为空")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.clock()
	if c.cachedToken != "" && now.Before(c.tokenExpires) {
		return c.cachedToken, nil
	}
	q := url.Values{}
	q.Set("corpid", c.CorpID)
	q.Set("corpsecret", c.CorpSecret)
	var out struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := c.getJSON(ctx, "/cgi-bin/gettoken", q, &out); err != nil {
		return "", err
	}
	token := strings.TrimSpace(out.AccessToken)
	if token == "" {
		return "", errors.New("企业微信未返回 access_token")
	}
	ttl := time.Duration(out.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = 7200 * time.Second
	}
	if ttl > 10*time.Minute {
		ttl -= 5 * time.Minute
	} else {
		ttl /= 2
	}
	c.cachedToken = token
	c.tokenExpires = c.clock().Add(ttl)
	return token, nil
}

func (c *Client) listDepartments(ctx context.Context, token string, rootDeptID int) ([]Department, error) {
	q := url.Values{}
	q.Set("access_token", token)
	if rootDeptID > 0 {
		q.Set("id", strconv.Itoa(rootDeptID))
	}
	var full struct {
		Department []Department `json:"department"`
	}
	err := c.getJSON(ctx, "/cgi-bin/department/list", q, &full)
	if err == nil {
		return full.Department, nil
	}
	var apiErr *APIError
	if !errors.As(err, &apiErr) || (apiErr.Code != CodeNoAPIAuth && apiErr.Code != CodeNoDeptAuth) {
		return nil, err
	}
	// 无完整部门列表权限时回退到 department/simplelist
	var simple struct {
		DepartmentID []struct {
			ID       int `json:"id"`
			ParentID int `json:"parentid"`
			Order    int `json:"order"`
		} `json:"department_id"`
	}
	if serr := c.getJSON(ctx, "/cgi-bin/department/simplelist", q, &simple); serr != nil {
		return nil, err
	}
	out := make([]Department, 0, len(simple.DepartmentID))
	for _, d := range simple.DepartmentID {
		out = append(out, Department{
			ID:       d.ID,
			Name:     "部门#" + strconv.Itoa(d.ID),
			ParentID: d.ParentID,
			Order:    d.Order,
		})
	}
	return out, nil
}

func (c *Client) listUsers(ctx context.Context, token string, deptID int) ([]User, error) {
	if deptID <= 0 {
		deptID = 1
	}
	q := url.Values{}
	q.Set("access_token", token)
	q.Set("department_id", strconv.Itoa(deptID))
	q.Set("fetch_child", "1")

	var out struct {
		UserList []User `json:"userlist"`
	}
	err := c.getJSON(ctx, "/cgi-bin/user/list", q, &out)
	if err == nil {
		return out.UserList, nil
	}
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != CodeNoAPIAuth {
		return nil, err
	}
	// 仅开通基础通讯录权限时，回退到 user/simplelist（含 userid、name、department）
	if serr := c.getJSON(ctx, "/cgi-bin/user/simplelist", q, &out); serr != nil {
		return nil, err
	}
	return out.UserList, nil
}

func (c *Client) Directory(ctx context.Context, rootDeptID int) (*Directory, error) {
	dir, err := c.directoryOnce(ctx, rootDeptID)
	if isTokenError(err) {
		c.InvalidateToken()
		return c.directoryOnce(ctx, rootDeptID)
	}
	return dir, err
}

func (c *Client) directoryOnce(ctx context.Context, rootDeptID int) (*Directory, error) {
	token, err := c.AccessToken(ctx)
	if err != nil {
		return nil, err
	}
	depts, err := c.listDepartments(ctx, token, rootDeptID)
	if err != nil {
		return nil, err
	}
	dir := &Directory{
		Departments: make(map[int]string, len(depts)),
		Parents:     make(map[int]int, len(depts)),
	}
	for _, d := range depts {
		if d.ID <= 0 {
			continue
		}
		dir.Departments[d.ID] = strings.TrimSpace(d.Name)
		dir.Parents[d.ID] = d.ParentID
	}

	targetDept := rootDeptID
	if targetDept <= 0 {
		targetDept = 1
	}
	rawUsers, err := c.listUsers(ctx, token, targetDept)
	if err != nil {
		// 若根部门 ID 不是 1（极少见或仅授权单个子部门），逐个顶层部门拉取合并
		var apiErr *APIError
		if rootDeptID <= 0 && errors.As(err, &apiErr) && apiErr.Code == CodeNoDeptAuth && len(depts) > 0 {
			for _, d := range depts {
				if d.ID <= 0 {
					continue
				}
				subUsers, subErr := c.listUsers(ctx, token, d.ID)
				if subErr == nil {
					rawUsers = append(rawUsers, subUsers...)
				}
			}
			if len(rawUsers) == 0 {
				return nil, err
			}
		} else {
			return nil, err
		}
	}

	seen := map[string]bool{}
	for _, u := range rawUsers {
		u.UserID = strings.TrimSpace(u.UserID)
		u.Name = strings.TrimSpace(u.Name)
		u.Alias = strings.TrimSpace(u.Alias)
		u.Email = strings.TrimSpace(u.Email)
		u.BizMail = strings.TrimSpace(u.BizMail)
		u.Position = strings.TrimSpace(u.Position)
		if u.UserID == "" {
			continue
		}
		key := strings.ToLower(u.UserID)
		if seen[key] {
			continue
		}
		seen[key] = true
		dir.Users = append(dir.Users, u)
	}
	return dir, nil
}

func (c *Client) UserState(ctx context.Context, userID string) (UserState, error) {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return UserUnknown, nil
	}
	st, err := c.userStateOnce(ctx, userID)
	if isTokenError(err) {
		c.InvalidateToken()
		return c.userStateOnce(ctx, userID)
	}
	return st, err
}

func (c *Client) userStateOnce(ctx context.Context, userID string) (UserState, error) {
	token, err := c.AccessToken(ctx)
	if err != nil {
		return UserUnknown, err
	}
	q := url.Values{}
	q.Set("access_token", token)
	q.Set("userid", userID)
	var u User
	err = c.getJSON(ctx, "/cgi-bin/user/get", q, &u)
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) {
			switch apiErr.Code {
			case CodeUserIDNotFound:
				return UserGone, nil
			case CodeNoDeptAuth, CodeNoAPIAuth:
				return UserOutOfScope, nil
			}
		}
		return UserUnknown, err
	}
	if u.Disabled() {
		return UserGone, nil
	}
	return UserActive, nil
}

func clip(s string, max int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= max {
		return string(r)
	}
	return string(r[:max]) + "…"
}
