package lookup

import (
	"context"
	"errors"
	"net"
	"reflect"
	"strings"
	"testing"
	"time"
)

type fakeResolver struct {
	hosts func(ctx context.Context, host string) ([]string, error)
	cname func(ctx context.Context, host string) (string, error)
}

func (f fakeResolver) LookupHost(ctx context.Context, host string) ([]string, error) {
	return f.hosts(ctx, host)
}

func (f fakeResolver) LookupCNAME(ctx context.Context, host string) (string, error) {
	return f.cname(ctx, host)
}

func answer(addrs []string, cname string) fakeResolver {
	return fakeResolver{
		hosts: func(context.Context, string) ([]string, error) { return addrs, nil },
		cname: func(context.Context, string) (string, error) { return cname, nil },
	}
}

func failHost(err error) fakeResolver {
	return fakeResolver{
		hosts: func(context.Context, string) ([]string, error) { return nil, err },
		cname: func(context.Context, string) (string, error) { return "", nil },
	}
}

// blocked waits for its context to end, like a resolver whose server never answers.
func blocked() fakeResolver {
	return fakeResolver{
		hosts: func(ctx context.Context, host string) ([]string, error) {
			<-ctx.Done()

			return nil, &net.DNSError{Err: "i/o timeout", Name: host, IsTimeout: true}
		},
		cname: func(context.Context, string) (string, error) { return "", nil },
	}
}

func TestResolve(t *testing.T) {
	t.Parallel()

	cnameFailure := answer([]string{"10.0.0.1"}, "")
	cnameFailure.cname = func(context.Context, string) (string, error) {
		return "", errors.New("cname backend down")
	}

	cnameNoData := answer([]string{"10.0.0.1"}, "")
	cnameNoData.cname = func(_ context.Context, host string) (string, error) {
		return "", &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
	}

	cnameBlocked := answer([]string{"10.0.0.1"}, "")
	cnameBlocked.cname = func(ctx context.Context, host string) (string, error) {
		<-ctx.Done()

		return "", &net.DNSError{Err: "i/o timeout", Name: host, IsTimeout: true}
	}

	ipLiteral := answer([]string{"1.1.1.1"}, "")
	ipLiteral.cname = func(_ context.Context, host string) (string, error) {
		t.Errorf("LookupCNAME called for IP literal %q", host)

		return "", nil
	}

	tests := []struct {
		name     string
		resolver Resolver
		hostname string
		want     Result
	}{
		{
			name:     "addresses and a distinct CNAME",
			resolver: answer([]string{"10.0.0.1", "10.0.0.2"}, "target.example.net."),
			hostname: "www.example.net",
			want: Result{
				Success: true, Hostname: "www.example.net", Addresses: []string{"10.0.0.1", "10.0.0.2"},
				Cname: "target.example.net.",
			},
		},
		{
			name:     "canonical name equal to the query is not a CNAME",
			resolver: answer([]string{"10.0.0.1"}, "Example.NET."),
			hostname: "example.net",
			want:     Result{Success: true, Hostname: "example.net", Addresses: []string{"10.0.0.1"}},
		},
		{
			name:     "IP literal skips the CNAME lookup",
			resolver: ipLiteral,
			hostname: "1.1.1.1",
			want:     Result{Success: true, Hostname: "1.1.1.1", Addresses: []string{"1.1.1.1"}},
		},
		{
			name:     "CNAME lookup without data keeps the addresses",
			resolver: cnameNoData,
			hostname: "example.net",
			want:     Result{Success: true, Hostname: "example.net", Addresses: []string{"10.0.0.1"}},
		},
		{
			name:     "CNAME lookup error fails the lookup",
			resolver: cnameFailure,
			hostname: "example.net",
			want: Result{
				Success: false, Error: "LOOKUP_FAILED", Message: "cname backend down", Hostname: "example.net",
			},
		},
		{
			name:     "no CNAME answer before the timeout",
			resolver: cnameBlocked,
			hostname: "slow-cname.example.net",
			want: Result{
				Success: false, Error: "TIMEOUT", Message: "DNS lookup timed out", Hostname: "slow-cname.example.net",
			},
		},
		{
			name:     "NXDOMAIN",
			resolver: failHost(&net.DNSError{Err: "no such host", Name: "nope.invalid", IsNotFound: true}),
			hostname: "nope.invalid",
			want: Result{
				Success: false, Error: "NXDOMAIN", Message: "hostname not found", Hostname: "nope.invalid",
			},
		},
		{
			name:     "other resolver failure",
			resolver: failHost(errors.New("server misbehaving")),
			hostname: "example.net",
			want: Result{
				Success: false, Error: "LOOKUP_FAILED", Message: "server misbehaving", Hostname: "example.net",
			},
		},
		{
			name:     "no answer before the timeout",
			resolver: blocked(),
			hostname: "slow.example.net",
			want: Result{
				Success: false, Error: "TIMEOUT", Message: "DNS lookup timed out", Hostname: "slow.example.net",
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			got := Resolve(context.Background(), tt.resolver, tt.hostname, 20*time.Millisecond)

			if got.DurationMs <= 0 {
				t.Errorf("DurationMs = %v, want > 0", got.DurationMs)
			}

			got.DurationMs = 0

			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("Resolve() = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestResolveRejectsBadHostnameWithoutResolving(t *testing.T) {
	t.Parallel()

	resolver := fakeResolver{
		hosts: func(_ context.Context, host string) ([]string, error) {
			t.Errorf("resolver called for %q", host)

			return nil, nil
		},
	}

	tests := []struct {
		hostname string
		wantCode string
	}{
		{"", "MISSING_HOSTNAME"},
		{"bücher.example", "INVALID_HOSTNAME"},
	}

	for _, tt := range tests {
		t.Run(tt.wantCode, func(t *testing.T) {
			t.Parallel()

			got := Resolve(context.Background(), resolver, tt.hostname, time.Second)

			if got.Success || got.Error != tt.wantCode {
				t.Errorf("Resolve(%q) = %+v, want error %s", tt.hostname, got, tt.wantCode)
			}
		})
	}
}

func TestValidHostname(t *testing.T) {
	t.Parallel()

	label63 := strings.Repeat("a", 63)
	name253 := strings.Join([]string{label63, label63, label63, strings.Repeat("a", 61)}, ".")

	tests := []struct {
		name string
		host string
		want bool
	}{
		{"plain", "example.com", true},
		{"mixed case digits hyphen", "Host-1.Example.COM", true},
		{"IPv4 literal", "192.168.1.1", true},
		{"trailing root dot", "example.com.", true},
		{"single label", "localhost", true},
		{"longest label", label63 + ".com", true},
		{"longest name", name253, true},
		{"empty", "", false},
		{"only a dot", ".", false},
		{"leading dot", ".example.com", false},
		{"empty label", "a..example.com", false},
		{"label too long", label63 + "a.com", false},
		{"name too long", name253 + "a", false},
		{"non-ASCII", "bücher.example", false},
		{"space", "a b.example", false},
		{"underscore", "_dmarc.example.com", false},
		{"loopback IPv6 literal", "::1", true},
		{"IPv6 literal", "2001:db8::1", true},
		{"public IPv4 literal", "8.8.8.8", true},
		{"IPv6 literal in brackets", "[::1]", false},
		{"IPv6 literal with prefix length", "2001:db8::1/64", false},
		{"port", "example.com:80", false},
		{"path", "example.com/x", false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			if got := ValidHostname(tt.host); got != tt.want {
				t.Errorf("ValidHostname(%q) = %v, want %v", tt.host, got, tt.want)
			}
		})
	}
}
