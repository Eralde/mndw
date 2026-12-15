package s3

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
	"device-backup-page/internal/store"
)

const (
	testAccessKey = "test-access-key"
	testSecretKey = "test-secret-key-never-log"
	testBucket    = "backup-bucket"
)

func TestS3UploadStatListDelete(t *testing.T) {
	fake := newFakeS3()
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newTestClient(t, server, "mndw backups/sub dir")
	body := []byte("backup payload")
	var sent atomic.Int64

	if err := client.Upload(context.Background(), "copy one", bytes.NewReader(body), int64(len(body)), func(delta int64) {
		sent.Add(delta)
	}); err != nil {
		t.Fatal(err)
	}

	requestLines := fake.requestLines()

	if len(requestLines) == 0 {
		t.Fatal("Upload made no request")
	}

	if got, want := requestLines[0], "PUT /backup-bucket/mndw%20backups/sub%20dir/copy%20one HTTP/1.1"; got != want {
		t.Fatalf("PUT request line %q, want %q", got, want)
	}

	if sent.Load() != int64(len(body)) {
		t.Fatalf("sent bytes %d, want PUT body size %d", sent.Load(), len(body))
	}

	entry, err := client.Stat(context.Background(), "copy one")
	if err != nil || entry.Size != int64(len(body)) {
		t.Fatalf("Stat returned %#v, %v", entry, err)
	}

	entries, err := client.List(context.Background())
	if err != nil || len(entries) != 1 || entries[0].Name != "copy one" || entries[0].Size != int64(len(body)) {
		t.Fatalf("List returned %#v, %v", entries, err)
	}

	if err := client.Delete(context.Background(), "copy one"); err != nil {
		t.Fatal(err)
	}

	if err := client.Delete(context.Background(), "missing"); err != nil {
		t.Fatalf("Delete missing object: %v", err)
	}

	if _, err := client.Stat(context.Background(), "copy one"); !errors.Is(err, cloud.ErrNotFound) {
		t.Fatalf("Stat error %v, want ErrNotFound", err)
	}
}

func TestS3WrongSecretMapsToAuth(t *testing.T) {
	fake := newFakeS3()
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newTestClient(t, server, "mndw-backups")
	client.secret = "wrong-secret"

	_, err := client.List(context.Background())
	if errorCode(err) != cloud.CodeAuth {
		t.Fatalf("error %v, want %s", err, cloud.CodeAuth)
	}
}

func TestS3StatHeadErrorCodesWithoutBodies(t *testing.T) {
	cases := []struct {
		name   string
		status int
		want   string
	}{
		{"bad request", http.StatusBadRequest, cloud.CodeRegion},
		{"forbidden", http.StatusForbidden, cloud.CodeForbidden},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, req *http.Request) {
				if !validFakeSignature(req, testSecretKey) {
					writeS3Error(writer, http.StatusForbidden, "SignatureDoesNotMatch")

					return
				}

				writer.WriteHeader(test.status)
			}))

			defer server.Close()

			client := newTestClient(t, server, "mndw-backups")
			_, err := client.Stat(context.Background(), "copy-one")
			if errorCode(err) != test.want {
				t.Fatalf("Stat error %v, want %s", err, test.want)
			}
		})
	}
}

func TestS3HashPassStopsWhenCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	body := &cancelingReadSeeker{reader: bytes.NewReader(make([]byte, 1<<20)), cancel: cancel}

	_, _, err := hashBody(ctx, body)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("hash error %v, want context cancellation", err)
	}

	if body.reads != 1 {
		t.Fatalf("hash read %d chunks after cancellation, want 1", body.reads)
	}
}

func TestS3UploadReportsLocalSizeMismatchAsReadFailed(t *testing.T) {
	fake := newFakeS3()
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newTestClient(t, server, "mndw-backups")

	err := client.Upload(context.Background(), "copy-one", bytes.NewReader([]byte("body")), 3, nil)
	if errorCode(err) != cloud.CodeReadFailed {
		t.Fatalf("Upload error %v, want %s", err, cloud.CodeReadFailed)
	}
}

