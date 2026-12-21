package registry

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"
)

// DefaultOfficialMarketURL 是官方托管的独立严选市场根地址（仅在管理员显式启用绑定时访问）。
const DefaultOfficialMarketURL = "https://market.neigong.mediaprogram.cn"

// DefaultOfficialMarketNPMURL 是官方独立严选市场的标准只读 npm 源地址。
const DefaultOfficialMarketNPMURL = DefaultOfficialMarketURL + "/npm"

// EmbeddedNeigongMarketURL 表示直接从服务端内嵌的 neigong-market 严选快照提供目录。
const EmbeddedNeigongMarketURL = "embedded://neigong-market"

//go:embed neigong_market_index.json
var embeddedNeigongMarketIndex []byte

//go:embed neigong_market_packs.json
var embeddedNeigongMarketPacks []byte

//go:embed official_legacy_probe.tgz
var embeddedLegacyProbeTarball []byte

//go:embed official_remote_ssh.tgz
var embeddedRemoteSSHTarball []byte

//go:embed official_data_app.tgz
var embeddedDataAppTarball []byte

const (
	// OfficialLegacyProbeName 为服务端内嵌的 L3 官方老系统勘测插件包名。
	OfficialLegacyProbeName = "@dsh-neigong/legacy-probe"
	// OfficialLegacyProbeVersion 为服务端内嵌的 L3 官方老系统勘测插件版本。
	OfficialLegacyProbeVersion = "0.1.0"
	// OfficialRemoteSSHName 为服务端内嵌的 L3 官方远程 SSH 工作区插件包名。
	OfficialRemoteSSHName = "@dsh-neigong/remote-ssh"
	// OfficialRemoteSSHVersion 为服务端内嵌的 L3 官方远程 SSH 工作区插件版本。
	OfficialRemoteSSHVersion = "0.1.0"
	// OfficialDataAppName 为服务端内嵌的 L1 官方智能问数台原生应用插件包名（纯标准 MCP 驱动，零外部依赖）。
	OfficialDataAppName = "@dsh-neigong/data-app"
	// OfficialDataAppVersion 为服务端内嵌的 L1 官方智能问数台原生应用插件版本。
	OfficialDataAppVersion = "0.2.0"
)

// EmbeddedOfficialTarball 返回服务端随二进制内嵌的官方插件 tarball（纯离线可用，不依赖外网 npm）。
func EmbeddedOfficialTarball(name, version string) ([]byte, string, bool) {
	if name == OfficialLegacyProbeName && (version == "" || version == OfficialLegacyProbeVersion) {
		return embeddedLegacyProbeTarball, OfficialLegacyProbeVersion, true
	}
	if name == OfficialRemoteSSHName && (version == "" || version == OfficialRemoteSSHVersion) {
		return embeddedRemoteSSHTarball, OfficialRemoteSSHVersion, true
	}
	if name == OfficialDataAppName && (version == "" || version == OfficialDataAppVersion) {
		return embeddedDataAppTarball, OfficialDataAppVersion, true
	}
	return nil, "", false
}

// AllEmbeddedOfficialNames 判断给定包名列表是否全部为服务端内嵌的 L3 官方包（纯离线可直接导入）。
func AllEmbeddedOfficialNames(names []string, version string) bool {
	if len(names) == 0 {
		return false
	}
	for _, n := range names {
		if _, _, ok := EmbeddedOfficialTarball(n, version); !ok {
			return false
		}
	}
	return true
}

// LocalizedText 表示中英双语展示文案。
type LocalizedText struct {
	Zh string `json:"zh"`
	En string `json:"en"`
}

// MarketIndustry 描述 neigong-market 的行业场景分类。
type MarketIndustry struct {
	ID      string        `json:"id"`
	Label   LocalizedText `json:"label"`
	Tagline LocalizedText `json:"tagline"`
}

// MarketPack 描述面向某一行业的推荐一键装机插件包。
type MarketPack struct {
	ID        string        `json:"id"`
	Industry  string        `json:"industry"`
	Title     LocalizedText `json:"title"`
	Summary   LocalizedText `json:"summary"`
	Tier      string        `json:"tier,omitempty"`
	Plugins   []string      `json:"plugins"`
	Templates []string      `json:"templates,omitempty"`
	Skills    []string      `json:"skills,omitempty"`
	Locked    bool          `json:"locked,omitempty"`
}

// MarketBinding 描述企业服务端与外部独立 neigong-market 市场的绑定关系。
// 默认 Mode 为 "unbound"：零外呼，仅使用随二进制内嵌的严选快照与本地导入。
type MarketBinding struct {
	Mode                 string `json:"mode"` // unbound | official | custom
	URL                  string `json:"url"`
	Token                string `json:"-"` // 严禁直接序列化到只读设置接口
	AutoCheckRevocations bool   `json:"auto_check_revocations"`
	ReportInstalls       bool   `json:"report_installs"`
}

