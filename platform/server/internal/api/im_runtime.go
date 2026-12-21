package api

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/feishu"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/im"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	imBindCodeTTL        = 15 * time.Minute
	imWriteConfirmTTL    = 10 * time.Minute
	imAgentMaxRounds     = 6
	imHistoryLimit       = 24
	imMaxInputChars      = 8000
	auditIMChat          = "im.chat"
	auditIMWriteConfirm  = "im.write_confirm"
	auditIMBind          = "im.bind"
	auditIMChannelChange = "im.channel"
)

// imResolvedTool 记录单次 IM 对话暴露给模型的受控企业连接工具。
type imResolvedTool struct {
	OpenAIName string
	Asset      *store.Asset
	Tool       *store.ConnectionTool
}

func (s *Server) handleIMIncomingMessage(ctx context.Context, channelID int64, drv im.Driver, msg im.IncomingMessage) {
	ch, err := s.store.GetIMChannel(ctx, channelID)
	if err != nil || !ch.Enabled {
		return
	}
	_, cfg, err := s.decodeIMChannel(ch)
	if err != nil {
		return
	}
	if msg.ChatType == "group" && !cfg.GroupAllowed() {
		_, _ = drv.SendText(ctx, msg, "当前 IM 渠道仅开放单聊使用，请直接私聊机器人提问。")
		return
	}

	user, access, err := s.resolveIMUser(ctx, ch, msg)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			s.sendIMBindPrompt(ctx, ch, cfg, drv, msg)
			return
		}
		_, _ = drv.SendText(ctx, msg, err.Error())
		return
	}

	if !access.Has(rbac.PortalView) || !access.Has(rbac.LLMUse) {
		_, _ = drv.SendText(ctx, msg, "你的内功台账号暂未开通工作台或大模型调用权限，请联系企业管理员。")
		return
	}

	text := strings.TrimSpace(msg.Text)
	if len([]rune(text)) > imMaxInputChars {
		text = string([]rune(text)[:imMaxInputChars])
	}

	sess, err := s.store.GetOrCreateIMSession(ctx, ch.ID, msg.ChatID, msg.ChatType, user.ID, strings.TrimSpace(cfg.DefaultAppSlug))
	if err != nil {
		s.log.Warn("获取 IM 会话失败", "channel_id", ch.ID, "user_id", user.ID, "err", err)
		_, _ = drv.SendText(ctx, msg, "会话暂时不可用，请稍后再试。")
		return
	}
	// 如果渠道强绑定了固定微应用，则优先锁定该微应用
	if fixed := strings.TrimSpace(cfg.DefaultAppSlug); fixed != "" && sess.ActiveAppSlug != fixed {
		_ = s.store.SetIMSessionApp(ctx, sess.ID, fixed)
		sess.ActiveAppSlug = fixed
	}

	v := viewer{user: user, access: access}
	base, _ := s.connectBase(ctx, nil)

	// 1. 优先拦截写操作短码确认/取消（支持所有平台零配置闭环）
	if decision, code, matched := parseIMConfirmCommand(text); matched {
		s.handleIMTextConfirmDecision(ctx, ch, drv, msg, sess, v, base, decision, code)
		return
	}

	// 2. 拦截内置斜杠指令（/help、/clear、/apps、/<app-slug>）
	if handled := s.handleIMSlashCommand(ctx, ch, cfg, drv, msg, sess, v, text); handled {
		return
	}

	// 3. 额度、有效期与模型权限校验
	p := imPrincipal(user, access, ch.Platform)
	quota := p.quota()
	if quota.QuotaExpiresAt != nil && !quota.QuotaExpiresAt.After(time.Now()) {
		_, _ = drv.SendText(ctx, msg, "你的大模型额度已过期，请联系企业管理员续期。")
		return
	}
	if quota.MonthlyTokenLimit != nil {
		used, err := s.store.MonthTokensByUser(ctx, user.ID)
		if err != nil {
			_, _ = drv.SendText(ctx, msg, "暂时无法核对你的月度额度，请稍后再试。")
			return
		}
		if used >= *quota.MonthlyTokenLimit {
			if *quota.MonthlyTokenLimit == 0 {
				_, _ = drv.SendText(ctx, msg, "管理员还没有为你分配大模型额度，请联系企业管理员。")
			} else {
				_, _ = drv.SendText(ctx, msg, "本月大模型 Token 额度已用完，请联系企业管理员。")
			}
			return
		}
	}

	modelName, err := s.pickIMModel(ctx, p, quota, cfg.DefaultModel)
	if err != nil {
		_, _ = drv.SendText(ctx, msg, err.Error())
		return
	}

	cat, err := s.userCatalog(ctx, v)
	if err != nil {
		s.log.Warn("加载 IM 员工能力目录失败", "user_id", user.ID, "err", err)
		_, _ = drv.SendText(ctx, msg, "加载企业应用与连接目录失败，请稍后再试。")
		return
	}

	// 4. 组装微应用人设、关联技能与受控企业连接工具
	var activeApp *store.Asset
	var activeSpec *assetSpec
	if sess.ActiveAppSlug != "" {
		if a := cat.assets[sess.ActiveAppSlug]; a != nil && a.Kind == store.KindApp {
			activeApp = a
			activeSpec = cat.specs[sess.ActiveAppSlug]
		}
	}

	groupReadOnly := msg.ChatType == "group" && cfg.GroupReadOnlyEnforced()
	resolvedTools, toolDefs := buildIMConnectionTools(cat, activeSpec, groupReadOnly)
	sysPrompt := buildIMSystemPrompt(user, ch.Platform, msg.ChatType, groupReadOnly, activeApp, activeSpec, cat, resolvedTools)

	// 写入用户消息
	_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
		SessionID:     sess.ID,
		Role:          "user",
		Content:       text,
		ExternalMsgID: msg.ExternalMsgID,
	})

	stream, _ := drv.StartStream(ctx, msg, "正在思考并查询企业数据…")
	var finalReply string
	var readTools []string
	var queuedConfirmCards []im.ConfirmCard

	for round := 0; round < imAgentMaxRounds; round++ {
		history, err := s.store.ListIMMessages(ctx, sess.ID, imHistoryLimit)
		if err != nil {
			_ = finishIMReply(ctx, drv, stream, msg, "读取会话上下文失败，请稍后再试。")
			return
		}
		llmMsgs := buildIMLLMMessages(sysPrompt, history)

		var partial strings.Builder
		var onDelta func(string)
		if cfg.StreamingEnabled() && stream != nil {
			onDelta = func(delta string) {
				partial.WriteString(delta)
				_ = stream.Update(ctx, redactAssistantSecrets(partial.String()))
			}
		}

		resp, err := s.callAdminAssistantLLM(ctx, p, modelName, llmMsgs, toolDefs, onDelta)
		if err != nil {
			_ = finishIMReply(ctx, drv, stream, msg, "模型调用失败："+redactAssistantSecrets(err.Error()))
			return
		}

		if len(resp.ToolCalls) == 0 {
			reply := redactAssistantSecrets(strings.TrimSpace(resp.Content))
			if reply == "" {
				reply = "已处理完成。"
			}
			finalReply = reply
			_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
				SessionID: sess.ID,
				Role:      "assistant",
				Content:   reply,
			})
			break
		}

		_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
			SessionID: sess.ID,
			Role:      "assistant",
			Content:   redactAssistantSecrets(strings.TrimSpace(resp.Content)),
			ToolCalls: resp.ToolCalls,
		})

		queuedWrite := false
		for _, tc := range resp.ToolCalls {
			rt, ok := resolvedTools[tc.Name]
			if !ok {
				_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
					SessionID:  sess.ID,
					Role:       "tool",
					Content:    "当前账号没有权限调用该工具或工具不存在：" + tc.Name,
					ToolCallID: tc.ID,
					ToolName:   tc.Name,
					IsError:    true,
				})
				continue
			}

			rawArgs := json.RawMessage(strings.TrimSpace(tc.Arguments))
			if len(rawArgs) == 0 {
				rawArgs = json.RawMessage(`{}`)
			}

			// 只读工具：直接复用企业连接网关执行（完整走 body_lock / SM3 / ee_jwt / 审计）
			if rt.Tool.ReadOnly {
				readTools = append(readTools, rt.Asset.Slug+"__"+rt.Tool.Name)
				mcpRaw := s.callConnectionTool(ctx, rt.Asset, rt.Tool, v, base, rawArgs)
				toolText, isErr := extractMCPText(mcpRaw)
				_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
					SessionID:  sess.ID,
					Role:       "tool",
					Content:    redactAssistantSecrets(clipRunes(toolText, 12000)),
					ToolCallID: tc.ID,
					ToolName:   tc.Name,
					IsError:    isErr,
				})
				continue
			}

			// 写操作：群聊安全护栏拦下；单聊则服务端挂起并生成 IM 二次确认卡！
			if groupReadOnly {
				_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
					SessionID:  sess.ID,
					Role:       "tool",
					Content:    "当前为群聊，出于企业数据安全策略，写操作仅支持在单聊中发起。请引导员工私聊机器人执行该写入操作。",
					ToolCallID: tc.ID,
					ToolName:   tc.Name,
					IsError:    true,
				})
				continue
			}

			actionID := secret.Token()
			shortCode := randomShortCode()
			canonText, argsHashVal := canonicalArgs(rawArgs)
			preview := formatIMWritePreview(rt.Asset, rt.Tool, canonText)
			pending := &store.IMPendingAction{
				ID:         "ima_" + secret.Token()[:16],
				ShortCode:  shortCode,
				ActionHash: secret.Hash(actionID),
				ChannelID:  ch.ID,
				SessionID:  sess.ID,
				ChatID:     msg.ChatID,
				UserID:     user.ID,
				AssetID:    rt.Asset.ID,
				AssetSlug:  rt.Asset.Slug,
				AssetTitle: rt.Asset.Title,
				ToolName:   rt.Tool.Name,
				ToolDesc:   rt.Tool.Description,
				ArgsJSON:   json.RawMessage(canonText),
				ArgsHash:   argsHashVal,
				Preview:    preview,
				ExpiresAt:  time.Now().UTC().Add(imWriteConfirmTTL),
			}
			if err := s.store.CreateIMPendingAction(ctx, pending); err != nil {
				s.log.Warn("创建 IM 写确认单失败", "err", err)
				_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
					SessionID:  sess.ID,
					Role:       "tool",
					Content:    "暂时无法创建写操作确认单，请稍后再试。",
					ToolCallID: tc.ID,
					ToolName:   tc.Name,
					IsError:    true,
				})
				continue
			}
			queuedWrite = true
			queuedConfirmCards = append(queuedConfirmCards, im.ConfirmCard{
				Title:      fmt.Sprintf("写操作确认 · %s", rt.Asset.Title),
				Detail:     preview,
				ShortCode:  shortCode,
				ActionID:   actionID,
				ApproveLbl: "确认执行",
				RejectLbl:  "取消",
			})
			note, _ := json.Marshal(map[string]any{
				"status":     "pending_confirmation",
				"short_code": shortCode,
				"system":     rt.Asset.Title,
				"tool":       rt.Tool.Name,
				"note":       "该写操作尚未执行，已向员工发送二次确认卡片。请简明提醒员工核对卡片参数并点击确认（或回复 确认 " + shortCode + "），不要声称已执行。",
			})
			_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
				SessionID:  sess.ID,
				Role:       "tool",
				Content:    string(note),
				ToolCallID: tc.ID,
				ToolName:   tc.Name,
			})
		}

		if queuedWrite || round == imAgentMaxRounds-1 {
			history, err := s.store.ListIMMessages(ctx, sess.ID, imHistoryLimit)
			if err == nil {
				llmMsgs := buildIMLLMMessages(sysPrompt, history)
				var sumBuf strings.Builder
				var sumDelta func(string)
				if cfg.StreamingEnabled() && stream != nil {
					sumDelta = func(delta string) {
						sumBuf.WriteString(delta)
						_ = stream.Update(ctx, redactAssistantSecrets(sumBuf.String()))
					}
				}
				sumResp, sumErr := s.callAdminAssistantLLM(ctx, p, modelName, llmMsgs, nil, sumDelta)
				if sumErr == nil && strings.TrimSpace(sumResp.Content) != "" {
					finalReply = redactAssistantSecrets(strings.TrimSpace(sumResp.Content))
				}
			}
			if finalReply == "" {
				if queuedWrite {
					finalReply = "写操作已就绪，请核对下方确认卡片中的参数后确认执行。"
				} else {
					finalReply = "已整理完当前信息，如需继续请告诉我。"
				}
			}
			_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
				SessionID: sess.ID,
				Role:      "assistant",
				Content:   finalReply,
			})
			break
		}
	}

	_ = finishIMReply(ctx, drv, stream, msg, finalReply)

	for _, card := range queuedConfirmCards {
		if mid, err := drv.SendConfirmCard(ctx, msg, card); err != nil {
			s.log.Warn("发送 IM 写确认卡失败", "channel_id", ch.ID, "err", err)
			_, _ = drv.SendText(ctx, msg, fmt.Sprintf("**%s**\n\n%s\n\n请回复 `确认 %s` 执行，或回复 `取消 %s` 放弃。", card.Title, card.Detail, card.ShortCode, card.ShortCode))
		} else if mid != "" {
			// 记录消息号供追踪
			_ = mid
		}
	}

	// 审计留痕
	detail := map[string]any{
		"channel_id": ch.ID,
		"platform":   ch.Platform,
		"chat_type":  msg.ChatType,
		"app_slug":   sess.ActiveAppSlug,
		"model":      modelName,
		"prompt":     clipRunes(text, 240),
		"reply":      clipRunes(finalReply, 240),
	}
	if len(readTools) > 0 {
		detail["read_tools"] = readTools
	}
	if len(queuedConfirmCards) > 0 {
		detail["pending_writes"] = len(queuedConfirmCards)
	}
	s.auditIM(ctx, user, auditIMChat, fmt.Sprintf("im:%s:%d", ch.Platform, ch.ID), detail)
}

