// Package frontend serves the SPA document root and approved user plugins.
package frontend

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"mndwd/internal/httpx"
)

var pluginNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

// staticContentTypes names the types the front door must not take from the system table: a device has none, and a
// server with one answers "image/vnd.microsoft.icon" for .ico. Go knows .png itself.
var staticContentTypes = map[string]string{
	".css":   "text/css; charset=utf-8",
	".html":  "text/html; charset=utf-8",
	".ico":   "image/x-icon",
	".js":    "text/javascript; charset=utf-8",
	".json":  "application/json",
	".mjs":   "text/javascript; charset=utf-8",
	".svg":   "image/svg+xml",
	".wasm":  "application/wasm",
	".woff2": "font/woff2",
}

// Handler serves static assets and the SPA fallback.
type Handler struct {
	frontendDir    string
	userPluginsDir string
	pluginEnabled  func(string) bool
	cspMode        string
	etags          *etagCache
}

// New validates the document root and builds a frontend handler.
func New(frontendDir, userPluginsDir string, pluginEnabled ...func(string) bool) (*Handler, error) {
	return NewWithCSP(frontendDir, userPluginsDir, "enforce", pluginEnabled...)
}

// NewWithCSP validates the document root and builds a frontend handler with request-time inline script hashes.
func NewWithCSP(frontendDir, userPluginsDir, cspMode string, pluginEnabled ...func(string) bool) (*Handler, error) {
	if strings.TrimSpace(frontendDir) == "" {
		return nil, fmt.Errorf("frontend dir is required in front-door mode")
	}

	info, err := os.Stat(frontendDir)
	if err != nil {
		return nil, fmt.Errorf("frontend dir %q: %w", frontendDir, err)
	}

	if !info.IsDir() {
		return nil, fmt.Errorf("frontend dir %q is not a directory", frontendDir)
	}

	handler := &Handler{
		frontendDir:    frontendDir,
		userPluginsDir: userPluginsDir,
		cspMode:        cspMode,
		etags:          newETagCache(),
	}

	if len(pluginEnabled) > 0 {
		handler.pluginEnabled = pluginEnabled[0]
	}

	return handler, nil
}

// Register mounts the user-plugin alias and the SPA catch-all. More specific
// API, WebSocket, and HTTP-router patterns must be registered by the caller first.
func (h *Handler) Register(mux *http.ServeMux, userPluginGate ...func(http.Handler) http.Handler) {
	userPluginHandler := http.Handler(http.HandlerFunc(h.serveUserPlugin))

	if len(userPluginGate) > 0 && userPluginGate[0] != nil {
		userPluginHandler = userPluginGate[0](userPluginHandler)
	}

	mux.Handle("/user-plugins/", withStaticSecurityHeaders(userPluginHandler))
	mux.Handle("/", withStaticSecurityHeaders(http.HandlerFunc(h.serveStatic)))
}

func withStaticSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("X-Content-Type-Options", "nosniff")
		next.ServeHTTP(writer, request)
	})
}

func setStaticContentType(writer http.ResponseWriter, name string) {
	if contentType, ok := staticContentTypes[strings.ToLower(filepath.Ext(name))]; ok {
		writer.Header().Set("Content-Type", contentType)
	}
}

func (h *Handler) serveUserPlugin(writer http.ResponseWriter, request *http.Request) {
	if !isReadMethod(request.Method) {
		http.NotFound(writer, request)

		return
	}

	relative := strings.TrimPrefix(request.URL.Path, "/user-plugins/")
	segments := strings.Split(relative, "/")

	if len(segments) < 2 || !pluginNamePattern.MatchString(segments[0]) {
		http.NotFound(writer, request)

		return
	}

	if !h.isPluginEnabled(segments[0]) {
		http.NotFound(writer, request)

		return
	}

	for _, segment := range segments {
		if segment == "" || segment == "." || segment == ".." {
			http.NotFound(writer, request)

			return
		}
	}

	if segments[1] == "backend" {
		http.NotFound(writer, request)

		return
	}

	if !safePluginJoin(h.userPluginsDir, segments[0], relative) {
		http.NotFound(writer, request)

		return
	}

	pluginsRoot, err := os.OpenRoot(h.userPluginsDir)
	if err != nil {
		http.NotFound(writer, request)

		return
	}

	defer func() {
		_ = pluginsRoot.Close()
	}()

	pluginRoot, err := pluginsRoot.OpenRoot(segments[0])
	if err != nil {
		http.NotFound(writer, request)

		return
	}

	defer func() {
		_ = pluginRoot.Close()
	}()

	writer.Header().Set("Cache-Control", "no-cache")

	name := strings.Join(segments[1:], "/")
	cacheKey := filepath.Join(h.userPluginsDir, segments[0], filepath.FromSlash(name))

	h.serveFile(writer, request, name, pluginRoot, cacheKey)
}

