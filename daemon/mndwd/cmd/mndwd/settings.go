package main

import (
	"flag"
	"fmt"
	"io"
	"strings"

	"mndwd/internal/backend"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/rcisession"
)

// hostDeviceEnv is the dev server's name for the controller URL. It counts only in --dev.
const hostDeviceEnv = "MNDW_HOST_DEVICE"

// setting is one row of the settings table.
type setting struct {
	// name is the flag name. The environment variable is MNDW_ plus the name in capitals with "_" for "-".
	name string
	// target is the Config field the value lands in: *string, *int, *int64 or *bool. It holds the default until a
	// flag or a variable replaces it. A *bool is a command-line switch: it is never read from the environment, so
	// a variable left in a shell cannot turn on --dev.
	target any
	usage  string
	// aliases are older environment variable names that still work. The derived name wins over them.
	aliases     []string
	zeroAllowed bool
}

func set[T string | int | int64 | bool](target *T, name string, value T, usage string, aliases ...string) setting {
	*target = value

	return setting{name: name, target: target, usage: usage, aliases: aliases}
}

func setNonNegative[T int | int64](target *T, name string, value T, usage string) setting {
	row := set(target, name, value, usage)
	row.zeroAllowed = true

	return row
}

// variables lists the environment names that set the row, the derived one first. A switch has none.
func (s setting) variables() []string {
	if _, isSwitch := s.target.(*bool); isSwitch {
		return nil
	}

	return append([]string{"MNDW_" + strings.ToUpper(strings.ReplaceAll(s.name, "-", "_"))}, s.aliases...)
}

// settings is the table of everything an operator can set. It writes each default into cfg and returns the rows that
// point at those fields. An empty default means the value is derived from other settings in Config.withDefaults.
func settings(cfg *Config, showVersion *bool) []setting {
	limits := backend.DefaultLimits()

	return []setting{
		set(&cfg.Listen, "listen", "127.0.0.1:9090", "address to listen on"),
		set(&cfg.FrontendDir, "frontend-dir", "", "SPA document root; when set, front-door mode is on"),
		set(&cfg.FrontendListen, "frontend-listen", "0.0.0.0", "front-door bind address (all interfaces for LAN parity)"),
		set(&cfg.DataDir, "data-dir", defaultDataDir, "directory for state.json and staging"),
		set(&cfg.RCISessionStateDir, "rci-session-state-dir", "", "directory for encrypted persistent RCI session ciphertext; defaults to --data-dir"),
		set(&cfg.RCISessionKeyDir, "rci-session-key-dir", "", "secure directory for the persistent RCI session key; defaults to "+defaultRCISessionKeyDir+", in --dev to a directory next to --data-dir"),
		set(&cfg.PluginRuntimeRoot, "plugin-runtime-root", defaultPluginRuntimeRoot, "root directory for per-plugin runtime state"),
		set(&cfg.BuiltinPluginsDir, "builtin-plugins-dir", defaultBuiltinPluginsDir, "directory of builtin plugins"),
		set(&cfg.UserPluginsDir, "user-plugins-dir", "", "directory of approved user plugins; defaults to user-plugins under --data-dir"),
		set(&cfg.DeviceURL, "device-url", "http://127.0.0.1:80", "network device base URL for session auth and device proxying"),
		set(&cfg.ControllerURL, "controller-url", rcisession.DefaultControllerURL, "controller base URL for persistent RCI requests; --dev only", hostDeviceEnv),
		set(&cfg.RepositoryURL, "repository-url", pluginrepo.DefaultURL, "plugin repository base address"),
		set(&cfg.RepositoryKeys, "repository-keys", strings.Join(pluginrepo.DefaultKeys, ","), "comma-separated usign public-key payloads"),
		set(&cfg.RepositoryCAFile, "repository-ca-file", defaultRepositoryCAFile, "TLS roots for an HTTPS plugin repository"),
		set(&cfg.LogFile, "log-file", "", "write logs to a bounded rotating file instead of stdout"),
		set(&cfg.DiagnosticsLogFile, "diagnostics-log-file", "", "read-only log path for diagnostics; defaults to --log-file or "+defaultDiagnosticsLogFile),
		set(&cfg.DiagnosticsCrashLogFile, "diagnostics-crash-log-file", defaultDiagnosticsCrashLogFile, "read-only stdout/stderr crash log path for diagnostics"),
		set(&cfg.Dev, "dev", false, "dev mode: bypass session auth; logged loudly"),
		set(&cfg.PrintPluginPackages, "print-plugin-packages", false, "print approved user-plugin opkg dependencies and exit"),
		set(&cfg.PrintRemovalScripts, "print-removal-scripts", false, "print the plugins whose removal script --run-removal-scripts would run, and exit"),
		set(&cfg.RunRemovalScripts, "run-removal-scripts", false, "run the removal scripts of approved user plugins and exit; ends with status 3, printing nothing, while a daemon or another run uses the data directory"),
		set(&cfg.Opkg, "opkg", "exec", "opkg mode: exec|stub"),
		set(&cfg.Service, "service", "", "service mode: exec|stub; defaults to --opkg"),
		set(&cfg.LogLevel, "log-level", "info", "log level: debug|info|warn|error"),
		set(&cfg.CSP, "csp", "enforce", "browser script blocking: enforce, report or off"),
		set(&cfg.RRDDir, "rrd-dir", defaultRRDDir, "private durable telemetry directory"),
		set(&cfg.MaxRequestBytes, "max-request-bytes", backend.DefaultMaxRequestBytes, "max backend request body size in bytes"),
		set(&cfg.MaxOutputBytes, "max-output-bytes", backend.DefaultMaxOutputBytes, "max backend exec response size in bytes"),
		set(&cfg.MaxConcurrentExecTotal, "max-concurrent-exec-total", limits.MaxConcurrentExecTotal, "global max concurrent exec requests", "MNDWD_MAX_CONCURRENT_EXEC_TOTAL"),
		set(&cfg.MaxConcurrentExecPerPlugin, "max-concurrent-exec-per-plugin", limits.MaxConcurrentExecPerPlugin, "per-plugin max concurrent exec requests", "MNDWD_MAX_CONCURRENT_EXEC_PER_PLUGIN"),
		set(&cfg.MaxSupervisedServices, "max-supervised-services", limits.MaxSupervisedServices, "global max supervised services", "MNDWD_MAX_SUPERVISED_SERVICES"),
		setNonNegative(&cfg.HostGOMAXPROCS, "host-gomaxprocs", 2, "Go parallelism for plugin host processes; 0 uses Go's default"),
		set(showVersion, "version", false, "print version and exit"),
	}
}

