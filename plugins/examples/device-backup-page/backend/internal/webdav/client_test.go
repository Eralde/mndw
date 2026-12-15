package webdav

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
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
	fake := newWebDAVFake()

	fake.setCollection("/dav/user/one")
	fake.setCollection("/dav/user/one/two")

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

	stored, ok := fake.file("/dav/user/one/two/" + name)

	if !ok || !bytes.Equal(stored, body) {
		t.Fatalf("final file %q, present %v", stored, ok)
	}

	if _, ok := fake.file("/dav/user/one/two/" + tempPrefix + name); ok {
		t.Fatal("temporary file remains after MOVE")
	}

	requests := fake.requestsSnapshot()
	wantMethods := []string{http.MethodPut, "PROPFIND", "MOVE"}

	if len(requests) != len(wantMethods) {
		t.Fatalf("requests %#v", requests)
	}

	for i, method := range wantMethods {
		if requests[i].method != method {
			t.Fatalf("request %d method %q, want %q", i, requests[i].method, method)
		}

		if requests[i].authorization != "Basic "+base64.StdEncoding.EncodeToString([]byte("router-user:router-password")) {
			t.Fatalf("request %d has no configured Basic auth", i)
		}
	}

	put := requests[0]

	if put.contentLength != int64(len(body)) || put.bodyBytes != len(body) {
		t.Fatalf("PUT length %d, received %d, want %d", put.contentLength, put.bodyBytes, len(body))
	}

	if requests[1].depth != "0" || requests[2].overwrite != "F" || requests[2].destination == "" || put.expect != "100-continue" {
		t.Fatalf("size or MOVE headers missing: %#v", requests[1:])
	}

	if progress.Load() != int64(len(body)) {
		t.Fatalf("reported sent %d, want %d", progress.Load(), len(body))
	}
}

func TestUploadRewindsBodyAfterRefusedPUT(t *testing.T) {
	cases := []struct {
		name          string
		firstPutRead  int
		wantBodyBytes int
	}{
		{name: "partial body", firstPutRead: 256 << 10, wantBodyBytes: 256 << 10},
		{name: "whole body", firstPutRead: -1, wantBodyBytes: 8 << 20},
	}

	body := bytes.Repeat([]byte("x"), 8<<20)

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			fake := newWebDAVFake()

			fake.setCollection("/dav/user")

			fake.firstPutRead = test.firstPutRead

			server := httptest.NewTLSServer(fake)

			defer server.Close()

			client := newWebDAVClient(t, server, "one/two")
			var progress atomic.Int64

			if err := client.Upload(context.Background(), "copy", bytes.NewReader(body), int64(len(body)), func(delta int64) {
				progress.Add(delta)
			}); err != nil {
				t.Fatal(err)
			}

			stored, ok := fake.file("/dav/user/one/two/copy")

			if !ok || !bytes.Equal(stored, body) {
				t.Fatalf("stored body matches upload: present %v, length %d, want %d", ok, len(stored), len(body))
			}

			requests := fake.requestsSnapshot()

			if len(requests) < 4 || requests[0].method != http.MethodPut || requests[0].bodyBytes != test.wantBodyBytes {
				t.Fatalf("first refused PUT %#v, want %d bytes read", requests, test.wantBodyBytes)
			}

			if progress.Load() != int64(len(body)) {
				t.Fatalf("reported sent %d, want %d after retry", progress.Load(), len(body))
			}
		})
	}
}

