// tapd-adapter 是面向腾讯 TAPD SaaS（https://api.tapd.cn）的内功台官方服务扩展适配器（基于 extensions/sdk-go）。
//
// 支持两种生产级认证与权限对齐模式：
//  1. -mode=shared（默认）：由管理员托管企业级 TAPD 共享凭据（Bearer Token 或 api_user:api_password Basic Auth），
//     适配器对每个内功台 ee_jwt 执行严格的 Fail-Closed 身份对齐（disabled_users 离职拦截 → user_map 显式映射 →
//     可选 allow_name_fallback），绝不静默回退为共享凭据默认身份。
//  2. -mode=user_secret：零管理员密钥托管，由员工在「我的凭据」中填写个人 TAPD Token 或 Basic Auth 凭据。
package tapdadapter

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

var (
	reStyleBlock = regexp.MustCompile(`(?is)<style[^>]*>.*?</style>`)
	reHTMLTags   = regexp.MustCompile(`(?s)<[^>]+>`)
	reMultiSpace = regexp.MustCompile(`\s+`)
)

func compactTAPDText(raw string, maxRunes int) string {
	s := reStyleBlock.ReplaceAllString(raw, " ")
	s = reHTMLTags.ReplaceAllString(s, " ")
	s = strings.ReplaceAll(s, "&nbsp;", " ")
	s = strings.TrimSpace(reMultiSpace.ReplaceAllString(s, " "))
	if maxRunes > 0 {
		rs := []rune(s)
		if len(rs) > maxRunes {
			return string(rs[:maxRunes]) + "…"
		}
	}
	return s
}

type adapterApp struct {
	mode string // shared | user_secret
	hc   *http.Client
}

// Build constructs the official TAPD SDK extension for either in-process hosting or standalone execution.
func Build(id, mode string, opts sdk.Options) *sdk.Extension {
	if mode == "" {
		mode = "shared"
	}
	if strings.TrimSpace(id) == "" {
		if mode == "user_secret" {
			id = "official/tapd-personal"
		} else {
			id = "official/tapd"
		}
	}
	return buildExtension(id, mode, opts)
}

