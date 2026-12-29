// Package repository parses and verifies the mndw plugin repository wire
// contract: the signed index, compatibility levels, signatures and archives.
package repository

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/jsondoc"
)

var (
	// ErrUnsupportedFormat reports a repository index whose formatVersion is not 1.
	ErrUnsupportedFormat = errors.New("unsupported repository index format")
	errInvalidIndex      = errors.New("invalid repository index")
	pluginNamePattern    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)
	keyIDPattern         = regexp.MustCompile(`^[a-f0-9]{16}$`)
	versionPattern       = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
	levelPattern         = regexp.MustCompile(`^(?:0(?:\.(?:0|[1-9][0-9]*))?|[1-9][0-9]*)$`)
	commitPattern        = regexp.MustCompile(`^(?:[a-f0-9]{40}|[a-f0-9]{64})$`)
	archiveHashPattern   = regexp.MustCompile(`^[a-f0-9]{64}$`)
	archivePathPattern   = regexp.MustCompile(`^[A-Za-z0-9._+/-]+$`)
	archiveBasePattern   = regexp.MustCompile(`^https?://[^/?#@\x09-\x0d \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]+/(?:[^?#\x09-\x0d \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]*\/)?$`)
)

// MaxArchiveBytes is the largest archive size the repository index accepts.
const MaxArchiveBytes = 10 << 20
const maxSafeInteger = int64(9007199254740991)

// contractTimeLayout is the one time form of the contract: UTC, whole seconds, a literal Z.
const contractTimeLayout = "2006-01-02T15:04:05Z"

// Index is one verified format-1 repository catalog.
type Index struct {
	FormatVersion int        `json:"formatVersion"`
	Repository    Repository `json:"repository"`
	Serial        int64      `json:"serial"`
	GeneratedAt   time.Time  `json:"generatedAt"`
	ExpiresAt     time.Time  `json:"expiresAt"`
	RevokedKeys   []string   `json:"revokedKeys"`
	Plugins       []Plugin   `json:"plugins"`
}

type Repository struct {
	Name        string `json:"name"`
	Homepage    string `json:"homepage"`
	ArchiveBase string `json:"archiveBase,omitempty"`
}

type Plugin struct {
	Name     string    `json:"name"`
	Author   Author    `json:"author"`
	Source   string    `json:"source"`
	License  string    `json:"license"`
	Versions []Version `json:"versions"`
}

type Author struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Version includes Name for archive checks and is otherwise the signed index version record.
type Version struct {
	Name         string                 `json:"-"`
	Version      string                 `json:"version"`
	Mndw         string                 `json:"mndw"`
	PublishedAt  time.Time              `json:"publishedAt"`
	SourceCommit string                 `json:"sourceCommit"`
	Manifest     json.RawMessage        `json:"manifest"`
	Texts        map[string]VersionText `json:"texts"`
	Archives     map[string]Archive     `json:"archives"`
	Yanked       *Yanked                `json:"yanked,omitempty"`
}

type VersionText struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type Archive struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

type Yanked struct {
	Reason   string `json:"reason"`
	Security bool   `json:"security"`
}

type invalidIndexError struct {
	path string
}

func (e *invalidIndexError) Error() string {
	return fmt.Sprintf("%s: %v", e.path, errInvalidIndex)
}

func (e *invalidIndexError) Unwrap() error {
	return errInvalidIndex
}

func invalid(path string) error {
	return &invalidIndexError{path: path}
}

// InvalidIndexPath returns the contract path for a rejected index field.
func InvalidIndexPath(err error) string {
	var invalidErr *invalidIndexError

	if errors.As(err, &invalidErr) {
		return invalidErr.path
	}

	return ""
}

// ParseIndex parses and validates an index, preserving exact field names and format-version-first handling.
func ParseIndex(data []byte) (*Index, error) {
	return parseIndex(data, nil)
}

// versionRef names one version of one plugin.
type versionRef struct {
	plugin  string
	version string
}

