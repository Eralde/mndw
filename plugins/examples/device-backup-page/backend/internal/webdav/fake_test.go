package webdav

import (
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
)

// webDAVRequest records only request metadata needed by client tests.
type webDAVRequest struct {
	method        string
	path          string
	depth         string
	destination   string
	overwrite     string
	authorization string
	contentLength int64
	bodyBytes     int
	body          string
	expect        string
}

// webDAVFake is a thread-safe in-memory WebDAV handler.
type webDAVFake struct {
	mu           sync.Mutex
	files        map[string][]byte
	collections  map[string]bool
	requests     []webDAVRequest
	putCalls     int
	firstPutRead int
	sizeDelta    int
	deleteStatus int
	blockPut     bool
	putStarted   chan struct{}
	putReleased  chan struct{}
	releasePut   chan struct{}
}

// newWebDAVFake creates a fake with the root collection already present.
func newWebDAVFake() *webDAVFake {
	return &webDAVFake{
		files:       make(map[string][]byte),
		collections: map[string]bool{"/": true},
	}
}

// ServeHTTP implements MKCOL, PUT, PROPFIND, MOVE, and DELETE.
func (f *webDAVFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	request := webDAVRequest{
		method: r.Method, path: r.URL.Path, depth: r.Header.Get("Depth"),
		destination: r.Header.Get("Destination"), overwrite: r.Header.Get("Overwrite"),
		authorization: r.Header.Get("Authorization"), contentLength: r.ContentLength, expect: r.Header.Get("Expect"),
	}

	switch r.Method {
	case "MKCOL":
		f.mu.Lock()

		collectionPath := strings.TrimSuffix(r.URL.Path, "/")

		if f.collections[collectionPath] {
			f.requests = append(f.requests, request)

			f.mu.Unlock()
			w.WriteHeader(http.StatusMethodNotAllowed)

			return
		}

		if !f.collections[path.Dir(collectionPath)] {
			f.requests = append(f.requests, request)

			f.mu.Unlock()
			w.WriteHeader(http.StatusConflict)

			return
		}

		f.collections[collectionPath] = true
		f.requests = append(f.requests, request)

		f.mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	case http.MethodPut:
		if f.putStarted != nil {
			select {
			case f.putStarted <- struct{}{}:
			default:
			}
		}

		if f.blockPut {
			f.mu.Lock()

			f.requests = append(f.requests, request)

			f.mu.Unlock()

			if f.releasePut != nil {
				<-f.releasePut
			} else {
				<-r.Context().Done()
			}

			if f.putReleased != nil {
				select {
				case f.putReleased <- struct{}{}:
				default:
				}
			}

			return
		}

		f.mu.Lock()

		f.putCalls++
		firstPut := f.putCalls == 1
		parentExists := f.collections[path.Dir(r.URL.Path)]
		firstPutRead := f.firstPutRead

		if !parentExists {
			f.mu.Unlock()

			if firstPut && firstPutRead > 0 {
				read, _ := io.CopyN(io.Discard, r.Body, int64(firstPutRead))
				request.bodyBytes = int(read)
			} else if firstPut && firstPutRead < 0 {
				body, err := io.ReadAll(r.Body)
				if err != nil {
					http.Error(w, "bad body", http.StatusBadRequest)

					return
				}

				request.bodyBytes = len(body)
			}

			f.mu.Lock()

			f.requests = append(f.requests, request)

			f.mu.Unlock()

			w.WriteHeader(http.StatusConflict)

			return
		}

		f.mu.Unlock()

		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)

			return
		}

		request.bodyBytes = len(body)

		f.mu.Lock()

		f.files[r.URL.Path] = body
		f.requests = append(f.requests, request)

		f.mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	case "PROPFIND":
		body, _ := io.ReadAll(r.Body)
		request.body = string(body)

		f.mu.Lock()

		f.requests = append(f.requests, request)
		body, status := f.multistatus(r)

		f.mu.Unlock()

		if status != 0 {
			w.WriteHeader(status)

			return
		}

		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.WriteHeader(207)

		_, _ = w.Write(body)
	case "MOVE":
		f.mu.Lock()

		f.requests = append(f.requests, request)

		destination, err := url.Parse(r.Header.Get("Destination"))
		if err != nil || destination.Path == "" {
			f.mu.Unlock()
			w.WriteHeader(http.StatusBadRequest)

			return
		}

		if _, exists := f.files[destination.Path]; exists {
			f.mu.Unlock()
			w.WriteHeader(http.StatusPreconditionFailed)

			return
		}

		body, exists := f.files[r.URL.Path]

		if !exists {
			f.mu.Unlock()
			w.WriteHeader(http.StatusNotFound)

			return
		}

		delete(f.files, r.URL.Path)

		f.files[destination.Path] = body

		f.mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	case http.MethodDelete:
		f.mu.Lock()

		f.requests = append(f.requests, request)

		if f.deleteStatus != 0 {
			status := f.deleteStatus

			f.mu.Unlock()
			w.WriteHeader(status)

			return
		}

		delete(f.files, r.URL.Path)
		delete(f.collections, strings.TrimSuffix(r.URL.Path, "/"))
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

