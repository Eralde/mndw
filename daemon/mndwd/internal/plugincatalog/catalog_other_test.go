//go:build !linux

package plugincatalog

import "errors"

func makeNamedPipe(string) error {
	return errors.New("named pipes are not available in this test helper")
}
