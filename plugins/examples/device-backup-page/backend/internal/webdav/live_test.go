package webdav

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
)

const liveCopyName = "KN-3811_live_1_automatic_backup_2026-12-15T10-00-00.000Z"

var (
	updateLiveFixtures = flag.Bool("update", false, "update sanitized WebDAV PROPFIND fixtures")
	liveFixtureName    = flag.String("live-name", "", "name for the sanitized live fixture")
)

func TestLive(t *testing.T) {
	baseURL := os.Getenv("MNDW_WEBDAV_URL")
	user := os.Getenv("MNDW_WEBDAV_USER")
	password := os.Getenv("MNDW_WEBDAV_PASSWORD")

	if baseURL == "" || user == "" || password == "" {
		t.Skip("set MNDW_WEBDAV_URL, MNDW_WEBDAV_USER, and MNDW_WEBDAV_PASSWORD to run live WebDAV checks")
	}

	if *updateLiveFixtures && !validFixtureName(*liveFixtureName) {
		t.Fatal("-update requires -live-name with lowercase letters, digits, or hyphens")
	}

	folder := "mndw-backups/c2-live-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	client, err := New(Options{
		BaseURL: baseURL, Folder: folder, User: user, Password: password,
		Cloud: cloudnet.Options{RootsPath: liveRootsPath()},
	})
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(client.CloseIdleConnections)

	probeName := ".mndw-check-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	copyName := liveCopyName

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

		defer cancel()

		client.cleanupLiveFolder(ctx, probeName, copyName)
	})

	checkCtx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)

	defer cancel()

	probe := []byte("0123456789abcdef")

	if err := client.Upload(checkCtx, probeName, bytes.NewReader(probe), int64(len(probe)), nil); err != nil {
		t.Fatal(err)
	}

	entries, err := client.List(checkCtx)
	if err != nil {
		t.Fatal(err)
	}

	if !hasEntry(entries, probeName, int64(len(probe))) {
		t.Fatal("check upload was not present in the folder listing")
	}

	if err := client.Delete(checkCtx, probeName); err != nil {
		t.Fatal(err)
	}

	copyBody := bytes.Repeat([]byte("c"), 1<<20)

	if err := client.Upload(checkCtx, copyName, bytes.NewReader(copyBody), int64(len(copyBody)), nil); err != nil {
		t.Fatal(err)
	}

	if err := client.Upload(checkCtx, copyName, bytes.NewReader(copyBody), int64(len(copyBody)), nil); err != nil {
		t.Fatal(err)
	}

	stat, err := client.Stat(checkCtx, copyName)
	if err != nil {
		t.Fatal(err)
	}

	if stat.Size != int64(len(copyBody)) {
		t.Fatal("Stat returned an unexpected copy size")
	}

	entries, err = client.List(checkCtx)
	if err != nil {
		t.Fatal(err)
	}

	if !hasEntry(entries, copyName, int64(len(copyBody))) {
		t.Fatal("copy upload was not present in the folder listing")
	}

	if *updateLiveFixtures {
		if err := client.saveFixture(checkCtx, *liveFixtureName); err != nil {
			t.Fatal(err)
		}
	}
}

func liveRootsPath() string {
	if rootsPath := os.Getenv("MNDW_WEBDAV_ROOTS"); rootsPath != "" {
		return rootsPath
	}

	candidates := []string{
		"/opt/etc/ssl/certs/ca-certificates.crt",
		"/etc/ssl/certs/ca-certificates.crt",
		"/etc/pki/tls/certs/ca-bundle.crt",
		"/etc/ssl/cert.pem",
	}
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}

	return ""
}

func hasEntry(entries []cloud.Entry, name string, size int64) bool {
	for _, entry := range entries {
		if entry.Name == name && entry.Size == size {
			return true
		}
	}

	return false
}

func (c *Client) saveFixture(ctx context.Context, name string) error {
	folderURL := withTrailingSlash(c.folderURL())
	req, err := newPropfindRequest(ctx, folderURL, "1", "list")
	if err != nil {
		return err
	}

	resp, err := c.do(req, "list")
	if err != nil {
		return err
	}

	if resp.StatusCode != 207 {
		return statusError(resp, "list", c.host)
	}

	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, int64(maxListBytes)+1))
	if err != nil {
		return err
	}

	if len(body) > maxListBytes {
		return &cloud.Error{Code: cloud.CodeListTooBig, RemoteStatus: 207, Step: "list", Host: c.host}
	}

	data, err := sanitizeLivePropfind(body, folderURL)
	if err != nil {
		return &cloud.Error{Code: cloud.CodeServer, Step: "list", Host: c.host}
	}

	_, file, _, ok := runtime.Caller(0)

	if !ok {
		return errors.New("could not locate WebDAV fixture directory")
	}

	fixturePath := filepath.Join(filepath.Dir(file), "testdata", "propfind-live-"+name+".xml")

	if err := os.WriteFile(fixturePath, data, 0644); err != nil {
		return fmt.Errorf("write sanitized fixture: %w", err)
	}

	return nil
}

