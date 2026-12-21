// redmine-adapter 是面向开源老项目 Redmine 的内功台服务扩展适配器（基于 extensions/sdk-go）。
//
// 它零代码改造对接原生 Redmine，支持两种生产级用户对齐与保权模式：
//  1. -mode=shared（默认，零员工配置）：dsh-neigong 签发 ee_jwt + 托管管理员服务凭据，
//     适配器通过 3 级 Fail-Closed 身份对齐解析出员工在 Redmine 的真实 login，核验在职状态（status=1）后，
//     以 X-Redmine-Switch-User 切换身份调用，100% 复用 Redmine 原生私有项目、角色与私密工单权限及作者归属。
//  2. -mode=user_secret（零特权代理）：不托管管理员密钥，由员工在「我的凭据」填入自己的 Redmine API Key，
//     适配器直接透传员工本人密钥调用 Redmine。
package redmineadapter

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

type adapterApp struct {
	mode     string // shared | user_secret
	resolver *IdentityResolver
	hc       *http.Client
}

// Build constructs the official Redmine SDK extension for either in-process hosting or standalone execution.
func Build(id, mode string, cacheTTL time.Duration, opts sdk.Options) *sdk.Extension {
	if mode == "" {
		mode = "shared"
	}
	if strings.TrimSpace(id) == "" {
		if mode == "user_secret" {
			id = "official/redmine-personal"
		} else {
			id = "official/redmine"
		}
	}
	return buildExtension(id, mode, cacheTTL, opts)
}

func buildExtension(id, mode string, cacheTTL time.Duration, opts sdk.Options) *sdk.Extension {
	upHC := &http.Client{Timeout: 15 * time.Second}
	if opts.HTTP != nil && opts.HTTP.Transport != nil {
		upHC.Transport = opts.HTTP.Transport
	}
	app := &adapterApp{
		mode:     mode,
		resolver: NewIdentityResolver(cacheTTL),
		hc:       upHC,
	}

	cred := &sdk.Credential{
		Mode:   "shared",
		Claims: []string{"dept", "roles", "idp_sub"},
	}
	name := sdk.T("Redmine 老系统适配（身份对齐切人）", "Redmine Legacy Adapter (Identity Impersonation)")
	desc := sdk.T("零改造对接 Redmine：ee_jwt 三级身份对齐 + 在职核验 + X-Redmine-Switch-User 完整保留原生项目/角色/私密工单权限",
		"Zero-code Redmine integration via ee_jwt identity alignment and X-Redmine-Switch-User")
	cfgFields := []sdk.ConfigField{
		{Key: "base_url", Type: "url", Label: sdk.T("Redmine 服务地址", "Redmine URL"), Help: sdk.T("例如 http://127.0.0.1:13000", "e.g. http://127.0.0.1:13000"), Required: true},
		{Key: "user_map", Type: "text", Label: sdk.T("异名身份映射表（JSON）", "Identity Map (JSON)"), Help: sdk.T("解决内功台与老系统用户名不一致，如 {\"alice\":\"legacy_emp_001\"}；未命中的将按唯一企业邮箱自动对齐", "Optional JSON map from dsh-neigong idp_sub/username/email to Redmine login")},
		{Key: "allow_username_match", Type: "boolean", Label: sdk.T("允许同名兜底匹配", "Allow Username Fallback"), Help: sdk.T("默认关闭以防重名串权；仅在确认两边用户名严格一致时开启", "Disabled by default to prevent username collision"), Default: false},
	}

	if mode == "user_secret" {
		cred = &sdk.Credential{
			Mode:   "user_secret",
			Hint:   sdk.T("请在 Redmine「我的账号 → API 访问键」复制你的个人 API Key 填入此处", "Copy your personal API key from Redmine My Account"),
			Claims: []string{"dept", "roles", "idp_sub"},
		}
		name = sdk.T("Redmine 老系统适配（员工个人凭据）", "Redmine Legacy Adapter (Personal API Key)")
		desc = sdk.T("零管理员密钥托管：直接以员工本人的 Redmine API Key 调用，天然继承老系统全部权限",
			"Zero admin key: calls Redmine directly with each employee's own API key")
		cfgFields = []sdk.ConfigField{
			{Key: "base_url", Type: "url", Label: sdk.T("Redmine 服务地址", "Redmine URL"), Required: true},
		}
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
	ext.Options(app.options)

	ext.Tool(sdk.Tool{
		Name:        "whoami",
		Description: sdk.T("查看当前内功台员工对齐后的 Redmine 身份（脱敏，绝不返回 API Key）", "Inspect the aligned Redmine identity for the current employee"),
		ReadOnly:    true,
		Handler:     app.whoami,
	})
	ext.Tool(sdk.Tool{
		Name:        "list_projects",
		Description: sdk.T("列出当前员工在 Redmine 中有权限查看的项目（私有项目自动按老系统权限隔离）", "List Redmine projects visible to the current employee"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "limit", Type: "integer", Description: sdk.T("最多返回条数（1-100，默认 50）", "Max items (1-100)")},
		},
		Handler: app.listProjects,
	})
	ext.Tool(sdk.Tool{
		Name:        "list_issues",
		Description: sdk.T("查询当前员工有权限看到的 Redmine 工单/任务（自动遵循项目成员权限与私密工单行级隔离）", "List Redmine issues visible to the current employee"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "project_id", Type: "string", Description: sdk.T("可选，项目标识（identifier）或数字 ID", "Optional project identifier or numeric ID")},
			{Name: "status_id", Type: "string", Enum: []any{"open", "closed", "*"}, Description: sdk.T("状态筛选：open / closed / *（默认 *）", "Status filter")},
			{Name: "assigned_to_me", Type: "boolean", Description: sdk.T("是否仅看指派给当前员工的工单", "Only issues assigned to me")},
			{Name: "limit", Type: "integer", Description: sdk.T("最多返回条数（1-100，默认 25）", "Max items")},
		},
		Handler: app.listIssues,
	})
	ext.Tool(sdk.Tool{
		Name:        "get_issue",
		Description: sdk.T("按编号查看单条 Redmine 工单详情（无权查看私有项目或他人私密工单时返回 403/404）", "Get a single Redmine issue by ID"),
		ReadOnly:    true,
		Params: []sdk.Param{
			{Name: "issue_id", Type: "integer", Required: true, Description: sdk.T("工单数字编号", "Numeric issue ID")},
		},
		Handler: app.getIssue,
	})
	// 写工具：刻意不标 ReadOnly，由内功台默认关闭并在启用后触发服务端写操作二次确认
	ext.Tool(sdk.Tool{
		Name:        "create_issue",
		Description: sdk.T("以当前员工本人身份在 Redmine 创建工单（校验角色建单权限，且真实作者归属该员工而非管理员）", "Create a Redmine issue as the current employee"),
		Params: []sdk.Param{
			{Name: "project_id", Type: "string", Required: true, Description: sdk.T("目标项目标识（identifier）或数字 ID", "Target project identifier or ID")},
			{Name: "subject", Type: "string", Required: true, Description: sdk.T("工单标题", "Issue subject")},
			{Name: "description", Type: "string", Description: sdk.T("工单详细说明", "Issue description")},
			{Name: "is_private", Type: "boolean", Description: sdk.T("是否设为私密工单（需老系统角色具备私密权限）", "Whether the issue is private")},
		},
		Handler: app.createIssue,
	})

	return ext
}

