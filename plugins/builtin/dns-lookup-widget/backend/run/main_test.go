package run

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"reflect"
	"strings"
	"testing"
	"time"

	"dns-lookup-widget/internal/lookup"
)

type fakeResolver struct {
	hosts func(ctx context.Context, host string) ([]string, error)
}

func (f fakeResolver) LookupHost(ctx context.Context, host string) ([]string, error) {
	return f.hosts(ctx, host)
}

func (f fakeResolver) LookupCNAME(_ context.Context, host string) (string, error) {
	return host + ".", nil
}

func TestServe(t *testing.T) {
	t.Parallel()

	resolver := fakeResolver{hosts: func(ctx context.Context, host string) ([]string, error) {
		switch host {
		case "example.com":
			return []string{"93.184.215.14"}, nil
		case "nope.invalid":
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		case "slow.example":
			<-ctx.Done()

			return nil, ctx.Err()
		}

		return nil, errors.New("unexpected host " + host)
	}}

	tests := []struct {
		name  string
		query string
		want  lookup.Result
	}{
		{
			name:  "success",
			query: "hostname=example.com",
			want:  lookup.Result{Success: true, Hostname: "example.com", Addresses: []string{"93.184.215.14"}},
		},
		{
			name:  "percent-encoded query",
			query: "x=1&hostname=example%2Ecom",
			want:  lookup.Result{Success: true, Hostname: "example.com", Addresses: []string{"93.184.215.14"}},
		},
		{
			name:  "malformed unrelated pair",
			query: "hostname=example.com&x=%zz",
			want:  lookup.Result{Success: true, Hostname: "example.com", Addresses: []string{"93.184.215.14"}},
		},
		{
			name:  "NXDOMAIN",
			query: "hostname=nope.invalid",
			want: lookup.Result{
				Error: "NXDOMAIN", Message: "hostname not found", Hostname: "nope.invalid",
			},
		},
		{
			name:  "timeout",
			query: "hostname=slow.example",
			want: lookup.Result{
				Error: "TIMEOUT", Message: "DNS lookup timed out", Hostname: "slow.example",
			},
		},
		{
			name:  "missing hostname",
			query: "",
			want: lookup.Result{
				Error: "MISSING_HOSTNAME", Message: "query parameter hostname is required",
			},
		},
		{
			name:  "invalid hostname",
			query: "hostname=ex%20ample.com",
			want: lookup.Result{
				Error: "INVALID_HOSTNAME", Message: "hostname must be an ASCII DNS name", Hostname: "ex ample.com",
			},
		},
		{
			name:  "invalid URL encoding",
			query: "hostname=%",
			want: lookup.Result{
				Error: "INVALID_HOSTNAME_ENCODING", Message: "query is not valid URL encoding",
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			var out bytes.Buffer

			if code := serve(&out, tt.query, resolver, 20*time.Millisecond); code != 0 {
				t.Fatalf("serve() exit code = %d, want 0", code)
			}

			header, body, found := strings.Cut(out.String(), "\r\n\r\n")

			if !found {
				t.Fatalf("no CGI header separator in %q", out.String())
			}

			if header != "Content-Type: application/json" {
				t.Errorf("header block = %q", header)
			}

			var got lookup.Result

			if err := json.Unmarshal([]byte(body), &got); err != nil {
				t.Fatalf("body %q is not JSON: %v", body, err)
			}

			got.DurationMs = 0

			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("body = %+v, want %+v", got, tt.want)
			}
		})
	}
}
