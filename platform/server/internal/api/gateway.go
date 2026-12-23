package api

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/rbac"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/store"
)

const (
	maxRequestBody           = 16 << 20
	defaultCompletionReserve = 4096
	quotaReservationTTL      = 15 * time.Minute
)

// maxResponseBody 非流式响应体上限（var 便于单元测试缩小阈值验证截断处理）。
var maxResponseBody int64 = 32 << 20

// 网关的错误沿用 OpenAI 的格式，客户端 SDK 能直接解析。
func writeOpenAIErr(w http.ResponseWriter, status int, typ, code, msg string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"message": msg, "type": typ, "code": code}})
}

func agentConnect(r *http.Request) bool {
	return strings.HasPrefix(r.Header.Get("X-Ent-Client"), "dsh-enterprise-connect/")
}

// writeGatewayError 给普通客户端保留 OpenAI 状态码；接入应用需要能直接展示的 400 中文文案。
func writeGatewayError(w http.ResponseWriter, r *http.Request, status int, typ, code, msg string) {
	if !agentConnect(r) {
		writeOpenAIErr(w, status, typ, code, msg)
		return
	}
	mapped := code
	switch code {
	case "invalid_api_key", tokenRevoked, tokenExpired, tokenInvalid:
		mapped, msg = "ent_login_required", "企业账号登录已失效，请在 PC 客户端工作台重新登录"
	case "permission_denied":
		mapped, msg = "ent_forbidden", "你的账号没有调用大模型的权限，请联系管理员"
	case "model_not_allowed":
		mapped = "ent_model_denied"
	case "monthly_quota_exceeded":
		if strings.Contains(msg, "还没有") {
			mapped = "ent_no_allowance"
		} else {
			mapped = "ent_monthly_limit_reached"
		}
	case "monthly_cost_exceeded":
		if strings.Contains(msg, "暂未") {
			mapped = "ent_no_allowance"
		} else {
			mapped = "ent_monthly_cost_reached"
		}
	case "quota_expired":
		mapped, msg = "ent_allowance_expired", "额度已过期，请联系管理员"
	}
	writeOpenAIErr(w, http.StatusBadRequest, "invalid_request_error", mapped, msg)
}

func (s *Server) authKey(w http.ResponseWriter, r *http.Request) (*Principal, *store.UserQuota, bool) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		writeGatewayError(w, r, http.StatusUnauthorized, "invalid_request_error", tokenInvalid, "缺少或无效的 API key")
		return nil, nil, false
	}
	p, err := s.resolveBearer(r.Context(), token, clientIP(r), r.Header.Get("X-Ent-Client"), r.Header.Get("X-Ent-Host"))
	if err != nil {
		var be bearerError
		if errors.As(err, &be) {
			writeGatewayError(w, r, http.StatusUnauthorized, "invalid_request_error", string(be), "API key 无效、已吊销或已过期")
		} else {
			s.log.Error("gateway auth", "err", err)
			writeOpenAIErr(w, http.StatusInternalServerError, "server_error", "internal_error", "服务器内部错误")
		}
		return nil, nil, false
	}
	if !p.Scopes.Has(rbac.ScopeModels) || !p.Access.Has(rbac.LLMUse) {
		writeGatewayError(w, r, http.StatusForbidden, "permission_error", "permission_denied", "你的账号没有调用大模型的权限，请联系管理员")
		return nil, nil, false
	}
	quota := p.quota()
	if quota.QuotaExpiresAt != nil && !quota.QuotaExpiresAt.After(time.Now()) {
		writeGatewayError(w, r, http.StatusForbidden, "permission_error", "quota_expired", "额度已过期，请联系管理员")
		return nil, nil, false
	}
	return p, quota, true
}

// modelAllowed 同时校验账号额度与令牌上的模型限制。
func modelAllowed(p *Principal, quota *store.UserQuota, model string) bool {
	if len(quota.AllowedModels) > 0 && !slices.Contains(quota.AllowedModels, model) {
		return false
	}
	return len(p.Models) == 0 || slices.Contains(p.Models, model)
}