// parseIndex is ParseIndex. A non-nil pending also lets a version have "publishedAt": null, which only a draft's
// index may carry, and records the path of each such version in it.
func parseIndex(data []byte, pending map[versionRef]string) (*Index, error) {
	root, ok := jsonObject(data)

	if !ok {
		return nil, errInvalidIndex
	}

	format, ok := readFormatVersion(root)

	if !ok {
		return nil, invalid("formatVersion")
	}

	if format != 1 {
		return nil, ErrUnsupportedFormat
	}

	if err := jsondoc.Check(data); err != nil {
		if path := jsondoc.Path(err); path != "" {
			return nil, invalid(path)
		}

		return nil, errInvalidIndex
	}

	serial, ok := readObjectInteger(root, "serial")

	if !ok || serial < 1 || serial > maxSafeInteger {
		return nil, invalid("serial")
	}

	generatedAtText, ok := readObjectString(root, "generatedAt")

	if !ok {
		return nil, invalid("generatedAt")
	}

	generatedAt, err := parseContractTime(generatedAtText)
	if err != nil {
		return nil, invalid("generatedAt")
	}

	expiresAtText, ok := readObjectString(root, "expiresAt")

	if !ok {
		return nil, invalid("expiresAt")
	}

	expiresAt, err := parseContractTime(expiresAtText)
	if err != nil {
		return nil, invalid("expiresAt")
	}

	repositoryRaw, exists := root["repository"]

	if !exists {
		return nil, invalid("repository")
	}

	repository, err := parseRepository(repositoryRaw)
	if err != nil {
		return nil, err
	}

	revokedRaw, exists := root["revokedKeys"]

	if !exists {
		return nil, invalid("revokedKeys")
	}

	revoked, err := parseRevokedKeys(revokedRaw)
	if err != nil {
		return nil, err
	}

	pluginsRaw, exists := root["plugins"]

	if !exists {
		return nil, invalid("plugins")
	}

	pluginValues, ok := jsonArray(pluginsRaw)

	if !ok {
		return nil, invalid("plugins")
	}

	plugins := make([]Plugin, 0, len(pluginValues))
	seenNames := make(map[string]struct{}, len(pluginValues))

	for pluginIndex, rawPlugin := range pluginValues {
		plugin, pluginErr := parsePlugin(rawPlugin, pluginIndex, pending)

		if pluginErr != nil {
			return nil, pluginErr
		}

		if _, exists := seenNames[plugin.Name]; exists {
			return nil, invalid(fmt.Sprintf("plugins.%d.name", pluginIndex))
		}

		seenNames[plugin.Name] = struct{}{}
		plugins = append(plugins, plugin)
	}

	return &Index{
		FormatVersion: 1,
		Repository:    repository,
		Serial:        serial,
		GeneratedAt:   generatedAt,
		ExpiresAt:     expiresAt,
		RevokedKeys:   revoked,
		Plugins:       plugins,
	}, nil
}

// readFormatVersion reads the formatVersion member as a JSON number; ok is false when it is missing or not a number.
func readFormatVersion(root map[string]json.RawMessage) (format float64, ok bool) {
	raw, exists := root["formatVersion"]

	if !exists {
		return 0, false
	}

	var value any

	if json.Unmarshal(raw, &value) != nil {
		return 0, false
	}

	format, isNumber := value.(float64)

	if !isNumber || math.IsNaN(format) || math.IsInf(format, 0) {
		return 0, false
	}

	return format, true
}

func parseRepository(raw json.RawMessage) (Repository, error) {
	object, ok := jsonObject(raw)

	if !ok {
		return Repository{}, invalid("repository")
	}

	name, nameOK := readObjectString(object, "name")
	homepage, homepageOK := readObjectString(object, "homepage")

	if !nameOK || name == "" || !homepageOK {
		return Repository{}, invalid("repository")
	}

	if !validHTTPURL(homepage, false) {
		return Repository{}, invalid("repository.homepage")
	}

	result := Repository{Name: name, Homepage: homepage}

	if rawArchiveBase, exists := object["archiveBase"]; exists {
		archiveBase, valueOK := readString(rawArchiveBase)

		if !valueOK || !validHTTPURL(archiveBase, true) {
			return Repository{}, invalid("repository.archiveBase")
		}

		result.ArchiveBase = archiveBase
	}

	return result, nil
}

