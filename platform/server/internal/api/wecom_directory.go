package api

import (
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/wecom"
)

const (
	wecomDirConfigKey = "wecom_directory"
	wecomSyncLastKey  = "wecom_sync_last"
	auditWeComSync    = "wecom.directory.sync"
	auditIMBindAlign  = "im.bind.align"
)

// wecomDirStored 存放在 settings("wecom_directory") 中的企业微信通讯录同步配置。
// SecretEnc 使用服务端主密钥 AES-GCM 加密，绝不以明文出库或返回前端。
type wecomDirStored struct {
	Enabled          bool   `json:"enabled"`
	CorpID           string `json:"corp_id"`
	SecretEnc        []byte `json:"secret_enc,omitempty"`
	SecretHint       string `json:"secret_hint,omitempty"`
	APIBase          string `json:"api_base,omitempty"`
	RootDepartmentID int    `json:"root_department_id,omitempty"`
	AutoCreate       bool   `json:"auto_create"`
	SyncDisable      bool   `json:"sync_disable"`
	SyncDepartments  bool   `json:"sync_departments"`
}

type wecomDirView struct {
	Enabled          bool   `json:"enabled"`
	CorpID           string `json:"corp_id"`
	SecretSet        bool   `json:"secret_set"`
	SecretHint       string `json:"secret_hint,omitempty"`
	APIBase          string `json:"api_base,omitempty"`
	RootDepartmentID int    `json:"root_department_id,omitempty"`
	AutoCreate       bool   `json:"auto_create"`
	SyncDisable      bool   `json:"sync_disable"`
	SyncDepartments  bool   `json:"sync_departments"`
}

type wecomSyncResult struct {
	At        time.Time `json:"at"`
	OK        bool      `json:"ok"`
	Mode      string    `json:"mode"` // "api" | "roster"
	Error     string    `json:"error,omitempty"`
	Remote    int       `json:"remote"`
	Aligned   int       `json:"aligned"`
	Created   int       `json:"created"`
	Disabled  []string  `json:"disabled"`
	Conflicts []string  `json:"conflicts"`
	Skipped   []string  `json:"skipped"`
	Kept      []string  `json:"kept"`
}

type wecomRosterEntry struct {
	UserID         string `json:"userid"`
	ExternalUserID string `json:"external_user_id,omitempty"`
	WeComID        string `json:"wecom_id,omitempty"`
	Name           string `json:"name,omitempty"`
	DisplayName    string `json:"display_name,omitempty"`
	Email          string `json:"email,omitempty"`
	Alias          string `json:"alias,omitempty"`
	Workcode       string `json:"workcode,omitempty"`
	Department     string `json:"department,omitempty"`
	Status         string `json:"status,omitempty"`
	Disabled       bool   `json:"disabled,omitempty"`
}

func (e *wecomRosterEntry) normalize() {
	if e.UserID == "" {
		e.UserID = firstNonEmptyStr(e.ExternalUserID, e.WeComID)
	}
	e.UserID = strings.TrimSpace(e.UserID)
	if e.Name == "" {
		e.Name = e.DisplayName
	}
	e.Name = strings.TrimSpace(e.Name)
	e.Email = strings.TrimSpace(e.Email)
	e.Alias = strings.TrimSpace(e.Alias)
	e.Workcode = strings.TrimSpace(e.Workcode)
	e.Department = normalizeWeComDeptPath(e.Department)
	e.Status = strings.TrimSpace(e.Status)
	if !e.Disabled && isWeComDisabledStatus(e.Status) {
		e.Disabled = true
	}
}

func isWeComDisabledStatus(status string) bool {
	s := strings.ToLower(strings.TrimSpace(status))
	switch s {
	case "2", "5", "disabled", "inactive", "resigned", "left", "quit", "false",
		"已禁用", "禁用", "停用", "退出企业", "已退出", "离职", "已离职":
		return true
	default:
		return false
	}
}

func normalizeWeComDeptPath(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	// 企业微信导出多部门常以分号 ";" 分隔，取第一个主部门路径
	if idx := strings.IndexAny(raw, ";；"); idx > 0 {
		raw = strings.TrimSpace(raw[:idx])
	}
	// 统一斜杠分隔并清理空白段
	parts := strings.Split(raw, "/")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return strings.Join(out, " / ")
}

func leafDepartmentName(path string) string {
	if path == "" {
		return ""
	}
	parts := strings.Split(path, "/")
	for i := len(parts) - 1; i >= 0; i-- {
		if t := strings.TrimSpace(parts[i]); t != "" {
			return t
		}
	}
	return ""
}

