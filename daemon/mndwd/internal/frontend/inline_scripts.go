package frontend

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var inlineScriptTag = regexp.MustCompile(`(?is)<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>(.*?)</script\s*>`)
var scriptAttribute = regexp.MustCompile(`(?:^|\s)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?`)

var errCorruptPrecompressedAsset = errors.New("corrupt precompressed asset")

type indexRepresentation struct {
	body         []byte
	html         []byte
	etag         string
	modTime      time.Time
	gzipEncoded  bool
	varyEncoding bool
}

func readIndexRepresentation(root *os.Root, request *http.Request) (indexRepresentation, error) {
	name := "index.html"
	gz := gzipSibling(root, name)
	_, plainExists := regularFileInfo(root, name)
	selected := name
	suffix := ""
	decodeGzip := false
	gzipEncoded := false

	if gz != "" && acceptsGzip(request.Header) {
		selected = gz
		suffix = "-gz"
		gzipEncoded = true
	} else if gz != "" && !plainExists {
		selected = gz
		suffix = "-id"
		decodeGzip = true
	}

	file, err := root.Open(filepath.FromSlash(selected))
	if err != nil {
		return indexRepresentation{}, err
	}

	defer func() {
		_ = file.Close()
	}()

	info, err := file.Stat()
	if err != nil {
		return indexRepresentation{}, err
	}

	if !info.Mode().IsRegular() {
		return indexRepresentation{}, os.ErrNotExist
	}

	stored, err := io.ReadAll(file)
	if err != nil {
		return indexRepresentation{}, err
	}

	body := stored
	html := stored

	if gzipEncoded || decodeGzip {
		decoded, decodeErr := gunzipBytes(stored)

		if decodeErr != nil {
			if decodeGzip {
				return indexRepresentation{}, fmt.Errorf("%w: %w", errCorruptPrecompressedAsset, decodeErr)
			}

			html = nil
		} else {
			html = decoded

			if decodeGzip {
				body = decoded
			}
		}
	}

	etagBytes := stored

	if decodeGzip {
		etagBytes = body
	}

	return indexRepresentation{
		body:         body,
		html:         html,
		etag:         etagForBytes(etagBytes, suffix),
		modTime:      info.ModTime(),
		gzipEncoded:  gzipEncoded,
		varyEncoding: gz != "",
	}, nil
}

func regularFileInfo(root *os.Root, name string) (os.FileInfo, bool) {
	info, err := root.Stat(filepath.FromSlash(name))

	return info, err == nil && info.Mode().IsRegular()
}

func gunzipBytes(content []byte) ([]byte, error) {
	reader, err := gzip.NewReader(bytes.NewReader(content))
	if err != nil {
		return nil, err
	}

	decoded, readErr := io.ReadAll(reader)
	closeErr := reader.Close()

	if readErr != nil {
		return nil, readErr
	}

	return decoded, closeErr
}

func etagForBytes(content []byte, suffix string) string {
	digest := sha256.Sum256(content)

	return fmt.Sprintf("\"%x%s\"", digest, suffix)
}

func inlineScriptHashes(html string) []string {
	normalizedHTML := strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(html)
	matches := inlineScriptTag.FindAllStringSubmatch(normalizedHTML, -1)
	hashes := make([]string, 0, len(matches))

	for _, match := range matches {
		if hasScriptSource(match[1]) {
			continue
		}

		digest := sha256.Sum256([]byte(match[2]))
		hashes = append(hashes, "'sha256-"+base64.StdEncoding.EncodeToString(digest[:])+"'")
	}

	return hashes
}

func hasScriptSource(attributes string) bool {
	for _, match := range scriptAttribute.FindAllStringSubmatch(attributes, -1) {
		if strings.EqualFold(match[1], "src") {
			return true
		}
	}

	return false
}