func TestS3PrefixSpaceIsEncodedOnWireAndSigned(t *testing.T) {
	fake := newFakeS3()
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newTestClient(t, server, "mndw backups")

	if _, err := client.List(context.Background()); err != nil {
		t.Fatal(err)
	}

	requests := fake.requests()

	if len(requests) != 1 {
		t.Fatalf("requests %#v", requests)
	}

	want := "/backup-bucket?delimiter=%2F&list-type=2&prefix=mndw%20backups%2F"

	if requests[0] != want {
		t.Fatalf("request URI %q, want %q", requests[0], want)
	}
}

func TestS3ListReadsTwoPages(t *testing.T) {
	var mu sync.Mutex
	requests := make([]string, 0, 2)
	server := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, req *http.Request) {
		if !validFakeSignature(req, testSecretKey) {
			writeS3Error(writer, http.StatusForbidden, "SignatureDoesNotMatch")

			return
		}

		mu.Lock()

		requests = append(requests, req.RequestURI)

		mu.Unlock()

		writer.Header().Set("Content-Type", "application/xml")

		if req.URL.Query().Get("continuation-token") == "next +/" {
			_, _ = io.WriteString(writer, `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>mndw-backups/two</Key><Size>2</Size></Contents></ListBucketResult>`)

			return
		}

		_, _ = io.WriteString(writer, `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>next +/</NextContinuationToken><Contents><Key>mndw-backups/one</Key><Size>1</Size></Contents></ListBucketResult>`)
	}))

	defer server.Close()

	client := newTestClient(t, server, "mndw-backups")
	entries, err := client.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if len(entries) != 2 || entries[0].Name != "one" || entries[1].Name != "two" {
		t.Fatalf("entries %#v", entries)
	}

	mu.Lock()

	defer mu.Unlock()

	if len(requests) != 2 || !strings.Contains(requests[1], "continuation-token=next%20%2B%2F") {
		t.Fatalf("page requests %#v", requests)
	}
}

func TestS3ListStopsAtWebDAVEntryLimit(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, req *http.Request) {
		if !validFakeSignature(req, testSecretKey) {
			writeS3Error(writer, http.StatusForbidden, "SignatureDoesNotMatch")

			return
		}

		page, err := strconv.Atoi(req.URL.Query().Get("continuation-token"))
		if err != nil {
			page = 0
		}

		writer.Header().Set("Content-Type", "application/xml")

		truncated := page < 10
		_, _ = fmt.Fprintf(writer, `<ListBucketResult><IsTruncated>%t</IsTruncated>`, truncated)

		if truncated {
			_, _ = fmt.Fprintf(writer, `<NextContinuationToken>%d</NextContinuationToken>`, page+1)
		}

		count := 1000

		if page == 10 {
			count = 1
		}

		for index := 0; index < count; index++ {
			keyIndex := page*1000 + index
			_, _ = fmt.Fprintf(writer, `<Contents><Key>mndw-backups/copy-%d</Key><Size>1</Size></Contents>`, keyIndex)
		}

		_, _ = io.WriteString(writer, `</ListBucketResult>`)
	}))

	defer server.Close()

	client := newTestClient(t, server, "mndw-backups")

	if _, err := client.List(context.Background()); errorCode(err) != cloud.CodeListTooBig {
		t.Fatalf("List error %v, want %s", err, cloud.CodeListTooBig)
	}
}

func TestS3ListPageDecode(t *testing.T) {
	cases := []struct {
		name      string
		body      io.Reader
		remaining int
		wantCode  string
	}{
		{name: "empty response", remaining: maxListEntries, wantCode: cloud.CodeServer},
		{name: "wrong root", body: strings.NewReader(`<Error><Code>x</Code></Error>`), remaining: maxListEntries, wantCode: cloud.CodeServer},
		{
			name:      "body read error",
			body:      io.MultiReader(strings.NewReader("<ListBucketResult>"), iotest.ErrReader(&cloud.Error{Code: cloud.CodeUnreachable})),
			remaining: maxListEntries, wantCode: cloud.CodeUnreachable,
		},
		{
			name: "common prefixes count toward entry limit", body: strings.NewReader(`<ListBucketResult>` +
				`<CommonPrefixes><Prefix>mndw-backups/one/</Prefix></CommonPrefixes>` +
				`<CommonPrefixes><Prefix>mndw-backups/two/</Prefix></CommonPrefixes>` +
				`<Contents><Key>mndw-backups/copy</Key><Size>1</Size></Contents>` +
				`</ListBucketResult>`), remaining: 2, wantCode: cloud.CodeListTooBig,
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			remaining := test.remaining
			body := test.body

			if body == nil {
				body = strings.NewReader("")
			}

			_, err := decodeListPage(body, "mndw-backups/", &remaining, http.StatusOK)

			if errorCode(err) != test.wantCode {
				t.Fatalf("decode error %v, want %s", err, test.wantCode)
			}
		})
	}
}

