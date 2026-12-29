//go:build !unix

package main

// lockDataDir does not lock without flock, so it never returns errDataDirBusy.
func lockDataDir(string, lockKind) (release func(), err error) {
	return func() {}, nil
}