func validateWeComAPIBase(raw string) (string, error) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return "", errors.New("企业微信 API 地址必须是合法的 http(s) 地址，且不能包含账号密码")
	}
	return raw, nil
}

func (s *Server) loadWeComDirConfig(ctx context.Context) (*wecomDirStored, string, error) {
	cfg := &wecomDirStored{
		AutoCreate:      true,
		SyncDisable:     true,
		SyncDepartments: true,
	}
	ok, err := s.store.GetSettingJSON(ctx, wecomDirConfigKey, cfg)
	if err != nil {
		return nil, "", err
	}
	if !ok {
		return cfg, "", nil
	}
	var plainSecret string
	if len(cfg.SecretEnc) > 0 && s.box != nil {
		if raw, err := s.box.Open(cfg.SecretEnc); err == nil {
			plainSecret = strings.TrimSpace(string(raw))
		}
	}
	return cfg, plainSecret, nil
}

func (cfg *wecomDirStored) view() wecomDirView {
	return wecomDirView{
		Enabled:          cfg.Enabled,
		CorpID:           cfg.CorpID,
		SecretSet:        len(cfg.SecretEnc) > 0,
		SecretHint:       cfg.SecretHint,
		APIBase:          cfg.APIBase,
		RootDepartmentID: cfg.RootDepartmentID,
		AutoCreate:       cfg.AutoCreate,
		SyncDisable:      cfg.SyncDisable,
		SyncDepartments:  cfg.SyncDepartments,
	}
}

// GET /api/admin/auth/wecom
func (s *Server) handleGetWeComDirectory(w http.ResponseWriter, r *http.Request) {
	cfg, _, err := s.loadWeComDirConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	var last *wecomSyncResult
	if _, err := s.store.GetSettingJSON(r.Context(), wecomSyncLastKey, &last); err != nil {
		s.internalErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"config": cfg.view(),
		"last":   last,
	})
}

// PUT /api/admin/auth/wecom
func (s *Server) handlePutWeComDirectory(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Enabled          *bool   `json:"enabled"`
		CorpID           *string `json:"corp_id"`
		CorpSecret       *string `json:"corp_secret"`
		APIBase          *string `json:"api_base"`
		RootDepartmentID *int    `json:"root_department_id"`
		AutoCreate       *bool   `json:"auto_create"`
		SyncDisable      *bool   `json:"sync_disable"`
		SyncDepartments  *bool   `json:"sync_departments"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	cfg, _, err := s.loadWeComDirConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if req.Enabled != nil {
		cfg.Enabled = *req.Enabled
	}
	if req.CorpID != nil {
		cfg.CorpID = strings.TrimSpace(*req.CorpID)
	}
	if req.APIBase != nil {
		base, verr := validateWeComAPIBase(*req.APIBase)
		if verr != nil {
			writeErr(w, http.StatusBadRequest, verr.Error())
			return
		}
		cfg.APIBase = base
	}
	if req.RootDepartmentID != nil {
		if *req.RootDepartmentID < 0 {
			writeErr(w, http.StatusBadRequest, "根部门 ID 不能为负数")
			return
		}
		cfg.RootDepartmentID = *req.RootDepartmentID
	}
	if req.AutoCreate != nil {
		cfg.AutoCreate = *req.AutoCreate
	}
	if req.SyncDisable != nil {
		cfg.SyncDisable = *req.SyncDisable
	}
	if req.SyncDepartments != nil {
		cfg.SyncDepartments = *req.SyncDepartments
	}
	if req.CorpSecret != nil && strings.TrimSpace(*req.CorpSecret) != "" {
		if s.box == nil {
			writeErr(w, http.StatusInternalServerError, "服务端加密密钥未初始化")
			return
		}
		sec := strings.TrimSpace(*req.CorpSecret)
		sealed, serr := s.box.Seal([]byte(sec))
		if serr != nil {
			s.internalErr(w, r, serr)
			return
		}
		cfg.SecretEnc = sealed
		cfg.SecretHint = secret.Hint(sec)
	}
	if cfg.Enabled && (cfg.CorpID == "" || len(cfg.SecretEnc) == 0) {
		writeErr(w, http.StatusBadRequest, "开启企业微信通讯录自动同步时，CorpID 与通讯录 Secret 均不能为空")
		return
	}
	uid := currentUser(r).ID
	if err := s.store.PutSettingJSON(r.Context(), wecomDirConfigKey, cfg, uid); err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, "wecom.config.update", cfg.CorpID, map[string]any{
		"enabled":          cfg.Enabled,
		"corp_id":          cfg.CorpID,
		"auto_create":      cfg.AutoCreate,
		"sync_disable":     cfg.SyncDisable,
		"sync_departments": cfg.SyncDepartments,
	})
	writeJSON(w, http.StatusOK, map[string]any{"config": cfg.view()})
}

// POST /api/admin/auth/wecom/test
func (s *Server) handleTestWeComDirectory(w http.ResponseWriter, r *http.Request) {
	var req struct {
		CorpID           string `json:"corp_id"`
		CorpSecret       string `json:"corp_secret"`
		APIBase          string `json:"api_base"`
		RootDepartmentID int    `json:"root_department_id"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if !readJSON(w, r, &req) {
			return
		}
	}

	cfg, savedSecret, err := s.loadWeComDirConfig(r.Context())
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	corpID := firstNonEmptyStr(req.CorpID, cfg.CorpID)
	corpSecret := firstNonEmptyStr(req.CorpSecret, savedSecret)
	apiBase := firstNonEmptyStr(req.APIBase, cfg.APIBase)
	rootDept := req.RootDepartmentID
	if rootDept <= 0 {
		rootDept = cfg.RootDepartmentID
	}
	if apiBase != "" {
		if _, verr := validateWeComAPIBase(apiBase); verr != nil {
			writeErr(w, http.StatusBadRequest, verr.Error())
			return
		}
	}
	if corpID == "" || corpSecret == "" {
		writeErr(w, http.StatusBadRequest, "请先填写企业微信 CorpID 与通讯录 Secret")
		return
	}

	cl := wecom.NewClient(apiBase, corpID, corpSecret, s.oidcHTTP().HTTP)
	dir, derr := cl.Directory(r.Context(), rootDept)
	if derr != nil {
		s.audit(r, "wecom.config.test", corpID, map[string]any{"ok": false, "error": derr.Error()})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    false,
			"error": derr.Error(),
		})
		return
	}
	s.audit(r, "wecom.config.test", corpID, map[string]any{
		"ok":          true,
		"departments": len(dir.Departments),
		"members":     len(dir.Users),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"departments": len(dir.Departments),
		"members":     len(dir.Users),
		"detail":      fmt.Sprintf("连通成功，读取到 %d 个部门、%d 名企业成员", len(dir.Departments), len(dir.Users)),
	})
}

