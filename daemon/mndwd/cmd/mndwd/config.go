package main

import (
	"cmp"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/rcisession"
	"mndwd/internal/telemetry/system"
)

// Device paths and limits. The packaging scripts repeat the paths, and build/packaging/device-layout.test.ts reads
// these constants to keep both sides in step, so each path lives here once and the settings table refers to it.
const (
	defaultDataDir                  = "/opt/var/lib/mndw"
	defaultBuiltinPluginsDir        = "/opt/share/www/mndw/plugins"
	defaultPluginRuntimeRoot        = "/opt/tmp/mndw/plugin-runtime"
	defaultDiagnosticsCrashLogFile  = "/opt/var/log/mndwd.crash.log"
	defaultRRDDir                   = "/opt/var/lib/mndw/rrd"
	defaultDiagnosticsLogFile       = "/tmp/mndwd.log"
	defaultRCISessionKeyDir         = "/opt/var/lib/mndw-secrets"
	defaultRepositoryCAFile         = "/opt/etc/ssl/certs/ca-certificates.crt"
	defaultSelfUpdateStateDir       = "/opt/var/mndw"
	defaultSelfUpdateHelper         = "/opt/share/www/mndw/bin/mndw-self-update.sh"
	defaultRCIProxyOperationTimeout = 60 * time.Second
)

// maxUploadBytes caps an upload request body at 10 MB. An operator cannot change it.
const maxUploadBytes = 10 << 20

const (
	defaultHTTPIdleTimeout  = 120 * time.Second
	defaultHTTPDrainTimeout = 35 * time.Second
)

// defaultShutdownBudget is the one deadline for the whole shutdown, started when TERM arrives and shared by
// every shutdown stage. The init script (build/packaging/init/S70mndwd) sends SIGKILL 60 seconds after TERM,
// so this must stay below that with margin.
const defaultShutdownBudget = 55 * time.Second

// Config is the daemon's fully-resolved runtime configuration, including package
// manager, authentication, exec/service runtime, and storage settings.
type Config struct {
	Listen             string
	FrontendDir        string
	FrontendListen     string
	DataDir            string
	RCISessionStateDir string
	RCISessionKeyDir   string
	PluginRuntimeRoot  string
	BuiltinPluginsDir  string
	UserPluginsDir     string
	DeviceURL          string
	ControllerURL      string
	RepositoryURL      string
	RepositoryKeys     string
	RepositoryCAFile   string
	// DiagnosticsLogFile is a read-only path that diagnostics tails. mndwd's
	// logger continues writing the RAM log at LogFile unless overridden.
	LogFile                 string
	DiagnosticsLogFile      string
	DiagnosticsCrashLogFile string
	SelfUpdateStateDir      string
	SelfUpdateHelper        string
	Dev                     bool
	PrintPluginPackages     bool
	PrintRemovalScripts     bool
	RunRemovalScripts       bool
	Opkg                    string
	Service                 string
	LogLevel                string
	CSP                     string
	RRDDir                  string
	TelemetryMaxUnsynced    time.Duration

	// Exec/service runtime limits and timeouts.
	ExecTimeout                time.Duration
	ServiceHTTPTimeout         time.Duration
	ServiceStopTimeout         time.Duration
	FinalReapTimeout           time.Duration
	MaxRequestBytes            int64
	MaxOutputBytes             int64
	MaxConcurrentExecTotal     int
	MaxConcurrentExecPerPlugin int
	MaxSupervisedServices      int
	// HostGOMAXPROCS is zero to leave Go's default; the settings table supplies the daemon default of 2.
	HostGOMAXPROCS int

	// Persistent RCI session limits.
	RCIProxyOperationTimeout time.Duration
	RCIProxyMaxResponseBytes int64
}

// StateFile is the path to the durable state document.
func (c Config) StateFile() string { return filepath.Join(c.DataDir, "state.json") }

// PaletteFile is the path to the device's optional color-palette override.
func (c Config) PaletteFile() string { return filepath.Join(c.DataDir, "palette.json") }

// MenuFile is the path to the device's optional menu layout.
func (c Config) MenuFile() string { return filepath.Join(c.DataDir, "menu.json") }

// MenuIconsFile is the path to the device's optional menu icon library.
func (c Config) MenuIconsFile() string { return filepath.Join(c.DataDir, "menu-icons.json") }

// PluginStorageDir is the directory for device-wide plugin shared data.
func (c Config) PluginStorageDir() string { return filepath.Join(c.DataDir, "plugin-storage") }

// ClientLinksFile is the path to the remembered client connections.
func (c Config) ClientLinksFile() string { return filepath.Join(c.DataDir, "client-links.json") }

// StagingDir holds uploaded-but-unapproved plugins.
func (c Config) StagingDir() string { return filepath.Join(c.DataDir, "staging") }

