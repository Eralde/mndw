package backend

import (
	"strconv"

	"mndwd/internal/pluginhost/services"
)

// defaultChildPath is the PATH of every plugin child when the configuration names none: services.EntwarePath, so a
// bare program name means an Entware program and never a firmware one. A variable only so that this package's tests,
// whose machine has no Entware, can start real children.
var defaultChildPath = services.EntwarePath

type EnvironmentSpec struct {
	Path               string
	PluginID           string
	PluginDir          string
	PluginDataDir      string
	PluginRuntimeDir   string
	BackendSocket      string
	EventsSocket       string
	ShutdownReasonFile string
	ProtocolVersion    int
	RCISessionSocket   string
	HistorySocket      string
	Service            bool
	// HostDeclarations is the JSON the host reads as its declarations. Empty for a process that is not a host.
	HostDeclarations string
	// HostMemoryLimit becomes GOMEMLIMIT. Only a host process gets one, so the caller sets it for hosts alone.
	HostMemoryLimit string
	// HostGOMAXPROCS becomes GOMAXPROCS. Only a host process gets one, so the caller sets it for hosts alone.
	HostGOMAXPROCS int
	// HostRemovalShutdownHookTimeout is the remove-only hook limit passed to a plugin host.
	HostRemovalShutdownHookTimeout string
	// DevExecSSH becomes MNDW_DEV_EXEC_SSH, the remote runner's target and control socket. Only a host process gets one.
	DevExecSSH string
}

func BuildChildEnvironment(spec EnvironmentSpec) []string {
	env := []string{
		"PATH=" + spec.Path,
		"MNDW_PLUGIN_ID=" + spec.PluginID,
		"MNDW_PLUGIN_DIR=" + spec.PluginDir,
		"MNDW_PLUGIN_DATA_DIR=" + spec.PluginDataDir,
		"MNDW_PLUGIN_RUNTIME_DIR=" + spec.PluginRuntimeDir,
	}

	if spec.Service {
		env = append(env,
			"MNDW_BACKEND_SOCKET="+spec.BackendSocket,
			"MNDW_BACKEND_PROTOCOL="+strconv.Itoa(spec.ProtocolVersion),
		)

		if spec.ShutdownReasonFile != "" {
			env = append(env, services.ShutdownReasonFileEnv+"="+spec.ShutdownReasonFile)
		}

		if spec.RCISessionSocket != "" {
			env = append(env, "MNDW_RCI_SESSION_SOCKET="+spec.RCISessionSocket)
		}

		if spec.HistorySocket != "" {
			env = append(env, "MNDW_HISTORY_SOCKET="+spec.HistorySocket)
		}

		if spec.EventsSocket != "" {
			env = append(env, "MNDW_EVENTS_SOCKET="+spec.EventsSocket)
		}
	}

	if spec.HostDeclarations != "" {
		env = append(env, services.DeclarationsEnv+"="+spec.HostDeclarations)

		if spec.HostRemovalShutdownHookTimeout != "" {
			env = append(env, services.RemovalShutdownHookTimeoutEnv+"="+spec.HostRemovalShutdownHookTimeout)
		}

		if spec.HostGOMAXPROCS > 0 {
			env = append(env, "GOMAXPROCS="+strconv.Itoa(spec.HostGOMAXPROCS))
		}
	}

	if spec.HostMemoryLimit != "" {
		env = append(env, "GOMEMLIMIT="+spec.HostMemoryLimit)
	}

	if spec.DevExecSSH != "" {
		env = append(env, services.DevExecSSHEnv+"="+spec.DevExecSSH)
	}

	return env
}