type wecomReconcileOptions struct {
	Mode            string
	Issuer          string
	ActorID         int64
	AutoCreate      bool
	SyncDisable     bool
	SyncDepartments bool
}

// reconcileWeComRoster 是企业微信全员个人号自动对齐的核心确定性引擎（同时服务于官方 API 同步与花名册 CSV/JSON 导入）：
// - 严格按 已有绑定/身份 -> 唯一邮箱 -> 唯一账号/别名/工号 -> 唯一(姓名+部门) 瀑布对齐；
// - 遇到同部门重名或无部门重名（如两个「张伟」），一律进入 Conflicts 绝不盲猜（Fail-Closed）；
// - 对齐成功同时写入 user_identities(provider="wecom") 与 im_user_bindings(platform="wecom", source="auto")。
func (s *Server) reconcileWeComRoster(ctx context.Context, entries []wecomRosterEntry, opts wecomReconcileOptions) (*wecomSyncResult, map[string]int64, error) {
	res := &wecomSyncResult{
		At:        time.Now().UTC(),
		Mode:      firstNonEmptyStr(opts.Mode, "roster"),
		Remote:    len(entries),
		Disabled:  []string{},
		Conflicts: []string{},
		Skipped:   []string{},
		Kept:      []string{},
	}
	matchedUserIDs := map[string]int64{} // lower(userid) -> user_id
	if len(entries) == 0 {
		res.Error = "花名册为空；为避免误操作，本轮未执行对齐"
		return res, matchedUserIDs, nil
	}

	users, err := s.store.ListUsers(ctx)
	if err != nil {
		return nil, nil, err
	}
	existingBindings, err := s.store.ListIMBindings(ctx, store.IMPlatformWeCom)
	if err != nil {
		return nil, nil, err
	}

	byID := make(map[int64]*store.User, len(users))
	byUsername := map[string][]*store.User{}
	byEmail := map[string][]*store.User{}
	byExtDN := map[string][]*store.User{}
	byName := map[string][]*store.User{}
	byNameDept := map[string][]*store.User{}

	addToIndex := func(u *store.User) {
		byID[u.ID] = u
		if k := strings.ToLower(strings.TrimSpace(u.Username)); k != "" {
			byUsername[k] = append(byUsername[k], u)
		}
		if k := strings.ToLower(strings.TrimSpace(u.Email)); k != "" {
			byEmail[k] = append(byEmail[k], u)
		}
		if k := strings.ToLower(strings.TrimSpace(u.ExternalDN)); k != "" {
			byExtDN[k] = append(byExtDN[k], u)
		}
		if n := strings.TrimSpace(u.DisplayName); n != "" {
			byName[n] = append(byName[n], u)
			if d := strings.TrimSpace(u.Department); d != "" {
				byNameDept[n+"\x00"+d] = append(byNameDept[n+"\x00"+d], u)
			}
		}
	}

	for _, u := range users {
		if u == nil || u.AccountType != store.AccountHuman {
			continue
		}
		uCopy := *u
		addToIndex(&uCopy)
	}

	boundByExtID := map[string]int64{}
	for _, b := range existingBindings {
		boundByExtID[strings.ToLower(strings.TrimSpace(b.ExternalUserID))] = b.UserID
	}

	unique := func(list []*store.User) (*store.User, bool) {
		if len(list) == 1 {
			return list[0], false
		}
		if len(list) > 1 {
			return nil, true
		}
		return nil, false
	}

	var memberRoleID int64
	if mr, err := s.store.GetRoleByCode(ctx, rbac.RoleMember); err == nil && mr != nil {
		memberRoleID = mr.ID
	}

	seenExt := map[string]bool{}
	for _, rawEntry := range entries {
		e := rawEntry
		e.normalize()
		if e.UserID == "" {
			res.Skipped = append(res.Skipped, firstNonEmptyStr(e.Name, "空行")+"（缺少企业微信账号 userid）")
			continue
		}
		lowerUID := strings.ToLower(e.UserID)
		if seenExt[lowerUID] {
			continue
		}
		seenExt[lowerUID] = true

		// 1. 确定性匹配现有内功台员工
		var target *store.User
		var conflictReason string

		// 优先级 1：已有 IM 绑定或 user_identities(provider=wecom)
		if uid, ok := boundByExtID[lowerUID]; ok {
			target = byID[uid]
		}
		if target == nil {
			if u, ferr := s.store.FindUserByPlatformIdentity(ctx, "wecom", e.UserID); ferr == nil && u != nil && u.AccountType == store.AccountHuman {
				target = u
			}
		}
		// 优先级 2：唯一企业邮箱匹配
		if target == nil && e.Email != "" {
			if u, amb := unique(byEmail[strings.ToLower(e.Email)]); amb {
				conflictReason = e.UserID + "（邮箱 " + e.Email + " 命中多名员工）"
			} else if u != nil {
				target = u
			}
		}
		// 优先级 3：唯一账号 / 别名 / 工号 / 邮箱前缀匹配
		if target == nil && conflictReason == "" {
			cands := []string{lowerUID}
			if e.Alias != "" {
				cands = append(cands, strings.ToLower(e.Alias))
			}
			if e.Workcode != "" {
				cands = append(cands, strings.ToLower(e.Workcode))
			}
			if at := strings.IndexByte(e.Email, '@'); at > 0 {
				cands = append(cands, strings.ToLower(e.Email[:at]))
			}
			if strings.HasPrefix(lowerUID, "wx_") && len(lowerUID) > 3 {
				cands = append(cands, lowerUID[3:])
			}
			for _, cand := range cands {
				if u, amb := unique(byUsername[cand]); amb {
					conflictReason = e.UserID + "（用户名 " + cand + " 存在多条记录）"
					break
				} else if u != nil {
					// 针对 wx_ 前缀推导出的候选账号，若花名册带了姓名，则额外核验姓名一致，杜绝串人
					if strings.HasPrefix(lowerUID, "wx_") && cand == lowerUID[3:] && e.Name != "" && strings.TrimSpace(u.DisplayName) != "" && strings.TrimSpace(u.DisplayName) != e.Name {
						continue
					}
					target = u
					break
				}
				if u, amb := unique(byExtDN[cand]); !amb && u != nil {
					target = u
					break
				}
			}
		}
		// 优先级 4：同名安全防护下的「姓名 + 部门」或全司唯一姓名匹配
		if target == nil && conflictReason == "" && e.Name != "" {
			leafDept := leafDepartmentName(e.Department)
			if leafDept != "" {
				if u, amb := unique(byNameDept[e.Name+"\x00"+leafDept]); amb {
					conflictReason = e.UserID + "（" + leafDept + " 存在多名同名员工「" + e.Name + "」，请人工指定）"
				} else if u != nil {
					target = u
				}
			}
			if target == nil && conflictReason == "" {
				if u, amb := unique(byName[e.Name]); amb {
					conflictReason = e.UserID + "（全司存在多名同名员工「" + e.Name + "」，请补充邮箱或部门后对齐）"
				} else if u != nil {
					target = u
				}
			}
		}

		if conflictReason != "" {
			res.Conflicts = append(res.Conflicts, conflictReason)
			continue
		}

		// 2. 离职 / 禁用成员处理
		if e.Disabled {
			if target != nil {
				matchedUserIDs[lowerUID] = target.ID
				if opts.SyncDisable && !target.Disabled {
					if opts.ActorID > 0 && target.ID == opts.ActorID {
						res.Kept = append(res.Kept, target.Username+"（当前操作管理员本人，不自动禁用）")
						continue
					}
					yes := true
					if err := s.store.UpdateUser(ctx, target.ID, store.UserPatch{Disabled: &yes}); err != nil {
						return nil, nil, err
					}
					target.Disabled = true
					s.purgeUserCredentials(ctx, target.ID)
					res.Disabled = append(res.Disabled, target.Username)
					s.auditSystem(ctx, auditUserUpdate, target.Username, map[string]any{"disabled": true, "reason": "wecom_disabled", "wecom_userid": e.UserID})
				} else {
					res.Skipped = append(res.Skipped, target.Username+"（企微状态已禁用/离职）")
				}
			} else {
				res.Skipped = append(res.Skipped, e.UserID+"（企微状态已禁用/离职，跳过建号）")
			}
			continue
		}

		// 3. 在职成员：已存在则对齐，不存在则按 AutoCreate 自动开通
		if target != nil {
			if target.Disabled {
				res.Skipped = append(res.Skipped, target.Username+"（本地已禁用，不自动恢复）")
				continue
			}
			if opts.SyncDepartments && e.Department != "" {
				_ = s.store.SyncUserPrimaryDepartment(ctx, target.ID, e.Department)
			}
		} else {
			if !opts.AutoCreate {
				res.Skipped = append(res.Skipped, e.UserID+"（未匹配到现有内功台员工且未开启自动建号）")
				continue
			}
			uname := oidcUsername(e.Email)
			if uname == "" {
				uname = oidcUsername(e.UserID)
			}
			if uname == "" {
				uname = oidcUsername(e.Workcode)
			}
			if uname == "" {
				res.Conflicts = append(res.Conflicts, e.UserID+"（无法生成合法内功台用户名）")
				continue
			}
			if existing, err := s.store.GetUserByUsername(ctx, uname); err == nil && existing != nil {
				res.Conflicts = append(res.Conflicts, e.UserID+"（用户名 "+uname+" 已被其他员工占用）")
				continue
			}
			zero := int64(0)
			created := &store.User{
				Username:          uname,
				DisplayName:       firstNonEmptyStr(e.Name, e.UserID),
				Email:             e.Email,
				AuthSource:        store.AuthLocal,
				ExternalDN:        "wecom:" + e.UserID,
				MonthlyTokenLimit: &zero,
			}
			if err := s.store.CreateUser(ctx, created); err != nil {
				if errors.Is(err, store.ErrDuplicate) {
					res.Conflicts = append(res.Conflicts, e.UserID+"（用户名 "+uname+" 冲突）")
					continue
				}
				return nil, nil, err
			}
			if memberRoleID > 0 {
				_ = s.store.SetUserRoles(ctx, created.ID, []int64{memberRoleID})
			}
			if opts.SyncDepartments && e.Department != "" {
				_ = s.store.SyncUserPrimaryDepartment(ctx, created.ID, e.Department)
			}
			target = created
			addToIndex(created)
			res.Created++
		}

		// 4. 写入统一多源身份表 + IM 渠道绑定（source = "auto"）
		ident := &store.UserIdentity{
			UserID:     target.ID,
			Provider:   "wecom",
			Issuer:     opts.Issuer,
			ExternalID: e.UserID,
			Username:   target.Username,
			Email:      firstNonEmptyStr(e.Email, target.Email),
		}
		if err := s.store.UpsertUserIdentity(ctx, ident); err != nil {
			if errors.Is(err, store.ErrDuplicate) {
				res.Conflicts = append(res.Conflicts, e.UserID+"（该企微账号已绑定给其他员工）")
				continue
			}
			return nil, nil, err
		}
		if _, err := s.store.UpsertIMBinding(ctx, store.IMPlatformWeCom, nil, e.UserID, firstNonEmptyStr(e.Name, target.DisplayName), target.ID, "auto"); err != nil {
			return nil, nil, err
		}
		boundByExtID[lowerUID] = target.ID
		matchedUserIDs[lowerUID] = target.ID
		res.Aligned++
	}

	res.OK = true
	s.hub.notify()
	return res, matchedUserIDs, nil
}

