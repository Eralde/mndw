// Package webdavtest provides a small in-memory WebDAV server for client tests.
package webdavtest

import (
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
)

// Request records only request metadata needed by client tests.
type Request struct {
	Method        string
	Path          string
	Depth         string
	Destination   string
	Overwrite     string
	Authorization string
	ContentLength int64
	BodyBytes     int
	Body          string
	Expect        string
}

// Fake is a thread-safe in-memory WebDAV handler.
type Fake struct {
	mu           sync.Mutex
	files        map[string][]byte
	collections  map[string]bool
	requests     []Request
	MoveStatus   int
	SizeDelta    int
	MKCOLStatus  int
	DeleteStatus int
	BlockPUT     bool
	PUTStarted   chan struct{}
	PUTReleased  chan struct{}
	ReleasePUT   chan struct{}
}

// New creates a fake with the root collection already present.
func New() *Fake {
	return &Fake{
		files:       make(map[string][]byte),
		collections: map[string]bool{"/": true},
	}
}

// ServeHTTP implements MKCOL, PUT, PROPFIND, MOVE, and DELETE.
func (f *Fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	request := Request{
		Method: r.Method, Path: r.URL.Path, Depth: r.Header.Get("Depth"),
		Destination: r.Header.Get("Destination"), Overwrite: r.Header.Get("Overwrite"),
		Authorization: r.Header.Get("Authorization"), ContentLength: r.ContentLength, Expect: r.Header.Get("Expect"),
	}

	switch r.Method {
	case "MKCOL":
		f.mu.Lock()

		collectionPath := strings.TrimSuffix(r.URL.Path, "/")

		if f.MKCOLStatus != 0 {
			f.requests = append(f.requests, request)
			status := f.MKCOLStatus

			f.mu.Unlock()
			w.WriteHeader(status)

			return
		}

		if f.collections[collectionPath] {
			f.requests = append(f.requests, request)

			f.mu.Unlock()
			w.WriteHeader(http.StatusMethodNotAllowed)

			return
		}

		f.collections[collectionPath] = true
		f.requests = append(f.requests, request)

		f.mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	case http.MethodPut:
		if f.PUTStarted != nil {
			select {
			case f.PUTStarted <- struct{}{}:
			default:
			}
		}

		if f.BlockPUT {
			f.mu.Lock()

			f.requests = append(f.requests, request)

			f.mu.Unlock()

			if f.ReleasePUT != nil {
				<-f.ReleasePUT
			} else {
				<-r.Context().Done()
			}

			if f.PUTReleased != nil {
				select {
				case f.PUTReleased <- struct{}{}:
				default:
				}
			}

			return
		}

		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)

			return
		}

		request.BodyBytes = len(body)

		f.mu.Lock()

		f.files[r.URL.Path] = body
		f.requests = append(f.requests, request)

		f.mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	case "PROPFIND":
		body, _ := io.ReadAll(r.Body)
		request.Body = string(body)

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

		if f.MoveStatus != 0 {
			status := f.MoveStatus

			f.mu.Unlock()
			w.WriteHeader(status)

			return
		}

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

		if f.DeleteStatus != 0 {
			status := f.DeleteStatus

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

// SetFile places a file at its decoded URL path.
func (f *Fake) SetFile(filePath string, body []byte) {
	f.mu.Lock()

	defer f.mu.Unlock()

	f.files[filePath] = append([]byte(nil), body...)
}

// SetCollection marks a decoded URL path as an existing collection.
func (f *Fake) SetCollection(collectionPath string) {
	f.mu.Lock()

	defer f.mu.Unlock()

	f.collections[collectionPath] = true
}

// HasCollection reports whether a collection path exists.
func (f *Fake) HasCollection(collectionPath string) bool {
	f.mu.Lock()

	defer f.mu.Unlock()

	return f.collections[collectionPath]
}

// File returns a defensive copy of one file.
func (f *Fake) File(filePath string) ([]byte, bool) {
	f.mu.Lock()

	defer f.mu.Unlock()

	body, ok := f.files[filePath]

	return append([]byte(nil), body...), ok
}

// Requests returns a snapshot of recorded request metadata.
func (f *Fake) Requests() []Request {
	f.mu.Lock()

	defer f.mu.Unlock()

	return append([]Request(nil), f.requests...)
}

func (f *Fake) multistatus(r *http.Request) ([]byte, int) {
	requested := strings.TrimSuffix(r.URL.Path, "/")

	if r.Header.Get("Depth") == "0" {
		body, ok := f.files[requested]

		if !ok {
			if f.collections[requested] {
				return xmlResponse(requestURL(r, requested+"/"), 0, true), 0
			}

			return nil, http.StatusNotFound
		}

		return xmlResponse(requestURL(r, requested), len(body)+f.SizeDelta, false), 0
	}

	if !f.collections[requested] {
		return nil, http.StatusNotFound
	}

	responses := [][]byte{xmlResponse(requestURL(r, requested+"/"), 0, true)}
	prefix := strings.TrimSuffix(requested, "/") + "/"

	for filePath, body := range f.files {
		if strings.HasPrefix(filePath, prefix) && !strings.Contains(strings.TrimPrefix(filePath, prefix), "/") {
			responses = append(responses, xmlResponse(requestURL(r, filePath), len(body)+f.SizeDelta, false))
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
