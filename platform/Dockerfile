# dsh-neigong 单镜像：前端构建后嵌进 Go 二进制，运行镜像里只有这一个文件。
#   docker build --build-arg VERSION=$(git describe --tags --always) -t dsh-neigong .

FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /src/web
RUN corepack enable
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
# 网页版应用和接入插件共用插件源码里的工作台渲染
COPY connect-plugin/src/ /src/connect-plugin/src/
RUN pnpm build

FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS server
ARG TARGETOS=linux
ARG TARGETARCH=amd64
COPY extensions/ /src/extensions/
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
COPY --from=web /src/web/dist/ ./internal/webui/build/
ARG VERSION=dev
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/dsh-neigong ./cmd/dsh-neigong

FROM alpine:3.22
LABEL org.opencontainers.image.title="DSH Neigong (内功台)" \
      org.opencontainers.image.description="Enterprise private AI agent control plane — connect every legacy system" \
      org.opencontainers.image.source="https://github.com/vibeinging/dsh-neigong" \
      org.opencontainers.image.url="https://vibeinging.github.io/dsh-neigong/" \
      org.opencontainers.image.licenses="LicenseRef-DSH-Neigong-Open-Source-License"
RUN apk add --no-cache ca-certificates tzdata \
 && adduser -D -H -u 10001 dsh-neigong \
 && mkdir -p /data && chown dsh-neigong /data
COPY --from=server /out/dsh-neigong /usr/local/bin/dsh-neigong
USER dsh-neigong
ENV DSH_NEIGONG_ADDR=0.0.0.0:8080 \
    DSH_NEIGONG_DATA_DIR=/data
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/dsh-neigong"]
