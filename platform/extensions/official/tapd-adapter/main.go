package main

import (
	"log"
	"os"

	tapdadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/tapd-adapter/adapter"
)

func main() {
	if err := tapdadapter.RunCLI(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