func (s *Server) handleModels(w http.ResponseWriter, r *http.Request) {
	k, quota, ok := s.authKey(w, r)
	if !ok {
		return
	}
	ms, err := s.store.PublicModels(r.Context())
	if err != nil {
		s.log.Error("list models", "err", err)
		writeOpenAIErr(w, http.StatusInternalServerError, "server_error", "internal_error", "服务器内部错误")
		return
	}
	type model struct {
		ID           string                  `json:"id"`
		Object       string                  `json:"object"`
		OwnedBy      string                  `json:"owned_by"`
		DisplayName  string                  `json:"display_name,omitempty"`
		Capabilities store.ModelCapabilities `json:"capabilities"`
	}
	data := []model{}
	for _, m := range ms {
		if modelAllowed(k, quota, m.Name) {
			data = append(data, model{ID: m.Name, Object: "model", OwnedBy: m.OwnedBy, DisplayName: m.DisplayName, Capabilities: m.Capabilities})
		}
	}
	result := map[string]any{"object": "list", "data": data}
	if agentConnect(r) {
		settings, err := s.appSettings(r.Context())
		if err != nil {
			writeOpenAIErr(w, http.StatusInternalServerError, "server_error", "internal_error", "无法读取企业模型配置")
			return
		}
		if !settings.Connect.Model {
			result["data"] = []model{}
		} else if slices.ContainsFunc(data, func(m model) bool { return m.ID == settings.Connect.DefaultModel }) {
			result["default_model"] = settings.Connect.DefaultModel
		}
	}
	writeJSON(w, http.StatusOK, result)
}

