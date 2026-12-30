// Package manifest is the language-neutral manifest validator. Its verdicts
// are kept in parity with frontend/sdk/src/manifest-schema.ts by the shared
// fixture corpus.
package manifest

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/eralde/mndw/daemon/contracts-go/jsondoc"
	wire "github.com/eralde/mndw/daemon/contracts-go/manifest/internal/wire"
	"golang.org/x/text/language"
)

type Type string

const (
	TypeWidget Type = "widget"
	TypePage   Type = "page"
)

var eventCapabilityRe = regexp.MustCompile(eventCapabilityPattern)
var execCapabilityRe = regexp.MustCompile(execCapabilityPattern)

func IsPersistentRCICapability(capability string) bool {
	return slices.Contains(persistentRCICapabilities(), capability)
}

// IsDeviceConditionCapability reports a declarable device condition such as mws-controller. It is never granted.
func IsDeviceConditionCapability(capability string) bool {
	return slices.Contains(deviceConditionCapabilities(), capability)
}

func IsEventCapability(capability string) bool {
	return eventCapabilityRe.MatchString(capability)
}

func IsExecCapability(capability string) bool {
	return execCapabilityRe.MatchString(capability)
}

func IsCapability(capability string) bool {
	return IsPersistentRCICapability(capability) || IsDeviceConditionCapability(capability) || IsEventCapability(capability) ||
		IsExecCapability(capability)
}

type Size struct {
	W    float64 `json:"w"`
	H    float64 `json:"h"`
	MinW float64 `json:"minW,omitempty"`
	MinH float64 `json:"minH,omitempty"`
}

type WidgetBlock struct {
	Size Size `json:"size"`
}

type BackendKind string

const (
	BackendKindNone    BackendKind = ""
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

	// Zero means the manifest gave none and the host default applies.
	MaxBodyBytes    int64 `json:"maxBodyBytes,omitempty"`
	MaxMessageBytes int64 `json:"maxMessageBytes,omitempty"`
}

type Backend struct {
	Kind            BackendKind    `json:"kind,omitempty"`
	ProtocolVersion int            `json:"protocolVersion,omitempty"`
	Runtime         string         `json:"runtime,omitempty"`
	HostServices    map[string]int `json:"hostServices,omitempty"`
	Command         string         `json:"command,omitempty"`
	RemoveCommand   string         `json:"removeCommand,omitempty"`
	Args            []string       `json:"args,omitempty"`
	Packages        []string       `json:"packages,omitempty"`
	Routes          []BackendRoute `json:"routes,omitempty"`
}

type I18n struct {
	DefaultLocale string            `json:"defaultLocale"`
	Locales       map[string]string `json:"locales"`
}

type Manifest struct {
	ManifestVersion int
	Name            string
	Version         string
	Type            Type
	Label           string
	Description     string
	RemovalNote     string
	Entry           string
	Icon            string
	Capabilities    []string
	Frame           bool
	Size            Size
	Route           string
	Widget          *WidgetBlock
	Backend         Backend
	I18n            I18n
	History         History
}

type ValidationError struct {
	PluginName string
	Reason     string
}

var removedManifestFields = []struct {
	key    string
	reason string
}{
	{key: "permissions", reason: "permissions was renamed to capabilities in 0.3"},
	{key: "fixedHeight", reason: "fixedHeight was removed in 0.3"},
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("invalid manifest for %q: %s", e.PluginName, e.Reason)
}

var (
	nameRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)
	packageRe = regexp.MustCompile(`^[a-z0-9][a-z0-9+_.-]*$`)

	// Syntax only: a service name this release does not know is valid, so the daemon can call the plugin
	// incompatible instead of invalid.
	hostServiceNameRe = regexp.MustCompile(`^[a-z][a-z0-9]*$`)
	methods           = map[string]struct{}{"GET": {}, "HEAD": {}, "POST": {}, "PUT": {}, "PATCH": {}, "DELETE": {}}
	reserved          = map[string]struct{}{"/": {}, "/login": {}, "/packages": {}, "/packages/services": {}, "/settings": {}}
)

const gridColumns = 12

var (
	manifestFields = map[string]struct{}{
		"$schema": {}, "manifestVersion": {}, "name": {}, "version": {}, "type": {}, "label": {},
		"description": {}, "removalNote": {}, "entry": {}, "icon": {}, "capabilities": {}, "i18n": {}, "backend": {}, "history": {}, "size": {}, "route": {}, "widget": {}, "frame": {},
	}
	sizeFields        = map[string]struct{}{"w": {}, "h": {}, "minW": {}, "minH": {}}
	widgetBlockFields = map[string]struct{}{"size": {}}
)

