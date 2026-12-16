package httpx

import (
	"strings"
	"testing"
)

func TestReadLimited(t *testing.T) {
	for _, test := range []struct {
		name      string
		body      string
		limit     int64
		wantBody  string
		wantLimit bool
	}{
		{name: "exact limit", body: "four", limit: 4, wantBody: "four"},
		{name: "over limit", body: "fives", limit: 4, wantLimit: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			body, overLimit, err := ReadLimited(strings.NewReader(test.body), test.limit)
			if err != nil {
				t.Fatalf("ReadLimited: %v", err)
			}

			if overLimit != test.wantLimit {
				t.Fatalf("overLimit = %t, want %t", overLimit, test.wantLimit)
			}

			if string(body) != test.wantBody {
				t.Fatalf("body = %q, want %q", body, test.wantBody)
			}
		})
	}
}
