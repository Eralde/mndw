// Package manifest holds the raw wire structs the shared manifest validator
// decodes into. Pointer fields tell a present zero value (refused) from an
// absent field (the host default).
package manifest

type BackendKind string

const (
	BackendKindExec    BackendKind = "exec"
	BackendKindService BackendKind = "service"
)

type BackendRoute struct {
	ID        string   `json:"id"`
	Transport string   `json:"transport"`
	Method    string   `json:"method,omitempty"`
	Path      string   `json:"path"`
	Access    string   `json:"access,omitempty"`
	Command   string   `json:"command,omitempty"`
	Protocols []string `json:"protocols,omitempty"`

	// Pointers keep a present zero, which is refused, apart from an absent field, which means the host default.
	MaxBodyBytes    *int64 `json:"maxBodyBytes,omitempty"`
	MaxMessageBytes *int64 `json:"maxMessageBytes,omitempty"`
}

type Size struct {
	W    *float64 `json:"w"`
	H    *float64 `json:"h"`
	MinW *float64 `json:"minW,omitempty"`
	MinH *float64 `json:"minH,omitempty"`
}

type WidgetBlock struct {
	Size *Size `json:"size"`
}

type Backend struct {
	Kind            *BackendKind   `json:"kind,omitempty"`
	ProtocolVersion *int           `json:"protocolVersion,omitempty"`
	Runtime         *string        `json:"runtime,omitempty"`
	HostServices    map[string]int `json:"hostServices,omitempty"`
	Command         *string        `json:"command,omitempty"`
	RemoveCommand   *string        `json:"removeCommand,omitempty"`
	Args            []string       `json:"args,omitempty"`
	Packages        []string       `json:"packages,omitempty"`
	Routes          []BackendRoute `json:"routes,omitempty"`
}

type I18n struct {
	DefaultLocale *string           `json:"defaultLocale"`
	Locales       map[string]string `json:"locales"`
}

type Manifest struct {
	ManifestVersion *int         `json:"manifestVersion"`
	Name            *string      `json:"name"`
	Version         *string      `json:"version"`
	Type            *string      `json:"type"`
	Label           *string      `json:"label"`
	Description     *string      `json:"description,omitempty"`
	RemovalNote     *string      `json:"removalNote,omitempty"`
	Entry           *string      `json:"entry"`
	Icon            *string      `json:"icon,omitempty"`
	Capabilities    []string     `json:"capabilities,omitempty"`
	Frame           *bool        `json:"frame,omitempty"`
	Size            *Size        `json:"size,omitempty"`
	Route           *string      `json:"route,omitempty"`
	Widget          *WidgetBlock `json:"widget,omitempty"`
	Backend         *Backend     `json:"backend,omitempty"`
	I18n            *I18n        `json:"i18n,omitempty"`
}