func finishIMReply(ctx context.Context, drv im.Driver, stream im.StreamReply, msg im.IncomingMessage, content string) error {
	if stream != nil {
		return stream.Finish(ctx, content)
	}
	_, err := drv.SendText(ctx, msg, content)
	return err
}

func (s *Server) resolveIMUser(ctx context.Context, ch *store.IMChannel, msg im.IncomingMessage) (*store.User, *rbac.Access, error) {
	b, err := s.store.LookupIMBinding(ctx, ch.Platform, msg.ExternalUserID)
	if err == nil {
		u, err := s.store.GetUser(ctx, b.UserID)
		if err != nil {
			return nil, nil, err
		}
		if u.Disabled || u.AccountType != store.AccountHuman {
			return nil, nil, errors.New("你的内功台账号已被禁用，请联系企业管理员。")
		}
		acc, err := s.store.UserAccess(ctx, u.ID)
		if err != nil {
			return nil, nil, err
		}
		return u, acc, nil
	}
	if !errors.Is(err, store.ErrNotFound) {
		return nil, nil, err
	}

	// 统一复用多源外部身份表（user_identities: wecom / feishu / dingtalk），实现全员通讯录自动识别、零点击直连
	if u, findErr := s.store.FindUserByPlatformIdentity(ctx, ch.Platform, msg.ExternalUserID); findErr == nil && u != nil {
		if u.Disabled || u.AccountType != store.AccountHuman {
			return nil, nil, errors.New("你的内功台账号已被禁用，请联系企业管理员。")
		}
		chID := ch.ID
		extName := strings.TrimSpace(msg.ExternalName)
		if extName == "" {
			extName = u.DisplayName
		}
		_, _ = s.store.UpsertIMBinding(ctx, ch.Platform, &chID, msg.ExternalUserID, extName, u.ID, "auto")
		acc, err := s.store.UserAccess(ctx, u.ID)
		if err != nil {
			return nil, nil, err
		}
		return u, acc, nil
	} else if findErr != nil && !errors.Is(findErr, store.ErrNotFound) {
		return nil, nil, findErr
	}

	// 飞书无缝复用已有 OIDC / 通讯录同步的 external_dn = "feishu:<open_id>"
	if ch.Platform == store.IMPlatformFeishu {
		if oidcCfg, err := s.loadOIDC(ctx); err == nil && oidcCfg.Preset == "feishu" {
			if u, err := s.store.GetUserByOIDCIdentity(ctx, oidcIdentityIssuer(oidcCfg), feishu.ExternalSubject(msg.ExternalUserID)); err == nil {
				if u.Disabled || u.AccountType != store.AccountHuman {
					return nil, nil, errors.New("你的内功台账号已被禁用，请联系企业管理员。")
				}
				chID := ch.ID
				_, _ = s.store.UpsertIMBinding(ctx, ch.Platform, &chID, msg.ExternalUserID, msg.ExternalName, u.ID, "auto")
				acc, err := s.store.UserAccess(ctx, u.ID)
				if err != nil {
					return nil, nil, err
				}
				return u, acc, nil
			}
		}
	}

	return nil, nil, store.ErrNotFound
}