// syncWeComDirectory 执行一次官方企业微信通讯录全量拉取与全员个人号自动对齐。
func (s *Server) syncWeComDirectory(ctx context.Context, actorID int64) (*wecomSyncResult, error) {
	res := &wecomSyncResult{
		At:        time.Now().UTC(),
		Mode:      "api",
		Disabled:  []string{},
		Conflicts: []string{},
		Skipped:   []string{},
		Kept:      []string{},
	}
	finish := func(err error) (*wecomSyncResult, error) {
		if err != nil {
			res.Error = err.Error()
			res.OK = false
		} else {
			res.OK = true
		}
		if storeErr := s.store.PutSettingJSON(ctx, wecomSyncLastKey, res, actorID); storeErr != nil {
			return nil, storeErr
		}
		return res, nil
	}

	cfg, corpSecret, err := s.loadWeComDirConfig(ctx)
	if err != nil {
		return finish(err)
	}
	if cfg.CorpID == "" || corpSecret == "" {
		return finish(errors.New("请先配置企业微信 CorpID 与通讯录 Secret"))
	}

	cl := wecom.NewClient(cfg.APIBase, cfg.CorpID, corpSecret, s.oidcHTTP().HTTP)
	dir, err := cl.Directory(ctx, cfg.RootDepartmentID)
	if err != nil {
		return finish(err)
	}
	if len(dir.Users) == 0 {
		return finish(errors.New("企业微信通讯录未返回任何成员；为避免误禁用整批账号，本轮不生效"))
	}

	entries := make([]wecomRosterEntry, 0, len(dir.Users))
	seenLower := map[string]bool{}
	for _, u := range dir.Users {
		deptID := u.MainDepartment
		if deptID <= 0 && len(u.DepartmentIDs) > 0 {
			deptID = u.DepartmentIDs[0]
		}
		deptPath := dir.DepartmentPath(deptID)
		entries = append(entries, wecomRosterEntry{
			UserID:     u.UserID,
			Name:       u.Name,
			Email:      u.PrimaryEmail(),
			Alias:      u.Alias,
			Department: deptPath,
			Disabled:   u.Disabled(),
		})
		seenLower[strings.ToLower(u.UserID)] = !u.Disabled()
	}

	reconciled, matchedIDs, err := s.reconcileWeComRoster(ctx, entries, wecomReconcileOptions{
		Mode:            "api",
		Issuer:          cfg.CorpID,
		ActorID:         actorID,
		AutoCreate:      cfg.AutoCreate,
		SyncDisable:     cfg.SyncDisable,
		SyncDepartments: cfg.SyncDepartments,
	})
	if err != nil {
		return finish(err)
	}
	res = reconciled

	// 若拉取到了完整部门树，同步一份组织快照到 directory_units / directory_people
	if cfg.SyncDepartments && len(dir.Departments) > 0 {
		snapshot := store.DirectorySnapshot{Source: "wecom:" + cfg.CorpID, Started: res.At}
		for id, name := range dir.Departments {
			if id <= 0 || name == "" {
				continue
			}
			// 企微根部门（parentid==0）若下面有子部门，跳过根避免重复套一层公司名
			if dir.Parents[id] == 0 && len(dir.Departments) > 1 {
				continue
			}
			parentStr := ""
			if p := dir.Parents[id]; p > 0 {
				if dir.Parents[p] != 0 || len(dir.Departments) <= 1 {
					parentStr = strconv.Itoa(p)
				}
			}
			snapshot.Units = append(snapshot.Units, store.DirectoryUnit{
				ExternalID: strconv.Itoa(id),
				ParentID:   parentStr,
				Name:       name,
			})
		}
		for _, u := range dir.Users {
			uid := matchedIDs[strings.ToLower(u.UserID)]
			if uid <= 0 || u.Disabled() {
				continue
			}
			var depts []string
			if u.MainDepartment > 0 && (dir.Parents[u.MainDepartment] != 0 || len(dir.Departments) <= 1) {
				depts = append(depts, strconv.Itoa(u.MainDepartment))
			}
			for _, d := range u.DepartmentIDs {
				if d <= 0 || (dir.Parents[d] == 0 && len(dir.Departments) > 1) {
					continue
				}
				ds := strconv.Itoa(d)
				if !slices.Contains(depts, ds) {
					depts = append(depts, ds)
				}
			}
			snapshot.People = append(snapshot.People, store.DirectoryPerson{
				ExternalID:  u.UserID,
				UserID:      uid,
				Departments: depts,
			})
		}
		if len(snapshot.Units) > 0 {
			_ = s.store.ApplyDirectorySnapshot(ctx, snapshot)
		}
	}

	// 检查之前自动绑定过、但本次未出现在在职名单中的企微成员：向企微二次核验状态，确认离职/不存在才禁用
	if cfg.SyncDisable {
		allBindings, berr := s.store.ListIMBindings(ctx, store.IMPlatformWeCom)
		if berr == nil {
			for _, b := range allBindings {
				if b.Source != "auto" {
					continue
				}
				if seenLower[strings.ToLower(b.ExternalUserID)] {
					continue
				}
				u, uerr := s.store.GetUser(ctx, b.UserID)
				if uerr != nil || u.Disabled || u.AccountType != store.AccountHuman {
					continue
				}
				if actorID > 0 && u.ID == actorID {
					continue
				}
				state, serr := cl.UserState(ctx, b.ExternalUserID)
				if serr != nil {
					res.Kept = append(res.Kept, u.Username+"（状态复核失败，暂保留）")
					continue
				}
				if state != wecom.UserGone {
					why := map[wecom.UserState]string{
						wecom.UserActive:     "企微中仍在职，但不在本次拉取范围",
						wecom.UserOutOfScope: "超出应用通讯录可见范围，保留账号",
						wecom.UserUnknown:    "状态未知，暂保留",
					}[state]
					res.Kept = append(res.Kept, u.Username+"（"+why+"）")
					continue
				}
				yes := true
				if err := s.store.UpdateUser(ctx, u.ID, store.UserPatch{Disabled: &yes}); err != nil {
					return finish(err)
				}
				s.purgeUserCredentials(ctx, u.ID)
				res.Disabled = append(res.Disabled, u.Username)
				s.auditSystem(ctx, auditUserUpdate, u.Username, map[string]any{"disabled": true, "reason": "wecom_missing", "wecom_userid": b.ExternalUserID})
			}
		}
	}

	s.auditSystem(ctx, auditWeComSync, cfg.CorpID, map[string]any{
		"remote":    res.Remote,
		"aligned":   res.Aligned,
		"created":   res.Created,
		"disabled":  len(res.Disabled),
		"conflicts": len(res.Conflicts),
		"kept":      len(res.Kept),
	})
	return finish(nil)
}

