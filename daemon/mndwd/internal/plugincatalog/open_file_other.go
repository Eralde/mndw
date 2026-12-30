//go:build !linux && !darwin

package plugincatalog

import "os"

func openCatalogFile(root *os.Root, name string) (*os.File, error) {
	return root.Open(name)
}
