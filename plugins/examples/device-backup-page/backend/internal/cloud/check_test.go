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

func TestCheckUploadsListsAndDeletesSixteenByteProbe(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	var logs bytes.Buffer
	h.u.opt.Log = slog.New(slog.NewTextHandler(&logs, nil))
	var gotBody []byte
	var gotName string
	h.remote.uploadFn = func(_ context.Context, name string, body io.ReadSeeker, size int64, _ func(int64)) error {
		content, err := io.ReadAll(body)
		gotBody = append([]byte(nil), content...)
		gotName = name

		if err != nil {
			return err
		}

		if size != 16 {
			return &Error{Code: CodeBadSize}
		}

		h.remote.mu.Lock()

		h.remote.entries[name] = Entry{Name: name, Size: size}

		h.remote.mu.Unlock()

		return nil
	}

	warning, err := h.u.Check(context.Background(), h.store.Cloud())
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

	if got := h.remote.callSnapshot(); !equalStrings(got, wantCalls) {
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
				h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
				settings := h.store.Cloud()
				settings.NoDelete = noDelete

				if err := h.store.SaveCloud(settings); err != nil {
					t.Fatal(err)
				}

				if stage == "upload" {
					h.remote.uploadFn = func(context.Context, string, io.ReadSeeker, int64, func(int64)) error {
						return &Error{Code: CodeForbidden, RemoteStatus: 403, Step: "put"}
					}
				} else {
					h.remote.listFn = func(context.Context) ([]Entry, error) {
						return nil, &Error{Code: CodeAuth, RemoteStatus: 401, Step: "list"}
					}
				}

				_, err := h.u.Check(context.Background(), settings)
				wantCode := CodeForbidden

				if stage == "list" {
					wantCode = CodeAuth
				}

				if errorCode(err) != wantCode {
					t.Fatalf("check error %v, want %q", err, wantCode)
				}
			})
		}
	}
}

func TestCheckDeleteRefusalDependsOnNoDelete(t *testing.T) {
	for _, noDelete := range []bool{false, true} {
		t.Run(fmt.Sprintf("noDelete=%v", noDelete), func(t *testing.T) {
			h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
			settings := h.store.Cloud()
			settings.NoDelete = noDelete
			h.remote.deleteFn = func(context.Context, string) error {
				return &Error{Code: CodeForbidden, RemoteStatus: 403, Step: "delete"}
			}

			warning, err := h.u.Check(context.Background(), settings)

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
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	settings := h.store.Cloud()
	settings.NoDelete = true
	h.remote.deleteFn = func(context.Context, string) error {
		return &Error{Code: CodeServer, RemoteStatus: 503, Step: "delete"}
	}

	warning, err := h.u.Check(context.Background(), settings)
	if warning != "" || errorCode(err) != CodeServer {
		t.Fatalf("check result warning=%q error=%v", warning, err)
	}
}

func TestCheckErrorsAndLogsDoNotExposeCredentials(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	var logs bytes.Buffer
	h.u.opt.Log = slog.New(slog.NewTextHandler(&logs, nil))
	h.remote.listFn = func(context.Context) ([]Entry, error) {
		return nil, fmt.Errorf("router-user secret-test-value: %w", &Error{
			Code: CodeServer, RemoteStatus: 502, Step: "list", Host: "dav.example.test",
		})
	}

	_, err := h.u.Check(context.Background(), h.store.Cloud())
	if errorCode(err) != CodeServer {
		t.Fatalf("check error %v, want safe cloud server code", err)
	}

	if strings.Contains(err.Error(), "secret-test-value") || strings.Contains(err.Error(), "router-user") {
		t.Fatalf("check error exposes a credential: %v", err)
	}

	if strings.Contains(logs.String(), "secret-test-value") || strings.Contains(logs.String(), "router-user") {
		t.Fatalf("check log exposes a credential: %s", logs.String())
	}
}

func TestCheckRejectsUnknownErrorsWithoutEchoingText(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	h.remote.uploadFn = func(context.Context, string, io.ReadSeeker, int64, func(int64)) error {
		return errors.New("router-user secret-test-value")
	}

	_, err := h.u.Check(context.Background(), h.store.Cloud())
	if errorCode(err) != CodeServer {
		t.Fatalf("check error code %q, want safe generic code", errorCode(err))
	}

	if bytes.Contains([]byte(err.Error()), []byte("secret-test-value")) {
		t.Fatalf("check error exposes secret: %v", err)
	}
}

func TestCheckUsesConfiguredDeadline(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	h.u.opt.CheckTimeout = 10 * time.Millisecond
	h.remote.uploadFn = func(ctx context.Context, _ string, _ io.ReadSeeker, _ int64, _ func(int64)) error {
		<-ctx.Done()

		return ctx.Err()
	}

	_, err := h.u.Check(context.Background(), h.store.Cloud())
	if errorCode(err) != CodeTimeout {
		t.Fatalf("check error code %q, want %q", errorCode(err), CodeTimeout)
	}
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
