package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

const (
	IMPlatformFeishu   = "feishu"
	IMPlatformDingTalk = "dingtalk"
	IMPlatformWeCom    = "wecom"

	IMModeLongConn = "longconn"
	IMModeWebhook  = "webhook"

	IMStatusConnected    = "connected"
	IMStatusConnecting   = "connecting"
	IMStatusDisconnected = "disconnected"
	IMStatusError        = "error"
	IMStatusStandby      = "standby"

	IMActionPending    = "pending"
	IMActionProcessing = "processing"
	IMActionExecuted   = "executed"
	IMActionRejected   = "rejected"
	IMActionFailed     = "failed"
)

type IMChannel struct {
	ID              int64           `json:"id"`
	Platform        string          `json:"platform"`
	Name            string          `json:"name"`
	Enabled         bool            `json:"enabled"`
	Mode            string          `json:"mode"`
	CredentialsEnc  []byte          `json:"-"`
	SecretHint      string          `json:"secret_hint"`
	ConfigJSON      json.RawMessage `json:"config"`
	Status          string          `json:"status"`
	LastConnectedAt *time.Time      `json:"last_connected_at,omitempty"`
	LastError       string          `json:"last_error,omitempty"`
	CreatedBy       *int64          `json:"created_by,omitempty"`
	CreatedAt       time.Time       `json:"created_at"`
	UpdatedAt       time.Time       `json:"updated_at"`
}

type IMUserBinding struct {
	ID             int64     `json:"id"`
	Platform       string    `json:"platform"`
	ChannelID      *int64    `json:"channel_id,omitempty"`
	ExternalUserID string    `json:"external_user_id"`
	ExternalName   string    `json:"external_name"`
	UserID         int64     `json:"user_id"`
	Username       string    `json:"username,omitempty"`
	DisplayName    string    `json:"display_name,omitempty"`
	Department     string    `json:"department,omitempty"`
	Source         string    `json:"source"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

type IMBindCode struct {
	ID             int64      `json:"id"`
	CodeHash       string     `json:"-"`
	Platform       string     `json:"platform"`
	ChannelID      int64      `json:"channel_id"`
	ExternalUserID string     `json:"external_user_id"`
	ExternalName   string     `json:"external_name"`
	ChatID         string     `json:"chat_id"`
	ExpiresAt      time.Time  `json:"expires_at"`
	UsedAt         *time.Time `json:"used_at,omitempty"`
	UsedBy         *int64     `json:"used_by,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
}

type IMSession struct {
	ID            int64     `json:"id"`
	ChannelID     int64     `json:"channel_id"`
	ChatID        string    `json:"chat_id"`
	ChatType      string    `json:"chat_type"`
	UserID        int64     `json:"user_id"`
	ActiveAppSlug string    `json:"active_app_slug"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

type IMMessage struct {
	ID            int64               `json:"id"`
	SessionID     int64               `json:"session_id"`
	Role          string              `json:"role"`
	Content       string              `json:"content"`
	ToolCalls     []AdminChatToolCall `json:"tool_calls,omitempty"`
	ToolCallID    string              `json:"tool_call_id,omitempty"`
	ToolName      string              `json:"tool_name,omitempty"`
	IsError       bool                `json:"is_error,omitempty"`
	ExternalMsgID string              `json:"external_msg_id,omitempty"`
	CreatedAt     time.Time           `json:"created_at"`
}

type IMPendingAction struct {
	ID         string          `json:"id"`
	ShortCode  string          `json:"short_code"`
	ActionHash string          `json:"-"`
	ChannelID  int64           `json:"channel_id"`
	SessionID  int64           `json:"session_id"`
	ChatID     string          `json:"chat_id"`
	UserID     int64           `json:"user_id"`
	AssetID    int64           `json:"asset_id"`
	AssetSlug  string          `json:"asset_slug"`
	AssetTitle string          `json:"asset_title"`
	ToolName   string          `json:"tool_name"`
	ToolDesc   string          `json:"tool_desc"`
	ArgsJSON   json.RawMessage `json:"args"`
	ArgsHash   string          `json:"-"`
	Preview    string          `json:"preview"`
	MessageID  string          `json:"message_id"`
	Status     string          `json:"status"`
	ResultText string          `json:"result_text"`
	CreatedAt  time.Time       `json:"created_at"`
	ExpiresAt  time.Time       `json:"expires_at"`
	DecidedAt  *time.Time      `json:"decided_at,omitempty"`
}

// ---- IM 渠道 CRUD ----

func scanIMChannel(row interface{ Scan(...any) error }) (*IMChannel, error) {
	var c IMChannel
	var cfg []byte
	var lastConn sql.NullTime
	var createdBy sql.NullInt64
	if err := row.Scan(
		&c.ID, &c.Platform, &c.Name, &c.Enabled, &c.Mode,
		&c.CredentialsEnc, &c.SecretHint, &cfg,
		&c.Status, &lastConn, &c.LastError, &createdBy,
		&c.CreatedAt, &c.UpdatedAt,
	); err != nil {
		return nil, err
	}
	if len(cfg) == 0 {
		c.ConfigJSON = json.RawMessage(`{}`)
	} else {
		c.ConfigJSON = json.RawMessage(cfg)
	}
	if lastConn.Valid {
		t := lastConn.Time
		c.LastConnectedAt = &t
	}
	if createdBy.Valid {
		v := createdBy.Int64
		c.CreatedBy = &v
	}
	return &c, nil
}

func (s *Store) ListIMChannels(ctx context.Context) ([]*IMChannel, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, platform, name, enabled, mode, credentials_enc, secret_hint, config_json,
		       status, last_connected_at, last_error, created_by, created_at, updated_at
		FROM im_channels
		ORDER BY id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*IMChannel{}
	for rows.Next() {
		c, err := scanIMChannel(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) GetIMChannel(ctx context.Context, id int64) (*IMChannel, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, platform, name, enabled, mode, credentials_enc, secret_hint, config_json,
		       status, last_connected_at, last_error, created_by, created_at, updated_at
		FROM im_channels
		WHERE id = $1
	`, id)
	c, err := scanIMChannel(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return c, err
}

