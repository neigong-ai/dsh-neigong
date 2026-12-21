package main

import (
	"log"
	"os"

	odooadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/odoo-erp-adapter/adapter"
)

func main() {
	if err := odooadapter.RunCLI(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
