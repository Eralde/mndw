package repository

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/eralde/mndw/daemon/contracts-go/jsondoc"
)

const (
	// DraftFormatVersion is the draft format this package reads and writes.
	DraftFormatVersion = 1

	// MaxDraftBytes is the largest draft ParseDraft accepts, and the largest one a service sends.
	MaxDraftBytes = 2 << 20
)

var (
	// ErrInvalidDraft is wrapped by every error that ParseDraft returns for a draft that breaks the contract.
	ErrInvalidDraft = errors.New("invalid repository draft")

	// ErrUnsupportedDraftFormat reports a draft whose formatVersion is a number other than DraftFormatVersion.
	ErrUnsupportedDraftFormat = errors.New("unsupported repository draft format")
)

// ChangeKind says what a Change did to the repository.
type ChangeKind string

const (
	// ChangeAdd publishes a new version of a plugin.
	ChangeAdd ChangeKind = "add"

	// ChangeYank marks a published version as yanked.
	ChangeYank ChangeKind = "yank"
)

// Draft is the next repository index with the reasons for each change to it, as the authors' service sends it.
type Draft struct {
	FormatVersion int `json:"formatVersion"`

	// BasedOnSerial is the serial of the published index that Index changes. Index.serial is one more.
	BasedOnSerial int64 `json:"basedOnSerial"`

	// Index is the index object, as sent. A version that an add change publishes has "publishedAt": null.
	Index json.RawMessage `json:"index"`

	// Changes are sorted by plugin name and then version (byte order), one change per version.
	Changes []Change `json:"changes"`
}

// Change is one approved change. Submission belongs to ChangeAdd; Reason, Security and RequestedBy belong to
// ChangeYank. The other kind's fields are zero and are not written.
type Change struct {
	Kind    ChangeKind
	Plugin  string
	Version string

	// ApprovedBy is the account that approved the change, an {id, name} pair like an author.
	ApprovedBy Author
	ApprovedAt time.Time

	// Submission is the service's id of the submission that was approved (1 or more).
	Submission int64

	// Reason and Security are the yank's, equal to the version's "yanked" object in Draft.Index.
	Reason   string
	Security bool

	// RequestedBy is the account that asked for the yank.
	RequestedBy Author
}

type addChangeWire struct {
	Kind       ChangeKind `json:"kind"`
	Plugin     string     `json:"plugin"`
	Version    string     `json:"version"`
	Submission int64      `json:"submission"`
	ApprovedBy Author     `json:"approvedBy"`
	ApprovedAt string     `json:"approvedAt"`
}

type yankChangeWire struct {
	Kind        ChangeKind `json:"kind"`
	Plugin      string     `json:"plugin"`
	Version     string     `json:"version"`
	Reason      string     `json:"reason"`
	Security    bool       `json:"security"`
	RequestedBy Author     `json:"requestedBy"`
	ApprovedBy  Author     `json:"approvedBy"`
	ApprovedAt  string     `json:"approvedAt"`
}

// MarshalJSON writes the change in the contract's form: only the fields of its kind, times in UTC.
func (c Change) MarshalJSON() ([]byte, error) {
	approvedAt := c.ApprovedAt.UTC().Format(contractTimeLayout)

	switch c.Kind {
	case ChangeAdd:
		return json.Marshal(addChangeWire{
			Kind:       c.Kind,
			Plugin:     c.Plugin,
			Version:    c.Version,
			Submission: c.Submission,
			ApprovedBy: c.ApprovedBy,
			ApprovedAt: approvedAt,
		})
	case ChangeYank:
		return json.Marshal(yankChangeWire{
			Kind:        c.Kind,
			Plugin:      c.Plugin,
			Version:     c.Version,
			Reason:      c.Reason,
			Security:    c.Security,
			RequestedBy: c.RequestedBy,
			ApprovedBy:  c.ApprovedBy,
			ApprovedAt:  approvedAt,
		})
	}

	return nil, fmt.Errorf("repository draft: unknown change kind %q", c.Kind)
}

type invalidDraftError struct {
	path string
}

func (e *invalidDraftError) Error() string {
	if e.path == "" {
		return ErrInvalidDraft.Error()
	}

	return fmt.Sprintf("%s: %v", e.path, ErrInvalidDraft)
}

func (e *invalidDraftError) Unwrap() error {
	return ErrInvalidDraft
}

func invalidDraft(path string) error {
	return &invalidDraftError{path: path}
}

