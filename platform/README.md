# 内功台服务端（DSH Neigong Server）

企业 Agent 控制平面：把公司的模型、能力、连接、数据以受治理的方式下发给每位员工的
Agent（内功台 / DSH 兼容终端），推理在端侧，治理在服务端。

单一 Go 二进制 + 内嵌 React 管理台，PostgreSQL 数据库，
支持完全离线部署。

## 能力

- **模型网关**：OpenAI 兼容 `/v1`，多上游故障转移、按账号月度额度与可用模型
- **npm 私服**：内置插件仓库，逐版本审核、自动检查、上游镜像与离线包
- **能力中心**：技能 / 提示词 / 微应用 / 企业连接的版本、范围、审核与订阅
- **微应用**：人格 + 工作台（表格/看板/图表/表单），`/名字` 调用，可发布为网页
- **企业连接（MCP 网关）**：上游 MCP / OpenAPI 聚合到 `/mcp`，凭据服务端保管、
  逐工具授权、调用留痕，`ee_jwt` 向上游透传员工身份
- **身份与治理**：本地 / LDAP / OIDC / 飞书与企业微信通讯录全员自动对齐、RBAC、审计、运行时可编辑菜单、邀请码注册
- **国内 IM 零公网接入**：飞书长连接、钉钉 Stream、企业微信智能机器人（1 个企业机器人 + 全员个人号自动对齐，千人千面 L3 保权与写操作确认卡）
- **一条命令接入**：`curl -sSL <服务器>/setup.sh | sh` 设备码流程完成全部配置

## 构建

```bash
make build   # dist/dsh-neigong（需要 go 1.27、node 22、corepack pnpm）
make test    # Go 测试（需要 DSH_NEIGONG_TEST_DSN）
make e2e     # Playwright 端到端（需要已启动的服务与 ADMIN_PW）
```

## 部署

见 `deploy/`（compose / systemd / 离线包）。

## 版权与开源协议

采用 [DSH Neigong Open Source License](LICENSE)（基于 Apache-2.0 附加商业限制条款：个人与企业内部自用免费，禁换皮转售与对外商业多租户托管），上游归属与修改说明见 [NOTICE](NOTICE)。

感谢 [dsh-ee](https://github.com/hikariming/dsh-ee) 提供服务端实现基础，感谢 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 提供兼容的 Agent 与插件生态。上游版权和许可证保留，技术包名与协议标识用于兼容。