func (a *adapterApp) clientFromConfig(c *sdk.Call) (*redmineClient, error) {
	base, _ := c.Config["base_url"].(string)
	if strings.TrimSpace(base) == "" {
		return nil, sdk.Errorf(sdk.CodeSetup, "管理员尚未配置 Redmine 服务地址（base_url）")
	}
	return newRedmineClient(base, a.hc)
}

func (a *adapterApp) authForCall(ctx context.Context, c *sdk.Call, rm *redmineClient) (apiKey string, switchUser string, resolved *ResolvedIdentity, err error) {
	if a.mode == "user_secret" {
		if strings.TrimSpace(c.Credential) == "" {
			return "", "", nil, sdk.Errorf(sdk.CodeAuthorize, "请先在「我的凭据」中填写你自己的 Redmine API Key")
		}
		return strings.TrimSpace(c.Credential), "", &ResolvedIdentity{Source: "personal_key"}, nil
	}

	// shared（服务端代持切人模式）：必须拿到管理员服务凭据 + 严格解析出员工对应的在职 Redmine login
	if strings.TrimSpace(c.Shared) == "" {
		return "", "", nil, sdk.Errorf(sdk.CodeSetup, "管理员尚未配置 Redmine 服务 API Key（共享凭据）")
	}
	rawMap, _ := c.Config["user_map"].(string)
	userMap, err := ParseUserMap(rawMap)
	if err != nil {
		return "", "", nil, sdk.Errorf(sdk.CodeSetup, "%v", err)
	}
	allowName, _ := c.Config["allow_username_match"].(bool)
	id, err := a.resolver.Resolve(ctx, rm, strings.TrimSpace(c.Shared), c.User, userMap, allowName)
	if err != nil {
		return "", "", nil, err
	}
	return strings.TrimSpace(c.Shared), id.Login, id, nil
}