func parsePlugin(raw json.RawMessage, pluginIndex int, pending map[versionRef]string) (Plugin, error) {
	base := fmt.Sprintf("plugins.%d", pluginIndex)
	object, ok := jsonObject(raw)

	if !ok {
		return Plugin{}, invalid(base + ".name")
	}

	name, nameOK := readObjectString(object, "name")

	if !nameOK || !pluginNamePattern.MatchString(name) {
		return Plugin{}, invalid(base + ".name")
	}

	authorRaw, exists := object["author"]

	if !exists {
		return Plugin{}, invalid(base + ".author.id")
	}

	authorObject, ok := jsonObject(authorRaw)

	if !ok {
		return Plugin{}, invalid(base + ".author.id")
	}

	authorID, idOK := readObjectString(authorObject, "id")
	authorName, authorNameOK := readObjectString(authorObject, "name")

	if !idOK || !pluginNamePattern.MatchString(authorID) || !authorNameOK || authorName == "" {
		return Plugin{}, invalid(base + ".author.id")
	}

	source, sourceOK := readObjectString(object, "source")

	if !sourceOK || !validHTTPSURL(source) {
		return Plugin{}, invalid(base + ".source")
	}

	license, licenseOK := readObjectString(object, "license")

	if !licenseOK || license == "" {
		return Plugin{}, invalid(base + ".license")
	}

	versionsRaw, exists := object["versions"]

	if !exists {
		return Plugin{}, invalid(base + ".versions")
	}

	versionValues, ok := jsonArray(versionsRaw)

	if !ok {
		return Plugin{}, invalid(base + ".versions")
	}

	plugin := Plugin{
		Name:     name,
		Author:   Author{ID: authorID, Name: authorName},
		Source:   source,
		License:  license,
		Versions: make([]Version, 0, len(versionValues)),
	}
	seenVersions := make(map[string]struct{}, len(versionValues))

	for versionIndex, rawVersion := range versionValues {
		version, isPending, err := parseVersion(rawVersion, base, versionIndex, pending != nil)
		if err != nil {
			return Plugin{}, err
		}

		if isPending {
			pending[versionRef{plugin: plugin.Name, version: version.Version}] = fmt.Sprintf(
				"%s.versions.%d.publishedAt",
				base,
				versionIndex,
			)
		}

		if _, exists := seenVersions[version.Version]; exists {
			return Plugin{}, invalid(fmt.Sprintf("%s.versions.%d.version", base, versionIndex))
		}

		seenVersions[version.Version] = struct{}{}
		version.Name = plugin.Name
		plugin.Versions = append(plugin.Versions, version)
	}

	return plugin, nil
}

