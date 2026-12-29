// Package manifest is the daemon-facing alias for the generated manifest contract.
package manifest

import (
	"encoding/json"
	"fmt"

	contractmanifest "github.com/eralde/mndw/daemon/contracts-go/manifest"
)

type Type = contractmanifest.Type

const (
	TypeWidget                          = contractmanifest.TypeWidget
	TypePage                            = contractmanifest.TypePage
	PersistentRCISessionReadCapability  = contractmanifest.PersistentRCISessionReadCapability
	PersistentRCISessionWriteCapability = contractmanifest.PersistentRCISessionWriteCapability
	MWSControllerCapability             = contractmanifest.MWSControllerCapability
	BackendKindNone                     = contractmanifest.BackendKindNone
	BackendKindExec                     = contractmanifest.BackendKindExec
	BackendKindService                  = contractmanifest.BackendKindService
	BackendRuntimeNativeStandalone      = string(contractmanifest.BackendRuntimeNativeStandalone)
	BackendRuntimeNativeGuest           = string(contractmanifest.BackendRuntimeNativeGuest)
	BackendRuntimeEmbeddedLua           = string(contractmanifest.BackendRuntimeEmbeddedLua)
	BackendTransportHTTP                = string(contractmanifest.BackendTransportHTTP)
	BackendTransportWebSocket           = string(contractmanifest.BackendTransportWebSocket)
	BackendAccessSession                = string(contractmanifest.BackendAccessSession)
	BackendAccessPublic                 = string(contractmanifest.BackendAccessPublic)
)

func IsPersistentRCICapability(capability string) bool {
	return contractmanifest.IsPersistentRCICapability(capability)
}

type Size = contractmanifest.Size
type WidgetBlock = contractmanifest.WidgetBlock
type BackendKind = contractmanifest.BackendKind
type BackendRoute = contractmanifest.BackendRoute
type Backend = contractmanifest.Backend
type I18n = contractmanifest.I18n
type Manifest = contractmanifest.Manifest
type ValidationError = contractmanifest.ValidationError

type UnsupportedVersionError struct {
	Version int
}

func (e *UnsupportedVersionError) Error() string {
	return fmt.Sprintf("unsupported manifest version %d; manifestVersion %d is required", e.Version, supportedManifestVersion)
}

const supportedManifestVersion = 1

// Validate checks supported manifest version before applying contract validation.
func Validate(data []byte) (*Manifest, error) {
	validated, _, err := ValidateCanonical(data)

	return validated, err
}

// ValidateCanonical validates a manifest and returns its normalized source JSON.
func ValidateCanonical(data []byte) (*Manifest, []byte, error) {
	var envelope struct {
		ManifestVersion *int `json:"manifestVersion"`
	}

	if err := json.Unmarshal(data, &envelope); err != nil {
		return nil, nil, err
	}

	if envelope.ManifestVersion == nil || *envelope.ManifestVersion != supportedManifestVersion {
		version := 0

		if envelope.ManifestVersion != nil {
			version = *envelope.ManifestVersion
		}

		return nil, nil, &UnsupportedVersionError{Version: version}
	}

	return contractmanifest.ValidateCanonical(data)
}
