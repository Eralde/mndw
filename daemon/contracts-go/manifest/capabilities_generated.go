// GENERATED from frontend/sdk/src/capabilities.ts — do not edit by hand.
package manifest

const (
	PersistentRCISessionReadCapability  = "persistent-rci-session:read"
	PersistentRCISessionWriteCapability = "persistent-rci-session:write"
	MWSControllerCapability             = "mws-controller"
)

const (
	ExecLauncherSh              = "sh"
	ExecLauncherAsh             = "ash"
	ExecLauncherBash            = "bash"
	ExecLauncherDash            = "dash"
	ExecLauncherKsh             = "ksh"
	ExecLauncherZsh             = "zsh"
	ExecLauncherBusybox         = "busybox"
	ExecLauncherEnv             = "env"
	ExecLauncherXargs           = "xargs"
	ExecLauncherNohup           = "nohup"
	ExecLauncherNice            = "nice"
	ExecLauncherTimeout         = "timeout"
	ExecLauncherSetsid          = "setsid"
	ExecLauncherSu              = "su"
	ExecLauncherChroot          = "chroot"
	ExecLauncherStartStopDaemon = "start-stop-daemon"
	ExecLauncherFind            = "find"
	ExecLauncherAwk             = "awk"
	ExecLauncherLua             = "lua"
	ExecLauncherPerl            = "perl"
	ExecLauncherPython          = "python"
	ExecLauncherPython3         = "python3"
)

// persistentRCICapabilities returns every grantable persistent RCI capability in
// authority order. It returns a fresh slice so callers cannot mutate the set.
func persistentRCICapabilities() []string {
	return []string{
		PersistentRCISessionReadCapability,
		PersistentRCISessionWriteCapability,
	}
}

// deviceConditionCapabilities returns every device condition a manifest may declare. A condition is never granted:
// mndwd starts the backend only while the device meets it. It returns a fresh slice.
func deviceConditionCapabilities() []string {
	return []string{
		MWSControllerCapability,
	}
}

func execLauncherNames() []string {
	return []string{
		ExecLauncherSh,
		ExecLauncherAsh,
		ExecLauncherBash,
		ExecLauncherDash,
		ExecLauncherKsh,
		ExecLauncherZsh,
		ExecLauncherBusybox,
		ExecLauncherEnv,
		ExecLauncherXargs,
		ExecLauncherNohup,
		ExecLauncherNice,
		ExecLauncherTimeout,
		ExecLauncherSetsid,
		ExecLauncherSu,
		ExecLauncherChroot,
		ExecLauncherStartStopDaemon,
		ExecLauncherFind,
		ExecLauncherAwk,
		ExecLauncherLua,
		ExecLauncherPerl,
		ExecLauncherPython,
		ExecLauncherPython3,
	}
}

const eventCapabilityPattern = `^events:(\*|[a-z][a-z0-9]*(?:,[a-z][a-z0-9]*)*)$`
const execCapabilityPattern = `^exec:(\*(?:,\.\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._+-]*)*)*|(?:[A-Za-z0-9][A-Za-z0-9._+-]*|\.\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._+-]*)*)(?:,(?:[A-Za-z0-9][A-Za-z0-9._+-]*|\.\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._+-]*)*))*)$`
