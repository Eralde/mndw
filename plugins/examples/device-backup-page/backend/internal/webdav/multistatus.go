package webdav

import (
	"encoding/xml"
	"errors"
	"io"
	"net/url"
	"path"
	"strconv"
	"strings"

	"device-backup-page/internal/cloud"
)

const (
	maxListEntries = 10000
	maxListBytes   = 16 << 20
	maxStatBytes   = 64 << 10
)

type davResponse struct {
	Href     string        `xml:"href"`
	Status   string        `xml:"status"`
	Propstat []davPropstat `xml:"propstat"`
}

type davPropstat struct {
	Status string `xml:"status"`
	Prop   struct {
		Length       string `xml:"getcontentlength"`
		ResourceType struct {
			Collection []struct{} `xml:"collection"`
		} `xml:"resourcetype"`
	} `xml:"prop"`
}

type parsedEntry struct {
	entry      cloud.Entry
	missing    bool
	response   bool
	collection bool
	folder     bool
}

type multistatusResult struct {
	entries    []cloud.Entry
	missing    bool
	collection bool
	folder     bool
}

func decodeMultistatus(reader io.Reader, requested *url.URL, listing bool, step string, host string) ([]cloud.Entry, bool, error) {
	result, err := decodeMultistatusDetailed(reader, requested, listing, step, host)

	return result.entries, result.missing, err
}

func decodeMultistatusDetailed(reader io.Reader, requested *url.URL, listing bool, step string, host string) (multistatusResult, error) {
	limit := int64(maxStatBytes)

	if listing {
		limit = maxListBytes
	}

	return decodeMultistatusWithLimit(reader, requested, listing, step, host, limit)
}

func decodeMultistatusWithLimit(reader io.Reader, requested *url.URL, listing bool, step string, host string, limit int64) (multistatusResult, error) {
	reader = &bodyLimitReader{
		reader: reader,
		limit:  limit,
		err:    &cloud.Error{Code: cloud.CodeListTooBig, RemoteStatus: 207, Step: step, Host: host},
	}
	decoder := xml.NewDecoder(reader)
	result := multistatusResult{entries: make([]cloud.Entry, 0)}
	responseCount := 0

	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			if listing && !result.folder {
				return multistatusResult{}, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: 207, Step: step, Host: host}
			}

			return result, nil
		}

		if err != nil {
			return multistatusResult{}, decodeError(err, step, host)
		}

		start, ok := token.(xml.StartElement)

		if !ok || start.Name.Local != "response" {
			continue
		}

		responseCount++

		if responseCount > maxListEntries {
			return multistatusResult{}, &cloud.Error{Code: cloud.CodeListTooBig, RemoteStatus: 207, Step: step, Host: host}
		}

		var response davResponse

		if err := decoder.DecodeElement(&response, &start); err != nil {
			return multistatusResult{}, decodeError(err, step, host)
		}

		parsed, err := parseResponse(response, requested, listing, step, host)
		if err != nil {
			return multistatusResult{}, err
		}

		if parsed.missing {
			result.missing = true
		}

		if parsed.collection {
			result.collection = true
		}

		if parsed.folder {
			result.folder = true
		}

		if parsed.response {
			result.entries = append(result.entries, parsed.entry)
		}
	}
}