func TestUploadTracksTransportReplaysOnClosedReusedConnection(t *testing.T) {
	var putCalls atomic.Int32
	var propfindCalls atomic.Int32
	var closedReusedConnection atomic.Bool
	storedBody := make(chan []byte, 1)
	idleServerConnections := make(chan net.Conn, 1)
	var idleServerConnection net.Conn
	bodySize := 8 << 20
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "PROPFIND":
			if propfindCalls.Add(1) == 1 {
				w.WriteHeader(http.StatusNotFound)

				return
			}

			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(207)

			_, _ = fmt.Fprintf(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>temp</d:href><d:propstat><d:prop><d:getcontentlength>%d</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, bodySize)
		case http.MethodPut:
			switch putCalls.Add(1) {
			case 1:
				_, _ = io.CopyN(io.Discard, r.Body, 256<<10)

				w.WriteHeader(http.StatusConflict)
			case 2:
				body, err := io.ReadAll(r.Body)
				if err != nil {
					http.Error(w, "bad body", http.StatusBadRequest)

					return
				}

				storedBody <- body

				w.WriteHeader(http.StatusCreated)
			default:
				w.WriteHeader(http.StatusInternalServerError)
			}
		case "MKCOL":
			w.WriteHeader(http.StatusCreated)
		case "MOVE":
			w.WriteHeader(http.StatusCreated)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	server.Config.ConnState = func(conn net.Conn, state http.ConnState) {
		if state == http.StateIdle {
			select {
			case idleServerConnections <- conn:
			default:
			}
		}
	}

	server.StartTLS()

	defer server.Close()

	roots := x509.NewCertPool()

	roots.AddCert(server.Certificate())

	dialer := &net.Dialer{}
	dial := func(ctx context.Context, network string, address string) (net.Conn, error) {
		conn, err := dialer.DialContext(ctx, network, address)
		if err != nil {
			return nil, err
		}

		return &failNextWriteConn{
			Conn: conn,
			closePeer: func() {
				if idleServerConnection != nil {
					_ = idleServerConnection.Close()
				}
			},
		}, nil
	}
	client, err := New(Options{
		BaseURL: server.URL + "/dav/user/", Folder: "one", User: "router-user", Password: "router-password",
		Cloud: cloudnet.Options{RootCAs: roots, Dial: dial, IdleTimeout: time.Second}, DeleteTimeout: 40 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := client.Stat(context.Background(), "preflight"); !errors.Is(err, cloud.ErrNotFound) {
		t.Fatalf("preflight Stat error %v, want not found", err)
	}

	select {
	case idleServerConnection = <-idleServerConnections:
	case <-time.After(time.Second):
		t.Fatal("Stat connection did not become idle")
	}

	gotConnections := make(chan httptrace.GotConnInfo, 16)
	trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) {
		gotConnections <- info

		if info.Reused && closedReusedConnection.CompareAndSwap(false, true) {
			tlsConnection, ok := info.Conn.(interface{ NetConn() net.Conn })

			if !ok {
				t.Errorf("reused connection type %T does not expose its network connection", info.Conn)

				return
			}

			writeConnection, ok := tlsConnection.NetConn().(*failNextWriteConn)

			if !ok {
				t.Errorf("reused network connection type %T, want *failNextWriteConn", tlsConnection.NetConn())

				return
			}

			writeConnection.failNextWrite.Store(true)
		}
	}}
	ctx := httptrace.WithClientTrace(context.Background(), trace)
	body := bytes.Repeat([]byte("x"), bodySize)
	var progress atomic.Int64

	if err := client.Upload(ctx, "copy", bytes.NewReader(body), int64(len(body)), func(delta int64) {
		progress.Add(delta)
	}); err != nil {
		t.Fatalf("upload error %v; PUT calls %d, GotConn callbacks %d", err, putCalls.Load(), len(gotConnections))
	}

	select {
	case stored := <-storedBody:
		if !bytes.Equal(stored, body) {
			t.Fatalf("stored body length %d does not match input length %d", len(stored), len(body))
		}
	default:
		t.Fatal("retry PUT did not store a body")
	}

	if progress.Load() != int64(len(body)) {
		t.Fatalf("reported sent %d, want %d after transport and WebDAV retries", progress.Load(), len(body))
	}

	var connections []httptrace.GotConnInfo

	for len(gotConnections) > 0 {
		connections = append(connections, <-gotConnections)
	}

	if len(connections) < 2 || !connections[0].Reused || connections[1].Reused {
		t.Fatalf("upload connections %#v, want reused connection followed by fresh transport retry", connections)
	}

	if putCalls.Load() != 2 {
		t.Fatalf("server PUT calls %d, want transport replay and WebDAV retry", putCalls.Load())
	}
}

// failNextWriteConn fails one reused request before it writes request bytes.
type failNextWriteConn struct {
	net.Conn
	failNextWrite atomic.Bool
	closePeer     func()
}