// Validate parses and validates one manifest document.
func Validate(data []byte) (*Manifest, error) {
	validated, _, err := ValidateCanonical(data)

	return validated, err
}

// CheckJSONDocument rejects repeated members and route fields that Go would
// match case-insensitively. It is also used when repository archives compare a
// manifest without running the full semantic validator.
func CheckJSONDocument(data []byte) error {
	if err := jsondoc.Check(data); err != nil {
		return err
	}

	return checkRouteFieldCase(data)
}

// ValidateCanonical returns the validated manifest and normalized JSON bytes.
// Canonical bytes preserve raw optional-field presence without reconstructing it
// from the value-only public manifest.
func ValidateCanonical(data []byte) (*Manifest, []byte, error) {
	if err := CheckJSONDocument(data); err != nil {
		return nil, nil, &ValidationError{PluginName: pluginName(data), Reason: manifestDocumentReason(err)}
	}

	var fields map[string]json.RawMessage
	manifestData := data

	if err := json.Unmarshal(data, &fields); err == nil {
		for _, removed := range removedManifestFields {
			if _, legacy := fields[removed.key]; legacy {
				return nil, nil, &ValidationError{PluginName: pluginName(data), Reason: removed.reason}
			}
		}

		if err := validateManifestFields(fields); err != nil {
			return nil, nil, &ValidationError{PluginName: pluginName(data), Reason: err.Error()}
		}

		manifestData = stripForeignFields(data, fields)
	}

	var m wire.Manifest

	if err := json.Unmarshal(manifestData, &m); err != nil {
		return nil, nil, &ValidationError{PluginName: pluginName(data), Reason: "manifest is not valid JSON of the expected shape: " + err.Error()}
	}

	if err := validate(&m, data); err != nil {
		return nil, nil, err
	}

	switch Type(*m.Type) {
	case TypePage:
		m.Size = nil
	case TypeWidget:
		m.Route = nil
	}

	canonical, err := json.Marshal(&m)
	if err != nil {
		return nil, nil, err
	}

	return validatedManifest(m), canonical, nil
}

func manifestDocumentReason(err error) string {
	var violation *jsondoc.Violation

	if errors.As(err, &violation) {
		return fmt.Sprintf(`manifest.json: %q is written twice%s`, violation.Key, manifestPathSuffix(violation.Path))
	}

	message := err.Error()
	path, detail, found := strings.Cut(message, ": ")

	if !found || !strings.HasPrefix(path, "$") {
		return message
	}

	return "manifest.json: " + detail + manifestPathSuffix(path)
}

func manifestPathSuffix(path string) string {
	path = strings.TrimPrefix(strings.TrimPrefix(path, "$"), ".")

	if path == "" {
		return ""
	}

	return " at " + path
}

func validateManifestFields(fields map[string]json.RawMessage) error {
	if key, found := firstUnknownKey(fields, manifestFields); found {
		return fmt.Errorf("manifest contains unknown field %q", key)
	}

	if schema, exists := fields["$schema"]; exists {
		var value any

		if err := json.Unmarshal(schema, &value); err != nil || value == nil {
			return fmt.Errorf("$schema must be a string")
		}

		if _, isString := value.(string); !isString {
			return fmt.Errorf("$schema must be a string")
		}
	}

	if err := validateIconType(fields); err != nil {
		return err
	}

	var manifestType Type

	if err := json.Unmarshal(fields["type"], &manifestType); err == nil && manifestType == TypeWidget {
		if _, exists := fields["frame"]; exists {
			return fmt.Errorf("manifest contains unknown field %q", "frame")
		}

		if _, exists := fields["widget"]; exists {
			return fmt.Errorf("manifest contains unknown field %q", "widget")
		}

		var size map[string]json.RawMessage

		if err := json.Unmarshal(fields["size"], &size); err == nil && size != nil {
			if key, found := firstUnknownKey(size, sizeFields); found {
				return fmt.Errorf("size contains unknown field %q", key)
			}
		}
	}

	if manifestType == TypePage {
		if err := validatePageFrame(fields); err != nil {
			return err
		}

		if err := validatePageWidgetFields(fields); err != nil {
			return err
		}
	}

	return nil
}

func validateIconType(fields map[string]json.RawMessage) error {
	iconData, exists := fields["icon"]

	if !exists {
		return nil
	}

	if received := jsonValueType(iconData); received != "string" {
		return fmt.Errorf("Invalid input: expected string, received %s", received) //nolint:staticcheck // ST1005: the text must equal Zod's issue message (same corpus as the TS validator)
	}

	return nil
}

