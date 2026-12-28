package main

import (
	"errors"
	"log/slog"
)

// errDataDirBusy reports that another process holds the data directory.
var errDataDirBusy = errors.New("another mndwd or mndw-cleanup is using the data directory")

// lockKind says who takes the data directory lock, and so what it may create and write.
type lockKind int

const (
	// lockForDaemon is the serving daemon. It creates the directory and the lock file, and writes its pid into the
	// file, so that the init script can find the daemon when its own pid file is lost.
	lockForDaemon lockKind = iota
	// lockForRun is a run of the removal scripts. It creates the directory and the file and writes no pid.
	lockForRun
	// lockIfPresent is a run that has no script to run. It only tries a lock file that is already there, so that it
	// still notices a daemon, and creates nothing.
	lockIfPresent
)

// lockForServing locks the data directory for the serving daemon. Only a directory that is in use stops the daemon:
// a system whose flock fails for any other reason ran the daemon before the lock existed, and still does, only
// without the protection against a second daemon.
func lockForServing(dir string, logger *slog.Logger) (release func(), err error) {
	release, err = lockDataDir(dir, lockForDaemon)

	switch {
	case err == nil:
		return release, nil
	case errors.Is(err, errDataDirBusy):
		return nil, err
	default:
		logger.Warn("the data directory could not be locked; a second mndwd would not be noticed", "error", err)

		return func() {}, nil
	}
}
