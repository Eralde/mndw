// Command terminal-backend is the standalone terminal-page backend binary. It delegates to package run, which mndwd
// also uses for the built-in plugin.
package main

import (
	"os"

	"terminal-page/run"
)

func main() {
	os.Exit(run.Main(os.Args[1:]))
}
