package webdav

import (
	"bytes"
	"context"
	"os"
	"strconv"
	"testing"
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
)

const liveCopyName = "KN-3811_live_1_automatic_backup_2026-12-15T10-00-00.000Z"

func TestLive(t *testing.T) {
	baseURL := os.Getenv("MNDW_WEBDAV_URL")
	user := os.Getenv("MNDW_WEBDAV_USER")
	password := os.Getenv("MNDW_WEBDAV_PASSWORD")

	if baseURL == "" || user == "" || password == "" {
		t.Skip("set MNDW_WEBDAV_URL, MNDW_WEBDAV_USER, and MNDW_WEBDAV_PASSWORD to run live WebDAV checks")
	}

	folder := "mndw-backups/c2-live-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	client, err := New(Options{
		BaseURL: baseURL, Folder: folder, User: user, Password: password,
		Cloud: cloudnet.Options{RootsPath: liveRootsPath()},
	})
	if err != nil {
		t.Fatal(err)
	}

	probeName := ".mndw-check-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	copyName := liveCopyName

	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

		defer cancel()

		_ = client.Delete(cleanupCtx, probeName)
		_ = client.Delete(cleanupCtx, copyName)
	})

	checkCtx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)

	defer cancel()

	probe := []byte("0123456789abcdef")

	if err := client.Upload(checkCtx, probeName, bytes.NewReader(probe), int64(len(probe)), nil); err != nil {
		t.Fatal(err)
	}

	entries, err := client.List(checkCtx)
	if err != nil {
		t.Fatal(err)
	}

	if !hasEntry(entries, probeName, int64(len(probe))) {
		t.Fatal("check upload was not present in the folder listing")
	}

	copyBody := bytes.Repeat([]byte("c"), 1<<20)

	if err := client.Upload(checkCtx, copyName, bytes.NewReader(copyBody), int64(len(copyBody)), nil); err != nil {
		t.Fatal(err)
	}

	stat, err := client.Stat(checkCtx, copyName)
	if err != nil {
		t.Fatal(err)
	}

	if stat.Size != int64(len(copyBody)) {
		t.Fatal("Stat returned an unexpected copy size")
	}

	entries, err = client.List(checkCtx)
	if err != nil {
		t.Fatal(err)
	}

	if !hasEntry(entries, copyName, int64(len(copyBody))) {
		t.Fatal("copy upload was not present in the folder listing")
	}
}

func liveRootsPath() string {
	if rootsPath := os.Getenv("MNDW_WEBDAV_ROOTS"); rootsPath != "" {
		return rootsPath
	}

	candidates := []string{
		"/opt/etc/ssl/certs/ca-certificates.crt",
		"/etc/ssl/certs/ca-certificates.crt",
		"/etc/pki/tls/certs/ca-bundle.crt",
		"/etc/ssl/cert.pem",
	}

	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}

	return ""
}

func hasEntry(entries []cloud.Entry, name string, size int64) bool {
	for _, entry := range entries {
		if entry.Name == name && entry.Size == size {
			return true
		}
	}

	return false
}
