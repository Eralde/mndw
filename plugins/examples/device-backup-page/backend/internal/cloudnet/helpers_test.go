package cloudnet

import (
	"io"
	"net/url"
	"strings"
	"testing"

	"device-backup-page/internal/cloud"
)

func TestSharedCloudHelpers(t *testing.T) {
	t.Run("safe host", func(t *testing.T) {
		target, err := url.Parse("https://cloud.example.test:8443/path")
		if err != nil {
			t.Fatal(err)
		}

		if got := SafeHost(target); got != "cloud.example.test" {
			t.Fatalf("host %q", got)
		}

		unsafe, err := url.Parse("https://bad_host.example.test")
		if err != nil {
			t.Fatal(err)
		}

		if got := SafeHost(unsafe); got != "" {
			t.Fatalf("unsafe host %q", got)
		}
	})

	t.Run("valid name", func(t *testing.T) {
		if err := ValidName("copy one", "put"); err != nil {
			t.Fatalf("valid name error %v", err)
		}

		if err := ValidName("sub/file", "put"); errorCode(err) != cloud.CodeServer {
			t.Fatalf("invalid name error %v", err)
		}
	})

	t.Run("success status", func(t *testing.T) {
		for status, want := range map[int]bool{199: false, 200: true, 299: true, 300: false} {
			if got := Success(status); got != want {
				t.Errorf("Success(%d) = %v, want %v", status, got, want)
			}
		}
	})

	t.Run("drain and close", func(t *testing.T) {
		body := &helperBody{Reader: strings.NewReader(strings.Repeat("x", 8<<10))}

		DrainClose(body)

		if body.read != 4<<10 || !body.closed {
			t.Fatalf("read %d bytes, closed %v", body.read, body.closed)
		}
	})
}

func TestCodeForStatus(t *testing.T) {
	cases := []struct {
		name   string
		status int
		want   string
	}{
		{name: "unauthorized", status: 401, want: cloud.CodeAuth},
		{name: "forbidden", status: 403, want: cloud.CodeForbidden},
		{name: "not found", status: 404, want: cloud.CodeNotFound},
		{name: "conflict", status: 409, want: cloud.CodeNotFound},
		{name: "too large", status: 413, want: cloud.CodeFull},
		{name: "insufficient storage", status: 507, want: cloud.CodeFull},
		{name: "locked", status: 423, want: cloud.CodeServer},
		{name: "redirect", status: 302, want: cloud.CodeServer},
		{name: "other status", status: 418, want: cloud.CodeServer},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			if got := CodeForStatus(test.status); got != test.want {
				t.Fatalf("CodeForStatus(%d) = %q, want %q", test.status, got, test.want)
			}
		})
	}
}

type helperBody struct {
	io.Reader
	read   int
	closed bool
}

func (body *helperBody) Read(buffer []byte) (int, error) {
	n, err := body.Reader.Read(buffer)
	body.read += n

	return n, err
}

func (body *helperBody) Close() error {
	body.closed = true

	return nil
}