func buildExtension(id, mode string, opts sdk.Options) *sdk.Extension {
	hc := opts.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 20 * time.Second}
	}
	app := &adapterApp{
		mode: mode,
		hc:   hc,
	}

	cred := &sdk.Credential{
		Mode:   "shared",
		Claims: []string{"dept", "roles", "idp_sub"},
	}
	name := sdk.T("腾讯 TAPD 适配（身份对齐共享模式）", "Tencent TAPD Adapter (Shared Credential)")
	desc := sdk.T("直连腾讯 TAPD SaaS（api.tapd.cn）：支持 ee_jwt 严格 Fail-Closed 身份对齐、离职拦截、缺陷/需求/迭代查询与评论/状态回写",
		"Direct Tencent TAPD SaaS integration with strict Fail-Closed identity alignment, bug/story/iteration queries, and form-encoded writes")

	if mode == "user_secret" {
		cred = &sdk.Credential{
			Mode:   "user_secret",
			Hint:   sdk.T("请填写你的个人 TAPD Token，或 API 账号密码（格式：api_user:api_password）", "Enter your personal TAPD Bearer token or Basic Auth credentials (api_user:api_password)"),
			Claims: []string{"dept", "roles", "idp_sub"},
		}
		name = sdk.T("腾讯 TAPD 适配（员工个人凭据）", "Tencent TAPD Adapter (Personal Credential)")
		desc = sdk.T("直连腾讯 TAPD SaaS（api.tapd.cn）：以员工个人 TAPD Token 或 Basic Auth 凭据直接访问",
			"Direct Tencent TAPD SaaS integration using each employee's personal TAPD token or Basic Auth")
	}

	cfgFields := []sdk.ConfigField{
		{
			Key:      "base_url",
			Type:     "url",
			Label:    sdk.T("TAPD API 地址", "TAPD API Base URL"),
			Help:     sdk.T("默认 https://api.tapd.cn", "Defaults to https://api.tapd.cn"),
			Default:  defaultTAPDBaseURL,
			Required: true,
		},
		{
			Key:      "default_workspace_id",
			Type:     "text",
			Label:    sdk.T("默认工作区 ID", "Default Workspace ID"),
			Help:     sdk.T("默认 TAPD 项目/工作区 ID，例如 39701375", "Default TAPD workspace ID, e.g. 39701375"),
			Required: true,
		},
		{
			Key:   "user_map",
			Type:  "text",
			Label: sdk.T("员工身份映射表（JSON）", "Identity Map (JSON)"),
			Help:  sdk.T("JSON 映射表，将内功台 username/idp_sub/email 映射为 TAPD 真实姓名，如 {\"wujian\":\"武建明\"}", "JSON map from dsh-neigong username/idp_sub/email to TAPD real name, e.g. {\"wujian\":\"武建明\"}"),
		},
		{
			Key:   "disabled_users",
			Type:  "text",
			Label: sdk.T("已停用/离职员工列表", "Disabled Users"),
			Help:  sdk.T("已离职或禁用员工列表（JSON 数组或逗号分隔 username/email），命中即刻 Fail-Closed 拒权", "Disabled or resigned users (JSON array or comma-separated username/email); matched users are denied fail-closed"),
		},
		{
			Key:     "allow_name_fallback",
			Type:    "boolean",
			Label:   sdk.T("允许姓名兜底匹配", "Allow Name Fallback"),
			Help:    sdk.T("默认关闭以防重名串权；仅在确认内功台姓名与 TAPD 完全唯一对应时开启", "Disabled by default to prevent name collision; enable only when display names map uniquely to TAPD"),
			Default: false,
		},
	}

	ext := sdk.NewWith(sdk.Manifest{
		ID:          id,
		Version:     "1.0.0",
		MinVersion:  "0.2.0",
		Name:        name,
		Description: desc,
		Config:      cfgFields,
		Credential:  cred,
	}, opts)

	ext.Validate(app.validate)

	ext.Tool(sdk.Tool{
		Name:        "whoami",
		Description: sdk.T("查看当前内功台员工对齐后的 TAPD 身份与默认工作区（脱敏，绝不返回凭据）", "Inspect the aligned TAPD identity and default workspace for the current employee"),
		ReadOnly:    true,
		Handler:     app.whoami,
	})
	ext.Tool(sdk.Tool{
		Name:        "list_bugs",
		Description: sdk.T("查询 TAPD 缺陷列表（支持指派给我、处理人、状态、严重程度、标题关键词与分页）", "List TAPD bugs with optional owner, status, severity, title, and pagination filters"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "workspace_id", Type: "string", Description: sdk.T("可选，TAPD 工作区 ID（不填则使用 default_workspace_id）", "Optional TAPD workspace ID")},
			{Name: "assigned_to_me", Type: "boolean", Description: sdk.T("是否仅查询当前处理人为本人的缺陷", "Only bugs assigned to the current employee")},
			{Name: "current_owner", Type: "string", Description: sdk.T("可选，按当前处理人姓名筛选", "Filter by current owner name")},
			{Name: "status", Type: "string", Description: sdk.T("可选，按缺陷状态筛选（如 new / in_progress / resolved / closed）", "Filter by bug status")},
			{Name: "severity", Type: "string", Description: sdk.T("可选，按严重程度筛选", "Filter by severity")},
			{Name: "title", Type: "string", Description: sdk.T("可选，按标题关键词筛选", "Filter by title keyword")},
			{Name: "limit", Type: "integer", Description: sdk.T("最多返回条数（默认 20，最大 200）", "Max items (default 20, max 200)")},
			{Name: "page", Type: "integer", Description: sdk.T("可选，页码（从 1 开始）", "Page number starting from 1")},
		},
		Handler: app.listBugs,
	})
	ext.Tool(sdk.Tool{
		Name:        "get_bug",
		Description: sdk.T("查询单条 TAPD 缺陷详情、全部评论以及描述中的 /tfl/ 图片路径列表", "Get a TAPD bug with its comments and extracted /tfl/ image paths"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "bug_id", Type: "string", Required: true, Description: sdk.T("TAPD 缺陷 ID", "TAPD bug ID")},
			{Name: "workspace_id", Type: "string", Description: sdk.T("可选，TAPD 工作区 ID（不填则使用 default_workspace_id）", "Optional TAPD workspace ID")},
		},
		Handler: app.getBug,
	})
	ext.Tool(sdk.Tool{
		Name:        "list_stories",
		Description: sdk.T("查询 TAPD 需求（Story）列表", "List TAPD stories"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "workspace_id", Type: "string", Description: sdk.T("可选，TAPD 工作区 ID", "Optional TAPD workspace ID")},
			{Name: "owner", Type: "string", Description: sdk.T("可选，按需求处理人筛选", "Filter by owner")},
			{Name: "status", Type: "string", Description: sdk.T("可选，按需求状态筛选", "Filter by status")},
			{Name: "limit", Type: "integer", Description: sdk.T("最多返回条数（默认 20，最大 200）", "Max items (default 20, max 200)")},
		},
		Handler: app.listStories,
	})
	ext.Tool(sdk.Tool{
		Name:        "list_iterations",
		Description: sdk.T("查询 TAPD 迭代列表", "List TAPD iterations"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "workspace_id", Type: "string", Description: sdk.T("可选，TAPD 工作区 ID", "Optional TAPD workspace ID")},
			{Name: "status", Type: "string", Description: sdk.T("可选，按迭代状态筛选（如 open / done）", "Filter by iteration status")},
			{Name: "limit", Type: "integer", Description: sdk.T("最多返回条数（默认 20，最大 200）", "Max items (default 20, max 200)")},
		},
		Handler: app.listIterations,
	})
	// 写工具：ReadOnly 为 false，由内功台执行写操作二次确认保护
	ext.Tool(sdk.Tool{
		Name:        "add_bug_comment",
		Description: sdk.T("以当前员工真实姓名向 TAPD 缺陷提交评论（application/x-www-form-urlencoded）", "Add a comment to a TAPD bug as the current employee"),
		ReadOnly:    false,
		Params: []sdk.Param{
			{Name: "bug_id", Type: "string", Required: true, Description: sdk.T("TAPD 缺陷 ID", "TAPD bug ID")},
			{Name: "description", Type: "string", Required: true, Description: sdk.T("评论正文（纯文本或 HTML）", "Comment body (text or HTML)")},
			{Name: "workspace_id", Type: "string", Description: sdk.T("可选，TAPD 工作区 ID", "Optional TAPD workspace ID")},
		},
		Handler: app.addBugComment,
	})
	ext.Tool(sdk.Tool{
		Name:        "update_bug_status",
		Description: sdk.T("更新 TAPD 缺陷状态与可选处理人/流转备注（application/x-www-form-urlencoded）", "Update a TAPD bug's status and optional current owner"),
		ReadOnly:    false,
		Params: []sdk.Param{
			{Name: "bug_id", Type: "string", Required: true, Description: sdk.T("TAPD 缺陷 ID", "TAPD bug ID")},
			{Name: "status", Type: "string", Required: true, Description: sdk.T("目标状态（如 in_progress / resolved / verified / closed / reopened）", "Target bug status")},
			{Name: "current_owner", Type: "string", Description: sdk.T("可选，新的当前处理人姓名", "Optional new current owner")},
			{Name: "comment", Type: "string", Description: sdk.T("可选，状态流转附带备注", "Optional status transition comment")},
			{Name: "workspace_id", Type: "string", Description: sdk.T("可选，TAPD 工作区 ID", "Optional TAPD workspace ID")},
		},
		Handler: app.updateBugStatus,
	})

	return ext
}

