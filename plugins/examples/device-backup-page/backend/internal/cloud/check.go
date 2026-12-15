package cloud

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"

	"device-backup-page/internal/store"
)

// Check uploads, lists, and deletes a small probe using the supplied settings.
// It returns a warning when deletion is refused and noDelete is enabled.
func (u *Uploader) Check(ctx context.Context, settings store.Cloud) (warning string, err error) {
	started := u.opt.Now()
	checkCtx, cancel := context.WithTimeout(ctx, u.opt.CheckTimeout)

	defer cancel()

	defer func() {
		var code string
		var status int
		var step, host string

		if err != nil {
			cloudErr := remoteError(err)
			code, status, step, host = cloudErr.Code, cloudErr.RemoteStatus, cloudErr.Step, cloudErr.Host
		}

		if warning != "" && err == nil {
			code = warning
		}

		u.opt.Log.Info("cloud check finished",
			"code", code,
			"remoteStatus", status,
			"step", step,
			"host", host,
			"durationMs", u.opt.Now().Sub(started).Milliseconds(),
		)
	}()

	remote, remoteErr := u.opt.NewRemote(settings)

	if remoteErr != nil {
		return "", remoteError(remoteErr)
	}

	probe, probeErr := randomProbe()

	if probeErr != nil {
		return "", &Error{Code: CodeServer}
	}

	name := ".mndw-check-" + hex.EncodeToString(probe[:])

	if uploadErr := remote.Upload(checkCtx, name, bytes.NewReader(probe[:]), int64(len(probe)), nil); uploadErr != nil {
		return "", remoteError(uploadErr)
	}

	_, listErr := remote.List(checkCtx)

	if listErr != nil {
		_ = remote.Delete(checkCtx, name)

		return "", remoteError(listErr)
	}

	deleteErr := remote.Delete(checkCtx, name)

	if deleteErr != nil {
		if checkCtx.Err() != nil {
			return "", remoteError(checkCtx.Err())
		}

		cloudErr := remoteError(deleteErr)

		if settings.NoDelete && cloudErr.Code == CodeForbidden {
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