func (c *failNextWriteConn) Write(buffer []byte) (int, error) {
	if c.failNextWrite.CompareAndSwap(true, false) {
		c.closePeer()

		return 0, errors.New("injected stale connection write")
	}

	return c.Conn.Write(buffer)
}

func TestUploadSizeMismatchDoesNotMove(t *testing.T) {
	fake := newWebDAVFake()

	fake.setCollection("/dav/user")

	fake.sizeDelta = 1
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")
	err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("data")), 4, nil)
	if errorCode(err) != cloud.CodeBadSize {
		t.Fatalf("error %v, want %s", err, cloud.CodeBadSize)
	}

	for _, request := range fake.requestsSnapshot() {
		if request.method == "MOVE" {
			t.Fatal("MOVE sent after a size mismatch")
		}
	}

	requests := fake.requestsSnapshot()

	if len(requests) != 4 || requests[0].method != http.MethodPut || requests[1].method != "MKCOL" ||
		requests[2].method != http.MethodPut || requests[3].method != "PROPFIND" {
		t.Fatalf("requests %#v, want PUT, MKCOL, retry PUT, size PROPFIND", requests)
	}

	if !strings.HasSuffix(requests[1].path, "/") {
		t.Fatalf("MKCOL path %q, want trailing slash", requests[1].path)
	}
}

func TestUploadReportsMKCOLRefusalWhenRetryFails(t *testing.T) {
	var putCalls int
	var mkcolCalls int
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			putCalls++

			if putCalls == 1 {
				w.WriteHeader(http.StatusNotFound)

				return
			}

			w.WriteHeader(http.StatusConflict)
		case "MKCOL":
			mkcolCalls++

			w.WriteHeader(http.StatusForbidden)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))

	defer server.Close()

	client := newWebDAVClient(t, server, "one/two")
	err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("data")), 4, nil)
	var remoteErr *cloud.Error

	if !errors.As(err, &remoteErr) || remoteErr.Code != cloud.CodeForbidden || remoteErr.RemoteStatus != http.StatusForbidden || remoteErr.Step != "mkcol" {
		t.Fatalf("error %#v, want MKCOL 403", err)
	}

	if putCalls != 2 || mkcolCalls != 2 {
		t.Fatalf("PUT calls %d and MKCOL calls %d, want two each", putCalls, mkcolCalls)
	}
}

func TestUploadReportsRetryPUTFailureWhenMKCOLRefusedParentExists(t *testing.T) {
	var putCalls int
	var mkcolCalls int
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			putCalls++

			if putCalls == 1 {
				w.WriteHeader(http.StatusNotFound)

				return
			}

			w.WriteHeader(http.StatusInsufficientStorage)
		case "MKCOL":
			mkcolCalls++

			if mkcolCalls == 1 {
				w.WriteHeader(http.StatusMethodNotAllowed)

				return
			}

			w.WriteHeader(http.StatusCreated)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))

	defer server.Close()

	client := newWebDAVClient(t, server, "one/two")
	err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("data")), 4, nil)
	var remoteErr *cloud.Error

	if !errors.As(err, &remoteErr) || remoteErr.Code != cloud.CodeFull ||
		remoteErr.RemoteStatus != http.StatusInsufficientStorage || remoteErr.Step != "put" {
		t.Fatalf("error %#v, want cloud-full status 507 at put", err)
	}

	if putCalls != 2 || mkcolCalls != 2 {
		t.Fatalf("PUT calls %d and MKCOL calls %d, want two each", putCalls, mkcolCalls)
	}
}

