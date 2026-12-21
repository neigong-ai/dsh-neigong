package api_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/vibeinging/dsh-neigong/platform/server/internal/api"
	"github.com/vibeinging/dsh-neigong/platform/server/internal/secret"
)

// TestBuiltinAdaptersInProcess verifies that the single dsh-neigong binary serves all official
// enterprise adapters under /builtin-adapters/*, passes extension check + install + RS256 ee_jwt
// validation in-process without starting any separate adapter daemon.
func TestBuiltinAdaptersInProcess(t *testing.T) {
	f := newSvcFixture(t)
	admin := f.admin

	// 1. Catalog index lists all 5 built-in official adapters
	resp, err := http.Get(f.ts.URL + "/builtin-adapters/")
	if err != nil {
		t.Fatalf("GET /builtin-adapters/ failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /builtin-adapters/ status=%d, want 200", resp.StatusCode)
	}
	var idx struct {
		Adapters []struct {
			Slug        string `json:"slug"`
			ExtensionID string `json:"extension_id"`
			ServicePath string `json:"service_path"`
		} `json:"adapters"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&idx); err != nil {
		t.Fatalf("decode catalog: %v", err)
	}
	if len(idx.Adapters) != 5 {
		t.Fatalf("expected 5 built-in adapters, got %d", len(idx.Adapters))
	}

	// 2. Every built-in adapter passes /api/admin/extensions/check directly against f.ts.URL
	for _, slug := range []string{"tapd", "tapd-personal", "odoo-erp", "redmine", "redmine-personal"} {
		svcURL := f.ts.URL + "/builtin-adapters/" + slug
		code, body := admin.do("POST", "/api/admin/extensions/check", map[string]any{"service_url": svcURL}, nil)
		expect(t, "check builtin "+slug, code, 200, body)
		plan := decodeAs[struct {
			Check struct {
				OK bool `json:"ok"`
			} `json:"check"`
			Kind       string `json:"kind"`
			ServiceURL string `json:"service_url"`
		}](t, body)
		if !plan.Check.OK || plan.Kind != "service" || plan.ServiceURL != svcURL {
			t.Fatalf("unexpected plan for builtin %s: %s", slug, body)
		}
	}

	// 3. Install built-in TAPD adapter pointing to a lightweight mock upstream API and verify
	// in-memory JWKS RS256 verification + MCP tool sync succeed with zero external adapter daemon.
	mockTAPD := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":1,"data":[],"info":"success"}`))
	}))
	defer mockTAPD.Close()

	code, body := admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"service_url": f.ts.URL + "/builtin-adapters/tapd",
		"slug":        "tapd-builtin",
		"config": map[string]any{
			"base_url":             mockTAPD.URL,
			"default_workspace_id": "39701375",
			"user_map":             `{"admin":"管理员"}`,
		},
		"secret": "dummy-tapd-token",
	}, nil)
	expect(t, "install builtin tapd", code, 201, body)
	inst := decodeAs[struct {
		Tools     int    `json:"tools"`
		SyncError string `json:"sync_error"`
		Asset     struct {
			ID   int64  `json:"id"`
			Slug string `json:"slug"`
		} `json:"asset"`
	}](t, body)
	if inst.SyncError != "" || inst.Tools < 5 || inst.Asset.Slug != "tapd-builtin" {
		t.Fatalf("unexpected builtin tapd install result: %s", body)
	}
	if strings.Contains(string(body), "dummy-tapd-token") {
		t.Fatalf("install response leaked shared credential: %s", body)
	}

	// 4. Install built-in Redmine adapter pointing to a lightweight mock Redmine server
	mockRedmine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/my/account.json" {
			_, _ = w.Write([]byte(`{"user":{"id":1,"login":"admin","admin":true,"firstname":"Sys","lastname":"Admin","mail":"admin@corp.local","status":1}}`))
			return
		}
		_, _ = w.Write([]byte(`{"projects":[],"total_count":0}`))
	}))
	defer mockRedmine.Close()

	code, body = admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"service_url": f.ts.URL + "/builtin-adapters/redmine",
		"slug":        "redmine-builtin",
		"config": map[string]any{
			"base_url": mockRedmine.URL,
		},
		"secret": "dummy-redmine-key",
	}, nil)
	expect(t, "install builtin redmine", code, 201, body)
	instRM := decodeAs[struct {
		Tools     int    `json:"tools"`
		SyncError string `json:"sync_error"`
	}](t, body)
	if instRM.SyncError != "" || instRM.Tools < 4 {
		t.Fatalf("unexpected builtin redmine install result: %s", body)
	}

	// 5. Install built-in Odoo ERP adapter pointing to a lightweight mock Odoo JSON-RPC server
	mockOdoo := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":2}`))
	}))
	defer mockOdoo.Close()

	code, body = admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"service_url": f.ts.URL + "/builtin-adapters/odoo-erp",
		"slug":        "odoo-builtin",
		"config": map[string]any{
			"base_url":    mockOdoo.URL,
			"database":    "vast_odoo",
			"admin_login": "admin",
		},
		"secret": "dummy-odoo-pass",
	}, nil)
	expect(t, "install builtin odoo-erp", code, 201, body)
	instOdoo := decodeAs[struct {
		Tools     int    `json:"tools"`
		SyncError string `json:"sync_error"`
	}](t, body)
	if instOdoo.SyncError != "" || instOdoo.Tools < 5 {
		t.Fatalf("unexpected builtin odoo-erp install result: %s", body)
	}
}