func (a *adapterApp) clientFromConfig(c *sdk.Call) (*tapdClient, error) {
	base, _ := c.Config["base_url"].(string)
	if strings.TrimSpace(base) == "" {
		base = defaultTAPDBaseURL
	}
	return newTAPDClient(base, a.hc)
}

func workspaceIDFromCall(c *sdk.Call) (string, error) {
	if ws := strings.TrimSpace(c.String("workspace_id")); ws != "" {
		return ws, nil
	}
	if raw, ok := c.Config["default_workspace_id"]; ok {
		switch v := raw.(type) {
		case string:
			if ws := strings.TrimSpace(v); ws != "" {
				return ws, nil
			}
		case float64:
			if v > 0 {
				return strconv.FormatInt(int64(v), 10), nil
			}
		case int:
			if v > 0 {
				return strconv.Itoa(v), nil
			}
		}
	}
	return "", sdk.Errorf(sdk.CodeSetup, "尚未配置默认 TAPD 工作区 ID（default_workspace_id），且调用未提供 workspace_id")
}

func (a *adapterApp) credentialForCall(c *sdk.Call) (string, error) {
	if a.mode == "user_secret" {
		cred := strings.TrimSpace(c.Credential)
		if cred == "" {
			return "", sdk.Errorf(sdk.CodeAuthorize, "请先在「我的凭据」中填写你自己的 TAPD Token 或 api_user:api_password")
		}
		return cred, nil
	}
	// shared 模式优先取管理员共享凭据 c.Shared，兼容直接注入 c.Credential 的测试/调用场景
	cred := strings.TrimSpace(c.Shared)
	if cred == "" {
		cred = strings.TrimSpace(c.Credential)
	}
	if cred == "" {
		return "", sdk.Errorf(sdk.CodeSetup, "管理员尚未配置 TAPD 共享凭据（Token 或 api_user:api_password）")
	}
	return cred, nil
}

