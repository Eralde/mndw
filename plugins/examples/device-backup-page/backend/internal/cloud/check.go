package cloud

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"

	"device-backup-page/internal/store"
)

// Check uploads, lists, and deletes a small probe using the supplied settings.
// It returns a warning when deletion is refused and noDelete is enabled.
func (u *Uploader) Check(ctx context.Context, settings store.Cloud) (warning string, err error) {
	if ctx == nil {
		ctx = context.Background()
	}

	started := u.opt.Now()
	checkCtx, cancel := context.WithTimeout(ctx, u.opt.CheckTimeout)
	defer cancel()

	defer func() {
		var code string
		var status int
		var step, host string
		if err != nil {
			code, status, step, host = errorDetails(err, settings)
		}
		if warning != "" && err == nil {
			code = warning
		}

		u.opt.Log.Info("cloud check finished",
			"code", code,
			"remoteStatus", status,
			"step", safeStep(step),
			"host", safeLogHost(host, settings),
			"durationMs", u.opt.Now().Sub(started).Milliseconds(),
		)
	}()

	if u.opt.NewRemote == nil {
		return "", &Error{Code: CodeServer}
	}

	remote, remoteErr := u.opt.NewRemote(settings)
	if remoteErr != nil || remote == nil {
		return "", safeRemoteError(remoteErr, settings)
	}

	probe, probeErr := u.opt.NewProbe()
	if probeErr != nil {
		return "", &Error{Code: CodeServer}
	}
	name := ".mndw-check-" + hex.EncodeToString(probe[:])

	if checkCtx.Err() != nil {
		return "", checkTimeoutError(checkCtx, ctx)
	}
	if uploadErr := remote.Upload(checkCtx, name, bytes.NewReader(probe[:]), int64(len(probe)), nil); uploadErr != nil {
		return "", safeRemoteError(uploadErr, settings)
	}

	_, listErr := remote.List(checkCtx)
	if listErr != nil {
		_ = remote.Delete(checkCtx, name)
		return "", safeRemoteError(listErr, settings)
	}

	deleteErr := remote.Delete(checkCtx, name)
	if checkCtx.Err() != nil {
		return "", checkTimeoutError(checkCtx, ctx)
	}
	if deleteErr != nil {
		deleteCode, _, _, _ := errorDetails(deleteErr, settings)
		if settings.NoDelete && deleteCode == CodeForbidden {
			return CodeDeleteRefused, nil
		}

		return "", safeRemoteError(deleteErr, settings)
	}

	return "", nil
}

func randomProbe() ([16]byte, error) {
	var probe [16]byte
	_, err := io.ReadFull(rand.Reader, probe[:])

	return probe, err
}

func checkTimeoutError(checkCtx, parent context.Context) error {
	if errors.Is(checkCtx.Err(), context.DeadlineExceeded) && parent.Err() == nil {
		return &Error{Code: CodeTimeout}
	}

	return &Error{Code: CodeServer}
}
