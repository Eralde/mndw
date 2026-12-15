package s3

import (
	"context"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
)

const maxListEntries = 10000
const maxListPageBytes = 4 << 20

type listPage struct {
	Entries   []cloud.Entry
	Truncated bool
	Token     string
}

type listObject struct {
	Key  string `xml:"Key"`
	Size int64  `xml:"Size"`
}

type listPageXML struct {
	XMLName        xml.Name     `xml:"ListBucketResult"`
	Contents       []listObject `xml:"Contents"`
	CommonPrefixes []struct{}   `xml:"CommonPrefixes"`
	Truncated      bool         `xml:"IsTruncated"`
	Token          string       `xml:"NextContinuationToken"`
}

// List streams each ListObjectsV2 page and keeps only direct files in the prefix.
func (c *Client) List(ctx context.Context) ([]cloud.Entry, error) {
	prefix := strings.Join(c.folder, "/") + "/"
	entries := make([]cloud.Entry, 0)
	query := url.Values{
		"delimiter": {"/"},
		"list-type": {"2"},
		"prefix":    {prefix},
	}
	remaining := maxListEntries

	for {
		target := c.bucketURL()
		target.RawQuery = encodeQuery(query)
		req, err := c.newRequest(ctx, http.MethodGet, target)
		if err != nil {
			return nil, &cloud.Error{Code: cloud.CodeServer, Step: "list"}
		}

		resp, err := c.do(req, "list")
		if err != nil {
			return nil, err
		}

		if !cloudnet.Success(resp.StatusCode) {
			return nil, responseError(resp, "list")
		}

		limitedBody := &io.LimitedReader{R: resp.Body, N: maxListPageBytes}
		page, decodeErr := decodeListPage(limitedBody, prefix, &remaining, resp.StatusCode)
		_ = resp.Body.Close()

		if limitedBody.N == 0 {
			return nil, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: resp.StatusCode, Step: "list"}
		}

		if decodeErr != nil {
			return nil, decodeErr
		}

		entries = append(entries, page.Entries...)

		if !page.Truncated {
			return entries, nil
		}

		if page.Token == "" {
			return nil, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: resp.StatusCode, Step: "list"}
		}

		query.Set("continuation-token", page.Token)
	}
}

func decodeListPage(body io.Reader, prefix string, remaining *int, status int) (listPage, error) {
	var result listPageXML

	if err := xml.NewDecoder(body).Decode(&result); err != nil {
		var cloudErr *cloud.Error

		if errors.As(err, &cloudErr) {
			return listPage{}, cloudErr
		}

		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return listPage{}, err
		}

		return listPage{}, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: status, Step: "list"}
	}

	*remaining -= len(result.Contents) + len(result.CommonPrefixes)

	if *remaining < 0 {
		return listPage{}, &cloud.Error{Code: cloud.CodeListTooBig, RemoteStatus: status, Step: "list"}
	}

	page := listPage{Entries: make([]cloud.Entry, 0), Truncated: result.Truncated, Token: result.Token}

	for _, object := range result.Contents {
		name, ok := directName(object.Key, prefix)

		if !ok {
			continue
		}

		if object.Size < 0 {
			return listPage{}, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: status, Step: "list"}
		}

		page.Entries = append(page.Entries, cloud.Entry{Name: name, Size: object.Size})
	}

	return page, nil
}

func directName(key string, prefix string) (string, bool) {
	if !strings.HasPrefix(key, prefix) {
		return "", false
	}

	name := strings.TrimPrefix(key, prefix)

	if name == "" || strings.Contains(name, "/") || cloudnet.ValidName(name, "list") != nil {
		return "", false
	}

	return name, true
}