func (s *Server) sendIMBindPrompt(ctx context.Context, ch *store.IMChannel, cfg im.ChannelConfig, drv im.Driver, msg im.IncomingMessage) {
	if !cfg.SelfBindAllowed() {
		_, _ = drv.SendText(ctx, msg, "你的 IM 身份尚未绑定内功台企业账号，请联系管理员在后台「IM 渠道 → 身份绑定」中为你绑定。")
		return
	}
	rawCode := secret.Token()
	if _, err := s.store.CreateIMBindCode(ctx, secret.Hash(rawCode), ch.Platform, ch.ID, msg.ExternalUserID, msg.ExternalName, msg.ChatID, imBindCodeTTL); err != nil {
		s.log.Warn("创建 IM 绑定码失败", "err", err)
		_, _ = drv.SendText(ctx, msg, "暂时无法生成绑定链接，请稍后再试。")
		return
	}
	base, _ := s.connectBase(ctx, nil)
	bindPath := "/im/bind/" + rawCode
	link := bindPath
	if base != "" {
		link = strings.TrimRight(base, "/") + bindPath
	}
	body := fmt.Sprintf(
		"👋 你好！首次在 **%s** 使用内功台，请先完成一次企业账号绑定（15 分钟内有效），绑定后将自动继承你的企业应用权限与额度：\n\n- 点击打开绑定页：%s\n- 确认后直接回来发消息即可开始对话。",
		im.PlatformLabel(ch.Platform), link,
	)
	_, _ = drv.SendText(ctx, msg, body)
}

