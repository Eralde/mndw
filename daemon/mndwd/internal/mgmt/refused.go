package mgmt

import (
	"encoding/json"
	"errors"
	"time"
	"unicode/utf8"

	"mndwd/internal/manifest"
	"mndwd/internal/state"
)

// refusedReason is a word a refused entry uses to say why this mndwd does not accept the stored manifest.
type refusedReason string

const (
	// refusedReasonUnsupportedVersion: the manifest names a manifestVersion this mndwd does not know, for example a
	// plugin installed by a newer mndw.
	refusedReasonUnsupportedVersion refusedReason = "unsupported-version"
	// refusedReasonInvalid: the manifest breaks a rule of this mndwd.
	refusedReasonInvalid refusedReason = "invalid"
)

// maxRefusedDetailRunes bounds the validator's sentence on the wire: it can quote text from the manifest.
const maxRefusedDetailRunes = 300

// RefusedReasonView says why a stored manifest is refused: a word for the host to put in its own sentence, and the
// validator's English sentence for the author.
type RefusedReasonView struct {
	Code   refusedReason `json:"code"`
	Detail string        `json:"detail,omitempty"`
}

// RefusedEntry is an installed plugin whose stored manifest this mndwd no longer accepts. It runs nothing and offers
// no action but a delete, so it carries only what the state record knows: the name, version and label of the record,
// never a field of the refused manifest.
type RefusedEntry struct {
	Name        string            `json:"name"`
	Version     string            `json:"version,omitempty"`
	Label       string            `json:"label,omitempty"`
	Source      state.Source      `json:"source"`
	Approval    state.Approval    `json:"approval"`
	InstalledAt string            `json:"installedAt,omitempty"`
	Reason      RefusedReasonView `json:"reason"`
}

func refusedEntryFrom(record *state.Plugin, validationErr error) RefusedEntry {
	entry := RefusedEntry{
		Name:     record.Name,
		Version:  record.Version,
		Label:    record.Label,
		Source:   record.Source,
		Approval: record.Approval,
		Reason:   refusedReasonFrom(validationErr),
	}

	if !record.InstalledAt.IsZero() {
		entry.InstalledAt = record.InstalledAt.UTC().Format(time.RFC3339Nano)
	}

	return entry
}

func refusedReasonFrom(validationErr error) RefusedReasonView {
	view := RefusedReasonView{Code: refusedReasonInvalid}

	var unsupported *manifest.UnsupportedVersionError

	if errors.As(validationErr, &unsupported) {
		// A manifest with no manifestVersion at all reads as version 0: that is a damaged record, not a plugin of
		// another mndw, and the person must not be told it was written for one.
		if unsupported.Version > 0 {
			view.Code = refusedReasonUnsupportedVersion
			view.Detail = truncateRunes(validationErr.Error(), maxRefusedDetailRunes)
		} else {
			view.Detail = "manifestVersion is missing or is not a version number"
		}

		return view
	}

	var invalid *manifest.ValidationError

	var wrongType *json.UnmarshalTypeError

	switch {
	case errors.As(validationErr, &invalid):
		view.Detail = truncateRunes(invalid.Reason, maxRefusedDetailRunes)
	case errors.As(validationErr, &wrongType):
		// The decoder's own sentence names Go types, which mean nothing to the person.
		view.Detail = "the manifest is not a JSON object"
	default:
		view.Detail = truncateRunes(validationErr.Error(), maxRefusedDetailRunes)
	}

	return view
}

func truncateRunes(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}

	runes := []rune(text)

	return string(runes[:limit-1]) + "…"
}

// declaredPackagesOf is the packages a record's manifest declares, for the question which packages another plugin
// still needs. A manifest that is refused cannot say what it needs with any authority, but a plugin that is only
// refused (a newer mndw wrote it, or this one tightened a rule) may run again after an upgrade, and the packages
// under it must not go meanwhile. So its names are read leniently and only ever protect: they are never installed,
// removed or run from.
func declaredPackagesOf(record *state.Plugin) []string {
	if validated, err := manifest.Validate(record.Manifest); err == nil {
		return backendPackages(validated)
	}

	var raw struct {
		Backend struct {
			Packages []json.RawMessage `json:"packages"`
		} `json:"backend"`
	}

	if err := json.Unmarshal(record.Manifest, &raw); err != nil {
		return nil
	}

	packages := make([]string, 0, len(raw.Backend.Packages))

	for _, item := range raw.Backend.Packages {
		var name string

		if err := json.Unmarshal(item, &name); err == nil && name != "" {
			packages = append(packages, name)
		}
	}

	return packages
}