func (a *adapterApp) authForCall(c *sdk.Call) (cred string, resolved *ResolvedIdentity, err error) {
	cred, err = a.credentialForCall(c)
	if err != nil {
		return "", nil, err
	}
	userMap, err := ParseUserMap(c.Config["user_map"])
	if err != nil {
		return "", nil, sdk.Errorf(sdk.CodeSetup, "%v", err)
	}
	disabled, err := ParseDisabledUsers(c.Config["disabled_users"])
	if err != nil {
		return "", nil, sdk.Errorf(sdk.CodeSetup, "%v", err)
	}
	allowFallback := boolConfig(c.Config["allow_name_fallback"])
	resolved, err = ResolveTAPDIdentity(a.mode, c.User, userMap, disabled, allowFallback)
	if err != nil {
		return "", nil, err
	}
	return cred, resolved, nil
}

func (a *adapterApp) validate(ctx context.Context, c *sdk.Call) error {
	cli, err := a.clientFromConfig(c)
	if err != nil {
		return err
	}
	wsID, err := workspaceIDFromCall(c)
	if err != nil {
		return sdk.Errorf(sdk.CodeInvalid, "%v", err)
	}
	if _, err := ParseUserMap(c.Config["user_map"]); err != nil {
		return sdk.Errorf(sdk.CodeInvalid, "%v", err)
	}
	if _, err := ParseDisabledUsers(c.Config["disabled_users"]); err != nil {
		return sdk.Errorf(sdk.CodeInvalid, "%v", err)
	}

	cred := strings.TrimSpace(c.Shared)
	if cred == "" {
		cred = strings.TrimSpace(c.Credential)
	}
	if cred != "" {
		if err := cli.checkConnectivity(ctx, wsID, cred); err != nil {
			return sdk.Errorf(sdk.CodeInvalid, "连接 TAPD 校验失败：%v", err)
		}
	}
	return nil
}

func (a *adapterApp) whoami(_ context.Context, c *sdk.Call) (any, error) {
	wsID, err := workspaceIDFromCall(c)
	if err != nil {
		return nil, err
	}
	_, resolved, err := a.authForCall(c)
	if err != nil {
		return nil, err
	}
	// 严格脱敏：绝不返回任何 TAPD Token 或密码
	return map[string]any{
		"workspace_id": wsID,
		"tapd_name":    resolved.TAPDName,
		"source":       resolved.Source,
		"username":     c.User.Username,
		"email":        c.User.Email,
	}, nil
}

