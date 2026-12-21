package main

import (
	"fmt"
	"io"

	odooadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/odoo-erp-adapter/adapter"
	redmineadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/redmine-adapter/adapter"
	tapdadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/tapd-adapter/adapter"
)

const cliAdapterUsage = `用法：
  dsh-neigong adapter <tapd|odoo-erp|redmine> [参数...]

说明：
  以独立进程方式运行内置的官方企业系统适配器（适用于跨网段/DMZ 隔离部署）。
  单机部署可直接在内功台「连接 → 官方内置企业系统连接器」中零额外进程一键接入（/builtin-adapters/*）。

示例：
  dsh-neigong adapter tapd -listen 127.0.0.1:9105 -ent-url http://127.0.0.1:8080
  dsh-neigong adapter odoo-erp -listen 127.0.0.1:9106 -issuer http://127.0.0.1:8080
  dsh-neigong adapter redmine -addr 127.0.0.1:9101
`

func cliAdapter(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprint(stdout, cliAdapterUsage)
		return 0
	}
	var err error
	switch args[0] {
	case "tapd":
		err = tapdadapter.RunCLI(args[1:])
	case "odoo-erp", "odoo":
		err = odooadapter.RunCLI(args[1:])
	case "redmine":
		err = redmineadapter.RunCLI(args[1:])
	default:
		fmt.Fprintf(stderr, "未知的内置适配器：%s\n\n%s", args[0], cliAdapterUsage)
		return 2
	}
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}
