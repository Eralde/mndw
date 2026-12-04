// Package lookup resolves hostnames for the dns-lookup widget and maps failures to stable result codes such as
// NXDOMAIN and TIMEOUT. The widget's run entry point calls Resolve.
package lookup

import (
	"context"
	"errors"
	"net"
	"strings"
	"time"
)

// DefaultTimeout bounds one lookup (addresses and CNAME together); the daemon would otherwise let a stuck
// resolver hold the request until its 30 s exec timeout.
const DefaultTimeout = 5 * time.Second

// Resolver is the part of *net.Resolver that Resolve needs, so tests can answer without a network.
type Resolver interface {
	LookupHost(ctx context.Context, host string) ([]string, error)
	LookupCNAME(ctx context.Context, host string) (string, error)
}

// Resolve validates hostname and looks it up through resolver, giving up after timeout.
func Resolve(ctx context.Context, resolver Resolver, hostname string, timeout time.Duration) Result {
	if hostname == "" {
		return Result{
			Success: false,
			Error:   "MISSING_HOSTNAME",
			Message: "query parameter hostname is required",
		}
	}

	if !ValidHostname(hostname) {
		return Result{
			Success:  false,
			Error:    "INVALID_HOSTNAME",
			Message:  "hostname must be an ASCII DNS name",
			Hostname: hostname,
		}
	}

	start := time.Now()

	ctx, cancel := context.WithTimeout(ctx, timeout)

	defer cancel()

	result := resolve(ctx, resolver, hostname)

	result.DurationMs = float64(time.Since(start)) / float64(time.Millisecond)

	return result
}

func resolve(ctx context.Context, resolver Resolver, hostname string) Result {
	addrs, err := resolver.LookupHost(ctx, hostname)
	if err != nil {
		return failure(ctx, err, hostname)
	}

	cname := ""

	// An IP literal has no CNAME. A name that resolves to addresses but has no CNAME data is not a failure; a
	// timeout or any other resolver error is, so it is not swallowed.
	if net.ParseIP(hostname) == nil {
		cname, err = resolver.LookupCNAME(ctx, hostname)
		if err != nil {
			if !isNotFound(err) {
				return failure(ctx, err, hostname)
			}

			cname = ""
		}
	}

	// The resolver answers with the canonical name, which is the query itself (plus the root dot) when there is no
	// CNAME record.
	if strings.EqualFold(strings.TrimSuffix(cname, "."), strings.TrimSuffix(hostname, ".")) {
		cname = ""
	}

	return Result{
		Success:   true,
		Hostname:  hostname,
		Addresses: addrs,
		Cname:     cname,
	}
}

func failure(ctx context.Context, err error, hostname string) Result {
	if isNotFound(err) {
		return Result{
			Success:  false,
			Error:    "NXDOMAIN",
			Message:  "hostname not found",
			Hostname: hostname,
		}
	}

	var dnsErr *net.DNSError

	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) ||
		(errors.As(err, &dnsErr) && dnsErr.IsTimeout) {
		return Result{
			Success:  false,
			Error:    "TIMEOUT",
			Message:  "DNS lookup timed out",
			Hostname: hostname,
		}
	}

	return Result{
		Success:  false,
		Error:    "LOOKUP_FAILED",
		Message:  err.Error(),
		Hostname: hostname,
	}
}

func isNotFound(err error) bool {
	var dnsErr *net.DNSError

	return errors.As(err, &dnsErr) && dnsErr.IsNotFound
}