// RCISessionCiphertextFile returns the encrypted persistent-session record path.
func (c Config) RCISessionCiphertextFile() string {
	return filepath.Join(c.RCISessionStateDir, "rci-session.enc")
}

// RCISessionKeyFile returns the protected AES-GCM key path.
func (c Config) RCISessionKeyFile() string {
	return filepath.Join(c.RCISessionKeyDir, "rci-session.key")
}

// fill gives an unset (zero or negative) field its default.
func fill[T cmp.Ordered](field *T, value T) {
	var zero T

	if *field <= zero {
		*field = value
	}
}

// withDefaults fills unset configuration fields without reading environment variables: the table's defaults for
// settings, constants for the values an operator cannot set, and the defaults that depend on other settings.
// Environment and --dev policy stay in resolveConfig.
func (c Config) withDefaults() Config {
	var table Config

	settings(&table, new(bool))

	fill(&c.MaxRequestBytes, table.MaxRequestBytes)
	fill(&c.MaxOutputBytes, table.MaxOutputBytes)
	fill(&c.MaxConcurrentExecTotal, table.MaxConcurrentExecTotal)
	fill(&c.MaxConcurrentExecPerPlugin, table.MaxConcurrentExecPerPlugin)
	fill(&c.MaxSupervisedServices, table.MaxSupervisedServices)
	fill(&c.PluginRuntimeRoot, table.PluginRuntimeRoot)
	fill(&c.RRDDir, table.RRDDir)
	fill(&c.CSP, table.CSP)
	fill(&c.ControllerURL, table.ControllerURL)
	fill(&c.RepositoryURL, table.RepositoryURL)
	fill(&c.RepositoryKeys, table.RepositoryKeys)
	fill(&c.RepositoryCAFile, table.RepositoryCAFile)

	fill(&c.TelemetryMaxUnsynced, system.DefaultSyncEvery)
	fill(&c.ExecTimeout, backend.DefaultExecTimeout)
	fill(&c.ServiceHTTPTimeout, backend.DefaultServiceHTTPTimeout)
	fill(&c.ServiceStopTimeout, backend.DefaultDaemonServiceStopTimeout)
	fill(&c.FinalReapTimeout, backend.DefaultFinalReapTimeout)
	fill(&c.RCIProxyOperationTimeout, defaultRCIProxyOperationTimeout)
	fill(&c.RCIProxyMaxResponseBytes, rcisession.DefaultMaxResponseBytes)
	fill(&c.SelfUpdateStateDir, defaultSelfUpdateStateDir)
	fill(&c.SelfUpdateHelper, defaultSelfUpdateHelper)

	fill(&c.UserPluginsDir, filepath.Join(c.DataDir, "user-plugins"))
	fill(&c.DiagnosticsLogFile, cmp.Or(c.LogFile, defaultDiagnosticsLogFile))
	fill(&c.RCISessionStateDir, c.DataDir)
	fill(&c.Service, c.Opkg)

	if c.Dev {
		fill(&c.RCISessionKeyDir, filepath.Join(filepath.Dir(c.DataDir), "rci-session-secrets"))
	}

	fill(&c.RCISessionKeyDir, defaultRCISessionKeyDir)

	return c
}

// parseFlags resolves the settings table from argv and the environment into a Config. It returns showVersion=true
// when --version was passed so main can print and exit before doing any work.
func parseFlags(args []string) (cfg Config, showVersion bool, err error) {
	return resolveConfig(args, os.LookupEnv, os.Stderr)
}

