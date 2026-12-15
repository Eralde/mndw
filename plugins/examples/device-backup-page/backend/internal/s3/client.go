// Package s3 implements the S3 Remote used for cloud backups.
package s3

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
	"device-backup-page/internal/store"
)

// Options bind S3 settings to one HTTPS endpoint and key prefix.
type Options struct {
	Settings store.CloudS3
	Folder   string
	Cloud    cloudnet.Options
}

// Client implements cloud.Remote for one configured S3 bucket and prefix.
type Client struct {
	endpoint *url.URL
	folder   []string
	bucket   string
	region   string
	access   string
	secret   string
	net      *cloudnet.Client
}

// New validates the endpoint and prefix, then builds the shared transport.
func New(options Options) (*Client, error) {
	address, ok := cloud.ValidAddress(options.Settings.Endpoint, true)

	if !ok {
		return nil, &cloud.Error{Code: cloud.CodeBadCloudURL}
	}

	endpoint, err := url.Parse(address)
	if err != nil {
		return nil, &cloud.Error{Code: cloud.CodeBadCloudURL}
	}

	if !cloud.ValidFolder(options.Folder) {
		return nil, &cloud.Error{Code: cloud.CodeBadCloudFolder}
	}

	netClient, err := cloudnet.New(options.Cloud)
	if err != nil {
		return nil, err
	}

	return &Client{
		endpoint: endpoint,
		folder:   strings.Split(options.Folder, "/"),
		bucket:   options.Settings.Bucket,
		region:   options.Settings.Region,
		access:   options.Settings.AccessKey,
		secret:   options.Settings.SecretKey,
		net:      netClient,
	}, nil
}

// Upload hashes the file, sends it once, and checks the stored size.
func (c *Client) Upload(ctx context.Context, name string, body io.ReadSeeker, size int64, sent func(int64)) error {
	if err := cloudnet.ValidName(name, "put"); err != nil {
		return err
	}

	payloadHash, actualSize, err := hashBody(ctx, body)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		return &cloud.Error{Code: cloud.CodeReadFailed, Step: "put"}
	}

	if actualSize != size {
		return &cloud.Error{Code: cloud.CodeReadFailed, Step: "put"}
	}

	target := c.objectURL(name)
	req, err := cloudnet.NewPut(ctx, target, body, size, sent)
	if err != nil {
		return err
	}

	c.sign(req, payloadHash)

	resp, err := c.do(req, "put")
	if err != nil {
		return err
	}

	if !cloudnet.Success(resp.StatusCode) {
		return responseError(resp, "put")
	}

	cloudnet.DrainClose(resp.Body)

	entry, err := c.statAt(ctx, name, "size")
	if err != nil {
		if errors.Is(err, cloud.ErrNotFound) {
			return &cloud.Error{Code: cloud.CodeBadSize, Step: "size"}
		}

		return err
	}

	if entry.Size != size {
		return &cloud.Error{Code: cloud.CodeBadSize, Step: "size"}
	}

	return nil
}

func hashBody(ctx context.Context, body io.ReadSeeker) (string, int64, error) {
	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return "", 0, err
	}

	hash := sha256.New()
	size, err := io.Copy(hash, contextReader{ctx: ctx, reader: body})
	if err != nil {
		return "", 0, err
	}

	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return "", 0, err
	}

	return hex.EncodeToString(hash.Sum(nil)), size, nil
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (reader contextReader) Read(buffer []byte) (int, error) {
	if err := reader.ctx.Err(); err != nil {
		return 0, err
	}

	return reader.reader.Read(buffer)
}

// Stat returns ErrNotFound when name is absent from the configured prefix.
func (c *Client) Stat(ctx context.Context, name string) (cloud.Entry, error) {
	if err := cloudnet.ValidName(name, "stat"); err != nil {
		return cloud.Entry{}, err
	}

	return c.statAt(ctx, name, "stat")
}

func (c *Client) statAt(ctx context.Context, name string, step string) (cloud.Entry, error) {
	req, err := c.newRequest(ctx, http.MethodHead, c.objectURL(name))
	if err != nil {
		return cloud.Entry{}, &cloud.Error{Code: cloud.CodeServer, Step: step}
	}

	resp, err := c.do(req, step)
	if err != nil {
		return cloud.Entry{}, err
	}

	if resp.StatusCode == http.StatusNotFound {
		cloudnet.DrainClose(resp.Body)

		return cloud.Entry{}, cloud.ErrNotFound
	}

	if resp.StatusCode == http.StatusBadRequest {
		cloudnet.DrainClose(resp.Body)

		return cloud.Entry{}, &cloud.Error{Code: cloud.CodeRegion, RemoteStatus: resp.StatusCode, Step: step}
	}

	if !cloudnet.Success(resp.StatusCode) {
		return cloud.Entry{}, responseError(resp, step)
	}

	size := resp.ContentLength

	cloudnet.DrainClose(resp.Body)

	if size < 0 {
		return cloud.Entry{}, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: resp.StatusCode, Step: step}
	}

	return cloud.Entry{Name: name, Size: size}, nil
}

// Delete removes one object. S3 treats an absent object as already deleted.
func (c *Client) Delete(ctx context.Context, name string) error {
	if err := cloudnet.ValidName(name, "delete"); err != nil {
		return err
	}

	req, err := c.newRequest(ctx, http.MethodDelete, c.objectURL(name))
	if err != nil {
		return &cloud.Error{Code: cloud.CodeServer, Step: "delete"}
	}

	resp, err := c.do(req, "delete")
	if err != nil {
		return err
	}

	if resp.StatusCode == http.StatusNotFound {
		s3Code, remoteErr := readResponseError(resp, "delete")

		if s3Code == "" || s3Code == "NoSuchKey" {
			return nil
		}

		return remoteErr
	}

	if !cloudnet.Success(resp.StatusCode) {
		return responseError(resp, "delete")
	}

	cloudnet.DrainClose(resp.Body)

	return nil
}

func (c *Client) newRequest(ctx context.Context, method string, target *url.URL) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, target.String(), nil)
	if err != nil {
		return nil, err
	}

	c.sign(req, emptyPayloadHash)

	return req, nil
}

func (c *Client) do(req *http.Request, step string) (*http.Response, error) {
	return c.net.Do(req, step)
}

func (c *Client) objectURL(name string) *url.URL {
	segments := make([]string, 0, len(c.folder)+1)
	segments = append(segments, c.folder...)
	segments = append(segments, name)

	return c.urlForSegments(segments...)
}

func (c *Client) bucketURL() *url.URL {
	return c.urlForSegments()
}

func (c *Client) urlForSegments(segments ...string) *url.URL {
	pathParts := make([]string, 0, len(segments)+1)

	if !c.virtualHosted() {
		pathParts = append(pathParts, c.bucket)
	}

	pathParts = append(pathParts, segments...)

	pathValue := "/" + strings.Join(pathParts, "/")

	if len(pathParts) == 0 {
		pathValue = "/"
	}

	result := *c.endpoint

	if c.virtualHosted() {
		result.Host = c.bucket + "." + c.endpoint.Host
	}

	result.Path = pathValue
	result.RawPath = canonicalURIPath(pathValue)

	return &result
}

func (c *Client) virtualHosted() bool {
	hostname := strings.ToLower(c.endpoint.Hostname())

	return strings.HasSuffix(hostname, ".amazonaws.com")
}
