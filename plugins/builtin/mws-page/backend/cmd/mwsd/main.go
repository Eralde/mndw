// Command mwsd is the standalone mws-page backend binary. It delegates to package run, which mndwd also uses for the
// built-in plugin.
package main

import (
	"os"

	"mws-page/run"
)

func main() {
	os.Exit(run.Main(os.Args[1:]))
}
