package webdav

import (
	"context"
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

type davRow struct {
	Href       string
	Status     int
	Size       int64
	Collection bool
}

func decodeMultistatus(reader io.Reader, limit int64, step string) ([]davRow, error) {
	reader = &bodyLimitReader{
		reader: reader,
		limit:  limit,
		err:    &cloud.Error{Code: cloud.CodeListTooBig, RemoteStatus: 207, Step: step},
	}
	decoder := xml.NewDecoder(reader)
	rows := make([]davRow, 0)
	responseCount := 0

	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			return rows, nil
		}

		if err != nil {
			return nil, decodeError(err, step)
		}

		start, ok := token.(xml.StartElement)

		if !ok || start.Name.Local != "response" {
			continue
		}

		responseCount++

		if responseCount > maxListEntries {
			return nil, &cloud.Error{Code: cloud.CodeListTooBig, RemoteStatus: 207, Step: step}
		}

		var response davResponse

		if err := decoder.DecodeElement(&response, &start); err != nil {
			return nil, decodeError(err, step)
		}

		rows = append(rows, rowFromResponse(response))
	}
}

func rowFromResponse(response davResponse) davRow {
	row := davRow{Href: response.Href, Status: davStatus(response.Status), Size: -1}

	if response.Status != "" && (row.Status == 0 || row.Status < 200 || row.Status >= 300) {
		return row
	}

	if len(response.Propstat) == 0 {
		row.Status = 0

		return row
	}

	found := false
	missing := false
	bad := false
	badStatus := 0

	for _, propstat := range response.Propstat {
		status := davStatus(propstat.Status)

		if status == 404 {
			missing = true

			continue
		}

		if status < 200 || status >= 300 {
			if !bad {
				bad = true
				badStatus = status
			}

			continue
		}

		found = true

		if row.Status == 0 {
			row.Status = status
		}

		if propstat.Prop.Length != "" {
			if size, err := strconv.ParseInt(strings.TrimSpace(propstat.Prop.Length), 10, 64); err == nil {
				row.Size = size
			}
		}

		if len(propstat.Prop.ResourceType.Collection) != 0 {
			row.Collection = true
		}
	}

	if bad {
		row.Status = badStatus
	} else if !found {
		if missing {
			row.Status = 404
		} else {
			row.Status = 0
		}
	}

	return row
}

func listEntries(rows []davRow, requested *url.URL) ([]cloud.Entry, error) {
	entries := make([]cloud.Entry, 0)
	folderFound := false

	for _, row := range rows {
		status := row.Status

		if status < 200 || status >= 300 {
			continue
		}

		href, err := url.Parse(row.Href)
		if err != nil || href.RawQuery != "" || href.ForceQuery {
			continue
		}

		resolved := requested.ResolveReference(href)
		name, folder, ok := hrefName(requested, resolved)

		if !ok {
			continue
		}

		if row.Collection || folder {
			if folder {
				folderFound = true
			}

			continue
		}

		if row.Size < 0 {
			continue
		}

		entry := cloud.Entry{Name: name, Size: row.Size}

		if strings.HasPrefix(name, tempPrefix) && len(name) > len(tempPrefix) {
			entry.Temp = true
			entry.Copy = strings.TrimPrefix(name, tempPrefix)
		}

		entries = append(entries, entry)
	}

	if !folderFound {
		return nil, &cloud.Error{Code: cloud.CodeServer, RemoteStatus: 207, Step: "list"}
	}

	return entries, nil
}

func statEntry(rows []davRow, target *url.URL, step string) (cloud.Entry, error) {
	var entry cloud.Entry
	foundEntry := false

	for _, row := range rows {
		status := row.Status

		if status == 404 {
			continue
		}

		if status == 0 {
			return cloud.Entry{}, &cloud.Error{Code: cloud.CodeServer, Step: step}
		}

		if status < 200 || status >= 300 {
			return cloud.Entry{}, errorForStatus(status, step, "")
		}

		if row.Collection {
			continue
		}

		if row.Size < 0 {
			return cloud.Entry{}, &cloud.Error{Code: cloud.CodeServer, Step: step}
		}

		if !foundEntry {
			entry = cloud.Entry{Name: lastSegment(target.Path), Size: row.Size}
			foundEntry = true
		}
	}

	if foundEntry {
		return entry, nil
	}

	return cloud.Entry{}, cloud.ErrNotFound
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

func decodeError(err error, step string) error {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}

	var remoteErr *cloud.Error

	if errors.As(err, &remoteErr) {
		return remoteErr
	}

	return &cloud.Error{Code: cloud.CodeServer, Step: step}
}