func TestS3ListPageByteLimit(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, req *http.Request) {
		if !validFakeSignature(req, testSecretKey) {
			writeS3Error(writer, http.StatusForbidden, "SignatureDoesNotMatch")

			return
		}

		writer.Header().Set("Content-Type", "application/xml")

		_, _ = io.WriteString(writer, `<ListBucketResult><NextContinuationToken>`+strings.Repeat("x", maxListPageBytes)+`</NextContinuationToken></ListBucketResult>`)
	}))

	defer server.Close()

	client := newTestClient(t, server, "mndw-backups")

	if _, err := client.List(context.Background()); errorCode(err) != cloud.CodeServer {
		t.Fatalf("List error %v, want truncated-page %s", err, cloud.CodeServer)
	}
}

func TestS3ErrorCodes(t *testing.T) {
	cases := []struct {
		name   string
		status int
		code   string
		want   string
	}{
		{"invalid access key", http.StatusForbidden, "InvalidAccessKeyId", cloud.CodeAuth},
		{"bad signature", http.StatusForbidden, "SignatureDoesNotMatch", cloud.CodeAuth},
		{"denied", http.StatusForbidden, "AccessDenied", cloud.CodeForbidden},
		{"missing bucket", http.StatusNotFound, "NoSuchBucket", cloud.CodeNotFound},
		{"clock skew", http.StatusForbidden, "RequestTimeTooSkewed", cloud.CodeClock},
		{"wrong region header", http.StatusBadRequest, "AuthorizationHeaderMalformed", cloud.CodeRegion},
		{"wrong region redirect", http.StatusMovedPermanently, "PermanentRedirect", cloud.CodeRegion},
		{"redirect status wins", http.StatusTemporaryRedirect, "AccessDenied", cloud.CodeRegion},
		{"object too large", http.StatusBadRequest, "EntityTooLarge", cloud.CodeFull},
		{"quota", http.StatusInsufficientStorage, "QuotaExceeded", cloud.CodeFull},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			body := `<Error><Code>` + test.code + `</Code></Error>`
			resp := &http.Response{
				StatusCode: test.status,
				Body:       io.NopCloser(strings.NewReader(body)),
			}

			if got := errorCode(responseError(resp, "list")); got != test.want {
				t.Fatalf("error code %q, want %q", got, test.want)
			}
		})
	}
}

func TestS3WrongHeadSizeIsBadSize(t *testing.T) {
	fake := newFakeS3()
	fake.wrongHeadSize = true
	server := httptest.NewTLSServer(fake)

	defer server.Close()

	client := newTestClient(t, server, "mndw-backups")
	body := []byte("backup payload")

	if err := client.Upload(context.Background(), "copy-one", bytes.NewReader(body), int64(len(body)), nil); errorCode(err) != cloud.CodeBadSize {
		t.Fatalf("Upload error %v, want %s", err, cloud.CodeBadSize)
	}
}

func TestS3ErrorDoesNotExposeResponseCredentials(t *testing.T) {
	body := `<Error><Code>AccessDenied</Code><Message>` + testSecretKey + ` signed text</Message></Error>`
	resp := &http.Response{
		StatusCode: http.StatusForbidden,
		Body:       io.NopCloser(strings.NewReader(body)),
	}
	err := responseError(resp, "delete")

	if strings.Contains(err.Error(), testSecretKey) || strings.Contains(fmt.Sprintf("%#v", err), testSecretKey) {
		t.Fatalf("error exposed credential: %v", err)
	}
}