func validatePageFrame(fields map[string]json.RawMessage) error {
	frameData, exists := fields["frame"]

	if !exists {
		return nil
	}

	if received := jsonValueType(frameData); received != "boolean" {
		return fmt.Errorf("Invalid input: expected boolean, received %s", received) //nolint:staticcheck // ST1005: the text must equal Zod's issue message (same corpus as the TS validator)
	}

	return nil
}

func validatePageWidgetFields(fields map[string]json.RawMessage) error {
	widgetData, exists := fields["widget"]

	if !exists {
		return nil
	}

	var widgetFields map[string]json.RawMessage

	if err := json.Unmarshal(widgetData, &widgetFields); err != nil || widgetFields == nil {
		return fmt.Errorf("Invalid input: expected object, received %s", jsonValueType(widgetData)) //nolint:staticcheck // ST1005: the text must equal Zod's issue message (same corpus as the TS validator)
	}

	if key, found := firstUnknownKey(widgetFields, widgetBlockFields); found {
		return fmt.Errorf("widget contains unknown field %q", key)
	}

	sizeData, exists := widgetFields["size"]

	if !exists {
		return fmt.Errorf("Invalid input: expected object, received undefined") //nolint:staticcheck // ST1005: the text must equal Zod's issue message (same corpus as the TS validator)
	}

	var sizeFieldsValue map[string]json.RawMessage

	if err := json.Unmarshal(sizeData, &sizeFieldsValue); err != nil || sizeFieldsValue == nil {
		return fmt.Errorf("Invalid input: expected object, received %s", jsonValueType(sizeData)) //nolint:staticcheck // ST1005: the text must equal Zod's issue message (same corpus as the TS validator)
	}

	if key, found := firstUnknownKey(sizeFieldsValue, sizeFields); found {
		return fmt.Errorf("size contains unknown field %q", key)
	}

	return nil
}

func jsonValueType(data json.RawMessage) string {
	var value any

	if err := json.Unmarshal(data, &value); err != nil {
		return "unknown"
	}

	switch value.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	default:
		return "unknown"
	}
}

func firstUnknownKey(fields map[string]json.RawMessage, allowed map[string]struct{}) (string, bool) {
	keys := make([]string, 0, len(fields))

	for key := range fields {
		keys = append(keys, key)
	}

	slices.Sort(keys)

	for _, key := range keys {
		if _, known := allowed[key]; !known {
			return key, true
		}
	}

	return "", false
}

func stripForeignFields(data []byte, fields map[string]json.RawMessage) []byte {
	var manifestType Type

	if err := json.Unmarshal(fields["type"], &manifestType); err != nil {
		return data
	}

	var foreignFields []string

	switch manifestType {
	case TypePage:
		foreignFields = []string{"size"}
	case TypeWidget:
		foreignFields = []string{"route"}
	default:
		return data
	}

	hasForeignField := false

	for _, field := range foreignFields {
		if _, exists := fields[field]; exists {
			delete(fields, field)

			hasForeignField = true
		}
	}

	if !hasForeignField {
		return data
	}

	stripped, err := json.Marshal(fields)
	if err != nil {
		return data
	}

	return stripped
}

