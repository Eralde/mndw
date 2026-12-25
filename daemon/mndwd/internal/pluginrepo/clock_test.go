package pluginrepo

import (
	"crypto/x509"
	"testing"
	"time"
)

func TestClockFloorAndExpiryWarning(t *testing.T) {
	floor := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
	expiresAt := floor.Add(24 * time.Hour)

	if clockIsSet(floor.Add(-time.Nanosecond), floor) {
		t.Fatal("clock below floor was treated as set")
	}
	if !clockIsSet(floor, floor) {
		t.Fatal("clock at floor was treated as unset")
	}
	if isExpired(expiresAt, expiresAt) || !isExpired(expiresAt.Add(time.Nanosecond), expiresAt) {
		t.Fatal("expiry warning did not begin strictly after expiresAt")
	}
}

func TestCertificateTimeErrorOnlyRecognizesValidityFailures(t *testing.T) {
	floor := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
	if !certificateTimeError(&x509.CertificateInvalidError{Reason: x509.Expired}, floor.Add(-time.Hour), floor) {
		t.Fatal("expired certificate with unset clock was not recognized")
	}
	if certificateTimeError(&x509.CertificateInvalidError{Reason: x509.Expired}, floor.Add(time.Hour), floor) {
		t.Fatal("expired certificate with set clock was classified as clock-not-set")
	}
	if !certificateTimeError(&x509.CertificateInvalidError{Reason: x509.Expired, Cert: &x509.Certificate{NotBefore: floor.Add(time.Hour)}}, floor, floor) {
		t.Fatal("clock before certificate NotBefore was not recognized")
	}
	if certificateTimeError(&x509.CertificateInvalidError{Reason: x509.NotAuthorizedToSign}, floor.Add(-time.Hour), floor) {
		t.Fatal("non-time certificate failure was classified as clock-not-set")
	}
}