func TestS3ErrorReaderStopsAt64KiB(t *testing.T) {
	body := &countingReader{reader: strings.NewReader(`<Error><Code>AccessDenied</Code><Message>` + strings.Repeat("x", maxS3ErrorBody*2) + `</Message></Error>`)}
	resp := &http.Response{StatusCode: http.StatusForbidden, Body: body}
	_ = responseError(resp, "delete")

	if body.read > maxS3ErrorBody {
		t.Fatalf("read %d error bytes, limit %d", body.read, maxS3ErrorBody)
	}
}

func TestS3AddressStyle(t *testing.T) {
	awsEndpoint, _ := url.Parse("https://s3.us-east-1.amazonaws.com")
	aws := &Client{endpoint: awsEndpoint, bucket: "backup-bucket"}

	if got, want := aws.objectURL("one").Host, "backup-bucket.s3.us-east-1.amazonaws.com"; got != want {
		t.Fatalf("AWS host %q, want %q", got, want)
	}

	if got, want := aws.objectURL("one").Path, "/one"; got != want {
		t.Fatalf("AWS path %q, want %q", got, want)
	}

	customEndpoint, _ := url.Parse("https://objects.example.test")
	custom := &Client{endpoint: customEndpoint, bucket: "backup-bucket"}

	if got, want := custom.objectURL("one").Host, "objects.example.test"; got != want {
		t.Fatalf("custom host %q, want %q", got, want)
	}

	if got, want := custom.objectURL("one").Path, "/backup-bucket/one"; got != want {
		t.Fatalf("custom path %q, want %q", got, want)
	}
}