func (h *Handler) serveStatic(writer http.ResponseWriter, request *http.Request) {
	if !isReadMethod(request.Method) {
		http.NotFound(writer, request)

		return
	}

	relative := strings.TrimPrefix(request.URL.Path, "/")

	if isBuiltinBackendPath(relative) {
		http.NotFound(writer, request)

		return
	}

	if relative == "" || relative == "index.html" {
		h.serveIndex(writer, request)

		return
	}

	frontendRoot, err := os.OpenRoot(h.frontendDir)
	if err != nil {
		http.NotFound(writer, request)

		return
	}

	defer func() {
		_ = frontendRoot.Close()
	}()

	assetRoot := frontendRoot
	assetName := relative
	pluginPath := ""

	if pluginName, isPluginFile := builtinPluginPath(relative); isPluginFile {
		if !h.isPluginEnabled(pluginName) {
			http.NotFound(writer, request)

			return
		}

		pluginPath = filepath.ToSlash(filepath.Join("plugins", pluginName))

		if !safePluginJoin(h.frontendDir, pluginPath, relative) {
			http.NotFound(writer, request)

			return
		}

		openedPluginRoot, openErr := frontendRoot.OpenRoot(filepath.FromSlash(pluginPath))

		if openErr != nil {
			http.NotFound(writer, request)

			return
		}

		defer func() {
			_ = openedPluginRoot.Close()
		}()

		assetRoot = openedPluginRoot
		assetName = strings.TrimPrefix(relative, pluginPath+"/")
	} else if _, ok := safeJoin(h.frontendDir, relative); !ok {
		http.NotFound(writer, request)

		return
	}

	// A gzip-only asset has no plain file on disk, so the .gz sibling counts as the file and must not
	// fall through to the SPA fallback.
	gz := gzipSibling(assetRoot, assetName)

	if gz != "" && pluginPath != "" {
		if !safePluginJoin(h.frontendDir, pluginPath, relative+".gz") {
			gz = ""
		}
	}

	info, err := assetRoot.Stat(filepath.FromSlash(assetName))

	if err != nil && !errors.Is(err, os.ErrNotExist) {
		http.NotFound(writer, request)

		return
	}

	if err != nil && gz == "" || err == nil && info.IsDir() {
		// A file under a plugin's asset path is a request for that file, not an app route: answering it with
		// the SPA page made a browser parse HTML as CSS or JavaScript and log a misleading error.
		if pluginPath != "" {
			http.NotFound(writer, request)

			return
		}

		h.serveIndex(writer, request)

		return
	}

	if err == nil && !info.Mode().IsRegular() {
		http.NotFound(writer, request)

		return
	}

	h.serveAsset(
		writer,
		request,
		assetName,
		gz,
		assetRoot,
		filepath.Join(h.frontendDir, filepath.FromSlash(relative)),
	)
}

func (h *Handler) isPluginEnabled(name string) bool {
	return h.pluginEnabled == nil || h.pluginEnabled(name)
}

func isBuiltinBackendPath(relative string) bool {
	cleaned := strings.TrimPrefix(path.Clean("/"+relative), "/")
	segments := strings.Split(cleaned, "/")

	return len(segments) >= 3 && segments[0] == "plugins" && segments[2] == "backend"
}