type tokenUsage struct {
	PromptTokens      int `json:"prompt_tokens"`
	CompletionTokens  int `json:"completion_tokens"`
	TotalTokens       int `json:"total_tokens"`
	CompletionDetails struct {
		ReasoningTokens int `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
	PromptDetails struct {
		CachedTokens *int `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
	PromptCacheHitTokens int `json:"prompt_cache_hit_tokens"`
}

func (u tokenUsage) cachedTokens() int {
	if u.PromptDetails.CachedTokens != nil {
		return max(0, *u.PromptDetails.CachedTokens)
	}
	return max(0, u.PromptCacheHitTokens)
}

func (u tokenUsage) isEmpty() bool {
	return u.PromptTokens == 0 && u.CompletionTokens == 0 && u.TotalTokens == 0
}

type outputEstimate struct {
	completion int
	reasoning  int
}

func (u *tokenUsage) applyEstimate(request []byte, output outputEstimate) {
	u.PromptTokens = estimateTokens(request)
	u.CompletionTokens = output.completion
	u.CompletionDetails.ReasoningTokens = output.reasoning
}

func (s *Server) handleChatCompletions(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	k, quota, ok := s.authKey(w, r)
	if !ok {
		return
	}

	raw, err := io.ReadAll(io.LimitReader(r.Body, maxRequestBody+1))
	if err != nil || len(raw) > maxRequestBody {
		writeOpenAIErr(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "request_too_large", "请求体过大")
		return
	}
	var body map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber() // 保留数字原样，转发时不改精度
	if err := dec.Decode(&body); err != nil {
		writeOpenAIErr(w, http.StatusBadRequest, "invalid_request_error", "invalid_json", "请求体不是合法 JSON")
		return
	}
	model, _ := body["model"].(string)
	if model == "" {
		writeOpenAIErr(w, http.StatusBadRequest, "invalid_request_error", "model_required", "缺少 model")
		return
	}
	if !modelAllowed(k, quota, model) {
		writeGatewayError(w, r, http.StatusForbidden, "permission_error", "model_not_allowed", "你的账号不能使用模型 "+model+"，可在 /ee-status 查看可用模型")
		return
	}
	cands, err := s.store.ModelCandidates(r.Context(), model)
	if err != nil {
		s.log.Error("model candidates", "err", err)
		writeOpenAIErr(w, http.StatusInternalServerError, "server_error", "internal_error", "服务器内部错误")
		return
	}

	var maxInputPriceFenPerM, maxOutputPriceFenPerM int64
	for _, c := range cands {
		if c.InputPriceFenPerM > maxInputPriceFenPerM {
			maxInputPriceFenPerM = c.InputPriceFenPerM
		}
		if c.OutputPriceFenPerM > maxOutputPriceFenPerM {
			maxOutputPriceFenPerM = c.OutputPriceFenPerM
		}
	}

	var reservationID int64
	if quota.MonthlyTokenLimit != nil || quota.MonthlyCostLimitFen != nil || (k.Limit != nil && k.TokenID > 0) {
		reservePrompt, reserveCompletion := estimateRequestTokenParts(raw, body)
		reserve := reservePrompt + reserveCompletion
		reserveCostFen := computeCostFen(reservePrompt, reserveCompletion, maxInputPriceFenPerM, maxOutputPriceFenPerM)
		resID, err := s.store.ReserveQuota(r.Context(), store.QuotaReservationRequest{
			UserID:           k.User.ID,
			TokenID:          k.TokenID,
			UserLimit:        quota.MonthlyTokenLimit,
			UserCostLimitFen: quota.MonthlyCostLimitFen,
			LifetimeCost:     s.opts.DemoSite != nil && s.opts.DemoSite.TrialCodeRequired,
			TokenLimit:       k.Limit,
			Reserve:          reserve,
			ReserveCostFen:   reserveCostFen,
			TTL:              quotaReservationTTL,
		})
		if errors.Is(err, store.ErrUserQuotaExceeded) {
			msg := "本月 token 额度已用完，请联系管理员"
			if quota.MonthlyTokenLimit != nil && *quota.MonthlyTokenLimit == 0 {
				msg = "管理员还没有给你分配额度，请联系管理员"
			}
			writeGatewayError(w, r, http.StatusTooManyRequests, "insufficient_quota", "monthly_quota_exceeded", msg)
			return
		}
		if errors.Is(err, store.ErrUserCostExceeded) {
			msg := "本月模型费用额度已用完，请联系管理员"
			if s.opts.DemoSite != nil && s.opts.DemoSite.TrialCodeRequired {
				if quota.MonthlyCostLimitFen != nil && *quota.MonthlyCostLimitFen <= 0 {
					msg = "当前账号暂不支持直接调用桌面端网关，请在桌面端使用体验口令登录（微信扫码获取）"
				} else if quota.MonthlyCostLimitFen != nil {
					msg = fmt.Sprintf("当前体验额度（¥%.2f）已用完，暂时没有额度了。如需继续体验完整能力，请使用官方 Docker 镜像 3 分钟私有化部署，或添加微信联系我们", float64(*quota.MonthlyCostLimitFen)/100.0)
				} else {
					msg = "当前体验额度已用完，暂时没有额度了。请使用官方 Docker 镜像私有化部署，或添加微信联系我们"
				}
			} else if quota.MonthlyCostLimitFen != nil && *quota.MonthlyCostLimitFen == 0 {
				msg = "管理员暂未给你分配模型费用额度，请联系管理员"
			}
			writeGatewayError(w, r, http.StatusTooManyRequests, "insufficient_quota", "monthly_cost_exceeded", msg)
			return
		}
		if errors.Is(err, store.ErrTokenQuotaExceeded) {
			writeGatewayError(w, r, http.StatusTooManyRequests, "insufficient_quota", "monthly_quota_exceeded", "本月 token 额度已用完（此令牌），请联系管理员")
			return
		}
		if err != nil {
			s.log.Error("reserve quota", "user", k.User.ID, "token", k.TokenID, "err", err)
			writeOpenAIErr(w, http.StatusInternalServerError, "server_error", "internal_error", "服务器内部错误")
			return
		}
		reservationID = resID
		defer func() {
			if reservationID > 0 {
				s.releaseQuotaReservation(r.Context(), reservationID)
			}
		}()
	}

	if len(cands) == 0 {
		writeOpenAIErr(w, http.StatusNotFound, "invalid_request_error", "model_not_found", "没有可用的上游提供模型 "+model)
		return
	}
	s.recordTokenUse(r, k)

	// 流式请求要求上游在最后一个分块里带上用量，否则统计不到 token。
	stream, _ := body["stream"].(bool)
	if stream {
		opts, _ := body["stream_options"].(map[string]any)
		if opts == nil {
			opts = map[string]any{}
		}
		opts["include_usage"] = true
		body["stream_options"] = opts
	}

	// 直连上游按优先级尝试。DSH 模型网关负责选路和计费，请求一旦发出就由它返回结果。
	var resp *http.Response
	var p *store.Provider
	var selectedCand store.Candidate
	for i, c := range cands {
		last := i == len(cands)-1
		p = c.Provider
		selectedCand = c
		canFailover := p.Vendor != entGatewayVendor
		cooldownKey := providerCooldownKey{providerID: p.ID, model: c.UpstreamModel}
		cooldown := s.providerCD.snapshot(cooldownKey, time.Now())
		// 冷却中的线路直接跳过，免得冷却期内每个请求都先撞一次 429/超时；
		// 全部冷却时仍会尝试最后一条兜底，不会因为冷却而直接失败。
		if canFailover && !last && cooldown.cooling() {
			continue
		}
		upstreamKey, err := s.box.Open(p.APIKeyEnc)
		if err != nil {
			s.log.Error("decrypt provider key", "provider", p.Name, "err", err)
			if last || !canFailover {
				writeOpenAIErr(w, http.StatusInternalServerError, "server_error", "provider_misconfigured", "上游配置有误，请联系管理员")
				return
			}
			continue
		}
		body["model"] = c.UpstreamModel
		out, err := json.Marshal(body)
		if err != nil {
			writeOpenAIErr(w, http.StatusBadRequest, "invalid_request_error", "invalid_json", "请求体无法转发")
			return
		}
		req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, p.BaseURL+"/chat/completions", bytes.NewReader(out))
		if err != nil {
			s.log.Error("build upstream request", "err", err)
			writeOpenAIErr(w, http.StatusInternalServerError, "server_error", "internal_error", "服务器内部错误")
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+string(upstreamKey))
		if stream {
			req.Header.Set("Accept", "text/event-stream")
		}
		// 体验站模式向内部隔离的模型代理（demo-llm）透传调用者指纹，用于按 IP / 按账号日预算防刷与自动降级。
		if s.opts.DemoSite != nil {
			req.Header.Set("X-Demo-Client-IP", clientIP(r))
			if k.User != nil {
				req.Header.Set("X-Demo-User", k.User.Username)
			}
			if cl := strings.TrimSpace(r.Header.Get("X-Ent-Client")); cl != "" {
				req.Header.Set("X-Demo-Client", cl)
			} else {
				req.Header.Set("X-Demo-Client", "external")
			}
		}
		resp, err = s.doProviderRequest(p, req)
		if err != nil {
			if canFailover && r.Context().Err() == nil {
				s.providerCD.mark(providerCooldownKey{providerID: p.ID}, providerCooldownDefault, time.Now())
			}
			s.log.Warn("upstream request failed", "provider", p.Name, "err", err)
			s.recordUsage(r.Context(), k, p, model, tokenUsage{}, http.StatusBadGateway, start)
			if r.Context().Err() != nil {
				return // 客户端已断开
			}
			if last || !canFailover {
				writeOpenAIErr(w, http.StatusBadGateway, "server_error", "upstream_unreachable", "上游服务不可达")
				return
			}
			continue
		}
		if !canFailover {
			for _, header := range []string{"X-Request-ID", "Retry-After"} {
				if value := resp.Header.Get(header); value != "" {
					w.Header().Set(header, value)
				}
			}
			break
		}
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
			s.providerCD.mark(cooldownKey, cooldownFor(resp.Header.Get("Retry-After")), time.Now())
			if !last {
				s.log.Warn("upstream failover", "provider", p.Name, "status", resp.StatusCode)
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
				resp.Body.Close()
				s.recordUsage(r.Context(), k, p, model, tokenUsage{}, resp.StatusCode, start)
				continue
			}
		} else if resp.StatusCode < http.StatusBadRequest {
			s.providerCD.clear(cooldownKey, cooldown)
		}
		break
	}
	defer resp.Body.Close()

	var usage tokenUsage
	recordStatus := resp.StatusCode
	if stream && resp.StatusCode == http.StatusOK {
		if ct := resp.Header.Get("Content-Type"); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(resp.StatusCode)
		var streamed outputEstimate
		usage, streamed = relaySSE(w, resp.Body)
		// 客户端点了停止或网络断开时，上游放在最后一块的 usage 收不到，但上游照样按已生成的计费。
		// 这时按请求和已转发的内容估一个数记账，免得这次调用记成 0、月度额度形同虚设。
		if usage.isEmpty() {
			usage.applyEstimate(raw, streamed)
			s.log.Warn("stream ended without usage, recorded estimate", "provider", p.Name, "model", model,
				"prompt_tokens", usage.PromptTokens, "completion_tokens", usage.CompletionTokens)
		}
	} else {
		limit := maxResponseBody
		data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
		if err != nil {
			s.log.Warn("read upstream body", "provider", p.Name, "model", model, "err", err)
			if resp.StatusCode == http.StatusOK && len(data) > 0 {
				usage.PromptTokens = estimateTokens(raw)
				usage.CompletionTokens = estimateTokens(data)
			}
			recordStatus = http.StatusBadGateway
			if r.Context().Err() == nil {
				writeOpenAIErr(w, http.StatusBadGateway, "server_error", "upstream_read_failed", "读取上游响应失败")
			}
			s.recordUsageWithReservation(r.Context(), k, p, model, usage, computeCostFen(int64(usage.PromptTokens), int64(usage.CompletionTokens), selectedCand.InputPriceFenPerM, selectedCand.OutputPriceFenPerM), recordStatus, start, reservationID)
			reservationID = 0
			return
		}
		if int64(len(data)) > limit {
			s.log.Warn("upstream response exceeded limit", "provider", p.Name, "model", model, "limit", limit)
			if resp.StatusCode == http.StatusOK {
				usage.PromptTokens = estimateTokens(raw)
				usage.CompletionTokens = estimateTokens(data[:limit])
			}
			recordStatus = http.StatusBadGateway
			writeOpenAIErr(w, http.StatusBadGateway, "server_error", "upstream_response_too_large", "上游响应过大")
			s.recordUsageWithReservation(r.Context(), k, p, model, usage, computeCostFen(int64(usage.PromptTokens), int64(usage.CompletionTokens), selectedCand.InputPriceFenPerM, selectedCand.OutputPriceFenPerM), recordStatus, start, reservationID)
			reservationID = 0
			return
		}
		if ct := resp.Header.Get("Content-Type"); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(data)
		if resp.StatusCode == http.StatusOK {
			var parsed struct {
				Usage   *tokenUsage `json:"usage"`
				Choices []struct {
					Message generatedText `json:"message"`
				} `json:"choices"`
			}
			if json.Unmarshal(data, &parsed) == nil {
				if parsed.Usage != nil {
					usage = *parsed.Usage
				}
				if usage.isEmpty() && len(parsed.Choices) > 0 {
					var output outputEstimate
					for _, ch := range parsed.Choices {
						output.add(ch.Message)
					}
					usage.applyEstimate(raw, output)
				}
			} else if len(bytes.TrimSpace(data)) > 0 {
				usage.PromptTokens = estimateTokens(raw)
				usage.CompletionTokens = estimateTokens(data)
			}
		}
	}
	costFen := computeCostFen(int64(usage.PromptTokens), int64(usage.CompletionTokens), selectedCand.InputPriceFenPerM, selectedCand.OutputPriceFenPerM)
	s.recordUsageWithReservation(r.Context(), k, p, model, usage, costFen, recordStatus, start, reservationID)
	reservationID = 0
}