func (s *Store) CreateIMChannel(ctx context.Context, c *IMChannel) (*IMChannel, error) {
	cfg := c.ConfigJSON
	if len(cfg) == 0 {
		cfg = json.RawMessage(`{}`)
	}
	mode := strings.TrimSpace(c.Mode)
	if mode == "" {
		mode = IMModeLongConn
	}
	var createdBy sql.NullInt64
	if c.CreatedBy != nil && *c.CreatedBy > 0 {
		createdBy = sql.NullInt64{Int64: *c.CreatedBy, Valid: true}
	}
	row := s.db.QueryRowContext(ctx, `
		INSERT INTO im_channels (platform, name, enabled, mode, credentials_enc, secret_hint, config_json, status, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
		RETURNING id, platform, name, enabled, mode, credentials_enc, secret_hint, config_json,
		          status, last_connected_at, last_error, created_by, created_at, updated_at
	`, c.Platform, c.Name, c.Enabled, mode, c.CredentialsEnc, c.SecretHint, string(cfg), IMStatusDisconnected, createdBy)
	return scanIMChannel(row)
}

func (s *Store) UpdateIMChannel(ctx context.Context, c *IMChannel) (*IMChannel, error) {
	cfg := c.ConfigJSON
	if len(cfg) == 0 {
		cfg = json.RawMessage(`{}`)
	}
	mode := strings.TrimSpace(c.Mode)
	if mode == "" {
		mode = IMModeLongConn
	}
	row := s.db.QueryRowContext(ctx, `
		UPDATE im_channels
		SET name = $2, enabled = $3, mode = $4, credentials_enc = $5, secret_hint = $6,
		    config_json = $7::jsonb, updated_at = now()
		WHERE id = $1
		RETURNING id, platform, name, enabled, mode, credentials_enc, secret_hint, config_json,
		          status, last_connected_at, last_error, created_by, created_at, updated_at
	`, c.ID, c.Name, c.Enabled, mode, c.CredentialsEnc, c.SecretHint, string(cfg))
	out, err := scanIMChannel(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return out, err
}

func (s *Store) UpdateIMChannelStatus(ctx context.Context, id int64, status, lastErr string, connectedAt *time.Time) error {
	var ts sql.NullTime
	if connectedAt != nil {
		ts = sql.NullTime{Time: connectedAt.UTC(), Valid: true}
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE im_channels
		SET status = $2,
		    last_error = $3,
		    last_connected_at = COALESCE($4, last_connected_at),
		    updated_at = now()
		WHERE id = $1
	`, id, status, lastErr, ts)
	return err
}

func (s *Store) DeleteIMChannel(ctx context.Context, id int64) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM im_channels WHERE id = $1`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// ---- IM 身份绑定与自绑定码 ----

func (s *Store) LookupIMBinding(ctx context.Context, platform, externalUserID string) (*IMUserBinding, error) {
	var b IMUserBinding
	var chID sql.NullInt64
	err := s.db.QueryRowContext(ctx, `
		SELECT b.id, b.platform, b.channel_id, b.external_user_id, b.external_name,
		       b.user_id, u.username, u.display_name, u.department, b.source, b.created_at, b.updated_at
		FROM im_user_bindings b
		JOIN users u ON u.id = b.user_id
		WHERE b.platform = $1 AND b.external_user_id = $2
	`, platform, externalUserID).Scan(
		&b.ID, &b.Platform, &chID, &b.ExternalUserID, &b.ExternalName,
		&b.UserID, &b.Username, &b.DisplayName, &b.Department, &b.Source, &b.CreatedAt, &b.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) && platform == IMPlatformWeCom {
		// 企业微信同一企业内 userid 不区分大小写；若通讯录导入与回调大小写不同，仅在唯一命中时自动回退匹配。
		rows, qerr := s.db.QueryContext(ctx, `
			SELECT b.id, b.platform, b.channel_id, b.external_user_id, b.external_name,
			       b.user_id, u.username, u.display_name, u.department, b.source, b.created_at, b.updated_at
			FROM im_user_bindings b
			JOIN users u ON u.id = b.user_id
			WHERE b.platform = $1 AND LOWER(b.external_user_id) = LOWER($2)
			ORDER BY b.id ASC
			LIMIT 2
		`, platform, externalUserID)
		if qerr != nil {
			return nil, qerr
		}
		defer rows.Close()
		var matches []IMUserBinding
		for rows.Next() {
			var item IMUserBinding
			var cid sql.NullInt64
			if serr := rows.Scan(
				&item.ID, &item.Platform, &cid, &item.ExternalUserID, &item.ExternalName,
				&item.UserID, &item.Username, &item.DisplayName, &item.Department, &item.Source, &item.CreatedAt, &item.UpdatedAt,
			); serr != nil {
				return nil, serr
			}
			if cid.Valid {
				v := cid.Int64
				item.ChannelID = &v
			}
			matches = append(matches, item)
		}
		if rerr := rows.Err(); rerr != nil {
			return nil, rerr
		}
		if len(matches) == 1 {
			return &matches[0], nil
		}
		return nil, ErrNotFound
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if chID.Valid {
		v := chID.Int64
		b.ChannelID = &v
	}
	return &b, nil
}

func (s *Store) ListIMBindings(ctx context.Context, platform string) ([]IMUserBinding, error) {
	query := `
		SELECT b.id, b.platform, b.channel_id, b.external_user_id, b.external_name,
		       b.user_id, u.username, u.display_name, u.department, b.source, b.created_at, b.updated_at
		FROM im_user_bindings b
		JOIN users u ON u.id = b.user_id
	`
	var args []any
	if strings.TrimSpace(platform) != "" {
		query += ` WHERE b.platform = $1`
		args = append(args, platform)
	}
	query += ` ORDER BY b.updated_at DESC, b.id DESC`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []IMUserBinding{}
	for rows.Next() {
		var b IMUserBinding
		var chID sql.NullInt64
		if err := rows.Scan(
			&b.ID, &b.Platform, &chID, &b.ExternalUserID, &b.ExternalName,
			&b.UserID, &b.Username, &b.DisplayName, &b.Department, &b.Source, &b.CreatedAt, &b.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if chID.Valid {
			v := chID.Int64
			b.ChannelID = &v
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Store) UpsertIMBinding(ctx context.Context, platform string, channelID *int64, externalUserID, externalName string, userID int64, source string) (*IMUserBinding, error) {
	var chID sql.NullInt64
	if channelID != nil && *channelID > 0 {
		chID = sql.NullInt64{Int64: *channelID, Valid: true}
	}
	if source == "" {
		source = "admin"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO im_user_bindings (platform, channel_id, external_user_id, external_name, user_id, source)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (platform, external_user_id)
		DO UPDATE SET
			channel_id = COALESCE(EXCLUDED.channel_id, im_user_bindings.channel_id),
			external_name = CASE WHEN EXCLUDED.external_name <> '' THEN EXCLUDED.external_name ELSE im_user_bindings.external_name END,
			user_id = EXCLUDED.user_id,
			source = EXCLUDED.source,
			updated_at = now()
	`, platform, chID, externalUserID, externalName, userID, source)
	if err != nil {
		return nil, err
	}
	return s.LookupIMBinding(ctx, platform, externalUserID)
}

func (s *Store) DeleteIMBinding(ctx context.Context, id int64) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM im_user_bindings WHERE id = $1`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) CreateIMBindCode(ctx context.Context, codeHash, platform string, channelID int64, externalUserID, externalName, chatID string, ttl time.Duration) (*IMBindCode, error) {
	exp := time.Now().UTC().Add(ttl)
	var out IMBindCode
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO im_bind_codes (code_hash, platform, channel_id, external_user_id, external_name, chat_id, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		RETURNING id, code_hash, platform, channel_id, external_user_id, external_name, chat_id, expires_at, created_at
	`, codeHash, platform, channelID, externalUserID, externalName, chatID, exp).Scan(
		&out.ID, &out.CodeHash, &out.Platform, &out.ChannelID, &out.ExternalUserID, &out.ExternalName, &out.ChatID, &out.ExpiresAt, &out.CreatedAt,
	)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *Store) GetIMBindCode(ctx context.Context, codeHash string) (*IMBindCode, error) {
	var out IMBindCode
	var usedAt sql.NullTime
	var usedBy sql.NullInt64
	err := s.db.QueryRowContext(ctx, `
		SELECT id, code_hash, platform, channel_id, external_user_id, external_name, chat_id,
		       expires_at, used_at, used_by, created_at
		FROM im_bind_codes
		WHERE code_hash = $1
	`, codeHash).Scan(
		&out.ID, &out.CodeHash, &out.Platform, &out.ChannelID, &out.ExternalUserID, &out.ExternalName,
		&out.ChatID, &out.ExpiresAt, &usedAt, &usedBy, &out.CreatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if usedAt.Valid {
		t := usedAt.Time
		out.UsedAt = &t
	}
	if usedBy.Valid {
		v := usedBy.Int64
		out.UsedBy = &v
	}
	return &out, nil
}

// ConsumeIMBindCode 原子消费绑定码并写入 im_user_bindings。
func (s *Store) ConsumeIMBindCode(ctx context.Context, codeHash string, userID int64) (*IMBindCode, *IMUserBinding, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback()

	var bc IMBindCode
	err = tx.QueryRowContext(ctx, `
		UPDATE im_bind_codes
		SET used_at = now(), used_by = $2
		WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
		RETURNING id, code_hash, platform, channel_id, external_user_id, external_name, chat_id, expires_at, used_at, used_by, created_at
	`, codeHash, userID).Scan(
		&bc.ID, &bc.CodeHash, &bc.Platform, &bc.ChannelID, &bc.ExternalUserID, &bc.ExternalName,
		&bc.ChatID, &bc.ExpiresAt, &bc.UsedAt, &bc.UsedBy, &bc.CreatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, ErrNotFound
	}
	if err != nil {
		return nil, nil, err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO im_user_bindings (platform, channel_id, external_user_id, external_name, user_id, source)
		VALUES ($1, $2, $3, $4, $5, 'bind_code')
		ON CONFLICT (platform, external_user_id)
		DO UPDATE SET
			channel_id = EXCLUDED.channel_id,
			external_name = CASE WHEN EXCLUDED.external_name <> '' THEN EXCLUDED.external_name ELSE im_user_bindings.external_name END,
			user_id = EXCLUDED.user_id,
			source = 'bind_code',
			updated_at = now()
	`, bc.Platform, bc.ChannelID, bc.ExternalUserID, bc.ExternalName, userID)
	if err != nil {
		return nil, nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, nil, err
	}
	b, err := s.LookupIMBinding(ctx, bc.Platform, bc.ExternalUserID)
	if err != nil {
		return &bc, nil, err
	}
	return &bc, b, nil
}

// ---- IM 会话与历史消息 ----

func (s *Store) GetOrCreateIMSession(ctx context.Context, channelID int64, chatID, chatType string, userID int64, defaultAppSlug string) (*IMSession, error) {
	if chatType == "" {
		chatType = "single"
	}
	var sess IMSession
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO im_sessions (channel_id, chat_id, chat_type, user_id, active_app_slug)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (channel_id, chat_id, user_id)
		DO UPDATE SET updated_at = now()
		RETURNING id, channel_id, chat_id, chat_type, user_id, active_app_slug, created_at, updated_at
	`, channelID, chatID, chatType, userID, defaultAppSlug).Scan(
		&sess.ID, &sess.ChannelID, &sess.ChatID, &sess.ChatType, &sess.UserID, &sess.ActiveAppSlug, &sess.CreatedAt, &sess.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	return &sess, nil
}

func (s *Store) SetIMSessionApp(ctx context.Context, sessionID int64, appSlug string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE im_sessions SET active_app_slug = $2, updated_at = now() WHERE id = $1
	`, sessionID, appSlug)
	return err
}

func (s *Store) ClearIMSessionMessages(ctx context.Context, sessionID int64) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM im_messages WHERE session_id = $1`, sessionID)
	return err
}

func (s *Store) AppendIMMessage(ctx context.Context, m *IMMessage) error {
	var tcArg any
	if len(m.ToolCalls) > 0 {
		raw, err := json.Marshal(m.ToolCalls)
		if err != nil {
			return err
		}
		tcArg = string(raw)
	}
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO im_messages (session_id, role, content, tool_calls, tool_call_id, tool_name, is_error, external_msg_id)
		VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
		RETURNING id, created_at
	`, m.SessionID, m.Role, m.Content, tcArg, m.ToolCallID, m.ToolName, m.IsError, m.ExternalMsgID).Scan(&m.ID, &m.CreatedAt)
	if err != nil {
		return err
	}
	_, _ = s.db.ExecContext(ctx, `UPDATE im_sessions SET updated_at = now() WHERE id = $1`, m.SessionID)
	return nil
}

func (s *Store) ListIMMessages(ctx context.Context, sessionID int64, limit int) ([]IMMessage, error) {
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, session_id, role, content, tool_calls, tool_call_id, tool_name, is_error, external_msg_id, created_at
		FROM (
			SELECT id, session_id, role, content, tool_calls, tool_call_id, tool_name, is_error, external_msg_id, created_at
			FROM im_messages
			WHERE session_id = $1
			ORDER BY id DESC
			LIMIT $2
		) sub
		ORDER BY id ASC
	`, sessionID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []IMMessage{}
	for rows.Next() {
		var m IMMessage
		var tcRaw []byte
		if err := rows.Scan(
			&m.ID, &m.SessionID, &m.Role, &m.Content, &tcRaw,
			&m.ToolCallID, &m.ToolName, &m.IsError, &m.ExternalMsgID, &m.CreatedAt,
		); err != nil {
			return nil, err
		}
		if len(tcRaw) > 0 {
			_ = json.Unmarshal(tcRaw, &m.ToolCalls)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ---- IM 写操作二次确认单 ----

func (s *Store) CreateIMPendingAction(ctx context.Context, a *IMPendingAction) error {
	argsRaw := a.ArgsJSON
	if len(argsRaw) == 0 {
		argsRaw = json.RawMessage(`{}`)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO im_pending_actions (
			id, short_code, action_hash, channel_id, session_id, chat_id, user_id,
			asset_id, asset_slug, asset_title, tool_name, tool_desc,
			args_json, args_hash, preview, message_id, status, expires_at
		) VALUES (
			$1, $2, $3, $4, $5, $6, $7,
			$8, $9, $10, $11, $12,
			$13::jsonb, $14, $15, $16, 'pending', $17
		)
	`, a.ID, a.ShortCode, a.ActionHash, a.ChannelID, a.SessionID, a.ChatID, a.UserID,
		a.AssetID, a.AssetSlug, a.AssetTitle, a.ToolName, a.ToolDesc,
		string(argsRaw), a.ArgsHash, a.Preview, a.MessageID, a.ExpiresAt)
	return err
}

func (s *Store) SetIMPendingActionMessageID(ctx context.Context, id, messageID string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE im_pending_actions SET message_id = $2 WHERE id = $1`, id, messageID)
	return err
}

func scanIMPendingAction(row interface{ Scan(...any) error }) (*IMPendingAction, error) {
	var a IMPendingAction
	var argsRaw []byte
	var decided sql.NullTime
	err := row.Scan(
		&a.ID, &a.ShortCode, &a.ActionHash, &a.ChannelID, &a.SessionID, &a.ChatID, &a.UserID,
		&a.AssetID, &a.AssetSlug, &a.AssetTitle, &a.ToolName, &a.ToolDesc,
		&argsRaw, &a.ArgsHash, &a.Preview, &a.MessageID, &a.Status, &a.ResultText,
		&a.CreatedAt, &a.ExpiresAt, &decided,
	)
	if err != nil {
		return nil, err
	}
	a.ArgsJSON = json.RawMessage(argsRaw)
	if decided.Valid {
		t := decided.Time
		a.DecidedAt = &t
	}
	return &a, nil
}

// ClaimIMPendingActionByHash 卡片按钮回调触发：按 action_hash 和 userID 原子抢占。
func (s *Store) ClaimIMPendingActionByHash(ctx context.Context, userID int64, actionHash string) (*IMPendingAction, error) {
	row := s.db.QueryRowContext(ctx, `
		UPDATE im_pending_actions
		SET status = 'processing', decided_at = now()
		WHERE action_hash = $1 AND user_id = $2 AND status = 'pending' AND expires_at > now()
		RETURNING id, short_code, action_hash, channel_id, session_id, chat_id, user_id,
		          asset_id, asset_slug, asset_title, tool_name, tool_desc,
		          args_json, args_hash, preview, message_id, status, result_text,
		          created_at, expires_at, decided_at
	`, actionHash, userID)
	a, err := scanIMPendingAction(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return a, err
}

// ClaimIMPendingActionByCode 聊天文本短码触发：按 session + user + short_code 原子抢占。
func (s *Store) ClaimIMPendingActionByCode(ctx context.Context, userID, sessionID int64, shortCode string) (*IMPendingAction, error) {
	row := s.db.QueryRowContext(ctx, `
		UPDATE im_pending_actions
		SET status = 'processing', decided_at = now()
		WHERE user_id = $1 AND session_id = $2 AND UPPER(short_code) = UPPER($3)
		  AND status = 'pending' AND expires_at > now()
		RETURNING id, short_code, action_hash, channel_id, session_id, chat_id, user_id,
		          asset_id, asset_slug, asset_title, tool_name, tool_desc,
		          args_json, args_hash, preview, message_id, status, result_text,
		          created_at, expires_at, decided_at
	`, userID, sessionID, strings.TrimSpace(shortCode))
	a, err := scanIMPendingAction(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return a, err
}

func (s *Store) RejectIMPendingActionByHash(ctx context.Context, userID int64, actionHash, reason string) (*IMPendingAction, error) {
	row := s.db.QueryRowContext(ctx, `
		UPDATE im_pending_actions
		SET status = 'rejected', result_text = $3, decided_at = now()
		WHERE action_hash = $1 AND user_id = $2 AND status = 'pending' AND expires_at > now()
		RETURNING id, short_code, action_hash, channel_id, session_id, chat_id, user_id,
		          asset_id, asset_slug, asset_title, tool_name, tool_desc,
		          args_json, args_hash, preview, message_id, status, result_text,
		          created_at, expires_at, decided_at
	`, actionHash, userID, reason)
	a, err := scanIMPendingAction(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return a, err
}

func (s *Store) RejectIMPendingActionByCode(ctx context.Context, userID, sessionID int64, shortCode, reason string) (*IMPendingAction, error) {
	row := s.db.QueryRowContext(ctx, `
		UPDATE im_pending_actions
		SET status = 'rejected', result_text = $4, decided_at = now()
		WHERE user_id = $1 AND session_id = $2 AND UPPER(short_code) = UPPER($3)
		  AND status = 'pending' AND expires_at > now()
		RETURNING id, short_code, action_hash, channel_id, session_id, chat_id, user_id,
		          asset_id, asset_slug, asset_title, tool_name, tool_desc,
		          args_json, args_hash, preview, message_id, status, result_text,
		          created_at, expires_at, decided_at
	`, userID, sessionID, strings.TrimSpace(shortCode), reason)
	a, err := scanIMPendingAction(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return a, err
}

func (s *Store) FinishIMPendingAction(ctx context.Context, id, status, resultText string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE im_pending_actions
		SET status = $2, result_text = $3, decided_at = COALESCE(decided_at, now())
		WHERE id = $1
	`, id, status, resultText)
	return err
}

// AcquireIMAdvisoryLock 为单连接通道（如企业微信智能机器人）提供多副本独占锁。
// 返回 release 函数；若锁已被其他副本占用，ok 为 false。
func (s *Store) AcquireIMAdvisoryLock(ctx context.Context, key int64) (ok bool, release func(), err error) {
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return false, nil, err
	}
	var locked bool
	if err := conn.QueryRowContext(ctx, `SELECT pg_try_advisory_lock($1)`, key).Scan(&locked); err != nil {
		_ = conn.Close()
		return false, nil, err
	}
	if !locked {
		_ = conn.Close()
		return false, nil, nil
	}
	return true, func() {
		unlockCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, _ = conn.ExecContext(unlockCtx, `SELECT pg_advisory_unlock($1)`, key)
		_ = conn.Close()
	}, nil
}