// EffectiveURL 返回当前绑定对应的远端市场根地址；unbound 时返回空串。
func (b MarketBinding) EffectiveURL() string {
	switch b.Mode {
	case "official":
		if u := strings.TrimRight(strings.TrimSpace(b.URL), "/"); u != "" {
			return u
		}
		return DefaultOfficialMarketURL
	case "custom":
		return strings.TrimRight(strings.TrimSpace(b.URL), "/")
	default:
		return ""
	}
}

// RemoteMarketManifest 描述远端 neigong-market /manifest.json 返回体。
type RemoteMarketManifest struct {
	SchemaVersion int               `json:"schemaVersion"`
	Service       string            `json:"service"`
	Version       string            `json:"version"`
	Name          LocalizedText     `json:"name"`
	Description   LocalizedText     `json:"description"`
	GeneratedAt   string            `json:"generatedAt"`
	Endpoints     map[string]string `json:"endpoints"`
	Counts        map[string]int    `json:"counts"`
	Binding       struct {
		Bound       bool   `json:"bound"`
		OrgName     string `json:"orgName,omitempty"`
		TokenName   string `json:"tokenName,omitempty"`
		TokenPrefix string `json:"tokenPrefix,omitempty"`
		Tier        string `json:"tier"`
	} `json:"binding"`
}

// MarketTemplateItem 描述远端 /templates.json 中的一条微应用模板。
type MarketTemplateItem struct {
	Slug           string          `json:"slug"`
	Title          LocalizedText   `json:"title"`
	Description    LocalizedText   `json:"description"`
	Rationale      LocalizedText   `json:"rationale"`
	Author         string          `json:"author"`
	Industries     []string        `json:"industries"`
	Trust          string          `json:"trust"`
	Tier           string          `json:"tier"`
	OfflineReady   bool            `json:"offlineReady"`
	Featured       bool            `json:"featured"`
	Score          int             `json:"score"`
	Version        string          `json:"version"`
	SHA256         string          `json:"sha256"`
	Locked         bool            `json:"locked"`
	DownloadsCount int64           `json:"downloadsCount"`
	InstallsCount  int64           `json:"installsCount"`
	DownloadURL    string          `json:"downloadUrl"`
	EntApp         json.RawMessage `json:"entApp,omitempty"`
}

// MarketSkillItem 描述远端 /skills.json 中的一条企业技能。
type MarketSkillItem struct {
	Slug           string          `json:"slug"`
	Title          LocalizedText   `json:"title"`
	Description    LocalizedText   `json:"description"`
	Rationale      LocalizedText   `json:"rationale"`
	Author         string          `json:"author"`
	Industries     []string        `json:"industries"`
	Trust          string          `json:"trust"`
	Tier           string          `json:"tier"`
	OfflineReady   bool            `json:"offlineReady"`
	Featured       bool            `json:"featured"`
	Score          int             `json:"score"`
	Version        string          `json:"version"`
	SHA256         string          `json:"sha256"`
	Locked         bool            `json:"locked"`
	DownloadsCount int64           `json:"downloadsCount"`
	InstallsCount  int64           `json:"installsCount"`
	DownloadURL    string          `json:"downloadUrl"`
	Spec           json.RawMessage `json:"spec,omitempty"`
}

// MarketRevocation 描述远端 /revocations.json 中的安全吊销/黑名单条目。
type MarketRevocation struct {
	ID           int64  `json:"id"`
	Kind         string `json:"kind"`
	Slug         string `json:"slug"`
	VersionRange string `json:"versionRange"`
	Severity     string `json:"severity"`
	Reason       string `json:"reason"`
	CreatedAt    string `json:"createdAt"`
}

// NeigongPacksBundle 为内嵌的行业分类与推荐装机包清单。
type NeigongPacksBundle struct {
	SchemaVersion int              `json:"schemaVersion"`
	GeneratedAt   string           `json:"generatedAt"`
	Industries    []MarketIndustry `json:"industries"`
	Packs         []MarketPack     `json:"packs"`
}

var (
	neigongPacksOnce   sync.Once
	neigongPacksCached NeigongPacksBundle

	neigongIndexOnce    sync.Once
	neigongIndexCached  []FeedPlugin
	neigongIndexAt      time.Time
	neigongIndexErr     error
)