// relaySSE 逐行转发上游的 SSE，每个事件结束就 flush，同时从 data 行里捞出 usage。
// 第二个返回值是按已转发的增量内容估出的输出 token 数，上游没给 usage 时用来兜底。
func relaySSE(w http.ResponseWriter, body io.Reader) (tokenUsage, outputEstimate) {
	var usage tokenUsage
	var streamed outputEstimate
	flusher, _ := w.(http.Flusher)
	br := bufio.NewReaderSize(body, 64<<10)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			if _, werr := w.Write(line); werr != nil {
				return usage, streamed // 客户端断开
			}
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) == 0 {
				if flusher != nil {
					flusher.Flush()
				}
			} else if payload, ok := bytes.CutPrefix(trimmed, []byte("data:")); ok {
				payload = bytes.TrimSpace(payload)
				if !bytes.Equal(payload, []byte("[DONE]")) {
					var chunk streamChunk
					if json.Unmarshal(payload, &chunk) == nil {
						if chunk.Usage != nil {
							usage = *chunk.Usage
						}
						for _, ch := range chunk.Choices {
							streamed.add(ch.Delta)
						}
					}
				}
			}
		}
		if err != nil {
			if flusher != nil {
				flusher.Flush()
			}
			return usage, streamed
		}
	}
}