func validatedManifest(m wire.Manifest) *Manifest {
	manifest := &Manifest{
		ManifestVersion: *m.ManifestVersion,
		Name:            *m.Name,
		Version:         *m.Version,
		Type:            Type(*m.Type),
		Label:           *m.Label,
		Entry:           *m.Entry,
		Capabilities:    m.Capabilities,
		Frame:           true,
	}

	if m.Frame != nil {
		manifest.Frame = *m.Frame
	}

	if m.Description != nil {
		manifest.Description = *m.Description
	}

	if m.RemovalNote != nil {
		manifest.RemovalNote = *m.RemovalNote
	}

	if m.Icon != nil {
		manifest.Icon = *m.Icon
	}

	if m.Size != nil {
		manifest.Size = Size{W: *m.Size.W, H: *m.Size.H}

		if m.Size.MinW != nil {
			manifest.Size.MinW = *m.Size.MinW
		}

		if m.Size.MinH != nil {
			manifest.Size.MinH = *m.Size.MinH
		}
	}

	if m.Route != nil {
		manifest.Route = *m.Route
	}

	if m.Backend != nil {
		routes := make([]BackendRoute, len(m.Backend.Routes))

		for index, route := range m.Backend.Routes {
			routes[index] = BackendRoute{
				ID:        route.ID,
				Transport: route.Transport,
				Method:    route.Method,
				Path:      route.Path,
				Access:    route.Access,
				Command:   route.Command,
				Protocols: route.Protocols,
			}

			if route.MaxBodyBytes != nil {
				routes[index].MaxBodyBytes = *route.MaxBodyBytes
			}

			if route.MaxMessageBytes != nil {
				routes[index].MaxMessageBytes = *route.MaxMessageBytes
			}
		}

		manifest.Backend = Backend{
			Kind:     BackendKind(*m.Backend.Kind),
			Args:     m.Backend.Args,
			Packages: m.Backend.Packages,
			Routes:   routes,
		}

		if m.Backend.ProtocolVersion != nil {
			manifest.Backend.ProtocolVersion = *m.Backend.ProtocolVersion
		}

		if m.Backend.Runtime != nil {
			manifest.Backend.Runtime = *m.Backend.Runtime
		}

		manifest.Backend.HostServices = m.Backend.HostServices

		if m.Backend.Command != nil {
			manifest.Backend.Command = *m.Backend.Command
		}

		if m.Backend.RemoveCommand != nil {
			manifest.Backend.RemoveCommand = *m.Backend.RemoveCommand
		}
	}

	if m.History != nil {
		manifest.History = validatedHistory(m.History)
	}

	if m.I18n != nil {
		manifest.I18n = I18n{DefaultLocale: *m.I18n.DefaultLocale, Locales: m.I18n.Locales}
	}

	if m.Widget != nil && m.Widget.Size != nil {
		manifest.Widget = &WidgetBlock{Size: Size{W: *m.Widget.Size.W, H: *m.Widget.Size.H}}

		if m.Widget.Size.MinW != nil {
			manifest.Widget.Size.MinW = *m.Widget.Size.MinW
		}

		if m.Widget.Size.MinH != nil {
			manifest.Widget.Size.MinH = *m.Widget.Size.MinH
		}
	}

	return manifest
}

func validate(m *wire.Manifest, data []byte) error {
	name := ""

	if m.Name != nil {
		name = *m.Name
	}

	fail := func(reason string) error {
		return &ValidationError{PluginName: name, Reason: reason}
	}

	if m.ManifestVersion == nil || *m.ManifestVersion != 1 {
		return fail("manifestVersion must be 1")
	}

	if m.Name == nil || !nameRe.MatchString(*m.Name) {
		return fail("name must be lowercase alphanumeric with hyphens (e.g. my-widget)")
	}

	if m.Version == nil || *m.Version == "" {
		return fail("version is required")
	}

	if m.Type == nil {
		return fail("type is required")
	}

	if m.Label == nil || *m.Label == "" {
		return fail("label is required")
	}

	if m.Entry == nil || *m.Entry == "" || !safeRelativePath(*m.Entry) || !hasFileName(*m.Entry) {
		return fail("entry must be a safe relative path with a file name")
	}

	if m.Icon != nil {
		if reason := iconPathReason(*m.Icon); reason != "" {
			return fail(reason)
		}
	}

	if m.Description != nil && (utf8.RuneCountInString(*m.Description) < 1 || utf8.RuneCountInString(*m.Description) > 160) {
		return fail("description must contain between 1 and 160 characters")
	}

	if m.RemovalNote != nil && (utf8.RuneCountInString(*m.RemovalNote) < 1 || utf8.RuneCountInString(*m.RemovalNote) > 400) {
		return fail("removalNote must contain between 1 and 400 characters")
	}

	capabilities := make(map[string]struct{}, len(m.Capabilities))
	execCapabilityCount := 0

	for _, capability := range m.Capabilities {
		if !IsCapability(capability) {
			return fail(fmt.Sprintf("unknown capability %q", capability))
		}

		if _, exists := capabilities[capability]; exists {
			return fail(fmt.Sprintf("duplicate capability %q", capability))
		}

		capabilities[capability] = struct{}{}

		if IsExecCapability(capability) {
			execCapabilityCount++

			if execCapabilityCount > 1 {
				return fail("capabilities may contain only one exec capability")
			}

			names := strings.Split(strings.TrimPrefix(capability, "exec:"), ",")

			if names[0] == "*" {
				names = names[1:]
			}

			if len(names) > 32 {
				return fail("exec capability may declare at most 32 names")
			}

			seenNames := make(map[string]struct{}, len(names))

			for _, name := range names {
				if _, exists := seenNames[name]; exists {
					return fail(fmt.Sprintf("exec capability contains duplicate name %q", name))
				}

				seenNames[name] = struct{}{}
			}
		}
	}

	switch Type(*m.Type) {
	case TypeWidget:
		if err := validateSize(m.Size, fail); err != nil {
			return err
		}
	case TypePage:
		if err := validatePageRoute(m.Route, fail); err != nil {
			return err
		}

		if m.Widget != nil {
			if err := validatePageWidgetSize(m.Widget.Size, fail); err != nil {
				return err
			}
		}
	default:
		return fail(fmt.Sprintf("type must be 'widget' or 'page', got %q", *m.Type))
	}

	if err := validateBackendShape(data, fail); err != nil {
		return err
	}

	if err := validateI18nShape(data, fail); err != nil {
		return err
	}

	if m.Backend != nil {
		if err := validateBackend(m.Backend, fail); err != nil {
			return err
		}
	}

	if err := validateHistoryShape(data, fail); err != nil {
		return err
	}

	if m.History != nil {
		if err := validateHistory(m.History, fail); err != nil {
			return err
		}

		// Only a service backend runs for long enough to record: an exec backend lives for one request. Every
		// service runtime may declare history.
		if m.Backend == nil || m.Backend.Kind == nil || *m.Backend.Kind != wire.BackendKindService {
			return fail("history requires a service backend")
		}
	}

	// A device condition gates only a service backend: activation gates are evaluated for service backends, and the
	// host skips a plugin by the blockers they report. On any other plugin it would gate nothing.
	for _, capability := range m.Capabilities {
		if IsDeviceConditionCapability(capability) && (m.Backend == nil || m.Backend.Kind == nil ||
			*m.Backend.Kind != wire.BackendKindService) {
			return fail(fmt.Sprintf("capability %q requires a service backend", capability))
		}
	}

	return nil
}