// EmbeddedNeigongPacks 返回内嵌的 neigong-market 行业分类与装机包配置。
func EmbeddedNeigongPacks() NeigongPacksBundle {
	neigongPacksOnce.Do(func() {
		_ = json.Unmarshal(embeddedNeigongMarketPacks, &neigongPacksCached)
	})
	return NeigongPacksBundle{
		SchemaVersion: neigongPacksCached.SchemaVersion,
		GeneratedAt:   neigongPacksCached.GeneratedAt,
		Industries:    slices.Clone(neigongPacksCached.Industries),
		Packs:         slices.Clone(neigongPacksCached.Packs),
	}
}

// EmbeddedNeigongPlugins 返回内嵌的 neigong-market 严选插件目录（Format 1，已做 tarball 静态安检与 SHA-256 锁定）。
func EmbeddedNeigongPlugins() ([]FeedPlugin, time.Time, error) {
	neigongIndexOnce.Do(func() {
		neigongIndexCached, neigongIndexAt, neigongIndexErr = parseIndexReader(
			bytes.NewReader(embeddedNeigongMarketIndex),
			"neigong-market",
			"内功台严选",
		)
	})
	if neigongIndexErr != nil {
		return nil, time.Time{}, neigongIndexErr
	}
	return slices.Clone(neigongIndexCached), neigongIndexAt, nil
}

func (s *Service) doMarketGet(ctx context.Context, target, token string, maxBytes int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "dsh-neigong")
	if tok := strings.TrimSpace(token); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := s.up.hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		var errDoc struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(body, &errDoc) == nil && errDoc.Error != "" {
			return nil, fmt.Errorf("市场返回 %d：%s", resp.StatusCode, errDoc.Error)
		}
		return nil, fmt.Errorf("市场返回 HTTP %d", resp.StatusCode)
	}
	return body, nil
}

// FetchMarketManifest 请求远端独立市场的 /manifest.json 并测量耗时。
func (s *Service) FetchMarketManifest(ctx context.Context, baseURL, token string) (*RemoteMarketManifest, time.Duration, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		return nil, 0, fmt.Errorf("市场地址不能为空")
	}
	start := time.Now()
	body, err := s.doMarketGet(ctx, baseURL+"/manifest.json", token, 4<<20)
	if err != nil {
		return nil, time.Since(start), err
	}
	var man RemoteMarketManifest
	if err := json.Unmarshal(body, &man); err != nil {
		return nil, time.Since(start), fmt.Errorf("manifest.json 格式错误：%w", err)
	}
	return &man, time.Since(start), nil
}

// FetchMarketPacks 拉取远端 /packs.json（行业分类与装机包）。
func (s *Service) FetchMarketPacks(ctx context.Context, baseURL, token string) (*NeigongPacksBundle, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	body, err := s.doMarketGet(ctx, baseURL+"/packs.json", token, 8<<20)
	if err != nil {
		return nil, err
	}
	var bundle NeigongPacksBundle
	if err := json.Unmarshal(body, &bundle); err != nil {
		return nil, fmt.Errorf("packs.json 格式错误：%w", err)
	}
	return &bundle, nil
}

// FetchMarketTemplates 拉取远端 /templates.json。
func (s *Service) FetchMarketTemplates(ctx context.Context, baseURL, token string) ([]MarketTemplateItem, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	body, err := s.doMarketGet(ctx, baseURL+"/templates.json", token, 32<<20)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Templates []MarketTemplateItem `json:"templates"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("templates.json 格式错误：%w", err)
	}
	return doc.Templates, nil
}

// FetchMarketSkills 拉取远端 /skills.json。
func (s *Service) FetchMarketSkills(ctx context.Context, baseURL, token string) ([]MarketSkillItem, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	body, err := s.doMarketGet(ctx, baseURL+"/skills.json", token, 16<<20)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Skills []MarketSkillItem `json:"skills"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("skills.json 格式错误：%w", err)
	}
	return doc.Skills, nil
}

// FetchMarketRevocations 拉取远端 /revocations.json。
func (s *Service) FetchMarketRevocations(ctx context.Context, baseURL, token string) ([]MarketRevocation, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	body, err := s.doMarketGet(ctx, baseURL+"/revocations.json", token, 8<<20)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Items []MarketRevocation `json:"items"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("revocations.json 格式错误：%w", err)
	}
	return doc.Items, nil
}

// FetchMarketTemplateFile 从远端下载指定模板的 .ent-app.json 原始字节。
func (s *Service) FetchMarketTemplateFile(ctx context.Context, baseURL, token, slug string) ([]byte, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	return s.doMarketGet(ctx, baseURL+"/downloads/templates/"+url.PathEscape(slug), token, 16<<20)
}

// FetchMarketSkillFile 从远端下载指定技能的 spec JSON 原始字节。
func (s *Service) FetchMarketSkillFile(ctx context.Context, baseURL, token, slug string) ([]byte, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	return s.doMarketGet(ctx, baseURL+"/downloads/skills/"+url.PathEscape(slug), token, 8<<20)
}