func (s *Server) handleIMSlashCommand(
	ctx context.Context,
	ch *store.IMChannel,
	cfg im.ChannelConfig,
	drv im.Driver,
	msg im.IncomingMessage,
	sess *store.IMSession,
	v viewer,
	text string,
) bool {
	lower := strings.ToLower(strings.TrimSpace(text))
	switch lower {
	case "/help", "帮助":
		var b strings.Builder
		b.WriteString("**内功台 IM 助手快捷指令**\n\n")
		b.WriteString("- `/apps`：查看你可用的企业微应用\n")
		b.WriteString("- `/<应用标识>`：切换到指定微应用工作台模式\n")
		b.WriteString("- `/clear`：清空当前对话上下文\n")
		b.WriteString("- `确认 <短码>` / `取消 <短码>`：确认或取消待执行的写操作\n")
		if sess.ActiveAppSlug != "" {
			fmt.Fprintf(&b, "\n当前激活微应用：`/%s`", sess.ActiveAppSlug)
		}
		_, _ = drv.SendText(ctx, msg, b.String())
		return true

	case "/clear", "/new", "清空对话":
		_ = s.store.ClearIMSessionMessages(ctx, sess.ID)
		if strings.TrimSpace(cfg.DefaultAppSlug) == "" {
			_ = s.store.SetIMSessionApp(ctx, sess.ID, "")
		}
		_, _ = drv.SendText(ctx, msg, "已开启新对话，之前的上下文已清空。")
		return true

	case "/apps", "应用列表":
		cat, err := s.userCatalog(ctx, v)
		if err != nil {
			_, _ = drv.SendText(ctx, msg, "加载可用微应用列表失败，请稍后再试。")
			return true
		}
		if len(cat.Apps) == 0 {
			_, _ = drv.SendText(ctx, msg, "你当前还没有已启用的企业微应用，可以直接向我提问，或联系管理员开放应用。")
			return true
		}
		var b strings.Builder
		b.WriteString("**你可用的企业微应用**（发送 `/标识` 切换）：\n\n")
		for _, app := range cat.Apps {
			mark := ""
			if app.Name == sess.ActiveAppSlug {
				mark = "（当前）"
			}
			icon := app.Icon
			if icon != "" {
				icon += " "
			}
			fmt.Fprintf(&b, "- %s**%s** `/%s`%s", icon, app.Title, app.Name, mark)
			if app.Description != "" {
				fmt.Fprintf(&b, " — %s", clipRunes(app.Description, 60))
			}
			b.WriteByte('\n')
		}
		_, _ = drv.SendText(ctx, msg, b.String())
		return true
	}

	if strings.HasPrefix(text, "/") && !strings.ContainsAny(text, " \t\n") {
		slug := strings.TrimPrefix(lower, "/")
		if slugRe.MatchString(slug) {
			if fixed := strings.TrimSpace(cfg.DefaultAppSlug); fixed != "" && fixed != slug {
				_, _ = drv.SendText(ctx, msg, fmt.Sprintf("当前机器人已专属绑定到微应用 `/%s`，不支持切换到其他应用。", fixed))
				return true
			}
			cat, err := s.userCatalog(ctx, v)
			if err != nil {
				_, _ = drv.SendText(ctx, msg, "加载微应用目录失败，请稍后再试。")
				return true
			}
			a := cat.assets[slug]
			if a == nil || a.Kind != store.KindApp {
				_, _ = drv.SendText(ctx, msg, fmt.Sprintf("未找到你有权使用的微应用 `/%s`，发送 `/apps` 查看可用列表。", slug))
				return true
			}
			_ = s.store.SetIMSessionApp(ctx, sess.ID, slug)
			sp := cat.specs[slug]
			var b strings.Builder
			fmt.Fprintf(&b, "已切换到微应用 **%s**（`/%s`）。", sp.Title, slug)
			if sp.Description != "" {
				fmt.Fprintf(&b, "\n\n%s", sp.Description)
			}
			if len(sp.Starters) > 0 {
				b.WriteString("\n\n你可以直接这样问我：")
				for i, st := range sp.Starters {
					if i >= 3 {
						break
					}
					fmt.Fprintf(&b, "\n- %s", st)
				}
			}
			_, _ = drv.SendText(ctx, msg, b.String())
			return true
		}
	}
	return false
}

