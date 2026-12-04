// Command dns-util is the dns-lookup widget's CLI; it resolves one hostname and prints a JSON result. It delegates to
// package run so mndwd's backend command can share the code.
package main

import (
	"os"

	"dns-lookup-widget/run"
)

func main() {
	os.Exit(run.Main(os.Args[1:]))
}