// InvalidDraftPath returns the contract path of the field that ParseDraft refused, such as
// "changes.1.approvedBy" or "index.plugins.0.name". It is empty for a problem with the document as a whole (too
// long, not one JSON object, data after it) and for an error that is not a refused draft.
func InvalidDraftPath(err error) string {
	var invalidErr *invalidDraftError

	if errors.As(err, &invalidErr) {
		return invalidErr.path
	}

	return ""
}

// ParseDraft checks a draft with every rule that needs nothing but the draft itself (the rules are listed in
// contracts/repository/authors-api.md). It reads strictly as ParseIndex does for the index: a JSON number other
// than 1 in formatVersion is ErrUnsupportedDraftFormat before anything else is looked at, field names match
// exactly, integers have no fraction or exponent, and unknown fields are ignored except that an unknown change
// kind is refused. What it cannot check is anything about the published index; see the contract.
//
// Every refusal wraps ErrInvalidDraft and carries a path for InvalidDraftPath.
func ParseDraft(data []byte) (*Draft, error) {
	if len(data) > MaxDraftBytes {
		return nil, invalidDraft("")
	}

	root, ok := jsonObject(data)

	if !ok {
		return nil, invalidDraft("")
	}

	format, ok := readFormatVersion(root)

	if !ok {
		return nil, invalidDraft("formatVersion")
	}

	if format != DraftFormatVersion {
		return nil, ErrUnsupportedDraftFormat
	}

	if err := jsondoc.Check(data); err != nil {
		return nil, invalidDraft("")
	}

	basedOn, ok := readObjectInteger(root, "basedOnSerial")

	if !ok || basedOn < 1 || basedOn >= maxSafeInteger {
		return nil, invalidDraft("basedOnSerial")
	}

	indexRaw, exists := root["index"]

	if !exists {
		return nil, invalidDraft("index")
	}

	pending := make(map[versionRef]string)
	index, err := parseIndex(indexRaw, pending)

	if err != nil {
		return nil, invalidDraftIndex(err)
	}

	if index.Serial != basedOn+1 {
		return nil, invalidDraft("index.serial")
	}

	changesRaw, exists := root["changes"]

	if !exists {
		return nil, invalidDraft("changes")
	}

	changeValues, ok := jsonArray(changesRaw)

	if !ok || len(changeValues) == 0 {
		return nil, invalidDraft("changes")
	}

	changes := make([]Change, 0, len(changeValues))

	for position, rawChange := range changeValues {
		change, changeErr := parseChange(rawChange, fmt.Sprintf("changes.%d", position))

		if changeErr != nil {
			return nil, changeErr
		}

		changes = append(changes, change)
	}

	if err := checkChangesAgainstIndex(changes, index, pending); err != nil {
		return nil, err
	}

	return &Draft{
		FormatVersion: DraftFormatVersion,
		BasedOnSerial: basedOn,
		Index:         append(json.RawMessage(nil), indexRaw...),
		Changes:       changes,
	}, nil
}

func invalidDraftIndex(err error) error {
	if errors.Is(err, ErrUnsupportedFormat) {
		return invalidDraft("index.formatVersion")
	}

	if path := InvalidIndexPath(err); path != "" {
		return invalidDraft("index." + path)
	}

	return invalidDraft("index")
}

func parseChange(raw json.RawMessage, base string) (Change, error) {
	object, ok := jsonObject(raw)

	if !ok {
		return Change{}, invalidDraft(base + ".kind")
	}

	kind, kindOK := readObjectString(object, "kind")
	change := Change{Kind: ChangeKind(kind)}

	if !kindOK || (change.Kind != ChangeAdd && change.Kind != ChangeYank) {
		return Change{}, invalidDraft(base + ".kind")
	}

	plugin, pluginOK := readObjectString(object, "plugin")

	if !pluginOK || !pluginNamePattern.MatchString(plugin) {
		return Change{}, invalidDraft(base + ".plugin")
	}

	version, versionOK := readObjectString(object, "version")

	if !versionOK || !versionPattern.MatchString(version) {
		return Change{}, invalidDraft(base + ".version")
	}

	change.Plugin = plugin
	change.Version = version

	approvedBy, ok := readPerson(object, "approvedBy")

	if !ok {
		return Change{}, invalidDraft(base + ".approvedBy")
	}

	approvedAtText, approvedAtOK := readObjectString(object, "approvedAt")

	if !approvedAtOK {
		return Change{}, invalidDraft(base + ".approvedAt")
	}

	approvedAt, err := parseContractTime(approvedAtText)
	if err != nil {
		return Change{}, invalidDraft(base + ".approvedAt")
	}

	change.ApprovedBy = approvedBy
	change.ApprovedAt = approvedAt

	if change.Kind == ChangeAdd {
		submission, submissionOK := readObjectInteger(object, "submission")

		if !submissionOK || submission < 1 || submission > maxSafeInteger {
			return Change{}, invalidDraft(base + ".submission")
		}

		change.Submission = submission

		return change, nil
	}

	reason, reasonOK := readObjectString(object, "reason")

	if !reasonOK || !validYankReason(reason) {
		return Change{}, invalidDraft(base + ".reason")
	}

	security, securityOK := readObjectBool(object, "security")

	if !securityOK {
		return Change{}, invalidDraft(base + ".security")
	}

	requestedBy, ok := readPerson(object, "requestedBy")

	if !ok {
		return Change{}, invalidDraft(base + ".requestedBy")
	}

	change.Reason = reason
	change.Security = security
	change.RequestedBy = requestedBy

	return change, nil
}

