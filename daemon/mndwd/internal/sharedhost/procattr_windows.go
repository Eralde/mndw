//go:build windows

package sharedhost

import "os/exec"

func detach(*exec.Cmd) {}
