package cloud

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"
)

const checkHost = "dav.example.test"

func TestCheckUploadsListsAndDeletesSixteenByteProbe(t *testing.T) {
	remote := newFakeRemote()
	var logs bytes.Buffer
	setCheckLogger(t, &logs)
	var gotBody []byte
	var gotName string
	remote.uploadFn = func(_ context.Context, name string, body io.ReadSeeker, size int64, _ func(int64)) error {
		content, err := io.ReadAll(body)
		gotBody = append([]byte(nil), content...)
		gotName = name

		if err != nil {
			return err
		}

		if size != 16 {
			return &Error{Code: CodeBadSize}
		}

		remote.mu.Lock()

		remote.entries[name] = Entry{Name: name, Size: size}

		remote.mu.Unlock()

		return nil
	}

	warning, err := Check(context.Background(), remote, false, checkHost)
	if err != nil || warning != "" {
		t.Fatalf("check result warning=%q error=%v", warning, err)
	}

	probe, err := hex.DecodeString(strings.TrimPrefix(gotName, ".mndw-check-"))
	if err != nil || len(probe) != 16 || !bytes.Equal(gotBody, probe) {
		t.Fatalf("probe name %q and body %v do not contain the same 16 bytes", gotName, gotBody)
	}

	if !strings.HasPrefix(gotName, ".mndw-check-") {
		t.Fatalf("probe name %q has no check prefix", gotName)
	}

	wantCalls := []string{"upload:" + gotName, "list", "delete:" + gotName}

	if got := remote.callSnapshot(); !equalStrings(got, wantCalls) {
		t.Fatalf("check calls %v, want %v", got, wantCalls)
	}

	if strings.Contains(logs.String(), "msg=\"cloud check finished\" code=cloud-server") {
		t.Fatalf("successful check logged as server failure: %s", logs.String())
	}

	if !strings.Contains(logs.String(), "cloud check finished\" code=\"\"") {
		t.Fatalf("successful check log missing empty code: %s", logs.String())
	}
}

func TestCheckUploadAndListRefusalsAreErrorsInBothModes(t *testing.T) {
	for _, noDelete := range []bool{false, true} {
		for _, stage := range []string{"upload", "list"} {
			t.Run(fmt.Sprintf("noDelete=%v/%s", noDelete, stage), func(t *testing.T) {
				remote := newFakeRemote()

				if stage == "upload" {
					remote.uploadFn = func(context.Context, string, io.ReadSeeker, int64, func(int64)) error {
						return &Error{Code: CodeForbidden, RemoteStatus: 403, Step: "put"}
					}
				} else {
					remote.listFn = func(context.Context) ([]Entry, error) {
						return nil, &Error{Code: CodeAuth, RemoteStatus: 401, Step: "list"}
					}
				}

				_, err := Check(context.Background(), remote, noDelete, checkHost)
				wantCode := CodeForbidden

				if stage == "list" {
					wantCode = CodeAuth
				}

				if errorCode(err) != wantCode {
					t.Fatalf("check error %v, want %q", err, wantCode)
				}
				if stage == "list" {
					calls := remote.callSnapshot()
					if len(calls) == 0 || !strings.HasPrefix(calls[len(calls)-1], "delete:") {
						t.Fatalf("list failure calls %v, want cleanup Delete after List", calls)
					}
				}
			})
		}
	}
}

func TestCheckDeleteRefusalDependsOnNoDelete(t *testing.T) {
	for _, noDelete := range []bool{false, true} {
		t.Run(fmt.Sprintf("noDelete=%v", noDelete), func(t *testing.T) {
			remote := newFakeRemote()
			remote.deleteFn = func(context.Context, string) error {
				return &Error{Code: CodeForbidden, RemoteStatus: 403, Step: "delete"}
			}

			warning, err := Check(context.Background(), remote, noDelete, checkHost)

			if noDelete {
				if err != nil || warning != CodeDeleteRefused {
					t.Fatalf("check result warning=%q error=%v", warning, err)
				}
			} else if errorCode(err) != CodeForbidden || warning != "" {
				t.Fatalf("check result warning=%q error=%v", warning, err)
			}
		})
	}
}

func TestCheckDeleteFailureOtherThanForbiddenStillFailsWithNoDelete(t *testing.T) {
	remote := newFakeRemote()
	remote.deleteFn = func(context.Context, string) error {
		return &Error{Code: CodeServer, RemoteStatus: 503, Step: "delete"}
	}

	warning, err := Check(context.Background(), remote, true, checkHost)
	if warning != "" || errorCode(err) != CodeServer {
		t.Fatalf("check result warning=%q error=%v", warning, err)
	}
}

func TestCheckErrorsAndLogsDoNotExposeCredentials(t *testing.T) {
	remote := newFakeRemote()
	var logs bytes.Buffer
	setCheckLogger(t, &logs)
	remote.listFn = func(context.Context) ([]Entry, error) {
		return nil, fmt.Errorf("router-user secret-test-value: %w", &Error{
			Code: CodeServer, RemoteStatus: 502, Step: "list",
		})
	}

	_, err := Check(context.Background(), remote, false, checkHost)
	if errorCode(err) != CodeServer {
		t.Fatalf("check error %v, want safe cloud server code", err)
	}
	var cloudErr *Error

	if !errors.As(err, &cloudErr) || cloudErr.Host != checkHost {
		t.Fatalf("check error %#v, want saved host %q", cloudErr, checkHost)
	}

	if strings.Contains(err.Error(), "secret-test-value") || strings.Contains(err.Error(), "router-user") {
		t.Fatalf("check error exposes a credential: %v", err)
	}

	if strings.Contains(logs.String(), "secret-test-value") || strings.Contains(logs.String(), "router-user") {
		t.Fatalf("check log exposes a credential: %s", logs.String())
	}

	if !strings.Contains(logs.String(), "host="+checkHost) {
		t.Fatalf("check log missing host %q: %s", checkHost, logs.String())
	}
}

func TestCheckRejectsUnknownErrorsWithoutEchoingText(t *testing.T) {
	remote := newFakeRemote()
	remote.uploadFn = func(context.Context, string, io.ReadSeeker, int64, func(int64)) error {
		return errors.New("router-user secret-test-value")
	}

	_, err := Check(context.Background(), remote, false, checkHost)
	if errorCode(err) != CodeServer {
		t.Fatalf("check error code %q, want safe generic code", errorCode(err))
	}

	if bytes.Contains([]byte(err.Error()), []byte("secret-test-value")) {
		t.Fatalf("check error exposes secret: %v", err)
	}
}

func TestCheckUsesConfiguredDeadline(t *testing.T) {
	remote := newFakeRemote()
	remote.uploadFn = func(ctx context.Context, _ string, _ io.ReadSeeker, _ int64, _ func(int64)) error {
		<-ctx.Done()

		return ctx.Err()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()

	_, err := Check(ctx, remote, false, checkHost)
	if errorCode(err) != CodeTimeout {
		t.Fatalf("check error code %q, want %q", errorCode(err), CodeTimeout)
	}
}

func setCheckLogger(t *testing.T, output *bytes.Buffer) {
	t.Helper()

	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(output, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
}

func equalStrings(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}

	for index := range left {
		if left[index] != right[index] {
			return false
		}
	}

	return true
}