func builtinPluginPath(relative string) (string, bool) {
	cleaned := strings.TrimPrefix(path.Clean("/"+relative), "/")
	segments := strings.Split(cleaned, "/")

	if len(segments) < 3 || segments[0] != "plugins" || segments[1] == "" {
		return "", false
	}

	return segments[1], true
}

func safePluginJoin(root, pluginRootRelative, relative string) bool {
	// This check blocks in-root aliases to backend files; Root access confines the opened files.
	full, ok := safeJoin(root, relative)

	if !ok {
		return false
	}

	pluginRoot, err := resolvePath(filepath.Join(root, filepath.FromSlash(pluginRootRelative)))
	if err != nil {
		return false
	}

	rootReal, err := resolvePath(root)
	if err != nil || !withinRoot(rootReal, pluginRoot) {
		return false
	}

	resolvedFull, err := resolvePath(full)
	if err != nil {
		return false
	}

	withinPlugin, err := filepath.Rel(pluginRoot, resolvedFull)
	if err != nil || withinPlugin == ".." || strings.HasPrefix(withinPlugin, ".."+string(filepath.Separator)) {
		return false
	}

	firstSegment := strings.SplitN(filepath.ToSlash(withinPlugin), "/", 2)[0]

	return firstSegment != "backend"
}

// resolvePath resolves symlinks in the existing part of a path and appends any
// remaining path segments. This lets missing static assets retain SPA fallback
// behavior while still recognizing a symlinked parent directory.
func resolvePath(full string) (string, error) {
	absolute, err := filepath.Abs(full)
	if err != nil {
		return "", err
	}

	current := absolute
	var missing []string

	for {
		resolved, resolveErr := filepath.EvalSymlinks(current)

		if resolveErr == nil {
			resolved, err = filepath.Abs(resolved)
			if err != nil {
				return "", err
			}

			for i := len(missing) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, missing[i])
			}

			return filepath.Clean(resolved), nil
		}

		if !errors.Is(resolveErr, os.ErrNotExist) {
			return "", resolveErr
		}

		parent := filepath.Dir(current)

		if parent == current {
			return "", resolveErr
		}

		missing = append(missing, filepath.Base(current))
		current = parent
	}
}

func (h *Handler) serveFile(writer http.ResponseWriter, request *http.Request, name string, root *os.Root, cacheKey string) {
	file, err := root.Open(filepath.FromSlash(name))
	if err != nil {
		http.NotFound(writer, request)

		return
	}

	defer func() {
		_ = file.Close()
	}()

	info, err := file.Stat()
	if err != nil || info.IsDir() || !info.Mode().IsRegular() {
		http.NotFound(writer, request)

		return
	}

	etag, err := h.etags.forFile(cacheKey, file, info, "", false)
	if err != nil {
		http.Error(writer, "failed to hash static asset", http.StatusInternalServerError)

		return
	}

	writer.Header().Set("ETag", etag)

	setStaticContentType(writer, name)
	http.ServeContent(writer, request, filepath.Base(name), info.ModTime(), file)
}

func (h *Handler) serveIndex(writer http.ResponseWriter, request *http.Request) {
	root, err := os.OpenRoot(h.frontendDir)
	if err != nil {
		http.NotFound(writer, request)

		return
	}

	defer func() {
		_ = root.Close()
	}()

	writer.Header().Set("Cache-Control", "no-store")

	representation, err := readIndexRepresentation(root, request)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			http.NotFound(writer, request)

			return
		}

		if errors.Is(err, errCorruptPrecompressedAsset) {
			http.Error(writer, "corrupt precompressed asset", http.StatusInternalServerError)

			return
		}

		http.Error(writer, "failed to hash static asset", http.StatusInternalServerError)

		return
	}

	if representation.varyEncoding {
		writer.Header().Add("Vary", "Accept-Encoding")
	}

	if h.cspMode != "off" {
		contentPolicy, reportOnlyPolicy, enabled := httpx.ContentSecurityPolicyHeaders(h.cspMode, inlineScriptHashes(string(representation.html)))

		if enabled {
			writer.Header().Set("Content-Security-Policy", contentPolicy)
			writer.Header().Set("Content-Security-Policy-Report-Only", reportOnlyPolicy)
		}
	}

	writer.Header().Set("ETag", representation.etag)
	setStaticContentType(writer, "index.html")

	out := writer

	if representation.gzipEncoded {
		out = gzipEncodingWriter{writer}
	}

	http.ServeContent(out, request, "index.html", representation.modTime, bytes.NewReader(representation.body))
}

