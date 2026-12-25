package pluginrepo

import (
	"crypto/x509"
	"errors"
	"time"
)

const defaultClockFloor = "2026-01-01T00:00:00Z"

func clockIsSet(now, floor time.Time) bool {
	return !now.Before(floor)
}

func certificateTimeError(err error, now, floor time.Time) bool {
	var invalid *x509.CertificateInvalidError
	if errors.As(err, &invalid) {
		if invalid.Reason != x509.Expired {
			return false
		}
		return !clockIsSet(now, floor) || invalid.Cert != nil && now.Before(invalid.Cert.NotBefore)
	}

	return false
}

func isExpired(now, expiresAt time.Time) bool {
	return now.After(expiresAt)
}