// POST /api/admin/auth/wecom/sync
func (s *Server) handleSyncWeComDirectory(w http.ResponseWriter, r *http.Request) {
	uid := currentUser(r).ID
	res, err := s.syncWeComDirectory(r.Context(), uid)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	s.audit(r, auditWeComSync, "", map[string]any{
		"manual":    true,
		"ok":        res.OK,
		"remote":    res.Remote,
		"aligned":   res.Aligned,
		"created":   res.Created,
		"disabled":  len(res.Disabled),
		"conflicts": len(res.Conflicts),
	})
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) runWeComSync(ctx context.Context) {
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			cfg, corpSecret, err := s.loadWeComDirConfig(ctx)
			if err != nil || !cfg.Enabled || cfg.CorpID == "" || corpSecret == "" {
				continue
			}
			result, err := s.syncWeComDirectory(ctx, 0)
			if err != nil {
				s.log.Warn("企业微信通讯录定时同步失败", "err", err)
			} else if !result.OK {
				s.log.Warn("企业微信通讯录定时同步未完成", "err", result.Error)
			}
		}
	}
}

// parseWeComRosterCSV 解析企微后台导出的通讯录 CSV/TSV 文本或极简无表头文本（userid,姓名[,部门[,邮箱]]）。
func parseWeComRosterCSV(raw string) ([]wecomRosterEntry, error) {
	raw = strings.TrimPrefix(strings.TrimSpace(raw), "\ufeff")
	if raw == "" {
		return nil, nil
	}
	firstLine := raw
	if nl := strings.IndexByte(raw, '\n'); nl >= 0 {
		firstLine = raw[:nl]
	}
	comma := ','
	if strings.Count(firstLine, "\t") > strings.Count(firstLine, ",") {
		comma = '\t'
	}
	reader := csv.NewReader(strings.NewReader(raw))
	reader.Comma = comma
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true

	var rows [][]string
	for {
		rec, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("解析通讯录表格失败：%w", err)
		}
		empty := true
		for i := range rec {
			rec[i] = strings.TrimSpace(rec[i])
			if rec[i] != "" {
				empty = false
			}
		}
		if !empty {
			rows = append(rows, rec)
		}
	}
	if len(rows) == 0 {
		return nil, nil
	}

	colIdx := map[string]int{}
	isHeader := false
	for i, cell := range rows[0] {
		k := strings.ToLower(strings.TrimSpace(cell))
		switch k {
		case "帐号", "账号", "企业微信账号", "企微账号", "userid", "user_id", "external_user_id", "wecom_id", "wecomid":
			colIdx["userid"] = i
			isHeader = true
		case "姓名", "名字", "员工姓名", "name", "display_name", "fullname":
			colIdx["name"] = i
			isHeader = true
		case "部门", "所属部门", "department", "dept":
			colIdx["department"] = i
			isHeader = true
		case "邮箱", "企业邮箱", "email", "biz_mail", "mail":
			colIdx["email"] = i
			isHeader = true
		case "别名", "alias":
			colIdx["alias"] = i
			isHeader = true
		case "工号", "员工工号", "workcode", "employee_no":
			colIdx["workcode"] = i
			isHeader = true
		case "状态", "帐号状态", "账号状态", "在职状态", "status":
			colIdx["status"] = i
			isHeader = true
		}
	}

	startRow := 0
	if isHeader {
		startRow = 1
		if _, ok := colIdx["userid"]; !ok {
			return nil, errors.New("表头缺少「帐号 / userid」列，请检查后重试")
		}
	} else {
		// 无表头兜底格式：userid,姓名[,部门[,邮箱[,状态]]]
		colIdx["userid"] = 0
		colIdx["name"] = 1
		colIdx["department"] = 2
		colIdx["email"] = 3
		colIdx["status"] = 4
	}

	get := func(rec []string, key string) string {
		idx, ok := colIdx[key]
		if !ok || idx < 0 || idx >= len(rec) {
			return ""
		}
		return strings.TrimSpace(rec[idx])
	}

	out := make([]wecomRosterEntry, 0, len(rows)-startRow)
	for _, rec := range rows[startRow:] {
		entry := wecomRosterEntry{
			UserID:     get(rec, "userid"),
			Name:       get(rec, "name"),
			Department: get(rec, "department"),
			Email:      get(rec, "email"),
			Alias:      get(rec, "alias"),
			Workcode:   get(rec, "workcode"),
			Status:     get(rec, "status"),
		}
		entry.normalize()
		if entry.UserID != "" || entry.Name != "" {
			out = append(out, entry)
		}
	}
	return out, nil
}