// parseSettings fills the rows' targets. A flag wins, then the setting's variable, then its older names, then the
// default; an empty variable counts as unset. Numbers must be positive, except rows that explicitly allow zero. For
// every setting the operator gave, the returned map holds the name they used: "--flag" or the variable.
func parseSettings(rows []setting, args []string, lookup func(string) (string, bool), out io.Writer) (map[string]string, error) {
	flags := flag.NewFlagSet("mndwd", flag.ContinueOnError)

	if out == nil {
		out = io.Discard
	}

	flags.SetOutput(out)

	for _, row := range rows {
		usage := row.usage

		if names := row.variables(); len(names) > 0 {
			usage += " [" + strings.Join(names, ", ") + "]"
		}

		switch target := row.target.(type) {
		case *string:
			flags.StringVar(target, row.name, *target, usage)
		case *int:
			flags.IntVar(target, row.name, *target, usage)
		case *int64:
			flags.Int64Var(target, row.name, *target, usage)
		case *bool:
			flags.BoolVar(target, row.name, *target, usage)
		}
	}

	if err := flags.Parse(args); err != nil {
		return nil, err
	}

	from := map[string]string{}

	flags.Visit(func(given *flag.Flag) { from[given.Name] = "--" + given.Name })

	for _, row := range rows {
		for _, variable := range row.variables() {
			text, present := lookup(variable)

			if from[row.name] != "" || !present || text == "" {
				continue
			}

			// The flag's own parser reads the text, so a variable accepts exactly what the flag accepts.
			if err := flags.Set(row.name, text); err != nil {
				return nil, fmt.Errorf("invalid value %q for %s: %w", text, variable, err)
			}

			from[row.name] = variable
		}

		positive := true

		switch target := row.target.(type) {
		case *int:
			positive = *target > 0 || (row.zeroAllowed && *target == 0)
		case *int64:
			positive = *target > 0 || (row.zeroAllowed && *target == 0)
		}

		if !positive {
			requirement := "must be positive"

			if row.zeroAllowed {
				requirement = "must be zero or positive"
			}

			return nil, fmt.Errorf("%s %s", from[row.name], requirement)
		}
	}

	return from, nil
}
