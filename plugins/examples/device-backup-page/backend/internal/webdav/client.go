// Package webdav implements the WebDAV Remote used for cloud backups.
package webdav

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
)

const (
	propfindBody         = `<?xml version="1.0" encoding="utf-8" ?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:resourcetype/></d:prop></d:propfind>`
	tempPrefix           = ".mndw-upload-"
	defaultDeleteTimeout = 5 * time.Second
)

// Options bind a WebDAV account to one HTTPS base URL and folder.
type Options struct {
	BaseURL       string
	Folder        string
	User          string
	Password      string
	Cloud         cloudnet.Options
	DeleteTimeout time.Duration
}

// Client implements cloud.Remote for a configured WebDAV folder.
type Client struct {
	base          *url.URL
	folder        []string
	user          string
	pass          string
	net           *cloudnet.Client
	host          string
	deleteTimeout time.Duration
}

// New validates the destination and builds its shared transport.
func New(options Options) (*Client, error) {
	address, ok := cloud.ValidAddress(options.BaseURL, false)

	if !ok {
		return nil, &cloud.Error{Code: cloud.CodeBadCloudURL}
	}

	base, err := url.Parse(address)
	if err != nil {
		return nil, &cloud.Error{Code: cloud.CodeBadCloudURL}
	}

	folder, err := folderSegments(options.Folder)
	if err != nil {
		return nil, err
	}

	netClient, err := cloudnet.New(options.Cloud)
	if err != nil {
		return nil, err
	}

	deleteTimeout := options.DeleteTimeout

	if deleteTimeout <= 0 {
		deleteTimeout = defaultDeleteTimeout
	}

	return &Client{
		base: base, folder: folder, user: options.User, pass: options.Password, net: netClient,
		host: safeHost(base), deleteTimeout: deleteTimeout,
	}, nil
}

// Upload stages the file under a private temporary name, verifies its size,
// then publishes it with an overwrite-protected MOVE.
func (c *Client) Upload(ctx context.Context, name string, body io.ReadSeeker, size int64, sent func(int64)) error {
	if err := validName(name, "put"); err != nil {
		return err
	}

	if size < 0 {
		return &cloud.Error{Code: cloud.CodeReadFailed, Step: "put", Host: c.host}
	}

	tempName := tempPrefix + name
	tempURL := c.fileURL(tempName)
	finalURL := c.fileURL(name)

	cleanup := true

	defer func() {
		if cleanup && ctx.Err() != nil {
			c.cleanupTemp(tempURL)
		}
	}()

	resp, firstAttempt, err := c.put(ctx, tempURL, body, size, sent)
	if err != nil {
		return err
	}

	if !success(resp.StatusCode) {
		if resp.StatusCode != http.StatusNotFound && resp.StatusCode != http.StatusConflict {
			return statusError(resp, "put", c.host)
		}

		drainClose(resp.Body)

		if err := firstAttempt.wait(ctx); err != nil {
			return err
		}

		if sent != nil {
			if sentBytes := firstAttempt.bytesRead.Load(); sentBytes > 0 {
				sent(-sentBytes)
			}
		}

		mkcolRefusal, err := c.makeFolders(ctx)
		if err != nil {
			return err
		}

		resp, _, err = c.put(ctx, tempURL, body, size, sent)
		if err != nil {
			return err
		}

		if !success(resp.StatusCode) {
			putErr := statusError(resp, "put", c.host)

			if mkcolRefusal != nil && (resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusConflict) {
				return mkcolRefusal
			}

			return putErr
		}
	}

	drainClose(resp.Body)

	entry, err := c.statAt(ctx, tempURL, "size", false)
	if err != nil {
		if errors.Is(err, cloud.ErrNotFound) {
			return &cloud.Error{Code: cloud.CodeBadSize, Step: "size", Host: c.host}
		}

		return err
	}

	if entry.Size != size {
		return &cloud.Error{Code: cloud.CodeBadSize, Step: "size", Host: c.host}
	}

	if err := c.move(ctx, tempURL, finalURL); err != nil {
		return err
	}

	cleanup = false

	return nil
}

