package pluginrepo

import (
	"context"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestTLSRootsRequireReadablePEM(t *testing.T) {
	dir := t.TempDir()
	if _, err := tlsRoots(filepath.Join(dir, "missing.pem")); !errors.Is(err, errTLSRootsMissing) {
		t.Fatalf("missing roots error = %v", err)
	}

	path := filepath.Join(dir, "invalid.pem")
	if err := os.WriteFile(path, []byte("not a certificate"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := tlsRoots(path); !errors.Is(err, errTLSRootsMissing) {
		t.Fatalf("invalid roots error = %v", err)
	}
}

func TestHTTPRedirectToHTTPSUsesConfiguredRoots(t *testing.T) {
	index := indexWithSerial(t, 3)
	signature := signedIndex(t, index, "test")
	secure := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/index.json":
			_, _ = writer.Write(index)
		case "/index.json.sig":
			_, _ = writer.Write(signature)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer secure.Close()
	plain := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		http.Redirect(writer, request, secure.URL+request.URL.Path, http.StatusFound)
	}))
	defer plain.Close()

	rootsPath := filepath.Join(t.TempDir(), "roots.pem")
	if err := os.WriteFile(rootsPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: secure.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	service := newTestService(t, Config{RootsFile: rootsPath})
	repo := Repo{URL: plain.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	status := service.Refresh(context.Background(), repo)
	if status.Result != ResultOK {
		t.Fatalf("HTTP to HTTPS redirect with custom roots = %+v", status)
	}
}