func parseVersion(raw json.RawMessage, base string, versionIndex int, allowPending bool) (Version, bool, error) {
	path := fmt.Sprintf("%s.versions.%d", base, versionIndex)
	object, ok := jsonObject(raw)

	if !ok {
		return Version{}, false, invalid(path + ".version")
	}

	versionText, versionOK := readObjectString(object, "version")

	if !versionOK || !versionPattern.MatchString(versionText) {
		return Version{}, false, invalid(path + ".version")
	}

	mndw, mndwOK := readObjectString(object, "mndw")

	if !mndwOK || !levelPattern.MatchString(mndw) {
		return Version{}, false, invalid(path + ".mndw")
	}

	var publishedAt time.Time

	isPending := allowPending && isJSONNull(object["publishedAt"])

	if !isPending {
		publishedText, publishedOK := readObjectString(object, "publishedAt")

		if !publishedOK {
			return Version{}, false, invalid(path + ".publishedAt")
		}

		parsed, err := parseContractTime(publishedText)
		if err != nil {
			return Version{}, false, invalid(path + ".publishedAt")
		}

		publishedAt = parsed
	}

	sourceCommit, commitOK := readObjectString(object, "sourceCommit")

	if !commitOK || !commitPattern.MatchString(sourceCommit) {
		return Version{}, false, invalid(path + ".sourceCommit")
	}

	manifest, exists := object["manifest"]

	if !exists || !isJSONObject(manifest) {
		return Version{}, false, invalid(path + ".manifest")
	}

	textsRaw, exists := object["texts"]

	if !exists {
		return Version{}, false, invalid(path + ".texts")
	}

	texts, err := parseTexts(textsRaw, path)
	if err != nil {
		return Version{}, false, err
	}

	archivesRaw, exists := object["archives"]

	if !exists {
		return Version{}, false, invalid(path + ".archives")
	}

	archives, err := parseArchives(archivesRaw, path)
	if err != nil {
		return Version{}, false, err
	}

	var yanked *Yanked

	if yankedRaw, exists := object["yanked"]; exists {
		yankedObject, ok := jsonObject(yankedRaw)

		if !ok {
			return Version{}, false, invalid(path + ".yanked")
		}

		reason, reasonOK := readObjectString(yankedObject, "reason")
		security, securityOK := readObjectBool(yankedObject, "security")

		if !reasonOK || reason == "" || !securityOK {
			return Version{}, false, invalid(path + ".yanked")
		}

		yanked = &Yanked{Reason: reason, Security: security}
	}

	return Version{
		Version:      versionText,
		Mndw:         mndw,
		PublishedAt:  publishedAt,
		SourceCommit: sourceCommit,
		Manifest:     append(json.RawMessage(nil), manifest...),
		Texts:        texts,
		Archives:     archives,
		Yanked:       yanked,
	}, isPending, nil
}

func parseTexts(raw json.RawMessage, base string) (map[string]VersionText, error) {
	object, ok := jsonObject(raw)

	if !ok {
		return nil, invalid(base + ".texts")
	}

	result := make(map[string]VersionText, 2)

	for _, locale := range []string{"en", "ru"} {
		rawText, exists := object[locale]

		if !exists {
			return nil, invalid(base + ".texts." + locale)
		}

		textObject, ok := jsonObject(rawText)

		if !ok {
			return nil, invalid(base + ".texts." + locale)
		}

		label, labelOK := readObjectString(textObject, "label")

		if !labelOK || label == "" {
			return nil, invalid(base + ".texts." + locale)
		}

		text := VersionText{Label: label}

		if descriptionRaw, exists := textObject["description"]; exists {
			var description string

			if !readStringInto(descriptionRaw, &description) {
				return nil, invalid(base + ".texts." + locale + ".description")
			}

			text.Description = description
		}

		result[locale] = text
	}

	return result, nil
}

func parseArchives(raw json.RawMessage, base string) (map[string]Archive, error) {
	object, ok := jsonObject(raw)

	if !ok {
		return nil, invalid(base + ".archives")
	}

	result := make(map[string]Archive)

	for target, rawArchive := range object {
		if target != "aarch64" && target != "mips" && target != "mipsel" && target != "any" {
			continue
		}

		archivePath := base + ".archives." + target
		archiveObject, ok := jsonObject(rawArchive)

		if !ok {
			return nil, invalid(archivePath + ".path")
		}

		path, pathOK := readObjectString(archiveObject, "path")

		if !pathOK || !validArchivePath(path) {
			return nil, invalid(archivePath + ".path")
		}

		size, sizeOK := readObjectInteger(archiveObject, "size")

		if !sizeOK || size < 1 || size > MaxArchiveBytes {
			return nil, invalid(archivePath + ".size")
		}

		sha, shaOK := readObjectString(archiveObject, "sha256")

		if !shaOK || !archiveHashPattern.MatchString(sha) {
			return nil, invalid(archivePath + ".sha256")
		}

		result[target] = Archive{Path: path, Size: size, SHA256: sha}
	}

	if len(result) == 0 || (result["any"].Path != "" && len(result) != 1) {
		return nil, invalid(base + ".archives")
	}

	return result, nil
}