func (c *Client) put(ctx context.Context, target *url.URL, body io.ReadSeeker, size int64, sent func(int64)) (*http.Response, *putAttempt, error) {
	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return nil, nil, &cloud.Error{Code: cloud.CodeReadFailed, Step: "put", Host: c.host}
	}

	requestCtx := cloudnet.WithProgress(ctx, sent)
	attempt := &putAttempt{}
	requestBody := attempt.newBody(body)
	req, err := http.NewRequestWithContext(requestCtx, http.MethodPut, target.String(), requestBody)
	if err != nil {
		return nil, nil, &cloud.Error{Code: cloud.CodeServer, Step: "put", Host: c.host}
	}

	req.ContentLength = size
	req.GetBody = func() (io.ReadCloser, error) {
		if _, seekErr := body.Seek(0, io.SeekStart); seekErr != nil {
			return nil, seekErr
		}

		return attempt.newBody(body), nil
	}

	req.Header.Set("Expect", "100-continue")

	resp, err := c.do(req, "put")

	return resp, attempt, err
}

// putAttempt tracks the original PUT body and any bodies made by transport retries.
type putAttempt struct {
	mu        sync.Mutex
	latest    *putBody
	bytesRead atomic.Int64
}

func (a *putAttempt) newBody(reader io.Reader) *putBody {
	body := &putBody{reader: reader, attempt: a, done: make(chan struct{})}

	a.mu.Lock()

	a.latest = body

	a.mu.Unlock()

	return body
}