func resolveConfig(args []string, lookup func(string) (string, bool), out io.Writer) (cfg Config, showVersion bool, err error) {
	from, err := parseSettings(settings(&cfg, &showVersion), args, lookup, out)
	if err != nil {
		return cfg, false, err
	}

	if showVersion {
		return cfg, true, nil
	}

	if cfg.CSP != "enforce" && cfg.CSP != "report" && cfg.CSP != "off" {
		return cfg, false, fmt.Errorf("--csp must be enforce, report or off, got %q", cfg.CSP)
	}

	if _, keyErr := parseRepositoryKeyList(cfg.RepositoryKeys); keyErr != nil {
		return cfg, false, fmt.Errorf("--repository-keys: %w", keyErr)
	}

	// Production always talks to the loopback controller. It ignores MNDW_HOST_DEVICE, the name the dev server
	// uses, and refuses every other way of naming a controller.
	if controllerFrom := from["controller-url"]; !cfg.Dev {
		if controllerFrom != "" && controllerFrom != hostDeviceEnv {
			return cfg, false, fmt.Errorf("%s is available only in --dev mode", controllerFrom)
		}

		cfg.ControllerURL = rcisession.DefaultControllerURL
	} else if controllerFrom == hostDeviceEnv {
		cfg.ControllerURL = strings.TrimSpace(cfg.ControllerURL)
	}

	cfg = cfg.withDefaults()
	if !validRepositoryConfigURL(cfg.RepositoryURL) {
		repositoryURLSource := from["repository-url"]
		if repositoryURLSource == "" {
			repositoryURLSource = "--repository-url"
		}
		return cfg, false, fmt.Errorf("%s must be an http or https base address ending in / without userinfo, query, or fragment", repositoryURLSource)
	}

	if cfg.TelemetryMaxUnsynced > 15*time.Minute {
		return cfg, false, errors.New("telemetry maximum unsynced duration must not exceed 15m")
	}

	if validationErr := validatePersistentSessionConfig(cfg); validationErr != nil {
		return cfg, false, validationErr
	}

	controllerURL, err := rcisession.ValidateControllerURLShape(cfg.ControllerURL)
	if err != nil {
		return cfg, false, err
	}

	cfg.ControllerURL = strings.TrimRight(controllerURL.String(), "/")

	if !cfg.Dev && !isLoopbackControllerURL(cfg.ControllerURL) {
		return cfg, false, fmt.Errorf("remote HTTP controller URL is not permitted outside --dev mode")
	}

	if cfg.Opkg != "exec" && cfg.Opkg != "stub" {
		return cfg, false, fmt.Errorf("--opkg must be exec or stub, got %q", cfg.Opkg)
	}

	if cfg.Service != "exec" && cfg.Service != "stub" {
		return cfg, false, fmt.Errorf("--service must be exec or stub, got %q", cfg.Service)
	}

	if _, ok := parseLevel(cfg.LogLevel); !ok {
		return cfg, false, fmt.Errorf("--log-level must be debug|info|warn|error, got %q", cfg.LogLevel)
	}

	return cfg, false, nil
}

// FrontDoorMode reports whether the daemon serves the browser-facing front door.
func (c Config) FrontDoorMode() bool { return strings.TrimSpace(c.FrontendDir) != "" }

func isLoopbackControllerURL(raw string) bool {
	parsed, err := rcisession.ValidateControllerURLShape(raw)
	if err != nil {
		return false
	}

	return parsed.Scheme == "http" && rcisession.IsLoopbackHost(parsed.Hostname())
}

func validRepositoryConfigURL(raw string) bool {
	if raw == "" {
		return true
	}

	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Opaque != "" {
		return false
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return false
	}

	return strings.HasSuffix(raw, "/") && !strings.ContainsAny(raw, "?#")
}

func parseRepositoryKeyList(raw string) ([]string, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}

	parts := strings.Split(raw, ",")
	keys := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))

	for _, part := range parts {
		key := strings.TrimSpace(part)
		if key == "" {
			return nil, errors.New("key list contains an empty item")
		}

		keyID, err := pluginrepo.PublicKeyID(key)
		if err != nil {
			return nil, errors.New("key list contains an invalid usign public key")
		}
		if _, exists := seen[keyID]; exists {
			return nil, errors.New("key list contains a duplicate key id")
		}
		seen[keyID] = struct{}{}
		keys = append(keys, key)
	}

	return keys, nil
}

func validatePersistentSessionConfig(cfg Config) error {
	if !filepath.IsAbs(cfg.RCISessionStateDir) {
		return fmt.Errorf("--rci-session-state-dir must be absolute, got %q", cfg.RCISessionStateDir)
	}

	if !filepath.IsAbs(cfg.RCISessionKeyDir) {
		return fmt.Errorf("--rci-session-key-dir must be absolute, got %q", cfg.RCISessionKeyDir)
	}

	stateDir := filepath.Clean(cfg.RCISessionStateDir)
	keyDir := filepath.Clean(cfg.RCISessionKeyDir)
	rel, err := filepath.Rel(stateDir, keyDir)
	if err != nil {
		return fmt.Errorf("compare persistent RCI directories: %w", err)
	}

	if rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))) {
		return fmt.Errorf("--rci-session-key-dir must be outside --rci-session-state-dir")
	}

	if cfg.RCIProxyOperationTimeout <= 0 {
		return fmt.Errorf("RCI proxy operation timeout must be positive")
	}

	if cfg.RCIProxyMaxResponseBytes <= 0 {
		return fmt.Errorf("RCI proxy max response bytes must be positive")
	}

	return nil
}

// parseLevel maps a level name to slog.Level.
func parseLevel(name string) (slog.Level, bool) {
	switch name {
	case "debug":
		return slog.LevelDebug, true
	case "info":
		return slog.LevelInfo, true
	case "warn":
		return slog.LevelWarn, true
	case "error":
		return slog.LevelError, true
	default:
		return slog.LevelInfo, false
	}
}