// POST /api/admin/im/bindings/align
// 免 CorpSecret 一键批量对齐企业微信全员个人号（支持直接传企微通讯录 CSV/TSV 或结构化 JSON 花名册）。
func (s *Server) handleAlignIMBindings(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Platform        string             `json:"platform"`
		CorpID          string             `json:"corp_id"`
		AutoCreate      *bool              `json:"auto_create"`
		SyncDisable     *bool              `json:"sync_disable"`
		SyncDepartments *bool              `json:"sync_departments"`
		CSV             string             `json:"csv"`
		Entries         []wecomRosterEntry `json:"entries"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	plat := strings.ToLower(strings.TrimSpace(req.Platform))
	if plat == "" {
		plat = store.IMPlatformWeCom
	}
	if plat != store.IMPlatformWeCom {
		writeErr(w, http.StatusBadRequest, "当前批量通讯录自动对齐仅支持企业微信（wecom）")
		return
	}
	entries := append([]wecomRosterEntry{}, req.Entries...)
	if strings.TrimSpace(req.CSV) != "" {
		parsed, err := parseWeComRosterCSV(req.CSV)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		entries = append(entries, parsed...)
	}
	if len(entries) == 0 {
		writeErr(w, http.StatusBadRequest, "请粘贴企业微信通讯录 CSV 或传入花名册条目")
		return
	}
	if len(entries) > 10000 {
		writeErr(w, http.StatusBadRequest, "单次最多导入对齐 10000 名员工")
		return
	}
	autoCreate := false
	if req.AutoCreate != nil {
		autoCreate = *req.AutoCreate
	}
	syncDisable := true
	if req.SyncDisable != nil {
		syncDisable = *req.SyncDisable
	}
	syncDepts := false
	if req.SyncDepartments != nil {
		syncDepts = *req.SyncDepartments
	}
	uid := currentUser(r).ID
	res, _, err := s.reconcileWeComRoster(r.Context(), entries, wecomReconcileOptions{
		Mode:            "roster",
		Issuer:          strings.TrimSpace(req.CorpID),
		ActorID:         uid,
		AutoCreate:      autoCreate,
		SyncDisable:     syncDisable,
		SyncDepartments: syncDepts,
	})
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	_ = s.store.PutSettingJSON(r.Context(), wecomSyncLastKey, res, uid)
	s.audit(r, auditIMBindAlign, plat, map[string]any{
		"mode":      "roster",
		"remote":    res.Remote,
		"aligned":   res.Aligned,
		"created":   res.Created,
		"disabled":  len(res.Disabled),
		"conflicts": len(res.Conflicts),
		"skipped":   len(res.Skipped),
	})
	writeJSON(w, http.StatusOK, res)
}