func (a *adapterApp) validate(ctx context.Context, c *sdk.Call) error {
	rm, err := a.clientFromConfig(c)
	if err != nil {
		return err
	}
	if rawMap, _ := c.Config["user_map"].(string); strings.TrimSpace(rawMap) != "" {
		if _, err := ParseUserMap(rawMap); err != nil {
			return sdk.Errorf(sdk.CodeInvalid, "%v", err)
		}
	}
	// shared 模式下如果安装时已经提供了共享密钥，现场核验连通性与管理员权限（X-Redmine-Switch-User 要求服务账号为管理员）
	if a.mode == "shared" && strings.TrimSpace(c.Shared) != "" {
		acc, err := rm.myAccount(ctx, strings.TrimSpace(c.Shared), "")
		if err != nil {
			return sdk.Errorf(sdk.CodeInvalid, "连接 Redmine 失败：%v", err)
		}
		if !acc.Admin {
			return sdk.Errorf(sdk.CodeInvalid, "身份切换模式要求共享凭据对应的 Redmine 账号（%s）具备管理员权限，以支持 X-Redmine-Switch-User", acc.Login)
		}
	}
	return nil
}

func (a *adapterApp) options(ctx context.Context, c *sdk.Call, field string) ([]sdk.Option, error) {
	if field != "project_id" {
		return nil, sdk.Errorf(sdk.CodeNotFound, "不支持的动态选项字段：%s", field)
	}
	rm, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	key := strings.TrimSpace(c.Shared)
	if key == "" {
		key = strings.TrimSpace(c.Credential)
	}
	if key == "" {
		return []sdk.Option{}, nil
	}
	projects, _, err := rm.listProjects(ctx, key, "", 100)
	if err != nil {
		return nil, err
	}
	opts := make([]sdk.Option, 0, len(projects))
	for _, p := range projects {
		opts = append(opts, sdk.Option{Value: p.Identifier, Label: fmt.Sprintf("%s (%s)", p.Name, p.Identifier)})
	}
	return opts, nil
}

func (a *adapterApp) whoami(ctx context.Context, c *sdk.Call) (any, error) {
	rm, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	apiKey, switchUser, resolved, err := a.authForCall(ctx, c, rm)
	if err != nil {
		return nil, err
	}
	acc, err := rm.myAccount(ctx, apiKey, switchUser)
	if err != nil {
		return nil, err
	}
	// 严格脱敏：绝不把 Redmine /my/account.json 返回的 api_key 暴露给模型
	return map[string]any{
		"dsh_user": map[string]any{
			"id":       c.User.ID,
			"username": c.User.Username,
			"email":    c.User.Email,
			"dept":     c.User.Dept,
			"idp_sub":  c.User.IDPSub,
		},
		"alignment": map[string]any{
			"auth_mode":  a.mode,
			"matched_by": resolved.Source,
		},
		"redmine_user": map[string]any{
			"id":        acc.ID,
			"login":     acc.Login,
			"name":      strings.TrimSpace(acc.FirstName + " " + acc.LastName),
			"mail":      acc.Mail,
			"is_admin":  acc.Admin,
			"impersonated": switchUser != "",
		},
	}, nil
}

func (a *adapterApp) listProjects(ctx context.Context, c *sdk.Call) (any, error) {
	rm, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	apiKey, switchUser, resolved, err := a.authForCall(ctx, c, rm)
	if err != nil {
		return nil, err
	}
	limit := intArg(c.Args["limit"], 50)
	projects, total, err := rm.listProjects(ctx, apiKey, switchUser, limit)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"acted_as":    switchUser,
		"matched_by":  resolved.Source,
		"total_count": total,
		"projects":    projects,
	}, nil
}

func (a *adapterApp) listIssues(ctx context.Context, c *sdk.Call) (any, error) {
	rm, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	apiKey, switchUser, resolved, err := a.authForCall(ctx, c, rm)
	if err != nil {
		return nil, err
	}
	assigned, _ := c.Args["assigned_to_me"].(bool)
	limit := intArg(c.Args["limit"], 25)
	issues, total, err := rm.listIssues(ctx, apiKey, switchUser, c.String("project_id"), c.String("status_id"), assigned, limit)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"acted_as":    switchUser,
		"matched_by":  resolved.Source,
		"total_count": total,
		"issues":      issues,
	}, nil
}

