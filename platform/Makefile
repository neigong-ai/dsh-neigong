# dsh-neigong 构建入口。产物都在 dist/。
#
#   make build              前端 + 嵌入前端的单文件服务端（本机平台）
#   make legacy-probe       测试并打包官方老系统勘测插件 @dsh-neigong/legacy-probe（产出到 dist/）
#   make data-app           测试并打包官方智能问数台插件 @dsh-neigong/data-app（产出到 dist/）
#   make adapters           测试并编译官方企业系统 Go 适配器（tapd / odoo-erp / redmine，产出到 dist/）
#   make remote-ssh         测试并打包官方远程 SSH 插件 @dsh-neigong/remote-ssh（产出到 dist/）
#   make release            linux/amd64 与 linux/arm64 两个静态二进制
#   make test               Go 集成测试（需要 DSH_NEIGONG_TEST_DSN）
#   make e2e                浏览器端到端测试（需要已启动的服务与 ADMIN_PW）
#   make image              docker 镜像 dsh-neigong:$(VERSION)
#   make bundle ARCH=amd64  离线安装包（镜像 + compose + 安装脚本）

VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
GO      ?= go
PNPM    ?= pnpm
LDFLAGS := -s -w -X main.version=$(VERSION)
EMBED   := server/internal/webui/build

.PHONY: web plugin embed build legacy-probe data-app adapters remote-ssh release test e2e image bundle clean

web:
	cd web && $(PNPM) install --frozen-lockfile && $(PNPM) build

plugin:
	cd connect-plugin && npm ci --no-audit --no-fund && npm run build && npm test

# 把 web/dist 换进嵌入目录；保留目录里的 .gitignore
embed: plugin
	$(MAKE) web
	find $(EMBED) -mindepth 1 ! -name .gitignore -exec rm -rf {} +
	cp -R web/dist/. $(EMBED)/

build: embed
	mkdir -p dist
	cd server && CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o ../dist/dsh-neigong ./cmd/dsh-neigong
	@echo "dist/dsh-neigong ($(VERSION))"

legacy-probe:
	mkdir -p dist
	cd extensions/official/legacy-probe && npm test
	@set -e; file=$$(cd extensions/official/legacy-probe && npm pack --silent --pack-destination ../../../dist); \
		node ../neigong-market/scripts/audit-build.mjs --embedded @dsh-neigong/legacy-probe "dist/$$file"; \
		cd dist && shasum -a 256 "$$file" > dsh-neigong-legacy-probe.sha256
	@cat dist/dsh-neigong-legacy-probe.sha256

data-app:
	mkdir -p dist
	cd extensions/official/data-app && npm test
	@set -e; file=$$(cd extensions/official/data-app && npm pack --silent --pack-destination ../../../dist); \
		node ../neigong-market/scripts/audit-build.mjs --embedded @dsh-neigong/data-app "dist/$$file"; \
		cd dist && shasum -a 256 "$$file" > dsh-neigong-data-app.sha256
	@cat dist/dsh-neigong-data-app.sha256

adapters:
	mkdir -p dist
	for dir in tapd-adapter odoo-erp-adapter redmine-adapter; do \
		(cd extensions/official/$$dir && CGO_ENABLED=0 $(GO) test ./... && CGO_ENABLED=0 $(GO) build -trimpath -o ../../../dist/$$dir .) || exit 1; \
	done
	@ls -lh dist/tapd-adapter dist/odoo-erp-adapter dist/redmine-adapter

remote-ssh:
	mkdir -p dist
	cd extensions/official/remote-ssh && npm test && npm pack --pack-destination ../../../dist
	cp dist/dsh-neigong-remote-ssh-*.tgz server/internal/registry/official_remote_ssh.tgz
	cd dist && shasum -a 256 dsh-neigong-remote-ssh-*.tgz > dsh-neigong-remote-ssh.sha256
	@cat dist/dsh-neigong-remote-ssh.sha256

release: embed
	mkdir -p dist
	for arch in amd64 arm64; do \
	  (cd server && CGO_ENABLED=0 GOOS=linux GOARCH=$$arch $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o ../dist/dsh-neigong-linux-$$arch ./cmd/dsh-neigong) || exit 1; \
	done

test:
	cd server && $(GO) vet ./... && $(GO) test ./...

e2e:
	cd e2e && npm ci --no-audit --no-fund && node run.mjs

image:
	docker build --build-arg VERSION=$(VERSION) -t dsh-neigong:$(VERSION) .

bundle:
	deploy/make-bundle.sh $(VERSION) $(or $(ARCH),amd64)

clean:
	rm -rf dist web/dist
	find $(EMBED) -mindepth 1 ! -name .gitignore -exec rm -rf {} +