// setFile places a file at its decoded URL path.
func (f *webDAVFake) setFile(filePath string, body []byte) {
	f.mu.Lock()

	defer f.mu.Unlock()

	f.files[filePath] = append([]byte(nil), body...)
}

// setCollection marks a decoded URL path as an existing collection.
func (f *webDAVFake) setCollection(collectionPath string) {
	f.mu.Lock()

	defer f.mu.Unlock()

	f.collections[collectionPath] = true
}

// file returns a defensive copy of one file.
func (f *webDAVFake) file(filePath string) ([]byte, bool) {
	f.mu.Lock()

	defer f.mu.Unlock()

	body, ok := f.files[filePath]

	return append([]byte(nil), body...), ok
}

// requestsSnapshot returns a snapshot of recorded request metadata.
func (f *webDAVFake) requestsSnapshot() []webDAVRequest {
	f.mu.Lock()

	defer f.mu.Unlock()

	return append([]webDAVRequest(nil), f.requests...)
}

func (f *webDAVFake) multistatus(r *http.Request) ([]byte, int) {
	requested := strings.TrimSuffix(r.URL.Path, "/")

	if r.Header.Get("Depth") == "0" {
		body, ok := f.files[requested]

		if !ok {
			if f.collections[requested] {
				return xmlResponse(requestURL(r, requested+"/"), 0, true), 0
			}

			return nil, http.StatusNotFound
		}

		return xmlResponse(requestURL(r, requested), len(body)+f.sizeDelta, false), 0
	}

	if !f.collections[requested] {
		return nil, http.StatusNotFound
	}

	responses := [][]byte{xmlResponse(requestURL(r, requested+"/"), 0, true)}
	prefix := strings.TrimSuffix(requested, "/") + "/"

	for filePath, body := range f.files {
		if strings.HasPrefix(filePath, prefix) && !strings.Contains(strings.TrimPrefix(filePath, prefix), "/") {
			responses = append(responses, xmlResponse(requestURL(r, filePath), len(body)+f.sizeDelta, false))
		}
	}

	return []byte("<?xml version=\"1.0\"?><d:multistatus xmlns:d=\"DAV:\">" + strings.Join(byteStrings(responses), "") + "</d:multistatus>"), 0
}

func xmlResponse(href string, size int, collection bool) []byte {
	length := strconv.Itoa(size)
	resource := ""

	if collection {
		resource = "<d:collection/>"
	}

	return []byte("<d:response><d:href>" + xmlEscape(href) + "</d:href><d:propstat><d:prop><d:getcontentlength>" + length +
		"</d:getcontentlength><d:resourcetype>" + resource + "</d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>")
}

func requestURL(r *http.Request, requestPath string) string {
	return "https://" + r.Host + requestPath
}

func xmlEscape(value string) string {
	value = strings.ReplaceAll(value, "&", "&amp;")
	value = strings.ReplaceAll(value, "<", "&lt;")
	value = strings.ReplaceAll(value, ">", "&gt;")

	return value
}

func byteStrings(values [][]byte) []string {
	strings := make([]string, len(values))

	for i, value := range values {
		strings[i] = string(value)
	}

	return strings
}