func (a *adapterApp) getIssue(ctx context.Context, c *sdk.Call) (any, error) {
	rm, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	issueID := intArg(c.Args["issue_id"], 0)
	if issueID <= 0 {
		return nil, sdk.Errorf(sdk.CodeInvalid, "issue_id 必须是正整数")
	}
	apiKey, switchUser, resolved, err := a.authForCall(ctx, c, rm)
	if err != nil {
		return nil, err
	}
	issue, err := rm.getIssue(ctx, apiKey, switchUser, issueID)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"acted_as":   switchUser,
		"matched_by": resolved.Source,
		"issue":      issue,
	}, nil
}

func (a *adapterApp) createIssue(ctx context.Context, c *sdk.Call) (any, error) {
	rm, err := a.clientFromConfig(c)
	if err != nil {
		return nil, err
	}
	projectID := strings.TrimSpace(c.String("project_id"))
	subject := strings.TrimSpace(c.String("subject"))
	if projectID == "" || subject == "" {
		return nil, sdk.Errorf(sdk.CodeInvalid, "project_id 和 subject 必填")
	}
	isPrivate, _ := c.Args["is_private"].(bool)
	apiKey, switchUser, resolved, err := a.authForCall(ctx, c, rm)
	if err != nil {
		return nil, err
	}
	issue, err := rm.createIssue(ctx, apiKey, switchUser, projectID, subject, c.String("description"), isPrivate)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"acted_as":   switchUser,
		"matched_by": resolved.Source,
		"issue":      issue,
	}, nil
}

func intArg(v any, fallback int) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return n
		}
	}
	return fallback
}

// RunCLI runs the standalone Redmine adapter HTTP server with CLI flags.
func RunCLI(args []string) error {
	fs := flag.NewFlagSet("redmine", flag.ContinueOnError)
	mode := fs.String("mode", envOr("REDMINE_AUTH_MODE", "shared"), "凭据模式：shared（ee_jwt 对齐 + X-Redmine-Switch-User）或 user_secret（员工个人 API Key）")
	id := fs.String("id", envOr("REDMINE_EXT_ID", ""), "扩展标识，默认 shared=official/redmine，user_secret=official/redmine-personal")
	addr := fs.String("addr", envOr("EXTENSION_ADDR", ":9101"), "监听地址")
	listenAlias := fs.String("listen", "", "监听地址别名（若指定则覆盖 -addr）")
	issuer := fs.String("issuer", envOr("DSH_NEIGONG_ISSUER", ""), "可选，要求 ee_jwt 的签发方（iss）")
	audience := fs.String("audience", envOr("REDMINE_AUDIENCE", ""), "可选，要求 ee_jwt 的受众（aud），默认与 -id 一致")
	entURL := fs.String("ent-url", envOr("DSH_NEIGONG_URL", ""), "可选，dsh-neigong 地址（用于拉取 JWKS，默认取 DSH_NEIGONG_URL 或 -issuer）")
	insecureDev := fs.Bool("insecure-dev", os.Getenv("DSH_NEIGONG_INSECURE") == "1", "仅本机开发使用：跳过 ee_jwt RS256 验签（生产严禁开启）")
	cacheSec := fs.Int("identity-cache-seconds", 15, "Redmine 用户在职状态缓存秒数（0 表示每次实时核验）")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if *mode != "shared" && *mode != "user_secret" {
		return fmt.Errorf("-mode 只能是 shared 或 user_secret，收到 %q", *mode)
	}
	extID := strings.TrimSpace(*id)
	if extID == "" {
		if *mode == "user_secret" {
			extID = "official/redmine-personal"
		} else {
			extID = "official/redmine"
		}
	}
	listenAddr := strings.TrimSpace(*addr)
	if v := strings.TrimSpace(*listenAlias); v != "" {
		listenAddr = v
	}
	jwksBase := strings.TrimSpace(*entURL)
	if jwksBase == "" && strings.TrimSpace(*issuer) != "" {
		jwksBase = strings.TrimSpace(*issuer)
	}
	ext := Build(extID, *mode, time.Duration(*cacheSec)*time.Second, sdk.Options{
		EntEEURL: jwksBase,
		Issuer:   strings.TrimSpace(*issuer),
		Audience: strings.TrimSpace(*audience),
		Insecure: *insecureDev,
	})
	log.Printf("redmine-adapter (%s, mode=%s, insecure_dev=%v) listening on %s", extID, *mode, *insecureDev, listenAddr)
	return ext.ListenAndServe(listenAddr)
}

func envOr(k, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return fallback
}
