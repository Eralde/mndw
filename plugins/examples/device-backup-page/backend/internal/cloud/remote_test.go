package cloud

import "testing"

func TestRemoteErrorTextContainsOnlyCode(t *testing.T) {
	err := &Error{Code: CodeAuth, RemoteStatus: 401, Step: "put", Host: "cloud.example.com"}
	if got := err.Error(); got != CodeAuth {
		t.Fatalf("error text %q, want %q", got, CodeAuth)
	}
}