func newTestClient(t *testing.T, server *httptest.Server, folder string) *Client {
	t.Helper()

	roots := x509.NewCertPool()

	roots.AddCert(server.Certificate())

	client, err := New(Options{
		Settings: store.CloudS3{
			Endpoint: server.URL, Region: "us-east-1", Bucket: testBucket,
			AccessKey: testAccessKey, SecretKey: testSecretKey,
		},
		Folder: folder,
		Cloud:  cloudnet.Options{RootCAs: roots, IdleTimeout: time.Second},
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

func validFakeSignature(req *http.Request, secret string) bool {
	authorization := req.Header.Get("Authorization")
	parts := strings.Split(authorization, ",Signature=")

	if len(parts) != 2 {
		return false
	}

	stamp, err := time.Parse("20060102T150405Z", req.Header.Get("x-amz-date"))
	if err != nil {
		return false
	}

	client := &Client{access: testAccessKey, secret: secret, region: "us-east-1"}
	clone := req.Clone(req.Context())
	clone.Header = req.Header.Clone()

	client.signAt(clone, req.Header.Get("x-amz-content-sha256"), stamp)

	return clone.Header.Get("Authorization") == authorization
}

func writeS3Error(writer http.ResponseWriter, status int, code string) {
	writer.Header().Set("Content-Type", "application/xml")
	writer.WriteHeader(status)

	_, _ = fmt.Fprintf(writer, `<Error><Code>%s</Code></Error>`, code)
}

type fakeS3 struct {
	mu               sync.Mutex
	objects          map[string][]byte
	requestsSeen     []string
	requestLinesSeen []string
	wrongHeadSize    bool
}

func newFakeS3() *fakeS3 {
	return &fakeS3{objects: make(map[string][]byte)}
}

func (f *fakeS3) ServeHTTP(writer http.ResponseWriter, req *http.Request) {
	f.mu.Lock()

	f.requestsSeen = append(f.requestsSeen, req.RequestURI)
	f.requestLinesSeen = append(f.requestLinesSeen, req.Method+" "+req.RequestURI+" "+req.Proto)

	f.mu.Unlock()

	if !validFakeSignature(req, testSecretKey) {
		writeS3Error(writer, http.StatusForbidden, "SignatureDoesNotMatch")

		return
	}

	key, isList := fakeObjectKey(req.URL.Path)

	if isList && req.Method == http.MethodGet {
		f.list(writer, req)

		return
	}

	switch req.Method {
	case http.MethodPut:
		if req.Header.Get("Expect") != "100-continue" || req.ContentLength < 0 {
			writeS3Error(writer, http.StatusBadRequest, "InvalidRequest")

			return
		}

		body, err := io.ReadAll(req.Body)
		if err != nil {
			writeS3Error(writer, http.StatusBadRequest, "InvalidRequest")

			return
		}

		bodyHash := sha256.Sum256(body)

		if req.ContentLength != int64(len(body)) || req.Header.Get("x-amz-content-sha256") != hex.EncodeToString(bodyHash[:]) {
			writeS3Error(writer, http.StatusBadRequest, "InvalidRequest")

			return
		}

		f.mu.Lock()

		f.objects[key] = body

		f.mu.Unlock()
		writer.WriteHeader(http.StatusOK)
	case http.MethodHead:
		f.mu.Lock()

		body, ok := f.objects[key]
		wrongSize := f.wrongHeadSize

		f.mu.Unlock()

		if !ok {
			writeS3Error(writer, http.StatusNotFound, "NoSuchKey")

			return
		}

		size := len(body)

		if wrongSize && size > 0 {
			size--
		}

		writer.Header().Set("Content-Length", strconv.Itoa(size))
		writer.WriteHeader(http.StatusOK)
	case http.MethodDelete:
		f.mu.Lock()

		_, ok := f.objects[key]

		delete(f.objects, key)
		f.mu.Unlock()

		if !ok {
			writer.WriteHeader(http.StatusNotFound)

			return
		}

		writer.WriteHeader(http.StatusNoContent)
	default:
		writeS3Error(writer, http.StatusMethodNotAllowed, "InvalidRequest")
	}
}

func (f *fakeS3) list(writer http.ResponseWriter, req *http.Request) {
	prefix := req.URL.Query().Get("prefix")

	if req.URL.Query().Get("list-type") != "2" || req.URL.Query().Get("delimiter") != "/" {
		writeS3Error(writer, http.StatusBadRequest, "InvalidRequest")

		return
	}

	f.mu.Lock()

	keys := make([]string, 0, len(f.objects))

	for key := range f.objects {
		if strings.HasPrefix(key, prefix) {
			keys = append(keys, key)
		}
	}

	f.mu.Unlock()

	writer.Header().Set("Content-Type", "application/xml")

	_, _ = io.WriteString(writer, `<ListBucketResult><IsTruncated>false</IsTruncated>`)

	for _, key := range keys {
		f.mu.Lock()

		size := len(f.objects[key])

		f.mu.Unlock()

		_, _ = fmt.Fprintf(writer, `<Contents><Key>%s</Key><Size>%d</Size></Contents>`, xmlEscape(key), size)
	}

	_, _ = io.WriteString(writer, `</ListBucketResult>`)
}

func fakeObjectKey(path string) (string, bool) {
	prefix := "/" + testBucket + "/"

	if !strings.HasPrefix(path, prefix) {
		return "", path == "/"+testBucket
	}

	return strings.TrimPrefix(path, prefix), false
}

func xmlEscape(value string) string {
	var buffer bytes.Buffer
	_ = xml.EscapeText(&buffer, []byte(value))

	return buffer.String()
}

func (f *fakeS3) requests() []string {
	f.mu.Lock()

	defer f.mu.Unlock()

	return append([]string(nil), f.requestsSeen...)
}

func (f *fakeS3) requestLines() []string {
	f.mu.Lock()

	defer f.mu.Unlock()

	return append([]string(nil), f.requestLinesSeen...)
}

type countingReader struct {
	reader io.Reader
	read   int64
}

type cancelingReadSeeker struct {
	reader *bytes.Reader
	cancel context.CancelFunc
	reads  int
}

func (body *cancelingReadSeeker) Read(buffer []byte) (int, error) {
	n, err := body.reader.Read(buffer)
	body.reads++

	if body.reads == 1 {
		body.cancel()
	}

	return n, err
}

func (body *cancelingReadSeeker) Seek(offset int64, whence int) (int64, error) {
	return body.reader.Seek(offset, whence)
}

func (r *countingReader) Read(buffer []byte) (int, error) {
	n, err := r.reader.Read(buffer)
	r.read += int64(n)

	return n, err
}

func (r *countingReader) Close() error {
	return nil
}