func validatePageWidgetSize(size *wire.Size, fail func(string) error) error {
	if size == nil {
		return fail("Invalid input: expected object, received undefined")
	}

	if err := validatePageWidgetDimension(size.W, gridColumns, true, fail); err != nil {
		return err
	}

	if err := validatePageWidgetDimension(size.H, 0, false, fail); err != nil {
		return err
	}

	if size.MinW != nil {
		if err := validatePageWidgetDimension(size.MinW, gridColumns, true, fail); err != nil {
			return err
		}

		if *size.MinW > *size.W {
			return fail("size.minW must be less than or equal to size.w")
		}
	}

	if size.MinH != nil {
		if err := validatePageWidgetDimension(size.MinH, 0, false, fail); err != nil {
			return err
		}

		if *size.MinH > *size.H {
			return fail("size.minH must be less than or equal to size.h")
		}
	}

	return nil
}

func validatePageWidgetDimension(value *float64, max float64, columns bool, fail func(string) error) error {
	if value == nil {
		return fail("Invalid input: expected number, received undefined")
	}

	if max > 0 && *value > max {
		return fail("gridColumns must be at most 12")
	}

	if *value != math.Trunc(*value) {
		if columns {
			return fail("gridColumns must be an integer")
		}

		return fail("Invalid input: expected int")
	}

	if *value <= 0 {
		if columns {
			return fail("gridColumns must be at least 1")
		}

		return fail("Too small: expected number to be >0")
	}

	return nil
}

func validateI18nShape(data []byte, fail func(string) error) error {
	var envelope struct {
		I18n json.RawMessage `json:"i18n"`
	}

	if err := json.Unmarshal(data, &envelope); err != nil || len(envelope.I18n) == 0 {
		return nil
	}

	if string(envelope.I18n) == "null" {
		return fail("i18n must be an object")
	}

	var fields map[string]json.RawMessage

	if err := json.Unmarshal(envelope.I18n, &fields); err != nil || fields == nil {
		return fail("i18n must be an object")
	}

	for field := range fields {
		if field != "defaultLocale" && field != "locales" {
			return fail(fmt.Sprintf("i18n contains unknown field %q", field))
		}
	}

	var descriptor wire.I18n

	if err := json.Unmarshal(envelope.I18n, &descriptor); err != nil {
		return fail("i18n has invalid fields: " + err.Error())
	}

	if descriptor.DefaultLocale == nil {
		return fail("i18n.defaultLocale is required")
	}

	if descriptor.Locales == nil || len(descriptor.Locales) == 0 {
		return fail("i18n.locales must contain at least one locale")
	}

	canonicalKeys := make(map[string]string, len(descriptor.Locales))

	for key, path := range descriptor.Locales {
		canonical, err := language.Parse(key)

		if err != nil {
			return fail(fmt.Sprintf("i18n locale %q is invalid: %v", key, err))
		}

		canonicalKey := canonical.String()

		if canonicalKey != key {
			return fail(fmt.Sprintf("i18n locale %q must use canonical BCP-47 spelling %q", key, canonicalKey))
		}

		if previous, exists := canonicalKeys[canonicalKey]; exists && previous != key {
			return fail(fmt.Sprintf("i18n locales %q and %q collide after canonicalization", previous, key))
		}

		canonicalKeys[canonicalKey] = key

		if !safeRelativePath(path) || !strings.HasSuffix(path, ".json") {
			return fail(fmt.Sprintf("i18n catalog path for %q must be a safe relative .json path", key))
		}
	}

	canonicalDefault, err := language.Parse(*descriptor.DefaultLocale)

	if err != nil {
		return fail(fmt.Sprintf("i18n.defaultLocale is invalid: %v", err))
	}

	if canonicalDefault.String() != *descriptor.DefaultLocale {
		return fail(fmt.Sprintf("i18n.defaultLocale must use canonical BCP-47 spelling %q", canonicalDefault.String()))
	}

	if _, exists := canonicalKeys[*descriptor.DefaultLocale]; !exists {
		return fail("i18n.defaultLocale must be present in i18n.locales")
	}

	return nil
}

