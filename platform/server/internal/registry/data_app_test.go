package registry

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestOfficialDataAppPassesRegistryCheck 确保官方智能问数台插件（@dsh-neigong/data-app）
// 打包后 100% 通过内置私服全部静态安检，且内嵌 tarball SHA-256 与严选目录一致。
func TestOfficialDataAppPassesRegistryCheck(t *testing.T) {
	root := filepath.Join("..", "..", "..", "extensions", "official", "data-app")
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)

	allowedTop := map[string]bool{
		"package.json":     true,
		"cordis.patch.yml": true,
		"index.js":         true,
		"client.js":        true,
		"LICENSE":          true,
		"README.md":        true,
		"lib":              true,
	}

	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(root, p)
		if err != nil || rel == "." {
			return err
		}
		top := strings.Split(filepath.ToSlash(rel), "/")[0]
		if !allowedTop[top] {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		hdr := &tar.Header{
			Name: "package/" + filepath.ToSlash(rel),
			Mode: 0o644,
			Size: int64(len(raw)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err = tw.Write(raw)
		return err
	})
	if err != nil {
		t.Fatalf("打包 data-app 失败：%v", err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}

	info, err := InspectTarball(bytes.NewReader(buf.Bytes()))
	if err != nil {
		t.Fatalf("InspectTarball 失败：%v", err)
	}
	m, err := ParseManifest(info.PackageJSON)
	if err != nil {
		t.Fatalf("ParseManifest 失败：%v", err)
	}
	if !m.IsPlugin {
		t.Fatalf("@dsh-neigong/data-app 必须识别为 DSH 插件")
	}
	items := Check(m, info, int64(buf.Len()), []string{"@dsh-neigong"})
	if len(items) == 0 {
		t.Fatalf("扫描结果为空")
	}
	for _, it := range items {
		if it.Level != LevelPass {
			t.Errorf("私服安检项 %q 未通过（level=%s, params=%v）", it.Key, it.Level, it.Params)
		}
	}

	// 验证内嵌 tarball 与严选市场索引一致
	rawTgz, ver, ok := EmbeddedOfficialTarball(OfficialDataAppName, OfficialDataAppVersion)
	if !ok || ver != OfficialDataAppVersion || len(rawTgz) == 0 {
		t.Fatalf("EmbeddedOfficialTarball 未返回 %s@%s", OfficialDataAppName, OfficialDataAppVersion)
	}
	plugins, _, err := EmbeddedNeigongPlugins()
	if err != nil {
		t.Fatalf("EmbeddedNeigongPlugins 失败：%v", err)
	}
	var matched *FeedPlugin
	for i := range plugins {
		if plugins[i].Name == OfficialDataAppName {
			matched = &plugins[i]
			break
		}
	}
	if matched == nil {
		t.Fatalf("neigong-market 索引缺少 %s", OfficialDataAppName)
	}
	sum := sha256.Sum256(rawTgz)
	if hex.EncodeToString(sum[:]) != matched.AuditSHA256 {
		t.Fatalf("内嵌 tarball SHA-256 %x 与索引 %s 不一致", sum, matched.AuditSHA256)
	}
}