func (a *adapterApp) listBugs(ctx context.Context, c *sdk.Call) (any, error) {
	cli, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	wsID, err := workspaceIDFromCall(c)
	if err != nil {
		return nil, err
	}
	cred, resolved, err := a.authForCall(c)
	if err != nil {
		return nil, err
	}

	owner := strings.TrimSpace(c.String("current_owner"))
	if assignedToMe, _ := c.Args["assigned_to_me"].(bool); assignedToMe {
		if resolved.TAPDName == "" {
			return nil, sdk.Errorf(sdk.CodeForbidden, "无法解析当前员工的 TAPD 姓名，无法按 assigned_to_me 筛选")
		}
		owner = resolved.TAPDName
	}

	bugs, err := cli.listBugs(ctx, cred, listBugsParams{
		WorkspaceID:  wsID,
		CurrentOwner: owner,
		Status:       c.String("status"),
		Severity:     c.String("severity"),
		Title:        c.String("title"),
		Limit:        intArg(c.Args["limit"], 20),
		Page:         intArg(c.Args["page"], 0),
	})
	if err != nil {
		return nil, err
	}

	for i := range bugs {
		bugs[i].Description = compactTAPDText(bugs[i].Description, 240)
	}

	return map[string]any{
		"workspace_id": wsID,
		"actor":        resolved.TAPDName,
		"count":        len(bugs),
		"bugs":         bugs,
	}, nil
}

func (a *adapterApp) getBug(ctx context.Context, c *sdk.Call) (any, error) {
	cli, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	wsID, err := workspaceIDFromCall(c)
	if err != nil {
		return nil, err
	}
	bugID := strings.TrimSpace(c.String("bug_id"))
	if bugID == "" {
		return nil, sdk.Errorf(sdk.CodeInvalid, "bug_id 必填")
	}
	cred, resolved, err := a.authForCall(c)
	if err != nil {
		return nil, err
	}

	bug, err := cli.getBug(ctx, cred, wsID, bugID)
	if err != nil {
		return nil, err
	}
	comments, err := cli.listBugComments(ctx, cred, wsID, bugID)
	if err != nil {
		return nil, err
	}

	htmlChunks := make([]string, 0, 1+len(comments))
	htmlChunks = append(htmlChunks, bug.Description)
	for _, cm := range comments {
		htmlChunks = append(htmlChunks, cm.Description)
	}
	imagePaths := extractTAPDImagePaths(htmlChunks...)
	bug.Description = compactTAPDText(bug.Description, 4000)
	for i := range comments {
		comments[i].Description = compactTAPDText(comments[i].Description, 1200)
	}

	return map[string]any{
		"workspace_id": wsID,
		"actor":        resolved.TAPDName,
		"bug":          bug,
		"comments":     comments,
		"image_paths":  imagePaths,
	}, nil
}

func (a *adapterApp) listStories(ctx context.Context, c *sdk.Call) (any, error) {
	cli, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	wsID, err := workspaceIDFromCall(c)
	if err != nil {
		return nil, err
	}
	cred, resolved, err := a.authForCall(c)
	if err != nil {
		return nil, err
	}

	stories, err := cli.listStories(ctx, cred, wsID, c.String("owner"), c.String("status"), intArg(c.Args["limit"], 20))
	if err != nil {
		return nil, err
	}

	return map[string]any{
		"workspace_id": wsID,
		"actor":        resolved.TAPDName,
		"count":        len(stories),
		"stories":      stories,
	}, nil
}

func (a *adapterApp) listIterations(ctx context.Context, c *sdk.Call) (any, error) {
	cli, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	wsID, err := workspaceIDFromCall(c)
	if err != nil {
		return nil, err
	}
	cred, resolved, err := a.authForCall(c)
	if err != nil {
		return nil, err
	}

	iterations, err := cli.listIterations(ctx, cred, wsID, c.String("status"), intArg(c.Args["limit"], 20))
	if err != nil {
		return nil, err
	}

	return map[string]any{
		"workspace_id": wsID,
		"actor":        resolved.TAPDName,
		"count":        len(iterations),
		"iterations":   iterations,
	}, nil
}

func (a *adapterApp) addBugComment(ctx context.Context, c *sdk.Call) (any, error) {
	cli, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	wsID, err := workspaceIDFromCall(c)
	if err != nil {
		return nil, err
	}
	bugID := strings.TrimSpace(c.String("bug_id"))
	description := strings.TrimSpace(c.String("description"))
	if bugID == "" || description == "" {
		return nil, sdk.Errorf(sdk.CodeInvalid, "bug_id 和 description 必填")
	}
	cred, resolved, err := a.authForCall(c)
	if err != nil {
		return nil, err
	}

	comment, err := cli.addBugComment(ctx, cred, wsID, bugID, resolved.TAPDName, description)
	if err != nil {
		return nil, err
	}

	return map[string]any{
		"workspace_id": wsID,
		"actor":        resolved.TAPDName,
		"bug_id":       bugID,
		"comment":      comment,
	}, nil
}