func parseIMConfirmCommand(text string) (decision, code string, ok bool) {
	fields := strings.Fields(strings.TrimSpace(text))
	if len(fields) != 2 {
		return "", "", false
	}
	verb := strings.ToLower(fields[0])
	code = strings.ToUpper(strings.TrimSpace(fields[1]))
	if len(code) < 4 || len(code) > 12 {
		return "", "", false
	}
	switch verb {
	case "确认", "同意", "批准", "approve", "confirm", "ok":
		return "approve", code, true
	case "取消", "拒绝", "驳回", "reject", "cancel":
		return "reject", code, true
	default:
		return "", "", false
	}
}

func (s *Server) handleIMTextConfirmDecision(
	ctx context.Context,
	ch *store.IMChannel,
	drv im.Driver,
	msg im.IncomingMessage,
	sess *store.IMSession,
	v viewer,
	base string,
	decision, code string,
) {
	if decision == "reject" {
		act, err := s.store.RejectIMPendingActionByCode(ctx, v.user.ID, sess.ID, code, "员工在对话中取消")
		if notFound(err) {
			_, _ = drv.SendText(ctx, msg, fmt.Sprintf("未找到待确认的操作（短码 `%s` 不存在、已处理或已过期）。", code))
			return
		}
		if err != nil {
			_, _ = drv.SendText(ctx, msg, "取消操作失败，请稍后再试。")
			return
		}
		s.auditIM(ctx, v.user, auditIMWriteConfirm, "connection:"+act.AssetSlug, map[string]any{
			"channel_id": ch.ID, "platform": ch.Platform, "action_id": act.ID, "tool": act.ToolName, "approve": false, "via": "text_code",
		})
		_, _ = drv.SendText(ctx, msg, fmt.Sprintf("已取消「%s · %s」（短码 `%s`），未对上游系统做任何修改。", act.AssetTitle, act.ToolName, act.ShortCode))
		return
	}

	act, err := s.store.ClaimIMPendingActionByCode(ctx, v.user.ID, sess.ID, code)
	if notFound(err) {
		_, _ = drv.SendText(ctx, msg, fmt.Sprintf("未找到待确认的操作（短码 `%s` 不存在、已处理或已过期）。", code))
		return
	}
	if err != nil {
		_, _ = drv.SendText(ctx, msg, "执行确认操作失败，请稍后再试。")
		return
	}
	resText, ok := s.executeIMPendingAction(ctx, ch, v, base, act, "text_code")
	prefix := "✅ 写操作已执行"
	if !ok {
		prefix = "⚠️ 写操作执行失败"
	}
	_, _ = drv.SendText(ctx, msg, fmt.Sprintf("%s（%s · %s）：\n\n%s", prefix, act.AssetTitle, act.ToolName, resText))
}