func validFixtureName(name string) bool {
	if len(name) == 0 || len(name) > 32 {
		return false
	}

	for _, char := range name {
		if (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char == '-' {
			continue
		}

		return false
	}

	return true
}

type fixtureNode struct {
	start    xml.StartElement
	text     string
	children []*fixtureNode
}

func sanitizeLivePropfind(body []byte, requested *url.URL) ([]byte, error) {
	decoder := xml.NewDecoder(bytes.NewReader(body))
	var root *fixtureNode

	for root == nil {
		token, err := decoder.Token()
		if err != nil {
			return nil, err
		}

		if start, ok := token.(xml.StartElement); ok {
			root, err = readFixtureNode(decoder, start)
			if err != nil {
				return nil, err
			}
		}
	}

	clean := sanitizeFixtureNode(root, requested, false, false)

	if clean == nil || clean.start.Name.Local != "multistatus" {
		return nil, errors.New("invalid WebDAV multistatus")
	}

	var output bytes.Buffer
	encoder := xml.NewEncoder(&output)

	if err := writeFixtureNode(encoder, clean); err != nil {
		return nil, err
	}

	if err := encoder.Flush(); err != nil {
		return nil, err
	}

	output.WriteByte('\n')

	return output.Bytes(), nil
}

func readFixtureNode(decoder *xml.Decoder, start xml.StartElement) (*fixtureNode, error) {
	node := &fixtureNode{start: start}

	for {
		token, err := decoder.Token()
		if err != nil {
			return nil, err
		}

		switch value := token.(type) {
		case xml.StartElement:
			child, err := readFixtureNode(decoder, value)
			if err != nil {
				return nil, err
			}

			node.children = append(node.children, child)
		case xml.CharData:
			node.text += string(value)
		case xml.EndElement:
			return node, nil
		}
	}
}

func sanitizeFixtureNode(node *fixtureNode, requested *url.URL, rootHref bool, collection bool) *fixtureNode {
	local := node.start.Name.Local

	if !fixtureElement(local) {
		return nil
	}

	if local == "response" {
		rootHref = isFolderHref(fixtureChildText(node, "href"), requested)
		collection = fixtureHasCollection(node)
	}

	clean := &fixtureNode{start: xml.StartElement{Name: node.start.Name}}

	switch local {
	case "href":
		clean.text = sanitizeHref(node.text, rootHref, collection)

		return clean
	case "getcontentlength", "status":
		clean.text = node.text

		return clean
	}

	for _, child := range node.children {
		cleanChild := sanitizeFixtureNode(child, requested, rootHref, collection)

		if cleanChild != nil {
			clean.children = append(clean.children, cleanChild)
		}
	}

	return clean
}

func fixtureElement(local string) bool {
	switch local {
	case "multistatus", "response", "href", "propstat", "prop", "getcontentlength", "resourcetype", "collection", "status":
		return true
	default:
		return false
	}
}

func fixtureChildText(node *fixtureNode, name string) string {
	for _, child := range node.children {
		if child.start.Name.Local == name {
			return child.text
		}
	}

	return ""
}

func fixtureHasCollection(node *fixtureNode) bool {
	for _, child := range node.children {
		if child.start.Name.Local == "propstat" {
			for _, property := range child.children {
				if property.start.Name.Local == "prop" {
					for _, value := range property.children {
						if value.start.Name.Local == "resourcetype" {
							for _, kind := range value.children {
								if kind.start.Name.Local == "collection" {
									return true
								}
							}
						}
					}
				}
			}
		}
	}

	return false
}

func isFolderHref(value string, requested *url.URL) bool {
	href, err := url.Parse(strings.TrimSpace(value))
	if err != nil {
		return false
	}

	resolved := requested.ResolveReference(href)

	return path.Clean(resolved.Path) == path.Clean(requested.Path)
}

func sanitizeHref(value string, rootHref bool, collection bool) string {
	href, err := url.Parse(strings.TrimSpace(value))
	if err != nil || href.RawQuery != "" || href.Fragment != "" {
		return ""
	}

	escapedPath := href.EscapedPath()
	segment := path.Base(strings.TrimSuffix(escapedPath, "/"))

	if segment == "." || segment == "/" || rootHref {
		segment = ""
	}

	suffix := ""

	if segment != "" {
		suffix = "/" + segment
	}

	if rootHref || collection {
		suffix += "/"
	}

	if href.IsAbs() || href.Host != "" {
		return "https://dav.example.invalid/fixture/mndw-backups" + suffix
	}

	if strings.HasPrefix(escapedPath, "/") {
		return "/fixture/mndw-backups" + suffix
	}

	if rootHref {
		return "./"
	}

	if segment == "" {
		return ""
	}

	if collection {
		return segment + "/"
	}

	return segment
}

func writeFixtureNode(encoder *xml.Encoder, node *fixtureNode) error {
	start := node.start
	start.Attr = nil

	if err := encoder.EncodeToken(start); err != nil {
		return err
	}

	if node.text != "" {
		if err := encoder.EncodeToken(xml.CharData([]byte(node.text))); err != nil {
			return err
		}
	}

	for _, child := range node.children {
		if err := writeFixtureNode(encoder, child); err != nil {
			return err
		}
	}

	return encoder.EncodeToken(start.End())
}

func TestSanitizeLivePropfindPreservesStructureAndRemovesAccountData(t *testing.T) {
	requested, err := url.Parse("https://dav.example.invalid/private/alice/mndw-backups/c2-live-123/")
	if err != nil {
		t.Fatal(err)
	}

	body := []byte(`<?xml version="1.0"?><x:multistatus xmlns:x="DAV:"><x:response token="private"><x:href>https://alice:secret@dav.koofr.example/private/alice/mndw-backups/c2-live-123/</x:href><x:propstat><x:prop><x:getcontentlength>0</x:getcontentlength><x:resourcetype><x:collection/></x:resourcetype></x:prop><x:status>HTTP/1.1 200 OK</x:status></x:propstat></x:response><x:response><x:href>https://dav.koofr.example/private/alice/mndw-backups/c2-live-123/KN-3811_live_1_automatic_backup_2026-12-15T10-00-00.000Z</x:href><x:propstat><x:prop><x:getcontentlength>1048576</x:getcontentlength></x:prop><x:status>HTTP/1.1 200 OK</x:status></x:propstat><x:propstat><x:prop><x:resourcetype/></x:prop><x:status>HTTP/1.1 200 OK</x:status></x:propstat></x:response></x:multistatus>`)

	fixture, err := sanitizeLivePropfind(body, requested)
	if err != nil {
		t.Fatal(err)
	}

	text := string(fixture)

	for _, secret := range []string{"alice", "secret", "dav.koofr.example", "/private/", "token"} {
		if strings.Contains(text, secret) {
			t.Fatalf("sanitized fixture contains %q", secret)
		}
	}

	if !strings.Contains(text, "https://dav.example.invalid/fixture/mndw-backups/") || strings.Count(text, "<propstat") != 3 {
		t.Fatalf("sanitized fixture lost href base or propstat structure: %s", text)
	}

	fakeURL, err := url.Parse("https://dav.example.invalid/fixture/mndw-backups/")
	if err != nil {
		t.Fatal(err)
	}

	result, err := decodeMultistatusDetailed(bytes.NewReader(fixture), fakeURL, true, "list", "dav.example.invalid")
	if err != nil {
		t.Fatal(err)
	}

	if !result.folder || !hasEntry(result.entries, liveCopyName, 1<<20) {
		t.Fatalf("sanitized fixture result %#v", result)
	}
}

func (c *Client) cleanupLiveFolder(ctx context.Context, knownNames ...string) {
	if entries, err := c.List(ctx); err == nil {
		for _, entry := range entries {
			_ = c.Delete(ctx, entry.Name)
		}
	}

	for _, name := range knownNames {
		_ = c.Delete(ctx, name)
		_ = c.Delete(ctx, tempPrefix+name)
	}

	target := withTrailingSlash(c.folderURL())
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, target.String(), nil)
	if err != nil {
		return
	}

	resp, err := c.do(req, "delete")
	if err != nil {
		return
	}

	if resp.StatusCode != http.StatusNotFound && !success(resp.StatusCode) {
		_ = statusError(resp, "delete", c.host)

		return
	}

	drainClose(resp.Body)
}
