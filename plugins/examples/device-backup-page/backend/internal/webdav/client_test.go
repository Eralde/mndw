package webdav

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
	"device-backup-page/internal/naming"
	"device-backup-page/internal/webdav/webdavtest"
)

func TestWebDAVStatusCodes(t *testing.T) {
	cases := []struct {
		status int
		want   string
	}{
		{http.StatusUnauthorized, cloud.CodeAuth},
		{http.StatusForbidden, cloud.CodeForbidden},
		{http.StatusNotFound, cloud.CodeNotFound},
		{http.StatusConflict, cloud.CodeNotFound},
		{http.StatusRequestEntityTooLarge, cloud.CodeFull},
		{http.StatusInsufficientStorage, cloud.CodeFull},
		{http.StatusLocked, cloud.CodeLocked},
		{http.StatusInternalServerError, cloud.CodeServer},
		{http.StatusTeapot, cloud.CodeServer},
		{http.StatusTemporaryRedirect, cloud.CodeMoved},
	}

	for _, test := range cases {
		t.Run(fmt.Sprint(test.status), func(t *testing.T) {
			resp := &http.Response{StatusCode: test.status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("private body"))}

			resp.Header.Set("Location", "https://next.example.invalid/path")

			err := statusError(resp, "put", "cloud.example.invalid")

			if got := errorCode(err); got != test.want {
				t.Fatalf("code %q, want %q", got, test.want)
			}

			if strings.Contains(err.Error(), "private") || strings.Contains(err.Error(), "example.invalid") {
				t.Fatalf("unsafe error text %q", err.Error())
			}

			if test.status == http.StatusTemporaryRedirect {
				var remoteErr *cloud.Error

				if !errors.As(err, &remoteErr) || remoteErr.Host != "next.example.invalid" {
					t.Fatalf("moved host %#v", remoteErr)
				}
			}
		})
	}
}

func TestMovedHostIsOmittedWhenLocationIsUnsafe(t *testing.T) {
	resp := &http.Response{StatusCode: http.StatusMovedPermanently, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(""))}

	resp.Header.Set("Location", "https://bad_host.example.invalid/path")

	var remoteErr *cloud.Error

	if err := statusError(resp, "put", "cloud.example.invalid"); !errors.As(err, &remoteErr) {
		t.Fatalf("error %v", err)
	}

	if remoteErr.Host != "" {
		t.Fatalf("host %q, want empty", remoteErr.Host)
	}
}

func TestNewRejectsUnsafeBaseURLAndEscapesSegments(t *testing.T) {
	for _, baseURL := range []string{
		"http://dav.example.invalid/",
		"https://user@dav.example.invalid/",
		"https://dav.example.invalid/path?",
		"https://dav.example.invalid/path#",
	} {
		t.Run(baseURL, func(t *testing.T) {
			_, err := New(Options{BaseURL: baseURL, Folder: "mndw-backups", Cloud: cloudnet.Options{RootCAs: x509.NewCertPool()}})
			if errorCode(err) != cloud.CodeBadCloudURL {
				t.Fatalf("error %v, want %s", err, cloud.CodeBadCloudURL)
			}
		})
	}

	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))

	defer server.Close()

	client := newWebDAVClient(t, server, "one/two space")
	got := client.fileURL("copy with space").EscapedPath()
	want := "/dav/user/one/two%20space/copy%20with%20space"

	if got != want {
		t.Fatalf("escaped path %q, want %q", got, want)
	}
}

func TestWithTrailingSlashPreservesEscapedPath(t *testing.T) {
	target, err := url.Parse("https://dav.example.invalid/dav/%40/user")
	if err != nil {
		t.Fatal(err)
	}

	got := withTrailingSlash(target)

	if got.Path != "/dav/@/user/" || got.EscapedPath() != "/dav/%40/user/" {
		t.Fatalf("trailing slash URL path %q escaped %q", got.Path, got.EscapedPath())
	}

	if again := withTrailingSlash(got); again.EscapedPath() != got.EscapedPath() {
		t.Fatalf("adding a trailing slash twice changed path to %q", again.EscapedPath())
	}
}