func (s *Server) handleIMCardAction(ctx context.Context, channelID int64, drv im.Driver, ev im.CardActionEvent) im.CardActionResponse {
	ch, err := s.store.GetIMChannel(ctx, channelID)
	if err != nil {
		return im.CardActionResponse{OK: false, Kind: "error", Message: "IM 渠道不存在"}
	}
	if ev.Decision != "approve" && ev.Decision != "reject" {
		return im.CardActionResponse{OK: false, Kind: "error", Message: "不支持的按钮动作"}
	}

	user, access, err := s.resolveIMUser(ctx, ch, im.IncomingMessage{
		Platform:       ch.Platform,
		ExternalUserID: ev.ExternalUserID,
	})
	if err != nil {
		return im.CardActionResponse{OK: false, Kind: "error", Message: "你的 IM 身份尚未绑定内功台账号或已停用"}
	}
	v := viewer{user: user, access: access}
	actionHash := secret.Hash(ev.ActionID)

	// 1. 优先匹配 IM 写操作二次确认单（仅本人可点）
	if ev.Decision == "reject" {
		act, err := s.store.RejectIMPendingActionByHash(ctx, user.ID, actionHash, "员工点击卡片取消")
		if err == nil {
			s.auditIM(ctx, user, auditIMWriteConfirm, "connection:"+act.AssetSlug, map[string]any{
				"channel_id": ch.ID, "platform": ch.Platform, "action_id": act.ID, "tool": act.ToolName, "approve": false, "via": "card",
			})
			return im.CardActionResponse{
				OK:            true,
				Kind:          "info",
				Message:       "已取消执行",
				UpdatedTitle:  fmt.Sprintf("已取消 · %s", act.AssetTitle),
				UpdatedDetail: fmt.Sprintf("操作 `%s` 已被取消，未对业务系统产生任何修改。", act.ToolName),
			}
		}
	} else {
		act, err := s.store.ClaimIMPendingActionByHash(ctx, user.ID, actionHash)
		if err == nil {
			base, _ := s.connectBase(ctx, nil)
			// 卡片回调须在 3 秒内返回，复杂写操作先返回执行结果（若快直接完成）
			resText, ok := s.executeIMPendingAction(ctx, ch, v, base, act, "card")
			if ok {
				return im.CardActionResponse{
					OK:            true,
					Kind:          "success",
					Message:       "写操作已执行完成",
					UpdatedTitle:  fmt.Sprintf("已执行 · %s", act.AssetTitle),
					UpdatedDetail: fmt.Sprintf("操作 `%s` 执行成功：\n\n%s", act.ToolName, clipRunes(resText, 800)),
				}
			}
			return im.CardActionResponse{
				OK:            false,
				Kind:          "error",
				Message:       "执行失败：" + clipRunes(resText, 80),
				UpdatedTitle:  fmt.Sprintf("执行失败 · %s", act.AssetTitle),
				UpdatedDetail: resText,
			}
		}
	}

	// 2. 飞书长连接无缝兼容既有的管理员审批卡（插件/资产/范围/权限申请）
	if ch.Platform == store.IMPlatformFeishu {
		return s.handleFeishuLegacyCardOverLongConn(ctx, v, ev)
	}

	return im.CardActionResponse{OK: false, Kind: "error", Message: "这条确认卡片已处理、已过期或不是你发起的"}
}

func (s *Server) handleFeishuLegacyCardOverLongConn(ctx context.Context, v viewer, ev im.CardActionEvent) im.CardActionResponse {
	actionHash := secret.Hash(ev.ActionID)
	action, err := s.store.FeishuCardAction(ctx, actionHash)
	if err != nil {
		return im.CardActionResponse{OK: false, Kind: "error", Message: "这条审批卡已失效或不是发自内功台"}
	}
	if ev.MessageID != "" && action.MessageID != "" && action.MessageID != ev.MessageID {
		return im.CardActionResponse{OK: false, Kind: "error", Message: "审批卡消息号不匹配"}
	}
	if action.Status == store.FeishuActionDone {
		return im.CardActionResponse{OK: true, Kind: "info", Message: "这条审批已经处理过了"}
	}
	if action.Status != store.FeishuActionPending || time.Now().After(action.ExpiresAt) {
		return im.CardActionResponse{OK: false, Kind: "error", Message: "审批卡已过期，请回到网页处理"}
	}
	if err := s.store.BeginFeishuCardAction(ctx, actionHash, "ws:"+ev.MessageID); err != nil {
		return im.CardActionResponse{OK: true, Kind: "info", Message: "这条审批正在处理或已被处理"}
	}
	title, ownerID, err := s.applyFeishuDecision(ctx, v, action, ev.Decision)
	if err != nil {
		if errors.Is(err, errFeishuForbidden) {
			_ = s.store.ReleaseFeishuCardAction(ctx, actionHash)
			return im.CardActionResponse{OK: false, Kind: "error", Message: err.Error()}
		}
		_ = s.store.FinishFeishuCardAction(ctx, actionHash, store.FeishuActionFailed, err.Error())
		return im.CardActionResponse{OK: false, Kind: "error", Message: err.Error()}
	}
	_ = s.store.FinishFeishuCardAction(ctx, actionHash, store.FeishuActionDone, ev.Decision)
	s.notifyFeishuResult(ownerID, title, ev.Decision)
	s.auditIM(ctx, v.user, "feishu.card.decision", action.Kind+":"+action.ObjectKey, map[string]any{
		"decision": ev.Decision, "via": "longconn",
	})
	label := "已通过"
	if ev.Decision == "reject" {
		label = "已驳回"
	}
	return im.CardActionResponse{
		OK:            true,
		Kind:          "success",
		Message:       title + " · " + label,
		UpdatedTitle:  title + " · " + label,
		UpdatedDetail: fmt.Sprintf("审批人：%s\n结果：%s", v.user.DisplayName, label),
	}
}

