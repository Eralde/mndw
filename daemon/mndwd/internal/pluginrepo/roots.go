package pluginrepo

import (
	"crypto/x509"
	"errors"
	"net/url"
	"os"
	"strings"
)

var errTLSRootsMissing = errors.New("repository TLS roots are missing or invalid")

func tlsRoots(path string) (*x509.CertPool, error) {
	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return nil, errTLSRootsMissing
	}

	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(data) {
		return nil, errTLSRootsMissing
	}

	return roots, nil
}

func isHTTPS(rawURL string) bool {
	parsed, err := url.Parse(rawURL)
	return err == nil && strings.EqualFold(parsed.Scheme, "https")
}