func TestUploadStagesChecksSizeAndMoves(t *testing.T) {
	fake := webdavtest.New()

	fake.SetCollection("/dav/user/one")

	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "one/two")
	name := liveCopyName
	body := []byte("backup payload")
	var progress atomic.Int64

	if err := client.Upload(context.Background(), name, bytes.NewReader(body), int64(len(body)), func(total int64) {
		progress.Add(total)
	}); err != nil {
		t.Fatal(err)
	}

	stored, ok := fake.File("/dav/user/one/two/" + name)

	if !ok || !bytes.Equal(stored, body) {
		t.Fatalf("final file %q, present %v", stored, ok)
	}

	if _, ok := fake.File("/dav/user/one/two/" + tempPrefix + name); ok {
		t.Fatal("temporary file remains after MOVE")
	}

	requests := fake.Requests()
	wantMethods := []string{"MKCOL", "MKCOL", http.MethodPut, "PROPFIND", "MOVE"}

	if len(requests) != len(wantMethods) {
		t.Fatalf("requests %#v", requests)
	}

	for i, method := range wantMethods {
		if requests[i].Method != method {
			t.Fatalf("request %d method %q, want %q", i, requests[i].Method, method)
		}

		if requests[i].Authorization != "Basic "+base64.StdEncoding.EncodeToString([]byte("router-user:router-password")) {
			t.Fatalf("request %d has no configured Basic auth", i)
		}
	}

	put := requests[2]

	if put.ContentLength != int64(len(body)) || put.BodyBytes != len(body) {
		t.Fatalf("PUT length %d, received %d, want %d", put.ContentLength, put.BodyBytes, len(body))
	}

	if requests[3].Depth != "0" || requests[4].Overwrite != "F" || requests[4].Destination == "" || put.Expect != "100-continue" {
		t.Fatalf("size or MOVE headers missing: %#v", requests[3:])
	}

	if !strings.HasSuffix(requests[0].Path, "/") || !strings.HasSuffix(requests[1].Path, "/") {
		t.Fatalf("MKCOL paths must end in slash: %#v", requests[:2])
	}

	if progress.Load() != int64(len(body)) {
		t.Fatalf("reported sent %d, want %d", progress.Load(), len(body))
	}
}

func TestUploadSizeMismatchDoesNotMove(t *testing.T) {
	fake := webdavtest.New()
	fake.SizeDelta = 1
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")
	err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("data")), 4, nil)
	if errorCode(err) != cloud.CodeBadSize {
		t.Fatalf("error %v, want %s", err, cloud.CodeBadSize)
	}

	for _, request := range fake.Requests() {
		if request.Method == "MOVE" {
			t.Fatal("MOVE sent after a size mismatch")
		}
	}
}

func TestMakeFoldersRecognizesExistingCollectionAfterOtherErrors(t *testing.T) {
	for _, status := range []int{http.StatusConflict, http.StatusForbidden, http.StatusMovedPermanently} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			fake := webdavtest.New()

			fake.SetCollection("/dav/user/mndw-backups")

			fake.MKCOLStatus = status
			server := httptest.NewTLSServer(fake)

			defer server.Close()

			client := newWebDAVClient(t, server, "mndw-backups")

			if err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("data")), 4, nil); err != nil {
				t.Fatalf("existing collection rejected after MKCOL %d: %v", status, err)
			}

			requests := fake.Requests()

			if len(requests) < 2 || requests[0].Method != "MKCOL" || !strings.HasSuffix(requests[0].Path, "/") ||
				requests[1].Method != "PROPFIND" || requests[1].Depth != "0" {
				t.Fatalf("requests %#v, want trailing-slash MKCOL then depth-0 collection probe", requests)
			}
		})
	}
}

func TestDeleteMissingFileIsSuccessful(t *testing.T) {
	fake := webdavtest.New()
	fake.DeleteStatus = http.StatusNotFound
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")

	if err := client.Delete(context.Background(), "already-gone"); err != nil {
		t.Fatalf("DELETE 404 error %v, want nil", err)
	}
}