func validateSize(size *wire.Size, fail func(string) error) error {
	if size == nil {
		return fail("size is required for widgets")
	}

	if err := validateGridNumber("size.w", size.W, gridColumns, fail); err != nil {
		return err
	}

	if err := validateGridNumber("size.h", size.H, 0, fail); err != nil {
		return err
	}

	if size.MinW != nil {
		if err := validateGridNumber("size.minW", size.MinW, gridColumns, fail); err != nil {
			return err
		}

		if *size.MinW > *size.W {
			return fail("size.minW must be less than or equal to size.w")
		}
	}

	if size.MinH != nil {
		if err := validateGridNumber("size.minH", size.MinH, 0, fail); err != nil {
			return err
		}

		if *size.MinH > *size.H {
			return fail("size.minH must be less than or equal to size.h")
		}
	}

	return nil
}

func validateGridNumber(field string, value *float64, max float64, fail func(string) error) error {
	if value == nil {
		return fail(field + " is required")
	}

	if *value != math.Trunc(*value) || *value <= 0 {
		return fail(field + " must be a positive integer")
	}

	if max > 0 && *value > max {
		return fail(field + " must be at most 12 columns")
	}

	return nil
}

func validatePageRoute(route *string, fail func(string) error) error {
	if route == nil || !strings.HasPrefix(*route, "/") || strings.Count(*route, "/") != 1 || strings.ContainsAny(*route, "?#*") {
		return fail("route must be a single leading-slash segment")
	}

	if _, ok := reserved[*route]; ok {
		return fail("route is reserved by the host")
	}

	return nil
}

func checkRouteFieldCase(data []byte) error {
	var document struct {
		Backend struct {
			Routes []map[string]json.RawMessage `json:"routes"`
		} `json:"backend"`
	}

	if err := json.Unmarshal(data, &document); err != nil {
		return nil
	}

	known := [...]string{"id", "transport", "method", "path", "access", "command", "protocols", "maxBodyBytes", "maxMessageBytes"}

	for index, route := range document.Backend.Routes {
		for key := range route {
			for _, field := range known {
				if key != field && strings.EqualFold(key, field) {
					return fmt.Errorf(`manifest.json: %q uses the wrong case at backend.routes.%d; use %q`, key, index, field)
				}
			}
		}
	}

	return nil
}

func validateBackendShape(data []byte, fail func(string) error) error {
	var envelope struct {
		Backend json.RawMessage `json:"backend"`
	}

	if err := json.Unmarshal(data, &envelope); err != nil || len(envelope.Backend) == 0 {
		return nil
	}

	var fields map[string]json.RawMessage

	if string(envelope.Backend) == "null" {
		return fail("backend must be an object")
	}

	if err := json.Unmarshal(envelope.Backend, &fields); err != nil {
		return fail("backend must be an object")
	}

	allowed := map[string]struct{}{"kind": {}, "protocolVersion": {}, "runtime": {}, "hostServices": {}, "command": {}, "removeCommand": {}, "args": {}, "packages": {}, "routes": {}}

	for field := range fields {
		if _, ok := allowed[field]; !ok {
			return fail(fmt.Sprintf("backend contains unknown field %q", field))
		}
	}

	for _, field := range []string{"runtime", "hostServices", "removeCommand", "routes"} {
		raw, present := fields[field]

		if present && string(raw) == "null" {
			return fail(fmt.Sprintf("backend.%s must not be null", field))
		}
	}

	return nil
}

// Ceilings the plugin host enforces. The schema authority holds the same two numbers.
const (
	maxRouteBodyBytes    = 1 << 20
	maxRouteMessageBytes = 4<<20 - 64
)

