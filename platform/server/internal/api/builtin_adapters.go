package api

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"time"

	odooadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/odoo-erp-adapter/adapter"
	redmineadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/redmine-adapter/adapter"
	tapdadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/tapd-adapter/adapter"
	sdk "github.com/vibeinging/dsh-neigong/platform/extensions/sdk-go"
)

const builtinJWKSBaseURL = "http://dsh-neigong.internal"

// builtinJWKSTransport intercepts JWKS fetches for in-process official adapters and routes them
// directly to s.handleEEJWKS in memory, avoiding loopback HTTP/TLS/proxy deadlocks while still
// performing full cryptographic RS256 ee_jwt verification on every call.
type builtinJWKSTransport struct {
	s    *Server
	base http.RoundTripper
}

func (t *builtinJWKSTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL != nil && req.URL.Host == "dsh-neigong.internal" && req.URL.Path == "/.well-known/jwks.json" {
		w := newMemResponseWriter()
		t.s.handleJWKS(w, req)
		return w.result(req), nil
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(req)
}

type memResponseWriter struct {
	header http.Header
	code   int
	body   bytes.Buffer
}

func newMemResponseWriter() *memResponseWriter {
	return &memResponseWriter{header: make(http.Header)}
}

func (w *memResponseWriter) Header() http.Header { return w.header }

func (w *memResponseWriter) WriteHeader(statusCode int) {
	if w.code == 0 {
		w.code = statusCode
	}
}

func (w *memResponseWriter) Write(p []byte) (int, error) {
	if w.code == 0 {
		w.code = http.StatusOK
	}
	return w.body.Write(p)
}

func (w *memResponseWriter) result(req *http.Request) *http.Response {
	code := w.code
	if code == 0 {
		code = http.StatusOK
	}
	return &http.Response{
		StatusCode:    code,
		Status:        http.StatusText(code),
		Proto:         "HTTP/1.1",
		ProtoMajor:    1,
		ProtoMinor:    1,
		Header:        w.header.Clone(),
		Body:          io.NopCloser(bytes.NewReader(w.body.Bytes())),
		ContentLength: int64(w.body.Len()),
		Request:       req,
	}
}

type builtinAdapterEntry struct {
	Slug        string
	ExtensionID string
	Mode        string
	Handler     http.Handler
}

// builtinAdaptersHandler mounts the official Go enterprise adapters in-process under
// /builtin-adapters/<slug>/ so single-binary deployments require zero extra adapter daemons.
func (s *Server) builtinAdaptersHandler() http.Handler {
	upstreamTransport := http.DefaultTransport
	if s.upstream != nil && s.upstream.Transport != nil {
		upstreamTransport = s.upstream.Transport
	}
	sdkOpts := sdk.Options{
		EntEEURL: builtinJWKSBaseURL,
		HTTP: &http.Client{
			Timeout:   25 * time.Second,
			Transport: &builtinJWKSTransport{s: s, base: upstreamTransport},
		},
	}
	odooHC := &http.Client{
		Timeout:   20 * time.Second,
		Transport: upstreamTransport,
	}

	entries := []builtinAdapterEntry{
		{
			Slug:        "tapd",
			ExtensionID: "official/tapd",
			Mode:        "shared",
			Handler:     tapdadapter.Build("official/tapd", "shared", sdkOpts).Handler(),
		},
		{
			Slug:        "tapd-personal",
			ExtensionID: "official/tapd-personal",
			Mode:        "user_secret",
			Handler:     tapdadapter.Build("official/tapd-personal", "user_secret", sdkOpts).Handler(),
		},
		{
			Slug:        "odoo-erp",
			ExtensionID: "official/odoo-erp",
			Mode:        "shared",
			Handler:     odooadapter.Build("official/odoo-erp", sdkOpts, odooHC).Handler(),
		},
		{
			Slug:        "redmine",
			ExtensionID: "official/redmine",
			Mode:        "shared",
			Handler:     redmineadapter.Build("official/redmine", "shared", 15*time.Second, sdkOpts).Handler(),
		},
		{
			Slug:        "redmine-personal",
			ExtensionID: "official/redmine-personal",
			Mode:        "user_secret",
			Handler:     redmineadapter.Build("official/redmine-personal", "user_secret", 15*time.Second, sdkOpts).Handler(),
		},
	}

	mux := http.NewServeMux()
	catalog := make([]map[string]string, 0, len(entries))
	for _, entry := range entries {
		prefix := "/builtin-adapters/" + entry.Slug
		mux.Handle(prefix+"/", http.StripPrefix(prefix, entry.Handler))
		catalog = append(catalog, map[string]string{
			"slug":         entry.Slug,
			"extension_id": entry.ExtensionID,
			"mode":         entry.Mode,
			"service_path": prefix,
			"manifest":     prefix + extManifestPath,
		})
	}
	mux.HandleFunc("/builtin-adapters/", func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimSuffix(r.URL.Path, "/")
		if p == "/builtin-adapters" {
			writeJSON(w, http.StatusOK, map[string]any{"adapters": catalog})
			return
		}
		writeErr(w, http.StatusNotFound, "内置适配器不存在")
	})
	return mux
}