func TestCleanupLiveFolderRemovesFilesTempsAndCollection(t *testing.T) {
	fake := webdavtest.New()
	folderPath := "/dav/user/mndw-backups/c2-live-test"
	copyPath := folderPath + "/" + liveCopyName
	tempPath := folderPath + "/" + tempPrefix + liveCopyName

	fake.SetCollection(folderPath)
	fake.SetFile(copyPath, []byte("copy"))
	fake.SetFile(tempPath, []byte("partial"))

	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups/c2-live-test")

	client.cleanupLiveFolder(context.Background(), liveCopyName)

	if _, ok := fake.File(copyPath); ok {
		t.Fatal("copy remains after live cleanup")
	}

	if _, ok := fake.File(tempPath); ok {
		t.Fatal("temporary file remains after live cleanup")
	}

	if fake.HasCollection(folderPath) {
		t.Fatal("live test collection remains after cleanup")
	}

	foundFolderDelete := false

	for _, request := range fake.Requests() {
		if request.Method == http.MethodDelete && request.Path == folderPath+"/" {
			foundFolderDelete = true
		}
	}

	if !foundFolderDelete {
		t.Fatal("cleanup did not DELETE the live test folder")
	}
}

func TestInvalidNameErrorsCarryOperationStep(t *testing.T) {
	server := httptest.NewTLSServer(webdavtest.New())

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")

	checks := []struct {
		name string
		step string
		run  func() error
	}{
		{name: "upload", step: "put", run: func() error {
			return client.Upload(context.Background(), "bad/name", bytes.NewReader(nil), 0, nil)
		}},
		{name: "stat", step: "stat", run: func() error {
			_, err := client.Stat(context.Background(), "bad/name")

			return err
		}},
		{name: "delete", step: "delete", run: func() error {
			return client.Delete(context.Background(), "bad/name")
		}},
	}

	for _, check := range checks {
		t.Run(check.name, func(t *testing.T) {
			err := check.run()
			var remoteErr *cloud.Error

			if !errors.As(err, &remoteErr) || remoteErr.Code != cloud.CodeServer || remoteErr.Step != check.step {
				t.Fatalf("error %#v, want cloud-server step %q", err, check.step)
			}
		})
	}
}

func TestMoveRaceUsesStatSize(t *testing.T) {
	for _, test := range []struct {
		name string
		data []byte
		want string
	}{
		{name: "same size", data: []byte("same"), want: ""},
		{name: "different size", data: []byte("other length"), want: cloud.CodeExists},
	} {
		t.Run(test.name, func(t *testing.T) {
			fake := webdavtest.New()
			fake.MoveStatus = http.StatusPreconditionFailed

			fake.SetFile("/dav/user/mndw-backups/copy", test.data)

			server := httptest.NewTLSServer(fake)

			defer server.Close()

			client := newWebDAVClient(t, server, "mndw-backups")
			err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("same")), 4, nil)

			if got := errorCode(err); got != test.want {
				t.Fatalf("code %q, want %q (error %v)", got, test.want, err)
			}

			requests := fake.Requests()

			if len(requests) < 2 || requests[len(requests)-2].Method != "PROPFIND" || requests[len(requests)-2].Depth != "0" ||
				requests[len(requests)-1].Method != http.MethodDelete {
				t.Fatalf("final requests %#v, want Stat then temp DELETE after 412", requests)
			}

			if _, ok := fake.File("/dav/user/mndw-backups/" + tempPrefix + "copy"); ok {
				t.Fatal("temporary file remains after 412 handling")
			}
		})
	}
}