func (s *Server) executeIMPendingAction(ctx context.Context, ch *store.IMChannel, v viewer, base string, act *store.IMPendingAction, via string) (string, bool) {
	// 1. 完整性核验：参数未被篡改
	_, currentHash := canonicalArgs(act.ArgsJSON)
	if currentHash != act.ArgsHash {
		_ = s.store.FinishIMPendingAction(ctx, act.ID, store.IMActionFailed, "参数完整性校验失败")
		return "参数完整性校验失败，已终止执行。", false
	}

	// 2. 实时二次复核员工最新权限与工具授权（防止生成卡片后权限被撤回）
	cat, err := s.userCatalog(ctx, v)
	if err != nil {
		_ = s.store.FinishIMPendingAction(ctx, act.ID, store.IMActionFailed, "无法加载权限目录")
		return "无法复核当前权限，请稍后再试。", false
	}
	var targetAsset *store.Asset
	var targetTool *store.ConnectionTool
	for _, cn := range cat.conns {
		if cn.asset.ID != act.AssetID {
			continue
		}
		for _, t := range cn.tools {
			if t.Name == act.ToolName {
				targetAsset = cn.asset
				targetTool = t
				break
			}
		}
	}
	if targetAsset == nil || targetTool == nil {
		_ = s.store.FinishIMPendingAction(ctx, act.ID, store.IMActionFailed, "当前账号已不再拥有该工具的执行权限")
		return "你的账号当前已不再拥有该写工具权限，已拒绝执行。", false
	}

	// 3. 经由企业连接网关真正执行（自动带 body_lock / SM3 / ee_jwt / connection_calls 审计）
	mcpRaw := s.callConnectionTool(ctx, targetAsset, targetTool, v, base, act.ArgsJSON)
	toolText, isErr := extractMCPText(mcpRaw)
	toolText = redactAssistantSecrets(strings.TrimSpace(toolText))
	if toolText == "" {
		if isErr {
			toolText = "上游返回了错误但未提供详情"
		} else {
			toolText = "执行成功"
		}
	}
	status := store.IMActionExecuted
	if isErr {
		status = store.IMActionFailed
	}
	_ = s.store.FinishIMPendingAction(ctx, act.ID, status, clipRunes(toolText, 4000))
	_ = s.store.AppendIMMessage(ctx, &store.IMMessage{
		SessionID: act.SessionID,
		Role:      "assistant",
		Content:   fmt.Sprintf("[写操作确认 %s] %s.%s：%s", status, act.AssetTitle, act.ToolName, clipRunes(toolText, 1200)),
	})
	s.auditIM(ctx, v.user, auditIMWriteConfirm, "connection:"+act.AssetSlug, map[string]any{
		"channel_id":  ch.ID,
		"platform":    ch.Platform,
		"action_id":   act.ID,
		"tool":        act.ToolName,
		"approve":     true,
		"ok":          !isErr,
		"args_sha256": act.ArgsHash,
		"via":         via,
	})
	return toolText, !isErr
}

func imPrincipal(u *store.User, a *rbac.Access, platform string) *Principal {
	return &Principal{
		User:   u,
		Access: a,
		Scopes: ScopeSet{
			rbac.ScopeModels:      true,
			rbac.ScopeConnections: true,
			rbac.ScopeHub:         true,
		},
		Client:     "im:" + platform,
		ClientKind: "im",
		Account:    a,
	}
}

func (s *Server) pickIMModel(ctx context.Context, p *Principal, quota *store.UserQuota, preferred string) (string, error) {
	models, err := s.store.PublicModels(ctx)
	if err != nil {
		return "", errors.New("暂时无法读取可用模型列表")
	}
	allowed := make([]string, 0, len(models))
	for _, m := range models {
		if modelAllowed(p, quota, m.Name) {
			allowed = append(allowed, m.Name)
		}
	}
	if len(allowed) == 0 {
		return "", errors.New("你的账号当前没有可用的企业模型，请联系管理员开放模型权限。")
	}
	if preferred != "" && slices.Contains(allowed, preferred) {
		return preferred, nil
	}
	if settings, err := s.appSettings(ctx); err == nil && settings.Connect.DefaultModel != "" && slices.Contains(allowed, settings.Connect.DefaultModel) {
		return settings.Connect.DefaultModel, nil
	}
	return allowed[0], nil
}

func buildIMConnectionTools(cat *entCatalog, activeSpec *assetSpec, groupReadOnly bool) (map[string]imResolvedTool, []map[string]any) {
	resolved := map[string]imResolvedTool{}
	var defs []map[string]any

	// 若当前激活了某个微应用且声明了关联连接，优先聚焦这些连接；否则展示员工所有有权限的企业连接
	var filter map[string]bool
	if activeSpec != nil && len(activeSpec.Connections) > 0 {
		filter = map[string]bool{}
		for _, slug := range activeSpec.Connections {
			filter[slug] = true
		}
	}

	for _, cn := range cat.conns {
		if filter != nil && !filter[cn.asset.Slug] {
			continue
		}
		for _, t := range cn.tools {
			if groupReadOnly && !t.ReadOnly {
				continue
			}
			fnName := sanitizeOpenAIToolName(cn.asset.Slug + "__" + t.Name)
			resolved[fnName] = imResolvedTool{
				OpenAIName: fnName,
				Asset:      cn.asset,
				Tool:       t,
			}
			var schema map[string]any
			if len(t.InputSchema) > 0 {
				_ = json.Unmarshal(t.InputSchema, &schema)
			}
			if schema == nil {
				schema = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			if _, ok := schema["type"]; !ok {
				schema["type"] = "object"
			}
			tag := "[只读]"
			if !t.ReadOnly {
				tag = "[写操作·需员工二次确认]"
			}
			desc := strings.TrimSpace(t.Description)
			if desc == "" {
				desc = t.Name
			}
			defs = append(defs, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name":        fnName,
					"description": fmt.Sprintf("企业系统「%s」%s：%s", cn.asset.Title, tag, desc),
					"parameters":  schema,
				},
			})
		}
	}
	return resolved, defs
}

