// Package run provides the dns-lookup-widget backend entry point shared by the standalone
// cmd/dns-util binary and mndwd's "mndwd backend dns-util" command.
package run

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"time"

	"dns-lookup-widget/internal/lookup"
)

// Main answers one exec-route request and returns the process exit code. The daemon passes the request in
// QUERY_STRING and reads the CGI header block and JSON body from stdout; every outcome, failures included, is a
// JSON answer with exit code 0 because a non-zero exit becomes a 502. args is unused: the route runs the command
// without arguments.
func Main([]string) int {
	return serve(os.Stdout, os.Getenv("QUERY_STRING"), net.DefaultResolver, lookup.DefaultTimeout)
}

func serve(out io.Writer, rawQuery string, resolver lookup.Resolver, timeout time.Duration) int {
	// The route is GET-only, so the daemon never runs this command for another method.
	query, err := url.ParseQuery(rawQuery)

	// ParseQuery returns the pairs it could decode together with the first error. A malformed pair of another
	// parameter must not fail the request; a malformed hostname pair is dropped, so Has reports it missing.
	if err != nil && !query.Has("hostname") {
		write(out, lookup.Result{
			Success: false,
			Error:   "INVALID_HOSTNAME_ENCODING",
			Message: "query is not valid URL encoding",
		})

		return 0
	}

	write(out, lookup.Resolve(context.Background(), resolver, query.Get("hostname"), timeout))

	return 0
}

func write(out io.Writer, result lookup.Result) {
	body, err := json.Marshal(result)
	if err != nil {
		body = []byte(fmt.Sprintf("{\"success\":false,\"error\":\"ENCODE_FAILED\",\"message\":%q}", err.Error()))
	}

	_, _ = fmt.Fprintf(out, "Content-Type: application/json\r\n\r\n%s\n", body)
}