func TestCanceledUploadDeletesTemporaryFileOnce(t *testing.T) {
	fake := webdavtest.New()
	fake.BlockPUT = true
	fake.PUTStarted = make(chan struct{}, 1)
	fake.PUTReleased = make(chan struct{}, 1)
	fake.ReleasePUT = make(chan struct{})
	releasePUT := func() {
		select {
		case <-fake.ReleasePUT:
		default:
			close(fake.ReleasePUT)
		}
	}

	defer releasePUT()

	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)

	go func() {
		done <- client.Upload(ctx, "copy", bytes.NewReader([]byte("data")), 4, nil)
	}()

	select {
	case <-fake.PUTStarted:
	case <-time.After(time.Second):
		t.Fatal("PUT did not start")
	}

	cancel()

	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("upload error %v, want cancellation", err)
		}
	case <-time.After(time.Second):
		t.Fatal("canceled upload did not finish")
	}

	releasePUT()

	select {
	case <-fake.PUTReleased:
	case <-time.After(time.Second):
		t.Fatal("fake PUT did not release")
	}

	deletes := 0

	for _, request := range fake.Requests() {
		if request.Method == http.MethodDelete && request.Path == "/dav/user/mndw-backups/"+tempPrefix+"copy" {
			deletes++
		}
	}

	if deletes != 1 {
		t.Fatalf("temporary DELETE count %d, want one", deletes)
	}
}

func TestListUsesDepthAndDirectChildren(t *testing.T) {
	fake := webdavtest.New()

	fake.SetCollection("/dav/user/mndw-backups")
	fake.SetFile("/dav/user/mndw-backups/copy", []byte("file"))
	fake.SetFile("/dav/user/mndw-backups/nested/child", []byte("ignore"))

	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")
	entries, err := client.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if len(entries) != 1 || entries[0].Name != "copy" || entries[0].Size != 4 {
		t.Fatalf("entries %#v", entries)
	}

	requests := fake.Requests()

	if len(requests) != 1 || requests[0].Method != "PROPFIND" || requests[0].Depth != "1" {
		t.Fatalf("requests %#v", requests)
	}

	if !strings.Contains(requests[0].Body, "<d:getcontentlength/>") || !strings.Contains(requests[0].Body, "<d:resourcetype/>") {
		t.Fatalf("PROPFIND properties %q", requests[0].Body)
	}
}

func TestStatMissingReturnsNotFoundSentinel(t *testing.T) {
	fake := webdavtest.New()
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")
	_, err := client.Stat(context.Background(), "missing")
	if !errors.Is(err, cloud.ErrNotFound) {
		t.Fatalf("error %v, want cloud.ErrNotFound", err)
	}
}

func TestMultistatusFixtures(t *testing.T) {
	cases := []struct {
		file string
		url  string
		want []cloud.Entry
	}{
		{
			file: "propfind-nextcloud.xml",
			url:  "https://dav.example.invalid/remote.php/dav/files/demo/mndw-backups/",
			want: []cloud.Entry{
				{Name: liveCopyName, Size: 1048576},
				{Name: tempPrefix + liveCopyName, Size: 16, Temp: true, Copy: liveCopyName},
			},
		},
		{
			file: "propfind-yandex.xml",
			url:  "https://dav.example.invalid/disk/mndw-backups/",
			want: []cloud.Entry{
				{Name: liveCopyName, Size: 4096},
				{Name: tempPrefix + liveCopyName, Size: 16, Temp: true, Copy: liveCopyName},
			},
		},
		{
			file: "propfind-apache.xml",
			url:  "https://dav.example.invalid/dav/mndw-backups/",
			want: []cloud.Entry{{Name: liveCopyName, Size: 98304}},
		},
	}

	for _, test := range cases {
		t.Run(test.file, func(t *testing.T) {
			file, err := os.Open("testdata/" + test.file)
			if err != nil {
				t.Fatal(err)
			}

			defer file.Close()

			requested, err := url.Parse(test.url)
			if err != nil {
				t.Fatal(err)
			}

			got, _, err := decodeMultistatus(file, requested, true, "list", "dav.example.invalid")
			if err != nil {
				t.Fatal(err)
			}

			if !reflect.DeepEqual(got, test.want) {
				t.Fatalf("entries %#v, want %#v", got, test.want)
			}

			for _, entry := range got {
				name := entry.Name

				if entry.Temp {
					name = entry.Copy
				}

				if _, ok := naming.Parse(name); !ok {
					t.Errorf("fixture entry %q is not accepted by naming.Parse", name)
				}
			}
		})
	}

	liveFixtures, err := filepath.Glob("testdata/propfind-live-*.xml")
	if err != nil {
		t.Fatal(err)
	}

	for _, fixturePath := range liveFixtures {
		t.Run(filepath.Base(fixturePath), func(t *testing.T) {
			file, err := os.Open(fixturePath)
			if err != nil {
				t.Fatal(err)
			}

			defer file.Close()

			requested, err := url.Parse("https://dav.example.invalid/fixture/mndw-backups/")
			if err != nil {
				t.Fatal(err)
			}

			result, err := decodeMultistatusDetailed(file, requested, true, "list", "dav.example.invalid")
			if err != nil {
				t.Fatal(err)
			}

			if !result.folder || !hasEntry(result.entries, liveCopyName, 1<<20) {
				t.Fatalf("live fixture result %#v does not contain expected folder and copy", result)
			}

			for _, entry := range result.entries {
				name := entry.Name

				if entry.Temp {
					name = entry.Copy
				}

				if _, ok := naming.Parse(name); !ok {
					t.Errorf("live fixture entry %q is not accepted by naming.Parse", name)
				}
			}
		})
	}
}

