//go:build !unix

package run

import "os"

func processGroupExists(int) bool { return false }

func guestExitStatus(state *os.ProcessState) (int, string) {
	if state == nil {
		return 0, ""
	}

	return state.ExitCode(), ""
}