func sanitizeOpenAIToolName(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := b.String()
	if len(out) > 64 {
		out = out[:64]
	}
	return out
}

func buildIMSystemPrompt(
	u *store.User,
	platform, chatType string,
	groupReadOnly bool,
	activeApp *store.Asset,
	activeSpec *assetSpec,
	cat *entCatalog,
	tools map[string]imResolvedTool,
) string {
	var b strings.Builder
	fmt.Fprintf(&b, "你是企业「内功台」部署在 %s 里的员工端 AI 工作助手，回复应简洁、结构化、适合手机阅读。\n", im.PlatformLabel(platform))
	fmt.Fprintf(&b, "当前员工：%s（账号 %s", u.DisplayName, u.Username)
	if u.Department != "" {
		fmt.Fprintf(&b, "，部门 %s", u.Department)
	}
	b.WriteString("）。\n")
	b.WriteString("工作原则：\n")
	b.WriteString("1. 查询企业实时数据优先调用已授权的企业系统工具，不要编造数据。\n")
	b.WriteString("2. 写操作工具调用后会返回 pending_confirmation，此时操作尚未执行，请简明提示员工核对确认卡片并点击确认（或按短码回复确认），切勿谎称已完成。\n")
	b.WriteString("3. 回复中不要暴露内部工具名或任何凭据/密钥。\n")
	if groupReadOnly {
		b.WriteString("4. 当前会话是群聊，出于数据安全已禁用写操作工具；如果员工请求修改、建单或审批，请礼貌提示其私聊机器人发起，并注意不输出敏感隐私明细。\n")
	}
	if activeApp != nil && activeSpec != nil {
		fmt.Fprintf(&b, "\n## 当前激活微应用：%s（/%s）\n", activeSpec.Title, activeApp.Slug)
		if activeSpec.Description != "" {
			b.WriteString(activeSpec.Description + "\n")
		}
		if activeSpec.Persona != "" {
			b.WriteString("\n### 岗位人设与工作方式\n" + activeSpec.Persona + "\n")
		}
		for _, skSlug := range activeSpec.Skills {
			if sp := cat.specs[skSlug]; sp != nil && sp.Body != "" {
				fmt.Fprintf(&b, "\n### 业务技能：%s\n%s\n", sp.Title, clipRunes(sp.Body, 4000))
			}
		}
	}
	if len(tools) == 0 && len(cat.Apps) > 0 && activeApp == nil {
		b.WriteString("\n提示：如果员工想使用特定业务场景，可提示发送 `/apps` 查看并切换微应用。\n")
	}
	_ = chatType
	return b.String()
}

func buildIMLLMMessages(systemPrompt string, history []store.IMMessage) []map[string]any {
	for len(history) > 0 && history[0].Role == "tool" {
		history = history[1:]
	}
	msgs := make([]map[string]any, 0, len(history)+1)
	msgs = append(msgs, map[string]any{"role": "system", "content": systemPrompt})
	for _, m := range history {
		switch m.Role {
		case "user":
			msgs = append(msgs, map[string]any{"role": "user", "content": m.Content})
		case "assistant":
			entry := map[string]any{"role": "assistant", "content": m.Content}
			if len(m.ToolCalls) > 0 {
				tcs := make([]map[string]any, 0, len(m.ToolCalls))
				for _, tc := range m.ToolCalls {
					tcs = append(tcs, map[string]any{
						"id":   tc.ID,
						"type": "function",
						"function": map[string]any{
							"name":      tc.Name,
							"arguments": tc.Arguments,
						},
					})
				}
				entry["tool_calls"] = tcs
			}
			msgs = append(msgs, entry)
		case "tool":
			msgs = append(msgs, map[string]any{
				"role":         "tool",
				"tool_call_id": m.ToolCallID,
				"content":      m.Content,
			})
		}
	}
	return msgs
}

func formatIMWritePreview(a *store.Asset, t *store.ConnectionTool, argsJSON string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "**目标系统**：%s\n", a.Title)
	desc := strings.TrimSpace(t.Description)
	if desc != "" {
		fmt.Fprintf(&b, "**操作**：%s（`%s`）\n", desc, t.Name)
	} else {
		fmt.Fprintf(&b, "**操作**：`%s`\n", t.Name)
	}
	var m map[string]any
	if json.Unmarshal([]byte(argsJSON), &m) == nil && len(m) > 0 {
		b.WriteString("**参数**：\n")
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			valRaw, _ := json.Marshal(m[k])
			fmt.Fprintf(&b, "- `%s`: %s\n", k, clipRunes(string(valRaw), 160))
		}
	}
	return strings.TrimSpace(b.String())
}

func randomShortCode() string {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	var buf [6]byte
	_, _ = rand.Read(buf[:])
	out := make([]byte, len(buf))
	for i, b := range buf {
		out[i] = alphabet[int(b)%len(alphabet)]
	}
	return string(out)
}

func (s *Server) auditIM(ctx context.Context, actor *store.User, action, target string, detail map[string]any) {
	if s.store == nil || actor == nil {
		return
	}
	if err := s.store.InsertAudit(context.WithoutCancel(ctx), &store.AuditLog{
		ActorID:   &actor.ID,
		ActorName: actor.Username,
		Action:    action,
		Target:    target,
		Detail:    detail,
		Via:       "im",
	}); err != nil {
		s.log.Warn("写入 IM 审计日志失败", "action", action, "err", err)
	}
}