// streamChunk 只取记账要用的字段：usage，以及增量里会计费的文字（正文、思考、工具参数）。
type streamChunk struct {
	Usage   *tokenUsage `json:"usage"`
	Choices []struct {
		Delta generatedText `json:"delta"`
	} `json:"choices"`
}

type generatedText struct {
	Content          string `json:"content"`
	ReasoningContent string `json:"reasoning_content"`
	ToolCalls        []struct {
		Function struct {
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
		} `json:"function"`
	} `json:"tool_calls"`
}

func (u *outputEstimate) add(text generatedText) {
	reasoning := estimateTokens([]byte(text.ReasoningContent))
	u.reasoning += reasoning
	u.completion += estimateTokens([]byte(text.Content)) + reasoning
	for _, call := range text.ToolCalls {
		u.completion += estimateTokens([]byte(call.Function.Name)) + estimateTokens([]byte(call.Function.Arguments))
	}
}

// estimateTokens 粗估 token 数，只在上游没给 usage 时兜底用：
// ASCII 约 4 个字符一个 token，其余（中日韩等）按一个字符一个 token，宁可略多不少。
func estimateTokens(b []byte) int {
	if len(b) == 0 {
		return 0
	}
	ascii, other := 0, 0
	for _, r := range string(b) {
		if r < 0x80 {
			ascii++
		} else {
			other++
		}
	}
	return (ascii+3)/4 + other
}

