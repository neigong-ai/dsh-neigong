package api_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

// TestWeComCompanyWideAutoAlignment 验证企业微信全员个人号自动对齐全链路：
//  1. 企微官方通讯录 API 配置（密钥加密托管、不回显）→ 连通测试 → 一键全员同步：
//     - 按邮箱 / 用户名 / (姓名+部门) 自动对齐已有员工，写入 user_identities 与 im_user_bindings(source=auto)；
//     - 同部门重名（两名「张伟」）触发安全防护进入 conflicts，绝不盲猜串权；
//     - 未开通的新员工按 auto_create 自动建号并分配部门；
//     - 企微标记退出企业（status=5）的离职员工自动停用熔断；
//  2. 免 CorpSecret 模式的企微通讯录 CSV 花名册批量自动对齐（POST /api/admin/im/bindings/align）；
//  3. 运行时企微长连接零点击直连：
//     - 已对齐员工用大小写不同的 userid 发首条消息，无需 /im/bind 链接直接进入模型回复；
//     - 仅存在于 user_identities(provider=wecom) 的员工发首条消息，自动晋升为 im_user_bindings(source=auto) 并直接回复。
func TestWeComCompanyWideAutoAlignment(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if ok, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil || !ok {
		t.Fatalf("bootstrap: %v %v", ok, err)
	}

	// 1. 模拟轻量 LLM 响应
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		reply := "已收到企微实名对话"
		for _, m := range req.Messages {
			if m.Role == "system" && strings.Contains(m.Content, "林溪") {
				reply = "你好林溪，已按华东事业部实名身份为你响应"
			} else if m.Role == "system" && strings.Contains(m.Content, "苏晴") {
				reply = "你好苏晴，已从统一身份表自动识别你的财务身份"
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "chatcmpl-wecom-align",
			"object":  "chat.completion",
			"created": time.Now().Unix(),
			"model":   "company-chat",
			"choices": []map[string]any{
				{"index": 0, "message": map[string]any{"role": "assistant", "content": reply}, "finish_reason": "stop"},
			},
			"usage": map[string]any{"prompt_tokens": 20, "completion_tokens": 12, "total_tokens": 32},
		})
	}))
	defer llmSrv.Close()

	// 2. 模拟企业微信官方通讯录 API + 智能机器人长连接网关
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	var (
		wsMu        sync.Mutex
		wsConn      *websocket.Conn
		wsConnected = make(chan struct{}, 4)
		replies     []string
		replyCh     = make(chan string, 16)
	)
	wecomSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cgi-bin/gettoken":
			if r.URL.Query().Get("corpid") != "ww_vastdb_001" || r.URL.Query().Get("corpsecret") != "wecom_dir_secret_xyz" {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40001, "errmsg": "invalid secret"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "access_token": "wecom_tok_ok", "expires_in": 7200})
		case "/cgi-bin/department/list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"department": []map[string]any{
					{"id": 1, "name": "瀚海数据", "parentid": 0},
					{"id": 10, "name": "华东事业部", "parentid": 1},
					{"id": 11, "name": "数据库内核部", "parentid": 1},
					{"id": 12, "name": "华南事业部", "parentid": 1},
				},
			})
		case "/cgi-bin/user/list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"userlist": []map[string]any{
					{"userid": "LinXi", "name": "林溪", "biz_mail": "linxi@vastdb.cn", "department": []int{10}, "main_department": 10, "status": 1, "enable": 1},
					{"userid": "WuJianMing", "name": "武建明", "department": []int{11}, "main_department": 11, "status": 1, "enable": 1},
					{"userid": "ZhangWei_A", "name": "张伟", "department": []int{11}, "main_department": 11, "status": 1, "enable": 1},
					{"userid": "NewHire01", "name": "陆远", "biz_mail": "luyuan@vastdb.cn", "department": []int{10}, "main_department": 10, "status": 1, "enable": 1},
					{"userid": "ZhaoGang", "name": "赵刚", "biz_mail": "zhaogang@vastdb.cn", "department": []int{12}, "main_department": 12, "status": 5, "enable": 0},
				},
			})
		case "/cgi-bin/user/get":
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "userid": r.URL.Query().Get("userid"), "status": 1, "enable": 1})
		case "/ws":
			c, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer c.Close()
			var sub struct {
				Cmd     string            `json:"cmd"`
				Headers map[string]string `json:"headers"`
				Body    map[string]string `json:"body"`
			}
			if err := c.ReadJSON(&sub); err != nil {
				return
			}
			_ = c.WriteJSON(map[string]any{
				"cmd":     "aibot_subscribe",
				"headers": sub.Headers,
				"errcode": 0,
				"errmsg":  "ok",
			})
			wsMu.Lock()
			wsConn = c
			wsMu.Unlock()
			select {
			case wsConnected <- struct{}{}:
			default:
			}
			for {
				var frame map[string]any
				if err := c.ReadJSON(&frame); err != nil {
					return
				}
				if body, ok := frame["body"].(map[string]any); ok {
					if stMap, ok := body["stream"].(map[string]any); ok {
						if finished, _ := stMap["finish"].(bool); finished {
							if txt, _ := stMap["content"].(string); txt != "" {
								wsMu.Lock()
								replies = append(replies, txt)
								wsMu.Unlock()
								replyCh <- txt
							}
						}
					}
					if md, ok := body["markdown"].(map[string]any); ok {
						if txt, _ := md["content"].(string); txt != "" {
							wsMu.Lock()
							replies = append(replies, txt)
							wsMu.Unlock()
							replyCh <- txt
						}
					}
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer wecomSrv.Close()

	box, err := secret.NewBox([]byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	srv := api.New(st, box, api.Options{
		DataDir:    t.TempDir(),
		Upstream:   llmSrv.Client(),
		OIDCClient: wecomSrv.Client(),
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	bgCtx, bgCancel := context.WithCancel(context.Background())
	defer bgCancel()
	go srv.RunBackground(bgCtx)

	admin := newClient(t, ts.URL)
	status, body := admin.do("POST", "/api/admin/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "admin login", status, 200, body)

	// 准备默认模型
	status, body = admin.do("POST", "/api/admin/providers", map[string]any{
		"name": "mock-llm", "base_url": llmSrv.URL, "api_key": "sk-mock",
		"models": []string{"company-chat"},
	}, nil)
	expect(t, "create provider", status, 201, body)

	// 准备测试员工：林溪(按邮箱)、武建明(按姓名+部门)、两名同部门张伟(测重名防护)、赵刚(离职熔断)、苏晴(仅 user_identities)、周明(CSV 对齐)
	createUser := func(username, displayName, dept, email string) int64 {
		stCode, b := admin.do("POST", "/api/admin/users", map[string]any{
			"username": username, "display_name": displayName, "department": dept, "email": email, "password": "staff-password-123",
		}, nil)
		expect(t, "create "+username, stCode, 201, b)
		var out struct{ ID int64 }
		_ = json.Unmarshal(b, &out)
		stCode, b = admin.do("PATCH", "/api/admin/users/"+itoa(out.ID)+"/quota", map[string]any{"monthly_token_limit": 100000}, nil)
		expect(t, "quota "+username, stCode, 200, b)
		return out.ID
	}
	linxiID := createUser("linxi", "林溪", "华东事业部", "linxi@vastdb.cn")
	wujianID := createUser("wujian", "武建明", "数据库内核部", "wujian@vastdb.cn")
	_ = createUser("zhangwei1", "张伟", "数据库内核部", "zhangwei1@vastdb.cn")
	_ = createUser("zhangwei2", "张伟", "数据库内核部", "zhangwei2@vastdb.cn")
	zhaogangID := createUser("zhaogang", "赵刚", "华南事业部", "zhaogang@vastdb.cn")
	suqingID := createUser("suqing", "苏晴", "财务管理部", "suqing@vastdb.cn")
	zhoumingID := createUser("zhouming", "周明", "华东事业部", "zhouming@vastdb.cn")

	// 3. 保存企业微信通讯录配置并验证 Secret 绝不回显
	status, body = admin.do("PUT", "/api/admin/auth/wecom", map[string]any{
		"enabled":          true,
		"corp_id":          "ww_vastdb_001",
		"corp_secret":      "wecom_dir_secret_xyz",
		"api_base":         wecomSrv.URL,
		"auto_create":      true,
		"sync_disable":     true,
		"sync_departments": true,
	}, nil)
	expect(t, "put wecom dir config", status, 200, body)
	if strings.Contains(string(body), "wecom_dir_secret_xyz") {
		t.Fatalf("PUT response leaked corp_secret")
	}

	status, body = admin.do("GET", "/api/admin/auth/wecom", nil, nil)
	expect(t, "get wecom dir config", status, 200, body)
	if strings.Contains(string(body), "wecom_dir_secret_xyz") || !strings.Contains(string(body), `"secret_set":true`) {
		t.Fatalf("unexpected GET wecom dir config: %s", body)
	}

	// 4. 连通测试 & 全员自动同步
	status, body = admin.do("POST", "/api/admin/auth/wecom/test", map[string]any{}, nil)
	expect(t, "test wecom dir", status, 200, body)
	if !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("wecom dir test failed: %s", body)
	}

	status, body = admin.do("POST", "/api/admin/auth/wecom/sync", nil, nil)
	expect(t, "sync wecom dir", status, 200, body)
	var syncRes struct {
		OK        bool     `json:"ok"`
		Aligned   int      `json:"aligned"`
		Created   int      `json:"created"`
		Disabled  []string `json:"disabled"`
		Conflicts []string `json:"conflicts"`
	}
	_ = json.Unmarshal(body, &syncRes)
	if !syncRes.OK || syncRes.Aligned != 3 || syncRes.Created != 1 {
		t.Fatalf("unexpected sync result: %+v raw=%s", syncRes, body)
	}
	if len(syncRes.Conflicts) != 1 || !strings.Contains(syncRes.Conflicts[0], "张伟") {
		t.Fatalf("expected homonym conflict for 张伟, got %+v", syncRes.Conflicts)
	}
	if len(syncRes.Disabled) != 1 || syncRes.Disabled[0] != "zhaogang" {
		t.Fatalf("expected zhaogang auto-disabled, got %+v", syncRes.Disabled)
	}

	// 确认赵刚已被停用
	zg, err := st.GetUser(ctx, zhaogangID)
	if err != nil || !zg.Disabled {
		t.Fatalf("expected zhaogang disabled in DB, got %+v err=%v", zg, err)
	}
	// 确认林溪与武建明均已自动写入 im_user_bindings(source=auto)
	bLinxi, err := st.LookupIMBinding(ctx, "wecom", "linxi") // 大小写不敏感查 LinXi
	if err != nil || bLinxi.UserID != linxiID || bLinxi.Source != "auto" {
		t.Fatalf("expected case-insensitive auto binding for linxi, got %+v err=%v", bLinxi, err)
	}
	bWujian, err := st.LookupIMBinding(ctx, "wecom", "WuJianMing")
	if err != nil || bWujian.UserID != wujianID || bWujian.Source != "auto" {
		t.Fatalf("expected auto binding for wujian, got %+v err=%v", bWujian, err)
	}

	// 5. 验证免 CorpSecret 的 CSV 批量花名册对齐
	csvPayload := "帐号,姓名,部门,邮箱,状态\nwx_zhouming,周明,华东事业部,zhouming@vastdb.cn,已激活\n"
	status, body = admin.do("POST", "/api/admin/im/bindings/align", map[string]any{
		"platform": "wecom",
		"csv":      csvPayload,
	}, nil)
	expect(t, "align csv", status, 200, body)
	bZhou, err := st.LookupIMBinding(ctx, "wecom", "wx_zhouming")
	if err != nil || bZhou.UserID != zhoumingID || bZhou.Source != "auto" {
		t.Fatalf("expected CSV auto-aligned zhouming, got %+v err=%v", bZhou, err)
	}

	// 6. 给苏晴仅写入 user_identities(provider=wecom)，不提前写 im_user_bindings，测试首条消息自动晋升
	status, body = admin.do("POST", "/api/admin/users/"+itoa(suqingID)+"/identities", map[string]any{
		"provider": "wecom", "issuer": "ww_vastdb_001", "external_id": "SuQing",
	}, nil)
	expect(t, "add suqing wecom identity", status, 201, body)

	// 7. 建立企微智能机器人长连接，验证林溪(大小写不同)和苏晴(仅 user_identities)首条消息均零点击直连
	wsURL := "ws" + strings.TrimPrefix(wecomSrv.URL, "http") + "/ws"
	status, body = admin.do("POST", "/api/admin/im/channels", map[string]any{
		"platform": "wecom",
		"name":     "全员企微助手",
		"enabled":  true,
		"bot_id":   "bot_align_1",
		"secret":   "sec_align_1",
		"config": map[string]any{
			"ws_url":          wsURL,
			"allow_self_bind": true,
			"stream_reply":    true,
		},
	}, nil)
	expect(t, "create wecom channel", status, 201, body)

	select {
	case <-wsConnected:
	case <-time.After(5 * time.Second):
		t.Fatal("wecom ws failed to connect")
	}

	sendWeComMsg := func(reqID, fromUser, text string) string {
		wsMu.Lock()
		c := wsConn
		wsMu.Unlock()
		err := c.WriteJSON(map[string]any{
			"cmd":     "aibot_msg_callback",
			"headers": map[string]string{"req_id": reqID},
			"body": map[string]any{
				"msgid":    "m_" + reqID,
				"chatid":   fromUser,
				"chattype": "single",
				"from":     map[string]any{"userid": fromUser},
				"msgtype":  "text",
				"text":     map[string]any{"content": text},
			},
		})
		if err != nil {
			t.Fatalf("write ws frame: %v", err)
		}
		select {
		case r := <-replyCh:
			return r
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for wecom reply to %s", fromUser)
			return ""
		}
	}

	r1 := sendWeComMsg("req_linxi_1", "linxi", "你好")
	if strings.Contains(r1, "/im/bind/") || !strings.Contains(r1, "林溪") {
		t.Fatalf("expected direct auto-aligned reply for linxi without bind prompt, got: %s", r1)
	}

	r2 := sendWeComMsg("req_suqing_1", "suqing", "你好")
	if strings.Contains(r2, "/im/bind/") || !strings.Contains(r2, "苏晴") {
		t.Fatalf("expected direct user_identities auto-promoted reply for suqing, got: %s", r2)
	}
	bSu, err := st.LookupIMBinding(ctx, "wecom", "suqing")
	if err != nil || bSu.UserID != suqingID || bSu.Source != "auto" {
		t.Fatalf("expected suqing auto-promoted into im_user_bindings, got %+v err=%v", bSu, err)
	}
}