func TestMultistatusStopsAboveEntryLimit(t *testing.T) {
	var body strings.Builder

	body.WriteString(`<d:multistatus xmlns:d="DAV:">`)

	for i := 0; i <= maxListEntries; i++ {
		body.WriteString(`<d:response/>`)
	}

	body.WriteString(`</d:multistatus>`)

	requested, err := url.Parse("https://dav.example.invalid/dav/mndw-backups/")
	if err != nil {
		t.Fatal(err)
	}

	_, _, err = decodeMultistatus(strings.NewReader(body.String()), requested, true, "list", "dav.example.invalid")
	if errorCode(err) != cloud.CodeListTooBig {
		t.Fatalf("error %v, want %s", err, cloud.CodeListTooBig)
	}
}

func TestMultistatusStopsAboveByteLimit(t *testing.T) {
	requested, err := url.Parse("https://dav.example.invalid/dav/mndw-backups/")
	if err != nil {
		t.Fatal(err)
	}

	body := `<d:multistatus xmlns:d="DAV:"><d:response><d:href>` + strings.Repeat("x", 256) + `</d:href></d:response></d:multistatus>`

	_, err = decodeMultistatusWithLimit(strings.NewReader(body), requested, true, "list", "dav.example.invalid", 128)
	if errorCode(err) != cloud.CodeListTooBig {
		t.Fatalf("error %v, want %s", err, cloud.CodeListTooBig)
	}
}

func TestListingSkipsInvalidEntries(t *testing.T) {
	requested, err := url.Parse("https://dav.example.invalid/dav/mndw-backups/")
	if err != nil {
		t.Fatal(err)
	}

	body := `<d:multistatus xmlns:d="DAV:">` +
		`<d:response><d:href>/dav/mndw-backups/</d:href><d:propstat><d:prop><d:getcontentlength>0</d:getcontentlength><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`<d:response><d:href>forbidden</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>` +
		`<d:response><d:href>locked</d:href><d:propstat><d:prop><d:getcontentlength>10</d:getcontentlength></d:prop><d:status>HTTP/1.1 423 Locked</d:status></d:propstat></d:response>` +
		`<d:response><d:href>copy?download=1</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`<d:response><d:href>missing-length</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`<d:response><d:href>unavailable-length</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>` +
		`<d:response><d:href>bad-length</d:href><d:propstat><d:prop><d:getcontentlength>four</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`<d:response><d:href>negative-length</d:href><d:propstat><d:prop><d:getcontentlength>-1</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`<d:response><d:href>encoded%2Fchild</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`<d:response><d:href>/dav/mndw-backups/nested/child</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`<d:response><d:href>%2e%2e/escaped</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`<d:response><d:href>valid-copy</d:href><d:propstat><d:prop><d:getcontentlength>12</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
		`</d:multistatus>`

	result, err := decodeMultistatusDetailed(strings.NewReader(body), requested, true, "list", "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	if !result.folder || !reflect.DeepEqual(result.entries, []cloud.Entry{{Name: "valid-copy", Size: 12}}) {
		t.Fatalf("listing result %#v, want only valid-copy", result)
	}
}

func TestStatAcceptsSingleSuccessfulResourceRegardlessOfHref(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(207)

		_, _ = io.WriteString(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>http://backend:8080/DAV/USER/MNDW-BACKUPS/COPY</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`)
	}))

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")
	entry, err := client.Stat(context.Background(), "copy")
	if err != nil {
		t.Fatal(err)
	}

	if entry.Name != "copy" || entry.Size != 4 {
		t.Fatalf("Stat entry %#v, want copy size 4", entry)
	}
}