func TestUploadIgnoresMKCOLRefusalWhenRetrySucceeds(t *testing.T) {
	var methods []string
	var putCalls int
	var mkcolCalls int
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		methods = append(methods, r.Method)

		switch r.Method {
		case http.MethodPut:
			putCalls++

			if putCalls == 1 {
				w.WriteHeader(http.StatusNotFound)

				return
			}

			_, _ = io.Copy(io.Discard, r.Body)

			w.WriteHeader(http.StatusCreated)
		case "MKCOL":
			mkcolCalls++

			w.WriteHeader(http.StatusMethodNotAllowed)
		case "PROPFIND":
			w.WriteHeader(207)

			_, _ = io.WriteString(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>copy</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`)
		case "MOVE":
			w.WriteHeader(http.StatusCreated)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))

	defer server.Close()

	client := newWebDAVClient(t, server, "one/two")

	if err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("data")), 4, nil); err != nil {
		t.Fatalf("upload failed after successful retry: %v", err)
	}

	if putCalls != 2 || mkcolCalls != 2 {
		t.Fatalf("PUT calls %d and MKCOL calls %d, want two each", putCalls, mkcolCalls)
	}

	wantMethods := []string{http.MethodPut, "MKCOL", "MKCOL", http.MethodPut, "PROPFIND", "MOVE"}

	if !reflect.DeepEqual(methods, wantMethods) {
		t.Fatalf("methods %#v, want %#v", methods, wantMethods)
	}
}

func TestUploadDoesNotCreateFoldersForOtherPutFailures(t *testing.T) {
	var putCalls int
	var mkcolCalls int
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			putCalls++

			w.WriteHeader(http.StatusInternalServerError)

			return
		}

		if r.Method == "MKCOL" {
			mkcolCalls++
		}

		w.WriteHeader(http.StatusNoContent)
	}))

	defer server.Close()

	client := newWebDAVClient(t, server, "one/two")
	err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("data")), 4, nil)
	if errorCode(err) != cloud.CodeServer || putCalls != 1 || mkcolCalls != 0 {
		t.Fatalf("error %v, PUT calls %d, MKCOL calls %d; want one server-error PUT and no MKCOL", err, putCalls, mkcolCalls)
	}
}

func TestDeleteMissingFileIsSuccessful(t *testing.T) {
	fake := newWebDAVFake()
	fake.deleteStatus = http.StatusNotFound
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")

	if err := client.Delete(context.Background(), "already-gone"); err != nil {
		t.Fatalf("DELETE 404 error %v, want nil", err)
	}
}

func TestInvalidNameErrorsCarryOperationStep(t *testing.T) {
	server := httptest.NewTLSServer(newWebDAVFake())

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

func TestMovePreconditionFailedReturnsStatus(t *testing.T) {
	fake := newWebDAVFake()

	fake.setCollection("/dav/user/mndw-backups")
	fake.setFile("/dav/user/mndw-backups/copy", []byte("other"))

	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newWebDAVClient(t, server, "mndw-backups")
	err := client.Upload(context.Background(), "copy", bytes.NewReader([]byte("same")), 4, nil)
	var remoteErr *cloud.Error

	if !errors.As(err, &remoteErr) || remoteErr.Code != cloud.CodeServer || remoteErr.RemoteStatus != http.StatusPreconditionFailed || remoteErr.Step != "move" {
		t.Fatalf("error %#v, want cloud-server status 412 at move", err)
	}

	requests := fake.requestsSnapshot()

	if len(requests) != 3 || requests[2].method != "MOVE" {
		t.Fatalf("requests %#v, want PUT, size PROPFIND, MOVE with no follow-up Stat", requests)
	}
}

func TestCanceledUploadDeletesTemporaryFileOnce(t *testing.T) {
	fake := newWebDAVFake()

	fake.setCollection("/dav/user/mndw-backups")

	fake.blockPut = true
	fake.putStarted = make(chan struct{}, 1)
	fake.putReleased = make(chan struct{}, 1)
	fake.releasePut = make(chan struct{})
	releasePUT := func() {
		select {
		case <-fake.releasePut:
		default:
			close(fake.releasePut)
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
	case <-fake.putStarted:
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
	case <-fake.putReleased:
	case <-time.After(time.Second):
		t.Fatal("fake PUT did not release")
	}

	deletes := 0

	for _, request := range fake.requestsSnapshot() {
		if request.method == http.MethodDelete && request.path == "/dav/user/mndw-backups/"+tempPrefix+"copy" {
			deletes++
		}
	}

	if deletes != 1 {
		t.Fatalf("temporary DELETE count %d, want one", deletes)
	}
}

func TestListUsesDepthAndDirectChildren(t *testing.T) {
	fake := newWebDAVFake()

	fake.setCollection("/dav/user/mndw-backups")
	fake.setFile("/dav/user/mndw-backups/copy", []byte("file"))
	fake.setFile("/dav/user/mndw-backups/nested/child", []byte("ignore"))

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

	requests := fake.requestsSnapshot()

	if len(requests) != 1 || requests[0].method != "PROPFIND" || requests[0].depth != "1" {
		t.Fatalf("requests %#v", requests)
	}

	if !strings.Contains(requests[0].body, "<d:getcontentlength/>") || !strings.Contains(requests[0].body, "<d:resourcetype/>") {
		t.Fatalf("PROPFIND properties %q", requests[0].body)
	}
}

func TestStatMissingReturnsNotFoundSentinel(t *testing.T) {
	fake := newWebDAVFake()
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

			rows, err := decodeMultistatus(file, maxListBytes, "list", "dav.example.invalid")
			if err != nil {
				t.Fatal(err)
			}

			got, err := listEntries(rows, requested, "dav.example.invalid")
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

	if len(liveFixtures) == 0 {
		t.Fatal("no live PROPFIND fixtures found")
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

			rows, err := decodeMultistatus(file, maxListBytes, "list", "dav.example.invalid")
			if err != nil {
				t.Fatal(err)
			}

			entries, err := listEntries(rows, requested, "dav.example.invalid")
			if err != nil {
				t.Fatal(err)
			}

			if !hasEntry(entries, liveCopyName, 1<<20) {
				t.Fatalf("live fixture entries %#v do not contain expected copy", entries)
			}

			for _, entry := range entries {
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

	_, err := decodeMultistatus(strings.NewReader(body.String()), maxListBytes, "list", "dav.example.invalid")
	if errorCode(err) != cloud.CodeListTooBig {
		t.Fatalf("error %v, want %s", err, cloud.CodeListTooBig)
	}
}

func TestMultistatusStopsAboveByteLimit(t *testing.T) {
	body := `<d:multistatus xmlns:d="DAV:"><d:response><d:href>` + strings.Repeat("x", 256) +
		`</d:href><d:propstat><d:prop><d:getcontentlength>1</d:getcontentlength></d:prop>` +
		`<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
	_, err := decodeMultistatus(strings.NewReader(body), 128, "list", "dav.example.invalid")
	if errorCode(err) != cloud.CodeListTooBig {
		t.Fatalf("error %v, want %s", err, cloud.CodeListTooBig)
	}
}

func TestMultistatusPassesContextErrors(t *testing.T) {
	for _, want := range []error{context.Canceled, context.DeadlineExceeded} {
		t.Run(want.Error(), func(t *testing.T) {
			_, err := decodeMultistatus(readError{err: want}, maxListBytes, "list", "dav.example.invalid")
			if !errors.Is(err, want) {
				t.Fatalf("error %v, want %v", err, want)
			}
		})
	}
}

type readError struct {
	err error
}

func (r readError) Read([]byte) (int, error) {
	return 0, r.err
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

	rows, err := decodeMultistatus(strings.NewReader(body), maxListBytes, "list", "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	entries, err := listEntries(rows, requested, "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	if !reflect.DeepEqual(entries, []cloud.Entry{{Name: "valid-copy", Size: 12}}) {
		t.Fatalf("listing entries %#v, want only valid-copy", entries)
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
	rows, err := decodeMultistatus(strings.NewReader(validBody), maxListBytes, "list", "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	entries, err := listEntries(rows, requested, "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	if !reflect.DeepEqual(entries, []cloud.Entry{{Name: "copy", Size: 4}}) {
		t.Fatalf("listing entries %#v", entries)
	}

	noRootBody := `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/mndw-backups/copy</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
	rows, err = decodeMultistatus(strings.NewReader(noRootBody), maxListBytes, "list", "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	_, err = listEntries(rows, requested, "dav.example.invalid")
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
	rows, err := decodeMultistatus(strings.NewReader(body), maxStatBytes, "stat", "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	_, err = statEntry(rows, requested, "stat", "dav.example.invalid", false)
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

	return client
}

func errorCode(err error) string {
	var cloudErr *cloud.Error

	if errors.As(err, &cloudErr) {
		return cloudErr.Code
	}

	return ""
}