func estimateRequestTokenParts(raw []byte, body map[string]any) (int64, int64) {
	prompt := int64(max(1, estimateTokens(raw)))
	for _, field := range []string{"max_completion_tokens", "max_tokens"} {
		if v, ok := body[field]; ok {
			if n, ok := jsonPositiveInt64(v); ok {
				return prompt, n
			}
		}
	}
	return prompt, defaultCompletionReserve
}

func computeCostFen(promptTokens, completionTokens, inputFenPerM, outputFenPerM int64) float64 {
	if inputFenPerM <= 0 && outputFenPerM <= 0 {
		return 0
	}
	return (float64(max(int64(0), promptTokens))*float64(max(int64(0), inputFenPerM)) +
		float64(max(int64(0), completionTokens))*float64(max(int64(0), outputFenPerM))) / 1_000_000.0
}

func jsonPositiveInt64(v any) (int64, bool) {
	switch x := v.(type) {
	case json.Number:
		if n, err := x.Int64(); err == nil && n > 0 {
			return n, true
		}
		if f, err := x.Float64(); err == nil && f >= 1 {
			return int64(f), true
		}
	case float64:
		if x >= 1 {
			return int64(x), true
		}
	case int64:
		if x > 0 {
			return x, true
		}
	case int:
		if x > 0 {
			return int64(x), true
		}
	}
	return 0, false
}

func (s *Server) releaseQuotaReservation(ctx context.Context, id int64) {
	if id <= 0 {
		return
	}
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := s.store.ReleaseQuotaReservation(rctx, id); err != nil && !errors.Is(err, context.Canceled) {
		s.log.Warn("release quota reservation", "id", id, "err", err)
	}
}

// recordUsage 在响应写完后记账；客户端提前断开也要记，所以脱离请求的取消信号。
func (s *Server) recordUsage(ctx context.Context, k *Principal, p *store.Provider, model string, u tokenUsage, status int, start time.Time) {
	s.recordUsageWithReservation(ctx, k, p, model, u, 0, status, start, 0)
}

// recordUsageWithReservation 在响应写完后记账并原子释放本次并发配额预占。
func (s *Server) recordUsageWithReservation(ctx context.Context, k *Principal, p *store.Provider, model string, u tokenUsage, costFen float64, status int, start time.Time, reservationID int64) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if u.TotalTokens == 0 {
		u.TotalTokens = u.PromptTokens + u.CompletionTokens
	}
	err := s.store.RecordUsageAndRelease(ctx, store.Usage{
		APIKeyID:         k.LegacyID,
		UserID:           k.User.ID,
		ProviderID:       p.ID,
		TokenID:          k.TokenID,
		APIClientID:      k.APIClientID,
		Model:            model,
		PromptTokens:     u.PromptTokens,
		CompletionTokens: u.CompletionTokens,
		ReasoningTokens:  max(0, u.CompletionDetails.ReasoningTokens),
		CachedTokens:     u.cachedTokens(),
		TotalTokens:      u.TotalTokens,
		CostFen:          costFen,
		StatusCode:       status,
		LatencyMS:        int(time.Since(start).Milliseconds()),
	}, reservationID)
	if err != nil && reservationID > 0 {
		_ = s.store.ReleaseQuotaReservation(ctx, reservationID)
	}
	if err == nil && k.LegacyID > 0 {
		err = s.store.TouchAPIKey(ctx, k.LegacyID)
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		s.log.Error("record usage", "key", k.LegacyID, "token", k.TokenID, "err", err)
	}
}