// wait waits for the latest body because net/http may replace a closed body through GetBody.
func (a *putAttempt) wait(ctx context.Context) error {
	for {
		a.mu.Lock()

		body := a.latest

		a.mu.Unlock()

		if body == nil {
			return nil
		}

		select {
		case <-body.done:
			a.mu.Lock()

			latest := a.latest

			a.mu.Unlock()

			if latest == body {
				return nil
			}
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

type putBody struct {
	reader  io.Reader
	attempt *putAttempt
	done    chan struct{}
	once    sync.Once
}

func (b *putBody) Read(buffer []byte) (int, error) {
	n, err := b.reader.Read(buffer)

	if n > 0 {
		b.attempt.bytesRead.Add(int64(n))
	}

	return n, err
}

func (b *putBody) Close() error {
	b.once.Do(func() { close(b.done) })

	return nil
}

// Stat returns ErrNotFound when name is absent from the configured folder.
func (c *Client) Stat(ctx context.Context, name string) (cloud.Entry, error) {
	if err := validName(name, "stat"); err != nil {
		return cloud.Entry{}, err
	}

	return c.statAt(ctx, c.fileURL(name), "stat", true)
}

// List streams the configured folder listing and retains only direct files.
func (c *Client) List(ctx context.Context) ([]cloud.Entry, error) {
	folderURL := withTrailingSlash(c.folderURL())
	req, err := newPropfindRequest(ctx, folderURL, "1", "list")
	if err != nil {
		return nil, err
	}

	resp, err := c.do(req, "list")
	if err != nil {
		return nil, err
	}

	if resp.StatusCode != 207 {
		return nil, statusError(resp, "list", c.host)
	}

	defer resp.Body.Close()

	rows, err := decodeMultistatus(resp.Body, maxListBytes, "list", c.host)
	if err != nil {
		return nil, err
	}

	return listEntries(rows, folderURL, c.host)
}

// Delete removes one file from the configured folder.
func (c *Client) Delete(ctx context.Context, name string) error {
	if err := validName(name, "delete"); err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, c.fileURL(name).String(), nil)
	if err != nil {
		return &cloud.Error{Code: cloud.CodeServer, Step: "delete", Host: c.host}
	}

	resp, err := c.do(req, "delete")
	if err != nil {
		return err
	}

	if resp.StatusCode == http.StatusNotFound {
		drainClose(resp.Body)

		return nil
	}

	if !success(resp.StatusCode) {
		return statusError(resp, "delete", c.host)
	}

	drainClose(resp.Body)

	return nil
}

func (c *Client) makeFolders(ctx context.Context) (refusal error, err error) {
	for depth := 1; depth <= len(c.folder); depth++ {
		folderURL := withTrailingSlash(c.urlForSegments(c.folder[:depth]...))
		req, err := http.NewRequestWithContext(ctx, "MKCOL", folderURL.String(), nil)
		if err != nil {
			return refusal, &cloud.Error{Code: cloud.CodeServer, Step: "mkcol", Host: c.host}
		}

		resp, err := c.do(req, "mkcol")
		if err != nil {
			return refusal, err
		}

		if !success(resp.StatusCode) {
			if refusal == nil {
				refusal = statusError(resp, "mkcol", c.host)
			} else {
				drainClose(resp.Body)
			}

			continue
		}

		drainClose(resp.Body)
	}

	return refusal, nil
}

func (c *Client) statAt(ctx context.Context, target *url.URL, step string, absentIsNotFound bool) (cloud.Entry, error) {
	req, err := newPropfindRequest(ctx, target, "0", step)
	if err != nil {
		return cloud.Entry{}, err
	}

	resp, err := c.do(req, step)
	if err != nil {
		return cloud.Entry{}, err
	}

	if resp.StatusCode == http.StatusNotFound {
		drainClose(resp.Body)

		if absentIsNotFound {
			return cloud.Entry{}, cloud.ErrNotFound
		}

		return cloud.Entry{}, &cloud.Error{Code: cloud.CodeBadSize, RemoteStatus: http.StatusNotFound, Step: step, Host: c.host}
	}

	if resp.StatusCode != 207 {
		return cloud.Entry{}, statusError(resp, step, c.host)
	}

	defer resp.Body.Close()

	rows, err := decodeMultistatus(resp.Body, maxStatBytes, step, c.host)
	if err != nil {
		return cloud.Entry{}, err
	}

	return statEntry(rows, target, step, c.host, absentIsNotFound)
}

func (c *Client) move(ctx context.Context, source *url.URL, destination *url.URL) error {
	req, err := http.NewRequestWithContext(ctx, "MOVE", source.String(), nil)
	if err != nil {
		return &cloud.Error{Code: cloud.CodeServer, Step: "move", Host: c.host}
	}

	req.Header.Set("Destination", destination.String())
	req.Header.Set("Overwrite", "F")

	resp, err := c.do(req, "move")
	if err != nil {
		return err
	}

	if !success(resp.StatusCode) {
		return statusError(resp, "move", c.host)
	}

	drainClose(resp.Body)

	return nil
}

func (c *Client) cleanupTemp(target *url.URL) {
	ctx, cancel := context.WithTimeout(context.Background(), c.deleteTimeout)

	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, target.String(), nil)
	if err != nil {
		return
	}

	resp, err := c.do(req, "delete")
	if err == nil {
		drainClose(resp.Body)
	}
}

func (c *Client) do(req *http.Request, step string) (*http.Response, error) {
	if req.URL.Scheme == c.base.Scheme && strings.EqualFold(req.URL.Host, c.base.Host) {
		req.SetBasicAuth(c.user, c.pass)
	}

	return c.net.Do(req, step, c.host)
}

func (c *Client) folderURL() *url.URL {
	return c.urlForSegments(c.folder...)
}

func withTrailingSlash(target *url.URL) *url.URL {
	result := *target

	if !strings.HasSuffix(result.Path, "/") {
		result.Path += "/"
		result.RawPath = target.EscapedPath() + "/"
	}

	return &result
}

func (c *Client) fileURL(name string) *url.URL {
	segments := append(append([]string{}, c.folder...), name)

	return c.urlForSegments(segments...)
}

func (c *Client) urlForSegments(segments ...string) *url.URL {
	result := *c.base
	path := strings.TrimSuffix(c.base.Path, "/")
	escaped := strings.TrimSuffix(c.base.EscapedPath(), "/")

	for _, segment := range segments {
		path += "/" + segment
		escaped += "/" + url.PathEscape(segment)
	}

	result.Path = path
	result.RawPath = escaped

	return &result
}

func folderSegments(folder string) ([]string, error) {
	if !cloud.ValidFolder(folder) {
		return nil, &cloud.Error{Code: cloud.CodeBadCloudFolder}
	}

	return strings.Split(folder, "/"), nil
}

func validName(name string, step string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\") {
		return &cloud.Error{Code: cloud.CodeServer, Step: step}
	}

	for _, char := range name {
		if char < 0x20 || char == 0x7f {
			return &cloud.Error{Code: cloud.CodeServer, Step: step}
		}
	}

	return nil
}

func newPropfindRequest(ctx context.Context, target *url.URL, depth string, step string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, "PROPFIND", target.String(), strings.NewReader(propfindBody))
	if err != nil {
		return nil, &cloud.Error{Code: cloud.CodeServer, Step: step}
	}

	req.Header.Set("Depth", depth)
	req.Header.Set("Content-Type", "application/xml; charset=utf-8")

	return req, nil
}

func success(status int) bool {
	return status >= 200 && status < 300
}

func safeHost(base *url.URL) string {
	host := base.Hostname()

	if len(host) > 253 {
		return ""
	}

	for _, char := range host {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || strings.ContainsRune(".-:[]", char) {
			continue
		}

		return ""
	}

	return host
}