func validateRouteLimits(route *wire.BackendRoute, fail func(string) error) error {
	if route.MaxBodyBytes != nil {
		if route.Transport != string(BackendTransportHTTP) {
			return fail("backend.routes[].maxBodyBytes is only for HTTP routes")
		}

		if *route.MaxBodyBytes < 1 || *route.MaxBodyBytes > maxRouteBodyBytes {
			return fail(fmt.Sprintf("backend.routes[].maxBodyBytes must be from 1 to %d", maxRouteBodyBytes))
		}
	}

	if route.MaxMessageBytes != nil {
		if route.Transport != string(BackendTransportWebSocket) {
			return fail("backend.routes[].maxMessageBytes is only for WebSocket routes")
		}

		if *route.MaxMessageBytes < 1 || *route.MaxMessageBytes > maxRouteMessageBytes {
			return fail(fmt.Sprintf("backend.routes[].maxMessageBytes must be from 1 to %d", maxRouteMessageBytes))
		}
	}

	return nil
}

func validateBackend(b *wire.Backend, fail func(string) error) error {
	if b.Kind == nil {
		return fail("backend.kind is required")
	}

	if b.RemoveCommand != nil && !safeCommand(*b.RemoveCommand) {
		return fail("backend.removeCommand must be a safe path under backend/")
	}

	// A plugin with no service may declare only the script that runs when it is deleted.
	if len(b.Routes) == 0 && (*b.Kind != wire.BackendKindExec || b.RemoveCommand == nil) {
		return fail("backend.routes must contain at least one route unless backend.removeCommand is declared")
	}

	ids := make(map[string]struct{}, len(b.Routes))
	tuples := make(map[string]struct{}, len(b.Routes))

	for index := range b.Routes {
		route := &b.Routes[index]

		if route.ID == "" {
			return fail("backend.routes[].id is required")
		}

		if _, exists := ids[route.ID]; exists {
			return fail("backend.routes contains duplicate id")
		}

		ids[route.ID] = struct{}{}

		if route.Path == "" || !safeBackendRoutePath(route.Path) {
			return fail("backend.routes[].path must be canonical and safe")
		}

		if route.Access == "" {
			route.Access = string(BackendAccessSession)
		}

		if route.Access != string(BackendAccessSession) && route.Access != string(BackendAccessPublic) {
			return fail("backend.routes[].access must be session or public")
		}

		switch *b.Kind {
		case wire.BackendKindExec:
			if route.Transport != string(BackendTransportHTTP) || route.Command == "" || !safeCommand(route.Command) {
				return fail("exec backend routes must be HTTP routes with safe commands")
			}

			method := strings.ToUpper(route.Method)

			if _, ok := methods[method]; !ok {
				return fail(fmt.Sprintf("backend.routes[].method %q is not supported", route.Method))
			}

			route.Method = method
		case wire.BackendKindService:
			if route.Transport != string(BackendTransportHTTP) && route.Transport != string(BackendTransportWebSocket) {
				return fail("service backend route transport must be http or websocket")
			}

			if route.Transport == string(BackendTransportHTTP) {
				method := strings.ToUpper(route.Method)

				if _, ok := methods[method]; !ok {
					return fail(fmt.Sprintf("backend.routes[].method %q is not supported", route.Method))
				}

				route.Method = method
			} else {
				route.Method = ""
			}
		default:
			return fail(fmt.Sprintf("backend.kind must be 'exec' or 'service', got %q", *b.Kind))
		}

		if route.Transport == string(BackendTransportHTTP) && route.Access == string(BackendAccessPublic) && route.Method != "GET" && route.Method != "HEAD" {
			return fail("public HTTP routes may only use GET or HEAD")
		}

		if err := validateRouteLimits(route, fail); err != nil {
			return err
		}

		tuple := route.Transport + ":" + route.Path

		if route.Transport == string(BackendTransportHTTP) {
			tuple += ":" + route.Method
		}

		if _, exists := tuples[tuple]; exists {
			return fail("backend.routes contains duplicate route tuple")
		}

		tuples[tuple] = struct{}{}

		for _, protocol := range route.Protocols {
			if protocol == "" {
				return fail("backend.routes[].protocols entries must be non-empty")
			}
		}
	}

	for _, packageName := range b.Packages {
		if !packageRe.MatchString(packageName) {
			return fail(fmt.Sprintf("backend.packages contains invalid package name %q", packageName))
		}
	}

	switch *b.Kind {
	case wire.BackendKindExec:
		if b.ProtocolVersion != nil || b.Command != nil || len(b.Args) > 0 {
			return fail("exec backend cannot declare service process fields")
		}

		if b.Runtime != nil || b.HostServices != nil {
			return fail("exec backend cannot declare host fields")
		}
	case wire.BackendKindService:
		if b.ProtocolVersion == nil || *b.ProtocolVersion <= 0 {
			return fail("service backend protocolVersion must be positive")
		}

		if b.Command == nil || !safeCommand(*b.Command) {
			return fail("service backend command must be safe")
		}

		if err := validateHostFields(b, fail); err != nil {
			return err
		}

		for _, arg := range b.Args {
			if arg == "" || strings.ContainsAny(arg, "\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b\x0c\x0d\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f\x7f") {
				return fail("service backend args must be non-empty literals without control characters")
			}
		}
	}

	return nil
}