func parseRevokedKeys(raw json.RawMessage) ([]string, error) {
	values, ok := jsonArray(raw)

	if !ok {
		return nil, invalid("revokedKeys")
	}

	result := make([]string, 0, len(values))
	seen := make(map[string]struct{}, len(values))

	for index, rawValue := range values {
		keyID, ok := readString(rawValue)

		if !ok || !keyIDPattern.MatchString(keyID) {
			return nil, invalid(fmt.Sprintf("revokedKeys.%d", index))
		}

		if _, exists := seen[keyID]; exists {
			return nil, invalid("revokedKeys")
		}

		seen[keyID] = struct{}{}
		result = append(result, keyID)
	}

	return result, nil
}

func jsonObject(raw []byte) (map[string]json.RawMessage, bool) {
	var object map[string]json.RawMessage

	if json.Unmarshal(raw, &object) != nil || object == nil {
		return nil, false
	}

	return object, true
}

func jsonArray(raw []byte) ([]json.RawMessage, bool) {
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, false
	}

	var array []json.RawMessage

	if json.Unmarshal(raw, &array) != nil || array == nil {
		return nil, false
	}

	return array, true
}

func readString(raw json.RawMessage) (string, bool) {
	var value string

	if !readStringInto(raw, &value) {
		return "", false
	}

	return value, true
}

func readStringInto(raw json.RawMessage, destination *string) bool {
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return false
	}

	return json.Unmarshal(raw, destination) == nil
}

func readObjectString(object map[string]json.RawMessage, name string) (string, bool) {
	raw, exists := object[name]

	if !exists {
		return "", false
	}

	return readString(raw)
}

func readObjectInteger(object map[string]json.RawMessage, name string) (int64, bool) {
	raw, exists := object[name]

	if !exists {
		return 0, false
	}

	value, err := parseIndexInteger(raw)

	return value, err == nil
}

func readObjectBool(object map[string]json.RawMessage, name string) (bool, bool) {
	raw, exists := object[name]

	if !exists || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return false, false
	}

	var value bool

	if json.Unmarshal(raw, &value) != nil {
		return false, false
	}

	return value, true
}

func parseIndexInteger(raw json.RawMessage) (int64, error) {
	text := string(raw)

	if text == "" || strings.ContainsAny(text, ".eE") {
		return 0, errInvalidIndex
	}

	return strconv.ParseInt(text, 10, 64)
}

func parseContractTime(value string) (time.Time, error) {
	if len(value) != len(contractTimeLayout) {
		return time.Time{}, errInvalidIndex
	}

	parsed, err := time.Parse(contractTimeLayout, value)
	if err != nil || parsed.Format(contractTimeLayout) != value {
		return time.Time{}, errInvalidIndex
	}

	return parsed.UTC(), nil
}

func isJSONNull(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

func isJSONObject(raw json.RawMessage) bool {
	var value map[string]json.RawMessage

	return json.Unmarshal(raw, &value) == nil && value != nil
}

func validArchivePath(value string) bool {
	if !archivePathPattern.MatchString(value) || strings.HasPrefix(value, "/") || strings.HasSuffix(value, "/") {
		return false
	}

	for _, segment := range strings.Split(value, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return false
		}
	}

	return true
}

func validHTTPURL(value string, requireSlash bool) bool {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" || parsed.Opaque != "" {
		return false
	}

	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return false
	}

	if port := parsed.Port(); port != "" {
		portNumber, portErr := strconv.Atoi(port)

		if portErr != nil || portNumber < 0 || portNumber > 65535 {
			return false
		}
	}

	if requireSlash && !archiveBasePattern.MatchString(value) {
		return false
	}

	return true
}

func validHTTPSURL(value string) bool {
	return validHTTPURL(value, false) && strings.HasPrefix(value, "https://")
}