// gzipSibling returns the validated path of <relative>.gz when it is a regular file, or "". The build ships
// large text assets as gzip only; the sibling goes through the same root/symlink checks as the plain path,
// so a symlinked .gz that leaves the root is ignored.
func gzipSibling(root *os.Root, relative string) string {
	name := filepath.FromSlash(relative + ".gz")
	info, err := root.Stat(name)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}

	return relative + ".gz"
}

// serveAsset serves full, or its precompressed sibling gz when there is one. The response varies by
// Accept-Encoding whichever representation is chosen, so caches keep the encodings apart. Each representation
// has its own strong ETag.
func (h *Handler) serveAsset(
	writer http.ResponseWriter,
	request *http.Request,
	name, gz string,
	root *os.Root,
	cacheKey string,
) {
	if gz == "" {
		h.serveFile(writer, request, name, root, cacheKey)

		return
	}

	writer.Header().Add("Vary", "Accept-Encoding")

	if acceptsGzip(request.Header) {
		h.serveGzip(writer, request, name, gz, false, root, cacheKey+".gz")

		return
	}

	if info, err := root.Stat(filepath.FromSlash(name)); err == nil && info.Mode().IsRegular() {
		h.serveFile(writer, request, name, root, cacheKey)

		return
	}

	h.serveGzip(writer, request, name, gz, true, root, cacheKey+".gz")
}

// serveGzip answers from the .gz file: as is with Content-Encoding for clients that accept gzip, or
// decompressed on the fly (decode) for the rare client that does not. name is the plain path, so the
// Content-Type follows the real extension.
func (h *Handler) serveGzip(
	writer http.ResponseWriter,
	request *http.Request,
	name, gz string,
	decode bool,
	root *os.Root,
	cacheKey string,
) {
	file, err := root.Open(filepath.FromSlash(gz))
	if err != nil {
		http.NotFound(writer, request)

		return
	}

	defer func() {
		_ = file.Close()
	}()

	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(writer, request)

		return
	}

	var content io.ReadSeeker = file
	var out = writer
	suffix := "-gz"

	if decode {
		suffix = "-id"
	}

	etag, err := h.etags.forFile(cacheKey, file, info, suffix, decode)
	if err != nil {
		http.Error(writer, "failed to hash static asset", http.StatusInternalServerError)

		return
	}

	if decode {
		// Every range re-inflates the file from byte 0, so a request with many ranges would cost one full
		// decompression each. Ignoring a multi-range header (the client gets the whole body, which RFC 9110
		// allows) caps a request at one decode; the gzip path keeps ranges because they are only seeks.
		if strings.Contains(request.Header.Get("Range"), ",") {
			request = request.Clone(request.Context())

			request.Header.Del("Range")
		}

		content, err = newGunzipSeeker(file, info.Size())
		if err != nil {
			http.Error(writer, "corrupt precompressed asset", http.StatusInternalServerError)

			return
		}
	} else {
		out = gzipEncodingWriter{writer}
	}

	writer.Header().Set("ETag", etag)

	setStaticContentType(writer, name)
	http.ServeContent(out, request, filepath.Base(name), info.ModTime(), content)
}

// gzipEncodingWriter adds Content-Encoding only when the status line is written. http.ServeContent leaves
// Content-Length out when Content-Encoding is already set (it cannot tell a handler-set encoding from a
// compressing wrapper), which would drop the length of the stored .gz bytes; 304 and error responses carry
// no encoding.
type gzipEncodingWriter struct {
	http.ResponseWriter
}

