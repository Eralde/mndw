package mgmt

import (
	"mndwd/internal/plugincatalog"
)

// readPluginFile reads a bounded plugin file through the shared catalog reader.
func readPluginFile(dir, path string, maxBytes int) ([]byte, error) {
	return plugincatalog.ReadFile(dir, path, maxBytes)
}

// pluginHasFile reports whether a regular file, or its gzip sibling, exists in the plugin root. The host serves a
// gzip-only file as the plain one, so the sibling counts.
func pluginHasFile(dir, path string) bool {
	return plugincatalog.HasRegularFile(dir, path)
}