func TestListingMatchesPathOnlyAndRequiresFolderResponse(t *testing.T) {
	requested, err := url.Parse("https://dav.example.invalid/dav/mndw-backups/")
	if err != nil {
		t.Fatal(err)
	}

	validBody := `<d:multistatus xmlns:d="DAV:"><d:response><d:href>http://backend:8080/dav/mndw-backups/</d:href><d:propstat><d:prop><d:getcontentlength>0</d:getcontentlength><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>http://backend:8080/dav/mndw-backups/copy</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
	result, err := decodeMultistatusDetailed(strings.NewReader(validBody), requested, true, "list", "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	if !result.folder || !reflect.DeepEqual(result.entries, []cloud.Entry{{Name: "copy", Size: 4}}) {
		t.Fatalf("listing result %#v", result)
	}

	noRootBody := `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/mndw-backups/copy</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
	_, err = decodeMultistatusDetailed(strings.NewReader(noRootBody), requested, true, "list", "dav.example.invalid")
	if errorCode(err) != cloud.CodeServer {
		t.Fatalf("no-folder listing error %v, want %s", err, cloud.CodeServer)
	}
}

func TestDepthZeroKeepsInvalidResourceStrict(t *testing.T) {
	requested, err := url.Parse("https://dav.example.invalid/dav/mndw-backups/copy")
	if err != nil {
		t.Fatal(err)
	}

	body := `<d:multistatus xmlns:d="DAV:"><d:response><d:href>http://backend:8080/elsewhere</d:href><d:propstat><d:prop><d:getcontentlength>bad</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
	_, _, err = decodeMultistatus(strings.NewReader(body), requested, false, "stat", "dav.example.invalid")
	if errorCode(err) != cloud.CodeServer {
		t.Fatalf("depth-0 invalid size error %v, want %s", err, cloud.CodeServer)
	}
}

func TestBasicAuthOnlyUsesConfiguredOrigin(t *testing.T) {
	targetAuthorization := make(chan string, 1)
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetAuthorization <- r.Header.Get("Authorization")

		w.WriteHeader(http.StatusNoContent)
	}))

	defer target.Close()

	source := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))

	defer source.Close()

	roots := x509.NewCertPool()

	roots.AddCert(target.Certificate())
	roots.AddCert(source.Certificate())

	client, err := New(Options{
		BaseURL: source.URL + "/dav/", Folder: "mndw-backups", User: "router-user", Password: "router-password",
		Cloud: cloudnet.Options{RootCAs: roots},
	})
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(client.CloseIdleConnections)

	other, err := http.NewRequest(http.MethodGet, target.URL, nil)
	if err != nil {
		t.Fatal(err)
	}

	resp, err := client.do(other, "stat")
	if err != nil {
		t.Fatal(err)
	}

	_ = resp.Body.Close()

	select {
	case authorization := <-targetAuthorization:
		if authorization != "" {
			t.Fatalf("authorization sent to another origin: %q", authorization)
		}
	case <-time.After(time.Second):
		t.Fatal("target server did not receive request")
	}
}

func newWebDAVClient(t *testing.T, server *httptest.Server, folder string) *Client {
	t.Helper()

	roots := x509.NewCertPool()

	roots.AddCert(server.Certificate())

	client, err := New(Options{
		BaseURL: server.URL + "/dav/user/", Folder: folder, User: "router-user", Password: "router-password",
		Cloud: cloudnet.Options{RootCAs: roots, IdleTimeout: time.Second}, DeleteTimeout: 40 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(client.CloseIdleConnections)

	return client
}

func errorCode(err error) string {
	var cloudErr *cloud.Error

	if errors.As(err, &cloudErr) {
		return cloudErr.Code
	}

	return ""
}
