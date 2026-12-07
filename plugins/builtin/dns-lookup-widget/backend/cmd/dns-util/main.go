// Command dns-util answers the dns-lookup widget's exec route: it reads QUERY_STRING and prints the CGI header and
// JSON. It delegates to package run so mndwd's backend command can share the code.
package main

import (
	"os"

	"dns-lookup-widget/run"
)

func main() {
	os.Exit(run.Main(os.Args[1:]))
}
