package cloud

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"log/slog"
	"time"
)

// Check uploads, lists, and deletes a small probe using the supplied remote.
// It returns a warning when deletion is refused and noDelete is enabled.
func Check(ctx context.Context, remote Remote, noDelete bool, host string) (warning string, err error) {
	started := time.Now()

	defer func() {
		var cloudErr *Error

		if err != nil {
			cloudErr = remoteError(err)
		}

		if warning != "" && err == nil {
			cloudErr = &Error{Code: warning}
		}

		fields := errorLogFields(cloudErr)
		fields = append(fields, "durationMs", time.Since(started).Milliseconds())
		slog.Default().Info("cloud check finished", fields...)
	}()

	probe, probeErr := randomProbe()

	if probeErr != nil {
		return "", &Error{Code: CodeServer}
	}

	name := ".mndw-check-" + hex.EncodeToString(probe[:])

	if uploadErr := remote.Upload(ctx, name, bytes.NewReader(probe[:]), int64(len(probe)), nil); uploadErr != nil {
		return "", remoteErrorWithHost(uploadErr, host)
	}

	_, listErr := remote.List(ctx)

	if listErr != nil {
		_ = remote.Delete(ctx, name)

		return "", remoteErrorWithHost(listErr, host)
	}

	deleteErr := remote.Delete(ctx, name)

	if deleteErr != nil {
		if ctx.Err() != nil {
			return "", remoteError(ctx.Err())
		}

		cloudErr := remoteErrorWithHost(deleteErr, host)

		if noDelete && cloudErr.Code == CodeForbidden {
			return CodeDeleteRefused, nil
		}

		return "", cloudErr
	}

	return "", nil
}

func randomProbe() ([16]byte, error) {
	var probe [16]byte
	_, err := io.ReadFull(rand.Reader, probe[:])

	return probe, err
}