func (w gzipEncodingWriter) WriteHeader(status int) {
	if status == http.StatusOK || status == http.StatusPartialContent {
		w.Header().Set("Content-Encoding", "gzip")
	}

	w.ResponseWriter.WriteHeader(status)
}

func (w gzipEncodingWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

// acceptsGzip reports whether Accept-Encoding allows gzip: an explicit gzip entry decides (q=0 refuses),
// otherwise a wildcard with q>0 does.
func acceptsGzip(header http.Header) bool {
	gzipWeight, starWeight := -1.0, -1.0

	for _, entry := range strings.Split(strings.Join(header.Values("Accept-Encoding"), ","), ",") {
		parts := strings.Split(entry, ";")
		coding := strings.ToLower(strings.TrimSpace(parts[0]))
		weight := 1.0

		for _, param := range parts[1:] {
			key, value, found := strings.Cut(strings.TrimSpace(param), "=")

			if !found || !strings.EqualFold(strings.TrimSpace(key), "q") {
				continue
			}

			parsed, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
			if err != nil {
				parsed = 0
			}

			weight = parsed
		}

		switch coding {
		case "gzip", "x-gzip":
			gzipWeight = weight
		case "*":
			starWeight = weight
		}
	}

	if gzipWeight >= 0 {
		return gzipWeight > 0
	}

	return starWeight > 0
}

// gunzipSeeker presents the decompressed content of a gzip file as an io.ReadSeeker without buffering it.
// The size comes from the gzip trailer (ISIZE), so Content-Length, Range and HEAD work; a backward or
// random seek restarts decompression, which only happens for Range requests from clients without gzip.
type gunzipSeeker struct {
	file   *os.File
	size   int64
	offset int64
	reader *gzip.Reader
}

func newGunzipSeeker(file *os.File, compressedSize int64) (*gunzipSeeker, error) {
	if compressedSize < 18 {
		return nil, errors.New("gzip file is too short")
	}

	var trailer [4]byte

	if _, err := file.ReadAt(trailer[:], compressedSize-4); err != nil {
		return nil, err
	}

	return &gunzipSeeker{file: file, size: int64(binary.LittleEndian.Uint32(trailer[:]))}, nil
}

func (g *gunzipSeeker) Read(buf []byte) (int, error) {
	if g.offset >= g.size {
		return 0, io.EOF
	}

	if g.reader == nil {
		if _, err := g.file.Seek(0, io.SeekStart); err != nil {
			return 0, err
		}

		reader, err := gzip.NewReader(g.file)
		if err != nil {
			return 0, err
		}

		if _, err := io.CopyN(io.Discard, reader, g.offset); err != nil {
			return 0, err
		}

		g.reader = reader
	}

	n, err := g.reader.Read(buf)
	g.offset += int64(n)

	return n, err
}

func (g *gunzipSeeker) Seek(offset int64, whence int) (int64, error) {
	var target int64

	switch whence {
	case io.SeekStart:
		target = offset
	case io.SeekCurrent:
		target = g.offset + offset
	case io.SeekEnd:
		target = g.size + offset
	default:
		return 0, errors.New("invalid whence")
	}

	if target < 0 {
		return 0, errors.New("negative position")
	}

	if target != g.offset {
		g.reader = nil
		g.offset = target
	}

	return target, nil
}

func isReadMethod(method string) bool {
	return method == http.MethodGet || method == http.MethodHead
}

// TraversalGuard rejects requests with a literal .. path segment before
// ServeMux can canonicalize them into a redirect.
func TraversalGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		for _, segment := range strings.Split(request.URL.Path, "/") {
			if segment == ".." {
				http.NotFound(writer, request)

				return
			}
		}

		next.ServeHTTP(writer, request)
	})
}

func safeJoin(root, relative string) (string, bool) {
	for _, segment := range strings.Split(filepath.ToSlash(relative), "/") {
		if segment == ".." {
			return "", false
		}
	}

	local := filepath.FromSlash(relative)

	if !filepath.IsLocal(local) {
		return "", false
	}

	return filepath.Join(root, local), true
}

func withinRoot(root, candidate string) bool {
	if candidate == root {
		return true
	}

	relative, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}

	return relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}
