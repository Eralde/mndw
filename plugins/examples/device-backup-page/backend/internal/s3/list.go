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

type commonPrefix struct {
	Prefix string `xml:"Prefix"`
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
		req, err := c.newRequest(ctx, http.MethodGet, target, nil, "")
		if err != nil {
			return nil, &cloud.Error{Code: cloud.CodeServer, Step: "list", Host: c.host}
		}

		resp, err := c.do(req, "list")
		if err != nil {
			return nil, err
		}

		if !cloudnet.Success(resp.StatusCode) {
			return nil, responseError(resp, "list", c.host)
		}

		limitedBody := &io.LimitedReader{R: resp.Body, N: maxListPageBytes}
		page, decodeErr := decodeListPage(limitedBody, prefix, &remaining, resp.StatusCode, c.host)
		_ = resp.Body.Close()

		if limitedBody.N == 0 {
			return nil, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: resp.StatusCode, Step: "list", Host: c.host}
		}

		if decodeErr != nil {
			return nil, decodeErr
		}

		entries = append(entries, page.Entries...)

		if !page.Truncated {
			return entries, nil
		}

		if page.Token == "" {
			return nil, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: resp.StatusCode, Step: "list", Host: c.host}
		}

		query.Set("continuation-token", page.Token)
	}
}

func decodeListPage(body io.Reader, prefix string, remaining *int, status int, host string) (listPage, error) {
	page := listPage{Entries: make([]cloud.Entry, 0)}
	decoder := xml.NewDecoder(body)
	rootFound := false

	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			if !rootFound {
				return listPage{}, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: status, Step: "list", Host: host}
			}

			return page, nil
		}

		if err != nil {
			return listPage{}, listDecodeError(err, status, host)
		}

		start, ok := token.(xml.StartElement)

		if !ok {
			continue
		}

		if start.Name.Local == "ListBucketResult" {
			rootFound = true
		}

		switch start.Name.Local {
		case "Contents":
			if err := countListEntry(remaining, status, host); err != nil {
				return listPage{}, err
			}

			var object listObject

			if err := decoder.DecodeElement(&object, &start); err != nil {
				return listPage{}, listDecodeError(err, status, host)
			}

			name, ok := directName(object.Key, prefix)

			if !ok {
				continue
			}

			if object.Size < 0 {
				return listPage{}, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: status, Step: "list", Host: host}
			}

			page.Entries = append(page.Entries, cloud.Entry{Name: name, Size: object.Size})
		case "CommonPrefixes":
			if err := countListEntry(remaining, status, host); err != nil {
				return listPage{}, err
			}

			var prefix commonPrefix

			if err := decoder.DecodeElement(&prefix, &start); err != nil {
				return listPage{}, listDecodeError(err, status, host)
			}
		case "IsTruncated":
			if err := decoder.DecodeElement(&page.Truncated, &start); err != nil {
				return listPage{}, listDecodeError(err, status, host)
			}
		case "NextContinuationToken":
			if err := decoder.DecodeElement(&page.Token, &start); err != nil {
				return listPage{}, listDecodeError(err, status, host)
			}
		}
	}
}

func listDecodeError(err error, status int, host string) error {
	var cloudErr *cloud.Error

	if errors.As(err, &cloudErr) {
		return cloudErr
	}

	return &cloud.Error{Code: cloud.CodeServer, RemoteStatus: status, Step: "list", Host: host}
}

func countListEntry(remaining *int, status int, host string) error {
	*remaining = *remaining - 1

	if *remaining < 0 {
		return &cloud.Error{Code: cloud.CodeListTooBig, RemoteStatus: status, Step: "list", Host: host}
	}

	return nil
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