func parseResponse(response davResponse, requested *url.URL, listing bool, step string, host string) (parsedEntry, error) {
	if response.Status != "" && davStatus(response.Status) == 0 {
		if listing {
			return parsedEntry{}, nil
		}

		return parsedEntry{}, &cloud.Error{Code: cloud.CodeServer, Step: step, Host: host}
	}

	if status := davStatus(response.Status); status == 404 {
		return parsedEntry{missing: true}, nil
	} else if status != 0 && (status < 200 || status >= 300) {
		if listing {
			return parsedEntry{}, nil
		}

		return parsedEntry{}, errorForStatus(status, step, host, "")
	}

	var foundProperties bool
	var missingProperties bool
	var length string
	var collection bool

	for i := range response.Propstat {
		status := davStatus(response.Propstat[i].Status)

		if response.Propstat[i].Status == "" || status == 0 {
			if listing {
				return parsedEntry{}, nil
			}

			return parsedEntry{}, &cloud.Error{Code: cloud.CodeServer, Step: step, Host: host}
		}

		if status == 404 {
			missingProperties = true

			continue
		}

		if status >= 200 && status < 300 {
			foundProperties = true

			if response.Propstat[i].Prop.Length != "" {
				length = response.Propstat[i].Prop.Length
			}

			if len(response.Propstat[i].Prop.ResourceType.Collection) != 0 {
				collection = true
			}

			continue
		}

		if listing {
			return parsedEntry{}, nil
		}

		return parsedEntry{}, errorForStatus(status, step, host, "")
	}

	if !foundProperties {
		if missingProperties {
			return parsedEntry{missing: true}, nil
		}

		if listing {
			return parsedEntry{}, nil
		}

		return parsedEntry{}, &cloud.Error{Code: cloud.CodeServer, Step: step, Host: host}
	}

	name := lastSegment(requested.Path)
	folder := false

	if listing {
		href, err := url.Parse(response.Href)
		if err != nil || href.RawQuery != "" || href.ForceQuery {
			return parsedEntry{}, nil
		}

		resolved := requested.ResolveReference(href)
		var ok bool
		name, folder, ok = hrefName(requested, resolved)

		if !ok {
			return parsedEntry{}, nil
		}

	}

	if collection {
		return parsedEntry{folder: folder, collection: true}, nil
	}

	if folder {
		return parsedEntry{folder: true}, nil
	}

	size, err := strconv.ParseInt(strings.TrimSpace(length), 10, 64)
	if err != nil || size < 0 {
		if listing {
			return parsedEntry{}, nil
		}

		return parsedEntry{}, &cloud.Error{Code: cloud.CodeServer, Step: step, Host: host}
	}

	entry := cloud.Entry{Name: name, Size: size}

	if strings.HasPrefix(name, ".mndw-upload-") && len(name) > len(".mndw-upload-") {
		entry.Temp = true
		entry.Copy = strings.TrimPrefix(name, ".mndw-upload-")
	}

	return parsedEntry{entry: entry, response: true}, nil
}

func hrefName(requested *url.URL, resolved *url.URL) (string, bool, bool) {
	requestedPath := path.Clean("/" + strings.TrimLeft(requested.Path, "/"))
	resolvedPath := path.Clean("/" + strings.TrimLeft(resolved.Path, "/"))

	if resolvedPath == requestedPath {
		return "", true, true
	}

	prefix := strings.TrimSuffix(requestedPath, "/") + "/"

	if !strings.HasPrefix(resolvedPath, prefix) {
		return "", false, false
	}

	name := strings.TrimPrefix(resolvedPath, prefix)

	if name == "" || strings.Contains(name, "/") || name == "." || name == ".." {
		return "", false, false
	}

	return name, false, true
}

func lastSegment(value string) string {
	index := strings.LastIndex(value, "/")

	return value[index+1:]
}

func davStatus(value string) int {
	fields := strings.Fields(value)

	if len(fields) < 2 {
		return 0
	}

	status, err := strconv.Atoi(fields[1])
	if err != nil {
		return 0
	}

	return status
}

type bodyLimitReader struct {
	reader io.Reader
	limit  int64
	read   int64
	err    error
}

func (r *bodyLimitReader) Read(buffer []byte) (int, error) {
	if r.read == r.limit {
		var probe [1]byte
		n, err := r.reader.Read(probe[:])

		if n > 0 {
			return 0, r.err
		}

		return 0, err
	}

	remaining := r.limit - r.read

	if int64(len(buffer)) > remaining {
		buffer = buffer[:remaining]
	}

	n, err := r.reader.Read(buffer)
	r.read += int64(n)

	return n, err
}

func decodeError(err error, step string, host string) error {
	var remoteErr *cloud.Error

	if errors.As(err, &remoteErr) {
		return remoteErr
	}

	return &cloud.Error{Code: cloud.CodeServer, Step: step, Host: host}
}