type countingRoundTripper struct {
	base http.RoundTripper
	hits *atomic.Int32
}

func (rt countingRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL != nil && req.URL.Path != "/.well-known/dsh-extension.json" && !strings.HasPrefix(req.URL.Path, "/builtin-adapters/") {
		rt.hits.Add(1)
	}
	return rt.base.RoundTrip(req)
}

// TestBuiltinAdaptersUseServerUpstreamTransport verifies that all built-in official adapters route
// outbound upstream HTTP traffic through Server's configured Upstream transport (inheriting
// DemoSite SSRF guards and proxy settings).
func TestBuiltinAdaptersUseServerUpstreamTransport(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if _, err := api.Bootstrap(ctx, st, "admin", "admin-password-123"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, _ := secret.NewBox(key)

	var upstreamHits atomic.Int32
	srv := api.New(st, box, api.Options{
		DataDir: t.TempDir(),
		Upstream: &http.Client{
			Transport: countingRoundTripper{base: http.DefaultTransport, hits: &upstreamHits},
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	admin := newClient(t, ts.URL)
	code, body := admin.do("POST", "/api/auth/login", map[string]string{"username": "admin", "password": "admin-password-123"}, nil)
	expect(t, "admin login", code, 200, body)

	mockUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/my/account.json":
			_, _ = w.Write([]byte(`{"user":{"id":1,"login":"admin","admin":true,"firstname":"Sys","lastname":"Admin","mail":"admin@corp.local","status":1}}`))
		case r.URL.Path == "/jsonrpc":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":2}`))
		default:
			_, _ = w.Write([]byte(`{"status":1,"data":[],"info":"success"}`))
		}
	}))
	defer mockUp.Close()

	before := upstreamHits.Load()
	code, body = admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"service_url": ts.URL + "/builtin-adapters/tapd",
		"slug":        "tapd-guard",
		"config":      map[string]any{"base_url": mockUp.URL, "default_workspace_id": "39701375"},
		"secret":      "tok",
	}, nil)
	expect(t, "install tapd via guarded upstream", code, 201, body)
	afterTAPD := upstreamHits.Load()
	if afterTAPD <= before {
		t.Fatalf("expected built-in tapd outbound request to traverse server Upstream transport")
	}

	code, body = admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"service_url": ts.URL + "/builtin-adapters/redmine",
		"slug":        "redmine-guard",
		"config":      map[string]any{"base_url": mockUp.URL},
		"secret":      "key",
	}, nil)
	expect(t, "install redmine via guarded upstream", code, 201, body)
	afterRM := upstreamHits.Load()
	if afterRM <= afterTAPD {
		t.Fatalf("expected built-in redmine outbound request to traverse server Upstream transport")
	}

	code, body = admin.do("POST", "/api/admin/extensions/install", map[string]any{
		"service_url": ts.URL + "/builtin-adapters/odoo-erp",
		"slug":        "odoo-guard",
		"config":      map[string]any{"base_url": mockUp.URL, "database": "vast_odoo", "admin_login": "admin"},
		"secret":      "pass",
	}, nil)
	expect(t, "install odoo via guarded upstream", code, 201, body)
	if upstreamHits.Load() <= afterRM {
		t.Fatalf("expected built-in odoo outbound request to traverse server Upstream transport")
	}
}
