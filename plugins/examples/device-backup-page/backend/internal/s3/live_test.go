package s3

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strconv"
	"testing"
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
	"device-backup-page/internal/store"
)

func TestLive(t *testing.T) {
	endpoint := os.Getenv("MNDW_S3_ENDPOINT")
	region := os.Getenv("MNDW_S3_REGION")
	bucket := os.Getenv("MNDW_S3_BUCKET")
	accessKey := os.Getenv("MNDW_S3_ACCESS_KEY")
	secretKey := os.Getenv("MNDW_S3_SECRET_KEY")

	if endpoint == "" || region == "" || bucket == "" || accessKey == "" || secretKey == "" {
		t.Skip("set MNDW_S3_ENDPOINT, MNDW_S3_REGION, MNDW_S3_BUCKET, MNDW_S3_ACCESS_KEY, and MNDW_S3_SECRET_KEY to run live S3 checks")
	}

	folder := "mndw-backups/s3-live- " + strconv.FormatInt(time.Now().UnixNano(), 36)
	client, err := New(Options{
		Settings: store.CloudS3{
			Endpoint: endpoint, Region: region, Bucket: bucket,
			AccessKey: accessKey, SecretKey: secretKey,
		},
		Folder: folder,
		Cloud:  cloudnet.Options{RootsPath: liveRootsPath()},
	})
	if err != nil {
		t.Fatal(err)
	}

	names := []string{"first probe", "second-probe"}

	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

		defer cancel()

		for _, name := range names {
			_ = client.Delete(cleanupCtx, name)
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)

	defer cancel()

	bodies := [][]byte{bytes.Repeat([]byte("c"), 1<<20), []byte("second probe")}

	for index, name := range names {
		if err := client.Upload(ctx, name, bytes.NewReader(bodies[index]), int64(len(bodies[index])), nil); err != nil {
			t.Fatal(err)
		}
	}

	entries, err := client.List(ctx)
	if err != nil {
		t.Fatal(err)
	}

	for index, name := range names {
		if !hasEntry(entries, name, int64(len(bodies[index]))) {
			t.Fatalf("uploaded object %q missing from listing", name)
		}

		entry, err := client.Stat(ctx, name)
		if err != nil || entry.Size != int64(len(bodies[index])) {
			t.Fatalf("Stat for object %q returned %#v, %v", name, entry, err)
		}
	}

	for _, name := range names {
		if err := client.Delete(ctx, name); err != nil {
			t.Fatalf("Delete for object %q failed: %v", name, err)
		}
	}

	if _, err := client.Stat(ctx, names[0]); !errors.Is(err, cloud.ErrNotFound) {
		t.Fatalf("Stat after Delete returned %v, want ErrNotFound", err)
	}

	if err := client.Delete(ctx, names[0]); err != nil {
		t.Fatalf("second Delete for object %q failed: %v", names[0], err)
	}
}

func liveRootsPath() string {
	if rootsPath := os.Getenv("MNDW_S3_ROOTS"); rootsPath != "" {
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
