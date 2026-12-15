package cloud

import (
	"context"
	"errors"
	"io"
	"net/url"
	"strings"
)

// ErrNotFound means the requested cloud copy does not exist.
var ErrNotFound = errors.New("cloud copy not found")

// Remote is the operations an upload client provides to the uploader.
type Remote interface {
	// Upload makes name appear only once all size bytes arrived. body is read
	// from its start; a retried request seeks it back. sent reports the bytes
	// put on the wire, for the progress.
	Upload(ctx context.Context, name string, body io.ReadSeeker, size int64, sent func(int64)) error
	// Stat answers ErrNotFound when name is absent.
	Stat(ctx context.Context, name string) (Entry, error)
	// List reads the configured folder or prefix, at most the set number of entries.
	List(ctx context.Context) ([]Entry, error)
	Delete(ctx context.Context, name string) error
}

// Entry is one file in the folder. Temp marks a client's own unfinished upload
// (WebDAV only); Copy is then the copy name it was for.
type Entry struct {
	Name string
	Size int64
	Temp bool
	Copy string
}

// Error contains safe diagnostic metadata for a remote failure. Error text
// carries only Code; URLs, credentials, and response bodies stay private.
type Error struct {
	Code         string `json:"code"`
	RemoteStatus int    `json:"remoteStatus,omitempty"`
	Step         string `json:"step,omitempty"`
	Host         string `json:"host,omitempty"`
}

// SafeHost returns a host suitable for diagnostic metadata.
func SafeHost(target *url.URL) string {
	host := target.Hostname()

	if len(host) > 253 {
		return ""
	}

	for _, char := range host {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || strings.ContainsRune(".-:[]", char) {
			continue
		}

		return ""
	}

	return host
}

// Error returns the stable code without including request or response data.
func (e *Error) Error() string {
	return e.Code
}

func withHost(err *Error, host string) *Error {
	if err == nil || err.Host != "" {
		return err
	}

	result := *err
	result.Host = host

	return &result
}
