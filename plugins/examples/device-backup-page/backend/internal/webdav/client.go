// Package webdav implements the WebDAV Remote used for cloud backups.
package webdav

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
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
		host: cloudnet.SafeHost(base), deleteTimeout: deleteTimeout,
	}, nil
}

// Upload stages the file under a private temporary name, verifies its size,
// then publishes it with an overwrite-protected MOVE.
func (c *Client) Upload(ctx context.Context, name string, body io.ReadSeeker, size int64, sent func(int64)) error {
	if err := cloudnet.ValidName(name, "put"); err != nil {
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

	mkcolRefusal, err := c.makeFolders(ctx)
	if err != nil {
		return err
	}

	resp, err := c.put(ctx, tempURL, body, size, sent)
	if err != nil {
		return err
	}

	if !cloudnet.Success(resp.StatusCode) {
		putErr := statusError(resp, "put", c.host)

		if mkcolRefusal != nil && (resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusConflict) {
			return mkcolRefusal
		}

		return putErr
	}

	cloudnet.DrainClose(resp.Body)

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

func (c *Client) put(ctx context.Context, target *url.URL, body io.ReadSeeker, size int64, sent func(int64)) (*http.Response, error) {
	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return nil, &cloud.Error{Code: cloud.CodeReadFailed, Step: "put", Host: c.host}
	}

	requestCtx := cloudnet.WithProgress(ctx, sent)
	req, err := http.NewRequestWithContext(requestCtx, http.MethodPut, target.String(), body)
	if err != nil {
		return nil, &cloud.Error{Code: cloud.CodeServer, Step: "put", Host: c.host}
	}

	req.ContentLength = size
	req.GetBody = func() (io.ReadCloser, error) {
		if _, seekErr := body.Seek(0, io.SeekStart); seekErr != nil {
			return nil, seekErr
		}

		return io.NopCloser(body), nil
	}

	req.Header.Set("Expect", "100-continue")

	return c.do(req, "put")
}

// Stat returns ErrNotFound when name is absent from the configured folder.
func (c *Client) Stat(ctx context.Context, name string) (cloud.Entry, error) {
	if err := cloudnet.ValidName(name, "stat"); err != nil {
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
	if err := cloudnet.ValidName(name, "delete"); err != nil {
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
		cloudnet.DrainClose(resp.Body)

		return nil
	}

	if !cloudnet.Success(resp.StatusCode) {
		return statusError(resp, "delete", c.host)
	}

	cloudnet.DrainClose(resp.Body)

	return nil
}

func (c *Client) makeFolders(ctx context.Context) (refusal error, err error) {
	resp, err := c.makeFolder(ctx, len(c.folder))
	if err != nil {
		return nil, err
	}

	if resp.StatusCode == http.StatusCreated || resp.StatusCode == http.StatusMethodNotAllowed {
		cloudnet.DrainClose(resp.Body)

		return nil, nil
	}

	if resp.StatusCode != http.StatusConflict {
		return statusError(resp, "mkcol", c.host), nil
	}

	cloudnet.DrainClose(resp.Body)

	for depth := 1; depth <= len(c.folder); depth++ {
		resp, err = c.makeFolder(ctx, depth)
		if err != nil {
			return refusal, err
		}

		if resp.StatusCode == http.StatusCreated || resp.StatusCode == http.StatusMethodNotAllowed {
			cloudnet.DrainClose(resp.Body)

			continue
		}

		if refusal == nil {
			refusal = statusError(resp, "mkcol", c.host)
		} else {
			cloudnet.DrainClose(resp.Body)
		}
	}

	return refusal, nil
}

func (c *Client) makeFolder(ctx context.Context, depth int) (*http.Response, error) {
	folderURL := withTrailingSlash(c.urlForSegments(c.folder[:depth]...))
	req, err := http.NewRequestWithContext(ctx, "MKCOL", folderURL.String(), nil)
	if err != nil {
		return nil, &cloud.Error{Code: cloud.CodeServer, Step: "mkcol", Host: c.host}
	}

	return c.do(req, "mkcol")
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
		cloudnet.DrainClose(resp.Body)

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

	if !cloudnet.Success(resp.StatusCode) {
		return statusError(resp, "move", c.host)
	}

	cloudnet.DrainClose(resp.Body)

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
		cloudnet.DrainClose(resp.Body)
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

func newPropfindRequest(ctx context.Context, target *url.URL, depth string, step string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, "PROPFIND", target.String(), strings.NewReader(propfindBody))
	if err != nil {
		return nil, &cloud.Error{Code: cloud.CodeServer, Step: step}
	}

	req.Header.Set("Depth", depth)
	req.Header.Set("Content-Type", "application/xml; charset=utf-8")

	return req, nil
}
