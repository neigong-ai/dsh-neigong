package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
)

// ConnectionIdentity 表示一位员工在某个企业连接下的外部系统账号映射。
type ConnectionIdentity struct {
	AssetID          int64     `json:"asset_id"`
	UserID           int64     `json:"user_id"`
	Username         string    `json:"username,omitempty"`
	DisplayName      string    `json:"display_name,omitempty"`
	Department       string    `json:"department,omitempty"`
	ExternalUserID   string    `json:"external_user_id"`
	ExternalUsername string    `json:"external_username,omitempty"`
	ExternalDeptID   string    `json:"external_dept_id,omitempty"`
	Source           string    `json:"source"`
	UpdatedBy        *int64    `json:"updated_by,omitempty"`
	UpdatedAt        time.Time `json:"updated_at"`
}

func (s *Store) ListConnectionIdentities(ctx context.Context, assetID int64) ([]ConnectionIdentity, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT ci.asset_id, ci.user_id, u.username, u.display_name, u.department,
		       ci.external_user_id, ci.external_username, ci.external_dept_id,
		       ci.source, ci.updated_by, ci.updated_at
		FROM user_connection_identities ci
		JOIN users u ON u.id = ci.user_id
		WHERE ci.asset_id = $1
		ORDER BY u.username, ci.user_id`, assetID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ConnectionIdentity{}
	for rows.Next() {
		var item ConnectionIdentity
		var updBy sql.NullInt64
		if err := rows.Scan(
			&item.AssetID, &item.UserID, &item.Username, &item.DisplayName, &item.Department,
			&item.ExternalUserID, &item.ExternalUsername, &item.ExternalDeptID,
			&item.Source, &updBy, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if updBy.Valid {
			v := updBy.Int64
			item.UpdatedBy = &v
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) GetConnectionIdentity(ctx context.Context, assetID, userID int64) (*ConnectionIdentity, error) {
	var item ConnectionIdentity
	var updBy sql.NullInt64
	err := s.db.QueryRowContext(ctx, `
		SELECT asset_id, user_id, external_user_id, external_username, external_dept_id, source, updated_by, updated_at
		FROM user_connection_identities
		WHERE asset_id = $1 AND user_id = $2`, assetID, userID).Scan(
		&item.AssetID, &item.UserID, &item.ExternalUserID, &item.ExternalUsername, &item.ExternalDeptID,
		&item.Source, &updBy, &item.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if updBy.Valid {
		v := updBy.Int64
		item.UpdatedBy = &v
	}
	return &item, nil
}

func (s *Store) UpsertConnectionIdentity(ctx context.Context, item ConnectionIdentity) error {
	item.ExternalUserID = strings.TrimSpace(item.ExternalUserID)
	item.ExternalUsername = strings.TrimSpace(item.ExternalUsername)
	item.ExternalDeptID = strings.TrimSpace(item.ExternalDeptID)
	if item.Source == "" {
		item.Source = "manual"
	}
	var updBy any
	if item.UpdatedBy != nil && *item.UpdatedBy > 0 {
		updBy = *item.UpdatedBy
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO user_connection_identities (asset_id, user_id, external_user_id, external_username, external_dept_id, source, updated_by, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (asset_id, user_id) DO UPDATE SET
			external_user_id = EXCLUDED.external_user_id,
			external_username = EXCLUDED.external_username,
			external_dept_id = EXCLUDED.external_dept_id,
			source = EXCLUDED.source,
			updated_by = EXCLUDED.updated_by,
			updated_at = EXCLUDED.updated_at`,
		item.AssetID, item.UserID, item.ExternalUserID, item.ExternalUsername, item.ExternalDeptID, item.Source, updBy, now())
	if isDuplicate(err) {
		return ErrDuplicate
	}
	return err
}

