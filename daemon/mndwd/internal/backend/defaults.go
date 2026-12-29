package backend

import (
	"time"

	"mndwd/internal/httpx"
)

const (
	DefaultExecTimeout                        = 30 * time.Second
	DefaultExecKillGrace                      = 2 * time.Second
	DefaultBackendBodyReadTimeout             = httpx.DefaultBodyReadTimeout
	DefaultServiceHTTPTimeout                 = 30 * time.Second
	DefaultServiceHTTPIdleTimeout             = 30 * time.Second
	DefaultServiceHTTPMaxDuration             = time.Hour
	DefaultDaemonServiceStopTimeout           = 15 * time.Second
	DefaultStandaloneStopTimeout              = 10 * time.Second
	DefaultRemovalStopTimeout                 = 27 * time.Second
	DefaultStandaloneRemovalStopTimeout       = 25 * time.Second
	DefaultFinalReapTimeout                   = 2 * time.Second
	DefaultMaxRequestBytes              int64 = 1 << 20
)

// DefaultRemoveCommandTimeout is how long a plugin's removal script may run; DefaultRemoveCommandKillGrace is how long
// it then has to exit after TERM before its group is killed.
const (
	DefaultRemoveCommandTimeout   = 20 * time.Second
	DefaultRemoveCommandKillGrace = 2 * time.Second
)

// DefaultOpkgTimeout bounds one opkg operation of the management API (an install can pull over a slow link). The
// management response reports it so the host can wait slightly longer than the daemon does.
const DefaultOpkgTimeout = 3 * time.Minute