func (a *adapterApp) updateBugStatus(ctx context.Context, c *sdk.Call) (any, error) {
	cli, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	wsID, err := workspaceIDFromCall(c)
	if err != nil {
		return nil, err
	}
	bugID := strings.TrimSpace(c.String("bug_id"))
	status := strings.TrimSpace(c.String("status"))
	if bugID == "" || status == "" {
		return nil, sdk.Errorf(sdk.CodeInvalid, "bug_id 和 status 必填")
	}
	cred, resolved, err := a.authForCall(c)
	if err != nil {
		return nil, err
	}

	bug, err := cli.updateBugStatus(ctx, cred, wsID, bugID, status, c.String("current_owner"), c.String("comment"))
	if err != nil {
		return nil, err
	}

	return map[string]any{
		"workspace_id": wsID,
		"actor":        resolved.TAPDName,
		"bug_id":       bugID,
		"bug":          bug,
	}, nil
}

func intArg(v any, fallback int) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case int64:
		return int(x)
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return n
		}
	}
	return fallback
}

func boolConfig(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		b, err := strconv.ParseBool(strings.TrimSpace(x))
		return err == nil && b
	}
	return false
}

// RunCLI runs the standalone TAPD adapter HTTP server with CLI flags.
func RunCLI(args []string) error {
	fs := flag.NewFlagSet("tapd", flag.ContinueOnError)
	listen := fs.String("listen", envOr("EXTENSION_ADDR", ":9105"), "监听地址（如 127.0.0.1:9105）")
	addrAlias := fs.String("addr", "", "监听地址别名（若指定则覆盖 -listen）")
	mode := fs.String("mode", envOr("TAPD_AUTH_MODE", "shared"), "凭据模式：shared（共享凭据 + 严格身份对齐）或 user_secret（员工个人凭据）")
	id := fs.String("id", envOr("TAPD_EXT_ID", ""), "扩展标识，默认 shared=official/tapd，user_secret=official/tapd-personal")
	issuer := fs.String("issuer", envOr("DSH_NEIGONG_ISSUER", ""), "可选，要求 ee_jwt 的签发方（iss）")
	audience := fs.String("audience", envOr("TAPD_AUDIENCE", ""), "可选，要求 ee_jwt 的受众（aud），默认与 -id 一致")
	entURL := fs.String("ent-url", envOr("DSH_NEIGONG_URL", ""), "可选，dsh-neigong 地址（用于拉取 JWKS，默认取 DSH_NEIGONG_URL 或 -issuer）")
	insecureDev := fs.Bool("insecure-dev", os.Getenv("DSH_NEIGONG_INSECURE") == "1", "仅本机开发使用：跳过 ee_jwt RS256 验签（生产严禁开启）")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if *mode != "shared" && *mode != "user_secret" {
		return fmt.Errorf("-mode 只能是 shared 或 user_secret，收到 %q", *mode)
	}

	extID := strings.TrimSpace(*id)
	if extID == "" {
		if *mode == "user_secret" {
			extID = "official/tapd-personal"
		} else {
			extID = "official/tapd"
		}
	}

	listenAddr := strings.TrimSpace(*listen)
	if v := strings.TrimSpace(*addrAlias); v != "" {
		listenAddr = v
	}

	jwksBase := strings.TrimSpace(*entURL)
	if jwksBase == "" && strings.TrimSpace(*issuer) != "" {
		jwksBase = strings.TrimSpace(*issuer)
	}

	ext := Build(extID, *mode, sdk.Options{
		EntEEURL: jwksBase,
		Issuer:   strings.TrimSpace(*issuer),
		Audience: strings.TrimSpace(*audience),
		Insecure: *insecureDev,
	})
	log.Printf("tapd-adapter (%s, mode=%s, insecure_dev=%v) listening on %s", extID, *mode, *insecureDev, listenAddr)
	return ext.ListenAndServe(listenAddr)
}

func envOr(k, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return fallback
}
