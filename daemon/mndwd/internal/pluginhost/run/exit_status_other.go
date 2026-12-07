//go:build !unix

package run

func processGroupExists(int) bool { return false }