func (s *Store) DeleteConnectionIdentity(ctx context.Context, assetID, userID int64) (bool, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM user_connection_identities WHERE asset_id = $1 AND user_id = $2", assetID, userID)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// ---- 一人多外部身份源绑定（user_identities） ----

type UserIdentity struct {
	ID         int64     `json:"id"`
	UserID     int64     `json:"user_id"`
	Provider   string    `json:"provider"`
	Issuer     string    `json:"issuer"`
	ExternalID string    `json:"external_id"`
	Username   string    `json:"username,omitempty"`
	Email      string    `json:"email,omitempty"`
	UpdatedAt  time.Time `json:"updated_at"`
}

func (s *Store) ListUserIdentities(ctx context.Context, userID int64) ([]UserIdentity, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, user_id, provider, issuer, external_id, username, email, updated_at
		FROM user_identities
		WHERE user_id = $1
		ORDER BY provider, id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []UserIdentity{}
	for rows.Next() {
		var u UserIdentity
		if err := rows.Scan(&u.ID, &u.UserID, &u.Provider, &u.Issuer, &u.ExternalID, &u.Username, &u.Email, &u.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (s *Store) FindUserByExternalIdentity(ctx context.Context, provider, issuer, externalID string) (*User, error) {
	provider = strings.ToLower(strings.TrimSpace(provider))
	issuer = strings.TrimSpace(issuer)
	externalID = strings.TrimSpace(externalID)
	if provider == "" || externalID == "" {
		return nil, ErrNotFound
	}
	return scanUser(s.db.QueryRowContext(ctx, `
		SELECT `+userColumns("u.")+`
		FROM user_identities ui
		JOIN users u ON u.id = ui.user_id
		WHERE ui.provider = $1 AND ui.issuer = $2 AND ui.external_id = $3`, provider, issuer, externalID))
}

// FindUserByPlatformIdentity 按平台（wecom / feishu / dingtalk）跨 issuer 查找唯一绑定的内功台账号；
// 若命中 0 人或超过 1 人均返回 ErrNotFound（Fail-Closed 防跨企业/重名串权）。
func (s *Store) FindUserByPlatformIdentity(ctx context.Context, provider, externalID string) (*User, error) {
	provider = strings.ToLower(strings.TrimSpace(provider))
	externalID = strings.TrimSpace(externalID)
	if provider == "" || externalID == "" {
		return nil, ErrNotFound
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT ui.user_id
		FROM user_identities ui
		WHERE ui.provider = $1
		  AND (ui.external_id = $2 OR ($1 = 'wecom' AND LOWER(ui.external_id) = LOWER($2)))
		LIMIT 2`, provider, externalID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var uid int64
		if err := rows.Scan(&uid); err != nil {
			return nil, err
		}
		ids = append(ids, uid)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(ids) != 1 {
		return nil, ErrNotFound
	}
	return s.GetUser(ctx, ids[0])
}

func (s *Store) UpsertUserIdentity(ctx context.Context, ident *UserIdentity) error {
	ident.Provider = strings.ToLower(strings.TrimSpace(ident.Provider))
	ident.Issuer = strings.TrimSpace(ident.Issuer)
	ident.ExternalID = strings.TrimSpace(ident.ExternalID)
	ident.Username = strings.TrimSpace(ident.Username)
	ident.Email = strings.TrimSpace(ident.Email)
	t := now()
	// 若同一 (provider, issuer, external_id) 已绑定到其他用户，拒绝覆盖防止身份劫持。
	var existingUserID int64
	err := s.db.QueryRowContext(ctx, `
		SELECT user_id FROM user_identities WHERE provider = $1 AND issuer = $2 AND external_id = $3`,
		ident.Provider, ident.Issuer, ident.ExternalID).Scan(&existingUserID)
	if err == nil && existingUserID != ident.UserID {
		return ErrDuplicate
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	err = s.db.QueryRowContext(ctx, `
		INSERT INTO user_identities (user_id, provider, issuer, external_id, username, email, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (provider, issuer, external_id) DO UPDATE SET
			username = EXCLUDED.username,
			email = EXCLUDED.email,
			updated_at = EXCLUDED.updated_at
		RETURNING id, updated_at`,
		ident.UserID, ident.Provider, ident.Issuer, ident.ExternalID, ident.Username, ident.Email, t).Scan(&ident.ID, &ident.UpdatedAt)
	if isDuplicate(err) {
		return ErrDuplicate
	}
	return err
}

func (s *Store) DeleteUserIdentity(ctx context.Context, userID, identID int64) (bool, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM user_identities WHERE id = $1 AND user_id = $2", identID, userID)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// DeleteUserIdentitiesByProvider 在管理员解除账号的外部身份绑定时同步清理多源身份表中的旧记录，防旧 sub 复活。
func (s *Store) DeleteUserIdentitiesByProvider(ctx context.Context, userID int64, providers ...string) error {
	if len(providers) == 0 {
		return nil
	}
	args := make([]any, 0, len(providers)+1)
	args = append(args, userID)
	for _, p := range providers {
		args = append(args, p)
	}
	_, err := s.db.ExecContext(ctx,
		"DELETE FROM user_identities WHERE user_id = $1 AND provider IN ("+placeholders(len(providers), 2)+")",
		args...)
	return err
}

// SyncUserPrimaryDepartment 供 SCIM 2.0 等权威 HR/IDaaS 推送同步员工主部门：
// 即使账号已开启 appointments_managed=TRUE（做过正式任职/兼岗管理），也会真正切换主部门任职并同步 users.department，
// 同时保留单独授予的非主岗兼岗任职（is_primary=FALSE）。支持单级部门名（如 "财务部"）或斜杠路径（如 "研发中心 / 平台组"）。
func (s *Store) SyncUserPrimaryDepartment(ctx context.Context, userID int64, rawDept string) error {
	rawParts := strings.Split(rawDept, "/")
	parts := make([]string, 0, len(rawParts))
	for _, p := range rawParts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			parts = append(parts, trimmed)
		}
	}
	if len(parts) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := lockDepartmentTree(ctx, tx); err != nil {
		return err
	}
	var exists bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM users WHERE id = $1 FOR UPDATE)", userID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return ErrNotFound
	}
	deptID, leafName, err := ensureDepartmentPath(ctx, tx, parts)
	if err != nil {
		return err
	}
	if deptID == 0 {
		return nil
	}
	// 移除旧主部门任职（会级联回收旧主部门下的任职角色），保留非主岗兼岗任职；若目标部门已是当前主部门则原样保留其审校/主管标记。
	if _, err := tx.ExecContext(ctx,
		"DELETE FROM department_appointments WHERE user_id = $1 AND is_primary AND department_id <> $2",
		userID, deptID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO department_appointments (user_id, department_id, is_primary, directory_source, directory_active)
		VALUES ($1, $2, TRUE, 'scim', TRUE)
		ON CONFLICT (user_id, department_id) DO UPDATE SET
			is_primary = TRUE,
			directory_source = CASE WHEN department_appointments.directory_source = '' THEN 'scim' ELSE department_appointments.directory_source END,
			directory_active = TRUE`,
		userID, deptID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx,
		"UPDATE users SET department = $1, appointments_managed = TRUE WHERE id = $2",
		leafName, userID); err != nil {
		return err
	}
	return tx.Commit()
}

// ensureDepartmentPath 在已持有 lockDepartmentTree 的事务中解析或创建部门路径，返回叶子部门 ID 与名称。
func ensureDepartmentPath(ctx context.Context, tx *sql.Tx, parts []string) (int64, string, error) {
	if len(parts) == 1 {
		name := parts[0]
		var count int
		var deptID int64
		if err := tx.QueryRowContext(ctx,
			"SELECT count(*), COALESCE(min(id), 0) FROM departments WHERE archived_at IS NULL AND name = $1",
			name).Scan(&count, &deptID); err != nil {
			return 0, "", err
		}
		if count == 1 {
			return deptID, name, nil
		}
		if count > 1 {
			// 存在多个同名部门时优先匹配顶层同名部门，避免误挂到其他分支下
			var topID int64
			err := tx.QueryRowContext(ctx,
				"SELECT id FROM departments WHERE archived_at IS NULL AND parent_id IS NULL AND name = $1 LIMIT 1",
				name).Scan(&topID)
			if err == nil {
				return topID, name, nil
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return 0, "", err
			}
			return deptID, name, nil
		}
		if err := tx.QueryRowContext(ctx,
			"INSERT INTO departments (name) VALUES ($1) RETURNING id",
			name).Scan(&deptID); err != nil {
			return 0, "", err
		}
		return deptID, name, nil
	}
	var parentID int64
	for _, seg := range parts {
		var id int64
		err := tx.QueryRowContext(ctx,
			"SELECT id FROM departments WHERE archived_at IS NULL AND parent_id IS NOT DISTINCT FROM NULLIF($1::bigint, 0) AND name = $2 LIMIT 1",
			parentID, seg).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			err = tx.QueryRowContext(ctx,
				"INSERT INTO departments (parent_id, name) VALUES (NULLIF($1::bigint, 0), $2) RETURNING id",
				parentID, seg).Scan(&id)
		}
		if err != nil {
			return 0, "", err
		}
		parentID = id
	}
	return parentID, parts[len(parts)-1], nil
}

// ---- 转岗权限残留复核与一键收权 ----

type TransferLeftoverAsset struct {
	AssetID             int64  `json:"asset_id"`
	Kind                string `json:"kind"`
	Slug                string `json:"slug"`
	Title               string `json:"title"`
	OwnerDepartmentID   int64  `json:"owner_department_id,omitempty"`
	OwnerDepartmentName string `json:"owner_department_name,omitempty"`
	Reason              string `json:"reason"`
}

type TransferLeftoverCredential struct {
	AssetID int64  `json:"asset_id"`
	Slug    string `json:"slug"`
	Title   string `json:"title"`
	Hint    string `json:"hint,omitempty"`
	Reason  string `json:"reason"`
}

type TransferLeftoverIdentity struct {
	AssetID        int64  `json:"asset_id"`
	Slug           string `json:"slug"`
	Title          string `json:"title"`
	ExternalUserID string `json:"external_user_id"`
	Reason         string `json:"reason"`
}

type TransferLeftoverFeature struct {
	GrantID     int64     `json:"grant_id"`
	Feature     string    `json:"feature"`
	FeatureName string    `json:"feature_name,omitempty"`
	Reason      string    `json:"reason,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
}

type TransferLeftovers struct {
	Assets      []TransferLeftoverAsset      `json:"assets"`
	Credentials []TransferLeftoverCredential `json:"credentials"`
	Identities  []TransferLeftoverIdentity   `json:"identities"`
	Features    []TransferLeftoverFeature    `json:"features,omitempty"`
}

type TransferLeftoverUserSummary struct {
	UserID          int64  `json:"user_id"`
	Username        string `json:"username"`
	DisplayName     string `json:"display_name,omitempty"`
	AssetCount      int    `json:"asset_count"`
	CredentialCount int    `json:"credential_count"`
	IdentityCount   int    `json:"identity_count"`
	FeatureCount    int    `json:"feature_count,omitempty"`
}

// DepartmentPaths 为部门列表计算完整层级路径（如 "产品研发中心 / 平台组"），遇到异常环路自动截断。
func DepartmentPaths(depts []Department) map[int64]string {
	byID := make(map[int64]Department, len(depts))
	for _, d := range depts {
		byID[d.ID] = d
	}
	paths := make(map[int64]string, len(depts))
	for _, d := range depts {
		var parts []string
		seen := map[int64]bool{}
		cur := d
		for cur.ID != 0 && !seen[cur.ID] {
			seen[cur.ID] = true
			parts = append(parts, cur.Name)
			if cur.ParentID == nil {
				break
			}
			next, ok := byID[*cur.ParentID]
			if !ok {
				break
			}
			cur = next
		}
		slices.Reverse(parts)
		paths[d.ID] = strings.Join(parts, " / ")
	}
	return paths
}

// listUserConnectionIdentitiesByUser 返回某位员工在所有企业连接下已登记的外部账号映射。
func (s *Store) listUserConnectionIdentitiesByUser(ctx context.Context, userID int64) ([]ConnectionIdentity, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT asset_id, user_id, external_user_id, external_username, external_dept_id, source, updated_by, updated_at
		FROM user_connection_identities
		WHERE user_id = $1
		ORDER BY asset_id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ConnectionIdentity
	for rows.Next() {
		var item ConnectionIdentity
		var updBy sql.NullInt64
		if err := rows.Scan(
			&item.AssetID, &item.UserID, &item.ExternalUserID, &item.ExternalUsername, &item.ExternalDeptID,
			&item.Source, &updBy, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if updBy.Valid {
			v := updBy.Int64
			item.UpdatedBy = &v
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// ListTransferLeftovers 检测员工在当前有效部门任职之外遗留的跨部门单独放行资产、个人凭据与外部账号映射。
func (s *Store) ListTransferLeftovers(ctx context.Context, userID int64) (*TransferLeftovers, error) {
	u, err := s.GetUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	acc, err := s.UserAccess(ctx, userID)
	if err != nil {
		return nil, err
	}
	depts, err := s.OrganizationDepartments(ctx)
	if err != nil {
		return nil, err
	}
	deptName := DepartmentPaths(depts)
	assets, err := s.ListAssets(ctx)
	if err != nil {
		return nil, err
	}
	assetByID := make(map[int64]*Asset, len(assets))
	flaggedAssets := map[int64]bool{}
	out := &TransferLeftovers{
		Assets:      []TransferLeftoverAsset{},
		Credentials: []TransferLeftoverCredential{},
		Identities:  []TransferLeftoverIdentity{},
	}
	for _, a := range assets {
		assetByID[a.ID] = a
		if a.Status != AssetActive {
			continue
		}
		// 场景 1：带部门规则（DepartmentRules）或归属部门的资产里，员工被单独写进了 scope.Users，但当前部门任职已不再命中规则
		if len(a.Scope.DepartmentRules) > 0 && slices.Contains(a.Scope.Users, userID) {
			noUserGrant := a.Scope
			noUserGrant.Users = nil
			if !noUserGrant.AllowsAccess(userID, u.Department, acc) {
				flaggedAssets[a.ID] = true
				out.Assets = append(out.Assets, TransferLeftoverAsset{
					AssetID:             a.ID,
					Kind:                a.Kind,
					Slug:                a.Slug,
					Title:               a.Title,
					OwnerDepartmentID:   a.OwnerDepartmentID,
					OwnerDepartmentName: deptName[a.OwnerDepartmentID],
					Reason:              "单独放行（scope.users）超出当前部门任职范围",
				})
			}
		} else if len(a.Scope.Departments) > 0 && slices.Contains(a.Scope.Users, userID) {
			noUserGrant := a.Scope
			noUserGrant.Users = nil
			if !noUserGrant.Allows(userID, u.Department, acc.RoleIDs) {
				flaggedAssets[a.ID] = true
				out.Assets = append(out.Assets, TransferLeftoverAsset{
					AssetID:             a.ID,
					Kind:                a.Kind,
					Slug:                a.Slug,
					Title:               a.Title,
					OwnerDepartmentID:   a.OwnerDepartmentID,
					OwnerDepartmentName: deptName[a.OwnerDepartmentID],
					Reason:              "单独放行（scope.users）超出当前部门归属",
				})
			}
		}
	}
	// 场景 2：员工仍持有某些连接的个人凭据（user_secret / oauth），但按当前部门任职已不再有该连接可用范围（含仅靠遗留 scope.users 放行的连接）
	creds, err := s.UserCredentialInfos(ctx, userID)
	if err != nil {
		return nil, err
	}
	for assetID, info := range creds {
		a := assetByID[assetID]
		if a == nil {
			continue
		}
		if a.Status != AssetActive || flaggedAssets[a.ID] || !a.Scope.AllowsAccess(userID, u.Department, acc) {
			out.Credentials = append(out.Credentials, TransferLeftoverCredential{
				AssetID: a.ID,
				Slug:    a.Slug,
				Title:   a.Title,
				Hint:    info.Hint,
				Reason:  "员工当前已不在该连接的可用范围内，仍留存个人托管凭据",
			})
		}
	}
	// 场景 3：员工仍保留某些连接的外部系统账号映射（user_connection_identities），但当前已不再有该连接可用范围
	idents, err := s.listUserConnectionIdentitiesByUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	for _, id := range idents {
		a := assetByID[id.AssetID]
		if a == nil {
			continue
		}
		if a.Status != AssetActive || flaggedAssets[a.ID] || !a.Scope.AllowsAccess(userID, u.Department, acc) {
			out.Identities = append(out.Identities, TransferLeftoverIdentity{
				AssetID:        a.ID,
				Slug:           a.Slug,
				Title:          a.Title,
				ExternalUserID: id.ExternalUserID,
				Reason:         "员工当前已不在该连接的可用范围内，仍留存外部账号映射",
			})
		}
	}
	if feats, err := s.TransferLeftoverUnboundFeatures(ctx, userID); err == nil && len(feats) > 0 {
		out.Features = feats
	}
	return out, nil
}

// TransferLeftoverSummary 汇总所有存在转岗权限/凭据/外部账号残留的在职员工，供管理员日常巡检（/api/admin/attention）主动提醒。
func (s *Store) TransferLeftoverSummary(ctx context.Context) ([]TransferLeftoverUserSummary, error) {
	assets, err := s.ListAssets(ctx)
	if err != nil {
		return nil, err
	}
	candidates := map[int64]bool{}
	for _, a := range assets {
		if a.Status == AssetActive && (len(a.Scope.DepartmentRules) > 0 || len(a.Scope.Departments) > 0) {
			for _, uid := range a.Scope.Users {
				candidates[uid] = true
			}
		}
	}
	for _, q := range []string{
		"SELECT DISTINCT user_id FROM user_credentials",
		"SELECT DISTINCT user_id FROM user_connection_identities",
	} {
		rows, err := s.db.QueryContext(ctx, q)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var uid int64
			if err := rows.Scan(&uid); err == nil {
				candidates[uid] = true
			}
		}
		rows.Close()
	}
	if len(candidates) == 0 {
		return nil, nil
	}
	users, err := s.ListUsers(ctx)
	if err != nil {
		return nil, err
	}
	var out []TransferLeftoverUserSummary
	for _, u := range users {
		if !candidates[u.ID] || u.Disabled || u.AccountType != AccountHuman {
			continue
		}
		lo, err := s.ListTransferLeftovers(ctx, u.ID)
		if err != nil {
			continue
		}
		if len(lo.Assets)+len(lo.Credentials)+len(lo.Identities)+len(lo.Features) == 0 {
			continue
		}
		out = append(out, TransferLeftoverUserSummary{
			UserID:          u.ID,
			Username:        u.Username,
			DisplayName:     u.DisplayName,
			AssetCount:      len(lo.Assets),
			CredentialCount: len(lo.Credentials),
			IdentityCount:   len(lo.Identities),
			FeatureCount:    len(lo.Features),
		})
	}
	return out, nil
}

// RevokeTransferLeftovers 原子移除员工在指定资产 scope.Users 中的个人放行，并清除指定连接的个人托管凭据与外部账号映射。
func (s *Store) RevokeTransferLeftovers(ctx context.Context, userID int64, assetIDs, credentialAssetIDs, identityAssetIDs []int64) (revokedAssets, revokedCreds, revokedIdents int, err error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, 0, err
	}
	defer tx.Rollback()
	for _, aid := range assetIDs {
		var rawScope string
		if err := tx.QueryRowContext(ctx, "SELECT scope FROM assets WHERE id = $1 FOR UPDATE", aid).Scan(&rawScope); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			return 0, 0, 0, err
		}
		var sc Scope
		_ = json.Unmarshal([]byte(rawScope), &sc)
		if !slices.Contains(sc.Users, userID) {
			continue
		}
		sc.Users = slices.DeleteFunc(sc.Users, func(x int64) bool { return x == userID })
		if sc.Users == nil {
			sc.Users = []int64{}
		}
		b, err := json.Marshal(sc)
		if err != nil {
			return 0, 0, 0, err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE assets SET scope = $1, updated_at = $2 WHERE id = $3", string(b), now(), aid); err != nil {
			return 0, 0, 0, err
		}
		revokedAssets++
	}
	for _, cid := range credentialAssetIDs {
		res, err := tx.ExecContext(ctx, "DELETE FROM user_credentials WHERE user_id = $1 AND asset_id = $2", userID, cid)
		if err != nil {
			return 0, 0, 0, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			revokedCreds++
		}
	}
	for _, iid := range identityAssetIDs {
		res, err := tx.ExecContext(ctx, "DELETE FROM user_connection_identities WHERE user_id = $1 AND asset_id = $2", userID, iid)
		if err != nil {
			return 0, 0, 0, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			revokedIdents++
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, 0, err
	}
	return revokedAssets, revokedCreds, revokedIdents, nil
}