// validYankReason is the rule of `mndw repo publish --yank`: 1 to 500 characters on one line. A yank reason is signed
// into the index and shown on devices, so a looser rule could not be tightened later.
func validYankReason(reason string) bool {
	length := utf8.RuneCountInString(reason)

	return length >= 1 && length <= 500 && !strings.ContainsAny(reason, "\r\n\u2028\u2029")
}

// readPerson reads an {id, name} account reference with the author rule: the id is a plugin-name-like word.
func readPerson(object map[string]json.RawMessage, name string) (Author, bool) {
	raw, exists := object[name]

	if !exists {
		return Author{}, false
	}

	personObject, ok := jsonObject(raw)

	if !ok {
		return Author{}, false
	}

	id, idOK := readObjectString(personObject, "id")
	displayName, nameOK := readObjectString(personObject, "name")

	if !idOK || !pluginNamePattern.MatchString(id) || !nameOK || displayName == "" {
		return Author{}, false
	}

	return Author{ID: id, Name: displayName}, true
}

// checkChangesAgainstIndex holds the rules that tie the changes to the draft's own index and to each other.
func checkChangesAgainstIndex(changes []Change, index *Index, pending map[versionRef]string) error {
	versions := make(map[versionRef]*Version)
	plugins := make(map[string]struct{}, len(index.Plugins))

	for pluginPosition := range index.Plugins {
		plugin := &index.Plugins[pluginPosition]
		plugins[plugin.Name] = struct{}{}

		for versionPosition := range plugin.Versions {
			versions[versionRef{plugin: plugin.Name, version: plugin.Versions[versionPosition].Version}] = &plugin.Versions[versionPosition]
		}
	}

	named := make(map[versionRef]struct{}, len(changes))

	for position, change := range changes {
		base := fmt.Sprintf("changes.%d", position)
		ref := versionRef{plugin: change.Plugin, version: change.Version}

		if position > 0 {
			previous := changes[position-1]

			if previous.Plugin > change.Plugin || (previous.Plugin == change.Plugin && previous.Version >= change.Version) {
				return invalidDraft(base)
			}
		}

		version, found := versions[ref]

		if !found {
			if _, pluginFound := plugins[change.Plugin]; pluginFound {
				return invalidDraft(base + ".version")
			}

			return invalidDraft(base + ".plugin")
		}

		_, isPending := pending[ref]

		if change.Kind == ChangeAdd {
			if !isPending || version.Yanked != nil {
				return invalidDraft(base + ".version")
			}

			named[ref] = struct{}{}

			continue
		}

		if isPending || version.Yanked == nil {
			return invalidDraft(base + ".version")
		}

		if version.Yanked.Reason != change.Reason {
			return invalidDraft(base + ".reason")
		}

		if version.Yanked.Security != change.Security {
			return invalidDraft(base + ".security")
		}
	}

	return firstUnnamedPending(index, pending, named)
}

// firstUnnamedPending finds a version that has no publishedAt and no add change, in the order of the index.
func firstUnnamedPending(index *Index, pending map[versionRef]string, named map[versionRef]struct{}) error {
	for _, plugin := range index.Plugins {
		for _, version := range plugin.Versions {
			ref := versionRef{plugin: plugin.Name, version: version.Version}
			path, isPending := pending[ref]

			if _, isNamed := named[ref]; isPending && !isNamed {
				return invalidDraft("index." + path)
			}
		}
	}

	return nil
}