func validateHostFields(b *wire.Backend, fail func(string) error) error {
	runtime := BackendRuntimeNativeStandalone

	if b.Runtime != nil {
		runtime = BackendRuntime(*b.Runtime)
	}

	switch runtime {
	case BackendRuntimeNativeStandalone:
		if b.HostServices != nil {
			return fail(fmt.Sprintf("backend.hostServices is not allowed when backend.runtime is %s", runtime))
		}
	case BackendRuntimeNativeGuest, BackendRuntimeEmbeddedLua:
		if runtime == BackendRuntimeEmbeddedLua && !strings.HasSuffix(*b.Command, ".lua") {
			return fail(fmt.Sprintf("backend.command must be a .lua file when runtime is %s", runtime))
		}
	default:
		return fail(fmt.Sprintf("backend.runtime must be '%s', '%s', or '%s', got %q", BackendRuntimeNativeStandalone,
			BackendRuntimeNativeGuest, BackendRuntimeEmbeddedLua, runtime))
	}

	// Sorted, so a manifest with several bad entries always reports the same one.
	for _, name := range slices.Sorted(maps.Keys(b.HostServices)) {
		version := b.HostServices[name]

		if !hostServiceNameRe.MatchString(name) {
			return fail(fmt.Sprintf("backend.hostServices contains invalid service name %q", name))
		}

		if version <= 0 {
			return fail(fmt.Sprintf("backend.hostServices version for %q must be positive", name))
		}
	}

	return nil
}

func safeRelativePath(value string) bool {
	return value != "" && !strings.HasPrefix(value, "/") && !strings.Contains(value, "..") && !strings.Contains(value, `\`)
}

// iconPathReason returns the message of the first icon path rule the value breaks, or "" for a good path. The order
// and the texts equal the Zod schema's, so both validators give one verdict and one message.
func iconPathReason(value string) string {
	segments := strings.Split(value, "/")

	// An empty segment ("assets//icon.svg") is stored as "assets/icon.svg", and the daemon answers 404 for the name
	// with the empty segment, so such an icon could never load.
	if !safeRelativePath(value) || slices.Contains(segments, ".") || slices.Contains(segments, "") {
		return "icon must be a safe relative path"
	}

	if !strings.HasSuffix(value, ".svg") {
		return "icon path must end with .svg"
	}

	// The daemon answers 404 for the backend folder, so a file there could never load.
	if strings.HasPrefix(value, "backend/") {
		return "icon must not be inside backend/"
	}

	return ""
}

func safeCommand(value string) bool {
	if !safeRelativePath(value) || !strings.HasPrefix(value, "backend/") || !hasFileName(value) {
		return false
	}

	for _, segment := range strings.Split(value, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}

	return true
}

func safeBackendRoutePath(value string) bool {
	if value == "" || strings.HasPrefix(value, "/") || strings.ContainsAny(value, `\\?#`) {
		return false
	}

	decoded, err := url.PathUnescape(value)
	if err != nil || decoded != value || strings.Contains(decoded, "%") || strings.HasPrefix(decoded, "/") || strings.Contains(decoded, `\`) {
		return false
	}

	segments := strings.Split(decoded, "/")

	for index, segment := range segments {
		if segment == "" || segment == "." || segment == ".." || (index == 0 && segment == "_mndw") {
			return false
		}
	}

	return true
}

func hasFileName(value string) bool {
	parts := strings.Split(value, "/")

	for index := len(parts) - 1; index >= 0; index-- {
		if parts[index] != "" {
			return true
		}
	}

	return false
}

func baseName(value string) string {
	parts := strings.Split(value, "/")

	return parts[len(parts)-1]
}

func pluginName(data []byte) string {
	var envelope struct {
		Name string `json:"name"`
	}
	_ = json.Unmarshal(data, &envelope)

	if envelope.Name == "" {
		return "unknown"
	}

	return envelope.Name
}
