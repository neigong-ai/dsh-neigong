package main

import (
	"log"
	"os"

	redmineadapter "github.com/vibeinging/dsh-neigong/platform/extensions/official/redmine-adapter/adapter"
)

func main() {
	if err := redmineadapter.RunCLI(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
